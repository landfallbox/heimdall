# Usage 页面重构（范式 1：全局时间切换 + 4 单指标卡 + 对齐表格）— 计划

> 范围：重构 `Usage` 页面信息架构与 `readUsageSummary` 时间窗聚合契约，彻底解决并列三张时间卡片的高度错位、换行不齐与底部留白问题，同时补齐 IPC 契约中遗漏的 `cacheSavings` 字段。**严格保留 Heimdall WinUI 3 / Fluent 2 原生组件与 Token，不改变 `usage/*.jsonl` 落盘结构与 `Home` 页面行为。**

## 背景与已确认方向

此前 `Usage` 页采用「`Today / This week / This month` 3 张并列时间卡」，每张卡内同时塞入总量、请求数、多币种费用、节省额、缓存命中率、三段拆解、进度条和覆盖率。只要某个周期出现多币种、缓存节省或未定价模型，3 张卡片的横线、进度条与底部留白就必然错位。

结合 OpenRouter、Vercel AI Gateway、OpenAI、Helicone 等网关控制台的成熟做法与用户反馈，确认采用**范式 1**：
1. **全局时间切换 + 筛选栏**（与 `Logs` 页顶栏心智一致）
2. **4 张同构单指标卡**（`Total Tokens`、`Requests`、`Est. Cost`、`Cache Hit Rate`），每张卡固定 3 层槽位，结构完全对称
3. **趋势图卡片**（跟随全局时间窗与筛选器联动，支持 `Tokens` / `Cost` / `Cache hit` 切换）
4. **全宽对齐数据表**（`By model` / `By vendor` 切换，列对齐、等高行，直接标记 `Unpriced` 模型）

---

## 针对评审意见的 3 项关键修正

### 1. 时间范围选项（已确认：保留全量常用范围并清晰分组）

最终确认提供以下 7 个常用范围（默认 `30d`），按「自然日 / 滚动窗口 / 自然周期 / 全量」在 UI 控件内以细分隔线清晰区隔，避免概念混淆：

| 值 (`UsageRange`) | 按钮文案 | 范围定义 | 趋势图分桶 (`granularity`) |
| --- | --- | --- | --- |
| `day` | `Today` | 当日 `00:00`–`now`（本地时区） | `hour`（24 小时桶 `00:00`–`23:00`） |
| `7d` | `7D` | 滚动最近 7 天（含今天） | `day` |
| `30d` | `30D` | 滚动最近 30 天（含今天，**默认**） | `day` |
| `week` | `Week` | 自然周（本周一起至今） | `day` |
| `month` | `Month` | 自然月（本月 1 日起至今） | `day` |
| `year` | `Year` | 自然年（本年 1 月 1 日起至今） | `month`（12 个月桶 `YYYY-01`–`YYYY-12`） |
| `all` | `All` | 本地全部 `usage/*.jsonl` 记录 | `month`（首条记录所在月至当前月） |

- 每个分段按钮带完整英文 `title` 说明（如 `Calendar week (since Monday)`、`All recorded usage`）；
- `range === "all"` 时从 `usage/` 目录读取全部 `YYYY-MM.jsonl` 文件；其余范围仅按起止月份读取必要文件，避免无谓 I/O。

### 2. 多币种 `EST. COST` 必须等权平级展示

此前草案把美元放大、人民币放小，在没有汇率换算的前提下属于无依据的主次区分，也浪费了卡片宽度。

修正原则：
- **单币种**：正常大号等宽数字（如 `US$45.54`，`text-xl` / `text-2xl`）。
- **多币种（如 `CNY` + `USD`）**：**字号、颜色、字重完全一致**，按固定稳定顺序排列（沿用后端 `costs` 既有的币种字母序 `CNY`、`USD`…，**绝不按裸数值大小排序**）。
  - 排布方式：在 4 卡 `grid-template-rows: subgrid`（3 行契约：`title` / `value` / `sub`）下，多币种使用**等权两行紧凑堆叠**（如 `¥249.24` / `US$148.96`，同为 `text-[15px] font-semibold text-foreground leading-snug`）或若宽度充足则单行 `¥249.24 · US$148.96`。
  - **禁止截断省略号**，也不再把某个币种压小降级为副标。
  - 若存在第 3 种及以上币种，前 2 种展示、其余收进悬停 tooltip（如 `+1 more`）防止撑爆卡片。

