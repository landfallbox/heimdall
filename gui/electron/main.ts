import { app, BrowserWindow, clipboard, dialog, ipcMain, nativeImage, nativeTheme, screen, shell, type IpcMainInvokeEvent, type OpenDialogOptions } from "electron";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, renameSync, watch, type FSWatcher } from "node:fs";
import fs from "node:fs/promises";
import { mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_CONFIG, normalizeConfig } from "../../src/shared/config.ts";
import {
  clampWindowBoundsToWorkArea,
  normalizeUiScale,
  resolveEffectiveUiScalePercent,
  type UiScaleMode,
  type UiScalePresetPercent,
} from "../../src/shared/ui-scale.ts";
import { getChatCompletionsUrl, getRouterBaseUrl } from "../../src/shared/router-urls.ts";
import { loadModelInfoCache } from "../../src/shared/model-info-updater.ts";
import { loadPricingCache } from "../../src/shared/pricing-updater.ts";
import { readUsageSummary, type UsageRange } from "../../src/shared/usage-store.ts";
import { readConfigStore, revisionFor, writeConfigStore } from "./config-store.ts";
import {
  ensureDataDirUsable,
  formatDataDirPointer,
  listMigrationConflicts,
  migrateDataDirContents,
  pointerFilePath,
  readDataDirPointer,
  sameDirectoryPath,
  validateDataDirTarget,
  writeDataDirPointer,
} from "./data-location.ts";
import { parseIpcRequest, parseIpcResponse } from "./ipc-contracts.ts";
import { syncVsCodeModels, type VsCodeSyncResult } from "../../src/shared/vscode-sync.ts";
import { createLogger, logFileName, type Logger } from "../../src/shared/logger.ts";
import { cleanupOldLogs, DATED_LOG_FILE, listLogFiles, readLogPage, resolveLogDirectory, type LogFilter } from "./log-store.ts";
import { createNotificationManager, type NotificationFeedState } from "./notifications.ts";
import { createTrayController, healthDetail } from "./tray-controller.ts";
import { createInboxController, type InboxController } from "./inbox-controller.ts";
import { getPaths, resolveAppDir, type Paths } from "./paths.ts";
import {
  DEV_APP_DISPLAY_NAME,
  DEV_APP_USER_MODEL_ID,
  PROD_APP_DISPLAY_NAME,
  PROD_APP_USER_MODEL_ID,
  resolveRuntimeProfile,
  type RuntimeProfile,
} from "./runtime-profile.ts";
import { createRouterController } from "./router-process.ts";
import {
  checkForUpdates,
  configureUpdaterLogging,
  disposeUpdater,
  disposeUpdaterLogging,
  downloadUpdate,
  getUpdateState,
  initializeUpdater,
  installUpdate,
  onUpdateState,
  openReleasePage,
  pauseUpdate,
  REPO_URL,
} from "./updater.ts";
import type { HealthBody, HealthState, RouterActionResult, UpdateState } from "../src/types.ts";

type NormalizedConfig = ReturnType<typeof normalizeConfig>;

const __dirname = dirname(fileURLToPath(import.meta.url));
const HIDDEN_START_ARGS = new Set(["--hidden", "--background", "--minimized", "--tray"]);
const isDevelopmentRuntime = !app.isPackaged;
const APP_DISPLAY_NAME = isDevelopmentRuntime ? DEV_APP_DISPLAY_NAME : PROD_APP_DISPLAY_NAME;
const APP_USER_MODEL_ID = isDevelopmentRuntime ? DEV_APP_USER_MODEL_ID : PROD_APP_USER_MODEL_ID;
let runtimeProfile: RuntimeProfile | null = null;

function getRuntimeProfile(): RuntimeProfile {
  if (!runtimeProfile) {
    runtimeProfile = resolveRuntimeProfile({
      isPackaged: app.isPackaged,
      projectRoot: resolveAppDir(),
      platformDefaultUserDataDir: app.getPath("userData"),
      env: process.env,
      argv: process.argv,
    });
  }
  return runtimeProfile;
}

let mainWindow: BrowserWindow | null = null;
let isQuitting = false;
let closePromptActive = false;
let notificationManager: ReturnType<typeof createNotificationManager> | null = null;
let notificationLogger: Logger | null = null;
let inboxController: InboxController | null = null;
const windowsToShowOnReady = new WeakSet<BrowserWindow>();

let defaultUserDataDir = "";
let dataDirFallbackWarning = "";
let dataDirRestartScheduled = false;

function resolvePointerDataDir(): string {
  const pointerPath = pointerFilePath(defaultUserDataDir);
  const target = readDataDirPointer(pointerPath);
  if (!target) {
    return "";
  }

  const check = validateDataDirTarget({
    target,
    currentDataDir: defaultUserDataDir,
    defaultUserDataDir,
    installDir: dirname(process.execPath),
  });

  if (!check.ok) {
    dataDirFallbackWarning = `The recorded data directory "${target}" is invalid (${check.error}). Heimdall is using ${defaultUserDataDir} for this session.`;
    return "";
  }

  if (!ensureDataDirUsable(check.path)) {
    dataDirFallbackWarning = `The data directory "${target}" is unavailable (not writable). Heimdall is using ${defaultUserDataDir} for this session.`;
    return "";
  }

  return check.path;
}

function resolveAppIconPath(): string {
  const iconName = process.platform === "darwin" ? "icon.png" : "icon.ico";
  const candidates = [
    process.env.HEIMDALL_ICON,
    app.isPackaged ? join(process.resourcesPath, "assets", iconName) : "",
    resolve(__dirname, "..", "..", "build", iconName),
  ].filter((value): value is string => Boolean(value));

  return candidates.find((candidate) => existsSync(candidate)) || "";
}

function createAppIcon() {
  const iconPath = resolveAppIconPath();
  if (!iconPath) {
    return null;
  }

  const icon = nativeImage.createFromPath(iconPath);
  return icon.isEmpty() ? null : icon;
}

function createTrayIcon() {
  if (process.platform !== "darwin") {
    return createAppIcon();
  }

  const candidates = [
    process.env.HEIMDALL_TRAY_ICON,
    app.isPackaged ? join(process.resourcesPath, "assets", "trayTemplate.png") : "",
    resolve(__dirname, "..", "..", "build", "trayTemplate.png"),
  ].filter((value): value is string => Boolean(value));
  const iconPath = candidates.find((candidate) => existsSync(candidate));
  if (!iconPath) {
    return null;
  }

  const icon = nativeImage.createFromPath(iconPath);
  if (icon.isEmpty()) {
    return null;
  }
  icon.setTemplateImage(true);
  return icon;
}

