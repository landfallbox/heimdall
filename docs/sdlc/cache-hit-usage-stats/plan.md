# 用量统计缓存命中展示与估算节省费用 — 计划

> 轻量改动：聚焦用量统计页面（`By vendor` / `By model` / 30 天图表 tooltip）、顶部卡片文案歧义修复、`cacheSavings` 聚合估算以及 DeepSeek 兼容缓存字段兜底，不改变 `usage/*.jsonl` 落盘结构与 `FILE_VERSION`。按本项目 `docs/sdlc/` 对轻量改动的既有约定，合并生成单一 `plan.md`（跳过独立 `intent.md` / `spec.md`）。

## 需求背景与现状调研

### 初始意图

用户在关注模型用量时，除输入/输出 Token 外，还非常关注**缓存命中量、缓存命中率**以及**因缓存带来的价格差异（节省费用）**。希望先结合本地真实历史记录确认请求/响应中是否包含缓存信息，再在风险可控、不破坏既有结构的前提下补齐前端展示与必要解析。

### 现有能力（已具备，无需重做）

经核查源码与本地历史数据，以下基础链路已经存在：

1. **提取与落盘**：`src/usage.ts`（第 133–161 行）的 `normalizeUsage` 已提取 `cachedInputTokens`；`src/usage-store.ts`（第 13–28 行）的 `UsageEvent`（`version: 1`）已按月写入 `usage/*.jsonl`。
2. **差异化计费**：`src/usage.ts`（第 215–241 行）的 `estimateUsageCost` 已用 `cachedInputPerMillion` 单独计价（为 `null` 时按 `inputPerMillion` 兜底）。
3. **聚合输出**：`src/usage-store.ts`（第 57–126、251–268 行）的 `readUsageSummary` 返回的 `periods`、`daily`、`vendors`、`models`（以及 `daily[].models[]`）均已包含 `cachedInputTokens`。
4. **部分卡片展示**：
   - 用量页顶部 `Today / This week / This month`（`gui/src/pages/usage-page.tsx` 第 107–200 行）已展示 `{cacheHitRate}% cache` 徽标、进度条三段拆分与 `Cached` 数值。
   - 概览页今日卡片（`gui/src/pages/flow-page.tsx` 第 140–146、358–362、387–410 行）已有同类展示。

### 本地历史记录实证（`D:\AppData\heimdall\usage\`）

以 `2026-12.jsonl`（分析时共 10,439 条记录）为例：

| 供应商 / 模型 | 请求数 | 含缓存请求 | 输入 Token | 缓存命中 | 命中率 | 计费情况 |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| `Qwen / Qwen4-35B-A3B` | 5,384 | 0 | 356.5M | 0 | 0.0% | `custom`（缓存价 0.02） |
| `Qwen / Qwen3.8-27B` | 4,126 | 0 | 227.6M | 0 | 0.0% | `qwen`（无缓存价） |
| `tokenshop / gpt-6.2-sol` | 885 | 824 | 69.3M | 58.6M | 84.5% | 未匹配到价格（0/885） |
| `Qwen / qwen4-35b-a3b-ultra` | 24 | 17 | 1.49M | 1.07M | 72.0% | `custom`（无缓存价） |
| `MRouter / deepseek-v4-1-flash-1017` | 21 | 14 | 1.29M | 0.74M | 57.5% | `deepseek`（缓存价 0.006） |
| `MRouter / deepseek-v4-1-flash` | 9 | 5 | 0.31M | 0.19M | 60.0% | `deepseek`（缓存价 0.006） |

（`2026-10.jsonl` / `2026-11.jsonl` 中 `rtoc / claude-opus-5-5`、`tokenshop / gpt-6.1-sol`、`sensenova / sensenova-6.8-flash-lite`、`DeepSeek / deepseek-flash` 也均正常落盘了 `cachedInputTokens`。）

