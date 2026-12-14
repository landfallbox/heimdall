# macOS 后台唤醒误跳转设置页修复 — 计划

> 轻量档（SDLC 单一 `plan.md`）：本次改动集中于 Electron 主进程窗口唤醒逻辑、托盘控制器与渲染进程 IPC 清理（约 6 个文件，不涉及配置结构或后端路由逻辑），按仓库既有的轻量 SDLC 约定合并为单一 `plan.md`（合并意图、规格与实现计划）。
>
> **状态**：用户已确认采用**方案 B**，开始实施。

---

## 1. 当前问题与根因

在 macOS 下把 Heimdall 放到后台（例如点关闭按钮按默认 `closeBehavior: "tray"` 隐藏窗口，或最小化/切到其他应用后留存在后台），过一会通过 Dock 图标或重新打开应用唤醒时，界面会自动跳转到齿轮图标对应的应用设置页（`application`），而不会停留在用户离开时的页面（如 Home `flow`、Providers `upstreams`、Usage `analytics`、Logs `inspector`）；若当时正在 Providers 页编辑供应商，未保存的编辑草稿也会被直接关闭丢失。

根因链路：

1. [gui/electron/main.ts](../../../gui/electron/main.ts) 中 `app.on("activate")`（L1830–1832）、`app.on("second-instance")`（L1752–1759）、`createWindow()` 复用已有窗口分支（L1506–1510），以及 [gui/electron/tray-controller.ts](../../../gui/electron/tray-controller.ts) 的托盘双击 `double-click`（L106）和托盘菜单 `"Open Settings"`（L63），全部统一调用了 `showSettingsWindow()`（[main.ts](../../../gui/electron/main.ts) L1409–1430）。
2. `showSettingsWindow()` 在 `mainWindow` 尚未创建时走 `createWindow({ showWhenReady: true })` 直接返回（渲染进程停在默认页 `"flow"`）；但只要 `mainWindow` 已存在（后台隐藏/最小化/后台驻留均满足 `mainWindow && !mainWindow.isDestroyed()`），它会在 `show()` / `focus()` 之后无条件调用 `sendOpenSettingsEvent()`（L1425），向渲染进程推送 `"app:openSettings"`。
3. [gui/src/App.tsx](../../../gui/src/App.tsx) 在 `onOpenSettings` 监听中（L262–271）无条件执行 `closeVendorEditor()` 和 `setPage("application")`，强制跳去 `<AppSettingsPage />` 并直接丢弃当前供应商编辑器状态。

---

## 2. 期望结果与边界

### 期望结果

- **唤醒/恢复主窗口（Dock 点击、重开应用、托盘菜单与双击等）**：只负责创建或显示/恢复并聚焦主窗口、刷新通知 snooze 状态，**保留用户离开时的当前页面、滚动位置、供应商编辑器与弹窗状态**。
- **冷启动或无窗口恢复**：首次打开仍默认进入 Home（`flow`）或 URL query/hash 指定的页面。
- **远程弹窗通知行为不变**：从隐藏状态唤醒主窗口（`wasHidden === true`）时，仍调用 `notificationManager.resetSessionSnooze()` 与 `notificationManager.refreshIfStale()`，保持 [test/electron-lifecycle.test.ts](../../../test/electron-lifecycle.test.ts) 中验证的唤醒弹窗语义。

### 明确不做的事（Non-Goals）

- 不改动 `closeBehavior`（`"tray" | "exit" | "ask"`）配置定义与关闭拦截逻辑。
- 不改动 macOS 开机静默启动（`openAsHidden: true` / `--hidden`）与 Router 后台启动逻辑。
- 不增加跨进程/跨重启的“上次页面持久化”（窗口存活期间由渲染进程 React state 自然保留；窗口销毁重建后仍默认进入 Home `flow`）。
- 不改动路由核心服务（`src/`）及配置文件格式。

### 约束

- 必须保持 `test/ipc-contracts.test.ts`、`test/electron-lifecycle.test.ts` 与 `npm run check`（`tsc --noEmit` + `preload.cjs` 语法检查）全部通过。

---

## 3. 已确认方案（方案 B）

用户已确认采用**方案 B**：统一把所有窗口唤起入口收敛为“只恢复/显示主窗口并保留当前页面”，移除主进程强行跳转设置页的 IPC 通道。

### 选型对比（记录）

- 方案 A（未选）：拆出 `showMainWindow()`（给 `activate`、`second-instance`、窗口复用与托盘双击），保留托盘菜单 `"Open Settings"` 显式跳转 `"application"` 页。
- **方案 B（已确认）**：
  - 托盘右键菜单 `"Open Settings"` 更名为 `"Open Heimdall"`。
  - 主进程函数 `showSettingsWindow()` 更名为 `showMainWindow()`，移除 `sendOpenSettingsEvent()` 与 `"app:openSettings"` IPC 推送。
  - 托盘选项 `TrayControllerOptions.showSettingsWindow` 更名为 `showMainWindow`，菜单点击与托盘 `double-click` 统一调用 `showMainWindow`。
  - `preload.cjs`、`desktop-api.ts`、`mock-desktop-api.ts`、`App.tsx` 移除已无调用方的 `onOpenSettings` 监听与绑定。
  - `App.tsx` 关闭确认弹窗文案 `"Tray keeps Settings one double-click away."` 更新为 `"Tray keeps Heimdall one double-click away."`。

