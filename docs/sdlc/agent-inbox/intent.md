# Agent Inbox 迁移进 Heimdall — Intent

## 当前问题

用户同时使用多个 AI Coding Agent（VS Code / GitHub Copilot、Antigravity、OpenAI Codex CLI），
多个会话在后台并行跑任务，经常忘记哪些会话已经完成、需要回看。

原先有一个独立应用 `sticky-todo v0.5.0` 用来做会话完成提醒，但它：
- 是一个单独常驻的应用，与 Heimdall 重复占用托盘和本地端口；
- 依赖抓取 Windows Toast 通知 / UIA 点击，跨平台且脆弱；
- 界面粗糙（胶囊显示「N 待看」文字药丸、弹窗信息冗余）；
- 现已决定废弃，代码迁移进 Heimdall。

Heimdall 本身已常驻托盘、监听 `127.0.0.1:4000`、持有 `router.apiKey`，并具备 VS Code 配置同步能力，
是承载该能力的自然宿主。

## 期望结果

在 Heimdall 内提供轻量的 **AI Agent 会话完成收件箱**，覆盖 VS Code / Copilot、Antigravity、Codex CLI 三个来源：

1. **事件接入**：通过各 Agent 官方全局用户级完成 Hook 上报事件，不抓取系统通知。
   Heimdall 后端提供带鉴权的本地事件接口，解析三来源原始载荷并提取会话摘要（含对话尾部摘要提取）。
2. **队列**：FIFO 排序（最早完成的排最上），按来源 + 会话去重并原地更新；支持来源筛选、清空全部。
   点击行 = 跳转到来源应用/工作区并移出队列；悬停 `×` 仅用于直接忽略。不做已读/完成状态、不做手动排序。
3. **Agent 接入管理**：自动检测已安装 Agent，首次非隔离启动自动启用 Hook（带持久化标记保护后续手动关闭）；
   每个 Agent 卡片有开关与紧凑 `测试` 按钮；安装时保留 `.bak` 备份；开发/隔离模式不改用户家目录文件。
4. **两个独立悬浮入口**：
   - 全局快捷键呼出光标旁的极简快捷列表（支持标准组合键 + 纯双修饰键松开触发，有明确占用冲突反馈与录制 UI）；
   - 可拖曳的桌面悬浮胶囊（Dynamic Island 风格：空态为 `32×32` 半透明圆点，有待看时展开为毛玻璃胶囊，
     显示来源色点与数量，新事件有轻微弹跳）。
   - 两者至少保留一种，UI/后端/托盘菜单均强制；快捷列表极简，无底栏、无计数、无提示/齿轮/图钉。
5. **托盘联动**：托盘菜单提供弹出快捷列表、显示/隐藏悬浮胶囊、清空待处理会话；可选未读徽标。

## 受影响系统

- **后端**：`src/server.ts`（新增事件端点）、新增 `src/inbox-store.ts` / `src/inbox-parser.ts`；数据目录下持久化 `inbox-sessions.json`
- **Electron 主进程**：新增 `agent-hooks.ts`、`agent-jump.ts`、`agent-hotkey.ts`、`inbox-windows.ts`；扩展 `tray-controller.ts`、`ipc-contracts.ts`、`preload.cjs`
- **配置**：配置结构新增 `inbox` 段（含默认值），在配置加载/保存链路中兼容旧配置
- **GUI**：侧栏新增「收件箱」页面（队列、筛选、清空、悬浮与快捷键设置、Agent 接入）；新增 `popup` / `capsule` 独立窗口入口
- **外部环境**：读写 `~/.copilot/hooks`、`~/.gemini/config/hooks.json`、`~/.codex/config.toml`（仅非隔离模式）；调用系统全局快捷键与窗口聚焦能力
- **参考代码**：`docs/agent-inbox-migration/reference/` 仅作移植参考，不进入构建

## 约束

- 只做 Hook 驱动的完成收件箱，**不做手动输入/编辑/拖拽排序**；不做完成 Toast 弹窗（宿主 IDE/CLI 已有原生提醒）。
- Hook 必须写入用户级全局配置，禁止写入项目 `.github/hooks/`；修改已有配置需备份并安全合并。
- 开发/隔离模式（`ROUTER_CONFIG` 或临时数据目录）下禁止改动用户真实的 `~/.copilot`、`~/.gemini`、`~/.codex`。
- 事件接口只监听本地回环，并使用现有 `router.apiKey`（或等价令牌）鉴权，拒绝未认证请求。
- 路由代理核心保持零耦合：收件箱功能可独立配置开关，不影响 OpenAI 路由转发行为。
- 复用 Heimdall 现有技术栈与设计系统（Electron + React + Tailwind v4 + Radix + Lucide + Motion）。
- 沿用仓库既有类型检查、单测与 `gui:build` 门禁。

## 明确不做的事

- 不提供手动新建/编辑待办、勾选完成、拖拽排序等传统 todo 能力。
- 不做进度通知、完成 Toast 胶囊。
- 不抓取 Windows Toast / 点击通知中心。
- 不迁移 `sticky-todo` 的历史数据；不在本分支归档旧仓库或清理旧版自启动注册表项（另行收尾）。
- 不保证非 Windows/macOS 平台的行为。
- 不做快捷键的任意键组合（如单修饰键、多媒体键）与硬件 `Fn` 键捕获（在提示文案中说明）。

## 待确认问题

1. **Copilot CLI 配置一键同步**（写入 `~/.copilot/providers.json`，复用 `router.baseUrl` + `router.apiKey` + 已启用 Heimdall 模型）
   是否纳入本次范围？
2. 悬浮胶囊的初始位置是否有偏好（目前建议沿用参考实现默认位置 + 记住用户拖曳位置）。
3. 收件箱队列是否需要上限（如最多保留 N 条）以防数据文件无限增长？

## 已确认决策（来自 HANDOFF.md，不再重复询问）

1. 用途为覆盖 Copilot / Antigravity / Codex CLI 的 Hook 驱动会话完成收件箱。
2. 官方全局用户级 Hook + `.bak` 备份；钩子文件/脚本统一采用 Heimdall 命名。
3. 自动检测且首次非隔离启动默认开启，持久化标记保护用户关闭；隔离模式不改家目录；`测试` 按钮内联在开关旁。
4. FIFO 最早在前、按 `(source, session_id)`（或 `(source, cwd)`）原地去重更新；点击行跳转并移出，仅悬停 `×`。
5. 快捷键与胶囊为两个独立入口且不可同时关闭；快捷列表保持极简，无底栏/计数/提示/齿轮/图钉。
6. 快捷键录制支持标准组合键（含占用冲突反馈）与纯双修饰键松开触发，提示 Fn 键不可捕获。
7. 胶囊采用 Dynamic Island / 来源圆点风格（蓝 Copilot、紫 AGY、绿 Codex），替换「数 待看」文字药丸。
8. 通过现有 SDLC 完整流程推进：`intent.md` → `spec.md` → `plan.md`，计划批准后再写代码。
