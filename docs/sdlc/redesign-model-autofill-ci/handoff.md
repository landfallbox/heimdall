# 模型信息 / 价格 / 显示名自动填充 CI 重构交接文档

> **文档目的**：完整沉淀本次关于 Heimdall 模型元信息（`model-info.json`）与价格（`pricing.json`）自动刷新 CI 重构的讨论、仓库现状诊断、架构设计方案与待拍板决策，方便下一个 Agent 直接基于本工作树无缝接手并推进设计定稿或实现。
>
> **工作树信息**（创建文档时）：
> - Worktree 路径：`C:\Users\tang\.gemini\antigravity\worktrees\heimdall\redesign_model_autofill_ci`
> - Git 分支：`redesign_model_autofill_ci`
> - 基线提交：`8300039`（与 `main` 同步）

---

## 1. 用户原始诉求与痛点

用户对当前模型信息、配置、价格及显示名的自动填充能力不满意，核心痛点如下：

1. **经常缺字段 / 信息不准 / 识别不到模型**：选择模型时经常缺关键参数、能力字段或价格，或者与实际情况不符。
2. **显示名（`displayName`）体验差**：机械式脚本无法生成符合人类直觉的展示名称（例如 API ID 可能是 `claude-opus-5-5` 或 `claude-opus-5.5`，但希望 UI 显示为 `Claude Opus 5.5`；用户举例中称为 “OPS 5.5 / OPS-5-5 / OPS-5.5”）。
3. **单一固定官方 URL 太脆弱**：
   - 官方页面可能只展示最新或主推模型，缺少旧模型/长尾模型；
   - 官方文档 URL 或页面结构随时会改版（“今天能查明天就查不了”）。
4. **期望方向**：
   - 引入**多信源交叉验证**（官方信源最准并保留记录，但不应唯官方 URL；结合 OpenRouter 等中转站的模型卡片/API、以及 X/Twitter 爆料等线索）；
   - 引入 **LLM 能力**综合多方信息，尤其是处理模型显示名规范化、非结构化页面理解与冲突总结；
   - 对 CI 流程做**彻底重构**，目前具体方案尚未最终拍板，需要继续和用户确认几个关键取舍后进入正式规划/实现。

---

## 2. 仓库现状诊断（已核实数据与代码）

### 2.1 当前数据缺口统计

对 `data/model-info.json`（共 **210** 条模型，其中 **150** 条活跃 / 60 条 `retired`）的实测统计：

| 指标 | 全量（210） | 活跃（150） | 占比（活跃） |
|---|---:|---:|---:|
| 缺 `displayName` | 99 | **95** | **63.3%** |
| 缺 `contextWindow` | 36 | **28** | 18.7% |
| 缺 `maxOutputTokens` | 44 | **38** | 25.3% |
| 完全缺 `capabilities` | 12 | **10** | 6.7% |
| `capabilities` 不完整（缺 `toolCalling`/`vision`/`thinking` 任一项） | 100 | **62** | **41.3%** |
| `capabilities.thinking === true` 但缺 `supportsReasoningEffort` | 37 | **25** | 16.7% |

缺失 `displayName` 的活跃模型样本包括：
- `claude-opus-5-5`、`claude-sonnet-5-5`、`claude-haiku-5-5`
- `gemini-4-argon`、`gemini-3.8-flash`、`gemini-3.8-live`、`gemini-3.6-flash`、`gemini-3.5-flash-lite`、`gemini-3.1-flash-lite`、`gemini-nano-banana-2.1` 等。

缺失 `maxOutputTokens` 的活跃模型样本包括：
- `sensechat-vision`、`sensenova-6.8-flash-lite`、`kimi-k3.1-pro`、`kimi-k3`、`glm-5.3`、`glm-5.2`、`lyria-3.5`、`gemini-embedding-2` 等。

`data/pricing.json` 与 `data/model-info.json` 的严重漂移：
- **在 `pricing.json` 中存在、但不在 `model-info.json` 中的条目：97 个**（如 `openai/gpt-5.4-nano`、`openai/gpt-5`、`openai/gpt-5-mini`、`openai/o3-pro`、`anthropic/claude-opus-5`、`anthropic/claude-opus-4-6` 和重复的 `anthropic/claude-opus-4.6` 等）。
- **在 `model-info.json` 中活跃、但不在 `pricing.json` 中的条目：63 个**（如 `gemini-3.8-live`、`gemini-nano-banana-2.1`、`lyria-3.5`、`deep-research-preview-04-2026` 等）。

