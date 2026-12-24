import { z } from "zod";
import { configSchema } from "../../src/shared/config.ts";
import { remoteModelInfoSchema } from "../../src/shared/model-info-updater.ts";
import { notificationActionSchema, notificationSeveritySchema } from "../../src/shared/notifications-schema.ts";
import { remotePricingSchema } from "../../src/shared/pricing-updater.ts";
import { UI_SCALE_MODES, UI_SCALE_PRESETS } from "../../src/shared/ui-scale.ts";

const emptyRequest = z.tuple([]);
const okResponse = z.object({ ok: z.boolean() }).loose();
const uiScaleSchema = z.enum(UI_SCALE_MODES);
const effectiveScaleSchema = z.number().int().refine(
  (value) => (UI_SCALE_PRESETS as readonly number[]).includes(value),
  "Invalid UI scale percentage.",
);
const pathsSchema = z.object({
  appDir: z.string(),
  dataDir: z.string(),
  configPath: z.string(),
  routerPath: z.string(),
  nativeHelperPath: z.string(),
  pidPath: z.string(),
  packageRoot: z.string(),
});

export const healthSchema = z.object({
  ok: z.boolean(),
  status: z.number().int().optional(),
  url: z.string(),
  body: z.unknown().nullable().optional(),
  text: z.string().optional(),
  error: z.string().optional(),
  processCount: z.number().int().nonnegative(),
  processLogPath: z.string().optional(),
}).loose();

export const updateStateSchema = z.object({
  status: z.string().min(1),
  supported: z.boolean(),
  mock: z.boolean(),
  currentVersion: z.string(),
  availableVersion: z.string(),
  releaseName: z.string(),
  releaseNotes: z.string(),
  progress: z.object({
    percent: z.number(),
    bytesPerSecond: z.number(),
    transferred: z.number(),
    total: z.number(),
  }).nullable(),
  error: z.string(),
  lastCheckedAt: z.string(),
}).loose();

const configResultSchema = z.object({
  config: configSchema,
  revision: z.string(),
  paths: pathsSchema,
  endpoint: z.string().url(),
}).loose();

const configSaveResultSchema = configResultSchema.extend({
  applied: z.boolean(),
  restartRequired: z.boolean(),
  restartFields: z.array(z.string()),
  reloadError: z.string(),
});

const vendorRequestSchema = z.object({
  baseUrl: z.string(),
  authentication: z.enum(["none", "api-key"]).optional(),
  apiKey: z.string().optional(),
}).loose();

const routerResultSchema = z.object({
  health: healthSchema,
  started: z.boolean().optional(),
  stopped: z.boolean().optional(),
  via: z.enum(["existing", "process"]).optional(),
  pid: z.number().int().positive().optional(),
  error: z.string().optional(),
}).loose();

const usageRangeSchema = z.enum(["day", "7d", "30d", "week", "month", "year", "all"]);
const usageGranularitySchema = z.enum(["hour", "day", "month"]);
const usageCostSchema = z.object({
  currency: z.string().min(1),
  amount: z.number().nonnegative(),
});
const usageAggregateSchema = z.object({
  startsAt: z.string(),
  requestCount: z.number().int().nonnegative(),
  usageKnownCount: z.number().int().nonnegative(),
  usageCoverage: z.number().min(0).max(1),
  pricedRequestCount: z.number().int().nonnegative(),
  priceCoverage: z.number().min(0).max(1),
  inputTokens: z.number().int().nonnegative(),
  cachedInputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  reasoningTokens: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  costs: z.array(usageCostSchema),
  cacheSavings: z.array(usageCostSchema).default([]),
});
const namedUsageAggregateSchema = usageAggregateSchema.extend({ name: z.string() });
const usageSeriesBucketSchema = usageAggregateSchema.extend({
  date: z.string(),
  models: z.array(namedUsageAggregateSchema),
});
const usageUnpricedModelSchema = z.object({
  name: z.string(),
  requestCount: z.number().int().nonnegative(),
  cachedInputTokens: z.number().int().nonnegative(),
});
const usageSummarySchema = z.object({
  generatedAt: z.string(),
  timeZone: z.string(),
  ignoredLines: z.number().int().nonnegative(),
  range: usageRangeSchema.optional(),
  granularity: usageGranularitySchema.optional(),
  filters: z.object({
    vendor: z.string(),
    model: z.string(),
    vendors: z.array(z.string()),
    models: z.array(z.string()),
  }),
  periods: z.object({
    day: usageAggregateSchema,
    week: usageAggregateSchema,
    month: usageAggregateSchema,
  }),
  selected: usageAggregateSchema.optional(),
  daily: z.array(usageSeriesBucketSchema),
  series: z.array(usageSeriesBucketSchema).optional(),
  vendors: z.array(namedUsageAggregateSchema),
  models: z.array(namedUsageAggregateSchema),
  unpricedModels: z.array(usageUnpricedModelSchema).optional(),
});

