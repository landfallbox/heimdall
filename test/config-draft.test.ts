import assert from "node:assert/strict";
import { normalizeConfig } from "../src/shared/config.ts";
import { getVendorCircuitSummary, suggestCatalogSwitch } from "../gui/src/app-model.ts";
import { normalizeVendorModelsForDraft, toConfig, toDraft } from "../gui/src/config-draft.ts";

const config = normalizeConfig({
  router: {
    apiKey: "test-token",
    maxBodyBytes: 1572864,
  },
  vendors: [{
    name: "local",
    baseUrl: "http://127.0.0.1:8000/v1",
    model: "legacy-model",
    authentication: "none",
  }],
});

const draft = toDraft(config);
const roundTrip = toConfig(draft);

assert.equal(draft.router.maxBodyMb, "1.5");
assert.equal(roundTrip.router.maxBodyBytes, 1572864);
assert.deepEqual(roundTrip.vendors[0].models, [{ id: "legacy-model", enabled: true }]);
assert.equal(roundTrip.vendors[0].model, undefined);
assert.equal(draft.vendors[0].requestFormat, "chat-completions");
assert.equal(roundTrip.vendors[0].requestFormat, "chat-completions");
assert.equal(roundTrip.vendors[0].models[0].enableThinking, undefined);

const thinkingRoundTrip = toConfig(toDraft(normalizeConfig({
  router: { apiKey: "test-token" },
  vendors: [{
    name: "local-vllm",
    baseUrl: "http://127.0.0.1:8000/v1",
    models: [{ id: "model-id", enabled: true, enableThinking: true }],
  }],
})));
assert.equal(thinkingRoundTrip.vendors[0].models[0].enableThinking, true);

const responsesRoundTrip = toConfig(toDraft(normalizeConfig({
  router: { apiKey: "test-token" },
  vendors: [{
    name: "responses",
    baseUrl: "http://127.0.0.1:8000/v1",
    models: [{ id: "model-id", enabled: true }],
    requestFormat: "responses",
    responsesPath: "/custom/responses",
  }],
})));
assert.equal(responsesRoundTrip.vendors[0].requestFormat, "responses");
assert.equal(responsesRoundTrip.vendors[0].responsesPath, "/custom/responses");

const embeddingsRoundTrip = toConfig(toDraft(normalizeConfig({
  router: { apiKey: "test-token" },
  vendors: [{
    name: "embeddings",
    baseUrl: "http://127.0.0.1:8002/v1",
    models: [{ id: "model-id", enabled: true }],
    requestFormat: "embeddings",
    embeddingsPath: "/embeddings",
  }],
})));
assert.equal(embeddingsRoundTrip.vendors[0].requestFormat, "embeddings");
assert.equal(embeddingsRoundTrip.vendors[0].embeddingsPath, "/embeddings");

const customRoundTrip = toConfig(toDraft(normalizeConfig({
  router: { apiKey: "test-token" },
  vendors: [{
    name: "custom",
    baseUrl: "http://127.0.0.1:8002/v1/embeddings",
    models: [{ id: "model-id", enabled: true }],
    requestFormat: "custom",
  }],
})));
assert.equal(customRoundTrip.vendors[0].requestFormat, "custom");
assert.equal(customRoundTrip.vendors[0].baseUrl, "http://127.0.0.1:8002/v1/embeddings");

const pricingRoundTrip = toConfig(toDraft(normalizeConfig({
  router: { apiKey: "test-token" },
  vendors: [{
    name: "custom-priced",
    baseUrl: "http://127.0.0.1:8000/v1",
    models: [{
      id: "private-model",
      enabled: true,
      pricing: {
        mode: "custom",
        currency: "cny",
        inputPerMillion: 1.25,
        cachedInputPerMillion: null,
        outputPerMillion: 6,
      },
    }],
  }],
})));
assert.deepEqual(pricingRoundTrip.vendors[0].models[0].pricing, {
  mode: "custom",
  currency: "CNY",
  inputPerMillion: 1.25,
  cachedInputPerMillion: null,
  outputPerMillion: 6,
});
assert.equal(normalizeVendorModelsForDraft({
  models: [{ id: "gpt-5-mini", pricingMode: "custom" }],
})[0].pricingMode, "custom");
const switchedToOpenAI = normalizeVendorModelsForDraft({
  models: [{
    id: "private-model",
    pricingMode: "openai",
    inputPerMillion: "",
    pricing: { mode: "custom", currency: "USD", inputPerMillion: 1, outputPerMillion: 2 },
  }],
})[0];
assert.equal(switchedToOpenAI.pricingMode, "openai");
assert.equal(switchedToOpenAI.inputPerMillion, "");

