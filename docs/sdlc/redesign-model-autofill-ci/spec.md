# Spec：模型元信息 / 价格自动填充 Agent 化重构

> 分支：`redesign_model_autofill_ci`（基线 `8300039`）
> 关联：`handoff.md`（讨论沉淀）、`plan.md`（实施计划）
> 客户端契约：`schemaVersion: 1` 的 `model-info.json` / `pricing.json` 不变，**第一阶段客户端零改动**。

## 1. 目标与范围

**目标**：把「20 个脆弱正则解析器 + 两条独立定时 workflow」重构为统一、Agent 化的 Catalog 管线，彻底解决数据缺口（95 个活跃模型缺 `displayName`、38 个缺 `maxOutputTokens`、pricing/model-info 97/63 条漂移）与信源脆弱性问题。

**范围**：
- 采集层、信源分级、证据账本、字段级仲裁、LLM/Agent 抽取、Gatekeeper、Gist 发布。
- **不包含**：客户端 UI 改动、`schemaVersion` 升级（本期不动）；X/Twitter API 直连（仅 Watchlist 预警位，见 §6）。

**明确不做**：不用 LLM 凭记忆生成价格；不让 Tier 3 信源直接写生产数据；不保留 `idPrefixes` 硬猜归属。

## 2. 已锁定决策（2026-12-19 与用户确认）

| # | 决策 | 结论 |
|---|---|---|
| 1 | 发布载体 | **直推 Gist**（保持现状，不走 PR；`data/` 不入 Git 历史） |
| 2 | 无官方源自动发布尺度 | **OpenRouter + LiteLLM 多源一致时全字段（含价格）允许自动发布**；单源或仅 Tier 2 支持时价格留人工 |
| 3 | LLM/Agent 服务 | **已接入本地千问端点**（Heimdall 同款 Qwen4-35B-A3B @ `http://122.193.22.119:8000/v1`，OpenAI 兼容格式），环境变量注入：`CATALOG_AGENT_API_KEY` / `CATALOG_AGENT_BASE_URL` / `CATALOG_AGENT_MODEL`；CI 配同名 Secrets 即启用，未配置自动跳过 |
| 4 | 社区信源（Tier 3） | 默认不可靠，**但满足多方印证条件时可采信**（§6）；官方账号在社交平台发布视为准确 |
| 5 | 异常阈值语义（2026-12-20 与用户确认） | 确定性阈值（批量新增 ≤3、单厂商新增 >5、价格突变 >50%）**只是触发器不是裁决**：触发后把原始上下文（新 id 清单 / 旧新价格 + 来源页文本）交给 Agent 裁决「真实厂商变动 vs 抽取错误」。批准 → 摘除关联告警照常发布（厂商调价/同时发布多模型是正常商业行为，如 DeepSeek 降价 10 倍、一次发布 Sora/Luna 三模型）；可疑 → 保留告警并附 Agent 理由；Agent 不可用/超时 → fail-safe 保留硬告警（宁可多报不漏报） |

## 3. 架构总览

```mermaid
flowchart TD
    subgraph Sources["多信源采集层（分级信任）"]
        T1A["Tier 1 官方源\n/models API、定价页、llms.txt / Markdown"]
        T1B["Tier 1b 结构化聚合库\nOpenRouter API、LiteLLM JSON、models.dev"]
        T2["Tier 2 Agent + Search\nLLM 联网检索、官方博客/Changelog"]
        T3["Tier 3 社区信源\nX/Twitter、社区帖子（印证制）"]
    end

    T1A --> EV["证据账本 Evidence Store\n按 (vendor, canonicalModelId, field) 记录\nvalue/source/sourceUrl/tier/fetchedAt/quote/lockedBy"]
    T1B --> EV
    T2 --> EV
    T3 --> WL["印证裁决\n（仅满足 §6 条件才进 EV）"]

    EV --> ID["身份与别名归一化\ndot/hyphen、快照后缀、OpenRouter 前缀映射"]
    ID --> REC["字段级仲裁引擎 + Agent 增量处理"]
    REC --> GK["确定性 Gatekeeper\nZod、引文核验、价格上下界、>50% 突变拦截"]
    GK -->|"Green"| PUB["编译 model-info.json + pricing.json → 直推 Gist"]
    GK -->|"Yellow/Red"| REV["暂停发布：Issue/Artifact 附多源对比表 + Agent 冲突摘要"]
```

## 4. 信源分级与信任

| 等级 | 信源 | 权限 |
|---|---|---|
| Tier 1 | 官方 `/models` API、官方 Markdown/OpenAPI/`llms.txt`、官方定价页 | 价格与硬规格最高权重，可自动写 |
| Tier 1b | OpenRouter `/api/v1/models`（免鉴权）、LiteLLM `model_prices_and_context_window.json`、models.dev | **仅对已有目录的模型**补全缺失元数据与 `displayName`（Phase 1 策略：新模型仍以官方页为准，防止目录膨胀；Phase 2 放开已知厂商新增）。价格不产出（路由加价/币种换算），价格自动发布仍按决策 #2 由官方页与多源一致流程处理 |
| Tier 2 | Agent + 联网 Search（官方博客/Changelog/RSS） | URL 自愈（404 → 自动找新官方页并验 HTTP 200）、补全冷门字段、综合 `displayName` |
| Tier 3 | 见 §6 | 仅在印证条件满足时升权；适配器已就绪（`COMMUNITY_CLAIMS_FILE`/`COMMUNITY_CLAIMS_URL`），采集器待接信源 key |

## 5. 字段级合并策略

