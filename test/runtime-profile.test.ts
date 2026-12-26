import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { seedDevData } from "../gui/electron/dev-seed.ts";
import { readInboxSessionsFromFile } from "../gui/electron/inbox-store.ts";
import { listLogFiles, readLogPage, resolveLogDirectory } from "../gui/electron/log-store.ts";
import {
  DEV_APP_DISPLAY_NAME,
  DEV_APP_USER_MODEL_ID,
  DEV_DATA_DIR_NAME,
  DEV_DEFAULT_PORT,
  PROD_APP_DISPLAY_NAME,
  PROD_APP_USER_MODEL_ID,
  PROD_DEFAULT_PORT,
  resolveDevWorkspacePaths,
  resolveExplicitDataDirArg,
  resolveRuntimeProfile,
} from "../gui/electron/runtime-profile.ts";
import { readUsageSummary } from "../src/shared/usage-store.ts";

// ── 1. Production runtime profile ───────────────────────────────────────────
{
  const profile = resolveRuntimeProfile({
    isPackaged: true,
    projectRoot: "/app/resources/app",
    platformDefaultUserDataDir: "/users/demo/AppData/Roaming/Heimdall",
    env: {},
    argv: ["Heimdall.exe"],
  });

  assert.equal(profile.mode, "prod");
  assert.equal(profile.isDevelopment, false);
  assert.equal(profile.appName, PROD_APP_DISPLAY_NAME);
  assert.equal(profile.appUserModelId, PROD_APP_USER_MODEL_ID);
  assert.equal(profile.defaultPort, PROD_DEFAULT_PORT);
  assert.equal(profile.devWorkspaceRoot, null);
  assert.equal(profile.usePointerFile, true);
  assert.equal(profile.userDataDir, "/users/demo/AppData/Roaming/Heimdall");
  assert.equal(profile.dataDir, "/users/demo/AppData/Roaming/Heimdall");
  assert.equal(profile.configPath, join("/users/demo/AppData/Roaming/Heimdall", "config.json"));
  assert.deepEqual(profile.capabilities, {
    dataDirMigration: true,
    loginStartup: true,
    autoUpdate: true,
    agentHooks: true,
    vsCodeSync: true,
    globalHotkey: true,
  });
}

// ── 2. Development runtime profile (default isolated workspace) ─────────────
{
  const repoRoot = resolve("/workspace/heimdall");
  const profile = resolveRuntimeProfile({
    isPackaged: false,
    projectRoot: repoRoot,
    platformDefaultUserDataDir: "/users/demo/AppData/Roaming/Electron",
    env: {},
    argv: ["electron", repoRoot],
  });

  const expectedRoot = join(repoRoot, DEV_DATA_DIR_NAME);
  assert.equal(profile.mode, "dev");
  assert.equal(profile.isDevelopment, true);
  assert.equal(profile.appName, DEV_APP_DISPLAY_NAME);
  assert.equal(profile.appUserModelId, DEV_APP_USER_MODEL_ID);
  assert.equal(profile.defaultPort, DEV_DEFAULT_PORT);
  assert.equal(profile.devWorkspaceRoot, expectedRoot);
  assert.equal(profile.usePointerFile, false);
  assert.equal(profile.userDataDir, join(expectedRoot, "electron"));
  assert.equal(profile.dataDir, join(expectedRoot, "data"));
  assert.equal(profile.configPath, join(expectedRoot, "data", "config.json"));
  assert.deepEqual(profile.capabilities, {
    dataDirMigration: false,
    loginStartup: false,
    autoUpdate: false,
    agentHooks: false,
    vsCodeSync: false,
    globalHotkey: false,
  });
}

