// Structured aggregate-registry sources (OpenRouter, LiteLLM) that enrich
// data/model-info.json: they fill missing metadata (contextWindow,
// maxOutputTokens, capabilities) and displayName for models the official
// pages list late or not at all. Prices are deliberately NOT taken from
// these sources (routing markups / currency conversions make them unsafe
// to auto-publish); pricing stays with the official-page refresh.
//
// Every source comes back as vendorScrape entries shaped for mergeModelInfo():
//   { vendor, models: { [canonicalId]: partialModelInfo }, baselineIds }
import { canonicalModelId, vendorKeyForSlug } from "../catalog/aliases.mjs";

const OPENROUTER_MODELS_URL = "https://openrouter.ai/api/v1/models";
const LITELLM_JSON_URL =
  "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";

// LiteLLM hosting providers that merely re-host another vendor's models;
// their ids would duplicate entries under a confusing vendor.
const LITELLM_SKIPPED_PROVIDERS = new Set([
  "azure",
  "bedrock",
  "sagemaker",
  "together",
  "fireworks",
  "deepinfra",
  "novita",
  "groq",
  "perplexity",
  "anyscale",
  "cohere",
  "ollama",
  "vertex_ai-image-models",
  "vertex_ai-language-models",
]);

function validDisplayName(name) {
  if (typeof name !== "string") return null;
  const trimmed = name.replace(/\s+/g, " ").trim();
  if (!trimmed || trimmed.length > 80 || /[\r\n]/.test(trimmed)) return null;
  return trimmed;
}

function bucketVendor(buckets, vendorKey, id, model) {
  if (!id) return;
  if (!buckets.has(vendorKey)) buckets.set(vendorKey, new Map());
  const bucket = buckets.get(vendorKey);
  if (!bucket.has(id)) bucket.set(id, model);
}

// OpenRouter /api/v1/models: { data: [{ id, name, context_length,
// architecture: { input_modalities }, top_provider: { max_completion_tokens },
// supported_parameters: [...] }] }
export function collectOpenRouter(payload, buckets, warn) {
  let skipped = 0;
  for (const entry of payload.data ?? []) {
    const rawId = entry?.id;
    if (typeof rawId !== "string" || !rawId.includes("/")) {
      skipped += 1;
      continue;
    }
    const slug = rawId.split("/")[0];
    const vendorKey = vendorKeyForSlug(slug) ?? slug.toLowerCase();
    const id = canonicalModelId({ vendor: "aggregate", rawId: rawId.split("/").slice(1).join("/") });
    const model = {};
    const displayName = validDisplayName(entry.name);
    if (displayName) model.displayName = displayName;
    if (Number.isFinite(entry.context_length) && entry.context_length >= 1000) {
      model.contextWindow = Math.round(entry.context_length);
    }
    const maxCompletion = entry?.top_provider?.max_completion_tokens;
    if (Number.isFinite(maxCompletion) && maxCompletion > 0) {
      model.maxOutputTokens = Math.round(maxCompletion);
    }
    const modalities = entry?.architecture?.input_modalities ?? [];
    const params = entry?.supported_parameters ?? [];
    const capabilities = {};
    if (modalities.includes("image")) capabilities.vision = true;
    if (params.includes("tools")) capabilities.toolCalling = true;
    if (params.includes("reasoning")) capabilities.thinking = true;
    if (Object.keys(capabilities).length > 0) model.capabilities = capabilities;
    bucketVendor(buckets, vendorKey, id, model);
  }
  if (skipped > 0) warn(`skipped ${skipped} entries without a vendor/model id`);
}

// LiteLLM model_prices_and_context_window.json: flat map of
// "provider.model[-v1:0]" -> { mode, max_input_tokens, max_output_tokens,
// supports_vision, supports_function_calling, supports_reasoning }.
export function collectLiteLLM(payload, buckets, warn) {
  let skipped = 0;
  for (const [key, entry] of Object.entries(payload ?? {})) {
    if (!entry || entry.mode !== "chat") continue;
    const separator = key.includes("/") ? "/" : key.includes(".") ? "." : null;
    if (!separator) {
      skipped += 1;
      continue;
    }
    const provider = key.split(separator)[0];
    if (LITELLM_SKIPPED_PROVIDERS.has(provider) || provider === "custom") continue;
    const vendorKey = vendorKeyForSlug(provider) ?? provider;
    const modelPart = key.split(separator).slice(1).join(separator);
    const id = canonicalModelId({ vendor: "aggregate", rawId: modelPart });
    const model = {};
    if (Number.isFinite(entry.max_input_tokens) && entry.max_input_tokens >= 1000) {
      model.contextWindow = Math.round(entry.max_input_tokens);
    }
    if (Number.isFinite(entry.max_output_tokens) && entry.max_output_tokens > 0) {
      model.maxOutputTokens = Math.round(entry.max_output_tokens);
    }
    const capabilities = {};
    if (entry.supports_vision) capabilities.vision = true;
    if (entry.supports_function_calling || entry.supports_tool_choice) capabilities.toolCalling = true;
    if (entry.supports_reasoning) capabilities.thinking = true;
    if (Object.keys(capabilities).length > 0) model.capabilities = capabilities;
    bucketVendor(buckets, vendorKey, id, model);
  }
  if (skipped > 0) warn(`skipped ${skipped} entries without a provider separator`);
}

/**
 * Fetches the aggregate registries and maps them onto vendorScrape entries.
 * Phase 1 policy: only models already present in the baseline are enriched
 * (aggregates fill gaps the official pages leave; new models still come
 * from official pages). Never throws on a source failure: a registry being
 * down must not block the official-page refresh (it degrades to a warning).
 *
 * @param {{ fetchText: (url: string) => Promise<string>, existing: object, warn: (msg: string) => void }} deps
 * @returns {Promise<{ vendorScrapes: Array<{ vendor: string, models: object, baselineIds: string[] }>, warnings: string[] }>}
 */
export async function fetchAggregateSources({ fetchText, existing, warn, only = null }) {
  const warnings = [];
  const info = [];
  const note = (source, message) => warnings.push(`${source}: ${message}`);
  const infoNote = (source, message) => info.push(`${source}: ${message}`);
  const buckets = new Map(); // vendorKey -> Map(canonicalId -> partial model info)

  try {
    collectOpenRouter(JSON.parse(await fetchText(OPENROUTER_MODELS_URL)), buckets, (m) => infoNote("openrouter", m));
  } catch (error) {
    note("openrouter", `fetch failed (${error.message}); continuing without it`);
  }

  try {
    collectLiteLLM(JSON.parse(await fetchText(LITELLM_JSON_URL)), buckets, (m) => infoNote("litellm", m));
  } catch (error) {
    note("litellm", `fetch failed (${error.message}); continuing without it`);
  }

  const vendorScrapes = [];
  const knownIds = new Set(Object.keys(existing.models ?? {}));
  for (const [vendorKey, models] of buckets) {
    if (only && !only.includes(vendorKey)) continue;
    const enriched = {};
    for (const [id, model] of models) {
      if (knownIds.has(id)) enriched[id] = model;
    }
    if (Object.keys(enriched).length === 0) continue;
    vendorScrapes.push({
      vendor: vendorKey,
      models: enriched,
      // Aggregates are enrichment-only: no baseline, so the circuit breaker
      // never fires on registry data (a thin registry bucket is normal).
      baselineIds: [],
    });
  }

  return { vendorScrapes, warnings, info };
}