### 3. 4 张 KPI 卡颜色克制统一

此前草案在 `CACHE HIT RATE` 卡片中同时使用了青色主数字（`9.1%`）、绿色右上角徽标（`60.6M hit`）和绿色底部小字（`Est. saved ¥0.26`），视觉噪声过多且破坏了与前 3 张卡的协调感。

修正原则：
- **主数字全部统一 `text-foreground`**：4 张卡的 `666.8M`、`10,530`、`¥249.24 / US$148.96`、`9.1%` 视觉权重一致。
- **底部副标全部统一 `text-muted-foreground`**：
  - `TOTAL TOKENS`：`601.4M uncached · 4.8M out`
  - `REQUESTS`：`63.3K avg / req`
  - `EST. COST`：有缺价模型时写 `1 model unpriced`（悬停列出具体模型名，如 `gpt-6.2-sol`）；全部已定价时写 `All models priced`
  - `CACHE HIT RATE`：有节省额时写 `Est. saved ¥0.26`（统一 `text-muted-foreground`，不再单独染绿）；无节省额时写 `No cache savings`
- **语义色仅克制保留在右上角小胶囊**（全排最多每卡 1 个轻量状态位）：
  - `REQUESTS`：中性灰 `100% tracked`（`< 100%` 时转琥珀 `warning`）
  - `EST. COST`：`< 100% priced` 时琥珀 `92% priced`（`100%` 时中性灰或省略）
  - `CACHE HIT RATE`：`cachedInputTokens > 0` 时绿色 `60.6M hit`，`0` 时中性灰 `0 hit`

---

## 视觉一致性约束（严格对齐 WinUI 3 / Fluent 2）

1. **复用原生 Token 与组件**：全部基于 `gui/src/index.css` 现有 Token（`bg-card`、`bg-surface-recessed`、`border-border`、`shadow-card`、`--primary`、`--chart-1..6`、`--success-soft`、`--warning-soft`）以及 `Card`、`SegmentedControl size="sm"`、`SelectTrigger size="sm"`、`Button size="sm"`，深浅色模式完全一致。
2. **顶栏对齐 `Logs` 页**：采用与 `gui/src/pages/logs-page.tsx` 相同的 `h-8` 胶囊控件、筛选下拉框（`All vendors` / `All models`）和 `Refresh` 按钮。
3. **4 张 KPI 卡保持轻薄克制**：紧凑内边距、细描边 `border-border`、无重阴影，不抢下方图表与表格的视觉重心。
4. **表格对齐 `Home` / `Logs`**：单张白色 `Card` 内使用细水平分隔线 `border-b border-border/60` 与轻量 `hover:bg-muted/45`，不加粗重表头底色或斑马纹。
5. **不改动 `Home` 页面**：`Home` 页右上角继续展示 `Today` 实时概览卡（`usage.periods.day`），保持原有定位。

---

## 风险点与前置排查（含重大发现）

### 风险 1（已发现真实 Bug）：IPC Zod Schema 会静默剥离 `cacheSavings`

- **现状**：`gui/electron/ipc-contracts.ts` 第 81–94 行的 `usageAggregateSchema` **未声明 `cacheSavings`**。Zod 默认会 strip 未知字段，因此在正式 Electron 应用中，后端 `readUsageSummary` 算出的 `cacheSavings` 会在 IPC 返回时被**静默丢弃**（此前 Vite dev mock 和直接跑 `usage-store.ts` 单测未能捕获）。
- **修复**：在 `usageAggregateSchema` 中补齐 `cacheSavings: z.array(usageCostSchema)`（或 `.default([])`），并在 `test/ipc-contracts.test.ts` 中新增断言验证 `cacheSavings` 完整透传。

