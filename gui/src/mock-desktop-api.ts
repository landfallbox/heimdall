/**
 * In-memory mock of the Heimdall desktop API for browser previews.
 *
 * In the Electron app (dev or packaged), gui/electron/preload.cjs installs
 * the real bridge before any page script runs; this module detects it via
 * the `__heimdallPreload` marker and stays a no-op. (The user agent alone
 * cannot work: VS Code's integrated browser is Electron-based too.) When
 * the vite dev server is opened in a plain browser, main.tsx loads this
 * module (dev builds only) so the UI can be exercised without the main
 * process.
 *
 * The mock keeps an in-memory config so saveConfig echoes back a full
 * normalized config plus a fresh revision, mirroring the IPC contracts in
 * gui/electron/ipc-contracts.ts.
 */
import type { HeimdallDesktopApi, SaveConfigResult } from "./desktop-api.ts";
import { logLineMatchesFilter } from "./app-model.ts";
import type { HealthState, LogPage, NotificationFeedState, RemoteNotification, UsageSummary } from "./types.ts";

const hasRealPreload = Boolean(
  (window.heimdall as { __heimdallPreload?: boolean } | undefined)?.__heimdallPreload,
);

interface MockConfig {
  app: { closeBehavior: string; startAtLogin: boolean; syncVsCodeModels: boolean; theme: string };
  router: {
    host: string;
    port: number;
    apiKey: string;
    requestTimeoutMs: number;
    maxBodyBytes: number;
    fallbackStatusCodes: number[];
  };
  vendors: Array<{
    name: string;
    baseUrl: string;
    models: Array<{
      id: string;
      enabled: boolean;
      pricing?: Record<string, unknown>;
      enableThinking?: boolean;
      vscode?: Record<string, unknown>;
    }>;
    authentication: string;
    apiKey?: string;
    apiKeyHeader: string;
    requestFormat: string;
    enabled: boolean;
  }>;
}

const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

let revision = `mock-${Date.now().toString(16)}`;
let running = false;

const config: MockConfig = {
  app: { closeBehavior: "tray", startAtLogin: false, syncVsCodeModels: false, theme: "system" },
  router: {
    host: "127.0.0.1",
    port: 4000,
    apiKey: "mock-router-token",
    requestTimeoutMs: 30000,
    maxBodyBytes: 52428800,
    fallbackStatusCodes: [408, 409, 425, 429, 500, 502, 503, 504],
  },
    vendors: [
    {
      name: "Demo (Pricing Demo)",
      baseUrl: "http://127.0.0.1:4100/v1",
      models: [
        {
          id: "deepseek-chat",
          enabled: true,
          pricing: { mode: "deepseek" },
          vscode: { name: "DeepSeek-V3 (Time-of-Use)", toolCalling: true, contextWindow: 64000, maxOutputTokens: 8192 }
        },
        {
          id: "qwen3.8-max-0902",
          enabled: true,
          pricing: { mode: "openai" },
          vscode: { name: "Qwen3.8 Max (Tiered)", toolCalling: true, vision: true, contextWindow: 1000000, maxOutputTokens: 8192 }
        },
        {
          id: "deepseek-reasoner",
          enabled: true,
          pricing: { mode: "deepseek" },
          enableThinking: true,
          vscode: { name: "DeepSeek-R1 (Time-of-Use Reasoning)", toolCalling: true, thinking: true, contextWindow: 64000, maxOutputTokens: 8192 }
        },
        {
          id: "qwen-plus",
          enabled: true,
          pricing: { mode: "openai" },
          vscode: { name: "Qwen Plus (Tiered)", toolCalling: true, contextWindow: 131072, maxOutputTokens: 8192 }
        },
        {
          id: "gpt-5-mini",
          enabled: true,
          pricing: { mode: "openai" },
          vscode: { name: "GPT-5 Mini (Standard)", toolCalling: true, contextWindow: 128000, maxOutputTokens: 16384 }
        },
      ],
      authentication: "api-key",
      apiKey: "sk-demo-key-123456",
      apiKeyHeader: "Authorization",
      requestFormat: "chat-completions",
      enabled: true,
    },
    {
      name: "DeepSeek Official",
      baseUrl: "https://api.deepseek.com/v1",
      models: [
        { id: "deepseek-chat", enabled: true, pricing: { mode: "deepseek" } },
        { id: "deepseek-reasoner", enabled: true, pricing: { mode: "deepseek" }, enableThinking: true },
      ],
      authentication: "api-key",
      apiKey: "sk-deepseek-mock",
      apiKeyHeader: "Authorization",
      requestFormat: "chat-completions",
      enabled: true,
    },
    {
      name: "Qwen DashScope",
      baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
      models: [
        { id: "qwen3.8-max-0902", enabled: true, pricing: { mode: "openai" } },
        { id: "qwen-plus", enabled: true, pricing: { mode: "openai" } },
      ],
      authentication: "api-key",
      apiKey: "sk-qwen-mock",
      apiKeyHeader: "Authorization",
      requestFormat: "chat-completions",
      enabled: true,
    },
  ],
};

