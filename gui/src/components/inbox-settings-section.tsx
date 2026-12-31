import { useEffect, useState } from "react";
import { Inbox, Play } from "lucide-react";
import { toast } from "sonner";
import { getDesktopApi } from "../desktop-api.ts";
import { cn } from "../lib/utils.ts";
import { PathPill } from "./path-box.tsx";
import { Button } from "./ui/button.tsx";
import { Switch } from "./ui/switch.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip.tsx";
import type { AgentHookId, InboxStateSnapshot } from "../types.ts";

interface InboxSettingsSectionProps {
  state: InboxStateSnapshot | null;
  onStateChange: (state: InboxStateSnapshot) => void;
  className?: string;
  style?: React.CSSProperties;
}

function keyEventToSpec(event: KeyboardEvent): string | null {
  const key = event.key;
  const mods: string[] = [];
  if (event.ctrlKey) mods.push("Ctrl");
  if (event.altKey) mods.push("Alt");
  if (event.shiftKey) mods.push("Shift");
  if (event.metaKey) mods.push("Win");

  const isModifierOnly = ["Control", "Alt", "Shift", "Meta"].includes(key);
  if (isModifierOnly) {
    return mods.length >= 2 ? mods.join("+") : null;
  }
  if (key === "Escape") return null;

  let normalizedKey = key.length === 1 ? key.toUpperCase() : key;
  if (key === " ") normalizedKey = "Space";
  if (key.startsWith("Arrow")) normalizedKey = key.replace("Arrow", "");
  if (mods.length === 0 && !/^F([1-9]|1[0-2])$/i.test(normalizedKey)) {
    return null;
  }
  return [...mods, normalizedKey].join("+");
}

