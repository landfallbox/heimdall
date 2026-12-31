import * as React from "react";
import { AnimatePresence, motion } from "motion/react";
import {
  ArrowDown,
  ChevronDown,
  ChevronUp,
  Copy,
  Loader2,
  RefreshCw,
  RotateCcw,
  Search,
  Terminal,
  X,
} from "lucide-react";
import { toast } from "sonner";

import {
  formatLogTime,
  LOG_TIME_RANGES,
  parseLogRows,
  type LogTimeRange,
  type LogsFilterState,
} from "../app-model.ts";
import { getDesktopApi } from "../desktop-api.ts";
import { cn } from "../lib/utils.ts";
import { Button } from "../components/ui/button.tsx";
import { Input } from "../components/ui/input.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../components/ui/select.tsx";
import type { LogEntry, LogPage } from "../types.ts";

const LOG_LEVELS = ["info", "warn", "error"] as const;

const TABLE_GRID_COLS =
  "grid grid-cols-[62px_44px_minmax(130px,1.05fr)_minmax(122px,0.9fr)_minmax(124px,0.88fr)_52px_62px] items-center gap-x-4";

interface LogsPageProps {
  logs: LogPage;
  routerActive?: boolean;
  onRefreshLogs: () => Promise<void>;
  onLoadOlderLogs: () => Promise<void>;
  busy: string;
  filterState: LogsFilterState;
  onFilterChange: (next: LogsFilterState) => void;
  vendorOptions: string[];
  modelOptions: string[];
}

async function copyText(text: string, label = "Text") {
  try {
    await getDesktopApi().writeClipboard(text);
    toast.success(`Copied ${label}.`);
  } catch {
    toast.error(`Copy failed.`);
  }
}

function statusTone(statusCode: number): string {
  if (statusCode >= 500) {
    return "bg-destructive-soft text-destructive";
  }
  if (statusCode >= 400) {
    return "bg-warning-soft text-warning";
  }
  if (statusCode >= 200 && statusCode < 300) {
    return "bg-success-soft text-success";
  }
  return "bg-muted text-muted-foreground";
}

