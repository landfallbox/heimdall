# 更新下载暂停与继续控制 — Intent

## 当前问题

目前应用内一旦点击更新下载，没有任何暂停、继续或取消手段，整个下载流程处于「只能等结束或等出错」的不可控状态：

- **主进程下载层**（`gui/electron/updater.ts`）：
  - Windows 端自定义 `fetchWithProxy` 流式下载仅在 30 秒无数据时触发空闲超时中断（`DOWNLOAD_IDLE_TIMEOUT_MS = 30000`），没有暴露任何手动中止/暂停控制；且直接通过 `createWriteStream(destination)` 覆盖写入临时文件，不支持断点续传。
  - macOS 端走 `electron-updater` 的 `autoUpdater.downloadUpdate()`，目前未接入取消控制。
  - 本地开发预览（`downloadMockUpdate`）同样顺序跑完，不支持中断。
- **IPC 通信契约**（`gui/electron/ipc-contracts.ts`、`gui/electron/preload.cjs`、`gui/src/desktop-api.ts`、`gui/src/mock-desktop-api.ts`）：仅暴露了 `update:getState`、`update:check`、`update:download`、`update:install`、`update:openReleasePage`，缺少暂停/继续控制通道。
- **顶部标题栏状态胶囊**（`gui/src/components/winui-shell.tsx` 的 `VersionUpdateBadge`）：进入 `downloading` 状态后按钮变为 `disabled`，只显示下载百分比，无法点击停止。
- **Application 设置页 Updates 卡片**（`gui/src/pages/application-page.tsx`）：开始下载后 `Update` 按钮直接消失，仅保留进度条与 `Check` 按钮（且下载中 `Check` 未禁用，误点可能与后台正在运行的下载任务产生状态覆盖）。
- **系统托盘右键菜单**（`gui/electron/tray-controller.ts`）：下载中仅展示不可点击的 `Downloading update XX%`；若从托盘发起下载，`runUpdateDownload` 还会通过 `busyAction` 长期占住菜单，导致下载期间托盘里的 Router 启停项暂时被替换隐藏。

当用户在网络较慢、代理异常或临时想中止更新时，只能等待 30 秒无数据超时报错，或者退出整个应用（同时中断正在运行的本地 Router）。

## 期望结果

为更新下载阶段补齐可控的「暂停 / 继续」闭环，并覆盖所有更新入口：

- **核心行为（暂停与继续）**：
  - **下载中（`downloading`）**：用户可随时触发暂停，立即中止当前网络请求与写入流；状态转为已暂停并保留当前已下载的进度信息。
  - **已暂停（`paused`）**：用户可触发继续下载：
    - **Windows**：保留当次应用运行期已写入的临时安装包分片，通过 HTTP `Range` 尝试从断点继续下载；若服务端不支持分段传输或校验信息不匹配，应能安全回退（如从头重新下载），并在完成后通过完整性校验（总字节数与 `sha512`）。
    - **macOS**：用户无测试设备，作为顺带兼容支持，Design 阶段自行选取稳妥方案（支持取消或降级为回到 `available` 状态）。
    - **Mock 模式（`gui:update`）**：同步支持暂停与继续，便于界面联调与场景测试。
- **全入口同步支持**：
  1. **Application 设置页 Updates 卡片**：下载中提供暂停按钮，暂停后提供继续按钮，并保留清晰的进度条与状态提示；`Check` 按钮仍在右侧并排保留。
  2. **顶部标题栏胶囊（`VersionUpdateBadge`）**：下载中与暂停态均采用**整颗胶囊点击**切换暂停/继续（不在胶囊内额外塞入其他图标）；鼠标悬停时提供明确的操作提示（告知用户点击会暂停或继续下载）。同时保证在 `available` / `paused` 等主胶囊不承担「检查更新」职责的状态下，标题栏仍以美观紧凑的方式保留触发 `Check` 更新的能力，具体交互样式在 Design 阶段确定。
  3. **系统托盘右键菜单**：下载中提供可点击的暂停/停止菜单项，暂停后提供继续下载菜单项；托盘触发下载不再用 `busyAction` 长期屏蔽 Router 的启停菜单项。
- **生命周期与检查更新（Check）策略**：
  - **仅当次运行有效**：暂停保留的未完成文件仅在当前应用运行周期内使用；应用退出时自动清理未完成的临时文件，不跨重启保留断点。
  - **下载中禁用 `Check`**：正在流式下载时禁用检查更新，避免状态与文件写入冲突。
  - **暂停期间允许 `Check`**：
    - 若检查到比当前已暂停版本**更新的版本**，自动放弃旧的已暂停分片与进度，切到新版本的 `available` 状态供用户重新下载；
    - 若线上最新版本**未变化**（仍等于当前已暂停版本），保留已有分片与进度，维持 `paused` 状态并提示用户可继续下载；
    - 若本地已不低于线上版本（`not-available`），清理旧分片并更新为 `not-available`。

