import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  DEFAULT_INBOX_SUMMARY,
  INBOX_FILE_NAME,
  MAX_INBOX_ITEMS,
  cleanInboxSummary,
  normalizeInboxSource,
  projectNameFromCwd,
  type InboxSessionItem,
  type IncomingInboxEvent,
} from "../../src/shared/inbox.ts";

function parseHeadText(text: string): string | null {
  const trimmed = text.trim();
  if (trimmed.startsWith("ref: refs/heads/")) {
    const branch = trimmed.slice("ref: refs/heads/".length).trim();
    return branch || null;
  }
  return trimmed.length >= 7 ? trimmed.slice(0, 7) : null;
}

export function detectGitBranch(cwd: string): string | null {
  let cur = String(cwd || "").trim();
  if (!cur) {
    return null;
  }
  for (let i = 0; i < 8; i += 1) {
    const dotGit = join(cur, ".git");
    if (existsSync(dotGit)) {
      try {
        const stat = readFileSync(join(dotGit, "HEAD"), "utf8");
        return parseHeadText(stat);
      } catch {
        try {
          const content = readFileSync(dotGit, "utf8");
          const line = content.split(/\r?\n/).find((l) => l.startsWith("gitdir:"));
          if (!line) return null;
          const gitdir = line.slice("gitdir:".length).trim();
          const headPath = /^([a-zA-Z]:[\\/]|\/)/.test(gitdir) ? join(gitdir, "HEAD") : join(cur, gitdir, "HEAD");
          return parseHeadText(readFileSync(headPath, "utf8"));
        } catch {
          return null;
        }
      }
    }
    const parent = dirname(cur);
    if (!parent || parent === cur) {
      break;
    }
    cur = parent;
  }
  return null;
}

export function computeInboxSessionKey(
  source: string,
  sessionId: string,
  cwd: string,
  fallbackTs: number,
): string {
  const sid = sessionId.trim();
  const normalizedCwd = cwd.trim().toLowerCase();
  const raw = sid
    ? `${source}|sid:${sid}`
    : normalizedCwd
      ? `${source}|cwd:${normalizedCwd}`
      : `${source}|ts:${fallbackTs}`;
  const digest = createHash("sha256").update(raw, "utf8").digest("hex");
  return `${source}-${digest.slice(0, 12)}`;
}

export function upsertInboxItem(
  items: InboxSessionItem[],
  event: IncomingInboxEvent,
  ts = Math.floor(Date.now() / 1000),
): { items: InboxSessionItem[]; item: InboxSessionItem } {
  const next = items.map((entry) => ({ ...entry }));
  const source = normalizeInboxSource(event.source);
  const sessionId = String(event.sessionId || "").trim();
  const cwd = String(event.cwd || "").trim();
  const id = computeInboxSessionKey(source, sessionId, cwd, ts);
  const summary = cleanInboxSummary(event.summary);
  const branch = cwd ? detectGitBranch(cwd) : null;
  const project = projectNameFromCwd(cwd);
  const transcriptPath = event.transcriptPath ?? null;

  const existing = next.find((entry) => entry.id === id);
  let item: InboxSessionItem;
  if (existing) {
    existing.updatedAt = ts;
    existing.turnCount += 1;
    if (cwd) {
      existing.cwd = cwd;
      existing.project = project;
    }
    if (branch) {
      existing.branch = branch;
    }
    if (summary) {
      existing.summary = summary;
    }
    if (transcriptPath !== null) {
      existing.transcriptPath = transcriptPath;
    }
    item = existing;
  } else {
    item = {
      id,
      source,
      sessionId,
      cwd,
      project,
      branch,
      summary: summary || DEFAULT_INBOX_SUMMARY,
      transcriptPath,
      turnCount: 1,
      createdAt: ts,
      updatedAt: ts,
    };
    next.push(item);
  }

  if (next.length > MAX_INBOX_ITEMS) {
    next.splice(0, next.length - MAX_INBOX_ITEMS);
  }
  return { items: next, item };
}

export function inboxStorePath(dataDir: string): string {
  return join(dataDir, INBOX_FILE_NAME);
}

export function readInboxSessionsFromFile(dataDir: string): InboxSessionItem[] {
  const filePath = inboxStorePath(dataDir);
  try {
    const raw = readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as { items?: unknown };
    const items = Array.isArray(parsed?.items) ? (parsed.items as InboxSessionItem[]) : [];
    const sorted = [...items].sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    return sorted.length > MAX_INBOX_ITEMS ? sorted.slice(sorted.length - MAX_INBOX_ITEMS) : sorted;
  } catch {
    return [];
  }
}

export function writeInboxSessionsAtomic(dataDir: string, items: InboxSessionItem[]): void {
  const filePath = inboxStorePath(dataDir);
  mkdirSync(dirname(filePath), { recursive: true });
  const tempPath = join(dirname(filePath), `.${INBOX_FILE_NAME}.${process.pid}.${Date.now()}.tmp`);
  const content = `${JSON.stringify({ items }, null, 2)}\n`;
  try {
    writeFileSync(tempPath, content, "utf8");
    renameSync(tempPath, filePath);
  } catch (error) {
    try {
      unlinkSync(tempPath);
    } catch {
      // Ignore cleanup failures.
    }
    throw error;
  }
}
