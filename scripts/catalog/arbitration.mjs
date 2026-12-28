// Anomaly arbitration (spec decision #5): the deterministic flood (>5), batch
// (<=3) and price-delta (>50%) thresholds are TRIGGERS, not verdicts. When one
// fires, the agent gets the raw context (new model list, old/new prices, the
// source page snippet) and judges "real-world change" vs "extraction error".
// Verdicts:
//   approved   - legitimate vendor behavior: the associated warnings are
//                removed so the run stays green (no alert, no held publish);
//   suspicious - probable extraction error: warnings are kept (fail-safe),
//                the anomaly is annotated with the agent's reason;
//   unavailable- agent failed/timed out/unconfigured: hard warnings stay
//                (fail-safe: rather one false alarm than a silent bad publish).
//
// Threshold math and agent access never mix in this module; evaluate*Risk and
// merge* keep their deterministic behavior.
import { canonicalModelId } from "./aliases.mjs";

const DEFAULT_TIMEOUT_MS = 90000;
export const ARBITRATION_PAGE_SNIPPET_CHARS = 12000;

function decodeHtmlEntities(text) {
  return String(text ?? "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
}

function vDecodeAstroProp(value) {
  if (Array.isArray(value)) {
    if (value.length === 2 && value[0] === 0) return value[1];
    if (value.length === 2 && value[0] === 1) return value[1].map(vDecodeAstroProp);
    return value.map(vDecodeAstroProp);
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, vDecodeAstroProp(v)]));
  }
  return value;
}

function astroCellText(cell) {
  if (cell == null) return "";
  if (typeof cell === "string" || typeof cell === "number") return String(cell).trim();
  if (Array.isArray(cell)) return cell.map(astroCellText).filter(Boolean).join(" ").trim();
  if (typeof cell === "object" && "label" in cell) return astroCellText(cell.label);
  return "";
}

function extractAstroIslandText(html) {
  const lines = [];
  const re = /<astro-island\b[^>]*\bprops="([^"]*)"[^>]*>/gi;
  let match;
  while ((match = re.exec(html)) !== null) {
    let decoded;
    try {
      decoded = vDecodeAstroProp(JSON.parse(decodeHtmlEntities(match[1])));
    } catch {
      continue;
    }
    const rows = decoded?.rows;
    if (!Array.isArray(rows) || rows.length === 0) continue;
    if (decoded?.tier) lines.push(`[tier: ${decoded.tier}]`);
    for (const row of rows) {
      if (!Array.isArray(row)) continue;
      const text = row.map(astroCellText).filter(Boolean).join(" | ");
      if (text) lines.push(text);
    }
  }
  return lines.join("\n");
}

/** Converts raw HTML documentation pages (e.g. Next.js / AI Studio shells)
 * into readable text so arbitration sees model documentation instead of
 * `<script>` / `<style>` boilerplate. `<noscript><pre>` payloads and
 * `<astro-island props="...">` pricing tables are preserved and decoded.
 * Plain text / markdown inputs pass through unchanged.
 * @param {string} raw
 * @returns {string}
 */
export function htmlToReadableText(raw) {
  const input = String(raw ?? "");
  if (!/<(?:html|head|body|script|style|table|div|section|main|noscript|astro-island)\b/i.test(input)) {
    return input;
  }
  const astroText = /<astro-island\b/i.test(input) ? extractAstroIslandText(input) : "";
  const noscriptChunks = [];
  const withoutNoise = input
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<noscript\b[^>]*>([\s\S]*?)<\/noscript>/gi, (_, inner) => {
      noscriptChunks.push(inner);
      return " ";
    })
    .replace(/<(?:head|script|style|svg)\b[^>]*>[\s\S]*?<\/(?:head|script|style|svg)>/gi, " ");
  const parts = [];
  if (astroText) parts.push(astroText);
  if (noscriptChunks.length > 0) parts.push(noscriptChunks.join("\n\n"));
  parts.push(withoutNoise);
  return decodeHtmlEntities(
    parts
      .join("\n\n")
      .replace(/<(?:br|\/p|\/div|\/tr|\/li|\/h[1-6]|\/pre)\b[^>]*>/gi, "\n")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/[ \t]+/g, " ")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Normalizes model IDs for loose page-mention matching so dot/hyphen
 * spelling differences (e.g. `kimi-k3-1-pro` vs `kimi-k3.1-pro`, `glm-5-4`
 * vs `GLM-5.4`, `mimo-v2-6-pro` vs `mimo-v2.6-pro`) match consistently.
 * @param {string} value
 * @returns {string}
 */
