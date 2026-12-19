# 小屏幕 UI 缩放（方案 A）— Spec

> 依据已确认的 [intent.md](./intent.md)。本 spec 描述功能如何工作、数据如何流动、影响哪些系统、关键设计决策，以及测试与安全/性能评估。

## 1. 功能如何工作

### 1.1 缩放模式与预设档位

引入统一的缩放配置类型与预设档位定义（置于共享纯模块 `src/ui-scale.ts`）：

- `UiScaleMode = "auto" | "90" | "100" | "110" | "125" | "150"`，默认值 `"auto"`。
- `UI_SCALE_PRESETS = [90, 100, 110, 125, 150] as const`（对应 `zoomFactor` `0.9`、`1.0`、`1.1`、`1.25`、`1.5`）。
- **固定档位（`"90"`～`"150"`）**：直接使用对应百分比，不再随显示器尺寸自动变化。
- **自动模式（`"auto"`）**：根据当前窗口所在显示器的可用工作区动态计算应生效的百分比；当窗口在不同屏幕间移动或显示器参数变化时实时重算。

### 1.2 「Auto」小屏判定策略与跨显示器动态重算

在 Electron 主进程中，通过 `screen.getDisplayMatching(window.getBounds())`（建窗时使用 `screen.getDisplayNearestPoint(screen.getCursorScreenPoint())`，回退 `screen.getPrimaryDisplay()`）获取显示器逻辑工作区 `display.workAreaSize`（单位为 OS DPI 缩放后的 DIP）：

| 显示器 `workAreaSize`（DIP） | 典型设备场景 | Auto 映射档位 | 缩放后可用 CSS 视口估算（按贴近 workArea 窗口） |
|---|---|---|---|
| `width >= 1720 && height >= 960` | 台式大屏、1080p@100%、2K/4K 外接显示器 | **`100%`** (`1.0`) | 保持原汁原味桌面密度 |
| `width < 1360 \|\| height < 760` | 1280×720（1080p@150%）、1366×768 极窄/矮屏笔记本 | **`110%`** (`1.1`) | ~`1160×610`（兼顾可读性与纵向空间，避免在 OS 已放大 150% 后过度压缩高度） |
| 其余紧凑屏（`1360..1719` 宽或 `760..959` 高） | 14 寸 1080p@125%（1536×816）、1440×900、1512×982 MacBook Pro 等 | **`125%`** (`1.25`) | ~`1150..1230 × 650..720`（字体与图标明显放大，仍保持完整桌面布局） |

> **说明**：若后续使用中觉得某档阈值偏保守/偏激进，所有判定逻辑均集中在 `src/ui-scale.ts` 的 `resolveAutoUiScalePercent(workAreaSize)` 一处，修改成本极低。

**跨显示器实时重算（仅 `uiScale === "auto"` 时生效）**：
- 主进程监听 `mainWindow` 的 `"moved"`、`"move"`（120ms 防抖）、`"maximize"`、`"unmaximize"`、`"restore"`，以及全局 `screen` 的 `"display-metrics-changed"`、`"display-added"`、`"display-removed"`（随窗口销毁或应用退出解绑监听器）。
- 仅当计算出的 `nextPercent !== currentEffectivePercent` 时，才重新调用 `webContents.setZoomFactor(nextPercent / 100)`、更新原生标题栏高度，并通过事件 `app:uiScaleChanged` 推送给渲染进程。
- 重算**只调整渲染缩放比例，不强行改动正在拖动中的窗口外框尺寸**，避免拖动过程中窗口大小与鼠标光标冲突。

### 1.3 窗口尺寸、最小尺寸与防裁切布局

结合全站 5 个页面及顶栏实测布局约束，放宽尺寸限制如下：