const vscodeSyncResultSchema = z.object({
  ok: z.boolean(),
  filePath: z.string(),
  modelCount: z.number().int().nonnegative(),
  createdProvider: z.boolean(),
  removedCount: z.number().int().nonnegative(),
  error: z.string().optional(),
}).loose();

const clientNotificationSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  body: z.string().min(1),
  severity: notificationSeveritySchema,
  dismissible: z.boolean(),
  publishedAt: z.string().optional(),
  action: notificationActionSchema.optional(),
});

const notificationFeedStateSchema = z.object({
  notifications: z.array(clientNotificationSchema),
  totalCount: z.number().int().nonnegative(),
});

const optionalOptionsRequest = (schema: z.ZodType) => z.tuple([schema.optional()]);
const contract = (request: z.ZodType, response: z.ZodType) => ({ request, response });

const dataDirStateSchema = z.object({
  dataDir: z.string(),
  defaultDataDir: z.string(),
  pointerPath: z.string(),
  editable: z.boolean(),
  isCustom: z.boolean(),
  warning: z.string(),
}).loose();

const dataDirPickResultSchema = z.object({
  canceled: z.boolean(),
  path: z.string(),
}).loose();

const dataDirChangeResultSchema = z.object({
  ok: z.boolean(),
  dataDir: z.string(),
  files: z.number().int().nonnegative(),
  bytes: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
  restartScheduled: z.boolean(),
}).loose();

const inboxSessionItemSchema = z.object({
  id: z.string(),
  source: z.string(),
  sessionId: z.string(),
  cwd: z.string(),
  project: z.string(),
  branch: z.string().nullable(),
  summary: z.string(),
  transcriptPath: z.string().nullable(),
  turnCount: z.number().int().nonnegative(),
  createdAt: z.number(),
  updatedAt: z.number(),
});

const agentHookInfoSchema = z.object({
  id: z.enum(["copilot", "antigravity", "codex"]),
  name: z.string(),
  detected: z.boolean(),
  enabled: z.boolean(),
  configPath: z.string(),
  detail: z.string(),
});

const hotkeyStatusSchema = z.object({
  ok: z.boolean(),
  kind: z.enum(["standard", "modifierChord", "disabled", "invalid"]),
  spec: z.string(),
  status: z.enum(["active", "conflict", "invalid", "disabled", "unavailable"]),
  message: z.string(),
});

const inboxConfigSchema = z.object({
  enabled: z.boolean(),
  hotkeyEnabled: z.boolean(),
  capsuleEnabled: z.boolean(),
  hotkey: z.string(),
  agentsAutoInitialized: z.boolean(),
  capsulePosition: z.object({ x: z.number().finite(), y: z.number().finite() }).nullable(),
});

const inboxStateSchema = z.object({
  items: z.array(inboxSessionItemSchema),
  agents: z.array(agentHookInfoSchema),
  hotkeyStatus: hotkeyStatusSchema,
  config: inboxConfigSchema,
  isolatedMode: z.boolean(),
});

