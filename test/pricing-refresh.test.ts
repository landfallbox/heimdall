import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  checkPriceDeltas,
  entriesEqual,
  evaluatePricingRisk,
  extractPrices,
  isValidModelId,
  mergePricing,
  validatePriceSanity,
} from "../scripts/pricing-refresh/lib.mjs";

type ScrapedEntry = {
  currency: string;
  inputPerMillion: number;
  cachedInputPerMillion?: number | null;
  outputPerMillion: number;
  [key: string]: unknown;
};
type ScrapedModels = Record<string, ScrapedEntry>;

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const fixtureDir = join(root, "test", "fixtures", "pricing");
const cliPath = join(root, "scripts", "pricing-refresh", "refresh-pricing.mjs");
const catalog = JSON.parse(readFileSync(join(root, "data", "pricing.json"), "utf8"));

const tempDir = mkdtempSync(join(tmpdir(), "heimdall-pricing-refresh-test-"));

// Vendors with a real page fixture: every catalog model must be scraped with
// an identical entry, and no bogus model may be added.
const REAL_FIXTURE_VENDORS = ["deepseek", "glm", "kimi", "mimo", "minimax", "stepfun", "qwen", "openai", "google", "anthropic", "sensenova"] as const;

// Models that are intentionally kept in the catalog after being removed from
// the official page (retired, kept by design — see plan §3.2).
const KNOWN_RETIRED = new Set([
  "kimi-k2.5",
  "kimi-k2",
  "mimo-v2.5-pro",
  "mimo-v2.5",
  // glm-4.6v is a vision model listed only in the page's blockquote "更多视觉模型"
  // section, which the parser skips by design.
  "glm-4.6v",
  // claude-3-5-haiku was removed from the official pricing page; the refresh
  // keeps it in the catalog by design (retired-keep warning), so the round-trip skips it.
  "claude-3-5-haiku",
  // The six anthropic dot aliases (claude-opus-4.6 etc.) are kept in the catalog by design; the live page only lists hyphen slugs, so they are skipped here.
  "claude-opus-4.6",
  "claude-opus-4.5",
  "claude-opus-4.1",
  "claude-sonnet-4.6",
  "claude-sonnet-4.5",
  "claude-haiku-4.5",
  // SenseNova 6.8 Flash Lite is a free Preview model not listed on the public
  // pricing page; it is a hand-written catalog entry, so the round-trip skips it.
  "sensenova-6.8-flash-lite",
  // deepseek-v4-flash is a retired legacy name (official page footnote: still
  // accepted, served by DeepSeek-V4.1-Flash-1017 and billed at the Flash
  // price). It is no longer listed in the page's MODEL row, so the hand-written
  // catalog entry is skipped by the round-trip.
  "deepseek-v4-flash",
  // deepseek-v4.1-flash is a hand-written entry (non-official API id kept for
  // upstream gateway compatibility); it is not listed on the official page, so
  // the round-trip skips it.
  "deepseek-v4.1-flash",
  // glm-4.7-flash is a free model (免费 row on the pricing page, which the
  // parser skips by design); it is a hand-written catalog entry, so the
  // round-trip skips it.
  "glm-4.7-flash",
  // Gemma 4 26B is priced on Google's Model Garden (MaaS) page, not the Gemini
  // API pricing page this parser scrapes (its Gemma 4 section is free-tier
  // only). Both the local id and the official MaaS id are hand-written
  // catalog entries carrying the official MaaS price, so the round-trip
  // skips them.
  "gemma4-26b-a4b",
  "gemma-4-26b-a4b-it-maas",
  // gemini-2.5-pro / gemini-2.5-flash were removed from the official Gemini
  // API pricing page (deprecated, requests auto-route to Gemini 3). The
  // refresh keeps them in the catalog by design (retired-keep), so the
  // round-trip skips them.
  "gemini-2.5-pro",
  "gemini-2.5-flash",
  // gemini-4-argon was deprecated off the Gemini API pricing page (requests
  // auto-route to Gemini 4 Carbon); like the 2.5 pair it is kept in the
  // catalog by design, so the round-trip skips it.
  "gemini-4-argon",
  // gpt-6.2-sol / gpt-6.3-astra are hand-written entries researched from the
  // OpenAI pricing docs before the scraped page fixture listed them, so the
  // round-trip skips them.
  "gpt-6.2-sol",
  "gpt-6.3-astra",
  // gemini-flash-lite-latest is a hand-written alias for the currently
  // latest Flash-Lite tier (same price as gemini-3.5-flash-lite); it is not
  // listed on the official page, so the round-trip skips it.
  "gemini-flash-lite-latest",
]);

