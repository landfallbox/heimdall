// Parser for https://ai.google.dev/gemini-api/docs/models (list) plus the
// per-model detail pages (https://ai.google.dev/gemini-api/docs/models/<slug>).
//
// The docs migrated to a JS-rendered site whose real content lives in a
// <noscript><pre> block: the full page as entity-encoded markdown, with
// `{% table variant="model" %}` blocks holding the model data.
// extractListIds / parseDetail read that markdown.
//
// Reasoning effort: the per-model "Levels Supported" table on
// https://ai.google.dev/gemini-api/docs/thinking.md (fetched once per refresh).
import { decodeEntities, parseTokenValue } from "../lib.mjs";

const LIST_DETAIL_BASE = "https://ai.google.dev/gemini-api/docs/models/";
const THINKING_PAGE_URL = "https://ai.google.dev/gemini-api/docs/thinking.md";
const REASONING_EFFORT_LEVELS = ["none", "low", "medium", "high", "xhigh", "max"];

export async function parse(content, ctx) {
  const slugs = extractListIds(content);
  if (slugs.length > 0) {
    const effort = await fetchEffort(ctx);
    const models = {};
    for (const slug of slugs) {
      let detail;
      try {
        detail = await ctx.fetchText(LIST_DETAIL_BASE + slug);
      } catch (error) {
        ctx.warn?.(`google: failed to fetch detail page for ${slug}: ${error.message}`);
        continue;
      }
      const parsed = parseDetail(detail);
      if (Object.keys(parsed).length === 0) continue;
      // Multi-endpoint pages (e.g. gemini-omni-flash) name a concrete model
      // code; prefer it as the data key, fall back to the list-page slug.
      const id = parsed.id ?? slug;
      delete parsed.id;
      const levels = effort.get(id);
      if (levels) parsed.supportsReasoningEffort = levels;
      models[id] = parsed;
    }
    return models;
  }
  // The docs migrated to a JS-rendered AI Studio page: no <noscript> markdown,
  // but rendered text carries per-model cards ("Model code / Context / Max
  // output / Modalities"). parseCardText handles that shape (used when the
  // pipeline renders the SPA first, e.g. via Playwright).
  return parseCardText(content);
}

// Fetches the shared "Levels Supported" table once and maps model id ->
// canonical effort levels. Failures degrade to an empty map (no effort data).
async function fetchEffort(ctx) {
  const map = new Map();
  try {
    const md = await ctx.fetchText(THINKING_PAGE_URL);
    for (const [id, levels] of parseLevelsSupported(md)) map.set(id, levels);
  } catch (error) {
    ctx.warn?.(`google: failed to fetch thinking page: ${error.message}`);
  }
  return map;
}

// Extracts the entity-encoded markdown from the <noscript><pre> block and
// decodes it. Returns null when the block is absent (old-format page).
function extractNoscriptMarkdown(html) {
  const match = /<noscript>\s*<pre[^>]*>([\s\S]*?)<\/pre>\s*<\/noscript>/i.exec(html);
  return match ? decodeEntities(match[1]) : null;
}

// Yields the inner markdown of each `{% table variant="model" %}` block.
function* tableBlocks(md) {
  const re = /\{% table variant="model" %\}([\s\S]*?)\{% \/table %\}/g;
  let match;
  while ((match = re.exec(md)) !== null) yield match[1];
}

// Splits one table block into rows of cells. Rows are separated by `  ---`
// lines; cells are `* ` bullets indented exactly two spaces. Continuation
// lines (deeper indentation, e.g. 4-space bullets inside a cell value) stay
// part of the current cell.
function tableRows(block) {
  const rows = [];
  for (const rawRow of block.split(/^  ---$/m)) {
    const cells = rawRow
      .split(/\n {2}(?=\* )/)
      .map((cell) => cell.replace(/^\s*\* /, "").trim())
      .filter((cell) => cell.length > 0);
    if (cells.length > 0) rows.push(cells);
  }
  return rows;
}