1. **Electron 窗口尺寸适配（`gui/electron/main.ts`）**：
   - 将原硬编码最小宽高 `minWidth: 1040, minHeight: 700` 放宽为基准 **`minWidth: 800, minHeight: 540`**；若当前目标显示器 `workAreaSize` 更小，则再钳制为 `Math.min(800, workArea.width)` × `Math.min(540, workArea.height)`。
   - 建窗初始尺寸由 `1240×820` 改为按 `workArea` 钳制：`width = clamp(1240, effectiveMinW, workArea.width - 24)`（若屏幕本身小于 `800` 则取 `workArea.width`），`height = clamp(820, effectiveMinH, workArea.height - 24)`，并居中放置在 `workArea` 内。避免小屏首次打开时底部/右侧超出屏幕工作区。
2. **CSS 根容器与防裁切（`gui/src/index.css`、`gui/src/App.tsx`）**：
   - 移除 `gui/src/index.css` 中 `body` 的 `min-width: 1040px; min-height: 700px;`，改为 `html, body, #root { height: 100%; }`、`body { min-width: 0; min-height: 0; }`；`.app-shell` 由 `h-screen` 改为 `h-full`（确保在浏览器预览使用 CSS `zoom` 时高度始终贴合视口，不超出 `100vh`）。
   - `gui/src/App.tsx` 主内容容器：非全高分栏页（Home / Usage / Settings）由 `overflow-y-auto` 改为 `overflow-auto`，确保极端放大（如 `800px` 窗口开 `150%` zoom ≈ `533px` CSS 宽）时允许滚动而不裁切。
3. **局部组件窄视口兜底**：
   - **顶部导航栏（`gui/src/components/winui-shell.tsx`）**：目前 `<nav>` 全宽采用 `absolute left-1/2 -translate-x-1/2`。在 CSS 视口较窄（如小屏打开 `125%`/`150%` 缩放时 CSS 宽度 `< 1020px`）时容易与左侧版本徽章或右侧 Start/Restart/Settings 按钮重叠。改为仅在 `min-[1020px]` 时使用绝对居中，窄视口下回落为正常 flex 排列（`justify-between gap-2`），左侧品牌名支持 `truncate` 收敛，确保永不重叠。
   - **Logs 页（`gui/src/pages/logs-page.tsx`）**：`TABLE_GRID_COLS` 最小列宽和约 `700px+`，点击条目后右侧检视抽屉占 `356px`。为防止打开抽屉或 `150%` 放大时挤压裁切右侧 `Status` / `Latency` 列，为表格区域包一层 `overflow-x-auto` 容器（内部表格保留 `min-w-[680px]`），并在中等宽屏下将抽屉宽度设为 `w-[310px] xl:w-[356px]`。
   - **Providers 页（`gui/src/pages/upstreams-page.tsx`）**：三栏 `trackRef` 容器在桌面横排模式下允许 `overflow-x-auto`，当 CSS 宽度低于三栏最小内宽和时可横向滑动而不裁切第三栏。

### 1.4 标题栏外壳与原生控制按钮对齐

Electron 的原生窗口按钮（Windows `titleBarOverlay` 最小化/最大化/关闭按钮、macOS 交通灯）以物理 DIP 绘制，**不随 `webContents.setZoomFactor` 缩放**，需要双向对齐补偿：

- **高度对齐（主进程）**：
  - `.titlebar-strip` CSS 高度保持 `50px`（随 `zoomFactor` 在屏幕上呈现为 `50 * zoomFactor` DIP）。
  - Windows 下，主进程 `updateTitleBarOverlay(zoomFactor)` 同步调用 `mainWindow.setTitleBarOverlay({ color: "#00000000", symbolColor, height: Math.round(50 * zoomFactor) })`。这样 `90%`→`45`、`100%`→`50`、`110%`→`55`、`125%`→`63`、`150%`→`75` DIP，标题栏控制按钮始终与顶栏垂直居中对齐。
  - macOS 下，若 `mainWindow.setWindowButtonPosition` 可用，按 `y = Math.max(10, Math.round((50 * zoomFactor - 14) / 2))` 同步微调交通灯垂直位置。
