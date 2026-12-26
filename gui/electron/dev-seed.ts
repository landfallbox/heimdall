import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DEFAULT_CONFIG, normalizeConfig } from "../../src/shared/config.ts";
import { INBOX_FILE_NAME, type InboxSessionItem } from "../../src/shared/inbox.ts";
import { LOGS_DIRECTORY, logFileName } from "../../src/shared/logger.ts";
import { normalizeUsageEvent } from "../../src/shared/usage.ts";
import { DEV_DEFAULT_PORT } from "./runtime-profile.ts";

export interface SeedDevDataOptions {
  configPath?: string;
  defaultPort?: number;
  /** When true, overwrite existing seed target files. Defaults to false (seed only if missing). */
  force?: boolean;
  /** Reference clock used to generate recent usage/log/inbox timestamps. */
  now?: Date;
}

export interface SeedDevDataResult {
  seeded: string[];
  skipped: string[];
}

interface DemoModelSpec {
  vendor: string;
  model: string;
  currency: "CNY" | "USD";
  inputPerM: number;
  cachedInputPerM: number;
  outputPerM: number;
  baseInput: number;
  baseOutput: number;
  cachedRatio: number;
  reasoningRatio?: number;
}

const DEMO_MODELS: DemoModelSpec[] = [
  {
    vendor: "Demo DeepSeek",
    model: "deepseek-chat",
    currency: "CNY",
    inputPerM: 2,
    cachedInputPerM: 0.5,
    outputPerM: 8,
    baseInput: 14500,
    baseOutput: 2400,
    cachedRatio: 0.55,
  },
  {
    vendor: "Demo DeepSeek",
    model: "deepseek-reasoner",
    currency: "CNY",
    inputPerM: 4,
    cachedInputPerM: 1,
    outputPerM: 16,
    baseInput: 9800,
    baseOutput: 3600,
    cachedRatio: 0.35,
    reasoningRatio: 0.45,
  },
  {
    vendor: "Demo OpenAI",
    model: "gpt-5-mini",
    currency: "USD",
    inputPerM: 0.25,
    cachedInputPerM: 0.025,
    outputPerM: 2,
    baseInput: 18200,
    baseOutput: 1950,
    cachedRatio: 0.42,
  },
  {
    vendor: "Demo Qwen",
    model: "qwen-plus",
    currency: "CNY",
    inputPerM: 0.8,
    cachedInputPerM: 0.16,
    outputPerM: 2,
    baseInput: 11200,
    baseOutput: 1700,
    cachedRatio: 0.3,
  },
];

function buildDemoConfig(defaultPort: number) {
  return normalizeConfig({
    ...DEFAULT_CONFIG,
    app: {
      ...DEFAULT_CONFIG.app,
      syncVsCodeModels: false,
      startAtLogin: false,
    },
    router: {
      ...DEFAULT_CONFIG.router,
      port: defaultPort,
      apiKey: `lmr_dev_${randomBytes(16).toString("base64url")}`,
    },
    vendors: [
      {
        name: "Demo DeepSeek",
        baseUrl: "http://127.0.0.1:1/v1",
        models: [
          {
            id: "deepseek-chat",
            enabled: true,
            pricing: { mode: "deepseek" },
            vscode: { name: "DeepSeek Chat (Demo)", toolCalling: true, contextWindow: 64000, maxOutputTokens: 8192 },
          },
          {
            id: "deepseek-reasoner",
            enabled: true,
            pricing: { mode: "deepseek" },
            enableThinking: true,
            vscode: { name: "DeepSeek Reasoner (Demo)", toolCalling: true, thinking: true, contextWindow: 64000, maxOutputTokens: 8192 },
          },
        ],
        authentication: "api-key",
        apiKey: "sk-dev-demo-placeholder",
        apiKeyHeader: "authorization",
        requestFormat: "chat-completions",
        enabled: true,
      },
      {
        name: "Demo OpenAI",
        baseUrl: "http://127.0.0.1:1/v1",
        models: [
          {
            id: "gpt-5-mini",
            enabled: true,
            pricing: { mode: "openai" },
            vscode: { name: "GPT-5 Mini (Demo)", toolCalling: true, vision: true, contextWindow: 128000, maxOutputTokens: 16384 },
          },
        ],
        authentication: "api-key",
        apiKey: "sk-dev-demo-placeholder",
        apiKeyHeader: "authorization",
        requestFormat: "chat-completions",
        enabled: true,
      },
      {
        name: "Demo Qwen",
        baseUrl: "http://127.0.0.1:1/v1",
        models: [
          {
            id: "qwen-plus",
            enabled: true,
            pricing: { mode: "custom", input: 0.8, cachedInput: 0.16, output: 2, currency: "CNY" },
            vscode: { name: "Qwen Plus (Demo)", toolCalling: true, contextWindow: 131072, maxOutputTokens: 8192 },
          },
        ],
        authentication: "api-key",
        apiKey: "sk-dev-demo-placeholder",
        apiKeyHeader: "authorization",
        requestFormat: "chat-completions",
        enabled: false,
      },
    ],
  });
}