function ensureConfigFile(paths: Paths = getPaths()) {
  if (existsSync(paths.configPath)) {
    return;
  }

  mkdirSync(dirname(paths.configPath), { recursive: true });
  const defaultPort = clampNumber(process.env.HEIMDALL_DEFAULT_PORT, getRuntimeProfile().defaultPort, 1, 65535);
  const config = normalizeConfig({
    ...DEFAULT_CONFIG,
    router: {
      ...DEFAULT_CONFIG.router,
      port: defaultPort,
      apiKey: generateRouterApiKey(),
    },
  });
  writeFileSync(paths.configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
}

function configureRuntimeIdentity() {
  const platformDefaultUserDataDir = app.getPath("userData");
  const profile = resolveRuntimeProfile({
    isPackaged: app.isPackaged,
    projectRoot: resolveAppDir(),
    platformDefaultUserDataDir,
    env: process.env,
    argv: process.argv,
  });
  runtimeProfile = profile;
  defaultUserDataDir = profile.isPackaged
    ? (profile.hasExplicitUserDataDir ? profile.userDataDir : platformDefaultUserDataDir)
    : profile.userDataDir;

  // Resolution priority (single source of truth in runtime-profile.ts):
  //   --data-dir > HEIMDALL_USER_DATA_DIR/HEIMDALL_DATA_DIR > dev (.dev-data/)
  //   or packaged pointer file (data-location.ini) > OS default userData.
  const userDataDir = profile.usePointerFile
    ? resolvePointerDataDir()
    : profile.userDataDir;
  if (userDataDir) {
    mkdirSync(userDataDir, { recursive: true });
    app.setPath("userData", userDataDir);
  }

  if (profile.isDevelopment) {
    app.setName(profile.appName);
  }
}

function generateRouterApiKey(): string {
  return `lmr_${randomBytes(24).toString("base64url")}`;
}

// Revision of the config file as last seen by this app instance. Used to tell
// external on-disk edits apart from our own loads/writes.
let lastKnownConfigRevision = "";
let configWatcher: FSWatcher | null = null;
let configChangeTimer: NodeJS.Timeout | null = null;

/**
 * Watches the config file (via its parent directory, so atomic rename-based
 * writes are seen) and notifies the renderer when the file changes on disk
 * outside of this app.
 */
function startConfigWatcher() {
  if (configWatcher) {
    return;
  }

  const paths = getPaths();
  ensureConfigFile(paths);
  const configName = basename(paths.configPath);

  try {
    configWatcher = watch(dirname(paths.configPath), { persistent: false }, (_event, filename) => {
      if (filename !== null && filename !== configName) {
        return;
      }

      if (configChangeTimer) {
        clearTimeout(configChangeTimer);
      }
      configChangeTimer = setTimeout(() => {
        configChangeTimer = null;
        void (async () => {
          try {
            const text = (await fs.readFile(paths.configPath, "utf8")).replace(/^\uFEFF/, "");
            if (revisionFor(text) === lastKnownConfigRevision) {
              return;
            }

            for (const win of BrowserWindow.getAllWindows()) {
              win.webContents.send("config:changed", { revision: revisionFor(text) });
            }
          } catch {
            // File may be mid-rename; the next watcher event retries.
          }
        })();
      }, 400);
    });
  } catch (error) {
    console.warn(`Failed to start config watcher: ${(error as Error).message || String(error)}`);
  }
}

function stopConfigWatcher() {
  if (configChangeTimer) {
    clearTimeout(configChangeTimer);
    configChangeTimer = null;
  }
  configWatcher?.close();
  configWatcher = null;
}

async function loadConfig() {
  const paths = getPaths();
  ensureConfigFile(paths);
  const { config, revision } = await readConfigStore(paths.configPath);
  lastKnownConfigRevision = revision;

  return {
    config,
    revision,
    paths,
    endpoint: getEndpoint(config),
    appName: APP_DISPLAY_NAME,
    appVersion: app.getVersion(),
    isDevelopmentRuntime,
  };
}

function getEndpoint(config: NormalizedConfig): string {
  return getChatCompletionsUrl(config);
}

function getVendorModelsUrl(vendor: { baseUrl?: string }): string {
  const baseUrl = String(vendor?.baseUrl || "").trim();
  if (!baseUrl) {
    throw new Error("Enter the vendor Base URL before refreshing models.");
  }

  const url = new URL(baseUrl);
  if (!["http:", "https:"].includes(url.protocol)) {
    throw new Error("Vendor Base URL must use HTTP or HTTPS.");
  }

  url.pathname = `${url.pathname.replace(/\/+$/, "")}/models`;
  url.search = "";
  url.hash = "";
  return url.toString();
}

async function fetchVendorModels(_event: IpcMainInvokeEvent, vendor: { baseUrl?: string; authentication?: string; apiKey?: string; apiKeyHeader?: string }): Promise<{ models: string[]; url: string }> {
  const url = getVendorModelsUrl(vendor);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  const apiKey = vendor?.authentication === "api-key" ? String(vendor?.apiKey || "").trim() : "";
  const apiKeyHeader = vendor?.apiKeyHeader || "authorization";
  const authenticationHeader = apiKeyHeader === "authorization" ? `Bearer ${apiKey}` : apiKey;

  try {
    const response = await fetch(url, {
      headers: apiKey ? { [apiKeyHeader]: authenticationHeader } : {},
      signal: controller.signal,
    });
    const text = await response.text();
    let body: unknown = null;
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }

    if (!response.ok) {
      const upstreamError = body && typeof body === "object" && "error" in body && typeof (body as { error: unknown }).error === "object"
        ? (body as { error: unknown }).error
        : body;
      const message = (upstreamError as { message?: string } | null | undefined)?.message || text || `HTTP ${response.status}`;
      const error = new Error(message) as Error & { code?: string; statusCode?: number };
      error.code = (upstreamError as { code?: string } | null | undefined)?.code || `HTTP_${response.status}`;
      error.statusCode = response.status;
      throw error;
    }

    const data = Array.isArray((body as { data?: unknown[] } | null)?.data) ? (body as { data: Array<{ id?: string }> }).data : [];
    const models = [...new Set(data.map((model) => String(model?.id || "").trim()).filter(Boolean))];
    if (!models.length) {
      throw new Error("The vendor did not return any models.");
    }

    return { models, url };
  } catch (error) {
    if ((error as Error).name === "AbortError") {
      throw new Error("Refreshing models timed out.");
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

function hasUsableVendor(config: NormalizedConfig): boolean {
  return Array.isArray(config.vendors) && config.vendors.some(isUsableVendor);
}

function isUsableVendor(vendor: NormalizedConfig["vendors"][number]): boolean {
  if (!vendor || vendor.enabled === false) {
    return false;
  }

  if (!String(vendor.name || "").trim() || !String(vendor.baseUrl || "").trim()) {
    return false;
  }

  try {
    const url = new URL(String(vendor.baseUrl).trim());
    if (!["http:", "https:"].includes(url.protocol)) {
      return false;
    }
  } catch {
    return false;
  }

  const authentication = vendor.authentication === "api-key" || (!vendor.authentication && vendor.apiKey)
    ? "api-key"
    : "none";
  return authentication !== "api-key" || Boolean(vendor.apiKey);
}

async function saveConfig(_event: IpcMainInvokeEvent, payload: unknown) {
  const { paths } = await loadConfig();
  const config = (payload as { config?: unknown } | null)?.config || payload;
  const revision = (payload as { revision?: string } | null)?.revision || "";
  const saved = await writeConfigStore(paths.configPath, config as NormalizedConfig, revision);
  lastKnownConfigRevision = saved.revision;
  applyPackagedLoginStartup(saved.config.app.startAtLogin);
  const reload = await routerController.reloadAfterSave(paths);
  const vsCodeSync = await maybeSyncVsCodeModels(saved.config);
  void inboxController?.syncConfig(saved.config);
  return { ...saved, paths, endpoint: getEndpoint(saved.config), ...reload, vsCodeSync };
}

/**
 * Runs the VS Code model sync after a save when the user enabled it. Failures
 * are reported in the result but never fail the save itself.
 */
async function maybeSyncVsCodeModels(config: NormalizedConfig): Promise<VsCodeSyncResult | undefined> {
  if (config.app.syncVsCodeModels !== true || !getRuntimeProfile().capabilities.vsCodeSync) {
    return undefined;
  }
  return syncVsCodeModels(config);
}

async function syncVsCodeModelsNow(): Promise<VsCodeSyncResult> {
  if (!getRuntimeProfile().capabilities.vsCodeSync) {
    return {
      ok: false,
      filePath: "",
      modelCount: 0,
      createdProvider: false,
      removedCount: 0,
      error: "VS Code model sync is disabled in dev mode to protect your real editor settings. Set HEIMDALL_VSCODE_MODELS_FILE to test against a separate file.",
    };
  }
  const { config } = await loadConfig();
  return syncVsCodeModels(config);
}

function getLogPath(): string {
  return resolveLogDirectory(getPaths().dataDir);
}

async function readLogs(_event: IpcMainInvokeEvent, options: { limit?: number; cursor?: string | null } & LogFilter = {}) {
  const logDirectory = getLogPath();
  const limit = clampNumber(options.limit, 80, 20, 500);
  const cursor = typeof options.cursor === "string" ? options.cursor : null;
  const filter: LogFilter = {
    levels: Array.isArray(options.levels) ? options.levels.filter((level): level is string => typeof level === "string") : undefined,
    vendor: typeof options.vendor === "string" && options.vendor ? options.vendor : undefined,
    model: typeof options.model === "string" && options.model ? options.model : undefined,
    keyword: typeof options.keyword === "string" && options.keyword ? options.keyword : undefined,
    startTime: Number.isFinite(options.startTime) ? (options.startTime as number) : undefined,
    endTime: Number.isFinite(options.endTime) ? (options.endTime as number) : undefined,
  };

  return readLogPage(logDirectory, { limit, cursor, filter });
}

// 实时跟随：router 运行期间监听 logs 目录，防抖后读取最新日期文件的新增行，
// 经 logs:appended 推给渲染进程（推送原始行，过滤在渲染端做）。
let logFollowWatcher: FSWatcher | null = null;
let logFollowTimer: NodeJS.Timeout | null = null;
let logFollowFile = "";
let logFollowOffset = 0;

function startLogFollow(): void {
  stopLogFollow();
  const logDirectory = getLogPath();
  try {
    mkdirSync(logDirectory, { recursive: true });
    const watcher = watch(logDirectory, { persistent: false }, () => scheduleLogFollowFlush());
    watcher.on("error", () => stopLogFollow());
    logFollowWatcher = watcher;
  } catch (error) {
    console.warn(`Failed to start log follow watcher: ${(error as Error).message || String(error)}`);
  }
}

function stopLogFollow(): void {
  if (logFollowTimer) {
    clearTimeout(logFollowTimer);
    logFollowTimer = null;
  }
  logFollowWatcher?.close();
  logFollowWatcher = null;
  logFollowFile = "";
  logFollowOffset = 0;
}

function scheduleLogFollowFlush(): void {
  if (logFollowTimer) {
    clearTimeout(logFollowTimer);
  }
  logFollowTimer = setTimeout(() => {
    logFollowTimer = null;
    void flushLogFollow();
  }, 200);
}

async function flushLogFollow(): Promise<void> {
  if (!logFollowWatcher) {
    return;
  }
  try {
    const logDirectory = getLogPath();
    const files = await listLogFiles(logDirectory);
    const newest = files.find((name) => DATED_LOG_FILE.test(name));
    if (!newest) {
      return;
    }
    // 首次 flush 以当前文件尺寸为起点，只推送监听开始之后写入的行
    if (logFollowFile === "") {
      logFollowFile = newest;
      logFollowOffset = (await fs.stat(join(logDirectory, newest))).size;
      return;
    }
    if (newest !== logFollowFile) {
      // 跨天轮转到新文件：从头读取
      logFollowFile = newest;
      logFollowOffset = 0;
    }
    const filePath = join(logDirectory, newest);
    const stat = await fs.stat(filePath);
    if (stat.size < logFollowOffset) {
      // 文件被截断：从头读取
      logFollowOffset = 0;
    }
    if (stat.size <= logFollowOffset) {
      return;
    }
    const handle = await fs.open(filePath, "r");
    try {
      const buffer = Buffer.alloc(stat.size - logFollowOffset);
      await handle.read(buffer, 0, buffer.length, logFollowOffset);
      const text = buffer.toString("utf8");
      const lastNewline = text.lastIndexOf("\n");
      if (lastNewline === -1) {
        return; // 尚无完整行，等下一次事件
      }
      const lines = text.slice(0, lastNewline).split("\n").filter((line) => line.length > 0);
      logFollowOffset += lastNewline + 1;
      if (lines.length === 0) {
        return;
      }
      for (const win of BrowserWindow.getAllWindows()) {
        win.webContents.send("logs:appended", { lines, ts: Date.now() });
      }
    } finally {
      await handle.close();
    }
  } catch {
    // 文件可能正被清理/轮转；重置状态，下一次事件重新校准
    logFollowFile = "";
    logFollowOffset = 0;
  }
}

async function readUsage(_event: IpcMainInvokeEvent, options: { vendor?: string; model?: string; range?: UsageRange } = {}) {
  const { paths } = await loadConfig();
  return readUsageSummary(paths.dataDir, {
    vendor: options.vendor,
    model: options.model,
    range: options.range,
  });
}

async function readPricingCache() {
  const { paths } = await loadConfig();
  return { ok: true, data: loadPricingCache(paths.dataDir) };
}

async function readModelInfoCache() {
  const { paths } = await loadConfig();
  return { ok: true, data: loadModelInfoCache(paths.dataDir) };
}

function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
  const number = Number(value);
  if (!Number.isFinite(number)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, Math.trunc(number)));
}

// 打开本地文件/目录：shell.openPath 成功返回 ""、失败返回错误串。
// 这里只把结果归约为 { ok }，原始错误串不传给渲染层（渲染层弹固定友好提示）。
async function openPathResult(target: string): Promise<{ ok: boolean }> {
  try {
    return { ok: (await shell.openPath(target)) === "" };
  } catch {
    return { ok: false };
  }
}

async function openConfigFile(): Promise<{ ok: boolean }> {
  const { paths } = await loadConfig();
  return openPathResult(paths.configPath);
}

async function openLogFile(): Promise<{ ok: boolean }> {
  const logDirectory = getLogPath();
  await fs.mkdir(logDirectory, { recursive: true });
  const logFile = join(logDirectory, logFileName(new Date()));
  // 当天文件可能尚未产生（router 未运行过）：touch 一个空文件保证可打开
  await fs.appendFile(logFile, "", "utf8");
  return openPathResult(logFile);
}

async function openDataDir(): Promise<{ ok: boolean }> {
  return openPathResult(getPaths().dataDir);
}

async function getDataDirState() {
  const dataDir = getPaths().dataDir;
  const profile = getRuntimeProfile();
  const editable = profile.capabilities.dataDirMigration;
  return {
    dataDir,
    defaultDataDir: defaultUserDataDir,
    pointerPath: profile.isPackaged ? pointerFilePath(defaultUserDataDir) : "",
    editable,
    // Computed here because the comparison is platform-aware (case-insensitive
    // on Windows only); the renderer must not re-implement it.
    isCustom: editable && !sameDirectoryPath(dataDir, defaultUserDataDir),
    warning: dataDirFallbackWarning,
  };
}

async function pickDataDir(): Promise<{ canceled: boolean; path: string }> {
  const options: OpenDialogOptions = {
    title: "Choose where Heimdall stores its data",
    buttonLabel: "Choose this folder",
    defaultPath: getPaths().dataDir,
    properties: ["openDirectory", "createDirectory"],
  };
  const result = mainWindow && !mainWindow.isDestroyed()
    ? await dialog.showOpenDialog(mainWindow, options)
    : await dialog.showOpenDialog(options);

  return { canceled: result.canceled, path: result.filePaths[0] || "" };
}

async function changeDataDir(_event: IpcMainInvokeEvent, payload: { target?: string } = {}) {
  if (!getRuntimeProfile().capabilities.dataDirMigration) {
    throw new Error("The data directory can only be changed in the installed app.");
  }

  const paths = getPaths();
  const check = validateDataDirTarget({
    target: String(payload?.target || ""),
    currentDataDir: paths.dataDir,
    defaultUserDataDir,
    installDir: dirname(process.execPath),
  });

  if (!check.ok) {
    throw new Error(check.error);
  }

  const backToDefault = sameDirectoryPath(check.path, defaultUserDataDir);

  if (sameDirectoryPath(check.path, paths.dataDir)) {
    return { ok: true, dataDir: check.path, files: 0, bytes: 0, skipped: 0, restartScheduled: false };
  }

  if (!ensureDataDirUsable(check.path)) {
    throw new Error(`Heimdall cannot write to ${check.path}. Choose another folder.`);
  }

  if (!backToDefault) {
    // The copy would overwrite whatever the target already holds, so refuse a
    // non-empty folder. Restoring the default folder is exempt: a config.json
    // there is the leftover of a fallback session, and overwriting it with the
    // real data set is exactly the recovery path.
    const conflicts = await listMigrationConflicts(paths.dataDir, check.path);
    if (conflicts.length > 0) {
      throw new Error(`${check.path} already contains ${conflicts.join(", ")}. Choose an empty folder.`);
    }
  }

  // Router holds config.json, the log file and the usage journal open, so it has
  // to release them before the files move.
  await routerController.stop();
  let migration;
  try {
    migration = await migrateDataDirContents({ from: paths.dataDir, to: check.path });
  } catch (error) {
    // The migration failed and the old data directory is intact (a failed copy
    // verification never deletes the source). Bring the Router back up on the
    // old config so the app is not left degraded.
    await routerController.start().catch(() => null);
    throw error;
  }

  // From here the data is committed to the new directory, so every remaining
  // step must still lead to the relaunch.
  await writeDataDirPointer(pointerFilePath(defaultUserDataDir), backToDefault ? null : check.path);
  dataDirFallbackWarning = "";

  // Re-point this session right away: getPaths() still reports the old folder
  // until the relaunch, and a late loadConfig() would seed a second config.json there.
  process.env.HEIMDALL_DATA_DIR = check.path;

  if (paths.configPath === join(paths.dataDir, "config.json")) {
    process.env.ROUTER_CONFIG = join(check.path, "config.json");
  }

  scheduleDataDirRestart();

  return {
    ok: true,
    dataDir: check.path,
    files: migration.files,
    bytes: migration.bytes,
    skipped: migration.skipped.length,
    restartScheduled: true,
  };
}

function scheduleDataDirRestart(): void {
  if (dataDirRestartScheduled) {
    return;
  }

  // userData and the Router environment are both fixed before the app is ready,
  // so the new location only takes effect on a full relaunch.
  dataDirRestartScheduled = true;
  trayController.setBusy("Restarting...");
  setTimeout(() => {
    app.relaunch();
    void quitApplication();
  }, 800);
}

async function getAppState() {
  const loaded = await loadConfig();
  return {
    ...loaded,
    health: await routerController.getHealth(loaded.config),
    appVersion: app.getVersion(),
  };
}

function hasHiddenStartArg(args: string[] = process.argv): boolean {
  return args.some((arg) => HIDDEN_START_ARGS.has(String(arg).toLowerCase())) || process.env.HEIMDALL_START_HIDDEN === "1";
}

function isBackgroundStartup(): boolean {
  if (hasHiddenStartArg()) {
    return true;
  }

  return app.isPackaged
    && process.platform === "darwin"
    && app.getLoginItemSettings().wasOpenedAtLogin === true;
}

async function installDownloadedUpdate(): Promise<UpdateState> {
  const updateState = getUpdateState();
  if (updateState.mock || updateState.status !== "downloaded") {
    return installUpdate();
  }

  isQuitting = true;
  trayController.setBusy("Installing update...");

  try {
    await routerController.stop();
  } catch (error) {
    trayController.showNotification("Heimdall", `Failed to stop Router before update: ${(error as Error).message || String(error)}`);
    isQuitting = false;
    trayController.setBusy("");
    throw error;
  }

  let result: UpdateState;
  try {
    result = await installUpdate();
  } catch (error) {
    isQuitting = false;
    trayController.setBusy("");
    void recoverRouterAfterFailedUpdate();
    throw error;
  }

  // installUpdate() can also fail without throwing (e.g. the temp installer
  // was cleaned up). In that case the Router is already stopped, so restart it.
  if (result.status === "error") {
    isQuitting = false;
    trayController.setBusy("");
    void recoverRouterAfterFailedUpdate();
  }

  return result;
}

async function recoverRouterAfterFailedUpdate(): Promise<void> {
  try {
    const result = await routerController.start();
    if (!result.health.ok) {
      trayController.showNotification("Heimdall", `Update install failed and Router did not recover: ${healthDetail(result.health)}`);
      return;
    }
    trayController.showNotification("Heimdall", "The update install failed, but the Router was restarted.");
  } catch (error) {
    trayController.showNotification("Heimdall", `Update install failed and Router could not be restarted: ${(error as Error).message || String(error)}`);
  }
}

const TRAY_DOWNLOAD_REFRESH_INTERVAL_MS = 1500;
let lastTrayUpdateStatus = "";
let lastTrayUpdatePercent = -1;
let lastTrayUpdateAt = 0;

function handleUpdateStateChanged(state: UpdateState) {
  const percent = Math.round(Number(state.progress?.percent || 0));
  const now = Date.now();
  if (state.status !== "downloading" || state.status !== lastTrayUpdateStatus) {
    lastTrayUpdateStatus = state.status;
    lastTrayUpdatePercent = percent;
    lastTrayUpdateAt = now;
    trayController.updateMenu();
    return;
  }

  if (percent !== lastTrayUpdatePercent && now - lastTrayUpdateAt >= TRAY_DOWNLOAD_REFRESH_INTERVAL_MS) {
    lastTrayUpdatePercent = percent;
    lastTrayUpdateAt = now;
    trayController.updateMenu();
  }
}

async function startRouterForBackgroundStartup(): Promise<void> {
  try {
    const { config } = await loadConfig();
    if (!hasUsableVendor(config)) {
      trayController.setConfigurationIssue("No enabled vendors configured.");
      return;
    }

    const result = await routerController.start();
    if (!result.health?.ok) {
      trayController.showNotification("Heimdall startup issue", healthDetail(result.health));
    }
  } catch (error) {
    await trayController.refreshStatus().catch(() => null);
    trayController.showNotification("Heimdall failed to start", (error as Error).message || String(error));
  }
}

function sendNotificationsUpdated(state: NotificationFeedState) {
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
    mainWindow.webContents.send("notifications:updated", state);
  }
}

