import { globalShortcut } from "electron";
import type { NativeHelperClient, NativeHelperEvent } from "./native-helper.ts";

export type HotkeyModifier = "ctrl" | "alt" | "shift" | "win";

export type ParsedHotkeySpec =
  | { kind: "standard"; accelerator: string; display: string }
  | { kind: "modifierChord"; modifiers: HotkeyModifier[]; display: string }
  | { kind: "invalid"; reason: string; display: string };

export interface HotkeyStatus {
  ok: boolean;
  kind: "standard" | "modifierChord" | "disabled" | "invalid";
  spec: string;
  status: "active" | "conflict" | "invalid" | "disabled" | "unavailable";
  message: string;
}

const HOTKEY_ID = "agent-inbox-toggle";

const KEY_ALIASES: Record<string, string> = {
  space: "Space",
  tab: "Tab",
  enter: "Return",
  return: "Return",
  backspace: "Backspace",
  delete: "Delete",
  insert: "Insert",
  home: "Home",
  end: "End",
  pageup: "PageUp",
  pagedown: "PageDown",
  up: "Up",
  arrowup: "Up",
  down: "Down",
  arrowdown: "Down",
  left: "Left",
  arrowleft: "Left",
  right: "Right",
  arrowright: "Right",
  "`": "`",
  backquote: "`",
  "-": "-",
  minus: "-",
  "=": "=",
  equal: "=",
  "[": "[",
  bracketleft: "[",
  "]": "]",
  bracketright: "]",
  "\\": "\\",
  backslash: "\\",
  ";": ";",
  semicolon: ";",
  "'": "'",
  quote: "'",
  ",": ",",
  comma: ",",
  ".": ".",
  period: ".",
  "/": "/",
  slash: "/",
};

export function parseHotkeySpec(rawSpec: string): ParsedHotkeySpec {
  const display = String(rawSpec || "").trim();
  if (!display) {
    return { kind: "invalid", reason: "Hotkey cannot be empty.", display };
  }

  const modifiers: HotkeyModifier[] = [];
  let mainKey = "";
  let hasExplicitCmd = false;

  for (const partRaw of display.split("+")) {
    const part = partRaw.trim();
    const lower = part.toLowerCase();
    if (!lower) continue;

    if (lower === "ctrl" || lower === "control") {
      if (!modifiers.includes("ctrl")) modifiers.push("ctrl");
    } else if (lower === "alt" || lower === "option") {
      if (!modifiers.includes("alt")) modifiers.push("alt");
    } else if (lower === "shift") {
      if (!modifiers.includes("shift")) modifiers.push("shift");
    } else if (lower === "win" || lower === "meta" || lower === "super") {
      if (!modifiers.includes("win")) modifiers.push("win");
    } else if (lower === "cmd" || lower === "command" || lower === "commandorcontrol" || lower === "cmdorctrl") {
      hasExplicitCmd = true;
      if (!modifiers.includes("ctrl")) modifiers.push("ctrl");
    } else if (KEY_ALIASES[lower]) {
      mainKey = KEY_ALIASES[lower];
    } else if (/^f([1-9]|1[0-2])$/i.test(lower)) {
      mainKey = lower.toUpperCase();
    } else if (/^[a-z0-9]$/i.test(lower)) {
      mainKey = lower.toUpperCase();
    } else if (lower === "fn") {
      return { kind: "invalid", reason: "Hardware Fn key cannot be captured as a global hotkey.", display };
    } else {
      return { kind: "invalid", reason: `Unsupported key token: ${part}`, display };
    }
  }

  if (mainKey) {
    const isFunctionKey = /^F([1-9]|1[0-2])$/.test(mainKey);
    if (modifiers.length === 0 && !isFunctionKey) {
      return {
        kind: "invalid",
        reason: "Use at least one modifier key with a main key, a dual-modifier chord, or F1–F12.",
        display,
      };
    }
    const accelMods = modifiers.map((mod) => {
      if (mod === "ctrl") return hasExplicitCmd ? "CommandOrControl" : "Control";
      if (mod === "alt") return "Alt";
      if (mod === "shift") return "Shift";
      return "Super";
    });
    return {
      kind: "standard",
      accelerator: [...accelMods, mainKey].join("+"),
      display,
    };
  }

  if (modifiers.length >= 2) {
    return { kind: "modifierChord", modifiers, display };
  }

  return {
    kind: "invalid",
    reason: "Use at least two modifiers (e.g. Ctrl+Shift), modifier + key, or F1–F12.",
    display,
  };
}

