# 更新下载暂停与继续控制 — Plan

> 依据已确认的 [spec.md](./spec.md) 与 [intent.md](./intent.md)。**计划批准前不修改任何代码。**

## 0. 实现顺序总览

自底向上推进，保证接口与契约先就绪、每步之后类型与测试可验证：

| # | 文件 | 动作 | 依赖 |
|---|------|------|------|
| 1 | `gui/electron/ipc-contracts.ts` | 新增 `"update:pause"` IPC 契约 | 无 |
| 2 | `gui/src/types.ts`、`gui/src/desktop-api.ts`、`gui/electron/preload.cjs`、`gui/src/mock-desktop-api.ts` | 补全进度字段类型与 `pauseUpdate` API 桥 | 1 |
| 3 | `gui/electron/updater.ts` | 核心状态机（`paused`）、`pauseUpdate`、`disposeUpdater`、Windows `.part` + Range 续传 + 全文件 sha512、`paused` 态 `checkForUpdates`、macOS 取消兼容、Mock 支持 | 无 |
| 4 | `gui/electron/tray-controller.ts` | 托盘菜单支持 Pause / Resume、解除 `runUpdateDownload` 的 `busyAction` 遮蔽、抽纯菜单构建逻辑 | 3 |
| 5 | `gui/electron/main.ts` | 注册 `update:pause`、向托盘传入 `pauseUpdate`、托盘高频刷新节流、`before-quit` 清理 | 1,3,4 |
| 6 | `gui/src/app-controllers.ts` | `useUpdateController` 独立 `updateBusy`、新增 `pauseAppUpdate`、细化 Check/Pause Toast | 2 |
| 7 | `gui/src/App.tsx` | 挂载 `TooltipProvider`、透传 `updateBusy` 与 `onPauseUpdate` | 6 |
| 8 | `gui/src/components/winui-shell.tsx` | `VersionUpdateBadge` 整颗点击切换 + hover 叠层交换 + Radix `Tooltip` + 右侧按需 `Check` 微按钮 | 2,7 |
| 9 | `gui/src/pages/application-page.tsx` | Updates 卡片补齐 `Pause` / `Resume`、暂停进度条、`downloading` 时禁用 `Check` | 2,7 |
| 10 | `test/ipc-contracts.test.ts`、`test/updater.test.ts`、`test/updater-scenario.ts`、`test/tray-controller.test.ts` | 补全契约、续传/回退/校验/退出清理、Paused 态 Check 与托盘菜单单测 | 1–5 |

---

## 1. `gui/electron/ipc-contracts.ts`（IPC 契约）

- 在 `ipcContracts` 的更新通道区（L215-219，紧邻 `"update:download"`）新增：
  ```ts
  "update:pause": contract(emptyRequest, updateStateSchema),
  ```
- 既有 `updateStateSchema`（L30-46）中 `status` 为 `z.string().min(1)`，`progress` 已包含 `percent`、`bytesPerSecond`、`transferred`、`total`，无需修改 schema 结构。

## 2. 类型与前端通信桥

1. **`gui/src/types.ts`**：
   - 将 `UpdateState.progress`（L96）扩展为与后端 `updateStateSchema` 对齐且兼容最小字段的写法：
     ```ts
     progress: {
       percent: number;
       bytesPerSecond?: number;
       transferred?: number;
       total?: number;
     } | null;
     ```
2. **`gui/src/desktop-api.ts`**：
   - 在 `HeimdallDesktopApi`（L103 `downloadUpdate()` 后）新增：
     ```ts
     pauseUpdate(): Promise<UpdateState>;
     ```
3. **`gui/electron/preload.cjs`**：
   - 在 `downloadUpdate`（L43）后新增：
     ```js
     pauseUpdate: () => ipcRenderer.invoke("update:pause"),
     ```
4. **`gui/src/mock-desktop-api.ts`**：
   - 在 `mock` 对象（L441 后）新增 `pauseUpdate: async () => idleUpdateState(),`，保持浏览器预览模式接口完整。

