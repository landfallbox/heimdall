import { z } from "zod";
import { UI_SCALE_MODES, normalizeUiScale, type UiScaleMode } from "./ui-scale.ts";
import {
  DEFAULT_INBOX_CONFIG,
  normalizeInboxConfig,
  type CapsulePosition,
  type NormalizedInboxConfig,
} from "./inbox.ts";

export type { CapsulePosition, NormalizedInboxConfig };

export type CloseBehavior = "tray" | "exit" | "ask";
export type ThemeMode = "system" | "light" | "dark";
export type { UiScaleMode };
export type RequestFormat = "chat-completions" | "responses" | "embeddings" | "custom";
export type ApiKeyHeader = "authorization" | "api-key" | "x-api-key";
export type VendorAuthentication = "none" | "api-key";

export const REQUEST_FORMATS: RequestFormat[] = ["chat-completions", "responses", "embeddings", "custom"];

const REQUEST_FORMAT_VALUES = new Set<RequestFormat>(REQUEST_FORMATS);

export function normalizeRequestFormat(value: unknown): RequestFormat {
  return REQUEST_FORMAT_VALUES.has(value as RequestFormat) ? (value as RequestFormat) : "chat-completions";
}

export type ModelPricing =
  | { mode: "openai" }
  | { mode: "deepseek" }
  | { mode: "anthropic" }
  | { mode: "google" }
  | { mode: "kimi" }
  | { mode: "glm" }
  | { mode: "mimo" }
  | { mode: "minimax" }
  | { mode: "stepfun" }
  | { mode: "qwen" }
  | { mode: "sensenova" }
  | { mode: "volcengine" }
  | { mode: "meta" }
  | { mode: "xai" }
  | {
      mode: "custom";
      currency: string;
      inputPerMillion: number;
      cachedInputPerMillion: number | null;
      outputPerMillion: number;
    };

export const REASONING_EFFORT_LEVELS = ["none", "low", "medium", "high", "xhigh", "max"] as const;
export type ReasoningEffortLevel = (typeof REASONING_EFFORT_LEVELS)[number];

/**
 * Optional per-model metadata used only when syncing to VS Code's
 * chatLanguageModels.json. These fields are not sent to the upstream vendor.
 */
export type ModelVsCodeMetadata = {
  name?: string;
  toolCalling?: boolean;
  vision?: boolean;
  thinking?: boolean;
  contextWindow?: number;
  maxOutputTokens?: number;
  supportsReasoningEffort?: ReasoningEffortLevel[];
};

export type NormalizedVendorModel = {
  id: string;
  enabled: boolean;
  pricing?: ModelPricing;
  enableThinking?: boolean;
  vscode?: ModelVsCodeMetadata;
  [key: string]: unknown;
};

export type NormalizedVendor = {
  name: string;
  baseUrl: string;
  models: NormalizedVendorModel[];
  authentication: VendorAuthentication;
  apiKeyHeader: ApiKeyHeader;
  requestFormat: RequestFormat;
  enabled: boolean;
  apiKey?: string;
  chatCompletionsPath?: string;
  responsesPath?: string;
  embeddingsPath?: string;
  [key: string]: unknown;
};

export type NormalizedAppConfig = {
  closeBehavior: CloseBehavior;
  startAtLogin: boolean;
  syncVsCodeModels: boolean;
  theme: ThemeMode;
  uiScale: UiScaleMode;
};

export type NormalizedRouterConfig = {
  host: string;
  port: number;
  apiKey: string;
  requestTimeoutMs: number;
  maxBodyBytes: number;
  fallbackStatusCodes: number[];
};

export type NormalizedConfig = {
  app: NormalizedAppConfig;
  router: NormalizedRouterConfig;
  vendors: NormalizedVendor[];
  inbox: NormalizedInboxConfig;
};

export const DEFAULT_CONFIG: NormalizedConfig = {
  app: {
    closeBehavior: "tray",
    startAtLogin: false,
    syncVsCodeModels: false,
    theme: "system",
    uiScale: "auto",
  },
  router: {
    host: "127.0.0.1",
    port: 4000,
    apiKey: "",
    requestTimeoutMs: 30000,
    maxBodyBytes: 50 * 1024 * 1024,
    fallbackStatusCodes: [408, 409, 425, 429, 500, 502, 503, 504],
  },
  vendors: [],
  inbox: { ...DEFAULT_INBOX_CONFIG },
};

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

const httpUrlSchema = z.string().trim().refine((value) => {
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol);
  } catch {
    return false;
  }
}, "Enter a valid HTTP or HTTPS URL.");

