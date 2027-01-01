#!/usr/bin/env node
// Unified catalog refresh: collects model-info + pricing from every tier
// (official pages -> existing parsers, aggregate registries, agent research),
// records evidence, canonicalizes ids, merges, and writes the data files.
// Gist publishing stays with the per-domain CLIs (modelinfo:refresh /
// pricing:refresh --publish-gist), which consume these files as baseline.
//
// Usage:
//   node scripts/catalog/refresh-catalog.mjs [--only openai,anthropic] [--dry-run]
//                                          [--from-file <fixtureDir>] [--agent off]
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fetchAggregateSources } from "../model-info-refresh/aggregate-sources.mjs";
import {
  fetchText,
  mergeModelInfo,
  validateModelInfo,
  formatModelInfo,
  evaluateModelInfoRisk,
} from "../model-info-refresh/lib.mjs";
import {
  mergePricing,
  validatePricing,
  formatPricing,
  evaluatePricingRisk,
} from "../pricing-refresh/lib.mjs";
import { readEvidenceStore, recordEvidence, emptyEvidenceStore } from "./evidence-store.mjs";
import { extractWithAgent } from "./agent-research.mjs";
import { catalogAgentFromEnv } from "./agent-provider.mjs";
import { canonicalModelId, VENDOR_PREFIXES } from "./aliases.mjs";
import { evaluateCommunityClaims } from "./community-radar.mjs";
import {
  buildPageContexts,
  approvedDeltaKeys,
  arbitrateBatchAddition,
  arbitratePriceDeltas,
  arbitrationRecord,
  removeApprovedWarnings,
  filterPriceDeltaAnomalies,
} from "./arbitration.mjs";

/** Vendors that could own a model id (used by --model-id targeted fill). */
function vendorsForModel(modelId) {
  return Object.entries(VENDOR_PREFIXES)
    .filter(([, prefixes]) => prefixes.some((p) => modelId.startsWith(p)))
    .map(([vendor]) => vendor);
}

/** Restricts scrapes to a single model (targeted fill). Pricing entries are
 * keyed "vendor/model", model-info entries are bare ids. */
function targetModel(scrapes, modelId) {
  return scrapes.map((scrape) => ({
    ...scrape,
    models: Object.fromEntries(
      Object.entries(scrape.models).filter(([id]) =>
        id === modelId || id.endsWith(`/${modelId}`) || id.endsWith(`.${modelId}`),
      ),
    ),
  }));
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const MODEL_INFO_VENDORS = {
  anthropic: "https://platform.claude.com/docs/en/models/overview",
  deepseek: "https://api-docs.deepseek.com/quick_start/pricing",
  google: "https://ai.google.dev/gemini-api/docs/models",
  kimi: "https://platform.kimi.ai/docs/models.md",
  glm: "https://docs.bigmodel.cn/cn/guide/models",
  openai: "https://developers.openai.com/api/docs/models/all",
  mimo: "https://mimo.mi.com/docs/en-US/quick-start/summary/model.md",
  minimax: "https://platform.minimaxi.com/docs/guides/text-generation.md",
  qwen: "https://help.aliyun.com/zh/model-studio/model-list-text-generation",
};

const PRICING_VENDORS = {
  deepseek: "https://api-docs.deepseek.com/quick_start/pricing",
  google: "https://ai.google.dev/gemini-api/docs/pricing",
  kimi: "https://platform.kimi.ai/docs/pricing/chat",
  openai: "https://developers.openai.com/api/docs/pricing",
  anthropic: "https://platform.claude.com/docs/en/about-claude/pricing",
  glm: "https://docs.bigmodel.cn/cn/guide/start/pricing.md",
  mimo: "https://mimo.mi.com/docs/en-US/price/pay-as-you-go.md",
  minimax: "https://platform.minimax.cn/docs/pricing/overview",
  stepfun: "https://platform.stepfun.com/docs/zh/guides/pricing/details.md",
  qwen: "https://help.aliyun.com/zh/model-studio/model-pricing",
  sensenova: "https://www.sensecore.cn/help/docs/model-as-a-service/nova/pricing",
  volcengine: "https://docs.volcengine.com/docs/ark/model-pricing",
  meta: "https://openrouter.ai/meta/muse-spark-1.3",
  xai: "https://docs.x.ai/developers/models",
};

function parseArgs(argv) {
  const args = { only: [], dryRun: false, fromFile: null, pricingFixtures: null, agent: null, publishGist: false, forcePublish: false, proposalDir: null, modelId: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--only") {
      for (const item of String(argv[++i] || "").split(",").map((s) => s.trim()).filter(Boolean)) args.only.push(item);
    } else if (arg === "--dry-run") args.dryRun = true;
    else if (arg === "--from-file") args.fromFile = path.resolve(argv[++i]);
    else if (arg === "--pricing-fixtures") args.pricingFixtures = path.resolve(argv[++i]);
    else if (arg === "--agent") args.agent = argv[++i];
    else if (arg === "--model-id") args.modelId = String(argv[++i] || "").trim();
    else if (arg === "--publish-gist") args.publishGist = true;
    else if (arg === "--force-publish") args.forcePublish = true;
    else if (arg === "--proposal-dir") args.proposalDir = path.resolve(argv[++i]);
    else throw new Error(`unknown argument: ${arg}`);
  }
  return args;
}