### 2.2 代码与工作流结构性问题

| 位置 | 现状问题 |
|---|---|
| `.github/workflows/model-info-refresh.yml` | 独立定时任务（`0 12 * * *`），仅覆盖 **9 家**厂商（缺 `stepfun`、`sensenova`），直推 `MODEL_INFO_GIST_ID` |
| `.github/workflows/pricing-refresh.yml` | 另一套独立定时任务（`0 12 * * *`），覆盖 **11 家**厂商，直推 `PRICING_GIST_ID`，并调用 `notify-alerts.mjs` |
| `scripts/model-info-refresh/parsers/`（9 个）<br>`scripts/pricing-refresh/parsers/`（11 个） | 共 **20 个脆弱的 HTML/Markdown 正则解析器**；厂商换 URL 或改表格 DOM 即失败 |
| `scripts/model-info-refresh/refresh-model-info.mjs` | 写死每家单一 `url` 与 `idPrefixes` 数组猜测模型归属（非前缀模型如 `genie`/`lyria`/`deep-research` 易触发误报） |
| `scripts/model-info-refresh/lib.mjs`（约 L306） | 明确写死 `// displayName is manual-only: never touched.`，导致所有新抓取模型永久缺少 `displayName` |
| `scripts/pricing-refresh/refresh-pricing.mjs` | 读取 `data/pricing.json` 中各厂商的 `sourceUrl`；无跨源兜底 |
| `scripts/pricing-refresh/lib.mjs` | 已有一套不错的确定性风控（`validatePriceSanity`、`PRICE_BOUNDS`、`ZERO_PRICE_WHITELIST`、`HIGH_PRICE_WHITELIST`、`checkPriceDeltas` >50%、`evaluatePricingRisk`），**应保留并升级** |
| `scripts/pricing-refresh/notify-alerts.mjs` | 已实现基于 GitHub Issue（label: `pricing-alert`）的告警创建/评论/自动关闭，**可复用** |
| `src/model-info-schema.ts` | Zod `remoteModelInfoSchema`（`schemaVersion: 1`），`REASONING_EFFORT_LEVELS = ["none","low","medium","high","xhigh","max"]` |
| `src/model-info.ts` | `getModelInfo()` 已具备基础点号/连字符回退匹配与快照后缀剥离；`applyModelInfo()` 按模型合并远程覆盖 |
| `src/remote-sources.ts` | 托管于 GitHub Gist（`PRICING_GIST_ID`、`MODEL_INFO_GIST_ID`、`NOTIFICATIONS_GIST_ID`） |
| `gui/src/app-model.ts`（约 L247） | 自动填充逻辑 `setIfEmpty("name", info?.displayName)` |

近期 Git 历史中的典型故障证据：
- `f9e1125`：`minimax`/`mimo` 官方 URL 变更、`kimi` 表格结构变动、已退市模型干扰 50% 熔断基线。
- `11cf694`：PowerShell `$args` 保留变量导致 CI 参数丢失、纯退市提示误拦截 Gist 发布、非前缀模型触发泛滥风控。

### 2.3 仓库中可直接复用的现有资产

1. **LLM API Secret 已就绪**：`.github/workflows/pr_agent.yml` 已配置 `secrets.GEMINI_API_KEY`。
2. **Playwright 已在 `devDependencies`**：`package.json` 中已有 `playwright`，需要时可按需抓取 JS 渲染页面。
3. **Zod 已在 `dependencies`**：`src/model-info-schema.ts` 与 `src/pricing-updater.ts` 可继续作为发布前硬校验。
4. **Gist 发布与 Issue 告警基础设施已完整**：`scripts/gist-client.mjs` 和 `scripts/pricing-refresh/notify-alerts.mjs`。

### 2.4 当前 `data/pricing.json` 覆盖的 11 家厂商与 `sourceUrl`

