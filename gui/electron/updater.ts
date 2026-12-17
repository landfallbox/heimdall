import electron from "electron";
import electronUpdater from "electron-updater";
import type { UpdateDownloadedEvent } from "electron-updater";
import type { CancellationToken, ProgressInfo, UpdateInfo } from "builder-util-runtime";
import type { Response as ProxyResponse } from "undici";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { createLogger, type Logger } from "../../src/logger.ts";
import { fetchWithProxy, proxyDescriptionFor } from "../../src/proxy.ts";
import { updateStateSchema } from "./ipc-contracts.ts";
import { z } from "zod";

const { app, BrowserWindow, shell } = electron;
const GITHUB_REPO = "landfallbox/heimdall";
export const REPO_URL = `https://github.com/${GITHUB_REPO}`;
const RELEASES_URL = `https://github.com/${GITHUB_REPO}/releases/latest`;
const LATEST_YML_URL = `https://github.com/${GITHUB_REPO}/releases/latest/download/latest.yml`;
const LATEST_RELEASE_API_URL = `https://api.github.com/repos/${GITHUB_REPO}/releases/latest`;
const WINDOWS_INSTALLER_PREFIX = "heimdall-Setup-";
const CHECK_TIMEOUT_MS = 15000;
const PROGRESS_EMIT_INTERVAL_MS = 250;
// Abort the download when no data arrives for this long (stalled network).
const DOWNLOAD_IDLE_TIMEOUT_MS = 30000;

const mockUpdateMode = String(process.env.HEIMDALL_MOCK_UPDATE || "").trim().toLowerCase();
const isMockUpdateEnabled = Boolean(!app?.isPackaged && mockUpdateMode);
const isWindowsUpdaterSupported = Boolean(app?.isPackaged && process.platform === "win32");
const isMacUpdaterSupported = Boolean(app?.isPackaged && process.platform === "darwin");
const isRealUpdaterSupported = isWindowsUpdaterSupported || isMacUpdaterSupported;
const isUpdaterSupported = isRealUpdaterSupported || isMockUpdateEnabled;
const mockUpdateVersion = String(process.env.HEIMDALL_MOCK_UPDATE_VERSION || "0.3.0-dev-preview").trim();

type UpdateState = z.infer<typeof updateStateSchema>;
type UpdateStatePatch = Partial<UpdateState>;
type AutoUpdater = typeof electronUpdater.autoUpdater;

interface PendingRelease {
  version: string;
  releaseName: string;
  releaseNotes: string;
  assetUrl: string;
  sha512?: string;
}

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

interface ActiveDownloadSession {
  version: string;
  controller: AbortController;
  pauseRequested: boolean;
  partPath: string;
  macCancellationToken?: CancellationToken;
}

interface PausedDownloadContext {
  version: string;
  releaseName: string;
  releaseNotes: string;
  assetUrl: string;
  sha512?: string;
  partPath: string;
  expectedTotal: number;
  etag?: string;
  lastModified?: string;
}

interface PausedCheckSnapshot {
  availableVersion: string;
  releaseName: string;
  releaseNotes: string;
  progress: UpdateState["progress"];
  pendingRelease: PendingRelease | null;
  pausedDownload: PausedDownloadContext | null;
}

interface MockDownloadControl {
  pauseRequested: boolean;
  pausedPercent: number;
  pausedVersion: string;
  wakeDelay: (() => void) | null;
}