function fixtureFetcher(dir) {
  return async (url) => {
    // Reuses the model-info fixture mapping; pricing fixtures share names
    // closely enough for the common hosts.
    const file = urlToFixtureFile(url);
    const filePath = path.join(dir, file);
    if (!fs.existsSync(filePath)) throw new Error(`fixture not found: ${file}`);
    return fs.readFileSync(filePath, "utf8");
  };
}

function urlToFixtureFile(url) {
  const parsed = new URL(url);
  if (parsed.hostname === "platform.claude.com") return "anthropic.html";
  if (parsed.hostname === "api-docs.deepseek.com") return "deepseek.html";
  if (parsed.hostname === "platform.kimi.ai" && parsed.pathname === "/docs/pricing/chat") return "kimi-pricing.html";
  if (parsed.hostname === "platform.kimi.ai") return "kimi-models.md";
  if (parsed.hostname === "ai.google.dev") return parsed.pathname.includes("pricing") ? "google-pricing.html" : "google-list.html";
  if (parsed.hostname === "docs.bigmodel.cn") return parsed.pathname.includes("pricing") ? "glm-pricing.md" : "glm-index.html";
  if (parsed.hostname === "developers.openai.com") return "openai-all.html";
  if (parsed.hostname === "mimo.mi.com") return parsed.pathname.includes("price") ? "mimo-pricing.md" : "mimo-models.md";
  if (parsed.hostname === "platform.minimaxi.com") return "minimax-text-generation.md";
  if (parsed.hostname === "platform.minimax.cn") return "minimax-pricing.html";
  if (parsed.hostname === "help.aliyun.com") return parsed.pathname.includes("pricing") ? "qwen-pricing.html" : "qwen-index.html";
  if (parsed.hostname === "platform.stepfun.com") return "stepfun-pricing.md";
  if (parsed.hostname === "www.sensecore.cn") return "sensenova-pricing.html";
  throw new Error(`no fixture mapping for ${url}`);
}

/** Asks the agent to find a vendor page's new URL after a 404. Returns
 * the healed URL or null when the agent cannot help. */
async function healOfficialUrl({ vendor, url, agent, fetcher, warn }) {
  if (!agent?.findSourceUrl) return null;
  try {
    const healed = await agent.findSourceUrl({ vendor, deadUrl: url });
    if (typeof healed !== "string" || !healed.trim()) return null;
    const probe = await fetcher(healed).catch(() => null);
    if (probe === null) {
      warn(`${vendor}: healed URL ${healed} also failed to fetch; giving up`);
      return null;
    }
    warn(`${vendor}: official page ${url} returned 404; healed to ${healed}`);
    return healed;
  } catch (error) {
    warn(`${vendor}: URL self-heal failed (${error.message})`);
    return null;
  }
}

/** Renders a JS-heavy (SPA) page with headless Chromium so regex/agent extraction
 * sees real content. Returns { text, html } or null when Playwright is unavailable.
 */
async function renderSpaPage(url) {
  try {
    const { chromium } = await import("playwright");
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      await page.goto(url, { waitUntil: "networkidle", timeout: 45000 });
      // Dismiss consent interstitials (Google AI Studio shows a cookie banner
      // with an "OK, got it" button before the real content).
      await page.evaluate(() => {
        for (const btn of document.querySelectorAll("button, a, [role=button]")) {
          const text = (btn.textContent || "").trim().toLowerCase();
          if (text === "ok, got it" || text === "i agree" || text === "agree") {
            btn.click();
            break;
          }
        }
      }).catch(() => {});
      await page.waitForTimeout(1500);
      const text = await page.evaluate(() => document.body.innerText);
      const html = await page.content();
      if (text.length > 500 || html.includes("<table")) return { text, html };
      return null;
    } finally {
      await browser.close();
    }
  } catch (error) {
    return null;
  }
}

