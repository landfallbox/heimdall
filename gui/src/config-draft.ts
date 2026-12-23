import { normalizeUiScale, type UiScaleMode } from "../../src/shared/ui-scale.ts";
import { DEFAULT_INBOX_CONFIG, normalizeInboxConfig, type NormalizedInboxConfig } from "../../src/shared/inbox.ts";

export type CloseBehavior = "tray" | "exit" | "ask";
export type ThemeMode = "system" | "light" | "dark";
export { normalizeUiScale, type UiScaleMode };
export type RequestFormat = "chat-completions" | "responses" | "embeddings" | "custom";
export type PricingMode = "openai" | "deepseek" | "anthropic" | "google" | "kimi" | "glm" | "mimo" | "minimax" | "stepfun" | "qwen" | "sensenova" | "custom";
export type Authentication = "none" | "api-key";

export type ReasoningEffortLevel = "none" | "low" | "medium" | "high" | "xhigh" | "max";

/**
 * GUI-facing VS Code metadata for a model. Numeric fields are strings so they
 * bind to text inputs, mirroring how pricing fields are handled.
 */
export interface VendorModelVsCodeDraft {
  name?: string;
  toolCalling?: boolean;
  vision?: boolean;
  thinking?: boolean;
  contextWindow?: string;
  maxOutputTokens?: string;
  supportsReasoningEffort?: ReasoningEffortLevel[];
}

/**
 * Per-model-id snapshot of the editable VSCode section and custom pricing, kept
 * in the draft only (stripped by toConfig). Lets the user switch models back
 * and forth without losing unsaved edits.
 */
export interface VendorModelVsCodeModelCache {
  vscode?: VendorModelVsCodeDraft;
  /** Only stored when the row was in custom mode, so a round-trip switch restores it. */
  pricingMode?: PricingMode;
  customPricing?: {
    currency?: string;
    inputPerMillion?: string;
    cachedInputPerMillion?: string;
    outputPerMillion?: string;
  };
}

export interface VendorModelDraft {
  id: string;
  enabled: boolean;
  pricingMode?: PricingMode;
  pricingCurrency?: string;
  inputPerMillion?: string;
  cachedInputPerMillion?: string;
  outputPerMillion?: string;
  enableThinking?: boolean;
  vscode?: VendorModelVsCodeDraft;
  pricing?: {
    mode: PricingMode;
    currency?: string;
    inputPerMillion?: number | string;
    cachedInputPerMillion?: number | string;
    outputPerMillion?: number | string;
  };
  vscodeModelCache?: Record<string, VendorModelVsCodeModelCache>;
  [key: string]: unknown;
}

export interface VendorDraft {
  name?: string;
  baseUrl?: string;
  model?: string;
  models?: VendorModelDraft[];
  authentication?: Authentication;
  apiKey?: string;
  apiKeyHeader?: string;
  enabled?: boolean;
  requestFormat?: RequestFormat;
  [key: string]: unknown;
}

export interface RouterDraft {
  host: string;
  port: string;
  apiKey: string;
  requestTimeoutMs: string;
  maxBodyMb: string;
  maxBodyBytes: number;
  fallbackStatusCodesText: string;
}

export interface Draft {
  app: { closeBehavior: CloseBehavior; startAtLogin: boolean; syncVsCodeModels: boolean; theme: ThemeMode; uiScale: UiScaleMode };
  router: RouterDraft;
  vendors: VendorDraft[];
  inbox?: NormalizedInboxConfig;
}

export interface RouterConfig {
  host: string;
  port: number;
  apiKey: string;
  requestTimeoutMs: number;
  maxBodyBytes: number;
  fallbackStatusCodes: number[];
}

export interface VendorModelConfig {
  id: string;
  enabled: boolean;
  pricing?:
    | { mode: "custom"; currency: string; inputPerMillion: number; cachedInputPerMillion: number | null; outputPerMillion: number }
    | { mode: CatalogPricing };
  enableThinking?: boolean;
  vscode?: {
    name?: string;
    toolCalling?: boolean;
    vision?: boolean;
    thinking?: boolean;
    contextWindow?: number;
    maxOutputTokens?: number;
    supportsReasoningEffort?: ReasoningEffortLevel[];
  };
}

export interface VendorConfig {
  name: string;
  baseUrl: string;
  models: VendorModelConfig[];
  authentication: Authentication;
  apiKeyHeader: string;
  requestFormat: RequestFormat;
  enabled: boolean;
  apiKey?: string;
  [key: string]: unknown;
}

export interface Config {
  app: { closeBehavior: CloseBehavior; startAtLogin: boolean; syncVsCodeModels?: boolean; theme: ThemeMode; uiScale: UiScaleMode };
  router: RouterConfig;
  vendors: VendorConfig[];
  inbox?: NormalizedInboxConfig;
}

