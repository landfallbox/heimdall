import { type CSSProperties, useLayoutEffect } from "react";
import { AnimatePresence, motion } from "motion/react";
import {
  Check,
  Download,
  ExternalLink,
  FolderOpen,
  Monitor,
  Moon,
  Pause,
  Play,
  RefreshCw,
  Rocket,
  RotateCcw,
  Settings2,
  Sun,
} from "lucide-react";

import { Field } from "../components/field.tsx";
import { InboxSettingsSection } from "../components/inbox-settings-section.tsx";
import { PathPill } from "../components/path-box.tsx";
import { SegmentedControl } from "../components/segmented-control.tsx";
import { ToggleRow } from "../components/toggle-row.tsx";
import { Badge } from "../components/ui/badge.tsx";
import { Button } from "../components/ui/button.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "../components/ui/tooltip.tsx";
import type { DataDirState } from "../desktop-api.ts";
import { cn } from "../lib/utils.ts";
import { setPendingThemeOrigin } from "../theme.ts";
import type { CloseBehavior, Draft, ThemeMode, UiScaleMode } from "../config-draft.ts";
import type { InboxStateSnapshot, UpdateState } from "../types.ts";

const closeBehaviorOptions = [
  { value: "tray" as CloseBehavior, label: "Keep in tray" },
  { value: "exit" as CloseBehavior, label: "Exit and stop" },
  { value: "ask" as CloseBehavior, label: "Ask every time" },
];

const uiScaleOptions: Array<{ value: UiScaleMode; label: string }> = [
  { value: "auto", label: "Auto" },
  { value: "90", label: "90%" },
  { value: "100", label: "100%" },
  { value: "110", label: "110%" },
  { value: "125", label: "125%" },
  { value: "150", label: "150%" },
];

const themeChoices: Array<{ value: ThemeMode; label: string; icon: typeof Monitor }> = [
  { value: "system", label: "System", icon: Monitor },
  { value: "light", label: "Light", icon: Sun },
  { value: "dark", label: "Dark", icon: Moon },
];

interface AppSettingsPageProps {
  app: Draft["app"];
  effectiveUiScalePercent: number;
  appVersion: string;
  updateState: UpdateState;
  onSetAppSetting: (
    field: "closeBehavior" | "startAtLogin" | "syncVsCodeModels" | "theme" | "uiScale",
    value: CloseBehavior | boolean | ThemeMode | UiScaleMode,
  ) => Promise<void>;
  onCheckUpdate: () => void;
  onDownloadUpdate: () => void;
  onPauseUpdate: () => void;
  onInstallUpdate: () => void;
  onOpenRepo: () => void;
  dataDirState: DataDirState | null;
  onChangeDataDir: () => void;
  onOpenDataDir: () => void;
  busy: string;
  updateBusy: string;
  inboxState: InboxStateSnapshot | null;
  onInboxStateChange: (state: InboxStateSnapshot) => void;
  focusSectionId?: string | null;
  onFocusSectionHandled?: () => void;
}

function formatMegabytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return "0 MB";
  }
  const mb = bytes / (1024 * 1024);
  return `${mb >= 100 ? Math.round(mb) : mb.toFixed(1)} MB`;
}

