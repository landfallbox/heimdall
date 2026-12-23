import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readUsageSummary, usageFileForEvent } from "../src/shared/usage-store.ts";
import { normalizeUsageEvent } from "../src/shared/usage.ts";
import { estimateUsageCost, getCatalogPriceView, getPricingCatalogSummary, isPricingCatalogKey, normalizeUsage, resolveModelPricing } from "../src/shared/usage.ts";

const chatUsage = normalizeUsage({
  usage: {
    prompt_tokens: 100,
    completion_tokens: 50,
    total_tokens: 150,
    prompt_tokens_details: { cached_tokens: 25 },
    completion_tokens_details: { reasoning_tokens: 20 },
  },
}, "chat-completions");
assert.deepEqual(chatUsage, {
  inputTokens: 100,
  cachedInputTokens: 25,
  outputTokens: 50,
  reasoningTokens: 20,
  totalTokens: 150,
});

assert.deepEqual(normalizeUsage({
  usage: { input_tokens: 80, output_tokens: 20, total_tokens: 100 },
}, "responses"), {
  inputTokens: 80,
  cachedInputTokens: 0,
  outputTokens: 20,
  reasoningTokens: 0,
  totalTokens: 100,
});
assert.equal(normalizeUsage({}, "chat-completions"), null);

const defaultPricing = resolveModelPricing("gpt-5-mini-2025-08-07", undefined)!;
assert.equal(defaultPricing.source, "openai");
assert.equal(defaultPricing.sourceModel, "gpt-5-mini");
assert.equal(resolveModelPricing("gpt-5-future-variant", undefined), null);
assert.equal(resolveModelPricing("gpt-6-sol", undefined)!.outputPerMillion, 10);
assert.equal(resolveModelPricing("gpt-6-luna", undefined)!.inputPerMillion, 0.1);
assert.equal(resolveModelPricing("gpt-5.2", undefined)!.outputPerMillion, 14);
assert.equal(resolveModelPricing("gpt-5.1", undefined)!.inputPerMillion, 1.25);
assert.equal(resolveModelPricing("gpt-5.4-pro", undefined)!.outputPerMillion, 180);
assert.equal(resolveModelPricing("gpt-5.4", undefined)!.inputPerMillion, 2.5);
assert.equal(resolveModelPricing("gpt-5.6-sol", undefined)!.inputPerMillion, 4);
assert.equal(resolveModelPricing("gpt-5.6-sol", undefined)!.cachedInputPerMillion, 0.4);
assert.equal(resolveModelPricing("gpt-5.6-sol", undefined)!.outputPerMillion, 20);
assert.deepEqual(estimateUsageCost(chatUsage, defaultPricing), {
  amount: 0.000119375,
  currency: "USD",
  pricing: defaultPricing,
});

const customPricing = resolveModelPricing("private-model", {
  mode: "custom",
  currency: "cny",
  inputPerMillion: 1,
  cachedInputPerMillion: 0.1,
  outputPerMillion: 2,
})!;
assert.equal(customPricing.source, "custom");
assert.deepEqual(estimateUsageCost(chatUsage, customPricing), {
  amount: 0.0001775,
  currency: "CNY",
  pricing: customPricing,
});
assert.equal(resolveModelPricing("private-model", undefined), null);

const deepseekPeakPricing = resolveModelPricing("deepseek-flash", { mode: "deepseek" }, new Date("2026-08-16T02:00:00Z"))!;
assert.equal(deepseekPeakPricing.source, "deepseek");
assert.equal(deepseekPeakPricing.sourceModel, "deepseek-flash");
assert.equal(deepseekPeakPricing.card, "peak");
assert.equal(deepseekPeakPricing.inputPerMillion, 0.3);
assert.equal(deepseekPeakPricing.cachedInputPerMillion, 0.006);
assert.equal(deepseekPeakPricing.outputPerMillion, 1.2);
assert.equal(deepseekPeakPricing.currency, "CNY");
assert.deepEqual(estimateUsageCost(chatUsage, deepseekPeakPricing), {
  amount: 0.00008265,
  currency: "CNY",
  pricing: deepseekPeakPricing,
});
// deepseek-v4-flash is a retired legacy name kept in the catalog by design
// (official page footnote: still accepted, served by DeepSeek-V4.1-Flash-1017
// and billed at the Flash price), so it resolves to its own hand-written entry.
const deepseekLegacyPricing = resolveModelPricing("deepseek-v4-flash", { mode: "deepseek" }, new Date("2026-08-16T02:00:00Z"))!;
assert.equal(deepseekLegacyPricing.sourceModel, "deepseek-v4-flash");
assert.equal(deepseekLegacyPricing.card, "peak");
assert.equal(deepseekLegacyPricing.inputPerMillion, 0.3);
assert.equal(deepseekLegacyPricing.cachedInputPerMillion, 0.006);
assert.equal(deepseekLegacyPricing.outputPerMillion, 1.2);
assert.equal(deepseekLegacyPricing.currency, "CNY");