export interface AgentHotkeyController {
  apply(enabled: boolean, spec: string): Promise<HotkeyStatus>;
  getStatus(): HotkeyStatus;
  dispose(): Promise<void>;
}

export function createAgentHotkeyController(options: {
  nativeHelper: NativeHelperClient | null;
  onTrigger(): void;
}): AgentHotkeyController {
  let registeredAccelerator: string | null = null;
  let chordActive = false;
  let status: HotkeyStatus = {
    ok: true,
    kind: "disabled",
    spec: "",
    status: "disabled",
    message: "Hotkey disabled",
  };

  const unsubscribe = options.nativeHelper?.onEvent((event: NativeHelperEvent) => {
    if (event.event !== "hotkey.triggered") return;
    const data = event.data as { id?: string } | null;
    if (data?.id === HOTKEY_ID) {
      options.onTrigger();
    }
  }) ?? (() => {});

  async function clearPrevious(): Promise<void> {
    if (registeredAccelerator) {
      try {
        globalShortcut.unregister(registeredAccelerator);
      } catch {
        // Ignore unregister errors on shutdown.
      }
      registeredAccelerator = null;
    }
    if (chordActive && options.nativeHelper) {
      chordActive = false;
      try {
        await options.nativeHelper.request("hotkey.set", {
          id: HOTKEY_ID,
          enabled: false,
          modifiers: [],
          trigger: "release",
        }, 1500);
      } catch {
        // Helper may already have exited.
      }
    }
  }

  return {
    async apply(enabled, spec) {
      await clearPrevious();
      if (!enabled) {
        status = {
          ok: true,
          kind: "disabled",
          spec,
          status: "disabled",
          message: "Hotkey disabled",
        };
        return status;
      }

      const parsed = parseHotkeySpec(spec);
      if (parsed.kind === "invalid") {
        status = {
          ok: false,
          kind: "invalid",
          spec: parsed.display,
          status: "invalid",
          message: parsed.reason,
        };
        return status;
      }

      if (parsed.kind === "standard") {
        let registered = false;
        try {
          registered = globalShortcut.register(parsed.accelerator, options.onTrigger);
        } catch {
          registered = false;
        }
        if (registered) {
          registeredAccelerator = parsed.accelerator;
          status = {
            ok: true,
            kind: "standard",
            spec: parsed.display,
            status: "active",
            message: `Active: ${parsed.display}`,
          };
        } else {
          status = {
            ok: false,
            kind: "standard",
            spec: parsed.display,
            status: "conflict",
            message: `${parsed.display} is already in use by another app.`,
          };
        }
        return status;
      }

      if (!options.nativeHelper) {
        status = {
          ok: false,
          kind: "modifierChord",
          spec: parsed.display,
          status: "unavailable",
          message: "Native helper is unavailable for pure modifier chords.",
        };
        return status;
      }

      try {
        await options.nativeHelper.request("hotkey.set", {
          id: HOTKEY_ID,
          enabled: true,
          modifiers: parsed.modifiers,
          trigger: "release",
        }, 2500);
        chordActive = true;
        status = {
          ok: true,
          kind: "modifierChord",
          spec: parsed.display,
          status: "active",
          message: `Active: ${parsed.display} (modifier chord, triggers on release)`,
        };
      } catch (error) {
        status = {
          ok: false,
          kind: "modifierChord",
          spec: parsed.display,
          status: "unavailable",
          message: (error as Error).message || "Failed to register modifier chord.",
        };
      }
      return status;
    },

    getStatus() {
      return status;
    },

    async dispose() {
      unsubscribe();
      await clearPrevious();
    },
  };
}
