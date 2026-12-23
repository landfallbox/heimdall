# Heimdall Rust 核心层重构 + 分发/数据目录重构 — Spec

> 状态：已批准并执行（2026-12-21）；本地验证证据、未验证项与遗留缺口见 [COMPLETION.md](./COMPLETION.md)
> 前置：[intent.md](./intent.md)
> 分支/worktree：`refactor/rust-core`（`D:\code\projects\heimdall.worktrees\rust-core`）
> 只读参考：`agent-inbox` worktree 的 HANDOFF 与 `reference/`，不写入。

## 1. 范围与目标

本规格覆盖两个同步推进的工作流：

- **工作流 A**：Cargo workspace；Rust Router 对等重写 TS Router；Rust native helper（Agent Inbox 需要的双修饰键监听、窗口枚举/聚焦）；Electron 主进程改为 spawn Rust 二进制；移除打包的 `node.exe`；建立 TS/Rust 跨语言契约与黑盒对比回归。
- **工作流 B**：Windows 自研安装器（Rust 引擎 + WebView2/HTML 向导）；应用目录/数据目录分离与统一解析契约；老用户自定义 D 盘数据/安装目录兼容；旧 NSIS / 现有 Inno 升级迁移；卸载保留/删除数据；与 Windows 自动更新衔接；打包/CI/可选签名与 macOS universal 构建。
- **顺带治理**：拆分 `gui/electron/main.ts` / `updater.ts`；统一 JSON 原子写与并发安全；跨语言黄金测试。

## 2. 调研结论（2026-12-19）

### 2.1 安装器与 UI

| 方案 | 优点 | 局限 | 结论 |
|---|---|---|---|
| Inno Setup 6.6+ | 6.6 起内置 `modern dynamic` 亮/暗跟随系统、Segoe UI、DPI 适配、可自定义样式；双目录页与静默/卸载成熟 | 仍是标准 VCL 向导观感，无法做到完全品牌化的现代界面；本次预览后用户认为样式不够好看 | 淘汰（仅保留旧 Inno 安装升级清理兼容） |
| NSIS / electron-builder NSIS | 生态大、assisted installer 可选安装目录、体积小 | Modern UI 2 偏旧；自定义数据目录页要自己写；现代品牌 UI 需 Duilib/皮肤插件/独立 UI 进程（国内大厂常见） | 不适配目标 UI 与维护性 |
| MSIX | 现代系统安装/卸载体验 | 安装路径不可选、AppData 虚拟化、签名/更新/自定义目录约束多 | 不适合 |
| WiX/MSI | 企业部署/静默强 | 现代自绘 UI 成本高、个人桌面应用偏重 | 不适合 |
| **Rust 自研安装引擎 + WebView2/HTML** | UI 完全可控、可与 Heimdall 品牌一致；Rust 统一栈；数据目录契约可与核心共享；静默/更新不依赖 UI | 需自己实现并长期维护解压/校验/回滚/静默更新/卸载/旧版迁移/安全校验；需处理 WebView2 依赖 | **采用** |

其他事实：Tauri 的 Windows 安装器引擎也是 NSIS/WiX，不会自带更现代的 UI；Squirrel/Velopack 偏固定 per-user 安装与更新，不适合自定义数据目录核心诉求。国内大厂安装器常见做法是 NSIS/自研 bootstrapper + 自绘 UI（如 Duilib 皮肤或独立 UI 进程），视觉自由但双逻辑维护成本高。

### 2.2 数据目录实践

- VS Code：User 安装到 `%LOCALAPPDATA%\Programs\Microsoft VS Code`，数据默认 `%APPDATA%\Code`；Portable mode 在程序目录放 `data` 文件夹即全量随程序走；也支持 `--user-data-dir`。System 安装器装 Program Files；ZIP 为便携。
- OBS：程序目录放 `portable_mode.txt` 启用便携，配置随程序；Blender：程序目录放 `portable` 文件夹；Obsidian：程序 LocalAppData、配置 AppData，用户内容 vault 自选路径。
- JetBrains Toolbox：设置内可改工具安装位置（可为独立磁盘），但已安装工具不会自动迁移；Docker Desktop：安装参数/设置可指定安装目录与数据根目录/磁盘镜像位置。
- MSIX：不能修改安装路径且虚拟化 AppData；说明系统级打包与自定义数据目录诉求存在冲突。
- 结论：**自定义安装目录是成熟惯例；在安装器中单独选数据目录并默认放到非 C 盘不主流但合理**。用户确认策略：默认 C 盘标准路径 + 安装时可选数据目录（可改 D 盘或其他位置）+ 迁移/保留；不追求默认非 C。已有自定义 D 盘路径必须兼容保留。

### 2.3 调研来源

- VS Code Portable：https://code.visualstudio.com/docs/setup/portable
- VS Code Windows 安装：https://code.visualstudio.com/docs/setup/windows
- OBS Portable Mode：https://obsproject.com/kb/portable-mode
- Blender Directory Layout：https://docs.blender.org/manual/en/5.1/advanced/blender_directory_layout.html
- JetBrains Toolbox 2.1 安装目录：https://blog.jetbrains.com/toolbox-app/2023/11/toolbox-app-2-1-is-now-available/
- Docker Desktop 自定义目录：https://stackoverflow.com/questions/75727062/how-to-install-docker-desktop-on-a-different-drive-location-on-windows
- MSIX 安装路径限制：https://techcommunity.microsoft.com/discussions/msix-discussions/msix-set-installation-path/3043210
- Inno Setup 6.6.0 发布说明：https://groups.google.com/g/innosetup-announce/c/svrvZCO0M3Q
- electron-builder NSIS：https://www.electron.build/v26/docs/nsis/
- Tauri Windows Installer：https://v2.tauri.app/distribute/windows-installer/

## 3. 总体架构

```mermaid
flowchart LR
  UI["React SPA (gui/src)<br/>TS / Electron Renderer"] -->|IPC invoke/event| Main["Electron 主进程 (TS)<br/>桌面适配层"]
  Main -->|spawn + stdio NDJSON<br/>/health 校验| Router["heimdall-router.exe<br/>Rust HTTP 核心"]
  Main -->|spawn + stdio NDJSON| Native["heimdall-native.exe<br/>Rust Win32 helper"]
  Main -->|读写共享文件<br/>单一写入方| Data["数据目录<br/>config/logs/usage/cache/pointer"]
  Router -->|读写| Data
  Main -->|spawn 更新安装器| Installer["heimdall-Setup / heimdall-uninstall<br/>Rust 安装引擎 + WebView2 向导"]
  Installer -->|安装/更新/卸载/迁移| AppDir["程序安装目录"]
  Installer -->|校验/写指针/迁移/保留| Data
```

### 3.1 进程与职责

| 组件 | 语言 | 职责 |
|---|---|---|
| Renderer | React + TS | 页面与交互；仅通过 preload `desktopApi` 与主进程通信；不直接访问 Router/数据文件 |
| Electron 主进程 | TS | 薄桌面适配层：窗口/托盘/快捷键/更新检查下载/对话框/剪贴板/通知/VSCode 同步/配置编辑写入/IPC 契约；spawn 并管理 Router、native helper；调用安装器静默更新 |
| `heimdall-router` | Rust | 本地 OpenAI 兼容 HTTP 代理：端点、流式转发、协议转换、故障转移、熔断、用量与费用、定价/模型信息刷新与缓存、配置热加载、日志、鉴权、health |
| `heimdall-native` | Rust | Windows 原生能力 helper：双修饰键监听、窗口枚举/聚焦；后续扩展入口；非 Windows 提供 stub |
| `heimdall-installer` | Rust + HTML/TS UI | Windows 安装/升级/更新/卸载引擎；WebView2 现代向导；静默模式不启动 WebView2 |
| 共享契约/数据 | TS + Rust + JSON | 文件格式、schema、黄金样例、语言无关生成数据（`data/pricing.json`、`data/model-info.json`） |

