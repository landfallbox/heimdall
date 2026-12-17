# 更新下载暂停与继续控制 — Spec

> 依据已确认的 [intent.md](./intent.md)。本 spec 描述功能如何工作、数据如何流动、影响哪些系统、关键设计决策，以及安全 / 合规 / 性能疑点。

## 1. 功能如何工作

### 1.1 更新状态机扩展（新增 `paused`）

`UpdateState.status` 在现有值（`"unsupported" | "idle" | "checking" | "available" | "not-available" | "downloading" | "downloaded" | "installed" | "error"`）基础上新增 `"paused"`：

```
                   downloadUpdate()
  available ───────────────────────────► downloading ──► downloaded ──► installed
      ▲                                      │  ▲
      │  macOS 降级取消                      │  │
      ├──────────────────────────────────────┘  │ downloadUpdate()（Windows/Mock 续传）
      │                                         │
      │  pause 态 Check 发现更新版本            ▼
      └────────────────────────── paused ◄── pauseUpdate()
                                    │
                                    ├─ Check 版本未变 ──► 保持 paused（保留分片与进度）
                                    ├─ Check 无新版本 ──► 清理分片 → not-available
                                    └─ Check 网络失败 ──► 保持 paused（保留分片，error 置错误信息）
```

各动作在不同状态下的行为：

1. **`pauseUpdate()`（新 IPC `update:pause`）**：
   - 仅当 `status === "downloading"` 时执行中止；其他状态幂等返回当前 `updateState`。
   - **Windows**：标记当前下载会话为 `pauseRequested = true`，触发 `AbortController.abort()` 终止网络请求/流读取，正常刷新并关闭 `.part` 写入流（保留已写入字节），保留 `pausedDownload` 元数据与 `progress`（`bytesPerSecond` 归 `0`），状态切为 `"paused"`（`error: ""`）。写日志 `updater_download_paused`（`info`）。
   - **Mock 模式（`HEIMDALL_MOCK_UPDATE`）**：中止循环等待，记录当前已模拟的百分比，状态切为 `"paused"`（`bytesPerSecond: 0`）。
   - **macOS（顺带兼容）**：若构建时传入 `builder-util-runtime` 的 `CancellationToken`（`electron-updater@6.8.9` 原生支持取消而非 HTTP Range 续传），触发取消后清理状态并回退到 `"available"`（`progress: null`、`error: ""`），提示已取消；若底层未支持中断则等待任务自然收尾。
2. **`downloadUpdate()`（扩展既有 IPC `update:download`）**：
   - 当存在同版本未完成会话且状态为 `"paused"`（或上次出错保留了有效同版本 `.part`）时，携带断点信息继续下载；
   - 若正在 `"downloading"` 中重复调用，返回同一个 `downloadPromise`（幂等）；
   - 若版本已变更，清理旧 `.part` 后从头下载。
3. **`checkForUpdates()`（扩展既有 IPC `update:check`）**：
   - **下载中（`status === "downloading"`）**：主进程防御性直接返回当前 `updateState`（不覆盖正在进行的下载）；前端界面同步禁用 `Check`。
   - **已暂停（`status === "paused"`）**：允许执行检查。检查期间先暂存暂停上下文（`availableVersion`、`progress`、`pendingRelease`、`pausedDownload`），切到 `"checking"` 但**保留 `availableVersion` 与 `progress`** 供 UI 保持进度条不闪烁：
     - 发现**更新版本**（`resolved.version !== pausedVersion` 且高于当前安装版本）：清理旧 `.part` 与暂停上下文，更新 `pendingRelease`，进入新版本的 `"available"`（`progress: null`）。
     - 线上最新版本**仍是已暂停版本**（`resolved.version === pausedVersion`）：保留 `.part` 与暂停上下文，恢复为 `"paused"` 与原 `progress`，更新 `lastCheckedAt`。
     - 线上版本**不再高于当前版本**（`not-available`）：清理 `.part` 与暂停上下文，进入 `"not-available"`。
     - **检查请求失败**：不丢弃用户已下载的分片，恢复为 `"paused"` 与原 `progress`，并将格式化后的错误写入 `error`（前端据此弹出错误 toast；用户后续点击继续下载时自动清空 `error`）。

### 1.2 Windows 断点续传与临时文件隔离

在 `gui/electron/updater.ts` 的 `downloadWindowsInstaller` 中：