async function loadParser(vendor: string) {
  const mod = await import(`../scripts/pricing-refresh/parsers/${vendor}.mjs`);
  return mod.parse;
}

for (const vendor of REAL_FIXTURE_VENDORS) {
  const fixture = {
    deepseek: "deepseek.html",
    glm: "glm-pricing.md",
    kimi: "kimi-pricing.html",
    mimo: "mimo-pricing.md",
    minimax: "minimax-pricing.html",
    stepfun: "stepfun-pricing.md",
    qwen: "qwen-pricing.html",
    openai: "openai-pricing.html",
    // The live Google pricing page is the AI Studio markdown shape; the
    // classic-format fixture keeps its own coverage in the google block below.
    google: "google-pricing-studio.md",
    anthropic: "anthropic-pricing.html",
    sensenova: "sensenova-pricing.html",
  }[vendor];
  const parse = await loadParser(vendor);
  const models = (await parse(readFileSync(join(fixtureDir, fixture), "utf8"), vendor === "google" ? { now: new Date(2026, 9, 27) } : undefined)) as ScrapedModels;
  const expected = catalog.catalogs[vendor].models;

  assert.ok(Object.keys(models).length > 0, `${vendor}: parser returned no models`);
  for (const [id, entry] of Object.entries(expected)) {
    if (KNOWN_RETIRED.has(id)) continue; // kept in catalog by design
    assert.ok(models[id], `${vendor}: missing catalog model ${id}`);
    assert.ok(entriesEqual(models[id], entry), `${vendor}/${id} differs from catalog:\nscraped: ${JSON.stringify(models[id])}\ncatalog: ${JSON.stringify(entry)}`);
  }
  // New models found on the page are legitimate additions (they land in the
  // PR for human review); only reject malformed entries.
  const currency = ["kimi", "openai", "google", "anthropic"].includes(vendor) ? "USD" : "CNY";
  for (const [id, entry] of Object.entries(models)) {
    if (expected[id] === undefined) {
      assert.equal(entry.currency, currency, `${vendor}/${id}: unexpected currency`);
      assert.ok(typeof entry.inputPerMillion === "number", `${vendor}/${id}: malformed entry`);
      console.log(`${vendor}: new model on page: ${id}`);
    }
  }
  console.log(`${vendor}: ${Object.keys(models).length} models parsed`);
}

// --- sensenova parser edge cases --------------------------------------------

{
  // Synthetic rows: duplicate ID (first valid row wins), a 5-col row with an
  // empty trailing output cell whose label covers both directions (single-price
  // fallback), a separate-label row with a blank output cell (skipped, not
  // back-filled), and a populated free output value (still rejected).
  const parse = await loadParser("sensenova");
  const html = `<table>
    <tr><td>服务</td><td>计费项</td><td>单价</td><td>计费项</td><td>单价</td></tr>
    <tr><td>SenseNova-Test-A模型调用</td><td>输入tokens</td><td>0.003元/千tokens</td><td>输出tokens</td><td>0.009元/千tokens</td></tr>
    <tr><td>SenseNova-Test-B模型调用</td><td>输入tokens、输出tokens</td><td>0.015元/千tokens</td><td></td><td></td></tr>
    <tr><td>SenseNova-Test-A模型调用</td><td>输入tokens</td><td>0.999元/千tokens</td><td>输出tokens</td><td>0.999元/千tokens</td></tr>
    <tr><td>SenseNova-Test-C模型调用</td><td>输入tokens</td><td>0.001元/千tokens</td><td>输出tokens</td><td>限时免费体验</td></tr>
    <tr><td>SenseNova-Test-D模型调用</td><td>输入tokens</td><td>0.002元/千tokens</td><td>输出tokens</td><td></td></tr>
  </table>`;
  const models = (await parse(html)) as ScrapedModels;
  assert.deepEqual(models["sensenova-test-a"], {
    currency: "CNY",
    inputPerMillion: 3,
    cachedInputPerMillion: null,
    outputPerMillion: 9,
  });
  assert.deepEqual(models["sensenova-test-b"], {
    currency: "CNY",
    inputPerMillion: 15,
    cachedInputPerMillion: null,
    outputPerMillion: 15,
  });
  assert.equal(models["sensenova-test-c"], undefined, "free output value must be rejected");
  assert.equal(
    models["sensenova-test-d"],
    undefined,
    "separate-label row with a blank output cell must not be back-filled with the input price",
  );
  console.log("sensenova parser: duplicate + shared-price fallback handling works");
}

