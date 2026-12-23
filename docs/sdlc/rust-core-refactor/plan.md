# Heimdall Rust 核心层重构 + 分发/数据目录重构 — Plan

> 状态：已执行完成（Phase 0–6，2026-12-21）；最终结构、验证证据与遗留项见 [COMPLETION.md](./COMPLETION.md)
> 前置：[intent.md](./intent.md)、[spec.md](./spec.md)
> 分支/worktree：`refactor/rust-core`（`D:\code\projects\heimdall.worktrees\rust-core`）
> 不修改 `agent-inbox` worktree；只读参考其 HANDOFF / `reference/`。

## 0. 实施原则与阶段门禁

- 按阶段推进，每阶段结束先跑对应验证并汇报证据，通过后再进入下一阶段。
- 行为基准：现有 TS 实现与测试；Rust 重写以黑盒对等 + 黄金 fixtures 为准，不在重写中顺手改业务语义。
- 开发期保留 TS Router 作对照；直到 Phase 1 全量对等后才在 Phase 2 切默认；Phase 6 收尾前删除 TS Router 专属代码。
- 依赖安装只在清单变更或门禁失败时进行；临时文件固定放 `tmp/`，结束清理。
- 不提交密钥/证书；签名均为 CI 可选 secrets；`agent-inbox` 目录只读。

## 1. 文件影响面总览

### 1.1 新增

- `Cargo.toml`、`rust-toolchain.toml`；`.gitignore` 增补 `target/`（及安装器 UI 构建产物）。
- `crates/heimdall-core/`：`Cargo.toml`、`src/lib.rs`、`config.rs`、`data_dir.rs`、`atomic_fs.rs`、`proxy.rs`、`pricing.rs`、`model_info.rs`、`usage.rs`、`logger.rs`、`control.rs`、`formats/*`、`tests/contracts.rs`。
- `crates/heimdall-router/`：`Cargo.toml`、`src/main.rs`、`http.rs`、`auth.rs`、`runtime_config.rs`、`upstream.rs`、`protocol.rs`、`streaming.rs`、`circuit_breaker.rs`、`reload.rs`、`control.rs`、`usage.rs`、`cache.rs`、`tests/router_parity.rs` 等。
- `crates/heimdall-native/`：`Cargo.toml`、`src/main.rs`、`src/protocol.rs`、`src/windows/{mod,hotkey,windows,focus}.rs`、`src/stub.rs`、测试。
- `crates/heimdall-installer/`：`Cargo.toml`、引擎库与模块（manifest/payload/transaction/processes/registry/shortcuts/pointer/migration/uninstall/safety/log/cli）、`src/bin/setup.rs`、`src/bin/uninstall.rs`、引擎测试；`ui/`（React+TS+Vite 向导）。
- `test/fixtures/contracts/`：中立黄金样例（config、pointer、usage、pricing/model-info、logs、pid、health/errors、control messages、native protocol）。
- `test/contracts/`：TS 侧契约黄金测试；`test/router-parity.test.ts`（TS/Rust 黑盒对照）；`test/installer/`（引擎/集成测试）。
- 构建/发布脚本：`scripts/build-rust-binaries.mjs`、`scripts/build-windows-installer.mjs`（替换 `build-inno-installer.mjs`）；macOS lipo/签名 hook 脚本（如 `scripts/electron-builder-hooks.cjs` 或等价）。
- Electron 新模块：`gui/electron/router-process.ts`、`gui/electron/router-control.ts`、`gui/electron/native-helper.ts`、数据目录/日志/原子写拆分模块、`gui/electron/updater/` 目录（拆分后）。

### 1.2 修改