## 3. `gui/electron/updater.ts`（核心更新器改造）

### 3.1 新增状态与生命周期变量

- 新增内部状态结构：
  - `ActiveDownloadSession`：`{ version: string; controller: AbortController; pauseRequested: boolean; partPath: string; macCancelToken?: { cancel(): void } }`
  - `PausedDownloadContext`：`{ version: string; releaseName: string; releaseNotes: string; assetUrl: string; sha512?: string; partPath: string; expectedTotal: number; etag?: string; lastModified?: string }`
  - `sessionPartFiles = new Set<string>()`（追踪当次运行写过的 `.part` 路径，供切版本和退出时清理）
  - `mockDownloadControl`（记录 `pauseRequested`、`pausedPercent`、`cancelDelay` 回调）
- 编写纯清理 helper `cleanupPartFile(filePath)` 与全量清理 `cleanupSessionPartFiles()`（`rmSync(..., { force: true })` 忽略 ENOENT）。

### 3.2 `pauseUpdate()` 与 `disposeUpdater()`

- **导出 `pauseUpdate(): Promise<UpdateState>`**：
  - 若 `isMockUpdateEnabled`：若当前为 `"downloading"`，标记 `mockDownloadControl.pauseRequested = true` 并立即唤醒 `delay`，`await downloadPromise.catch(() => null)` 后返回 `updateState`。
  - 若 `!isUpdaterSupported` 或 `updateState.status !== "downloading"`：幂等返回当前 `updateState`。
  - 若 `isMacUpdaterSupported`：若存在 `activeDownload?.macCancelToken`，调用 `.cancel()`（`pauseRequested = true`），`await downloadPromise.catch(() => null)`，将状态平稳回到 `"available"`（`progress: null`, `error: ""`）。
  - 若 Windows：若存在 `activeDownload`，置 `activeDownload.pauseRequested = true` 并触发 `activeDownload.controller.abort()`；随后 **`await downloadPromise.catch(() => null)`**，确保底层 `WriteStream` 已完成 `end()` 与文件句柄释放后才返回状态 `"paused"`（`error: ""`、`progress.bytesPerSecond: 0`）。
- **导出 `disposeUpdater(): void`**：
  - 供 `main.ts` 的 `before-quit` 调用：若存在 `activeDownload`，将其 `pauseRequested = false` 并 `abort()`（同时取消 `macCancelToken` 若存在）；清除 `pausedDownload` 与 `pendingRelease`；同步遍历 `sessionPartFiles` 删除所有未完成 `.part` 文件（不动已校验落盘的 `windowsInstallerPath`）。

### 3.3 Windows 断点续传与全文件 `sha512` 校验