### 3.2 代码布局（目标）

```text
Cargo.toml                         # workspace
crates/
  heimdall-core/                   # 共享 Rust 领域/契约：config schema、data dir 解析、原子写、格式类型、pricing/model-info、usage 计算
  heimdall-router/                 # Router 二进制（跨平台）
  heimdall-native/                 # native helper 二进制（Windows 实现 + 其他平台 stub）
  heimdall-installer/              # 安装/卸载引擎库 + setup/uninstall 二进制（仅 Windows）
    ui/                            # WebView2 向导前端资产（React + TS + Vite，构建为静态资源嵌入二进制）
src/
  shared/                          # TS 主进程/渲染层仍需的契约、只读适配、纯 UI 工具
  (Router 专属 TS 在收尾阶段删除)
gui/electron/                      # 拆分后的主进程模块（见 §4.7）
data/
  pricing.json                     # 语言无关、唯一打包基线数据
  model-info.json
test/
  contracts/                       # TS 侧契约黄金测试（与 Rust 共享 fixtures）
  fixtures/contracts/              # 中立的黄金样例文件
```

> 说明：现有 `src/` 中主进程/渲染层仍 import 的部分（UI 价格/模型展示、配置 schema、日志读取等）迁入 `src/shared/`；Router 专属实现完成后删除。`data/pricing.json` / `data/model-info.json` 已存在，改为 TS/Rust 共用同一份，不再保留 `src/pricing-data.ts` / `src/model-info-data.ts` 这类重复生成物。

## 4. 工作流 A 规格

### 4.1 `heimdall-core`（共享 Rust 库）

负责可被 Router / Installer / 测试共用的纯逻辑与契约类型：

- 配置 schema、默认值、归一化、校验（与 `src/config.ts` 等价，详见 §5.2.1）。
- 数据目录解析与 `data-location.ini` 读写（见 §6.1）。
- 原子写工具：同目录唯一临时文件 → write → sync（按需）→ 原子 rename/replace；Windows 覆盖失败重试；失败清理临时文件；进程内互斥/串行队列；必要时跨进程锁。
- 格式类型/解析/校验：用量事件、定价/模型信息、日志、`router.pid`、`/health` body、控制协议消息。
- 定价/模型信息内置数据：用 `include_str!`/`include_bytes!` 编译 `data/*.json`，运行期与 TS 共用同一份源；语言无关 schema 校验。
- 配置中的环境变量覆盖规则（Router 使用）：`HOST`/`ROUTER_HOST`、`PORT`/`ROUTER_PORT`、`ROUTER_API_KEY`、`VENDOR_A_*`/`VENDOR_B_*`、`ROUTER_CONFIG`、`HEIMDALL_DATA_DIR`、`HEIMDALL_INSTANCE_ID`、`HEIMDALL_MANAGEMENT_TOKEN`、`HEIMDALL_LOG_LEVEL`、`HEIMDALL_PRICING_URL`、`HEIMDALL_MODEL_INFO_URL`。

### 4.2 Rust Router 行为对等要求

以现有 `src/server.ts` 及测试为行为基准，用黑盒对等测试锁定：

- **端点**：`GET /health`、`GET /v1/models`、`POST /v1/chat/completions`、`POST /v1/responses`、`POST /v1/embeddings`；路径末尾多余 `/` 归一化；未知路由 404 `{error:{message,type:"not_found"}}`。
- **鉴权**：
  - 默认必须校验 `router.apiKey`（`Authorization: Bearer <apiKey>`）。`router.apiKey` 为空时放行（保持现语义；配置校验在正常配置下要求非空；非 loopback host 必须要求 key，`requiresRouterApiKey` 语义保持）。
  - `/health` 当且仅当设置了 `HEIMDALL_MANAGEMENT_TOKEN` 且请求头 `x-router-management-token` 匹配时绕过 apiKey 鉴权；否则走普通鉴权。401 响应体 `{error:{message:"Invalid router API key.",type:"authentication_error"}}`。
- **请求体**：`maxBodyBytes` 限制（超限 413）；空体视为 `{}`；非法 JSON 400；错误体格式与现有一致。
- **模型路由与供应商选择**：
  - 从启用的 vendor 中查找启用模型；按配置 priority 顺序尝试。
  - 请求/响应协议转换：复用 `openai-protocol.ts` 规则（chat-completions ↔ responses 请求/响应字段转换、image/tool/tool_choice/reasoning 等已支持字段、unsupported 字段报 protocol error；`custom`/`embeddings` 行为；`enableThinking` 时 chat-completions 注入 `chat_template_kwargs.enable_thinking=true`）。
  - vendor 上游 URL 拼接按 `requestFormat` 与自定义 path（`custom` 直接用 baseUrl；responses `/responses`；embeddings `/embeddings`；其余 `/chat/completions`）；上游请求头按 `apiKeyHeader`（`authorization` → `Bearer`，`api-key`/`x-api-key` 原值）+ `content-type: application/json`。
  - 超时 `requestTimeoutMs`；客户端中断（请求 aborted / 响应 close）联动取消上游请求。
  - 故障转移：状态码在 `fallbackStatusCodes` 或 `>=500` 时尝试下一供应商；协议转换错误（400）是否 fallback 按现有规则；**响应字节一旦提交给客户端就不再重试**（避免双份计费）；所有失败返回 502 汇总错误体（含 `request_id` 与 failures），全为协议失败时 400。
  - 响应头：复制上游非 hop-by-hop 头，加 `x-router-vendor: <vendor.name>`。
- **流式转发**：
  - 同格式流式以 SSE 逐块透传（不缓冲整包）；检测 `[DONE]`、`finish_reason`、`response.completed` 等结束标记；跟踪流中 usage（chat/responses 的 usage 字段），非 JSON 事件原样转发；流干净结束但未观测终止标记时记录 `stream_completed_without_finish` warning。
  - 跨格式响应先解析整体后转换（与现行为一致）。
- **熔断器**（与 `vendor-circuit-breaker.ts` 等价）：
  - key 为 `(priority, name, baseUrl, modelId)`；默认 `failureThreshold=2`、`baseEjectionMs=10000`、`maxEjectionMs=60000`；
  - 连续失败打开熔断；指数/累加式退避按现有算法；到期 half-open 单 probe；全部不可用时允许按最早 `openUntil` 强制一个候选（若无 in-flight probe）；成功关闭并 `ejectionCount` 递减。
  - `/health` 的 `vendors[].models[].circuit` snapshot 字段保持一致。
- **`/health` 响应**：
  ```json
  {
    "ok": true,
    "instanceId": "<HEIMDALL_INSTANCE_ID or empty>",
    "configRevision": "<sha256 of {router, vendors}>",
    "restartRequired": false,
    "restartFields": [],
    "vendorCount": 1,
    "vendors": [
      {"name":"...", "priority":0, "enabled":true,
       "models":[{"id":"...", "enabled":true, "circuit":{"state":"closed","consecutiveFailures":0,"ejectionCount":0,"retryAt":"","probeInFlight":false}}]}
    ]
  }
  ```
  `configRevision` 必须与 TS 实现对相同 runtime config 产生一致哈希（规范化 JSON 序列化规则写入契约测试）。
- **`/v1/models`**：`{object:"list",data:[{id,object:"model",owned_by:"heimdall"}]}`，启用模型去重，顺序与配置一致。
- **代理/网络**：
  - 上游与远程缓存请求都遵守现有代理解析：`NO_PROXY`/`no_proxy`、`HTTP(S)_PROXY` 及 Windows 系统代理注册表设置（60s TTL），目标主机匹配 no_proxy 时直连；支持 HTTPS 代理；保持代理 URL 归一化行为。tests 覆盖环境变量与 `NO_PROXY` 规则。
  - TLS/证书：按系统根证书或 rustls 可信根；验证行为与 Node fetch 对齐（拒绝无效证书）。

### 4.3 配置热加载

