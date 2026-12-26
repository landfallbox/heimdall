import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

// The TypeScript router was removed in the Phase 6 cleanup, so this suite now
// asserts the Rust router against frozen expectations captured from the former
// TS implementation (spec §7.2). Set HEIMDALL_ROUTER_SNAPSHOT=1 to rewrite
// test/fixtures/router/expected.json after reviewing an intended change.
const repoRoot = resolve(".");
const SNAPSHOT_PATH = join(repoRoot, "test", "fixtures", "router", "expected.json");
const RUST_ROUTER = join(
  repoRoot,
  "target",
  "debug",
  process.platform === "win32" ? "heimdall-router.exe" : "heimdall-router",
);
if (!existsSync(RUST_ROUTER)) {
  throw new Error(`Rust router binary not found at ${RUST_ROUTER}. Run "cargo build -p heimdall-router" first.`);
}

function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createNetServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolvePort(port));
    });
  });
}

interface CapturedRequest {
  url: string;
  body: any;
}

const captured: CapturedRequest[] = [];
let mockPort = 0;

function chatCompletion(model: string, content = "hello from mock"): any {
  return {
    id: "chatcmpl-1",
    object: "chat.completion",
    created: 1_700_000_000,
    model,
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
    usage: {
      prompt_tokens: 12,
      completion_tokens: 8,
      total_tokens: 20,
      prompt_tokens_details: { cached_tokens: 2 },
    },
  };
}

function responsesResponse(model: string, text = "hello converted"): any {
  return {
    id: "resp_1",
    object: "response",
    created_at: 1_700_000_000,
    status: "completed",
    model,
    output: [{
      id: "msg_1",
      type: "message",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text, annotations: [] }],
    }],
    usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 },
  };
}

function startMockUpstream(): Promise<Server> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let body: any = null;
      try {
        body = raw ? JSON.parse(raw) : null;
      } catch {
        body = raw;
      }
      const url = req.url || "";
      const json = (status: number, payload: any) => {
        res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(payload));
      };

      if (req.method === "GET" && url === "/pricing.json") {
        json(200, {
          schemaVersion: 1,
          updatedAt: "2099-01-01T00:00:00.000Z",
          catalogs: {
            openai: {
              sourceUrl: "https://example.invalid/pricing",
              updatedAt: "2099-01-01T00:00:00.000Z",
              models: {
                "parity-priced-model": {
                  currency: "USD",
                  inputPerMillion: 3,
                  cachedInputPerMillion: 1,
                  outputPerMillion: 6,
                },
              },
            },
          },
        });
        return;
      }
      if (req.method === "GET" && url === "/model-info.json") {
        json(200, {
          schemaVersion: 1,
          updatedAt: "2099-01-01T00:00:00.000Z",
          models: {
            "parity-info-model": { displayName: "Parity Info", contextWindow: 64000, capabilities: { vision: true } },
          },
        });
        return;
      }
      if (req.method === "POST") {
        captured.push({ url, body });
      }

      if (url === "/alpha/chat/completions") {
        const model = String(body?.model || "");
        if (model === "rate-limit-model") {
          json(400, { error: { message: "bad input", type: "invalid_request_error" } });
          return;
        }
        if (body?.stream === true) {
          res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" });
          const events = [
            { id: "c1", choices: [{ index: 0, delta: { content: "Hel" } }] },
            { id: "c1", choices: [{ index: 0, delta: { content: "lo" }, finish_reason: "stop" }] },
            {
              id: "c1",
              choices: [],
              usage: {
                prompt_tokens: 10,
                completion_tokens: 5,
                total_tokens: 15,
                prompt_tokens_details: { cached_tokens: 2 },
              },
            },
          ];
          res.write(`data: ${JSON.stringify(events[0])}\n\n`);
          res.write(`data: ${JSON.stringify(events[1])}\n\n`);
          res.write(`data: ${JSON.stringify(events[2])}\n\n`);
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }
        json(200, chatCompletion(model || "chat-model"));
        return;
      }
      if (url === "/convert/responses") {
        json(200, responsesResponse("conv-model"));
        return;
      }
      if (url === "/chatup/chat/completions") {
        json(200, chatCompletion("reverse-conv", "hi back"));
        return;
      }
      if (url === "/fail/chat/completions") {
        json(503, { error: { type: "overloaded", message: "upstream unavailable" } });
        return;
      }
      if (url === "/ok/chat/completions") {
        json(200, chatCompletion(String(body?.model || "fallback-model"), "fallback ok"));
        return;
      }
      if (url === "/custom/endpoint") {
        json(200, chatCompletion(String(body?.model || "custom-model"), "custom ok"));
        return;
      }
      if (url === "/embed/embeddings") {
        json(200, {
          object: "list",
          model: body?.model || "embed-model",
          data: [{ object: "embedding", index: 0, embedding: [0.1, 0.2] }],
          usage: { prompt_tokens: 6, total_tokens: 6 },
        });
        return;
      }
      json(404, { error: { message: "not found" } });
    });
  });
  return new Promise((resolveServer) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      mockPort = typeof address === "object" && address ? address.port : 0;
      resolveServer(server);
    });
  });
}

