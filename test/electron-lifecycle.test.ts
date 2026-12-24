import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { _electron as electron } from "playwright";

const projectRoot = resolve(".");
const routerBinary = process.env.HEIMDALL_ROUTER_BIN
  || join(projectRoot, "target", "debug", process.platform === "win32" ? "heimdall-router.exe" : "heimdall-router");
const testRoot = mkdtempSync(join(tmpdir(), "heimdall-electron-"));
const routerDataDir = join(testRoot, "router-data");
const userDataDir = join(testRoot, "electron-user-data");
const configPath = join(testRoot, "config.json");
const pidPath = join(routerDataDir, "router.pid");
let electronApp: any = null;
let routerPid: number | null = null;

function createConfig(port: number) {
  return {
    app: {
      closeBehavior: "tray",
      startAtLogin: false,
    },
    router: {
      host: "127.0.0.1",
      port,
      apiKey: "electron-lifecycle-token",
      requestTimeoutMs: 30000,
      maxBodyBytes: 52428800,
      fallbackStatusCodes: [408, 409, 425, 429, 500, 502, 503, 504],
    },
    vendors: [{
      name: "test-vendor",
      baseUrl: "http://127.0.0.1:1/v1",
      models: [{ id: "model-id", enabled: true }],
      authentication: "none",
      apiKey: "",
      enabled: true,
    }],
  };
}

async function findFreePort(): Promise<number> {
  const server = http.createServer();
  await new Promise<void>((resolvePromise, rejectPromise) => {
    server.once("error", rejectPromise);
    server.listen(0, "127.0.0.1", () => resolvePromise());
  });
  const address = server.address()!;
  await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
  return (address as import("net").AddressInfo).port;
}

async function waitFor(predicate: () => Promise<boolean> | boolean, message: string, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
  }
  throw new Error(message);
}