function normalizeIdToken(value) {
  return String(value ?? "").toLowerCase().replace(/\s+/g, "").replace(/\./g, "-");
}

/** Extracts compact windows centered on matching needle strings so large docs
 * still surface the candidate model mentions inside the arbitration budget.
 * Falls back to the leading prefix when no needle matches.
 * @param {string} text
 * @param {string[]} needles
 * @param {number} [maxChars]
 * @returns {string}
 */
export function extractRelevantExcerpt(text, needles = [], maxChars = ARBITRATION_PAGE_SNIPPET_CHARS) {
  const content = String(text ?? "");
  if (content.length <= maxChars) return content;
  const radius = 400;
  const ranges = [];
  for (const raw of needles ?? []) {
    const bare = String(raw ?? "").replace(/^[^/]+\//, "").trim().toLowerCase();
    if (!bare) continue;
    // Match `.` and `-` interchangeably while preserving original indices.
    const pattern = bare
      .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
      .replace(/\\\./g, "[.-]")
      .replace(/-/g, "[.-]");
    const match = new RegExp(pattern, "i").exec(content);
    if (!match) continue;
    const idx = match.index;
    ranges.push([Math.max(0, idx - radius), Math.min(content.length, idx + match[0].length + radius)]);
  }
  if (ranges.length === 0) return content.slice(0, maxChars);
  ranges.sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const [start, end] of ranges) {
    const prev = merged[merged.length - 1];
    if (prev && start <= prev[1]) prev[1] = Math.max(prev[1], end);
    else merged.push([start, end]);
  }
  const chunks = [];
  let total = 0;
  for (const [start, end] of merged) {
    const slice = content.slice(start, end).trim();
    if (!slice) continue;
    const sep = chunks.length > 0 ? "\n...\n" : "";
    if (total + sep.length + slice.length > maxChars) {
      const remaining = maxChars - total - sep.length;
      if (remaining > 80) chunks.push(sep + slice.slice(0, remaining));
      break;
    }
    chunks.push(sep + slice);
    total += sep.length + slice.length;
  }
  return chunks.length > 0 ? chunks.join("") : content.slice(0, maxChars);
}

/**
 * @typedef {{ vendor: string, url: string | null, text: string, fullText?: string }} PageContext
 * @typedef {PageContext & { vendor: string, url: string | null, text: string }} RawPageContext
 */

/**
 * @param {Array<{ vendor: string, models?: Record<string, unknown>, sourceText?: string }>} scrapes
 * @param {Record<string, string> | null} [vendorMap]
 * @returns {PageContext[]}
 */
export function buildPageContexts(scrapes, vendorMap) {
  const contexts = [];
  for (const scrape of scrapes ?? []) {
    const models = scrape?.models ?? {};
    if (Object.keys(models).length === 0) continue;
    if (typeof scrape?.sourceText !== "string") continue;
    const readable = htmlToReadableText(scrape.sourceText);
    contexts.push({
      vendor: scrape.vendor,
      url: vendorMap?.[scrape.vendor] ?? null,
      text: readable.slice(0, ARBITRATION_PAGE_SNIPPET_CHARS),
      fullText: readable,
    });
  }
  return contexts;
}

/** One rewrite pass: raw ids -> canonical ids; per-vendor page snippets that
 * the verdict fields reference. Pure: input arrays are never mutated.
 * @param {{ vendorGroups?: Array<{ vendor: string, modelIds?: string[] }>, pageContexts?: PageContext[] }} args
 */
