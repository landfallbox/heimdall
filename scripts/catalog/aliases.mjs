// Identity & alias normalization for the catalog pipeline.
//
// Model ids drift across sources: "claude-opus-4-6" vs "claude-opus-4.6",
// OpenRouter's "anthropic/claude-opus-4.6:online", dated snapshots
// ("deepseek-v4-flash-0731"), LiteLLM's "anthropic.claude-sonnet-4-v1:0".
// Every source is normalized to one canonical id before it reaches the
// evidence store or the merge engine.
import { stripModelSnapshotSuffix } from "../../src/shared/model-id.ts";

// LiteLLM "provider.model" / OpenRouter "vendor/model" -> repo vendor key.
export const VENDOR_KEYS = {
  anthropic: "anthropic",
  openai: "openai",
  google: "google",
  deepseek: "deepseek",
  moonshot: "kimi",
  kimi: "kimi",
  zhipu: "glm",
  glm: "glm",
  alibaba: "qwen",
  qwen: "qwen",
  minimax: "minimax",
  mimo: "mimo",
  stepfun: "stepfun",
  step: "stepfun",
  sensenova: "sensenova",
  mistral: "mistral",
  volcengine: "volcengine",
  ark: "volcengine",
  doubao: "volcengine",
  "meta-llama": "meta",
  xai: "xai",
};

// Ids each vendor is expected to own in data/model-info.json; used for
// circuit-breaker baselines (a scrape that loses most of them is suspicious).
export const VENDOR_PREFIXES = {
  anthropic: ["claude-"],
  openai: ["gpt-", "o1-", "o3-", "o4-", "text-embedding-", "chatgpt-", "codex-", "davinci-", "babbage-"],
  google: ["gemini-", "learnlm-"],
  deepseek: ["deepseek-"],
  kimi: ["kimi-", "moonshot-"],
  glm: ["glm-", "chatglm-"],
  qwen: ["qwen", "qvq"],
  minimax: ["minimax-"],
  mimo: ["mimo-"],
  stepfun: ["step-"],
  sensenova: ["sensenova-", "sensechat-"],
  mistral: ["mistral-", "mixtral-"],
  meta: ["llama-", "muse-"],
  xai: ["grok-"],
  volcengine: ["doubao-", "coze-"],
};

// Explicit alias table: sources that spell the same model differently.
// Keys are canonical ids; values are the spellings other sources use.
const ALIASES = {
  "claude-opus-4-6": ["claude-opus-4.6"],
  "claude-sonnet-4-6": ["claude-sonnet-4.6"],
  "claude-haiku-4-6": ["claude-haiku-4.6"],
};

const ALIAS_INDEX = (() => {
  const index = new Map(); // lowercase alias -> canonical id
  for (const [canonical, spellings] of Object.entries(ALIASES)) {
    for (const spelling of spellings) index.set(spelling.toLowerCase(), canonical);
  }
  return index;
})();

/**
 * Normalizes any source's model id to the canonical repo spelling:
 * routing suffix -> provider/vendor prefix -> LiteLLM version tag ->
 * dated snapshot suffix -> alias table -> dot/hyphen canonicalization.
 *
 * @param {{ vendor?: string, rawId: string }} input
 * @returns {string | null} canonical id, or null when uninterpretable.
 */
export function canonicalModelId({ vendor, rawId }) {
  let id = String(rawId || "").trim();
  // OpenRouter ids carry a routing suffix ("...:online").
  id = id.split(":")[0];
  // Provider/vendor prefix ("anthropic/claude-...", "anthropic.claude-..."):
  // only strip when the prefix is a known vendor, so dotted model ids
  // ("claude-opus-4.6") survive intact.
  if (id.includes("/")) {
    const [slug, ...rest] = id.split("/");
    if (vendorKeyForSlug(slug)) id = rest.join("/");
  } else if (id.includes(".")) {
    const [slug, ...rest] = id.split(".");
    if (vendorKeyForSlug(slug)) id = rest.join(".");
  }
  // LiteLLM trailing version tag ("claude-sonnet-4-v1:0" -> "claude-sonnet-4").
  id = id.replace(/-v\d+:0$/i, "").replace(/-v\d+$/i, "");
  // Anthropic API date suffixes ("claude-haiku-4-5@20251001").
  id = id.replace(/@(\d{8})$/, "-$1");
  id = stripModelSnapshotSuffix(id);
  id = id.trim();
  if (!id) return null;
  const aliased = ALIAS_INDEX.get(id.toLowerCase());
  if (aliased) return aliased;
  // Dot/hyphen canonicalization: "claude-opus-4.6" <-> "claude-opus-4-6".
  const dashed = id.toLowerCase().replace(/\./g, "-");
  const aliasedDashed = ALIAS_INDEX.get(dashed);
  if (aliasedDashed) return aliasedDashed;
  // Anthropic docs occasionally present short family slugs (e.g. "opus-5-6",
  // "fable-5-2", "haiku-5-5") without the required "claude-" API prefix.
  if (vendor === "anthropic" && /^(?:fable|opus|sonnet|haiku|mythos)-\d/.test(dashed)) {
    return `claude-${dashed}`;
  }
  return dashed;
}

/** Vendor key for an OpenRouter slug / LiteLLM provider, if we know it. */
export function vendorKeyForSlug(slug) {
  return VENDOR_KEYS[String(slug || "").toLowerCase()] ?? null;
}

/** Baseline ids a vendor is expected to own (circuit-breaker input). */
export function baselineIdsFor(existing, vendorKey) {
  const prefixes = VENDOR_PREFIXES[vendorKey];
  if (!prefixes) return [];
  return Object.keys(existing.models ?? {}).filter((id) =>
    prefixes.some((p) => id.startsWith(p)),
  );
}
