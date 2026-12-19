# Plan：模型元信息 / 价格自动填充 Agent 化重构

> 依据 `spec.md`；基线 `8300039`；分支 `redesign_model_autofill_ci`。
> 客户端零改动；`npm run check` 与 `npm test` 为常驻门禁。

## 待改文件与顺序

### Phase 1（低风险见效）

1. `scripts/model-info-refresh/lib.mjs`
   - 解除 `displayName` 全量 manual-only 锁定，改为 fill-if-empty（已有值永不被覆盖）。
   - `supportsReasoningEffort` 等现有 fill-if-empty 语义保留。
2. `scripts/model-info-refresh/aggregate-sources.mjs`（新增，已落地）
   - 免鉴权拉 OpenRouter `/api/v1/models` 与 LiteLLM `model_prices_and_context_window.json`，
     产出 `contextWindow`/`maxOutputTokens`/`capabilities`/`displayName` 候选（价格不产出）。
   - Phase 1 策略：仅补全已有目录条目（新模型仍以官方页为准）；信源失败降级为告警，不阻塞官方页刷新。
3. `scripts/model-info-refresh/agent/agent-research.mjs`（新增，已落地，含实测）
   - Agent + Search 客户端：结构化输出抽取（强制 `quote`），输入抓取文本，输出候选字段；Secret 未配置时 skip 并告警。
   - 服务商抽象为接口（`agent-provider.mjs`），默认接本地千问端点（Heimdall 同款 Qwen4-35B-A3B @ http://122.193.22.119:8000/v1），环境变量注入：`CATALOG_AGENT_API_KEY` / `CATALOG_AGENT_BASE_URL` / `CATALOG_AGENT_MODEL`。
   - 实测：真实端点抽取 claude-opus-5-5 → displayName "Claude Opus 5.5"、contextWindow 1000000、maxOutputTokens 131000，引文核验全过。
4. `scripts/model-info-refresh/refresh-model-info.mjs`
   - 接入聚合信源（fixture 模式与 `MODEL_INFO_SKIP_AGGREGATES` 跳过）；按 spec §5 字段级合并。
5. 测试：`test/model-info-refresh.test.ts` 增加用例——displayName 自动回填、已有值不被覆盖、OpenRouter/LiteLLM 解析与 enrichment-only 过滤、信源失败降级。

### Phase 2（统一管线）

7. `.github/workflows/catalog-refresh.yml`（新增，已落地）
   - 合并 `model-info-refresh` + `pricing-refresh` 为统一 Catalog 流程（每日定时 + `workflow_dispatch` 的 `only`/`force_publish`）；
   - `ubuntu-latest`（规避 PowerShell `$args` 坑）；上传 evidence + 保留提案 artifacts；复用 `notify-alerts.mjs` 告警。
8. `scripts/catalog/`（新增，已落地）：`aliases.mjs`（别名归一化）、`evidence-store.mjs`（证据账本）、`agent-research.mjs`（Agent 抽取 + 引文核验）、`agent-provider.mjs`（服务商抽象，环境变量注入，未配置即跳过）、`refresh-catalog.mjs`（统一编排：官方页 + 聚合源 + Agent → 合并 → 风控 → 直推 Gist 或落盘）。
9. 逐步退役 `scripts/*/parsers/`：官方页采集改为 Agent 抽取优先，正则解析器保留为离线兜底（Agent 关闭时），生产路径不再依赖脆弱正则。URL 自愈：404 时 Agent 寻址 + 实抓验证（`agent-provider.mjs` 的 `findSourceUrl`）。
10. 补齐 `stepfun`、`sensenova` 进统一管线（pricing 侧已含 11 家）；处理 97/63 条目录漂移：每次运行计算 missingPricing/missingInfo 并输出计数、写入告警文件（`catalog-alerts.json` 的 drift 字段）。
11. 社区信源适配器 `community-sources.mjs`：支持 `COMMUNITY_CLAIMS_FILE`（本地 JSON）与 `COMMUNITY_CLAIMS_URL`（HTTP 端点）两种输入，归一化后交印证引擎，采信的结果按 community 级写入证据账本；采集器（X/论坛 API）等用户提供信源 key 后接入。
11. 告警误报 review（2026-12-19）：风控判定区分信息类/风险类警告，移除“任何警告即黄色”兜底；dropped 严重级别两域统一为黄色。真实全量 dry-run 验证 GREEN。

### Phase 3（智能化，已落地）

11. 跨源冲突仲裁摘要：Yellow/Red 挂起时在 `catalog-alerts.json` 附结构化冲突摘要（抓取错误、警告、风控理由、新增/修改清单）。
12. 单模型定向补齐：`refresh-catalog.mjs --model-id <id>` 按厂商前缀定位归属厂商，只采集/合并该模型；workflow_dispatch 暴露 `model_id` 输入。
13. Watchlist 印证规则引擎 `community-radar.mjs`：官方账号直采信；≥2 个非爆料来源独立印证才采信；爆料来源与未标注来源互相印证视为噱头；其余只进 Watchlist（采集适配器待接具体信源 API）。

## 影响面

- 客户端（`gui/`、`src/model-info.ts`、`src/remote-sources.ts`）：**零改动**。
- 发布契约：Gist 直推不变（决策 #1）。
- 现有测试基线全部保持通过；新测试只覆盖本变更引入的行为。

## 验证

- 每阶段：`npm run check`、`npm test` 全绿。
- Phase 1 完成后：本地跑 `npm run modelinfo:refresh`（不发布）核对 95 个缺 `displayName` 活跃模型回填结果抽样。