- 监听 `ROUTER_CONFIG` 父目录（兼容原子 rename 写入），debounce 200ms，串行队列执行 reload。
- 变更 `router.host` / `router.port` 属于 restart-required fields：保留旧监听配置继续服务，`restartRequired=true`、`restartFields` 列出字段、`configRevision` 更新为新文件哈希；其他字段（vendors、apiKey、timeout、maxBodyBytes、fallbackStatusCodes 等）热生效。
- reload 成功时重建熔断器状态（与现实现一致，重置熔断状态）；reload 失败保留旧配置并记录 `config_reload_failed`。
- 支持控制通道主动 reload（见 §4.5）。

### 4.4 日志、用量与远程缓存（Rust 写入）

- **日志**：JSONL 写 `<data>/logs/router-YYYY-MM-DD.log`（本地日期切换，append），每条 `{time(ISO UTC), level, event, ...redactedData}`；`HEIMDALL_LOG_LEVEL` 过滤（默认 info；debug/info/warn/error）；敏感 key（`/api[_-]?key|authorization|token|secret/i`）递归替换为 `"[redacted]"`；保留现有事件名与关键字段（`router_started`, `config_reloaded`, `config_reload_failed`, `upstream_request`, `upstream_sse_chunk`, `usage_recorded`, `all_vendors_failed`, `vendor_circuit_opened`, `vendor_circuit_closed`, `pricing_*`, `model_info_*` 等）。错误级日志同时写 stderr。
- **用量**：每次生成请求结束记录版本 1 事件到 `<data>/usage/YYYY-MM.jsonl`（按事件 UTC 时间的年月；append 单行 JSON）；字段与 `UsageEvent` 一致：`version, time, requestId, vendor, model, format, stream, usageKnown, inputTokens, cachedInputTokens, outputTokens, reasoningTokens, totalTokens, cost`；费用按 `usage.ts` 的 pricing 解析与估算规则（含 DeepSeek 峰谷/阶梯/custom 等全部逻辑）计算；无 usage 时 `usageKnown=false` 且 token 0；用户中断/上游失败不写 usage 事件（保持现有行为）。
- **定价/模型信息刷新**：
  - 启动先应用本地 `pricing-cache.json` / `model-info-cache.json`；随后立即及每 24h 刷新，单飞（inFlight 防重入）；fetch timeout 8s；失败保留旧缓存并记 warn。
  - 远端 URL 可由 `HEIMDALL_PRICING_URL` / `HEIMDALL_MODEL_INFO_URL` 覆盖；占位 Gist 值跳过请求。
  - 缓存时间比较规则保持现实现：pricing `cache.updatedAt >= remote.updatedAt` 视为 unchanged；model-info `>` 或 `==` 且 models 序列化相同视为 unchanged；否则原子写 cache 后应用内存。
  - 解析/校验失败按现有 schema 处理（pricing schemaVersion=1；model-info schema 与 `model-info-schema.ts` 等价）。
- **远程数据使用代理**，同 §4.2。

### 4.5 主进程 ↔ Router 控制通道

Node IPC 通道（`stdio: [..., "ipc"]` + `process.send`）不适用于独立 Rust 二进制，改为**跨平台 stdio NDJSON 控制协议**：

- 启动：主进程 `spawn(routerPath, [], { env, stdio: ["pipe","pipe","pipe"] })`；stdout 保留给 NDJSON 控制消息；stderr 重定向到进程日志（沿用 `router-process.log`/轮转逻辑）；Router 自身结构化日志仍写数据目录文件。
- 消息（一行一个 JSON 对象）：
  - Router → 主进程：`{"type":"router_ready"}`（监听成功后）。
  - 主进程 → Router：`{"type":"reload-config","requestId":"<id>"}`；Router 回 `{"type":"config-reloaded","requestId":"...","ok":true,"applied":bool,"configRevision":"...","restartRequired":bool,"restartFields":[...]}` 或 `{"type":"config-reload-failed","requestId":"...","ok":false,"error":"..."}`。
  - 主进程 → Router：`{"type":"shutdown"}` 触发优雅退出；stdin EOF 视为 parent_disconnect 优雅退出；Unix 也响应 SIGINT/SIGTERM。
- 主进程启动校验仍以带 `x-router-management-token` 的 `/health` + `instanceId` 比对为准（不单靠 ready 消息）；超时/失败清理子进程与 `router.pid`。
- 关闭时主进程先发 `shutdown`，等待优雅退出（超时后强制 kill）；关闭期间停止刷新任务并 flush 用量文件。
- `router.pid` 仍仅由主进程写/删，格式见 §5.2.6；Router 不读写 pid 文件。

### 4.6 Native Helper（`heimdall-native`）

- 定位：Windows 原生能力统一归属；非 Windows 编译为返回 `unsupported_platform` 的 stub，不影响 macOS Router/打包构建。
- 传输：长生命周期子进程 + stdin/stdout NDJSON（stderr 日志），与 Router 控制协议风格一致：
  - Request：`{"id":"<uuid>","method":"<name>","params":{...}}`
  - Response：`{"id":"...","result":{...}}` 或 `{"id":"...","error":{"code":"...","message":"..."}}`
  - Event：`{"event":"<name>","data":{...}}`（无 id）
- 首批方法（供后续 Agent Inbox 直接使用；具体业务字段在 Agent Inbox 迁移时扩展，但协议/方法名稳定）：
  - `ping` → `{version, platform}`。
  - `hotkey.set` `{id, enabled, modifiers:["ctrl","shift"], trigger:"release"}`：纯双修饰键组合监听（如 `Ctrl+Shift` 松开触发，基于 `GetAsyncKeyState` 轮询）；生效后事件 `hotkey.triggered {id, at}`；`enabled:false` 停用并释放轮询。支持系统冲突/无法监听时返回错误码。
  - `window.list` `{tokens?: string[], match?: "any"|"all", processNames?: string[]}` → `{windows:[{hwnd, pid, processName, title, visible, minimized}]}`（`EnumWindows` 等）。
  - `window.focus` `{hwnd?: number, tokens?: string[], match?: "any"|"all", processNames?: string[]}` → `{focused: boolean, hwnd?: number}`（匹配并 `SetForegroundWindow`；失败返回错误/`focused:false`）。
- 安全性：只响应当前用户会话；输入参数校验长度与数量上限；不执行任意命令；helper 崩溃不会导致主进程崩溃，主进程可重启 helper。
- 测试：协议解析、参数校验、Windows 实现可抽 mock（按键状态/窗口枚举 provider）；macOS stub 返回 unsupported。

### 4.7 Electron 主进程改动

- **拆分**（行为不变，仅结构治理）：
  - `main.ts` 拆为 lifecycle / windows / tray / ipc / router-process / config-watcher / data-dir / logs / vscode-sync 等模块；保留单一入口装配。
  - `updater.ts` 拆为 state/check/download/install/platform-adapter/logger 等模块。
- **Router 启动**：`resolveRouterPath()` 替代 `resolveNodePath()`：
  - 开发：环境变量 `HEIMDALL_ROUTER_BIN` 或 Cargo target 输出路径（`target/release/heimdall-router.exe` / `target/release/heimdall-router`，测试/开发可回落 debug）。
  - Windows 打包：`process.resourcesPath/bin/heimdall-router.exe`。
  - macOS 打包：`process.resourcesPath/bin/heimdall-router`（universal）。
  - 移除 `ELECTRON_RUN_AS_NODE` 与 `build/bin/node.exe` 拷贝逻辑。
- **native helper**：`resolveNativeHelperPath()`（Windows `resources/bin/heimdall-native.exe`；开发 target 路径；非 Windows 可不 spawn/stub）；主进程封装客户端供未来 IPC 使用；本阶段不实现 Agent Inbox 功能。
- **IPC/配置**：`ipc-contracts.ts` 中 paths schema 从 `nodePath` 调整为 `routerPath`（必要时加 `nativeHelperPath`），preload/renderer 类型同步；其它桌面功能（自动更新、通知、VSCode 同步、托盘等）保留 TS。
- **更新安装**：Windows `installUpdate()` 改为调用自研安装器（见 §6.6），macOS 保持 `autoUpdater.quitAndInstall(false, true)`。
- **数据路径**：`getPaths()`/`configureRuntimeIdentity()` 纳入 §6.1 的统一解析契约；开发模式仍默认 appDir，测试用 `HEIMDALL_USER_DATA_DIR` 隔离，不触碰真实用户目录。