- **写入路径隔离**：下载过程不再直接写入最终可执行文件 `heimdall-Setup-<version>.exe`，而是写入同临时目录下的分片文件 `heimdall-Setup-<version>.exe.part`（`partPath`）。只有整包下载并完成全部校验后，才原子重命名为最终路径 `destination` 并设置 `windowsInstallerPath`。
- **HTTP Range 续传握手**：
  - 发起下载前检查内存中的 `pausedDownload`（同版本、同 `assetUrl`、同 `sha512`）与磁盘 `stat(partPath)`：
  - 若 `existingBytes > 0`，请求头携带 `Range: bytes=${existingBytes}-`，若上次响应保留了 `etag` 或 `lastModified`，附带 `If-Range`；
  - 响应 **`206 Partial Content`**：解析 `Content-Range`（`bytes <start>-<end>/<total>`），校验 `start === existingBytes` 且 `<total>` 与预期总字节一致；校验通过则以 `{ flags: "a" }` 追加写入，`transferred = existingBytes`、`total = <total>`；若校验不一致，关闭响应流并退回全量重下；
  - 响应 **`200 OK`**（服务端不支持 Range 或 `If-Range` 判定远端已变化）：以 `{ flags: "w" }` 从字节 0 重新覆盖写入，`transferred = 0`；
  - 响应 **`416 Range Not Satisfiable`**：若 `Content-Range` 显示 `existingBytes === total > 0`，直接进入长度与哈希校验；否则删除 `partPath` 并从头重新请求一次。
- **速率与校验准确性**：
  - 进度速率 `bytesPerSecond` 按**本次续传连接接收的字节数 / 本次连接耗时**计算，避免断点前字节拉高首秒速度显示；百分比按总进度 `transferred / total` 计算。
  - 长度校验通过后，若存在 `release.sha512`，对完整 `partPath` 文件流式计算一次全文件 `sha512`（不再依赖单次内存流 `hasher`），确保续传场景下的完整性与未暂停场景完全一致。校验失败则删除 `partPath` 并报错。
- **当次运行期清理**：
  - 应用退出时（`main.ts` 的 `before-quit` 事件）调用 `disposeUpdater()`：中止可能仍在进行的下载请求，并同步清理本次会话产生的所有未完成 `.part` 文件（不影响已完成校验并落盘的安装包，不跨重启保留断点）。

### 1.3 三个交互入口的 UI 设计

#### A. 顶部标题栏胶囊区域（`gui/src/components/winui-shell.tsx`）

采用「**整颗主胶囊直达状态切换 + 按需伴随极简 Check 圆钮**」的组合，兼顾整颗胶囊点击手感、功能完整与标题栏视觉均衡：

1. **主胶囊（`VersionUpdateBadge`）**：
   - `idle` / `not-available` / 无版本的 `error`：保持现状，点击触发 `Check`。
   - `available` / 带版本的 `error`：保持现状（`v0.27.1 → v0.28.0` / `Retry`），点击触发 `Download`。
   - **`downloading`**：
     - 取消 `disabled`，整颗胶囊可点击，点击触发 `onPauseUpdate()`；
     - 参照右侧 `Running → Stop` 按钮的 `group-hover` 叠层语言（CSS `grid col-start-1 row-start-1` 占位防抖动）：常态显示 `[Loader2] v0.27.1 · 42%`，鼠标悬停时图标切为 `Pause`、文案切为 `Pause · 42%`（底色轻微过渡提示可暂停）；
     - 配 Radix `Tooltip`（`side="bottom"`、`delayDuration={200}`，全局在 `App.tsx` 挂载 `TooltipProvider`），悬停清晰提示 `"Downloading v0.28.0 (42%) · Click to pause"`。
   - **`paused`**：
     - 整颗胶囊可点击，点击触发 `onDownloadUpdate()` 继续下载；
     - 样式采用柔和琥珀语义色（`border-warning/35 bg-warning-soft/80 text-warning`），常态显示 `[Pause] v0.27.1 · 42%`，悬停切为 `[Play] Resume · 42%`；
     - `Tooltip` 提示 `"Download paused at 42% · Click to resume v0.28.0"`。
   - **`checking`（从 `paused` 发起检查期间）**：若 `progress !== null && availableVersion`，主胶囊维持 `42%` 暂停外观（仅置 `disabled` 防重入），避免进度在检查瞬间闪没。
   - `downloaded`：保持现状（`Restart`）。
