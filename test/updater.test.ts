import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  WINDOWS_UPDATE_INSTALLER_ARGS,
  downloadWindowsAsset,
  formatGitHubRateLimitError,
  parseContentRangeHeader,
  parseLatestYml,
  parseTagFromReleaseUrl,
  resolveWindowsLatestRelease,
  type ApiReleaseCacheEntry,
} from "../gui/electron/updater.ts";

// The installer owns relaunching the app (new build on success, previous
// build after rollback), so the updater must not disable restarts.
{
  assert.deepEqual([...WINDOWS_UPDATE_INSTALLER_ARGS], ["--update", "--silent"]);
}

const moduleDirectory = dirname(fileURLToPath(import.meta.url));
const scenarioPath = join(moduleDirectory, "updater-scenario.ts");

function runScenario(mode: string, scenario = mode): Promise<{ seq: Record<string, any>; states: string[]; percents?: number[] }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [scenarioPath], {
      env: { ...process.env, HEIMDALL_MOCK_UPDATE: mode, HEIMDALL_UPDATER_SCENARIO: scenario },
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

const pauseResume = await runScenario("available", "pause-resume");
assert.equal(pauseResume.seq.afterCheck, "available");
assert.equal(pauseResume.seq.afterPause, "paused");
assert.ok(Number(pauseResume.seq.pausedPercent) >= 24 && Number(pauseResume.seq.pausedPercent) < 100);
assert.equal(pauseResume.seq.pausedBps, 0);
assert.equal(pauseResume.seq.afterPausedCheck, "paused");
assert.equal(pauseResume.seq.afterPausedCheckPercent, pauseResume.seq.pausedPercent);
assert.equal(pauseResume.seq.afterResumeDownload, "downloaded");
assert.equal(pauseResume.seq.afterResumePercent, 100);
const pausedIndex = pauseResume.states.indexOf("paused");
assert.ok(pausedIndex > 0);
assert.ok(!pauseResume.percents!.slice(pausedIndex + 1).includes(8), "resume must not restart from 8%");

const pauseCheckNewer = await runScenario("available", "pause-check-newer");
assert.equal(pauseCheckNewer.seq.afterPause, "paused");
assert.equal(pauseCheckNewer.seq.afterNewerCheckStatus, "available");
assert.equal(pauseCheckNewer.seq.afterNewerCheckVersion, "0.9.0");
assert.equal(pauseCheckNewer.seq.afterNewerCheckProgress, null);

const pauseCheckError = await runScenario("available", "pause-check-error");
assert.equal(pauseCheckError.seq.afterPause, "paused");
assert.equal(pauseCheckError.seq.afterErrorCheckStatus, "paused");
assert.equal(pauseCheckError.seq.afterErrorCheckPercent, pauseCheckError.seq.pausedPercent);
assert.equal(pauseCheckError.seq.afterErrorCheckMessage, "Mock update check failed.");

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

  const prevNoProxy = process.env.NO_PROXY;
  process.env.NO_PROXY = prevNoProxy ? `${prevNoProxy},127.0.0.1,localhost` : "127.0.0.1,localhost";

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
    if (prevNoProxy === undefined) {
      delete process.env.NO_PROXY;
    } else {
      process.env.NO_PROXY = prevNoProxy;
    }
    server.close();
  }
}

// 4. parseContentRangeHeader tests
{
  assert.deepEqual(parseContentRangeHeader("bytes 100-199/500"), { start: 100, end: 199, total: 500 });
  assert.deepEqual(parseContentRangeHeader("bytes 0-9/*"), { start: 0, end: 9, total: null });
  assert.equal(parseContentRangeHeader("bytes */500"), null);
  assert.equal(parseContentRangeHeader("bytes 200-100/500"), null);
  assert.equal(parseContentRangeHeader("bytes 0-500/500"), null);
  assert.equal(parseContentRangeHeader(null), null);
}