// Returns the model detail-page slugs from the list page, in document order.
// Skips header rows and "(Shut down)" models; dedupes slugs that appear in
// multiple tables (e.g. "All Gemini 4 models" repeats the main rows).
export function extractListIds(html) {
  const md = extractNoscriptMarkdown(html);
  if (md === null) return [];
  const ids = [];
  const seen = new Set();
  for (const block of tableBlocks(md)) {
    for (const row of tableRows(block)) {
      const nameCell = row[0];
      if (nameCell === "Model" || /\(Shut down\)/i.test(nameCell)) continue;
      const slugMatch = /\]\(\/docs\/models\/([a-z0-9][a-z0-9.\-]*)\)/i.exec(nameCell);
      if (!slugMatch || seen.has(slugMatch[1])) continue;
      seen.add(slugMatch[1]);
      ids.push(slugMatch[1]);
    }
  }
  return ids;
}

// Parses one model detail page. Only fields present on the page are set;
// absent fields stay undefined so the merge keeps existing values.
// `id` is set when the page names a concrete model code; parse() uses it as
// the data key and removes it from the returned object.
export function parseDetail(html) {
  const md = extractNoscriptMarkdown(html);
  if (md === null) return {};
  const model = {};
  for (const block of tableBlocks(md)) {
    for (const row of tableRows(block)) {
      const label = cleanLabel(row[0]);
      const value = row[1] ?? "";
      if (label === "Model code") {
        // Multi-section pages (e.g. gemini-omni-flash lists 1.2 then 1.1)
        // repeat the row; the first section is the current model code.
        const code = firstBacktickCode(value);
        if (code && model.id === undefined) model.id = code;
      } else if (label === "Token limits" || label === "Limits" || label === "Audio limits") {
        const context = labelValue(value, "Context window") ?? labelValue(value, "Input token limit");
        const contextValue = context === null ? null : parseTokenValue(context);
        if (contextValue !== null) model.contextWindow = contextValue;
        const output = labelValue(value, "Max output") ?? labelValue(value, "Output token limit");
        const outputValue = output === null ? null : parseTokenValue(output);
        if (outputValue !== null) model.maxOutputTokens = outputValue;
      } else if (label === "Supported data types") {
        // Vision means image *input*; "Image generation" in Capabilities is
        // output-only and must not count.
        const input = labelValue(value, "Inputs") ?? labelValue(value, "Input");
        if (input !== null && /image/i.test(input)) {
          model.capabilities = { ...model.capabilities, vision: true };
        }
      } else if (label === "Capabilities") {
        // Merge into existing capabilities: the "Supported data types" row
        // (vision) may have been seen before this row.
        const capabilities = { ...model.capabilities };
        for (const { name, supported } of capabilityEntries(value)) {
          const key = CAPABILITY_MAP[name];
          if (key && !(key in capabilities)) capabilities[key] = supported;
        }
        if (Object.keys(capabilities).length > 0) model.capabilities = capabilities;
      }
    }
  }
  return model;
}

// Maps the "Capabilities" table names to data keys. Names without a
// counterpart in the data schema (audio, grounding, ...) are ignored.
const CAPABILITY_MAP = {
  "Function calling": "toolCalling",
  Thinking: "thinking",
};

// Strips `{% ... %}` tags, the `[[*]](/...)` sup links, markdown links
// (keeping the text) and collapses whitespace so label cells compare cleanly.
function cleanLabel(cell) {
  return cell
    .replace(/\{%[^%]*%\}/g, " ")
    .replace(/\[\[\*\]\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

// Returns the text following a `**Label**` marker inside a value cell, up to
// the next `**` marker or end of cell, or null when the label is absent.
function labelValue(value, label) {
  const re = new RegExp(`\\*\\*${label}[\\w ()-]*\\*\\*\\s*([^*]+)`, "i");
  const match = re.exec(value);
  return match ? match[1].trim() : null;
}

// Returns the first `code` span in a cell, or null.
function firstBacktickCode(value) {
  const match = /`([^`]+)`/.exec(value);
  return match ? match[1].trim() : null;
}

// Yields { name, supported } for each capability row: `**Name**](...){% badge
// ... type="supported|not-supported" %}`.
function* capabilityEntries(value) {
  const re = /\*\*([^*]+)\*\*\]\([^)]*\)[\s\S]*?\{% badge [^%]*?type="([^"]+)"/g;
  let match;
  while ((match = re.exec(value)) !== null) {
    yield { name: match[1].trim(), supported: match[2] === "supported" };
  }
}

