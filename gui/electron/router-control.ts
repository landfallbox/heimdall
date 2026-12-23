export type RouterControlMessage =
  | { type: "router_ready" }
  | {
      type: "config-reloaded";
      requestId: string;
      ok: true;
      applied: boolean;
      configRevision: string;
      restartRequired: boolean;
      restartFields: string[];
    }
  | { type: "config-reload-failed"; requestId: string; ok: false; error: string }
  | { type: "inbox-updated" };

export type MainToRouterMessage =
  | { type: "reload-config"; requestId: string }
  | { type: "shutdown" };

export function serializeRouterControlMessage(message: MainToRouterMessage): string {
  return `${JSON.stringify(message)}\n`;
}

export function parseRouterControlLine(line: string): RouterControlMessage | null {
  const trimmed = line.trim();
  if (!trimmed) {
    return null;
  }
  try {
    const parsed = JSON.parse(trimmed) as { type?: unknown };
    if (!parsed || typeof parsed !== "object" || typeof parsed.type !== "string") {
      return null;
    }
    if (parsed.type === "router_ready") {
      return { type: "router_ready" };
    }
    if (parsed.type === "inbox-updated") {
      return { type: "inbox-updated" };
    }
    if (parsed.type === "config-reloaded") {
      const message = parsed as any;
      return {
        type: "config-reloaded",
        requestId: String(message.requestId || ""),
        ok: true,
        applied: message.applied === true,
        configRevision: String(message.configRevision || ""),
        restartRequired: message.restartRequired === true,
        restartFields: Array.isArray(message.restartFields) ? message.restartFields.map(String) : [],
      };
    }
    if (parsed.type === "config-reload-failed") {
      const message = parsed as any;
      return {
        type: "config-reload-failed",
        requestId: String(message.requestId || ""),
        ok: false,
        error: String(message.error || ""),
      };
    }
    return null;
  } catch {
    return null;
  }
}

export class NdjsonLineBuffer {
  private buffer = "";

  push(chunk: string): string[] {
    this.buffer += chunk;
    const lines = this.buffer.split(/\r?\n/);
    this.buffer = lines.pop() || "";
    return lines.filter((line) => line.trim().length > 0);
  }
}