const statusCodeSchema = z.number().int().min(100).max(599);
const closeBehaviorSchema = z.enum(["tray", "exit", "ask"]);
const themeSchema = z.enum(["system", "light", "dark"]);
const uiScaleSchema = z.enum(UI_SCALE_MODES);
const apiKeyHeaderSchema = z.enum(["authorization", "api-key", "x-api-key"]);
const customPricingSchema = z.object({
  mode: z.literal("custom"),
  currency: z.string().trim().min(1).default("USD"),
  inputPerMillion: z.number().nonnegative(),
  cachedInputPerMillion: z.number().nonnegative().nullable().optional().default(null),
  outputPerMillion: z.number().nonnegative(),
});
const modelPricingSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("openai") }),
  z.object({ mode: z.literal("deepseek") }),
  z.object({ mode: z.literal("anthropic") }),
  z.object({ mode: z.literal("google") }),
  z.object({ mode: z.literal("kimi") }),
  z.object({ mode: z.literal("glm") }),
  z.object({ mode: z.literal("mimo") }),
  z.object({ mode: z.literal("minimax") }),
  z.object({ mode: z.literal("stepfun") }),
  z.object({ mode: z.literal("qwen") }),
  z.object({ mode: z.literal("sensenova") }),
  z.object({ mode: z.literal("volcengine") }),
  z.object({ mode: z.literal("meta") }),
  z.object({ mode: z.literal("xai") }),
  customPricingSchema,
]);

const reasoningEffortLevelSchema = z.enum(REASONING_EFFORT_LEVELS);

export const modelVsCodeMetadataSchema = z.object({
  name: z.string().trim().min(1).optional(),
  toolCalling: z.boolean().optional(),
  vision: z.boolean().optional(),
  thinking: z.boolean().optional(),
  contextWindow: z.number().int().positive().optional(),
  maxOutputTokens: z.number().int().positive().optional(),
  supportsReasoningEffort: z.array(reasoningEffortLevelSchema).min(1).optional(),
}).loose();

export const vendorModelSchema = z.object({
  id: z.string().trim().optional().default(""),
  enabled: z.boolean().optional().default(true),
  pricing: modelPricingSchema.optional(),
  enableThinking: z.boolean().optional().default(false),
  vscode: modelVsCodeMetadataSchema.optional(),
}).loose();

export const vendorSchema = z.object({
  name: z.string().trim().optional().default(""),
  baseUrl: z.string().trim().optional().default(""),
  model: z.string().trim().optional(),
  models: z.array(vendorModelSchema).optional().default([]),
  authentication: z.enum(["none", "api-key"]).optional().default("none"),
  apiKeyHeader: apiKeyHeaderSchema.optional().default("authorization"),
  enabled: z.boolean().optional().default(true),
  apiKey: z.string().trim().optional(),
  requestFormat: z.enum(["chat-completions", "responses", "embeddings", "custom"]).optional().default("chat-completions"),
  chatCompletionsPath: z.string().trim().optional(),
  responsesPath: z.string().trim().optional(),
  embeddingsPath: z.string().trim().optional(),
}).loose().superRefine((vendor, context) => {
  if (vendor.enabled === false) {
    return;
  }

  if (!vendor.name) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["name"],
      message: "Every vendor needs a name.",
    });
  }

  if (!httpUrlSchema.safeParse(vendor.baseUrl).success) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["baseUrl"],
      message: `Vendor ${vendor.name || "(unnamed)"} has an invalid baseUrl.`,
    });
  }

  if (vendor.authentication === "api-key" && !vendor.apiKey) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["apiKey"],
      message: `Vendor ${vendor.name || "(unnamed)"} requires an API key.`,
    });
  }

  vendor.models.forEach((model, index) => {
    if (!model.id) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["models", index, "id"],
        message: `Vendor ${vendor.name || "(unnamed)"} has a model without an id.`,
      });
    }
  });
});

export const configSchema = z.object({
  app: z.object({
    closeBehavior: closeBehaviorSchema.default(DEFAULT_CONFIG.app.closeBehavior),
    startAtLogin: z.boolean().default(DEFAULT_CONFIG.app.startAtLogin),
    syncVsCodeModels: z.boolean().default(DEFAULT_CONFIG.app.syncVsCodeModels),
    theme: themeSchema.default(DEFAULT_CONFIG.app.theme),
    uiScale: uiScaleSchema.default(DEFAULT_CONFIG.app.uiScale),
  }).default(DEFAULT_CONFIG.app),
  router: z.object({
    host: z.string().trim().min(1),
    port: z.number().int().min(1).max(65535),
    apiKey: z.string().trim().min(1, "router.apiKey is required."),
    requestTimeoutMs: z.number().int().min(100),
    maxBodyBytes: z.number().int().min(1024),
    fallbackStatusCodes: z.array(statusCodeSchema).min(1),
  }),
  vendors: z.array(vendorSchema),
  inbox: z.object({
    enabled: z.boolean().default(DEFAULT_INBOX_CONFIG.enabled),
    hotkeyEnabled: z.boolean().default(DEFAULT_INBOX_CONFIG.hotkeyEnabled),
    capsuleEnabled: z.boolean().default(DEFAULT_INBOX_CONFIG.capsuleEnabled),
    hotkey: z.string().trim().min(1).default(DEFAULT_INBOX_CONFIG.hotkey),
    agentsAutoInitialized: z.boolean().default(DEFAULT_INBOX_CONFIG.agentsAutoInitialized),
    capsulePosition: z.object({
      x: z.number().finite(),
      y: z.number().finite(),
    }).nullable().default(DEFAULT_INBOX_CONFIG.capsulePosition),
  }).default(DEFAULT_INBOX_CONFIG),
});