type FetchLike = (url: string, init?: {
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

let updateState: UpdateState = createInitialState();
let initialized = false;
let checkingPromise: Promise<UpdateState> | null = null;
let downloadPromise: Promise<UpdateState> | null = null;
let updater: AutoUpdater | null = null;
let pendingRelease: PendingRelease | null = null;
let activeDownload: ActiveDownloadSession | null = null;
let pausedDownload: PausedDownloadContext | null = null;
const sessionPartFiles = new Set<string>();
let windowsInstallerPath = "";
let apiReleaseCache: ApiReleaseCacheEntry | null = null;
let mockDownloadControl: MockDownloadControl = createInitialMockControl();
const stateListeners = new Set<(state: UpdateState) => void>();

function createInitialMockControl(): MockDownloadControl {
  return {
    pauseRequested: false,
    pausedPercent: 0,
    pausedVersion: "",
    wakeDelay: null,
  };
}

function resetMockDownload(): void {
  mockDownloadControl.wakeDelay?.();
  mockDownloadControl = createInitialMockControl();
}

function cleanupPartFile(filePath: string | undefined | null): void {
  if (!filePath) {
    return;
  }
  sessionPartFiles.delete(filePath);
  try {
    rmSync(filePath, { force: true });
  } catch {
    // 忽略清理失败，避免阻断状态更新或退出。
  }
}

function clearPausedDownload(deleteFile = true): void {
  const partPath = pausedDownload?.partPath;
  pausedDownload = null;
  if (deleteFile && partPath) {
    cleanupPartFile(partPath);
  }
}

export function disposeUpdater(): void {
  if (activeDownload) {
    activeDownload.pauseRequested = false;
    activeDownload.controller.abort();
    activeDownload.macCancellationToken?.cancel();
  }
  if (mockDownloadControl.wakeDelay) {
    mockDownloadControl.pauseRequested = false;
    mockDownloadControl.wakeDelay();
    mockDownloadControl.wakeDelay = null;
  }
  pausedDownload = null;
  pendingRelease = null;
  for (const partPath of [...sessionPartFiles]) {
    cleanupPartFile(partPath);
  }
  resetMockDownload();
}

let updaterLogger: Logger | null = null;

// 更新器事件写入与 router 相同的日期日志文件，Logs 页可直接看到失败原因。
export function configureUpdaterLogging(dataDirectory: string): void {
  if (updaterLogger) {
    return;
  }
  try {
    updaterLogger = createLogger(dataDirectory);
  } catch (error) {
    console.error("[Updater] failed to create log writer:", error);
  }
}

export function disposeUpdaterLogging(): void {
  updaterLogger?.close();
  updaterLogger = null;
}

function logUpdaterEvent(level: "info" | "warn" | "error", event: string, data: Record<string, unknown> = {}): void {
  if (!updaterLogger) {
    return;
  }
  try {
    updaterLogger[level](event, data);
  } catch {
    // 日志失败不影响更新流程。
  }
}

// 展开 fetch 错误的 cause 链（如 ECONNRESET/ETIMEDOUT 挂在 cause.code 上），供日志定位。
function errorChain(error: unknown): { name: string; message: string; code?: string | number }[] {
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

function formatUpdaterError(error: unknown, fallback: string): string {
  if (!error) {
    return fallback;
  }
  if (error instanceof Error && error.name === "AbortError") {
    return "The update request timed out. Check your network and try again.";
  }
  const rawMessage = (error as Error)?.message || String(error);
  if (
    rawMessage.includes("fetch failed") ||
    rawMessage.includes("ENOTFOUND") ||
    rawMessage.includes("ECONNREFUSED") ||
    rawMessage.includes("ECONNRESET") ||
    rawMessage.includes("ETIMEDOUT") ||
    rawMessage.includes("net::ERR_") ||
    Boolean((error as { cause?: unknown })?.cause)
  ) {
    return "Failed to connect to the update server. Check your network and try again.";
  }
  const cleaned = rawMessage
    .replace(/^Error invoking remote method '[^']+':\s*/i, "")
    .replace(/^TypeError:\s*/i, "")
    .replace(/^Error:\s*/i, "")
    .trim();
  return cleaned || fallback;
}

function getAutoUpdater(): AutoUpdater {
  if (!updater) {
    updater = electronUpdater.autoUpdater;
  }

  return updater;
}

function getCurrentVersion(): string {
  return typeof app?.getVersion === "function" ? app.getVersion() : "";
}

function createInitialState(): UpdateState {
  return {
    status: isUpdaterSupported ? "idle" : "unsupported",
    supported: isUpdaterSupported,
    mock: isMockUpdateEnabled,
    currentVersion: getCurrentVersion(),
    availableVersion: "",
    releaseName: "",
    releaseNotes: "",
    progress: null,
    error: "",
    lastCheckedAt: "",
  };
}

function stripVersionPrefix(value: string): string {
  return value.trim().replace(/^[vV]/, "");
}

// Returns the numeric major/minor/patch parts, or null when the value is not
// a plain x.y.z version (pre-release tags are ignored, matching
// autoUpdater.allowPrerelease = false).
function parseReleaseVersion(value: string): number[] | null {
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

function isVersionNewer(candidate: string, current: string): boolean {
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

function normalizeReleaseNotes(value: unknown): string {
  if (Array.isArray(value)) {
    return value
      .map((item: { note?: unknown; version?: unknown }) => String(item?.note || item?.version || "").trim())
      .filter(Boolean)
      .join("\n\n");
  }

  return String(value || "").trim();
}

function normalizeProgress(info: Partial<ProgressInfo> = {}) {
  return {
    percent: Number.isFinite(info.percent) ? Math.max(0, Math.min(100, info.percent as number)) : 0,
    bytesPerSecond: Number.isFinite(info.bytesPerSecond) ? (info.bytesPerSecond as number) : 0,
    transferred: Number.isFinite(info.transferred) ? (info.transferred as number) : 0,
    total: Number.isFinite(info.total) ? (info.total as number) : 0,
  };
}

function update(nextState: UpdateStatePatch): UpdateState {
  updateState = {
    ...updateState,
    ...nextState,
    supported: isUpdaterSupported,
    mock: isMockUpdateEnabled,
    currentVersion: getCurrentVersion(),
  };
  broadcastUpdateState();
  return updateState;
}

function broadcastUpdateState() {
  const validatedState = updateStateSchema.parse(updateState);
  if (typeof BrowserWindow?.getAllWindows === "function") {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
        window.webContents.send("update:state", validatedState);
      }
    }
  }

  for (const listener of stateListeners) {
    listener(validatedState);
  }
}

export function onUpdateState(listener: (state: UpdateState) => void): () => void {
  stateListeners.add(listener);
  return () => stateListeners.delete(listener);
}

export function initializeUpdater(): UpdateState {
  if (initialized) {
    return updateState;
  }

  initialized = true;
  if (!isMacUpdaterSupported) {
    return updateState;
  }

  const autoUpdater = getAutoUpdater();
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.allowPrerelease = false;
  autoUpdater.logger = null;

  autoUpdater.on("checking-for-update", () => {
    update({ status: "checking", error: "", progress: null });
  });

  autoUpdater.on("update-available", (info: UpdateInfo) => {
    update({
      status: "available",
      ...normalizeUpdateInfo(info),
      progress: null,
      error: "",
      lastCheckedAt: new Date().toISOString(),
    });
  });

  autoUpdater.on("update-not-available", (info: UpdateInfo) => {
    update({
      status: "not-available",
      ...normalizeUpdateInfo(info),
      availableVersion: "",
      progress: null,
      error: "",
      lastCheckedAt: new Date().toISOString(),
    });
  });

  autoUpdater.on("download-progress", (info: ProgressInfo) => {
    if (activeDownload?.pauseRequested) {
      return;
    }
    update({ status: "downloading", progress: normalizeProgress(info), error: "" });
  });

  autoUpdater.on("update-cancelled", (info: UpdateInfo) => {
    update({
      status: "available",
      ...normalizeUpdateInfo(info),
      progress: null,
      error: "",
    });
  });

  autoUpdater.on("update-downloaded", (event: UpdateDownloadedEvent) => {
    update({
      status: "downloaded",
      ...normalizeUpdateInfo(event),
      progress: normalizeProgress({ percent: 100, transferred: event?.downloadedFile ? 1 : 0, total: event?.downloadedFile ? 1 : 0 }),
      error: "",
    });
  });

  autoUpdater.on("error", (error: Error) => {
    if (activeDownload?.pauseRequested || activeDownload?.macCancellationToken?.cancelled) {
      return;
    }
    update({
      status: "error",
      error: error?.message || String(error),
      progress: null,
    });
  });

  return updateState;
}

function normalizeUpdateInfo(info: UpdateInfo = {} as UpdateInfo): Pick<UpdateState, "availableVersion" | "releaseName" | "releaseNotes"> {
  return {
    availableVersion: String(info.version || ""),
    releaseName: String(info.releaseName || ""),
    releaseNotes: normalizeReleaseNotes(info.releaseNotes),
  };
}

export function getUpdateState(): UpdateState {
  return updateState;
}

export async function checkForUpdates({ manual = false }: { manual?: boolean } = {}): Promise<UpdateState> {
  initializeUpdater();

  if (downloadPromise || updateState.status === "downloading") {
    return updateState;
  }

  const pausedSnapshot: PausedCheckSnapshot | null =
    updateState.status === "paused"
      ? {
          availableVersion: updateState.availableVersion,
          releaseName: updateState.releaseName,
          releaseNotes: updateState.releaseNotes,
          progress: updateState.progress ? { ...updateState.progress } : null,
          pendingRelease,
          pausedDownload,
        }
      : null;

  if (isMockUpdateEnabled) {
    return checkForMockUpdate(pausedSnapshot);
  }

  if (!isUpdaterSupported) {
    return update({
      status: "unsupported",
      error: manual ? "Updates are available only in supported packaged builds." : "",
      progress: null,
    });
  }

  logUpdaterEvent("info", "updater_check_started", { manual });

  if (isMacUpdaterSupported) {
    return checkForMacUpdates();
  }

  if (checkingPromise) {
    return checkingPromise;
  }

  checkingPromise = checkForWindowsUpdates(pausedSnapshot)
    .catch((error: unknown) => {
      console.error("[Updater] check failed:", error);
      logUpdaterEvent("error", "updater_check_failed", {
        error: errorChain(error),
        proxy: proxyDescriptionFor(LATEST_RELEASE_API_URL),
      });
      const message = formatUpdaterError(error, "Failed to check for updates.");
      if (pausedSnapshot) {
        pendingRelease = pausedSnapshot.pendingRelease;
        pausedDownload = pausedSnapshot.pausedDownload;
        update({
          status: "paused",
          availableVersion: pausedSnapshot.availableVersion,
          releaseName: pausedSnapshot.releaseName,
          releaseNotes: pausedSnapshot.releaseNotes,
          progress: pausedSnapshot.progress,
          error: message,
        });
        return updateState;
      }
      pendingRelease = null;
      update({
        status: "error",
        availableVersion: "",
        releaseName: "",
        releaseNotes: "",
        error: message,
        progress: null,
      });
      return updateState;
    })
    .finally(() => {
      checkingPromise = null;
    });

  return checkingPromise;
}

async function checkForMacUpdates(): Promise<UpdateState> {
  if (checkingPromise) {
    return checkingPromise;
  }

  checkingPromise = getAutoUpdater().checkForUpdates()
    .then(() => updateState)
    .catch((error: unknown) => {
      console.error("[Updater] check failed:", error);
      logUpdaterEvent("error", "updater_check_failed", { error: errorChain(error) });
      update({
        status: "error",
        availableVersion: "",
        releaseName: "",
        releaseNotes: "",
        error: formatUpdaterError(error, "Failed to check for updates."),
        progress: null,
      });
      return updateState;
    })
    .finally(() => {
      checkingPromise = null;
    });

  return checkingPromise;
}

async function checkForWindowsUpdates(pausedSnapshot: PausedCheckSnapshot | null = null): Promise<UpdateState> {
  update(
    pausedSnapshot
      ? { status: "checking", error: "" }
      : { status: "checking", error: "", progress: null },
  );

  const resolved = await resolveWindowsLatestRelease({
    currentVersion: getCurrentVersion(),
    apiCache: apiReleaseCache,
    onApiCacheUpdate: (next) => {
      apiReleaseCache = next;
    },
  });

  const version = resolved.version;
  const currentVersion = getCurrentVersion();
  const newer = isVersionNewer(version, currentVersion);

  logUpdaterEvent("info", "updater_check_completed", {
    latestVersion: version,
    currentVersion,
    source: resolved.source,
    result: newer ? "available" : "not-available",
  });

  if (!newer) {
    clearPausedDownload(true);
    pendingRelease = null;
    return update({
      status: "not-available",
      availableVersion: "",
      releaseName: "",
      releaseNotes: "",
      progress: null,
      error: "",
      lastCheckedAt: new Date().toISOString(),
    });
  }

  if (!resolved.assetUrl) {
    throw new Error(`The latest release does not include a ${WINDOWS_INSTALLER_PREFIX}<version>.exe asset.`);
  }

  const samePausedVersion = Boolean(
    pausedSnapshot &&
    version === pausedSnapshot.availableVersion &&
    (!pausedSnapshot.pausedDownload?.sha512 || !resolved.sha512 || pausedSnapshot.pausedDownload.sha512 === resolved.sha512) &&
    (!pausedSnapshot.pausedDownload?.partPath || existsSync(pausedSnapshot.pausedDownload.partPath)),
  );

  pendingRelease = {
    version,
    releaseName: resolved.releaseName,
    releaseNotes: resolved.releaseNotes,
    assetUrl: resolved.assetUrl,
    ...(resolved.sha512 ? { sha512: resolved.sha512 } : {}),
  };

  if (samePausedVersion && pausedSnapshot) {
    if (pausedDownload) {
      pausedDownload = {
        ...pausedDownload,
        releaseName: pendingRelease.releaseName,
        releaseNotes: pendingRelease.releaseNotes,
        assetUrl: pendingRelease.assetUrl,
        ...(pendingRelease.sha512 ? { sha512: pendingRelease.sha512 } : {}),
      };
    }
    return update({
      status: "paused",
      availableVersion: pausedSnapshot.availableVersion,
      releaseName: pendingRelease.releaseName,
      releaseNotes: pendingRelease.releaseNotes,
      progress: pausedSnapshot.progress,
      error: "",
      lastCheckedAt: new Date().toISOString(),
    });
  }

  clearPausedDownload(true);
  return update({
    status: "available",
    availableVersion: version,
    releaseName: pendingRelease.releaseName,
    releaseNotes: pendingRelease.releaseNotes,
    progress: null,
    error: "",
    lastCheckedAt: new Date().toISOString(),
  });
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

function isFatalConnectivityError(error: unknown): boolean {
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

function normalizeCheckFetchError(error: unknown): Error {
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

export async function downloadUpdate(): Promise<UpdateState> {
  initializeUpdater();

  if (isMockUpdateEnabled) {
    return downloadMockUpdate();
  }

  if (!isUpdaterSupported) {
    return update({
      status: "unsupported",
      error: "Updates are available only in supported packaged builds.",
      progress: null,
    });
  }

  if (updateState.status === "downloaded") {
    return updateState;
  }

  if (isMacUpdaterSupported) {
    return downloadMacUpdate();
  }

  if (!pendingRelease) {
    await checkForUpdates({ manual: true });
  }
  if (!pendingRelease) {
    return updateState;
  }

  if (downloadPromise) {
    return downloadPromise;
  }

  const release = pendingRelease;
  const resumeContext =
    pausedDownload &&
    pausedDownload.version === release.version &&
    pausedDownload.assetUrl === release.assetUrl &&
    pausedDownload.sha512 === release.sha512
      ? pausedDownload
      : null;

  if (!resumeContext && pausedDownload) {
    clearPausedDownload(true);
  }

  const session: ActiveDownloadSession = {
    version: release.version,
    controller: new AbortController(),
    pauseRequested: false,
    partPath: resumeContext?.partPath || "",
  };
  activeDownload = session;

  const resumingProgress = resumeContext && updateState.progress
    ? { ...updateState.progress, bytesPerSecond: 0 }
    : normalizeProgress();

  update({ status: "downloading", error: "", progress: resumingProgress });
  logUpdaterEvent("info", resumeContext ? "updater_download_resumed" : "updater_download_started", {
    version: release.version,
    url: release.assetUrl,
    proxy: proxyDescriptionFor(release.assetUrl),
  });

  downloadPromise = downloadWindowsInstaller(release, session, resumeContext)
    .then(() => updateState)
    .catch((error: unknown) => {
      if (session.pauseRequested) {
        update({
          status: "paused",
          progress: updateState.progress ? { ...updateState.progress, bytesPerSecond: 0 } : normalizeProgress(),
          error: "",
        });
        return updateState;
      }
      console.error("[Updater] download failed:", error);
      logUpdaterEvent("error", "updater_download_failed", {
        version: release.version,
        error: errorChain(error),
        proxy: proxyDescriptionFor(release.assetUrl),
      });
      update({
        status: "error",
        error: formatUpdaterError(error, "Failed to download update."),
        progress: null,
      });
      return updateState;
    })
    .finally(() => {
      if (activeDownload === session) {
        activeDownload = null;
      }
      downloadPromise = null;
    });

  return downloadPromise;
}

export async function pauseUpdate(): Promise<UpdateState> {
  initializeUpdater();

  if (isMockUpdateEnabled) {
    if (updateState.status !== "downloading") {
      return updateState;
    }
    mockDownloadControl.pauseRequested = true;
    mockDownloadControl.wakeDelay?.();
    if (downloadPromise) {
      await downloadPromise.catch(() => null);
    }
    return updateState;
  }

  if (!isUpdaterSupported || updateState.status !== "downloading") {
    return updateState;
  }

  const session = activeDownload;
  if (!session) {
    return updateState;
  }

  session.pauseRequested = true;
  if (isMacUpdaterSupported) {
    session.macCancellationToken?.cancel();
  } else {
    session.controller.abort();
  }

  if (downloadPromise) {
    await downloadPromise.catch(() => null);
  }

  return updateState;
}

async function downloadMacUpdate(): Promise<UpdateState> {
  if (downloadPromise) {
    return downloadPromise;
  }

  if (!updateState.availableVersion) {
    await checkForUpdates({ manual: true });
    if (!updateState.availableVersion) {
      return updateState;
    }
  }

  const cancellationToken = new electronUpdater.CancellationToken();
  const session: ActiveDownloadSession = {
    version: updateState.availableVersion,
    controller: new AbortController(),
    pauseRequested: false,
    partPath: "",
    macCancellationToken: cancellationToken,
  };
  activeDownload = session;

  update({ status: "downloading", error: "", progress: normalizeProgress() });
  downloadPromise = getAutoUpdater().downloadUpdate(cancellationToken)
    .then(() => updateState)
    .catch((error: unknown) => {
      if (session.pauseRequested || cancellationToken.cancelled) {
        logUpdaterEvent("info", "updater_download_cancelled", { version: session.version });
        update({
          status: "available",
          progress: null,
          error: "",
        });
        return updateState;
      }
      console.error("[Updater] download failed:", error);
      logUpdaterEvent("error", "updater_download_failed", { error: errorChain(error) });
      update({
        status: "error",
        error: formatUpdaterError(error, "Failed to download update."),
        progress: null,
      });
      return updateState;
    })
    .finally(() => {
      if (activeDownload === session) {
        activeDownload = null;
      }
      downloadPromise = null;
    });

  return downloadPromise;
}

export interface DownloadWindowsAssetOptions {
  release: PendingRelease;
  tempDir: string;
  fetchFn?: FetchLike;
  signal?: AbortSignal;
  isPauseRequested?: () => boolean;
  resumeContext?: {
    partPath: string;
    expectedTotal: number;
    etag?: string;
    lastModified?: string;
  } | null;
  onPartCreated?: (partPath: string) => void;
  onResponseMeta?: (meta: { partPath: string; expectedTotal: number; etag?: string; lastModified?: string }) => void;
  onProgress?: (progress: { percent: number; bytesPerSecond: number; transferred: number; total: number }) => void;
  idleTimeoutMs?: number;
  progressEmitIntervalMs?: number;
}

export type DownloadWindowsAssetResult =
  | {
      status: "downloaded";
      destination: string;
      transferred: number;
      total: number;
      elapsedSeconds: number;
    }
  | {
      status: "paused";
      partPath: string;
      transferred: number;
      total: number;
      etag?: string;
      lastModified?: string;
    };

export function parseContentRangeHeader(header: string | null): { start: number; end: number; total: number | null } | null {
  if (!header) {
    return null;
  }
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(header.trim());
  if (!match) {
    return null;
  }
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = match[3] === "*" ? null : Number(match[3]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) {
    return null;
  }
  if (total !== null && (!Number.isSafeInteger(total) || total <= end)) {
    return null;
  }
  return { start, end, total };
}

function parseTotalFromUnsatisfiedRange(header: string | null): number | null {
  if (!header) {
    return null;
  }
  const match = /^bytes\s+\*\/(\d+)$/i.exec(header.trim());
  if (!match) {
    return null;
  }
  const total = Number(match[1]);
  return Number.isSafeInteger(total) && total > 0 ? total : null;
}

function computeFileSha512(filePath: string): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    const hash = createHash("sha512");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", rejectPromise);
    stream.on("end", () => resolvePromise(hash.digest("base64")));
  });
}

function closeWriteStream(stream: ReturnType<typeof createWriteStream>): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    if (stream.closed) {
      resolvePromise();
      return;
    }
    let settled = false;
    const onError = (error: Error) => {
      if (settled) return;
      settled = true;
      stream.off("close", onClose);
      rejectPromise(error);
    };
    const onClose = () => {
      if (settled) return;
      settled = true;
      stream.off("error", onError);
      resolvePromise();
    };
    stream.once("error", onError);
    stream.once("close", onClose);
    stream.end();
  });
}