// --- merge semantics -------------------------------------------------------

function baseData(): {
  schemaVersion: number;
  updatedAt: string;
  catalogs: Record<string, { sourceUrl: string; updatedAt: string; models: Record<string, ScrapedEntry> }>;
} {
  return {
    schemaVersion: 1,
    updatedAt: "2026-01-01",
    catalogs: {
      test: {
        sourceUrl: "https://example.com",
        updatedAt: "2026-01-01",
        models: {
          "model-a": { currency: "USD", inputPerMillion: 1, cachedInputPerMillion: null, outputPerMillion: 2 },
          "model-b": { currency: "USD", inputPerMillion: 3, cachedInputPerMillion: null, outputPerMillion: 4 },
        },
      },
    },
  };
}

{
  // Modify one, keep one, add one, keep a retired model with a warning.
  const result = mergePricing(baseData(), [
    {
      vendor: "test",
      baselineIds: ["model-a", "model-b"],
      models: {
        "model-b": { currency: "USD", inputPerMillion: 3.5, cachedInputPerMillion: null, outputPerMillion: 4 },
        "model-c": { currency: "USD", inputPerMillion: 5, cachedInputPerMillion: null, outputPerMillion: 6 },
      },
    },
  ]);
  assert.deepEqual(result.added, ["test/model-c"]);
  assert.deepEqual(result.modified, ["test/model-b"]);
  assert.deepEqual(result.keptRetired, ["test/model-a"]);
  assert.deepEqual(result.acceptedVendors, ["test"]);
  assert.ok(result.warnings.some((w) => w.includes("keeping retired models: model-a")));
  assert.equal(result.data.catalogs.test.models["model-a"].outputPerMillion, 2, "retired model must be kept");
  assert.equal(result.data.catalogs.test.models["model-b"].inputPerMillion, 3.5);
  assert.equal(result.data.catalogs.test.models["model-c"].outputPerMillion, 6);
}

{
  // Circuit breaker: empty parse skips the vendor entirely.
  const result = mergePricing(baseData(), [{ vendor: "test", baselineIds: ["model-a", "model-b"], models: {} }]);
  assert.deepEqual(result.added, []);
  assert.deepEqual(result.modified, []);
  assert.deepEqual(result.acceptedVendors, []);
  assert.ok(result.warnings.some((w) => w.includes("no models parsed")));
  assert.equal(result.data.catalogs.test.models["model-a"].outputPerMillion, 2);
}

{
  // Circuit breaker: model count dropped by more than half skips the vendor.
  const bigBaseline = ["model-a", "model-b", "model-c", "model-d", "model-e", "model-f"];
  const data = baseData();
  for (const id of bigBaseline.slice(2)) {
    data.catalogs.test.models[id] = { currency: "USD", inputPerMillion: 1, cachedInputPerMillion: null, outputPerMillion: 1 };
  }
  const result = mergePricing(data, [
    { vendor: "test", baselineIds: bigBaseline, models: { "model-a": { currency: "USD", inputPerMillion: 9, cachedInputPerMillion: null, outputPerMillion: 9 } } },
  ]);
  assert.deepEqual(result.modified, []);
  assert.deepEqual(result.acceptedVendors, []);
  assert.ok(result.warnings.some((w) => w.includes("model count dropped")));
  assert.equal(result.data.catalogs.test.models["model-a"].inputPerMillion, 1, "catalog must be untouched");
}

