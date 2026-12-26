// Parser for https://developers.openai.com/api/docs/models/all (list) plus the
// per-model detail pages (https://developers.openai.com/api/docs/models/<id>).
//
// Two-stage: parse() extracts the live (non-deprecated) model ids from the
// list page, then fetches each detail page through ctx.fetchText.
//
// Detail pages are card-based (no data tables). The patterns below were
// verified against the live pages; unknown patterns are simply omitted so a
// layout change degrades to fewer fields instead of a parse failure.
import { parseTokenValue } from "../lib.mjs";

// Fallback list URL for the completeness retry when ctx.listUrl is absent
// (e.g. in tests that build a minimal ctx).
const LIST_URL = "https://developers.openai.com/api/docs/models/all";

const REASONING_EFFORT_LEVELS = ["none", "low", "medium", "high", "xhigh", "max"];
const NON_MODEL_SLUGS = new Set(["all", "compare", "overview", "pricing"]);

export async function parse(content, ctx) {
  let entries = extractListEntries(content);
  if (entries.length === 0) {
    // Completeness pre-check: an empty list means the page likely failed to
    // render (empty SSR payload or a layout change). Retry the list fetch once
    // before flagging the page as anomalous.
    ctx.warn?.("openai: no model cards found on list page; retrying once");
    let retry;
    try {
      retry = await ctx.fetchText(ctx.listUrl ?? LIST_URL);
    } catch (error) {
      ctx.warn?.(`openai: list page retry failed: ${error.message}`);
    }
    if (retry !== undefined) {
      const retryEntries = extractListEntries(retry);
      if (retryEntries.length > 0) entries = retryEntries;
    }
  }
  if (entries.length === 0) {
    ctx.warn?.("openai: page_anomaly: list page rendered no model cards");
    return {};
  }
  const models = {};
  for (const { id, displayName } of entries) {
    let detail;
    try {
      detail = await ctx.fetchText(`https://developers.openai.com/api/docs/models/${id}`);
    } catch (error) {
      ctx.warn?.(`openai: failed to fetch detail page for ${id}: ${error.message}`);
      continue;
    }
    const parsed = parseDetail(detail);
    if (Object.keys(parsed).length === 0) {
      // A detail page that yields no fields is a silent data loss; warn so the
      // report shows which models failed to parse instead of vanishing.
      ctx.warn?.(`openai: no fields parsed from detail page for ${id}`);
      continue;
    }
    // displayName first, matching the key order of the other parsers' output.
    const model = displayName ? { displayName, ...parsed } : parsed;
    models[id] = model;
  }
  return models;
}

// Model cards are <a href="/api/docs/models/<id>"> blocks. The live section
// ends at the <div id="deprecated"> anchor; everything after it is deprecated
// or shut-down models (they remain in data/model-info.json as kept-retired
// entries). Cutting at the anchor is more reliable than per-card badge checks,
// which miss the "Shut down" badge and let retired cards leak into the scrape.
export function extractListEntries(html) {
  const anchor = html.indexOf('id="deprecated"');
  const live = anchor >= 0 ? html.slice(0, anchor) : html;
  const entries = [];
  const re = /<a\s+href="\/api\/docs\/models\/([^"?#]+)"[\s\S]*?<\/a>/g;
  let match;
  while ((match = re.exec(live)) !== null) {
    const id = match[1];
    if (NON_MODEL_SLUGS.has(id.toLowerCase())) continue;
    const block = match[0];
    if (block.includes(">Deprecated<")) continue;
    if (entries.some((entry) => entry.id === id)) continue;
    const nameMatch = /<div class="font-semibold">([^<]+)<\/div>/.exec(block);
    entries.push({ id, displayName: nameMatch ? nameMatch[1].trim() : null });
  }
  return entries;
}