export function buildArbitrationContext({ vendorGroups, pageContexts }) {
  const groups = (vendorGroups ?? []).map((group) => {
    const idRewrites = {};
    const canonicalIds = [];
    for (const raw of group.modelIds ?? []) {
      const id = canonicalModelId({ vendor: group.vendor, rawId: raw });
      idRewrites[raw] = id;
      if (id) canonicalIds.push(id);
    }
    const snippets = (pageContexts ?? []).filter((c) => c.vendor === group.vendor);
    return {
      ...group,
      modelIds: [...new Set(canonicalIds)].sort(),
      idRewrites,
      pageSnippet: snippets.map((c) => c.text.slice(0, ARBITRATION_PAGE_SNIPPET_CHARS / 2)).join("\n\n"),
    };
  });
  return { groups, pageContexts };
}

/** Returns the canonical id set the agent positively approved. Falls back to
 * the legacy { approvedAll } contract when present.
 * @param {{ batch?: Array<{ decision?: string, confirmed?: string[] }>, approvedAll?: boolean } | null} [arbitration]
 * @returns {{ approvedIds: string[], fallbackAll: boolean }}
 */
export function approvedAdditionsFrom(arbitration) {
  if (!arbitration) return { approvedIds: [], fallbackAll: false };
  if (arbitration.approvedAll) return { approvedIds: [], fallbackAll: true };
  const set = new Set();
  for (const group of arbitration.batch ?? []) {
    if (group.decision !== "approved") continue;
    // Only positively confirmed ids count; agent-flagged suspicious ids
    // inside an otherwise-approved group are deliberately excluded.
    for (const id of group.confirmed ?? []) set.add(id);
  }
  return { approvedIds: [...set], fallbackAll: false };
}

/** Delta keys ("vendor/id") the agent approved. Suspicious verdicts never
 * approve anything, even if the agent's shape mixed fields.
 * @param {{ deltas?: Array<{ decision?: string, confirmed?: string[] }> } | null} [arbitration]
 * @returns {Set<string>}
 */
export function approvedDeltaKeys(arbitration) {
  const set = new Set();
  for (const group of arbitration?.deltas ?? []) {
    if (group.decision !== "approved") continue;
    for (const key of group.confirmed ?? []) set.add(key);
  }
  return set;
}

/**
 * @param {{ deltas?: Array<{ decision?: string, reason?: string, anomalyKeys?: string[] }> } | null} [arbitration]
 * @returns {Map<string, string[]>}
 */
export function deltaArbitrationRecord(arbitration) {
  const byKey = new Map();
  for (const group of arbitration?.deltas ?? []) {
    if (group.decision !== "suspicious" || !group.reason) continue;
    for (const key of group.anomalyKeys ?? []) {
      if (!byKey.has(key)) byKey.set(key, []);
      byKey.get(key).push(group.reason);
    }
  }
  return byKey;
}

/**
 * @param {string} modelId
 * @param {PageContext[]} pageContexts
 * @returns {boolean}
 */
