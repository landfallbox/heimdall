import { join } from "node:path";
import { type RemoteModelInfoData } from "./model-info.ts";
import {
  GIST_OWNER,
  MODEL_INFO_GIST_FILENAME,
  MODEL_INFO_GIST_ID,
  buildGistRawUrl,
  fetchRemoteJson,
  isPlaceholderGistValue,
  readJsonCache,
  resolveRemoteSourceUrl,
  writeJsonCacheAtomic,
} from "./remote-sources.ts";

// The validation schema lives in model-info-schema.ts (without the JSON
// catalog import) so data/model-info.json can be validated independently.
// Re-exported for compatibility.
export { remoteModelInfoSchema, parseRemoteModelInfo } from "./model-info-schema.ts";
import { parseRemoteModelInfo } from "./model-info-schema.ts";

// The cache refresh loop runs inside heimdall-router; the main process only
// reads `model-info-cache.json` written by the router (spec §5.1).

export const MODEL_INFO_CACHE_FILENAME = "model-info-cache.json";
export const MODEL_INFO_REMOTE_URL = buildGistRawUrl(GIST_OWNER, MODEL_INFO_GIST_ID, MODEL_INFO_GIST_FILENAME);
export const MODEL_INFO_REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1000;
const MODEL_INFO_FETCH_TIMEOUT_MS = 8000;

export function resolveModelInfoRemoteUrl(): string {
  return resolveRemoteSourceUrl("HEIMDALL_MODEL_INFO_URL", MODEL_INFO_REMOTE_URL);
}

export function loadModelInfoCache(dataDir: string): RemoteModelInfoData | null {
  return readJsonCache(join(dataDir, MODEL_INFO_CACHE_FILENAME), parseRemoteModelInfo);
}

/** @internal Test/tooling seam: the router owns cache writes at runtime. */
export function saveModelInfoCache(dataDir: string, data: RemoteModelInfoData): void {
  writeJsonCacheAtomic(join(dataDir, MODEL_INFO_CACHE_FILENAME), data);
}

/** Fetches and validates the remote model info file (used by tests and tools). */
export async function fetchRemoteModelInfo(url: string, timeoutMs = MODEL_INFO_FETCH_TIMEOUT_MS): Promise<RemoteModelInfoData> {
  return fetchRemoteJson(url, parseRemoteModelInfo, { timeoutMs, label: "Model info" });
}

// The refresh pipeline (fetch, merge and cache write) lives in
// heimdall-router; the main process only reads the cache written by the
// router, so the cache file stays a single-writer artifact (spec §5.1).