// Parses the rendered AI Studio card layout (post-migration page): each model
// is a card of short lines — "Title / description / Model code / <id> /
// Context / <tokens> / Max output / <tokens> / Modalities / <types>".
// Used when the pipeline renders the JS page first (Playwright) and hands
// over document.body.innerText.
export function parseCardText(text) {
  const lines = String(text ?? "").split(/\r?\n/).map((line) => line.trim());
  const models = {};
  for (let i = 0; i < lines.length; i++) {
    if (lines[i] !== "Model code") continue;
    const id = nextNonEmpty(lines, i + 1);
    if (!id || !/^[a-z0-9][a-z0-9.\-]*$/.test(id)) continue;
    const model = {};
    let j = i + 1;
    while (j < lines.length && lines[j] !== "Model code" && lines[j] !== "Try in AI Studio") {
      const line = lines[j];
      if (line === "Context" || line === "Max output" || line === "Modalities") {
        const value = nextNonEmpty(lines, j + 1);
        if (value) {
          if (line === "Context") {
            const tokens = parseTokenValue(value.replace(/ tokens$/i, ""));
            if (tokens !== null) model.contextWindow = tokens;
          } else if (line === "Max output") {
            // "64K / 1M tokens" — take the first (standard) limit.
          const tokens = parseTokenValue(value.split(/\s*\/\s*/)[0].replace(/ tokens$/i, ""));
          if (tokens !== null) model.maxOutputTokens = tokens;
          } else {
            if (/image/i.test(value)) model.capabilities = { ...model.capabilities, vision: true };
            if (/text/i.test(value)) model.capabilities = { ...model.capabilities, toolCalling: true };
          }
        }
      }
      j += 1;
    }
    // Title: walk up from "Model code", skipping the multi-sentence description,
    // until a short line with no sentence punctuation — that's the card title.
    let title = null;
    for (let k = i - 1; k >= 0; k--) {
      const candidate = lines[k];
      if (!candidate) continue;
      if (candidate.length <= 40 && !/[.!?]/.test(candidate) && candidate !== "arrow_forward") {
        title = candidate;
        break;
      }
    }
    if (title) model.displayName = title;
    if (Object.keys(model).length > 0) models[id] = model;
  }
  return models;
}

function nextNonEmpty(lines, from) {
  for (let i = from; i < lines.length; i++) {
    if (lines[i]) return lines[i];
  }
  return null;
}

// Parses the "Levels Supported" pipe table from the thinking page markdown.
// Returns [modelId, canonicalLevels] pairs; rows without recognized levels
// (e.g. "No thinking") are skipped. `minimal` is dropped by the canonical
// filter.
export function parseLevelsSupported(md) {
  const results = [];
  const lines = md.split(/\r?\n/);
  let headerSeen = false;
  for (const line of lines) {
    if (!line.startsWith("|")) continue;
    const cells = line
      .split("|")
      .map((cell) => cell.trim())
      .filter((cell) => cell.length > 0);
    if (cells.length < 3) continue;
    if (!headerSeen) {
      if (cells[0].toLowerCase() === "model") headerSeen = true;
      continue;
    }
    if (/^[-: ]+$/.test(cells[0])) continue;
    const id = cells[0].replace(/\*\*/g, "").trim();
    if (!id.startsWith("gemini-")) continue;
    const levels = cells[2]
      .split(/[,，、]\s*/)
      .map((level) => level.trim().toLowerCase())
      .filter((level) => level.length > 0);
    const canonical = REASONING_EFFORT_LEVELS.filter((level) => levels.includes(level));
    if (canonical.length > 0) results.push([id, canonical]);
  }
  return results;
}