function idOnPages(modelId, pageContexts) {
  const bare = String(modelId).replace(/^[^/]+\//, "");
  const needle = normalizeIdToken(bare);
  return (pageContexts ?? []).some((c) => {
    const source = c.fullText ?? c.text ?? "";
    return normalizeIdToken(source).includes(needle);
  });
}

function normalizeVerdict(raw) {
  const value = String(raw ?? "").trim().toLowerCase();
  if (value === "approved") return "approved";
  if (value === "suspicious") return "suspicious";
  return null;
}

function isTransientAgentError(error) {
  const message = String(error?.message ?? "");
  const statusMatch = /HTTP (\d{3})/.exec(message);
  if (statusMatch) {
    const status = Number(statusMatch[1]);
    return (
      status === 429 ||
      status === 500 ||
      status === 502 ||
      status === 503 ||
      status === 504 ||
      (status >= 520 && status <= 526)
    );
  }
  return /fetch failed|ECONNRESET|ETIMEDOUT|EAI_AGAIN/i.test(message);
}

/** Asks the agent to judge one anomaly group; returns a normalized verdict.
 * Agent failure/timeout/unconfigure always degrade to "unavailable" (the
 * caller then keeps the deterministic hard warnings — fail-safe).
 * @param {{
 *   kind: string,
 *   payload: unknown,
 *   pageContexts?: PageContext[],
 *   agent?: { arbitrateAnomaly?: (args: { kind: string, payload: unknown, pageContexts?: PageContext[] }) => Promise<{ decision?: string, reason?: string }> } | null,
 *   timeoutMs?: number,
 *   retries?: number,
 * }} args
 * @returns {Promise<{ decision: "approved" | "suspicious" | "unavailable", reason: string, durationMs?: number }>}
 */
export async function arbitrateAnomaly({ kind, payload, pageContexts, agent, timeoutMs = DEFAULT_TIMEOUT_MS, retries = 1 }) {
  if (!agent?.arbitrateAnomaly) {
    return { decision: "unavailable", reason: "no agent provider configured" };
  }
  const startedAt = Date.now();
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 1500 * attempt));
    try {
      const result = await Promise.race([
        Promise.resolve(agent.arbitrateAnomaly({ kind, payload, pageContexts })),
        new Promise((_, reject) => setTimeout(
          () => reject(new Error(`arbitration timed out after ${Math.round(timeoutMs / 1000)}s`)), timeoutMs,
        )),
      ]);
      const decision = normalizeVerdict(result?.decision);
      const reason = typeof result?.reason === "string" ? result.reason.slice(0, 300) : "";
      if (!decision) {
        return { decision: "unavailable", reason: `agent returned an invalid verdict: ${JSON.stringify(result ?? null)?.slice(0, 120)}` };
      }
      return { decision, reason, durationMs: Date.now() - startedAt };
    } catch (error) {
      lastError = error;
      if (attempt < retries && isTransientAgentError(error)) continue;
      return { decision: "unavailable", reason: error.message };
    }
  }
  return { decision: "unavailable", reason: lastError?.message ?? "arbitration failed" };
}

/** Per-vendor batch/flood arbitration. On approval the id list is
 * cross-checked against the fetched page texts: ids present on a page are
 * `confirmed`, ids found nowhere are demoted to `suspicious` (cannot be an
 * extraction error — but also cannot be showcased as page-verified).
 * @param {{
 *   vendor: string,
 *   modelIds: string[],
 *   pageContexts?: PageContext[],
 *   agent?: { arbitrateAnomaly?: (args: { kind: string, payload: unknown, pageContexts?: PageContext[] }) => Promise<{ decision?: string, reason?: string }> } | null,
 *   timeoutMs?: number,
 * }} args
 * @returns {Promise<{ vendor: string, decision: string, reason: string, durationMs?: number, confirmed?: string[], suspicious?: string[] }>}
 */
export async function arbitrateBatchAddition({ vendor, modelIds, pageContexts, agent, timeoutMs }) {
  const vendorPages = (pageContexts ?? [])
    .filter((c) => c.vendor === vendor)
    .map((c) => ({
      vendor: c.vendor,
      url: c.url,
      text: extractRelevantExcerpt(c.fullText ?? c.text, modelIds, ARBITRATION_PAGE_SNIPPET_CHARS),
    }));
  const verdict = await arbitrateAnomaly({
    kind: "batch_addition",
    payload: { vendor, modelIds },
    pageContexts: vendorPages,
    agent,
    timeoutMs,
  });
  if (verdict.decision !== "approved") return { vendor, ...verdict };
  const confirmed = modelIds.filter((id) => idOnPages(id, pageContexts));
  const unlisted = modelIds.filter((id) => !idOnPages(id, pageContexts));
  for (const id of unlisted) {
    verdict.reason = `${verdict.reason} | agent approved but ${id} not found on any fetched page; excluded from confirmed`.trim();
  }
  return { vendor, ...verdict, confirmed, suspicious: unlisted };
}

/** Groups price-delta anomalies by vendor and arbitrates each vendor once.
 * @param {{
 *   anomalies?: Array<{ vendor: string, id: string, path: string, prevVal: any, nextVal: any, ratio: number, arbitrationKey?: string }>,
 *   pageContexts?: PageContext[],
 *   agent?: { arbitrateAnomaly?: (args: { kind: string, payload: unknown, pageContexts?: PageContext[] }) => Promise<{ decision?: string, reason?: string }> } | null,
 *   timeoutMs?: number,
 * }} args
 * @returns {Promise<{ groups: Array<{ vendor: string, decision: string, reason: string, durationMs?: number, anomalies: any[], anomalyKeys: string[], confirmed: string[] }> }>}
 */