- 为便于在 `test/updater.test.ts` 中直接对本地 HTTP 服务器做集成测试，将下载执行逻辑抽为可接收可选依赖（`tempDir`、`fetchFn`、`release` 等）的导出函数（例如 `downloadWindowsAssetWithResume` / `downloadWindowsInstaller` 调用它，复用既有 `resolveWindowsLatestRelease` 的依赖注入风格）。
- **关键实现细节**：
  1. **路径隔离**：`partPath = join(tempDir, `${assetName}.part`)`，最终落盘 `destination = join(tempDir, assetName)`。只有完整校验通过后才 `rmSync(destination, { force: true })` + `renameSync(partPath, destination)`，更新 `windowsInstallerPath = destination`。
  2. **续传探测**：检查同 `version` / `assetUrl` / `sha512` 且磁盘 `existsSync(partPath)` 的 `existingBytes = statSync(partPath).size`。若 `existingBytes > 0`，请求头携带 `Range: bytes=${existingBytes}-`，并在存在 `etag` / `lastModified` 时附带 `If-Range`。
  3. **响应分支处理**：
     - **`206 Partial Content`**：解析 `Content-Range`（正则 `/^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i`）。校验 `start === existingBytes` 且（若 `total !== "*"` 且已知 `expectedTotal > 0`）`parsedTotal === expectedTotal`：
       - 通过：`createWriteStream(partPath, { flags: "a" })`，`transferred = existingBytes`，`total = parsedTotal > 0 ? parsedTotal : expectedTotal`。
       - 不匹配（或远端资源变化）：关闭该响应体、清理旧 `.part`，退回发起一次无 `Range` 的全量 GET 请求并用 `{ flags: "w" }` 重写。
     - **`200 OK`**：说明服务端不支持 Range 或 `If-Range` 判定资源已变更，强制 `{ flags: "w" }` 从字节 0 重新覆盖写入，`transferred = 0`。
     - **`416 Range Not Satisfiable`**：解析 `Content-Range: bytes */<total>`；若 `existingBytes === total && total > 0` 则直接跳过读流进入长度与 `sha512` 校验；否则删除 `.part` 退回无 `Range` 全量重下。
  4. **流结束与暂停区分**：
     - 读取循环中若捕获 `AbortError` 且 `session.pauseRequested === true`：跳出读取循环并**正常调用 `await endWriteStream(fileStream)`**，确保缓冲区全部刷盘关闭；保存 `pausedDownload`（含当前 `etag` / `lastModified`、`expectedTotal`、`partPath`），写 `updater_download_paused`（`info`）日志，发射 `status: "paused"` 且 `bytesPerSecond: 0` 的 `progress`。
     - 若非主动暂停（磁盘错误或 30 秒空闲超时）：`fileStream.destroy()` 并按既有逻辑报错。
  5. **速率与整文件校验**：
     - `emitDownloadProgress` 传入 `attemptTransferred` 与 `attemptStartedAt` 计算瞬时速度 `bytesPerSecond`，同时用总 `transferred` 与 `total` 计算 `percent`。
     - 字节长度校验通过后，若存在 `release.sha512`，调用 `computeFileSha512(partPath)`（`createReadStream` 管道至 `createHash("sha512")`）核对完整文件哈希；不通过则删除 `.part` 并报错。

### 3.4 `checkForUpdates()` 在 `downloading` 与 `paused` 态的处理

- 若 `downloadPromise` 非空或 `updateState.status === "downloading"`：直接返回当前 `updateState`（防止并发检查覆盖下载态）。
- 在 `checkForWindowsUpdates` / `checkForUpdates` / `checkForMockUpdate` 中支持从 `paused` 态发起检查：
  - 入口保存 `pausedSnapshot`（当 `updateState.status === "paused"` 时记录 `availableVersion`、`releaseName`、`releaseNotes`、`progress`、`pendingRelease`、`pausedDownload`）；
  - 设置 `status: "checking"` 时，若存在 `pausedSnapshot`，**保持 `availableVersion` 与 `progress` 不清空**，仅清 `error: ""`；
  - 检查返回：
    - 发现**新版本**（`version !== pausedSnapshot.availableVersion` 或 `sha512` 发生变化）且高于当前版本：调用 `cleanupPartFile(pausedSnapshot.pausedDownload?.partPath)`，清除 `pausedDownload`，写入新版本 `pendingRelease` 并切到 `status: "available"`（`progress: null`）。
    - 版本**未变**（`version === pausedSnapshot.availableVersion` 且 `sha512` 未变）：保留 `.part` 与 `pausedDownload`，恢复 `status: "paused"` 与原 `progress`，刷新 `lastCheckedAt` 与 `error: ""`。
    - **`not-available`**：清理 `.part` 与 `pausedDownload`，进入 `not-available`（`progress: null`）。
  - 检查**异常（catch）**：若存在 `pausedSnapshot`（且 `.part` 仍有效），**恢复 `status: "paused"`、`progress`、`pendingRelease` 与 `pausedDownload`**，仅把格式化错误写入 `error` 字段（不丢失用户断点）。
- **macOS 顺带兼容**：导入 `CancellationToken`（源自 `builder-util-runtime`，已在 `package-lock.json` 中由 `electron-updater@6.8.9` 锁定为 `9.7.0`），在 `downloadMacUpdate` 中创建并传给 `getAutoUpdater().downloadUpdate(cancellationToken)`；若取消抛出取消错误且 `pauseRequested` 为真，则回退到 `available` 并清 `progress`。