export function deepMerge(base: any, override: any): any {
  if (Array.isArray(base) || Array.isArray(override)) {
    return override ?? base;
  }

  if (isPlainObject(base) && isPlainObject(override)) {
    const merged = { ...base };
    for (const [key, value] of Object.entries(override)) {
      merged[key] = deepMerge(base[key], value);
    }
    return merged;
  }

  return override ?? base;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && (value as object).constructor === Object;
}

export function normalizeConfig(config: unknown): NormalizedConfig {
  const merged = deepMerge(DEFAULT_CONFIG, isPlainObject(config) ? config : {});
  const app = (merged.app || {}) as NormalizedAppConfig;
  const router = (merged.router || {}) as NormalizedRouterConfig;

  return {
    app: {
      closeBehavior: normalizeCloseBehavior(app.closeBehavior),
      startAtLogin: app.startAtLogin === true,
      syncVsCodeModels: app.syncVsCodeModels === true,
      theme: normalizeTheme(app.theme),
      uiScale: normalizeUiScale(app.uiScale),
    },
    router: {
      host: String(router.host || DEFAULT_CONFIG.router.host).trim() || DEFAULT_CONFIG.router.host,
      port: Number(router.port || DEFAULT_CONFIG.router.port),
      apiKey: String(router.apiKey || ""),
      requestTimeoutMs: Number(router.requestTimeoutMs || DEFAULT_CONFIG.router.requestTimeoutMs),
      maxBodyBytes: Number(router.maxBodyBytes || DEFAULT_CONFIG.router.maxBodyBytes),
      fallbackStatusCodes: normalizeStatusCodes(router.fallbackStatusCodes),
    },
    vendors: Array.isArray(merged.vendors) ? merged.vendors.map((vendor: any) => normalizeVendor(vendor)) : [],
    inbox: normalizeInboxConfig(merged.inbox),
  };
}

function normalizeCloseBehavior(value: unknown): CloseBehavior {
  return closeBehaviorSchema.safeParse(value).success ? (value as CloseBehavior) : DEFAULT_CONFIG.app.closeBehavior;
}

function normalizeTheme(value: unknown): ThemeMode {
  return themeSchema.safeParse(value).success ? (value as ThemeMode) : DEFAULT_CONFIG.app.theme;
}

function normalizeStatusCodes(value: unknown): number[] {
  const codes = Array.isArray(value) ? value : DEFAULT_CONFIG.router.fallbackStatusCodes;
  return [...new Set(codes.map(Number).filter((code) => Number.isInteger(code) && code >= 100 && code <= 599))];
}

export function normalizeVendor(vendor: Record<string, any> | null | undefined): NormalizedVendor {
  const authentication: VendorAuthentication = vendor?.authentication === "api-key" || (!vendor?.authentication && vendor?.apiKey)
    ? "api-key"
    : "none";
  const item: Record<string, any> = {
    ...vendor,
    name: String(vendor?.name || "").trim(),
    baseUrl: String(vendor?.baseUrl || "").trim(),
    models: normalizeVendorModels(vendor?.models, {
      hasExplicitModels: Array.isArray(vendor?.models),
      legacyModelId: vendor?.model,
    }),
    authentication,
    apiKeyHeader: normalizeApiKeyHeader(vendor?.apiKeyHeader),
    requestFormat: normalizeRequestFormat(vendor?.requestFormat),
    enabled: vendor?.enabled !== false,
  };

  for (const key of ["apiKey", "chatCompletionsPath", "responsesPath", "embeddingsPath"]) {
    if (item[key] !== undefined) {
      item[key] = String(item[key] || "").trim();
      if (!item[key]) {
        delete item[key];
      }
    }
  }

  delete item.timeoutMs;
  delete item.apiKeyEnv;
  delete item.headers;
  delete item.model;

  if (authentication === "none") {
    delete item.apiKey;
  }

  return item as NormalizedVendor;
}

function normalizeApiKeyHeader(value: unknown): ApiKeyHeader {
  const header = String(value || "authorization").trim().toLowerCase();
  return apiKeyHeaderSchema.safeParse(header).success ? (header as ApiKeyHeader) : "authorization";
}