/** Collects one vendor page per vendor: agent extraction when available
 * (primary), regex parser fallback (offline / agent-unavailable), evidence
 * recording either way, and URL self-heal on 404. `sourceText` keeps the raw
 * page text (agent input or raw fetch) so the arbitration step can show the
 * agent the page a suspicious anomaly came from. */
async function collectModelInfoVendors(vendorMap, existing, fetcher, agent, warn, evidence, now, errors, fromFile) {
  const scrapes = [];
  for (const [vendor, url] of Object.entries(vendorMap)) {
    let content = null;
    let baseText = null;
    try {
      content = await fetcher(url);
      baseText = content;
    } catch (error) {
      if (agent && /HTTP 404/.test(error.message)) {
        const healed = await healOfficialUrl({ vendor, url, agent, fetcher, warn });
        if (healed) content = await fetcher(healed).catch(() => null);
        if (content !== null) baseText = content;
      }
      if (content === null) {
        warn(`${vendor}: fetch failed (${error.message})`);
        errors.push(`${vendor}: fetch failed (${error.message})`);
        continue;
      }
    }
    let models = {};
    let source = `official:${vendor}`;
    let tier = "official";
    let mentionText = baseText;
    if (agent) {
      const extracted = await extractWithAgent({ text: content, vendor, agent, warn });
      mentionText = content;
      if (Object.keys(extracted).length > 0) {
        models = extracted;
        source = `agent:${vendor}`;
        tier = "search";
      }
    }
    if (Object.keys(models).length === 0) {
      // Fallback: regex parser (offline runs, or agent produced nothing).
      const parser = await import(`../model-info-refresh/parsers/${vendor}.mjs`).catch(() => null);
      if (parser?.parse) {
        try {
          models = (await parser.parse(content, { fetchText: fetcher, warn, listUrl: url })) ?? {};
        } catch (error) {
          warn(`${vendor}: parse failed (${error.message})`);
          errors.push(`${vendor}: parse failed (${error.message})`);
        }
      }
      // SPA pages (JS-rendered, e.g. Google's AI Studio, MiniMax docs) return
      // shells to both agent and regex: render once with headless Chromium, then
      // re-extract (agent gets innerText, regex parsers get the rendered HTML).
      if (Object.keys(models).length === 0 && !fromFile) {
        const rendered = await renderSpaPage(url);
        if (rendered) {
          warn(`${vendor}: page is JS-rendered; re-extracted via headless Chromium`);
          mentionText = rendered.text;
          if (agent) {
            const extracted = await extractWithAgent({ text: rendered.text, vendor, agent, warn });
            models = Object.keys(extracted).length > 0 ? extracted : {};
          }
          if (Object.keys(models).length === 0 && parser?.parse) {
            try {
              models = (await parser.parse(rendered.html, { fetchText: fetcher, warn, listUrl: url })) ?? {};
            } catch (error) {
              warn(`${vendor}: rendered parse failed (${error.message})`);
            }
          }
        }
      }
    }
    for (const [id, fields] of Object.entries(models ?? {})) {
      for (const [key, value] of Object.entries(fields ?? {})) {
        if (value === undefined || value === null) continue;
        recordEvidence(evidence, {
          vendor, rawModelId: id, field: key, value,
          source, sourceUrl: url, tier,
          fetchedAt: now, quote: null,
        });
      }
    }
    scrapes.push({ vendor, models: models ?? {}, baselineIds: [], sourceText: mentionText ?? "" });
  }
  return scrapes;
}