function baseConfig(port: number): any {
  const base = `http://127.0.0.1:${mockPort}`;
  return {
    app: { closeBehavior: "tray", startAtLogin: false, syncVsCodeModels: false, theme: "system" },
    router: {
      host: "127.0.0.1",
      port,
      apiKey: "parity-key",
      requestTimeoutMs: 30000,
      maxBodyBytes: 1024,
      fallbackStatusCodes: [408, 409, 425, 429, 500, 502, 503, 504],
    },
    vendors: [
      {
        name: "Alpha",
        baseUrl: `${base}/alpha`,
        authentication: "none",
        requestFormat: "chat-completions",
        models: [
          {
            id: "chat-model",
            enabled: true,
            pricing: { mode: "custom", currency: "USD", inputPerMillion: 2, cachedInputPerMillion: 0.5, outputPerMillion: 8 },
          },
          "rate-limit-model",
          { id: "parity-priced-model", enabled: true, pricing: { mode: "openai" } },
        ],
      },
      {
        name: "Convert",
        baseUrl: `${base}/convert`,
        authentication: "none",
        requestFormat: "responses",
        models: ["conv-model", "protocol-error-model", "stream-convert-model"],
      },
      {
        name: "Reverse",
        baseUrl: `${base}/chatup`,
        authentication: "none",
        requestFormat: "chat-completions",
        models: ["reverse-conv"],
      },
      {
        name: "Failing",
        baseUrl: `${base}/fail`,
        authentication: "none",
        requestFormat: "chat-completions",
        models: ["fallback-model", "only-fail-model"],
      },
      {
        name: "Backup",
        baseUrl: `${base}/ok`,
        authentication: "none",
        requestFormat: "chat-completions",
        models: ["fallback-model"],
      },
      {
        name: "Custom",
        baseUrl: `${base}/custom/endpoint`,
        authentication: "none",
        requestFormat: "custom",
        models: ["custom-model"],
      },
      {
        name: "Embed",
        baseUrl: `${base}/embed`,
        authentication: "none",
        requestFormat: "embeddings",
        models: ["embed-model"],
      },
    ],
  };
}

interface RouterProcess {
  name: string;
  child: ChildProcess;
  port: number;
  dataDir: string;
  configPath: string;
  output: string[];
  stdoutLines: string[];
}

