import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import http from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  formatGitHubRateLimitError,
  parseLatestYml,
  parseTagFromReleaseUrl,
  resolveWindowsLatestRelease,
  type ApiReleaseCacheEntry,
} from "../gui/electron/updater.ts";

const moduleDirectory = dirname(fileURLToPath(import.meta.url));
const scenarioPath = join(moduleDirectory, "updater-scenario.ts");

function runScenario(mode: string): Promise<{ seq: Record<string, string>; states: string[] }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [scenarioPath], {
      env: { ...process.env, HEIMDALL_MOCK_UPDATE: mode },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdoutStream = child.stdout!;
    const stderrStream = child.stderr!;
    let stdout = "";
    let stderr = "";
    stdoutStream.on("data", (chunk) => (stdout += chunk));
    stderrStream.on("data", (chunk) => (stderr += chunk));
    child.on("close", (code) => {
      if (code !== 0) {
        rejectPromise(new Error(`scenario ${mode} exited ${code}\n${stderr}`));
        return;
      }
      const lastLine = stdout.trim().split("\n").pop()!;
      resolvePromise(JSON.parse(lastLine));
    });
  });
}

const available = await runScenario("available");
assert.equal(available.seq.initial, "idle");
assert.equal(available.seq.afterCheck, "available");
assert.equal(available.seq.afterDownload, "downloaded");
assert.equal(available.seq.afterInstall, "installed");

const notAvailable = await runScenario("not-available");
assert.equal(notAvailable.seq.initial, "idle");
assert.equal(notAvailable.seq.afterCheck, "not-available");

const error = await runScenario("error");
assert.equal(error.seq.afterCheck, "error");

const downloadError = await runScenario("download-error");
assert.equal(downloadError.seq.afterCheck, "available");
assert.equal(downloadError.seq.afterDownload, "error");

// 1. parseLatestYml tests
{
  const parsed = parseLatestYml([
    "version: 0.27.0",
    "files:",
    "  - url: heimdall-Setup-0.27.0.exe",
    "    sha512: abc123==",
    "    size: 132761168",
    "path: heimdall-Setup-0.27.0.exe",
    "sha512: abc123==",
    "releaseDate: '2026-12-15T13:31:21.901Z'",
  ].join("\r\n"));
  assert.deepEqual(parsed, {
    version: "0.27.0",
    path: "heimdall-Setup-0.27.0.exe",
    sha512: "abc123==",
  });

  const fromFiles = parseLatestYml([
    "version: 'v0.28.0'",
    "files:",
    "  - url: 'heimdall-Setup-0.28.0.exe'",
    "    sha512: 'xyz999=='",
  ].join("\n"));
  assert.deepEqual(fromFiles, {
    version: "0.28.0",
    path: "heimdall-Setup-0.28.0.exe",
    sha512: "xyz999==",
  });

  assert.equal(parseLatestYml("<html><body>Not found</body></html>"), null);
  assert.equal(parseLatestYml("version: 0.28.0-beta.1\npath: foo.exe"), null);
}

// 2. parseTagFromReleaseUrl & rate limit formatting
{
  assert.equal(parseTagFromReleaseUrl("https://github.com/landfallbox/heimdall/releases/tag/v0.27.0"), "v0.27.0");
  assert.equal(parseTagFromReleaseUrl("https://github.com/landfallbox/heimdall/releases"), null);

  const now = 1_700_000_000_000;
  const msgWithReset = formatGitHubRateLimitError(
    new Headers({ "x-ratelimit-reset": String(Math.floor(now / 1000) + 600) }),
    now,
  );
  assert.match(msgWithReset, /about 10 min/);

  const msgFallback = formatGitHubRateLimitError(new Headers(), now);
  assert.equal(msgFallback, "GitHub API rate limit exceeded. Please try again later.");
}