export interface ConfigVendorInput {
  name?: string;
  baseUrl?: string;
  model?: string;
  models?: Array<string | Record<string, unknown>>;
  authentication?: string;
  apiKey?: string;
  apiKeyHeader?: string;
  enabled?: boolean;
  requestFormat?: string;
  [key: string]: unknown;
}

export interface ConfigInput {
  app?: { closeBehavior?: string; startAtLogin?: boolean; syncVsCodeModels?: boolean; theme?: string; uiScale?: string };
  router?: {
    host?: string;
    port?: number | string;
    apiKey?: string;
    requestTimeoutMs?: number | string;
    maxBodyBytes?: number;
    fallbackStatusCodes?: number[];
  };
  vendors?: ConfigVendorInput[];
  inbox?: Partial<NormalizedInboxConfig>;
}

export const defaultDraft: Draft = {
  app: { closeBehavior: "tray", startAtLogin: false, syncVsCodeModels: false, theme: "system", uiScale: "auto" },
  router: {
    host: "127.0.0.1",
    port: "4000",
    apiKey: "",
    requestTimeoutMs: "30000",
    maxBodyMb: "50",
    maxBodyBytes: 50 * 1024 * 1024,
    fallbackStatusCodesText: "408, 409, 425, 429, 500, 502, 503, 504",
  },
  vendors: [],
  inbox: { ...DEFAULT_INBOX_CONFIG },
};

export const REASONING_EFFORT_LEVELS: ReasoningEffortLevel[] = ["none", "low", "medium", "high", "xhigh", "max"];

const closeBehaviorValues = new Set<CloseBehavior>(["tray", "exit", "ask"]);
const themeValues = new Set<ThemeMode>(["system", "light", "dark"]);
const requestFormatValues = new Set<RequestFormat>(["chat-completions", "responses", "embeddings", "custom"]);
const pricingModeValues = new Set<PricingMode>([
  "openai", "deepseek", "anthropic", "google", "kimi", "glm", "mimo", "minimax", "stepfun", "qwen", "sensenova", "custom",
]);

export type CatalogPricing = Extract<PricingMode, "openai" | "deepseek" | "anthropic" | "google" | "kimi" | "glm" | "mimo" | "minimax" | "stepfun" | "qwen" | "sensenova">;

const CATALOG_PRICING_MODES: CatalogPricing[] = [
  "openai", "deepseek", "anthropic", "google", "kimi", "glm", "mimo", "minimax", "stepfun", "qwen", "sensenova",
];

export function normalizeRequestFormat(value: unknown): RequestFormat {
  return requestFormatValues.has(value as RequestFormat) ? (value as RequestFormat) : "chat-completions";
}

export function normalizeCloseBehavior(value: unknown): CloseBehavior {
  return closeBehaviorValues.has(value as CloseBehavior) ? (value as CloseBehavior) : defaultDraft.app.closeBehavior;
}

export function normalizeTheme(value: unknown): ThemeMode {
  return themeValues.has(value as ThemeMode) ? (value as ThemeMode) : defaultDraft.app.theme;
}

export function normalizeVendorModelsForDraft(vendor: ConfigVendorInput | VendorDraft | null | undefined): VendorModelDraft[] {
  if (!Array.isArray(vendor?.models)) {
    const id = String((vendor as ConfigVendorInput)?.model || "").trim();
    return id ? [{ id, enabled: true }] : [];
  }

  return vendor.models.map((model) => normalizeVendorModelForDraft(model));
}

function normalizeVendorModelForDraft(model: string | Record<string, unknown>): VendorModelDraft {
  if (typeof model === "string") {
    return { id: model.trim(), enabled: true };
  }
  if (!model || typeof model !== "object") {
    return { id: "", enabled: true };
  }

  const hasExplicitId = Object.prototype.hasOwnProperty.call(model, "id");
  const pricingRaw = model.pricing as
    | { mode?: string; currency?: string; inputPerMillion?: number | string; cachedInputPerMillion?: number | string; outputPerMillion?: number | string }
    | undefined;
  const pricing = pricingRaw && pricingModeValues.has(pricingRaw.mode as PricingMode) ? pricingRaw : null;
  const pricingMode = pricingModeValues.has(model.pricingMode as PricingMode)
    ? (model.pricingMode as PricingMode)
    : pricing?.mode as PricingMode | undefined;
  const inputPerMillion = model.inputPerMillion as string | undefined;
  const cachedInputPerMillion = model.cachedInputPerMillion as string | undefined;
  const outputPerMillion = model.outputPerMillion as string | undefined;
  return {
    ...model,
    id: String(hasExplicitId ? model.id || "" : model.model || "").trim(),
    enabled: model.enabled !== false,
    pricingMode,
    pricingCurrency: normalizePricingCurrency((model.pricingCurrency as string | undefined) ?? pricing?.currency),
    inputPerMillion: inputPerMillion ?? (pricing ? String(pricing.inputPerMillion ?? "") : ""),
    cachedInputPerMillion: cachedInputPerMillion ?? (pricing ? String(pricing.cachedInputPerMillion ?? "") : ""),
    outputPerMillion: outputPerMillion ?? (pricing ? String(pricing.outputPerMillion ?? "") : ""),
    vscode: normalizeVsCodeDraft(model.vscode),
  };
}

