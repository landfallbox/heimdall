// Parser for https://mimo.mi.com/static/docs/quick-start/summary/model.md
// (static markdown with embedded HTML tables).
//
// Only the "### Text Generation Model" table is parsed; the ASR, TTS and
// Quick Selection tables are skipped (chat-only scope). The first data row
// lists two model ids in one cell and carries a rowspan="2" capability cell
// that the second row inherits.
//
// Reasoning effort comes from the responses API doc
// (https://mimo.mi.com/static/docs/api/chat/responses-post.md): the effort
// field's description lists the applicable model ids and the available
// options (none, minimal, low, medium, high, xhigh, max, ultra). Only the
// canonical levels are kept; minimal maps to low, ultra maps to high.
import { parseTokenValue, splitCells, splitRows, splitTables } from "../lib.mjs";

const EFFORT_PAGE_URL = "https://mimo.mi.com/static/docs/api/chat/responses-post.md";
const REASONING_EFFORT_LEVELS = ["none", "low", "medium", "high", "xhigh", "max"];

export async function parse(content, ctx) {
  const section = textGenerationSection(content);
  const tables = splitTables(section);
  if (tables.length === 0) throw new Error("no table found in Text Generation section");
  // Turn <br /> into spaces so multi-line cells read as flat text.
  const table = tables[0].replace(/<br\s*\/?>/gi, " ");

  const models = {};
  // Columns still occupied by a rowspan cell from an earlier row.
  const inherited = new Map(); // column -> { text, remaining }
  for (const row of splitRows(table)) {
    if (row.includes("<th")) continue; // header row
    const cells = splitCells(row);
    const grid = new Array(4).fill("");
    let ci = 0;
    for (let col = 0; col < 4; col++) {
      const pending = inherited.get(col);
      if (pending) {
        grid[col] = pending.text;
        pending.remaining -= 1;
        if (pending.remaining <= 0) inherited.delete(col);
      } else if (ci < cells.length) {
        const cell = cells[ci++];
        grid[col] = cell.text;
        if (cell.rowspan > 1) inherited.set(col, { text: cell.text, remaining: cell.rowspan - 1 });
      }
    }
    const ids = extractIds(grid[0]);
    if (ids.length === 0) continue;
    const model = buildModel(grid[1], grid[2]);
    for (const id of ids) models[id] = model;
  }

  const effort = await fetchEffort(ctx);
  for (const [id, levels] of effort) {
    if (models[id] && levels.length > 0) models[id].supportsReasoningEffort = levels;
  }
  return models;
}

// Fetch and reduce the responses API doc into a per-model level lookup. A
// missing ctx, a fetch failure, or an unparseable schema degrades to "no
// effort" rather than failing the whole vendor.
async function fetchEffort(ctx) {
  const empty = new Map();
  if (!ctx?.fetchText) return empty;

  let markdown;
  try {
    markdown = await ctx.fetchText(EFFORT_PAGE_URL);
  } catch (error) {
    ctx.warn?.(`mimo: failed to fetch responses API doc: ${error.message}`);
    return empty;
  }

  const levels = parseEffortSchema(markdown);
  if (levels.size === 0) ctx.warn?.("mimo: no reasoning effort found in responses API doc");
  return levels;
}

// The effort field appears once as `"name": "effort"`; its description
// names the applicable models in <code> tags and ends with an
// "Available options:" list of <code>-wrapped values. Returns a Map of
// model id -> canonical effort levels.
function parseEffortSchema(markdown) {
  const levels = new Map();
  const start = markdown.indexOf('"name": "effort"');
  if (start === -1) return levels;
  const end = markdown.indexOf('"name":', start + '"name": "effort"'.length);
  const block = markdown.slice(start, end === -1 ? undefined : end);
  const optionsIndex = block.indexOf("Available options:");
  if (optionsIndex === -1) return levels;

  const options = [...block.slice(optionsIndex).matchAll(/<code[^>]*>([^<]+)<\/code>/g)].map((m) => m[1]);
  const canonical = REASONING_EFFORT_LEVELS.filter((level) => options.includes(level));
  if (canonical.length === 0) return levels;

  for (const m of block.matchAll(/<code[^>]*>(mimo-[^<]+)<\/code>/g)) {
    levels.set(m[1], canonical);
  }
  return levels;
}

// The section runs from the "### Text Generation Model" heading to the next
// "###" heading (ASR).
function textGenerationSection(content) {
  const heading = /^###\s+Text Generation Model\s*$/m.exec(content);
  if (!heading) throw new Error("Text Generation Model section not found");
  const rest = content.slice(heading.index + heading[0].length);
  const next = rest.search(/^###\s/m);
  return next === -1 ? rest : rest.slice(0, next);
}

// Backtick-quoted model ids in the first cell (a cell may list several).
function extractIds(cellText) {
  const ids = [];
  const re = /`([^`]+)`/g;
  let match;
  while ((match = re.exec(cellText)) !== null) {
    const id = match[1].trim();
    if (id && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

// Build the model entry from the Capability Support and Length Limit cells.
function buildModel(capabilityText, lengthText) {
  const model = {};
  const context = /context window:\s*([\d.,]+[kKmM]?)/i.exec(lengthText);
  if (context) {
    const value = parseTokenValue(context[1]);
    if (value !== null) model.contextWindow = value;
  }
  const output = /maximum output:\s*([\d.,]+[kKmM]?)/i.exec(lengthText);
  if (output) {
    const value = parseTokenValue(output[1]);
    if (value !== null) model.maxOutputTokens = value;
  }
  const capabilities = {};
  if (/full-modal understanding|vision/i.test(capabilityText)) capabilities.vision = true;
  if (/deep thinking|thinking/i.test(capabilityText)) capabilities.thinking = true;
  if (/function call|tool calling/i.test(capabilityText)) capabilities.toolCalling = true;
  if (Object.keys(capabilities).length > 0) model.capabilities = capabilities;
  return model;
}
