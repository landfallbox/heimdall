export type InboxSource = "copilot" | "antigravity" | "codex" | string;

export type CapsulePosition = {
  x: number;
  y: number;
};

export type NormalizedInboxConfig = {
  enabled: boolean;
  hotkeyEnabled: boolean;
  capsuleEnabled: boolean;
  hotkey: string;
  agentsAutoInitialized: boolean;
  capsulePosition: CapsulePosition | null;
};

export type InboxSessionItem = {
  id: string;
  source: InboxSource;
  sessionId: string;
  cwd: string;
  project: string;
  branch: string | null;
  summary: string;
  transcriptPath: string | null;
  turnCount: number;
  createdAt: number;
  updatedAt: number;
};

export type IncomingInboxEvent = {
  source?: string;
  sessionId?: string;
  cwd?: string;
  summary?: string;
  transcriptPath?: string | null;
};

export const INBOX_FILE_NAME = "inbox-sessions.json";
export const MAX_INBOX_ITEMS = 100;
export const DEFAULT_INBOX_HOTKEY = "Ctrl+Shift+Y";
export const MAX_INBOX_SUMMARY_CHARS = 90;
export const DEFAULT_INBOX_SUMMARY = "会话已完成，点击查看";
export const DEFAULT_INBOX_PROJECT = "未知项目";

export const DEFAULT_INBOX_CONFIG: NormalizedInboxConfig = {
  enabled: true,
  hotkeyEnabled: true,
  capsuleEnabled: false,
  hotkey: DEFAULT_INBOX_HOTKEY,
  agentsAutoInitialized: false,
  capsulePosition: null,
};

export function normalizeCapsulePosition(value: unknown): CapsulePosition | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const candidate = value as Record<string, unknown>;
  const x = typeof candidate.x === "number" ? candidate.x : Number.NaN;
  const y = typeof candidate.y === "number" ? candidate.y : Number.NaN;
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    return null;
  }
  return { x: Math.round(x), y: Math.round(y) };
}

export function enforceMinimumInboxEntry(config: {
  hotkeyEnabled: boolean;
  capsuleEnabled: boolean;
}): { hotkeyEnabled: boolean; capsuleEnabled: boolean } {
  if (!config.hotkeyEnabled && !config.capsuleEnabled) {
    return { hotkeyEnabled: true, capsuleEnabled: false };
  }
  return config;
}

export function normalizeInboxConfig(value: unknown): NormalizedInboxConfig {
  const obj = value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
  const enabled = obj.enabled !== false;
  const rawHotkeyEnabled = obj.hotkeyEnabled !== false;
  const rawCapsuleEnabled = obj.capsuleEnabled === true;
  const guarded = enforceMinimumInboxEntry({
    hotkeyEnabled: rawHotkeyEnabled,
    capsuleEnabled: rawCapsuleEnabled,
  });
  const rawHotkey = typeof obj.hotkey === "string" ? obj.hotkey.trim() : "";
  return {
    enabled,
    hotkeyEnabled: guarded.hotkeyEnabled,
    capsuleEnabled: guarded.capsuleEnabled,
    hotkey: rawHotkey || DEFAULT_INBOX_HOTKEY,
    agentsAutoInitialized: obj.agentsAutoInitialized === true,
    capsulePosition: normalizeCapsulePosition(obj.capsulePosition),
  };
}

export function normalizeInboxSource(raw: string | undefined): string {
  const s = String(raw || "").trim().toLowerCase();
  if (s.includes("copilot") || s.includes("vscode")) {
    return "copilot";
  }
  if (s.includes("antigravity") || s === "agy" || s.includes("gemini")) {
    return "antigravity";
  }
  if (s.includes("codex")) {
    return "codex";
  }
  return s || "custom";
}

export function projectNameFromCwd(cwd: string): string {
  const trimmed = String(cwd || "").trim().replace(/[\\/]+$/g, "");
  if (!trimmed) {
    return DEFAULT_INBOX_PROJECT;
  }
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || trimmed;
}

export function cleanInboxSummary(raw: string | undefined): string {
  const lines = String(raw || "").split(/\r?\n/);
  const single = lines.map((l) => l.trim()).find((l) => l && !l.startsWith("```")) || "";
  const cleaned = single.replace(/^[#\-*>`\s]+/g, "").trim();
  const chars = Array.from(cleaned);
  if (chars.length > MAX_INBOX_SUMMARY_CHARS) {
    return `${chars.slice(0, MAX_INBOX_SUMMARY_CHARS).join("")}…`;
  }
  return cleaned;
}