## 5. 跨语言数据契约

### 5.1 单一写入方矩阵

| 文件/接口 | 位置（相对数据目录） | 唯一/主要写入方 | 读取方 | 并发策略 |
|---|---|---|---|---|
| `config.json` | `<data>/config.json`（`ROUTER_CONFIG` 可覆盖） | Electron 主进程（UI 保存 + 首次创建） | Router（热加载）、主进程/渲染层 | 主进程串行队列 + 临时文件 + fsync + 原子 rename；期望 revision 乐观锁（现有 `CONFIG_CONFLICT` 语义保留）；Router 只读 |
| `usage/YYYY-MM.jsonl` | `<data>/usage/` | Rust Router（append） | 主进程/渲染层只读汇总 | 单写方；Router 内部串行；整行 append；读取跳过坏行并计数 |
| `pricing-cache.json` | `<data>/pricing-cache.json` | Rust Router | 主进程/渲染层只读 | 临时文件 + 原子 replace；损坏解析为 null |
| `model-info-cache.json` | `<data>/model-info-cache.json` | Rust Router | 主进程/渲染层只读 | 同上 |
| `logs/router-YYYY-MM-DD.log` | `<data>/logs/` | Rust Router + 主进程桌面日志（多写方） | 主进程 `log-store` / UI | **多写方**：每行 append 前加跨进程文件锁（带超时/陈旧恢复），单行完整写入；读取容忍半行/坏行 |
| `data-location.ini` | 默认身份目录（Windows `%APPDATA%\Heimdall\data-location.ini`） | 安装器（安装/迁移选择）或主进程（App 内改目录） | 主进程、安装器/卸载器 | 串行 + 临时文件 + 原子 replace；仅值变化才写；Router 不读写 |
| `router.pid` | `<data>/router.pid` | Electron 主进程 | 主进程 | 临时文件/原子 replace；仅含当前实例；退出清理；不记录密钥日志 |
| 内置基线数据 | `data/pricing.json`、`data/model-info.json`（打包资源） | 仓库维护脚本/人工 | TS（主进程/渲染层）与 Rust（编译内嵌） | 只读；`npm run check` 校验 JSON schema/同步；不再生成重复 TS 常量 |
| `/health` 等 HTTP | 本地端口 | Rust Router | Electron 主进程/外部客户端 | 见 §4.2 |

> 日志目前由主进程（启动失败/桌面日志/通知）与 Router 同时写入同一 `router-YYYY-MM-DD.log`；保留该行为以兼容 `log-store` UI，但必须加跨进程 append 锁，禁止无锁并发写。未来如需彻底单写方可另拆分 app log 文件（不在本期默认变更）。

### 5.2 格式细则（黄金样例）

所有格式在 `test/fixtures/contracts/` 建中立样例；TS 与 Rust 测试均读取同一 fixtures 校验解析、归一化、序列化/哈希/错误处理。样例至少覆盖：空/缺省、完整、旧版兼容字段、非 ASCII（中文路径/中文模型名）、超长、损坏/半截 JSON、未知字段保留规则。

#### 5.2.1 `config.json`

- 顶层：`app`（desktop 字段：`closeBehavior: tray|exit|ask` 默认 `tray`；`startAtLogin` 默认 false；`syncVsCodeModels` 默认 false；`theme: system|light|dark` 默认 `system`）、`router`、`vendors`。
- `router` 默认：`host:"127.0.0.1"`, `port:4000`, `apiKey:""`（校验要求非空，首次创建由主进程生成 `lmr_<base64url(24 bytes)>`）, `requestTimeoutMs:30000`, `maxBodyBytes:52428800`, `fallbackStatusCodes:[408,409,425,429,500,502,503,504]`。
- `router` 校验：host trim 非空；port 1–65535 int；apiKey trim 非空；requestTimeoutMs ≥100 int；maxBodyBytes ≥1024 int；fallbackStatusCodes 至少 1 个 100–599 int；去重归一化。
- `vendors[]`：`name`, `baseUrl`（trim 后合法 http/https URL，启用时必填）, `models[]`, `authentication: none|api-key` 默认 none（无 authentication 字段但存在 apiKey 时推断 api-key）, `apiKeyHeader: authorization|api-key|x-api-key` 默认 authorization, `requestFormat: chat-completions|responses|embeddings|custom` 默认 chat-completions, `enabled` 默认 true, `apiKey`（api-key 时必填；none 时归一化删除）, 可选 `chatCompletionsPath`/`responsesPath`/`embeddingsPath`（空串删除）。
- `models[]`：支持字符串或对象；对象 `id`（legacy `model` 兼容）, `enabled` 默认 true, 可选 `pricing`（预设 mode 列表 + custom `{mode:"custom",currency,inputPerMillion,cachedInputPerMillion,outputPerMillion}`）, `enableThinking` 默认 false（true 才保留）, `vscode` 元数据（`name/toolCalling/vision/thinking/contextWindow/maxOutputTokens/supportsReasoningEffort`；正整数/合法枚举；空 metadata 删除）；未知字段按现有 loose 行为保留/处理需以 fixtures 锁定。
- 旧字段兼容：legacy `model` 转 models；`timeoutMs`/`apiKeyEnv`/`headers` 删除；`enabled:false` vendor 跳过校验；启用 vendor 必须 name/baseUrl/模型 id 非空，api-key 必须有 apiKey。
- 写入：主进程 `JSON.stringify(normalized, null, 2) + "\n"`（UTF-8 无 BOM）；revision 为写入文本 UTF-8 的 SHA-256 hex；读取允许 UTF-8 BOM（现有 replace 行为）。

#### 5.2.2 `data-location.ini`

- 文本：
  ```ini
  [Heimdall]
  DataDirectory=D:\HeimdallData
  ```
- 解析：大小写不敏感 section `Heimdall` / key `DataDirectory`；值为空/缺失 → 视为“使用默认目录”；编码支持 UTF-8（可带 BOM）/ UTF-16LE BOM / GBK 回落（旧 NSIS 写入）；新写入统一 UTF-8 无 BOM + CRLF（保持现有 `formatDataDirPointer` 格式）。
- 位置固定：`pointerFilePath(defaultUserDataDir)`；改变数据目录不移动指针文件本身。
- 原子写：同目录临时文件 + rename；目标不存在创建目录；失败不破坏旧指针。

#### 5.2.3 用量文件 `usage/YYYY-MM.jsonl`

- 每行一条 JSON，UTF-8；文件名取事件 `time`（UTC ISO 字符串）的 `YYYY-MM`（现有 `entry.time.slice(0,7)` 语义）。
- 字段版本 `version:1`；规范化规则详见 `usage-store.ts`：`time` 转 ISO UTC；`requestId/vendor/model` 字符串；`format` 归一化 chat-completions/responses/embeddings/custom；`stream` boolean；`usageKnown`；token 计数非负整数截断；`cost` 需 amount finite ≥0 且 currency 非空（大写 trim），否则 null；pricing 对象或 null。
- 读取汇总（主进程）容忍坏行并计数 `ignoredLines`；保持现有统计窗口（本地 day/week/month、近 30 天 daily、UTC 月份文件遍历）与输出 schema（见 `ipc-contracts.ts` usageSummarySchema）。

#### 5.2.4 缓存文件

