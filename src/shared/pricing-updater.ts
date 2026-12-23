import { join } from "node:path";
import {
  GIST_OWNER,
  PRICING_GIST_FILENAME,
  PRICING_GIST_ID,
  buildGistRawUrl,
  fetchRemoteJson,
  isPlaceholderGistValue,
  readJsonCache,
  resolveRemoteSourceUrl,
  writeJsonCacheAtomic,
} from "./remote-sources.ts";
import { type RemotePricingData } from "./usage.ts";

export const PRICING_CACHE_FILENAME = "pricing-cache.json";
export const PRICING_REMOTE_URL = buildGistRawUrl(GIST_OWNER, PRICING_GIST_ID, PRICING_GIST_FILENAME);
export const PRICING_REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1000;
const PRICING_FETCH_TIMEOUT_MS = 8000;

export { parseRemotePricing, remotePricingSchema, validateRemotePricing } from "./pricing-schema.ts";
import { parseRemotePricing } from "./pricing-schema.ts";

export function resolvePricingRemoteUrl(): string {
  return resolveRemoteSourceUrl("HEIMDALL_PRICING_URL", PRICING_REMOTE_URL);
}

export function loadPricingCache(dataDir: string): RemotePricingData | null {
  return readJsonCache(join(dataDir, PRICING_CACHE_FILENAME), parseRemotePricing);
}

/** @internal Test/tooling seam: the router owns cache writes at runtime. */
export function savePricingCache(dataDir: string, data: RemotePricingData): void {
  writeJsonCacheAtomic(join(dataDir, PRICING_CACHE_FILENAME), data);
}

/** Fetches and validates the remote pricing file (used by tests and tools). */
export async function fetchRemotePricing(url: string, timeoutMs = PRICING_FETCH_TIMEOUT_MS): Promise<RemotePricingData> {
  return fetchRemoteJson(url, parseRemotePricing, { timeoutMs, label: "Pricing" });
}

// The refresh pipeline (fetch, merge and cache write) lives in
// heimdall-router; the main process only reads the cache written by the
// router, so the cache file stays a single-writer artifact (spec §5.1).
