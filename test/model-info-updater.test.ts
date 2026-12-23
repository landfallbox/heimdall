import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getModelInfo } from "../src/shared/model-info.ts";
import type { RemoteModelInfoData } from "../src/shared/model-info.ts";
import { closeProxyAgent } from "../src/shared/proxy.ts";
import {
  MODEL_INFO_CACHE_FILENAME,
  MODEL_INFO_REMOTE_URL,
  fetchRemoteModelInfo,
  loadModelInfoCache,
  parseRemoteModelInfo,
  resolveModelInfoRemoteUrl,
  saveModelInfoCache,
} from "../src/shared/model-info-updater.ts";

const tempDir = mkdtempSync(join(tmpdir(), "heimdall-model-info-test-"));
// Local mock servers must stay reachable even when the host has a system proxy.
const savedNoProxyEnv = process.env.NO_PROXY;
process.env.NO_PROXY = "127.0.0.1,localhost";

// Far-future dates keep the newer/stale ordering stable no matter what date a
// real refresh stamps into the bundled catalog.
const CACHE_DATE = "2999-11-01";
const NEWER_DATE = "2999-12-01";
const STALE_DATE = "2999-10-01";
const REFRESH_DATE = "2999-12-02";

function remoteData(updatedAt: string): RemoteModelInfoData {
  return {
    schemaVersion: 1,
    updatedAt,
    models: {
      "gpt-4o": { displayName: "GPT-4o (remote)" },
      "remote-only-model": { contextWindow: 256000, maxOutputTokens: 32000 },
    },
  };
}

async function createMockModelInfoServer(payload: unknown, { status = 200, hang = false } = {}) {
  const server = http.createServer((_req, res) => {
    if (hang) {
      return;
    }
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(payload));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as import("net").AddressInfo;
  return { server, url: `http://127.0.0.1:${address.port}/model-info.json` };
}

async function waitFor(predicate: () => boolean, message: string, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(message);
}

try {
  // --- parseRemoteModelInfo validation ---
  assert.equal(parseRemoteModelInfo(remoteData(CACHE_DATE)).updatedAt, CACHE_DATE);
  assert.throws(() => parseRemoteModelInfo({ ...remoteData(CACHE_DATE), schemaVersion: 2 }), /Invalid remote model info data/);
  assert.throws(() => parseRemoteModelInfo({ schemaVersion: 1, updatedAt: "x", models: { bad: { contextWindow: 0 } } }), /Invalid remote model info data/);
  assert.throws(() => parseRemoteModelInfo({ schemaVersion: 1, updatedAt: "x", models: { bad: { surprise: true } } }), /Invalid remote model info data/);
  assert.throws(() => parseRemoteModelInfo({ schemaVersion: 1, updatedAt: "x", models: "not-an-object" }), /Invalid remote model info data/);

  // --- cache roundtrip ---
  const cacheDir = join(tempDir, "cache");
  assert.equal(loadModelInfoCache(cacheDir), null);
  saveModelInfoCache(cacheDir, remoteData(CACHE_DATE));
  assert.deepEqual(loadModelInfoCache(cacheDir), remoteData(CACHE_DATE));
  writeFileSync(join(cacheDir, MODEL_INFO_CACHE_FILENAME), "{not json", "utf8");
  assert.equal(loadModelInfoCache(cacheDir), null);
  saveModelInfoCache(cacheDir, remoteData(CACHE_DATE));


  // --- fetchRemoteModelInfo against a mock server ---
  const { server: newerServer, url: newerUrl } = await createMockModelInfoServer(remoteData(NEWER_DATE));
  try {
    const fetched = await fetchRemoteModelInfo(newerUrl);
    assert.equal(fetched.updatedAt, NEWER_DATE);
    assert.equal(Object.keys(fetched.models).length, 2);
  } finally {
    newerServer.close();
  }

  const { server: errorServer, url: errorUrl } = await createMockModelInfoServer({ broken: true }, { status: 500 });
  try {
    await assert.rejects(() => fetchRemoteModelInfo(errorUrl), /status 500/);
  } finally {
    errorServer.close();
  }

  const { server: hangServer, url: hangUrl } = await createMockModelInfoServer(null, { hang: true });
  try {
    await assert.rejects(() => fetchRemoteModelInfo(hangUrl, 100), /aborted|abort|timeout/i);
  } finally {
    hangServer.close();
  }

  // --- resolveModelInfoRemoteUrl env override ---
  const savedEnvUrl = process.env.HEIMDALL_MODEL_INFO_URL;
  delete process.env.HEIMDALL_MODEL_INFO_URL;
  try {
    assert.equal(resolveModelInfoRemoteUrl(), MODEL_INFO_REMOTE_URL);
    process.env.HEIMDALL_MODEL_INFO_URL = "http://127.0.0.1:9/custom.json";
    assert.equal(resolveModelInfoRemoteUrl(), "http://127.0.0.1:9/custom.json");
  } finally {
    if (savedEnvUrl === undefined) {
      delete process.env.HEIMDALL_MODEL_INFO_URL;
    } else {
      process.env.HEIMDALL_MODEL_INFO_URL = savedEnvUrl;
    }
  }

  // --- fetchRemoteModelInfo routes through HTTP_PROXY ---
  const proxyHits: string[] = [];
  const { server: proxiedTarget, url: proxiedUrl } = await createMockModelInfoServer(remoteData(REFRESH_DATE));
  const forwardProxy = http.createServer((req, res) => {
    proxyHits.push(req.url || "");
    http.get(req.url!, (upstream) => {
      res.writeHead(upstream.statusCode || 502, upstream.headers);
      upstream.pipe(res);
    }).on("error", () => {
      res.writeHead(502);
      res.end();
    });
  });
  forwardProxy.listen(0, "127.0.0.1");
  await once(forwardProxy, "listening");
  const proxyPort = (forwardProxy.address() as import("net").AddressInfo).port;
  const savedHttpProxy = process.env.HTTP_PROXY;
  const savedNoProxy = process.env.NO_PROXY;
  delete process.env.NO_PROXY;
  process.env.HTTP_PROXY = `127.0.0.1:${proxyPort}`;
  try {
    const proxied = await fetchRemoteModelInfo(proxiedUrl);
    assert.equal(proxied.updatedAt, REFRESH_DATE);
    assert.deepEqual(proxyHits, [proxiedUrl]);

    process.env.NO_PROXY = "*";
    const direct = await fetchRemoteModelInfo(proxiedUrl);
    assert.equal(direct.updatedAt, REFRESH_DATE);
    assert.equal(proxyHits.length, 1);
  } finally {
    if (savedHttpProxy === undefined) delete process.env.HTTP_PROXY;
    else process.env.HTTP_PROXY = savedHttpProxy;
    if (savedNoProxy === undefined) delete process.env.NO_PROXY;
    else process.env.NO_PROXY = savedNoProxy;
    await closeProxyAgent();
    forwardProxy.close();
    proxiedTarget.close();
  }
} finally {
  rmSync(tempDir, { recursive: true, force: true });
  if (savedNoProxyEnv === undefined) delete process.env.NO_PROXY;
  else process.env.NO_PROXY = savedNoProxyEnv;
}

console.log("model-info-updater tests passed");