## 4. `gui/electron/tray-controller.ts`（托盘菜单）

- 新增导出纯函数 `buildTrayUpdateItems(updateState, handlers)`（或直接从 `buildTrayMenuTemplate` 测试），便于 `test/tray-controller.test.ts` 无需真实 Electron Tray 实例即可覆盖状态映射：
  - `available` → `{ label: \`Download update ${version}\`, click: handlers.onDownload }`
  - `downloading` → `{ label: \`Pause update download (${percent}%)\`, click: handlers.onPause }`（可点击！）
  - `paused` → `{ label: \`Resume update ${version} (${percent}%)\`, click: handlers.onDownload }`（可点击！）
  - `downloaded` → `{ label: \`Install update ${version}\`, click: handlers.onInstall }`
- `TrayControllerOptions` 新增 `pauseUpdate: () => Promise<unknown>;`。
- 修改 `runUpdateDownload()`：**移除 `setBusy("Downloading update...")` / `finally { setBusy(""); }`**，仅异步触发 `void downloadUpdate().catch(() => undefined)`；新增 `runUpdatePause()` 同样轻量触发 `void pauseUpdate().catch(() => undefined)`，避免下载期间遮蔽 Router 启停菜单项。

## 5. `gui/electron/main.ts`（主进程连线、节流与退出清理）

- 从 `./updater.ts` 补充导入 `disposeUpdater`、`pauseUpdate`。
- `createTrayController` 配置（L1641）传入 `pauseUpdate`。
- `registerIpcHandler("update:pause", pauseUpdate);`（加在 L1713 `"update:download"` 后；需与 `ipc-contracts.ts` 精确一一对应）。
- 改造 `handleUpdateStateChanged(state: UpdateState)`（L1375）：
  - 维护 `lastTrayUpdateStatus`、`lastTrayUpdatePercent`、`lastTrayUpdateAt`；
  - 状态发生迁移（如 `downloading` → `paused`）或非 `downloading` 状态变化时，立即 `trayController.updateMenu()`；
  - 持续 `downloading` 期间，仅当整数百分比变化且距上次托盘重建 `>= 1500ms` 时刷新，避免高频闪烁。
- `app.on("before-quit")`（L1811）中在 `disposeUpdaterLogging()` 之前调用 `disposeUpdater()`。

## 6. `gui/src/app-controllers.ts`（前端更新控制器）

- `useUpdateController`（L195-243）修改：
  - 不再把 `downloadAppUpdate` / `checkAppUpdate` / `pauseAppUpdate` 包入全局 `run(...)`（防止占用全局 `App.tsx` 的 `busy` 状态锁死其他页面功能或互相覆盖 `busy`）；改为内部维护局部 `const [updateBusy, setUpdateBusy] = useState<"" | "check" | "download" | "pause" | "install">("");`。
  - （注意保留 `run` 参数兼容或仅由 `installAppUpdate` 复用全局 `run("updateInstall", ...)`，避免无意义改动无关调用点。）
  - 新增 `pauseAppUpdate()`：防重入后调 `getDesktopApi().pauseUpdate()`，根据返回状态：
    - `paused` → `setToast("Update download paused.")`
    - `available` → `setToast("Update download cancelled.")`（macOS 降级）
    - `error` → `setToast(state.error || "Failed to pause update.", "error")`
  - 调整 `downloadAppUpdate()`：
    - 若正在下载中（`updateState.status === "downloading"` 或 `updateBusy === "download"`），直接 return；
    - `await getDesktopApi().downloadUpdate()` 返回后：若 `state.status === "paused"` 静默返回（由 `pauseAppUpdate` 发 toast）；若 `downloaded` / `error` 按 `updateToastForState` 提示。
  - 调整 `checkAppUpdate()`：
    - 调用前记录 `wasPaused = updateState.status === "paused"`；
    - 返回后优先检查 `state.error`（包括从 `paused` 失败恢复仍为 `paused` 且带 `error` 的情况）→ 弹 `"error"` toast；
    - 若 `wasPaused && state.status === "paused"` 且无错误 → `setToast(\`v${state.availableVersion} is still the latest version. Resume download when ready.\`)`；
    - 否则沿用 `updateToastForState`。
  - 返回对象新增 `updateBusy` 与 `pauseAppUpdate`。