- **左右安全边距对齐（渲染层 CSS）**：
  - 渲染层在 `document.documentElement` 维护 CSS 变量 `--ui-zoom`（等于 `effectivePercent / 100`，默认 `1`）。
  - `gui/src/index.css` 中将固定留白改为按 `--ui-zoom` 反比例补偿：
    - `.electron-shell:not(.platform-mac) .titlebar-strip { padding-right: calc(148px / var(--ui-zoom, 1)); }`
    - `.electron-shell.platform-mac .titlebar-strip { padding-left: calc(78px / var(--ui-zoom, 1)); }`
  - 确保即使在 `90%` 缩小时也不会出现 Settings 按钮滑入 Windows 按钮下方的遮挡，在 `150%` 放大时也不会浪费多余横向空间。

### 1.5 渲染层缩放控制（`gui/src/ui-scale.ts`）

参考 `gui/src/theme.ts` 的集中管理模式，新增 `gui/src/ui-scale.ts`：

- 维护模块级状态：`currentScaleMode`（`UiScaleMode`）、`effectivePercentFromMain`（Electron 主进程推送的权威值）及当前 `effectivePercent`。
- `applyUiScale(mode, effectiveOverride?)`：
  - 若存在 `effectiveOverride`（如首帧 URL 注入或主进程 IPC 返回/推送），缓存为 `effectivePercentFromMain`。
  - 计算有效百分比：非 `auto` 取 `Number(mode)`；`auto` 在 Electron 下取 `effectivePercentFromMain`（缺失时用 `resolveAutoUiScalePercent` 兜底），在浏览器预览下用 `window.screen.availWidth / availHeight`（回退 `window.innerWidth / innerHeight`）计算。
  - 写入 `document.documentElement.style.setProperty("--ui-zoom", String(effectivePercent / 100))`。
  - **严格区分运行环境**：
    - Electron（`window.heimdall?.__heimdallPreload === true`）：**不设置** CSS `zoom`（全部由主进程 `webContents.setZoomFactor` 缩放），避免双重缩放。
    - 浏览器开发预览（`!__heimdallPreload`）：设置 `document.documentElement.style.zoom = effectivePercent === 100 ? "" : String(effectivePercent / 100)`，同时监听 `window.resize` 在 `auto` 模式下重算。
- `initUiScale(mode, effectiveOverride?)`：供 `main.tsx` 在 React 挂载前同步调用。
- `readInitialUiScaleFromUrl()` / `readInitialEffectiveScaleFromUrl()`：从 URL query 读取主进程注入的首帧值并校验合法性，非法回退默认值。

### 1.6 设置界面、快捷键与鼠标滚轮交互

1. **Settings → Appearance（`gui/src/pages/application-page.tsx`）**：
   - 在 Appearance 卡片中（现有 Theme 选择下方增加分隔行或 `Field`），新增 `Interface scale` 设置项，使用现有 `SegmentedControl<UiScaleMode>` 展示 6 个选项：`Auto`、`90%`、`100%`、`110%`、`125%`、`150%`。
   - 右侧/辅助说明展示当前实际生效状态（例如 `Auto` 时显示 `Current: 125% (Auto)`，固定档位时显示 `Current: 125%`），让用户直观了解当前屏幕的自动结果。
