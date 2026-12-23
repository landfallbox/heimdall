# Heimdall Rust 核心层重构 + 分发/数据目录重构 — 完成记录

> 完成日期：2026-12-21
> worktree：`D:\code\projects\heimdall.worktrees\rust-core`
> 分支：`refactor/rust-core`（基线 `8300039`，对应 v0.27.1 之后）
> 关联：[intent.md](./intent.md) · [spec.md](./spec.md) · [plan.md](./plan.md) · [HANDOFF.md](./HANDOFF.md)

## 1. 结论

Phase 0–6 的代码、清理与可本地验证的门禁均已完成。仓库不再包含 TypeScript Router 实现、`node.exe` 运行时或 Inno Setup 打包链路；最终安装包由 Rust 自研安装器构建。仍在真机/CI 上待验证的部分与已知功能缺口见 §4。

## 2. 最终代码结构

| 位置 | 内容 |
|---|---|
| `crates/heimdall-core` | 共享 Rust 领域逻辑与契约（config、data_dir、atomic_fs、usage、pricing、model_info、logger、protocol、proxy、runtime_config、control、cache） |
| `crates/heimdall-router` | Rust HTTP Router 二进制（端点、协议转换、流式、故障转移、熔断、用量与费用、缓存刷新、热加载、控制协议） |
| `crates/heimdall-native` | Windows 原生 helper（双修饰键、窗口枚举/聚焦）；非 Windows 为 stub |
| `crates/heimdall-installer` | 自研 Windows 安装/卸载引擎、`heimdall-pack`、WebView2 向导（`webview2` feature） |
| `src/shared/` | 桌面层仍使用的 TS 契约与只读适配（config、logger、usage 汇总/规范化、pricing/model-info 缓存读取与校验、proxy、remote-sources、notifications-schema、vscode-sync、router-urls、shared-data） |
| `data/*.json` | TS 与 Rust 共用的 pricing / model-info 基线条目 |
| `gui/electron/` | 主进程薄适配层：`main.ts`、`router-process.ts`、`router-control.ts`、`native-helper.ts`、`paths.ts`、`updater.ts`、`updater-release.ts` 等 |
| `test/` | 共享契约黄金测试（`test/contracts/`、`test/fixtures/contracts/`）、Rust Router 行为契约快照（`test/router-contract.test.ts` + `test/fixtures/router/expected.json`）、桌面层单测与 `test/electron-lifecycle.test.ts`、`test/fallback-smoke.test.ts` |

### Phase 6 清理明细

- 删除 TS Router 专属实现与测试：`src/server.ts`、`src/openai-protocol.ts`、`src/vendor-circuit-breaker.ts`、`src/runtime-config.ts`、`test/openai-protocol.test.ts`、`test/vendor-circuit-breaker.test.ts`、`test/runtime-config.test.ts`。
- 删除旧安装器产物/脚本：`build/heimdall.iss`（`build-inno-installer.mjs`、`prepare-electron-builder.mjs` 已于 Phase 5 删除）。
- 其余共享 TS 模块全部迁入 `src/shared/`，外部 import（`gui/`、`test/`、`scripts/`）已更新。
- `src/shared/usage-store.ts` 只保留只读汇总与读取工具；`usage/YYYY-MM.jsonl` 由 Rust Router 单一写入。
- `src/shared/pricing-updater.ts`、`model-info-updater.ts` 的刷新/合并/写缓存循环已移除（由 Router 承担），TS 侧只保留缓存读取、校验与远端抓取辅助。
- `package.json`：`files` 收敛为 `src/shared/**/*`，`asarUnpack` 去掉 `src/**/*`（仅保留主进程仍需要的 `undici`/`zod`），恢复 `dist:windows:dir`，`test` 移除已删除测试，`test:router-contract` 取代 `test:router-parity`。
- `gui/electron/paths.ts` 的 `looksLikeAppDir` 改为识别 `src/shared`。
- README 更新为 Rust 核心 + TS 桌面层说明、新的构建/签名/质量门禁命令。
- `.gitignore` 清理重复项与旧 Inno 注释。

## 3. 本地已执行的验证（2026-12-21）