function buildUsageFiles(now: Date): Map<string, string[]> {
  const files = new Map<string, string[]>();
  for (let dayOffset = 29; dayOffset >= 0; dayOffset -= 1) {
    const dayDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() - dayOffset);
    const wave = 0.7 + ((dayOffset * 17) % 9) * 0.12;
    const isToday = dayOffset === 0;

    DEMO_MODELS.forEach((spec, modelIdx) => {
      const requestsPerDay = (dayOffset + modelIdx) % 3 === 0 ? 3 : 2;
      for (let reqIdx = 0; reqIdx < requestsPerDay; reqIdx += 1) {
        const rawHour = 9 + ((modelIdx * 3 + reqIdx * 4) % 12);
        const rawMinute = (dayOffset * 7 + modelIdx * 13 + reqIdx * 19) % 60;
        const eventTime = new Date(dayDate.getFullYear(), dayDate.getMonth(), dayDate.getDate(), rawHour, rawMinute, 12);
        if (isToday && eventTime.getTime() > now.getTime()) {
          eventTime.setTime(Math.max(dayDate.getTime(), now.getTime() - (modelIdx * 12 + reqIdx * 7 + 5) * 60_000));
        }

        const scale = wave * (0.85 + reqIdx * 0.22);
        const inputTokens = Math.round(spec.baseInput * scale);
        const cachedInputTokens = Math.round(inputTokens * spec.cachedRatio);
        const uncachedInputTokens = Math.max(0, inputTokens - cachedInputTokens);
        const outputTokens = Math.round(spec.baseOutput * scale);
        const reasoningTokens = spec.reasoningRatio ? Math.round(outputTokens * spec.reasoningRatio) : 0;
        const totalTokens = inputTokens + outputTokens;

        const amount = Number((
          (uncachedInputTokens * spec.inputPerM
            + cachedInputTokens * spec.cachedInputPerM
            + outputTokens * spec.outputPerM) / 1_000_000
        ).toFixed(6));

        const normalized = normalizeUsageEvent({
          time: eventTime,
          requestId: `dev-${dayOffset}-${modelIdx}-${reqIdx}`,
          vendor: spec.vendor,
          model: spec.model,
          format: "chat-completions",
          stream: reqIdx % 2 === 0,
          usage: {
            inputTokens,
            cachedInputTokens,
            outputTokens,
            reasoningTokens,
            totalTokens,
          },
          cost: {
            amount,
            currency: spec.currency,
            pricing: {
              mode: "custom",
              input: spec.inputPerM,
              cachedInput: spec.cachedInputPerM,
              output: spec.outputPerM,
              currency: spec.currency,
            },
          },
        });

        const monthKey = `${normalized.time.slice(0, 7)}.jsonl`;
        const bucket = files.get(monthKey) ?? [];
        bucket.push(JSON.stringify(normalized));
        files.set(monthKey, bucket);
      }
    });
  }
  return files;
}

function buildLogLines(now: Date, defaultPort: number): { today: string[]; yesterday: string[] } {
  const makeEntry = (offsetMinutes: number, level: string, event: string, data: Record<string, unknown> = {}) => (
    JSON.stringify({
      time: new Date(now.getTime() - offsetMinutes * 60_000).toISOString(),
      level,
      event,
      ...data,
    })
  );

  const yesterday = [
    makeEntry(24 * 60 + 180, "info", "router_started", { host: "127.0.0.1", port: defaultPort, devSeed: true }),
    makeEntry(24 * 60 + 165, "info", "request_completed", { requestId: "dev-y-1", vendor: "Demo DeepSeek", model: "deepseek-chat", status: 200, latencyMs: 642 }),
    makeEntry(24 * 60 + 120, "warn", "request_fallback", { requestId: "dev-y-2", fromVendor: "Demo DeepSeek", toVendor: "Demo OpenAI", model: "gpt-5-mini", status: 429 }),
    makeEntry(24 * 60 + 118, "info", "request_completed", { requestId: "dev-y-2", vendor: "Demo OpenAI", model: "gpt-5-mini", status: 200, latencyMs: 814 }),
  ];

  const today = [
    makeEntry(140, "info", "router_started", { host: "127.0.0.1", port: defaultPort, devSeed: true }),
    makeEntry(132, "info", "pricing_cache_refreshed", { source: "dev-seed", vendors: 3 }),
    makeEntry(95, "info", "request_completed", { requestId: "dev-t-1", vendor: "Demo DeepSeek", model: "deepseek-chat", status: 200, latencyMs: 528, stream: true }),
    makeEntry(74, "debug", "upstream_selected", { requestId: "dev-t-2", vendor: "Demo DeepSeek", model: "deepseek-reasoner" }),
    makeEntry(72, "error", "vendor_error", { requestId: "dev-t-2", vendor: "Demo DeepSeek", model: "deepseek-reasoner", status: 503, errorMessage: "Simulated upstream timeout (dev seed)" }),
    makeEntry(71, "warn", "request_fallback", { requestId: "dev-t-2", fromVendor: "Demo DeepSeek", toVendor: "Demo OpenAI", model: "gpt-5-mini", reason: "status_503" }),
    makeEntry(70, "info", "request_completed", { requestId: "dev-t-2", vendor: "Demo OpenAI", model: "gpt-5-mini", status: 200, latencyMs: 790, stream: true }),
    makeEntry(18, "info", "request_completed", { requestId: "dev-t-3", vendor: "Demo DeepSeek", model: "deepseek-chat", status: 200, latencyMs: 412, stream: true }),
  ];

  return { today, yesterday };
}

