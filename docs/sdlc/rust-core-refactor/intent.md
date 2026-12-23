# Heimdall Rust 核心层重构 + 分发/数据目录重构 — Intent

> 范围：工作流 A（Rust 核心层与原生 helper 重写）+ 工作流 B（分发、安装器与应用/数据目录重构），同一项目、同一分支（`refactor/rust-core`）推进。

## 当前问题

1. **核心层语言与职责不统一，打包冗余**
   - Router 是独立 Node 子进程（`src/`），Electron 主进程也是 TS 且直接 import 其中多个共享模块（配置、用量、缓存、日志、代理等），语言边界与职责边界不清晰。
   - Windows 打包必须额外附带一份 Node 运行时（`build/bin/node.exe`，约 90.7 MB）；macOS 则依赖 `ELECTRON_RUN_AS_NODE=1` 让 Electron 充当 Node。
   - Agent Inbox 等后续功能需要 Electron 没有直接 API 的 Win32 原生能力（纯双修饰键监听如 `GetAsyncKeyState`，窗口枚举/聚焦如 `EnumWindows` + `SetForegroundWindow`），每次都要单独决策“是否引入 Rust”，缺少统一归属。

2. **安装器与数据目录体验不满意**
   - 当前 Windows 安装流程由 Inno Setup 6（`build/heimdall.iss`）打包 electron-builder 的 `win-unpacked` 产物；虽已从旧 NSIS 切换并加入数据目录页面，但整体流程与体验仍被认为“有点混乱”。
   - 应用安装目录与用户数据目录没有形成清晰、统一的契约；默认位置偏 C 盘 / 用户目录；安装时自定义数据目录（如放到 D 盘）、后续迁移与保留数据的体验不足。
   - 缺少对成熟开源项目实践的调研依据，安装器选型、升级/卸载保留策略、portable 模式等尚未系统评估。

3. **跨边界契约与可维护性风险**
   - TS 与未来 Rust 两端共享配置文件、用量文件、定价/模型信息缓存、日志与管理接口等格式，存在双份实现漂移风险。
   - Electron 主进程 `main.ts`、`updater.ts` 过大，JSON 存储缺少统一原子写/串行化约定，跨进程写同一数据目录存在竞态隐患。

## 期望结果

### 工作流 A：Rust 核心层重写

- 建立 Cargo workspace（名称暂定，spec 定稿）：`heimdall-router` 完整替代 `src/server.ts` 及 Router 专属逻辑；`heimdall-native` 提供原生 helper 并可持续扩展。
- Rust Router 对等覆盖现有行为：`/health`、`/v1/models`、`/v1/chat/completions`、`/v1/responses`、`/v1/embeddings`；流式转发、协议转换、故障转移、供应商熔断、用量与费用统计、定价/模型信息缓存刷新、配置热加载、日志、管理 token 鉴权与 `HEIMDALL_INSTANCE_ID` 等环境变量语义。
- 原生 helper 至少提供 Agent Inbox 所需的双修饰键监听与窗口枚举/聚焦能力，并提供清晰接口约定供后续 Agent Inbox 迁移直接复用。
- 先立跨语言契约与兼容测试：配置 schema/默认值/归一化/校验，用量、定价与模型信息缓存、日志格式，`/health` 与管理 token/instanceId 语义，以及后续 Agent Inbox 事件协议（届时详设）；以样例文件和黄金测试保证 TS 与 Rust 双向兼容，防止格式漂移。
- 以黑盒对比回归验证 Rust Router 与 TS 版行为等价。
- TS/Rust 风险边界采用「单一写入方 + 中立契约 + 黄金样例 + `src/` 分层」：Rust 负责 Router 全部运行时及用量/缓存/日志写入，Electron 主进程负责配置编辑写入与桌面功能；双端共享格式契约与黄金样例，避免双份逻辑漂移。生成数据（定价/模型信息）改为语言无关 JSON，TS/Rust 共用同一份。构建期脚本继续 Node/TS，仅运行时核心与原生能力迁 Rust。
- TS 版 Router 三阶段去留：开发期保留作黑盒对照 → 全量对等后打包默认切 Rust（TS Router 不进最终包）→ 收尾前在本分支删除 TS Router 专属代码与测试，只留 TS `shared` 契约/只读适配，不留 `legacy/` 死代码。
- Electron 主进程保持 TS，收窄为薄桌面适配层（窗口、托盘、自动更新、对话框、剪贴板、IPC 契约等）；改为 spawn Rust 二进制，移除打包的 `node.exe`。
- 顺带治理纳入本次：按职责拆分 `main.ts` / `updater.ts`（行为不变）；统一 JSON 原子写与并发安全（单一写入方 + 原子写 + 进程内串行，仅多写入方文件加跨进程锁）；跨语言契约黄金测试列为必做。
- Renderer 继续 React + TypeScript，前端 UI 样式与交互保持不变。