- `gui/electron/main.ts`、`updater.ts`、`ipc-contracts.ts`、`preload.cjs`、`config-store.ts`、`data-location.ts`、`log-store.ts`、`notifications.ts`（import 路径/原子写/数据目录契约）、`gui/src/desktop-api.ts`/types（如 paths 字段变化）。
- `src/` 中主进程/渲染层仍使用的共享模块（config、logger、proxy、router-urls、remote-sources、notifications-schema、vscode-sync、model-id、model-info、usage、usage-store 只读汇总、pricing/model-info 缓存读取）；生成数据脚本与消费方。
- `scripts/generate-pricing-data.mjs`、`scripts/generate-model-info-data.mjs`、`package.json`（依赖/脚本/build 配置）、`tsconfig.json`（如启用 JSON import）。
- `.github/workflows/ci.yml`、`.github/workflows/release.yml`；现有相关测试 `test/*.test.ts`、`test/updater-scenario.ts`、`test/electron-lifecycle.test.ts`。

### 1.3 最终删除（Staged，不在前期误删）

- `src/server.ts`、`src/openai-protocol.ts`、`src/vendor-circuit-breaker.ts`、`src/runtime-config.ts`；`src/usage-store.ts` 中只保留/迁出只读汇总，删除写入器；`src/model-info-updater.ts`/`src/pricing-updater.ts` 只保留缓存读取或迁至 shared 后删除刷新器。
- `src/pricing-data.ts`、`src/model-info-data.ts`（由共享 JSON 取代）。
- Router 专属测试（经盘点确认后删除：`test/openai-protocol.test.ts`、`test/vendor-circuit-breaker.test.ts`、`test/runtime-config.test.ts` 等；`proxy.test.ts`/`usage.test.ts` 等主进程/UI 仍用的保留或迁 shared）。
- `build/heimdall.iss`、`scripts/build-inno-installer.mjs`、`scripts/prepare-electron-builder.mjs`（由 Rust/自研安装器构建链替代；`src/router` 拆分后的旧路径同步清理）。
- 最终把保留的 TS 共享模块整理到 `src/shared/`，更新全部 import。

## 2. 分阶段实施顺序

### Phase 0 — 基线、Cargo 骨架与黄金契约（不改运行时行为）

**改动文件**
- 新增 Cargo workspace 与 `heimdall-core` 骨架（§1.1）。
- `.gitignore` 加 `target/` 等构建产物。
- 新增 `test/fixtures/contracts/` 与 TS/Rust 双方契约测试读取同一 fixtures；把现有 TS 行为（config normalize/validate、pointer 编解码、usage normalize、cache schema、log 格式、health/pid 结构、错误体、configRevision）固化为 fixtures。
- `package.json`：增加 Rust/契约测试脚本入口（如 `cargo:test`、`test:contracts`），不改变现有运行路径。

**实现要点**
- `heimdall-core` 先实现 `config`、`data_dir`（读兼容）、`atomic_fs`、`formats`、`pricing/model_info/usage` 纯逻辑与单测；`cargo fmt/clippy` 通过。
- 对照 fixtures 校准 TS 当前行为；发现 TS 既有不一致时先记录，不擅自改行为（以兼容为优先，spec 已要求的改进单列）。

**验证 / 退出条件**
- `cargo test -p heimdall-core`、TS 契约测试、`npm run check`、现有 `npm test` 全绿。
- 无任何 Electron/Router/打包行为变化。

### Phase 1 — Rust Router 对等实现（双跑，不切换）

**新增/修改文件**
- 完成 `crates/heimdall-router/` 全部模块（§1.1、spec §4.2–§4.5）。
- `crates/heimdall-core` 补齐 proxy 解析、日志跨进程锁、cache 刷新、pricing/model-info 内置 JSON、usage 写入等模块。
- `test/router-parity.test.ts` + 可能的测试辅助 `test/helpers/`（mock 上游 SSE/HTTP、临时数据目录、process spawn）；现有 TS 测试中可作为 oracle 的用例继续保留。
- `package.json` 加 `cargo:build:router`/`cargo:test` 等脚本；Rust release/debug 产物路径约定。