## 7. `gui/src/App.tsx`

- 从 `./components/ui/tooltip.tsx` 导入 `TooltipProvider`，在最外层外壳包裹 `<TooltipProvider delayDuration={200}>...</TooltipProvider>`。
- 从 `useUpdateController` 解构 `updateBusy`、`pauseAppUpdate`（L205）。
- 分别传给 `<SchemeBTopChrome ... updateBusy={updateBusy} onPauseUpdate={pauseAppUpdate} />`（L1134 附近）与 `<AppSettingsPage ... updateBusy={updateBusy} onPauseUpdate={pauseAppUpdate} />`（L1243 附近）。

## 8. `gui/src/components/winui-shell.tsx`（标题栏胶囊与伴随 Check 按钮）

- 导入 `Pause`（来自 `lucide-react`）与 `Tooltip, TooltipContent, TooltipTrigger`（来自 `./ui/tooltip.tsx`）。
- `SchemeBTopChromeProps` 与 `VersionUpdateBadge` 新增 `updateBusy: string`、`onPauseUpdate: () => Promise<void>`。
- `VersionUpdateBadge`（L250-348）交互与样式实现：
  - 状态判定：
    - `isChecking = updateBusy === "check" || updateState.status === "checking"`
    - `isDownloading = updateState.status === "downloading"`
    - `isPaused = updateState.status === "paused"`
    - `isPausedChecking = isChecking && Boolean(updateState.availableVersion) && updateState.progress !== null`
    - `isPausing = updateBusy === "pause"`
    - `isInstalling = updateBusy === "install" || busy === "updateInstall"`
  - **主胶囊**：
    - `downloading`：整颗 `<button>` 移除 `disabled`（仅 `isPausing` 时禁用），点击调 `void onPauseUpdate()`；内部用 `grid place-items-center` 与 `col-start-1 row-start-1` 叠层实现 `group-hover` 零抖动切换：
      - 常态：`[Loader2 spin] v0.27.1 · 42%`
      - 悬停：`[Pause] Pause · 42%`
      - 外层包裹 `<Tooltip>`，`<TooltipContent side="bottom">` 显示 `Downloading ${nextLabel} (${percent}%) · Click to pause`。
    - `paused` / `isPausedChecking`：琥珀语义胶囊（`border-warning/35 bg-warning-soft/80 text-warning hover:bg-warning-soft`），整颗点击调 `void onDownloadUpdate()`（`disabled={isChecking || updateBusy === "download"}`）：
      - 常态：`[Pause] v0.27.1 · 42%`
      - 悬停：`[Play] Resume · 42%`
      - `<TooltipContent side="bottom">` 显示 `Download paused at ${percent}% · Click to resume ${nextLabel}`。
    - 其余状态（`idle` / `not-available` / `available` / `downloaded` / `error`）：保留现有视觉与点击行为。
  - **伴随极简 Check 圆钮**：
    - 当 `hasNewVersion && updateState.status !== "downloaded"`（或含 `downloaded`：若用户想在已下载完也重检也可保留，或仅 `available` / `downloading` / `paused` / `isPausedChecking` / 带版本 `error`）时，在主胶囊旁紧贴渲染 `size-5.5 rounded-full` 幽灵圆形 `<button>`（`<RefreshCw size={10.5} className={isChecking ? "animate-spin" : undefined} />`）；
    - `disabled={isDownloading || isChecking || isInstalling}`；
    - Tooltip 提示：`isDownloading ? "Pause download to check for updates" : "Check for newer updates"`。
    - 注意：使用 `<Tooltip>` 时避免同按钮上再挂原生 `title`，仅保留 `aria-label` 供无障碍识别，防止双提示重叠。