### 工作流 B：分发、安装器与数据目录重构

- **Windows 安装器改为自研**：使用 Rust 安装引擎 + WebView2/HTML 现代向导，完全替代 Inno Setup；接受其作为正式 Rust 子项目维护的复杂度（解压/校验、安装/覆盖/回滚、静默与更新模式、卸载器、旧版迁移、安全校验等），不再使用 Inno/NSIS 皮肤或外挂 UI 拼装方案。静默/更新模式不启动 WebView2 界面，不依赖 WebView2。
- 安装向导重点：现代 UI 与 Heimdall 品牌观感；per-user 免管理员安装；同时提供「程序安装目录」与「数据目录」两个独立可选路径，默认值走 C 盘标准路径并保证存在/可新建，用户可改到 D 盘或其他位置；安装、升级与业务逻辑遵守同一数据目录契约。
- **数据目录解析契约**（Electron 主进程、Rust Router、安装器、更新器、卸载器全部遵守）：
  - 优先级：显式环境变量/启动参数 > 用户选择的指针 `data-location.ini` > 平台默认；非法/不可写指针回退默认并提示，不自动删除旧数据。
  - Windows 新装默认：程序 `%LOCALAPPDATA%\Programs\Heimdall`；数据 `%APPDATA%\Heimdall`；安装时可选自定义到其他位置。
  - macOS 默认：`~/Library/Application Support/Heimdall`；支持 App 内查看、打开、修改、迁移数据目录（dmg 拖拽安装不提供安装时目录页）。
  - 本期不做 portable 模式（程序目录旁 `data` 哨兵模式以后按需追加）；不承诺 Linux。
- **老用户兼容优先**：保留 `data-location.ini` 的位置/格式/编码（UTF-8/UTF-16/GBK）；若用户已有自定义 D 盘数据目录或自定义安装目录，升级时自动检测现安装与现有指针，沿用当前位置，不强行装回默认路径、不重写指针、不迁移/删除数据，除非用户主动选择新目录。
- 保留旧安装器迁移路径：自研安装器兼容并清理旧 electron-builder NSIS 与现有 Inno 安装（注册表卸载项、旧快捷方式、必要时静默运行旧卸载器），不碰用户数据。
- 卸载策略保持：静默卸载保留数据；交互式卸载询问是否同时删除用户数据，默认保留；用户明确确认才删除，删除前做目录安全校验，避免误删自定义 D 盘共享/根目录。
- 应用内提供与安装器一致的数据目录管理能力（查看/打开/迁移/恢复默认等）。
- 与 Windows 自动更新衔接：electron-updater 继续负责检查/下载/校验；安装阶段由主进程调用自研安装器静默/更新模式（约定 CLI 参数、退出码、日志、关闭进程/回滚/保留数据/重启）；macOS 保持现有 dmg/zip + electron-updater 链路不变。
- 打包与发布：纳入 Rust Router / native helper / 自研安装器，移除 `node.exe` 与 Inno 产物；更新 electron-builder 配置、构建脚本（替换 `prepare-electron-builder.mjs`、`build-inno-installer.mjs` 相关流程、移除 `build/heimdall.iss` 的最终角色）、CI 与 release 流程；macOS Rust 二进制构建 universal 并沿用条件签名/公证。Windows 签名采用可选签名钩子（有证书则全签，无证书允许 unsigned 发布）；CI 覆盖 Win x64 + macOS universal，增加 `cargo test`/`cargo clippy` 与双平台 release 构建。
- 最终覆盖安装、升级、数据迁移、卸载、旧版迁移、自动更新、失败回滚等场景的验证证据。