const deepseekRoundTrip = toConfig(toDraft(normalizeConfig({
  router: { apiKey: "test-token" },
  vendors: [{
    name: "deepseek",
    baseUrl: "https://api.deepseek.com",
    models: [{
      id: "deepseek-flash",
      enabled: true,
      pricing: { mode: "deepseek" },
    }],
  }],
})));
assert.deepEqual(deepseekRoundTrip.vendors[0]!.models![0]!.pricing, { mode: "deepseek" });
const glmRoundTrip = toConfig(toDraft(normalizeConfig({
  router: { apiKey: "test-token" },
  vendors: [{
    name: "zhipu",
    baseUrl: "https://open.bigmodel.cn/api/paas/v4",
    models: [{
      id: "glm-5.3-flash",
      enabled: true,
      pricing: { mode: "glm" },
    }],
  }],
})));
assert.deepEqual(glmRoundTrip.vendors[0]!.models![0]!.pricing, { mode: "glm" });
assert.equal(
  toDraft(normalizeConfig({
    router: { apiKey: "test-token" },
    vendors: [{
      name: "zhipu",
      baseUrl: "https://open.bigmodel.cn/api/paas/v4",
      models: [{ id: "glm-5.3-flash", pricing: { mode: "glm" } }],
    }],
  })).vendors[0]!.models![0]!.pricingMode,
  "glm",
);
const deepseekDraftModel = toDraft(normalizeConfig({
  router: { apiKey: "test-token" },
  vendors: [{
    name: "deepseek",
    baseUrl: "https://api.deepseek.com",
    models: [{ id: "deepseek-flash", pricing: { mode: "deepseek" } }],
  }],
})).vendors[0]!.models![0]!;
assert.equal(deepseekDraftModel.pricingMode, "deepseek");
assert.equal(deepseekDraftModel.inputPerMillion, "");
const deepseekDraft = toDraft(normalizeConfig({
  router: { apiKey: "test-token" },
  vendors: [{
    name: "deepseek",
    baseUrl: "https://api.deepseek.com",
    models: [{ id: "deepseek-v4-pro", enabled: true }],
  }],
}));
deepseekDraft.vendors[0]!.models![0]!.pricingMode = "deepseek";
assert.deepEqual(toConfig(deepseekDraft).vendors[0]!.models![0]!.pricing, { mode: "deepseek" });
assert.deepEqual(getVendorCircuitSummary({ models: [
  { id: "model-a", circuit: { state: "closed" } },
  { id: "model-b", circuit: { state: "open" } },
] }), { tone: "danger", label: "Circuit open · model-b" });
assert.deepEqual(getVendorCircuitSummary({ models: [
  { id: "model-a", circuit: { state: "half-open" } },
] }), { tone: "warning", label: "Recovering · model-a" });
assert.equal(getVendorCircuitSummary({ models: [] }), null);

assert.equal(suggestCatalogSwitch("openai", "deepseek-flash"), "deepseek");
assert.equal(suggestCatalogSwitch("openai", "deepseek-v4-pro"), "deepseek");
assert.equal(suggestCatalogSwitch("openai", "claude-haiku-4.5"), "anthropic");
assert.equal(suggestCatalogSwitch("anthropic", "gpt-5-mini"), "openai");
assert.equal(suggestCatalogSwitch("unknown-mode" as never, "claude-sonnet-4.6"), "anthropic");
assert.equal(suggestCatalogSwitch("custom", "claude-sonnet-4.6"), null);
assert.equal(suggestCatalogSwitch("anthropic", "claude-sonnet-4.6"), null);
assert.equal(suggestCatalogSwitch("deepseek", "gpt-5-mini"), "openai");
assert.equal(suggestCatalogSwitch("openai", "gpt-5-mini"), null);
assert.equal(suggestCatalogSwitch("deepseek", "deepseek-v4-pro"), null);
assert.equal(suggestCatalogSwitch("openai", "private-model"), null);
assert.equal(suggestCatalogSwitch("custom", "deepseek-flash"), null);
assert.equal(suggestCatalogSwitch("openai", ""), null);

// VS Code metadata round-trips through the draft (numbers travel as strings).
const vscodeRoundTrip = toConfig(toDraft(normalizeConfig({
  router: { apiKey: "test-token" },
  vendors: [{
    name: "local",
    baseUrl: "http://127.0.0.1:8000/v1",
    models: [{
      id: "model-id",
      enabled: true,
      vscode: {
        name: "My Model",
        toolCalling: true,
        vision: false,
        thinking: true,
        contextWindow: 128000,
        maxOutputTokens: 16384,
        supportsReasoningEffort: ["low", "high"],
      },
    }],
  }],
})));
assert.deepEqual(vscodeRoundTrip.vendors[0]!.models![0]!.vscode, {
  name: "My Model",
  toolCalling: true,
  vision: false,
  thinking: true,
  contextWindow: 128000,
  maxOutputTokens: 16384,
  supportsReasoningEffort: ["low", "high"],
});
const vscodeDraft = toDraft(normalizeConfig({
  router: { apiKey: "test-token" },
  vendors: [{
    name: "local",
    baseUrl: "http://127.0.0.1:8000/v1",
    models: [{ id: "model-id", enabled: true, vscode: { contextWindow: 128000 } }],
  }],
}));
// Numeric metadata is exposed as a string so it binds to a text input.
assert.equal(vscodeDraft.vendors[0]!.models![0]!.vscode?.contextWindow, "128000");