由此可见用户觉得“看不到缓存命中”的两个直接原因：
1. 主力流量模型（`Qwen4-35B-A3B` / `Qwen3.8-27B`）记录的 `cachedInputTokens` 全为 `0`，导致今日卡片（`2026-12-19` UTC 仅 `Qwen4-35B-A3B`）显示 `0% cache`，月度总体被稀释至约 `9.2%`；
2. 真正能暴露单模型高命中率（57.5%–84.5%）的位置——**`By vendor` / `By model` 列表**与**30 天柱状图 tooltip**——目前没有展示缓存数据。

### 当前明确缺口

1. **分类明细缺缓存展示**：`gui/src/pages/usage-page.tsx` 的 `BreakdownCard`（第 235–315 行）仅展示 `reqs`、总 token、费用和占比条，未展示 `cachedInputTokens` 或命中率。
2. **趋势图 tooltip 缺缓存展示**：`gui/src/components/usage-chart.tsx` 的 `UsageChartTooltip`（第 257–326 行）未展示 `Cached` 与缓存命中率（尽管 `gui/src/types.ts` 第 162 行已声明 `UsageDaily.cachedInputTokens`）。
3. **顶部卡片文案歧义**：`UsagePeriodCard`（`usage-page.tsx` 第 109–113、180–189 行）与 `FlowPage`（`flow-page.tsx` 第 141–146、387–410 行）的进度条拆的是 `uncachedInput` + `cachedInput` + `output`，但下方数字的 `Input` 显示的是总 `inputTokens`（已包含 `cachedInputTokens`），视觉上三数相加不等于总和。
4. **缺少“缓存节省费用”聚合估算**：每条有价格的记录已保存 `cost.pricing.inputPerMillion` 与 `cost.pricing.cachedInputPerMillion`，但聚合接口未计算因缓存命中节省的金额。
5. **DeepSeek 传统缓存字段未兜底**：`src/usage.ts`（第 150–152 行）仅读取 `prompt_tokens_details.cached_tokens` / `input_tokens_details.cached_tokens`，未读取 DeepSeek 兼容接口常用的顶层 `usage.prompt_cache_hit_tokens`。

### 明确不做的事（Out of Scope）

- **不修改 `usage/*.jsonl` schema 与 `FILE_VERSION`**：不迁移历史数据，所有新增统计均在读取聚合阶段派生。
- **本期不接入 Anthropic 原生 `cache_read_input_tokens` / `cache_creation_input_tokens`**：见下文风险点 2，避免在缺乏真实样本时误改 `inputTokens` 总量语义。
- **本期不修改 `src/openai-protocol.ts` 协议互转**：`chatResponseToResponses` / `responsesResponseToChat` 丢弃 `*_tokens_details` 不影响 Heimdall 本地统计（统计取自转换前的上游响应），留作独立议题按需处理。
- **本期不修改 `src/logger.ts` 脱敏规则与 `usage_recorded` 日志字段**：见下文风险点 4。
- **本期不在 `UsageChart` 中新增第三个“缓存构成”柱状图模式**：避免一次性改动 `allocateSegmentHeights` 和图例交互；先通过 tooltip 完整补齐缓存信息，如有需要再单独立项。
- **本期不夹带价目表补全（如 `gpt-6.2-sol`）或调试抓包开关**：属于独立数据维护 / 诊断需求，不在本次改动内处理。

---

## 风险点与边界排查（提前规避）

### 风险 1：历史记录缺失或异常价格导致 `cacheSavings` 错算 / `NaN`

- **表现**：
  - 历史或未匹配价目表的记录 `event.cost` 为 `null`（如 `tokenshop / gpt-6.2-sol` 当前 885 条全为 `null`）；
  - `cachedInputPerMillion` 为 `null` 或 `undefined`（如 `Qwen3.8-27B`）；
  - 极端脏数据可能出现 `cachedInputTokens > inputTokens`，或自定义价格配置 `cachedInputPerMillion > inputPerMillion`（负差值）。
- **规避策略**：
  - 仅在 `event.usageKnown === true`、`event.cost?.currency` 存在、`inputPerMillion` 与 `cachedInputPerMillion` 均为有限非负数、且 `inputPerMillion > cachedInputPerMillion` 时计算：
    ```ts
    const boundedCached = Math.min(tokenCount(event.cachedInputTokens), tokenCount(event.inputTokens));
    const saved = (boundedCached * (inputPerMillion - cachedInputPerMillion)) / 1_000_000;
    ```
  - 复用现有 `costByCurrency` 的按币种分组模式，输出 `cacheSavings: UsageCost[]`（保留 `toFixed(12)` 精度），无有效节省额时为空数组 `[]`。
  - 前端仅在 `cacheSavings.length > 0` 时展示节省信息，绝不把 `cost: null` 的请求虚构为 `0` 或误报。