### 交接目标

- 产出清晰的架构边界、数据目录契约、跨语言格式契约与 Rust 原生 helper 接口约定，重构完成后可回到 `agent-inbox` worktree 继续 Agent Inbox 迁移。

## 受影响系统

- **TS Router 与共享模块（`src/`）**：Router 全部核心逻辑迁移至 Rust；区分主进程仍使用的共享契约/纯工具与 Router 专属代码，明确去留。
- **新增 Rust workspace**：`heimdall-router`、`heimdall-native`、自研 Windows 安装器引擎（及共享 crate/中立契约 JSON/黄金样例），以及对应测试与构建产物。
- **Electron 主进程（`gui/electron/`）**：Router 子进程启动与管理、数据目录解析与迁移、打包环境路径、自动更新（衔接自研安装器）、IPC 契约；拆分 `main.ts`、`updater.ts`；重做 `data-location.ts`。
- **配置与数据文件**：`config.json`、用量文件、定价/模型信息缓存、日志、`data-location.ini` 指针；统一原子写/并发契约；旧 NSIS 与现有 Inno 迁移/注册表清理兼容。
- **打包与发布**：`package.json`（build 配置、脚本）、`scripts/prepare-electron-builder.mjs`、`scripts/build-inno-installer.mjs`、`build/heimdall.iss`（由自研安装器与构建流程替代/清理）、自研安装器源码与产物、CI 与发布流程、macOS universal 打包与条件签名/公证。
- **Renderer（`gui/src/`）**：UI 视觉基本不改；仅在数据目录管理、IPC 契约调整等必要时做最小改动。
- **下游**：Agent Inbox 迁移将依赖本项目的 Rust 原生 helper 接口与数据目录/打包契约。

## 约束

- 保留 Electron，不迁 Tauri；前端继续 React + Tailwind v4 + Radix + Lucide + Motion + TypeScript。
- Electron 主进程保持 TS，定位为桌面适配层；Rust 负责全部非 UI 核心与原生能力。接受 TS（UI + 主进程）与 Rust（核心/后端/原生）双栈，但语言边界必须与职责边界对齐。
- 不引入 PowerShell 或 Node FFI 等兜底方案；原生能力统一由 Rust helper 提供。
- 性能不是主要动机；收益在于语言统一、去掉额外 Node 运行时、原生能力与长期可维护性。
- 用户接受较大范围重构以换取长期干净、可读、可扩展、无技术债的架构，但不擅自扩大 scope。
- 遵守 AI-Native SDLC：`intent.md` → `spec.md` → `plan.md`，计划批准前不修改业务代码；声称完成前必须跑构建/测试并展示证据。
- 保持现有配置/数据格式与升级路径向后兼容；不删除旧版用户数据；不碰密钥、受保护文件与生产环境。
- 所有改动只在 `rust-core` worktree；只读参考 `agent-inbox` worktree，不修改其中任何文件。
- 命令行统一 Windows PowerShell；临时文件放项目根目录 `tmp/` 并在结束前清理；不主动新增测试文件，但本次风险高且仓库有测试门禁，需补充必要的契约与对等回归测试。
- 沿用并适配现有检查门禁（`npm run check`、`npm test`、`npm run test:electron`、`npm run gui:build` 等），补充 Rust 侧构建与测试。

## 明确不做的事

- 不迁移到 Tauri，不重写 Electron 主进程或 React 前端。
- 不改动前端 UI 视觉风格与非必要交互（数据目录管理界面与安装器界面除外）。
- 不提供 PowerShell / Node FFI 等原生能力兜底方案；不使用 Node N-API/napi-rs 原生模块共享 Rust 库。
- 不以性能优化为目标重写 Router 行为或引入非必要的新功能；不把构建期 Node 脚本改写为 Rust。
- 本次不实施 Agent Inbox 功能迁移，不处理其三个待确认问题（Copilot CLI `providers.json` 同步、胶囊初始位置、队列上限），留待回到原会话处理。
- 本期不做 portable 模式；不承诺 Linux。
- 不再使用 Inno Setup / NSIS / MSIX / WiX 作为最终安装器方案（保留旧 NSIS 与现有 Inno 的升级清理兼容逻辑）。
- 不要求本次取得 Windows 代码签名证书或 Apple 证书；允许 unsigned 发布，仅预留可选签名钩子。
- 不在计划批准前改任何业务代码。