async function waitForHealth(port: number, managementToken: string, timeoutMs = 15000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`, {
        headers: { "x-router-management-token": managementToken },
      });
      if (response.ok) {
        return;
      }
    } catch {
      // not listening yet
    }
    await delay(100);
  }
  throw new Error(`Router on port ${port} did not become healthy`);
}

function spawnRouterProcess(
  name: string,
  command: string,
  args: string[],
  port: number,
  dataDir: string,
  configPath: string,
  managementToken: string,
  instanceId: string,
): RouterProcess {
  const env: Record<string, string | undefined> = { ...process.env };
  delete env.HOST;
  delete env.PORT;
  delete env.ROUTER_HOST;
  delete env.ROUTER_PORT;
  delete env.ROUTER_API_KEY;
  delete env.VENDOR_A_BASE_URL;
  delete env.VENDOR_A_API_KEY;
  delete env.VENDOR_B_BASE_URL;
  delete env.VENDOR_B_API_KEY;
  env.ROUTER_CONFIG = configPath;
  env.HEIMDALL_DATA_DIR = dataDir;
  env.HEIMDALL_INSTANCE_ID = instanceId;
  env.HEIMDALL_MANAGEMENT_TOKEN = managementToken;
  env.HEIMDALL_LOG_LEVEL = "warn";
  env.HEIMDALL_PRICING_URL = `http://127.0.0.1:${mockPort}/pricing.json`;
  env.HEIMDALL_MODEL_INFO_URL = `http://127.0.0.1:${mockPort}/model-info.json`;
  env.NO_PROXY = "127.0.0.1,localhost,::1";
  env.no_proxy = "127.0.0.1,localhost,::1";

  const child = spawn(command, args, { cwd: repoRoot, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  const result: RouterProcess = { name, child, port, dataDir, configPath, output: [], stdoutLines: [] };
  let stdoutBuffer = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    const text = chunk.toString("utf8");
    result.output.push(`[stdout] ${text}`);
    stdoutBuffer += text;
    const lines = stdoutBuffer.split(/\r?\n/);
    stdoutBuffer = lines.pop() || "";
    for (const line of lines) {
      if (line.trim()) result.stdoutLines.push(line);
    }
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    result.output.push(`[stderr] ${chunk.toString("utf8")}`);
  });
  return result;
}

async function stopRouter(router: RouterProcess): Promise<void> {
  if (router.child.exitCode !== null) return;
  if (router.name === "rust") {
    try {
      router.child.stdin?.write(`${JSON.stringify({ type: "shutdown" })}\n`);
      await Promise.race([
        new Promise<void>((resolveExit) => router.child.once("exit", () => resolveExit())),
        delay(1500),
      ]);
    } catch {
      // fall through to kill
    }
  }
  if (router.child.exitCode === null) {
    router.child.kill();
    await Promise.race([
      new Promise<void>((resolveExit) => router.child.once("exit", () => resolveExit())),
      delay(1500),
    ]);
  }
}

async function readJson(response: Response): Promise<any> {
  const text = await response.text();
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return text;
  }
}

async function request(port: number, path: string, init: RequestInit = {}): Promise<{
  status: number;
  vendor: string | null;
  contentType: string | null;
  text: string;
  body: any;
}> {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, init);
  const text = await response.text();
  let body: any = text;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    // keep text
  }
  return {
    status: response.status,
    vendor: response.headers.get("x-router-vendor"),
    contentType: response.headers.get("content-type"),
    text,
    body,
  };
}

function normalizeHealth(body: any): any {
  return {
    ...body,
    configRevision: "<ignored>",
    vendors: (body.vendors || []).map((vendor: any) => ({
      ...vendor,
      models: (vendor.models || []).map((model: any) => ({
        ...model,
        circuit: {
          ...model.circuit,
          retryAt: model.circuit?.state === "open" ? "<ignored>" : model.circuit?.retryAt,
        },
      })),
    })),
  };
}

function readLastUsageEvent(dataDir: string): any | null {
  const usageDir = join(dataDir, "usage");
  if (!existsSync(usageDir)) return null;
  // Tests run in the current month; scan all jsonl files for the latest line.
  const files = [
    `${new Date().toISOString().slice(0, 7)}.jsonl`,
  ];
  for (const file of files) {
    const path = join(usageDir, file);
    if (!existsSync(path)) continue;
    const lines = readFileSync(path, "utf8").trim().split(/\r?\n/).filter(Boolean);
    if (lines.length) {
      return JSON.parse(lines[lines.length - 1]);
    }
  }
  return null;
}

async function waitForUsageEvent(dataDir: string, expectedRequestCount: number): Promise<any> {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    if (countUsageLines(dataDir) >= expectedRequestCount) {
      const event = readLastUsageEvent(dataDir);
      if (event) return event;
    }
    await delay(25);
  }
  throw new Error(`Expected ${expectedRequestCount} usage events in ${dataDir}`);
}

function normalizeUsageForCompare(event: any): any {
  const { time: _time, requestId: _requestId, ...rest } = event;
  return rest;
}

function countUsageLines(dataDir: string): number {
  const path = join(dataDir, "usage", `${new Date().toISOString().slice(0, 7)}.jsonl`);
  if (!existsSync(path)) return 0;
  return readFileSync(path, "utf8").trim().split(/\r?\n/).filter(Boolean).length;
}

