import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export type AgentHookId = "copilot" | "antigravity" | "codex";

export interface AgentHookInfo {
  id: AgentHookId;
  name: string;
  detected: boolean;
  enabled: boolean;
  configPath: string;
  detail: string;
}

export interface AgentHookEnv {
  homeDir: string;
  dataDir: string;
  configPath: string;
  platform: NodeJS.Platform;
  localAppData?: string;
  appData?: string;
}

export const HOOK_SCRIPT_WIN = "heimdall-inbox-hook.ps1";
export const HOOK_SCRIPT_UNIX = "heimdall-inbox-hook.sh";
export const COPILOT_HOOK_FILE = "heimdall-inbox.json";
export const ANTIGRAVITY_HOOK_NAME = "heimdall-inbox";

export function isIsolatedInboxMode(isPackaged: boolean, env: NodeJS.ProcessEnv = process.env): boolean {
  return !isPackaged
    || Boolean(env.ROUTER_CONFIG)
    || Boolean(env.HEIMDALL_USER_DATA_DIR)
    || Boolean(env.HEIMDALL_DATA_DIR);
}

export function defaultHookEnv(dataDir: string, configPath: string): AgentHookEnv {
  return {
    homeDir: homedir(),
    dataDir,
    configPath,
    platform: process.platform,
    localAppData: process.env.LOCALAPPDATA,
    appData: process.env.APPDATA,
  };
}

export function hookScriptName(platform: NodeJS.Platform): string {
  return platform === "win32" ? HOOK_SCRIPT_WIN : HOOK_SCRIPT_UNIX;
}

export function hookScriptPath(env: AgentHookEnv): string {
  return join(env.dataDir, hookScriptName(env.platform));
}

export function copilotHookPath(env: AgentHookEnv): string {
  return join(env.homeDir, ".copilot", "hooks", COPILOT_HOOK_FILE);
}

export function antigravityHooksPath(env: AgentHookEnv): string {
  return join(env.homeDir, ".gemini", "config", "hooks.json");
}

export function codexConfigPath(env: AgentHookEnv): string {
  return join(env.homeDir, ".codex", "config.toml");
}