const inboxSettingsPatchSchema = z.object({
  enabled: z.boolean().optional(),
  hotkeyEnabled: z.boolean().optional(),
  capsuleEnabled: z.boolean().optional(),
  hotkey: z.string().optional(),
  capsulePosition: z.object({ x: z.number().finite(), y: z.number().finite() }).nullable().optional(),
});

export const ipcContracts: Record<string, { request: z.ZodType; response: z.ZodType }> = Object.freeze({
  "app:getState": contract(emptyRequest, configResultSchema.extend({ health: healthSchema, appVersion: z.string() })),
  "app:rendererReady": contract(emptyRequest, okResponse),
  "app:setTheme": contract(z.tuple([z.enum(["system", "light", "dark"])]), okResponse),
  "app:osDark": contract(emptyRequest, z.object({ osDark: z.boolean() }).loose()),
  "app:setUiScale": contract(z.tuple([uiScaleSchema]), okResponse.extend({ effectivePercent: effectiveScaleSchema })),
  "app:getUiScale": contract(emptyRequest, z.object({ mode: uiScaleSchema, effectivePercent: effectiveScaleSchema }).loose()),
  "app:hideToTray": contract(emptyRequest, okResponse),
  "app:cancelClose": contract(emptyRequest, okResponse),
  "app:quitAndStop": contract(emptyRequest, okResponse),
  "config:load": contract(emptyRequest, configResultSchema.extend({
    appName: z.string(),
    appVersion: z.string(),
    isDevelopmentRuntime: z.boolean(),
  })),
  "config:save": contract(z.tuple([z.object({ config: configSchema, revision: z.string() })]), configSaveResultSchema),
  "vendor:listModels": contract(z.tuple([vendorRequestSchema]), z.object({ models: z.array(z.string()), url: z.string().url() })),
  "router:start": contract(emptyRequest, routerResultSchema),
  "router:stop": contract(emptyRequest, routerResultSchema),
  "router:restart": contract(emptyRequest, routerResultSchema),
  "router:health": contract(optionalOptionsRequest(z.object({ includeProcessCount: z.boolean().optional() })), healthSchema),
  "logs:read": contract(optionalOptionsRequest(z.object({
    limit: z.number().int().optional(),
    cursor: z.string().nullable().optional(),
    levels: z.array(z.string()).optional(),
    vendor: z.string().optional(),
    model: z.string().optional(),
    keyword: z.string().optional(),
    startTime: z.number().optional(),
    endTime: z.number().optional(),
  })), z.object({
    dir: z.string(),
    lines: z.array(z.string()),
    nextCursor: z.string().nullable(),
    hasMore: z.boolean(),
  })),
  "usage:summary": contract(optionalOptionsRequest(z.object({
    vendor: z.string().optional(),
    model: z.string().optional(),
    range: usageRangeSchema.optional(),
  })), usageSummarySchema),
  "pricing:loadCache": contract(emptyRequest, z.object({ ok: z.boolean(), data: remotePricingSchema.nullable() })),
  "model-info:loadCache": contract(emptyRequest, z.object({ ok: z.boolean(), data: remoteModelInfoSchema.nullable() })),
  "file:openConfig": contract(emptyRequest, okResponse),
  "file:openLog": contract(emptyRequest, okResponse),
  "dataDir:getState": contract(emptyRequest, dataDirStateSchema),
  "dataDir:pick": contract(emptyRequest, dataDirPickResultSchema),
  "dataDir:change": contract(z.tuple([z.object({ target: z.string() })]), dataDirChangeResultSchema),
  "dataDir:open": contract(emptyRequest, okResponse),
  "update:getState": contract(emptyRequest, updateStateSchema),
  "update:check": contract(optionalOptionsRequest(z.object({ manual: z.boolean().optional() })), updateStateSchema),
  "update:download": contract(emptyRequest, updateStateSchema),
  "update:pause": contract(emptyRequest, updateStateSchema),
  "update:install": contract(emptyRequest, updateStateSchema),
  "update:openReleasePage": contract(emptyRequest, okResponse),
  "repo:openRepo": contract(emptyRequest, okResponse),
  "clipboard:writeText": contract(z.tuple([z.string()]), okResponse),
  "vscode:sync": contract(emptyRequest, vscodeSyncResultSchema),
  "notifications:getActive": contract(emptyRequest, notificationFeedStateSchema),
  "notifications:dismiss": contract(z.tuple([z.object({ id: z.string().min(1) })]), notificationFeedStateSchema),
  "notifications:snooze": contract(z.tuple([z.object({ id: z.string().min(1) })]), notificationFeedStateSchema),
  "notifications:openAction": contract(z.tuple([z.object({ id: z.string().min(1) })]), okResponse),
  "inbox:getState": contract(emptyRequest, inboxStateSchema),
  "inbox:remove": contract(z.tuple([z.object({ id: z.string().min(1) })]), inboxStateSchema),
  "inbox:clear": contract(emptyRequest, inboxStateSchema),
  "inbox:jump": contract(z.tuple([z.object({ id: z.string().min(1) })]), okResponse),
  "inbox:testEvent": contract(z.tuple([z.object({ source: z.string().min(1) })]), inboxStateSchema),
  "inbox:setAgentEnabled": contract(z.tuple([z.object({ agent: z.enum(["copilot", "antigravity", "codex"]), enabled: z.boolean() })]), inboxStateSchema),
  "inbox:updateSettings": contract(z.tuple([inboxSettingsPatchSchema]), inboxStateSchema),
  "inbox:togglePopup": contract(optionalOptionsRequest(z.object({ anchor: z.enum(["cursor", "capsule"]).optional() })), okResponse),
  "inbox:hidePopup": contract(emptyRequest, okResponse),
  "inbox:resizePopup": contract(z.tuple([z.object({ height: z.number().finite() })]), okResponse),
  "inbox:moveCapsule": contract(z.tuple([z.object({ x: z.number().finite(), y: z.number().finite() })]), okResponse),
  "inbox:openMain": contract(emptyRequest, okResponse),
});