{
  // Retired models in total baseline must not falsely trip the active-model circuit breaker.
  const data = baseData();
  for (const id of ["ret-1", "ret-2", "ret-3", "ret-4"]) {
    data.catalogs.test.models[id] = { currency: "USD", inputPerMillion: 1, cachedInputPerMillion: null, outputPerMillion: 1 };
  }
  const fullBaseline = ["model-a", "model-b", "ret-1", "ret-2", "ret-3", "ret-4"];
  const activeOnly = ["model-a", "model-b"];
  const result = mergePricing(data, [
    {
      vendor: "test",
      baselineIds: fullBaseline,
      activeBaselineIds: activeOnly,
      models: {
        "model-b": { currency: "USD", inputPerMillion: 3.2, cachedInputPerMillion: null, outputPerMillion: 4 },
      },
    },
  ]);
  assert.deepEqual(result.acceptedVendors, ["test"]);
  assert.deepEqual(result.modified, ["test/model-b"]);
  assert.ok(result.keptRetired.includes("test/ret-1"));
}

{
  // Kimi parser: parses both linked K3 rows and plain-string K2 rows.
  const parseKimi = await loadParser("kimi");
  const rscPayload =
    'rows:[[_jsx(_components.a,{href:`/guide/k3`,children:`kimi-k3-link`}),`$2.00 / MTok`,`$10.00 / MTok`,`$0.20 / MTok`,`$2.00 / MTok`]]' +
    'rows:[[`kimi-k2-plain`,`$0.95 / MTok`,`$4.00 / MTok`,`$0.19 / MTok`]]';
  const parsed = (await parseKimi(rscPayload)) as ScrapedModels;
  assert.deepEqual(parsed["kimi-k3-link"], { currency: "USD", inputPerMillion: 2, outputPerMillion: 10, cachedInputPerMillion: 0.2 });
  assert.deepEqual(parsed["kimi-k2-plain"], { currency: "USD", inputPerMillion: 0.95, outputPerMillion: 4, cachedInputPerMillion: 0.19 });
}

// --- Guardrail Tests: Model ID & Noise Word Filtering ----------------------
{
  assert.equal(isValidModelId("gpt-4o"), true);
  assert.equal(isValidModelId("claude-3-5-sonnet"), true);
  assert.equal(isValidModelId("MiniMax-M3.1-Flash"), true);
  // Noise words
  assert.equal(isValidModelId("pricing"), false);
  assert.equal(isValidModelId("Pricing"), false);
  assert.equal(isValidModelId("overview"), false);
  assert.equal(isValidModelId("documentation"), false);
  assert.equal(isValidModelId("learn-more"), false);
  assert.equal(isValidModelId("contact-us"), false);
  assert.equal(isValidModelId("tokens"), false);
  assert.equal(isValidModelId("input"), false);
  assert.equal(isValidModelId("output"), false);
  assert.equal(isValidModelId("tier"), false);
  assert.equal(isValidModelId("model"), false);
  // Syntax violations
  assert.equal(isValidModelId("a"), false, "length < 2");
  assert.equal(isValidModelId("x".repeat(65)), false, "length > 64");
  assert.equal(isValidModelId("invalid model name"), false, "contains space");
  assert.equal(isValidModelId("invalid\nmodel"), false, "contains newline");
  assert.equal(isValidModelId("模型-gpt"), false, "contains chinese");
  assert.equal(isValidModelId("gpt-4o<br>"), false, "contains html");
  assert.equal(isValidModelId("## gpt-4o"), false, "contains markdown");

  // Rejection during mergePricing
  const mergeResult = mergePricing(baseData(), [
    {
      vendor: "test",
      baselineIds: ["model-a", "model-b"],
      models: {
        "pricing": { currency: "USD", inputPerMillion: 1, cachedInputPerMillion: null, outputPerMillion: 2 },
        "valid-model": { currency: "USD", inputPerMillion: 1, cachedInputPerMillion: null, outputPerMillion: 2 },
      },
    },
  ]);
  assert.ok(mergeResult.added.includes("test/valid-model"));
  assert.ok(!mergeResult.added.includes("test/pricing"));
  assert.ok(mergeResult.warnings.some((w) => w.includes('rejected invalid or noisy model id "pricing"')));
  console.log("model ID & noise word filtering tests passed");
}