async function cancelBodySafely(body: ReadableStream<Uint8Array> | null | undefined): Promise<void> {
  if (!body) {
    return;
  }
  try {
    await body.cancel();
  } catch {
    // 忽略取消响应流时的次生错误。
  }
}

export async function downloadWindowsAsset(options: DownloadWindowsAssetOptions): Promise<DownloadWindowsAssetResult> {
  const { release, tempDir } = options;
  const fetchFn: FetchLike = options.fetchFn ?? (fetchWithProxy as unknown as FetchLike);
  const idleTimeoutMs = options.idleTimeoutMs ?? DOWNLOAD_IDLE_TIMEOUT_MS;
  const progressEmitIntervalMs = options.progressEmitIntervalMs ?? PROGRESS_EMIT_INTERVAL_MS;
  const assetName = `${WINDOWS_INSTALLER_PREFIX}${release.version}.exe`;
  const destination = join(tempDir, assetName);
  const partPath = join(tempDir, `${assetName}.part`);

  options.onPartCreated?.(partPath);

  let existingBytes = 0;
  if (options.resumeContext?.partPath === partPath && existsSync(partPath)) {
    try {
      const stat = statSync(partPath);
      if (stat.isFile() && stat.size > 0) {
        existingBytes = stat.size;
      }
    } catch {
      existingBytes = 0;
    }
  }

  const requestController = new AbortController();
  let idleTimedOut = false;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  const onExternalAbort = () => requestController.abort();
  if (options.signal) {
    if (options.signal.aborted) {
      requestController.abort();
    } else {
      options.signal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  const armIdleTimeout = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
    }
    idleTimer = setTimeout(() => {
      idleTimedOut = true;
      requestController.abort();
    }, idleTimeoutMs);
  };
  const clearIdleTimeout = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  type FetchOutcome =
    | { kind: "already-complete"; total: number; etag?: string; lastModified?: string }
    | { kind: "stream"; response: Awaited<ReturnType<FetchLike>>; append: boolean; initialBytes: number; total: number; etag?: string; lastModified?: string };

  const fetchAttempt = async (rangeStart: number): Promise<Awaited<ReturnType<FetchLike>>> => {
    const headers: Record<string, string> = { "User-Agent": "Heimdall-Updater" };
    if (rangeStart > 0) {
      headers.Range = `bytes=${rangeStart}-`;
      if (options.resumeContext?.etag) {
        headers["If-Range"] = options.resumeContext.etag;
      } else if (options.resumeContext?.lastModified) {
        headers["If-Range"] = options.resumeContext.lastModified;
      }
    }
    armIdleTimeout();
    try {
      return await fetchFn(release.assetUrl, {
        headers,
        signal: requestController.signal,
      });
    } finally {
      clearIdleTimeout();
    }
  };

  const openStreamOutcome = async (): Promise<FetchOutcome> => {
    let response = await fetchAttempt(existingBytes);
    let etag = response.headers.get("etag") || options.resumeContext?.etag || undefined;
    let lastModified = response.headers.get("last-modified") || options.resumeContext?.lastModified || undefined;

    if (response.status === 416) {
      const unsatisfiedTotal = parseTotalFromUnsatisfiedRange(response.headers.get("content-range"));
      await cancelBodySafely(response.body);
      if (existingBytes > 0 && unsatisfiedTotal && existingBytes === unsatisfiedTotal) {
        return { kind: "already-complete", total: unsatisfiedTotal, etag, lastModified };
      }
      rmSync(partPath, { force: true });
      existingBytes = 0;
      response = await fetchAttempt(0);
      etag = response.headers.get("etag") || undefined;
      lastModified = response.headers.get("last-modified") || undefined;
    }

    if (response.status === 206) {
      const parsedRange = parseContentRangeHeader(response.headers.get("content-range"));
      const expectedTotal = options.resumeContext?.expectedTotal || 0;
      const rangeMatches = Boolean(
        existingBytes > 0 &&
        parsedRange &&
        parsedRange.start === existingBytes &&
        (parsedRange.total === null || expectedTotal === 0 || parsedRange.total === expectedTotal),
      );
      if (rangeMatches && response.body) {
        const contentLength = Number(response.headers.get("content-length") || 0);
        const total = parsedRange!.total ?? (contentLength > 0 ? existingBytes + contentLength : expectedTotal);
        return { kind: "stream", response, append: true, initialBytes: existingBytes, total, etag, lastModified };
      }
      await cancelBodySafely(response.body);
      rmSync(partPath, { force: true });
      existingBytes = 0;
      response = await fetchAttempt(0);
      etag = response.headers.get("etag") || undefined;
      lastModified = response.headers.get("last-modified") || undefined;
    }

    if (!response.ok || !response.body) {
      await cancelBodySafely(response.body);
      throw new Error(`Failed to download the update (HTTP ${response.status}).`);
    }

    const total = Number(response.headers.get("content-length") || 0);
    return { kind: "stream", response, append: false, initialBytes: 0, total, etag, lastModified };
  };

  let outcome: FetchOutcome;
  try {
    outcome = await openStreamOutcome();
  } catch (error) {
    options.signal?.removeEventListener("abort", onExternalAbort);
    if (options.isPauseRequested?.()) {
      return {
        status: "paused",
        partPath: existingBytes > 0 ? partPath : "",
        transferred: existingBytes,
        total: options.resumeContext?.expectedTotal || 0,
        etag: options.resumeContext?.etag,
        lastModified: options.resumeContext?.lastModified,
      };
    }
    throw toDownloadError(error, idleTimedOut || requestController.signal.aborted);
  }

  let transferred = outcome.kind === "already-complete" ? outcome.total : outcome.initialBytes;
  const total = outcome.total;
  const etag = outcome.etag;
  const lastModified = outcome.lastModified;
  const attemptStartedAt = Date.now();
  let attemptTransferred = 0;
  let lastEmitAt = 0;

  if (outcome.kind === "stream") {
    options.onResponseMeta?.({ partPath, expectedTotal: total, etag, lastModified });

    const fileStream = createWriteStream(partPath, { flags: outcome.append ? "a" : "w" });
    let streamError: Error | null = null;
    fileStream.on("error", (error: Error) => {
      streamError = error;
      requestController.abort();
    });

    const reader = outcome.response.body!.getReader();
    let pausedDuringRead = false;

    try {
      for (;;) {
        if (options.isPauseRequested?.() || requestController.signal.aborted) {
          if (options.isPauseRequested?.()) {
            pausedDuringRead = true;
            break;
          }
        }

        armIdleTimeout();
        let chunk: ReadableStreamReadResult<Uint8Array>;
        try {
          chunk = await reader.read();
        } catch (error) {
          if (options.isPauseRequested?.()) {
            pausedDuringRead = true;
            break;
          }
          if (streamError) {
            throw streamError;
          }
          throw toDownloadError(error, idleTimedOut || requestController.signal.aborted);
        } finally {
          clearIdleTimeout();
        }
        if (chunk.done) {
          break;
        }

        if (!fileStream.write(chunk.value)) {
          // Respect backpressure so a slow disk cannot balloon memory usage.
          await new Promise<void>((resolveDrain, rejectDrain) => {
            if (streamError) {
              rejectDrain(streamError);
              return;
            }
            if (requestController.signal.aborted) {
              rejectDrain(new DOMException("Aborted", "AbortError"));
              return;
            }
            const cleanupDrainListeners = () => {
              fileStream.off("drain", onDrain);
              fileStream.off("error", onError);
              requestController.signal.removeEventListener("abort", onAbortDrain);
            };
            const onDrain = () => {
              cleanupDrainListeners();
              resolveDrain();
            };
            const onError = (error: Error) => {
              cleanupDrainListeners();
              rejectDrain(error);
            };
            const onAbortDrain = () => {
              cleanupDrainListeners();
              rejectDrain(new DOMException("Aborted", "AbortError"));
            };
            fileStream.once("drain", onDrain);
            fileStream.once("error", onError);
            requestController.signal.addEventListener("abort", onAbortDrain, { once: true });
          }).catch((drainError) => {
            if (options.isPauseRequested?.()) {
              pausedDuringRead = true;
              return;
            }
            throw drainError;
          });
          if (pausedDuringRead) {
            transferred += chunk.value.byteLength;
            attemptTransferred += chunk.value.byteLength;
            break;
          }
        }
        if (streamError) {
          throw streamError;
        }
        transferred += chunk.value.byteLength;
        attemptTransferred += chunk.value.byteLength;

        const now = Date.now();
        if (now - lastEmitAt >= progressEmitIntervalMs) {
          lastEmitAt = now;
          const elapsedSeconds = Math.max((now - attemptStartedAt) / 1000, 0.001);
          options.onProgress?.({
            percent: total > 0 ? Math.max(0, Math.min(100, Math.round((transferred / total) * 100))) : 0,
            bytesPerSecond: Math.round(attemptTransferred / elapsedSeconds),
            transferred,
            total,
          });
        }
      }

      if (pausedDuringRead) {
        await cancelBodySafely(outcome.response.body);
        await closeWriteStream(fileStream);
        options.signal?.removeEventListener("abort", onExternalAbort);
        return { status: "paused", partPath, transferred, total, etag, lastModified };
      }

      await closeWriteStream(fileStream);
    } catch (error) {
      await cancelBodySafely(outcome.response.body);
      if (options.isPauseRequested?.() && !streamError) {
        await closeWriteStream(fileStream).catch(() => fileStream.destroy());
        options.signal?.removeEventListener("abort", onExternalAbort);
        return { status: "paused", partPath, transferred, total, etag, lastModified };
      }
      // 发生空闲超时或连接中断时保留已落盘分片，便于 Retry 续传；磁盘写错误则立即销毁。
      if (!streamError && transferred > 0) {
        await closeWriteStream(fileStream).catch(() => fileStream.destroy());
      } else {
        fileStream.destroy();
        rmSync(partPath, { force: true });
      }
      options.signal?.removeEventListener("abort", onExternalAbort);
      throw error;
    } finally {
      clearIdleTimeout();
    }

    if (streamError) {
      options.signal?.removeEventListener("abort", onExternalAbort);
      throw streamError;
    }
  }

  options.signal?.removeEventListener("abort", onExternalAbort);

  // A stream that ended early (e.g. the server dropped the connection) would
  // otherwise be treated as a complete download and installed as a broken exe.
  if (total > 0 && transferred !== total) {
    rmSync(partPath, { force: true });
    throw new Error(`Downloaded update is incomplete (${transferred} of ${total} bytes). Download it again.`);
  }
  if (release.sha512) {
    const actualSha512 = await computeFileSha512(partPath);
    if (actualSha512 !== release.sha512) {
      rmSync(partPath, { force: true });
      throw new Error("Downloaded update failed integrity verification. Download it again.");
    }
  }

  rmSync(destination, { force: true });
  renameSync(partPath, destination);

  return {
    status: "downloaded",
    destination,
    transferred,
    total: total > 0 ? total : transferred,
    elapsedSeconds: Math.round((Date.now() - attemptStartedAt) / 1000),
  };
}