const endpoint = () => `http://${config.router.host}:${config.router.port}/v1`;

const health = (): HealthState => {
  const url = `${endpoint()}/health`;
  if (running) {
    const vendors = config.vendors
      .filter((vendor) => vendor.enabled)
      .map((vendor, index) => ({
        priority: index,
        models: vendor.models
          .filter((model) => model.enabled)
          .map((model) => ({ id: model.id, circuit: { state: "closed" } })),
      }));
    return {
      ok: true,
      status: 200,
      url,
      body: { model: "mock", instanceId: "mock-instance", vendors },
      processCount: 1,
      processLogPath: "logs/router.log",
    };
  }
  return {
    ok: false,
    url,
    error: `connect ECONNREFUSED ${config.router.host}:${config.router.port} (mock)`,
    processCount: 0,
  };
};

const enabledModelCount = () =>
  config.vendors.reduce(
    (count, vendor) => count + vendor.models.filter((model) => model.enabled).length,
    0,
  );

const vscodeSync = () => ({
  ok: true,
  filePath: "C:\\Users\\mock\\AppData\\Roaming\\Code\\User\\chatLanguageModels.json",
  modelCount: enabledModelCount(),
  createdProvider: false,
  removedCount: 0,
});

const emptyPeriod = () => ({
  totalTokens: 0,
  inputTokens: 0,
  cachedInputTokens: 0,
  outputTokens: 0,
  requestCount: 0,
  usageCoverage: 0,
  priceCoverage: 0,
  costs: [],
});

const idleUpdateState = () => ({
  status: "idle",
  supported: false,
  currentVersion: "0.0.0-mock",
  availableVersion: "",
  releaseName: "",
  releaseNotes: "",
  progress: null,
  error: "",
  lastCheckedAt: "",
});

const logLines = [
  JSON.stringify({ time: "2026-10-14T01:00:00.000Z", level: "info", event: "router_started", vendor: "mock-vendor", message: "Router started (mock) on 127.0.0.1:4000" }),
  JSON.stringify({ time: "2026-10-14T01:00:05.000Z", level: "info", event: "request_completed", vendor: "mock-vendor", model: "mock-large", statusCode: 200, elapsedMs: 12, requestId: "req-mock-1" }),
  JSON.stringify({ time: "2026-10-14T01:00:09.000Z", level: "warn", event: "request_fallback", vendor: "mock-vendor", model: "mock-small", statusCode: 504, elapsedMs: 3000, requestId: "req-mock-2", errorMessage: "Upstream timeout, falling back (mock)" }),
];

const mockNotificationParams = new URLSearchParams(window.location.search);
let mockNotifications: RemoteNotification[] = mockNotificationParams.get("mockNotification")
  ? [
      {
        id: "mock-browser-notice",
        title: "Remote notification preview",
        body: "This is the in-app modal dialog preview in browser mode.\n\nClick Got it to permanently dismiss, or close to snooze until next launch.",
        severity: "warning",
        dismissible: true,
        publishedAt: "2026-12-13T12:00:00Z",
        action: { label: "Open Heimdall Repo", url: "https://github.com/landfallbox/heimdall" },
      },
    ]
  : [];
const mockNotificationListeners = new Set<(state: NotificationFeedState) => void>();
const mockNotificationState = (): NotificationFeedState => ({
  notifications: [...mockNotifications],
  totalCount: mockNotifications.length,
});