### 风险 2：向后兼容 `Home` 页面与既有调用方

- **现状**：`Home`（`flow-page.tsx`）和 `test/usage.test.ts` 依赖 `usage.periods.{day,week,month}`；`readUsageSummary` 当前不接受 `range`。
- **应对**：
  - `readUsageSummary` 新增可选参数 `range?: UsageRange`（默认 `"30d"` 或 `"month"`，随时间窗方案定），保留原有 `periods`、`daily` 字段结构**不变**。
  - 新增 `activePeriod`（或直接按 `range` 返回 `selected` / `series` / `vendors` / `models` / `unpricedModels`）供 `UsagePage` 渲染；`Home` 始终读 `periods.day`，完全不受影响（即使在 `Usage` 页切换了筛选器或时间窗，**建议 `UsagePage` 内部单独维护筛选状态或切换回 `Home` 时保持 `periods.day` 为无筛选今日数据**——更稳妥的做法是 `usage:summary` 返回的 `periods.day` 反映当前查询或 `App.tsx` 在切到 `Home` 时不带筛选刷新，或在 `readUsageSummary` 明确注释边界）。
  - 最干净的做法：`useUsageController` 中区分 `usage`（`Home` 用的今日全局汇总，不带筛选）与 `UsagePage` 自身的筛选/时间窗请求（避免用户在 `Usage` 页选了 `MRouter` 后切回 `Home` 看到 `Home` 卡片突然变成只有 `MRouter` 的数据！）。

### 风险 3：筛选器下拉候选与空状态

- 当用户在 `Usage` 页选中某个 `vendor` 后，`models` 下拉应保持展示所有可用模型（沿用当前 `allEvents` 计算 `filters.vendors` / `filters.models`），但若某组合在所选时间窗内无数据，KPI 卡显示 `0` / `--`，图表显示空状态提示，表格显示 `No usage recorded for this selection.`，不得出现 `NaN` 或崩溃。
- `readUsageSummary` 读取月份文件时，需覆盖所选 `range` 的完整起止区间（例如 `Today` 在跨午夜时仍按本地时区 `startOfDay` 到 `now` 读取）。

### 风险 4：缺价模型点名口径（`unpricedModels`）

- 统计所选时间窗内 `usageKnown === true && cost === null` 的模型（按请求数降序汇总 `{ name, requestCount, cachedInputTokens }`）。
- `EST. COST` 副标展示 `N model(s) unpriced`，悬停显示具体模型清单；`Breakdown` 表格对应行的 `Est. cost` 列直接显示 `Unpriced`（琥珀色）。

### 风险 5：`Today` 24 小时分桶与跨日/时区边界

- 仅当 `range === "day"` 时生成本地时区 `00:00–23:00` 共 24 个小时桶（`granularity: "hour"`），横轴显示 `00:00`、`06:00`、`12:00`、`18:00`、`23:00`；其余范围使用按天分桶（`granularity: "day"`）。
- `UsageChart` 组件需同时兼容小时标签和日期标签，tooltip 标题对应展示 `2026-12-19 14:00` 或 `2026-12-19`。

### 风险 6：窄屏响应式（`1024px` / `< 900px`）

- 4 张 KPI 卡使用 `grid-cols-1 sm:grid-cols-2 lg:grid-cols-4` + `subgrid`（`lg` 下 4 列齐平，`sm` 下 2×2 两行各自齐平）。
- `Breakdown` 表格外层加 `overflow-x-auto`，给模型名列 `min-w-[200px]` 与 `truncate`，避免窄窗口下数字列被挤压换行。

### 风险 7：`Cache hit` 趋势图指标语义

- 趋势图切换器支持 `Tokens | Cost | Cache hit`：
  - `Tokens`：按模型堆叠总 Token（沿用现有最小保底高度与图例交互过滤）
  - `Cost`：按天/小时总估算费用（注：沿用现有 `sumCostAmount` 行为；多币种时若存在混合币种，tooltip 分币种展示并标注）
  - `Cache hit`：按天/小时展示缓存命中率（`0%–100%` Y 轴，固定高度柱状图，无输入数据时为空，tooltip 显示 `Cached / Input (rate%)` 与 `Est. saved`）。

