import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  canonicalModelId,
  vendorKeyForSlug,
  baselineIdsFor,
} from "../scripts/catalog/aliases.mjs";
import {
  recordEvidence,
  resolveEvidence,
  lockEvidence,
  readEvidenceStore,
  emptyEvidenceStore,
} from "../scripts/catalog/evidence-store.mjs";
import {
  verifyQuote,
  extractWithAgent,
} from "../scripts/catalog/agent-research.mjs";
import { mockCatalogAgent } from "../scripts/catalog/agent-provider.mjs";
import { evaluateCommunityClaims } from "../scripts/catalog/community-radar.mjs";

// --- alias normalization ---
{
  assert.equal(canonicalModelId({ vendor: "anthropic", rawId: "claude-opus-4-6" }), "claude-opus-4-6");
  assert.equal(canonicalModelId({ vendor: "anthropic", rawId: "claude-opus-4.6" }), "claude-opus-4-6");
  assert.equal(canonicalModelId({ vendor: "anthropic", rawId: "anthropic/claude-opus-4.6:online" }), "claude-opus-4-6");
  assert.equal(canonicalModelId({ vendor: "litellm", rawId: "anthropic.claude-sonnet-4-v1:0" }), "claude-sonnet-4");
  assert.equal(canonicalModelId({ vendor: "openrouter", rawId: "deepseek/deepseek-v4-flash-0731" }), "deepseek-v4-flash");
  assert.equal(canonicalModelId({ vendor: "openai", rawId: "gpt-5.4-nano" }), "gpt-5-4-nano");
  assert.equal(canonicalModelId({ vendor: "anthropic", rawId: "claude-haiku-4-5@20251001" }), "claude-haiku-4-5-20251001");
  assert.equal(vendorKeyForSlug("anthropic"), "anthropic");
  assert.equal(vendorKeyForSlug("z-ai"), null);
  const existing = { models: { "claude-opus-4-6": {}, "gpt-5": {} } };
  assert.deepEqual(baselineIdsFor(existing, "anthropic"), ["claude-opus-4-6"]);
  assert.deepEqual(baselineIdsFor(existing, "google"), []);
}

// --- evidence store: record, resolve, lock ---
{
  const store = emptyEvidenceStore();
  recordEvidence(store, {
    vendor: "anthropic", rawModelId: "claude-opus-4-6", field: "displayName",
    value: "Claude Opus 4.6", source: "openrouter", sourceUrl: "https://openrouter.ai/api/v1/models",
    tier: "structured", fetchedAt: "2026-12-19T00:00:00.000Z", quote: "Claude Opus 4.6",
  });
  recordEvidence(store, {
    vendor: "anthropic", rawModelId: "claude-opus-4.6", field: "displayName",
    value: "Claude Opus 4.6", source: "official:anthropic", sourceUrl: "https://platform.claude.com/docs/en/models/overview",
    tier: "official", fetchedAt: "2026-12-19T01:00:00.000Z", quote: "Claude Opus 4.6",
  });
  // Same spelling from a second source lands on the same canonical entry.
  const anthropicEntry = (store.vendors as Record<string, any>)["anthropic"];
  assert.equal(anthropicEntry["claude-opus-4-6"].displayName.candidates.length, 2);
  const resolved = resolveEvidence(store, { vendor: "anthropic", modelId: "claude-opus-4-6", field: "displayName" });
  assert.equal(resolved.value, "Claude Opus 4.6");
  assert.equal(resolved.strategy, "official");
  // A duplicate claim from the same source refreshes instead of stacking.
  recordEvidence(store, {
    vendor: "anthropic", rawModelId: "claude-opus-4-6", field: "displayName",
    value: "Claude Opus 4.6", source: "official:anthropic", tier: "official",
    fetchedAt: "2026-12-19T02:00:00.000Z",
  });
  assert.equal(anthropicEntry["claude-opus-4-6"].displayName.candidates.length, 2);
  // Locked fields are never re-resolved.
  lockEvidence(store, { vendor: "anthropic", modelId: "claude-opus-4-6", field: "displayName" });
  assert.equal(anthropicEntry["claude-opus-4-6"].displayName.lockedBy, "manual");
  // Corrupt snapshot degrades to an empty store.
  const corrupt = readEvidenceStore("{not json");
  assert.equal(corrupt.schemaVersion, 1);
  assert.deepEqual(corrupt.vendors, {});
}

