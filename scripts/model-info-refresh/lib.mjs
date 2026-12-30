// Shared helpers for the model-info refresh scripts: fetching, token-value
// parsing, and the merge logic for data/model-info.json.
import { fetchWithProxy } from "../../src/shared/proxy.ts";
import {
  isValidModelId,
  MODEL_ID_REGEX,
  NOISE_WORDS,
  parseRemoteModelInfo,
} from "../../src/shared/model-info-schema.ts";

export { isValidModelId, MODEL_ID_REGEX, NOISE_WORDS };

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

// A small cross-call cookie jar. Some docs sites (ai.google.dev) bounce
// unauthenticated clients through an OAuth redirect loop; following the
// redirects with cookies makes the loop settle on the real page instead of
// exceeding the redirect limit.
const cookieJar = new Map(); // domain -> Map(name -> value)

function storeSetCookies(setCookies, responseUrl) {
  for (const raw of setCookies) {
    const [pair, ...attrs] = raw.split(";");
    const eq = pair.indexOf("=");
    if (eq <= 0) continue;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    const domainAttr = attrs.map((a) => a.trim()).find((a) => /^domain=/i.test(a));
    const domain = domainAttr
      ? domainAttr.slice("domain=".length).replace(/^\./, "").toLowerCase()
      : new URL(responseUrl).hostname;
    if (!cookieJar.has(domain)) cookieJar.set(domain, new Map());
    cookieJar.get(domain).set(name, value);
  }
}

function cookieHeaderFor(url) {
  const host = new URL(url).hostname;
  const parts = [];
  for (const [domain, cookies] of cookieJar) {
    if (host === domain || host.endsWith(`.${domain}`)) {
      for (const [name, value] of cookies) parts.push(`${name}=${value}`);
    }
  }
  return parts.join("; ");
}

// Fetch a URL with a browser-like User-Agent, following redirects manually so
// cookies are kept. Network-level errors are retried (docs sites are flaky
// from CI); HTTP errors are not.
export async function fetchText(url, { timeoutMs = 30000, retries = 2 } = {}) {
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
    try {
      return await fetchTextOnce(url, timeoutMs);
    } catch (error) {
      lastError = error;
      // 4xx and other non-transient HTTP errors are deterministic; retry
      // transient 5xx / Cloudflare handshake errors (e.g. DeepSeek HTTP 525).
      const statusMatch = /HTTP (\d{3})/.exec(error.message);
      if (statusMatch) {
        const status = Number(statusMatch[1]);
        const isTransient =
          status === 429 ||
          status === 500 ||
          status === 502 ||
          status === 503 ||
          status === 504 ||
          (status >= 520 && status <= 526);
        if (!isTransient) throw error;
      }
    }
  }
  throw lastError;
}

async function fetchTextOnce(url, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let current = url;
    for (let hop = 0; hop < 10; hop++) {
      const headers = {
        "User-Agent": USER_AGENT,
        Accept: "text/html,application/xhtml+xml,text/plain,*/*",
        // Force English: docs sites localize by geolocation (ai.google.dev
        // served Persian to this machine, which breaks label matching).
        "Accept-Language": "en-US,en;q=0.9",
      };
      const cookie = cookieHeaderFor(current);
      if (cookie) headers.Cookie = cookie;
      const response = await fetchWithProxy(current, {
        headers,
        redirect: "manual",
        signal: controller.signal,
      });
      storeSetCookies(response.headers.getSetCookie(), current);
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        await response.body?.cancel();
        if (!location) {
          throw new Error(`GET ${current} -> HTTP ${response.status} without Location`);
        }
        current = new URL(location, current).toString();
        continue;
      }
      if (!response.ok) {
        throw new Error(`GET ${current} -> HTTP ${response.status}`);
      }
      if (current !== url) {
        console.log(`[fetch] ${url} -> ${current}`);
      }
      return await response.text();
    }
    throw new Error(`GET ${url} -> too many redirects`);
  } finally {
    clearTimeout(timer);
  }
}