function normalizeVsCodeDraft(value: unknown): VendorModelVsCodeDraft | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const raw = value as Record<string, unknown>;
  const draft: VendorModelVsCodeDraft = {};
  // Keep the name verbatim (no trim) while editing: the display-name input is
  // controlled, so trimming here would eat the trailing space the user just
  // typed. Trimming happens at the save/load boundary (toVsCodeConfig /
  // normalizeModelVsCodeMetadata) instead.
  const name = String(raw.name || "");
  if (name) {
    draft.name = name;
  }
  for (const key of ["toolCalling", "vision", "thinking"] as const) {
    if (raw[key] === true || raw[key] === false) {
      draft[key] = raw[key];
    }
  }
  for (const key of ["contextWindow", "maxOutputTokens"] as const) {
    const number = Number(raw[key]);
    if (Number.isFinite(number) && number > 0) {
      draft[key] = String(number);
    }
  }
  if (Array.isArray(raw.supportsReasoningEffort)) {
    const levels = raw.supportsReasoningEffort
      .map((level) => String(level || "").trim())
      .filter((level): level is ReasoningEffortLevel => (REASONING_EFFORT_LEVELS as readonly string[]).includes(level));
    if (levels.length) {
      draft.supportsReasoningEffort = [...new Set(levels)];
    }
  }
  return Object.keys(draft).length ? draft : undefined;
}

function toVsCodeConfig(draft: VendorModelVsCodeDraft): NonNullable<VendorModelConfig["vscode"]> | undefined {
  const config: NonNullable<VendorModelConfig["vscode"]> = {};
  const name = String(draft.name || "").trim();
  if (name) {
    config.name = name;
  }
  for (const key of ["toolCalling", "vision", "thinking"] as const) {
    if (draft[key] === true || draft[key] === false) {
      config[key] = draft[key];
    }
  }
  for (const key of ["contextWindow", "maxOutputTokens"] as const) {
    const number = Number(draft[key]);
    if (Number.isInteger(number) && number > 0) {
      config[key] = number;
    }
  }
  if (Array.isArray(draft.supportsReasoningEffort) && draft.supportsReasoningEffort.length) {
    config.supportsReasoningEffort = draft.supportsReasoningEffort;
  }
  return Object.keys(config).length ? config : undefined;
}

export function getVendorModels(vendor: ConfigVendorInput | VendorDraft | null | undefined): VendorModelDraft[] {
  return normalizeVendorModelsForDraft(vendor);
}

export function toDraft(config: ConfigInput): Draft {
  const app = config.app || {};
  const router = config.router || {};

  return {
    app: {
      closeBehavior: normalizeCloseBehavior(app.closeBehavior),
      startAtLogin: app.startAtLogin === true,
      syncVsCodeModels: app.syncVsCodeModels === true,
      theme: normalizeTheme(app.theme),
      uiScale: normalizeUiScale(app.uiScale),
    },
    router: {
      host: router.host || defaultDraft.router.host,
      port: String(router.port ?? 4000),
      apiKey: router.apiKey || "",
      requestTimeoutMs: String(router.requestTimeoutMs ?? 30000),
      // Preserve exact bytes so saving an unrelated field cannot round the value.
      maxBodyMb: formatMegabytes(router.maxBodyBytes),
      maxBodyBytes: Number(router.maxBodyBytes || defaultDraft.router.maxBodyBytes),
      fallbackStatusCodesText: Array.isArray(router.fallbackStatusCodes)
        ? router.fallbackStatusCodes.join(", ")
        : defaultDraft.router.fallbackStatusCodesText,
    },
    vendors: Array.isArray(config.vendors)
      ? config.vendors.map((vendor) => ({
          ...vendor,
          models: normalizeVendorModelsForDraft(vendor),
          authentication: vendor.authentication === "api-key" || vendor.apiKey ? "api-key" : "none",
          apiKeyHeader: vendor.apiKeyHeader || "authorization",
          requestFormat: normalizeRequestFormat(vendor.requestFormat),
        }))
      : [],
    inbox: normalizeInboxConfig(config.inbox),
  };
}