| 厂商 | 价格条目数 | 最近更新 | 当前 `sourceUrl` |
|---|---:|---|---|
| `openai` | 37 | 2026-10-30 | `https://developers.openai.com/api/docs/pricing` |
| `deepseek` | 4 | 2026-10-30 | `https://api-docs.deepseek.com/quick_start/pricing` |
| `anthropic` | 27 | 2026-11-27 | `https://platform.claude.com/docs/en/about-claude/pricing` |
| `google` | 15 | 2026-12-05 | `https://ai.google.dev/gemini-api/docs/pricing` |
| `kimi` | 8 | 2026-10-30 | `https://platform.kimi.ai/docs/pricing/chat` |
| `glm` | 29 | 2026-12-05 | `https://docs.bigmodel.cn/cn/guide/start/pricing.md` |
| `mimo` | 5 | 2026-10-06 | `https://mimo.mi.com/docs/en-US/price/pay-as-you-go.md` |
| `minimax` | 5 | 2026-12-12 | `https://platform.minimax.cn/docs/pricing/overview` |
| `stepfun` | 6 | 2026-12-05 | `https://platform.stepfun.com/docs/zh/guides/pricing/details.md` |
| `qwen` | 59 | 2026-12-05 | `https://help.aliyun.com/zh/model-studio/model-pricing` |
| `sensenova` | 10 | 2026-10-29 | `https://www.sensecore.cn/help/docs/model-as-a-service/nova/pricing` |

---

## 3. 推荐的新架构设计

### 3.1 核心原则：**解耦“生产流水线”与“发布契约”**

客户端继续消费现有的 `model-info.json`（`schemaVersion: 1`）与 `pricing.json`（`schemaVersion: 1`）以及 Gist raw URL，**第一阶段零客户端改动**；彻底重构后台采集、证据存储、仲裁合成与发布流程。

```mermaid
flowchart TD
    subgraph Sources["多信源采集层（分级信任）"]
        T1A["Tier 1 官方源\n官方 /models API、定价页、llms.txt / Markdown"]
        T1B["Tier 1b 结构化聚合库\nOpenRouter API、LiteLLM JSON、models.dev"]
        T2["Tier 2 检索补全\nLLM Web Search Grounding、官方博客/Changelog"]
        T3["Tier 3 爆料观察哨\nX/Twitter、社区动态（仅作候选预警）"]
    end

    T1A --> EV["统一证据账本 (Evidence Store)\n按 (vendor, canonicalModelId, field) 记录:\nvalue / source / url / tier / quote / fetchedAt / lockedBy"]
    T1B --> EV
    T2 --> EV
    T3 --> WL["Candidate Watchlist\n(Issue / 待核实列表，不直接写入生产数据)"]

    EV --> ID["身份与别名归一化\n(dot/hyphen、快照后缀、OpenRouter 前缀映射)"]
    ID --> REC["字段级仲裁引擎 + LLM 增量处理\n- 价格/硬参数: 确定性规则 + 引文校验\n- displayName: LLM 综合生成 + 规范检查\n- 缺失/改版 URL: LLM 自动找新官方页并验证"]
    REC --> GK["确定性 Gatekeeper\n(Zod 校验、引文出现检查、价格上下界、>50% 突变拦截)"]

    GK -->|"高置信 (Green)"| PUB["编译输出\nmodel-info.json + pricing.json\n→ 自动发布 Gist / PR"]
    GK -->|"冲突或异常 (Yellow/Red)"| REV["人工审阅 PR / Issue\n附带多信源对比表与 LLM 冲突摘要"]
```

### 3.2 信源分级与信任策略

| 等级 | 信源 | 作用与限制 |
|---|---|---|
| **Tier 1（官方权威）** | 官方 `/models` API、官方 Markdown / OpenAPI / `llms.txt`、官方定价页 | 最高权重；可自动写入价格与硬规格。 |
| **Tier 1b（结构化聚合库）** | - **OpenRouter `/api/v1/models`**（免鉴权 JSON：含 `name`、`context_length`、`top_provider.max_completion_tokens`、`architecture.input_modalities`、`supported_parameters`、`pricing`）<br>- **LiteLLM `model_prices_and_context_window.json`**（社区维护，覆盖大量旧模型/非主推模型）<br>- **models.dev 等开放注册表**（候选第三票交叉验证，实施时核实最新端点） | 性价比最高的改进。**注意**：OpenRouter 价格可能受路由加价/币种换算影响，不宜盲目覆盖官方价格，适合用于交叉验证、补全缺失元数据与 `displayName` 参考。 |
| **Tier 2（LLM + 联网检索）** | Gemini Search Grounding / Web Search、官方博客/Changelog/RSS | 用于**官方 URL 自愈**（旧页面 404/失效时自动寻找新官方链接并校验 HTTP 200）、补全冷门字段、综合 `displayName`。 |
| **Tier 3（社交爆料 / 传闻）** | X/Twitter、社区帖子 | X API 付费且反爬严，爆料常含假价格表/临时内部代号。**推荐仅作为 Watchlist 候选预警信号**，绝不直接自动写入生产价格表。 |

