import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { fetchGistFile, loadBaselineFromGist, updateGistFile } from "../scripts/gist-client.mjs";

const execFileAsync = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tempDir = mkdtempSync(joinPath(tmpdir(), "heimdall-gist-sync-"));
// Local mock Gist servers must stay reachable even when the host has a system proxy.
const savedNoProxyEnv = process.env.NO_PROXY;
process.env.NO_PROXY = "127.0.0.1,localhost";

async function runNodeScript(args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(process.execPath, args, {
    cwd: root,
    encoding: "utf8",
  });
  return stdout;
}

function joinPath(...parts: string[]) {
  return path.join(...parts);
}

function readRequestBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk as Buffer));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

async function createMockGistServer(initialFiles: Record<string, { content: string; truncated?: boolean }> = {}) {
  const files: Record<string, { content: string; truncated?: boolean }> = { ...initialFiles };
  const patchRequests: Array<{ gistId: string; auth: string; files: Record<string, { content: string }> }> = [];
  let serverUrl = "";

  const server = http.createServer(async (req, res) => {
    const url = req.url || "/";
    if (req.method === "GET" && url.startsWith("/raw/")) {
      const name = decodeURIComponent(url.slice("/raw/".length));
      if (!files[name]) {
        res.writeHead(404);
        res.end("not found");
        return;
      }
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      res.end(files[name].content);
      return;
    }

    const match = /^\/gists\/([^/]+)$/.exec(url);
    if (!match) {
      res.writeHead(404);
      res.end("unknown route");
      return;
    }
    const gistId = decodeURIComponent(match[1]);

    if (req.method === "GET") {
      const serializedFiles: Record<string, unknown> = {};
      for (const [name, entry] of Object.entries(files)) {
        serializedFiles[name] = entry.truncated
          ? {
              filename: name,
              truncated: true,
              content: entry.content.slice(0, 5),
              raw_url: `${serverUrl}/raw/${encodeURIComponent(name)}`,
            }
          : {
              filename: name,
              truncated: false,
              content: entry.content,
            };
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        id: gistId,
        html_url: `https://gist.github.com/test/${gistId}`,
        updated_at: "2026-12-13T12:00:00Z",
        files: serializedFiles,
      }));
      return;
    }

    if (req.method === "PATCH") {
      const auth = String(req.headers.authorization || "");
      if (auth !== "Bearer test-gist-token") {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ message: "Bad credentials" }));
        return;
      }
      const body = JSON.parse(await readRequestBody(req)) as { files?: Record<string, { content: string }> };
      const incomingFiles = body.files || {};
      patchRequests.push({ gistId, auth, files: incomingFiles });
      for (const [name, entry] of Object.entries(incomingFiles)) {
        files[name] = { content: entry.content };
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        id: gistId,
        html_url: `https://gist.github.com/test/${gistId}`,
        updated_at: "2026-12-13T12:01:00Z",
      }));
      return;
    }

    res.writeHead(405);
    res.end();
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as import("net").AddressInfo).port;
  serverUrl = `http://127.0.0.1:${port}`;
  return { server, serverUrl, files, patchRequests };
}

