# 小屏幕 UI 缩放（方案 A）— Plan

> 依据已确认的 [spec.md](./spec.md) 与 [intent.md](./intent.md)。本 plan 列出新增/修改文件、实现顺序、可能影响或破坏的已有功能、最容易出问题的步骤与备选方案，以及验证命令。**计划批准前不修改任何业务代码。**

## 0. 实现顺序总览

遵循**自底向上 + 主进程/契约配对**原则，确保 `npm run check` 与 `npm test` 在阶段边界可随时验证；注意项目 `tsconfig.json` 启用了 `"erasableSyntaxOnly": true`，所有 `.ts` 文件仅使用可擦除语法（禁 `enum` / 参数属性 / `namespace`）并保留 `.ts` 导入扩展名：

| # | 文件 | 动作 | 依赖 |
|---|------|------|------|
| 1 | `src/ui-scale.ts` | **新增** 共享缩放常量、Auto 判定、跳档与工作区钳制纯函数 | 无 |
| 2 | `src/config.ts` | `NormalizedAppConfig` / `DEFAULT_CONFIG` / `configSchema` / `normalizeConfig` 接入 `uiScale` | 1 |
| 3 | `gui/src/config-draft.ts` | `Draft` / `Config` / `ConfigInput` / `toDraft` / `toConfig` 接入 `uiScale` | 1 |
| 4 | `gui/src/ui-scale.ts` | **新增** 渲染层缩放控制器（`--ui-zoom`、浏览器预览 CSS `zoom`、URL 首帧解析） | 1 |
| 5 | `gui/electron/ipc-contracts.ts` | 新增 `app:setUiScale`、`app:getUiScale` 与事件 `app:uiScaleChanged` 契约 | 1 |
| 6 | `gui/electron/preload.cjs` | 暴露 `setUiScale`、`getUiScale`、`onUiScaleChange` | 5 |
| 7 | `gui/src/desktop-api.ts` | `HeimdallDesktopApi` 接口补充对应类型声明 | 1, 3 |
| 8 | `gui/electron/main.ts` | 建窗工作区尺寸/最小尺寸 `800×540`、首帧与运行时 `setZoomFactor`、标题栏补偿、跨屏 `auto` 重算、注册 IPC handler（**与步骤 5 同批完成**） | 1, 2, 5 |
| 9 | `gui/src/main.tsx` | React 挂载前调用 `initUiScale(...)` | 4 |
| 10 | `gui/src/index.css` | 取消 `body` `1040×700` 硬锁、设置高度传递、`titlebar-strip` 按 `--ui-zoom` 反向留白 | 4 |
| 11 | `gui/src/components/winui-shell.tsx` | 顶部居中导航 `< 1020px` 回落为 flex 排列防重叠 | 无 |
| 12 | `gui/src/pages/logs-page.tsx`、`gui/src/pages/upstreams-page.tsx` | 窄视口 / 放大状态下列表与多栏横向滚动防裁切 | 无 |
| 13 | `gui/src/App.tsx` | 接入 `uiScale` 状态、快捷键与滚轮监听、350ms 防抖与串行保存队列、订阅握手、`h-full` 与 `overflow-auto` | 3, 4, 7 |
| 14 | `gui/src/pages/application-page.tsx` | Appearance 卡片新增 `Interface scale` 分段控件及当前生效百分比提示 | 3, 13 |
| 15 | `gui/src/mock-desktop-api.ts` | `MockConfig.app` 补 `uiScale`，实现内存版 `setUiScale` / `getUiScale` / `onUiScaleChange` | 1, 7 |
| 16 | `config.example.json` | `app` 节补充 `"uiScale": "auto"` | 无 |
| 17 | `test/ui-scale.test.ts`（**新增**）、`test/config-draft.test.ts`、`test/ipc-contracts.test.ts`、`package.json` | 补全单测、契约校验，并在 `package.json` `test` 脚本接入 `test/ui-scale.test.ts` | 1, 2, 3, 5, 8 |

---

## 1. 各步修改详情