export async function arbitratePriceDeltas({ anomalies = [], pageContexts = [], agent, timeoutMs }) {
  const byVendor = new Map();
  for (const anomaly of anomalies) {
    const vendor = String(anomaly.vendor || "unknown");
    if (!byVendor.has(vendor)) byVendor.set(vendor, []);
    byVendor.get(vendor).push(anomaly);
  }
  const groups = [];
  for (const [vendor, list] of byVendor) {
    const payload = list.map((a) => ({
      id: a.id,
      field: a.path,
      prevVal: a.prevVal,
      nextVal: a.nextVal,
    }));
    const verdict = await arbitrateAnomaly({
      kind: "price_delta",
      payload,
      pageContexts: (pageContexts ?? []).filter((c) => c.vendor === vendor),
      agent,
      timeoutMs,
    });
    groups.push({
      vendor,
      decision: verdict.decision,
      reason: verdict.reason,
      durationMs: verdict.durationMs,
      anomalies: list,
      anomalyKeys: list.map((a) => `${a.vendor}/${a.id}`),
      confirmed: verdict.decision === "approved" ? list.map((a) => `${a.vendor}/${a.id}`) : [],
    });
  }
  return { groups };
}

/** Authored arbitration record for the alert file (JSON-safe data only).
 * @param {{ batch?: any[], deltas?: any[], pageContexts?: PageContext[] }} args
 */
export function arbitrationRecord({ batch, deltas, pageContexts }) {
  return {
    batch: (batch ?? []).map((g) => ({
      vendor: g.vendor,
      ...(g.domain ? { domain: g.domain } : {}),
      decision: g.decision,
      reason: g.reason,
      // Suspicious groups keep their full id list so a human reviewer can
      // see exactly which candidates the agent flagged (approved groups
      // instead show page-confirmed + demoted ids).
      modelIds: g.modelIds ?? [],
      confirmed: g.confirmed ?? (g.decision === "approved" ? g.modelIds ?? [] : []),
      suspicious: g.suspicious ?? [],
    })),
    deltas: (deltas ?? []).map((g) => ({
      vendor: g.vendor,
      decision: g.decision,
      reason: g.reason,
      anomalyKeys: g.anomalyKeys,
    })),
    pageContexts: (pageContexts ?? []).map((c) => ({ vendor: c.vendor, url: c.url, textChars: c.text?.length ?? 0 })),
  };
}

/** Removes the hard warnings the agent has approved away. Pure.
 * @param {string[]} warnings
 * @param {{ batch?: Array<{ vendor: string, decision?: string }>, deltas?: Array<{ decision?: string, confirmed?: string[] }> } | null} [arbitration]
 * @returns {string[]}
 */
export function removeApprovedWarnings(warnings, arbitration) {
  const approvedVendors = new Set((arbitration?.batch ?? []).filter((g) => g.decision === "approved").map((g) => g.vendor));
  const approvedKeys = approvedDeltaKeys(arbitration);
  return (warnings ?? []).filter((w) => {
    if (w.includes("flood risk")) {
      const vendor = w.split(":")[0]?.trim();
      return !approvedVendors.has(vendor);
    }
    if (w.includes("price delta on")) {
      return ![...approvedKeys].some((key) => w.includes(key));
    }
    return true;
  });
}

/** Pricing evaluator contract: drops agent-approved anomalies, annotates the
 * survivors with the arbitration reason for alert rendering.
 * @param {Array<Record<string, any>>} anomalies
 * @param {{ batch?: any[], deltas?: any[] } | null} [arbitration]
 * @returns {Array<Record<string, any>>}
 */
export function filterPriceDeltaAnomalies(anomalies, arbitration) {
  const approved = approvedDeltaKeys(arbitration);
  const suspicionByDeltaKey = deltaArbitrationRecord(arbitration);
  return (anomalies ?? [])
    .filter((a) => !approved.has(`${a.vendor}/${a.id}`))
    .map((a) => {
      const reasons = suspicionByDeltaKey.get(`${a.vendor}/${a.id}`);
      return reasons ? { ...a, arbitrationReason: reasons.join("; ") } : a;
    });
}