// --- Guardrail Tests: Price Sanity Bounds & Whitelist ----------------------
{
  // Reasonable bounds check: 0.001 ~ 200 USD
  assert.equal(validatePriceSanity(1.5, { currency: "USD", modelId: "model-test" }).valid, true);
  assert.equal(validatePriceSanity(0.0005, { currency: "USD", modelId: "model-test" }).valid, false);
  assert.equal(validatePriceSanity(250, { currency: "USD", modelId: "model-test" }).valid, false);

  // Price cannot be 0 for non-whitelisted models
  const zeroCheck = validatePriceSanity(0, { currency: "USD", modelId: "some-model" });
  assert.equal(zeroCheck.valid, false);
  assert.match(zeroCheck.reason ?? "", /cannot be 0 for non-whitelisted/);

  // Whitelisted zero model allowed
  assert.equal(validatePriceSanity(0, { currency: "CNY", modelId: "sensenova-6.8-flash-lite" }).valid, true);

  // Whitelisted frontier expensive models allowed above 200
  assert.equal(validatePriceSanity(600, { currency: "USD", modelId: "o1-pro" }).valid, true);

  // Merge pricing rejects sanity-violating model
  const sanityMerge = mergePricing(baseData(), [
    {
      vendor: "test",
      baselineIds: ["model-a", "model-b"],
      models: {
        "bad-price-zero": { currency: "USD", inputPerMillion: 0, cachedInputPerMillion: null, outputPerMillion: 1 },
        "bad-price-high": { currency: "USD", inputPerMillion: 5000, cachedInputPerMillion: null, outputPerMillion: 1 },
      },
    },
  ]);
  assert.equal(sanityMerge.added.length, 0);
  assert.ok(sanityMerge.warnings.some((w) => w.includes("rejected price sanity violation")));
  console.log("price sanity bounds & whitelist tests passed");
}

// --- Guardrail Tests: Price Delta Guard (>50% mutation) --------------------
{
  // 25% change: 1.0 -> 1.25, not flagged
  const normalDeltas = checkPriceDeltas(
    { currency: "USD", inputPerMillion: 1.0, outputPerMillion: 2.0 },
    { currency: "USD", inputPerMillion: 1.25, outputPerMillion: 2.0 },
    { vendor: "test", id: "model-a" },
  );
  assert.equal(normalDeltas.length, 0);

  // 75% increase: 1.0 -> 1.75, flagged
  const spikeDeltas = checkPriceDeltas(
    { currency: "USD", inputPerMillion: 1.0, outputPerMillion: 2.0 },
    { currency: "USD", inputPerMillion: 1.75, outputPerMillion: 2.0 },
    { vendor: "test", id: "model-a" },
  );
  assert.equal(spikeDeltas.length, 1);
  assert.equal(spikeDeltas[0].path, "inputPerMillion");
  assert.equal(spikeDeltas[0].ratio, 0.75);

  // 60% drop: 2.0 -> 0.8, flagged
  const dropDeltas = checkPriceDeltas(
    { currency: "USD", inputPerMillion: 1.0, outputPerMillion: 2.0 },
    { currency: "USD", inputPerMillion: 1.0, outputPerMillion: 0.8 },
    { vendor: "test", id: "model-a" },
  );
  assert.equal(dropDeltas.length, 1);
  assert.equal(dropDeltas[0].path, "outputPerMillion");

  // Merge pricing registers delta anomaly and warning
  const deltaMerge = mergePricing(baseData(), [
    {
      vendor: "test",
      baselineIds: ["model-a", "model-b"],
      models: {
        "model-a": { currency: "USD", inputPerMillion: 2.5, cachedInputPerMillion: null, outputPerMillion: 2.0 },
      },
    },
  ]);
  assert.equal(deltaMerge.priceDeltaAnomalies.length, 1);
  assert.ok(deltaMerge.warnings.some((w) => w.includes("price delta on inputPerMillion exceeded 50%")));
  console.log("price delta guard tests passed");
}

// --- Guardrail Tests: Flood Protection Circuit Breaker ---------------------
{
  // Adding > 5 new unknown models for a single vendor triggers flood risk warning
  const floodScrape = {
    vendor: "test",
    baselineIds: ["model-a", "model-b"],
    models: {
      "model-a": { currency: "USD", inputPerMillion: 1, cachedInputPerMillion: null, outputPerMillion: 2 },
      "model-new-1": { currency: "USD", inputPerMillion: 1, cachedInputPerMillion: null, outputPerMillion: 2 },
      "model-new-2": { currency: "USD", inputPerMillion: 1, cachedInputPerMillion: null, outputPerMillion: 2 },
      "model-new-3": { currency: "USD", inputPerMillion: 1, cachedInputPerMillion: null, outputPerMillion: 2 },
      "model-new-4": { currency: "USD", inputPerMillion: 1, cachedInputPerMillion: null, outputPerMillion: 2 },
      "model-new-5": { currency: "USD", inputPerMillion: 1, cachedInputPerMillion: null, outputPerMillion: 2 },
      "model-new-6": { currency: "USD", inputPerMillion: 1, cachedInputPerMillion: null, outputPerMillion: 2 },
    },
  };
  const floodResult = mergePricing(baseData(), [floodScrape]);
  assert.ok(floodResult.warnings.some((w) => w.includes("flood risk: abnormally large batch of new models")));
  console.log("flood protection tests passed");
}