---

## 改动清单（按实现顺序）

1. **后端聚合与 IPC 契约**
   - `src/usage-store.ts`：
     - 新增 `UsageRange`（按最终确认的 A 或 B）与 `range` 参数；
     - 新增 `selected`（当前时间窗汇总）、`series`（`granularity: "hour" | "day"`，统一替代/补充趋势数据源）、`unpricedModels`（缺价模型摘要）；
     - `vendors` / `models` 随所选 `range` 与 `vendor`/`model` 筛选联动聚合；
     - 保留 `periods`、`daily` 字段向后兼容。
   - `gui/electron/ipc-contracts.ts`：
     - **修复**：`usageAggregateSchema` 补齐 `cacheSavings: z.array(usageCostSchema)`；
     - `usage:summary` 请求参数新增可选 `range`；响应 schema 扩展 `range`、`series`、`unpricedModels`。
   - `gui/electron/main.ts`：透传 `options.range` 给 `readUsageSummary`。
   - `gui/src/desktop-api.ts`、`gui/src/types.ts`、`gui/src/app-controllers.ts`：
     - 同步类型与参数；隔离 `Home` 的全局 `periods.day` 与 `UsagePage` 的时间窗/筛选状态。

2. **前端 Mock 数据**
   - `gui/src/mock-desktop-api.ts`：支持 `range`、`vendor`、`model` 真实联动过滤，生成 `hourly`（`Today`）与 `daily` 数据、多币种样本（含 `CNY` + `USD` 等权展示测试）以及 1 个 `Unpriced` 模型样本。

3. **前端组件与页面**
   - `gui/src/components/usage-chart.tsx`：
     - 支持 `series`（兼容 `hour` / `day` 标签）与新增 `metric="cache"` 命中率柱状图视图；
     - 保留既有图例点击过滤、悬停高亮与最小保底高度。
   - `gui/src/pages/usage-page.tsx`：
     - 重构为「顶栏时间切换 + 筛选器」+「4 张 `subgrid` 同构单指标卡（多币种等权、副标统一 `text-muted-foreground`）」+「趋势图卡（`Tokens | Cost | Cache hit`）」+「全宽对齐 `Breakdown` 数据表（`By model | By vendor` 切换、支持点击列头排序、直接标示 `Unpriced`）」。
   - `gui/src/lib/format.ts`：按需复用 `formatCacheHitPercent`、`formatCosts`（多币种等权渲染）。

4. **测试覆盖**
   - `test/usage.test.ts`：补充 `range` 过滤、`Today` 24 小时分桶、`unpricedModels` 统计、多币种顺序稳定性与向后兼容 `periods` 断言。
   - `test/ipc-contracts.test.ts`：补充 `usage:summary` 的 `range` 参数校验与响应中 `cacheSavings` 未被 Zod 剥离的回归断言。

---

## 验证计划

1. **静态检查与打包**：`npm run check`、`npm run gui:build`。
2. **自动化测试**：`npm test`（含 `NO_PROXY=127.0.0.1,localhost`，覆盖 `usage.test.ts`、`ipc-contracts.test.ts`、`fallback-smoke.test.ts`）。
3. **视觉与交互验证**（Playwright + Chrome 截取真实数据与 Mock 数据）：
   - 验证 `1360px` / `1024px` 浅色与深色模式下 4 张 KPI 卡所有水平轨道严格对齐；
   - 验证 `EST. COST` 多币种（`¥249.24` / `US$148.96`）等权展示且无截断；
   - 验证 `CACHE HIT RATE` 卡片主数字与副标配色安静协调；
   - 验证 `Today` 小时分桶图、`Cache hit` 视图切换、筛选联动、`Breakdown` 排序与 `Unpriced` 标记；
   - 验证在 `Usage` 页切换筛选后切回 `Home` 页面，`Home` 的今日概览卡不受污染。