2. **键盘快捷键与滚轮（`gui/src/App.tsx` 挂载全局监听器）**：
   - 修饰键判定：macOS 要求 `event.metaKey && !event.ctrlKey && !event.altKey`；非 macOS 要求 `event.ctrlKey && !event.metaKey && !event.altKey`。跳过 `event.isComposing`。
   - **键盘快捷键**（`window.addEventListener("keydown", ..., { capture: true })`）：
     - 放大：`event.key === "+" || event.key === "=" || event.code === "Equal" || event.code === "NumpadAdd"` → 跳到下一档预设；
     - 缩小：`event.key === "-" || event.key === "_" || event.code === "Minus" || event.code === "NumpadSubtract"` → 跳到上一档预设；
     - 重置：`event.key === "0" || event.code === "Digit0" || event.code === "Numpad0"` → 重置为 `"auto"`；
     - 命中上述任一组合键均调用 `event.preventDefault()` 阻止 Chromium 默认缩放。
   - **鼠标滚轮**（`window.addEventListener("wheel", ..., { passive: false, capture: true })`）：
     - 命中修饰键且 `event.deltaY !== 0` 时调用 `event.preventDefault()`。
     - 累积 `deltaY`（符号反转时先清零），超过阈值 `WHEEL_DELTA_STEP = 40` 且距上次触发超过 `120ms` 时步进一档（`deltaY < 0` 放大，`deltaY > 0` 缩小）并清零累积值，防止高刷触控板或平滑滚轮一次连跳多档。
   - **跳档规则（`stepUiScale(currentMode, effectivePercent, direction)` in `src/ui-scale.ts`）**：
     - 放大：在 `UI_SCALE_PRESETS = [90, 100, 110, 125, 150]` 中取严格大于当前 `effectivePercent` 的最小档位（已达 `150` 则保持 `"150"`）；即使当前是 `"auto"`，也以当前实际生效倍率为基准跳至相邻固定档位并保存为固定档位（退出 `"auto"`）。
     - 缩小：在 `UI_SCALE_PRESETS` 中取严格小于当前 `effectivePercent` 的最大档位（已达 `90` 则保持 `"90"`）；同样会退出 `"auto"` 并保存为固定档位。
     - 重置：直接切回 `"auto"`。

## 2. 数据如何流动

### 2.1 配置持久化（`config.json` 的 `app.uiScale`）

```
src/config.ts                              gui/src/config-draft.ts
  NormalizedAppConfig.uiScale                Draft.app.uiScale
  uiScaleSchema (zod, default "auto")        toDraft / toConfig / normalizeUiScale
  DEFAULT_CONFIG.app.uiScale = "auto"        defaultDraft.app.uiScale = "auto"
        │                                            │
        └────────────── config:load / config:save IPC ──────────────┘
                                     │
                            gui/src/App.tsx
```

- 旧版 `config.json` 没有 `uiScale` 或值非法时，`normalizeConfig` 与 `toDraft` 兜底为 `"auto"`，向后兼容。
- `config.example.json` 的 `app` 节补充 `"uiScale": "auto"`。

### 2.2 启动加载与首帧同步

```
app.whenReady()
  └─ loadConfig() → config.app.uiScale (默认 "auto")
       └─ createWindow()
            ├─ targetDisplay = screen.getDisplayNearestPoint(cursor)
            ├─ 按 targetDisplay.workArea 计算适配后的 width/height/minWidth/minHeight 并居中
            ├─ effectivePercent = resolveEffectiveUiScalePercent(uiScale, workArea)
            ├─ webContents.setZoomFactor(effectivePercent / 100)（及 dom-ready 再校准）
            ├─ updateTitleBarOverlay()（同步 height = round(50 * zoomFactor)）
            └─ loadFile / loadURL 注入 ?uiScale=...&effectiveScale=...

渲染层 main.tsx
  └─ initUiScale(readInitialUiScaleFromUrl(), readInitialEffectiveScaleFromUrl())
       └─ 首帧前写入 --ui-zoom（浏览器预览同时写入 CSS zoom）

App.tsx
  ├─ 订阅 onUiScaleChange + 调用 getUiScale() 回放当前权威 effectivePercent
  ├─ loadState() → applyUiScale(draft.app.uiScale) + setUiScale(draft.app.uiScale)
  └─ rendererReady() → 主进程 show()（无缩放跳变）
```

### 2.3 运行时调节与写盘序列化

为避免快捷键/滚轮连续操作触发 `CONFIG_CONFLICT`（`gui/electron/config-store.ts` 会校验 `expectedRevision`）或频繁写盘，渲染层对 `app` 设置持久化采用**串行保存队列 + `uiScale` 350ms 防抖**：