### 3.3 引入中间层：证据账本（Evidence Store）

不再只保存最终扁平值，而是持久化一份证据快照（如 `data/catalog-evidence.json`、CI 专用分支或 Gist）：

每个 `(vendor, canonicalModelId, field)` 记录：
- `candidates`: 多条来源证据 `{ value, source, sourceUrl, tier, fetchedAt, quote }`
- `resolved`: 最终采用值、采用的策略/理由、置信等级
- `lockedBy`: `"manual" | "auto"`（人工修改过的值永久锁定，CI 永不覆盖）

收益：
- 可追溯每个字段的来源与验证时间；
- 某家官网今天临时挂了，不会丢失或覆盖历史已验证证据；
- 打破“所有 `displayName` 必须永久 manual-only”的死锁，只保护真正人工锁定的条目。

### 3.4 字段级合并策略（而非一刀切）

| 字段 | 合并策略 | LLM 角色 |
|---|---|---|
| `pricing`（含币种 / 峰谷 / 阶梯） | **最严格**：Tier 1 官方优先；无官方时仅在多结构化源一致或人工确认后写入 | **只做原文结构化提取（附 `exact quote`）+ 冲突摘要**；严禁 LLM 凭记忆填价格 |
| `contextWindow` / `maxOutputTokens` | 多源投票：官方 > 结构化源一致；**必须统一 `1000` vs `1024` 换算口径**（如 `200K` vs `204,800`，`1M` vs `1,048,576`） | 从非结构化官方页抽取 JSON，并要求数值真实出现在原文/引文中 |
| `capabilities` / `supportsReasoningEffort` | 结构化参数元数据（`input_modalities`、`supported_parameters`）+ 官方文档并集校验 | 阅读官方特性/effort 说明，按枚举 `["none","low","medium","high","xhigh","max"]` 输出 |
| `displayName` | 解除全量 `manual-only` 锁定，仅保护 `lockedBy: "manual"` | **LLM 核心发力点**：综合 `modelId` + 官方标题 + OpenRouter `name` + 搜索结果，按统一品牌命名规范生成（如 `claude-opus-5-5` → `Claude Opus 5.5`、去除 `Anthropic: ` 前缀）+ 确定性后置检查 |
| `vendor` 与 `aliases` | 废除 `idPrefixes` 硬猜 | 以 `(vendor, canonicalId)` 统一建索引，维护别名表（归并 `claude-opus-4-6` ↔ `claude-opus-4.6`、OpenRouter `vendor/model` 前缀、快照后缀等） |

### 3.5 用“LLM 萃取 + 引文核验”替代 20 个脆弱正则解析器

流程：
1. 抓取官方页面（静态 HTML 转干净 Markdown/文本；若遇到 SPA/强 JS 渲染页面，按需用现有 `playwright`）。
2. 调用快速低成本 LLM（如 Gemini Flash）进行 **JSON Schema Structured Output** 抽取，强制每条结果返回原文片段 `quote`。
3. **代码级防幻觉校验**：
   - 验证 `quote` 是否真实出现在抓取文本中（去空白归一化子串匹配）；
   - 验证抽取出的价格/token 数值是否真实出现在 `quote` 中；
   - 再通过现有的 `validatePriceSanity`、`checkPriceDeltas`（>50% 突变）和 Zod schema 校验。

### 3.6 新 CI 工作流拓扑（统一、省钱、增量）

将现有的两个独立刷新 workflow 合并为一个统一的 Catalog Refresh 流程，分 3 个阶段：

1. **Fast Structured Sync（每日，极低成本）**
   - 拉取 OpenRouter API、LiteLLM JSON、官方 JSON/Markdown。
   - 与基线/Evidence Store 做 diff；无变化直接退出（秒级、零 LLM 费用）。
2. **Incremental LLM Research（按需增量调用）**
   - 仅针对以下集合调用 LLM / 搜索：
     - 新发现的模型
     - 缺少关键字段的活跃模型（例如当前 95 个缺 `displayName`、38 个缺 `maxOutputTokens`、25 个缺 `supportsReasoningEffort`）
     - 官方抓取失败或结构异常的厂商（触发 URL 自愈发现）
     - 多信源冲突的条目
   - 支持 **`workflow_dispatch` 传入 `model_id`**：发现某个新模型缺信息时，可一键单模型定向补齐并发布。
