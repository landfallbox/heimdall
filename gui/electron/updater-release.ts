import { fetchWithProxy } from "../../src/shared/proxy.ts";

const GITHUB_REPO = "landfallbox/heimdall";
export const REPO_URL = `https://github.com/${GITHUB_REPO}`;
export const RELEASES_URL = `https://github.com/${GITHUB_REPO}/releases/latest`;
const LATEST_YML_URL = `https://github.com/${GITHUB_REPO}/releases/latest/download/latest.yml`;
export const LATEST_RELEASE_API_URL = `https://api.github.com/repos/${GITHUB_REPO}/releases/latest`;
export const WINDOWS_INSTALLER_PREFIX = "heimdall-Setup-";
const CHECK_TIMEOUT_MS = 15000;

export type FetchLike = (url: string, init?: {
  method?: string;
  headers?: Record<string, string>;
  redirect?: "follow" | "manual" | "error";
  signal?: AbortSignal;
}) => Promise<{
  ok: boolean;
  status: number;
  url?: string;
  headers: { get(name: string): string | null };
  body?: ReadableStream<Uint8Array> | null;
  text(): Promise<string>;
  json(): Promise<unknown>;
}>;

export interface LatestYmlMetadata {
  version: string;
  path: string;
  sha512?: string;
}

export interface ApiReleaseCacheEntry {
  etag: string;
  payload: Record<string, unknown>;
}

export interface ResolvedWindowsRelease {
  version: string;
  releaseName: string;
  releaseNotes: string;
  assetUrl: string;
  sha512?: string;
  source: "releases-latest" | "latest-yml" | "github-api";
}

export function errorChain(error: unknown): { name: string; message: string; code?: string | number }[] {
  const chain: { name: string; message: string; code?: string | number }[] = [];
  let current: unknown = error;
  while (current && chain.length < 4) {
    const item = current as { name?: unknown; message?: unknown; code?: unknown };
    chain.push({
      name: typeof item.name === "string" ? item.name : "Error",
      message: typeof item.message === "string" ? item.message : String(current),
      ...(typeof item.code === "string" || typeof item.code === "number" ? { code: item.code } : {}),
    });
    current = (current as { cause?: unknown }).cause;
  }
  return chain;
}

export function stripVersionPrefix(value: string): string {
  return value.trim().replace(/^[vV]/, "");
}

// Returns the numeric major/minor/patch parts, or null when the value is not
// a plain x.y.z version (pre-release tags are ignored, matching
// autoUpdater.allowPrerelease = false).
export function parseReleaseVersion(value: string): number[] | null {
  const cleaned = stripVersionPrefix(value);
  if (!cleaned || /[-+]/.test(cleaned)) {
    return null;
  }

  const parts = cleaned.split(".").map((part) => Number(part));
  if (parts.length !== 3 || parts.some((part) => !Number.isInteger(part) || part < 0)) {
    return null;
  }

  return parts;
}

export function isVersionNewer(candidate: string, current: string): boolean {
  const candidateParts = parseReleaseVersion(candidate);
  const currentParts = parseReleaseVersion(current);
  if (!candidateParts || !currentParts) {
    return false;
  }

  for (let index = 0; index < 3; index += 1) {
    if (candidateParts[index] !== currentParts[index]) {
      return candidateParts[index] > currentParts[index];
    }
  }

  return false;
}

