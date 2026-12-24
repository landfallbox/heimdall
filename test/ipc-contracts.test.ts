import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  ipcContractChannels,
  ipcEventChannels,
  parseIpcEvent,
  parseIpcRequest,
  parseIpcResponse,
} from "../gui/electron/ipc-contracts.ts";

const health = {
  ok: true,
  status: 200,
  url: "http://127.0.0.1:4000/health",
  body: { ok: true },
  text: "{\"ok\":true}",
  processCount: 0,
};

assert.deepEqual(parseIpcRequest("router:start", []), []);
assert.deepEqual(parseIpcRequest("repo:openRepo", []), []);
assert.deepEqual(parseIpcRequest("update:pause", []), []);
assert.equal(
  (parseIpcResponse("update:pause", {
    status: "paused",
    supported: true,
    mock: false,
    currentVersion: "0.27.0",
    availableVersion: "0.28.0",
    releaseName: "Heimdall v0.28.0",
    releaseNotes: "",
    progress: { percent: 42, bytesPerSecond: 0, transferred: 42, total: 100 },
    error: "",
    lastCheckedAt: "",
  }) as any).status,
  "paused",
);
assert.deepEqual(parseIpcRequest("app:setTheme", ["dark"]), ["dark"]);
assert.throws(
  () => parseIpcRequest("app:setTheme", ["bogus"]),
  /Invalid IPC request for app:setTheme: 0/,
);
assert.deepEqual(parseIpcRequest("app:setUiScale", ["125"]), ["125"]);
assert.throws(
  () => parseIpcRequest("app:setUiScale", ["999"]),
  /Invalid IPC request for app:setUiScale: 0/,
);
assert.deepEqual(
  parseIpcResponse("app:getUiScale", { mode: "auto", effectivePercent: 125 }),
  { mode: "auto", effectivePercent: 125 },
);
assert.throws(
  () => parseIpcResponse("app:getUiScale", { mode: "auto", effectivePercent: 133 }),
  /Invalid IPC response for app:getUiScale: effectivePercent/,
);
assert.deepEqual(
  parseIpcRequest("logs:read", [{ limit: 80, cursor: "cm91dGVyLTIwMjYtMDEtMDEubG9n", levels: ["error"], keyword: "REQ-1", startTime: 1, endTime: 2 }]),
  [{ limit: 80, cursor: "cm91dGVyLTIwMjYtMDEtMDEubG9n", levels: ["error"], keyword: "REQ-1", startTime: 1, endTime: 2 }],
);
assert.deepEqual(
  parseIpcRequest("logs:read", [{ cursor: null }]),
  [{ cursor: null }],
);
assert.deepEqual(
  parseIpcRequest("usage:summary", [{ vendor: "vendor-a", model: "gpt-5-mini", range: "30d" }]),
  [{ vendor: "vendor-a", model: "gpt-5-mini", range: "30d" }],
);
assert.throws(
  () => parseIpcRequest("usage:summary", [{ range: "century" }]),
  /Invalid IPC request for usage:summary: 0\.range/,
);
const emptyUsageAgg = {
  startsAt: "2026-12-01T00:00:00.000Z",
  requestCount: 1,
  usageKnownCount: 1,
  usageCoverage: 1,
  pricedRequestCount: 1,
  priceCoverage: 1,
  inputTokens: 100,
  cachedInputTokens: 60,
  outputTokens: 20,
  reasoningTokens: 0,
  totalTokens: 120,
  costs: [{ currency: "CNY", amount: 0.1 }],
  cacheSavings: [{ currency: "CNY", amount: 0.05 }],
};
const parsedUsageResponse = parseIpcResponse("usage:summary", {
  generatedAt: "2026-12-19T00:00:00.000Z",
  timeZone: "Asia/Shanghai",
  ignoredLines: 0,
  range: "day",
  granularity: "hour",
  filters: { vendor: "", model: "", vendors: ["v1"], models: ["m1"] },
  periods: { day: emptyUsageAgg, week: emptyUsageAgg, month: emptyUsageAgg },
  selected: emptyUsageAgg,
  daily: [{ date: "2026-12-19", ...emptyUsageAgg, models: [] }],
  series: [{ date: "2026-12-19 00:00", ...emptyUsageAgg, models: [] }],
  vendors: [{ name: "v1", ...emptyUsageAgg }],
  models: [{ name: "m1", ...emptyUsageAgg }],
  unpricedModels: [{ name: "gpt-6.2-sol", requestCount: 3, cachedInputTokens: 90 }],
}) as any;
assert.deepEqual(parsedUsageResponse.periods.day.cacheSavings, [{ currency: "CNY", amount: 0.05 }]);
assert.deepEqual(parsedUsageResponse.selected.cacheSavings, [{ currency: "CNY", amount: 0.05 }]);
assert.deepEqual(parsedUsageResponse.series[0].cacheSavings, [{ currency: "CNY", amount: 0.05 }]);
assert.deepEqual(parsedUsageResponse.vendors[0].cacheSavings, [{ currency: "CNY", amount: 0.05 }]);
assert.deepEqual(parsedUsageResponse.models[0].cacheSavings, [{ currency: "CNY", amount: 0.05 }]);
assert.equal(parsedUsageResponse.range, "day");
assert.equal(parsedUsageResponse.granularity, "hour");
assert.deepEqual(parsedUsageResponse.unpricedModels, [{ name: "gpt-6.2-sol", requestCount: 3, cachedInputTokens: 90 }]);
assert.equal((parseIpcResponse("router:start", { started: true, via: "process", pid: 1234, health }) as any).health.ok, true);
assert.deepEqual(parseIpcResponse("repo:openRepo", { ok: true }), { ok: true });