async function downloadWindowsInstaller(
  release: PendingRelease,
  session: ActiveDownloadSession,
  resumeContext: PausedDownloadContext | null,
): Promise<void> {
  const result = await downloadWindowsAsset({
    release,
    tempDir: app.getPath("temp"),
    signal: session.controller.signal,
    isPauseRequested: () => session.pauseRequested,
    resumeContext,
    onPartCreated: (partPath) => {
      session.partPath = partPath;
      sessionPartFiles.add(partPath);
    },
    onResponseMeta: (meta) => {
      pausedDownload = {
        version: release.version,
        releaseName: release.releaseName,
        releaseNotes: release.releaseNotes,
        assetUrl: release.assetUrl,
        ...(release.sha512 ? { sha512: release.sha512 } : {}),
        partPath: meta.partPath,
        expectedTotal: meta.expectedTotal,
        ...(meta.etag ? { etag: meta.etag } : {}),
        ...(meta.lastModified ? { lastModified: meta.lastModified } : {}),
      };
    },
    onProgress: (progress) => {
      update({ status: "downloading", progress, error: "" });
    },
  });

  if (result.status === "paused") {
    if (result.partPath) {
      pausedDownload = {
        version: release.version,
        releaseName: release.releaseName,
        releaseNotes: release.releaseNotes,
        assetUrl: release.assetUrl,
        ...(release.sha512 ? { sha512: release.sha512 } : {}),
        partPath: result.partPath,
        expectedTotal: result.total,
        ...(result.etag ? { etag: result.etag } : {}),
        ...(result.lastModified ? { lastModified: result.lastModified } : {}),
      };
    }
    const percent = result.total > 0
      ? Math.max(0, Math.min(100, Math.round((result.transferred / result.total) * 100)))
      : (updateState.progress?.percent || 0);
    logUpdaterEvent("info", "updater_download_paused", {
      version: release.version,
      bytes: result.transferred,
      total: result.total,
    });
    update({
      status: "paused",
      progress: normalizeProgress({
        percent,
        bytesPerSecond: 0,
        transferred: result.transferred,
        total: result.total,
      }),
      error: "",
    });
    return;
  }

  if (session.partPath) {
    sessionPartFiles.delete(session.partPath);
  }
  pausedDownload = null;
  windowsInstallerPath = result.destination;

  logUpdaterEvent("info", "updater_download_completed", {
    version: release.version,
    bytes: result.transferred,
    total: result.total,
    seconds: result.elapsedSeconds,
  });

  update({
    status: "downloaded",
    progress: {
      percent: 100,
      bytesPerSecond: 0,
      transferred: result.transferred,
      total: result.total,
    },
    error: "",
  });
}