## 9. `gui/src/pages/application-page.tsx`（Updates 卡片）

- 导入 `Pause`、`Play`（来自 `lucide-react`）。
- `AppSettingsPageProps` 新增 `updateBusy: string` 与 `onPauseUpdate: () => void`。
- 状态派生：
  - `checking = status === "checking" || updateBusy === "check"`
  - `downloading = status === "downloading"`
  - `paused = status === "paused"`
  - `isPausedChecking = checking && Boolean(updateState.availableVersion) && updateState.progress !== null`
  - `showsNewVersion` 覆盖数组加入 `"paused"`（L77）。
  - 新增轻巧字节格式化 helper（如 `formatBytes(bytes)` → `MB`），在 `downloading` / `paused` 时若 `total > 0` 可在 `statusPhrase` 展示 `Downloading · 42% (45.2 / 108 MB)` / `Paused · 42% (45.2 / 108 MB)`。
- 按钮区（L212-229）：
  - `(status === "available" || (status === "error" && Boolean(updateState.availableVersion)))`：`Update` / `Retry` + `Check`（可用）
  - `downloading`：`<Button variant="outline" size="sm" onClick={onPauseUpdate} disabled={updateBusy === "pause"}><Pause size={12.5} /><span>Pause</span></Button>` + `Check`（`disabled={true}`，Tooltip/title `"Pause download before checking for updates"`）
  - `paused || isPausedChecking`：`<Button size="sm" onClick={onDownloadUpdate} disabled={checking || updateBusy === "download"}><Play size={12.5} /><span>Resume</span></Button>` + `Check`（可用，`disabled={checking}`）
  - `downloaded`：`Restart` + `Check`（可用）
- 进度条区（L232-239）：`(downloading || paused || isPausedChecking)` 时渲染进度条；`paused` 态使用柔和区分色（如 `bg-warning/75`）代替主色。

## 10. 测试补充

1. **`test/ipc-contracts.test.ts`**：增加 `parseIpcRequest("update:pause", [])` 与响应校验；现有全集匹配断言自动保证 `main.ts` 注册了 `update:pause`。
2. **`test/updater-scenario.ts` & `test/updater.test.ts`**：
   - Mock 场景测试：`downloading` → `pauseUpdate()` → `paused`（进度保留在 `(0, 100)`）→ `checkForUpdates()`（同版本保留 `paused` / 模拟新版切到 `available`）→ `downloadUpdate()` → `downloaded`。
   - Windows 本地 HTTP 断点续传单测（覆盖 `206` 续传 + 全文件 `sha512`、`200` 退回重下、`Content-Range` 不匹配重下、`416` 处理、`sha512` 校验失败清理 `.part`、`disposeUpdater()` 退出清理 `.part`）。
3. **`test/tray-controller.test.ts`**：补充对纯托盘菜单更新区块构建逻辑的断言，覆盖 `available`、`downloading`（可点击 Pause）、`paused`（可点击 Resume）、`downloaded` 四态及不隐藏 Router 启停项。

---

## 可能破坏的已有功能