const deepseekOffPeakPricing = resolveModelPricing("deepseek-v4-pro", { mode: "deepseek" }, new Date("2026-08-16T12:00:00Z"))!;
assert.equal(deepseekOffPeakPricing.card, "off-peak");
assert.equal(deepseekOffPeakPricing.inputPerMillion, 0.66);
assert.equal(deepseekOffPeakPricing.cachedInputPerMillion, 0.022);
assert.equal(deepseekOffPeakPricing.outputPerMillion, 1.98);
assert.equal(deepseekOffPeakPricing.currency, "CNY");
assert.deepEqual(estimateUsageCost(chatUsage, deepseekOffPeakPricing), {
  amount: 0.00014905,
  currency: "CNY",
  pricing: deepseekOffPeakPricing,
});

// deepseek-v4.1-flash is a hand-written entry (non-official API id kept for
// upstream gateway compatibility, billed at the Flash price), so it resolves
// to its own catalog entry.
const deepseekV41FlashPricing = resolveModelPricing("deepseek-v4.1-flash", { mode: "deepseek" }, new Date("2026-08-16T02:00:00Z"))!;
assert.equal(deepseekV41FlashPricing.sourceModel, "deepseek-v4.1-flash");
assert.equal(deepseekV41FlashPricing.card, "peak");
assert.equal(deepseekV41FlashPricing.inputPerMillion, 0.3);
assert.equal(deepseekV41FlashPricing.cachedInputPerMillion, 0.006);
assert.equal(deepseekV41FlashPricing.outputPerMillion, 1.2);
assert.equal(deepseekV41FlashPricing.currency, "CNY");

assert.equal(resolveModelPricing("deepseek-v4-future", { mode: "deepseek" }), null);
assert.equal(resolveModelPricing("deepseek-chat", { mode: "deepseek" }), null);
assert.equal(resolveModelPricing("deepseek-reasoner", { mode: "deepseek" }), null);
assert.equal(
  resolveModelPricing("deepseek-flash", { mode: "deepseek" }, new Date("2026-08-16T04:00:00Z"))!.card,
  "off-peak",
);
assert.equal(
  resolveModelPricing("deepseek-flash", { mode: "deepseek" }, new Date("2026-08-16T06:00:00Z"))!.card,
  "peak",
);
assert.equal(
  resolveModelPricing("deepseek-flash", { mode: "deepseek" }, new Date("2026-08-16T10:00:00Z"))!.card,
  "off-peak",
);

