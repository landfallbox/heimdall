// Agent research client: replaces fragile regex parsers with an LLM +
// Search agent that reads scraped pages and extracts structured model info
// with verbatim quotes. The provider is abstracted behind an interface so
// the concrete service (Gemini, OpenRouter-hosted models, DeepSeek, ...)
// can be swapped without touching the pipeline.
//
// Anti-hallucination contract (enforced in code, not by prompt):
//   - every extracted value must carry a `quote` that literally appears in
//     the scraped text (whitespace-normalized substring match);
//   - numeric values must literally appear in their quote;
//   - anything failing verification is dropped with a warning.
import { canonicalModelId } from "./aliases.mjs";

export const REASONING_EFFORT_LEVELS = ["none", "low", "medium", "high", "xhigh", "max"];

// Fields the agent may extract from a vendor page. displayName is the core
// win: mechanical scraping never produced it, the agent reads the page's own
// presentation ("Claude Opus 5.5" next to "claude-opus-5-5") and normalizes.
export const EXTRACTABLE_FIELDS = [
  "displayName",
  "contextWindow",
  "maxOutputTokens",
  "capabilities.toolCalling",
  "capabilities.vision",
  "capabilities.thinking",
  "supportsReasoningEffort",
];
const EXTRACTABLE_TOP_LEVEL_FIELDS = new Set([
  "displayName",
  "contextWindow",
  "maxOutputTokens",
  "capabilities",
  "supportsReasoningEffort",
]);

function normalizeWhitespace(text) {
  return String(text || "").replace(/\s+/g, " ").trim();
}

