// Parser for https://platform.claude.com/docs/en/models/overview.
//
// The overview page is a single table whose first column holds the row labels
// ("Claude API ID", "Context window", "Max output", "Thinking", ...). One
// table column is one model; the header cell of each column carries the model
// display name in an <a> tag.
//
// Reasoning effort is not on the overview page. It comes from the Effort docs
// page (markdown): the frontmatter `supportedModels` lists every API id that
// accepts the effort parameter (which all support the base low/medium/high
// levels), and the "Effort levels" table's max/xhigh rows list, by display
// name, which models additionally reach those higher levels.
import { parseTokenValue, splitCells, splitRows, splitTables, stripHtml } from "../lib.mjs";

const REASONING_EFFORT_LEVELS = ["none", "low", "medium", "high", "xhigh", "max"];
// Every model in `supportedModels` accepts these; xhigh/max are per-model.
const BASE_EFFORT_LEVELS = ["low", "medium", "high"];
const EFFORT_PAGE_URL = "https://platform.claude.com/docs/en/build-with-claude/effort.md";

export async function parse(content, ctx) {
  const tables = splitTables(content);
  if (tables.length === 0) return {};

  const rows = splitRows(tables[0]).map(splitCells);
  const byLabel = new Map();
  for (const cells of rows) {
    if (cells.length === 0) continue;
    byLabel.set(cells[0].text, cells.slice(1));
  }

  // Model columns: header cells hold the display name, the "Claude API ID"
  // row holds the id; both are aligned by column index.
  const headerCells = (rows[0] ?? []).slice(1);
  const names = headerCells.map((cell) => extractDisplayName(cell?.html));
  const idCells = byLabel.get("Claude API ID") ?? [];
  const contextCells = byLabel.get("Context window") ?? [];
  const outputCells = byLabel.get("Max output") ?? [];
  const thinkingCells = byLabel.get("Thinking") ?? [];

  const effort = await fetchEffort(ctx);

  const models = {};
  for (let i = 0; i < idCells.length; i++) {
    const id = idCells[i].text;
    if (!id) continue;
    const model = {};
    const contextWindow = parseTokenValue(contextCells[i]?.text);
    if (contextWindow !== null) model.contextWindow = contextWindow;
    const maxOutputTokens = parseTokenValue(outputCells[i]?.text);
    if (maxOutputTokens !== null) model.maxOutputTokens = maxOutputTokens;
    if (isAffirmative(thinkingCells[i]?.text)) model.capabilities = { thinking: true };
    const levels = effort.levelsFor(id, names[i]);
    if (levels.length > 0) model.supportsReasoningEffort = levels;
    models[id] = model;
  }
  return models;
}

// Fetch and reduce the Effort page into per-model level lookups. A missing
// ctx, a fetch failure, or an empty frontmatter degrades to "no effort"
// rather than failing the whole vendor.
async function fetchEffort(ctx) {
  const empty = { levelsFor: () => [] };
  if (!ctx?.fetchText) return empty;

  let markdown;
  try {
    markdown = await ctx.fetchText(EFFORT_PAGE_URL);
  } catch (error) {
    ctx.warn(`failed to fetch effort page: ${error.message}`);
    return empty;
  }

  const supported = new Set(extractSupportedModels(markdown));
  const levelNames = parseEffortLevelRows(markdown);
  const xhighNames = new Set(levelNames.xhigh ?? []);
  const maxNames = new Set(levelNames.max ?? []);
  if (supported.size === 0) ctx.warn("no supportedModels found in effort page frontmatter");

  return {
    levelsFor(apiId, displayName) {
      if (!supported.has(apiId)) return [];
      const levels = new Set(BASE_EFFORT_LEVELS);
      if (xhighNames.has(displayName)) levels.add("xhigh");
      if (maxNames.has(displayName)) levels.add("max");
      return REASONING_EFFORT_LEVELS.filter((level) => levels.has(level));
    },
  };
}

// The header cell nests the display name in an <a> tag, followed by a
// description <span>; take the link text only.
function extractDisplayName(cellHtml) {
  if (!cellHtml) return "";
  const aMatch = /<a\b[^>]*>([\s\S]*?)<\/a>/.exec(cellHtml);
  return stripHtml(aMatch ? aMatch[1] : cellHtml).trim();
}

// Frontmatter `supportedModels:` is a block list of API ids; collect the list
// items until the next non-list key.
function extractSupportedModels(markdown) {
  const ids = [];
  let inList = false;
  for (const line of markdown.split(/\r?\n/)) {
    if (!inList) {
      if (/^\s*supportedModels:\s*$/.test(line)) inList = true;
      continue;
    }
    const match = /^\s*-\s*(\S+)/.exec(line);
    if (match) ids.push(match[1]);
    else if (line.trim() !== "") break;
  }
  return ids;
}

// The "Effort levels" markdown table: level | description | use case. Only the
// max/xhigh rows carry an "Available on <display names>" list; return those
// lists keyed by level.
function parseEffortLevelRows(markdown) {
  const result = {};
  for (const rawLine of markdown.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("|")) continue;
    const cells = line.split("|").slice(1, -1).map((cell) => cell.trim());
    if (cells.length < 2) continue;
    const level = cells[0].replace(/`/g, "").trim().toLowerCase();
    if (!level || /^-+$/.test(level) || level === "level") continue;
    // The "Available on <display names>" list sits in the Use case column, not
    // the Description column, so scan every cell for it.
    const availableCell = cells.find((cell) => /Available on /.test(cell));
    if (!availableCell) continue;
    const availableMatch = /Available on (.+)$/.exec(availableCell);
    if (availableMatch) {
      result[level] = availableMatch[1]
        .replace(/\.\s*$/, "")
        // English lists join with ", " and, for two items, a bare " and "
        // (e.g. "A and B"), so split on either separator.
        .split(/,\s*(?:and\s+)?|\s+and\s+/)
        .map((name) => name.trim())
        .filter(Boolean);
    }
  }
  return result;
}

// The Thinking cell is parsed, not just checked for presence: an explicit
// negative ("No", "Not supported", ...) means the model does not support
// thinking, while any other non-empty value (e.g. "Adaptive") is treated as
// supported.
const THINKING_NEGATIVE_RE = /\b(no|not supported|unsupported|disabled|none|without)\b/i;

function isAffirmative(text) {
  const value = (text ?? "").trim();
  if (!value) return false;
  return !THINKING_NEGATIVE_RE.test(value);
}
