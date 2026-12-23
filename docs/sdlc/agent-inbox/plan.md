# Agent Inbox 迁移进 Heimdall — Plan

> 状态：执行中（2026-12-23）
> 前置：[intent.md](./intent.md) · [spec.md](./spec.md)

## 实施步骤

1. **Rust 核心层（`heimdall-core` + `heimdall-router`）**
   - 新增 `crates/heimdall-core/src/inbox.rs` 并在 `lib.rs` 导出。
   - 更新 `crates/heimdall-core/src/config.rs`、`crates/heimdall-core/src/control.rs`（新增 `inbox` 配置段与 `InboxUpdated` 控制消息）。
   - 更新 `crates/heimdall-router/src/server.rs`（新增 `POST /v1/inbox/event`、`GET /v1/inbox/sessions`、`DELETE /v1/inbox/sessions/:id`、`DELETE /v1/inbox/sessions`）。
   - 更新 `src/shared/config.ts`、`src/shared/inbox.ts` 与 `test/fixtures/contracts/config.json`。
2. **Electron 主进程（`gui/electron/`）**
   - 新增 `agent-hooks.ts`、`agent-jump.ts`、`agent-hotkey.ts`、`inbox-windows.ts`、`inbox-controller.ts`。
   - 更新 `router-control.ts` / `router-process.ts`（监听 `inbox-updated`）、`ipc-contracts.ts`、`preload.cjs`、`tray-controller.ts`、`main.ts`。
3. **React GUI（`gui/src/`）**
   - 更新 `types.ts`、`desktop-api.ts`、`mock-desktop-api.ts`、`config-draft.ts`、`winui-shell.tsx`、`App.tsx`、`main.tsx`。
   - 新增 `pages/inbox-page.tsx`、`pages/inbox-popup-view.tsx`、`pages/inbox-capsule-view.tsx`。
4. **测试与全量门禁**
   - 新增 `test/agent-inbox.test.ts`（纯逻辑 + 隔离临时目录 hook 安装/备份/移除 + 最小一入口守卫）。
   - 跑通 `cargo fmt`、`cargo clippy`、`cargo test --workspace`、`npm run check`、`npm test`、`npm run test:router-contract`、`npm run test:electron`、`npm run gui:build`。