function isProcessRunning(pid: number | null | undefined): boolean {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function readRouterPid() {
  try {
    return JSON.parse(readFileSync(pidPath, "utf8")).pid;
  } catch {
    return null;
  }
}

async function runTest() {
  const port = await findFreePort();
  writeFileSync(configPath, JSON.stringify(createConfig(port), null, 2));

  const notificationsServer = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      schemaVersion: 1,
      updatedAt: "2026-12-13T12:00:00Z",
      notifications: [
        {
          id: "e2e-notice-1",
          title: "E2E Remote Notice",
          body: "Displayed in the prominent in-app modal dialog.",
          severity: "warning",
          dismissible: true,
        },
      ],
    }));
  });
  notificationsServer.listen(0, "127.0.0.1");
  await once(notificationsServer, "listening");
  const notificationsPort = (notificationsServer.address() as import("net").AddressInfo).port;
  const notificationsUrl = `http://127.0.0.1:${notificationsPort}/notifications.json`;

  try {
    electronApp = await electron.launch({
      args: [projectRoot],
      env: {
        ...process.env,
        HEIMDALL_APP_DIR: projectRoot,
        HEIMDALL_DATA_DIR: routerDataDir,
        HEIMDALL_DEV_MODE: "1",
        HEIMDALL_ROUTER_BIN: routerBinary,
        HEIMDALL_NOTIFICATIONS_URL: notificationsUrl,
        HEIMDALL_USER_DATA_DIR: userDataDir,
        ROUTER_CONFIG: configPath,
        // Keep mock-server requests direct even when the host has a system proxy.
        NO_PROXY: [process.env.NO_PROXY, "127.0.0.1", "localhost"].filter(Boolean).join(","),
      },
    });

    const window = await (async () => {
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline) {
        const candidate = electronApp!.windows().find((p: any) => {
          const url = p.url();
          return Boolean(url) && url !== "about:blank" && !url.includes("#/inbox-");
        });
        if (candidate) {
          return candidate;
        }
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
      }
      const urls = electronApp!.windows().map((p: any) => p.url() || "(empty)").join(", ") || "(none)";
      throw new Error(`Did not find main Electron window. Open windows: ${urls}`);
    })();
    await window.waitForFunction(() => Boolean((window as any).heimdall));

    const dialog = window.locator('[role="dialog"]');
    await dialog.waitFor({ state: "visible", timeout: 10000 });
    await dialog.getByText("E2E Remote Notice").waitFor({ state: "visible" });

    // Snooze ("Remind me later") hides the modal for this session.
    await dialog.getByRole("button", { name: "Remind me later" }).click();
    await dialog.waitFor({ state: "hidden", timeout: 5000 });

    const providersTab = window.getByRole("navigation", { name: "Primary navigation" }).getByRole("button", { name: "Providers", exact: true });
    const settingsTab = window.getByRole("button", { name: "Settings", exact: true });
    await providersTab.click();
    await waitFor(
      async () => (await providersTab.getAttribute("aria-current")) === "page",
      "Did not switch to the Providers page before hiding the window.",
    );

    const startResult = await window.evaluate(() => (window as any).heimdall.startRouter());
    assert.equal(startResult.started, true, JSON.stringify(startResult));
    assert.equal(startResult.health?.ok, true, JSON.stringify(startResult));

    await waitFor(async () => {
      routerPid = await readRouterPid();
      return isProcessRunning(routerPid);
    }, "Electron did not start a managed Router process.");

    const loaded = await window.evaluate(() => (window as any).heimdall.loadConfig());
    const reloadedToken = "electron-reloaded-token";
    const saveResult = await window.evaluate(({ config, revision, token }: any) => (window as any).heimdall.saveConfig({
      config: {
        ...config,
        router: { ...config.router, apiKey: token },
      },
      revision,
    }), { config: loaded.config, revision: loaded.revision, token: reloadedToken });
    assert.equal(saveResult.restartRequired, false);
    assert.equal(saveResult.reloadError, "");

    const oldTokenHealth = await fetch(`http://127.0.0.1:${port}/health`, {
      headers: { authorization: "Bearer electron-lifecycle-token" },
    });
    assert.equal(oldTokenHealth.status, 401);
    const newTokenHealth = await fetch(`http://127.0.0.1:${port}/health`, {
      headers: { authorization: `Bearer ${reloadedToken}` },
    });
    assert.equal(newTokenHealth.status, 200);

    await electronApp.evaluate(({ BrowserWindow }: any) => BrowserWindow.getAllWindows().find((w: any) => !w.webContents.getURL().includes("#/inbox-")).close());
    await waitFor(
      () => electronApp.evaluate(({ BrowserWindow }: any) => !BrowserWindow.getAllWindows().find((w: any) => !w.webContents.getURL().includes("#/inbox-")).isVisible()),
      "Closing the window did not hide it to the tray.",
    );
    assert.equal(isProcessRunning(routerPid), true, "Router stopped when the window was only hidden to the tray.");

    // Reopening from tray clears session snooze and displays the modal again without changing the active page.
    await electronApp.evaluate(({ app }: any) => app.emit("activate"));
    await waitFor(
      () => electronApp.evaluate(({ BrowserWindow }: any) => BrowserWindow.getAllWindows().find((w: any) => !w.webContents.getURL().includes("#/inbox-")).isVisible()),
      "Reopening from tray did not show the window.",
    );
    await dialog.getByText("E2E Remote Notice").waitFor({ state: "visible", timeout: 5000 });

    // Clicking "Got it" marks the notification permanently dismissed on disk.
    await dialog.getByRole("button", { name: "Got it" }).click();
    await dialog.waitFor({ state: "hidden", timeout: 5000 });
    assert.equal(await providersTab.getAttribute("aria-current"), "page");
    assert.equal(await settingsTab.getAttribute("aria-current"), null);

    // Activating while the window is already visible also preserves the active page.
    await electronApp.evaluate(({ app }: any) => app.emit("activate"));
    await window.evaluate(() => new Promise((resolvePromise) => requestAnimationFrame(() => requestAnimationFrame(resolvePromise))));
    assert.equal(await providersTab.getAttribute("aria-current"), "page");
    assert.equal(await settingsTab.getAttribute("aria-current"), null);
    const persistedState = JSON.parse(readFileSync(join(routerDataDir, "notifications-state.json"), "utf8"));
    assert.deepEqual(persistedState.dismissedIds, ["e2e-notice-1"]);

    // Reload the renderer so React syncs its configRevision after the direct IPC saveConfig above.
    await window.reload();
    await window.waitForFunction(() => Boolean((window as any).heimdall));

    // UI scaling: relaxed minimum bounds, Settings selector, keyboard shortcuts & wheel step, narrow-window alignment.
    const [minW, minH] = await electronApp.evaluate(({ BrowserWindow }: any) => BrowserWindow.getAllWindows().find((w: any) => !w.webContents.getURL().includes("#/inbox-")).getMinimumSize());
    assert.equal(minW <= 800, true, `Expected minWidth <= 800, got ${minW}`);
    assert.equal(minH <= 540, true, `Expected minHeight <= 540, got ${minH}`);

    await settingsTab.click();
    await waitFor(
      async () => (await settingsTab.getAttribute("aria-current")) === "page",
      "Did not switch to Settings page.",
    );

    await window.getByRole("button", { name: "125%", exact: true }).click();
    await waitFor(
      async () => {
        const zoom = await electronApp.evaluate(({ BrowserWindow }: any) => BrowserWindow.getAllWindows().find((w: any) => !w.webContents.getURL().includes("#/inbox-")).webContents.getZoomFactor());
        const saved = JSON.parse(readFileSync(configPath, "utf8"));
        return Math.abs(zoom - 1.25) < 0.01 && saved.app?.uiScale === "125";
      },
      "Setting UI scale to 125% did not update zoomFactor and config.json.",
    );

    const domScaleAt125 = await window.evaluate(() => ({
      cssVar: document.documentElement.style.getPropertyValue("--ui-zoom"),
      cssZoom: document.documentElement.style.zoom,
    }));
    assert.equal(domScaleAt125.cssVar, "1.25");
    assert.equal(domScaleAt125.cssZoom, "");

    // Persisted 125% survives a full renderer reload.
    await window.reload();
    await window.waitForFunction(() => Boolean((window as any).heimdall));
    await waitFor(
      async () => {
        const zoom = await electronApp.evaluate(({ BrowserWindow }: any) => BrowserWindow.getAllWindows().find((w: any) => !w.webContents.getURL().includes("#/inbox-")).webContents.getZoomFactor());
        return Math.abs(zoom - 1.25) < 0.01;
      },
      "Persisted 125% UI scale did not remain active after reload.",
    );

    // Keyboard step in -> 150%, step out -> 125%, reset -> auto.
    await settingsTab.click();
    await waitFor(
      async () => (await settingsTab.getAttribute("aria-current")) === "page",
      "Did not return to Settings page after reload.",
    );
    const primaryModifier = process.platform === "darwin" ? "Meta" : "Control";
    await window.keyboard.press(`${primaryModifier}+Equal`);
    await waitFor(
      async () => {
        const zoom = await electronApp.evaluate(({ BrowserWindow }: any) => BrowserWindow.getAllWindows().find((w: any) => !w.webContents.getURL().includes("#/inbox-")).webContents.getZoomFactor());
        const saved = JSON.parse(readFileSync(configPath, "utf8"));
        return Math.abs(zoom - 1.5) < 0.01 && saved.app?.uiScale === "150";
      },
      "Keyboard zoom in did not step to 150% and persist.",
    );

    // Resize to minimum 800x540 at 150% zoom and verify titlebar navigation & Settings button do not overlap or clip.
    await electronApp.evaluate(({ BrowserWindow }: any) => {
      const win = BrowserWindow.getAllWindows().find((w: any) => !w.webContents.getURL().includes("#/inbox-"));
      win.setSize(800, 540);
    });
    await window.evaluate(() => new Promise((resolvePromise) => requestAnimationFrame(() => requestAnimationFrame(resolvePromise))));
    const titlebarCheck = await window.evaluate(() => {
      const nav = document.querySelector('nav[aria-label="Primary navigation"]')?.getBoundingClientRect();
      const settingsBtn = document.querySelector('button[aria-label="Settings"]')?.getBoundingClientRect();
      const viewportWidth = document.documentElement.clientWidth;
      return {
        navLeft: nav?.left ?? -1,
        navRight: nav?.right ?? 9999,
        settingsLeft: settingsBtn?.left ?? -1,
        settingsRight: settingsBtn?.right ?? 9999,
        viewportWidth,
      };
    });
    assert.equal(titlebarCheck.navLeft >= 0, true, JSON.stringify(titlebarCheck));
    assert.equal(titlebarCheck.navRight <= titlebarCheck.settingsLeft, true, JSON.stringify(titlebarCheck));
    assert.equal(titlebarCheck.settingsRight <= titlebarCheck.viewportWidth, true, JSON.stringify(titlebarCheck));

    await window.keyboard.press(`${primaryModifier}+Minus`);
    await waitFor(
      async () => {
        const zoom = await electronApp.evaluate(({ BrowserWindow }: any) => BrowserWindow.getAllWindows().find((w: any) => !w.webContents.getURL().includes("#/inbox-")).webContents.getZoomFactor());
        return Math.abs(zoom - 1.25) < 0.01;
      },
      "Keyboard zoom out did not step back to 125%.",
    );

    await window.keyboard.press(`${primaryModifier}+0`);
    await waitFor(
      async () => {
        const saved = JSON.parse(readFileSync(configPath, "utf8"));
        const pressed = await window.getByRole("button", { name: "Auto", exact: true }).getAttribute("aria-pressed");
        return saved.app?.uiScale === "auto" && pressed === "true";
      },
      "Keyboard reset (0) did not return to auto.",
    );

    // Ctrl/Cmd + Wheel steps smoothly and debounces persistence to config.json.
    const baseUiScale = await window.evaluate(() => (window as any).heimdall.getUiScale());
    const expectedAfterWheelIn = baseUiScale.effectivePercent >= 150 ? "150"
      : baseUiScale.effectivePercent >= 125 ? "150"
      : baseUiScale.effectivePercent >= 110 ? "125"
      : baseUiScale.effectivePercent >= 100 ? "110"
      : "100";
    await window.evaluate((isMac: boolean) => {
      window.dispatchEvent(new WheelEvent("wheel", {
        deltaY: -120,
        ctrlKey: !isMac,
        metaKey: isMac,
        cancelable: true,
      }));
    }, process.platform === "darwin");
    await waitFor(
      async () => {
        const saved = JSON.parse(readFileSync(configPath, "utf8"));
        return saved.app?.uiScale === expectedAfterWheelIn;
      },
      `Ctrl/Cmd+Wheel did not step and persist UI scale to ${expectedAfterWheelIn}.`,
    );

    const appClosed = electronApp.waitForEvent("close");
    await window.evaluate(() => (window as any).heimdall.quitAndStop()).catch(() => null);
    await appClosed;
    electronApp = null;

    await waitFor(
      () => !isProcessRunning(routerPid),
      "Router remained alive after Electron explicitly exited.",
    );
  } finally {
    notificationsServer.close();
  }
}

try {
  await runTest();
  console.log("electron lifecycle tests passed");
} finally {
  if (electronApp) {
    await electronApp.close().catch(() => null);
  }
  if (isProcessRunning(routerPid)) {
    process.kill(routerPid!, "SIGKILL");
  }
  rmSync(testRoot, { recursive: true, force: true });
}