## 已确认决策（与用户逐项讨论拍板，spec 阶段直接落实，不再重复询问）

### 基础方案（来自 HANDOFF.md）

1. 采用方案 B：保留 Electron 与 TS 表现层，Rust 负责全部非 UI 核心与原生能力。
2. 工作流 A（Rust Router + native helper，去掉打包的 `node.exe`）与工作流 B（分发/安装器/数据目录分离）合并为同一项目、同一分支同步推进。
3. 调研成熟开源项目实践后再设计分发与数据目录方案，不拍脑袋。
4. 遵守 SDLC 阶段门禁：intent → spec → plan，计划批准后再实施。
5. 不改动 `agent-inbox` worktree；重构完成后回到原会话继续 Agent Inbox。

### 本次讨论确认

1. **安装器选型**：Windows 使用 Rust 自研安装引擎 + WebView2/HTML 现代向导，替代 Inno；接受其作为正式 Rust 子项目维护（安装/更新/卸载/回滚/旧版迁移/安全校验等）；静默/更新模式不依赖 WebView2；macOS 保持现有 dmg/zip + electron-updater 不变。
2. **数据目录与平台策略**：解析优先级「环境变量/启动参数 > `data-location.ini` > 平台默认」；Windows 新装默认程序 `%LOCALAPPDATA%\Programs\Heimdall`、数据 `%APPDATA%\Heimdall`，安装向导可独立选程序目录与数据目录（可改到 D 盘或其他位置）；macOS 默认 `~/Library/Application Support/Heimdall` + App 内可查看/修改/迁移；本期不做 portable。
3. **老用户兼容与卸载**：`data-location.ini` 位置/格式/编码保持兼容；已有自定义 D 盘数据目录或自定义安装目录升级时原样保留、不强行迁移/覆盖/删除；保留旧 NSIS 与现有 Inno 安装的迁移清理；卸载静默保留、交互询问、默认保留、明确确认才删数据且做安全校验。
4. **TS/Rust 共享边界**：采用「单一写入方 + 中立契约/黄金样例 + `src/` 分层」；生成数据改为语言无关 JSON，TS/Rust 共用；构建期脚本继续 Node/TS，仅运行时核心/原生迁 Rust；不采用全量 Rust CLI 或 N-API 共享。
5. **TS Router 去留**：开发期保留对照 → Rust 全量对等后打包默认切 Rust（TS Router 不进最终包）→ 收尾前在本分支删除 TS Router 专属代码与测试，保留 TS shared 契约/只读适配，不留 `legacy/` 死代码。
6. **签名/CI/架构**：Windows 采用可选签名钩子，当前允许 unsigned 发布；macOS 保持现有条件签名/公证（无 Apple secrets 时 unsigned 构建），Rust 二进制做 universal 并逐一二进制签名；Win x64 + macOS universal；CI 补 `cargo test`/`cargo clippy` 与双平台 release 构建；实施后记录安装包/二进制体积基线，移除 `node.exe` 为净收益。
7. **顺带治理**：全部纳入——按职责拆分 `main.ts` / `updater.ts`（行为不变）；JSON 统一原子写与并发安全（单一写入方 + 原子写 + 进程内串行，仅多写入方文件加跨进程锁）；跨语言契约黄金测试必做。

## Spec 阶段需调研/细化（非待拍板项）

- 自研安装器的模块边界、UI 交互稿/页面流、CLI 参数与退出码契约、更新回滚/关闭进程/Restart Manager 方案、WebView2 缺失检测与降级策略、目录安全校验标记。
- 各文件格式的权威写入方与中立契约/黄金样例清单（`config.json`、用量、缓存、日志、`router.pid`、`data-location.ini`、`/health` 与鉴权语义等）。
- Cargo workspace/crate 命名与分层、依赖选型、构建 profile 与体积基线。
- Windows 可选签名与 macOS universal 签名/公证的具体构建钩子与 CI 步骤。
- 自研安装器与本机现有安装（自定义 `D:\App\Heimdall` 目录、D 盘数据目录）的兼容迁移测试矩阵。