async function waitForLine(router: RouterProcess, predicate: (line: string) => boolean, timeoutMs = 3000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let index = 0;
  while (Date.now() < deadline) {
    while (index < router.stdoutLines.length) {
      const line = router.stdoutLines[index++];
      if (predicate(line)) return line;
    }
    await delay(20);
  }
  throw new Error(`Timed out waiting for control line from ${router.name}. Output: ${router.output.join("")}`);
}


const mockServer = await startMockUpstream();
const tempRoot = mkdtempSync(join(tmpdir(), "heimdall-router-contract-"));
const rustPort = await freePort();
const rustDataDir = mkdtempSync(join(tempRoot, "rust-"));
const rustConfig = join(rustDataDir, "config.json");
writeFileSync(rustConfig, `${JSON.stringify(baseConfig(rustPort), null, 2)}\n`, "utf8");

const instanceId = "parity-instance";
const managementToken = "parity-management-token";
const rustRouter = spawnRouterProcess("rust", RUST_ROUTER, [], rustPort, rustDataDir, rustConfig, managementToken, instanceId);
const ANONYMIZED_KEYS = new Set(["request_id", "requestId", "elapsedMs", "configRevision", "retryAt", "startedAt"]);
const observed: Record<string, any> = {};
const snapshotMode = process.env.HEIMDALL_ROUTER_SNAPSHOT === "1";
let usageCount = 0;

// Request ids, timing and cache timestamps legitimately differ per run.
function stabilizeKeys(value: any, key = ""): any {
  if (Array.isArray(value)) {
    return value.map((item) => stabilizeKeys(item));
  }
  if (!value || typeof value !== "object") {
    return value;
  }
  const stable = Object.fromEntries(Object.entries(value).map(([childKey, child]) => [childKey, stabilizeKeys(child, childKey)]));
  if (ANONYMIZED_KEYS.has(key)) {
    return "<ignored>";
  }
  return stable;
}

function record(name: string, value: any) {
  observed[name] = stabilizeKeys(JSON.parse(JSON.stringify(value ?? null)));
}

async function chat(model: string, extra: Record<string, unknown> = {}) {
  return request(rustPort, "/v1/chat/completions", {
    method: "POST",
    headers: { authorization: "Bearer parity-key", "content-type": "application/json" },
    body: JSON.stringify({ model, messages: [{ role: "user", content: "hi" }], ...extra }),
  });
}