function showMainWindow() {
  if (!app.isReady()) {
    return;
  }

  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow({ showWhenReady: true });
    return;
  }

  const wasHidden = !mainWindow.isVisible();
  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }
  mainWindow.show();
  mainWindow.focus();
  if (wasHidden && notificationManager) {
    notificationManager.resetSessionSnooze();
    void notificationManager.refreshIfStale();
  }
}

function requestWindowCloseConfirmation(window: BrowserWindow | null) {
  if (closePromptActive || !window || window.isDestroyed()) {
    return;
  }

  closePromptActive = true;

  if (window.webContents.isDestroyed()) {
    closePromptActive = false;
    window.hide();
    return;
  }

  window.webContents.send("app:confirmClose");
}

async function handleWindowClose(window: BrowserWindow | null): Promise<void> {
  try {
    const { config } = await loadConfig();
    const closeBehavior = config.app?.closeBehavior || DEFAULT_CONFIG.app.closeBehavior;

    if (closeBehavior === "exit") {
      await quitApplication();
      return;
    }

    if (closeBehavior === "ask") {
      requestWindowCloseConfirmation(window);
      return;
    }

    closePromptActive = false;
    if (window && !window.isDestroyed()) {
      window.hide();
    }
  } catch (error) {
    trayController.showNotification("Heimdall", `Failed to read close behavior: ${(error as Error).message || String(error)}`);
    requestWindowCloseConfirmation(window);
  }
}

