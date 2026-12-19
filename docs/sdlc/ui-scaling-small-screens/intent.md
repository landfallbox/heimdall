# 小屏幕 UI 缩放（方案 A）— Intent

## 当前问题

用户反馈在小尺寸笔记本电脑上使用 Heimdall 时，软件字体看不清、图标过小。结合当前代码库排查，主要成因如下：

1. **高密度固定像素字号与小图标**：`gui/src/index.css` 中 `body` 默认 `font-size: 13.5px`，组件内大量使用固定像素微字号（如 `text-[11px]`、`text-[10px]`）及小尺寸 Lucide 图标（如 `size={10}`～`13.5`）。
2. **缺少应用内 UI 缩放机制**：`gui/electron/main.ts` 调用了 `mainWindow.setMenu(null)` 移除原生菜单，目前没有界面缩放配置项，也没有快捷键或滚轮缩放入口；`gui/src/pages/application-page.tsx` 的 Appearance 卡片仅提供颜色主题选择。
3. **固定最小窗口尺寸与布局硬限制**：`gui/electron/main.ts` 默认建窗 `width: 1240, height: 820, minWidth: 1040, minHeight: 700`，`gui/src/index.css` 锁定 `html { overflow: hidden; }` 与 `body { min-width: 1040px; min-height: 700px; }`。在小屏高分屏上既容易接近或超出工作区，单纯放大网页后还会导致可用 CSS 视口低于 `1040×700` 而发生内容裁切；同时原生 `titleBarOverlay`（`height: 50`）控制按钮不随网页 zoom 缩放，放大后易与 `.titlebar-strip`（`50px` 高度与系统按钮预留边距）错位。

## 期望结果

采用**方案 A（应用内整体 UI 缩放）**，在不重构整体页面信息架构的前提下，让不同屏幕尺寸与视力偏好的用户获得清晰的字体与图标体验：

- **自动（Auto）+ 预设缩放档位**：默认值为 `auto`；选项为 `Auto` 与 **`90%` / `100%` / `110%` / `125%` / `150%`** 五档固定比例。当设为 `auto` 时，首次检测到小屏自动启用放大，且当窗口在笔记本小屏与外接大屏之间拖动切换时，跟随所在显示器实时重算缩放倍率。
- **Settings → Appearance 入口**：在应用设置页 Appearance 卡片提供界面缩放选择器，切换后立即生效并持久化到 `config.json` 的 `app` 节，重启后保持。
- **快捷操作入口**：支持键盘快捷键（`Ctrl/Cmd + +`、`-`、`0`）及 `Ctrl/Cmd + 鼠标滚轮` 在预设档位间跳档实时调节缩放并持久化；处于 `auto` 时执行放大/缩小将基于当前实际生效倍率跳到相邻固定档位并保存，按 `Ctrl/Cmd + 0` 重置回 `auto`。
- **小屏建窗与防裁切适配**：建窗尺寸适配当前屏幕可用工作区（work area），在设计阶段结合各页面最小可用宽度确定放宽后的最小窗口尺寸与 CSS 最小宽高限制；当可用空间小于页面内容所需尺寸时允许滚动，不裁切内容。
- **标题栏与外壳视觉对齐**：在任意支持的缩放倍率下，顶部一体化标题栏（Windows `titleBarOverlay` 按钮 / macOS 红绿灯与 `.titlebar-strip` 导航、拖拽区）保持视觉对齐且不互相遮挡。
- **浏览器开发预览兼容**：`gui/src/mock-desktop-api.ts` 同步支持界面缩放配置持久化，并通过 CSS `zoom` 渲染预览效果。

## 受影响系统

- **配置 schema 与状态模型**：`src/config.ts`（`NormalizedAppConfig`、`DEFAULT_CONFIG`、`configSchema` 增加界面缩放配置字段）；`gui/src/config-draft.ts`（`Draft["app"]` 及 draft 转换逻辑）。
- **Electron 主进程与 IPC**：`gui/electron/main.ts`（按屏幕工作区适配建窗/最小尺寸、首帧与运行时应用 `webContents.setZoomFactor`、监听窗口在显示器间移动/屏幕参数变化以实时重算 `auto` 缩放、支持快捷键/滚轮缩放及持久化同步、对齐 `titleBarOverlay`）；`gui/electron/ipc-contracts.ts`（如涉及新增或扩展配置/缩放 IPC 契约）。
- **GUI 渲染层与样式**：
  - `gui/src/main.tsx`（启动首帧同步应用初始缩放，减少闪跳）
  - `gui/src/App.tsx`（`setAppSetting` 扩展缩放字段、快捷键/滚轮缩放状态同步、主区域与横向/纵向滚动防裁切）
  - `gui/src/pages/application-page.tsx`（Appearance 卡片新增界面缩放设置）
  - `gui/src/components/winui-shell.tsx` 与 `gui/src/index.css`（放宽 `min-width: 1040px; min-height: 700px;` 与 `overflow: hidden` 带来的裁切限制，保障 `.titlebar-strip` 在缩放下与原生窗口按钮对齐）
