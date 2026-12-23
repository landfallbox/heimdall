import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readConfigStore, writeConfigStore } from "../gui/electron/config-store.ts";
import { getChatCompletionsUrl, getResponsesUrl, getRouterBaseUrl } from "../src/shared/router-urls.ts";
import { normalizeConfig, validateConfig, vendorModelSchema } from "../src/shared/config.ts";

const tempDirectory = mkdtempSync(join(tmpdir(), "local-router-config-test-"));
const configPath = join(tempDirectory, "config.json");
const baseConfig = {
  router: { apiKey: "test-token" },
  vendors: [],
};

try {
  writeFileSync(configPath, `${JSON.stringify(baseConfig)}\n`, "utf8");
  const initial = await readConfigStore(configPath);
  const saved = await writeConfigStore(configPath, {
    ...initial.config,
    router: { ...initial.config.router, port: 4100 },
  }, initial.revision);

  assert.equal(saved.config.router.port, 4100);
  assert.equal(JSON.parse(readFileSync(configPath, "utf8")).router.port, 4100);
  await assert.rejects(
    () => writeConfigStore(configPath, initial.config, initial.revision),
    (error: any) => error.code === "CONFIG_CONFLICT",
  );

  assert.equal(getRouterBaseUrl({ router: { host: "::1", port: 4000 } } as any), "http://[::1]:4000");
  assert.equal(
    getChatCompletionsUrl({ router: { host: "127.0.0.1", port: 4000 } } as any),
    "http://127.0.0.1:4000/v1/chat/completions",
  );
  assert.equal(
    getResponsesUrl({ router: { host: "::1", port: 4000 } } as any),
    "http://[::1]:4000/v1/responses",
  );

  assert.equal(vendorModelSchema.safeParse({ id: "m", pricing: { mode: "deepseek" } }).success, true);
  assert.equal(vendorModelSchema.safeParse({ id: "m", pricing: { mode: "openai" } }).success, true);
  assert.equal(vendorModelSchema.safeParse({ id: "m", pricing: { mode: "anthropic" } }).success, true);
  assert.equal(vendorModelSchema.safeParse({ id: "m", pricing: { mode: "google" } }).success, true);
  assert.equal(vendorModelSchema.safeParse({ id: "m", pricing: { mode: "kimi" } }).success, true);
  assert.equal(vendorModelSchema.safeParse({ id: "m", pricing: { mode: "glm" } }).success, true);
  assert.equal(vendorModelSchema.safeParse({ id: "m", pricing: { mode: "mimo" } }).success, true);
  assert.equal(vendorModelSchema.safeParse({ id: "m", pricing: { mode: "minimax" } }).success, true);
  assert.equal(vendorModelSchema.safeParse({ id: "m", pricing: { mode: "stepfun" } }).success, true);
  assert.equal(vendorModelSchema.safeParse({ id: "m", pricing: { mode: "qwen" } }).success, true);
  assert.equal(vendorModelSchema.safeParse({ id: "m", pricing: { mode: "sensenova" } }).success, true);
  assert.equal(vendorModelSchema.safeParse({ id: "m", pricing: { mode: "unknown-vendor" } }).success, false);
  assert.equal(vendorModelSchema.safeParse({
    id: "m",
    pricing: { mode: "custom", inputPerMillion: 1, outputPerMillion: 2 },
  }).success, true);
  assert.equal(vendorModelSchema.safeParse({
    id: "m",
    pricing: { mode: "custom", inputPerMillion: -1, outputPerMillion: 2 },
  }).success, false);

  // VS Code metadata is accepted and validated.
  assert.equal(vendorModelSchema.safeParse({
    id: "m",
    vscode: {
      name: "My Model",
      toolCalling: true,
      vision: true,
      thinking: false,
      contextWindow: 128000,
      maxOutputTokens: 16384,
      supportsReasoningEffort: ["low", "high"],
    },
  }).success, true);
  assert.equal(vendorModelSchema.safeParse({
    id: "m",
    vscode: { contextWindow: -1 },
  }).success, false);
  assert.equal(vendorModelSchema.safeParse({
    id: "m",
    vscode: { supportsReasoningEffort: ["not-a-level"] },
  }).success, false);
  assert.equal(vendorModelSchema.safeParse({
    id: "m",
    vscode: { name: "ok" },
  }).success, true);

  const deepseekConfig = normalizeConfig({
    router: { apiKey: "test-token" },
    vendors: [{
      name: "deepseek",
      baseUrl: "https://api.deepseek.com",
      authentication: "none",
      models: [{ id: "deepseek-flash", enabled: true, pricing: { mode: "deepseek" } }],
    }],
  });
  assert.deepEqual(deepseekConfig.vendors[0].models[0].pricing, { mode: "deepseek" });
  validateConfig(deepseekConfig, { requireVendors: false });
} finally {
  rmSync(tempDirectory, { recursive: true, force: true });
}

console.log("config and URL tests passed");