```
用户按快捷键 / Ctrl+滚轮 / 点击 Appearance 选项
   │
   ├─ 1. 立即更新乐观状态（draft.app.uiScale & latestUiScaleRef）
   ├─ 2. 立即同步渲染层（applyUiScale）+ 主进程（api.setUiScale(nextMode) → setZoomFactor + titleBarOverlay）
   └─ 3. 持久化调度：
         ├─ 快捷键/滚轮：350ms 防抖后将 latestUiScaleRef 入队保存
         ├─ 点击设置页控件：取消未触发的防抖定时器，立即入队保存
         └─ 串行保存队列读取最新 persistedDraftRef 与 configRevisionRef 调用 saveConfig
              └─ 若其他 app 设置（如 theme / startAtLogin）同时保存，也经同一串行队列，保证 revision 永不冲突
```

- 保存失败时与 `theme` 一致：回滚 `draft.app.uiScale`、重新应用 `persistedDraft.app.uiScale` 并 toast 提示错误。
- 新增 IPC 通道：
  - `"app:setUiScale"`：`request: [uiScaleSchema]` → `response: { ok: boolean, effectivePercent: number }`（主进程更新 `shellUiScale`，立即重算并应用 `zoomFactor` 与标题栏高度，返回权威 `effectivePercent`）。
  - `"app:getUiScale"`：`request: []` → `response: { mode: uiScaleSchema, effectivePercent: number }`（订阅握手回放，覆盖建窗与监听器注册之间的窗口期）。
  - 单向推送事件 `"app:uiScaleChanged"`：`{ mode: uiScaleSchema, effectivePercent: number }`（`auto` 跨屏移动或显示器变更触发重算时主进程推送给渲染进程）。

## 3. 影响哪些系统

| 系统 | 文件 | 改动 |
|---|---|---|
| 共享缩放工具 | `src/ui-scale.ts`（**新增**） | `UiScaleMode`、`UI_SCALE_MODES`、`UI_SCALE_PRESETS`、`normalizeUiScale`、`resolveAutoUiScalePercent`、`resolveEffectiveUiScalePercent`、`stepUiScale`、`clampWindowBoundsToWorkArea` |
| 配置 schema | `src/config.ts` | `NormalizedAppConfig` 加 `uiScale`；新增 `uiScaleSchema`；`DEFAULT_CONFIG.app.uiScale = "auto"`；`configSchema.app` / `normalizeConfig` 同步 |
| GUI 配置映射 | `gui/src/config-draft.ts` | `Draft` / `Config` / `ConfigInput` 的 `app` 节扩展 `uiScale`；导出 `UiScaleMode` 与 `normalizeUiScale` |
| 渲染层缩放模块 | `gui/src/ui-scale.ts`（**新增**） | `initUiScale`、`applyUiScale`、`setKnownUiScaleFromMain`、`getEffectiveUiScalePercent`、`readInitialUiScaleFromUrl`、`readInitialEffectiveScaleFromUrl` |
| 渲染层入口 | `gui/src/main.tsx` | React 挂载前调用 `initUiScale(...)` |
| 全局样式 | `gui/src/index.css` | 放开 `body { min-width: 1040px; min-height: 700px; }`，设置 `html, body, #root { height: 100%; }`；`.titlebar-strip` 留白按 `var(--ui-zoom, 1)` 补偿 |
| 顶部外壳 | `gui/src/components/winui-shell.tsx` | 居中胶囊导航在 `< 1020px` CSS 宽度时切换为正常 flex 流防重叠 |
| 页面窄视口兜底 | `gui/src/pages/logs-page.tsx`、`gui/src/pages/upstreams-page.tsx` | 日志列表增 `overflow-x-auto` 包裹 + 抽屉响应式宽度；Providers 多栏轨道允许横向滚动 |
| 设置页 | `gui/src/pages/application-page.tsx` | Appearance 卡片新增 `Interface scale` `SegmentedControl` 及当前生效百分比说明；扩展 `onSetAppSetting` / props |
| 应用主状态 | `gui/src/App.tsx` | 接入 `uiScale` 状态、快捷键与滚轮监听、350ms 防抖与串行保存队列、主进程订阅握手、`overflow-auto` 滚动容器与 `.app-shell` `h-full` |
| 桌面 API 类型 | `gui/src/desktop-api.ts` | 新增 `setUiScale`、`getUiScale`、`onUiScaleChange` |
| preload 桥 | `gui/electron/preload.cjs` | 暴露 `setUiScale`、`getUiScale`、`onUiScaleChange` |
| IPC 契约 | `gui/electron/ipc-contracts.ts` | `ipcContracts` 新增 `"app:setUiScale"`、`"app:getUiScale"`；`ipcEventContracts` 新增 `"app:uiScaleChanged"` |
| Electron 主进程 | `gui/electron/main.ts` | 屏幕工作区建窗尺寸钳制、最小尺寸放宽至 `800×540`、首帧与运行时 `setZoomFactor`、titleBarOverlay/交通灯对齐、跨屏与显示器变更监听推送、`setUiScale`/`getUiScale` handler |
| 浏览器 mock | `gui/src/mock-desktop-api.ts` | `MockConfig.app` 加 `uiScale: "auto"`，实现内存版 `setUiScale` 与 `getUiScale` |
| 配置示例 | `config.example.json` | `app` 节加 `"uiScale": "auto"` |
| 测试 | `test/ui-scale.test.ts`（**新增**）、`test/config-draft.test.ts`、`test/ipc-contracts.test.ts` | 见 §5 |