// Empty vscode metadata is dropped on the way back to the config.
const emptyVsCodeDraft = toDraft(normalizeConfig({
  router: { apiKey: "test-token" },
  vendors: [{
    name: "local",
    baseUrl: "http://127.0.0.1:8000/v1",
    models: [{ id: "model-id", enabled: true }],
  }],
}));
emptyVsCodeDraft.vendors[0]!.models![0]!.vscode = { name: "", contextWindow: "" };
assert.equal(toConfig(emptyVsCodeDraft).vendors[0]!.models![0]!.vscode, undefined);

// The display name keeps spaces verbatim while editing (the input is
// controlled, so trimming the draft would eat the space the user just typed),
// and is trimmed again at the save boundary.
assert.equal(normalizeVendorModelsForDraft({
  models: [{ id: "model-id", vscode: { name: "DeepSeek " } }],
})[0].vscode?.name, "DeepSeek ");
const spacedVsCodeDraft = toDraft(normalizeConfig({
  router: { apiKey: "test-token" },
  vendors: [{
    name: "local",
    baseUrl: "http://127.0.0.1:8000/v1",
    models: [{ id: "model-id", enabled: true }],
  }],
}));
spacedVsCodeDraft.vendors[0]!.models![0]!.vscode = { name: " DeepSeek " };
assert.equal(toConfig(spacedVsCodeDraft).vendors[0]!.models![0]!.vscode?.name, "DeepSeek");
// A space-only name is still editable state, so it survives in the draft and
// is dropped only when the config is written.
assert.equal(normalizeVendorModelsForDraft({
  models: [{ id: "model-id", vscode: { name: "   " } }],
})[0].vscode?.name, "   ");
spacedVsCodeDraft.vendors[0]!.models![0]!.vscode = { name: "   " };
assert.equal(toConfig(spacedVsCodeDraft).vendors[0]!.models![0]!.vscode, undefined);

// The per-model snapshot cache is draft-only UI state and must never reach
// the config file.
const cachedDraft = toDraft(normalizeConfig({
  router: { apiKey: "test-token" },
  vendors: [{
    name: "local",
    baseUrl: "http://127.0.0.1:8000/v1",
    models: [{ id: "model-id", enabled: true }],
  }],
}));
cachedDraft.vendors[0]!.models![0]!.vscodeModelCache = {
  "model-id": { vscode: { name: "My Model" }, customPricing: { inputPerMillion: "3", outputPerMillion: "15" } },
};
const cachedConfig = toConfig(cachedDraft);
assert.equal(
  (cachedConfig.vendors[0]!.models![0]! as unknown as Record<string, unknown>).vscodeModelCache,
  undefined,
);
assert.equal(JSON.stringify(cachedConfig).includes("vscodeModelCache"), false);

// The sync toggle round-trips through the app section.
assert.equal(toConfig(toDraft(normalizeConfig({
  router: { apiKey: "test-token" },
  app: { syncVsCodeModels: true },
}))).app.syncVsCodeModels, true);
assert.equal(toDraft(normalizeConfig({
  router: { apiKey: "test-token" },
})).app.syncVsCodeModels, false);

// The theme option round-trips through the app section, defaulting to system.
assert.equal(toConfig(toDraft(normalizeConfig({
  router: { apiKey: "test-token" },
  app: { theme: "dark" },
}))).app.theme, "dark");
assert.equal(toDraft(normalizeConfig({
  router: { apiKey: "test-token" },
})).app.theme, "system");
assert.equal(toDraft(normalizeConfig({
  router: { apiKey: "test-token" },
  app: { theme: "bogus" },
})).app.theme, "system");

// The uiScale option round-trips through the app section, defaulting to auto.
assert.equal(toConfig(toDraft(normalizeConfig({
  router: { apiKey: "test-token" },
  app: { uiScale: "125" },
}))).app.uiScale, "125");
assert.equal(toDraft(normalizeConfig({
  router: { apiKey: "test-token" },
})).app.uiScale, "auto");
assert.equal(toDraft(normalizeConfig({
  router: { apiKey: "test-token" },
  app: { uiScale: "bogus" },
})).app.uiScale, "auto");

console.log("config draft tests passed");