// ── 3. Precedence & explicit opt-in overrides ───────────────────────────────
{
  assert.equal(resolveExplicitDataDirArg(["app", "--data-dir", "/tmp/a"]), "/tmp/a");
  assert.equal(resolveExplicitDataDirArg(["app", "--data-dir=/tmp/b"]), "/tmp/b");
  assert.equal(resolveExplicitDataDirArg(["app"]), "");

  const cliProfile = resolveRuntimeProfile({
    isPackaged: true,
    projectRoot: "/app",
    platformDefaultUserDataDir: "/os-default",
    env: { HEIMDALL_USER_DATA_DIR: "/env-user", HEIMDALL_DATA_DIR: "/env-data" },
    argv: ["Heimdall.exe", "--data-dir=/cli-dir"],
  });
  assert.equal(cliProfile.userDataDir, "/cli-dir");
  assert.equal(cliProfile.dataDir, "/env-data");
  assert.equal(cliProfile.usePointerFile, false);
  assert.equal(cliProfile.capabilities.agentHooks, false);

  const devOptIn = resolveRuntimeProfile({
    isPackaged: false,
    projectRoot: "/repo",
    platformDefaultUserDataDir: "/os-default",
    env: {
      HEIMDALL_VSCODE_MODELS_FILE: "/tmp/models.json",
      HEIMDALL_DEV_ALLOW_GLOBAL_HOTKEY: "1",
      ROUTER_CONFIG: "/tmp/custom-config.json",
    },
    argv: ["electron", "/repo"],
  });
  assert.equal(devOptIn.configPath, "/tmp/custom-config.json");
  assert.equal(devOptIn.capabilities.vsCodeSync, true);
  assert.equal(devOptIn.capabilities.globalHotkey, true);
  assert.equal(devOptIn.capabilities.dataDirMigration, false);
  assert.equal(devOptIn.capabilities.loginStartup, false);
  assert.equal(devOptIn.capabilities.autoUpdate, false);

  const variant = resolveDevWorkspacePaths("/repo", "update-preview");
  assert.equal(variant.userDataDir, join(resolve("/repo"), DEV_DATA_DIR_NAME, "electron-update-preview"));
  assert.equal(variant.dataDir, join(resolve("/repo"), DEV_DATA_DIR_NAME, "data-update-preview"));
}

// ── 4. Dev seed data integrates cleanly with real readers ───────────────────
{
  const root = mkdtempSync(join(tmpdir(), "heimdall-dev-seed-test-"));
  try {
    const fixedNow = new Date("2026-12-26T10:30:00.000Z");
    const first = seedDevData(root, { now: fixedNow, defaultPort: 4100 });
    assert.ok(first.seeded.length >= 4, "should seed config, usage, logs, and inbox files");
    assert.equal(first.skipped.length, 0);

    // Config readable and uses dev port
    const cfg = JSON.parse(readFileSync(join(root, "config.json"), "utf8"));
    assert.equal(cfg.router.port, 4100);
    assert.equal(cfg.app.syncVsCodeModels, false);
    assert.equal(cfg.app.startAtLogin, false);
    assert.ok(cfg.vendors.length >= 2);

    // Usage readable by real usage-store aggregator
    const usage = await readUsageSummary(root, { now: fixedNow, range: "30d" });
    assert.ok(usage.selected.requestCount > 0, "seeded usage must produce request counts");
    assert.ok(usage.selected.totalTokens > 0, "seeded usage must produce token totals");
    assert.ok(usage.selected.costs.length > 0, "seeded usage must include cost totals");

    // Logs readable by real log-store reader
    const logDir = resolveLogDirectory(root);
    const logFiles = await listLogFiles(logDir);
    assert.equal(logFiles.length, 2, "should seed yesterday and today log files");
    const page = await readLogPage(logDir, { limit: 20, cursor: null });
    assert.ok(page.lines.length >= 8, "should read seeded structured log lines");

    // Inbox readable by real inbox-store reader
    const inboxItems = readInboxSessionsFromFile(root);
    assert.equal(inboxItems.length, 3);

    // Non-forced re-seed preserves user edits
    const customConfig = { ...cfg, router: { ...cfg.router, port: 4999 } };
    writeFileSync(join(root, "config.json"), `${JSON.stringify(customConfig, null, 2)}\n`, "utf8");
    const second = seedDevData(root, { now: fixedNow, defaultPort: 4100, force: false });
    assert.equal(second.seeded.length, 0);
    assert.ok(second.skipped.includes(join(root, "config.json")));
    const preserved = JSON.parse(readFileSync(join(root, "config.json"), "utf8"));
    assert.equal(preserved.router.port, 4999);

    // Forced re-seed overwrites
    const third = seedDevData(root, { now: fixedNow, defaultPort: 4100, force: true });
    assert.ok(third.seeded.includes(join(root, "config.json")));
    const overwritten = JSON.parse(readFileSync(join(root, "config.json"), "utf8"));
    assert.equal(overwritten.router.port, 4100);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

console.log("runtime-profile tests passed");
