import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_INBOX_CONFIG,
  MAX_INBOX_ITEMS,
  enforceMinimumInboxEntry,
  normalizeInboxConfig,
  type InboxSessionItem,
} from "../src/shared/inbox.ts";
import {
  computeInboxSessionKey,
  readInboxSessionsFromFile,
  upsertInboxItem,
  writeInboxSessionsAtomic,
} from "../gui/electron/inbox-store.ts";
import {
  ANTIGRAVITY_HOOK_NAME,
  antigravityHooksPath,
  codexConfigPath,
  copilotHookPath,
  getAgentsStatus,
  hookScriptPath,
  isIsolatedInboxMode,
  repairStaleAgentHooks,
  setAgentHookEnabled,
  type AgentHookEnv,
} from "../gui/electron/agent-hooks.ts";
import { jumpToInboxSession } from "../gui/electron/agent-jump.ts";
import type { NativeHelperClient } from "../gui/electron/native-helper.ts";

// ── 1. Config normalization & minimum-one entry guard ───────────────────────
{
  assert.deepStrictEqual(normalizeInboxConfig(undefined), DEFAULT_INBOX_CONFIG);
  assert.deepStrictEqual(
    enforceMinimumInboxEntry({ hotkeyEnabled: false, capsuleEnabled: false }),
    { hotkeyEnabled: true, capsuleEnabled: false },
  );
  const dualOff = normalizeInboxConfig({
    enabled: true,
    hotkeyEnabled: false,
    capsuleEnabled: false,
    hotkey: "  ",
    capsulePosition: { x: 10.4, y: 20.6 },
  });
  assert.equal(dualOff.hotkeyEnabled, true);
  assert.equal(dualOff.capsuleEnabled, false);
  assert.equal(dualOff.hotkey, "Ctrl+Shift+Y");
  assert.deepStrictEqual(dualOff.capsulePosition, { x: 10, y: 21 });
}

// ── 2. FIFO order, deduplication & cap 100 ──────────────────────────────────
{
  let items: InboxSessionItem[] = [];
  const first = upsertInboxItem(items, {
    source: "VS Code Copilot",
    sessionId: "s-1",
    cwd: "D:\\work\\alpha",
    summary: "turn 1",
  }, 100);
  items = first.items;

  const second = upsertInboxItem(items, {
    source: "antigravity",
    sessionId: "s-2",
    cwd: "D:\\work\\beta",
    summary: "other",
  }, 200);
  items = second.items;

  const updatedFirst = upsertInboxItem(items, {
    source: "copilot",
    sessionId: "s-1",
    cwd: "D:\\work\\alpha",
    summary: "turn 2",
  }, 300);
  items = updatedFirst.items;

  assert.equal(items.length, 2);
  assert.equal(items[0].id, first.item.id);
  assert.equal(items[1].id, second.item.id);
  assert.equal(items[0].turnCount, 2);
  assert.equal(items[0].summary, "turn 2");
  assert.equal(items[0].createdAt, 100);
  assert.equal(items[0].updatedAt, 300);

  // Deduplication by lowercase cwd when sessionId is absent
  let cwdItems: InboxSessionItem[] = [];
  cwdItems = upsertInboxItem(cwdItems, { source: "codex", cwd: "D:\\Repo\\Demo", summary: "a" }, 10).items;
  cwdItems = upsertInboxItem(cwdItems, { source: "codex", cwd: "d:\\repo\\demo", summary: "b" }, 20).items;
  assert.equal(cwdItems.length, 1);
  assert.equal(cwdItems[0].turnCount, 2);
  assert.equal(cwdItems[0].summary, "b");

  // Deterministic cross-language key matches Rust format: <source>-<12 hex chars>
  assert.match(computeInboxSessionKey("copilot", "s-1", "", 0), /^copilot-[0-9a-f]{12}$/);

  // Cap 100 FIFO eviction drops oldest items
  let capped: InboxSessionItem[] = [];
  for (let i = 0; i < 105; i += 1) {
    capped = upsertInboxItem(capped, {
      source: "codex",
      sessionId: `cap-${i}`,
      cwd: "/repo/demo",
      summary: `item ${i}`,
    }, i).items;
  }
  assert.equal(capped.length, MAX_INBOX_ITEMS);
  assert.equal(capped[0].sessionId, "cap-5");
  assert.equal(capped[99].sessionId, "cap-104");
}

