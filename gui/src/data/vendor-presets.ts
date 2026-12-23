import type { Authentication, RequestFormat, VendorDraft } from "../config-draft.ts";
import type { PricingCatalogKey } from "../../../src/shared/usage.ts";

export interface VendorPreset {
  id: string;
  label: string;
  tagline: string;
  badge: string;
  name: string;
  baseUrl: string;
  authentication: Authentication;
  apiKeyHeader: string;
  requestFormat: RequestFormat;
  defaultPricingMode?: PricingCatalogKey;
  sampleModel?: string;
}

export const VENDOR_PRESETS: VendorPreset[] = [
  {
    id: "openai",
    label: "OpenAI",
    tagline: "GPT-5 / o-series official API",
    badge: "USD",
    name: "openai",
    baseUrl: "https://api.openai.com/v1",
    authentication: "api-key",
    apiKeyHeader: "authorization",
    requestFormat: "chat-completions",
    defaultPricingMode: "openai",
    sampleModel: "gpt-5-mini",
  },
  {
    id: "deepseek",
    label: "DeepSeek",
    tagline: "Chat & Reasoner (Peak / Off-Peak)",
    badge: "CNY",
    name: "deepseek",
    baseUrl: "https://api.deepseek.com/v1",
    authentication: "api-key",
    apiKeyHeader: "authorization",
    requestFormat: "chat-completions",
    defaultPricingMode: "deepseek",
    sampleModel: "deepseek-chat",
  },
  {
    id: "anthropic",
    label: "Anthropic",
    tagline: "Claude models via x-api-key header",
    badge: "USD",
    name: "anthropic",
    baseUrl: "https://api.anthropic.com/v1",
    authentication: "api-key",
    apiKeyHeader: "x-api-key",
    requestFormat: "chat-completions",
    defaultPricingMode: "anthropic",
  },
  {
    id: "google",
    label: "Google Gemini",
    tagline: "OpenAI-compatible Gemini endpoint",
    badge: "USD",
    name: "google-gemini",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    authentication: "api-key",
    apiKeyHeader: "authorization",
    requestFormat: "chat-completions",
    defaultPricingMode: "google",
  },
  {
    id: "qwen",
    label: "Qwen (DashScope)",
    tagline: "Alibaba Cloud OpenAI-compatible mode",
    badge: "CNY",
    name: "qwen-dashscope",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    authentication: "api-key",
    apiKeyHeader: "authorization",
    requestFormat: "chat-completions",
    defaultPricingMode: "qwen",
  },
  {
    id: "glm",
    label: "Zhipu GLM",
    tagline: "BigModel OpenAI-compatible API",
    badge: "CNY",
    name: "glm",
    baseUrl: "https://open.bigmodel.cn/api/paas/v4",
    authentication: "api-key",
    apiKeyHeader: "authorization",
    requestFormat: "chat-completions",
    defaultPricingMode: "glm",
  },
  {
    id: "kimi",
    label: "Moonshot Kimi",
    tagline: "Moonshot AI v1 endpoint",
    badge: "CNY",
    name: "kimi",
    baseUrl: "https://api.moonshot.cn/v1",
    authentication: "api-key",
    apiKeyHeader: "authorization",
    requestFormat: "chat-completions",
    defaultPricingMode: "kimi",
  },
  {
    id: "local-vllm",
    label: "Local vLLM / Ollama",
    tagline: "Self-hosted local GPU endpoint (no auth)",
    badge: "LOCAL",
    name: "local-vllm",
    baseUrl: "http://127.0.0.1:8000/v1",
    authentication: "none",
    apiKeyHeader: "authorization",
    requestFormat: "chat-completions",
  },
];

export function buildDraftFromPreset(preset: VendorPreset | null, existingNames: string[]): VendorDraft {
  const taken = new Set(existingNames.map((n) => n.trim().toLowerCase()));
  const baseName = preset?.name || "custom-vendor";
  let uniqueName = baseName;
  let suffix = 2;
  while (taken.has(uniqueName.toLowerCase())) {
    uniqueName = `${baseName}-${suffix}`;
    suffix += 1;
  }

  if (!preset) {
    return {
      name: uniqueName,
      baseUrl: "https://api.example.com/v1",
      models: [],
      authentication: "none",
      apiKeyHeader: "authorization",
      requestFormat: "chat-completions",
      enabled: false,
    };
  }

  return {
    name: uniqueName,
    baseUrl: preset.baseUrl,
    models: preset.sampleModel
      ? [{ id: preset.sampleModel, enabled: true, ...(preset.defaultPricingMode ? { pricingMode: preset.defaultPricingMode } : {}) }]
      : [],
    authentication: preset.authentication,
    apiKeyHeader: preset.apiKeyHeader,
    requestFormat: preset.requestFormat,
    enabled: false,
  };
}
