// Parser for https://platform.kimi.ai/docs/models.md (static markdown).
//
// Only the "## Multi-modal Model" table is current; the "## Deprecated Models"
// section is skipped entirely. Context window comes from the description text
// ("1M-token context window", "Context 256k").
//
// Reasoning effort is not on the models page. It comes from the API
// models-overview page, whose "Parameter Comparison" table has one column
// per model (the K3 series column covers several models) and a
// `reasoning_effort` row listing the accepted values.
import { parseTokenValue } from "../lib.mjs";

const REASONING_EFFORT_LEVELS = ["none", "low", "medium", "high", "xhigh", "max"];
const MODELS_OVERVIEW_URL = "https://platform.kimi.ai/docs/api/models-overview.md";

export async function parse(content, ctx) {
  // Cut off the deprecated section so its table rows are never considered.
  const deprecatedIndex = content.search(/^##\s+Deprecated Models/m);
  const section = deprecatedIndex === -1 ? content : content.slice(0, deprecatedIndex);

  const models = {};
  const rowRe = /^\|\s*`([^`]+)`\s*\|\s*([^|]+?)\s*\|\s*$/gm;
  let match;
  while ((match = rowRe.exec(section)) !== null) {
    const id = match[1].trim();
    const description = match[2].trim();
    if (!id || description.toLowerCase() === "deprecated") continue;

    const model = {};
    const contextWindow = extractContextWindow(description);
    if (contextWindow !== null) model.contextWindow = contextWindow;

    const capabilities = {};
    if (/visual understanding|visual and text input|vision/i.test(description)) {
      capabilities.vision = true;
    }
    if (/thinking/i.test(description)) {
      capabilities.thinking = true;
    }
    if (Object.keys(capabilities).length > 0) model.capabilities = capabilities;
    models[id] = model;
  }

  const effort = await fetchEffort(ctx);
  for (const [id, levels] of effort) {
    if (models[id] && levels.length > 0) models[id].supportsReasoningEffort = levels;
  }
  return models;
}

// Fetch and reduce the models-overview page into a per-model level lookup. A
// missing ctx, a fetch failure, or an unparseable table degrades to "no
// effort" rather than failing the whole vendor.
async function fetchEffort(ctx) {
  const empty = new Map();
  if (!ctx?.fetchText) return empty;

  let markdown;
  try {
    markdown = await ctx.fetchText(MODELS_OVERVIEW_URL);
  } catch (error) {
    ctx.warn?.(`kimi: failed to fetch models-overview page: ${error.message}`);
    return empty;
  }

  const levels = parseParameterComparison(markdown);
  if (levels.size === 0) ctx.warn?.("kimi: no reasoning effort found in models-overview page");
  return levels;
}

// The "Parameter Comparison" table has one column per model. The K3 series
// column covers several models named in the intro sentence; every other
// column is a single model id. Returns a Map of model id -> canonical effort
// levels.
function parseParameterComparison(markdown) {
  const levels = new Map();
  const lines = markdown.split(/\r?\n/);
  let header = null;
  let effortRow = null;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line.startsWith("|")) continue;
    const cells = line.split("|").slice(1, -1).map((cell) => cell.trim());
    if (cells.length < 3) continue;
    if (cells[0] === "Parameter") header = cells;
    else if (cells[0].replace(/`/g, "").trim() === "reasoning_effort" && header) effortRow = cells;
  }
  if (!header || !effortRow) return levels;

  // The K3 series ids are the backticked ids in the "applies to ..." clause.
  // The clause ends at the first ". " (period + space); the following sentence
  // names other models (e.g. the -highspeed twin of kimi-k2.7-code) that must
  // not be mapped to the K3 column. Dots inside model ids are never followed
  // by a space, so ". " is a safe sentence boundary (unlike a bare period).
  const k3Clause = /applies to\s+([^\n]*?)(?:\.\s|$)/m.exec(markdown);
  const k3Ids = k3Clause ? [...k3Clause[1].matchAll(/`([^`]+)`/g)].map((m) => m[1]) : [];
  for (let i = 1; i < header.length; i++) {
    // Values are quoted: `"low"` / `"high"` / `"max"` (default `"max"`).
    const found = effortRow[i]
      .split(/[`"\/]/)
      .map((level) => level.trim().toLowerCase())
      .filter((level) => REASONING_EFFORT_LEVELS.includes(level));
    if (found.length === 0) continue;
    const canonical = REASONING_EFFORT_LEVELS.filter((level) => found.includes(level));
    const column = header[i].replace(/`/g, "").trim();
    if (column.toLowerCase().includes("k3 series")) {
      for (const id of k3Ids) levels.set(id, canonical);
    } else {
      levels.set(column, canonical);
    }
  }
  return levels;
}

// "a 1M-token context window" -> 1M; "Context 256k" -> 256k.
function extractContextWindow(description) {
  const tokenMatch = /(\d+(?:\.\d+)?\s*[kKmM])\s*-?\s*token/i.exec(description);
  if (tokenMatch) return parseTokenValue(tokenMatch[1]);
  const contextMatch = /context\s+(\d+(?:\.\d+)?\s*[kKmM])/i.exec(description);
  if (contextMatch) return parseTokenValue(contextMatch[1]);
  return null;
}