/** Structured human-readable summary for held (yellow/red) publishes. */
function buildConflictSummary({ warnings, fetchErrors, reasons, added, modified }) {
  const lines = ["# Catalog refresh held for review", ""];
  if (fetchErrors.length > 0) {
    lines.push("## Fetch / parse errors", "");
    for (const e of fetchErrors) lines.push(`- ${e}`);
    lines.push("");
  }
  if (warnings.length > 0) {
    lines.push("## Warnings", "");
    for (const w of warnings) lines.push(`- ${w}`);
    lines.push("");
  }
  if (reasons.length > 0) {
    lines.push("## Gatekeeper reasons", "");
    for (const r of reasons) lines.push(`- ${r}`);
    lines.push("");
  }
  if (added.length > 0) {
    lines.push(`## New models (${added.length})`, added.map((id) => `- ${id}`).join("\n"), "");
  }
  if (modified.length > 0) {
    lines.push(`## Modified models (${modified.length})`, modified.slice(0, 50).map((id) => `- ${id}`).join("\n"), "");
    if (modified.length > 50) lines.push(`_...and ${modified.length - 50} more`);
    lines.push("");
  }
  return lines.join("\n");
}

function filterVendors(vendorMap, only) {
  if (!only || only.length === 0) return vendorMap;
  const selected = Object.entries(vendorMap).filter(([vendor]) => only.includes(vendor));
  if (selected.length === 0) throw new Error(`--only matched no vendors: ${only.join(",")}`);
  return Object.fromEntries(selected);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const now = new Date().toISOString();
  const fetcher = args.fromFile ? fixtureFetcher(args.fromFile) : (url) => fetchText(url);
  const infoWarnings = [];
  const pricingWarnings = [];
  const warnInfo = (message) => infoWarnings.push(message);
  const warnPricing = (message) => pricingWarnings.push(message);
  const evidencePath = path.join(ROOT, "data", "catalog-evidence.json");
  const evidence = args.fromFile ? emptyEvidenceStore() : readEvidenceStore(fs.existsSync(evidencePath) ? fs.readFileSync(evidencePath, "utf8") : null);

  const useAgent = args.agent !== "off";
  const agent = useAgent ? catalogAgentFromEnv() : null;
  if (useAgent && !agent) warnInfo("agent: CATALOG_AGENT_API_KEY/BASE_URL not set; agent research skipped");

  let infoVendors = filterVendors(MODEL_INFO_VENDORS, args.only);
  let pricingVendors = filterVendors(PRICING_VENDORS, args.only);

  // --model-id: targeted single-model fill (workflow_dispatch convenience).
  if (args.modelId) {
    const vendors = [...new Set([...vendorsForModel(args.modelId)])];
    if (vendors.length === 0) {
      throw new Error(`--model-id ${args.modelId} matches no known vendor prefixes`);
    }
    infoVendors = filterVendors(MODEL_INFO_VENDORS, vendors);
    pricingVendors = filterVendors(PRICING_VENDORS, vendors);
    console.log(`targeted fill for model: ${args.modelId} (vendors: ${vendors.join(", ")})`);
  }

  const modelInfoFile = path.join(ROOT, "data", "model-info.json");
  const pricingFile = path.join(ROOT, "data", "pricing.json");
  let existingModelInfo = JSON.parse(fs.readFileSync(modelInfoFile, "utf8"));
  let existingPricing = JSON.parse(fs.readFileSync(pricingFile, "utf8"));
  const baselineSources = { modelInfo: "local", pricing: "local" };

  // In --publish-gist mode, diff against the live hosted Gist snapshot first so
  // already-published models are not re-reported as "new" on every daily run.
  if (args.publishGist && !args.fromFile && !args.dryRun) {
    const { loadBaselineFromGist } = await import("../gist-client.mjs");
    const {
      MODEL_INFO_GIST_ID,
      PRICING_GIST_ID,
      MODEL_INFO_GIST_FILENAME,
      PRICING_GIST_FILENAME,
    } = await import("../../src/shared/remote-sources.ts");
    const infoGistId = String(process.env.MODEL_INFO_GIST_ID || MODEL_INFO_GIST_ID).trim();
    const pricingGistId = String(process.env.PRICING_GIST_ID || PRICING_GIST_ID).trim();
    const token = String(process.env.GIST_TOKEN || process.env.GH_TOKEN || "").trim();

    const infoBase = await loadBaselineFromGist({
      localData: existingModelInfo,
      gistId: infoGistId,
      filename: MODEL_INFO_GIST_FILENAME,
      token,
      validate: validateModelInfo,
    });
    existingModelInfo = infoBase.data;
    baselineSources.modelInfo = infoBase.source;
    console.log(
      infoBase.source === "gist"
        ? `  baseline: model-info loaded from gist (${infoGistId})`
        : `  baseline: model-info fell back to local repo (${infoBase.reason})`,
    );

    const pricingBase = await loadBaselineFromGist({
      localData: existingPricing,
      gistId: pricingGistId,
      filename: PRICING_GIST_FILENAME,
      token,
      validate: validatePricing,
    });
    existingPricing = pricingBase.data;
    baselineSources.pricing = pricingBase.source;
    console.log(
      pricingBase.source === "gist"
        ? `  baseline: pricing loaded from gist (${pricingGistId})`
        : `  baseline: pricing fell back to local repo (${pricingBase.reason})`,
    );
  }

  // --- model-info collection ---
  let infoScrapes = [];
  const fetchErrors = [];
  if (!args.fromFile) {
    infoScrapes.push(...await collectModelInfoVendors(infoVendors, existingModelInfo, fetcher, agent, warnInfo, evidence, now, fetchErrors, args.fromFile));
    const aggregates = await fetchAggregateSources({
      fetchText: fetcher,
      existing: existingModelInfo,
      warn: warnInfo,
      only: args.only,
    });
    infoScrapes.push(...aggregates.vendorScrapes);
    infoWarnings.push(...aggregates.warnings);
    for (const line of aggregates.info) console.log(`  info: ${line}`);

    // Community radar (Tier 3): adoptable corroboration fills remaining gaps.
    const { collectCommunityClaims } = await import("./community-sources.mjs");
    const adopted = await collectCommunityClaims({ fetchText: fetcher, warn: warnInfo, evidence });
    if (adopted.length > 0) {
      console.log(`  community radar: ${adopted.length} model(s) corroborated`);
    }
  }

  if (args.modelId) {
    infoScrapes = targetModel(infoScrapes, args.modelId);
  }
  const infoMerged = mergeModelInfo(existingModelInfo, infoScrapes);
  infoWarnings.push(...infoMerged.warnings);

  // --- pricing collection (parsers live in pricing-refresh) ---
  let pricingScrapes = [];
  const pricingFetcher = args.pricingFixtures
    ? fixtureFetcher(args.pricingFixtures)
    : fetcher;
  for (const [vendor, url] of Object.entries(pricingVendors)) {
    let content;
    try {
      content = await pricingFetcher(url);
    } catch (error) {
      warnPricing(`pricing ${vendor}: fetch failed (${error.message})`);
      continue;
    }
    const parser = await import(`../pricing-refresh/parsers/${vendor}.mjs`).catch(() => null);
    if (!parser?.parse) continue;
    try {
      const models = await parser.parse(content);
      const baseline = Object.keys(existingPricing.catalogs?.[vendor]?.models ?? {});
      pricingScrapes.push({ vendor, models, baselineIds: baseline, activeBaselineIds: baseline, sourceText: content });
    } catch (error) {
      warnPricing(`pricing ${vendor}: parse failed (${error.message})`);
      fetchErrors.push(`pricing ${vendor}: parse failed (${error.message})`);
    }
  }
  if (args.modelId) {
    pricingScrapes = targetModel(pricingScrapes, args.modelId);
  }
  const pricingMerged = mergePricing(existingPricing, pricingScrapes);
  pricingWarnings.push(...(pricingMerged.warnings ?? []));

  // --- anomaly arbitration (spec decision #5) ---
  // The deterministic thresholds (batch <=3, flood >5, price delta >50%) are
  // triggers only: when one fires, the agent judges real-world change vs
  // extraction error. Approved anomalies are removed from the alert path;
  // suspicious/unavailable ones keep the hard warnings (fail-safe).
  const pageContexts = [
    ...buildPageContexts(infoScrapes, infoVendors),
    ...buildPageContexts(pricingScrapes, pricingVendors),
  ];
  const batchTriggers =
    infoMerged.added.length > 3 ||
    pricingMerged.added.length > 3 ||
    [...infoWarnings, ...pricingWarnings].some((w) => /flood risk/.test(w));
  let visibleInfoWarnings = infoWarnings;
  let visiblePricingWarnings = pricingWarnings;
  let arbitratedInfoIds = new Set();
  let arbitratedPricingKeys = new Set();
  let arbitratedApprovedVendors = [];
  let arbitratedDeltaAnomalies = pricingMerged.priceDeltaAnomalies ?? [];
  let arbitration = null;
  if (batchTriggers || arbitratedDeltaAnomalies.length > 0) {
    const batchGroups = [];
    if (batchTriggers) {
      const existingModelInfoIds = new Set(Object.keys(existingModelInfo.models ?? {}));
      for (const scrape of infoScrapes) {
        // Only treat ids absent from the entire model-info catalog as new;
        // checking only VENDOR_PREFIXES misclassified existing non-prefix
        // models (e.g. genie-4, lyria-*, chat-latest) as batch additions.
        const newIds = Object.keys(scrape.models ?? {}).filter((id) => !existingModelInfoIds.has(id));
        if (newIds.length > 0) batchGroups.push({ vendor: scrape.vendor, modelIds: newIds.sort() });
      }
      for (const id of pricingMerged.added) {
        const vendor = String(id).split("/")[0];
        if (!batchGroups.some((g) => g.vendor === vendor && g.domain === "pricing")) {
          const vendorIds = pricingMerged.added.filter((key) => key.startsWith(`${vendor}/`));
          batchGroups.push({ vendor, modelIds: vendorIds, domain: "pricing" });
        }
      }
    }
    if (agent && (batchGroups.length > 0 || arbitratedDeltaAnomalies.length > 0)) {
      const arbitratedBatch = [];
      for (const group of batchGroups) {
        const verdict = await arbitrateBatchAddition({
          vendor: group.vendor,
          modelIds: group.modelIds,
          pageContexts,
          agent,
        });
        arbitratedBatch.push({ ...group, ...verdict });
      }
      const deltaGroups = arbitratedDeltaAnomalies.length > 0
        ? (await arbitratePriceDeltas({
            anomalies: arbitratedDeltaAnomalies,
            pageContexts,
            agent,
          })).groups
        : [];
      const arbitrationRecordData = arbitrationRecord({ batch: arbitratedBatch, deltas: deltaGroups, pageContexts });
      arbitration = arbitrationRecordData;
      const approvedModelInfoIds = new Set(
        arbitratedBatch.filter((g) => g.decision === "approved" && !g.domain).flatMap((g) => g.confirmed ?? []),
      );
      const approvedPricingKeys = new Set(
        arbitratedBatch.filter((g) => g.decision === "approved" && g.domain === "pricing").flatMap((g) => g.confirmed ?? []),
      );
      for (const key of approvedDeltaKeys(arbitrationRecordData)) approvedPricingKeys.add(key);
      visibleInfoWarnings = removeApprovedWarnings(infoWarnings, arbitration);
      visiblePricingWarnings = removeApprovedWarnings(pricingWarnings, arbitration);
      arbitratedInfoIds = approvedModelInfoIds;
      arbitratedPricingKeys = approvedPricingKeys;
      arbitratedApprovedVendors = arbitratedBatch.filter((g) => g.decision === "approved").map((g) => g.vendor);
      arbitratedDeltaAnomalies = filterPriceDeltaAnomalies(arbitratedDeltaAnomalies, arbitration);
      console.log(`  arbitration: ${arbitratedBatch.length} batch group(s), ${deltaGroups.length} delta group(s)`);
      for (const g of arbitratedBatch) {
        console.log(`    batch ${g.vendor}${g.domain ? ` (${g.domain})` : ""}: ${g.decision}${g.reason ? ` — ${String(g.reason).replace(/\s+/g, " ").slice(0, 140)}` : ""}`);
      }
      for (const g of deltaGroups) {
        console.log(`    delta ${g.vendor}: ${g.decision}${g.reason ? ` — ${String(g.reason).replace(/\s+/g, " ").slice(0, 140)}` : ""}`);
      }
    } else if (!agent) {
      console.log("  arbitration: triggers present but no agent configured; deterministic rules apply as-is");
    }
  }
  const uniqueInfoWarnings = [...new Set(visibleInfoWarnings)];
  const uniquePricingWarnings = [...new Set(visiblePricingWarnings)];
  const combinedWarnings = [...new Set([...uniqueInfoWarnings, ...uniquePricingWarnings])];
  // Catalog drift: models present in one file but absent in the other (the 97/63
  // gap from the handoff). Reported per run so drift shrinks as fills land.
  const infoIds = new Set(Object.keys(infoMerged.data.models ?? {}));
  const pricingIds = new Set();
  for (const catalog of Object.values(pricingMerged.data.catalogs ?? {})) {
    for (const id of Object.keys(catalog.models ?? {})) {
      pricingIds.add(id.replace(/^[^/]+\//, ""));
    }
  }
  const missingPricing = [...infoIds].filter((id) => !pricingIds.has(id));
  const missingInfo = [...pricingIds].filter((id) => !infoIds.has(id));
  if (missingPricing.length > 0 || missingInfo.length > 0) {
    console.log(`  drift: ${missingPricing.length} model(s) lack pricing, ${missingInfo.length} lack model-info`);
  }

  const changed =
    infoMerged.added.length > 0 || infoMerged.modified.length > 0 ||
    pricingMerged.added.length > 0 || pricingMerged.modified.length > 0;

  console.log("catalog refresh report");
  console.log(`  vendors requested: ${args.only.length > 0 ? args.only.join(", ") : "all"}`);
  console.log(`  model-info: added ${infoMerged.added.length}, modified ${infoMerged.modified.length}`);
  console.log(`  pricing: added ${pricingMerged.added.length}, modified ${pricingMerged.modified.length}`);
  for (const warning of combinedWarnings) console.log(`  warning: ${warning}`);

  const infoAssessment = evaluateModelInfoRisk({
    warnings: uniqueInfoWarnings,
    fetchErrors,
    added: infoMerged.added,
    modified: infoMerged.modified,
    approvedAdditions: {
      approvedVendors: arbitratedApprovedVendors,
      approvedIds: [...arbitratedInfoIds],
    },
  });
  const pricingAssessment = evaluatePricingRisk({
    warnings: uniquePricingWarnings,
    fetchErrors,
    added: pricingMerged.added,
    modified: pricingMerged.modified,
    priceDeltaAnomalies: arbitratedDeltaAnomalies,
    approvedAdditions: {
      approvedVendors: arbitratedApprovedVendors,
      approvedIds: pricingMerged.added.filter((key) => arbitratedPricingKeys.has(key)),
      approvedDeltaKeys: [...arbitratedPricingKeys],
    },
  });
  const combinedReasons = [
    ...infoAssessment.reasons.map((r) => `[model-info] ${r}`),
    ...pricingAssessment.reasons.map((r) => `[pricing] ${r}`),
  ];
  console.log(`  model-info gatekeeper: ${infoAssessment.riskLevel.toUpperCase()}`);
  console.log(`  pricing gatekeeper: ${pricingAssessment.riskLevel.toUpperCase()}`);

  const writeAlertFile = () => {
    if (!args.proposalDir) return;
    const worst = ["green", "yellow", "red"].reduce((a, b) =>
      ["green", "yellow", "red"].indexOf(b) > ["green", "yellow", "red"].indexOf(a) &&
      (infoAssessment.riskLevel === b || pricingAssessment.riskLevel === b) ? b : a,
      "green");
    const alertData = {
      date: new Date().toISOString().slice(0, 10),
      runId: process.env.GITHUB_RUN_ID ?? null,
      vendorsRequested: args.only.length > 0 ? args.only : Object.keys(infoVendors),
      riskLevel: worst,
      isSafeForAutoMerge: worst === "green",
      hasErrors: worst !== "green",
      heldForReview: worst !== "green",
      publishMode: args.publishGist ? "gist" : "local",
      baselineSources,
      fetchErrors,
      warnings: combinedWarnings,
      priceDeltaAnomalies: arbitratedDeltaAnomalies,
      arbitration,
      added: [...infoMerged.added, ...pricingMerged.added],
      modified: [...infoMerged.modified, ...pricingMerged.modified],
      addedByDomain: {
        modelInfo: infoMerged.added,
        pricing: pricingMerged.added,
      },
      modifiedByDomain: {
        modelInfo: infoMerged.modified,
        pricing: pricingMerged.modified,
      },
      keptRetired: [...infoMerged.keptRetired, ...pricingMerged.keptRetired],
      reasons: combinedReasons,
      drift: {
        missingPricing,
        missingInfo,
      },
      conflictSummary: worst === "green" ? "" : buildConflictSummary({
        warnings: combinedWarnings,
        fetchErrors,
        reasons: combinedReasons,
        added: [...infoMerged.added, ...pricingMerged.added],
        modified: [...infoMerged.modified, ...pricingMerged.modified],
      }),
    };
    fs.mkdirSync(args.proposalDir, { recursive: true });
    fs.writeFileSync(path.join(args.proposalDir, "catalog-alerts.json"), JSON.stringify(alertData, null, 2), "utf8");
  };

  if (args.dryRun) {
    console.log("dry run: not writing any file");
    return;
  }
  writeAlertFile();
  if (!changed) {
    console.log("no changes; nothing to do");
    return;
  }

  let infoData = null;
  let pricingData = null;
  try {
    infoData = validateModelInfo(infoMerged.data);
    pricingData = validatePricing(pricingMerged.data);
  } catch (error) {
    // Invalid data (e.g. an agent-extracted field failing zod) is held for
    // human review — never crash the run, never publish invalid payloads.
    warnInfo(`validation failed (${error.message}); holding all changes for review`);
    if (args.proposalDir) {
      fs.writeFileSync(path.join(args.proposalDir, "model-info-proposal.json"), JSON.stringify(infoMerged.data, null, 2), "utf8");
      fs.writeFileSync(path.join(args.proposalDir, "pricing-proposal.json"), JSON.stringify(pricingMerged.data, null, 2), "utf8");
    }
    console.log(`held for review: validation failed (alert issue created by notify-alerts.mjs)`);
    return;
  }

  if (args.publishGist) {
    const { updateGistFile } = await import("../gist-client.mjs");
    const { MODEL_INFO_GIST_ID, PRICING_GIST_ID, MODEL_INFO_GIST_FILENAME, PRICING_GIST_FILENAME, isPlaceholderGistValue } = await import("../../src/shared/remote-sources.ts");
    const gistId = String(process.env.MODEL_INFO_GIST_ID || MODEL_INFO_GIST_ID).trim();
    const pricingGistId = String(process.env.PRICING_GIST_ID || PRICING_GIST_ID).trim();
    const token = String(process.env.GIST_TOKEN || process.env.GH_TOKEN || "").trim();
    if (!token || isPlaceholderGistId(gistId) || isPlaceholderGistId(pricingGistId)) {
      throw new Error("GIST_TOKEN and both Gist IDs are required when --publish-gist is enabled.");
    }
    const publishOne = async (gistIdValue, filename, content) => {
      const result = await updateGistFile({ gistId: gistIdValue, filename, token, content });
      return `published ${filename} to Gist ${result.id}`;
    };
    const canPublish = (a) => a.isSafeForAutoMerge || args.forcePublish;
    const held = [];
    if (canPublish(infoAssessment)) {
      console.log(await publishOne(gistId, MODEL_INFO_GIST_FILENAME, formatModelInfo(infoData)));
    } else {
      held.push("model-info");
      if (args.proposalDir) {
        fs.writeFileSync(path.join(args.proposalDir, "model-info-proposal.json"), formatModelInfo(infoData), "utf8");
      }
      console.log(`model-info publish held for review (risk: ${infoAssessment.riskLevel})`);
    }
    if (canPublish(pricingAssessment)) {
      console.log(await publishOne(pricingGistId, PRICING_GIST_FILENAME, formatPricing(pricingData)));
    } else {
      held.push("pricing");
      if (args.proposalDir) {
        fs.writeFileSync(path.join(args.proposalDir, "pricing-proposal.json"), formatPricing(pricingData), "utf8");
      }
      console.log(`pricing publish held for review (risk: ${pricingAssessment.riskLevel})`);
    }
    fs.writeFileSync(evidencePath, JSON.stringify(evidence, null, 2), "utf8");
    // Held publishes alert via the Issue/email channel (notify-alerts.mjs);
    // CI itself stays green — nobody watches the Actions page daily, and a
    // total pipeline failure still exits 1 on its own.
    if (held.length > 0) {
      console.log(`held for review: ${held.join(", ")} (alert issue created by notify-alerts.mjs)`);
    }
    return;
  }

  fs.writeFileSync(modelInfoFile, formatModelInfo(infoData), "utf8");
  execFileSync(process.execPath, [path.join(ROOT, "scripts", "generate-model-info-data.mjs")], { cwd: ROOT, stdio: "inherit" });

  fs.writeFileSync(pricingFile, formatPricing(pricingData), "utf8");
  execFileSync(process.execPath, [path.join(ROOT, "scripts", "generate-pricing-data.mjs")], { cwd: ROOT, stdio: "inherit" });

  fs.writeFileSync(evidencePath, JSON.stringify(evidence, null, 2), "utf8");
  console.log(`wrote data/model-info.json, data/pricing.json, data/catalog-evidence.json`);
}

function isPlaceholderGistId(value) {
  return !value || /^(your_| Placeholder)/i.test(String(value)) || String(value).includes("REPLACE");
}

main().catch((error) => {
  console.error(`catalog refresh failed: ${error.message}`);
  process.exit(1);
});