### 1.1 `src/ui-scale.ts`（**新增**）
- 定义并导出：
  - `UI_SCALE_MODES = ["auto", "90", "100", "110", "125", "150"] as const` 与 `type UiScaleMode = (typeof UI_SCALE_MODES)[number]`
  - `UI_SCALE_PRESETS = [90, 100, 110, 125, 150] as const` 与 `type UiScalePresetPercent = (typeof UI_SCALE_PRESETS)[number]`
  - `normalizeUiScale(value: unknown): UiScaleMode`（非法/缺失回退 `"auto"`）
  - `resolveAutoUiScalePercent(workArea: { width: number; height: number }): UiScalePresetPercent`：
    - `width >= 1720 && height >= 960` → `100`
    - `width < 1360 || height < 760` → `110`
    - 其余 → `125`
  - `resolveEffectiveUiScalePercent(mode: UiScaleMode, workArea: { width: number; height: number }): UiScalePresetPercent`
  - `stepUiScale(currentMode: UiScaleMode, effectivePercent: number, direction: "in" | "out" | "reset"): UiScaleMode`（`reset` 返回 `"auto"`；`in`/`out` 按 `effectivePercent` 在 `UI_SCALE_PRESETS` 找下一档/上一档并钳制边界，自动退出 `"auto"`）
  - `clampWindowBoundsToWorkArea(workArea)`：以目标 `1240×820`、最小 `800×540` 为基准，先按 `workArea` 钳制 `minWidth` / `minHeight`，再按 `workArea - 24`（不足时贴合 `workArea`）计算居中 `x, y, width, height`。

### 1.2 `src/config.ts`
- 从 `./ui-scale.ts` 导入并再导出 `type UiScaleMode`，以及 `UI_SCALE_MODES`、`normalizeUiScale`。
- `NormalizedAppConfig` 增加 `uiScale: UiScaleMode;`。
- `DEFAULT_CONFIG.app` 增加 `uiScale: "auto",`。
- `uiScaleSchema = z.enum(UI_SCALE_MODES)`；`configSchema.app` 增加 `uiScale: uiScaleSchema.default(DEFAULT_CONFIG.app.uiScale),`。
- `normalizeConfig` 的 `app` 返回对象增加 `uiScale: normalizeUiScale(app.uiScale),`。

### 1.3 `gui/src/config-draft.ts`
- 从 `../../src/ui-scale.ts` 导入并再导出 `normalizeUiScale`、`type UiScaleMode`。
- 在 `Draft["app"]`（L85）、`Config["app"]`（L130）、`ConfigInput["app"]`（L149）及 `defaultDraft.app`（L162）补充 `uiScale` 字段（默认 `"auto"`）。
- 在 `toDraft`（L311-316）与 `toConfig`（L343-348）同步 `uiScale: normalizeUiScale(...)`。

### 1.4 `gui/src/ui-scale.ts`（**新增**）
- 参照 `gui/src/theme.ts` 模式，集中管理渲染层缩放：
  - 状态：`currentMode: UiScaleMode = "auto"`、`effectivePercentFromMain: number | null = null`、`currentEffectivePercent: number = 100`、`resizeBound = false`。
  - 环境判定：`isElectronPreload()` 检查 `Boolean((window.heimdall as { __heimdallPreload?: boolean } | undefined)?.__heimdallPreload)`。
  - `applyUiScale(mode, effectiveOverride?)`：计算最终 `effectivePercent`（Electron 下优先采用 `effectiveOverride ?? effectivePercentFromMain`，缺省时用 `resolveEffectiveUiScalePercent` 兜底；浏览器下用 `window.screen.availWidth/availHeight` 或 `window.innerWidth/innerHeight`）；同步写入 `document.documentElement.style.setProperty("--ui-zoom", String(effectivePercent / 100))`；**仅在非 Electron 环境**写 `document.documentElement.style.zoom`（`100` 时置空字符串 `""`）。
  - `setKnownUiScaleFromMain(mode, effectivePercent)`：更新主进程推送的权威值并立即重应用。
  - `initUiScale(mode, effectiveOverride?)`：首帧应用，并在浏览器环境挂载单次 `window.addEventListener("resize", ...)`（`currentMode === "auto"` 时重算）。
  - `readInitialUiScaleFromUrl()` / `readInitialEffectiveScaleFromUrl()`：白名单解析 `?uiScale=` 与 `?effectiveScale=`。

### 1.5 `gui/electron/ipc-contracts.ts`、`gui/electron/preload.cjs`、`gui/src/desktop-api.ts`
- `ipc-contracts.ts`：
  - 引入 `UI_SCALE_MODES`、`UI_SCALE_PRESETS`；定义 `uiScaleSchema = z.enum(UI_SCALE_MODES)` 与 `effectiveScaleSchema = z.number().int().refine((n) => (UI_SCALE_PRESETS as readonly number[]).includes(n))`。
  - `ipcContracts` 新增 `"app:setUiScale"` 与 `"app:getUiScale"`。
  - `ipcEventContracts` 新增 `"app:uiScaleChanged"`（`z.object({ mode: uiScaleSchema, effectivePercent: effectiveScaleSchema })`）。