export function normalizeVendorModels(
  value: unknown,
  { hasExplicitModels = Array.isArray(value), legacyModelId = "" }: { hasExplicitModels?: boolean; legacyModelId?: string } = {},
): NormalizedVendorModel[] {
  const legacyId = String(legacyModelId || "").trim();

  if (!hasExplicitModels) {
    return legacyId ? [{ id: legacyId, enabled: true }] : [];
  }

  if (!Array.isArray(value)) {
    return [];
  }

  return value
    .map((model) => normalizeVendorModel(model))
    .filter((model) => model.id);
}

function normalizeVendorModel(model: any): NormalizedVendorModel {
  if (typeof model === "string") {
    const id = model.trim();
    return { id, enabled: true };
  }

  const id = String(model?.id || model?.model || "").trim();
  const normalized: NormalizedVendorModel = {
    ...model,
    id,
    enabled: model?.enabled !== false,
  };
  const pricing = normalizeModelPricing(model?.pricing);
  if (pricing) {
    normalized.pricing = pricing;
  } else {
    delete normalized.pricing;
  }
  if (model?.enableThinking === true) {
    normalized.enableThinking = true;
  } else {
    delete normalized.enableThinking;
  }
  const vscode = normalizeModelVsCodeMetadata(model?.vscode);
  if (vscode) {
    normalized.vscode = vscode;
  } else {
    delete normalized.vscode;
  }
  return normalized;
}

function normalizeModelVsCodeMetadata(value: any): ModelVsCodeMetadata | undefined {
  if (!isPlainObject(value)) {
    return undefined;
  }
  const metadata: ModelVsCodeMetadata = {};
  const name = String(value.name || "").trim();
  if (name) {
    metadata.name = name;
  }
  for (const key of ["toolCalling", "vision", "thinking"] as const) {
    if (value[key] === true || value[key] === false) {
      metadata[key] = value[key];
    }
  }
  for (const key of ["contextWindow", "maxOutputTokens"] as const) {
    if (Number.isInteger(value[key]) && (value[key] as number) > 0) {
      metadata[key] = value[key] as number;
    }
  }
  if (Array.isArray(value.supportsReasoningEffort)) {
    const levels = [...new Set(
      value.supportsReasoningEffort
        .map((level: unknown) => String(level || "").trim())
        .filter((level: string) => (REASONING_EFFORT_LEVELS as readonly string[]).includes(level)),
    )] as ReasoningEffortLevel[];
    if (levels.length) {
      metadata.supportsReasoningEffort = levels;
    }
  }
  return Object.keys(metadata).length ? metadata : undefined;
}

function normalizeModelPricing(value: any): ModelPricing | undefined {
  if (!value) {
    return undefined;
  }
  if (value.mode === "openai" || value.mode === "deepseek"
    || value.mode === "anthropic" || value.mode === "google"
    || value.mode === "kimi" || value.mode === "glm" || value.mode === "mimo"
    || value.mode === "minimax" || value.mode === "stepfun" || value.mode === "qwen"
    || value.mode === "sensenova" || value.mode === "volcengine"
    || value.mode === "meta" || value.mode === "xai") {
    return { mode: value.mode as "openai" | "deepseek" | "anthropic" | "google" | "kimi" | "glm" | "mimo" | "minimax" | "stepfun" | "qwen" | "sensenova" | "volcengine" | "meta" | "xai" };
  }
  if (value.mode !== "custom") {
    return undefined;
  }
  return {
    mode: "custom",
    currency: String(value.currency || "USD").trim().toUpperCase() || "USD",
    inputPerMillion: Number(value.inputPerMillion),
    cachedInputPerMillion: value.cachedInputPerMillion === null || value.cachedInputPerMillion === undefined
      ? null
      : Number(value.cachedInputPerMillion),
    outputPerMillion: Number(value.outputPerMillion),
  };
}

export function validateConfig(
  config: NormalizedConfig,
  { requireVendors = true, configPath = "config.json" }: { requireVendors?: boolean; configPath?: string } = {},
): void {
  const parsed = configSchema.safeParse(config);
  const errors = parsed.success ? [] : parsed.error.issues.map((issue) => issue.message);

  if (requireVendors && !config.vendors.length) {
    errors.push(
      `No vendors configured. Copy config.example.json to config.json, edit vendors, or set VENDOR_A_* / VENDOR_B_* environment variables. Config path: ${configPath}`,
    );
  }

  if (errors.length) {
    throw new Error(errors.join(" "));
  }
}

export function requiresRouterApiKey(host: string): boolean {
  const normalized = String(host || "").trim().toLowerCase();
  return normalized === "0.0.0.0" || normalized === "::" || !LOOPBACK_HOSTS.has(normalized);
}