async function quitApplication(): Promise<void> {
  if (isQuitting) {
    return;
  }

  isQuitting = true;
  trayController.setBusy("Stopping Router...");

  try {
    await routerController.stop();
  } catch (error) {
    trayController.showNotification("Heimdall", `Failed to stop Router: ${(error as Error).message || String(error)}`);
  } finally {
    trayController.dispose();
    app.quit();
  }
}

function getTitleBarHeightPx(): number {
  return Math.max(32, Math.round(50 * (effectiveUiScalePercent / 100)));
}

function updateTitleBarOverlay() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const titleBarHeight = getTitleBarHeightPx();
  if (process.platform === "darwin") {
    const windowWithButtons = mainWindow as BrowserWindow & {
      setWindowButtonPosition?: (position: { x: number; y: number }) => void;
    };
    if (typeof windowWithButtons.setWindowButtonPosition === "function") {
      windowWithButtons.setWindowButtonPosition({
        x: 18,
        y: Math.max(10, Math.round((titleBarHeight - 14) / 2)),
      });
    }
    return;
  }
  const symbolColor = nativeTheme.shouldUseDarkColors ? "#94A3B8" : "#475569";
  mainWindow.setTitleBarOverlay({ color: "#00000000", symbolColor, height: titleBarHeight });
}