// 5. downloadWindowsAsset pause, Range resume, fallbacks, 416, and sha512 verification
{
  const payload = Buffer.alloc(65536, 0);
  for (let index = 0; index < payload.length; index += 1) {
    payload[index] = (index * 31 + 7) & 0xff;
  }
  const expectedSha512 = createHash("sha512").update(payload).digest("base64");
  const tempRoot = mkdtempSync(join(tmpdir(), "heimdall-updater-asset-"));

  let assetMode: "normal-range" | "ignore-range-200" | "bad-range-206" | "already-complete-416" = "normal-range";
  const seenRangeHeaders: Array<string | undefined> = [];
  const seenIfRangeHeaders: Array<string | undefined> = [];
  let badRangeCount = 0;

  const server = http.createServer((req, res) => {
    const rangeHeader = typeof req.headers.range === "string" ? req.headers.range : undefined;
    const ifRangeHeader = typeof req.headers["if-range"] === "string" ? req.headers["if-range"] : undefined;
    seenRangeHeaders.push(rangeHeader);
    seenIfRangeHeaders.push(ifRangeHeader);

    if (assetMode === "already-complete-416") {
      res.writeHead(416, { "content-range": `bytes */${payload.length}` });
      res.end();
      return;
    }

    if (assetMode === "bad-range-206" && rangeHeader && badRangeCount === 0) {
      badRangeCount += 1;
      res.writeHead(206, {
        "content-range": `bytes 0-999/${payload.length}`,
        "content-length": "1000",
        etag: '"asset-v1"',
      });
      res.end(payload.subarray(0, 1000));
      return;
    }

    if (assetMode === "normal-range" && rangeHeader) {
      const match = /^bytes=(\d+)-$/.exec(rangeHeader);
      if (match) {
        const start = Number(match[1]);
        const slice = payload.subarray(start);
        res.writeHead(206, {
          "content-range": `bytes ${start}-${payload.length - 1}/${payload.length}`,
          "content-length": String(slice.length),
          etag: '"asset-v1"',
        });
        res.end(slice);
        return;
      }
    }

    // Either initial request, ignore-range-200, or fallback after bad-range-206.
    res.writeHead(200, {
      "content-length": String(payload.length),
      etag: '"asset-v1"',
    });
    const midpoint = Math.floor(payload.length / 2);
    res.write(payload.subarray(0, midpoint));
    setTimeout(() => {
      if (!res.destroyed) {
        res.end(payload.subarray(midpoint));
      }
    }, 80);
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as import("net").AddressInfo;
  const assetUrl = `http://127.0.0.1:${port}/heimdall-Setup-0.28.0.exe`;
  const fetchFn = globalThis.fetch as never;

  try {
    // 5a. Pause mid-stream then resume with 206 Partial Content
    {
      const dir = join(tempRoot, "case-206");
      mkdirSync(dir, { recursive: true });
      const controller = new AbortController();
      let pauseRequested = false;
      const release = {
        version: "0.28.0",
        releaseName: "Heimdall v0.28.0",
        releaseNotes: "",
        assetUrl,
        sha512: expectedSha512,
      };
      const firstResult = await downloadWindowsAsset({
        release,
        tempDir: dir,
        fetchFn,
        signal: controller.signal,
        isPauseRequested: () => pauseRequested,
        progressEmitIntervalMs: 0,
        onProgress: () => {
          if (!pauseRequested) {
            pauseRequested = true;
            controller.abort();
          }
        },
      });
      assert.equal(firstResult.status, "paused");
      assert.ok(firstResult.transferred > 0 && firstResult.transferred < payload.length);
      assert.ok(existsSync(firstResult.partPath));
      assert.equal(existsSync(join(dir, "heimdall-Setup-0.28.0.exe")), false);

      seenRangeHeaders.length = 0;
      seenIfRangeHeaders.length = 0;
      const resumedResult = await downloadWindowsAsset({
        release,
        tempDir: dir,
        fetchFn,
        resumeContext: {
          partPath: firstResult.partPath,
          expectedTotal: firstResult.total,
          etag: firstResult.etag,
          lastModified: firstResult.lastModified,
        },
      });
      assert.equal(resumedResult.status, "downloaded");
      assert.equal(seenRangeHeaders[0], `bytes=${firstResult.transferred}-`);
      assert.equal(seenIfRangeHeaders[0], '"asset-v1"');
      assert.equal(existsSync(firstResult.partPath), false);
      assert.deepEqual(readFileSync(resumedResult.destination), payload);
    }

    // 5b. Server ignores Range and returns 200 OK -> must overwrite cleanly instead of appending
    {
      assetMode = "ignore-range-200";
      const dir = join(tempRoot, "case-200");
      mkdirSync(dir, { recursive: true });
      const partPath = join(dir, "heimdall-Setup-0.28.1.exe.part");
      writeFileSync(partPath, payload.subarray(0, 12345));

      const result = await downloadWindowsAsset({
        release: {
          version: "0.28.1",
          releaseName: "Heimdall v0.28.1",
          releaseNotes: "",
          assetUrl,
          sha512: expectedSha512,
        },
        tempDir: dir,
        fetchFn,
        resumeContext: {
          partPath,
          expectedTotal: payload.length,
          etag: '"asset-v1"',
        },
      });
      assert.equal(result.status, "downloaded");
      assert.deepEqual(readFileSync(result.destination), payload);
    }

    // 5c. Server returns mismatched 206 Content-Range -> falls back to full download
    {
      assetMode = "bad-range-206";
      badRangeCount = 0;
      const dir = join(tempRoot, "case-bad-206");
      mkdirSync(dir, { recursive: true });
      const partPath = join(dir, "heimdall-Setup-0.28.2.exe.part");
      writeFileSync(partPath, payload.subarray(0, 8192));

      const result = await downloadWindowsAsset({
        release: {
          version: "0.28.2",
          releaseName: "Heimdall v0.28.2",
          releaseNotes: "",
          assetUrl,
          sha512: expectedSha512,
        },
        tempDir: dir,
        fetchFn,
        resumeContext: {
          partPath,
          expectedTotal: payload.length,
        },
      });
      assert.equal(result.status, "downloaded");
      assert.deepEqual(readFileSync(result.destination), payload);
    }

    // 5d. Server returns 416 when .part already contains all bytes -> verifies sha512 and promotes
    {
      assetMode = "already-complete-416";
      const dir = join(tempRoot, "case-416");
      mkdirSync(dir, { recursive: true });
      const partPath = join(dir, "heimdall-Setup-0.28.3.exe.part");
      writeFileSync(partPath, payload);

      const result = await downloadWindowsAsset({
        release: {
          version: "0.28.3",
          releaseName: "Heimdall v0.28.3",
          releaseNotes: "",
          assetUrl,
          sha512: expectedSha512,
        },
        tempDir: dir,
        fetchFn,
        resumeContext: {
          partPath,
          expectedTotal: payload.length,
        },
      });
      assert.equal(result.status, "downloaded");
      assert.equal(existsSync(partPath), false);
      assert.deepEqual(readFileSync(result.destination), payload);
    }

    // 5e. sha512 mismatch removes .part and rejects
    {
      assetMode = "normal-range";
      const dir = join(tempRoot, "case-bad-sha");
      mkdirSync(dir, { recursive: true });
      const partPath = join(dir, "heimdall-Setup-0.28.4.exe.part");

      await assert.rejects(
        () =>
          downloadWindowsAsset({
            release: {
              version: "0.28.4",
              releaseName: "Heimdall v0.28.4",
              releaseNotes: "",
              assetUrl,
              sha512: "deadbeef==",
            },
            tempDir: dir,
            fetchFn,
          }),
        /integrity verification/,
      );
      assert.equal(existsSync(partPath), false);
      assert.equal(existsSync(join(dir, "heimdall-Setup-0.28.4.exe")), false);
    }
  } finally {
    server.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

console.log("updater tests passed");