- **Mock 与测试**：`gui/src/mock-desktop-api.ts`（`MockConfig["app"]` 字段同步与浏览器预览 CSS `zoom` 配合）；`test/` 下配置、IPC 契约、Electron 生命周期等相关测试。
- **下游**：router 代理服务本身（`src/server.ts`）不受影响；旧版 `config.json` 缺失新字段时由默认值兼容。

## 数据 / 技术约束

- 缩放配置保存在 `config.json` 的 `app` 节，与 `theme`、`closeBehavior`、`startAtLogin`、`syncVsCodeModels` 同级；旧配置缺失该字段时由 zod 默认值兜底为 `auto`。
- Electron 端基于 `webContents.setZoomFactor` 做整体矢量缩放，使所有固定 `px`、`rem` 文本及 SVG 图标同步放大，不重做全仓字号/图标像素体系；浏览器预览模式使用 CSS `zoom` 模拟同等效果。
- 需处理好原生窗口控制区（Windows `titleBarOverlay`、macOS 交通灯）不随 `zoomFactor` 等比缩放的差异，防止放大后顶部按钮重叠或标题栏高度/拖拽区错位。
- `Ctrl/Cmd + +/-/0` 与 `Ctrl/Cmd + 滚轮` 触发频率高，持久化写入 `config.json` 需有防抖/节流保护，避免高频写盘并防止无效重渲染。
- 缩放倍率需限定在预设区间（`90%`～`150%`），确保在放宽后的最小窗口尺寸下核心导航和交互仍完整可用。
- 首帧显示前应尽可能同步确定初始缩放和窗口大小，避免启动时窗口大小或界面比例明显闪跳。

## 明确不做的事

- 不拆分为独立的「字体大小」与「图标大小」双开关（统一由全局 UI 缩放控制）。
- 不重构全站为窄屏/移动端响应式布局（保留现有桌面端主体结构，空间不足时通过滚动兜底）。
- 不改动系统托盘菜单与系统原生弹窗（如文件选择对话框、系统确认框）的字体（仍跟随系统 DPI）。
- 不支持多窗口各自独立缩放（应用仅有单一主窗口）。
- 不全仓重写现有固定 `px` 微字号与图标尺寸基线。

## 已确认决策

1. **主方案**：采用方案 A（应用内整体 UI 缩放），不拆分字体/图标独立开关。
2. **默认值与选项清单**：配置缺失时默认 `auto`；预设档位为 **`90%` / `100%` / `110%` / `125%` / `150%`**。
3. **跨屏动态适配**：处于 `auto` 模式且窗口在笔记本小屏与外接大屏之间拖动切换时，随所在显示器实时重算缩放倍率。
4. **调节入口与跳档规则**：
   - Settings → Appearance 卡片提供缩放选择器；
   - 键盘快捷键（`Ctrl/Cmd + + / - / 0`）与 `Ctrl/Cmd + 鼠标滚轮` 在预设档位间跳档并持久化；
   - 当前为 `auto` 时按放大/缩小，基于当前实际生效倍率跳至相邻固定档位并保存为固定比例；
   - 按 `Ctrl/Cmd + 0` 重置回 `auto`。
5. **小屏与缩放防裁切**：建窗适配屏幕工作区，放宽最小窗口尺寸（具体下限由设计阶段结合各页面最小可用宽度确定），空间不足时允许滚动防裁切；不重构全站响应式布局。
6. **浏览器开发预览**：`mock-desktop-api.ts` 同步支持缩放字段与 CSS `zoom` 预览效果。
7. **系统原生区域边界**：不改动系统托盘菜单与 OS 原生弹窗字体。

## 待确认问题

无（小屏自动判定阈值与放宽后的最小窗口下限已约定在设计阶段结合各页面宽度测量后纳入 `spec.md` 一并确认）。