function formattedJson(raw: string): string {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

function levelAccent(level: string): { row: string; badge: string; text: string } {
  switch (level.toLowerCase()) {
    case "error":
      return {
        row: "border-l-[3px] border-l-destructive bg-destructive/[0.045] hover:bg-destructive/[0.09]",
        badge: "bg-destructive-soft text-destructive border-destructive/25",
        text: "ERR",
      };
    case "warn":
      return {
        row: "border-l-[3px] border-l-warning bg-warning/[0.045] hover:bg-warning/[0.09]",
        badge: "bg-warning-soft text-warning border-warning/25",
        text: "WRN",
      };
    case "info":
      return {
        row: "border-l-[3px] border-l-transparent hover:bg-muted/45",
        badge: "bg-surface-recessed text-muted-foreground border-border/70",
        text: "INF",
      };
    default:
      return {
        row: "border-l-[3px] border-l-transparent hover:bg-muted/45",
        badge: "bg-surface-recessed text-muted-foreground border-border/70",
        text: level.slice(0, 3).toUpperCase(),
      };
  }
}

export function LogsPage({
  logs,
  routerActive = false,
  onRefreshLogs,
  onLoadOlderLogs,
  busy,
  filterState,
  onFilterChange,
  vendorOptions,
  modelOptions,
}: LogsPageProps) {
  const [keywordInput, setKeywordInput] = React.useState(filterState.keyword);
  const [selectedId, setSelectedId] = React.useState<string | null>(null);
  const [staggerRows, setStaggerRows] = React.useState(true);
  const [isXl, setIsXl] = React.useState(() =>
    typeof window !== "undefined" ? window.matchMedia("(min-width: 1280px)").matches : false,
  );

  React.useEffect(() => {
    const mq = window.matchMedia("(min-width: 1280px)");
    const update = () => setIsXl(mq.matches);
    mq.addEventListener("change", update);
    return () => mq.removeEventListener("change", update);
  }, []);

  React.useEffect(() => {
    setStaggerRows(true);
    const timer = window.setTimeout(() => setStaggerRows(false), 2000);
    return () => window.clearTimeout(timer);
  }, [filterState]);
  const rows = React.useMemo(() => parseLogRows(logs.lines), [logs.lines]);
  const selectedIndex = React.useMemo(
    () => (selectedId ? rows.findIndex((r) => r.id === selectedId) : -1),
    [rows, selectedId],
  );
  const selectedRow: LogEntry | null = selectedIndex >= 0 ? rows[selectedIndex] : null;

  const filterActive =
    filterState.levels.length > 0 ||
    Boolean(filterState.vendor || filterState.model || filterState.keyword.trim() || filterState.timeRange !== "all");

  const listRef = React.useRef<HTMLDivElement>(null);
  const [stuck, setStuck] = React.useState(true);
  const stuckRef = React.useRef(true);
  const [newCount, setNewCount] = React.useState(0);
  const prevRef = React.useRef<{ len: number; last: string | undefined }>({ len: 0, last: undefined });
  stuckRef.current = stuck;

  function scrollToBottom() {
    requestAnimationFrame(() => {
      const element = listRef.current;
      if (element) {
        element.scrollTop = element.scrollHeight;
      }
    });
  }

  React.useEffect(() => {
    const lines = logs.lines;
    const prev = prevRef.current;
    const last = lines[lines.length - 1];
    if (lines.length < prev.len || (lines.length === prev.len && last !== prev.last)) {
      setNewCount(0);
      setStuck(true);
      scrollToBottom();
    } else if (lines.length > prev.len) {
      if (last === prev.last) {
        // 加载更早历史日志时保持滚动位置
      } else if (stuckRef.current) {
        scrollToBottom();
      } else {
        setNewCount((count) => count + (lines.length - prev.len));
      }
    }
    prevRef.current = { len: lines.length, last };
  }, [logs.lines]);

  React.useEffect(() => {
    const timer = window.setTimeout(() => {
      if (keywordInput !== filterState.keyword) {
        onFilterChange({ ...filterState, keyword: keywordInput });
      }
    }, 300);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [keywordInput]);

  function toggleLevel(level: string) {
    const levels = filterState.levels.includes(level)
      ? filterState.levels.filter((item) => item !== level)
      : [...filterState.levels, level];
    onFilterChange({ ...filterState, levels });
  }

  function handleResetFilters() {
    setKeywordInput("");
    onFilterChange({
      levels: [],
      vendor: "",
      model: "",
      keyword: "",
      timeRange: "all",
    });
  }

  function handleScroll(event: React.UIEvent<HTMLDivElement>) {
    const element = event.currentTarget;
    const distanceFromBottom = element.scrollHeight - element.scrollTop - element.clientHeight;
    const nowStuck = distanceFromBottom < 80;
    if (nowStuck !== stuck) {
      setStuck(nowStuck);
    }
    if (nowStuck) {
      setNewCount(0);
    }
    if (element.scrollTop < 80 && logs.hasMore && busy !== "olderLogs") {
      void onLoadOlderLogs();
    }
  }

  return (
    <div className="mx-auto flex h-full min-h-0 w-full max-w-[1440px] flex-col gap-4 px-7 py-5">
      {/* 单行集成筛选与控制工具栏 */}
      <div style={{ "--i": 0 } as React.CSSProperties} className="stagger-item flex shrink-0 flex-wrap items-center justify-between gap-1.5 r-contain [--nest-gap:8px] corner-continuous border border-border bg-card p-2 shadow-card">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
          <div className="flex items-center gap-0.5 rounded-full border border-border/80 bg-surface-recessed p-1">
            {LOG_LEVELS.map((level) => {
              const active = filterState.levels.includes(level);
              return (
                <button
                  key={level}
                  type="button"
                  onClick={() => toggleLevel(level)}
                  className={cn(
                    "cursor-pointer rounded-full px-2.5 py-1 text-[10.5px] font-semibold uppercase tracking-wider transition-[color,background-color,border-color,transform] duration-[var(--motion-fast)] ease-[var(--ease-standard)] active:scale-[0.95] active:duration-[var(--motion-instant)]",
                    active
                      ? level === "error"
                        ? "border border-destructive/30 bg-destructive-soft text-destructive"
                        : level === "warn"
                          ? "border border-warning/30 bg-warning-soft text-warning"
                          : "border border-primary/30 bg-accent text-accent-ink"
                      : "border border-transparent text-muted-foreground hover:text-foreground",
                  )}
                >
                  {level}
                </button>
              );
            })}
          </div>

          <Select
            value={filterState.vendor || "all"}
            onValueChange={(value) => onFilterChange({ ...filterState, vendor: value === "all" ? "" : value })}
          >
            <SelectTrigger size="sm" className="w-[128px]" aria-label="Filter by vendor">
              <SelectValue placeholder="Vendor" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All vendors</SelectItem>
              {vendorOptions.map((vendor) => (
                <SelectItem key={vendor} value={vendor}>
                  {vendor}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          <Select
            value={filterState.model || "all"}
            onValueChange={(value) => onFilterChange({ ...filterState, model: value === "all" ? "" : value })}
          >
            <SelectTrigger size="sm" className="w-[134px] font-mono text-xs" aria-label="Filter by model">
              <SelectValue placeholder="Model" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All models</SelectItem>
              {modelOptions.map((model) => (
                <SelectItem key={model} value={model} className="font-mono text-xs">
                  {model}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          <Select
            value={filterState.timeRange}
            onValueChange={(value) => onFilterChange({ ...filterState, timeRange: value as LogTimeRange })}
          >
            <SelectTrigger size="sm" className="w-[92px]" aria-label="Time range">
              <SelectValue placeholder="Time range" />
            </SelectTrigger>
            <SelectContent>
              {LOG_TIME_RANGES.map((range) => (
                <SelectItem key={range.value} value={range.value} className="text-xs">
                  {range.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          <div className="relative min-w-[130px] flex-1">
            <Search size={13} className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={keywordInput}
              onChange={(event) => setKeywordInput(event.target.value)}
              placeholder="Search logs..."
              className="h-8 rounded-full pr-7 pl-8 text-xs"
            />
            {keywordInput && (
              <button
                type="button"
                onClick={() => setKeywordInput("")}
                className="absolute top-1/2 right-2 -translate-y-1/2 cursor-pointer rounded-full p-0.5 text-muted-foreground transition-[color,transform] duration-[var(--motion-fast)] hover:text-foreground active:scale-90"
                title="Clear search"
              >
                <X size={12} />
              </button>
            )}
          </div>

          {filterActive && (
            <Button variant="ghost" size="sm" onClick={handleResetFilters}>
              <RotateCcw size={12} />
              <span>Reset</span>
            </Button>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5 border-l border-border/60 pl-2">
          <span className="rounded-full bg-surface-recessed px-2.5 py-1 font-mono text-[10.5px] tabular-nums text-muted-foreground">
            {rows.length}
          </span>
          {routerActive && (
            <span
              className={cn(
                "flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[10.5px] font-medium",
                stuck
                  ? "border-success/30 bg-success-soft text-success"
                  : "border-border bg-surface-recessed text-muted-foreground",
              )}
              title={stuck ? "Auto-following new log lines" : "Scroll paused while browsing history"}
            >
              <span className={cn("size-1.5 rounded-full", stuck ? "animate-status-pulse bg-success" : "bg-muted-foreground/50")} />
              {stuck ? "Live" : "Paused"}
            </span>
          )}
          <Button variant="ghost" size="sm" onClick={() => void onRefreshLogs()} disabled={busy === "logs"}>
            {busy === "logs" ? <Loader2 className="animate-spin" size={12.5} /> : <RefreshCw size={12.5} />}
            <span>Refresh</span>
          </Button>
        </div>
      </div>

      {/* 左右分栏：高密度日志流 + 右侧滑出 Payload 检视抽屉 */}
      {rows.length === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center r-contain corner-continuous border border-dashed border-border bg-card/50 py-16 text-center text-sm text-muted-foreground">
          <div className="mb-2.5 flex size-10 items-center justify-center rounded-full bg-surface-recessed text-muted-foreground">
            {busy === "logs" ? <Loader2 className="animate-spin" size={18} /> : <Terminal size={18} />}
          </div>
          <p className="font-medium text-foreground">
            {busy === "logs"
              ? "Loading runtime logs…"
              : filterActive
                ? "No entries match the current filter."
                : "No log entries yet."}
          </p>
          {filterActive && busy !== "logs" && (
            <button
              type="button"
              onClick={handleResetFilters}
              className="mt-2 cursor-pointer text-xs font-medium text-primary underline underline-offset-4 hover:opacity-80"
            >
              Clear all filters
            </button>
          )}
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 gap-4">
          {/* 左侧日志流列表 */}
          <div style={{ "--i": 1 } as React.CSSProperties} className="stagger-item relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden r-contain corner-continuous border border-border bg-card shadow-card">
            <div className="flex min-h-0 flex-1 flex-col overflow-x-auto">
              <div className="flex min-h-0 min-w-[680px] flex-1 flex-col">
                <div
                  className={cn(
                    TABLE_GRID_COLS,
                    "shrink-0 border-b border-border/70 bg-surface-recessed px-4 py-2.5 text-[10px] font-semibold tracking-wider text-muted-foreground uppercase select-none",
                  )}
                >
                  <span className="text-left">Time</span>
                  <span className="text-center">Level</span>
                  <span className="text-left">Event</span>
                  <span className="text-left">Vendor</span>
                  <span className="text-left">Model</span>
                  <span className="text-center">Status</span>
                  <span className="text-right">Latency</span>
                </div>

                <div ref={listRef} className="flex min-h-0 flex-1 flex-col overflow-y-auto" onScroll={handleScroll}>
                  {logs.hasMore && (
                    <div
                      className={cn(
                        "border-b border-border/50 bg-surface-recessed/50 py-2 text-center text-[11px] text-muted-foreground",
                        busy === "olderLogs" && "animate-pulse",
                      )}
                    >
                      {busy === "olderLogs" ? "Loading older entries…" : "Scroll up for older entries"}
                    </div>
                  )}
                  {rows.map((row, rowIndex) => {
                    const accent = levelAccent(row.level);
                    const selected = row.id === selectedId;
                    const visibleOffset = rowIndex - Math.max(0, rows.length - 8);
                    const shouldStaggerRow = staggerRows && visibleOffset >= 0;
                    return (
                      <div
                        key={row.id}
                        role="button"
                        tabIndex={0}
                        aria-selected={selected}
                        style={shouldStaggerRow ? ({ "--i": visibleOffset } as React.CSSProperties) : undefined}
                        onClick={() => setSelectedId((curr) => (curr === row.id ? null : row.id))}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            setSelectedId((curr) => (curr === row.id ? null : row.id));
                          }
                        }}
                        className={cn(
                          TABLE_GRID_COLS,
                          "min-h-[40px] cursor-pointer border-b border-border/40 px-4 py-2 font-mono text-[12px] transition-colors duration-[var(--motion-instant)] ease-[var(--ease-standard)] outline-none last:border-b-0",
                          shouldStaggerRow && "stagger-item-fast",
                          accent.row,
                          selected && "!border-l-primary !bg-accent/70",
                        )}
                      >
                        <time className="text-left font-mono text-[11px] tabular-nums text-muted-foreground">
                          {formatLogTime(row.time) || "—"}
                        </time>

                        <div className="flex justify-center">
                          <span
                            className={cn(
                              "flex h-[18px] w-[38px] items-center justify-center rounded-full border font-mono text-[10px] font-bold tracking-wider",
                              accent.badge,
                            )}
                          >
                            {accent.text}
                          </span>
                        </div>

                        <div className="flex min-w-0 items-center overflow-hidden text-left">
                          <span
                            className="truncate text-[12px] font-semibold text-foreground"
                            title={row.message || row.event}
                          >
                            {row.event}
                          </span>
                        </div>

                        <div className="flex items-center overflow-hidden text-left">
                          {row.vendor ? (
                            <span
                              className="inline-block max-w-full truncate rounded-full border border-border/60 bg-surface-recessed px-2 py-0.5 text-[10.5px] text-muted-foreground"
                              title={`Vendor: ${row.vendor}`}
                            >
                              {row.vendor}
                            </span>
                          ) : (
                            <span className="text-[11px] text-muted-foreground/35">—</span>
                          )}
                        </div>

                        <div className="flex items-center overflow-hidden text-left">
                          {row.model ? (
                            <span className="inline-block max-w-full truncate font-mono text-[11px] text-foreground/85" title={`Model: ${row.model}`}>
                              {row.model}
                            </span>
                          ) : (
                            <span className="text-[11px] text-muted-foreground/35">—</span>
                          )}
                        </div>

                        <div className="flex justify-center font-mono text-[11px]">
                          {row.statusCode !== undefined ? (
                            <span className={cn("rounded-full px-2 py-px font-semibold tabular-nums", statusTone(row.statusCode))}>
                              {row.statusCode}
                            </span>
                          ) : (
                            <span className="text-muted-foreground/35">—</span>
                          )}
                        </div>

                        <div className="text-right font-mono text-[11px] tabular-nums text-muted-foreground">
                          {row.elapsedMs !== undefined ? `${row.elapsedMs}ms` : "—"}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>

            <AnimatePresence>
              {!stuck && newCount > 0 && (
                <motion.button
                  key="new-logs-pill"
                  type="button"
                  initial={{ opacity: 0, y: 8, scale: 0.92 }}
                  animate={{ opacity: 1, y: 0, scale: 1 }}
                  exit={{ opacity: 0, y: 6, scale: 0.94 }}
                  whileHover={{ scale: 1.03 }}
                  whileTap={{ scale: 0.95 }}
                  transition={{ duration: 0.16, ease: [0.16, 1, 0.3, 1] }}
                  className="absolute right-4 bottom-4 z-10 flex cursor-pointer items-center gap-1.5 rounded-full bg-primary px-3.5 py-1.5 text-[11.5px] font-semibold text-primary-foreground shadow-float"
                  onClick={() => {
                    setNewCount(0);
                    setStuck(true);
                    scrollToBottom();
                  }}
                >
                  <ArrowDown size={13} />
                  <span>{newCount} new</span>
                </motion.button>
              )}
            </AnimatePresence>
          </div>

          {/* 右侧详情检视抽屉 */}
          <AnimatePresence initial={false}>
            {selectedRow && (
              <motion.aside
                key="log-inspector"
                aria-label="Log entry inspector"
                initial={{ width: 0, opacity: 0 }}
                animate={{ width: isXl ? 356 : 310, opacity: 1 }}
                exit={{ width: 0, opacity: 0 }}
                transition={{
                  width: { duration: 0.24, ease: [0.16, 1, 0.3, 1] },
                  opacity: { duration: 0.16, ease: [0.16, 1, 0.3, 1] },
                }}
                className="flex shrink-0 flex-col overflow-hidden r-contain [--nest-gap:14px] corner-continuous border border-border bg-card shadow-card"
              >
                <motion.div
                  initial={{ x: 14 }}
                  animate={{ x: 0 }}
                  exit={{ x: 14 }}
                  transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
                  style={{ width: isXl ? 356 : 310 }}
                  className="flex h-full min-h-0 flex-col"
                >
                  <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/70 bg-surface-recessed px-3.5 py-2.5">
                    <div className="flex min-w-0 items-center gap-2">
                      <span
                        className={cn(
                          "rounded-full border px-2 py-0.5 font-mono text-[10px] font-bold uppercase",
                          levelAccent(selectedRow.level).badge,
                        )}
                      >
                        {levelAccent(selectedRow.level).text}
                      </span>
                      <span className="truncate font-mono text-xs font-semibold text-foreground">{selectedRow.event}</span>
                    </div>

                    <div className="flex shrink-0 items-center gap-0.5">
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        disabled={selectedIndex <= 0}
                        onClick={() => selectedIndex > 0 && setSelectedId(rows[selectedIndex - 1].id)}
                        title="Previous log entry"
                        aria-label="Previous log entry"
                      >
                        <ChevronUp size={13} />
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        disabled={selectedIndex >= rows.length - 1}
                        onClick={() => selectedIndex < rows.length - 1 && setSelectedId(rows[selectedIndex + 1].id)}
                        title="Next log entry"
                        aria-label="Next log entry"
                      >
                        <ChevronDown size={13} />
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        onClick={() => setSelectedId(null)}
                        title="Close inspector"
                        aria-label="Close inspector"
                      >
                        <X size={13} />
                      </Button>
                    </div>
                  </div>

                  <div key={selectedRow.id} className="flex flex-1 flex-col gap-3 overflow-y-auto p-3.5">
                    <div style={{ "--i": 0 } as React.CSSProperties} className="stagger-item-fast grid grid-cols-2 gap-2 text-xs">
                      <MetaCell label="Time" value={selectedRow.time ? new Date(selectedRow.time).toLocaleString() : "—"} mono />
                      <MetaCell label="Status / Latency" value={`${selectedRow.statusCode ?? "—"} · ${selectedRow.elapsedMs !== undefined ? `${selectedRow.elapsedMs}ms` : "—"}`} mono />
                      <MetaCell label="Vendor" value={selectedRow.vendor || "—"} />
                      <MetaCell label="Model" value={selectedRow.model || "—"} mono />
                    </div>

                    {selectedRow.requestId && (
                      <div
                        style={{ "--i": 1 } as React.CSSProperties}
                        className="stagger-item-fast flex items-center justify-between gap-2 r-child border border-border bg-surface-recessed px-2.5 py-1.5 text-xs"
                      >
                        <div className="min-w-0">
                          <span className="block text-[10px] font-semibold tracking-wide text-muted-foreground uppercase">Request ID</span>
                          <code className="block truncate font-mono text-[11px] text-foreground select-all">{selectedRow.requestId}</code>
                        </div>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          onClick={() => void copyText(selectedRow.requestId, "Request ID")}
                          aria-label="Copy Request ID"
                        >
                          <Copy size={12} />
                        </Button>
                      </div>
                    )}

                    {selectedRow.message && (
                      <div
                        style={{ "--i": selectedRow.requestId ? 2 : 1 } as React.CSSProperties}
                        className={cn(
                          "stagger-item-fast r-child border p-2.5 font-mono text-[11.5px] leading-relaxed break-words whitespace-pre-wrap",
                          selectedRow.level === "error"
                            ? "border-destructive/30 bg-destructive-soft text-destructive"
                            : selectedRow.level === "warn"
                              ? "border-warning/30 bg-warning-soft text-warning"
                              : "border-border bg-surface-recessed text-foreground",
                        )}
                      >
                        {selectedRow.message}
                      </div>
                    )}

                    <div
                      style={
                        {
                          "--i": 1 + (selectedRow.requestId ? 1 : 0) + (selectedRow.message ? 1 : 0),
                        } as React.CSSProperties
                      }
                      className="stagger-item-fast flex min-h-0 flex-1 flex-col gap-1.5"
                    >
                      <div className="flex items-center justify-between">
                        <span className="text-[10.5px] font-semibold tracking-wider text-muted-foreground uppercase">Raw Payload</span>
                        <Button type="button" variant="outline" size="xs" onClick={() => void copyText(selectedRow.raw, "JSON")}>
                          <Copy size={11.5} />
                          <span>Copy JSON</span>
                        </Button>
                      </div>
                      <pre className="flex-1 overflow-auto r-child border border-border bg-surface-recessed p-3 font-mono text-[11px] leading-relaxed text-foreground/90 whitespace-pre-wrap break-words">
                        {formattedJson(selectedRow.raw)}
                      </pre>
                    </div>
                  </div>
                </motion.div>
              </motion.aside>
            )}
          </AnimatePresence>
        </div>
      )}
    </div>
  );
}

function MetaCell({ label, value, mono = false }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="min-w-0 r-child border border-border/70 bg-surface-recessed px-3 py-2">
      <span className="block text-[10px] font-semibold tracking-wide text-muted-foreground uppercase">{label}</span>
      <span className={cn("mt-0.5 block truncate text-[11.5px] text-foreground", mono && "font-mono")} title={value}>
        {value}
      </span>
    </div>
  );
}
