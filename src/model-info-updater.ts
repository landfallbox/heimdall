import { join } from "node:path";
import { applyModelInfo, type RemoteModelInfoData } from "./model-info.ts";
import type { Logger } from "./logger.ts";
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

// The validation schema lives in model-info-schema.ts (which does not import
// the generated model-info-data.ts) so data/model-info.json can be validated
// even when the generated file is missing. Re-exported for compatibility.
export { remoteModelInfoSchema, parseRemoteModelInfo } from "./model-info-schema.ts";
import { parseRemoteModelInfo } from "./model-info-schema.ts";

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

export function saveModelInfoCache(dataDir: string, data: RemoteModelInfoData): void {
  writeJsonCacheAtomic(join(dataDir, MODEL_INFO_CACHE_FILENAME), data);
}

export async function fetchRemoteModelInfo(url: string, timeoutMs = MODEL_INFO_FETCH_TIMEOUT_MS): Promise<RemoteModelInfoData> {
  return fetchRemoteJson(url, parseRemoteModelInfo, { timeoutMs, label: "Model info" });
}

export type RefreshModelInfoResult =
  | { status: "updated"; updatedAt: string; models: number }
  | { status: "unchanged"; updatedAt: string }
  | { status: "failed"; error: string };

type ModelInfoLogger = Pick<Logger, "info" | "warn">;

/**
 * Fetches the remote model info file and applies it when newer than the local
 * cache. The cache file is the sync point between the Router process and the
 * GUI; failures keep the previous cache and built-in metadata intact.
 */
export async function refreshModelInfo({ dataDir, logger, url = resolveModelInfoRemoteUrl() }: {
  dataDir: string;
  logger?: ModelInfoLogger;
  url?: string;
}): Promise<RefreshModelInfoResult> {
  const cache = loadModelInfoCache(dataDir);
  if (isPlaceholderGistValue(url)) {
    return { status: "unchanged", updatedAt: cache?.updatedAt ?? "" };
  }

  let data: RemoteModelInfoData;
  try {
    data = await fetchRemoteModelInfo(url);
  } catch (error) {
    const message = (error as Error).message || String(error);
    logger?.warn("model_info_remote_failed", { error: message });
    return { status: "failed", error: message };
  }

  if (cache && cache.updatedAt > data.updatedAt) {
    return { status: "unchanged", updatedAt: cache.updatedAt };
  }
  if (
    cache &&
    cache.updatedAt === data.updatedAt &&
    JSON.stringify(cache.models) === JSON.stringify(data.models)
  ) {
    return { status: "unchanged", updatedAt: cache.updatedAt };
  }

  // Save before mutating in-memory metadata so a cache-write failure leaves
  // the current metadata and the on-disk cache consistent.
  saveModelInfoCache(dataDir, data);
  const applied = applyModelInfo(data);
  logger?.info("model_info_remote_updated", {
    updatedAt: data.updatedAt,
    models: applied.applied,
  });
  return { status: "updated", updatedAt: data.updatedAt, models: applied.applied };
}

export function applyModelInfoCache(dataDir: string, logger?: ModelInfoLogger): void {
  const cache = loadModelInfoCache(dataDir);
  if (!cache) {
    return;
  }
  const applied = applyModelInfo(cache);
  logger?.info("model_info_cache_applied", {
    updatedAt: cache.updatedAt,
    models: applied.applied,
  });
}

/** Applies the cache immediately, then refreshes remotely on an interval. Returns a stop function. */
export function startModelInfoRefresh({ dataDir, logger, intervalMs = MODEL_INFO_REFRESH_INTERVAL_MS, url }: {
  dataDir: string;
  logger?: ModelInfoLogger;
  intervalMs?: number;
  url?: string;
}): () => void {
  applyModelInfoCache(dataDir);
  let stopped = false;
  let inFlight = false;

  const tick = async () => {
    if (stopped || inFlight) {
      return;
    }
    inFlight = true;
    try {
      await refreshModelInfo({ dataDir, logger, url });
    } catch (error) {
      logger?.warn("model_info_refresh_tick_failed", { error: (error as Error).message || String(error) });
    } finally {
      inFlight = false;
    }
  };

  void tick();
  const timer = setInterval(() => {
    void tick();
  }, intervalMs);
  timer.unref?.();

  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