// --- Guardrail Tests: Gatekeeper Risk Evaluation ---------------------------
{
  // Green light: clean run, <= 3 added
  const green = evaluatePricingRisk({
    warnings: [],
    fetchErrors: [],
    added: ["test/model-c", "test/model-d"],
    modified: [],
    priceDeltaAnomalies: [],
  });
  assert.equal(green.riskLevel, "green");
  assert.equal(green.isSafeForAutoMerge, true);

  // Green light: informational kept-retired warnings alone do not hold auto-publish
  const greenRetiredOnly = evaluatePricingRisk({
    warnings: ["openai: keeping retired models: gpt-4o, o1"],
    fetchErrors: [],
    added: ["openai/gpt-6.3-astra"],
    modified: ["openai/gpt-5.6-sol"],
    priceDeltaAnomalies: [],
  });
  assert.equal(greenRetiredOnly.riskLevel, "green");
  assert.equal(greenRetiredOnly.isSafeForAutoMerge, true);

  // Green light: information-class warnings (noisy ids, registry noise) alone
  // do not hold auto-publish either.
  const greenInformational = evaluatePricingRisk({
    warnings: [
      "openai: rejected invalid or noisy model id \"gpt-4o@2024\"",
      "litellm: skipped 120 entries without a provider separator",
    ],
    fetchErrors: [],
    added: [],
    modified: [],
    priceDeltaAnomalies: [],
  });
  assert.equal(greenInformational.riskLevel, "green");
  assert.equal(greenInformational.isSafeForAutoMerge, true);

  // Yellow light: warnings present
  const yellowWarn = evaluatePricingRisk({
    warnings: ["some minor warning"],
    fetchErrors: [],
    added: [],
    modified: [],
    priceDeltaAnomalies: [],
  });
  assert.equal(yellowWarn.riskLevel, "yellow");
  assert.equal(yellowWarn.isSafeForAutoMerge, false);

  // Yellow light: price mutation > 50%
  const yellowDelta = evaluatePricingRisk({
    warnings: [],
    fetchErrors: [],
    added: [],
    modified: ["test/model-a"],
    priceDeltaAnomalies: [{ vendor: "test", id: "model-a", path: "inputPerMillion", prevVal: 1, nextVal: 2, ratio: 1.0 }],
  });
  assert.equal(yellowDelta.riskLevel, "yellow");
  assert.equal(yellowDelta.isSafeForAutoMerge, false);

  // Yellow light: added models > 3
  const yellowAdded = evaluatePricingRisk({
    warnings: [],
    fetchErrors: [],
    added: ["a/1", "a/2", "a/3", "a/4"],
    modified: [],
    priceDeltaAnomalies: [],
  });
  assert.equal(yellowAdded.riskLevel, "yellow");
  assert.equal(yellowAdded.isSafeForAutoMerge, false);

  // Red light: fetch error
  const redError = evaluatePricingRisk({
    warnings: [],
    fetchErrors: ["network timeout"],
    added: [],
    modified: [],
    priceDeltaAnomalies: [],
  });
  assert.equal(redError.riskLevel, "red");
  assert.equal(redError.isSafeForAutoMerge, false);

  // Red light: flood risk warning
  const redFlood = evaluatePricingRisk({
    warnings: ["test: flood risk: abnormally large batch"],
    fetchErrors: [],
    added: [],
    modified: [],
    priceDeltaAnomalies: [],
  });
  assert.equal(redFlood.riskLevel, "red");
  assert.equal(redFlood.isSafeForAutoMerge, false);

  // Arbitration (decision #5): an agent-approved release wave neither
  // triggers the flood red light nor the batch-added yellow light.
  const approvedWave = evaluatePricingRisk({
    warnings: ["test: flood risk: abnormally large batch (6 new models; threshold: 5)"],
    fetchErrors: [],
    added: ["test/m-1", "test/m-2", "test/m-3", "test/m-4", "test/m-5", "test/m-6"],
    modified: [],
    priceDeltaAnomalies: [],
    approvedAdditions: {
      approvedVendors: ["test"],
      approvedIds: ["test/m-1", "test/m-2", "test/m-3", "test/m-4", "test/m-5", "test/m-6"],
    },
  });
  assert.equal(approvedWave.riskLevel, "green");
  assert.equal(approvedWave.isSafeForAutoMerge, true);

  // Arbitration fail-safe: without a record the same shape stays red/yellow.
  const unarbitratedWave = evaluatePricingRisk({
    warnings: ["test: flood risk: abnormally large batch (6 new models; threshold: 5)"],
    fetchErrors: [],
    added: ["test/m-1", "test/m-2", "test/m-3", "test/m-4", "test/m-5", "test/m-6"],
    modified: [],
    priceDeltaAnomalies: [],
  });
  assert.equal(unarbitratedWave.riskLevel, "red");

  // Arbitration: only the agent-approved delta is cleared; a second anomaly
  // from another vendor still holds the publish.
  const approvedDelta = evaluatePricingRisk({
    warnings: [
      "test/model-a: price delta on inputPerMillion exceeded 50% (10 -> 1, 90.0%)",
      "other/model-b: price delta on outputPerMillion exceeded 50% (1 -> 9, 800.0%)",
    ],
    fetchErrors: [],
    added: [],
    modified: ["test/model-a", "other/model-b"],
    priceDeltaAnomalies: [
      { vendor: "test", id: "model-a", path: "inputPerMillion", prevVal: 10, nextVal: 1, ratio: 0.9, arbitrationKey: "test/model-a" },
      { vendor: "other", id: "model-b", path: "outputPerMillion", prevVal: 1, nextVal: 9, ratio: 8.0, arbitrationKey: "other/model-b" },
    ],
    approvedAdditions: { approvedDeltaKeys: ["test/model-a"] },
  });
  assert.equal(approvedDelta.riskLevel, "yellow");
  assert.ok(approvedDelta.reasons.some((r) => r.includes("1 field(s)")));
  console.log("gatekeeper risk evaluation tests passed");
}