// Parse a token count like "1M tokens", "128K", "1,048,576", "256k" into an
// integer. Returns null when the value cannot be interpreted.
export function parseTokenValue(raw) {
  if (typeof raw !== "string") return null;
  const match = raw.trim().replace(/,/g, "").match(/^(\d+(?:\.\d+)?)\s*([kKmM]?)\b/);
  if (!match) return null;
  const value = Number(match[1]);
  const suffix = match[2].toLowerCase();
  const multiplier = suffix === "k" ? 1024 : suffix === "m" ? 1024 * 1024 : 1;
  const tokens = Math.round(value * multiplier);
  return Number.isFinite(tokens) && tokens > 0 ? tokens : null;
}

// Strip HTML tags and decode the entities used by the scraped pages.
export function stripHtml(html) {
  return decodeEntities(String(html).replace(/<[^>]*>/g, ""));
}

export function decodeEntities(text) {
  return text
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

// Split HTML into table strings.
export function splitTables(html) {
  const tables = [];
  let cursor = 0;
  while (true) {
    const start = html.indexOf("<table", cursor);
    if (start === -1) break;
    const end = html.indexOf("</table>", start);
    if (end === -1) break;
    tables.push(html.slice(start, end + "</table>".length));
    cursor = end + "</table>".length;
  }
  return tables;
}

// Split a table string into its rows (each a "<tr>...</tr>" string).
export function splitRows(table) {
  const rows = [];
  let cursor = 0;
  while (true) {
    const start = table.indexOf("<tr", cursor);
    if (start === -1) break;
    const end = table.indexOf("</tr>", start);
    if (end === -1) break;
    rows.push(table.slice(start, end + "</tr>".length));
    cursor = end + "</tr>".length;
  }
  return rows;
}

// Split a row into cells. Each cell is { html, text, colspan, rowspan } where
// text is the tag-stripped, entity-decoded, trimmed content.
export function splitCells(row) {
  const cells = [];
  const cellRe = /<t[dh]\b([^>]*)>([\s\S]*?)(?=<t[dh]\b|<\/tr>)/g;
  let match;
  while ((match = cellRe.exec(row)) !== null) {
    const attrs = match[1] ?? "";
    const html = match[2] ?? "";
    const colspanMatch = /\bcolspan\s*=\s*["']?(\d+)/i.exec(attrs);
    const rowspanMatch = /\browspan\s*=\s*["']?(\d+)/i.exec(attrs);
    cells.push({
      html,
      text: stripHtml(html).trim(),
      colspan: colspanMatch ? Number(colspanMatch[1]) : 1,
      rowspan: rowspanMatch ? Number(rowspanMatch[1]) : 1,
    });
  }
  return cells;
}

// Merge newly scraped model info into the existing data. The merge only adds
// or modifies models: retired models are never deleted. displayName and
// supportsReasoningEffort are fill-if-empty (auto-scrape may populate them,
// but any existing value — typically set manually — always wins).
//
// `vendorScrapes` is an array of { vendor, models, baselineIds }:
//   - models: the model ids this run scraped for the vendor (raw model ids,
//     matching the keys used in data/model-info.json).
//   - baselineIds: the model ids the vendor is expected to own, used by the
//     circuit breaker to detect a scrape that lost most of its models.
//
// Returns { data, added, modified, keptRetired, warnings } where data is the
// merged (unvalidated) object.
export function mergeModelInfo(existing, vendorScrapes) {
  const models = { ...(existing.models ?? {}) };
  const added = [];
  const modified = [];
  const keptRetired = [];
  const warnings = [];

  for (const { vendor, models: scraped, baselineIds } of vendorScrapes) {
    const scrapedIds = new Set(Object.keys(scraped));
    const baseline = new Set(baselineIds ?? []);
    // Models the vendor already listed as retired are expected to be absent
    // from the page, so they don't count against the circuit breaker.
    const activeBaseline = [...baseline].filter((id) => !models[id]?.retired);
    const activeBaselineSet = new Set(activeBaseline);

    // Circuit breaker: an empty result means the page likely failed to render
    // (or the layout changed); skip the vendor entirely so we never commit
    // half-written data.
    if (scrapedIds.size === 0) {
      warnings.push(`${vendor}: no models parsed; skipped vendor entirely`);
      continue;
    }
    // A scrape that lost more than half of the vendor's known active models is
    // suspicious, but the models it did find are still trustworthy: merge them
    // (partial merge) and suppress the retire-marking of the missing ones, so
    // a page anomaly can never retire half the catalog.
    const countDropped = activeBaselineSet.size > 0 && scrapedIds.size * 2 < activeBaselineSet.size;
    if (countDropped) {
      warnings.push(
        `${vendor}: model count dropped from ${activeBaselineSet.size} to ${scrapedIds.size}; merged partial results, missing models left unretired`,
      );
    }

    // Flood protection: single vendor adding > 5 new unknown models
    const newVendorModels = Object.keys(scraped).filter(
      (id) => isValidModelId(id) && !baseline.has(id) && !models[id],
    );
    if (baseline.size > 0 && newVendorModels.length > 5) {
      warnings.push(
        `${vendor}: flood risk: abnormally large batch of new models (${newVendorModels.length} new models; threshold: 5)`,
      );
    }

    // Every baseline model missing from the scrape stays in the data file
    // (report only). Active models going missing for the first time are
    // flagged retired and reported as a warning; already-retired ones stay
    // silent so the report doesn't repeat them every run.
    const retiredForVendor = [...baseline].filter((id) => !scrapedIds.has(id));
    if (retiredForVendor.length > 0) {
      keptRetired.push(...retiredForVendor);
    }
    const newlyRetired = countDropped ? [] : retiredForVendor.filter((id) => activeBaselineSet.has(id));
    if (newlyRetired.length > 0) {
      for (const id of newlyRetired) {
        const current = models[id];
        if (current && !current.retired) {
          models[id] = { ...current, retired: true };
          modified.push(id);
        }
      }
      warnings.push(`${vendor}: keeping retired models: ${[...newlyRetired].sort().join(", ")}`);
    }

    for (const [id, incoming] of Object.entries(scraped)) {
      if (!isValidModelId(id)) {
        warnings.push(`${vendor}: rejected invalid or noisy model id "${id}"`);
        continue;
      }

      const nextIncoming = { ...incoming };
      if (nextIncoming.contextWindow !== undefined && (nextIncoming.contextWindow < 1000 || nextIncoming.contextWindow > 10000000)) {
        warnings.push(
          `${vendor}: rejected invalid contextWindow ${nextIncoming.contextWindow} for model "${id}" (expected 1,000 - 10,000,000)`,
        );
        delete nextIncoming.contextWindow;
      }

      const current = models[id];
      if (!current) {
        models[id] = nextIncoming;
        added.push(id);
        continue;
      }
      const next = { ...current };
      // A retired model back on the vendor's page is active again.
      if (current.retired) {
        delete next.retired;
      }
      if (nextIncoming.contextWindow !== undefined && nextIncoming.contextWindow !== current.contextWindow) {
        next.contextWindow = nextIncoming.contextWindow;
      }
      if (nextIncoming.maxOutputTokens !== undefined && nextIncoming.maxOutputTokens !== current.maxOutputTokens) {
        next.maxOutputTokens = nextIncoming.maxOutputTokens;
      }
      if (nextIncoming.capabilities) {
        const capabilities = { ...(current.capabilities ?? {}) };
        for (const key of ["toolCalling", "vision", "thinking"]) {
          if (nextIncoming.capabilities[key] !== undefined && nextIncoming.capabilities[key] !== capabilities[key]) {
            capabilities[key] = nextIncoming.capabilities[key];
          }
        }
        next.capabilities = capabilities;
      }
      // displayName is fill-if-empty: scraped sources (official pages and
      // aggregate registries) backfill names for models that lack one, but a
      // value already present (typically curated manually) always wins.
      if (nextIncoming.displayName && !current.displayName) {
        next.displayName = nextIncoming.displayName;
      }
      // supportsReasoningEffort is fill-if-empty: auto-scrape may populate it,
      // but any existing value (typically set manually) always wins.
      if (nextIncoming.supportsReasoningEffort?.length && !current.supportsReasoningEffort?.length) {
        next.supportsReasoningEffort = nextIncoming.supportsReasoningEffort;
      }
      const changed = JSON.stringify(next) !== JSON.stringify(current);
      if (changed) {
        models[id] = next;
        modified.push(id);
      }
    }
  }

  return { data: { ...existing, models }, added, modified, keptRetired, warnings };
}

/**
 * Evaluates the risk level for auto-merge gatekeeping in model-info refresh.
 * @param {{
 *   warnings?: string[],
 *   fetchErrors?: string[],
 *   added?: string[],
 *   modified?: string[],
 *   approvedAdditions?: { approvedVendors?: string[], approvedIds?: string[] } | null
 * }} [options]
 * @returns {{ riskLevel: "green" | "yellow" | "red", isSafeForAutoMerge: boolean, reasons: string[] }}
 */
export function evaluateModelInfoRisk({
  warnings = [],
  fetchErrors = [],
  added = [],
  modified = [],
  approvedAdditions = null,
} = {}) {
  const reasons = [];
  let isRed = false;
  let isYellow = false;

  // Information-class warnings are expected data-hygiene outcomes (retired
  // models naturally absent from pages, noisy ids filtered, registry format
  // noise). They go to the report but never hold auto-publish — flagging
  // them was the main source of spurious alerts on every healthy run.
  const INFORMATIONAL =
    /: keeping retired models:|rejected invalid or noisy model id|skipped \d+ entries|aggregate sources proposed|page is JS-rendered; re-extracted via headless Chromium|^agent:.*;\s*retrying\b|^agent:\s+[^:]+:\s+(?:missing quote for\b.*|.+failed verification\b.*);\s*dropped$/i;
  const blockingWarnings = warnings.filter((w) => !INFORMATIONAL.test(w));

  if (fetchErrors.length > 0) {
    isRed = true;
    reasons.push(`${fetchErrors.length} fetch/parse error(s) occurred`);
  }
  if (blockingWarnings.some((w) => /skipped vendor entirely/i.test(w))) {
    isRed = true;
    reasons.push("Circuit breaker triggered (vendor skipped: no models parsed)");
  }
  if (blockingWarnings.some((w) => /model count dropped/i.test(w))) {
    isYellow = true;
    reasons.push("Model count dropped (partial merge applied; missing models left unretired)");
  }
  if (blockingWarnings.some((w) => /flood risk/i.test(w))) {
    // With an arbitration record, an agent-approved vendor's flood triggers
    // no longer hold the publish (the ids were verified as a real release).
    const unapproved = blockingWarnings.filter(
      (w) => !approvedAdditions?.approvedVendors?.includes(w.split(":")[0]?.trim()),
    );
    if (unapproved.length > 0) {
      isYellow = true;
      reasons.push("Flood risk triggered (>5 new models from single vendor)");
      for (const w of unapproved) reasons.push(`  flood: ${w}`);
    } else {
      reasons.push("Flood risk arbitrated as a legitimate vendor release (no hold)");
    }
  }
  if (blockingWarnings.length > 0) {
    const blockingNonArbitrated = blockingWarnings.filter(
      (w) => !(approvedAdditions?.approvedVendors?.includes(w.split(":")[0]?.trim()) && /flood risk/.test(w)),
    );
    if (blockingNonArbitrated.length > 0) {
      isYellow = true;
      reasons.push(`${blockingNonArbitrated.length} warning(s) reported`);
    }
  }
  if (added.length > 3) {
    // Arbitrated batch additions (agent confirmed a real release wave) do
    // not trip the threshold: the hard limit guards against extraction
    // garbage, not against vendors launching several models at once.
    const approvedSet = new Set(approvedAdditions?.approvedIds ?? []);
    const remaining = added.filter((id) => !approvedSet.has(id));
    if (remaining.length > 3) {
      isYellow = true;
      reasons.push(`Batch addition: ${remaining.length} models added (threshold: <= 3 for green; ${approvedSet.size} arbitrated as legitimate)`);
    }
  }

  let riskLevel = "green";
  if (isRed) {
    riskLevel = "red";
  } else if (isYellow) {
    riskLevel = "yellow";
  }

  return {
    riskLevel,
    isSafeForAutoMerge: riskLevel === "green",
    reasons,
  };
}

// Serialize model info the same way data/model-info.json is formatted.
export function formatModelInfo(data) {
  return `${JSON.stringify(data, null, 2)}\n`;
}

// Re-serialize through the zod schema so the output stays valid.
export function validateModelInfo(data) {
  return parseRemoteModelInfo(data);
}