let shellTheme: "system" | "light" | "dark" = "system";
let shellUiScale: UiScaleMode = "auto";
let effectiveUiScalePercent: UiScalePresetPercent = 100;
let uiScaleSyncTimer: ReturnType<typeof setTimeout> | null = null;

function applyShellTheme(theme: "system" | "light" | "dark") {
  shellTheme = theme;
  nativeTheme.themeSource = theme;
  updateTitleBarOverlay();
  inboxController?.setTheme(theme);
}

function resolveInitialDisplay() {
  try {
    return screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  } catch {
    return screen.getPrimaryDisplay();
  }
}

function resolveWindowDisplay(window: BrowserWindow) {
  try {
    return screen.getDisplayMatching(window.getBounds());
  } catch {
    return resolveInitialDisplay();
  }
}

function applyZoomFactorToWindow(window: BrowserWindow, percent: UiScalePresetPercent) {
  if (window.isDestroyed() || window.webContents.isDestroyed()) return;
  const factor = percent / 100;
  if (Math.abs(window.webContents.getZoomFactor() - factor) > 0.001) {
    window.webContents.setZoomFactor(factor);
  }
}

function syncMainWindowUiScale({
  notifyRenderer = false,
  forceZoom = false,
}: { notifyRenderer?: boolean; forceZoom?: boolean } = {}): UiScalePresetPercent {
  const display = mainWindow && !mainWindow.isDestroyed()
    ? resolveWindowDisplay(mainWindow)
    : resolveInitialDisplay();
  const nextPercent = resolveEffectiveUiScalePercent(shellUiScale, display.workAreaSize);
  const changed = nextPercent !== effectiveUiScalePercent;
  effectiveUiScalePercent = nextPercent;

  if (mainWindow && !mainWindow.isDestroyed()) {
    if (changed || forceZoom) {
      applyZoomFactorToWindow(mainWindow, nextPercent);
      updateTitleBarOverlay();
    }
    if (notifyRenderer && changed && !mainWindow.webContents.isDestroyed()) {
      mainWindow.webContents.send("app:uiScaleChanged", {
        mode: shellUiScale,
        effectivePercent: nextPercent,
      });
    }
  }

  return nextPercent;
}