**实现要点**
- 端点/鉴权/请求限制/协议转换/流式/故障转移/熔断/health/configRevision/用量/日志/缓存刷新/配置热加载/代理解析/环境变量覆盖全部对等。
- 控制通道 stdio NDJSON（`router_ready`、`reload-config`、`shutdown`、stdin EOF）；`router.pid` 不归 Router 写。
- 启动数据目录/配置路径通过 env 注入；独立运行行为保持。
- 先跑 TS 与 Rust 各自测试，再跑黑盒对照：同一 mock 上游、同一请求/配置/临时数据目录，比对 HTTP 状态/响应头/响应体/SSE 顺序、usage 事件/费用、缓存、关键日志/health。

**验证 / 退出条件**
- `cargo test --workspace`（此时含 router）通过；`cargo clippy -D warnings`、`cargo fmt --check` 通过。
- 所有 parity 场景通过（覆盖 spec §7.2）；现有 TS `npm test` 仍全绿。
- Electron 仍默认使用 TS Router；本阶段不切换、不删除 TS Router。

### Phase 2 — Electron 切换 Rust Router、拆分 main/updater、引入 native helper

**新增文件**
- `gui/electron/router-process.ts`（spawn/stdio 控制/ready/health/pid/stop/reload/日志管道）、`router-control.ts`（NDJSON 客户端/消息类型）、`native-helper.ts`（helper 生命周期/NDJSON 客户端）。
- `gui/electron/` 拆分模块：lifecycle / windows / tray / ipc / config-controller / data-controller / logs-controller / vscode-sync 等；`gui/electron/updater/` 拆分状态机/check/download/install/platform-adapter/logger。
- `crates/heimdall-native/` 实现与测试（Windows 实现、非 Windows stub）。

**修改文件**
- `gui/electron/main.ts`：瘦身为装配入口；`resolveRouterPath()` 替 `resolveNodePath()`；移除 `ELECTRON_RUN_AS_NODE`；dev/打包路径约定（`HEIMDALL_ROUTER_BIN`、`resources/bin/heimdall-router(.exe)`）；spawn env 保持 `ROUTER_CONFIG`/`HEIMDALL_DATA_DIR`/`HEIMDALL_INSTANCE_ID`/`HEIMDALL_MANAGEMENT_TOKEN`。
- `gui/electron/ipc-contracts.ts`/`preload.cjs`/`gui/src/desktop-api.ts`：`paths.nodePath` → `routerPath`/必要时 `nativeHelperPath`，更新测试 `test/ipc-contracts.test.ts`、`test/electron-lifecycle.test.ts`。
- `test/electron-lifecycle.test.ts`：优先用 `HEIMDALL_ROUTER_BIN` 或 cargo 构建产物启动 Rust Router；覆盖 ready/reload/stop/健康校验/pid 清理/异常退出。
- TS 客户端单测（mock child process）：控制协议消息解析/超时/重启；native helper 客户端协议。
- `package.json` dev 脚本可在需要时构建 Rust 二进制（不改变最终打包）。

**实现要点**
- 主进程仍通过 `/health` + management token + instanceId 确认 ownership；`router.pid` 格式/清理保持；退出时 `shutdown` + 超时强杀。
- `main.ts`/`updater.ts` 拆分严格行为不变，先以既有测试回归。
- 本阶段 Windows 仍可跑旧打包（不含 native helper 实际业务）；不实现 Agent Inbox UI/逻辑。

**验证 / 退出条件**
- `cargo test --workspace`（native）通过；`npm run check`、`npm test`、`npm run gui:build`、`npm run test:electron` 全绿。
- 开发模式与 Electron 生命周期测试默认启动 Rust Router 成功；TS Router 仍保留但不再被主进程默认使用（仅 parity 测试引用）。
- 记录拆分前后行为回归证据。

### Phase 3 — 数据目录统一契约、原子写/并发、共享 JSON 数据