- `preload.cjs`：暴露 `setUiScale: (uiScale) => ipcRenderer.invoke("app:setUiScale", uiScale)`、`getUiScale: () => ipcRenderer.invoke("app:getUiScale")`、`onUiScaleChange`（订阅 `"app:uiScaleChanged"` 并返回退订函数）。
- `desktop-api.ts`：`HeimdallDesktopApi` 补充上述三个方法的 TypeScript 类型签名。

### 1.6 `gui/electron/main.ts`（与步骤 1.5 同批完成）
- 顶部从 `"electron"` 补充导入 `screen`；从 `../../src/ui-scale.ts` 导入 `clampWindowBoundsToWorkArea`、`normalizeUiScale`、`resolveEffectiveUiScalePercent`、`type UiScaleMode`、`type UiScalePresetPercent`。
- 新增模块状态：`let shellUiScale: UiScaleMode = "auto"`、`let effectiveUiScalePercent: UiScalePresetPercent = 100`、`let uiScaleSyncTimer: NodeJS.Timeout | null = null`。
- `updateTitleBarOverlay()`：按 `effectiveUiScalePercent / 100` 计算 `height = Math.round(50 * zoomFactor)` 传入 `setTitleBarOverlay`；macOS 下若 `typeof mainWindow.setWindowButtonPosition === "function"`，同步调整垂直居中 `{ x: 18, y: Math.max(10, Math.round((50 * zoomFactor - 14) / 2)) }`。
- `applyWindowUiScale({ notifyRenderer })`：通过 `screen.getDisplayMatching(mainWindow.getBounds())` 解析目标 `workAreaSize`，得出 `nextPercent`，仅当首次或变化时更新 `mainWindow.webContents.setZoomFactor(nextPercent / 100)`、调用 `updateTitleBarOverlay()`，并在 `notifyRenderer` 为 `true` 时向 `webContents.send("app:uiScaleChanged", { mode: shellUiScale, effectivePercent: nextPercent })`。
- `createWindow()`：
  - 使用 `screen.getDisplayNearestPoint(screen.getCursorScreenPoint())`（兜底 `screen.getPrimaryDisplay()`）与 `clampWindowBoundsToWorkArea(display.workArea)` 设置 `x, y, width, height, minWidth, minHeight`。
  - 计算首帧 `effectiveUiScalePercent`，在 `titleBarOverlay` 初始化即使用缩放后高度；加载 URL/file 前及 `webContents.once("dom-ready", ...)` 设置 `webContents.setZoomFactor(effectiveUiScalePercent / 100)`。
  - 在 URL / `loadFile` query 中注入 `uiScale` 与 `effectiveScale`。
  - 绑定窗口事件（`moved`、`maximize`、`unmaximize`、`restore`，以及 120ms 防抖 `move`）和 `screen` 监听器（`display-metrics-changed`、`display-added`、`display-removed`），并在 `mainWindow.once("closed", ...)` 清理定时器与 `screen` 监听器。
- `app.whenReady()`：`loadConfig()` 后在 `createWindow()` 前赋值 `shellUiScale = normalizeUiScale(config.app.uiScale)`。
- 注册 `registerIpcHandler("app:setUiScale", ...)` 与 `registerIpcHandler("app:getUiScale", ...)`。

### 1.7 `gui/src/main.tsx`、`gui/src/index.css`、`gui/src/components/winui-shell.tsx`
- `main.tsx`：紧邻 `initTheme(...)` 调用 `initUiScale(readInitialUiScaleFromUrl(), readInitialEffectiveScaleFromUrl())`。
- `index.css`：
  - 设 `html, body, #root { height: 100%; }`；去掉 `body` 上的 `min-width: 1040px; min-height: 700px;` 改为 `min-width: 0; min-height: 0;`。
  - `.electron-shell:not(.platform-mac) .titlebar-strip` 改为 `padding-right: calc(148px / var(--ui-zoom, 1));`；`.electron-shell.platform-mac .titlebar-strip` 改为 `padding-left: calc(78px / var(--ui-zoom, 1));`。
- `winui-shell.tsx`：将 `<nav>` 的 `absolute left-1/2 -translate-x-1/2` 改为 `min-[1020px]:absolute min-[1020px]:left-1/2 min-[1020px]:-translate-x-1/2`，外层 `.titlebar-strip` 加 `gap-2`，保证窄 CSS 视口下居中导航退入 flex 正常流而不压住更新徽章或启停/设置按钮。

