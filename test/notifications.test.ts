import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  compareSemver,
  parseRemoteNotifications,
  selectActiveNotifications,
  type RemoteNotificationsData,
} from "../src/shared/notifications-schema.ts";
import { closeProxyAgent } from "../src/shared/proxy.ts";
import {
  NOTIFICATIONS_CACHE_FILENAME,
  NOTIFICATIONS_REMOTE_URL,
  NOTIFICATIONS_STATE_FILENAME,
  createNotificationManager,
  resolveNotificationsRemoteUrl,
  type NotificationFeedState,
} from "../gui/electron/notifications.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tempDir = mkdtempSync(path.join(tmpdir(), "heimdall-notifications-test-"));

function sampleNotifications(): RemoteNotificationsData {
  return {
    schemaVersion: 1,
    updatedAt: "2026-12-13T12:00:00Z",
    notifications: [
      {
        id: "info-first",
        title: "General tip",
        body: "Regular info notification.",
        severity: "info",
        dismissible: true,
        minVersion: "0.24.0",
        maxVersion: "0.26.0",
        platforms: ["win32", "darwin"],
      },
      {
        id: "critical-top",
        title: "Critical notice",
        body: "Please inspect this important update.",
        severity: "critical",
        dismissible: false,
        action: {
          label: "Read more",
          url: "https://github.com/landfallbox/heimdall/releases",
        },
      },
      {
        id: "expired-item",
        title: "Expired",
        body: "Should never appear.",
        severity: "warning",
        dismissible: true,
        expiresAt: "2025-01-01T00:00:00Z",
      },
      {
        id: "future-item",
        title: "Future",
        body: "Starts in future.",
        severity: "warning",
        dismissible: true,
        startsAt: "2099-01-01T00:00:00Z",
      },
      {
        id: "mac-only",
        title: "macOS only",
        body: "Only on macOS.",
        severity: "warning",
        dismissible: true,
        platforms: ["darwin"],
      },
    ],
  };
}

async function createMockNotificationServer(getPayload: () => { status?: number; data: unknown }) {
  const server = http.createServer((_req, res) => {
    const { status = 200, data } = getPayload();
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(data));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as import("net").AddressInfo).port;
  return { server, url: `http://127.0.0.1:${port}/notifications.json` };
}