| 风险点 | 说明 | 缓解措施 |
|--------|------|----------|
| `test/ipc-contracts.test.ts` 严格通道集合相等校验 | `ipcContracts` 键集合必须与 `main.ts` 的 `registerIpcHandler` 完全相等 | Step 1 与 Step 5 同批完成并立刻跑 `npm test` |
| `test/updater-scenario.ts` 现有 Mock 行为 | `await downloadUpdate()` 必须依然在下载完成/暂停/失败时才 resolve | 保留 `downloadUpdate()` 返回完整过程 Promise 的契约，仅在前端控制器解耦全局 `busy` |
| Windows 文件锁 (`EBUSY`) | 暂停后立刻点继续，若旧 `WriteStream` 未完全关闭会导致写入失败 | `pauseUpdate()` 内部必须 `await downloadPromise` 释放句柄后再返回 |
| `200 OK` 与 `206` 混用损坏安装包 | CDN 忽略 `Range` 返回完整包体时若误用追加写会导致安装器损坏 | 强校验响应码 `206` + `Content-Range` 偏移与总长 + 整文件 `sha512` |
| macOS `electron-updater` 导入风险 | `CancellationToken` 若未从 `builder-util-runtime` 正确导出会在运行时或 `tsc` 报错 | `package-lock.json` 显示锁定 `builder-util-runtime@9.7.0`；实现时先跑 `npm run check`（需依赖环境就绪）验证导出签名，必要时做运行时安全兜底 |
| 标题栏 `TooltipProvider` 与无边框拖拽 | 标题栏内新元素若不是 `<button>` 可能触发窗口拖拽拦截点击 | 伴随 Check 按钮使用标准 `<button>` 标签，继承 `index.css` 的 `-webkit-app-region: no-drag` |
| `preload.cjs` 无类型检查 | `node --check` 只检查语法，不校验方法名/通道拼写 | 对照 `desktop-api.ts` 与 `ipc-contracts.ts` 逐字核对 `pauseUpdate` / `"update:pause"` |

---

## 最容易出问题的步骤与备选方案

### 最容易出问题的步骤

**Step 3（`gui/electron/updater.ts` 的 Windows 断点续传与流关闭并发控制）**：
1. 暂停期间文件流不能直接 `destroy()`（可能丢失正在写入缓冲区的末尾字节），而要让读取循环退出后优雅 `end()` 落盘并等待句柄完全关闭，再让 `pauseUpdate()` 返回，否则快速「暂停 → 继续」极易在 Windows 上触发文件占用或字节错位；
2. HTTP `206` / `200` / `416` 分支切换以及 `paused` 态 `checkForUpdates()` 失败回滚时，必须在单测中用真实本地 HTTP 服务把每个分支跑通。

### 备选方案

1. **简化方案（退回纯取消重下）**：若后续发现部分网络代理或 GitHub CDN 频繁破坏 `Range` 校验，可保留相同的 UI 交互或把内部实现退回为直接中止并清理分片回到 `available`（不过目前设计本身就具备 `200`/异常回退全量重下的兜底，一般无需裁剪）。
2. **标题栏交互备选（单胶囊弹出 Popover）**：如果实际联调觉得胶囊旁多一颗 22px 小圆按钮仍不够简洁，可在 Step 8 将其改为胶囊悬停/右键菜单或 Popover；但会牺牲「整颗点击直达暂停/继续」的一步到位体验，当前主方案更佳。

---

## 测试 / 验证命令

```powershell
npm run check          # 全量 TypeScript 类型检查 + preload.cjs 等语法校验
npm test               # Node 单测与集成测试（含 ipc-contracts、updater、tray-controller）
npm run test:electron  # Electron 生命周期集成测试
npm run test:ci        # 完整 CI 套件（npm test && test:electron）
```

手动实机验证（开发环境）：
1. **`npm run gui:update`**（模拟更新）：
   - 点击标题栏胶囊 / 设置页 `Update` 开始下载 → 进度推进期间，测试：
     - 标题栏胶囊悬停显示 Pause 提示，整颗点击即暂停，且伴随小圆 Check 按钮在下载中禁用、暂停后亮起可点；
     - 暂停后点击设置页或标题栏 Check → 模拟检查完成且版本未变时保留进度与 `paused` 状态并弹出提示；若通过环境变量模拟新版本，应放弃旧进度切到新版 `available`；
     - 暂停后点击标题栏胶囊 / 设置页 `Resume` / 托盘 `Resume update` → 从已暂停百分比续跑到 100% 完成；
     - 下载中打开托盘菜单，确认 `Pause update download` 可点击且 `Stop/Restart Router` 菜单项依然可见可用；
     - 下载中或暂停时退出应用，确认系统临时目录下无残留 `.part` 文件。
2. **真实/本地代理 HTTP 打包验证**（可选，若本地执行打包测试）：验证真实 GitHub Release / 本地代理下的大文件暂停续传与 `sha512` 安装包启动。