const deepseekView = getCatalogPriceView("deepseek", "deepseek-flash")!;
assert.equal(deepseekView.source, "deepseek");
assert.equal(deepseekView.sourceModel, "deepseek-flash");
assert.equal(deepseekView.pricing.inputPerMillion, 0.3);
assert.equal(deepseekView.pricing.cachedInputPerMillion, 0.006);
assert.equal(deepseekView.pricing.outputPerMillion, 1.2);
assert.equal(deepseekView.offPeakPricing!.inputPerMillion, 0.15);
assert.equal(deepseekView.offPeakPricing!.cachedInputPerMillion, 0.003);
assert.equal(deepseekView.offPeakPricing!.outputPerMillion, 0.6);
assert.equal(getCatalogPriceView("deepseek", "deepseek-flash")!.sourceModel, "deepseek-flash");
assert.deepEqual(deepseekView.peakHours, [[1, 4], [6, 10]]);
assert.equal(getCatalogPriceView("deepseek", "not-a-deepseek-model"), null);
assert.equal(getCatalogPriceView("deepseek", "deepseek-chat"), null);
assert.equal(getCatalogPriceView("unknown-catalog", "anything"), null);
const openAIPricingView = getCatalogPriceView("openai", "gpt-5-mini-2025-08-07")!;
assert.equal(openAIPricingView.sourceModel, "gpt-5-mini");
assert.equal(openAIPricingView.pricing.inputPerMillion, 0.25);
assert.equal(openAIPricingView.offPeakPricing, null);
assert.equal(openAIPricingView.peakHours, null);
assert.equal(getCatalogPriceView("deepseek", "deepseek-flash-0731")!.sourceModel, "deepseek-flash");
assert.equal(getCatalogPriceView("deepseek", "deepseek-v4.1-flash-1017")!.sourceModel, "deepseek-v4.1-flash");
assert.equal(getCatalogPriceView("deepseek", "deepseek-v4-pro-0813")!.sourceModel, "deepseek-v4-pro");
// Dot/hyphen fallback: provider gateways rewrite dots to hyphens.
assert.equal(getCatalogPriceView("deepseek", "deepseek-v4-1-flash")!.sourceModel, "deepseek-v4.1-flash");
assert.equal(getCatalogPriceView("deepseek", "deepseek-v4-1-flash-1017")!.sourceModel, "deepseek-v4.1-flash");
// Exact match still wins when both dot and hyphen variants exist in a catalog.
assert.equal(getCatalogPriceView("anthropic", "claude-opus-4-6")!.sourceModel, "claude-opus-4-6");
assert.equal(getCatalogPriceView("anthropic", "claude-opus-4.6")!.sourceModel, "claude-opus-4.6");
// Mixed-case catalog keys (MiniMax) resolve case-insensitively.
assert.equal(getCatalogPriceView("minimax", "MiniMax-M3.1-Flash")!.sourceModel, "MiniMax-M3.1-Flash");
assert.equal(getCatalogPriceView("minimax", "minimax-m3-1-flash")!.sourceModel, "MiniMax-M3.1-Flash");

const anthropicPricing = resolveModelPricing("claude-haiku-4.5", { mode: "anthropic" })!;
assert.equal(anthropicPricing.source, "anthropic");
assert.equal(anthropicPricing.sourceModel, "claude-haiku-4.5");
assert.equal(anthropicPricing.currency, "USD");
assert.equal(anthropicPricing.inputPerMillion, 1);
assert.equal(anthropicPricing.cachedInputPerMillion, 0.1);
assert.equal(anthropicPricing.outputPerMillion, 5);
assert.equal(resolveModelPricing("claude-future-model", { mode: "anthropic" }), null);

const opus55Pricing = resolveModelPricing("claude-opus-5-5", { mode: "anthropic" })!;
assert.equal(opus55Pricing.sourceModel, "claude-opus-5-5");
assert.equal(opus55Pricing.inputPerMillion, 4);
assert.equal(opus55Pricing.cachedInputPerMillion, 0.2);
assert.equal(opus55Pricing.outputPerMillion, 20);
assert.equal(getCatalogPriceView("anthropic", "claude-opus-5-5")!.sourceModel, "claude-opus-5-5");
assert.equal(resolveModelPricing("claude-opus-4-8", { mode: "anthropic" })!.outputPerMillion, 25);
assert.equal(resolveModelPricing("claude-opus-4-7", { mode: "anthropic" })!.inputPerMillion, 5);
assert.equal(resolveModelPricing("claude-opus-4-5", { mode: "anthropic" })!.outputPerMillion, 25);
assert.equal(resolveModelPricing("claude-opus-4-1", { mode: "anthropic" })!.outputPerMillion, 75);
assert.equal(resolveModelPricing("claude-sonnet-5-5", { mode: "anthropic" })!.inputPerMillion, 2);
assert.equal(resolveModelPricing("claude-sonnet-5", { mode: "anthropic" })!.outputPerMillion, 10);
assert.equal(resolveModelPricing("claude-sonnet-4-6", { mode: "anthropic" })!.outputPerMillion, 15);
assert.equal(resolveModelPricing("claude-sonnet-4-5", { mode: "anthropic" })!.outputPerMillion, 15);
assert.equal(resolveModelPricing("claude-haiku-4-5", { mode: "anthropic" })!.inputPerMillion, 1);
assert.equal(resolveModelPricing("claude-fable-5-1", { mode: "anthropic" })!.inputPerMillion, 10);
assert.equal(resolveModelPricing("claude-fable-5-1", { mode: "anthropic" })!.outputPerMillion, 50);

