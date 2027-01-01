// Shared GitHub Gist API client used by refresh scripts to read and update
// hosted JSON datasets (pricing.json, model-info.json) without committing
// daily bot PRs to the main code repository.
import { fetchWithProxy } from "../src/shared/proxy.ts";
import { isPlaceholderGistValue } from "../src/shared/remote-sources.ts";

const DEFAULT_GITHUB_API_BASE = "https://api.github.com";
const DEFAULT_USER_AGENT = "Heimdall-Gist-Sync";
const DEFAULT_TIMEOUT_MS = 15000;

function gistHeaders({ token, hasBody = false } = {}) {
  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": DEFAULT_USER_AGENT,
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  if (hasBody) {
    headers["Content-Type"] = "application/json";
  }
  return headers;
}

function assertGistId(gistId, label = "Gist ID") {
  if (isPlaceholderGistValue(gistId)) {
    throw new Error(`${label} is not configured. Set the Gist ID in src/remote-sources.ts or via environment/CLI option.`);
  }
}

export async function fetchGistFile({
  gistId,
  filename,
  token = "",
  apiBaseUrl = DEFAULT_GITHUB_API_BASE,
  timeoutMs = DEFAULT_TIMEOUT_MS,
}) {
  assertGistId(gistId);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const base = apiBaseUrl.replace(/\/+$/, "");
    const response = await fetchWithProxy(`${base}/gists/${encodeURIComponent(gistId)}`, {
      headers: gistHeaders({ token }),
      signal: controller.signal,
    });
    if (!response.ok) {
      const detail = (await response.text().catch(() => "")).trim();
      throw new Error(`Gist fetch failed (HTTP ${response.status})${detail ? `: ${detail}` : ""}`);
    }
    const payload = await response.json();
    const entry = payload?.files?.[filename];
    if (!entry) {
      return null;
    }
    if (entry.truncated && typeof entry.raw_url === "string" && entry.raw_url) {
      const rawResponse = await fetchWithProxy(entry.raw_url, {
        headers: { "User-Agent": DEFAULT_USER_AGENT },
        signal: controller.signal,
      });
      if (!rawResponse.ok) {
        throw new Error(`Gist raw fetch failed (HTTP ${rawResponse.status})`);
      }
      return await rawResponse.text();
    }
    return typeof entry.content === "string" ? entry.content : null;
  } finally {
    clearTimeout(timer);
  }
}

export async function updateGistFile({
  gistId,
  filename,
  content,
  token,
  description = "",
  apiBaseUrl = DEFAULT_GITHUB_API_BASE,
  timeoutMs = DEFAULT_TIMEOUT_MS,
}) {
  assertGistId(gistId);
  const resolvedToken = String(token || "").trim();
  if (!resolvedToken) {
    throw new Error("GIST_TOKEN is required to publish updates to a GitHub Gist.");
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const base = apiBaseUrl.replace(/\/+$/, "");
    const body = {
      ...(description ? { description } : {}),
      files: {
        [filename]: { content },
      },
    };
    const response = await fetchWithProxy(`${base}/gists/${encodeURIComponent(gistId)}`, {
      method: "PATCH",
      headers: gistHeaders({ token: resolvedToken, hasBody: true }),
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!response.ok) {
      const detail = (await response.text().catch(() => "")).trim();
      throw new Error(`Gist publish failed (HTTP ${response.status})${detail ? `: ${detail}` : ""}`);
    }
    const payload = await response.json();
    return {
      id: String(payload?.id || gistId),
      htmlUrl: String(payload?.html_url || ""),
      updatedAt: String(payload?.updated_at || ""),
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Loads the currently hosted Gist JSON as the refresh baseline so scheduled
 * runs diff against the last published snapshot instead of a stale repo file.
 * Falls back cleanly to `localData` when unconfigured, missing, unreachable,
 * or invalid according to `validate`.
 * @param {{
 *   localData: any,
 *   gistId: string,
 *   filename: string,
 *   token?: string,
 *   validate?: (parsed: any) => any,
 *   fetcher?: typeof fetchGistFile,
 *   apiBaseUrl?: string,
 * }} args
 */
export async function loadBaselineFromGist({
  localData,
  gistId,
  filename,
  token = "",
  validate,
  fetcher = fetchGistFile,
  apiBaseUrl = "",
}) {
  const id = String(gistId || "").trim();
  if (!id || isPlaceholderGistValue(id)) {
    return { data: localData, source: "local", reason: "gist id not configured" };
  }
  try {
    const raw = await fetcher({ gistId: id, filename, token, ...(apiBaseUrl ? { apiBaseUrl } : {}) });
    if (raw === null || raw === undefined || !String(raw).trim()) {
      return { data: localData, source: "local", reason: `${filename} not found in gist` };
    }
    const parsed = JSON.parse(raw);
    const data = typeof validate === "function" ? validate(parsed) : parsed;
    return { data, source: "gist", reason: "" };
  } catch (error) {
    return { data: localData, source: "local", reason: error?.message ?? String(error) };
  }
}