function createWindow({ showWhenReady = true }: { showWhenReady?: boolean } = {}): BrowserWindow {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (showWhenReady) {
      showMainWindow();
    }
    return mainWindow;
  }

  const isMac = process.platform === "darwin";
  const initialDisplay = resolveInitialDisplay();
  const initialBounds = clampWindowBoundsToWorkArea(initialDisplay.workArea);
  effectiveUiScalePercent = resolveEffectiveUiScalePercent(shellUiScale, initialDisplay.workAreaSize);
  const initialTitleBarHeight = getTitleBarHeightPx();

  mainWindow = new BrowserWindow({
    show: false,
    x: initialBounds.x,
    y: initialBounds.y,
    width: initialBounds.width,
    height: initialBounds.height,
    minWidth: initialBounds.minWidth,
    minHeight: initialBounds.minHeight,
    icon: createAppIcon() || undefined,
    backgroundColor: "#00000000",
    title: APP_DISPLAY_NAME,
    // 无边框窗口：macOS 用红绿灯 + under-window 毛玻璃，
    // Windows 用 titleBarOverlay 接管右上角控制按钮 + mica 云母材质
    titleBarStyle: "hidden",
    ...(isMac
      ? {
          trafficLightPosition: {
            x: 18,
            y: Math.max(10, Math.round((initialTitleBarHeight - 14) / 2)),
          },
          vibrancy: "under-window",
          visualEffectState: "active",
        }
      : {
          backgroundMaterial: "mica",
          titleBarOverlay: {
            color: "#00000000",
            symbolColor: nativeTheme.shouldUseDarkColors ? "#94A3B8" : "#475569",
            // 与 .electron-shell .app-shell 的 50px（按 zoomFactor 等比对齐）顶部标题栏对齐
            height: initialTitleBarHeight,
          },
        }),
    webPreferences: {
      preload: join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  mainWindow.setMenu(null);

  if (showWhenReady) {
    windowsToShowOnReady.add(mainWindow);
  }

  const createdWindow = mainWindow;
  const scheduleAutoScaleSync = () => {
    if (shellUiScale !== "auto") return;
    if (uiScaleSyncTimer) {
      clearTimeout(uiScaleSyncTimer);
    }
    uiScaleSyncTimer = setTimeout(() => {
      uiScaleSyncTimer = null;
      syncMainWindowUiScale({ notifyRenderer: true });
    }, 120);
  };
  const onImmediateScaleCheck = () => {
    if (shellUiScale !== "auto") return;
    if (uiScaleSyncTimer) {
      clearTimeout(uiScaleSyncTimer);
      uiScaleSyncTimer = null;
    }
    syncMainWindowUiScale({ notifyRenderer: true });
  };
  const onDisplayChange = () => scheduleAutoScaleSync();

  createdWindow.on("move", scheduleAutoScaleSync);
  createdWindow.on("moved", onImmediateScaleCheck);
  createdWindow.on("maximize", onImmediateScaleCheck);
  createdWindow.on("unmaximize", onImmediateScaleCheck);
  createdWindow.on("restore", onImmediateScaleCheck);
  screen.on("display-metrics-changed", onDisplayChange);
  screen.on("display-added", onDisplayChange);
  screen.on("display-removed", onDisplayChange);

  const showFallback = showWhenReady ? setTimeout(() => {
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()) {
      mainWindow.show();
    }
  }, 4000) : null;
  mainWindow.on("close", (event) => {
    if (isQuitting) {
      return;
    }

    event.preventDefault();
    void handleWindowClose(mainWindow);
  });
  mainWindow.once("closed", () => {
    if (showFallback) {
      clearTimeout(showFallback);
    }
    if (uiScaleSyncTimer) {
      clearTimeout(uiScaleSyncTimer);
      uiScaleSyncTimer = null;
    }
    screen.removeListener("display-metrics-changed", onDisplayChange);
    screen.removeListener("display-added", onDisplayChange);
    screen.removeListener("display-removed", onDisplayChange);
    windowsToShowOnReady.delete(createdWindow);
    if (mainWindow === createdWindow) {
      mainWindow = null;
    }
  });

  mainWindow.webContents.on("will-navigate", (event) => {
    event.preventDefault();
  });
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  mainWindow.webContents.on("dom-ready", () => {
    applyZoomFactorToWindow(createdWindow, effectiveUiScalePercent);
  });
  createdWindow.webContents.once("did-finish-load", () => {
    // Pre-warm the hidden Agent Inbox popup only after mainWindow finishes loading
    // so startup isn't slowed and window-ready ordering stays deterministic.
    inboxController?.warmPopup();
  });

  // 首帧主题与缩放注入：把可靠的 shellTheme / osDark / uiScale 传给渲染进程，
  // 规避首启竞态与首次缩放跳变。
  const osDark = String(nativeTheme.shouldUseDarkColors);
  const uiScaleParam = shellUiScale;
  const effectiveScaleParam = String(effectiveUiScalePercent);
  applyZoomFactorToWindow(mainWindow, effectiveUiScalePercent);
  const rendererUrl = process.env.ELECTRON_RENDERER_URL;
  if (rendererUrl) {
    const url = new URL(validateRendererUrl(rendererUrl));
    url.searchParams.set("theme", shellTheme);
    url.searchParams.set("osDark", osDark);
    url.searchParams.set("uiScale", uiScaleParam);
    url.searchParams.set("effectiveScale", effectiveScaleParam);
    mainWindow.loadURL(url.toString());
  } else {
    mainWindow.loadFile(join(__dirname, "..", "dist", "index.html"), {
      query: { theme: shellTheme, osDark, uiScale: uiScaleParam, effectiveScale: effectiveScaleParam },
    });
  }

  return mainWindow;
}

function validateRendererUrl(value: string): string {
  if (app.isPackaged) {
    throw new Error("ELECTRON_RENDERER_URL is only allowed in development.");
  }

  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol) || !["127.0.0.1", "localhost", "::1"].includes(url.hostname)) {
    throw new Error("ELECTRON_RENDERER_URL must point to a localhost development server.");
  }

  return url.toString();
}

function applyPackagedLoginStartup(enabled: boolean) {
  if (!getRuntimeProfile().capabilities.loginStartup || !["darwin", "win32"].includes(process.platform)) {
    return;
  }

  if (process.platform === "win32") {
    app.setLoginItemSettings({
      openAtLogin: enabled === true,
      path: process.execPath,
      args: ["--hidden"],
    });
    return;
  }

  app.setLoginItemSettings({ openAtLogin: enabled === true, openAsHidden: true });
}

function registerIpcHandler(
  channel: string,
  handler: (event: IpcMainInvokeEvent, ...args: any[]) => unknown | Promise<unknown>,
  options: { allowInboxWindows?: boolean } = {},
) {
  ipcMain.handle(channel, async (event, ...args) => {
    const isMainSender = Boolean(mainWindow && !mainWindow.isDestroyed() && event.sender === mainWindow.webContents);
    const isInboxSender = Boolean(options.allowInboxWindows && inboxController?.isTrustedSender(event.sender));
    if (!isMainSender && !isInboxSender) {
      throw new Error(`Rejected IPC request from an untrusted sender: ${channel}`);
    }
    const parsedArgs = parseIpcRequest(channel, args) as unknown[];
    try {
      const response = await handler(event, ...parsedArgs);
      return parseIpcResponse(channel, response);
    } catch (error) {
      console.error(`[IPC ${channel}] handler failed:`, error);
      throw error;
    }
  });
}

