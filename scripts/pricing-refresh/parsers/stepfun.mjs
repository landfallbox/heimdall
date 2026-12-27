// Parser for https://platform.stepfun.com/docs/zh/guides/pricing/details.md
//
// The page is markdown with several pipe-tables. Only the "文本与多模态模型"
// table is token-priced (4 columns historically: Model ID / 输入价格（缓存未命中） /
// 输入价格（缓存命中） / 输出价格; 5 columns since Dec 2026 adding 计费时段 for
// peak/off-peak rows such as deepseek-v4.1-flash). The voice and value-added
// tables bill per call / character / hour and are skipped.
import { parsePrice, splitMarkdownTables } from "../lib.mjs";

export async function parse(content) {
  const models = {};
  const tieredByPeriod = new Map(); // id -> { peak?: Pricing, offPeak?: Pricing }

  for (const table of splitMarkdownTables(content)) {
    if (table.length < 2) continue;
    const header = table[0];
    const inputCol = header.findIndex((h) => /缓存未命中/.test(h ?? ""));
    const cachedCol = header.findIndex((h) => /缓存命中/.test(h ?? ""));
    const outputCol = header.findIndex((h) => /输出价格/.test(h ?? ""));
    const periodCol = header.findIndex((h) => /计费时段/.test(h ?? ""));
    // Skip the realtime-audio table (5 columns ending with `状态`) so only
    // the text & multimodal pricing table is scraped.
    if (header.some((h) => /状态/.test(h ?? ""))) continue;
    if (inputCol === -1 || cachedCol === -1 || outputCol === -1) continue;

    for (const row of table.slice(1)) {
      const id = (row[0] ?? "").replace(/`/g, "").trim();
      if (!id) continue;
      const input = parsePrice(row[inputCol]);
      const cached = parsePrice(row[cachedCol]);
      const output = parsePrice(row[outputCol]);
      if (input == null || output == null) continue;
      const pricing = {
        currency: "CNY",
        inputPerMillion: input,
        cachedInputPerMillion: cached,
        outputPerMillion: output,
      };
      const period = periodCol >= 0 ? String(row[periodCol] ?? "").trim() : "";
      if (/高峰/.test(period)) {
        const entry = tieredByPeriod.get(id) ?? {};
        entry.peak = pricing;
        tieredByPeriod.set(id, entry);
      } else if (/低谷/.test(period)) {
        const entry = tieredByPeriod.get(id) ?? {};
        entry.offPeak = pricing;
        tieredByPeriod.set(id, entry);
      } else {
        models[id] = pricing;
      }
    }
  }

  for (const [id, entry] of tieredByPeriod) {
    if (entry.peak && entry.offPeak) {
      models[id] = { peak: entry.peak, offPeak: entry.offPeak };
    } else if (!models[id]) {
      models[id] = entry.peak ?? entry.offPeak;
    }
  }
  return models;
}