export function toConfig(draft: Draft): Config {
  return {
    app: {
      closeBehavior: normalizeCloseBehavior(draft.app?.closeBehavior),
      startAtLogin: draft.app?.startAtLogin === true,
      syncVsCodeModels: draft.app?.syncVsCodeModels === true,
      theme: normalizeTheme(draft.app?.theme),
      uiScale: normalizeUiScale(draft.app?.uiScale),
    },
    router: {
      host: draft.router.host.trim() || defaultDraft.router.host,
      port: numberValue(draft.router.port, 4000),
      apiKey: draft.router.apiKey,
      requestTimeoutMs: numberValue(draft.router.requestTimeoutMs, 30000),
      maxBodyBytes: megabytesToBytes(draft.router.maxBodyMb, draft.router.maxBodyBytes),
      fallbackStatusCodes: parseStatusCodes(draft.router.fallbackStatusCodesText),
    },
    vendors: draft.vendors.map((vendor) => {
      const normalized: VendorConfig = {
        ...vendor,
        name: String(vendor.name || "").trim(),
        baseUrl: String(vendor.baseUrl || "").trim(),
        models: normalizeVendorModelsForDraft(vendor).map((model) => ({
          id: String(model.id || "").trim(),
          enabled: model.enabled !== false,
          ...(model.pricingMode === "custom" ? {
            pricing: {
              mode: "custom" as const,
              currency: String(model.pricingCurrency || "USD").trim().toUpperCase() || "USD",
              inputPerMillion: requiredNonnegativeNumber(model.inputPerMillion, "Input price"),
              cachedInputPerMillion: optionalNonnegativeNumber(model.cachedInputPerMillion, "Cached input price"),
              outputPerMillion: requiredNonnegativeNumber(model.outputPerMillion, "Output price"),
            },
          } : {}),
          ...(CATALOG_PRICING_MODES.includes(model.pricingMode as CatalogPricing)
            ? { pricing: { mode: model.pricingMode as CatalogPricing } }
            : {}),
          ...(model.enableThinking === true ? { enableThinking: true } : {}),
          ...(model.vscode ? { vscode: toVsCodeConfig(model.vscode) } : {}),
        })),
        authentication: vendor.authentication === "api-key" ? "api-key" : "none",
        apiKeyHeader: vendor.apiKeyHeader || "authorization",
        requestFormat: normalizeRequestFormat(vendor.requestFormat),
        enabled: vendor.enabled !== false,
      };
      for (const key of ["timeoutMs", "apiKeyEnv", "headers", "model"]) {
        delete normalized[key];
      }
      if (normalized.authentication === "none") {
        delete normalized.apiKey;
      }
      return normalized;
    }),
    ...(draft.inbox ? { inbox: normalizeInboxConfig(draft.inbox) } : {}),
  };
}

function parseStatusCodes(value: string): number[] {
  const codes = value.split(",").map((item) => item.trim()).filter(Boolean).map((item) => {
    const code = Number(item);
    if (!Number.isInteger(code) || code < 100 || code > 599) {
      throw new Error(`Invalid fallback status code: ${item}`);
    }
    return code;
  });

  if (!codes.length) {
    throw new Error("At least one fallback status code is required.");
  }
  if (new Set(codes).size !== codes.length) {
    throw new Error("Fallback status codes must be unique.");
  }
  return codes;
}

function numberValue(value: unknown, fallback: number): number {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function formatMegabytes(bytes: unknown): string {
  const megabytes = Number(bytes || defaultDraft.router.maxBodyBytes) / 1048576;
  return String(Number(megabytes.toFixed(6)));
}

function megabytesToBytes(value: unknown, fallbackBytes: number): number {
  const megabytes = Number(value);
  return Number.isFinite(megabytes) ? Math.round(megabytes * 1048576) : fallbackBytes;
}

function requiredNonnegativeNumber(value: unknown, label: string): number {
  const text = String(value ?? "").trim();
  const number = Number(text);
  if (!text || !Number.isFinite(number) || number < 0) {
    throw new Error(`${label} must be a non-negative number.`);
  }
  return number;
}

function optionalNonnegativeNumber(value: unknown, label: string): number | null {
  const text = String(value ?? "").trim();
  if (!text) {
    return null;
  }
  return requiredNonnegativeNumber(text, label);
}

function normalizePricingCurrency(value: unknown): string {
  return String(value || "USD").trim().toUpperCase() === "CNY" ? "CNY" : "USD";
}