2. **右侧伴随的极简 `Check` 图标微按钮**：
   - **仅当主胶囊不再承担「点击检查」功能时出现**（即 `available`、`downloading`、`paused`、`downloaded`、带版本的 `error`，以及从 `paused` 进入的 `checking`）；在 `idle` / `not-available` 时不渲染，避免冗余。
   - 外观为 `size-5.5`（`22px × 22px`，与主胶囊 `h-5.5` 等高）极简圆形幽灵图标按钮，仅含 `<RefreshCw size={10.5} />`，与同栏右侧 `Settings` 圆形图标按钮风格统一，极低存在感且不挤压居中导航栏。
   - `downloading` 时置 `disabled` 并降不透明度（Tooltip 提示 `"Pause download to check for updates"`）；`paused` / `available` 等状态下可点击触发 `onCheckUpdate()`，检查时图标旋转（Tooltip 提示 `"Check for newer updates"`）。

#### B. Application 设置页 Updates 卡片（`gui/src/pages/application-page.tsx`）

- 按钮区始终保持「主动作按钮 + `Check` 按钮」清晰配对：
  - `available` / 带版本 `error`：`Update`（或 `Retry`） + `Check`（可用）。
  - **`downloading`**：显示 `Pause` 按钮（`variant="outline"` + `Pause` 图标，点击触发 `onPauseUpdate()`） + `Check`（**禁用**，`disabled`，Tooltip 提示需先暂停）。进度条正常显示，状态文案展示 `Downloading · 42%`（可扩展附带速度或已传/总大小，如 `45.2 / 108 MB`）。
  - **`paused`**：显示 `Resume` 按钮（主色按钮 + `Play` 图标，点击继续下载） + `Check`（**可用**，点击检查是否有更新版本；检查中显示 `Checking…`）。进度条**保持展示**（采用柔和暂停色调如 `bg-warning/75` 或 `bg-primary/50` 区分于活跃进度条），状态文案为 `Paused · 42%`。
  - `downloaded`：`Restart` + `Check`（可用）。

#### C. 系统托盘右键菜单（`gui/electron/tray-controller.ts`）

- **解除 `busyAction` 长期遮蔽**：`runUpdateDownload` 不再在下载全过程调用 `setBusy("Downloading update...")`（仅直接发起 `void downloadUpdate()`，由 `onUpdateState` 驱动菜单刷新），确保下载期间托盘中的 `Start/Stop/Restart Router` 菜单项始终可用。
- 菜单更新项映射：
  - `available`：`Download update <version>`（可点）
  - `downloading`：`Pause update download (<percent>%)`（可点，调用 `pauseUpdate()`）
  - `paused`：`Resume update <version> (<percent>%)`（可点，调用 `downloadUpdate()`）
  - `downloaded`：`Install update <version>`（可点，调用 `installUpdate()`）
- **托盘刷新限流**：当仅 `downloading` 百分比变化时（状态未切换），按整数百分比变化且至少间隔 ≥ 1.5–2 秒再重建托盘菜单；状态发生跳变（`available` ↔ `downloading` ↔ `paused` ↔ `downloaded` ↔ `error`）时立即刷新。

---

## 2. 数据如何流动

```
GUI（标题栏胶囊 / 设置页 Pause-Resume / Check）       托盘菜单（Pause / Resume）
        │                                                       │
        ▼ useUpdateController (gui/src/app-controllers.ts)      │
        │  - 本地 pendingAction 防连点（不再占用全局 App busy）   │
        ▼                                                       ▼
preload.cjs (update:download / update:pause / update:check)   main.ts
        │                                                       │
        └───────────────► ipc-contracts.ts 校验 ◄───────────────┘
                                  │
                                  ▼
                         gui/electron/updater.ts
                           ├─ activeDownload (AbortController + pauseRequested + partPath)
                           ├─ pausedDownload (version + partPath + etag/lastModified + total)
                           ├─ downloadWindowsInstaller() ← Range 续传 / .part 写入 / 全文件 sha512
                           ├─ checkForUpdates() ← paused 态比对新旧版本，决定放弃旧分片或保留进度
                           └─ broadcastUpdateState()
                                  ├──► webContents.send("update:state", state) → 渲染层 UI
                                  └──► onUpdateState listener → main.ts → trayController.updateMenu()
```

### 控制器与 Toast 反馈流（`gui/src/app-controllers.ts`）