function escapePowerShellSingleQuoted(value: string): string {
  return value.replace(/'/g, "''");
}

function escapeShellSingleQuoted(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function writeHookRelayScript(env: AgentHookEnv): string {
  mkdirSync(env.dataDir, { recursive: true });
  const scriptPath = hookScriptPath(env);

  if (env.platform === "win32") {
    const escapedConfig = escapePowerShellSingleQuoted(env.configPath);
    const script = [
      "param(",
      '  [string]$Source = "",',
      '  [string]$PayloadArg = ""',
      ")",
      "$ErrorActionPreference = 'SilentlyContinue'",
      "try {",
      "  [Console]::InputEncoding = [System.Text.Encoding]::UTF8",
      '  $raw = ""',
      '  if ($PayloadArg -and $PayloadArg.Trim().StartsWith("{")) {',
      "    $raw = $PayloadArg",
      "  } elseif ([Console]::IsInputRedirected) {",
      "    $raw = [Console]::In.ReadToEnd()",
      "  }",
      '  if (-not $raw -or -not $raw.Trim()) {',
      '    $raw = "{}"',
      "  }",
      `  $configPath = '${escapedConfig}'`,
      "  if (Test-Path $configPath) {",
      "    $cfg = Get-Content -Path $configPath -Raw -Encoding UTF8 | ConvertFrom-Json",
      "    $port = if ($cfg.router -and $cfg.router.port) { [int]$cfg.router.port } else { 4000 }",
      "    $token = if ($cfg.router -and $cfg.router.apiKey) { [string]$cfg.router.apiKey } else { '' }",
      "    if ($token) {",
      '      $uri = "http://127.0.0.1:$port/v1/inbox/event"',
      "      if ($Source) {",
      '        $uri = "$uri`?source=$([Uri]::EscapeDataString($Source))"',
      "      }",
      "      $bytes = [System.Text.Encoding]::UTF8.GetBytes($raw)",
      '      $headers = @{ "Authorization" = "Bearer $token"; "X-Heimdall-Token" = $token }',
      '      Invoke-RestMethod -Uri $uri -Method Post -Body $bytes -ContentType "application/json; charset=utf-8" -Headers $headers -TimeoutSec 2 | Out-Null',
      "    }",
      "  }",
      "} catch {",
      "  # Never block the host coding agent.",
      "}",
      'if ($Source -eq "antigravity") {',
      '  [Console]::Out.Write("{}")',
      "}",
      "exit 0",
      "",
    ].join("\r\n");
    writeFileSync(scriptPath, script, "utf8");
    return scriptPath;
  }

  const escapedConfig = escapeShellSingleQuoted(env.configPath);
  const script = [
    "#!/bin/sh",
    'SOURCE="${1:-}"',
    'PAYLOAD="${2:-}"',
    `CONFIG_PATH=${escapedConfig}`,
    'if [ -f "$CONFIG_PATH" ] && command -v python3 >/dev/null 2>&1; then',
    '  if [ -z "$PAYLOAD" ] && [ ! -t 0 ]; then PAYLOAD="$(cat)"; fi',
    '  if [ -z "$PAYLOAD" ]; then PAYLOAD="{}"; fi',
    '  HEIMDALL_CFG="$CONFIG_PATH" HEIMDALL_SRC="$SOURCE" HEIMDALL_PAYLOAD="$PAYLOAD" python3 - <<\'PY\' >/dev/null 2>&1 || true',
    "import json, os, urllib.parse, urllib.request",
    'cfg_path = os.environ.get("HEIMDALL_CFG", "")',
    'src = os.environ.get("HEIMDALL_SRC", "")',
    'payload = os.environ.get("HEIMDALL_PAYLOAD", "{}") or "{}"',
    "try:",
    '    with open(cfg_path, "r", encoding="utf-8") as f:',
    "        cfg = json.load(f)",
    '    router = cfg.get("router") or {}',
    '    port = int(router.get("port") or 4000)',
    '    token = str(router.get("apiKey") or "").strip()',
    "    if not token:",
    "        raise SystemExit(0)",
    '    url = f"http://127.0.0.1:{port}/v1/inbox/event"',
    "    if src:",
    '        url += "?source=" + urllib.parse.quote(src, safe="")',
    '    req = urllib.request.Request(url, data=payload.encode("utf-8"), method="POST")',
    '    req.add_header("Content-Type", "application/json; charset=utf-8")',
    '    req.add_header("Authorization", f"Bearer {token}")',
    '    req.add_header("X-Heimdall-Token", token)',
    "    urllib.request.urlopen(req, timeout=2).read()",
    "except Exception:",
    "    pass",
    "PY",
    "fi",
    'if [ "$SOURCE" = "antigravity" ]; then',
    "  printf '{}'",
    "fi",
    "exit 0",
    "",
  ].join("\n");
  writeFileSync(scriptPath, script, "utf8");
  try {
    chmodSync(scriptPath, 0o755);
  } catch {
    // Ignore chmod failures on filesystems that don't support POSIX modes.
  }
  return scriptPath;
}

function detectCopilot(env: AgentHookEnv): boolean {
  if (existsSync(join(env.homeDir, ".copilot"))) return true;
  if (env.platform === "win32") {
    if (env.localAppData && existsSync(join(env.localAppData, "Programs", "Microsoft VS Code"))) return true;
    if (env.appData && existsSync(join(env.appData, "Code"))) return true;
  } else if (env.platform === "darwin") {
    if (existsSync(join(env.homeDir, "Library", "Application Support", "Code"))) return true;
    if (existsSync("/Applications/Visual Studio Code.app")) return true;
  }
  return false;
}

function detectAntigravity(env: AgentHookEnv): boolean {
  if (existsSync(join(env.homeDir, ".gemini", "antigravity"))) return true;
  if (existsSync(join(env.homeDir, ".gemini"))) return true;
  if (env.platform === "win32" && env.localAppData) {
    if (existsSync(join(env.localAppData, "agy", "bin", "agy.exe"))) return true;
    if (existsSync(join(env.localAppData, "Programs", "Antigravity"))) return true;
  } else if (env.platform === "darwin") {
    if (existsSync("/Applications/Antigravity.app")) return true;
  }
  return false;
}

function detectCodex(env: AgentHookEnv): boolean {
  return existsSync(join(env.homeDir, ".codex"));
}

function isHeimdallHookCommand(cmd: string): boolean {
  return cmd.includes(HOOK_SCRIPT_WIN) || cmd.includes(HOOK_SCRIPT_UNIX);
}

function normalizePathText(value: string, platform: NodeJS.Platform): string {
  const unescaped = value.replace(/\\\\/g, "\\");
  return platform === "win32" ? unescaped.toLowerCase() : unescaped;
}

function textReferencesCurrentScript(text: string, env: AgentHookEnv): boolean {
  const expected = normalizePathText(hookScriptPath(env), env.platform);
  return normalizePathText(text, env.platform).includes(expected);
}

function hookScriptMatchesConfig(env: AgentHookEnv): boolean {
  const scriptPath = hookScriptPath(env);
  if (!existsSync(scriptPath)) return false;
  try {
    const content = readFileSync(scriptPath, "utf8");
    const expectedCfg = env.platform === "win32"
      ? `'${escapePowerShellSingleQuoted(env.configPath)}'`
      : escapeShellSingleQuoted(env.configPath);
    return normalizePathText(content, env.platform).includes(
      normalizePathText(expectedCfg, env.platform),
    );
  } catch {
    return false;
  }
}

function fileContainsAnyHeimdallScript(filePath: string): boolean {
  if (!existsSync(filePath)) return false;
  try {
    return isHeimdallHookCommand(readFileSync(filePath, "utf8"));
  } catch {
    return false;
  }
}

function parseJsonObjectSafe(filePath: string): Record<string, unknown> | null {
  if (!existsSync(filePath)) return null;
  try {
    const raw = readFileSync(filePath, "utf8");
    if (!raw.trim()) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function stopEntriesOf(container: unknown): unknown[] {
  if (!container || typeof container !== "object" || Array.isArray(container)) return [];
  const stop = (container as Record<string, unknown>).Stop;
  return Array.isArray(stop) ? stop : [];
}

function entryCommand(entry: unknown): string {
  return typeof (entry as { command?: unknown })?.command === "string"
    ? (entry as { command: string }).command
    : "";
}

function isCopilotHookActive(filePath: string, env: AgentHookEnv): boolean {
  if (!existsSync(filePath) || !hookScriptMatchesConfig(env)) return false;
  try {
    return textReferencesCurrentScript(readFileSync(filePath, "utf8"), env);
  } catch {
    return false;
  }
}

function isAntigravityHookActive(filePath: string, env: AgentHookEnv): boolean {
  if (!hookScriptMatchesConfig(env)) return false;
  const root = parseJsonObjectSafe(filePath);
  if (!root) return false;
  const namedStop = stopEntriesOf(root[ANTIGRAVITY_HOOK_NAME]);
  return namedStop.some((entry) => textReferencesCurrentScript(entryCommand(entry), env));
}

function isAntigravityHookStale(filePath: string, env: AgentHookEnv): boolean {
  if (isAntigravityHookActive(filePath, env)) return false;
  const root = parseJsonObjectSafe(filePath);
  if (!root) return false;
  const legacyStop = stopEntriesOf(root.hooks);
  const namedStop = stopEntriesOf(root[ANTIGRAVITY_HOOK_NAME]);
  return [...legacyStop, ...namedStop].some((entry) => isHeimdallHookCommand(entryCommand(entry)));
}

function parseTomlNotifyArray(line: string): string[] | null {
  const trimmed = line.trim();
  const match = trimmed.match(/^notify\s*=\s*(\[.*\])$/);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[1]) as unknown;
    if (Array.isArray(parsed) && parsed.every((item) => typeof item === "string")) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

function buildCodexNotifyArgs(scriptPath: string, platform: NodeJS.Platform): string[] {
  return platform === "win32"
    ? ["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", scriptPath, "-Source", "codex", "-PayloadArg"]
    : [scriptPath, "codex"];
}

function codexNotifyHeimdallCommand(line: string): string | null {
  const arr = parseTomlNotifyArray(line);
  if (!arr) {
    return isHeimdallNotifyLine(line) ? line : null;
  }
  const prevIdx = arr.indexOf("--previous-notify");
  if (prevIdx !== -1 && prevIdx + 1 < arr.length) {
    const prevRaw = arr[prevIdx + 1];
    return isHeimdallHookCommand(prevRaw) ? prevRaw : null;
  }
  const joined = arr.join(" ");
  return isHeimdallHookCommand(joined) ? joined : null;
}

function isCodexHookActive(filePath: string, env: AgentHookEnv): boolean {
  if (!existsSync(filePath) || !hookScriptMatchesConfig(env)) return false;
  try {
    const content = readFileSync(filePath, "utf8");
    const lines = content.split(/\r?\n/);
    const firstSectionIndex = lines.findIndex((line) => line.trimStart().startsWith("["));
    const searchLimit = firstSectionIndex === -1 ? lines.length : firstSectionIndex;
    for (let i = 0; i < searchLimit; i += 1) {
      const cmd = codexNotifyHeimdallCommand(lines[i]);
      if (cmd !== null) {
        return textReferencesCurrentScript(cmd, env);
      }
    }
    return false;
  } catch {
    return false;
  }
}

function isCodexHookStale(filePath: string, env: AgentHookEnv): boolean {
  if (!existsSync(filePath) || isCodexHookActive(filePath, env)) return false;
  try {
    const content = readFileSync(filePath, "utf8");
    const lines = content.split(/\r?\n/);
    const firstSectionIndex = lines.findIndex((line) => line.trimStart().startsWith("["));
    const searchLimit = firstSectionIndex === -1 ? lines.length : firstSectionIndex;
    for (let i = 0; i < searchLimit; i += 1) {
      if (codexNotifyHeimdallCommand(lines[i]) !== null) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

export function getAgentsStatus(env: AgentHookEnv): AgentHookInfo[] {
  const copilotPath = copilotHookPath(env);
  const agyPath = antigravityHooksPath(env);
  const codexPath = codexConfigPath(env);

  return [
    {
      id: "copilot",
      name: "VS Code / Copilot",
      detected: detectCopilot(env),
      enabled: isCopilotHookActive(copilotPath, env),
      configPath: copilotPath,
      detail: "Global user-level Stop Hook; no repo files modified.",
    },
    {
      id: "antigravity",
      name: "Antigravity",
      detected: detectAntigravity(env),
      enabled: isAntigravityHookActive(agyPath, env),
      configPath: agyPath,
      detail: "Global lifecycle Stop Hook; existing hooks preserved.",
    },
    {
      id: "codex",
      name: "Codex CLI",
      detected: detectCodex(env),
      enabled: isCodexHookActive(codexPath, env),
      configPath: codexPath,
      detail: "User-level notify callback; writes .heimdall.bak backup.",
    },
  ];
}

export function repairStaleAgentHooks(env: AgentHookEnv): AgentHookId[] {
  const repaired: AgentHookId[] = [];
  const copilotPath = copilotHookPath(env);
  if (fileContainsAnyHeimdallScript(copilotPath) && !isCopilotHookActive(copilotPath, env)) {
    installCopilotHook(env);
    repaired.push("copilot");
  }
  const agyPath = antigravityHooksPath(env);
  if (isAntigravityHookStale(agyPath, env)) {
    installAntigravityHook(env);
    repaired.push("antigravity");
  }
  const codexPath = codexConfigPath(env);
  if (isCodexHookStale(codexPath, env)) {
    installCodexHook(env);
    repaired.push("codex");
  }
  return repaired;
}

function backupFile(filePath: string, content: string): void {
  const bakPath = `${filePath}.heimdall.bak`;
  try {
    writeFileSync(bakPath, content, "utf8");
  } catch {
    // Best-effort backup.
  }
}

function buildCommandString(scriptPath: string, source: AgentHookId, platform: NodeJS.Platform): string {
  if (platform === "win32") {
    return `powershell.exe -NoProfile -ExecutionPolicy Bypass -File "${scriptPath}" -Source ${source}`;
  }
  return `"${scriptPath}" ${source}`;
}

function installCopilotHook(env: AgentHookEnv): void {
  const scriptPath = writeHookRelayScript(env);
  const filePath = copilotHookPath(env);
  mkdirSync(dirname(filePath), { recursive: true });
  if (existsSync(filePath)) {
    backupFile(filePath, readFileSync(filePath, "utf8"));
  }
  const cmd = buildCommandString(scriptPath, "copilot", env.platform);
  const entry: Record<string, unknown> = {
    type: "command",
    command: cmd,
    timeout: 5,
  };
  if (env.platform === "win32") {
    entry.windows = cmd;
  }
  const payload = {
    version: 1,
    hooks: {
      Stop: [entry],
    },
  };
  writeFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
}

function removeCopilotHook(env: AgentHookEnv): void {
  const filePath = copilotHookPath(env);
  if (existsSync(filePath)) {
    unlinkSync(filePath);
  }
}

function stripHeimdallStopEntries(
  root: Record<string, unknown>,
  topKey: string,
): void {
  const group = root[topKey];
  if (!group || typeof group !== "object" || Array.isArray(group)) return;
  const obj = group as Record<string, unknown>;
  if (!Array.isArray(obj.Stop)) return;
  const remaining = obj.Stop.filter((entry) => !isHeimdallHookCommand(entryCommand(entry)));
  if (remaining.length > 0) {
    obj.Stop = remaining;
  } else {
    delete obj.Stop;
  }
  if (Object.keys(obj).length === 0) {
    delete root[topKey];
  } else {
    root[topKey] = obj;
  }
}

function installAntigravityHook(env: AgentHookEnv): void {
  const scriptPath = writeHookRelayScript(env);
  const filePath = antigravityHooksPath(env);
  mkdirSync(dirname(filePath), { recursive: true });

  let root: Record<string, unknown> = {};
  if (existsSync(filePath)) {
    const raw = readFileSync(filePath, "utf8");
    backupFile(filePath, raw);
    if (raw.trim()) {
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("Existing hooks.json root must be a JSON object.");
      }
      root = parsed as Record<string, unknown>;
    }
  }

  // Migrate away from legacy top-level "hooks.Stop" entries written by older Heimdall builds.
  stripHeimdallStopEntries(root, "hooks");

  const existingNamed = root[ANTIGRAVITY_HOOK_NAME];
  const hookObj = existingNamed && typeof existingNamed === "object" && !Array.isArray(existingNamed)
    ? ({ ...(existingNamed as Record<string, unknown>) })
    : {};
  const stopArr = Array.isArray(hookObj.Stop)
    ? hookObj.Stop.filter((entry) => !isHeimdallHookCommand(entryCommand(entry)))
    : [];

  stopArr.push({
    type: "command",
    command: buildCommandString(scriptPath, "antigravity", env.platform),
    timeout: 5,
  });

  hookObj.Stop = stopArr;
  root[ANTIGRAVITY_HOOK_NAME] = hookObj;
  writeFileSync(filePath, `${JSON.stringify(root, null, 2)}\n`, "utf8");
}

function removeAntigravityHook(env: AgentHookEnv): void {
  const filePath = antigravityHooksPath(env);
  if (!existsSync(filePath)) return;
  const raw = readFileSync(filePath, "utf8");
  if (!raw.trim()) return;
  backupFile(filePath, raw);
  const root = JSON.parse(raw) as Record<string, unknown>;
  stripHeimdallStopEntries(root, "hooks");
  stripHeimdallStopEntries(root, ANTIGRAVITY_HOOK_NAME);
  writeFileSync(filePath, `${JSON.stringify(root, null, 2)}\n`, "utf8");
}

function isHeimdallNotifyLine(line: string): boolean {
  const trimmed = line.trimStart();
  return trimmed.startsWith("notify")
    && /^notify\s*=/.test(trimmed)
    && (trimmed.includes(HOOK_SCRIPT_WIN) || trimmed.includes(HOOK_SCRIPT_UNIX));
}

function installCodexHook(env: AgentHookEnv): void {
  const scriptPath = writeHookRelayScript(env);
  const filePath = codexConfigPath(env);
  mkdirSync(dirname(filePath), { recursive: true });

  let existing = "";
  if (existsSync(filePath)) {
    existing = readFileSync(filePath, "utf8");
    backupFile(filePath, existing);
  }

  const notifyArgs = buildCodexNotifyArgs(scriptPath, env.platform);
  const notifyLine = `notify = ${JSON.stringify(notifyArgs)}`;

  const lines = existing ? existing.split(/\r?\n/) : [];
  const firstSectionIndex = lines.findIndex((line) => line.trimStart().startsWith("["));
  const searchLimit = firstSectionIndex === -1 ? lines.length : firstSectionIndex;

  let replaced = false;
  for (let i = 0; i < searchLimit; i += 1) {
    if (/^notify\s*=/.test(lines[i].trimStart())) {
      const arr = parseTomlNotifyArray(lines[i]);
      const prevIdx = arr ? arr.indexOf("--previous-notify") : -1;
      // Preserve third-party wrappers (e.g. Codex Desktop's codex-computer-use.exe) by updating only --previous-notify.
      if (arr && prevIdx !== -1 && prevIdx + 1 < arr.length) {
        const updated = [...arr];
        updated[prevIdx + 1] = JSON.stringify(notifyArgs);
        lines[i] = `notify = ${JSON.stringify(updated)}`;
      } else {
        lines[i] = notifyLine;
      }
      replaced = true;
      break;
    }
  }
  if (!replaced) {
    lines.unshift(notifyLine);
  }
  const output = lines.join("\n").replace(/\n*$/, "\n");
  writeFileSync(filePath, output, "utf8");
}

function removeCodexHook(env: AgentHookEnv): void {
  const filePath = codexConfigPath(env);
  if (!existsSync(filePath)) return;
  const raw = readFileSync(filePath, "utf8");
  backupFile(filePath, raw);
  const lines = raw.split(/\r?\n/);
  const firstSectionIndex = lines.findIndex((line) => line.trimStart().startsWith("["));
  const searchLimit = firstSectionIndex === -1 ? lines.length : firstSectionIndex;
  const outputLines: string[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (i < searchLimit && /^notify\s*=/.test(line.trimStart())) {
      const arr = parseTomlNotifyArray(line);
      const prevIdx = arr ? arr.indexOf("--previous-notify") : -1;
      if (arr && prevIdx !== -1 && prevIdx + 1 < arr.length && isHeimdallHookCommand(arr[prevIdx + 1])) {
        const stripped = [...arr.slice(0, prevIdx), ...arr.slice(prevIdx + 2)];
        outputLines.push(`notify = ${JSON.stringify(stripped)}`);
        continue;
      }
      if (isHeimdallNotifyLine(line)) {
        continue;
      }
    }
    outputLines.push(line);
  }

  const output = outputLines.join("\n").replace(/^\n+|\n+$/g, "");
  writeFileSync(filePath, output ? `${output}\n` : "", "utf8");
}

export function setAgentHookEnabled(
  agent: AgentHookId,
  enabled: boolean,
  env: AgentHookEnv,
): AgentHookInfo[] {
  if (agent === "copilot") {
    if (enabled) installCopilotHook(env);
    else removeCopilotHook(env);
  } else if (agent === "antigravity") {
    if (enabled) installAntigravityHook(env);
    else removeAntigravityHook(env);
  } else if (agent === "codex") {
    if (enabled) installCodexHook(env);
    else removeCodexHook(env);
  } else {
    throw new Error(`Unknown agent hook: ${String(agent)}`);
  }
  return getAgentsStatus(env);
}