3. **Gatekeeper & Publish**
   - **Green**（高置信、官方/多源一致、或纯补全 `displayName`/缺失字段）：编译输出向后兼容的 `model-info.json` 与 `pricing.json`，发布至 Gist（或提 PR，视用户决策）。
   - **Yellow / Red**（价格突变 >50%、官方与聚合源冲突、仅弱信源支持、URL 失效待确认）：暂停自动发布，生成带**多信源对比表 + LLM 冲突摘要**的 PR 或 Issue 通知人工审核。

> **工程避坑提醒**：CI 使用 `runs-on: windows-latest` + PowerShell 时不要误用保留变量 `$args`（历史提交 `11cf694` 已踩过一次坑）；如无 Windows 强依赖，新工作流可考虑 `ubuntu-latest`（Playwright 安装与运行也更快更省）。

---

## 4. 建议的分阶段演进路线

1. **Phase 1（见效最快、风险最低）**
   - 接入 OpenRouter API + LiteLLM JSON 作为结构化信源；
   - 增加增量 LLM `displayName` 回填（保留 `manual` 锁）；
   - 先一次性补齐当前 **95 个缺失 `displayName`** 及大量缺失上下文/输出上限/能力字段，客户端零改动。
2. **Phase 2（统一管线 & 砍掉脆弱解析器）**
   - 合并 `model-info-refresh` 与 `pricing-refresh` 为统一 Catalog 管线（全量覆盖 11+ 家，补齐 `stepfun`、`sensenova` 与 97/63 的目录漂移）；
   - 引入 Evidence Store 与 `vendor`/`aliases` 规范化；
   - 逐步用“页面清洗 + LLM 结构化抽取 + 引文核验 + URL 自愈”替换 20 个正则解析器。
3. **Phase 3（运维智能化 & 早发现雷达）**
   - 跨源冲突仲裁摘要；
   - `workflow_dispatch` 单模型按需回填；
   - 可选：官方博客 / RSS / X 社区爆料 Watchlist（仅预警，不自动写入生产价格）。

---

## 5. 尚未敲定的决策（下一个 Agent 应优先与用户确认）

在正式写设计 spec 或开始编码前，先确认以下 4 个问题：

1. **发布与事实源载体**：自动更新是继续**直推 Gist**（快、不污染 Git 历史），还是改为**先自动提 PR 更新仓库 `data/`，合并后再同步 Gist**（可 diff、可回滚、审计清晰）？
2. **无官方源时的自动发布尺度**：当官方页查不到某个模型时，**OpenRouter + LiteLLM 多源一致**的数据是否允许自动发布**全部字段（含价格）**，还是仅允许自动补全 `displayName` / 上下文 / 能力，**价格留给人工确认**？
3. **LLM 与联网搜索服务**：是否直接复用仓库现有的 **`GEMINI_API_KEY`**（及 Gemini Search Grounding），还是用户打算配置其他模型/搜索服务 Secret？
4. **Twitter / 社区爆料定位**：是否同意仅作为**候选预警 Watchlist（不自动写入生产数据）**，还是用户已有特定 X/搜索 API Key 计划接入？

---

## 6. 给接手 Agent 的建议起步动作

1. 先阅读本交接文档，向用户快速确认第 5 节的 4 个待拍板决策（不要擅自假设）。
2. 如需核实最新细节，可重点查看：
   - `.github/workflows/model-info-refresh.yml`、`.github/workflows/pricing-refresh.yml`、`.github/workflows/pr_agent.yml`
   - `scripts/model-info-refresh/refresh-model-info.mjs` 与 `lib.mjs`
   - `scripts/pricing-refresh/refresh-pricing.mjs`、`lib.mjs`、`notify-alerts.mjs`
   - `src/model-info-schema.ts`、`src/model-info.ts`、`src/remote-sources.ts`
3. 确认决策后，在 `docs/sdlc/redesign-model-autofill-ci/` 下补齐正式 `spec.md` 与 `plan.md`（与仓库其他 SDLC 目录结构保持一致），再分阶段实施并保留现有测试基线（`npm run check` 与 `npm test`）。