// 3. resolveWindowsLatestRelease against local HTTP server
{
  const hits: string[] = [];
  let mode: "up-to-date" | "available" | "html-redirect" | "yml-fallback" | "api-etag" | "api-ratelimit" = "up-to-date";
  let apiCalls = 0;

  const server = http.createServer((req, res) => {
    const path = req.url || "/";
    hits.push(path);

    if (path === "/releases/latest") {
      if (mode === "yml-fallback" || mode === "api-etag" || mode === "api-ratelimit") {
        res.writeHead(503);
        res.end("unavailable");
        return;
      }
      if (mode === "html-redirect") {
        res.writeHead(302, { Location: "/releases/tag/v0.28.0" });
        res.end();
        return;
      }
      const tag = mode === "up-to-date" ? "v0.27.0" : "v0.28.0";
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ tag_name: tag }));
      return;
    }

    if (path === "/releases/tag/v0.28.0") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<html><body>Release v0.28.0</body></html>");
      return;
    }

    if (path === "/releases/download/v0.28.0/latest.yml") {
      res.writeHead(200, { "content-type": "text/yaml" });
      res.end("version: 0.28.0\npath: heimdall-Setup-0.28.0.exe\nsha512: hash28==\n");
      return;
    }

    if (path === "/releases/latest/download/latest.yml") {
      if (mode === "api-etag" || mode === "api-ratelimit") {
        res.writeHead(404);
        res.end("not found");
        return;
      }
      res.writeHead(200, { "content-type": "text/yaml" });
      res.end("version: 0.28.0\npath: heimdall-Setup-0.28.0.exe\nsha512: fallbackHash==\n");
      return;
    }

    if (path === "/api/releases/latest") {
      apiCalls += 1;
      if (mode === "api-ratelimit") {
        res.writeHead(403, {
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 300),
        });
        res.end("rate limited");
        return;
      }
      if (req.headers["if-none-match"] === '"etag-v29"') {
        res.writeHead(304);
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json", etag: '"etag-v29"' });
      res.end(JSON.stringify({
        tag_name: "v0.29.0",
        name: "Heimdall v0.29.0",
        body: "Release notes",
        assets: [
          {
            name: "heimdall-Setup-0.29.0.exe",
            browser_download_url: "https://example.invalid/heimdall-Setup-0.29.0.exe",
          },
        ],
      }));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as import("net").AddressInfo;
  const base = `http://127.0.0.1:${port}`;
  const urls = {
    repoBaseUrl: base,
    releasesUrl: `${base}/releases/latest`,
    latestYmlUrl: `${base}/releases/latest/download/latest.yml`,
    apiUrl: `${base}/api/releases/latest`,
  };

  try {
    // Up-to-date: single request to /releases/latest, never hits API or latest.yml
    hits.length = 0;
    const upToDate = await resolveWindowsLatestRelease({ currentVersion: "0.27.0", ...urls });
    assert.equal(upToDate.version, "0.27.0");
    assert.equal(upToDate.source, "releases-latest");
    assert.deepEqual(hits, ["/releases/latest"]);
    assert.equal(apiCalls, 0);

    // Update available: /releases/latest + /releases/download/v0.28.0/latest.yml, never hits API
    hits.length = 0;
    mode = "available";
    const newer = await resolveWindowsLatestRelease({ currentVersion: "0.27.0", ...urls });
    assert.equal(newer.version, "0.28.0");
    assert.equal(newer.assetUrl, `${base}/releases/download/v0.28.0/heimdall-Setup-0.28.0.exe`);
    assert.equal(newer.sha512, "hash28==");
    assert.equal(apiCalls, 0);

    // HTML redirect response fallback (extracts tag from redirected URL)
    mode = "html-redirect";
    const htmlRedirect = await resolveWindowsLatestRelease({ currentVersion: "0.27.0", ...urls });
    assert.equal(htmlRedirect.version, "0.28.0");
    assert.equal(htmlRedirect.source, "releases-latest");
    assert.equal(apiCalls, 0);

    // /releases/latest 503 -> falls back to /releases/latest/download/latest.yml, still no API call
    mode = "yml-fallback";
    const ymlFallback = await resolveWindowsLatestRelease({ currentVersion: "0.27.0", ...urls });
    assert.equal(ymlFallback.version, "0.28.0");
    assert.equal(ymlFallback.source, "latest-yml");
    assert.equal(ymlFallback.sha512, "fallbackHash==");
    assert.equal(apiCalls, 0);

    // Both non-API paths fail -> falls back to GitHub API with ETag + 304 cache
    mode = "api-etag";
    const cacheState: { current: ApiReleaseCacheEntry | null } = { current: null };
    const fromApi1 = await resolveWindowsLatestRelease({
      currentVersion: "0.27.0",
      apiCache: cacheState.current,
      onApiCacheUpdate: (entry) => { cacheState.current = entry; },
      ...urls,
    });
    assert.equal(fromApi1.version, "0.29.0");
    assert.equal(fromApi1.source, "github-api");
    assert.equal(cacheState.current?.etag, '"etag-v29"');

    const fromApi304 = await resolveWindowsLatestRelease({
      currentVersion: "0.27.0",
      apiCache: cacheState.current,
      ...urls,
    });
    assert.equal(fromApi304.version, "0.29.0");
    assert.equal(fromApi304.releaseNotes, "Release notes");

    // Rate-limit 403 surfaces friendly wait time message
    mode = "api-ratelimit";
    await assert.rejects(
      () => resolveWindowsLatestRelease({ currentVersion: "0.27.0", ...urls }),
      /GitHub API rate limit exceeded\. Try again in about \d+ min/,
    );

    // Fatal connectivity error (ECONNREFUSED) fails immediately without cascading
    let fetchAttemptCount = 0;
    await assert.rejects(
      () =>
        resolveWindowsLatestRelease({
          currentVersion: "0.27.0",
          fetchFn: async () => {
            fetchAttemptCount += 1;
            const err = new TypeError("fetch failed") as TypeError & { cause?: { code: string } };
            err.cause = { code: "ECONNREFUSED" };
            throw err;
          },
        }),
      /Failed to connect to the update server/,
    );
    assert.equal(fetchAttemptCount, 1);
  } finally {
    server.close();
  }
}

console.log("updater tests passed");
