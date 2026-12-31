import { type CSSProperties, useMemo, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import {
  GitBranch,
  Inbox,
  Settings,
  Trash2,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { getDesktopApi } from "../desktop-api.ts";
import { cn } from "../lib/utils.ts";
import { Button } from "../components/ui/button.tsx";
import type { InboxStateSnapshot } from "../types.ts";

interface InboxPageProps {
  state: InboxStateSnapshot | null;
  onStateChange: (state: InboxStateSnapshot) => void;
  onOpenSettings: () => void;
}

type SourceFilter = "all" | "copilot" | "antigravity" | "codex";

function sourceMeta(source: string): { label: string; className: string; dot: string } {
  if (source === "copilot") {
    return {
      label: "Copilot",
      className: "bg-sky-500/12 text-sky-700 ring-1 ring-inset ring-sky-500/20 dark:bg-sky-400/15 dark:text-sky-300 dark:ring-sky-400/25",
      dot: "bg-sky-500 dark:bg-sky-400",
    };
  }
  if (source === "antigravity") {
    return {
      label: "AGY",
      className: "bg-violet-500/12 text-violet-700 ring-1 ring-inset ring-violet-500/20 dark:bg-violet-400/15 dark:text-violet-300 dark:ring-violet-400/25",
      dot: "bg-violet-500 dark:bg-violet-400",
    };
  }
  if (source === "codex") {
    return {
      label: "Codex",
      className: "bg-emerald-500/12 text-emerald-700 ring-1 ring-inset ring-emerald-500/20 dark:bg-emerald-400/15 dark:text-emerald-300 dark:ring-emerald-400/25",
      dot: "bg-emerald-500 dark:bg-emerald-400",
    };
  }
  return {
    label: source || "Agent",
    className: "bg-slate-500/12 text-slate-700 ring-1 ring-inset ring-slate-500/20 dark:bg-slate-400/15 dark:text-slate-300 dark:ring-slate-400/25",
    dot: "bg-slate-400",
  };
}

function formatRelativeTime(unixSec: number): string {
  const diff = Math.max(0, Math.floor(Date.now() / 1000) - unixSec);
  if (diff < 60) return "just now";
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86400)}d ago`;
}

export function InboxPage({ state, onStateChange, onOpenSettings }: InboxPageProps) {
  const [filter, setFilter] = useState<SourceFilter>("all");

  const items = state?.items ?? [];
  const filteredItems = useMemo(() => {
    if (filter === "all") return items;
    return items.filter((item) => item.source === filter);
  }, [items, filter]);

  const handleJump = (id: string) => {
    void getDesktopApi()
      .jumpToInboxSession(id)
      .then(() => getDesktopApi().getInboxState().then(onStateChange))
      .catch((err) => toast.error((err as Error).message));
  };

  const handleRemove = (event: React.MouseEvent, id: string) => {
    event.stopPropagation();
    void getDesktopApi()
      .removeInboxItem(id)
      .then(onStateChange)
      .catch((err) => toast.error((err as Error).message));
  };

  const handleClearAll = () => {
    void getDesktopApi()
      .clearInbox()
      .then(onStateChange)
      .catch((err) => toast.error((err as Error).message));
  };

  return (
    <div className="mx-auto flex w-full max-w-[780px] flex-col gap-4 px-8 py-6">
      <div style={{ "--i": 0 } as CSSProperties} className="stagger-item flex items-center justify-between gap-4">
        <h1 className="text-[19px] font-semibold tracking-tight text-foreground">Inbox</h1>
        <div className="flex items-center gap-2">
          <Button
            size="sm"
            variant="outline"
            onClick={onOpenSettings}
          >
            <Settings size={12.5} />
            <span>Settings</span>
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={items.length === 0}
            onClick={handleClearAll}
          >
            <Trash2 size={12.5} />
            <span>Clear all</span>
          </Button>
        </div>
      </div>

      <section
        style={{ "--i": 1 } as CSSProperties}
        className="stagger-item flex min-h-[300px] flex-col gap-3 r-contain [--nest-gap:20px] corner-continuous border border-border bg-card p-5 shadow-card"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            {(["all", "copilot", "antigravity", "codex"] as SourceFilter[]).map((src) => {
              const count = src === "all" ? items.length : items.filter((item) => item.source === src).length;
              const active = filter === src;
              return (
                <button
                  key={src}
                  type="button"
                  onClick={() => setFilter(src)}
                  className={cn(
                    "relative cursor-pointer rounded-full px-2.5 py-1 text-[11.5px] font-medium transition-[color,transform] duration-[var(--motion-fast)] ease-[var(--ease-standard)] active:scale-[0.96] active:duration-[var(--motion-instant)]",
                    active ? "text-primary-foreground" : "bg-surface-recessed text-muted-foreground hover:text-foreground",
                  )}
                >
                  {active && (
                    <motion.span
                      layoutId="inbox-filter-pill"
                      transition={{ type: "spring", stiffness: 520, damping: 42 }}
                      className="absolute inset-0 rounded-full bg-primary"
                    />
                  )}
                  <span className="relative z-10">
                    {src === "all" ? "All" : sourceMeta(src).label}
                    <span className="ml-1 opacity-75 tabular-nums">{count}</span>
                  </span>
                </button>
              );
            })}
          </div>
          <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
            {filteredItems.length} pending
          </span>
        </div>

        {filteredItems.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 r-child border border-dashed border-border/80 py-14 text-muted-foreground">
            <Inbox size={22} className="opacity-45" />
            <span className="text-[12.5px]">No pending sessions</span>
          </div>
        ) : (
          <ul className="flex flex-col gap-1.5">
            <AnimatePresence initial={false}>
              {filteredItems.map((item) => {
                const meta = sourceMeta(item.source);
                return (
                  <motion.li
                    key={item.id}
                    layout
                    initial={{ opacity: 0, y: 6 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0, x: 18 }}
                    transition={{ duration: 0.16, ease: [0.16, 1, 0.3, 1] }}
                    onClick={() => handleJump(item.id)}
                    className="group flex cursor-pointer items-center gap-3 r-child border border-transparent bg-surface-recessed/55 px-3.5 py-2.5 transition-[border-color,background-color,transform] duration-[var(--motion-fast)] ease-[var(--ease-standard)] hover:border-border hover:bg-accent/50 active:scale-[0.99] active:duration-[var(--motion-instant)]"
                  >
                    <span
                      className={cn(
                        "inline-flex shrink-0 items-center gap-1.5 rounded-sm px-1.5 py-0.5 text-[10.5px] font-semibold",
                        meta.className,
                      )}
                    >
                      <span className={cn("size-1.5 rounded-full", meta.dot)} />
                      <span>{meta.label}</span>
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="truncate text-[13px] font-medium text-foreground">
                          {item.project}
                        </span>
                        {item.branch && (
                          <span className="inline-flex shrink-0 items-center gap-1 rounded-xs bg-foreground/[0.06] px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                            <GitBranch size={10} />
                            {item.branch}
                          </span>
                        )}
                        {item.turnCount > 1 && (
                          <span className="shrink-0 rounded-full bg-primary/10 px-1.5 py-0.5 font-mono text-[10px] font-medium text-accent-ink">
                            ×{item.turnCount}
                          </span>
                        )}
                      </div>
                      <p className="mt-0.5 truncate text-[12px] text-muted-foreground">
                        {item.summary}
                      </p>
                    </div>
                    <span className="shrink-0 font-mono text-[11px] text-muted-foreground tabular-nums">
                      {formatRelativeTime(item.updatedAt)}
                    </span>
                    <button
                      type="button"
                      aria-label="Remove session"
                      onClick={(event) => handleRemove(event, item.id)}
                      className="flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-sm text-muted-foreground opacity-0 scale-95 transition-[opacity,background-color,color,transform] duration-[var(--motion-fast)] ease-[var(--ease-standard)] group-hover:scale-100 group-hover:opacity-100 hover:bg-destructive/15 hover:text-destructive active:scale-90"
                    >
                      <X size={13} />
                    </button>
                  </motion.li>
                );
              })}
            </AnimatePresence>
          </ul>
        )}
      </section>
    </div>
  );
}