| 字段 | 策略 | Agent 角色 |
|---|---|---|
| `pricing`（含币种/峰谷/阶梯） | 最严格：Tier 1 优先；官方缺失时多结构化源一致（或 Tier 3 印证）才写 | 仅结构化提取 + `exact quote`，**禁止凭记忆填价** |
| `contextWindow` / `maxOutputTokens` | 多源投票；**统一换算口径**（`200K`→`204,800` 口径在 spec 落地时定死一种） | 从非结构化官方页抽取 JSON，数值必须出现在引文中 |
| `capabilities` / `supportsReasoningEffort` | 结构化参数元数据 + 官方文档并集校验；枚举 `["none","low","medium","high","xhigh","max"]` | 阅读官方特性说明后输出 |
| `displayName` | **解除全量 manual-only 锁定**，仅保护 `lockedBy: "manual"` 的条目 | 核心发力点：综合 modelId + 官方标题 + OpenRouter name + 搜索，按品牌规范生成（如 `claude-opus-5-5` → `Claude Opus 5.5`，去 `Anthropic: ` 前缀）+ 确定性后置检查 |
| `vendor` / `aliases` | 废除 `idPrefixes` 硬猜；`(vendor, canonicalId)` 建索引，别名表归并（`claude-opus-4-6` ↔ `claude-opus-4.6`、快照后缀） | — |

## 6. Tier 3 社区信源印证规则（决策 #4 落地）

**默认不可靠**。升权采信需同时满足：
1. **多方独立印证**：≥2 个不同社区来源信息吻合，且其中至少 1 个非「爆料式」表述（未标注"据爆料/传闻"）；
2. **无噱头冲突**：若某来源标注爆料，且与另一未标注来源信息吻合 → 该吻合信息仍视为噱头，不采信；
3. **官方账号豁免**：官方账号（蓝 V/官方认证）在社交平台发布的信息直接视为准确；
4. **官方滞后容忍**：官方页面更新不及时时，多社区印证正确的信息可作为补充写入（价格仍需过 Gatekeeper）。

不满足 → 仅进 Candidate Watchlist（Issue 预警），不写生产数据。

## 7. Gatekeeper 与发布

- 保留并升级现有风控：`validatePriceSanity`、`PRICE_BOUNDS`、`ZERO/HIGH_PRICE_WHITELIST`、`checkPriceDeltas`（>50% 触发）、`evaluatePricingRisk`/`evaluateModelInfoRisk`、Zod `remoteModelInfoSchema`。
- 新增代码级防幻觉：`quote` 归一化子串匹配；抽取数值必须出现在 `quote` 中。
- **告警分级（2026-12-19 review 后收紧）**：警告分两类——信息类（退役模型保留、噪音 id 过滤、注册表格式噪音）只进运行报告，不参与风控；风险类（抓取/解析失败、熔断、价格 sanity/突变、批量新增）才计数。`model count dropped` 在两域统一为黄色（部分合成本身安全）。此前「任何警告即黄色」的兜底规则是误报主因，已移除。
- **异常仲裁（2026-12-20 决策 #5，`arbitration.mjs`）**：批量新增/单厂商 flood/价格突变阈值只作为仲裁触发器。触发后 Agent 拿到新 id 清单或旧新价格 + 来源页文本（`sourceText` 随 scrape 传递），裁决 `approved`（摘除关联告警与计数，照常发布）或 `suspicious`（保留告警、附理由、标进 Issue）；Agent 不可用/超时（90s）一律 `unavailable` → 保留原硬告警（fail-safe）。批准的批量新增按「id 是否真实出现在来源页文本」复核，页面上找不到的 id 不进 confirmed。仲裁记录写入 `catalog-alerts.json` 的 `arbitration` 字段，Issue 渲染区分「仲裁正常（已放行）」与「仲裁可疑（待人工）」。
- **Green** → 编译输出直推 Gist（决策 #1）。
- **Yellow/Red** → 暂停发布，输出多源对比表 + Agent 冲突摘要（沿用 `notify-alerts.mjs` 的 Issue 机制扩展）。

## 8. 分阶段路线

1. **Phase 1（低风险见效）**：接入 OpenRouter + LiteLLM；Agent 增量回填 95 个缺失 `displayName` 与缺失硬字段；客户端零改动。
2. **Phase 2（统一管线）**：合并两条 workflow 为统一 Catalog Refresh；Evidence Store + 别名归一化；官方页采集改为 **Agent 抽取优先、正则解析器降级为离线兜底**（生产路径不再依赖脆弱正则）；URL 自愈（404 时 Agent 寻址 + 实抓验证）；补齐 `stepfun`/`sensenova` 与 97/63 漂移（每次运行输出漂移计数与告警文件清单）。
3. **Phase 3（智能化）**：跨源冲突仲裁摘要（Yellow/Red 附结构化对比）；`workflow_dispatch` 单模型定向补齐（`--model-id`，按厂商前缀定位归属厂商后只补该模型）；社区信源印证雷达（`community-radar.mjs`：官方账号直采信、多方独立印证且无爆料标注才采信、爆料+未标注互相印证视为噱头、其余只进 Watchlist）。

## 9. 工程避坑

- CI 若继续 `windows-latest` + PowerShell：**禁用 `$args` 保留变量**（提交 `11cf694` 踩坑）；无强依赖时新 workflow 用 `ubuntu-latest`（Playwright 更快更省）。
- LLM Secret 未配置前 Gatekeeper 走纯确定性路径（Agent 步骤 skip），不得让 CI fail。
- Agent 抽取调用有 120s 超时保护：千问端点对大页面响应慢（实测单厂商 25-60s），超时降级为跳过该厂商 Agent 步骤，不阻塞整条管线。