if (!hasRealPreload) {
  const mock: HeimdallDesktopApi = {
    getState: async () => ({
      appName: "Heimdall",
      appVersion: "0.0.0-mock",
      isDevelopmentRuntime: true,
      config: clone(config),
      revision,
    }),
    loadConfig: async () => ({
      appName: "Heimdall",
      appVersion: "0.0.0-mock",
      isDevelopmentRuntime: true,
      config: clone(config),
      revision,
    }),
    saveConfig: async (payload) => {
      const next = payload?.config ?? payload;
      if (!next || typeof next !== "object") {
        throw new Error("Mock: saveConfig received no config.");
      }
      Object.assign(config, clone(next));
      revision = `mock-${Date.now().toString(16)}`;
      const result: SaveConfigResult = {
        config: clone(config),
        revision,
        applied: true,
        restartRequired: false,
        restartFields: [],
        reloadError: "",
      };
      if (config.app.syncVsCodeModels) {
        result.vsCodeSync = vscodeSync();
      }
      return result;
    },
    rendererReady: async () => undefined,
    setTheme: async () => ({ ok: true }),
    hideToTray: async () => undefined,
    cancelClose: async () => undefined,
    quitAndStop: async () => undefined,
    listVendorModels: async (vendor) => {
      const vendorModels = (vendor as { models?: Array<{ id: string }> } | null)?.models?.map(m => m.id) ?? [];
      const catalogModels = [
        "deepseek-chat",
        "deepseek-reasoner",
        "deepseek-v4-flash",
        "qwen3.8-max-0902",
        "qwen-plus",
        "gpt-5-mini",
        "gpt-4o",
        "claude-3-5-sonnet",
      ];
      return { models: [...new Set([...vendorModels, ...catalogModels])] };
    },
    startRouter: async () => {
      running = true;
      return { health: health(), started: true, via: "process" as const };
    },
    stopRouter: async () => {
      running = false;
      return { health: health(), stopped: true };
    },
    restartRouter: async () => {
      running = true;
      return { health: health(), started: true, via: "process" as const };
    },
    checkHealth: async () => health(),
    readLogs: async (options): Promise<LogPage> => {
      const limit = options?.limit ?? 80;
      const matched = logLines.filter((line) => logLineMatchesFilter(line, options ?? null));
      // 游标 = 匹配列表中"下一批的结束下标"（十进制字符串，mock 自含）
      let end = matched.length;
      if (typeof options?.cursor === "string" && options.cursor) {
        const index = Number(options.cursor);
        if (Number.isInteger(index) && index >= 0 && index <= matched.length) {
          end = index;
        }
      }
      const start = Math.max(0, end - limit);
      return {
        dir: "logs (mock)",
        lines: matched.slice(start, end),
        nextCursor: start > 0 ? String(start) : null,
        hasMore: start > 0,
      };
    },
    readUsageSummary: async (): Promise<UsageSummary> => ({
      filters: { vendor: "", model: "", vendors: [], models: [] },
      periods: { day: emptyPeriod(), week: emptyPeriod(), month: emptyPeriod() },
      daily: [],
    }),
    loadPricingCache: async () => ({ ok: false, data: null }),
    loadModelInfoCache: async () => ({ ok: false, data: null }),
    openConfig: async () => ({ ok: true }),
    openLog: async () => ({ ok: true }),
    getDataDirState: async () => ({
      dataDir: "C:\\Users\\demo\\AppData\\Roaming\\local.heimdall",
      defaultDataDir: "C:\\Users\\demo\\AppData\\Roaming\\local.heimdall",
      pointerPath: "C:\\Users\\demo\\AppData\\Roaming\\local.heimdall\\data-location.ini",
      editable: false,
      isCustom: false,
      warning: "",
    }),
    pickDataDir: async () => ({ canceled: true, path: "" }),
    changeDataDir: async () => {
      throw new Error("The data directory can only be changed in the installed app.");
    },
    openDataDir: async () => {
      // No file manager in the browser preview.
      return { ok: true };
    },
    getUpdateState: async () => idleUpdateState(),
    checkForUpdates: async () => idleUpdateState(),
    downloadUpdate: async () => idleUpdateState(),
    installUpdate: async () => idleUpdateState(),
    openReleasePage: async () => ({ ok: true }),
    openRepo: async () => {
      window.open("https://github.com/landfallbox/heimdall", "_blank", "noopener");
      return { ok: true };
    },
    writeClipboard: async (text) => {
      try {
        await navigator.clipboard.writeText(String(text));
      } catch {
        // Clipboard access can be unavailable in a plain browser tab.
      }
    },
    syncVsCodeModels: async () => vscodeSync(),
    getNotifications: async () => mockNotificationState(),
    dismissNotification: async (id) => {
      mockNotifications = mockNotifications.filter((item) => item.id !== id);
      const next = mockNotificationState();
      for (const listener of mockNotificationListeners) listener(next);
      return next;
    },
    snoozeNotification: async (id) => {
      mockNotifications = mockNotifications.filter((item) => item.id !== id || !item.dismissible);
      const next = mockNotificationState();
      for (const listener of mockNotificationListeners) listener(next);
      return next;
    },
    openNotificationAction: async (id) => {
      const target = mockNotifications.find((item) => item.id === id)?.action?.url;
      if (!target) return { ok: false };
      window.open(target, "_blank", "noopener");
      return { ok: true };
    },
    onOpenSettings: () => undefined,
    onConfirmClose: () => undefined,
    onUpdateState: () => undefined,
    onConfigChanged: () => undefined,
    // 浏览器预览无主进程推送：以 matchMedia 变化作为 OS 主题变化的来源，
    // 否则握手后 osDarkFromMain 固定为初始值，系统主题切换会停留在旧状态。
    onOsDarkChange: (callback) => {
      const media = window.matchMedia("(prefers-color-scheme: dark)");
      const listener = (event: MediaQueryListEvent) => callback(event.matches);
      media.addEventListener("change", listener);
      return () => media.removeEventListener("change", listener);
    },
    getOsDark: () => Promise.resolve(window.matchMedia("(prefers-color-scheme: dark)").matches),
    onLogsAppended: () => undefined,
    onNotificationsUpdated: (callback) => {
      mockNotificationListeners.add(callback);
      return () => mockNotificationListeners.delete(callback);
    },
  };

  window.heimdall = mock;
  console.info("[heimdall-mock] in-memory desktop API installed for browser preview");
}