function toDownloadError(error: unknown, aborted: boolean): Error {
  if (aborted && error instanceof Error && error.name === "AbortError") {
    return new Error("The update download stalled and was cancelled. Check your network and try again.");
  }
  const message = (error as Error)?.message || String(error);
  if (message.includes("fetch failed") || Boolean((error as { cause?: unknown })?.cause)) {
    return new Error("Failed to connect to the update server. Check your network and try again.");
  }
  return error instanceof Error ? error : new Error(message);
}

export async function installUpdate(): Promise<UpdateState> {
  initializeUpdater();

  if (isMockUpdateEnabled) {
    if (updateState.status !== "downloaded") {
      return update({ status: "error", error: "Download the mock update before installing it.", progress: null });
    }

    return update({ status: "installed", error: "", progress: null });
  }

  if (!isUpdaterSupported) {
    return update({
      status: "unsupported",
      error: "Updates are available only in supported packaged builds.",
      progress: null,
    });
  }

  if (updateState.status !== "downloaded") {
    return update({
      status: "error",
      error: "Download the update before installing it.",
      progress: null,
    });
  }

  if (isMacUpdaterSupported) {
    getAutoUpdater().quitAndInstall(false, true);
    return updateState;
  }

  // The temp file may have been cleaned up since the download, so a non-empty
  // path is not enough — spawning a missing exe would ENOENT and leave the
  // app with the Router stopped.
  if (!windowsInstallerPath || !existsSync(windowsInstallerPath)) {
    return update({
      status: "error",
      error: "The downloaded installer is missing. Download the update again.",
      progress: null,
    });
  }

  // The installer is per-user (no elevation) and closes the running app
  // itself (CloseApplications=yes + /CLOSEAPPLICATIONS). Wait for the process
  // to actually start before marking the update installed and quitting:
  // launch failures (antivirus/SmartScreen EACCES, a cleaned-up temp file)
  // arrive asynchronously through the "error" event, and quitting on top of
  // them would lose the app and the Router without installing anything.
  return new Promise<UpdateState>((resolveInstall) => {
    logUpdaterEvent("info", "updater_install_started", {
      version: updateState.availableVersion,
      installer: windowsInstallerPath,
    });
    const childProcess = spawn(
      windowsInstallerPath,
      ["/VERYSILENT", "/SUPPRESSMSGBOXES", "/CLOSEAPPLICATIONS", "/NORESTART"],
      { detached: true, stdio: "ignore" },
    );
    childProcess.once("error", (error: Error) => {
      logUpdaterEvent("error", "updater_install_failed", { error: errorChain(error) });
      resolveInstall(
        update({ status: "error", error: `Failed to start the installer: ${error.message}`, progress: null }),
      );
    });
    childProcess.once("spawn", () => {
      childProcess.unref();
      resolveInstall(update({ status: "installed", error: "", progress: null }));
      // Quit shortly after so the IPC response is delivered and the app
      // releases its files first.
      setTimeout(() => {
        app.quit();
      }, 500);
    });
  });
}