const routerController = createRouterController({
  getPaths,
  loadConfig,
  hasUsableVendor,
  getTray: () => trayController,
  startLogFollow,
  stopLogFollow,
  logDirectory: getLogPath,
  onInboxUpdated: () => {
    inboxController?.handleRouterInboxUpdated();
  },
});

const trayController = createTrayController({
  createAppIcon: createTrayIcon,
  downloadUpdate,
  getHealth: (options?: any) => routerController.getHealth(null, options),
  getUpdateState,
  installUpdate: installDownloadedUpdate,
  isQuitting: () => isQuitting,
  openLogFile,
  pauseUpdate,
  quitApplication,
  restartRouter: routerController.restart,
  showMainWindow,
  startRouter: routerController.start,
  stopRouter: routerController.stop,
  getInboxMenuInfo: () => ({
    count: inboxController?.getItems().length ?? 0,
    capsuleEnabled: Boolean(inboxController && currentInboxCapsuleEnabled),
  }),
  toggleInboxPopup: () => inboxController?.togglePopup("cursor"),
  toggleInboxCapsule: () => inboxController ? inboxController.toggleCapsule() : Promise.resolve(),
  clearInbox: () => inboxController ? inboxController.clearAll() : Promise.resolve(),
});

let currentInboxCapsuleEnabled = false;

configureRuntimeIdentity();
app.setAppUserModelId(APP_USER_MODEL_ID);

registerIpcHandler("app:getState", getAppState);
registerIpcHandler("app:rendererReady", (event) => {
  const window = BrowserWindow.fromWebContents(event.sender);
  if (window && !window.isDestroyed() && windowsToShowOnReady.has(window) && !window.isVisible()) {
    window.show();
    windowsToShowOnReady.delete(window);
  }
  void notificationManager?.refreshIfStale();
  return { ok: true };
});
registerIpcHandler("app:setTheme", (_event, theme) => {
  applyShellTheme(theme as "system" | "light" | "dark");
  return { ok: true };
});
// 订阅握手：渲染进程注册 onOsDarkChange 后回放当前 OS 深色状态，
// 覆盖 createWindow 快照与监听器注册之间 OS 切换导致推送丢失的窗口期。
registerIpcHandler("app:osDark", () => {
  return { osDark: nativeTheme.shouldUseDarkColors };
});
registerIpcHandler("app:setUiScale", (_event, uiScale) => {
  shellUiScale = normalizeUiScale(uiScale);
  const effectivePercent = syncMainWindowUiScale({ notifyRenderer: false, forceZoom: true });
  return { ok: true, effectivePercent };
});
registerIpcHandler("app:getUiScale", () => {
  const effectivePercent = syncMainWindowUiScale({ notifyRenderer: false });
  return { mode: shellUiScale, effectivePercent };
});
registerIpcHandler("app:hideToTray", () => {
  closePromptActive = false;
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.hide();
  }
  return { ok: true };
});
registerIpcHandler("app:cancelClose", () => {
  closePromptActive = false;
  return { ok: true };
});
registerIpcHandler("app:quitAndStop", async () => {
  closePromptActive = false;
  await quitApplication();
  return { ok: true };
});
registerIpcHandler("config:load", loadConfig);
registerIpcHandler("config:save", saveConfig);
registerIpcHandler("vendor:listModels", fetchVendorModels);
registerIpcHandler("router:start", routerController.start);
registerIpcHandler("router:stop", routerController.stop);
registerIpcHandler("router:restart", routerController.restart);
registerIpcHandler("router:health", (_event, options) => routerController.getHealth(null, options));
registerIpcHandler("logs:read", readLogs);
registerIpcHandler("usage:summary", readUsage);
registerIpcHandler("pricing:loadCache", readPricingCache);
registerIpcHandler("model-info:loadCache", readModelInfoCache);
registerIpcHandler("file:openConfig", openConfigFile);
registerIpcHandler("file:openLog", openLogFile);
registerIpcHandler("dataDir:getState", getDataDirState);
registerIpcHandler("dataDir:pick", pickDataDir);
registerIpcHandler("dataDir:change", changeDataDir);
registerIpcHandler("dataDir:open", openDataDir);
registerIpcHandler("update:getState", getUpdateState);
registerIpcHandler("update:check", (_event, options) => checkForUpdates(options));
registerIpcHandler("update:download", downloadUpdate);
registerIpcHandler("update:pause", pauseUpdate);
registerIpcHandler("update:install", installDownloadedUpdate);
registerIpcHandler("update:openReleasePage", openReleasePage);
registerIpcHandler("repo:openRepo", async () => {
  try {
    await shell.openExternal(REPO_URL);
    return { ok: true };
  } catch {
    return { ok: false };
  }
});
registerIpcHandler("clipboard:writeText", (_event, text) => {
  clipboard.writeText(String(text || ""));
  return { ok: true };
});
registerIpcHandler("vscode:sync", syncVsCodeModelsNow);
registerIpcHandler("notifications:getActive", () => notificationManager?.getActiveState() ?? { notifications: [], totalCount: 0 });
registerIpcHandler("notifications:dismiss", (_event, payload) =>
  notificationManager?.dismiss((payload as { id: string }).id) ?? { notifications: [], totalCount: 0 },
);
registerIpcHandler("notifications:snooze", (_event, payload) =>
  notificationManager?.snooze((payload as { id: string }).id) ?? { notifications: [], totalCount: 0 },
);
registerIpcHandler("notifications:openAction", (_event, payload) =>
  notificationManager?.openAction((payload as { id: string }).id) ?? { ok: false },
);
registerIpcHandler("inbox:getState", () => inboxController!.getState(), { allowInboxWindows: true });
registerIpcHandler("inbox:remove", (_event, payload) =>
  inboxController!.removeItem((payload as { id: string }).id),
  { allowInboxWindows: true },
);
registerIpcHandler("inbox:clear", () => inboxController!.clearAll(), { allowInboxWindows: true });
registerIpcHandler("inbox:jump", (_event, payload) =>
  inboxController!.jumpToSession((payload as { id: string }).id),
  { allowInboxWindows: true },
);
registerIpcHandler("inbox:testEvent", (_event, payload) =>
  inboxController!.sendTestEvent((payload as { source: string }).source),
);
registerIpcHandler("inbox:setAgentEnabled", (_event, payload) => {
  const { agent, enabled } = payload as { agent: "copilot" | "antigravity" | "codex"; enabled: boolean };
  return inboxController!.setAgentEnabled(agent, enabled);
});
registerIpcHandler("inbox:updateSettings", async (_event, payload) => {
  const next = await inboxController!.updateSettings(payload as Record<string, unknown>);
  currentInboxCapsuleEnabled = next.config.enabled && next.config.capsuleEnabled;
  return next;
});
registerIpcHandler("inbox:togglePopup", (_event, payload) => {
  inboxController!.togglePopup((payload as { anchor?: "cursor" | "capsule" } | undefined)?.anchor ?? "cursor");
  return { ok: true };
}, { allowInboxWindows: true });
registerIpcHandler("inbox:hidePopup", () => {
  inboxController!.hidePopup();
  return { ok: true };
}, { allowInboxWindows: true });
registerIpcHandler("inbox:resizePopup", (_event, payload) => {
  inboxController!.resizePopup((payload as { height: number }).height);
  return { ok: true };
}, { allowInboxWindows: true });
registerIpcHandler("inbox:moveCapsule", (_event, payload) => {
  const { x, y } = payload as { x: number; y: number };
  inboxController!.moveCapsule(x, y);
  return { ok: true };
}, { allowInboxWindows: true });
registerIpcHandler("inbox:openMain", () => {
  showMainWindow();
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
    mainWindow.webContents.send("inbox:openTab");
  }
  return { ok: true };
}, { allowInboxWindows: true });