**不受影响**：router 代理服务（`src/server.ts` 等）、VS Code 同步、usage 统计、托盘图标与系统原生弹窗（intent 明确不做）。

## 4. 关键设计决策

- **D1 — 纯计算逻辑下沉 `src/ui-scale.ts`**：主进程（计算建窗尺寸与 `Auto` 倍率）和渲染进程（快捷键跳档、浏览器预览 `Auto` 计算）共用同一套纯函数，避免两端阈值与跳档顺序漂移，且可直接用 `node test/*.test.ts` 脱离 Electron 单元测试。
- **D2 — Electron 与浏览器预览缩放机制严格互斥**：通过 `window.heimdall?.__heimdallPreload` 区分环境——Electron 内只使用 `webContents.setZoomFactor`（矢量原生缩放），普通浏览器开发预览只使用 CSS `zoom`，绝不同时叠加。
- **D3 — 标题栏双向补偿**：`titleBarOverlay` 高度由主进程按 `Math.round(50 * zoomFactor)` 跟随缩放；左右系统按钮预留区由 CSS `calc(148px / var(--ui-zoom, 1))`（macOS `78px`）反向保持恒定物理 DIP 宽度，保证全档位下按钮不越界、拖拽区不错位。
- **D4 — 单一写盘通道 + 串行队列**：所有 `app` 设置（含 `uiScale` 快捷键/滚轮防抖保存）统一经 `App.tsx` 的串行持久化队列调用 `config:save`，确保 `persistedDraft` 与 `configRevision` 严格一致，避免快捷键连按或滚轮缩放触发 `CONFIG_CONFLICT` 或误弹 `config:changed`。
- **D5 — 最小窗口尺寸定为 `800×540`（且受 `workArea` 上限钳制）**：综合核对 5 个页面布局后，Application（`max-w-[780px]`）、Home、Usage 在 `~760px` 即可自然单列排列，Logs 与 Providers 补充 `overflow-x-auto` 后也不会被裁切；`540px` 高度远低于常见的 `1280×720` / `1366×768` 笔记本工作区高度（~672–720px），避免窗口底边溢出任务栏。

## 5. 测试 / 验证

