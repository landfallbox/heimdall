// Validates and refreshes data/model-info.json, the single language-neutral
// source of truth for bundled offline model metadata shared by TS and Rust.
//
// Usage:
//   node scripts/generate-model-info-data.mjs              # validate data/model-info.json
//   node scripts/generate-model-info-data.mjs --check      # validate (used by `npm run check`)
//   node scripts/generate-model-info-data.mjs --from-gist  # pull latest model-info.json from Gist first
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseRemoteModelInfo } from "../src/shared/model-info-schema.ts";
import { MODEL_INFO_GIST_FILENAME, MODEL_INFO_GIST_ID } from "../src/shared/remote-sources.ts";
import { fetchGistFile } from "./gist-client.mjs";
import { formatModelInfo } from "./model-info-refresh/lib.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const sourcePath = join(root, "data", "model-info.json");

if (process.argv.includes("--from-gist")) {
  const gistId = String(process.env.MODEL_INFO_GIST_ID || MODEL_INFO_GIST_ID).trim();
  const token = String(process.env.GIST_TOKEN || process.env.GH_TOKEN || "").trim();
  const content = await fetchGistFile({ gistId, filename: MODEL_INFO_GIST_FILENAME, token });
  if (content === null) {
    throw new Error(`Gist ${gistId} does not contain ${MODEL_INFO_GIST_FILENAME}.`);
  }
  const validated = parseRemoteModelInfo(JSON.parse(content));
  writeFileSync(sourcePath, formatModelInfo(validated), "utf8");
  console.log(`Synced data/model-info.json from Gist ${gistId}.`);
}

const data = parseRemoteModelInfo(JSON.parse(readFileSync(sourcePath, "utf8")));
console.log(`data/model-info.json is valid (${Object.keys(data.models).length} models).`);
