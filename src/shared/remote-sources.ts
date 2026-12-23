import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fetchWithProxy } from "./proxy.ts";

/**
 * 远程数据统一托管在 GitHub Gist（不带 commit hash 的 raw 地址会自动指向最新版本）。
 * 如果未来合并为同一个多文件 Gist，将对应常量设为同一个 Gist ID 即可。
 */
export const GIST_OWNER = "landfallbox";
export const PRICING_GIST_ID = "873c8fad8addf29d8710e40cb68367b7";
export const MODEL_INFO_GIST_ID = "582977b01446a164bf4ae98b1a46740d";
export const NOTIFICATIONS_GIST_ID = "5d6ff79852f1d5bf5a846be7f7ee7ccf";

export const PRICING_GIST_FILENAME = "pricing.json";
export const MODEL_INFO_GIST_FILENAME = "model-info.json";
export const NOTIFICATIONS_GIST_FILENAME = "notifications.json";

const PLACEHOLDER_MARKER = "REPLACE_WITH_";

export function buildGistRawUrl(owner: string, gistId: string, filename: string): string {
  return `https://gist.githubusercontent.com/${encodeURIComponent(owner)}/${encodeURIComponent(gistId)}/raw/${encodeURIComponent(filename)}`;
}

/** 未填写真实 Gist ID 时仍保留合法 URL 结构，但跳过自动远端请求以免无意义报错。 */
export function isPlaceholderGistValue(value: string): boolean {
  const trimmed = String(value || "").trim();
  return !trimmed || trimmed.includes(PLACEHOLDER_MARKER);
}

export function resolveRemoteSourceUrl(envVarName: string, defaultUrl: string): string {
  const override = String(process.env[envVarName] || "").trim();
  return override || defaultUrl;
}

export function readJsonCache<T>(filePath: string, parse: (raw: unknown) => T): T | null {
  if (!existsSync(filePath)) {
    return null;
  }
  try {
    return parse(JSON.parse(readFileSync(filePath, "utf8")));
  } catch {
    return null;
  }
}

export function writeJsonCacheAtomic(filePath: string, data: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  renameSync(tmpPath, filePath);
}

export async function fetchRemoteJson<T>(
  url: string,
  parse: (raw: unknown) => T,
  { timeoutMs = 8000, label = "Remote data", headers = {} }: {
    timeoutMs?: number;
    label?: string;
    headers?: Record<string, string>;
  } = {},
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchWithProxy(url, {
      signal: controller.signal,
      headers: {
        accept: "application/json",
        ...headers,
      },
    });
    if (!response.ok) {
      throw new Error(`${label} fetch failed with status ${response.status}`);
    }
    return parse(await response.json());
  } finally {
    clearTimeout(timer);
  }
}
