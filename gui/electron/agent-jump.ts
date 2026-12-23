import type { InboxSessionItem } from "../../src/shared/inbox.ts";
import type { NativeHelperClient } from "./native-helper.ts";

export interface AgentJumpDeps {
  nativeHelper: NativeHelperClient | null;
  openExternal(url: string): Promise<void>;
  openPath(path: string): Promise<string>;
}

function toVsCodeFileUri(cwd: string): string {
  const normalized = cwd.replace(/\\/g, "/").replace(/^\/+/, "");
  return `vscode://file/${normalized}`;
}

async function tryFocusWindow(
  nativeHelper: NativeHelperClient | null,
  params: { tokens: string[]; match: "any" | "all" },
): Promise<boolean> {
  if (!nativeHelper) {
    return false;
  }
  try {
    const result = await nativeHelper.request<{ focused?: boolean }>("window.focus", params, 2000);
    return result?.focused === true;
  } catch {
    return false;
  }
}

export async function jumpToInboxSession(
  item: InboxSessionItem,
  deps: AgentJumpDeps,
): Promise<void> {
  const cwd = String(item.cwd || "").trim();
  const project = String(item.project || "").trim().toLowerCase();
  const hasProject = Boolean(project) && project !== "未知项目";

  if (item.source === "copilot") {
    if (cwd) {
      await deps.openExternal(toVsCodeFileUri(cwd));
      return;
    }
    const tokens = hasProject ? ["visual studio code", project] : ["visual studio code"];
    const focused = await tryFocusWindow(deps.nativeHelper, { tokens, match: "any" });
    if (!focused) {
      await deps.openExternal("vscode://");
    }
    return;
  }

  if (item.source === "antigravity") {
    if (hasProject) {
      const focusedExact = await tryFocusWindow(deps.nativeHelper, {
        tokens: ["antigravity", project],
        match: "all",
      });
      if (focusedExact) return;
    }
    const focusedAny = await tryFocusWindow(deps.nativeHelper, {
      tokens: ["antigravity"],
      match: "any",
    });
    if (focusedAny) return;
    await deps.openExternal("antigravity://");
    return;
  }

  if (item.source === "codex") {
    if (hasProject) {
      const focused = await tryFocusWindow(deps.nativeHelper, {
        tokens: [project],
        match: "any",
      });
      if (focused) return;
    }
    if (cwd) {
      await deps.openPath(cwd);
    }
    return;
  }

  if (cwd) {
    await deps.openExternal(toVsCodeFileUri(cwd));
  }
}
