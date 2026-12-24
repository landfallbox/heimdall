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
import { normalizeUiScale, resolveEffectiveUiScalePercent } from "../../src/shared/ui-scale.ts";
import type {
  AgentHookId,
  HealthState,
  InboxConfig,
  InboxSessionItem,
  InboxStateSnapshot,
  LogPage,
  NotificationFeedState,
  RemoteNotification,
  UsageSummary,
} from "./types.ts";

const hasRealPreload = Boolean(
  (window.heimdall as { __heimdallPreload?: boolean } | undefined)?.__heimdallPreload,
);

interface MockConfig {
  app: { closeBehavior: string; startAtLogin: boolean; syncVsCodeModels: boolean; theme: string; uiScale: string };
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
  inbox: InboxConfig;
}

const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

let revision = `mock-${Date.now().toString(16)}`;
let running = false;

const config: MockConfig = {
  app: { closeBehavior: "tray", startAtLogin: false, syncVsCodeModels: false, theme: "system", uiScale: "auto" },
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
  inbox: {
    enabled: true,
    hotkeyEnabled: true,
    capsuleEnabled: false,
    hotkey: "Ctrl+Shift+Y",
    agentsAutoInitialized: false,
    capsulePosition: null,
  },
};

const endpoint = () => `http://${config.router.host}:${config.router.port}/v1`;