---

## 4. 技术设计与数据流（方案 B）

### 4.1 主进程与托盘控制器

1. **[gui/electron/main.ts](../../../gui/electron/main.ts)**：
   - 删除 `sendOpenSettingsEvent()`。
   - 将 `showSettingsWindow()` 重命名为 `showMainWindow()`：
     - 若 `!app.isReady()` 直接返回。
     - 若 `!mainWindow || mainWindow.isDestroyed()`：调用 `createWindow({ showWhenReady: true })` 并返回。
     - 若已存在 `mainWindow`：
       - 记录 `const wasHidden = !mainWindow.isVisible();`
       - 若 `mainWindow.isMinimized()` 则 `mainWindow.restore()`
       - 调用 `mainWindow.show()` 与 `mainWindow.focus()`
       - 若 `wasHidden && notificationManager`：调用 `notificationManager.resetSessionSnooze()` 与 `void notificationManager.refreshIfStale()`
   - 更新调用点：`createWindow()` 复用已存在窗口分支、`trayController` 注入、`app.on("second-instance")`、`app.on("activate")` 均调用 `showMainWindow`。

2. **[gui/electron/tray-controller.ts](../../../gui/electron/tray-controller.ts)**：
   - `TrayControllerOptions` 中 `showSettingsWindow: () => void` 更名为 `showMainWindow: () => void`。
   - 菜单项 `{ label: "Open Settings", click: showSettingsWindow }` 改为 `{ label: "Open Heimdall", click: showMainWindow }`。
   - `tray.on("double-click", showSettingsWindow)` 改为 `tray.on("double-click", showMainWindow)`。

### 4.2 Preload 桥与渲染进程

1. **[gui/electron/preload.cjs](../../../gui/electron/preload.cjs)**：移除 `onOpenSettings` 暴露（L53–57）。
2. **[gui/src/desktop-api.ts](../../../gui/src/desktop-api.ts)**：从 `HeimdallDesktopApi` 接口移除 `onOpenSettings`（L113）。
3. **[gui/src/mock-desktop-api.ts](../../../gui/src/mock-desktop-api.ts)**：移除 `onOpenSettings` mock 方法（L475）。
4. **[gui/src/App.tsx](../../../gui/src/App.tsx)**：
   - 移除订阅 `onOpenSettings` 的 `useEffect`（L262–271）。
   - L1480 关闭确认弹窗文案 `"Tray keeps Settings one double-click away."` 更新为 `"Tray keeps Heimdall one double-click away."`。

---

## 5. 改动文件清单（按实现顺序）

| 顺序 | 文件 | 改动内容 |
|---|---|---|
| 1 | [gui/electron/tray-controller.ts](../../../gui/electron/tray-controller.ts) | `showSettingsWindow` 改名为 `showMainWindow`；托盘菜单 `"Open Settings"` 改为 `"Open Heimdall"` |
| 2 | [gui/electron/main.ts](../../../gui/electron/main.ts) | 删除 `sendOpenSettingsEvent`；`showSettingsWindow` 改名为 `showMainWindow` 并更新所有调用点 |
| 3 | [gui/electron/preload.cjs](../../../gui/electron/preload.cjs)、[gui/src/desktop-api.ts](../../../gui/src/desktop-api.ts)、[gui/src/mock-desktop-api.ts](../../../gui/src/mock-desktop-api.ts) | 移除已无主进程发送方的 `onOpenSettings` 桥接定义与 mock |
| 4 | [gui/src/App.tsx](../../../gui/src/App.tsx) | 移除 `onOpenSettings` `useEffect`；更新关闭弹窗文案为 `"Tray keeps Heimdall one double-click away."` |
| 5 | [test/electron-lifecycle.test.ts](../../../test/electron-lifecycle.test.ts) | 在 `app.emit("activate")` 测试段增加页面保持断言：隐藏窗口前先切换到非设置页（如 `Providers`），唤醒后断言仍在原页面且未跳转 `Settings` |

---

## 6. 风险点与注意事项

- **不要丢失隐藏唤醒时的通知刷新**：`showMainWindow()` 在 `wasHidden === true` 时必须继续保留 `notificationManager.resetSessionSnooze()` 和 `notificationManager.refreshIfStale()`，否则会破坏远端通知再次提示逻辑与 `electron-lifecycle.test.ts`。
- **真实 Electron E2E 环境差异**：当前开发环境为 Windows，本机跑 `npm run test:electron` 通过 `app.emit("activate")` 验证唤醒主窗口后不跳页逻辑；macOS Dock 点击的真实桌面交互仍建议在 macOS 上手测一次。

---

## 7. 验证计划

1. `npm run check`（`tsc --noEmit`、`preload.cjs` 语法检查、脚本检查）
2. `npm test`（全部单元测试与 IPC 契约检查）
3. `npm run test:electron`（真实 Electron 进程生命周期测试，覆盖：切到 `Providers` 页 → 隐藏到后台 → `activate` 唤醒 → 窗口可见、通知重新弹出、且仍停留在 `Providers` 页而不跳转 `Settings`）