// --- CLI dry-run (offline, via --from-file and --data-file) ----------------

{
  // A data copy where qwen3.8-max was "changed" must report a modification.
  const dataCopy = join(tempDir, "pricing.json");
  copyFileSync(join(root, "data", "pricing.json"), dataCopy);
  const changed = JSON.parse(readFileSync(dataCopy, "utf8"));
  changed.catalogs.qwen.models["qwen3.8-max"] = {
    ...changed.catalogs.qwen.models["qwen3.8-max"],
    inputPerMillion: 99,
  };
  changed.catalogs.qwen.models["qwen3.8-max"].pricing = {
    ...changed.catalogs.qwen.models["qwen3.8-max"].pricing,
    inputPerMillion: 99,
  };
  for (const tier of changed.catalogs.qwen.models["qwen3.8-max"].tiers ?? []) {
    if (tier.isBase) tier.inputPerMillion = 99;
  }
  writeFileSync(dataCopy, JSON.stringify(changed, null, 2) + "\n");

  const out = execFileSync(
    process.execPath,
    [cliPath, "--only", "qwen", "--from-file", join(fixtureDir, "qwen-pricing.html"), "--data-file", dataCopy, "--dry-run"],
    { cwd: root, encoding: "utf8" },
  );
  assert.ok(out.includes("modified: qwen/qwen3.8-max"), `expected qwen3.8-max in modified list:\n${out}`);
  assert.ok(out.includes("dry-run: would update"), `expected dry-run notice:\n${out}`);
  // dry-run must not touch the data file
  const untouched = JSON.parse(readFileSync(dataCopy, "utf8"));
  assert.equal(untouched.catalogs.qwen.models["qwen3.8-max"].inputPerMillion, 99, "dry-run must not write");
  console.log("cli dry-run: modified detection works");
}