### 风险 2：不同厂商 `input_tokens` 是否包含缓存的语义冲突

- **表现**：
  - OpenAI 与 DeepSeek 的 Chat Completions 响应中，`prompt_tokens` **已包含** `prompt_tokens_details.cached_tokens` / `prompt_cache_hit_tokens`；
  - 标准 Anthropic Messages API 中，`input_tokens` **不包含** `cache_read_input_tokens` 与 `cache_creation_input_tokens`。若某些中转网关将 Anthropic 字段直接透传进 `chat-completions`：
    - 直接 `Math.min(cached, prompt_tokens)` 会静默截断真实缓存量；
    - 盲目做 `inputTokens + cached` 又会在已包含缓存的网关上双算。
- **规避策略**：
  - **禁止多个缓存字段相加**：对 `chat-completions` / `custom` 按优先级 `inputDetails?.cached_tokens ?? usage.prompt_cache_hit_tokens` 取首个有效非负整数，再与 `inputTokens ?? 0` 做 `Math.min` 夹紧。
  - **本期不处理 `cache_read_input_tokens` / `cache_creation_input_tokens`**：记录为已知限制，待后续取得真实上游样本确认其 `prompt_tokens` 口径后再单独设计。

### 风险 3：`BreakdownCard` 行内布局拥挤与窄屏截断

- **表现**：`By vendor` / `By model` 单行已有色块、模型名、`reqs`、总 token、费用。若再硬塞一段长文字，模型名（如 `deepseek-v4-1-flash-1017`）在 1024px/1280px 窗口下会被挤压截断或换行错位。
- **规避策略**：
  - 主行保持简洁，仅在 `group.inputTokens > 0` 时新增轻量徽标（如 `84% cache`）；
  - 避免把 `Cached` 绝对值与 `Saved` 硬挤在主行——放在第二行占比条左侧/tooltip（或仅在 `group.cachedInputTokens > 0` 时以次要等宽小字展示 `58.6M cached`、`saved $x`），确保零缓存模型（如 `Qwen4-35B-A3B`）视觉保持干净不冗余。
  - 当 `group.cachedInputTokens === 0` 时，不显示无意义的 `saved $0`；`cache` 徽标与 `UsagePeriodCard` 保持一致（`cachedInputTokens > 0` 用 `bg-success-soft text-success`，`0%` 用中性灰 `bg-surface-recessed text-muted-foreground` 或仅悬停提示，避免 `0% cache` 显得像绿色正面指标）。

### 风险 4：日志脱敏与排查误区

- **现状**：`src/logger.ts`（第 122 行）的 `redact()` 会把匹配 `/api[_-]?key|authorization|token|secret/i` 的字段值统一替换为 `"[redacted]"`，`router-*.log` 中 `usage_recorded.totalTokens` 实际就是 `"[redacted]"`；且本地不落盘完整请求/响应体。
- **规避策略**：
  - 不依赖 `router-*.log` 承载缓存 token 统计，也不在本次改动里往 `usage_recorded` 新增会被脱敏的字段。
  - 若后续需要排查 `Qwen4-35B-A3B` / `Qwen3.8-27B` 上游是否实际返回了非标准缓存字段，应在开发/诊断时单独开启 `HEIMDALL_LOG_LEVEL=debug` 观察 `upstream_sse_chunk` 或单开脱敏友好的诊断开关，避免污染本次特性 PR。

### 风险 5：前端可选字段与除零保护、文案语言一致

