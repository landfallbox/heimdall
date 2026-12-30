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

const ANTIGRAVITY_PROCESS_NAMES = ["antigravity.exe", "antigravity"];

async function tryFocusWindow(
  nativeHelper: NativeHelperClient | null,
  params: { tokens?: string[]; match?: "any" | "all"; processNames?: string[] },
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
    // Antigravity 2.0 desktop window titles show the active conversation title rather than
    // "Antigravity" or the workspace directory name. Focus by process name first so we don't
    // fall back to `antigravity://`, which opens a new conversation/window.
    if (hasProject) {
      const focusedProject = await tryFocusWindow(deps.nativeHelper, {
        processNames: ANTIGRAVITY_PROCESS_NAMES,
        tokens: [project],
        match: "all",
      });
      if (focusedProject) return;
    }
    const focusedProcess = await tryFocusWindow(deps.nativeHelper, {
      processNames: ANTIGRAVITY_PROCESS_NAMES,
    });
    if (focusedProcess) return;
    const focusedByTitle = await tryFocusWindow(deps.nativeHelper, {
      tokens: ["antigravity"],
      match: "any",
    });
    if (focusedByTitle) return;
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