function buildInboxItems(now: Date): InboxSessionItem[] {
  const ts = now.getTime();
  return [
    {
      id: "dev-seed-copilot-1",
      source: "copilot",
      sessionId: "demo-session-copilot",
      cwd: "D:/workspace/heimdall",
      project: "heimdall",
      branch: "main",
      summary: "已完成用量页缓存命中率图表重构，等待你检查效果",
      transcriptPath: null,
      turnCount: 6,
      createdAt: ts - 12 * 60_000,
      updatedAt: ts - 5 * 60_000,
    },
    {
      id: "dev-seed-antigravity-1",
      source: "antigravity",
      sessionId: "demo-session-antigravity",
      cwd: "D:/workspace/heimdall",
      project: "heimdall",
      branch: "issue_145_issue_gui",
      summary: "整理完开发版与正式版隔离方案，请确认默认行为",
      transcriptPath: null,
      turnCount: 3,
      createdAt: ts - 38 * 60_000,
      updatedAt: ts - 22 * 60_000,
    },
    {
      id: "dev-seed-codex-1",
      source: "codex",
      sessionId: "demo-session-codex",
      cwd: "D:/workspace/docs-site",
      project: "docs-site",
      branch: "feat/quickstart",
      summary: "更新了开发快速开始文档并通过链接检查",
      transcriptPath: null,
      turnCount: 2,
      createdAt: ts - 95 * 60_000,
      updatedAt: ts - 90 * 60_000,
    },
  ];
}

function writeIfAllowed(filePath: string, content: string, force: boolean, result: SeedDevDataResult): void {
  if (!force && existsSync(filePath)) {
    result.skipped.push(filePath);
    return;
  }
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf8");
  result.seeded.push(filePath);
}

/**
 * Seeds realistic demo config, usage history, structured logs, and inbox items
 * into the isolated dev data directory. Never overwrites existing files unless
 * `force: true` is passed.
 */
export function seedDevData(dataDir: string, options: SeedDevDataOptions = {}): SeedDevDataResult {
  const force = options.force === true;
  const now = options.now ?? new Date();
  const defaultPort = options.defaultPort ?? DEV_DEFAULT_PORT;
  const configPath = options.configPath ?? join(dataDir, "config.json");
  const result: SeedDevDataResult = { seeded: [], skipped: [] };

  mkdirSync(dataDir, { recursive: true });

  // 1. Config
  const demoConfig = buildDemoConfig(defaultPort);
  writeIfAllowed(configPath, `${JSON.stringify(demoConfig, null, 2)}\n`, force, result);

  // 2. Usage history (30 days, spanning month boundary when applicable)
  const usageFiles = buildUsageFiles(now);
  for (const [fileName, lines] of usageFiles.entries()) {
    writeIfAllowed(join(dataDir, "usage", fileName), `${lines.join("\n")}\n`, force, result);
  }

  // 3. Structured logs (today + yesterday)
  const logs = buildLogLines(now, defaultPort);
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  writeIfAllowed(join(dataDir, LOGS_DIRECTORY, logFileName(yesterday)), `${logs.yesterday.join("\n")}\n`, force, result);
  writeIfAllowed(join(dataDir, LOGS_DIRECTORY, logFileName(now)), `${logs.today.join("\n")}\n`, force, result);

  // 4. Agent Inbox sessions
  const inboxContent = `${JSON.stringify({ items: buildInboxItems(now) }, null, 2)}\n`;
  writeIfAllowed(join(dataDir, INBOX_FILE_NAME), inboxContent, force, result);

  return result;
}
