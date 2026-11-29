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
import { parseTokenValue, splitCells, splitRows, splitTables } from "../lib.mjs";

const BASE = "https://help.aliyun.com";
const LINK_RE = /<a href="(\/zh\/model-studio\/[a-z0-9.\-]+)">([^<]+)<\/a>/g;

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
  return models;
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