// --- quote verification ---
{
  const text = "Claude Opus 4.6 — 200K context, 128K output.";
  assert.equal(verifyQuote({ quote: "Claude Opus 4.6", text }).ok, true);
  assert.equal(verifyQuote({ quote: "Claude Opus 4.7", text }).ok, false);
  // K-suffixed renderings count: "200K" verifies 204800.
  assert.equal(
    verifyQuote({ quote: "200K context", text, numericFields: { contextWindow: 204800 } }).ok,
    true,
  );
  assert.equal(
    verifyQuote({ quote: "Claude Opus 4.6 — 200K context", text, numericFields: { contextWindow: 204800 } }).ok,
    true,
  );
  // A number that appears nowhere in the quote is rejected.
  assert.equal(
    verifyQuote({ quote: "Claude Opus 4.6", text, numericFields: { contextWindow: 204800 } }).ok,
    false,
  );
}

// --- agent extraction: verified claims kept, hallucinated claims dropped ---
{
  const text = "# Models\n\nclaude-opus-5-5 — Claude Opus 5.5, 1M context, 131K output.\nclaude-sonnet-5-5 — Claude Sonnet 5.5.\n";
  const agent = mockCatalogAgent(async () => ({
    models: {
      "claude-opus-5-5": {
        displayName: "Claude Opus 5.5",
        contextWindow: 1048576,
        maxOutputTokens: 134144,
        quotes: {
          displayName: "Claude Opus 5.5",
          contextWindow: "1M context",
          maxOutputTokens: "131K output",
        },
      },
      "claude-sonnet-5-5": {
        displayName: "Claude Sonnet 5.5",
        quotes: { displayName: "Claude Sonnet 5.5" },
      },
    },
  }));
  const warnings: string[] = [];
  const extracted = await extractWithAgent({ text, vendor: "anthropic", agent, warn: (m: string) => warnings.push(m) });
  const models = extracted as Record<string, any>;
  assert.deepEqual(Object.keys(models).sort(), ["claude-opus-5-5", "claude-sonnet-5-5"]);
  assert.equal(models["claude-opus-5-5"].displayName, "Claude Opus 5.5");
  assert.equal(models["claude-opus-5-5"].contextWindow, 1048576);
  assert.equal(models["claude-opus-5-5"].maxOutputTokens, 134144);
  assert.equal(models["claude-sonnet-5-5"].displayName, "Claude Sonnet 5.5");
  assert.equal(warnings.length, 0);
}

{
  // A claim whose quote is fabricated is dropped.
  const text = "claude-opus-5-5 — 1M context.\n";
  const agent = mockCatalogAgent(async () => ({
    models: {
      "claude-opus-5-5": {
        displayName: "Claude Opus 5.5",
        contextWindow: 999999,
        quotes: { displayName: "Claude Opus 5.5", contextWindow: "10M context" },
      },
    },
  }));
  const warnings: string[] = [];
  const extracted = await extractWithAgent({ text, vendor: "anthropic", agent, warn: (m: string) => warnings.push(m) });
  assert.deepEqual(Object.keys(extracted), []);
  assert.equal(warnings.length, 3);
  assert.ok(warnings.some((w) => w.includes("contextWindow failed verification")));
}