async function checkForMockUpdate(pausedSnapshot: PausedCheckSnapshot | null = null): Promise<UpdateState> {
  update(
    pausedSnapshot
      ? { status: "checking", error: "" }
      : { status: "checking", error: "", progress: null },
  );
  await delay(350);

  const effectiveMode = String(process.env.HEIMDALL_MOCK_UPDATE || mockUpdateMode || "").trim().toLowerCase();

  if (effectiveMode === "error" || effectiveMode === "check-error") {
    if (pausedSnapshot) {
      return update({
        status: "paused",
        availableVersion: pausedSnapshot.availableVersion,
        releaseName: pausedSnapshot.releaseName,
        releaseNotes: pausedSnapshot.releaseNotes,
        progress: pausedSnapshot.progress,
        error: "Mock update check failed.",
      });
    }
    return update({
      status: "error",
      availableVersion: "",
      error: "Mock update check failed.",
      lastCheckedAt: new Date().toISOString(),
    });
  }

  if (["none", "not-available", "up-to-date"].includes(effectiveMode)) {
    resetMockDownload();
    return update({
      status: "not-available",
      availableVersion: "",
      releaseName: "",
      releaseNotes: "",
      progress: null,
      error: "",
      lastCheckedAt: new Date().toISOString(),
    });
  }

  const candidateVersion = String(process.env.HEIMDALL_MOCK_UPDATE_NEXT_VERSION || mockUpdateVersion).trim();
  if (pausedSnapshot && candidateVersion === pausedSnapshot.availableVersion) {
    return update({
      status: "paused",
      availableVersion: pausedSnapshot.availableVersion,
      releaseName: pausedSnapshot.releaseName,
      releaseNotes: pausedSnapshot.releaseNotes,
      progress: pausedSnapshot.progress,
      error: "",
      lastCheckedAt: new Date().toISOString(),
    });
  }

  resetMockDownload();
  const status = effectiveMode === "downloaded" ? "downloaded" : "available";
  return update({
    status,
    availableVersion: candidateVersion,
    releaseName: `Heimdall ${candidateVersion}`,
    releaseNotes: "Development-only update preview.",
    progress: status === "downloaded" ? normalizeProgress({ percent: 100, transferred: 104857600, total: 104857600 }) : null,
    error: "",
    lastCheckedAt: new Date().toISOString(),
  });
}