export function normalizeReleaseNotes(value: unknown): string {
  if (Array.isArray(value)) {
    return value
      .map((item: { note?: unknown; version?: unknown }) => String(item?.note || item?.version || "").trim())
      .filter(Boolean)
      .join("\n\n");
  }

  return String(value || "").trim();
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

export function parseLatestYml(content: string): LatestYmlMetadata | null {
  if (!content || /^\s*</.test(content)) {
    return null;
  }
  let version = "";
  let topPath = "";
  let topSha512 = "";
  let firstExeUrl = "";
  let firstExeSha512 = "";
  let inFilesSection = false;
  let currentFileIsExe = false;

  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }

    const isTopLevel = !/^\s/.test(rawLine);
    if (isTopLevel) {
      inFilesSection = /^files\s*:\s*$/.test(trimmed);
      currentFileIsExe = false;
      const match = /^([A-Za-z0-9_]+)\s*:\s*(.*)$/.exec(trimmed);
      if (!match) {
        continue;
      }
      const [, key, rawValue] = match;
      const value = unquoteYamlScalar(rawValue);
      if (key === "version") {
        version = stripVersionPrefix(value);
      } else if (key === "path") {
        topPath = value;
      } else if (key === "sha512") {
        topSha512 = value;
      }
      continue;
    }

    if (!inFilesSection) {
      continue;
    }
    const urlMatch = /^-\s*url\s*:\s*(.+)$/.exec(trimmed);
    if (urlMatch) {
      const urlVal = unquoteYamlScalar(urlMatch[1]);
      currentFileIsExe = urlVal.toLowerCase().endsWith(".exe");
      if (currentFileIsExe && !firstExeUrl) {
        firstExeUrl = urlVal;
      }
      continue;
    }
    const shaMatch = /^sha512\s*:\s*(.+)$/.exec(trimmed);
    if (shaMatch && currentFileIsExe && !firstExeSha512) {
      firstExeSha512 = unquoteYamlScalar(shaMatch[1]);
    }
  }

  const assetPath = topPath || firstExeUrl;
  if (!version || !parseReleaseVersion(version) || !assetPath) {
    return null;
  }

  const sha512 = topSha512 || firstExeSha512;
  return {
    version,
    path: assetPath,
    ...(sha512 ? { sha512 } : {}),
  };
}

