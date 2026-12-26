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
      "  if (-not (Test-Path $configPath)) { exit 0 }",
      "  $cfg = Get-Content -Path $configPath -Raw -Encoding UTF8 | ConvertFrom-Json",
      "  $port = if ($cfg.router -and $cfg.router.port) { [int]$cfg.router.port } else { 4000 }",
      "  $token = if ($cfg.router -and $cfg.router.apiKey) { [string]$cfg.router.apiKey } else { '' }",
      "  if (-not $token) { exit 0 }",
      '  $uri = "http://127.0.0.1:$port/v1/inbox/event"',
      "  if ($Source) {",
      '    $uri = "$uri`?source=$([Uri]::EscapeDataString($Source))"',
      "  }",
      "  $bytes = [System.Text.Encoding]::UTF8.GetBytes($raw)",
      '  $headers = @{ "Authorization" = "Bearer $token"; "X-Heimdall-Token" = $token }',
      '  Invoke-RestMethod -Uri $uri -Method Post -Body $bytes -ContentType "application/json; charset=utf-8" -Headers $headers -TimeoutSec 2 | Out-Null',
      "} catch {",
      "  # Never block the host coding agent.",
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
    'if [ ! -f "$CONFIG_PATH" ]; then exit 0; fi',
    'if [ -z "$PAYLOAD" ] && [ ! -t 0 ]; then PAYLOAD="$(cat)"; fi',
    'if [ -z "$PAYLOAD" ]; then PAYLOAD="{}"; fi',
    "command -v python3 >/dev/null 2>&1 || exit 0",
    'HEIMDALL_CFG="$CONFIG_PATH" HEIMDALL_SRC="$SOURCE" HEIMDALL_PAYLOAD="$PAYLOAD" python3 - <<\'PY\' >/dev/null 2>&1 || true',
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

function fileContainsScript(filePath: string): boolean {
  if (!existsSync(filePath)) return false;
  try {
    const content = readFileSync(filePath, "utf8");
    return content.includes(HOOK_SCRIPT_WIN) || content.includes(HOOK_SCRIPT_UNIX);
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
      enabled: fileContainsScript(copilotPath),
      configPath: copilotPath,
      detail: "Global user-level Stop Hook; no repo files modified.",
    },
    {
      id: "antigravity",
      name: "Antigravity",
      detected: detectAntigravity(env),
      enabled: fileContainsScript(agyPath),
      configPath: agyPath,
      detail: "Global lifecycle Stop Hook; existing hooks preserved.",
    },
    {
      id: "codex",
      name: "Codex CLI",
      detected: detectCodex(env),
      enabled: fileContainsScript(codexPath),
      configPath: codexPath,
      detail: "User-level notify callback; writes .heimdall.bak backup.",
    },
  ];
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

  const hooksObj = root.hooks && typeof root.hooks === "object" && !Array.isArray(root.hooks)
    ? (root.hooks as Record<string, unknown>)
    : {};
  const stopArr = Array.isArray(hooksObj.Stop) ? [...hooksObj.Stop] : [];

  const alreadyInstalled = stopArr.some((entry) => {
    const cmd = typeof (entry as { command?: unknown })?.command === "string"
      ? (entry as { command: string }).command
      : "";
    return cmd.includes(HOOK_SCRIPT_WIN) || cmd.includes(HOOK_SCRIPT_UNIX);
  });

  if (!alreadyInstalled) {
    stopArr.push({
      type: "command",
      command: buildCommandString(scriptPath, "antigravity", env.platform),
      timeout: 5,
    });
  }

  hooksObj.Stop = stopArr;
  root.hooks = hooksObj;
  writeFileSync(filePath, `${JSON.stringify(root, null, 2)}\n`, "utf8");
}

function removeAntigravityHook(env: AgentHookEnv): void {
  const filePath = antigravityHooksPath(env);
  if (!existsSync(filePath)) return;
  const raw = readFileSync(filePath, "utf8");
  if (!raw.trim()) return;
  backupFile(filePath, raw);
  const root = JSON.parse(raw) as Record<string, unknown>;
  const hooksObj = root?.hooks as Record<string, unknown> | undefined;
  if (hooksObj && Array.isArray(hooksObj.Stop)) {
    hooksObj.Stop = hooksObj.Stop.filter((entry) => {
      const cmd = typeof (entry as { command?: unknown })?.command === "string"
        ? (entry as { command: string }).command
        : "";
      return !cmd.includes(HOOK_SCRIPT_WIN) && !cmd.includes(HOOK_SCRIPT_UNIX);
    });
  }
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

  const notifyLine = env.platform === "win32"
    ? `notify = ["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "${scriptPath.replace(/\\/g, "\\\\")}", "-Source", "codex", "-PayloadArg"]`
    : `notify = ["${scriptPath.replace(/\\/g, "\\\\")}", "codex"]`;

  const lines = existing ? existing.split(/\r?\n/) : [];
  const firstSectionIndex = lines.findIndex((line) => line.trimStart().startsWith("["));
  const searchLimit = firstSectionIndex === -1 ? lines.length : firstSectionIndex;

  let replaced = false;
  for (let i = 0; i < searchLimit; i += 1) {
    if (/^notify\s*=/.test(lines[i].trimStart())) {
      lines[i] = notifyLine;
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
  const filtered = raw.split(/\r?\n/).filter((line) => !isHeimdallNotifyLine(line));
  const output = filtered.join("\n").replace(/^\n+|\n+$/g, "");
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
