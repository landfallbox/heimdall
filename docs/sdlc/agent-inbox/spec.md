# Agent Inbox 迁移进 Heimdall — Spec

> 状态：实施与本地全量验证完成（2026-12-23），待提交 / 建 PR / 发版
> 分支/worktree：`feat/agent-inbox`（基于 `main` `7aade49`）
> 前置：[intent.md](./intent.md) · [HANDOFF.md](../../agent-inbox-migration/HANDOFF.md)

## 1. 待确认问题的默认决策

1. **Copilot CLI `providers.json` 一键同步**：本期暂不纳入，聚焦 Hook 驱动收件箱，避免扩大写入用户配置范围。
2. **悬浮胶囊初始位置**：默认屏幕右下工作区边缘（距右/下边距 24px），拖动后记住坐标。
3. **收件箱队列上限**：最多保留 **100** 条（FIFO 超限时淘汰最旧条目），避免 `inbox-sessions.json` 无限增长。

## 2. 总体架构（基于 Rust 核心 + TS 桌面适配层）

```text
Agent Stop/notify Hook (VS Code Copilot / Antigravity / Codex CLI)
   │  (relay script: heimdall-inbox-hook.ps1 / .sh, exit 0 never blocks)
   ▼  POST http://127.0.0.1:<port>/v1/inbox/event?source=<src>
   │  (Authorization: Bearer <router.apiKey>)
heimdall-router (Rust)
   │  heimdall_core::inbox::SessionStore -> atomic write <dataDir>/inbox-sessions.json
   │  emits stdout NDJSON: {"type":"inbox-updated"}
   ▼
Electron 主进程 (gui/electron/inbox-controller.ts)
   ├─ agent-hooks.ts     检测 / 启用 / 停用三来源全局 Hook（.heimdall.bak 备份，隔离模式禁写）
   ├─ agent-jump.ts      跳转（VS Code URI / heimdall-native window.focus / open folder）
   ├─ agent-hotkey.ts    标准组合键 globalShortcut + 双修饰键 heimdall-native hotkey.set
   ├─ inbox-windows.ts   popup（光标旁极简列表）+ capsule（Dynamic Island 圆点胶囊）
   └─ tray-controller.ts 菜单联动 + 未读提示
   ▼
React GUI (gui/src/)
   ├─ pages/inbox-page.tsx           队列 / 筛选 / 悬浮与快捷键 / Agent 接入（含内联 Test）
   ├─ pages/inbox-popup-view.tsx     hash #/inbox-popup（极简，无底栏/计数/提示）
   └─ pages/inbox-capsule-view.tsx   hash #/inbox-capsule（空态 32×32 圆点，有待看展开色点胶囊）
```

## 3. 配置与数据契约

### 3.1 `config.json` 新增 `inbox` 段

```json
{
  "inbox": {
    "enabled": true,
    "hotkeyEnabled": true,
    "capsuleEnabled": false,
    "hotkey": "Ctrl+Shift+Y",
    "agentsAutoInitialized": false,
    "capsulePosition": null
  }
}
```

- 归一化在 TS（`src/shared/config.ts`）与 Rust（`crates/heimdall-core/src/config.rs`）保持一致。
- **最少保留一种呼出方式**：当 `hotkeyEnabled === false && capsuleEnabled === false` 时，强制 `hotkeyEnabled = true`；UI 侧阻止同时关闭并提示。
- `capsulePosition` 为 `{ x: number, y: number } | null`。

### 3.2 `inbox-sessions.json`（位于 `<dataDir>/`）

- 权威写入方：`heimdall-router`（运行时）；Router 未启动时 Electron 可回退读取/原子写入。
- 每条记录：`id`, `source`（`copilot | antigravity | codex | custom`）, `sessionId`, `cwd`, `project`, `branch`, `summary`, `transcriptPath`, `turnCount`, `createdAt`, `updatedAt`。
- 排序：**FIFO**（`createdAt` 最早的排最前）。
- 去重：按 `(source, sessionId)`（`sessionId` 为空时按小写 `(source, cwd)`）原地更新 `summary`、`branch`、`turnCount`、`updatedAt`，不插队。
- 上限：超过 100 条时丢弃最旧条目。
- 摘要提取：优先取 `summary`/`last-assistant-message`/`message`/`title`；否则尝试读取 `transcriptPath` 尾部 24KB 的最后一条 assistant/model 文本；单行清理并截断 90 字符。
- Git 分支：纯文件读取 `.git/HEAD`（兼容 worktree `.git` 文件），不 spawn git 进程。

## 4. Router HTTP 接口（均需 `router.apiKey` 鉴权）

- `POST /v1/inbox/event`（可选 `?source=...`）：接收原始 Copilot/AGY/Codex 或规范化载荷，入队并返回 `{ ok: true, item }`，同时向 stdout 输出 `{"type":"inbox-updated"}`。
- `GET /v1/inbox/sessions`：返回 `{ ok: true, items: [...] }`。
- `DELETE /v1/inbox/sessions/:id`：移除指定条目，返回 `{ ok: true, removed: bool }`，并发 `inbox-updated`。
- `DELETE /v1/inbox/sessions`：清空队列，返回 `{ ok: true }`，并发 `inbox-updated`。

## 5. Electron 与原生能力

- **`agent-hooks.ts`**：
  - 全局用户级路径：`~/.copilot/hooks/heimdall-inbox.json`、`~/.gemini/config/hooks.json`、`~/.codex/config.toml`。
  - 中继脚本：Windows `<dataDir>/heimdall-inbox-hook.ps1`，macOS/Unix `<dataDir>/heimdall-inbox-hook.sh`（`0755`）；读取 Heimdall 活跃 `config.json` 端口与 apiKey，POST 本地回环，超时 2s，永远 `exit 0`。
  - 修改既有文件前写 `.heimdall.bak` 备份；**开发/隔离模式**（未打包或设 `ROUTER_CONFIG`/`HEIMDALL_USER_DATA_DIR`）禁止自动修改家目录。
- **`agent-jump.ts`**：复用 `heimdall-native` 的 `window.focus`（跨 Windows & macOS）+ `shell.openExternal` / `shell.openPath`。
- **`agent-hotkey.ts`**：标准组合键走 Electron `globalShortcut`（显式检测冲突）；纯双修饰键（如 `Ctrl+Shift`、`Ctrl+Alt`、`Shift+Alt`）走 `heimdall-native` `hotkey.set`。
- **`inbox-windows.ts`**：
  - `popup`：无边框透明置顶、不进任务栏、光标旁或胶囊旁定位并限制在 `workArea` 内、失焦 / `Esc` 自动隐藏。
  - `capsule`：无边框透明置顶、可拖曳（区分点击与拖动阈值）、保存坐标、空态 `32×32` 圆点 / 有待看展开为来源色点+计数胶囊。

## 6. 验收标准

- [x] `crates/heimdall-core` 单测覆盖 FIFO、去重、摘要清理、分支解析、上限 100、三来源载荷解析、原子写。
- [x] `crates/heimdall-router` 覆盖 `/v1/inbox/*` 鉴权、入队/查询/删除/清空与 `inbox-updated` 控制消息。
- [x] TS/Rust `config.json` 契约黄金测试通过（含 `inbox` 默认值与双关兜底）。
- [x] `agent-hooks.ts` 幂等安装/移除与 `.heimdall.bak` 备份单测通过（隔离临时目录，不触碰真实家目录）。
- [x] `npm run check`、`npm test`、`npm run test:router-contract`、`npm run test:electron`、`npm run gui:build`、`cargo fmt/clippy/test` 全绿。