const hasSingleInstanceLock = app.requestSingleInstanceLock();

if (!hasSingleInstanceLock) {
  app.quit();
} else {
  app.on("second-instance", (_event, commandLine) => {
    if (hasHiddenStartArg(commandLine)) {
      void startRouterForBackgroundStartup();
      return;
    }

    showMainWindow();
  });

  app.whenReady().then(async () => {
    // OS 主题变化时：刷新标题栏符号色（跟随系统模式下 nativeTheme 仍为 system，
    // 不会触发 applyShellTheme），并权威推送给渲染进程刷新 knownOsDark。
    // 注册在 loadConfig 之前：配置损坏导致 catch 跳过后续代码时监听器仍生效。
    nativeTheme.on("updated", () => {
      updateTitleBarOverlay();
      // 仅在跟随系统模式下向渲染层同步真实 OS 深浅色；固定 light/dark 时
      // nativeTheme.shouldUseDarkColors 反映的是应用自身覆盖值，不得污染 osDarkFromMain。
      if (mainWindow && !mainWindow.isDestroyed() && shellTheme === "system") {
        mainWindow.webContents.send("app:osDark", nativeTheme.shouldUseDarkColors);
      }
    });
    try {
      const { config } = await loadConfig();
      applyPackagedLoginStartup(config.app.startAtLogin);
      applyShellTheme(config.app.theme);
      shellUiScale = normalizeUiScale(config.app.uiScale);
    } catch (error) {
      trayController.showNotification("Heimdall", `Failed to load startup settings: ${(error as Error).message || String(error)}`);
    }
    if (dataDirFallbackWarning) {
      trayController.showNotification("Heimdall", dataDirFallbackWarning);
    }

    startConfigWatcher();
    // 一次性日志清理（幂等、非致命）
    void cleanupOldLogs(getLogPath()).catch(() => null);
    configureUpdaterLogging(getPaths().dataDir);
    try {
      notificationLogger = createLogger(getPaths().dataDir);
    } catch (error) {
      console.error("[Notifications] failed to create log writer:", error);
    }
    notificationManager = createNotificationManager({
      dataDir: getPaths().dataDir,
      appVersion: !app.isPackaged && process.env.HEIMDALL_APP_VERSION_OVERRIDE
        ? process.env.HEIMDALL_APP_VERSION_OVERRIDE
        : app.getVersion(),
      platform: process.platform,
      mockMode: !app.isPackaged ? String(process.env.HEIMDALL_MOCK_NOTIFICATIONS || "") : "",
      logger: notificationLogger ?? undefined,
      openExternal: (url) => shell.openExternal(url),
      onChange: sendNotificationsUpdated,
    });
    notificationManager.initialize();
    initializeUpdater();
    onUpdateState(handleUpdateStateChanged);
    trayController.create();
    inboxController = createInboxController({
      getPaths,
      loadConfig,
      saveInboxConfig: async (patch) => {
        const loaded = await loadConfig();
        const nextConfig = normalizeConfig({
          ...loaded.config,
          inbox: { ...loaded.config.inbox, ...patch },
        });
        const saved = await writeConfigStore(loaded.paths.configPath, nextConfig, loaded.revision);
        lastKnownConfigRevision = saved.revision;
        currentInboxCapsuleEnabled = saved.config.inbox.enabled && saved.config.inbox.capsuleEnabled;
        // 主进程内部更新 inbox（如拖拽悬浮胶囊或首次自动初始化）也会变更 config.json 的 revision，
        // 必须同步推送给渲染进程，否则后续保存供应商/设置会误报 CONFIG_CONFLICT。
        for (const win of BrowserWindow.getAllWindows()) {
          if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
            win.webContents.send("config:changed", {
              revision: saved.revision,
              inboxOnly: true,
              inbox: saved.config.inbox,
            });
          }
        }
        return saved.config.inbox;
      },
      isRouterRunning: () => routerController.getRunningChild() !== null,
      openExternal: (url) => shell.openExternal(url),
      openPath: (target) => shell.openPath(target),
      getTheme: () => shellTheme,
      allowGlobalHotkey: getRuntimeProfile().capabilities.globalHotkey,
      preloadPath: join(__dirname, "preload.cjs"),
      rendererDistIndex: join(__dirname, "..", "dist", "index.html"),
      validateRendererUrl,
      onSnapshotChanged: (snapshot) => {
        if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
          mainWindow.webContents.send("inbox:changed", snapshot);
        }
      },
      onChanged: () => {
        trayController.updateMenu();
      },
    });
    if (isBackgroundStartup()) {
      void startRouterForBackgroundStartup();
    } else {
      // Create mainWindow before initializing Agent Inbox so hidden popup/capsule
      // windows never precede the primary window (e.g. Electron firstWindow() callers).
      createWindow();
    }
    try {
      const { config } = await loadConfig();
      currentInboxCapsuleEnabled = config.inbox.enabled && config.inbox.capsuleEnabled;
      await inboxController.initialize(config);
      if (isBackgroundStartup() || (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isLoadingMainFrame())) {
        inboxController.warmPopup();
      }
    } catch (error) {
      console.error("[Inbox] failed to initialize:", error);
    }
    await trayController.refreshStatus().catch(() => null);
    void checkForUpdates().catch(() => null);
  });

  app.on("window-all-closed", () => {});

  app.on("before-quit", () => {
    isQuitting = true;
    stopConfigWatcher();
    stopLogFollow();
    void inboxController?.dispose();
    inboxController = null;
    notificationManager?.dispose();
    notificationManager = null;
    notificationLogger?.close();
    notificationLogger = null;
    disposeUpdater();
    disposeUpdaterLogging();
    trayController.dispose();
  });

  app.on("activate", () => {
    showMainWindow();
  });
}
