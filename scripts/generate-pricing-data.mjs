// Validates and refreshes data/pricing.json, the single language-neutral source
// of truth for bundled offline pricing shared by TS and Rust.
//
// Usage:
//   node scripts/generate-pricing-data.mjs              # validate data/pricing.json
//   node scripts/generate-pricing-data.mjs --check      # validate (used by `npm run check`)
//   node scripts/generate-pricing-data.mjs --from-gist  # pull latest pricing.json from Gist first
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseRemotePricing, validateRemotePricing } from "../src/shared/pricing-updater.ts";
import { PRICING_GIST_FILENAME, PRICING_GIST_ID } from "../src/shared/remote-sources.ts";
import { fetchGistFile } from "./gist-client.mjs";
import { formatPricing } from "./pricing-refresh/lib.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const sourcePath = join(root, "data", "pricing.json");
const EXPECTED_CATALOG_KEYS = ["openai", "deepseek", "anthropic", "google", "kimi", "glm", "mimo", "minimax", "stepfun", "qwen", "sensenova", "volcengine", "meta", "xai"];

if (process.argv.includes("--from-gist")) {
  const gistId = String(process.env.PRICING_GIST_ID || PRICING_GIST_ID).trim();
  const token = String(process.env.GIST_TOKEN || process.env.GH_TOKEN || "").trim();
  const content = await fetchGistFile({ gistId, filename: PRICING_GIST_FILENAME, token });
  if (content === null) {
    throw new Error(`Gist ${gistId} does not contain ${PRICING_GIST_FILENAME}.`);
  }
  const validated = validateRemotePricing(JSON.parse(content));
  writeFileSync(sourcePath, formatPricing(validated), "utf8");
  console.log(`Synced data/pricing.json from Gist ${gistId}.`);
}

const data = parseRemotePricing(JSON.parse(readFileSync(sourcePath, "utf8")));
const keys = Object.keys(data.catalogs).sort();
const expected = [...EXPECTED_CATALOG_KEYS].sort();
if (keys.join(",") !== expected.join(",")) {
  console.error(`data/pricing.json catalogs [${keys.join(", ")}] do not match the built-in catalog keys [${expected.join(", ")}].`);
  process.exit(1);
}
console.log(`data/pricing.json is valid (${keys.length} catalogs).`);