- `pricing-cache.json`：`{schemaVersion:1, updatedAt:string, catalogs:Record<string,{sourceUrl?,updatedAt?,models:Record<modelId,Pricing|RateCard|TieredPricing>}>}`；`pricing-updater.ts` zod 规则作为基线。
- `model-info-cache.json`：`remoteModelInfoSchema`（`model-info-schema.ts`）：`updatedAt`, `models` 等字段与现有校验一致。
- 写入：2 空格缩进 JSON + 末尾换行，临时文件 + 原子 replace（临时文件名唯一，避免并发覆盖）。
- 读取：不存在或解析/校验失败返回 null（不崩溃）；刷新失败保留旧缓存。

#### 5.2.5 日志

- 文件 `<data>/logs/router-YYYY-MM-DD.log`（本地时间日期）；旧 `router.log` 仍可被 `log-store` 读取。
- 行：`{"time":"ISO UTC","level":"debug|info|warn|error","event":"...", ...data}`；敏感字段递归脱敏 `[redacted]`；`HEIMDALL_LOG_LEVEL` 阈值过滤。
- 追加：多写方跨进程锁保护整行；JSON.stringify 单行不含裸换行（Rust serde_json 默认紧凑输出）；外层日志读取忽略坏行。

#### 5.2.6 `router.pid` 与控制/健康接口

- `router.pid`（主进程写）：`{pid, instanceId, managementToken, configPath, startedAt}`，2 空格缩进 JSON + 换行；仅本用户可读（尽量限制权限）；退出/停止清理；文件含 token，禁止写日志/遥测。
- `/health` JSON 见 §4.2；`x-router-management-token` 仅用于 `/health` ownership。
- 主进程↔Router 控制消息见 §4.5；native helper 消息见 §4.6。
- **配置 revision**：`sha256(JSON.stringify({router, vendors}))` 其中 `{router, vendors}` 为 runtime normalized 后（含 priority/timeoutMs 等）对象；TS/Rust 序列化键顺序/数字格式必须一致，用 fixtures 固化。

### 5.3 原子写与并发细则

- 所有新写入/改造的写入统一：同目录唯一临时文件（随机后缀）→ 写入完整内容 → 按需 `sync_all`/FlushFileBuffers → 原子 rename/replace（Windows `ReplaceFileW`/rename retry；处理目标被读取/占用短暂重试）→ 失败删除临时文件；禁止半成品覆盖目标。
- 进程内写操作串行化（每文件队列/异步 mutex，不阻塞 UI 线程）；跨进程读无需加锁（原子 rename 保证旧/新完整版本）。
- 多写入方仅日志 append：使用跨进程锁文件（锁目录/文件约定、超时如 5s、陈旧锁检测），锁内完成整行 append + flush；单行写入失败记录但不崩溃。
- 读取损坏配置/指针/缓存不静默丢用户数据：配置损坏回退/报错并按现有流程处理；指针失效回退默认并提示（不自动删除旧目录数据；注意现有 `resetDataDirPointer` 行为需改为保留证据/警告——spec 决策：不再自动清空无效指针，改为保留指针并在会话内回退默认且提示用户；与老数据保护约束一致）。
- 迁移复制完成后才原子写新指针；目标写失败保留旧指针与原数据。

### 5.4 生成数据共享

- `data/pricing.json`、`data/model-info.json` 为唯一基线；`scripts/generate-*-data.mjs` 改为校验/更新 JSON（保留 `--from-gist` 刷新用途与 `--check` 门禁；`--check` 校验 JSON 可解析且 schema 有效，而不是比对生成的 TS 文件）。
- TS 侧：主进程/渲染层通过 Vite/ESM 直接读取/打包 `data/*.json`（或共享 JSON loader），删除 `src/pricing-data.ts`/`src/model-info-data.ts`；打包配置包含 `data/*.json` 所需资源。
- Rust 侧：`heimdall-core` 用 `include_str!` 编译同一文件；`cargo test` 验证 schema；跨语言测试确认同一输入得到相同内置 catalog/model info 结果与费用计算。

## 6. 工作流 B 规格

### 6.1 数据目录解析契约

**优先级（高 → 低）**：

1. 显式启动参数/环境变量：
   - Electron 主进程：`--data-dir=<path>`（新增，可选）或 `HEIMDALL_USER_DATA_DIR`（现有，开发/测试/隔离用；移动 whole identity 与 pointer 目录）；显式指定后不再读默认目录指针（保持 `HEIMDALL_USER_DATA_DIR` 现有“whole identity”语义；`--data-dir` 同理作为最高覆盖并用于隔离）。
   - Router：`HEIMDALL_DATA_DIR`（由主进程传入或独立运行指定）；独立运行时无此变量则默认当前工作目录（保持现状）。
2. 用户指针：`data-location.ini`（仅打包运行/安装器/卸载器解析；开发模式默认不读用户指针，沿用现 `app.isPackaged` 逻辑；安装器/卸载器始终读固定默认目录下指针）。
3. 平台默认：
   - Windows 新装：程序 `%LOCALAPPDATA%\Programs\Heimdall`；数据 `%APPDATA%\Heimdall`。
   - macOS：`~/Library/Application Support/Heimdall`（App 内可改；无安装向导页）；程序为 `/Applications/Heimdall.app`。
   - 开发模式：数据目录默认 repo/appDir（保持现状以避免污染真实 profile）。
   - Linux 不承诺。

**规则**：

- 显式 override 为空/无效按未设置处理还是报错？`HEIMDALL_USER_DATA_DIR`/`HEIMDALL_DATA_DIR` 非空时直接使用并尝试创建；创建/写入失败主进程报错/回退策略按现有行为（明确写入测试）。
- 指针值存在时：校验路径合法、可创建、可写；无效/不可写 → 本次会话回退平台默认并给用户警告（通知/UI），**保留原指针与原数据，不自动删除/重置指针**（相对现有自动 `resetDataDirPointer` 的改进，避免破坏老数据归属）；用户可在 UI 里修复/重选/恢复默认。
- 所有组件（主进程、Router 接收的 data dir、安装器、卸载器、更新器）使用同一套 path 逻辑与 fixtures 测试；Windows 路径比较大小写不敏感，macOS 默认保留大小写敏感比较（沿用现 `sameDirectoryPath` 规则）。
- 数据目录布局：`config.json`, `logs/`, `usage/`, `pricing-cache.json`, `model-info-cache.json`, `router.pid`，以及新标记/元数据文件（如 `.heimdall-data.json` 见 §6.5）。
- 应用内数据目录管理：查看当前/默认/指针路径，打开文件夹，修改（校验/复制迁移/保留失败回滚/写指针/提示重启，沿用现有 `dataDir:*` IPC 与行为），恢复默认（迁移/保留旧数据，不删除旧目录），Mac 同样可用（无 installer 依赖）。

### 6.2 自研 Windows 安装器架构

- 组成：
  - **引擎库**（Rust，可被 setup/uninstall/测试复用）：清单解析与 SHA-256 校验、载荷解压（流式，不整包读入内存）、路径校验/创建、事务式安装/升级/回滚、文件锁/进程检测与关闭（Restart Manager）、快捷方式/注册表/卸载登记、旧 NSIS/Inno 检测清理、数据目录指针读写与迁移、安全删除、日志、CLI 解析、退出码。
  - **`heimdall-Setup-<version>.exe`**（setup）：引擎 + HTML/TS 静态 UI 资产（构建时嵌入）+ 载荷包（app 文件、`heimdall-router.exe`、`heimdall-native.exe`、`heimdall-uninstall.exe`、共享 JSON 数据、图标等）；输出文件名沿用 `release/heimdall-Setup-<version>.exe` 以兼容现有发布/更新 feed。
  - **`heimdall-uninstall.exe`**：引擎 + UI 资产的小体积卸载器，安装时复制到安装目录；含本身份标识/版本并读取安装收据。
  - **UI 前端**（`crates/heimdall-installer/ui`）：React + TypeScript + Vite（构建期 Node/TS 工具，不随安装包附带 Node/Electron/浏览器内核）；通过 WebView2（系统 Evergreen Runtime，Rust host 如 `wry`/`webview2-com`）加载本地嵌入资产；前后端通过明确 JS bridge（invoke 命令/事件订阅）通信；无网络请求。