### 1.8 `gui/src/pages/logs-page.tsx` 与 `gui/src/pages/upstreams-page.tsx`
- `logs-page.tsx`：左侧日志表格加 `overflow-x-auto` 包裹（内部表头与行共享 `min-w-[680px]` 容器）；右侧 `aside` 详情面板宽度改为 `w-[310px] xl:w-[356px]`。
- `upstreams-page.tsx`：主列包容器（`mx-auto ... px-7 py-5`）支持 `overflow-x-auto`（或在 `trackRef` 父级允许窄于最小多栏内宽和时横向滚动），防止三栏同时展开且页面放大至 `150%` 时第三栏被裁切。

### 1.9 `gui/src/App.tsx` 与 `gui/src/pages/application-page.tsx`
- `App.tsx`：
  - `.app-shell` 由 `h-screen` 改为 `h-full`；非全高分栏页面的 `<main>` 子容器由 `overflow-y-auto` 改为 `overflow-auto`。
  - 维护 `persistedDraftRef`、`configRevisionRef` 与串行写盘队列 `enqueueAppSave`（防止 `setAppSetting` 与防抖后的快捷键/滚轮写盘竞争 `revision`）。
  - 新增 `useEffect` 订阅 `onUiScaleChange` 并调用 `getUiScale()` 回放握手；`loadState()` 读取后调用 `applyUiScale(loadedDraft.app.uiScale)` 并同步 `api.setUiScale(loadedDraft.app.uiScale)`。
  - 扩展 `setAppSetting` 支持 `"uiScale"`（点击 Settings 控件立即入队保存，并取消尚未触发的防抖定时器；失败时回滚）；新增快捷键（`keydown` capture）与滚轮（`wheel` passive:false capture，累计 `deltaY >= 40` + `120ms` 冷却）全局监听，触发 `stepUiScale` 后立即应用并 350ms 防抖入队保存。
  - 向 `AppSettingsPage` 传入 `effectiveUiScalePercent`。
- `application-page.tsx`：
  - Appearance 卡片内新增 `Interface scale` 行：包含 `SegmentedControl<UiScaleMode>`（`Auto / 90% / 100% / 110% / 125% / 150%`）及当前实际生效百分比文本（如 `Current: 125% (Auto)`）。

### 1.10 `gui/src/mock-desktop-api.ts`、`config.example.json` 与测试
- `mock-desktop-api.ts`：`MockConfig["app"]` 与默认 `config.app` 加 `uiScale: "auto"`；实现内存态 `setUiScale`、`getUiScale`、`onUiScaleChange`（依赖 `window.resize` 在 `auto` 时通知回调）。
- `config.example.json`：`app` 节补充 `"uiScale": "auto"`。
- 测试：
  - 新增 `test/ui-scale.test.ts` 并加入 `package.json` 的 `"test"` 脚本。
  - 更新 `test/config-draft.test.ts` 与 `test/ipc-contracts.test.ts`。

---

## 2. 影响面与可能破坏的已有功能

| 风险点 | 说明 | 缓解措施 |
|---|---|---|
| `test/ipc-contracts.test.ts` 强一致校验 | 该测试扫描 `main.ts` 的 `registerIpcHandler(...)` 与 `webContents.send(...)`，必须与 `ipcContracts` / `ipcEventContracts` 完全匹配 | 步骤 5（契约）与步骤 8（`main.ts`）同批修改，并立刻跑 `npm test` 验证 |
| `setZoomFactor` 与 CSS `zoom` 双重缩放 | 若渲染层误判环境在 Electron 中也写了 CSS `zoom`，会导致界面被放大两次 | 在 `gui/src/ui-scale.ts` 严格以 `window.heimdall?.__heimdallPreload === true` 为唯一分水岭 |
| 快捷键/滚轮连续触发导致 `CONFIG_CONFLICT` | `config-store.ts` 会校验 `expectedRevision`，并发写盘会直接报错 | 在 `App.tsx` 统一使用串行保存队列 + `persistedDraftRef` / `configRevisionRef` + `350ms` 防抖 |
| 放宽 `body` 最小尺寸后的布局回归 | 取消 `1040×700` 强制兜底后，个别未加 `min-w-0` 的旧容器或表格可能在窄窗口挤压错位 | 同步检查并补齐 `winui-shell.tsx`、`logs-page.tsx`、`upstreams-page.tsx` 与 `overflow-auto` |
| Windows `titleBarOverlay` 与放大错位 | 原生控制按钮不随 web Zoom 缩放；仅改 `zoomFactor` 会导致按钮区域矮于或越过顶栏 | 主进程同步缩放 `setTitleBarOverlay.height` + CSS `calc(... / var(--ui-zoom))` 反向保护水平留白 |
| `electron-lifecycle.test.ts` 建窗断言 | 若旧 E2E 依赖固定窗口尺寸或阻塞超时，小屏钳制需不破坏 `ready-to-show` 流程 | 保持 `show: false` + `rendererReady` 逻辑不变，完成后跑 `npm run test:ci` 验证 |