| 验证项 | 结果 |
|---|---|
| `npm run cargo:fmt`（`cargo fmt --all -- --check`） | 通过 |
| `npm run cargo:clippy`（`cargo clippy --workspace --all-targets -- -D warnings`） | 通过 |
| `cargo clippy -p heimdall-installer --features webview2 --all-targets -- -D warnings` | 通过 |
| `npm run cargo:test`（`cargo test --workspace`） | 通过（含 core 契约、installer 引擎、native 协议、router 控制/熔断） |
| `npm run check`（`tsc --noEmit`、脚本语法检查、`data/*.json` 校验） | 通过 |
| `npm test`（含 `fallback-smoke`、`usage`、`pricing-updater`、`model-info-updater`、`gist-sync`、`contracts/core-contracts` 等） | 通过 |
| `npm run test:router-contract` | 通过（34 组 Rust Router 行为快照） |
| `npm run test:electron` | 通过（主进程启动 Rust Router、配置热重载、通知弹窗、退出清理） |
| `npm run gui:build` | 通过（仅 chunk 体积提示） |
| `npm run dist:windows` | 通过，产出 `release/heimdall-Setup-0.27.1.exe` + `release/latest.yml` |
| `cargo test -p heimdall-installer --all-targets` | 通过（56 个库测试 + 4 个 Windows CLI 集成测试；覆盖自包含 setup、升级、损坏载荷、回滚、保留/删除数据与 payload staging 清理） |
| 安装包校验 | `latest.yml` 的 sha512/size 与实际 setup 一致；`parseLatestYml` 可解析；setup 内嵌 payload 清单 `version=0.27.1`、418 个文件、无 `node.exe` |
| 产物内容 | `release/win-unpacked` 无 `node.exe`；`app.asar` 仅含 `src/shared/*` 与 `data/*.json`；`app.asar.unpacked` 仅 `node_modules`；`resources/bin/` 下为 `heimdall-router.exe`、`heimdall-native.exe` |

### 行为基准说明

- TS 与 Rust 共享契约仍由 `test/fixtures/contracts/` 双端断言（TS 侧 `test/contracts/core-contracts.test.ts`，Rust 侧 `crates/heimdall-core/tests/contracts.rs`）。
- 删除 TS Router 后，原先的 TS/Rust 黑盒对照（`test/router-parity.test.ts`）改为 Rust 行为契约快照 `test/router-contract.test.ts` + `test/fixtures/router/expected.json`；快照由收敛后的 TS 实现运行结果生成并人工审阅关键项，覆盖认证、`/v1/models`、健康检查、非流式/流式对话与用量、协议转换、错误与校验、embeddings、custom 透传、缓存刷新与费用、故障转移与熔断、配置热加载/重启字段、控制协议 reload。需要有意变更行为时设 `HEIMDALL_ROUTER_SNAPSHOT=1` 重建并审阅 diff。

### 本机测试环境注意

本机 Windows 开启系统代理（`127.0.0.1:7890`）且无 `NO_PROXY`。测试内的本地 mock server 会被代理转发导致 502；已在相关测试内显式设置 `NO_PROXY=127.0.0.1,localhost`（`pricing-updater`、`model-info-updater`、`gist-sync`、`electron-lifecycle`、`fallback-smoke`）。产品代码的代理行为未改。

## 4. 尚未完成 / 待外部环境验证

1. **macOS 验证**：`dist:mac`、universal lipo、codesign hardened runtime 校验与公证只能在 macOS runner/CI 执行；配置与 `afterPack`/`afterSign` 钩子已就位，本机未实跑。
2. **带真实证书的 Windows 签名**：本机无证书，仅验证了未配置 `CSC_LINK` 时的unsigned路径；真实签名与 `signtool` 可用性待 CI secrets 验证。
3. **真实安装/升级/更新/卸载矩阵**：未在本机对现有真实安装执行（本机存在真实旧 Inno 注册表项，直接运行安装器会改动真实安装）；已补充隔离沙箱中的 4 个 CLI 集成测试，覆盖自包含 setup、静默安装、升级、损坏载荷、锁文件回滚、保留/删除数据、卸载指针清理与 payload staging 清理。真实旧版本迁移、运行中的真实 Electron 进程、真实签名安装仍待专用测试机/CI。
4. **Phase 4 功能缺口（2026-12-21 已补齐）**：
   - 安装器写入 `HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\<APP_ID>` 卸载项（DisplayName、DisplayVersion、Publisher、InstallLocation、DisplayIcon、UninstallString、EstimatedSize、InstallDate、InstallSource、NoModify/NoRepair），卸载时删除。
   - 桌面与开始菜单快捷方式通过 ShellLink COM（`IShellLinkW`/`IPersistFile`）创建，卸载时删除；由 `InstallPlan.desktop_shortcut` / `start_menu_shortcut` 控制。
   - 交互向导完成安装后按「安装完成后运行 Heimdall」勾选（默认勾选）启动应用；启动失败只作为警告。
   - 安装器结构化 JSONL 日志写入 `%TEMP%\Heimdall\installer-<时间戳>-<pid>.log`，启动时打印路径。
   - 从 setup exe 解压的 `.heimdall-payload-<pid>` 临时目录在 payload 读取完毕后清理。
   - 新增 `--no-shell-integration`（便携安装与集成测试用，卸载时同样跳过 shell 清理）。
   - 本地已用临时目录完成一次真实往返：静默安装后注册表项与两处快捷方式存在，卸载后全部移除，日志为 JSONL。
   - 仍待人工验收：交互向导亮/暗主题、中/英、高 DPI、键盘操作的视觉验收。
