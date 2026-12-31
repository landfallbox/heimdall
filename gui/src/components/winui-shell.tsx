import { useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import {
  BarChart3,
  Check,
  Copy,
  Download,
  FileWarning,
  Home,
  Inbox,
  Info,
  Loader2,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  ScrollText,
  Server,
  Settings,
  Square,
  X,
  type LucideIcon,
} from "lucide-react";

import appIcon from "../../../build/icon.svg";
import { getDesktopApi } from "../desktop-api.ts";
import { cn } from "../lib/utils.ts";
import { Button } from "./ui/button.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip.tsx";
import { StatusDot, type StatusTone } from "./status-dot.tsx";
import type { UpdateState } from "../types.ts";

export type PageId = "flow" | "upstreams" | "analytics" | "inspector" | "inbox" | "application";

interface NavTabMeta {
  id: PageId;
  label: string;
  icon: LucideIcon;
}

export const primaryNavItems: NavTabMeta[] = [
  { id: "flow", label: "Home", icon: Home },
  { id: "upstreams", label: "Providers", icon: Server },
  { id: "analytics", label: "Usage", icon: BarChart3 },
  { id: "inspector", label: "Logs", icon: ScrollText },
  { id: "inbox", label: "Inbox", icon: Inbox },
];

export interface TopBarStatus {
  label: string;
  tone: StatusTone;
  detail?: string;
}

interface SchemeBTopChromeProps {
  appName: string;
  appVersion: string;
  page: PageId;
  onNavigate: (page: PageId) => void;
  status: TopBarStatus;
  restartRequired: boolean;
  routerActive: boolean;
  configChanged: boolean;
  busy: string;
  updateBusy: string;
  updateState: UpdateState;
  onCheckUpdate: () => Promise<void>;
  onDownloadUpdate: () => Promise<void>;
  onPauseUpdate: () => Promise<void>;
  onInstallUpdate: () => Promise<void>;
  onReloadConfig: () => void;
  onDismissConfigChanged: () => void;
  onToggleRouter: () => Promise<void>;
  onRestartRouter: () => Promise<void>;
  inboxCount?: number;
}

/** 方案 B 单层一体化顶部标题与命令栏（50px）：品牌+版本、居中导航、右侧启停与设置，取消冗余双层 */
export function SchemeBTopChrome({
  appName,
  appVersion,
  page,
  onNavigate,
  status,
  restartRequired,
  routerActive,
  configChanged,
  busy,
  updateBusy,
  updateState,
  onCheckUpdate,
  onDownloadUpdate,
  onPauseUpdate,
  onInstallUpdate,
  onReloadConfig,
  onDismissConfigChanged,
  onToggleRouter,
  onRestartRouter,
  inboxCount = 0,
}: SchemeBTopChromeProps) {
  return (
    <header className="shrink-0 bg-background select-none">
      {/* 单层 50px 原生 Mica 标题控制栏：Windows 右侧留 148px/zoom 系统按钮 / macOS 左侧留 78px/zoom 交通灯 */}
      <div className="titlebar-strip relative flex items-center justify-between gap-2 pl-4 pr-2 text-xs min-[760px]:pl-5 min-[760px]:pr-3 min-[1020px]:pl-7 min-[1020px]:pr-4">
        <div className="flex min-w-0 items-center gap-2">
          <img src={appIcon} alt="" draggable={false} className="size-4.5 shrink-0 rounded-xs" />
          <span className="hidden truncate text-[13px] font-semibold tracking-tight text-foreground min-[680px]:inline">{appName}</span>
          <div className="hidden min-[800px]:flex">
            <VersionUpdateBadge
              appVersion={appVersion}
              updateState={updateState}
              busy={busy}
              updateBusy={updateBusy}
              onCheckUpdate={onCheckUpdate}
              onDownloadUpdate={onDownloadUpdate}
              onPauseUpdate={onPauseUpdate}
              onInstallUpdate={onInstallUpdate}
            />
          </div>
        </div>

        {/* 宽屏居中悬浮胶囊导航；窄 CSS 视口回落为正常 flex 排列避免压住两侧按钮 */}
        <nav
          aria-label="Primary navigation"
          className="flex shrink-0 items-center gap-0.5 rounded-full border border-border/80 bg-surface-recessed p-1 min-[1020px]:absolute min-[1020px]:left-1/2 min-[1020px]:-translate-x-1/2"
        >
          {primaryNavItems.map((item) => {
            const Icon = item.icon;
            const active = page === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onNavigate(item.id)}
                aria-current={active ? "page" : undefined}
                aria-label={item.label}
                title={item.label}
                className={cn(
                  "relative flex h-7.5 cursor-pointer items-center gap-1.5 rounded-full px-2.5 text-[12px] transition-[color,transform] duration-[var(--motion-fast)] ease-[var(--ease-standard)] active:scale-[0.96] active:duration-[var(--motion-instant)] min-[720px]:px-3.5 min-[720px]:text-[12.5px]",
                  active ? "font-semibold text-foreground" : "font-medium text-muted-foreground hover:text-foreground",
                )}
              >
                {active && (
                  <motion.span
                    layoutId="scheme-b-nav-pill"
                    transition={{ type: "spring", stiffness: 520, damping: 42 }}
                    className="absolute inset-0 rounded-full border border-border/80 bg-card"
                  />
                )}
                <Icon size={13.5} className={cn("relative z-10 shrink-0 transition-transform duration-[var(--motion-fast)] ease-[var(--ease-standard)]", active && "text-accent-ink scale-[1.04]")} />
                <span className="relative z-10 hidden whitespace-nowrap min-[600px]:inline">{item.label}</span>
                <AnimatePresence initial={false}>
                  {item.id === "inbox" && inboxCount > 0 && (
                    <motion.span
                      key="inbox-count"
                      initial={{ scale: 0.6, opacity: 0 }}
                      animate={{ scale: 1, opacity: 1 }}
                      exit={{ scale: 0.6, opacity: 0 }}
                      transition={{ duration: 0.14, ease: [0.16, 1, 0.3, 1] }}
                      className="relative z-10 ml-0.5 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 font-mono text-[9.5px] font-semibold leading-none text-primary-foreground tabular-nums"
                    >
                      {inboxCount > 99 ? "99+" : inboxCount}
                    </motion.span>
                  )}
                </AnimatePresence>
              </button>
            );
          })}
        </nav>

        {/* 右侧：单一动态启停按钮 + Settings 齿轮 */}
        <div className="flex shrink-0 items-center justify-end gap-2">
          {status.detail && <StatusDetailPopover detail={status.detail} />}

          {restartRequired && routerActive && (
            <Button
              size="xs"
              variant="outline"
              onClick={() => void onRestartRouter()}
              disabled={busy === "restart"}
              title="Restart router to apply saved changes"
              aria-label="Restart router"
              className="rounded-full"
            >
              {busy === "restart" ? <Loader2 className="animate-spin" size={12} /> : <RotateCcw size={12} />}
              <span>Restart</span>
            </Button>
          )}

          {routerActive ? (
            <Button
              size="sm"
              variant="outline"
              onClick={() => void onToggleRouter()}
              disabled={busy === "start" || busy === "stop"}
              title={busy === "stop" ? "Stopping router…" : "Running · Click to stop router"}
              aria-label={busy === "stop" ? "Stopping router" : "Stop router"}
              className={cn(
                "group rounded-full px-3.5 transition-colors",
                status.tone === "warning"
                  ? "border-warning/35 bg-warning-soft text-warning hover:border-destructive/40 hover:bg-destructive-soft hover:text-destructive"
                  : "border-success/35 bg-success-soft text-success hover:border-destructive/40 hover:bg-destructive-soft hover:text-destructive",
              )}
            >
              {busy === "stop" ? (
                <Loader2 className="animate-spin" size={12.5} />
              ) : (
                <>
                  <StatusDot tone={status.tone} pulse={status.tone === "success"} className="group-hover:hidden" />
                  <Square size={11} className="hidden group-hover:block" />
                </>
              )}
              <span className="grid place-items-center">
                <span className={cn("col-start-1 row-start-1", busy !== "stop" && "group-hover:invisible")}>
                  {busy === "stop" ? "Stopping…" : status.tone === "warning" ? status.label : "Running"}
                </span>
                {busy !== "stop" && (
                  <span className="invisible col-start-1 row-start-1 group-hover:visible">Stop</span>
                )}
              </span>
            </Button>
          ) : (
            <Button
              size="sm"
              variant="default"
              onClick={() => void onToggleRouter()}
              disabled={busy === "start" || busy === "stop"}
              title="Start router"
              className="rounded-full px-4"
            >
              {busy === "start" ? <Loader2 className="animate-spin" size={12.5} /> : <Play size={11.5} />}
              <span>{busy === "start" ? "Starting…" : "Start"}</span>
            </Button>
          )}

          <button
            type="button"
            onClick={() => onNavigate(page === "application" ? "flow" : "application")}
            aria-label="Settings"
            aria-current={page === "application" ? "page" : undefined}
            title="Settings"
            className={cn(
              "group flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full border transition-[color,background-color,border-color,transform] duration-[var(--motion-fast)] ease-[var(--ease-standard)] active:scale-[0.92] active:duration-[var(--motion-instant)]",
              page === "application"
                ? "border-primary/40 bg-accent text-accent-ink"
                : "border-transparent text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground",
            )}
          >
            <Settings
              size={15.5}
              className={cn(
                "transition-transform duration-[var(--motion-slow)] ease-[var(--ease-standard)]",
                page === "application" ? "rotate-45" : "group-hover:rotate-30",
              )}
            />
          </button>
        </div>
      </div>

      <AnimatePresence initial={false}>
        {configChanged && (
          <motion.div
            key="config-changed-banner"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
            className="overflow-hidden"
          >
            <div
              role="alert"
              className="flex items-center justify-center gap-2 border-t border-warning/25 bg-warning-soft px-4 py-1 text-xs font-medium text-warning"
            >
              <FileWarning size={13} className="shrink-0" />
              <span>Configuration file changed on disk</span>
              <Button size="xs" variant="outline" className="h-5 rounded-full px-2.5 text-[10.5px]" onClick={onReloadConfig}>
                {routerActive ? "Restart & reload" : "Reload"}
              </Button>
              <button
                type="button"
                aria-label="Dismiss"
                className="cursor-pointer rounded-full p-0.5 opacity-70 transition-[opacity,transform] duration-[var(--motion-fast)] hover:opacity-100 active:scale-90"
                onClick={onDismissConfigChanged}
              >
                <X size={12} />
              </button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </header>
  );
}

/** 将软件当前版本号与更新状态收敛到同一胶囊，避免标题栏两侧重复展示版本号 */
function VersionUpdateBadge({
  appVersion,
  updateState,
  busy,
  updateBusy,
  onCheckUpdate,
  onDownloadUpdate,
  onPauseUpdate,
  onInstallUpdate,
}: {
  appVersion: string;
  updateState: UpdateState;
  busy: string;
  updateBusy: string;
  onCheckUpdate: () => Promise<void>;
  onDownloadUpdate: () => Promise<void>;
  onPauseUpdate: () => Promise<void>;
  onInstallUpdate: () => Promise<void>;
}) {
  const currentLabel = appVersion ? `v${appVersion}` : "";
  const isChecking = updateBusy === "check" || updateState.status === "checking";
  const isDownloading = updateState.status === "downloading";
  const isPaused = updateState.status === "paused";
  const isPausedChecking = isChecking && Boolean(updateState.availableVersion) && updateState.progress !== null;
  const isPausing = updateBusy === "pause";
  const isResuming = updateBusy === "download";
  const isInstalling = updateBusy === "install" || busy === "updateInstall";
  const percent = Math.round(updateState.progress?.percent || 0);
  const hasNewVersion = updateState.supported && Boolean(updateState.availableVersion);
  const downloadFailed = updateState.status === "error" && hasNewVersion;
  const nextLabel = hasNewVersion ? `v${updateState.availableVersion}` : "";
  const showSideCheck = hasNewVersion && updateState.status !== "downloaded";

  if (!updateState.supported) {
    return currentLabel ? (
      <span className="rounded-full bg-foreground/[0.06] px-2 py-0.5 font-mono text-[10.5px] text-muted-foreground">
        {currentLabel}
      </span>
    ) : null;
  }

  const sideCheckButton = showSideCheck ? (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="inline-flex">
          <button
            type="button"
            onClick={() => void onCheckUpdate()}
            disabled={isDownloading || isChecking || isInstalling}
            aria-label={isDownloading ? "Pause download to check for updates" : "Check for newer updates"}
            className="inline-flex size-5.5 shrink-0 cursor-pointer items-center justify-center rounded-full border border-border/70 bg-foreground/[0.04] text-muted-foreground transition-[color,background-color,transform] duration-[var(--motion-fast)] ease-[var(--ease-standard)] hover:bg-foreground/[0.1] hover:text-foreground active:scale-[0.9] active:duration-[var(--motion-instant)] disabled:cursor-not-allowed disabled:opacity-40 disabled:active:scale-100"
          >
            <RefreshCw size={10.5} className={isChecking ? "animate-spin" : undefined} />
          </button>
        </span>
      </TooltipTrigger>
      <TooltipContent side="bottom">
        {isDownloading
          ? "Pause download to check for updates"
          : isChecking
            ? "Checking for updates…"
            : "Check for newer updates"}
      </TooltipContent>
    </Tooltip>
  ) : null;

  if (updateState.status === "downloaded") {
    return (
      <button
        type="button"
        onClick={() => void onInstallUpdate()}
        disabled={isInstalling}
        title={nextLabel ? `Restart Heimdall to install ${nextLabel}` : "Restart to update"}
        className="inline-flex h-5.5 cursor-pointer items-center gap-1.5 rounded-full border border-primary/40 bg-primary px-2.5 font-mono text-[10.5px] font-medium text-primary-foreground transition-[opacity,transform] duration-[var(--motion-fast)] ease-[var(--ease-standard)] hover:opacity-90 active:scale-[0.96] active:duration-[var(--motion-instant)] disabled:opacity-50 disabled:active:scale-100"
      >
        {isInstalling ? <Loader2 className="animate-spin" size={10.5} /> : <RotateCcw size={10.5} />}
        <span>{currentLabel ? `${currentLabel} → ${nextLabel} · Restart` : `Install ${nextLabel}`}</span>
      </button>
    );
  }

  if (isDownloading) {
    return (
      <div className="inline-flex items-center gap-1">
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              onClick={() => void onPauseUpdate()}
              disabled={isPausing}
              aria-label={`Downloading ${nextLabel || "update"} (${percent}%), click to pause`}
              className="group inline-flex h-5.5 cursor-pointer items-center gap-1.5 rounded-full border border-primary/30 bg-accent/55 px-2.5 font-mono text-[10.5px] font-medium text-accent-ink transition-[color,background-color,border-color,transform] duration-[var(--motion-fast)] ease-[var(--ease-standard)] hover:border-warning/40 hover:bg-warning-soft/85 hover:text-warning active:scale-[0.96] active:duration-[var(--motion-instant)] disabled:cursor-not-allowed disabled:opacity-60 disabled:active:scale-100"
            >
              {isPausing ? (
                <Loader2 className="animate-spin" size={10.5} />
              ) : (
                <>
                  <Loader2 className="animate-spin group-hover:hidden" size={10.5} />
                  <Pause className="hidden group-hover:block" size={10.5} />
                </>
              )}
              <span className="grid place-items-center">
                <span className={cn("col-start-1 row-start-1", !isPausing && "group-hover:invisible")}>
                  {isPausing ? `Pausing · ${percent}%` : `${currentLabel ? `${currentLabel} · ` : ""}${percent}%`}
                </span>
                {!isPausing && (
                  <span className="invisible col-start-1 row-start-1 group-hover:visible">
                    {`Pause · ${percent}%`}
                  </span>
                )}
              </span>
            </button>
          </TooltipTrigger>
          <TooltipContent side="bottom">
            {`Downloading ${nextLabel || "update"} (${percent}%) · Click to pause`}
          </TooltipContent>
        </Tooltip>
        {sideCheckButton}
      </div>
    );
  }

  if (isPaused || isPausedChecking) {
    return (
      <div className="inline-flex items-center gap-1">
        <Tooltip>
          <TooltipTrigger asChild>
            <span className="inline-flex">
              <button
                type="button"
                onClick={() => void onDownloadUpdate()}
                disabled={isChecking || isResuming}
                aria-label={`Download paused at ${percent}%, click to resume ${nextLabel || "update"}`}
                className="group inline-flex h-5.5 cursor-pointer items-center gap-1.5 rounded-full border border-warning/35 bg-warning-soft/80 px-2.5 font-mono text-[10.5px] font-medium text-warning transition-[color,background-color,border-color,transform] duration-[var(--motion-fast)] ease-[var(--ease-standard)] hover:border-primary/40 hover:bg-accent/70 hover:text-accent-ink active:scale-[0.96] active:duration-[var(--motion-instant)] disabled:cursor-not-allowed disabled:opacity-60 disabled:active:scale-100"
              >
                {isPausedChecking || isResuming ? (
                  <Pause size={10.5} />
                ) : (
                  <>
                    <Pause className="group-hover:hidden" size={10.5} />
                    <Play className="hidden group-hover:block" size={10.5} />
                  </>
                )}
                <span className="grid place-items-center">
                  <span className={cn("col-start-1 row-start-1", !isPausedChecking && !isResuming && "group-hover:invisible")}>
                    {`${currentLabel ? `${currentLabel} · ` : ""}Paused ${percent}%`}
                  </span>
                  {!isPausedChecking && !isResuming && (
                    <span className="invisible col-start-1 row-start-1 group-hover:visible">
                      {`Resume · ${percent}%`}
                    </span>
                  )}
                </span>
              </button>
            </span>
          </TooltipTrigger>
          <TooltipContent side="bottom">
            {isPausedChecking
              ? `Checking for newer updates · Paused at ${percent}%`
              : `Download paused at ${percent}% · Click to resume ${nextLabel || "update"}`}
          </TooltipContent>
        </Tooltip>
        {sideCheckButton}
      </div>
    );
  }

  if (updateState.status === "available" || downloadFailed) {
    return (
      <div className="inline-flex items-center gap-1">
        <button
          type="button"
          onClick={() => void onDownloadUpdate()}
          disabled={isResuming}
          title={updateState.error || `Download Heimdall ${nextLabel}`}
          className={cn(
            "inline-flex h-5.5 cursor-pointer items-center gap-1.5 rounded-full border px-2.5 font-mono text-[10.5px] font-medium transition-[color,background-color,border-color,filter,transform] duration-[var(--motion-fast)] ease-[var(--ease-standard)] active:scale-[0.96] active:duration-[var(--motion-instant)] disabled:opacity-60 disabled:active:scale-100",
            downloadFailed
              ? "border-destructive/35 bg-destructive-soft text-destructive hover:brightness-95"
              : "border-primary/30 bg-accent/55 text-accent-ink hover:bg-accent/80",
          )}
        >
          {isResuming ? <Loader2 className="animate-spin" size={10.5} /> : <Download size={10.5} />}
          <span>
            {downloadFailed
              ? `${currentLabel ? `${currentLabel} · ` : ""}Retry ${nextLabel}`
              : currentLabel
                ? `${currentLabel} → ${nextLabel}`
                : `Update ${nextLabel}`}
          </span>
        </button>
        {sideCheckButton}
      </div>
    );
  }

  return (
    <button
      type="button"
      onClick={() => void onCheckUpdate()}
      disabled={isChecking}
      title={updateState.error || "Check for updates"}
      className={cn(
        "inline-flex h-5.5 cursor-pointer items-center gap-1 rounded-full px-2 font-mono text-[10.5px] transition-[color,background-color,transform] duration-[var(--motion-fast)] ease-[var(--ease-standard)] active:scale-[0.96] active:duration-[var(--motion-instant)] disabled:opacity-50 disabled:active:scale-100",
        updateState.status === "error"
          ? "bg-destructive-soft text-destructive"
          : "bg-foreground/[0.06] text-muted-foreground hover:bg-foreground/[0.1] hover:text-foreground",
      )}
    >
      {isChecking && <RefreshCw className="animate-spin" size={10} />}
      <span>
        {isChecking
          ? `${currentLabel ? `${currentLabel} · ` : ""}Checking…`
          : updateState.status === "error"
            ? `${currentLabel ? `${currentLabel} · ` : ""}Retry check`
            : currentLabel || "Check updates"}
      </span>
    </button>
  );
}

function StatusDetailPopover({ detail }: { detail: string }) {
  const [copied, setCopied] = useState(false);

  async function copyDetail() {
    try {
      await getDesktopApi().writeClipboard(detail);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1400);
    } catch {
      // 忽略剪贴板权限限制
    }
  }

  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="inline-flex size-4 cursor-pointer items-center justify-center rounded-full text-destructive/80 transition-[color,background-color,transform] duration-[var(--motion-fast)] ease-[var(--ease-standard)] hover:bg-destructive-soft hover:text-destructive active:scale-[0.9] active:duration-[var(--motion-instant)]"
          aria-label="Router error details"
          title="View error details"
        >
          <Info size={12} />
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-80 p-3">
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold tracking-wider text-destructive uppercase">Gateway diagnostic</span>
            <Button type="button" variant="ghost" size="icon-xs" onClick={() => void copyDetail()} aria-label="Copy diagnostic">
              {copied ? <Check size={12} className="text-success animate-in zoom-in-75 fade-in-0 duration-[var(--motion-fast)]" /> : <Copy size={12} />}
            </Button>
          </div>
          <p className="r-child border border-destructive/30 bg-destructive-soft px-2.5 py-2 font-mono text-[11.5px] leading-relaxed break-all text-destructive">
            {detail}
          </p>
        </div>
      </PopoverContent>
    </Popover>
  );
}