try {
  await waitForHealth(rustPort, managementToken);
  await waitForLine(rustRouter, (line) => line.includes("\"type\":\"router_ready\""));

  // 1. Auth and metadata endpoints.
  const models = await request(rustPort, "/v1/models");
  record("models", { status: models.status, vendor: models.vendor, body: models.body });
  const unauthorized = await request(rustPort, "/v1/models", { headers: { authorization: "Bearer wrong" } });
  record("models.unauthorized", { status: unauthorized.status, body: unauthorized.body });
  const healthWithKey = await request(rustPort, "/health", { headers: { authorization: "Bearer parity-key" } });
  record("health.withKey", { status: healthWithKey.status, body: normalizeHealth(healthWithKey.body) });
  const healthPair = await request(rustPort, "/health", { headers: { "x-router-management-token": managementToken } });
  assert.equal(healthPair.status, 200, healthPair.text);
  assert.equal(healthPair.body.ok, true);
  assert.equal(healthPair.body.instanceId, instanceId);
  record("health.managementToken", { status: healthPair.status, body: normalizeHealth(healthPair.body) });
  const healthUnauthorized = await request(rustPort, "/health");
  record("health.unauthorized", { status: healthUnauthorized.status, body: healthUnauthorized.body });
  const unknown = await request(rustPort, "/unknown-route");
  record("unknownRoute", { status: unknown.status, body: unknown.body });

  // 2. Non-streaming chat completion + usage/cost recording.
  usageCount = countUsageLines(rustDataDir);
  const chatResponse = await chat("chat-model");
  record("chat", { status: chatResponse.status, vendor: chatResponse.vendor, body: chatResponse.body });
  const chatUsage = await waitForUsageEvent(rustDataDir, usageCount + 1);
  record("chat.usage", normalizeUsageForCompare(chatUsage));

  // 3. Streaming chat completion + SSE usage tracking.
  const streamResponse = await chat("chat-model", { stream: true });
  record("chat.stream", {
    status: streamResponse.status,
    vendor: streamResponse.vendor,
    contentType: streamResponse.contentType,
    events: streamResponse.text
      .split(/\r?\n\r?\n/)
      .map((event) => event.trim())
      .filter(Boolean),
  });
  const streamUsage = await waitForUsageEvent(rustDataDir, usageCount + 2);
  record("chat.stream.usage", normalizeUsageForCompare(streamUsage));
  usageCount += 2;

  // 4. Protocol conversion: chat-completions <-> responses.
  captured.length = 0;
  const conversion = await chat("conv-model", {
    messages: [{ role: "user", content: [{ type: "text", text: "convert me" }] }],
    max_tokens: 64,
  });
  record("convert.chatToResponses", {
    status: conversion.status,
    vendor: conversion.vendor,
    body: conversion.body,
    upstream: JSON.parse(JSON.stringify(captured)),
  });
  assert.equal(captured.length, 1, "one upstream conversion call");
  assert.equal(captured[0].url, "/convert/responses");
  assert.equal(captured[0].body.model, "conv-model");
  assert.equal(captured[0].body.max_output_tokens, 64);

  captured.length = 0;
  const reverse = await request(rustPort, "/v1/responses", {
    method: "POST",
    headers: { authorization: "Bearer parity-key", "content-type": "application/json" },
    body: JSON.stringify({ model: "reverse-conv", input: "hi", instructions: "be nice", max_output_tokens: 32 }),
  });
  record("convert.responsesToChat", {
    status: reverse.status,
    vendor: reverse.vendor,
    body: reverse.body,
    upstream: JSON.parse(JSON.stringify(captured)),
  });
  assert.equal(captured.length, 1);
  assert.equal(captured[0].url, "/chatup/chat/completions");
  assert.deepStrictEqual(captured[0].body.messages, [
    { role: "system", content: "be nice" },
    { role: "user", content: "hi" },
  ]);
  assert.equal(captured[0].body.max_tokens, 32);
  usageCount += 2;
  await waitForUsageEvent(rustDataDir, usageCount);

  // 5. Non-fallback status passthrough and validation errors.
  const rateLimited = await chat("rate-limit-model");
  record("statusPassthrough", { status: rateLimited.status, body: rateLimited.body });
  const missingModel = await chat("");
  record("validation.missingModel", { status: missingModel.status, body: missingModel.body });
  const missingMessages = await request(rustPort, "/v1/chat/completions", {
    method: "POST",
    headers: { authorization: "Bearer parity-key", "content-type": "application/json" },
    body: JSON.stringify({ messages: [] }),
  });
  record("validation.missingMessages", { status: missingMessages.status, body: missingMessages.body });
  const tooLargeBody = JSON.stringify({ model: "chat-model", messages: [{ role: "user", content: "x".repeat(2000) }] });
  const tooLarge = await request(rustPort, "/v1/chat/completions", {
    method: "POST",
    headers: { authorization: "Bearer parity-key", "content-type": "application/json" },
    body: tooLargeBody,
  });
  record("validation.bodyTooLarge", { status: tooLarge.status, body: tooLarge.body });
  assert.equal(tooLarge.status, 413, tooLarge.text);
  const invalidJson = await request(rustPort, "/v1/chat/completions", {
    method: "POST",
    headers: { authorization: "Bearer parity-key", "content-type": "application/json" },
    body: "{not-json",
  });
  record("validation.invalidJson", { status: invalidJson.status, body: invalidJson.body });
  assert.equal(invalidJson.status, 400);

  // 6. Embeddings, custom passthrough, and protocol-conversion failures.
  captured.length = 0;
  const embeddings = await request(rustPort, "/v1/embeddings", {
    method: "POST",
    headers: { authorization: "Bearer parity-key", "content-type": "application/json" },
    body: JSON.stringify({ model: "embed-model", input: "embed me" }),
  });
  record("embeddings", {
    status: embeddings.status,
    vendor: embeddings.vendor,
    body: embeddings.body,
    upstream: JSON.parse(JSON.stringify(captured)),
  });
  assert.equal(captured.length, 1);
  assert.equal(captured[0].url, "/embed/embeddings");
  usageCount += 1;
  await waitForUsageEvent(rustDataDir, usageCount);

  captured.length = 0;
  const custom = await chat("custom-model", { extra_flag: 7 });
  record("customPassthrough", {
    status: custom.status,
    vendor: custom.vendor,
    body: custom.body,
    upstream: JSON.parse(JSON.stringify(captured)),
  });
  assert.equal(captured.length, 1);
  assert.equal(captured[0].url, "/custom/endpoint");
  assert.equal(captured[0].body.extra_flag, 7);
  usageCount += 1;
  await waitForUsageEvent(rustDataDir, usageCount);

  const protocolError = await chat("protocol-error-model", {
    messages: [{ role: "user", content: [{ type: "audio", data: "xx" }] }],
  });
  record("conversion.unsupported", { status: protocolError.status, body: protocolError.body });
  const streamConvert = await chat("stream-convert-model", { stream: true });
  record("conversion.stream", { status: streamConvert.status, body: streamConvert.body });
  const toolMessage = await chat("conv-model", { messages: [{ role: "tool", tool_call_id: "x", content: "tool out" }] });
  record("conversion.tool", { status: toolMessage.status, body: toolMessage.body });
  usageCount += 1;
  await waitForUsageEvent(rustDataDir, usageCount);

  // 7. Refreshed catalog pricing + cache files written by the router.
  const waitForJsonFile = async (path: string): Promise<any> => {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (existsSync(path)) {
        try {
          return JSON.parse(readFileSync(path, "utf8"));
        } catch {
          // still being written
        }
      }
      await delay(50);
    }
    throw new Error(`Timed out waiting for ${path}`);
  };
  const pricingCache = await waitForJsonFile(join(rustDataDir, "pricing-cache.json"));
  record("cache.pricing", { updatedAt: pricingCache.updatedAt, catalogs: Object.keys(pricingCache.catalogs) });
  assert.equal(pricingCache.updatedAt, "2099-01-01T00:00:00.000Z");
  const modelInfoCache = await waitForJsonFile(join(rustDataDir, "model-info-cache.json"));
  record("cache.modelInfo", { updatedAt: modelInfoCache.updatedAt, models: Object.keys(modelInfoCache.models) });
  assert.equal(modelInfoCache.updatedAt, "2099-01-01T00:00:00.000Z");

  const priced = await chat("parity-priced-model");
  record("priced", { status: priced.status, vendor: priced.vendor, body: priced.body });
  usageCount += 1;
  const pricedUsage = await waitForUsageEvent(rustDataDir, usageCount);
  record("priced.usage", normalizeUsageForCompare(pricedUsage));
  assert.equal(pricedUsage.cost.amount, 0.00008, "expected catalog pricing cost");

  // 8. All vendors fail, then circuit breaker failover.
  const allFailedResponses: any[] = [];
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const response = await chat("only-fail-model");
    const requestId = response.body?.error?.request_id;
    assert.equal(typeof requestId, "string");
    assert.ok(response.status === 503 || response.status === 502, `expected 503 or 502, got ${response.status}`);
    allFailedResponses.push({
      status: response.status,
      error: { type: response.body.error.type, message: response.body.error.message },
      failures: response.body.error.failures.map((failure: any) => ({
        vendor: failure.vendor,
        statusCode: failure.statusCode,
        errorType: failure.errorType,
        bodyBytes: failure.bodyBytes,
      })),
    });
  }
  record("allFailed", allFailedResponses);
  const healthAfterCircuit = await request(rustPort, "/health", { headers: { "x-router-management-token": managementToken } });
  record("health.afterCircuitProbe", normalizeHealth(healthAfterCircuit.body));

  const failoverOne = await chat("fallback-model");
  record("failover.one", { status: failoverOne.status, vendor: failoverOne.vendor, body: failoverOne.body });
  const healthAfterOne = await request(rustPort, "/health", { headers: { "x-router-management-token": managementToken } });
  const failoverTwo = await chat("fallback-model");
  record("failover.two", { status: failoverTwo.status, vendor: failoverTwo.vendor, body: failoverTwo.body });
  const healthAfterTwo = await request(rustPort, "/health", { headers: { "x-router-management-token": managementToken } });
  record("health.afterFailover", {
    afterOne: normalizeHealth(healthAfterOne.body),
    afterTwo: normalizeHealth(healthAfterTwo.body),
  });
  const failing = healthAfterTwo.body.vendors.find((vendor: any) => vendor.name === "Failing").models[0];
  assert.equal(failing.circuit.state, "open");

  // 9. Config hot reload (add a model), then restart-required handling.
  const reloaded = baseConfig(rustPort);
  reloaded.vendors[0].models.push({ id: "reloaded-model", enabled: true });
  writeFileSync(rustConfig, `${JSON.stringify(reloaded, null, 2)}\n`, "utf8");
  const waitForModel = async () => {
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      const response = await request(rustPort, "/v1/models", { headers: { authorization: "Bearer parity-key" } });
      if (JSON.stringify(response.body).includes("reloaded-model")) {
        return response;
      }
      await delay(50);
    }
    throw new Error("Model reload did not apply");
  };
  const reloadedModels = await waitForModel();
  record("reload.models", { status: reloadedModels.status, body: reloadedModels.body });

  const nextPort = rustPort + 1000 <= 65535 ? rustPort + 1000 : rustPort - 1000;
  const restartRequired = baseConfig(nextPort);
  restartRequired.vendors[0].models.push({ id: "reloaded-model", enabled: true });
  writeFileSync(rustConfig, `${JSON.stringify(restartRequired, null, 2)}\n`, "utf8");
  const waitForRestartRequired = async () => {
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      const response = await request(rustPort, "/health", { headers: { "x-router-management-token": managementToken } });
      if (response.body?.restartRequired === true) {
        return response;
      }
      await delay(50);
    }
    throw new Error("Restart-required reload did not apply");
  };
  const restartHealth = await waitForRestartRequired();
  record("reload.restartRequired", normalizeHealth(restartHealth.body));
  assert.deepStrictEqual(restartHealth.body.restartFields, ["router.port"]);
  // The router keeps serving on its original port until restarted.
  assert.equal((await request(rustPort, "/v1/models", { headers: { authorization: "Bearer parity-key" } })).status, 200);

  // 10. Control protocol: reload-config response.
  rustRouter.child.stdin?.write(`${JSON.stringify({ type: "reload-config", requestId: "ctrl-1" })}\n`);
  const reloadLine = await waitForLine(rustRouter, (line) => line.includes("\"requestId\":\"ctrl-1\""));
  const reloadMessage = JSON.parse(reloadLine);
  record("control.reload", {
    ok: reloadMessage.ok,
    applied: reloadMessage.applied,
    restartRequired: reloadMessage.restartRequired,
    restartFields: reloadMessage.restartFields,
  });
  assert.equal(reloadMessage.type, "config-reloaded");
  assert.equal(reloadMessage.ok, true);
  assert.equal(reloadMessage.applied, false);

  // 11. Compare against the frozen expectation file.
  if (snapshotMode) {
    mkdirSync(dirname(SNAPSHOT_PATH), { recursive: true });
    writeFileSync(SNAPSHOT_PATH, `${JSON.stringify(observed, null, 2)}\n`, "utf8");
    console.log(`router contract snapshot written to ${SNAPSHOT_PATH}`);
  } else {
    if (!existsSync(SNAPSHOT_PATH)) {
      throw new Error(`Expected-behaviour snapshot missing: ${SNAPSHOT_PATH}. Run with HEIMDALL_ROUTER_SNAPSHOT=1 and review the diff.`);
    }
    const expected = JSON.parse(readFileSync(SNAPSHOT_PATH, "utf8"));
    const keys = new Set([...Object.keys(expected), ...Object.keys(observed)]);
    for (const key of keys) {
      assert.deepStrictEqual(observed[key], expected[key], `router contract mismatch: ${key}`);
    }
    console.log(`router contract tests passed (${keys.size} snapshots)`);
  }
} catch (error) {
  console.error("Router contract test failed.");
  console.error("Rust router output:\n" + rustRouter.output.join(""));
  console.error("Observed:\n" + JSON.stringify(observed, null, 2));
  throw error;
} finally {
  await stopRouter(rustRouter);
  mockServer.close();
  rmSync(tempRoot, { recursive: true, force: true });
}