- `useUpdateController` **不再把长时间的 `downloadUpdate()` 包进全局 `App.tsx` 的 `run("updateDownload", ...)`**：
  - 避免漫长下载期间全局 `busy !== ""` 锁死无关功能（如 `application-page.tsx` 的 Data directory `Change…` 按钮）；
  - 避免用户进行保存配置、启停 Router 时 `run()` 的 `finally { setBusy("") }` 覆盖状态；
  - 避免 `downloadAppUpdate()` 与 `pauseAppUpdate()` 并发等待时互相清理全局 `busy`。
- 取而代之：
  - `useUpdateController` 维护轻量本地状态 `updateActionBusy`（仅在 IPC 调用瞬间防连点，如 `"pause"` / `"check"` / `"install"`；`downloading` 本身直接由权威的 `updateState.status === "downloading"` 驱动）。
  - `pauseAppUpdate()` 调用 `getDesktopApi().pauseUpdate()`：
    - 若主进程返回 `paused` → toast `"Update download paused."`；
    - 若 macOS 降级回到 `available` → toast `"Update download cancelled."`。
  - `downloadAppUpdate()` 调用 `getDesktopApi().downloadUpdate()`：
    - 若最终返回 `paused`（说明由用户主动暂停终止），**不弹出错误或重复 toast**；
    - 若返回 `downloaded` → toast `"Update downloaded. Restart to update."`；
    - 若返回 `error` → 弹出错误 toast。
  - `checkAppUpdate()` 调用前记录 `wasPaused` 与 `previousVersion`：
    - 返回 `paused` 且 `state.error` 非空 → 弹出错误 toast（提示检查失败，但分片与暂停状态已保留）；
    - `wasPaused` 且返回 `paused` 且无错误 → toast `"vX.Y.Z is still the latest version. Resume download when ready."`；
    - 返回 `available`（包括从暂停态发现新版本而替换旧分片） → toast `"Version X.Y.Z is available."`。

---

## 3. 影响哪些系统

| 系统 | 文件 | 改动摘要 |
|------|------|----------|
| 主进程更新器 | `gui/electron/updater.ts` | 新增 `paused` 状态流、`pauseUpdate()`、`disposeUpdater()`；Windows `.part` 隔离写入 + HTTP `Range` / `If-Range` 断点续传 + 全文件 `sha512` 校验；`paused` 态 `checkForUpdates()` 版本比对与状态保留/清理；macOS `CancellationToken` 兼容取消；`downloadMockUpdate` 暂停/续传支持 |
| 主进程与生命周期 | `gui/electron/main.ts` | 注册 `update:pause` IPC handler；向 `createTrayController` 传入 `pauseUpdate`；`handleUpdateStateChanged` 对高频下载进度做托盘菜单节流刷新；`before-quit` 中调用 `disposeUpdater()` 同步清理未完成 `.part` 文件 |
| 系统托盘 | `gui/electron/tray-controller.ts` | 注入 `pauseUpdate`；`updateMenu()` 增加 `downloading` 可点击暂停、`paused` 可点击继续；移除 `runUpdateDownload` 的长期 `setBusy` 遮蔽 |
| IPC 契约与桥 | `gui/electron/ipc-contracts.ts`、`gui/electron/preload.cjs`、`gui/src/desktop-api.ts` | 新增 `"update:pause"` 契约与 `pauseUpdate()` 暴露方法 |
| 类型与 Mock | `gui/src/types.ts`、`gui/src/mock-desktop-api.ts` | `UpdateState.progress` 补齐可选/完整数值字段（`bytesPerSecond`、`transferred`、`total`）；浏览器 mock 补齐 `pauseUpdate` 方法 |
| GUI 控制器与入口 | `gui/src/app-controllers.ts`、`gui/src/App.tsx` | `useUpdateController` 新增 `pauseAppUpdate`、解除对全局 `busy` 的长占用、细化 `paused`/Check/Error toast 逻辑；`App.tsx` 挂载 `TooltipProvider` 并传递 `onPauseUpdate` |
| 标题栏与设置页 UI | `gui/src/components/winui-shell.tsx`、`gui/src/pages/application-page.tsx` | `VersionUpdateBadge` 支持整颗点击暂停/继续、`group-hover` 状态互换、Radix `Tooltip` 提示及右侧按需极简 `Check` 图标按钮；设置页 Updates 卡片支持 `Pause` / `Resume`、保留暂停进度条并在 `downloading` 时禁用 `Check` |
| 测试 | `test/updater.test.ts`、`test/updater-scenario.ts`、`test/tray-controller.test.ts`、`test/ipc-contracts.test.ts` | 覆盖 Windows 断点续传（206 续传、200 回退重下、416 处理、全文件 sha512 校验）、暂停态 Check（同版本保留/新版替换/失败保留）、Mock 场景暂停继续、托盘菜单生成与 IPC 契约校验 |