- **载荷**：
  - electron-builder `--win dir` 产出 `win-unpacked`（不再包含 `node.exe`），安装构建脚本收集 app 目录 + Rust 二进制 + data JSON + uninstaller，生成压缩归档（建议 zstd/lzma；按文件 manifest：相对路径、大小、SHA-256；流式解压/校验）。
  - 安装包单文件自包含（载荷作为资源/附加段嵌入，签名在最终组装后执行）；安装器自身尽量小（依赖系统 WebView2，不嵌 Chromium）。
  - 载荷校验：每个文件 SHA-256 对照 manifest；任一校验失败中止并清理 staging，不覆盖现有安装。
- **事务与回滚**：
  - 在目标安装目录同卷创建 staging 目录，完整解压并校验；
  - 停止/等待占用进程（Restart Manager 先礼后兵：请求关闭，超时后终止本应用相关进程；不误杀无关进程）；
  - 现有安装：将旧程序目录改名为同卷 backup（或按文件替换+备份），新目录/文件就位；写收据/注册表/快捷方式/卸载器；成功清理 backup；
  - 任一步失败：恢复 backup/旧文件、恢复注册表/快捷方式（或保留旧版可用），写安装失败日志并返回非零退出码；更新模式下尝试重新启动旧版本 App；
  - 卸载同理：失败不删除收据/不删除数据。
- **收据/标记**：
  - 安装目录写 `install-receipt.json`：`{appId:"local.heimdall", version, installDir, installedAt, files:[{path,size,sha256}], installerVersion}`；卸载器据此只删除本安装拥有的文件（遗留文件报告并保留）。
  - 数据目录写 `.heimdall-data.json` 标记：`{appId:"local.heimdall", schemaVersion:1, createdAt, managedBy:"installer"}`；仅用于安全删除/归属校验，不改变现有数据文件读取；旧数据目录无标记仍可正常读写。