async function downloadMockUpdate(): Promise<UpdateState> {
  if (downloadPromise) {
    return downloadPromise;
  }

  if (!updateState.availableVersion) {
    await checkForMockUpdate();
  }
  if (!["available", "paused", "error"].includes(updateState.status)) {
    return updateState;
  }

  const total = 104857600;
  const targetVersion = updateState.availableVersion || mockUpdateVersion;
  const resuming =
    updateState.status === "paused" &&
    mockDownloadControl.pausedVersion === targetVersion &&
    mockDownloadControl.pausedPercent > 0;
  const startPercent = resuming ? mockDownloadControl.pausedPercent : 0;

  mockDownloadControl.pauseRequested = false;
  mockDownloadControl.pausedVersion = targetVersion;

  if (resuming && updateState.progress) {
    update({
      status: "downloading",
      progress: { ...updateState.progress, bytesPerSecond: 12582912 },
      error: "",
    });
  }

  downloadPromise = (async () => {
    const steps = [8, 24, 47, 73, 91, 100].filter((percent) => percent > startPercent);
    for (const percent of steps) {
      if (mockDownloadControl.pauseRequested) {
        return update({
          status: "paused",
          progress: updateState.progress ? { ...updateState.progress, bytesPerSecond: 0 } : normalizeProgress({ percent: startPercent, total }),
          error: "",
        });
      }

      if (mockUpdateMode === "download-error" && percent === 73) {
        resetMockDownload();
        return update({
          status: "error",
          progress: null,
          error: "Mock update download failed.",
        });
      }

      mockDownloadControl.pausedPercent = percent;
      update({
        status: percent === 100 ? "downloaded" : "downloading",
        progress: normalizeProgress({
          percent,
          bytesPerSecond: percent === 100 ? 0 : 12582912,
          transferred: Math.round(total * percent / 100),
          total,
        }),
        error: "",
      });

      if (percent < 100) {
        await interruptibleMockDelay(280);
      }

      if (mockDownloadControl.pauseRequested) {
        return update({
          status: "paused",
          progress: updateState.progress ? { ...updateState.progress, bytesPerSecond: 0 } : normalizeProgress({ percent, total }),
          error: "",
        });
      }
    }

    resetMockDownload();
    return updateState;
  })().finally(() => {
    downloadPromise = null;
  });

  return downloadPromise;
}

function interruptibleMockDelay(milliseconds: number): Promise<void> {
  return new Promise((resolvePromise) => {
    const timer = setTimeout(() => {
      if (mockDownloadControl.wakeDelay === wake) {
        mockDownloadControl.wakeDelay = null;
      }
      resolvePromise();
    }, milliseconds);
    const wake = () => {
      clearTimeout(timer);
      if (mockDownloadControl.wakeDelay === wake) {
        mockDownloadControl.wakeDelay = null;
      }
      resolvePromise();
    };
    mockDownloadControl.wakeDelay = wake;
  });
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds));
}

export async function openReleasePage(): Promise<{ ok: boolean }> {
  if (typeof shell?.openExternal !== "function") {
    return { ok: false };
  }

  await shell.openExternal(RELEASES_URL);
  return { ok: true };
}
