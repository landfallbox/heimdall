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
  antigravityHooksPath,
  codexConfigPath,
  copilotHookPath,
  getAgentsStatus,
  hookScriptPath,
  isIsolatedInboxMode,
  setAgentHookEnabled,
  type AgentHookEnv,
} from "../gui/electron/agent-hooks.ts";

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
    assert.ok(existsSync(`${agyPath}.heimdall.bak`), `agy backup exists for ${platform}`);
    assert.ok(existsSync(`${codexPath}.heimdall.bak`), `codex backup exists for ${platform}`);

    const agyAfterInstall = JSON.parse(readFileSync(agyPath, "utf8")) as { hooks: { Stop: Array<{ command: string }> } };
    assert.equal(agyAfterInstall.hooks.Stop.length, 2, "idempotent AGY hook must not duplicate");
    assert.equal(agyAfterInstall.hooks.Stop[0].command, "existing-hook", "existing AGY hook preserved");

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
    const agyAfterRemove = JSON.parse(readFileSync(agyPath, "utf8")) as { hooks: { Stop: Array<{ command: string }> } };
    assert.equal(agyAfterRemove.hooks.Stop.length, 1);
    assert.equal(agyAfterRemove.hooks.Stop[0].command, "existing-hook");

    const codexAfterRemove = readFileSync(codexPath, "utf8");
    assert.equal(codexAfterRemove.includes("heimdall-inbox-hook"), false);
    assert.ok(codexAfterRemove.includes('model = "gpt-5"'));
    assert.ok(codexAfterRemove.includes("[mcp]"));

    const statusDisabled = getAgentsStatus(env);
    assert.equal(statusDisabled.every((a) => !a.enabled), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

console.log("agent-inbox tests passed");