// Parse one model detail page. Only fields that are present on the page are
// set; absent fields are left undefined so the merge keeps existing values.
export function parseDetail(html) {
  const model = {};

  // The new detail pages render counts as <span data-catalogue-slot="count">
  // N,NNN,NNN</span> followed by the unit label (verified on gpt-6.2-sol,
  // gpt-5, gpt-4.1). The {count} template string inside <template> does not
  // match because it has no data-catalogue-slot span.
  const context = /<span data-catalogue-slot="count">([\d,]+)<\/span> context window/.exec(html);
  if (context) {
    const value = parseTokenValue(context[1]);
    if (value !== null) model.contextWindow = value;
  }
  const output = /<span data-catalogue-slot="count">([\d,]+)<\/span> max output tokens/.exec(html);
  if (output) {
    const value = parseTokenValue(output[1]);
    if (value !== null) model.maxOutputTokens = value;
  }

  const effort = extractReasoningEffort(html);
  const functionCalling = functionCallingSupported(html);
  // "Image" is span-wrapped in the Modalities section. Anchoring on
  // >Image</span></div> avoids the "Image generation" nav link.
  const image = />Image<\/span><\/div><div class="text-xs text-tertiary"><span data-catalogue-label="">([^<]+)<\/span>/.exec(html);

  const capabilities = {};
  if (functionCalling !== null) {
    // Function calling is listed in the Features section, separate from the
    // Tools section (web search, file search, ...). Only its own value decides
    // toolCalling; a page without a Features/Function calling row leaves the
    // existing value untouched.
    capabilities.toolCalling = functionCalling;
  }
  if (image) capabilities.vision = !/^not supported$/i.test(image[1].trim());
  if (effort.length > 0) capabilities.thinking = true;
  if (Object.keys(capabilities).length > 0) model.capabilities = capabilities;
  if (effort.length > 0) model.supportsReasoningEffort = effort;
  return model;
}

// "reasoning.effort supports low, medium, high, xhigh, and max" appears in two
// spellings across pages: <code>reasoning.effort</code> supports <code>low</code>,
// ... and "Reasoning.effort supports: none, low, medium (default), ...".
function extractReasoningEffort(html) {
  const text = html
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .replace(/\(\s*default\s*\)/gi, "");
  const match = /reasoning\.effort\s+supports:?\s+([a-z, and\s]+)/i.exec(text);
  if (!match) return [];
  const levels = match[1]
    .split(/,| and /)
    .map((level) => level.trim())
    .filter((level) => REASONING_EFFORT_LEVELS.includes(level));
  // Preserve the canonical order regardless of the page wording.
  return REASONING_EFFORT_LEVELS.filter((level) => levels.includes(level));
}

// Reads the "Function calling" row of the Features section. Returns true/false
// for an explicit Supported / Not supported value, or null when the page has
// no Features section or no Function calling row. The label is now wrapped in
// a link + <span data-catalogue-label>; the mobile nav also mentions
// "Function calling", so the Features section slice anchors the match.
function functionCallingSupported(html) {
  const section = sectionSlice(html, "Features");
  if (section === null) return null;
  const match = /Function calling<\/span>[\s\S]*?<div class="text-xs text-tertiary"><span data-catalogue-label="">([^<]+)<\/span>/.exec(section);
  if (!match) return null;
  const value = match[1].trim();
  if (/^not supported$/i.test(value)) return false;
  if (/^supported$/i.test(value)) return true;
  return null;
}

// Returns the HTML slice from a section label to the next section label (or a
// bounded window at the end of the page), or null when the section is absent.
// Section labels are span-wrapped (<span data-catalogue-label>) on the new
// pages; the bare-text form is still accepted for older snapshots.
function sectionSlice(html, label) {
  const re = new RegExp(`<div class="flex w-\\[200px\\]">(?:<span[^>]*>)?${label}(?:</span>)?</div>`);
  const match = re.exec(html);
  if (!match) return null;
  const start = match.index;
  const next = html.indexOf('w-[200px]', start + match[0].length);
  return html.slice(start, next > start ? next : start + 30000);
}