- **目录校验**：
  - 程序目录/数据目录必须为绝对路径、非驱动器根、有写权限（自动创建并实际写测试文件）、可用空间足够；程序目录与数据目录不能相同/互相嵌套（避免更新/卸载误删数据），非法时 UI 内联提示且禁止下一步。
  - 支持中文、空格、长路径（≥260 使用 `\\?\` 规范/Win32 Unicode API）；不要求管理员权限（per-user）；选择无写权限路径（如 Program Files）时提示改选，不自动提权。

### 6.3 安装向导 UI / 流程

- 风格：完全自绘现代界面（遵循系统亮/暗；圆角卡片、清晰层级、品牌图标/色、简洁动效，尊重 `prefers-reduced-motion`）；可自定窗口 chrome（WebView2 host 无边框 + 拖拽区域）或现代原生窗口；键盘可达/焦点清晰/高对比；高 DPI 适配；不依赖网络字体（打包字体或系统 Segoe UI/微软雅黑）。
- 语言：至少简体中文 + English，遵循系统语言，可切换；路径/用户名中文正常显示。
- 页面流（安装）：
  1. **欢迎/模式**：品牌 Welcome，显示版本；已有安装（新/Inno/NSIS/自研旧版）时提示升级并展示将保留的位置。
  2. **程序安装目录**：默认/现有目录预填；Browse 选择，可改 D 盘；实时校验（可写/空间/嵌套）。
  3. **数据目录**：默认 `%APPDATA%\Heimdall` 或读取现有指针（老用户 D 盘直接预填并标记当前数据目录）；说明配置/日志/用量/缓存存放位置；Browse 选择新目录；若更改且旧目录有数据，明确“复制到新目录并保留原数据”说明；实时校验。
  4. **附加任务**：桌面快捷方式（默认勾选），可选开机启动说明由 App 内设置控制（如当前一致；不注册额外开机项除非明确）。
  5. **确认页**：汇总版本、程序目录、数据目录、是否迁移/保留、操作类型（安装/升级）。
  6. **进度页**：分阶段进度（准备→关闭程序→校验→解压/复制→配置/迁移→注册/快捷方式→完成），不可在替换关键期随意取消（取消仅在安全点生效）；失败显示错误摘要/日志位置/重试/关闭。
  7. **完成页**：可选“启动 Heimdall”；升级时提示数据已保留。
- **卸载 UI**：确认页显示程序/数据目录、checkbox“同时删除用户数据（默认不勾选）”；删除前再次明确路径；进度/完成/失败提示；静默卸载无 UI 且保留数据。
- **交互模式与静默模式共用同一引擎**：UI 不直接做文件系统操作，只调用 bridge 命令/订阅事件；引擎不依赖 UI 可独立运行（供更新/测试/CLI）。
- **WebView2 缺失**：交互式启动时检测 Evergreen Runtime；缺失时显示原生 Win32 对话框说明并提供打开官方下载页面/退出（退出码见 §6.6）；静默/更新/卸载静默不检测、不依赖 WebView2。若环境允许可在后续版本评估内嵌 WebView2 Evergreen Bootstrapper（本期不要求）。
- **无管理员权限**：全程 per-user（HKCU、用户目录/用户可写自定义目录）；不写 HKLM/公共桌面（仅清理旧公共桌面快捷方式遗留）。

### 6.4 安装/升级/旧版迁移行为

- **新装**：按向导目录创建；默认写指针为空（使用默认）或指向默认目录时保持“默认”语义（见 §5.2.2）；自定义数据目录写绝对路径；写收据/标记/快捷方式/卸载注册项。
- **自研旧版升级**：读旧收据/卸载注册项/指针，默认沿用旧程序目录与旧数据目录；用户可选择改程序目录（移动由新装完成）或改数据目录（复制迁移）。
- **旧 Inno 升级**：
  - 检测 `HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\DE9625C4-291A-4F4F-BCD6-229A655A370E_is1`（及 AppId 关联项），读取 `InstallLocation`/`UninstallString`；保留现有自定义安装目录（例如 `D:\App\Heimdall`）与数据指针。
  - 停止运行中 Heimdall/Router 后，静默调用旧 Inno 卸载器（如 `unins000.exe /VERYSILENT /SUPPRESSMSGBOXES /NORESTART`；需验证其 silent 卸载保留数据行为，不传删除数据选项）清理旧程序/卸载器/快捷方式/旧注册项；失败时记录并继续以新装覆盖（旧文件残留报告/清理），不删除数据。
  - 清理公共桌面旧快捷方式遗留；新卸载器/注册项接管；`data-location.ini` 原样保留（未改目录时绝不重写）。
- **旧 NSIS 升级**：
  - 检测 `HKCU\Software\5f1af358-1741-5d1a-99a6-6c4880522cb8` InstallLocation、`HKCU\...\Uninstall\5f1af358-...`；默认旧目录 `{localappdata}\Programs\heimdall`。
  - 若检测到旧卸载器 `Uninstall Heimdall.exe`，按现逻辑静默运行 `/S _?=<OldInstallDir>` 等待完成并清理孤儿文件；删除旧注册表键/公共桌面快捷方式；保留数据与指针。
  - 兼容判断：若已存在自研/旧 Inno 安装则不走 NSIS 迁移分支；迁移逻辑用注册表/文件 fixtures 单测。
- **自定义 D 盘场景（必须回归）**：程序在 `D:\App\Heimdall`、数据指针指向 D 盘自定义目录、指针可能为 UTF-8/UTF-16/GBK；升级后新程序仍在旧目录（或用户新选目录）、数据/指针不变、配置/日志/用量/缓存可读；升级失败回滚旧版可运行。
- **数据迁移**（用户主动改数据目录，安装器或 App 内）：
  - 复制旧数据到新目录（不是移动），跳过 Electron/运行时垃圾列表（`MIGRATION_SKIP_ENTRIES`：`data-location.ini`, `router.pid`, `Cache`, `Code Cache`, `GPUCache`, Crashpad 等 + Chromium/updater 运行态项，实现时以现有列表为基线并契约化）；
  - 目标目录已有内容时给出覆盖/合并策略（不静默覆盖无关文件；仅按源文件复制/覆盖同名数据并保留原目录）；复制完成并校验后才写指针；原数据保留；失败保留旧指针与原数据并清理新目录中本次复制的部分（或提示）；不跨设备假设原子 rename，复制需事务日志/回滚。
- **卸载**：
  - 静默卸载：保留数据与指针（记录日志）；交互式：询问是否同时删除用户数据，默认不删；删除前明确数据路径；安全校验：
    - 拒绝删除驱动器根目录、Windows/系统目录、用户 home 根、程序安装目录及其父级、非 Heimdall 目录；
    - 有 `.heimdall-data.json` 标记且 path 合法才递归删除；旧数据无标记时只删除已知 Heimdall 数据文件/子目录（`config.json`, `logs`, `usage`, `pricing-cache.json`, `model-info-cache.json`, `router.pid` 等），保留未知文件并报告；不跟随符号链接/junction 越界删除；
    - 删除失败不删除收据/不破坏程序可重试。
  - 清理桌面/开始菜单快捷方式、卸载注册项；若数据保留且程序移除，指针可保留（用于重装找回原数据目录）；提示用户数据位置。

### 6.5 卸载/注册信息（Windows）

- 新卸载注册项建议放 `HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\DE9625C4-291A-4F4F-BCD6-229A655A370E`（沿用 AppId；实现前在 plan 确定与旧 `_is1` 的区分；不得覆盖/误删仍在的旧 Inno 项直到迁移流程处理）。
- 写入：`DisplayName=Heimdall`, `DisplayVersion`, `Publisher=Heimdall`, `DisplayIcon=<app>\Heimdall.exe`, `InstallLocation`, `UninstallString="<app>\heimdall-uninstall.exe"`, `QuietUninstallString="<app>\heimdall-uninstall.exe" --silent`, `EstimatedSize`, `NoModify=1`, `NoRepair=1`。
- 程序文件仍由 electron-builder 产出 `Heimdall.exe`；图标资源路径保持 `resources/assets/icon.ico` 等。

### 6.6 CLI 契约与 Windows 自动更新

**安装器 CLI**（示例；实现可同时接受 `/` 别名用于常见静默场景，但更新器使用稳定长参数）：

- `heimdall-Setup-<ver>.exe`：无参数 → 交互向导。
- `--silent`：无 UI 安装/升级；已存在安装则沿用现有目录/数据；新装用默认；`--install-dir <path>`/`--data-dir <path>` 可选（仅显式传入时使用；用于自动化测试/企业）；`--no-launch`。
- `--update`：仅用于已有安装的更新；无 UI、不启动 WebView2；强制保留现有程序/数据目录与指针；等待调用方/旧应用退出，事务替换；成功默认重启 App（`--no-restart` 可禁用），失败回滚并尝试重启旧版；写更新日志/错误标记。
- `heimdall-uninstall.exe`：无参数交互 UI；`--silent` 保留数据；`--silent --delete-data` 显式删除数据（经过安全校验）。
- 退出码（文档化、测试覆盖）：`0` 成功；`2` 参数/路径非法；`3` 用户取消；`10` 无法关闭/文件占用；`11` 无写权限；`12` 空间不足/目录不可用；`20` 载荷校验/解压失败；`21` 安装事务失败（已回滚）；`22` 更新失败（已回滚）；`30` 旧版迁移部分失败但安装继续（非零警告，具体处理见 plan）；`40` 交互模式缺少 WebView2。
- 安装器日志：结构化文本/JSONL 写入日志（如数据目录/临时回退位置 `logs/installer-YYYY-MM-DD.log`），含阶段、路径、退出码、错误摘要；脱敏不写 API key/token。

**Windows 自动更新衔接**：

- `updater.ts` 继续负责检查更新、下载、`electron-updater` 校验（sha512/size/签名等现有能力）；不改变更新源/GitHub feed/latest.yml 语义。
- 下载完成后 `installUpdate()`：
  1. 校验本地安装包存在；spawn `"<downloaded-installer>.exe" --update --silent --no-restart`（或包含重启默认行为，由最终约定决定；推荐成功由安装器负责重启 App，确保失败也能恢复旧版；主进程收到 spawn 成功后按现有方式退出释放文件；若 spawn 失败提供错误状态不退出）。
  2. 安装器等待 Heimdall 进程退出（主进程可传/约定等待超时），执行事务替换；成功重启新 `Heimdall.exe`；失败回滚并重启旧版 + 写失败标记/日志；App 启动时可读取最近更新错误提示用户（如适用）。
- 保留测试模式（mock updater）与 `test/updater.test.ts` 语义；新增/修改测试覆盖 Windows 调用新 CLI、macOS 仍 `quitAndInstall`。
- macOS 保持现有逻辑：electron-updater `quitAndInstall(false, true)`；`latest-mac.yml`/dmg/zip 产物名不变。

### 6.7 打包、构建与发布

- **Windows**：
  - 构建 Rust release 目标 `x86_64-pc-windows-msvc`：`heimdall-router.exe`、`heimdall-native.exe`、`heimdall-installer`（setup/uninstall）。
  - electron-builder `--win dir` 配置：
    - `win.extraResources` 放 `bin/heimdall-router.exe`、`bin/heimdall-native.exe`（不再有 `build/bin/node.exe`）；
    - `files`/`asarUnpack` 移除 Router 专属 TS 与不再需要的 `undici`? 主进程仍用 undici/zod（代理/校验等）则保留；确保 `data/*.json` 可访问；
    - 移除 `scripts/prepare-electron-builder.mjs` 拷贝 node 运行时；由构建脚本准备 Rust 产物。
  - 自研安装器构建脚本（替换 `scripts/build-inno-installer.mjs` 角色，如 `scripts/build-windows-installer.mjs`）：构建 UI 资产 → 收集 win-unpacked + Rust 二进制 + data JSON → 生成载荷归档/manifest → 编译/组装 setup exe → 输出 `release/heimdall-Setup-<version>.exe`；更新 `latest.yml` 生成/校验（版本、sha512、size、filename 与原兼容）。
  - 移除 `build/heimdall.iss` 与 Inno 依赖（最终清理阶段删除脚本/文档引用）。
- **macOS**：
  - Rust 目标 `x86_64-apple-darwin` + `aarch64-apple-darwin`；用 `lipo` 生成 universal `heimdall-router`（及 stub `heimdall-native` 如需）；放入 app `Contents/Resources/bin/`；electron-builder `mac.extraResources` 配置。
  - 签名/公证：保持现有 conditional secrets（`CSC_LINK`, `CSC_KEY_PASSWORD`, `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID`）；增加/调整 hooks 对 `Resources/bin/*` 逐一二进制 `codesign --options runtime --timestamp`，再 app 整体签名 + notarize + staple；无证书时 unsigned 测试构建仍可完成（`CSC_IDENTITY_AUTO_DISCOVERY=false`）。
- **CI**：
  - `ci.yml`：Node workflow 加 Rust toolchain（`rust-toolchain.toml` 固定 stable 版本 + 组件 fmt/clippy）、`actions/cache` 或 `Swatinem/rust-cache` 缓存 cargo；矩阵 Win/mac 执行 `cargo fmt --check`、`cargo clippy --workspace --all-targets -- -D warnings`（Windows 含 installer/native；mac 允许按平台 cfg 编译 stub）、`cargo test --workspace`；保留现有 `npm run check` / `npm test` / `gui:build` / `test:electron` 并更新以适配新契约。
  - `release.yml`：Windows 加 Rust setup/build + 新安装器构建；macOS 加 Rust targets/build + lipo + 现有 signing 环境；保持资产名称/latest*.yml 校验与 staging 逻辑（Windows 资产仍 `release/heimdall-Setup-$version.exe` + `latest.yml`；mac 同现状）。
  - Windows 可选签名钩子：读取可选 secrets（如证书路径/密码/时间戳配置），存在时用 `signtool` 签 `Heimdall.exe`、`heimdall-router.exe`、`heimdall-native.exe`、setup/uninstaller（签名在组装后）；缺失时输出 unsigned 提示并继续。
- **体积基线**：移除 `node.exe`（约 90.7 MB）与 Inno 框架；记录各 Rust 二进制/安装包发布构建实测大小；Rust release 使用 LTO/strip 等合理优化；不设硬上限。

## 7. 测试与验收标准

### 7.1 跨语言契约测试（必做）

- [ ] TS 与 Rust 对同一 fixtures 的 config normalize/validate 结果一致（含默认值、legacy 字段、错误、未知字段）。
- [ ] `data-location.ini` 读取（UTF-8/BOM/UTF-16LE BOM/GBK/空值/损坏）与写入原子性两语言一致。
- [ ] 用量事件规范化/月度文件写入格式与读取汇总（坏行计数）兼容；pricing/model-info 缓存 schema 与共享 data JSON 两端解析一致；费用计算黄金样例一致。
- [ ] 日志格式、脱敏、文件名/日期滚动一致。
- [ ] `/health` body、`configRevision` 哈希、`router.pid`、错误体/鉴权规则 fixtures 一致。
- [ ] 共享 `data/pricing.json`、`data/model-info.json` 无需 TS 生成副本即可被 TS/Rust/UI 使用；`npm run check` 校验 JSON 有效性与同步。

### 7.2 Router 对等与黑盒回归

- [ ] 开发期 TS Router 与 Rust Router 针对同一组 mock 上游场景对比：四个端点、鉴权、404/413/400/401/502、协议转换、非流式/流式 SSE、usage 跟踪、故障转移、熔断半开/强制探测、超时/中断、响应头/`x-router-vendor`、配置热加载/restartRequired、环境变量覆盖、日志/用量/缓存写入。
- [ ] Rust Router 通过主进程 stdio NDJSON 控制协议启动/ready/reload/shutdown；parent stdin EOF 退出；health ownership 校验与 `router.pid` 清理。
- [ ] 代理解析（env + Windows 系统代理 + NO_PROXY）测试。
- [ ] 切换后最终安装包中不包含 TS Router 与 `node.exe`；Electron 生命周期测试与 GUI 构建通过；TS Router 专属代码/测试已删除。

### 7.3 安装器 / 数据目录 / 升级 / 卸载 / 更新

- [ ] 新装（交互/静默）：默认 C 盘程序与数据目录；自定义程序目录 `D:\Apps\Heimdall`、自定义数据目录 `D:\HeimdallData`（含中文/空格/长路径）；写正确指针/收据/标记/快捷方式/卸载注册项；无需管理员权限。
- [ ] 路径校验：根目录、不可写、空间不足、程序与数据目录相同/嵌套、特殊字符/长路径提示与阻止。
- [ ] 升级保留：用户已有自定义安装目录 `D:\App\Heimdall` 与 D 盘数据指针（含 UTF-16/GBK 旧文件样例）→ 升级后路径/指针/数据完全保留，配置/日志/用量/缓存可读；原数据不迁移、不重写指针。
- [ ] 旧版迁移：旧 NSIS 注册表/旧卸载器 fixture 与旧 Inno 安装 fixture 检测、静默卸载/清理、快捷方式/注册项清理、不删数据；失败路径可控。
- [ ] 自动更新：mock 更新 → 下载 → `--update --silent` 调用约定；旧版退出、事务替换、成功重启；模拟失败回滚并重启旧版；Windows/macOS 现有更新测试更新并通过。
- [ ] 卸载：交互默认保留数据；勾选删除且确认后安全删除（有标记递归删/无标记只删已知文件，拒绝危险目录/不跟随 junction）；静默卸载保留；收据/卸载器清理；重装可继续识别原数据目录。
- [ ] 安装器引擎单测（manifest 校验失败、解压失败、回滚、锁/占用、迁移跳过列表、退出码）与 Windows 集成测试（真实 VM/沙箱/脚本化静默场景）；UI 页面与 bridge mock 测试 + 人工视觉验收（亮/暗、中文/英文、高 DPI、键盘操作）。
- [ ] 缺失 WebView2 交互提示与退出码；静默更新/安装不依赖 WebView2。
- [ ] 升级/安装失败不破坏现有可运行版本；日志可定位。

### 7.4 打包/CI/质量门禁

- [ ] `cargo fmt --check`、`cargo clippy --workspace --all-targets -- -D warnings`、`cargo test --workspace` 通过（Windows；macOS 按平台目标通过）。
- [ ] `npm run check`、`npm test`、`npm run gui:build`、`npm run test:electron` 通过（更新后的契约/测试）。
- [ ] `dist:windows` 产出新 setup exe + `latest.yml`，资产校验与现有发布脚本一致；release 中无 `node.exe`/无 Inno 产物。
- [ ] `dist:mac` 产出 universal dmg/zip + `latest-mac.yml`；Rust 二进制 universal；无 secrets 时 unsigned 可构建；有 secrets 时签名/公证钩子验证（可用测试证书/本地验证 codesign 层，公证凭据由 CI secrets）。
- [ ] 记录安装包/二进制体积基线对比（移除 `node.exe` 净收益）。

## 8. 风险与缓解

| 风险 | 影响 | 缓解 |
|---|---|---|
| 自研安装器边界/回滚/杀毒兼容问题 | 安装/更新失败、用户数据风险 | 引擎/UI 严格分离；事务 staging/backup + 校验/回滚；先做静默/升级/卸载纵切；VM/沙箱集成测试；签名钩子预留；不用 PowerShell 兜底 |
| WebView2 缺失 | 交互安装无法显示 | 启动检测 + 原生提示/下载引导；静默/更新不依赖；后续可评估携带 Evergreen bootstrapper |
| 老用户自定义 D 盘数据/安装路径被破坏 | 数据丢失/重配 | 原指针/目录读取优先；无变化不重写；不自动迁移/删除；原数据保留；安全删除校验；专项 fixtures |
| Rust Router 行为偏差 | 代理失败/计费错误 | TS 参考保留至全量黑盒对等；fixtures + mock 上游；分阶段切换；收尾前清理 |
| TS/Rust 格式漂移 | 配置/用量/缓存不兼容 | 单一写入方 + 中立契约/黄金样例；`data/*.json` 共用；门禁强制双端测试 |
| 并发写/崩溃半文件 | 数据损坏 | 原子写 + 单写方 + 日志锁；损坏回退/坏行容忍；fault-injection 测试 |
| 更新失败后 App 不可用 | 用户卡死 | 安装器事务回滚 + 重启旧版 + 日志/失败标记；mock 与真实更新测试 |
| 签名/SmartScreen | 用户安装警告 | 可选签名钩子；提供 SHA-256/发布说明；将来申请 OSS/付费证书无需改架构 |
| 范围过大/交付拖延 | 双工作流耦合 | 按 plan 阶段门禁：契约/骨架 → Router 对等 → 切换 → 安装器/数据目录 → 打包清理；每阶段可验证 |

## 9. 交接要求（给后续 Agent Inbox）

- 数据目录解析契约、指针兼容与安全迁移/卸载规则以本 spec 为准；未来 Agent Inbox 的持久化文件（如 `inbox-sessions.json`）放入同一数据目录，并遵循单写方/原子写约定。
- `heimdall-native` 的 stdio NDJSON 协议与首批方法（双修饰键、window.list/focus）作为后续 Agent Inbox 原生能力的稳定接口；Agent Inbox 事件协议在其自己的 spec 中定义，本重构不实现。
- 打包/路径：Windows 打包后 `resources/bin/heimdall-router.exe`、`resources/bin/heimdall-native.exe`；开发期 target 路径与 `HEIMDALL_ROUTER_BIN`/协议测试工具清晰可复用。
- 完成后回到 `agent-inbox` worktree 继续，不在本分支实现 Agent Inbox。