**修改/新增文件**
- `gui/electron/data-location.ts` 与 `test/data-location.test.ts`：接入优先级的 `--data-dir`、`HEIMDALL_USER_DATA_DIR`、`data-location.ini`、平台默认；Windows 默认 `%APPDATA%\Heimdall`；无效/不可写指针改为保留 + 会话回退默认 + 警告（去掉自动清空指针的破坏性重置）；保留 UTF-8/UTF-16/GBK 读取与原子写。
- 新增 `gui/electron/atomic-file.ts`（或 `src/shared/atomic-file.ts`）：临时文件唯一名 + flush/fsync + Windows 覆盖重试 + 清理；覆盖 `config-store.ts`、`data-location.ts`、日志追加锁等。
- `src/logger.ts` / Rust `logger`：多写方日志 append 使用同一跨进程锁约定；保留格式/脱敏/滚动；`test/logger.test.ts`、`test/log-store.test.ts` 适配。
- 生成数据：`scripts/generate-pricing-data.mjs`、`generate-model-info-data.mjs` 改为校验/维护 `data/pricing.json`、`data/model-info.json`（保留 `--from-gist`/`--check` 语义，不再生成 TS 常量）；删除 `src/pricing-data.ts`、`src/model-info-data.ts`；更新 `src/usage.ts`、`src/model-info.ts`、渲染层/主进程/测试 import 直接消费 JSON；`tsconfig.json` 启用/适配 JSON 导入（按实际类型检查结果选择 `resolveJsonModule` 或 loader）；Rust `heimdall-core` 编译内嵌同一 JSON。
- `gui/electron/main.ts` 数据目录相关逻辑改走新模块；`config-store.ts` 保持 revision 冲突语义。

**实现要点**
- 保持老用户 `D:\App\Heimdall` 安装目录 + D 盘指针/数据不变；开发模式默认 appDir 不变；测试用隔离目录。
- 跨语言黄金测试覆盖新优先级、无效指针、并发写/半截文件恢复、日志锁、共享 JSON 两端结果一致。
- `npm run check` 更新为校验 JSON 而非 TS 生成文件。

**验证 / 退出条件**
- TS/Rust 契约测试全绿；`npm run check`、`npm test`、GUI 构建通过；`test/data-location.test.ts` 扩展覆盖真实老用户 D 盘指针样例。
- 确认无代码再写 `src/pricing-data.ts`/`src/model-info-data.ts`。

### Phase 4 — 自研 Windows 安装器引擎 + WebView2 向导

**新增文件**
- `crates/heimdall-installer/` 完整引擎与 `setup`/`uninstall` 二进制；Cargo 测试 fixtures。
- `crates/heimdall-installer/ui/`：React + TS + Vite 静态向导（亮/暗、中/英、页面流、bridge），构建产物嵌入二进制（`include_dir`/`rust-embed` 等）。
- `scripts/build-windows-installer.mjs`：组装 `win-unpacked` + Rust 二进制 + 共享 JSON → 载荷归档/manifest → 构建 setup/uninstall → 输出 `release/heimdall-Setup-<version>.exe`；`scripts/build-rust-binaries.mjs` 构建 Windows 目标。
- 安装器测试 fixtures（旧 NSIS/Inno 注册表项、旧指针 UTF-8/UTF-16/GBK、自定义 D 路径、中文/空格/长路径、损坏载荷等）。