// --- google parser: AI Studio markdown pricing page (current shape) ---
{
  const parse = await loadParser("google");
  const models = (await parse(
    readFileSync(join(fixtureDir, "google-pricing-studio.md"), "utf8"),
    { now: new Date(2026, 9, 27) },
  )) as ScrapedModels;

  // Only sections with the three-row standard table are emitted. The dual
  // price ("$X through <date>. $Y starting <date>") resolves to the value
  // active at `now` (before the switch date the "through" price wins).
  assert.deepEqual(models["gemini-4-carbon"], {
    currency: "USD",
    inputPerMillion: 4,
    cachedInputPerMillion: 0.2,
    outputPerMillion: 20,
  });
  assert.equal(models["gemini-3.8-flash"].inputPerMillion, 0.75);
  assert.equal(models["gemini-3.8-flash"].outputPerMillion, 3.75);
  // Tool / agent addenda and image / TTS / live sections stay out.
  assert.ok(!("pricing-for-tools" in models) && !("notes" in models));
  assert.ok(!("gemini-3.8-flash-tts" in models));
  assert.ok(Object.keys(models).length >= 10, `expected a full pricing catalog, got ${Object.keys(models).length}`);
  console.log(`google studio pricing: ${Object.keys(models).length} models parsed`);

  // The classic `{% id %}` + `{% table %}` noscript shape must keep working.
  const legacy = (await parse(
    readFileSync(join(fixtureDir, "google-pricing.html"), "utf8"),
    { now: new Date(2026, 9, 27) },
  )) as ScrapedModels;
  assert.deepEqual(legacy["gemini-4-carbon"], models["gemini-4-carbon"]);
  assert.ok(Object.keys(legacy).length >= 10);
  console.log(`google classic pricing: ${Object.keys(legacy).length} models parsed`);
}

// --- issue #152 regressions: StepFun 5-column table, OpenAI deprecated object cell, & circuit-breaker message ---
{
  const parseStepfun = await loadParser("stepfun");
  const md = `
| Model ID | 计费时段 | 输入价格（缓存未命中） | 输入价格（缓存命中） | 输出价格 |
| - | - | - | - | - |
| \`step-5\` | 全天 | 7 | 0.70 | 20 |
| \`deepseek-v4.1-flash\` | 低谷时段 | 1.00 | 0.02 | 4.00 |
| \`deepseek-v4.1-flash\` | 高峰时段 | 2.00 | 0.04 | 8.00 |

| Model ID | 输入价格（缓存未命中） | 输入价格（缓存命中） | 输出价格 | 状态 |
| - | - | - | - | - |
| \`stepaudio-3-chat\` | 2.70 | 0.70 | 22.00 | 按量计费 |
`;
  const models = (await parseStepfun(md)) as Record<string, any>;
  assert.deepEqual(models["step-5"], {
    currency: "CNY",
    inputPerMillion: 7,
    cachedInputPerMillion: 0.7,
    outputPerMillion: 20,
  });
  assert.deepEqual(models["deepseek-v4.1-flash"], {
    peak: { currency: "CNY", inputPerMillion: 2, cachedInputPerMillion: 0.04, outputPerMillion: 8 },
    offPeak: { currency: "CNY", inputPerMillion: 1, cachedInputPerMillion: 0.02, outputPerMillion: 4 },
  });
  assert.equal("stepaudio-3-chat" in models, false);

  const parseOpenai = await loadParser("openai");
  const props = JSON.stringify({
    tier: [0, "standard"],
    rows: [1, [
      [1, [[0, "gpt-6.3-astra"], [0, 8], [0, 0.4], [0, 40]]],
      [1, [[0, { label: [0, "gpt-4o"], deprecated: [0, true] }], [0, 2.5], [0, 1.25], [0, 10]]],
    ]],
  }).replace(/"/g, "&quot;");
  const openaiModels = (await parseOpenai(`<astro-island props="${props}"></astro-island>`)) as Record<string, any>;
  assert.deepEqual(Object.keys(openaiModels).sort(), ["gpt-4o", "gpt-6.3-astra"]);
  assert.equal(openaiModels["gpt-4o"].inputPerMillion, 2.5);

  const assessment = evaluatePricingRisk({
    warnings: ["openai: model count dropped from 39 to 18; skipped vendor entirely"],
    fetchErrors: [],
    added: [],
    modified: [],
  });
  assert.equal(assessment.riskLevel, "red");
  assert.ok(assessment.reasons.includes("Circuit breaker triggered (vendor skipped entirely)"));
  assert.ok(!assessment.reasons.some((r) => r.includes("partial merge")));
}

rmSync(tempDir, { recursive: true, force: true });
console.log("pricing-refresh tests passed");
