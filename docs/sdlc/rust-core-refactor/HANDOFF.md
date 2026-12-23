# Heimdall Rust 核心层重构 + 分发/数据目录重构 — 交接文档

> **状态更新（2026-12-21）：本重构的 Phase 0–6 已执行完成**，最终代码结构、验证结果、未验证项与遗留缺口见 [COMPLETION.md](./COMPLETION.md)。本文档下文保留为立项时的历史现状与分析，其中对旧 TS Router / Inno Setup 流程的描述已被新实现取代。

> 交接时间：2026-12-19
> 目标 worktree：`D:\code\projects\heimdall.worktrees\rust-core`
> 目标分支：`refactor/rust-core`（基于 `main` 的 `8300039`，对应 v0.27.1 之后）
> 原会话 worktree：`D:\code\projects\heimdall.worktrees\agent-inbox`（`feat/agent-inbox`，**不要改动**）

## 0. 这份文档怎么来的

本任务是原会话（绑定在 `agent-inbox` worktree）讨论后决定拆分出来的前置重构项目。

原始背景：要把已废弃的独立应用 `sticky-todo` 迁移进 Heimdall，做成 Hook 驱动的 AI Agent 会话完成收件箱（Agent Inbox）。该迁移的完整产品决策和参考代码在：

- `D:\code\projects\heimdall.worktrees\agent-inbox\docs\agent-inbox-migration\HANDOFF.md`
- `D:\code\projects\heimdall.worktrees\agent-inbox\docs\agent-inbox-migration\reference\`（Rust 与 UI 参考源码）

讨论过程中用户提出后端是否应改写为 Rust。经过分析，最终确认方案 B（见下）。因为 Rust 核心层会改变打包产物（去掉额外的 `node.exe`、增加 Rust 二进制），而用户也希望借机彻底重做安装器与“应用目录 / 数据目录分离”，所以两件事合并为同一个重构项目、同一 worktree 推进。重构完成后回到原会话/worktree 继续 Agent Inbox 迁移。

## 1. 最终确认的方案（用户已拍板）

### 方案 B：TS 负责表现层与 Electron 壳，Rust 负责全部非 UI 核心与原生能力

- **保留 Electron**，不迁 Tauri。前端继续 React + Tailwind v4 + Radix + Lucide + Motion + TypeScript。
- **Electron 主进程保持 TS**，但定位收窄为“桌面适配层 / 薄胶水”：窗口、托盘、自动更新、对话框、剪贴板、Electron API 与 IPC 契约等。
- **Rust 负责全部非 UI 核心**：
  - 重写 Router 子进程：本地 HTTP 代理、OpenAI 兼容接口、流式转发、协议转换、故障转移、熔断、用量与费用、定价/模型信息缓存刷新、健康检查、日志格式、配置热加载等；
  - 原生能力 helper：Agent Inbox 需要的纯双修饰键监听（如 `Ctrl+Shift` 松开触发，需要 `GetAsyncKeyState` 这类轮询）和窗口枚举/聚焦（如 Antigravity `EnumWindows` + `SetForegroundWindow`）等 Electron 没有直接 API 的 Win32 能力；未来新的原生能力也放进 Rust 层。
- **接受双栈**：整体上必然仍有 TS（UI + Electron 主进程）和 Rust（核心/后端/原生），用户明确接受“前端用 TS，核心用 Rust”。目标是让语言边界与职责边界对齐，长期不再为“这个原生需求 TS 做不了/很别扭要不要引 Rust”反复决策。
- **性能不是主要动机**：Router 是 I/O 密集型，Rust 性能收益有限。收益在于语言统一、去掉打包的 `node.exe`（约 90.7 MB）、原生能力、长期简洁性与代码可维护性。
- **不引入 PowerShell/Node FFI 等兜底方案**：用户明确不接受“先用 PowerShell 兜底”。要做原生能力就用 Rust（native helper）。
- **用户接受较大范围重构**：只要能换来长期干净、可读、可扩展、无技术债的架构，对结构/内容的大改动可以接受；前端 UI 样式保持不变。

### 工作流划分（同一项目，同步推进）

**工作流 A：Rust 核心层重写**

1. 建 Cargo workspace，建议至少包含：
   - `heimdall-router`（或等价命名）：完整替代 `src/server.ts` 及 Router 相关核心逻辑；
   - `heimdall-native`（或等价命名）：原生 helper（双修饰键、窗口枚举/聚焦，后续扩展）。
2. 先立跨语言契约与兼容测试：
   - `config.json` schema、默认值、归一化与校验；
   - 用量文件、定价/模型信息缓存、日志格式；
   - `/health` 响应体、管理 token / instanceId 语义；
   - 后续 Agent Inbox 的事件协议（届时再详设）。
   - 需要样例文件/黄金测试验证 TS 与 Rust 双向兼容，防止格式漂移。
3. 重写 Router，对等覆盖现有行为，并与 TS 版做黑盒对比回归：
   - 端点：`/health`、`/v1/models`、`/v1/chat/completions`、`/v1/responses`、`/v1/embeddings`；
   - 流式转发、协议转换（`openai-protocol.ts`）、故障转移、供应商熔断（`vendor-circuit-breaker.ts`）；
   - 用量统计/费用（`usage.ts`、`usage-store.ts`）、定价与模型信息刷新（`pricing-updater.ts`、`model-info-updater.ts` 及生成数据）；
   - 配置热加载（`runtime-config.ts`）、日志（`logger.ts`）、管理 token 鉴权、`HEIMDALL_INSTANCE_ID` 等环境变量；
   - 现有自动更新、远程通知、VS Code 同步等桌面侧功能继续留在 Electron 主进程（或按 spec 确定边界）。
4. Electron 主进程切换为 spawn Rust 二进制，移除打包的 `node.exe`（`scripts/prepare-electron-builder.mjs` 当前拷贝 `process.execPath` 到 `build/bin/node.exe`）。

> 注意：`src/` 目前同时被 Router 与 Electron 主进程 import（见第 2 节）。重写时不能假设 `src/` 整体消失，需要明确拆分“共享契约/TS 主进程仍用部分”和“迁移到 Rust 的 Router 专属部分”。具体边界在 `spec.md` 中定稿。

**工作流 B：分发、安装器与数据目录重构**

用户诉求：
- 认为当前安装器/打包流程“有点混乱”，虽然从旧 NSIS 换到了 Inno Setup 6、界面更现代且已有数据目录页面，但整体仍不满意，希望借这次重构彻底重新考虑。
- 明确希望**应用安装目录与用户数据目录分离**，默认不要放 C 盘/user home 下（早期版本写 home 下用户觉得不好），安装时允许用户自定义数据目录（例如放到 D 盘）；支持数据目录迁移/保留等。
- 要求调研成熟开源项目的做法（安装器选择、UI、应用与数据目录分离、可自定义路径、迁移、升级/卸载保留数据、portable 模式等），不要拍脑袋。
- 因为 Rust 重写改变打包内容，安装器/构建脚本必然要改，所以与工作流 A 同步做，不是独立无关项目。

当前实现现状（需在新项目中重新审视/改进）：
- Windows 打包：`electron-builder --win dir` 生成 `release/win-unpacked`，再用 Inno Setup 6 脚本 `build/heimdall.iss` 打包；脚本头部注释称其为 “modern dynamic” 风格，替代旧 electron-builder NSIS 安装器。
- `build/heimdall.iss` 当前行为：
  - per-user 安装（`PrivilegesRequired=lowest`），默认 `{localappdata}\Programs\Heimdall`；
  - 有 DataDirPage 让用户选择数据目录，写指针文件 `data-location.ini`（section `Heimdall`，key `DataDirectory`）；
  - 安装时会把旧数据复制到新目录；静默安装不碰指针以保留升级前的选择；卸载询问是否也删除用户数据；
  - 包含从旧 NSIS 安装迁移/清理注册表项的逻辑；
  - 与 `gui/electron/data-location.ts` 的跳过列表保持同步。
- `gui/electron/data-location.ts` 有指针文件读写（`data-location.ini`）、UTF-8/UTF-16/GBK 兼容解码、原子写指针、目录可用性检查、迁移逻辑等。
- `scripts/prepare-electron-builder.mjs` 只做一件事：把当前 `process.execPath` 拷成 `build/bin/node.exe` 作为额外 Node 运行时（主仓库实测约 90.7 MB），供 Router 子进程使用；macOS 打包时通过 `ELECTRON_RUN_AS_NODE=1` 让 Electron 当 Node 运行 Router。
- `scripts/build-inno-installer.mjs` 调用 ISCC 编译 `build/heimdall.iss`；`package.json` 里有 `dist:windows`、`dist:mac` 等脚本。
- 其他相关：`build/icon.*`、`build/heimdall.iss`、`scripts/build-icons.mjs`、`scripts/generate-*.mjs`、`package.json` build 配置（files/asarUnpack/extraResources 等）。

工作流 B 需要产出的方向（在 spec 中细化并调研取证）：
- 明确数据目录解析契约（建议优先级：显式环境变量/启动参数 > 用户选择的指针 > 平台默认；需 spec 决定），Electron 主进程、Rust Router、安装器、更新器、卸载器全部遵守；
- 评估安装器方案（重做 Inno Setup vs NSIS / MSIX / WiX / 其他，或保留 Inno 6 但重做 UX/流程），考虑现代 UI、安装时数据目录选择、静默升级、in-app updater 兼容、卸载保留/删除数据、旧版本数据迁移、中文/长路径/无管理员权限、代码签名、macOS 体验；
- 调研开源项目实践并写入 spec（例如 VS Code 的默认用户数据目录 + portable `data` 目录模式、JetBrains Toolbox 的配置/数据分离思路、Tauri 的 NSIS/WiX 打包生态、其它 Electron 桌面应用的更新与数据保留策略）；
- 应用内数据目录管理（查看/打开/迁移/恢复默认等）与安装器保持一致；
- 打包移除 `node.exe`，纳入 Rust 二进制，更新 `build/heimdall.iss`、electron-builder 配置、`prepare-electron-builder.mjs`、`build-inno-installer.mjs`、CI/发布流程；
- 最终验证安装、升级、数据迁移、卸载、自动更新等场景。

### 建议实施顺序

1. **先写文档与契约调研，不改代码**（SDLC 要求）：`intent.md` → `spec.md` → `plan.md`，每步经用户确认。
2. 先定数据目录契约与跨语言数据格式契约；安装器选型调研同步进行（可网络检索/查开源项目实现）。
3. 工作流 A 做 Rust 核心骨架 + Router 对等重写；工作流 B 基于契约做安装器/数据目录重构设计并先在 Electron 侧跑通定位逻辑。
4. 汇合整合：Electron spawn Rust 二进制、Rust 原生 helper 就绪、安装器打包 Rust 产物、去掉 `node.exe`，完整安装/升级/迁移/卸载验证。
5. 完成后回到 `agent-inbox` worktree 继续 Agent Inbox 迁移（原会话中 `docs/sdlc/agent-inbox/intent.md` 已有草稿，尚有 3 个待确认问题待那时处理）。

## 2. 当前系统架构（原会话已验证的事实，便于快速上手）

### 三个进程

| 进程 | 目录 | 职责 |
|---|---|---|
| 渲染进程（React SPA） | `gui/src/` | 页面与交互；通过 preload 暴露的 `desktopApi` 调主进程，无 Node 权限，不直接访问 Router |
| Electron 主进程（Node） | `gui/electron/` | 窗口/托盘/全局快捷键/自动更新/通知/日志读取/配置读写/数据目录/VS Code 同步；spawn 并管理 Router 子进程；preload 与 IPC 契约 |
| Router 子进程（Node，可独立运行） | `src/` | 本地 OpenAI 兼容 HTTP 代理，核心转发功能 |

### 通信方式

- Renderer ↔ Main：`ipcRenderer.invoke` ↔ `ipcMain.handle`（`app:getState`、`config:load/save`、`router:start/stop/restart/health`、`logs:read`、`usage:summary`、`pricing:loadCache`、`model-info:loadCache`、`update:*`、`notifications:*`、`vscode:sync` 等；主进程通过 `webContents.send` 推送 `config:changed` 等事件）；契约集中在 `gui/electron/ipc-contracts.ts`（zod 双端校验），preload 为 `gui/electron/preload.cjs`；渲染层通过 `gui/src/desktop-api.ts` 使用（测试/开发有 mock）。
- Main ↔ Router：`spawn` Node 子进程并传环境变量：`ROUTER_CONFIG`（config.json 路径）、`HEIMDALL_DATA_DIR`、`HEIMDALL_INSTANCE_ID`、`HEIMDALL_MANAGEMENT_TOKEN`（随机 token）；主进程写 `router.pid`（pid/instanceId/token/configPath/startedAt），通过带 `x-router-management-token` 的 `GET /health` 确认 ownership；双方共享同一份数据目录/配置文件。
- Router 端点：`/health`、`/v1/models`、`/v1/chat/completions`、`/v1/responses`、`/v1/embeddings`（默认 `127.0.0.1:4000`，配置可改）。
- 渲染进程与 Router 之间没有直接链路：例如点“启动路由”是渲染层 `invoke("router:start")`，主进程检查配置、spawn、等健康检查后返回。

### 代码规模/共享关系（工作树基于 main 8300039）

- `src/`：20 个 TS 文件约 7,758 行；其中 `model-info-data.ts`（2101 行）和 `pricing-data.ts`（1883 行）是生成数据，实际逻辑约 3,700 行。主要模块：`server.ts`（879）、`config.ts`（420）、`usage.ts`（338）、`usage-store.ts`（302）、`openai-protocol.ts`（261）、`vscode-sync.ts`（253）、`notifications-schema.ts`（235）、`pricing-updater.ts`（175）、`proxy.ts`（158）、`vendor-circuit-breaker.ts`（156）、`model-info-updater.ts`（126）、`logger.ts`、`model-info.ts`、`runtime-config.ts`、`model-info-schema.ts`、`remote-sources.ts`、`router-urls.ts`、`model-id.ts` 等。
- `gui/electron/`：9 个文件约 5,056 行；其中 `updater.ts` 约 1,842 行、`main.ts` 约 1,630 行；其余 `log-store.ts` 349、`notifications.ts` 317、`data-location.ts` 278、`ipc-contracts.ts` 256、`tray-controller.ts` 247、`preload.cjs` 83、`config-store.ts` 54。`main.ts` 偏“总装厂”，后续新增 Agent Inbox 等模块时不要继续堆进 `main.ts`，应拆独立模块。
- `gui/src/`：42 个文件约 10,161 行（页面：application / upstreams / vendor-editor / flow / logs / usage；状态与逻辑 `app-model.ts`、`app-controllers.ts`、`config-draft.ts` 等）。
- `test/`：28 个文件约 6,648 行，直接 `node test/*.test.ts` 执行；`npm run check` 包含 `tsc --noEmit`、`node --check gui/electron/preload.cjs`、数据脚本 `--check` 等；`npm test` 逐文件运行单测；`npm run test:electron` 为 `electron-lifecycle.test.ts`；`npm run gui:build` 为 Vite 构建（`vite build --config gui/vite.config.js --configLoader runner`）。
- 主进程从 `src/` import 的共享模块：`config.ts`（normalizeConfig/validateConfig/configSchema/DEFAULT_CONFIG）、`logger.ts`、`router-urls.ts`、`model-info-updater.ts`（loadModelInfoCache）、`pricing-updater.ts`（loadPricingCache）、`usage-store.ts`（readUsageSummary）、`vscode-sync.ts`（syncVsCodeModels）、`proxy.ts`（fetchWithProxy）、`notifications-schema.ts`、`remote-sources.ts`、`notifications-schema.ts`、类型 `types.ts`。这些是“配置/文件格式/纯工具契约”，不是职责重叠；但若 Router 改 Rust，需要拆出共享契约并保证 TS 与 Rust 两端兼容。
- 之前讨论过的代码洁癖改进点（可作为本次重构顺带目标，但不要擅自扩 scope，写进 spec 由用户确认）：
  - `main.ts` / `updater.ts` 过大，宜拆分控制器/状态机；
  - `src/` 区分 `shared`（契约/纯工具，两端共用）与 `router`（Router 专属）；
  - JSON 存储统一原子写（临时文件 + rename）并串行化，避免跨进程并发写竞态；
  - 跨进程/跨语言契约示例测试。

### 现有构建/发布线索

- `package.json`：`main: gui/electron/main.ts`；`scripts.check`、`test`、`test:electron`、`gui`、`gui:build`、`dist:windows`、`dist:windows:dir`、`dist:mac`、`dist:mac:dir` 等；`build` 配置为 electron-builder，`files` 包含 `gui/electron/**/*`、`gui/dist/**/*`、`src/**/*`，`asarUnpack` 含 `src/**/*`、undici、zod，`extraResources` 带 `build/bin/node.exe`（win）与 assets 图标等。
- 安装器脚本：`build/heimdall.iss`（Inno Setup 6）；脚本调用：`scripts/build-inno-installer.mjs`；打包准备：`scripts/prepare-electron-builder.mjs`；其他脚本：`scripts/build-icons.mjs`、`scripts/generate-pricing-data.mjs`、`scripts/generate-model-info-data.mjs`、`scripts/generate-release-notes.mjs`、`scripts/validate-notifications.mjs`、`scripts/start-electron-dev.mjs`、`scripts/gist-client.mjs`。
- 当前环境（原会话检查）：`cargo 1.99.0`、`rustc 1.99.0`、`node v25.5.0`、`npm 11.8.0` 可用；`ISCC.exe` 不在 PATH，常见 Inno 安装目录也未找到，新会话需要确认/安装 Inno Setup 或用其它方式验证安装器构建（不要假设已安装）。新 worktree 目前没有 `node_modules`，需要时再安装。

## 3. 用户偏好与流程约束（必须遵守）

- 默认中文（简体）交流；命令行统一 Windows PowerShell 语法；临时文件放项目根目录 `tmp/`，若 `.gitignore` 未包含先补上，结束清理。
- 遵循用户全局的 AI-Native SDLC：非琐碎改动先计划、确认、执行、验证；产物放 `docs/sdlc/<feature-slug>/` 并纳入版本控制；证据优先，声称完成前跑构建/测试并展示结果。
- **计划批准前不得修改业务代码**。第一步先写本项目 `docs/sdlc/rust-core-refactor/intent.md`，请用户确认；再写 `spec.md`（调研、架构、数据契约、接口、风险、验收）；再写 `plan.md`（文件、顺序、测试、影响面），用户批准后才实施。
- 不为“说明改动”额外创建 `.md`/`.txt`（用户明确要求正式产物/交接文档除外）；不主动新增测试代码/文件除非仓库门禁或风险需要（但本次重构风险高且仓库有测试门禁，应补必要聚焦测试）。
- 子代理（task 工具）只允许使用模型 `customendpoint/Heimdall/Qwen3.8-27B`；需要其他模型先问用户。启动子代理时按规则不随意指定模型覆盖。
- 不跳阶段、不碰密钥/受保护文件/生产环境；不删除旧版数据。
- **不要修改原 `agent-inbox` worktree 或其 untracked 文件**。本项目所有改动都在 `D:\code\projects\heimdall.worktrees\rust-core`（分支 `refactor/rust-core`）。原 worktree 中 `docs/agent-inbox-migration/` 与 `docs/sdlc/agent-inbox/intent.md` 可供阅读参考。
- 重构完成后，用户会回到原会话/worktree 继续 Agent Inbox 迁移，因此本项目的产出要清晰可交接（尤其是数据目录/打包契约，以及 Rust 原生 helper 的接口约定）。

## 4. 已知待用户确认/待 spec 决策的问题

1. 安装器最终选型：重做 Inno Setup 6 还是换 NSIS / MSIX / WiX / 其它；需先调研后给推荐和对比。
2. 数据目录解析优先级与各平台默认位置；安装时是否默认引导用户改到非 C 盘；macOS 是否支持自定义数据目录及其方式。
3. 现有 `data-location.ini` 指针格式/旧 NSIS 迁移逻辑是否保持向后兼容；是否保留旧版迁移路径。
4. Rust Router 与 TS 主进程共享文件的边界与格式契约范围；哪些纯逻辑留 TS、哪些进 Rust（spec 中明确，避免双份漂移）。
5. 是否/何时删除 TS 版 Router 代码与测试；是否保留 TS 实现作为过渡期对照（建议先保留对比测试，切换后再清理）。
6. 打包后 Rust 二进制在 Windows/macOS 的签名、notarization/universal 构建、安装包大小与 CI 方案。
7. 原 Agent Inbox 的三个待确认问题（Copilot CLI `providers.json` 同步是否纳入、胶囊初始位置、队列条数上限）不属本项目，留待回到原会话处理。