## 受影响系统

- **主进程更新器**：`gui/electron/updater.ts`（扩展状态流、中止/暂停与断点续传逻辑、临时文件生命周期与退出清理、Mock 模式同步支持）
- **主进程与托盘**：`gui/electron/main.ts`（新增 IPC handler 注册、`before-quit` / 退出时清理临时下载文件）、`gui/electron/tray-controller.ts`（托盘菜单暂停/继续项及 `runUpdateDownload` 菜单行为调整）
- **IPC 契约与预加载层**：`gui/electron/ipc-contracts.ts`、`gui/electron/preload.cjs`、`gui/src/desktop-api.ts`、`gui/src/mock-desktop-api.ts`、`gui/src/types.ts`
- **GUI 前端**：`gui/src/app-controllers.ts`（`useUpdateController`）、`gui/src/App.tsx`、`gui/src/components/winui-shell.tsx`（`VersionUpdateBadge`）、`gui/src/pages/application-page.tsx`（Updates 卡片）
- **测试**：`test/updater.test.ts`、`test/updater-scenario.ts`、`test/tray-controller.test.ts`、`test/ipc-contracts.test.ts`、`test/desktop-api.test.ts`
- **下游**：不影响 Router HTTP 代理服务、配置持久化（`config.json`）、日志格式与用量统计。

## 数据 / 技术约束

- **状态与持久化**：不修改 `config.json` schema；更新状态仍为内存态，由主进程通过 `update:state` 事件推送至渲染进程并通知托盘刷新。
- **临时文件隔离与完整性校验**：
  - Windows 断点续传不能让未下完的半成品文件直接充当最终可安装 `.exe`（例如下载写入独立临时分片路径，校验全部通过后再确认落盘为可安装目标），以防异常退出或清理失败导致误安装损坏文件。
  - 暂停后重新恢复下载时，若采用 HTTP `Range` 从中间字节继续，原先流式创建的内存 `createHash("sha512")` 上下文已失效，需确保最终 `sha512` 校验覆盖完整文件（而非仅校验续传部分）。
  - 若上游 CDN/重定向返回不支持 `Range`（如返回 `200` 而非 `206`）或 `Content-Range` / 长度异常，必须安全截断重下，不能把整包拼接到旧分片末尾。
- **macOS 平台能力边界**：用户无 macOS 测试设备，macOS 仅作为顺带兼容支持；Design 阶段核查 `electron-updater`（`^6.8.9`）实际接口后自行选取最稳妥的兼容策略（如通过 `CancellationToken` 降级为取消并回到 `available` 状态），确保不阻塞 Windows 与 Mock 主路径。
- **IPC 契约校验**：新增或修改的 IPC 通道与 `updateStateSchema` 字段必须通过 `gui/electron/ipc-contracts.ts` 的 zod 校验。

## 明确不做的事

- 不做跨应用重启的断点续传持久化（退出应用即清理未完成的临时下载文件）
- 不支持在点击 `Restart` 启动静默安装器并进入退出安装流程后中断安装进程
- 不做多线程分片并发下载或下载速率限制
- 不修改更新版本检查（`checkForUpdates`）的源站解析与代理选择逻辑（沿用既有 `fetchWithProxy`）
- 不改动远程通知（`notifications`）横幅交互
- 不单独增加「彻底取消/重置」次级按钮（暂停后可通过退出自动清理，或在暂停态点 `Check` 发现新版时自动放弃旧下载）

## 已确认决策

1. **核心语义**：支持暂停与继续（Windows 保留当次运行临时文件并尝试断点续传；macOS 无测试设备，作为顺带兼容在 Design 阶段自行选用稳妥方案或降级为取消）。
2. **界面入口**：Application 设置页 Updates 卡片、顶部标题栏胶囊、系统托盘右键菜单三处同步支持。
3. **标题栏胶囊交互**：下载中/暂停时采用整颗胶囊点击切换状态（不在胶囊内部加额外图标），鼠标悬停时展示明确操作提示。
4. **生命周期与 `Check` 策略**：暂停进度仅当次运行有效，退出应用时清理未完成文件；下载中禁用 `Check`，暂停期间**允许 `Check`**（有新版则放弃旧分片重下，无新版则保留进度并提示继续下载）。
5. **标题栏完整功能与美观并重**：标题栏主胶囊保持整颗点击直达暂停/继续，同时以紧凑美观的方式保留触发 `Check` 的能力，避免出现暂停后标题栏失去检查更新功能的情况；具体界面形式由 Design 阶段结合前端样式统一设计。