const health = (): HealthState => {
  const url = `${endpoint()}/health`;
  if (running) {
    const vendors = config.vendors
      .filter((vendor) => vendor.enabled)
      .map((vendor, index) => ({
        name: vendor.name,
        priority: index,
        enabled: vendor.enabled,
        models: vendor.models
          .filter((model) => model.enabled)
          .map((model) => ({ id: model.id, enabled: model.enabled, circuit: { state: "closed" } })),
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

const buildMockUsageSummary = (options?: { vendor?: string; model?: string; range?: "day" | "7d" | "30d" | "week" | "month" | "year" | "all" }): UsageSummary => {
  const vendorFilter = String(options?.vendor || "").trim();
  const modelFilter = String(options?.model || "").trim();
  const range = options?.range || "30d";
  const vendors = ["DeepSeek Official", "Qwen DashScope", "Demo (Pricing Demo)"];
  const models = ["deepseek-chat", "qwen3.8-max-0902", "deepseek-reasoner", "gpt-6.2-sol"];
  const now = new Date();
  const buildBucket = (dateKey: string, scale: number, seed: number) => {
    const wave = (0.65 + ((seed * 7) % 10) * 0.08) * scale;
    const byModel = [
      { name: "deepseek-chat", vendor: "DeepSeek Official", tokens: Math.round(180000 * wave), cachedRatio: 0.62, usd: 0.08 * wave, cny: 0, savingUsd: 0.035 * wave, savingCny: 0 },
      { name: "qwen3.8-max-0902", vendor: "Qwen DashScope", tokens: Math.round(62000 * wave), cachedRatio: 0, usd: 0, cny: 1.65 * wave, savingUsd: 0, savingCny: 0 },
      { name: "deepseek-reasoner", vendor: "DeepSeek Official", tokens: Math.round(28000 * wave), cachedRatio: 0.41, usd: 0, cny: 0.18 * wave, savingUsd: 0, savingCny: 0.09 * wave },
      { name: "gpt-6.2-sol", vendor: "Demo (Pricing Demo)", tokens: Math.round(18000 * wave), cachedRatio: 0.85, usd: 0, cny: 0, savingUsd: 0, savingCny: 0 },
    ].filter((m) => (!vendorFilter || m.vendor === vendorFilter) && (!modelFilter || m.name === modelFilter));
    const totalTokens = byModel.reduce((s, m) => s + m.tokens, 0);
    const inputTokens = Math.round(totalTokens * 0.76);
    const outputTokens = totalTokens - inputTokens;
    const cachedInputTokens = byModel.reduce((s, m) => s + Math.round(m.tokens * 0.76 * m.cachedRatio), 0);
    const usd = Number(byModel.reduce((s, m) => s + m.usd, 0).toFixed(4));
    const cny = Number(byModel.reduce((s, m) => s + m.cny, 0).toFixed(4));
    const savingUsd = Number(byModel.reduce((s, m) => s + m.savingUsd, 0).toFixed(4));
    const savingCny = Number(byModel.reduce((s, m) => s + m.savingCny, 0).toFixed(4));
    const costs = [
      ...(cny > 0 ? [{ currency: "CNY", amount: cny }] : []),
      ...(usd > 0 ? [{ currency: "USD", amount: usd }] : []),
    ];
    const cacheSavings = [
      ...(savingCny > 0 ? [{ currency: "CNY", amount: savingCny }] : []),
      ...(savingUsd > 0 ? [{ currency: "USD", amount: savingUsd }] : []),
    ];
    return {
      date: dateKey,
      totalTokens,
      inputTokens,
      cachedInputTokens,
      outputTokens,
      requestCount: byModel.length * 4,
      costs,
      cacheSavings,
      models: byModel.map((m) => ({
        name: m.name,
        totalTokens: m.tokens,
        cachedInputTokens: Math.round(m.tokens * 0.76 * m.cachedRatio),
      })),
    };
  };

  const daily = Array.from({ length: 30 }, (_, i) => {
    const date = new Date(now);
    date.setDate(now.getDate() - (29 - i));
    const dateKey = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
    return buildBucket(dateKey, 1, i);
  });

  const granularity: "hour" | "day" | "month" = range === "day"
    ? "hour"
    : range === "year" || range === "all"
      ? "month"
      : "day";

  const series = (() => {
    if (range === "day") {
      const todayKey = daily.at(-1)!.date;
      return Array.from({ length: 24 }, (_, hour) => (
        buildBucket(`${todayKey} ${String(hour).padStart(2, "0")}:00`, hour >= 8 && hour <= 22 ? 0.08 : 0.015, hour)
      ));
    }
    if (range === "7d") return daily.slice(-7);
    if (range === "week") {
      const dow = (now.getDay() + 6) % 7;
      return daily.slice(-(dow + 1));
    }
    if (range === "month") return daily.slice(-Math.min(30, now.getDate()));
    if (range === "year") {
      return Array.from({ length: now.getMonth() + 1 }, (_, month) => (
        buildBucket(`${now.getFullYear()}-${String(month + 1).padStart(2, "0")}`, 18, month)
      ));
    }
    if (range === "all") {
      return Array.from({ length: 14 }, (_, idx) => {
        const d = new Date(now.getFullYear(), now.getMonth() - (13 - idx), 1);
        return buildBucket(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`, 20, idx);
      });
    }
    return daily;
  })();

  const sumSlice = (slice: typeof daily) => {
    const totalTokens = slice.reduce((s, d) => s + d.totalTokens, 0);
    const inputTokens = slice.reduce((s, d) => s + d.inputTokens, 0);
    const cachedInputTokens = slice.reduce((s, d) => s + (d.cachedInputTokens || 0), 0);
    const outputTokens = slice.reduce((s, d) => s + d.outputTokens, 0);
    const requestCount = slice.reduce((s, d) => s + (d.requestCount || 0), 0);
    const mergeCurrency = (pick: (d: (typeof daily)[number]) => Array<{ currency: string; amount: number }>) => {
      const map = new Map<string, number>();
      for (const d of slice) {
        for (const item of pick(d)) {
          map.set(item.currency, (map.get(item.currency) || 0) + item.amount);
        }
      }
      return [...map.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([currency, amount]) => ({ currency, amount: Number(amount.toFixed(4)) }));
    };
    const pricedRatio = modelFilter === "gpt-6.2-sol" || vendorFilter === "Demo (Pricing Demo)" ? 0 : 0.75;
    return {
      totalTokens,
      inputTokens,
      cachedInputTokens,
      outputTokens,
      requestCount,
      usageKnownCount: requestCount,
      usageCoverage: totalTokens > 0 ? 1 : 0,
      pricedRequestCount: Math.round(requestCount * pricedRatio),
      priceCoverage: requestCount > 0 ? pricedRatio : 1,
      costs: mergeCurrency((d) => d.costs),
      cacheSavings: mergeCurrency((d) => d.cacheSavings || []),
    };
  };

  const selected = sumSlice(series);
  const scaleFactor = range === "all" ? 14 : range === "year" ? now.getMonth() + 1 : series.length / 30;
  const monthScale = Math.max(0.15, scaleFactor);

  const modelGroups = [
    { name: "deepseek-chat", vendor: "DeepSeek Official", tokens: 180000, cachedRatio: 0.62, currency: "USD", cost: 0.08, saving: 0.035, reqs: 150 },
    { name: "qwen3.8-max-0902", vendor: "Qwen DashScope", tokens: 62000, cachedRatio: 0, currency: "CNY", cost: 1.65, saving: 0, reqs: 84 },
    { name: "deepseek-reasoner", vendor: "DeepSeek Official", tokens: 28000, cachedRatio: 0.41, currency: "CNY", cost: 0.18, saving: 0.09, reqs: 42 },
    { name: "gpt-6.2-sol", vendor: "Demo (Pricing Demo)", tokens: 18000, cachedRatio: 0.85, currency: "", cost: 0, saving: 0, reqs: 36 },
  ]
    .filter((m) => (!vendorFilter || m.vendor === vendorFilter) && (!modelFilter || m.name === modelFilter))
    .map((m) => {
      const total = Math.round(m.tokens * 25 * monthScale);
      const inputTokens = Math.round(total * 0.76);
      const cachedInputTokens = Math.round(inputTokens * m.cachedRatio);
      const priced = Boolean(m.currency);
      return {
        name: m.name,
        totalTokens: total,
        inputTokens,
        cachedInputTokens,
        outputTokens: total - inputTokens,
        requestCount: Math.max(1, Math.round(m.reqs * monthScale)),
        usageCoverage: 1,
        priceCoverage: priced ? 1 : 0,
        costs: priced ? [{ currency: m.currency, amount: Number((m.cost * 25 * monthScale).toFixed(4)) }] : [],
        cacheSavings: priced && m.saving > 0 ? [{ currency: m.currency, amount: Number((m.saving * 25 * monthScale).toFixed(4)) }] : [],
      };
    });

  const vendorGroups = vendors
    .filter((v) => !vendorFilter || v === vendorFilter)
    .map((v) => {
      const members = modelGroups.filter((m) => (
        (v === "DeepSeek Official" && (m.name === "deepseek-chat" || m.name === "deepseek-reasoner"))
        || (v === "Qwen DashScope" && m.name === "qwen3.8-max-0902")
        || (v === "Demo (Pricing Demo)" && m.name === "gpt-6.2-sol")
      ));
      const totalTokens = members.reduce((s, m) => s + m.totalTokens, 0);
      const inputTokens = members.reduce((s, m) => s + m.inputTokens, 0);
      const cachedInputTokens = members.reduce((s, m) => s + m.cachedInputTokens, 0);
      const outputTokens = members.reduce((s, m) => s + m.outputTokens, 0);
      const requestCount = members.reduce((s, m) => s + m.requestCount, 0);
      const mergeCurrency = (key: "costs" | "cacheSavings") => {
        const map = new Map<string, number>();
        for (const m of members) {
          for (const c of m[key] || []) {
            map.set(c.currency, (map.get(c.currency) || 0) + c.amount);
          }
        }
        return [...map.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([currency, amount]) => ({ currency, amount: Number(amount.toFixed(4)) }));
      };
      return {
        name: v,
        totalTokens,
        inputTokens,
        cachedInputTokens,
        outputTokens,
        requestCount,
        usageCoverage: totalTokens > 0 ? 1 : 0,
        priceCoverage: members.some((m) => m.priceCoverage > 0) ? 1 : 0,
        costs: mergeCurrency("costs"),
        cacheSavings: mergeCurrency("cacheSavings"),
      };
    })
    .filter((v) => v.requestCount > 0)
    .sort((a, b) => b.totalTokens - a.totalTokens);

  const unpricedModels = modelGroups
    .filter((m) => m.priceCoverage === 0 && m.requestCount > 0)
    .map((m) => ({ name: m.name, requestCount: m.requestCount, cachedInputTokens: m.cachedInputTokens }));

  return {
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || "local",
    range,
    granularity,
    filters: { vendor: vendorFilter, model: modelFilter, vendors, models },
    periods: {
      day: sumSlice(daily.slice(-1)),
      week: sumSlice(daily.slice(-7)),
      month: sumSlice(daily),
    },
    selected,
    daily,
    series,
    vendors: vendorGroups,
    models: modelGroups,
    unpricedModels,
  };
};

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

let mockInboxItems: InboxSessionItem[] = [
  {
    id: "copilot-demo1",
    source: "copilot",
    sessionId: "demo-1",
    cwd: "D:/code/projects/heimdall",
    project: "heimdall",
    branch: "feat/agent-inbox",
    summary: "Implemented Agent Inbox store and HTTP routes.",
    transcriptPath: null,
    turnCount: 2,
    createdAt: Math.floor(Date.now() / 1000) - 240,
    updatedAt: Math.floor(Date.now() / 1000) - 120,
  },
  {
    id: "antigravity-demo2",
    source: "antigravity",
    sessionId: "demo-2",
    cwd: "D:/code/projects/heimdall",
    project: "heimdall",
    branch: "main",
    summary: "Verified Windows & macOS CI workflows.",
    transcriptPath: null,
    turnCount: 1,
    createdAt: Math.floor(Date.now() / 1000) - 90,
    updatedAt: Math.floor(Date.now() / 1000) - 90,
  },
];
const mockInboxAgents: Record<AgentHookId, boolean> = {
  copilot: true,
  antigravity: true,
  codex: false,
};
const mockInboxListeners = new Set<(state: InboxStateSnapshot) => void>();
const mockInboxSnapshot = (): InboxStateSnapshot => ({
  items: clone(mockInboxItems),
  agents: [
    { id: "copilot", name: "VS Code / Copilot", detected: true, enabled: mockInboxAgents.copilot, configPath: "~/.copilot/hooks/heimdall-inbox.json", detail: "Global user-level Stop Hook; no repo files modified." },
    { id: "antigravity", name: "Antigravity", detected: true, enabled: mockInboxAgents.antigravity, configPath: "~/.gemini/config/hooks.json", detail: "Global lifecycle Stop Hook; existing hooks preserved." },
    { id: "codex", name: "Codex CLI", detected: false, enabled: mockInboxAgents.codex, configPath: "~/.codex/config.toml", detail: "User-level notify callback; writes .heimdall.bak backup." },
  ],
  hotkeyStatus: {
    ok: true,
    kind: "standard",
    spec: config.inbox.hotkey,
    status: config.inbox.hotkeyEnabled ? "active" : "disabled",
    message: config.inbox.hotkeyEnabled ? `Active: ${config.inbox.hotkey} (mock)` : "Hotkey disabled",
  },
  config: clone(config.inbox),
  isolatedMode: true,
});
const notifyMockInbox = () => {
  const snapshot = mockInboxSnapshot();
  for (const listener of mockInboxListeners) listener(snapshot);
  return snapshot;
};

const resolveMockUiScale = (rawMode: unknown) => {
  const mode = normalizeUiScale(rawMode);
  return {
    mode,
    effectivePercent: resolveEffectiveUiScalePercent(mode, {
      width: window.innerWidth || window.screen?.availWidth || 1280,
      height: window.innerHeight || window.screen?.availHeight || 800,
    }),
  };
};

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
    setUiScale: async (uiScale) => {
      const resolved = resolveMockUiScale(uiScale);
      config.app.uiScale = resolved.mode;
      return { ok: true, effectivePercent: resolved.effectivePercent };
    },
    getUiScale: async () => resolveMockUiScale(config.app.uiScale),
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
    readUsageSummary: async (options): Promise<UsageSummary> => buildMockUsageSummary(options),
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
    pauseUpdate: async () => idleUpdateState(),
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
    getInboxState: async () => mockInboxSnapshot(),
    removeInboxItem: async (id) => {
      mockInboxItems = mockInboxItems.filter((item) => item.id !== id);
      return notifyMockInbox();
    },
    clearInbox: async () => {
      mockInboxItems = [];
      return notifyMockInbox();
    },
    jumpToInboxSession: async (id) => {
      mockInboxItems = mockInboxItems.filter((item) => item.id !== id);
      notifyMockInbox();
      return { ok: true };
    },
    sendInboxTestEvent: async (source) => {
      const ts = Math.floor(Date.now() / 1000);
      mockInboxItems = [
        ...mockInboxItems,
        {
          id: `${source}-mock-${Date.now()}`,
          source,
          sessionId: `mock-${Date.now()}`,
          cwd: "D:/code/projects/heimdall",
          project: "heimdall",
          branch: "feat/agent-inbox",
          summary: `Test notification from ${source}`,
          transcriptPath: null,
          turnCount: 1,
          createdAt: ts,
          updatedAt: ts,
        },
      ];
      return notifyMockInbox();
    },
    setInboxAgentEnabled: async (agent, enabled) => {
      mockInboxAgents[agent] = enabled;
      return notifyMockInbox();
    },
    updateInboxSettings: async (patch) => {
      const next = { ...config.inbox, ...patch };
      if (!next.hotkeyEnabled && !next.capsuleEnabled) {
        next.hotkeyEnabled = true;
      }
      config.inbox = next;
      return notifyMockInbox();
    },
    toggleInboxPopup: async () => ({ ok: true }),
    hideInboxPopup: async () => ({ ok: true }),
    resizeInboxPopup: async () => ({ ok: true }),
    moveInboxCapsule: async () => ({ ok: true }),
    openInboxMain: async () => ({ ok: true }),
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
    onUiScaleChange: (callback) => {
      const listener = () => {
        const resolved = resolveMockUiScale(config.app.uiScale);
        if (resolved.mode !== "auto") return;
        callback(resolved);
      };
      window.addEventListener("resize", listener);
      return () => window.removeEventListener("resize", listener);
    },
    onLogsAppended: () => undefined,
    onNotificationsUpdated: (callback) => {
      mockNotificationListeners.add(callback);
      return () => mockNotificationListeners.delete(callback);
    },
    onInboxChanged: (callback) => {
      mockInboxListeners.add(callback);
      return () => mockInboxListeners.delete(callback);
    },
    onInboxPopupVisibility: () => undefined,
  };

  window.heimdall = mock;
  console.info("[heimdall-mock] in-memory desktop API installed for browser preview");
}