**实现要点（按 spec §6.2–§6.6）**
- 引擎与 UI 解耦；静默/更新/卸载静默不依赖 WebView2；缺 WebView2 交互原生引导。
- 事务 staging/backup/rollback；Restart Manager 关闭/等待应用；校验 SHA-256 manifest；程序/数据目录分离校验；指针写/迁移/保留；旧 NSIS/Inno 迁移清理；收据/数据标记/卸载注册；安全删除。
- UI 页面：欢迎/升级识别 → 程序目录 → 数据目录 → 附加任务 → 确认 → 进度/失败回滚 → 完成；卸载确认页（默认保留数据）。
- CLI 参数/退出码/更新模式按 spec §6.6；`--update` 成功重启新版、失败回滚重启旧版；日志结构化脱敏。
- 本阶段不改 electron-builder 最终默认发布脚本前，可先用临时脚本产物做本地验证；不删除旧 Inno 文件直到 Phase 5/6。

**验证 / 退出条件**
- 引擎单元测试（纯逻辑/事务/迁移/安全删除/注册表/CLI）全绿；UI `tsc`/Vite 构建通过 + bridge mock 测试；人工视觉验收（亮/暗/中英/高 DPI/键盘）。
- Windows 集成验证：新装（默认/自定义 D/中文/空格/长路径）、静默安装、升级保留自定义程序目录 + D 数据目录、旧 NSIS/Inno fixture 迁移、卸载保留/删除/静默、损坏载荷/写失败回滚、运行中进程处理、`--update` 成功/失败回滚。
- 日志/退出码/数据安全校验证据齐全。

### Phase 5 — 打包/更新/发布/CI/签名与 macOS universal

**修改文件**
- `package.json`：
  - `build.win.extraResources` 放入 `bin/heimdall-router.exe`、`bin/heimdall-native.exe`，移除 `build/bin/node.exe`；`files`/`asarUnpack` 移除 Router 专属 TS 与不再需要的解包项（保留主进程需要的 undici/zod 等）；纳入共享 `data/*.json` 等资源。
  - `build.mac.extraResources` 纳入 universal `bin/heimdall-router`（及 stub/native 如需）；保留现有图标/tray 资源。
  - scripts：`dist:windows`、`dist:windows:dir`、`dist:mac` 接入 Rust 构建、新安装器构建；移除对 `prepare-electron-builder.mjs`/`build-inno-installer.mjs` 的调用；新增 cargo 构建/测试脚本。
- `gui/electron/updater/install.ts`（拆分后）：Windows `installUpdate()` 调新安装器 CLI（如 `--update --silent`），保留 spawn 失败错误状态/日志；macOS 保持 `quitAndInstall(false, true)`；更新 `test/updater.test.ts`、`updater-scenario.ts` 的 Windows 期望参数/场景，新增失败回滚/重启场景（mock）。
- 新增 electron-builder hooks（afterPack/afterSign 或等价）：macOS lipo 产物逐一二进制 codesign（hardened runtime/timestamp），再接现有 notarization/staple；Windows 可选签名脚本/步骤（有 secrets 则签名全部 exe，无则提示 unsigned）。
- `.github/workflows/ci.yml`：Rust toolchain/cache/fmt/clippy/test 矩阵；`.github/workflows/release.yml`：Windows/macOS Rust 构建（mac 双 target + lipo）、新安装器构建、资产名/latest*.yml 校验保持；现有版本/测试门禁保留。
- `scripts/build-rust-binaries.mjs` 支持 `--target`/mac universal 组装与产物复制。

**实现要点**
- 保持发布资产名：Windows `release/heimdall-Setup-<version>.exe` + `latest.yml`；macOS `dmg/zip` + `latest-mac.yml`；更新 feed 无需改 URL。
- macOS Rust Router universal（`x86_64-apple-darwin` + `aarch64-apple-darwin` → lipo）；无 `ELECTRON_RUN_AS_NODE`/node.exe。
- Windows 移除 `scripts/prepare-electron-builder.mjs` 的 node 拷贝；不再生成/使用 Inno 安装包。