export function AppSettingsPage({
  app,
  effectiveUiScalePercent,
  appVersion,
  updateState,
  onSetAppSetting,
  onCheckUpdate,
  onDownloadUpdate,
  onPauseUpdate,
  onInstallUpdate,
  onOpenRepo,
  dataDirState,
  onChangeDataDir,
  onOpenDataDir,
  busy,
  updateBusy,
  inboxState,
  onInboxStateChange,
  focusSectionId,
  onFocusSectionHandled,
}: AppSettingsPageProps) {
  useLayoutEffect(() => {
    if (!focusSectionId) return;
    const el = document.getElementById(focusSectionId);
    if (el) {
      el.scrollIntoView({ behavior: "instant", block: "start" });
    }
    onFocusSectionHandled?.();
  }, [focusSectionId, onFocusSectionHandled]);
  const saving = busy === "saveApp";
  const isMacPlatform = typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/i.test(navigator.platform);
  const { status, supported } = updateState;
  const checking = status === "checking" || updateBusy === "check";
  const downloading = status === "downloading";
  const paused = status === "paused";
  const isPausedChecking = checking && Boolean(updateState.availableVersion) && updateState.progress !== null;
  const percent = Math.round(updateState.progress?.percent || 0);
  const transferred = Number(updateState.progress?.transferred || 0);
  const total = Number(updateState.progress?.total || 0);
  const progressDetail = total > 0 ? `${percent}% (${formatMegabytes(transferred)} / ${formatMegabytes(total)})` : `${percent}%`;
  const newVersion = updateState.availableVersion ? `v${updateState.availableVersion}` : "";
  const showsNewVersion = Boolean(newVersion) && ["available", "downloading", "paused", "checking", "downloaded", "error"].includes(status);

  const statusPhrase = !supported
    ? ""
    : checking
      ? "Checking…"
      : status === "available"
        ? "Ready to download"
        : downloading
          ? `Downloading · ${progressDetail}`
          : paused
            ? `Paused · ${progressDetail}`
            : status === "downloaded"
              ? "Ready to install"
              : status === "not-available"
                ? "Up to date"
                : status === "error"
                  ? (updateState.availableVersion ? "Download failed" : "Check failed")
                  : "Not checked";

  return (
    <div className="mx-auto flex w-full max-w-[780px] flex-col gap-3 px-8 py-6">
      {/* 外观与主题 —— Windows 11 Settings 单列宽裕卡片节奏 */}
      <section
        style={{ "--i": 0 } as CSSProperties}
        className="stagger-item flex flex-col gap-4 r-contain [--nest-gap:20px] corner-continuous border border-border bg-card p-5 shadow-card"
      >
        <div className="flex items-center gap-3">
          <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-accent text-accent-ink">
            <Settings2 size={15.5} />
          </span>
          <h2 className="text-[14px] font-semibold text-foreground">Appearance</h2>
        </div>

        <div className="grid grid-cols-3 gap-2.5" role="radiogroup" aria-label="Theme">
          {themeChoices.map((choice) => {
            const Icon = choice.icon;
            const active = app.theme === choice.value;
            return (
              <button
                key={choice.value}
                type="button"
                role="radio"
                aria-checked={active}
                disabled={saving}
                onClick={(event) => {
                  const hasPointerCoord = event.clientX > 0 || event.clientY > 0;
                  if (hasPointerCoord) {
                    setPendingThemeOrigin(event.clientX, event.clientY);
                  } else {
                    const iconEl = event.currentTarget.querySelector("svg") ?? event.currentTarget;
                    const rect = iconEl.getBoundingClientRect();
                    setPendingThemeOrigin(rect.left + rect.width / 2, rect.top + rect.height / 2);
                  }
                  void onSetAppSetting("theme", choice.value);
                }}
                className={cn(
                  "flex cursor-pointer flex-col gap-2 rounded-md border p-2.5 text-left transition-[background-color,border-color,transform] duration-[var(--motion-fast)] ease-[var(--ease-standard)] active:scale-[0.97] active:duration-[var(--motion-instant)] disabled:cursor-not-allowed disabled:opacity-55 disabled:active:scale-100",
                  active
                    ? "border-primary bg-accent/55"
                    : "border-border bg-surface-recessed/55 hover:border-foreground/20 hover:bg-surface-recessed",
                )}
              >
                <ThemePreview mode={choice.value} />
                <div className="flex items-center justify-between gap-1">
                  <span className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                    <Icon size={12.5} className={active ? "text-accent-ink" : "text-muted-foreground"} />
                    <span>{choice.label}</span>
                  </span>
                  {active && <Check size={12.5} className="shrink-0 text-accent-ink animate-in zoom-in-75 fade-in-0 duration-[var(--motion-fast)]" />}
                </div>
              </button>
            );
          })}
        </div>

        <div className="flex flex-col gap-2 border-t border-border/70 pt-4">
          <div className="flex items-center">
            <Tooltip>
              <TooltipTrigger asChild>
                <span className="cursor-default text-[12.5px] font-medium text-foreground">Interface scale</span>
              </TooltipTrigger>
              <TooltipContent side="top">
                {`Active: ${effectiveUiScalePercent}%${app.uiScale === "auto" ? " (Auto)" : ""} · ${isMacPlatform ? "⌘" : "Ctrl"}+ / - / 0 or ${isMacPlatform ? "⌘" : "Ctrl"}+Wheel`}
              </TooltipContent>
            </Tooltip>
          </div>
          <SegmentedControl
            options={uiScaleOptions}
            value={app.uiScale}
            onChange={(value) => void onSetAppSetting("uiScale", value)}
            disabled={saving}
          />
        </div>
      </section>

      {/* 窗口行为 —— 标准 WinUI SettingsRow 分组 */}
      <section
        style={{ "--i": 1 } as CSSProperties}
        className="stagger-item flex flex-col divide-y divide-border/70 r-contain [--nest-gap:20px] corner-continuous border border-border bg-card px-5 shadow-card"
      >
        <div className="py-4">
          <Field label="Close window">
            <SegmentedControl
              options={closeBehaviorOptions}
              value={app.closeBehavior}
              onChange={(value) => void onSetAppSetting("closeBehavior", value)}
              disabled={saving}
            />
          </Field>
        </div>

        <div className="py-4">
          <ToggleRow
            label="Start at login"
            checked={app.startAtLogin === true}
            onCheckedChange={(checked) => void onSetAppSetting("startAtLogin", checked)}
            disabled={saving}
          />
        </div>
      </section>

      {/* 版本与更新 */}
      <section
        style={{ "--i": 2 } as CSSProperties}
        className="stagger-item flex flex-col gap-3 r-contain [--nest-gap:20px] corner-continuous border border-border bg-card px-5 py-4 shadow-card"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-accent text-accent-ink">
              <Rocket size={15.5} />
            </span>
            <div>
              <div className="flex items-center gap-2">
                <span className="text-[13.5px] font-medium text-foreground">Updates</span>
                <span className="font-mono text-xs text-muted-foreground">v{appVersion || "dev"}</span>
                {showsNewVersion && (
                  <>
                    <span className="text-xs text-muted-foreground/60">→</span>
                    <span className="font-mono text-xs font-semibold text-accent-ink">{newVersion}</span>
                  </>
                )}
                {!statusPhrase && (
                  <>
                    <span className="text-xs text-muted-foreground/50">·</span>
                    <button
                      type="button"
                      onClick={onOpenRepo}
                      className="inline-flex cursor-pointer items-center gap-1 text-xs text-accent-ink hover:underline"
                    >
                      <span>GitHub</span>
                      <ExternalLink size={11} />
                    </button>
                  </>
                )}
              </div>
              {statusPhrase && (
                <div className="flex items-center gap-2 text-xs text-muted-foreground">
                  <span>{statusPhrase}</span>
                  <span>·</span>
                  <button
                    type="button"
                    onClick={onOpenRepo}
                    className="inline-flex cursor-pointer items-center gap-1 text-accent-ink hover:underline"
                  >
                    <span>GitHub</span>
                    <ExternalLink size={11} />
                  </button>
                </div>
              )}
            </div>
          </div>

          <div className="flex items-center gap-1.5">
            {(status === "available" || (status === "error" && Boolean(updateState.availableVersion))) && (
              <Button type="button" size="sm" onClick={onDownloadUpdate} disabled={updateBusy === "download"}>
                <Download size={12.5} />
                <span>{status === "error" ? "Retry" : "Update"}</span>
              </Button>
            )}
            {downloading && (
              <Button type="button" variant="outline" size="sm" onClick={onPauseUpdate} disabled={updateBusy === "pause"}>
                <Pause size={12.5} />
                <span>{updateBusy === "pause" ? "Pausing…" : "Pause"}</span>
              </Button>
            )}
            {(paused || isPausedChecking) && (
              <Button type="button" size="sm" onClick={onDownloadUpdate} disabled={checking || updateBusy === "download"}>
                <Play size={12.5} />
                <span>{updateBusy === "download" ? "Resuming…" : "Resume"}</span>
              </Button>
            )}
            {status === "downloaded" && (
              <Button type="button" size="sm" onClick={onInstallUpdate}>
                <RotateCcw size={12.5} />
                <span>Restart</span>
              </Button>
            )}
            <span title={downloading ? "Pause download before checking for updates" : "Check for updates"}>
              <Button type="button" variant="outline" size="sm" onClick={onCheckUpdate} disabled={!supported || checking || downloading}>
                <RefreshCw size={12.5} className={checking ? "animate-spin" : undefined} />
                <span>{checking ? "Checking…" : "Check"}</span>
              </Button>
            </span>
          </div>
        </div>

        <AnimatePresence initial={false}>
          {(downloading || paused || isPausedChecking) && (
            <motion.div
              key="update-progress"
              initial={{ opacity: 0, height: 0 }}
              animate={{ opacity: 1, height: "auto" }}
              exit={{ opacity: 0, height: 0 }}
              transition={{ duration: 0.16, ease: [0.16, 1, 0.3, 1] }}
              className="overflow-hidden"
            >
              <div className="h-1.5 overflow-hidden rounded-full bg-muted">
                <div
                  className={cn(
                    "h-full w-full origin-left rounded-full transition-transform duration-[var(--motion-fast)] ease-[var(--ease-standard)]",
                    paused || isPausedChecking ? "bg-warning/80" : "bg-primary",
                  )}
                  style={{ transform: `scaleX(${Math.max(0.02, percent / 100)})` }}
                />
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </section>

      {/* 数据目录 —— 方案 C：单行右置自适应短路径药丸（超长时前部省略，尾部尽量完整显示） */}
      <section
        style={{ "--i": 3 } as CSSProperties}
        className="stagger-item flex flex-col gap-2 r-contain [--nest-gap:20px] corner-continuous border border-border bg-card px-5 py-3.5 shadow-card"
      >
        <div className="flex flex-nowrap items-center justify-between gap-3">
          <div className="flex shrink-0 items-center gap-3">
            <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-accent text-accent-ink">
              <FolderOpen size={15.5} />
            </span>
            <span className="whitespace-nowrap text-[13.5px] font-medium text-foreground">Data directory</span>
            {dataDirState?.editable === false && <Badge variant="secondary">Dev</Badge>}
            {dataDirState?.editable && dataDirState?.isCustom && <Badge variant="secondary">Custom</Badge>}
          </div>

          <div className="flex min-w-0 flex-1 items-center justify-end gap-2">
            <PathPill path={dataDirState?.dataDir || ""} className="max-w-[360px]" />
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={onOpenDataDir}
              disabled={!dataDirState?.dataDir}
              aria-label="Open data directory"
              className="h-[26px] shrink-0 px-2.5"
            >
              <ExternalLink size={11.5} />
              <span>Open</span>
            </Button>
            {dataDirState?.editable === true && (
              <Button
                type="button"
                variant="outline"
                size="xs"
                onClick={onChangeDataDir}
                disabled={busy !== ""}
                title={dataDirState?.isCustom ? "Change folder or restore default" : "Move data folder"}
                className="h-[26px] shrink-0 px-2.5"
              >
                <span>{busy === "pickDataDir" ? "Choosing…" : busy === "changeDataDir" ? "Moving…" : "Change…"}</span>
              </Button>
            )}
          </div>
        </div>

        {dataDirState?.warning && <p className="pl-11 text-xs text-warning">{dataDirState.warning}</p>}
      </section>

      {/* Agent Inbox 子模块：快捷键、可选悬浮胶囊与 Agent Hook 接入 */}
      <InboxSettingsSection
        state={inboxState}
        onStateChange={onInboxStateChange}
        className="stagger-item"
        style={{ "--i": 4 } as CSSProperties}
      />
    </div>
  );
}

function ThemePreview({ mode }: { mode: ThemeMode }) {
  if (mode === "system") {
    return (
      <div className="grid h-10 w-full grid-cols-2 overflow-hidden rounded-xs border border-border">
        <div className="flex flex-col gap-1 bg-[#f3f3f3] p-1.5">
          <div className="h-1.5 w-5 rounded-full bg-[#005fb8]/80" />
          <div className="h-2.5 w-full rounded-none bg-white" />
        </div>
        <div className="flex flex-col gap-1 bg-[#202020] p-1.5">
          <div className="h-1.5 w-5 rounded-full bg-[#60cdff]/85" />
          <div className="h-2.5 w-full rounded-none bg-[#2e2e2e]" />
        </div>
      </div>
    );
  }
  const dark = mode === "dark";
  return (
    <div
      className={cn(
        "flex h-10 w-full gap-1.5 overflow-hidden rounded-xs border border-border p-1.5",
        dark ? "bg-[#202020]" : "bg-[#f3f3f3]",
      )}
    >
      <div className={cn("flex w-3.5 shrink-0 flex-col gap-1 rounded-none p-0.5", dark ? "bg-[#202020]" : "bg-[#f3f3f3]")}>
        <div className={cn("h-2.5 w-0.5 rounded-full", dark ? "bg-[#60cdff]" : "bg-[#005fb8]")} />
      </div>
      <div className={cn("flex flex-1 flex-col gap-1 rounded-none p-1", dark ? "bg-[#272727]" : "bg-[#f9f9f9]")}>
        <div className={cn("h-1.5 w-8 rounded-full", dark ? "bg-[#60cdff]/85" : "bg-[#005fb8]/85")} />
        <div className={cn("flex-1 rounded-none", dark ? "bg-[#2e2e2e]" : "bg-white")} />
      </div>
    </div>
  );
}