// Loose markup-stripped normalization so verbatim quotes from rendered markdown
// or HTML tables still match when the raw page wraps terms in `**`, `` ` ``,
// pipes `|`, or inline HTML tags. Numeric checks still run strictly.
function normalizeForMarkupMatch(text) {
  return String(text || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[*`_|]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/** Verifies a quote is real and (for numbers) that the number appears in it,
 * accepting K/M-suffixed renderings ("200K" for 204800, "1M" for 1048576). */
export function verifyQuote({ quote, text, numericFields = {} }) {
  const normalizedText = normalizeWhitespace(text);
  const normalizedQuote = normalizeWhitespace(quote);
  if (!normalizedQuote || !/[\p{L}\p{N}]/u.test(normalizedQuote)) {
    return { ok: false, reason: "quote not found in scraped text" };
  }
  const strictHit = normalizedText.includes(normalizedQuote);
  const looseQuote = strictHit ? "" : normalizeForMarkupMatch(quote);
  const looseHit = Boolean(looseQuote) && normalizeForMarkupMatch(text).includes(looseQuote);
  if (!strictHit && !looseHit) {
    return { ok: false, reason: "quote not found in scraped text" };
  }
  for (const [field, value] of Object.entries(numericFields)) {
    if (!numeric(value)) continue;
    const variants = [
      String(value),
      `${Math.round(value / 1000)}K`,
      `${Math.round(value / 1024)}K`,
      `${Math.round(value / 1000000)}M`,
      `${Math.round(value / 1048576)}M`,
      `${(value / 1048576).toFixed(1).replace(/\.0$/, "")}M`,
    ].map((v) => [v, v.toLowerCase(), v.replace(/\B(?=(\d{3})+(?!\d))/g, ",")]).flat();
    if (!variants.some((v) => normalizedQuote.includes(v))) {
      return { ok: false, reason: `numeric value ${JSON.stringify(value)} for ${field} not found in quote` };
    }
  }
  return { ok: true };
}

function numeric(value) {
  return typeof value === "number" && Number.isFinite(value);
}

// Agents sometimes return arrays or strings where objects belong.
function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toCamelCase(key) {
  // Models often answer in snake_case ("display_name"); accept both.
  return String(key || "").replace(/_([a-z])/g, (_, c) => c.toUpperCase());
}

// Agents sometimes echo the prompt's example shape ("models/<id>"); strip it.
function stripModelsPrefix(id) {
  return String(id || "").replace(/^models\//i, "");
}



/**
 * Runs the research agent for one vendor page. Never throws when the agent
 * is unavailable: the pipeline degrades to official-page scraping only.
 *
 * @param {{
 *   text: string,
 *   vendor: string,
 *   textHash?: string,
 *   agent: import("./agent-provider.mjs").CatalogAgent | null,
 *   warn: (msg: string) => void
 * }} deps
 * @returns {Promise<Record<string, object>>} canonical id -> verified fields.
 */
// Retries transient endpoint failures (e.g. Gemini HTTP 503) with backoff.
async function withRetry(fn, { attempts = 3, baseDelayMs = 1500, onRetry } = {}) {
  let lastError;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      if (i < attempts - 1) {
        if (onRetry) onRetry(error.message, i + 1, attempts - 1);
        const delay = baseDelayMs * (i + 1);
        if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }
  throw lastError;
}

// Runs fn with a total deadline: each attempt is capped so a hung endpoint
// cannot block the pipeline beyond timeoutMs overall.
async function withTimeout(promise, ms, message) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}

export async function extractWithAgent({ text, vendor, agent, warn, timeoutMs = 120000, retryDelayMs = 1500 }) {
  if (!agent) {
    warn("agent: no provider configured; skipping agent extraction");
    return {};
  }
  let raw;
  try {
    raw = await withTimeout(
      withRetry(
        () => agent.extractModelInfo({ text, vendor }),
        {
          attempts: 3,
          baseDelayMs: retryDelayMs,
          onRetry: (message, attempt, maxRetries) => warn(`agent: ${message}; retrying (${attempt}/${maxRetries})`),
        },
      ),
      timeoutMs,
      `agent extraction timed out after ${Math.round(timeoutMs / 1000)}s`,
    );
  } catch (error) {
    warn(`agent: extraction failed (${error.message}); falling back to scraping`);
    return {};
  }
  const verified = {};
  const topQuotes = raw?.quotes ?? {};
  for (const [rawId, fields] of Object.entries(raw?.models ?? {})) {
    const id = canonicalModelId({ vendor, rawId: stripModelsPrefix(rawId) });
    if (!id || !fields || typeof fields !== "object") continue;
    const cleaned = {};
    for (const [key, value] of Object.entries(fields)) {
      const field = toCamelCase(key);
      if (field === "quotes") continue;
      if (!EXTRACTABLE_TOP_LEVEL_FIELDS.has(field)) continue;
      const bareRawId = stripModelsPrefix(rawId);
      const quotePath = `models.${bareRawId}.${key}`;
      const quote = topQuotes[quotePath] ?? topQuotes[`models.${id}.${field}`] ?? fields.quotes?.[key] ?? fields.quotes?.[field];
      if (field === "capabilities" && isPlainObject(value) && !quote) {
        // LLMs frequently provide per-capability quotes (e.g.
        // `models.<id>.capabilities.vision`) instead of a single object quote.
        const capabilities = {};
        for (const [capRawKey, capVal] of Object.entries(value)) {
          const capKey = toCamelCase(capRawKey);
          if (typeof capVal !== "boolean") continue;
          const capQuote =
            topQuotes[`models.${bareRawId}.${key}.${capRawKey}`] ??
            topQuotes[`models.${id}.capabilities.${capKey}`] ??
            fields.quotes?.[`${key}.${capRawKey}`] ??
            fields.quotes?.[`capabilities.${capKey}`] ??
            fields.quotes?.capabilities?.[capRawKey] ??
            fields.quotes?.capabilities?.[capKey];
          if (!capQuote) {
            warn(`agent: ${id}: missing quote for capabilities.${capKey}; dropped`);
            continue;
          }
          const capCheck = verifyQuote({ quote: capQuote, text });
          if (!capCheck.ok) {
            warn(`agent: ${id}: capabilities.${capKey} failed verification (${capCheck.reason}); dropped`);
            continue;
          }
          capabilities[capKey] = capVal;
        }
        if (Object.keys(capabilities).length > 0) cleaned.capabilities = capabilities;
        continue;
      }
      if (!quote) {
        warn(`agent: ${id}: missing quote for ${field}; dropped`);
        continue;
      }
      const numericFields = {};
      if (field === "contextWindow" || field === "maxOutputTokens") numericFields[field] = value;
      const check = verifyQuote({ quote, text, numericFields });
      if (!check.ok) {
      warn(`agent: ${id}: ${field} failed verification (${check.reason}); dropped`);
      continue;
      }
      if (field === "capabilities" && isPlainObject(value)) {
        const capabilities = {};
        let valid = true;
        for (const [key, val] of Object.entries(value)) {
          if (typeof val === "boolean") capabilities[key] = val;
          else valid = false;
        }
        if (valid && Object.keys(capabilities).length > 0) cleaned.capabilities = capabilities;
      } else if (field === "supportsReasoningEffort" && Array.isArray(value)) {
        const valid = value.filter((l) => REASONING_EFFORT_LEVELS.includes(l));
        if (valid.length > 0) cleaned.supportsReasoningEffort = valid;
      } else if ((field === "contextWindow" || field === "maxOutputTokens") && numeric(value) && value > 0) {
        cleaned[field] = Math.round(value);
      } else if (field === "displayName") {
        const name = String(value).replace(/\s+/g, " ").trim();
        if (name) cleaned.displayName = name;
      }
    }
    if (Object.keys(cleaned).length > 0) verified[id] = cleaned;
  }
  return verified;
}