export function InboxSettingsSection({ state, onStateChange, className, style }: InboxSettingsSectionProps) {
  const [recording, setRecording] = useState(false);
  const [pendingMods, setPendingMods] = useState<string[]>([]);
  const [busyKey, setBusyKey] = useState("");

  useEffect(() => {
    if (!recording) return;
    const onKeyDown = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Escape") {
        setRecording(false);
        setPendingMods([]);
        return;
      }
      const mods: string[] = [];
      if (event.ctrlKey) mods.push("Ctrl");
      if (event.altKey) mods.push("Alt");
      if (event.shiftKey) mods.push("Shift");
      if (event.metaKey) mods.push("Win");
      setPendingMods(mods);

      if (["Control", "Alt", "Shift", "Meta"].includes(event.key)) {
        return;
      }
      const spec = keyEventToSpec(event);
      if (!spec) {
        toast.error("Use modifier + key, a dual-modifier chord, or F1–F12.");
        return;
      }
      setRecording(false);
      setPendingMods([]);
      void getDesktopApi()
        .updateInboxSettings({ hotkey: spec })
        .then((next) => {
          onStateChange(next);
          if (!next.hotkeyStatus.ok) {
            toast.error(next.hotkeyStatus.message);
          }
        })
        .catch((err) => toast.error((err as Error).message));
    };

    const onKeyUp = () => {
      if (pendingMods.length >= 2) {
        const spec = pendingMods.join("+");
        setRecording(false);
        setPendingMods([]);
        void getDesktopApi()
          .updateInboxSettings({ hotkey: spec })
          .then((next) => {
            onStateChange(next);
            if (!next.hotkeyStatus.ok) {
              toast.error(next.hotkeyStatus.message);
            }
          })
          .catch((err) => toast.error((err as Error).message));
      }
    };

    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyUp, true);
    };
  }, [recording, pendingMods, onStateChange]);

  const config = state?.config;
  const hotkeyError = Boolean(
    state?.hotkeyStatus
    && state.hotkeyStatus.status !== "disabled"
    && !state.hotkeyStatus.ok,
  );

  const handleToggleEntry = (field: "hotkeyEnabled" | "capsuleEnabled", nextVal: boolean) => {
    if (!config) return;
    const otherField = field === "hotkeyEnabled" ? "capsuleEnabled" : "hotkeyEnabled";
    if (!nextVal && !config[otherField]) {
      toast.warning("Keep at least one entry enabled (Hotkey or Capsule).");
      return;
    }
    setBusyKey(field);
    void getDesktopApi()
      .updateInboxSettings({ [field]: nextVal })
      .then((next) => {
        onStateChange(next);
        if (field === "hotkeyEnabled" && nextVal && !next.hotkeyStatus.ok) {
          toast.error(next.hotkeyStatus.message);
        }
      })
      .catch((err) => toast.error((err as Error).message))
      .finally(() => setBusyKey(""));
  };

  const handleToggleAgent = (agent: AgentHookId, enabled: boolean) => {
    setBusyKey(`agent-${agent}`);
    void getDesktopApi()
      .setInboxAgentEnabled(agent, enabled)
      .then((next) => {
        onStateChange(next);
      })
      .catch((err) => toast.error((err as Error).message))
      .finally(() => setBusyKey(""));
  };

  const handleTestEvent = (source: AgentHookId) => {
    setBusyKey(`test-${source}`);
    void getDesktopApi()
      .sendInboxTestEvent(source)
      .then((next) => {
        onStateChange(next);
      })
      .catch((err) => toast.error((err as Error).message))
      .finally(() => setBusyKey(""));
  };

  return (
    <section
      id="agent-inbox-settings"
      style={style}
      className={cn("flex scroll-mt-6 flex-col r-contain [--nest-gap:20px] corner-continuous border border-border bg-card px-5 py-4 shadow-card", className)}
    >
      {/* Header */}
      <div className="flex items-center justify-between gap-3 pb-3">
        <div className="flex items-center gap-3">
          <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-accent text-accent-ink">
            <Inbox size={15.5} />
          </span>
          <h2 className="text-[14px] font-semibold text-foreground">Agent Inbox</h2>
        </div>
        {state?.isolatedMode && (
          <span className="rounded-full bg-warning-soft px-2.5 py-0.5 text-[10.5px] font-medium text-warning">
            Isolated
          </span>
        )}
      </div>

      {/* Shortcuts & Capsule */}
      <div className="flex flex-col divide-y divide-border/70 border-t border-border/70">
        <div className="flex flex-nowrap items-center justify-between gap-4 py-3.5">
          <span className="min-w-0 truncate text-[13px] font-medium text-foreground">
            Quick popup hotkey
          </span>
          <div className="flex shrink-0 items-center gap-3">
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  onClick={() => {
                    setPendingMods([]);
                    setRecording((prev) => !prev);
                  }}
                  className={cn(
                    "min-w-[120px] cursor-pointer rounded-md border px-3 py-1 font-mono text-xs transition-[color,background-color,border-color,box-shadow,transform] duration-[var(--motion-fast)] ease-[var(--ease-standard)] active:scale-[0.97] active:duration-[var(--motion-instant)]",
                    recording
                      ? "border-primary bg-primary/10 text-accent-ink ring-2 ring-primary/25"
                      : hotkeyError
                        ? "border-destructive/60 bg-destructive-soft/60 text-destructive"
                        : "border-border bg-surface-recessed/70 text-foreground hover:border-primary/50",
                  )}
                >
                  {recording
                    ? (pendingMods.length ? `${pendingMods.join("+")}…` : "Press keys…")
                    : (config?.hotkey ?? "Ctrl+Shift+Y")}
                </button>
              </TooltipTrigger>
              <TooltipContent side="top">
                {hotkeyError
                  ? state!.hotkeyStatus.message
                  : "Click to record · Supports modifier + key or dual-modifier chords (Fn not supported)"}
              </TooltipContent>
            </Tooltip>
            <Switch
              checked={config?.hotkeyEnabled ?? true}
              disabled={busyKey === "hotkeyEnabled"}
              onCheckedChange={(checked) => handleToggleEntry("hotkeyEnabled", checked)}
            />
          </div>
        </div>

        <div className="flex flex-nowrap items-center justify-between gap-4 py-3.5">
          <span className="min-w-0 truncate text-[13px] font-medium text-foreground">
            Floating capsule
          </span>
          <Switch
            checked={config?.capsuleEnabled ?? false}
            disabled={busyKey === "capsuleEnabled"}
            onCheckedChange={(checked) => handleToggleEntry("capsuleEnabled", checked)}
          />
        </div>

        {/* Agent Integrations —— 方案 C：单行右置自适应短路径药丸（前部省略，尾部尽量完整显示） */}
        <div className="flex flex-col divide-y divide-border/50 pt-0.5">
          {(state?.agents ?? []).map((agent) => (
            <div
              key={agent.id}
              className="flex flex-nowrap items-center justify-between gap-3 py-3"
            >
              <div className="flex shrink-0 items-center gap-2">
                <span className="whitespace-nowrap text-[13px] font-medium text-foreground">
                  {agent.name}
                </span>
                <span
                  className={cn(
                    "shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium",
                    agent.detected
                      ? "bg-success-soft text-success"
                      : "bg-foreground/[0.06] text-muted-foreground",
                  )}
                >
                  {agent.detected ? "Detected" : "Not found"}
                </span>
              </div>

              <div className="flex min-w-0 flex-1 items-center justify-end gap-3">
                <PathPill path={agent.configPath} className="max-w-[360px]" />
                <Button
                  size="xs"
                  variant="outline"
                  disabled={busyKey === `test-${agent.id}`}
                  onClick={() => handleTestEvent(agent.id)}
                  className="h-[26px] shrink-0"
                >
                  <Play size={11} />
                  <span>Test</span>
                </Button>
                <Switch
                  checked={agent.enabled}
                  disabled={busyKey === `agent-${agent.id}`}
                  onCheckedChange={(checked) => handleToggleAgent(agent.id, checked)}
                />
              </div>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