assert.throws(
  () => parseIpcRequest("logs:read", [{ limit: "80" }]),
  /Invalid IPC request for logs:read: 0\.limit/,
);
assert.throws(
  () => parseIpcRequest("usage:summary", [{ vendor: 42 }]),
  /Invalid IPC request for usage:summary: 0\.vendor/,
);
assert.throws(
  () => parseIpcResponse("router:start", { started: true, health: { ...health, processCount: "0" } }),
  /Invalid IPC response for router:start: health\.processCount/,
);
assert.throws(
  () => parseIpcRequest("unknown:channel", []),
  /Missing IPC request contract for unknown:channel/,
);

assert.deepEqual(
  parseIpcRequest("notifications:dismiss", [{ id: "notice-1" }]),
  [{ id: "notice-1" }],
);
assert.throws(
  () => parseIpcRequest("notifications:snooze", [{ id: "" }]),
  /Invalid IPC request for notifications:snooze: 0\.id/,
);
assert.deepEqual(
  parseIpcResponse("notifications:getActive", {
    notifications: [{
      id: "notice-1",
      title: "Notice",
      body: "Body",
      severity: "info",
      dismissible: true,
    }],
    totalCount: 1,
  }),
  {
    notifications: [{
      id: "notice-1",
      title: "Notice",
      body: "Body",
      severity: "info",
      dismissible: true,
    }],
    totalCount: 1,
  },
);

assert.deepEqual(
  parseIpcEvent("logs:appended", { lines: ["{\"a\":1}", "{\"b\":2}"], ts: 1700000000000 }),
  { lines: ["{\"a\":1}", "{\"b\":2}"], ts: 1700000000000 },
);
assert.deepEqual(
  parseIpcEvent("notifications:updated", { notifications: [], totalCount: 0 }),
  { notifications: [], totalCount: 0 },
);
assert.deepEqual(
  parseIpcEvent("app:uiScaleChanged", { mode: "auto", effectivePercent: 110 }),
  { mode: "auto", effectivePercent: 110 },
);
assert.throws(
  () => parseIpcEvent("logs:appended", { lines: "not-an-array", ts: 1 }),
  /Invalid IPC event for logs:appended: lines/,
);
assert.throws(
  () => parseIpcEvent("unknown:event", {}),
  /Missing IPC event contract for unknown:event/,
);

const mainSource = readFileSync(new URL("../gui/electron/main.ts", import.meta.url), "utf8");
const registeredChannels = [...mainSource.matchAll(/registerIpcHandler\("([^"]+)"/g)].map((match) => match[1]).sort();
assert.deepEqual([...ipcContractChannels].sort(), registeredChannels);
const sentChannels = [...mainSource.matchAll(/webContents\.send\("([^"]+)"/g)].map((match) => match[1]);
for (const channel of ipcEventChannels) {
  assert.ok(sentChannels.includes(channel), `main.ts never sends event ${channel}`);
}

console.log("IPC contract tests passed");