const geminiPricing = resolveModelPricing("gemini-4-argon", { mode: "google" })!;
assert.equal(geminiPricing.source, "google");
assert.equal(geminiPricing.inputPerMillion, 4);
assert.equal(geminiPricing.cachedInputPerMillion, 0.2);
assert.equal(geminiPricing.outputPerMillion, 20);

// Gemma 4 26B: official MaaS price is built in for both the local and the official model id.
const gemmaPricing = resolveModelPricing("gemma4-26b-a4b", { mode: "google" })!;
assert.equal(gemmaPricing.sourceModel, "gemma4-26b-a4b");
assert.equal(gemmaPricing.inputPerMillion, 0.15);
assert.equal(gemmaPricing.cachedInputPerMillion, 0.015);
assert.equal(gemmaPricing.outputPerMillion, 0.6);
assert.equal(getCatalogPriceView("google", "gemma-4-26b-a4b-it-maas")!.sourceModel, "gemma-4-26b-a4b-it-maas");
assert.equal(getCatalogPriceView("openai", "gemma4-26b-a4b"), null);

const kimiPricing = resolveModelPricing("kimi-k3", { mode: "kimi" })!;
assert.equal(kimiPricing.source, "kimi");
assert.equal(kimiPricing.inputPerMillion, 3);
assert.equal(kimiPricing.cachedInputPerMillion, 0.3);
assert.equal(kimiPricing.outputPerMillion, 15);

const glmPricing = resolveModelPricing("glm-5.3", { mode: "glm" })!;
assert.equal(glmPricing.source, "glm");
assert.equal(glmPricing.currency, "CNY");
assert.equal(glmPricing.inputPerMillion, 8);
assert.equal(glmPricing.cachedInputPerMillion, 2);
assert.equal(glmPricing.outputPerMillion, 28);
assert.deepEqual(estimateUsageCost(chatUsage, glmPricing), {
  amount: 0.00205,
  currency: "CNY",
  pricing: glmPricing,
});

// glm-4.7-flash is a free model (the 免费 row is skipped by the pricing
// parser); it resolves to its own hand-written zero-price entry so the GUI
// auto-matches the GLM catalog instead of falling back to openai.
const glmFlashPricing = resolveModelPricing("glm-4.7-flash", { mode: "glm" })!;
assert.equal(glmFlashPricing.source, "glm");
assert.equal(glmFlashPricing.sourceModel, "glm-4.7-flash");
assert.equal(glmFlashPricing.currency, "CNY");
assert.equal(glmFlashPricing.inputPerMillion, 0);
assert.equal(glmFlashPricing.cachedInputPerMillion, 0);
assert.equal(glmFlashPricing.outputPerMillion, 0);

const mimoPricing = resolveModelPricing("mimo-v2.6-pro", { mode: "mimo" })!;
assert.equal(mimoPricing.source, "mimo");
assert.equal(mimoPricing.currency, "CNY");
assert.equal(mimoPricing.inputPerMillion, 3);
assert.equal(mimoPricing.cachedInputPerMillion, 0.025);
assert.equal(mimoPricing.outputPerMillion, 6);
assert.equal(resolveModelPricing("mimo-v2.5-pro", { mode: "mimo" })!.inputPerMillion, 3);

assert.equal(resolveModelPricing("gpt-5-mini", { mode: "unknown-catalog" })!.source, "openai");
assert.equal(isPricingCatalogKey("anthropic"), true);
assert.equal(isPricingCatalogKey("custom"), false);
assert.equal(getPricingCatalogSummary().length, 11);