try {
  // --- gist-client.mjs unit checks ---
  const mock = await createMockGistServer({
    "truncated.json": { content: JSON.stringify({ hello: "world-full" }), truncated: true },
  });
  try {
    const truncated = await fetchGistFile({
      gistId: "gist-123",
      filename: "truncated.json",
      apiBaseUrl: mock.serverUrl,
    });
    assert.equal(truncated, JSON.stringify({ hello: "world-full" }));

    const missing = await fetchGistFile({
      gistId: "gist-123",
      filename: "does-not-exist.json",
      apiBaseUrl: mock.serverUrl,
    });
    assert.equal(missing, null);

    await assert.rejects(
      () => updateGistFile({
        gistId: "REPLACE_WITH_PRICING_GIST_ID",
        filename: "pricing.json",
        content: "{}",
        token: "test-gist-token",
        apiBaseUrl: mock.serverUrl,
      }),
      /not configured/,
    );

    await assert.rejects(
      () => updateGistFile({
        gistId: "gist-123",
        filename: "pricing.json",
        content: "{}",
        token: "",
        apiBaseUrl: mock.serverUrl,
      }),
      /GIST_TOKEN is required/,
    );

    const updated = await updateGistFile({
      gistId: "gist-123",
      filename: "custom.json",
      content: "{\"ok\":true}\n",
      token: "test-gist-token",
      apiBaseUrl: mock.serverUrl,
    });
    assert.equal(updated.id, "gist-123");
    assert.equal(mock.files["custom.json"].content, "{\"ok\":true}\n");
  } finally {
    mock.server.close();
  }

  // --- refresh-pricing.mjs --publish-gist (green auto-publish + held on red/yellow) ---
  const baselinePricing = JSON.parse(readFileSync(path.join(root, "data", "pricing.json"), "utf8"));
  // Modify qwen3.8-max within 50% in the Gist baseline so fixture refresh detects 1 safe modification (green risk).
  const greenBaseline = JSON.parse(JSON.stringify(baselinePricing));
  greenBaseline.catalogs.qwen.models["qwen3.8-max"].inputPerMillion = 10;

  const pricingMock = await createMockGistServer({
    "pricing.json": { content: JSON.stringify(greenBaseline, null, 2) + "\n" },
  });
  try {
    const alertGreen = path.join(tempDir, "pricing-green-alert.json");
    const outGreen = await runNodeScript([
      path.join("scripts", "pricing-refresh", "refresh-pricing.mjs"),
      "--only", "qwen",
      "--from-file", path.join("test", "fixtures", "pricing", "qwen-pricing.html"),
      "--gist-id", "pricing-gist-1",
      "--gist-api-base", pricingMock.serverUrl,
      "--gist-token", "test-gist-token",
      "--publish-gist",
      "--alert-file", alertGreen,
    ]);
    assert.match(outGreen, /published pricing\.json to Gist pricing-gist-1/);
    assert.equal(pricingMock.patchRequests.length, 1);
    const alertJson = JSON.parse(readFileSync(alertGreen, "utf8"));
    assert.equal(alertJson.publishMode, "gist");
    assert.equal(alertJson.publishedToGist, true);
    assert.equal(alertJson.heldForReview, false);

    // Next, force a >50% price delta anomaly on Gist baseline -> held for review unless --force-publish.
    const heldBaseline = JSON.parse(JSON.stringify(baselinePricing));
    heldBaseline.catalogs.qwen.models["qwen3.8-max"].inputPerMillion = 999;
    pricingMock.files["pricing.json"] = { content: JSON.stringify(heldBaseline, null, 2) + "\n" };

    const proposalPath = path.join(tempDir, "pricing-proposal.json");
    const alertHeld = path.join(tempDir, "pricing-held-alert.json");
    const outHeld = await runNodeScript([
      path.join("scripts", "pricing-refresh", "refresh-pricing.mjs"),
      "--only", "qwen",
      "--from-file", path.join("test", "fixtures", "pricing", "qwen-pricing.html"),
      "--gist-id", "pricing-gist-1",
      "--gist-api-base", pricingMock.serverUrl,
      "--gist-token", "test-gist-token",
      "--publish-gist",
      "--proposal-file", proposalPath,
      "--alert-file", alertHeld,
    ]);
    assert.match(outHeld, /Gist publish held for manual review/);
    assert.equal(pricingMock.patchRequests.length, 1, "held run must not PATCH Gist");
    assert.equal(existsSync(proposalPath), true, "held run should write proposal file");
    const heldAlertJson = JSON.parse(readFileSync(alertHeld, "utf8"));
    assert.equal(heldAlertJson.heldForReview, true);
    assert.equal(heldAlertJson.publishedToGist, false);
  } finally {
    pricingMock.server.close();
  }

  // --- refresh-model-info.mjs --publish-gist (green vs held + --force-publish) ---
  const modelBaseline = JSON.parse(readFileSync(path.join(root, "test", "fixtures", "model-info", "baseline-data.json"), "utf8"));
  const modelMock = await createMockGistServer({
    "model-info.json": { content: JSON.stringify(modelBaseline, null, 2) + "\n" },
  });
  try {
    // Baseline fixture adds 22 models (>3 added triggers yellow Gatekeeper risk) -> held without --force-publish.
    const modelProposal = path.join(tempDir, "model-proposal.json");
    const modelAlert = path.join(tempDir, "model-alert.json");
    const heldOut = await runNodeScript([
      path.join("scripts", "model-info-refresh", "refresh-model-info.mjs"),
      "--from-file", path.join("test", "fixtures", "model-info"),
      "--gist-id", "model-gist-1",
      "--gist-api-base", modelMock.serverUrl,
      "--gist-token", "test-gist-token",
      "--publish-gist",
      "--proposal-file", modelProposal,
      "--alert-file", modelAlert,
    ]);
    assert.match(heldOut, /Gist publish held for manual review/);
    assert.equal(modelMock.patchRequests.length, 0);
    assert.equal(existsSync(modelProposal), true);

    // With --force-publish, it publishes to Gist directly.
    const forcedOut = await runNodeScript([
      path.join("scripts", "model-info-refresh", "refresh-model-info.mjs"),
      "--from-file", path.join("test", "fixtures", "model-info"),
      "--gist-id", "model-gist-1",
      "--gist-api-base", modelMock.serverUrl,
      "--gist-token", "test-gist-token",
      "--publish-gist",
      "--force-publish",
    ]);
    assert.match(forcedOut, /published model-info\.json to Gist model-gist-1 .*\[forced\]/);
    assert.equal(modelMock.patchRequests.length, 1);
    const publishedContent = JSON.parse(modelMock.files["model-info.json"].content);
    assert.ok(publishedContent.models["gpt-5.6-sol"]);
  } finally {
    modelMock.server.close();
  }

  // --- loadBaselineFromGist: remote hit + safe fallbacks ---
  const localSample = { schemaVersion: 1, models: { local: true } };
  const fromGist = await loadBaselineFromGist({
    localData: localSample,
    gistId: "gist-ok",
    filename: "model-info.json",
    fetcher: async () => JSON.stringify({ schemaVersion: 1, models: { remote: true } }),
    validate: (d: any) => {
      if (!d?.models) throw new Error("invalid schema");
      return d;
    },
  });
  assert.equal(fromGist.source, "gist");
  assert.deepEqual(fromGist.data, { schemaVersion: 1, models: { remote: true } });

  const placeholderFallback = await loadBaselineFromGist({
    localData: localSample,
    gistId: "REPLACE_WITH_MODEL_INFO_GIST_ID",
    filename: "model-info.json",
  });
  assert.equal(placeholderFallback.source, "local");
  assert.equal(placeholderFallback.data, localSample);

  const missingFallback = await loadBaselineFromGist({
    localData: localSample,
    gistId: "gist-missing",
    filename: "model-info.json",
    fetcher: async () => null,
  });
  assert.equal(missingFallback.source, "local");
  assert.equal(missingFallback.data, localSample);

  const invalidFallback = await loadBaselineFromGist({
    localData: localSample,
    gistId: "gist-bad",
    filename: "model-info.json",
    fetcher: async () => JSON.stringify({ broken: true }),
    validate: (d: any) => {
      if (!d?.models) throw new Error("invalid schema");
      return d;
    },
  });
  assert.equal(invalidFallback.source, "local");
  assert.equal(invalidFallback.data, localSample);
  assert.match(invalidFallback.reason, /invalid schema/);

  // --- notify-alerts: green auto-released run with <=3 suspicious writes summary only ---
  const { writeFileSync } = await import("node:fs");
  const greenAlertFile = path.join(tempDir, "green-auto-release-alert.json");
  const summaryFile = path.join(tempDir, "step-summary.md");
  writeFileSync(
    greenAlertFile,
    JSON.stringify({
      vendorsRequested: ["openai", "anthropic", "deepseek", "google", "kimi", "glm", "mimo", "minimax", "qwen"],
      isSafeForAutoMerge: true,
      heldForReview: false,
      riskLevel: "green",
      fetchErrors: [],
      warnings: [],
      priceDeltaAnomalies: [],
      arbitration: {
        batch: [
          { vendor: "openai", decision: "suspicious", modelIds: ["gpt-6.2-cyber", "gpt-live-1.2"], reason: "not in excerpt" },
        ],
        deltas: [],
      },
    }),
  );
  // Empty PATH guarantees `gh` is unavailable and cannot hit GitHub during the test.
  const { stdout: notifyOut } = await execFileAsync(
    process.execPath,
    [path.join("scripts", "pricing-refresh", "notify-alerts.mjs"), "--alert-file", greenAlertFile],
    {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, GITHUB_STEP_SUMMARY: summaryFile, PATH: "" },
    },
  );
  assert.match(notifyOut, /no alerts to send/);
  const summaryText = readFileSync(summaryFile, "utf8");
  assert.match(summaryText, /Green Auto-Release Notes/);
  assert.match(summaryText, /gpt-6\.2-cyber/);
} finally {
  rmSync(tempDir, { recursive: true, force: true });
  if (savedNoProxyEnv === undefined) delete process.env.NO_PROXY;
  else process.env.NO_PROXY = savedNoProxyEnv;
}

console.log("gist-sync tests passed");