- **自动化测试（`npm test` 与 `npm run check`）**：
  - `test/ui-scale.test.ts`（新增）：覆盖 `resolveAutoUiScalePercent` 各分辨率区间、`stepUiScale` 从 `auto` / 边界档位向上向下跳档及重置 `auto`、`clampWindowBoundsToWorkArea` 小屏与多屏坐标钳制。
  - `test/config-draft.test.ts`：补充 `uiScale` 缺省回退 `"auto"`、非法值回退 `"auto"`、各预设档位往返序列化断言。
  - `test/ipc-contracts.test.ts`：校验 `app:setUiScale`、`app:getUiScale` 与 `app:uiScaleChanged` 的请求/响应/事件 schema 及 `main.ts` 通道一致性。
  - `npm run check`：TypeScript 类型检查与脚本语法检查。
- **Electron 生命周期 & 手动/E2E 回归验证**：
  1. 模拟小屏分辨率启动（或设置 `125%`/`150%` 系统缩放）：验证默认 `auto` 自动启用放大、窗口尺寸不超出工作区、首帧无缩放闪烁。
  2. 跨显示器拖动测试（笔记本内置小屏 ↔ 外接大屏）：`auto` 模式下拖动到位后界面缩放实时重算并保持标题栏控制按钮对齐。
  3. Appearance 页面切换各档位，以及使用 `Ctrl/Cmd + +` / `-` / `0` 与 `Ctrl/Cmd + 滚轮` 跳档：验证界面即时响应、设置页高亮跟随、`Ctrl/Cmd + 0` 回到 `auto`，重启后配置持久化生效。
  4. 将窗口拖至最小 `800×540` 并切到 `150%` 缩放，逐一检查 Home / Providers（含三栏展开）/ Usage / Logs（含右侧抽屉展开）/ Settings 页面，确认导航不重叠、页面可滚动且无内容被硬裁切。
  5. 普通浏览器访问 Vite 开发服务器验证 CSS `zoom` 预览与缩放切换可用。

## 6. 安全 / 合规 / 性能疑点

- **安全**：`app:setUiScale`、`app:getUiScale` 走现有 `registerIpcHandler` 发送方校验（`event.sender === mainWindow.webContents`）且 zod 严格限定为 6 个枚举值，不允许传入任意缩放数值。URL 查询参数 `readInitialUiScaleFromUrl()` 与 `readInitialEffectiveScaleFromUrl()` 仅接受白名单枚举，其余回退默认值，无注入风险。
- **合规**：仅在本地 `config.json` 存储本地 UI 缩放偏好与读取本地显示器工作区尺寸，无网络上报或隐私数据收集。
- **性能**：
  - `move` 与 `display-metrics-changed` 监听采用 `120ms` 防抖，且仅当 `effectivePercent` 真实发生变化时才调用 `setZoomFactor` / `setTitleBarOverlay` / `webContents.send`，拖拽窗口几乎零额外开销。
  - 滚轮缩放使用 `deltaY` 累积阈值 + `120ms` 步进冷却 + `350ms` 写盘防抖，防止高刷触控板连跳和磁盘高频写操作。
  - 窗口关闭/销毁时清理挂载的 `screen` 监听器，避免持有已销毁窗口引用导致内存泄漏。
- **已知限制**：
  1. **浏览器开发预览模式**：`mock-desktop-api.ts` 为内存态配置，缩放选项可即时生效但在浏览器刷新后不跨刷新持久化（仅真实 Electron 桌面端持久化到 `config.json`）。
  2. **1920×1080@100% 物理小屏**：由于系统 `workAreaSize`（`1920×1032`）与外接 24/27 寸 1080p 显示器相同，Electron `Display` 接口无法可靠区分物理屏幕英寸数，此类情况 `Auto` 将按 `100%` 处理，用户可通过设置页或 `Ctrl + +` 一键切至 `110%` / `125%`。
  3. **macOS 标题栏按钮物理大小**：macOS 红绿灯按钮不支持等比缩放，放大时仅做垂直居中补偿与左侧安全留白补偿。