5. **安装器向导 UI 已于 2026-12-22 按方案 B 重构落地**：[wizard.html](../../../crates/heimdall-installer/src/ui/wizard.html) 改为一屏极简三态原地切换（准备 / 进度 / 完成或失败），使用真实 `build/icon.svg` 品牌图标、仅版本号副标、左上角 `中 / EN` 切换、框外标签 + 单行图标输入框槽 + 细边框「更改」按钮；[host.rs](../../../crates/heimdall-installer/src/ui/host.rs) 窗口尺寸同步调整为 `560×520`（最小 `520×480`）。同时修复了真实 `wry` IPC 桥接（改为 `window.ipc.postMessage(JSON.stringify(...))` 并注册 `window.__heimdallEvent`）。仍待桌面端实际打开安装包做高 DPI / 真实流程手测。
6. **`heimdall-native` macOS 原生实现（代码与打包配置已完成，待 macOS CI/真机编译运行验证）**：
   - 新增 [crates/heimdall-native/src/platform/macos.rs](../../../crates/heimdall-native/src/platform/macos.rs)（纯 CoreGraphics / CoreFoundation FFI 实现 `hotkey.set` 双修饰键松开监听、`window.list` 屏幕窗口枚举、`window.focus` 通过 `osascript`/System Events 聚焦并提示权限错误；无额外 crates.io 依赖）。
   - [scripts/build-rust-binaries.mjs](../../../scripts/build-rust-binaries.mjs)、[package.json](../../../package.json)（`build.mac.extraResources` / `build.mac.binaries`）和 [.github/workflows/release.yml](../../../.github/workflows/release.yml) 已同步纳入 `heimdall-native` universal 构建、签名与架构校验。
   - 本机仅安装 `x86_64-pc-windows-msvc` 目标，macOS 实际编译、权限弹框与聚焦行为需在 macOS runner/真机验证。
7. **安装器 3 处代码缺口已于 2026-12-22 修复并通过本地测试**：
   - 新增 [crates/heimdall-installer/src/processes.rs](../../../crates/heimdall-installer/src/processes.rs)：通过 Windows Restart Manager 仅识别并优雅关闭 `install_dir` 内的 Heimdall 相关进程（先礼后兵，且通过独立 `RM_UNIQUE_PROCESS` 会话隔离，绝不误关无关进程），覆盖安装/升级/卸载路径。
   - [crates/heimdall-installer/src/legacy.rs](../../../crates/heimdall-installer/src/legacy.rs) 补齐旧 Inno Setup 静默卸载（`unins000.exe /VERYSILENT /SUPPRESSMSGBOXES /NORESTART`，不删数据）与 `_is1` 注册表/公共桌面快捷方式清理；并在 [engine.rs](../../../crates/heimdall-installer/src/engine.rs) 中严格放在新载荷解压校验通过后且受 `plan.shell_integration` 门控（防止测试误动真实注册表）。
   - 修复 [engine.rs](../../../crates/heimdall-installer/src/engine.rs) 数据迁移源目录 bug：新增 `previous_data_dir()`，从已有有效指针读取旧目录而非硬编码默认目录。
   - 验证：`cargo fmt --all -- --check`、`cargo clippy --workspace --all-targets -- -D warnings`、`cargo clippy -p heimdall-installer --features webview2 --all-targets -- -D warnings`、`cargo test --workspace`（`heimdall-installer` 61 单测 + 4 集成测试全过）及 `npm run check` 均通过。

## 5. 后续 Agent Inbox 交接要点

- 数据目录解析优先级、指针兼容、迁移/保留/删除规则以 `spec.md` §6.1 为准；Agent Inbox 持久化文件放入同一数据目录，遵循单写方/原子写约定。
- `heimdall-native` 的 stdio NDJSON 协议与 `heimdall-native` / `heimdall-router.exe` 在打包产物中的位置（`resources/bin/`）已稳定；Agent Inbox 可直接复用。
- 开发/测试路径：`gui/electron/paths.ts` 支持 `HEIMDALL_ROUTER_BIN` / `HEIMDALL_NATIVE_HELPER_BIN` 覆盖；`test/electron-lifecycle.test.ts` 是主进程与 Rust Router 集成测试范例。
- 回到 `agent-inbox` worktree（`feat/agent-inbox`）继续迁移，不在本分支实现 Agent Inbox UI/逻辑。