- `gui/src/types.ts` 中 `UsageDaily.cachedInputTokens` 为可选字段（旧 mock/边界数据可能为 `undefined`），所有计算必须使用 `const cached = day.cachedInputTokens || 0` 并用 `inputTokens > 0` 保护除零。
- 顶部卡片若将 `Input` 改为 `Uncached`，`FlowPage` 与 `UsagePage` 应同步保持一致，并在 `title` 中保留完整的 `Total input / Uncached / Cached` 提示，避免两页口径不一。
- 项目 GUI 文案统一为英文，新增标签保持英文简洁风格：`Uncached`、`Cached`、`Cache hit`、`Est. saved`。

---

## 改动清单（按实现顺序）

### 1. 后端解析与聚合

- **`src/usage.ts`**
  - 在 `normalizeUsage`（第 150–152 行）中，对非 `responses` 格式兜底读取 `usage.prompt_cache_hit_tokens`：
    ```ts
    const rawCached = tokenCount(inputDetails?.cached_tokens)
      ?? (responsesFormat ? null : tokenCount(usage.prompt_cache_hit_tokens))
      ?? 0;
    const cachedInputTokens = Math.min(rawCached, inputTokens ?? 0);
    ```
  - 确认现有 `estimateUsageCost` 与 `normalizeUsage` 的夹紧行为完全一致，不改动其他字段语义。

- **`src/usage-store.ts`**
  - `Aggregate` 增加 `cacheSavingsByCurrency: Map<string, number>`。
  - `addEvent` 中新增 `addCacheSavings(aggregate, event)` 辅助逻辑（严格执行风险 1 中的有效性校验与 `Math.min` 夹紧）。
  - `finalizeAggregate` 输出新增 `cacheSavings: UsageCost[]`（与 `costs` 同样按币种排序、保留 `toFixed(12)` 精度）。
  - 注意：`periods`、`daily`、`vendors`、`models` 全部复用 `finalizeAggregate`，自动获得一致的 `cacheSavings` 与 `cachedInputTokens`。

### 2. 前端类型与 Mock 数据

- **`gui/src/types.ts`**
  - `UsagePeriod`（第 133–146 行）增加可选字段 `cacheSavings?: UsageCost[];`。
  - `UsageDaily`（第 157–167 行）增加可选字段 `cacheSavings?: UsageCost[];`。
  - `UsageDailyModel`（第 152–155 行）补齐可选字段 `cachedInputTokens?: number;`（与后端现有返回结构对齐，备用）。

- **`gui/src/mock-desktop-api.ts`**（第 200–290 行）
  - 为 `daily` / `periods` / `vendors` / `models` 补齐合理的 `cacheSavings` mock 值，确保 `npm run gui` 离线演示时 UI 完整可测。
  - 可顺带保留至少一个 `0%` 缓存的模型或保持多样化命中率（便于验证中性灰 vs 绿色徽标视觉区分）。

### 3. 前端 UI 展示

- **`gui/src/pages/usage-page.tsx`**
  - **`UsagePeriodCard`**（第 107–200 行）：
    - `{cacheHitRate}% cache` 徽标在 `cacheHitRate === 0` 时改用中性灰样式（`bg-surface-recessed text-muted-foreground`），仅在 `> 0` 时使用 `bg-success-soft text-success`。
    - 进度条下方左标签由 `Input` 改为 `Uncached`（数值改为 `uncachedInput`），`title` 中注明 `uncached / total input`。
    - `Cached` 指标的 `title` 补充 `cacheHitRate%` 以及 `Est. saved: ...`（仅当 `period.cacheSavings?.length` 有值时）；若存在节省额，在 `Est. cost` 下方或卡片底部以低调小字展示 `Saved ...`（需保证三卡高度对齐、不显得拥挤）。
  - **`BreakdownCard`**（第 235–315 行）：
    - 仅在 `group.inputTokens > 0` 时展示简洁的 `{hitRate}% cache` 徽标（`0%` 用中性灰，`> 0%` 用 `success-soft`）。
    - 主行右侧仍保留 `reqs` / `totalTokens` / `costs`，避免挤压长模型名。
    - 悬停 `title` 展示完整明细：`Input`、`Uncached`、`Cached ({rate}%)`、`Output`，以及（若有）`Est. saved`。
    - 当 `group.cachedInputTokens > 0` 且 `group.cacheSavings?.length` 有值时，在进度条下或副信息区展示轻量等宽小字（如 `58.6M cached · saved $x`）。