try {
  // --- Semver comparison ---
  assert.equal(compareSemver("0.25.0", "0.25.0"), 0);
  assert.equal(compareSemver("v0.25.1", "0.25.0"), 1);
  assert.equal(compareSemver("0.25.0-beta.1", "0.25.0"), -1);
  assert.equal(compareSemver("0.25.0-beta.2", "0.25.0-beta.1"), 1);
  assert.equal(compareSemver("invalid", "0.25.0"), null);

  // --- Schema validation ---
  const valid = parseRemoteNotifications(sampleNotifications());
  assert.equal(valid.notifications.length, 5);

  assert.throws(
    () => parseRemoteNotifications({
      schemaVersion: 1,
      updatedAt: "2026-12-13T12:00:00Z",
      notifications: [
        { id: "dup", title: "A", body: "A" },
        { id: "dup", title: "B", body: "B" },
      ],
    }),
    /Duplicate notification id: dup/,
  );

  assert.throws(
    () => parseRemoteNotifications({
      schemaVersion: 1,
      updatedAt: "2026-12-13T12:00:00Z",
      notifications: [
        { id: "bad-url", title: "A", body: "B", action: { label: "Go", url: "http://insecure.example.com" } },
      ],
    }),
    /https:\/\//,
  );

  assert.throws(
    () => parseRemoteNotifications({
      schemaVersion: 1,
      updatedAt: "2026-12-13T12:00:00Z",
      notifications: [
        {
          id: "bad-window",
          title: "A",
          body: "B",
          startsAt: "2026-12-20T00:00:00Z",
          expiresAt: "2026-12-10T00:00:00Z",
        },
      ],
    }),
    /expiresAt must be later than startsAt/,
  );

  // --- Filtering & sorting ---
  const nowMs = Date.parse("2026-12-13T12:00:00Z");
  const activeWin = selectActiveNotifications(valid, {
    appVersion: "0.25.0",
    platform: "win32",
    nowMs,
  });
  assert.deepEqual(activeWin.map((n) => n.id), ["critical-top", "info-first"]);

  const activeMacOutOfRange = selectActiveNotifications(valid, {
    appVersion: "0.27.0",
    platform: "darwin",
    nowMs,
  });
  assert.deepEqual(activeMacOutOfRange.map((n) => n.id), ["critical-top", "mac-only"]);

  // --- Env URL override ---
  const savedNotifUrl = process.env.HEIMDALL_NOTIFICATIONS_URL;
  delete process.env.HEIMDALL_NOTIFICATIONS_URL;
  try {
    assert.equal(resolveNotificationsRemoteUrl(), NOTIFICATIONS_REMOTE_URL);
    process.env.HEIMDALL_NOTIFICATIONS_URL = "http://127.0.0.1:9/notices.json";
    assert.equal(resolveNotificationsRemoteUrl(), "http://127.0.0.1:9/notices.json");
  } finally {
    if (savedNotifUrl === undefined) delete process.env.HEIMDALL_NOTIFICATIONS_URL;
    else process.env.HEIMDALL_NOTIFICATIONS_URL = savedNotifUrl;
  }

  // --- Manager lifecycle: fetch via proxy, snooze, resetSessionSnooze, non-dismissible, dismiss persistence, openAction ---
  let payload = sampleNotifications();
  const { server: targetServer, url: targetUrl } = await createMockNotificationServer(() => ({ data: payload }));
  const proxyHits: string[] = [];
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

  const dataDir = path.join(tempDir, "manager");
  const openedUrls: string[] = [];
  const emittedStates: NotificationFeedState[] = [];

  try {
    const manager = createNotificationManager({
      dataDir,
      appVersion: "0.25.0",
      platform: "win32",
      url: targetUrl,
      intervalMs: 0,
      now: () => nowMs,
      openExternal: async (url) => {
        openedUrls.push(url);
      },
      onChange: (state) => {
        emittedStates.push(state);
      },
    });
    manager.initialize();
    const fetchedState = await manager.refresh();
    assert.deepEqual(proxyHits, [targetUrl]);
    assert.equal(existsSync(path.join(dataDir, NOTIFICATIONS_CACHE_FILENAME)), true);
    assert.deepEqual(fetchedState.notifications.map((n) => n.id), ["critical-top", "info-first"]);
    assert.ok(emittedStates.length >= 2);

    // Snoozing a non-dismissible notification is ignored.
    const afterInvalidSnooze = manager.snooze("critical-top");
    assert.deepEqual(afterInvalidSnooze.notifications.map((n) => n.id), ["critical-top", "info-first"]);

    // Snoozing a dismissible notification hides it until resetSessionSnooze (reopen from tray / restart).
    const afterSnooze = manager.snooze("info-first");
    assert.deepEqual(afterSnooze.notifications.map((n) => n.id), ["critical-top"]);

    const afterReset = manager.resetSessionSnooze();
    assert.deepEqual(afterReset.notifications.map((n) => n.id), ["critical-top", "info-first"]);

    // Opening validated action URL works and unknown IDs return ok: false.
    assert.deepEqual(await manager.openAction("critical-top"), { ok: true });
    assert.deepEqual(openedUrls, ["https://github.com/landfallbox/heimdall/releases"]);
    assert.deepEqual(await manager.openAction("unknown-id"), { ok: false });

    // Permanent dismissal persists to disk and survives manager recreation.
    const afterDismiss = manager.dismiss("critical-top");
    assert.deepEqual(afterDismiss.notifications.map((n) => n.id), ["info-first"]);
    const savedState = JSON.parse(readFileSync(path.join(dataDir, NOTIFICATIONS_STATE_FILENAME), "utf8"));
    assert.deepEqual(savedState.dismissedIds, ["critical-top"]);

    manager.dispose();

    const restartedManager = createNotificationManager({
      dataDir,
      appVersion: "0.25.0",
      platform: "win32",
      url: "https://gist.githubusercontent.com/landfallbox/REPLACE_WITH_NOTIFICATIONS_GIST_ID/raw/notifications.json", // placeholder URL keeps cached items & persisted dismissals!
      intervalMs: 0,
      now: () => nowMs,
    });
    const restored = restartedManager.initialize();
    assert.deepEqual(restored.notifications.map((n) => n.id), ["info-first"]);
    restartedManager.dispose();
  } finally {
    if (savedHttpProxy === undefined) delete process.env.HTTP_PROXY;
    else process.env.HTTP_PROXY = savedHttpProxy;
    if (savedNoProxy === undefined) delete process.env.NO_PROXY;
    else process.env.NO_PROXY = savedNoProxy;
    await closeProxyAgent();
    forwardProxy.close();
    targetServer.close();
  }

  // --- validate-notifications CLI ---
  const exampleOutput = execFileSync(process.execPath, [path.join("scripts", "validate-notifications.mjs"), "--example"], {
    cwd: root,
    encoding: "utf8",
  });
  const exampleFile = path.join(tempDir, "example-notifications.json");
  writeFileSync(exampleFile, exampleOutput, "utf8");
  const validateOutput = execFileSync(
    process.execPath,
    [path.join("scripts", "validate-notifications.mjs"), exampleFile],
    { cwd: root, encoding: "utf8" },
  );
  assert.match(validateOutput, /Valid notifications\.json \(1 notification\(s\)/);
} finally {
  rmSync(tempDir, { recursive: true, force: true });
}

console.log("notifications tests passed");