**不受影响**：router 代理转发逻辑（`src/server.ts`）、VS Code 模型同步、Usage 统计聚合、系统托盘菜单与原生对话框字体。

---

## 3. 最容易出问题的步骤与备选方案

### 最容易出问题的步骤
**步骤 8（`gui/electron/main.ts` 窗口首帧缩放、跨屏监听与 `titleBarOverlay` 联动）+ 步骤 13（`App.tsx` 快捷键/滚轮与串行保存状态同步）**：
1. **Electron 首帧缩放时机**：在部分 Electron 版本中，如果在 `loadURL` / `loadFile` 之前调用 `setZoomFactor` 可能在导航提交时被重置为默认倍率；若只在页面 `did-finish-load` 后设置又可能在极短窗口期闪动。需要在建窗、导航 `dom-ready`、`rendererReady` 前对齐，且把 `show: false` 维持到 `rendererReady()`。
2. **`Ctrl/Cmd + 滚轮` 触控板连跳与 `revision` 竞争**：触控板双指捏合在 Chromium 中会高频派发小 `deltaY` 的 `ctrlKey: true` `wheel` 事件，若未做 delta 累积和冷却，一次手势会连跳多档并引发保存冲突。
3. **跨屏 `move` 事件高频抖动**：Windows 下拖动窗口跨屏跨越边界线时 `move` 连续触发，若不防抖会导致画面反复切换 `100%` ↔ `125%` 闪烁。

### 备选方案
1. **快捷键拦截下沉至主进程 `before-input-event`（若渲染层 `keydown` 在某平台被 Chromium 抢先消费）**：若实测发现 macOS `Cmd + =` 或 Windows `Ctrl + +` 仍触发了浏览器原生未受控缩放，可在 `main.ts` 的 `webContents.on("before-input-event")` 中拦截对应组合键并通过 IPC 通知渲染层 `stepUiScale`，作为渲染层监听器的强化替换。
2. **标题栏放弃随缩放变高（保持固定 `50` DIP 高度）**：若发现部分 Windows 系统上动态调用 `setTitleBarOverlay({ height })` 会导致控制按钮轻微闪烁，可改为**固定** `titleBarOverlay.height = 50` DIP，同时把 `.titlebar-strip` CSS 高度改为 `calc(50px / var(--ui-zoom, 1))` 保持物理高度恒定，仅内容区等比缩放（`150%` 时按钮需小幅缩紧高度适配 `33px` CSS 空间）。当前主方案优先采用同步动态 `height`，仅在实机观察到闪动时切换。
3. **缩放配置独立存储（不入 `config.json`）**：若不希望用户导出的 `config.json` 混入本机屏幕缩放偏好，也可只放主进程本地轻量状态文件；但当前已按已确认的 `intent.md` 随 `config.json` `app` 节统一管理。

---

## 4. 要运行的测试与验证命令

```powershell
npm run check          # TypeScript 类型检查 + preload.cjs / 脚本语法检查
npm test               # 全量 Node 单元测试（含新增 test/ui-scale.test.ts、config-draft、ipc-contracts）
npm run test:electron  # Electron 窗口生命周期端到端测试
npm run test:ci        # CI 全套（npm test && npm run test:electron）
```

> 注：若当前 worktree 尚未安装依赖（未检测到 `node_modules`），执行测试前需先确认环境依赖已就绪。

人工 / 实机界面回归清单（`npm run gui`）：
1. 小尺寸笔记本或模拟小工作区启动：确认 `auto` 自动放大、窗口不越出屏幕工作区、首帧无闪烁。
2. 笔记本内屏 ↔ 外接大屏来回拖动窗口：确认 `auto` 模式实时重算倍率且标题栏右上角控制按钮对齐不遮挡。
3. Settings → Appearance 切换各档位，以及 `Ctrl/Cmd + +/-/0`、`Ctrl/Cmd + 滚轮` 跳档：确认即时生效、设置页高亮联动、`Ctrl/Cmd + 0` 回到 `auto`，重启仍保持。
4. 窗口拉至 `800×540` 并切到 `150%` 缩放，检查全部 5 个页面及弹窗/抽屉，确认无硬裁切与顶栏重叠。
5. 普通浏览器打开 Vite 开发服务器验证 CSS `zoom` 预览与切换可用。