{
  // Real-world shape (observed from the local Qwen endpoint): snake_case
  // fields with quotes in a top-level object keyed by "models.<id>.<field>".
  const text = "# Models\n\nclaude-sonnet-5-5 — Claude Sonnet 5.5, 1M context.\n";
  const agent = mockCatalogAgent(async () => ({
    models: {
      "claude-sonnet-5-5": {
        display_name: "Claude Sonnet 5.5",
        context_window: 1000000,
      },
    },
    quotes: {
      "models.claude-sonnet-5-5.display_name": "Claude Sonnet 5.5",
      "models.claude-sonnet-5-5.context_window": "1M context",
    },
  }));
  const warnings: string[] = [];
  const extracted = await extractWithAgent({ text, vendor: "anthropic", agent, warn: (m: string) => warnings.push(m) });
  const models = extracted as Record<string, any>;
  assert.deepEqual(Object.keys(models), ["claude-sonnet-5-5"]);
  assert.equal(models["claude-sonnet-5-5"].displayName, "Claude Sonnet 5.5");
  assert.equal(models["claude-sonnet-5-5"].contextWindow, 1000000);
  assert.equal(warnings.length, 0);
}

{
  // A hung agent call times out instead of blocking the pipeline forever.
  const text = "# Models\n\nclaude-opus-5-5 — Claude Opus 5.5.\n";
  const agent = mockCatalogAgent(() => new Promise(() => {}));
  const warnings: string[] = [];
  const extracted = await extractWithAgent({ text, vendor: "anthropic", agent, warn: (m: string) => warnings.push(m), timeoutMs: 500 });
  assert.deepEqual(extracted, {});
  assert.match(warnings[0], /timed out/);
}

{
  // No provider configured: skip without failing.
  const warnings: string[] = [];
  const extracted = await extractWithAgent({
    text: "anything",
    vendor: "anthropic",
    agent: null,
    warn: (m: string) => warnings.push(m),
  });
  assert.deepEqual(extracted, {});
  assert.match(warnings[0], /no provider configured/);
}

// --- community corroboration radar (spec section 6) ---
{
  // Official account statements are accurate by default.
  const official = evaluateCommunityClaims({
    claims: [{ source: "x:@anthropic", value: "claude-opus-6", isOfficialAccount: true }],
  });
  assert.equal(official.verdict, "adopt");
  assert.ok(official.reasons.some((r) => r.includes("official account")));

  // Two independent unlabeled sources agreeing -> adoptable.
  const corroborated = evaluateCommunityClaims({
    claims: [
      { source: "forum-a", value: "claude-opus-6", isRumor: false },
      { source: "forum-b", value: "claude-opus-6", isRumor: false },
    ],
  });
  assert.equal(corroborated.verdict, "adopt");

  // A rumor-labeled source agreeing with an unlabeled one is clickbait echo.
  const echo = evaluateCommunityClaims({
    claims: [
      { source: "rumor-blog", value: "claude-opus-6", isRumor: true },
      { source: "forum-b", value: "claude-opus-6", isRumor: false },
    ],
  });
  assert.equal(echo.verdict, "watchlist");
  assert.ok(echo.reasons.some((r) => r.includes("clickbait echo")));

  // Single uncorroborated source -> watchlist.
  const lone = evaluateCommunityClaims({
    claims: [{ source: "forum-a", value: "claude-opus-6", isRumor: false }],
  });
  assert.equal(lone.verdict, "watchlist");
}

// --- targeted single-model fill (--model-id) ---
{
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const output = execFileSync(
    process.execPath,
    [
      path.join("scripts", "catalog", "refresh-catalog.mjs"),
      "--from-file", path.join("test", "fixtures", "model-info"),
      "--pricing-fixtures", path.join("test", "fixtures", "pricing"),
      "--model-id", "claude-opus-5-5",
      "--dry-run",
    ],
    { cwd: root, encoding: "utf8" },
  );
  assert.match(output, /targeted fill for model: claude-opus-5-5/);
  // Only the owning vendor (anthropic) is processed; openai is skipped.
  assert.match(output, /pricing anthropic: fetch failed/);
  assert.doesNotMatch(output, /pricing openai: fetch failed/);
}