**验证 / 退出条件**
- `npm run dist:windows` 产出新 setup exe + latest.yml，资产校验通过；产物中无 `node.exe`/无 Inno 产物；安装/升级/更新/卸载验证通过。
- `npm run dist:mac` 产出 universal dmg/zip + latest-mac.yml；验证两架构二进制、codesign（有证书时含公证）与无 secrets unsigned 构建；Electron 生命周期测试通过。
- 记录二进制/安装包体积基线对比；`cargo fmt/clippy/test`、`npm run check/test/gui:build/test:electron` 全绿。

### Phase 6 — 清理、全量回归、文档与交接

**改动**
- 删除 TS Router 专属实现与测试（§1.3），`src/shared/` 整理与 import 全量更新；删除 `src/pricing-data.ts`/`src/model-info-data.ts`。
- 删除 `build/heimdall.iss`、`scripts/build-inno-installer.mjs`、`scripts/prepare-electron-builder.mjs`；清理 `package.json`/workflows/文档中过时引用。
- 盘点并移除仅为 TS Router 存在的依赖/asarUnpack 项（例如 Router 不再需要的 undici 解包；如主进程代理仍用则保留）。
- 更新 `README`/相关说明（如安装器/数据目录变化）和 `docs/sdlc/rust-core-refactor/` 交接说明；保留 `HANDOFF.md` 历史或标注已由本重构覆盖。
- 最终全量门禁 + Windows/macOS 验证矩阵（安装/升级/自定义 D/中文/旧版迁移/卸载/更新/回滚/签名构建）；清理 `tmp/`；输出完成证据与后续 Agent Inbox 交接要点。

**退出条件**
- spec §7 所有验收项完成并有证据；最终包不含 `node.exe` 与 TS Router；无需保留 `legacy/` 死代码；工作区只有预期提交改动。

## 3. 测试安排

- **Rust**：`cargo fmt --check`、`cargo clippy --workspace --all-targets -- -D warnings`、`cargo test --workspace`（core/router/native/installer 引擎；Windows 平台测试按 cfg 运行，macOS 编译 stub/router）。
- **TS**：`npm run check`（含数据 JSON 校验/未再依赖生成 TS）、`npm test`（保留/迁移共享与桌面测试，移除 Router 专属后更新脚本）、`npm run gui:build`、`npm run test:electron`。
- **跨语言/黑盒**：`test/contracts/*.test.ts` + Rust `tests/contracts.rs` 共用 `test/fixtures/contracts/`；`test/router-parity.test.ts` 对比 TS/Rust Router；开发期双跑，切换后保留 Rust 回归与必要对比 fixtures（TS Router 删除后由 fixtures/快照固化）。
- **安装器**：Rust 引擎单测 + fixtures；Windows 集成场景脚本/VM；UI TypeScript 构建 + bridge mock + 人工视觉验收；更新器 mock/真实场景（`updater.test.ts`、`updater-scenario.ts`）覆盖 Windows 新 CLI 与失败回滚、macOS 不变。
- **打包验证**：release dry-run/CI workflow 资产校验；macOS `codesign --verify --deep --strict`（有证书时）、`lipo -info`；Windows 产物中检查无 `node.exe`/Inno 产物。

## 4. 主要风险与回滚

- 每阶段独立可运行：Phase 1 Rust Router 未切换前现有 TS 运行完全不受影响；Phase 2 可通过测试环境变量 `HEIMDALL_ROUTER_BIN` 回退/对照。
- 安装器事务失败必须回滚旧版本并保留数据；收尾前保留旧构建脚本直到新链路验证通过再删除。
- 跨语言契约变更先加 fixtures/双端测试再改实现；日志锁/原子写改动先做故障注入验证。
- 任一阶段门禁失败不进入下一阶段；需要偏离 spec 时先回写 spec 并请用户确认。

## 5. 预计交付顺序（供批准）

`Phase 0 → Phase 1 → Phase 2 → Phase 3 → Phase 4 → Phase 5 → Phase 6`

每阶段完成后向用户汇报：改动文件、验证命令与结果、未决事项/下一阶段计划；未获批准不进入下一阶段或改动业务代码。