**不受影响**：Router 核心代理转发（`src/`）、`config.json` schema 与配置读写、日志格式、用量统计、VS Code 同步与远端通知弹窗。

---

## 4. 关键设计决策

- **D1 — 写入 `.part` 临时文件而非直接写目标 `.exe`**：未下载完的文件不能直接留在最终安装路径，避免极端异常退出后被误当作完整安装包；全部字节到位且全文件 `sha512` 校验通过后再重命名为 `.exe`。
- **D2 — 续传后重算整文件 `sha512`**：放弃在断点前保存序列化哈希中间态（Node `crypto` Hash 不支持跨暂停序列化内部状态），直接在字节流闭合后流式扫描一次 `.part` 文件计算 `sha512`。逻辑简单、无状态偏差风险，100MB 级文件耗时仅数十毫秒。
- **D3 — 标题栏「整颗主胶囊 + 极简圆形 Check 微按钮」**：主胶囊不堆叠内部按钮，点击整颗切换下载/暂停/继续（与右侧 `Running/Stop` 按钮统一的 `group-hover` 悬停反馈）；仅当主胶囊处于非 Check 语义状态时，右侧紧贴一个 `22px` 圆形 `RefreshCw` 微按钮，既保住完整 Check 能力又不破坏标题栏简洁与居中导航对称。
- **D4 — 下载控制从全局 `App.tsx` `busy` 解耦**：长耗时下载不占用全局 `busy` 锁，避免阻塞设置页 Data directory 变更或与保存/Router 启停互斥。
- **D5 — macOS 顺带降级为取消**：鉴于无 macOS 测试环境且 `electron-updater` 不原生暴露 HTTP Range 暂停，采用 `CancellationToken` 取消并回到 `available`，不引入复杂自研 macOS 下载器以防破坏签名校验与 Squirrel.Mac 更新流。

---

## 5. 安全 / 合规 / 性能疑点

- **安全性与安装包完整性**：
  - 断点续传最主要的风险是「远端 release 资产被替换或 CDN 返回非分段 `200` 响应导致前后字节拼接损坏」。本设计通过三重防线阻断：**`If-Range` + `206` 状态码强制校验 + `Content-Range` 起始偏移与总长匹配**、**异常时截断重下**、以及**整包 `sha512` 校验通过后才重命名为可执行 `.exe`**，不会启动损坏的安装包。
  - 新增 IPC `update:pause` 同样走 `main.ts` 的 `registerIpcHandler`（校验 `event.sender === mainWindow.webContents`）及 `ipc-contracts.ts` zod 校验，无额外输入参数面。
- **并发与竞态**：
  - **快速连点「暂停 → 继续」**：若暂停后不等待流关闭就立刻开启下一次 `createWriteStream(partPath, { flags: "a" })`，Windows 上会触发文件句柄占用或写入交错。因此 `pauseUpdate()` 必须 `await` 当前收尾中的 `downloadPromise` 彻底释放文件句柄后再完成返回，且 `downloadUpdate()` 入口也检查活跃流是否正在收尾。
  - **`downloading` 态并发 `checkForUpdates()`**：UI 禁用 `Check` 的同时，主进程 `checkForUpdates()` 在 `downloadPromise` 非空时直接早退返回当前 `updateState`，双保险防止状态覆盖。
- **性能与系统资源**：
  - `before-quit` 中执行同步 `rmSync` 仅清理当前会话记录的临时 `.part` 路径（单文件 unlink），耗时微秒级，不阻塞退出。
  - 托盘菜单在高频 `250ms` 下载进度推送期间做节流（仅整数百分比变化且 ≥ 1.5s–2s 或状态迁移时重建原生菜单），避免 Windows 托盘菜单高频重绘导致右键交互卡顿或闪烁。
  - 渲染层 `Tooltip` 使用既有 `@radix-ui/react-tooltip`（无新依赖），标题栏内所有可交互元素均位于 `<button>` 标签内，天然继承 `.titlebar-strip button { -webkit-app-region: no-drag }`，不会影响无边框窗口拖拽。