- **`gui/src/pages/flow-page.tsx`**（第 140–146、358–362、387–410 行）
  - 与 `UsagePeriodCard` 保持口径一致：
    - `{todayCacheRate}% cache` 徽标在 `0%` 时用中性灰，`> 0%` 时用 `success-soft`。
    - 进度条下方 `In` 改为 `Uncached`（数值使用 `todayUncachedInput`），`title` 保留总输入说明。

- **`gui/src/components/usage-chart.tsx`**（第 257–326 行）
  - `UsageChartTooltip` 在 `metric === "tokens"` 分支中补充：
    - `Cached` 行：显示 `formatTokenCount(cached)`（如有命中可带命中率，如 `({hitRate}%)`）；
    - 当 `day.cacheSavings?.length` 有值时，在 `Est. cost` 下方补充 `Est. saved` 行（`formatCosts(day.cacheSavings)`）。
  - 在 `metric === "cost"` 分支中，若 `day.cacheSavings?.length` 有值，也补充 `Est. saved` 行，便于按费用维度查看缓存带来的节约。

### 4. 单元测试

- **`test/usage.test.ts`**
  - 新增 `normalizeUsage` 对 `usage.prompt_cache_hit_tokens` 的兜底测试（无 `prompt_tokens_details` 时生效；同时存在时 `prompt_tokens_details.cached_tokens` 优先、不相加；超出 `prompt_tokens` 时正确夹紧）。
  - 新增 `readUsageSummary` 对 `cacheSavings` 的聚合测试：
    - 正常 `cachedInputPerMillion < inputPerMillion` 按币种正确累加；
    - `cost: null`、`cachedInputPerMillion: null`、或 `cachedInputPerMillion >= inputPerMillion` 时不计入节省额且不报错；
    - `cachedInputTokens > inputTokens` 脏数据场景按 `inputTokens` 夹紧，不虚高；
    - 验证 `periods`、`daily`、`vendors`、`models` 返回的 `cacheSavings` 与预期一致。

---

## 影响面

- **后端**：`src/usage.ts`、`src/usage-store.ts`（纯向后兼容新增派生字段与兜底解析，不改落盘 schema、不改配置结构、不改路由转发逻辑）。
- **前端**：`gui/src/types.ts`、`gui/src/mock-desktop-api.ts`、`gui/src/pages/usage-page.tsx`、`gui/src/pages/flow-page.tsx`、`gui/src/components/usage-chart.tsx`（无新增外部依赖，不影响 IPC 契约）。
- **测试**：`test/usage.test.ts`。

---

## 验证计划

1. **静态检查与构建**：
   - `npm run check`（`tsc --noEmit` 与生成数据一致性检查）
   - `npm run gui:build`（Vite 前端构建验证）
2. **自动化测试**：
   - `node test/usage.test.ts`（快速验证新增解析与节省额聚合用例）
   - `npm test`（全量测试套件回归）
3. **手动 GUI 验证**（`npm run gui`，覆盖 Mock 与真实数据场景）：
   - **顶部卡片 & 概览页**：`Uncached` + `Cached` + `Output` 与进度条三段语义对齐；`0% cache` 显示中性灰，`> 0%` 显示绿色；存在节省额时显示清晰、三卡高度对齐。
   - **Breakdown 列表**：长模型名在常规/较窄窗口下不被严重挤压或错位；高命中率模型（如 84.5%）一眼可辨，`0%` 模型视觉干净；tooltip 明细准确。
   - **30 天柱状图 tooltip**：`Tokens` 与 `Cost` 两种视图下悬停都能正确显示 `Cached`（含命中率）与 `Est. saved`（无节省额时不渲染空行或 `$0`）。
   - **历史真实数据核对**：用本机 `D:\AppData\heimdall\usage\` 实际运行打开用量页，核对 `tokenshop / gpt-6.2-sol`（84.5% 命中、无价格不报错）和 `MRouter / deepseek-v4-1-flash`（约 60% 命中、正确算出 CNY 节省额）以及 `Qwen4-35B-A3B`（0% 命中、中性徽标）。
