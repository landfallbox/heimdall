// Parser for https://help.aliyun.com/zh/model-studio/model-list-text-generation
// (index page) plus the per-model detail pages (server-rendered HTML).
//
// The index page is a SPA, but the server-rendered HTML carries a sidebar of
// plain links like <a href="/zh/model-studio/qwen3-8-27b">qwen3.8-27b</a>.
// The link text is the model id; the href slug is the detail page path.
//
// Detail pages (content is rendered twice) carry:
//   - a capabilities table (能力项/支持情况, 4 columns):
//     输入模态 (Image/Video) -> vision, Function Calling -> toolCalling
//   - a context-limits table (参数/值, 4 columns, has a 上下文长度 row):
//     上下文长度 -> contextWindow, 最大输出长度 -> maxOutputTokens,
//     （思考模式下）/最大思维链长度 rows -> thinking
// RPM/TPM tables are also 参数/值 but lack a 上下文长度 row, so they are
// skipped.
//
// Reasoning effort comes from the OpenAI-responses API page
// (qwen-api-via-openai-responses): a per-model table (模型/支持的档位/
// 其余档位的映射) lists the effort levels each model accepts. Models absent
// from the table (e.g. the 3.5/3.6/3.7 series) use thinking_budget instead
// and get no effort. The page renders its content twice (a JSON blob and
// the rendered HTML), so the first parsed copy wins.
import { parseTokenValue, splitCells, splitRows, splitTables } from "../lib.mjs";

const BASE = "https://help.aliyun.com";
const LINK_RE = /<a href="(\/zh\/model-studio\/[a-z0-9.\-]+)">([^<]+)<\/a>/g;
const EFFORT_PAGE_URL = `${BASE}/zh/model-studio/qwen-api-via-openai-responses`;
const REASONING_EFFORT_LEVELS = ["none", "low", "medium", "high", "xhigh", "max"];

export async function parse(content, ctx) {
  // id -> href path, first occurrence wins (the sidebar lists each model
  // once). The href is already the full detail-page path.
  const entries = new Map();
  for (const m of content.matchAll(LINK_RE)) {
    const href = m[1];
    const id = m[2].trim();
    if (id.startsWith("qwen") && !entries.has(id)) entries.set(id, href);
  }

  const models = {};
  for (const [id, href] of entries) {
    const url = `${BASE}${href}`;
    let detail;
    try {
      detail = await ctx.fetchText(url);
    } catch (error) {
      ctx.warn?.(`qwen: failed to fetch detail page ${url}: ${error.message}`);
      continue;
    }
    const model = parseDetail(detail);
    if (model) models[id] = model;
  }

  const effort = await fetchEffort(ctx);
  for (const [id, levels] of effort) {
    if (models[id] && levels.length > 0) models[id].supportsReasoningEffort = levels;
  }
  return models;
}

// Fetch and reduce the per-model effort table. A missing ctx, a fetch
// failure, or an unparseable table degrades to "no effort" rather than
// failing the whole vendor.
async function fetchEffort(ctx) {
  const empty = new Map();
  if (!ctx?.fetchText) return empty;

  let html;
  try {
    html = await ctx.fetchText(EFFORT_PAGE_URL);
  } catch (error) {
    ctx.warn?.(`qwen: failed to fetch reasoning effort page: ${error.message}`);
    return empty;
  }

  const levels = parseEffortTable(html);
  if (levels.size === 0) ctx.warn?.("qwen: no per-model reasoning effort table found");
  return levels;
}

// The per-model table has a 支持的档位 header. Each row lists the model
// ids (backticked, 、-separated) in the first cell and the accepted levels
// (backticked, with a （默认） marker on the default) in the second. Rows
// also cover third-party models hosted on Bailian (deepseek-*, glm-*);
// callers match against their own scraped ids. Returns a Map of model id
// -> canonical effort levels.
export function parseEffortTable(html) {
  const levels = new Map();
  for (const table of splitTables(html)) {
    const rows = splitRows(table).map((row) => splitCells(row));
    if (rows.length < 2) continue;
    const header = rows[0].map((cell) => cell.text);
    if (!header.some((text) => text.includes("支持的档位"))) continue;

    for (const cells of rows.slice(1)) {
      if (cells.length < 2) continue;
      // Model ids and levels are <code>-wrapped (、-separated).
      const ids = [...cells[0].html.matchAll(/<code[^>]*>([^<]+)<\/code>/g)].map((m) => m[1]);
      const found = [...cells[1].html.matchAll(/<code[^>]*>([^<]+)<\/code>/g)]
        .map((m) => m[1])
        .filter((level) => REASONING_EFFORT_LEVELS.includes(level));
      if (ids.length === 0 || found.length === 0) continue;
      const canonical = REASONING_EFFORT_LEVELS.filter((level) => found.includes(level));
      for (const id of ids) if (!levels.has(id)) levels.set(id, canonical);
    }
  }
  return levels;
}

export function parseDetail(html) {
  const model = {};
  const capabilities = {};
  // Detail pages list per-region capability tables (华北2/北京 is the base
  // region, other regions are variants with reduced features) and render the
  // whole content twice. First table of each kind wins.
  let hasCapabilityTable = false;
  let hasContextTable = false;

  for (const table of splitTables(html)) {
    const rows = splitRows(table).map((row) => splitCells(row));
    if (rows.length === 0) continue;
    const header = rows[0].map((cell) => cell.text);

    // Capabilities table: header contains 能力项.
    if (header.some((text) => text.includes("能力项"))) {
      if (hasCapabilityTable) continue;
      hasCapabilityTable = true;
      for (const cells of rows.slice(1)) {
        for (let i = 0; i + 1 < cells.length; i += 2) {
          const label = cells[i].text;
          const value = cells[i + 1].text;
          if (label === "输入模态") {
            capabilities.vision = /image|video/i.test(value);
          } else if (label === "Function Calling") {
            capabilities.toolCalling = value === "支持";
          }
        }
      }
      continue;
    }

    // Context-limits table: 参数/值 header and a 上下文长度 row (RPM/TPM
    // tables are also 参数/值 but lack the row).
    const isContextTable =
      header.includes("参数") &&
      header.includes("值") &&
      rows.some((cells) => cells.some((cell) => cell.text === "上下文长度"));
    if (!isContextTable || hasContextTable) continue;
    hasContextTable = true;

    for (const cells of rows.slice(1)) {
      for (let i = 0; i + 1 < cells.length; i += 2) {
        const label = cells[i].text;
        const value = cells[i + 1].text;
        if (label === "上下文长度") {
          model.contextWindow = parseTokenValue(value);
        } else if (label === "最大输出长度") {
          model.maxOutputTokens = parseTokenValue(value);
        } else if (/思考模式下|最大思维链长度/.test(label)) {
          capabilities.thinking = true;
        }
      }
    }
  }

  // A context table without any thinking-mode rows means the model does not
  // support thinking. Omitted when no context table is present at all.
  if (hasContextTable && capabilities.thinking === undefined) {
    capabilities.thinking = false;
  }
  if (Object.keys(capabilities).length > 0) model.capabilities = capabilities;
  return model;
}