// ── 3. Atomic file fallback round-trip ──────────────────────────────────────
{
  const temp = mkdtempSync(join(tmpdir(), "heimdall-inbox-store-"));
  try {
    const sample = upsertInboxItem([], {
      source: "copilot",
      sessionId: "disk-1",
      cwd: temp,
      summary: "persisted",
    }, 50).items;
    writeInboxSessionsAtomic(temp, sample);
    const loaded = readInboxSessionsFromFile(temp);
    assert.deepStrictEqual(loaded, sample);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

// ── 4. Isolated-mode guard ──────────────────────────────────────────────────
{
  assert.equal(isIsolatedInboxMode(false, {}), true);
  assert.equal(isIsolatedInboxMode(true, { ROUTER_CONFIG: "/tmp/cfg.json" }), true);
  assert.equal(isIsolatedInboxMode(true, { HEIMDALL_USER_DATA_DIR: "/tmp/data" }), true);
  assert.equal(isIsolatedInboxMode(true, {}), false);
}

// ── 5. Agent hooks idempotent install/remove + .heimdall.bak backup ─────────
for (const platform of ["win32", "darwin"] as const) {
  const root = mkdtempSync(join(tmpdir(), `heimdall-hooks-${platform}-`));
  try {
    const env: AgentHookEnv = {
      homeDir: join(root, "home"),
      dataDir: join(root, "data"),
      configPath: join(root, "data", "config.json"),
      platform,
    };
    mkdirSync(env.homeDir, { recursive: true });
    mkdirSync(env.dataDir, { recursive: true });
    writeFileSync(env.configPath, JSON.stringify({ router: { port: 4000, apiKey: "test-key" } }), "utf8");

    // Pre-populate existing Antigravity and Codex configs to verify preservation & .heimdall.bak backup
    const agyPath = antigravityHooksPath(env);
    mkdirSync(join(env.homeDir, ".gemini", "config"), { recursive: true });
    writeFileSync(agyPath, JSON.stringify({ hooks: { Stop: [{ type: "command", command: "existing-hook" }] } }, null, 2), "utf8");

    const codexPath = codexConfigPath(env);
    mkdirSync(join(env.homeDir, ".codex"), { recursive: true });
    writeFileSync(codexPath, 'model = "gpt-5"\n[mcp]\nfoo = "bar"\n', "utf8");

    mkdirSync(join(env.homeDir, ".copilot"), { recursive: true });

    // Enable all 3 twice to verify idempotency
    setAgentHookEnabled("copilot", true, env);
    setAgentHookEnabled("copilot", true, env);
    setAgentHookEnabled("antigravity", true, env);
    setAgentHookEnabled("antigravity", true, env);
    setAgentHookEnabled("codex", true, env);
    setAgentHookEnabled("codex", true, env);

    assert.ok(existsSync(hookScriptPath(env)), `relay script exists for ${platform}`);
    assert.ok(existsSync(copilotHookPath(env)), `copilot hook exists for ${platform}`);
    const copilotJson = JSON.parse(readFileSync(copilotHookPath(env), "utf8")) as { version?: number };
    assert.equal(copilotJson.version, 1, "copilot hook includes schema version 1");
    assert.ok(existsSync(`${agyPath}.heimdall.bak`), `agy backup exists for ${platform}`);
    assert.ok(existsSync(`${codexPath}.heimdall.bak`), `codex backup exists for ${platform}`);

    const agyAfterInstall = JSON.parse(readFileSync(agyPath, "utf8")) as {
      hooks?: { Stop?: Array<{ command: string }> };
      [ANTIGRAVITY_HOOK_NAME]?: { Stop?: Array<{ command: string }> };
    };
    assert.equal(agyAfterInstall.hooks?.Stop?.length, 1, "existing AGY hook preserved");
    assert.equal(agyAfterInstall.hooks?.Stop?.[0]?.command, "existing-hook", "existing AGY hook preserved");
    assert.equal(agyAfterInstall[ANTIGRAVITY_HOOK_NAME]?.Stop?.length, 1, "idempotent AGY hook must not duplicate");
    assert.ok(
      agyAfterInstall[ANTIGRAVITY_HOOK_NAME]?.Stop?.[0]?.command.includes(hookScriptPath(env)),
      "AGY hook points to current scriptPath",
    );

    const scriptContent = readFileSync(hookScriptPath(env), "utf8");
    assert.ok(scriptContent.includes("{}"), "relay script emits JSON stdout for antigravity");
    assert.ok(scriptContent.includes("antigravity"), "relay script handles antigravity stdout contract");

    const codexAfterInstall = readFileSync(codexPath, "utf8");
    assert.match(codexAfterInstall, /^notify = \[/);
    assert.ok(codexAfterInstall.includes("[mcp]"), "existing codex section preserved");

    const statusEnabled = getAgentsStatus(env);
    assert.equal(statusEnabled.every((a) => a.detected && a.enabled), true);

    // Disable all 3 and confirm clean removal without touching unrelated config
    setAgentHookEnabled("copilot", false, env);
    setAgentHookEnabled("antigravity", false, env);
    setAgentHookEnabled("codex", false, env);

    assert.equal(existsSync(copilotHookPath(env)), false);
    const agyAfterRemove = JSON.parse(readFileSync(agyPath, "utf8")) as {
      hooks?: { Stop?: Array<{ command: string }> };
      [ANTIGRAVITY_HOOK_NAME]?: { Stop?: Array<{ command: string }> };
    };
    assert.equal(agyAfterRemove.hooks?.Stop?.length, 1);
    assert.equal(agyAfterRemove.hooks?.Stop?.[0]?.command, "existing-hook");
    assert.equal(agyAfterRemove[ANTIGRAVITY_HOOK_NAME], undefined, "named Heimdall hook key removed cleanly");

    const codexAfterRemove = readFileSync(codexPath, "utf8");
    assert.equal(codexAfterRemove.includes("heimdall-inbox-hook"), false);
    assert.ok(codexAfterRemove.includes('model = "gpt-5"'));
    assert.ok(codexAfterRemove.includes("[mcp]"));

    const statusDisabled = getAgentsStatus(env);
    assert.equal(statusDisabled.every((a) => !a.enabled), true);

    // Stale legacy dev hook migration: old script path + legacy root.hooks.Stop reports enabled=false
    // and repairStaleAgentHooks migrates it to current path + named hook while leaving disabled agents off.
    const staleScript = platform === "win32"
      ? "C:\\Temp\\heimdall-dev\\old\\heimdall-inbox-hook.ps1"
      : "/tmp/heimdall-dev/old/heimdall-inbox-hook.sh";
    writeFileSync(
      agyPath,
      JSON.stringify({
        hooks: {
          Stop: [
            { type: "command", command: "existing-hook" },
            { type: "command", command: `run "${staleScript}" antigravity`, timeout: 5 },
          ],
        },
      }, null, 2),
      "utf8",
    );
    const prevPayload = JSON.stringify(["powershell.exe", "-NoProfile", "-File", staleScript, "-Source", "codex", "-PayloadArg"]);
    const wrapperLine = `notify = ${JSON.stringify(["codex-computer-use.exe", "turn-ended", "--previous-notify", prevPayload])}\nmodel = "gpt-5"\n`;
    writeFileSync(codexPath, wrapperLine, "utf8");

    const staleStatus = getAgentsStatus(env);
    assert.equal(staleStatus.find((a) => a.id === "antigravity")?.enabled, false);
    assert.equal(staleStatus.find((a) => a.id === "copilot")?.enabled, false);
    assert.equal(staleStatus.find((a) => a.id === "codex")?.enabled, false);

    const repaired = repairStaleAgentHooks(env);
    assert.deepStrictEqual(repaired, ["antigravity", "codex"]);
    assert.equal(existsSync(copilotHookPath(env)), false, "disabled copilot hook must stay disabled");

    const repairedCodexLine = readFileSync(codexPath, "utf8").split(/\r?\n/)[0];
    assert.ok(repairedCodexLine.includes("codex-computer-use.exe"), "codex wrapper preserved on repair");
    assert.ok(repairedCodexLine.includes("--previous-notify"), "--previous-notify preserved on repair");
    const repairedCodexArr = JSON.parse(repairedCodexLine.replace(/^notify\s*=\s*/, "")) as string[];
    const repairedPrev = JSON.parse(repairedCodexArr[repairedCodexArr.indexOf("--previous-notify") + 1]) as string[];
    assert.ok(repairedPrev.includes(hookScriptPath(env)), "--previous-notify updated to current scriptPath");
    assert.equal(getAgentsStatus(env).find((a) => a.id === "codex")?.enabled, true);

    // Removing codex hook strips only --previous-notify and preserves codex-computer-use.exe.
    setAgentHookEnabled("codex", false, env);
    const removedCodexLine = readFileSync(codexPath, "utf8").split(/\r?\n/)[0];
    assert.deepStrictEqual(
      JSON.parse(removedCodexLine.replace(/^notify\s*=\s*/, "")),
      ["codex-computer-use.exe", "turn-ended"],
    );
    assert.equal(getAgentsStatus(env).find((a) => a.id === "codex")?.enabled, false);

    const migratedAgy = JSON.parse(readFileSync(agyPath, "utf8")) as {
      hooks?: { Stop?: Array<{ command: string }> };
      [ANTIGRAVITY_HOOK_NAME]?: { Stop?: Array<{ command: string }> };
    };
    assert.deepStrictEqual(migratedAgy.hooks?.Stop, [{ type: "command", command: "existing-hook" }]);
    assert.ok(migratedAgy[ANTIGRAVITY_HOOK_NAME]?.Stop?.[0]?.command.includes(hookScriptPath(env)));
    assert.equal(getAgentsStatus(env).find((a) => a.id === "antigravity")?.enabled, true);

    // Mismatched configPath inside relay script reports enabled=false and self-heals.
    const wrongCfgScript = readFileSync(hookScriptPath(env), "utf8").replace(
      env.configPath.replace(/'/g, platform === "win32" ? "''" : "'\\''"),
      "/nonexistent/other/config.json",
    );
    writeFileSync(hookScriptPath(env), wrongCfgScript, "utf8");
    assert.equal(getAgentsStatus(env).find((a) => a.id === "antigravity")?.enabled, false);
    assert.deepStrictEqual(repairStaleAgentHooks(env), ["antigravity"]);
    assert.equal(getAgentsStatus(env).find((a) => a.id === "antigravity")?.enabled, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// ── 6. Antigravity jump prefers process-name focus over antigravity:// ──────
{
  const agyItem: InboxSessionItem = {
    id: "antigravity-jump-test",
    source: "antigravity",
    sessionId: "conv-1",
    cwd: "D:\\work\\demo",
    project: "demo",
    branch: "main",
    summary: "done",
    transcriptPath: null,
    turnCount: 1,
    createdAt: 100,
    updatedAt: 100,
  };

  // Focuses existing Antigravity window by processNames even when title lacks app/project name.
  const calls1: Array<{ method: string; params: Record<string, unknown> }> = [];
  const externals1: string[] = [];
  await jumpToInboxSession(agyItem, {
    nativeHelper: {
      start() {},
      async stop() {},
      onEvent: () => () => {},
      async request<T>(method: string, params: Record<string, unknown> = {}) {
        calls1.push({ method, params });
        const hasTokens = Array.isArray(params.tokens) && params.tokens.length > 0;
        return { focused: !hasTokens && Array.isArray(params.processNames) } as T;
      },
    } as NativeHelperClient,
    openExternal: async (url) => { externals1.push(url); },
    openPath: async () => "",
  });
  assert.deepStrictEqual(externals1, [], "must not open antigravity:// when process window is focused");
  assert.equal(calls1.length, 2);
  assert.deepStrictEqual(calls1[0].params.processNames, ["antigravity.exe", "antigravity"]);
  assert.deepStrictEqual(calls1[0].params.tokens, ["demo"]);
  assert.deepStrictEqual(calls1[1].params.processNames, ["antigravity.exe", "antigravity"]);
  assert.equal(calls1[1].params.tokens, undefined);

  // Falls back to antigravity:// only when no Antigravity window can be focused.
  const externals2: string[] = [];
  await jumpToInboxSession(agyItem, {
    nativeHelper: {
      start() {},
      async stop() {},
      onEvent: () => () => {},
      async request<T>() { return { focused: false } as T; },
    } as NativeHelperClient,
    openExternal: async (url) => { externals2.push(url); },
    openPath: async () => "",
  });
  assert.deepStrictEqual(externals2, ["antigravity://"]);
}

console.log("agent-inbox tests passed");