const tempDirectory = mkdtempSync(join(tmpdir(), "local-router-usage-test-"));
try {
  // Usage files are written by the Rust router; the TS side only normalizes
    // for comparison and reads summaries back.
    await fs.mkdir(join(tempDirectory, "usage"), { recursive: true });
  const records = [
    { time: new Date(2026, 7, 15, 8), vendor: "vendor-a", model: "gpt-5-mini", usage: chatUsage, cost: estimateUsageCost(chatUsage, defaultPricing) },
    { time: new Date(2026, 7, 15, 9), vendor: "vendor-a", model: "unknown", usage: null, cost: null, stream: true },
    { time: new Date(2026, 7, 11, 8), vendor: "vendor-b", model: "private-model", usage: { inputTokens: 200, outputTokens: 100, totalTokens: 300 }, cost: { amount: 0.3, currency: "CNY" } },
    { time: new Date(2026, 7, 2, 8), vendor: "vendor-a", model: "gpt-5-mini", usage: { inputTokens: 300, outputTokens: 100, totalTokens: 400 }, cost: { amount: 0.4, currency: "USD" } },
    { time: new Date(2026, 6, 20, 8), vendor: "vendor-a", model: "gpt-5-mini", usage: { inputTokens: 400, outputTokens: 100, totalTokens: 500 }, cost: { amount: 0.5, currency: "USD" } },
  ];
    for (const [index, record] of records.entries()) {
      const entry = normalizeUsageEvent({ requestId: `request-${index}`, ...record });
      await fs.appendFile(usageFileForEvent(tempDirectory, entry.time), `${JSON.stringify(entry)}\n`, "utf8");
    }
    await fs.appendFile(join(tempDirectory, "usage", "2026-08.jsonl"), "not-json\n", "utf8");

  const summary = await readUsageSummary(tempDirectory, { now: new Date(2026, 7, 15, 12) });
  assert.equal(summary.ignoredLines, 1);
  assert.equal(summary.periods.day.requestCount, 2);
  assert.equal(summary.periods.day.usageKnownCount, 1);
  assert.equal(summary.periods.day.totalTokens, 150);
  assert.equal(summary.periods.day.usageCoverage, 0.5);
  assert.equal(summary.periods.week.requestCount, 3);
  assert.equal(summary.periods.week.totalTokens, 450);
  assert.equal(summary.periods.month.requestCount, 4);
  assert.equal(summary.periods.month.totalTokens, 850);
  assert.equal(summary.daily.length, 30);
  assert.equal(summary.daily.at(-1)!.date, "2026-08-15");
  assert.deepEqual(summary.daily.at(-1)!.models.map(({ name, totalTokens }) => ({ name, totalTokens })), [
    { name: "gpt-5-mini", totalTokens: 150 },
    { name: "unknown", totalTokens: 0 },
  ]);
  assert.deepEqual(summary.periods.month.costs, [
    { currency: "CNY", amount: 0.3 },
    { currency: "USD", amount: 0.400119375 },
  ]);
  assert.equal(summary.vendors[0].name, "vendor-a");
  assert.equal(summary.vendors[0].totalTokens, 550);
  assert.deepEqual(summary.filters.vendors, ["vendor-a", "vendor-b"]);
  assert.deepEqual(summary.filters.models, ["gpt-5-mini", "private-model", "unknown"]);

  const vendorSummary = await readUsageSummary(tempDirectory, {
    now: new Date(2026, 7, 15, 12),
    vendor: "vendor-b",
  });
  assert.equal(vendorSummary.periods.day.requestCount, 0);
  assert.equal(vendorSummary.periods.week.requestCount, 1);
  assert.equal(vendorSummary.periods.month.totalTokens, 300);
  assert.deepEqual(vendorSummary.filters, {
    vendor: "vendor-b",
    model: "",
    vendors: ["vendor-a", "vendor-b"],
    models: ["gpt-5-mini", "private-model", "unknown"],
  });

  const intersectionSummary = await readUsageSummary(tempDirectory, {
    now: new Date(2026, 7, 15, 12),
    vendor: "vendor-a",
    model: "gpt-5-mini",
  });
  assert.equal(intersectionSummary.periods.day.totalTokens, 150);
  assert.equal(intersectionSummary.periods.month.requestCount, 2);
  assert.equal(intersectionSummary.periods.month.totalTokens, 550);
  assert.deepEqual(intersectionSummary.models.map((item) => item.name), ["gpt-5-mini"]);
} finally {
  rmSync(tempDirectory, { recursive: true, force: true });
}

console.log("usage tests passed");