export function parseTagFromReleaseUrl(url: string | undefined): string | null {
  if (!url) {
    return null;
  }
  const match = /\/releases\/tag\/([^/?#]+)/i.exec(url);
  if (!match) {
    return null;
  }
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

export function formatGitHubRateLimitError(
  headers: { get(name: string): string | null },
  nowMs = Date.now(),
): string {
  const resetRaw = headers.get("x-ratelimit-reset");
  const retryAfterRaw = headers.get("retry-after");
  let waitMinutes: number | null = null;

  if (resetRaw) {
    const resetSec = Number(resetRaw);
    if (Number.isFinite(resetSec) && resetSec > 0) {
      const diffMs = resetSec * 1000 - nowMs;
      if (diffMs > 0) {
        waitMinutes = Math.max(1, Math.ceil(diffMs / 60000));
      }
    }
  }
  if (waitMinutes === null && retryAfterRaw) {
    const retrySec = Number(retryAfterRaw);
    if (Number.isFinite(retrySec) && retrySec > 0) {
      waitMinutes = Math.max(1, Math.ceil(retrySec / 60));
    }
  }

  if (waitMinutes !== null && waitMinutes <= 180) {
    return `GitHub API rate limit exceeded. Try again in about ${waitMinutes} min, or check Releases in your browser.`;
  }
  return "GitHub API rate limit exceeded. Please try again later.";
}

export function isFatalConnectivityError(error: unknown): boolean {
  if (error instanceof Error && error.name === "AbortError") {
    return true;
  }
  const chain = errorChain(error);
  return chain.some(
    (entry) =>
      entry.code === "ECONNREFUSED" ||
      entry.code === "ENOTFOUND" ||
      entry.code === "EAI_AGAIN" ||
      entry.message.includes("ECONNREFUSED") ||
      entry.message.includes("ENOTFOUND"),
  );
}

export function normalizeCheckFetchError(error: unknown): Error {
  if (error instanceof Error && error.name === "AbortError") {
    return new Error("Timed out while checking for updates. Check your network and try again.");
  }
  const message = (error as Error)?.message || String(error);
  if (message.includes("fetch failed") || Boolean((error as { cause?: unknown })?.cause)) {
    return new Error("Failed to connect to the update server. Check your network and try again.");
  }
  return error instanceof Error ? error : new Error(message);
}

function buildReleaseAssetUrl(repoBaseUrl: string, tagName: string, assetPath: string): string {
  if (/^https?:\/\//i.test(assetPath)) {
    return assetPath;
  }
  const cleanName = assetPath.replace(/^\/+/, "");
  return `${repoBaseUrl}/releases/download/${encodeURIComponent(tagName)}/${encodeURIComponent(cleanName)}`;
}

async function fetchReleaseFromReleasesPage(options: {
  fetchFn: FetchLike;
  releasesUrl: string;
  repoBaseUrl: string;
  currentVersion: string;
  signal: AbortSignal;
}): Promise<ResolvedWindowsRelease | null> {
  const response = await options.fetchFn(options.releasesUrl, {
    headers: {
      Accept: "application/json",
      "User-Agent": "Heimdall-Updater",
    },
    signal: options.signal,
  });
  if (!response.ok) {
    throw new Error(`Failed to check for updates (HTTP ${response.status}).`);
  }

  let tagName: string | null = null;
  try {
    const data = (await response.json()) as { tag_name?: unknown };
    if (typeof data?.tag_name === "string" && data.tag_name.trim()) {
      tagName = data.tag_name.trim();
    }
  } catch {
    // 若服务端未返回 JSON，回退从重定向后的 URL 提取 tag。
  }
  if (!tagName) {
    tagName = parseTagFromReleaseUrl(response.url);
  }
  if (!tagName) {
    return null;
  }

  const version = stripVersionPrefix(tagName);
  if (options.currentVersion && !isVersionNewer(version, options.currentVersion)) {
    return {
      version,
      releaseName: `Heimdall ${tagName}`,
      releaseNotes: "",
      assetUrl: "",
      source: "releases-latest",
    };
  }

  // 发现新版本时，尽量读取该版本对应的 latest.yml 以获取精确文件名与 sha512 校验值。
  const tagYmlUrl = `${options.repoBaseUrl}/releases/download/${encodeURIComponent(tagName)}/latest.yml`;
  let assetUrl = buildReleaseAssetUrl(options.repoBaseUrl, tagName, `${WINDOWS_INSTALLER_PREFIX}${version}.exe`);
  let sha512: string | undefined;
  try {
    const ymlRes = await options.fetchFn(tagYmlUrl, {
      headers: { "User-Agent": "Heimdall-Updater" },
      signal: options.signal,
    });
    if (ymlRes.ok) {
      const parsed = parseLatestYml(await ymlRes.text());
      if (parsed && parsed.version === version && parsed.path.toLowerCase().endsWith(".exe")) {
        assetUrl = buildReleaseAssetUrl(options.repoBaseUrl, tagName, parsed.path);
        sha512 = parsed.sha512;
      }
    }
  } catch (ymlError) {
    if (isFatalConnectivityError(ymlError) && options.signal.aborted) {
      throw ymlError;
    }
  }

  return {
    version,
    releaseName: `Heimdall ${tagName}`,
    releaseNotes: "",
    assetUrl,
    ...(sha512 ? { sha512 } : {}),
    source: "releases-latest",
  };
}

async function fetchReleaseFromLatestYml(options: {
  fetchFn: FetchLike;
  latestYmlUrl: string;
  repoBaseUrl: string;
  signal: AbortSignal;
}): Promise<ResolvedWindowsRelease | null> {
  const ymlRes = await options.fetchFn(options.latestYmlUrl, {
    headers: { "User-Agent": "Heimdall-Updater" },
    signal: options.signal,
  });
  if (!ymlRes.ok) {
    throw new Error(`Failed to check for updates (HTTP ${ymlRes.status}).`);
  }
  const parsed = parseLatestYml(await ymlRes.text());
  if (!parsed || !parsed.path.toLowerCase().endsWith(".exe")) {
    return null;
  }
  const tagName = `v${parsed.version}`;
  return {
    version: parsed.version,
    releaseName: `Heimdall ${tagName}`,
    releaseNotes: "",
    assetUrl: buildReleaseAssetUrl(options.repoBaseUrl, tagName, parsed.path),
    ...(parsed.sha512 ? { sha512: parsed.sha512 } : {}),
    source: "latest-yml",
  };
}

async function fetchReleaseFromGitHubApi(options: {
  fetchFn: FetchLike;
  apiUrl: string;
  apiCache?: ApiReleaseCacheEntry | null;
  onApiCacheUpdate?: (entry: ApiReleaseCacheEntry) => void;
  signal: AbortSignal;
}): Promise<ResolvedWindowsRelease | null> {
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "Heimdall-Updater",
  };
  if (options.apiCache?.etag && options.apiCache?.payload) {
    headers["If-None-Match"] = options.apiCache.etag;
  }

  const apiRes = await options.fetchFn(options.apiUrl, { headers, signal: options.signal });
  let release: Record<string, unknown> | null = null;

  if (apiRes.status === 304 && options.apiCache?.payload) {
    release = options.apiCache.payload;
  } else if (apiRes.ok) {
    release = (await apiRes.json()) as Record<string, unknown>;
    const etag = apiRes.headers.get("etag");
    if (etag && release) {
      options.onApiCacheUpdate?.({ etag, payload: release });
    }
  } else if (
    (apiRes.status === 403 && apiRes.headers.get("x-ratelimit-remaining") === "0") ||
    apiRes.status === 429
  ) {
    throw new Error(formatGitHubRateLimitError(apiRes.headers));
  } else {
    throw new Error(`Failed to check for updates (HTTP ${apiRes.status}).`);
  }

  if (!release) {
    return null;
  }

  const tagName = String(release.tag_name || "");
  const version = stripVersionPrefix(tagName);
  const asset = (Array.isArray(release.assets) ? release.assets : []).find(
    (candidate: { name?: unknown } | null) =>
      typeof candidate?.name === "string" &&
      candidate.name.startsWith(WINDOWS_INSTALLER_PREFIX) &&
      candidate.name.endsWith(".exe"),
  );
  const assetUrl =
    asset && typeof (asset as { browser_download_url?: unknown }).browser_download_url === "string"
      ? String((asset as { browser_download_url: string }).browser_download_url)
      : "";

  return {
    version,
    releaseName: String(release.name || tagName || `Heimdall ${version}`),
    releaseNotes: normalizeReleaseNotes(release.body),
    assetUrl,
    source: "github-api",
  };
}

export async function resolveWindowsLatestRelease(options: {
  currentVersion?: string;
  fetchFn?: FetchLike;
  apiCache?: ApiReleaseCacheEntry | null;
  onApiCacheUpdate?: (entry: ApiReleaseCacheEntry) => void;
  timeoutMs?: number;
  releasesUrl?: string;
  latestYmlUrl?: string;
  apiUrl?: string;
  repoBaseUrl?: string;
} = {}): Promise<ResolvedWindowsRelease> {
  const fetchFn: FetchLike = options.fetchFn ?? (fetchWithProxy as unknown as FetchLike);
  const timeoutMs = options.timeoutMs ?? CHECK_TIMEOUT_MS;
  const repoBaseUrl = options.repoBaseUrl ?? REPO_URL;
  const releasesUrl = options.releasesUrl ?? RELEASES_URL;
  const latestYmlUrl = options.latestYmlUrl ?? LATEST_YML_URL;
  const apiUrl = options.apiUrl ?? LATEST_RELEASE_API_URL;
  const currentVersion = options.currentVersion ?? "";

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  let lastError: unknown = null;
  const attempts: Array<() => Promise<ResolvedWindowsRelease | null>> = [
    () =>
      fetchReleaseFromReleasesPage({
        fetchFn,
        releasesUrl,
        repoBaseUrl,
        currentVersion,
        signal: controller.signal,
      }),
    () =>
      fetchReleaseFromLatestYml({
        fetchFn,
        latestYmlUrl,
        repoBaseUrl,
        signal: controller.signal,
      }),
    () =>
      fetchReleaseFromGitHubApi({
        fetchFn,
        apiUrl,
        apiCache: options.apiCache,
        onApiCacheUpdate: options.onApiCacheUpdate,
        signal: controller.signal,
      }),
  ];

  try {
    for (const attempt of attempts) {
      try {
        const result = await attempt();
        if (result) {
          return result;
        }
      } catch (error) {
        if (isFatalConnectivityError(error)) {
          throw normalizeCheckFetchError(error);
        }
        lastError = error;
      }
    }

    throw normalizeCheckFetchError(lastError ?? new Error("Failed to check for updates."));
  } finally {
    clearTimeout(timeout);
  }
}