export const ipcContractChannels = Object.freeze(Object.keys(ipcContracts)) as readonly string[];

// 主进程 → 渲染进程的单向推送事件契约（无请求/响应）。
export const ipcEventContracts: Record<string, z.ZodType> = Object.freeze({
  "logs:appended": z.object({
    lines: z.array(z.string()),
    ts: z.number().int(),
  }),
  "notifications:updated": notificationFeedStateSchema,
  "app:uiScaleChanged": z.object({
    mode: uiScaleSchema,
    effectivePercent: effectiveScaleSchema,
  }),
  "inbox:changed": inboxStateSchema,
});

export const ipcEventChannels = Object.freeze(Object.keys(ipcEventContracts)) as readonly string[];

export function parseIpcRequest(channel: string, args: unknown): unknown {
  return parseContractValue(channel, "request", args);
}

export function parseIpcResponse(channel: string, value: unknown): unknown {
  return parseContractValue(channel, "response", value);
}

function parseContractValue(channel: string, direction: "request" | "response", value: unknown): unknown {
  const schema = ipcContracts[channel]?.[direction];
  if (!schema) {
    throw new Error(`Missing IPC ${direction} contract for ${channel}.`);
  }

  const result = schema.safeParse(value);
  if (result.success) {
    return result.data;
  }

  const details = result.error.issues
    .map((issue) => `${issue.path.length ? issue.path.join(".") : "value"}: ${issue.message}`)
    .join("; ");
  throw new Error(`Invalid IPC ${direction} for ${channel}: ${details}`);
}

export function parseIpcEvent(channel: string, value: unknown): unknown {
  const schema = ipcEventContracts[channel];
  if (!schema) {
    throw new Error(`Missing IPC event contract for ${channel}.`);
  }

  const result = schema.safeParse(value);
  if (result.success) {
    return result.data;
  }

  const details = result.error.issues
    .map((issue) => `${issue.path.length ? issue.path.join(".") : "value"}: ${issue.message}`)
    .join("; ");
  throw new Error(`Invalid IPC event for ${channel}: ${details}`);
}
