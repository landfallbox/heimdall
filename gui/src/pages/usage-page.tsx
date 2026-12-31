import * as React from "react";
import { motion } from "motion/react";
import { ArrowDown, ArrowUp, Loader2, RefreshCw } from "lucide-react";

import { SegmentedControl } from "../components/segmented-control.tsx";
import { UsageChart, type UsageChartMetric } from "../components/usage-chart.tsx";
import { formatCacheHitPercent, formatCompactTokenCount, formatCosts, formatTokenCount } from "../lib/format.ts";
import { cn } from "../lib/utils.ts";
import { Button } from "../components/ui/button.tsx";
import { Card, CardAction, CardContent, CardHeader, CardTitle } from "../components/ui/card.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../components/ui/select.tsx";
import type { UsageGroup, UsagePeriod, UsageRange, UsageSummary, UsageUnpricedModel } from "../types.ts";

type BreakdownMode = "models" | "vendors";
type SortColumn = "totalTokens" | "requestCount" | "cacheRate" | "cost";

interface UsageQueryState {
  range: UsageRange;
  vendor: string;
  model: string;
}

interface UsagePageProps {
  usage: UsageSummary | null;
  query: UsageQueryState;
  onQueryChange: (next: UsageQueryState) => void;
  onRefreshUsage: () => void;
  busy: string;
}

const RANGE_GROUPS: Array<Array<{ value: UsageRange; label: string; title: string }>> = [
  [{ value: "day", label: "Today", title: "Today (00:00–now, hourly)" }],
  [
    { value: "7d", label: "7D", title: "Last 7 rolling days" },
    { value: "30d", label: "30D", title: "Last 30 rolling days" },
  ],
  [
    { value: "week", label: "Week", title: "Calendar week (since Monday)" },
    { value: "month", label: "Month", title: "Calendar month (since the 1st)" },
    { value: "year", label: "Year", title: "Calendar year (monthly buckets)" },
  ],
  [{ value: "all", label: "All", title: "All recorded usage (monthly buckets)" }],
];

const RANGE_TITLES: Record<UsageRange, string> = {
  day: "Today (hourly)",
  "7d": "Last 7 days",
  "30d": "Last 30 days",
  week: "This week",
  month: "This month",
  year: "This year (monthly)",
  all: "All time (monthly)",
};

export function UsagePage({ usage, query, onQueryChange, onRefreshUsage, busy }: UsagePageProps) {
  const [chartMetric, setChartMetric] = React.useState<UsageChartMetric>("tokens");
  const [breakdownMode, setBreakdownMode] = React.useState<BreakdownMode>("models");
  const [sortColumn, setSortColumn] = React.useState<SortColumn>("totalTokens");
  const [sortDir, setSortDir] = React.useState<"asc" | "desc">("desc");

  if (!usage) {
    return (
      <div className="mx-auto w-full max-w-[1440px] px-7 py-5">
        <div className="flex min-h-[260px] items-center justify-center gap-2.5 r-contain corner-continuous border border-border bg-card text-sm text-muted-foreground shadow-card">
          <Loader2 className={busy === "usage" ? "animate-spin" : ""} size={16} />
          <span>{busy === "usage" ? "Loading usage…" : "No usage data loaded."}</span>
        </div>
      </div>
    );
  }

  const activeRange = query.range;
  const selected: UsagePeriod = usage.selected || usage.periods.month;
  const series = usage.series || usage.daily;
  const granularity = usage.granularity || "day";
  const unpricedModels: UsageUnpricedModel[] = usage.unpricedModels || [];
  const vendorOptions = usage.filters?.vendors || [];
  const modelOptions = usage.filters?.models || [];
  const groups = breakdownMode === "models" ? usage.models || [] : usage.vendors || [];

  const boundedCached = Math.min(selected.cachedInputTokens || 0, selected.inputTokens || 0);
  const uncachedInput = Math.max(0, (selected.inputTokens || 0) - boundedCached);
  const avgTokensPerReq = selected.requestCount > 0 ? Math.round(selected.totalTokens / selected.requestCount) : 0;
  const cacheHitLabel = formatCacheHitPercent(boundedCached, selected.inputTokens);
  const cacheSavings = selected.cacheSavings || [];
  const trackedPct = selected.requestCount > 0 && (selected.usageKnownCount ?? selected.requestCount) < selected.requestCount
    ? Math.min(99, Math.round((selected.usageCoverage ?? 1) * 100))
    : Math.round((selected.usageCoverage ?? 1) * 100);
  const hasUnpriced = unpricedModels.length > 0 || (selected.usageKnownCount ?? selected.requestCount) > (selected.pricedRequestCount ?? selected.requestCount);
  const pricedPct = hasUnpriced
    ? Math.min(99, Math.round((selected.priceCoverage ?? 1) * 100))
    : Math.round((selected.priceCoverage ?? 1) * 100);
  const unpricedTooltip = unpricedModels.length > 0
    ? `Unpriced: ${unpricedModels.map((item) => `${item.name} (${item.requestCount.toLocaleString()} reqs)`).join(", ")}`
    : "All usage-known requests matched a price.";

  function handleSort(column: SortColumn) {
    if (sortColumn === column) {
      setSortDir((current) => (current === "desc" ? "asc" : "desc"));
    } else {
      setSortColumn(column);
      setSortDir("desc");
    }
  }

  return (
    <div className="mx-auto flex w-full max-w-[1440px] flex-col gap-4 px-7 py-5">
      {/* Global range & filter toolbar (aligned with Logs page control rhythm) */}
      <div style={{ "--i": 0 } as React.CSSProperties} className="stagger-item flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <div
            className="inline-flex h-8 items-center rounded-full border border-border bg-surface-recessed p-0.5"
            role="group"
            aria-label="Usage time range"
          >
            {RANGE_GROUPS.map((group, groupIdx) => (
              <React.Fragment key={group.map((item) => item.value).join("-")}>
                {groupIdx > 0 && <span className="mx-0.5 h-3.5 w-px bg-border/90" aria-hidden="true" />}
                {group.map((item) => {
                  const active = activeRange === item.value;
                  return (
                    <button
                      key={item.value}
                      type="button"
                      title={item.title}
                      aria-pressed={active}
                      onClick={() => onQueryChange({ ...query, range: item.value })}
                      className={cn(
                        "relative h-full cursor-pointer rounded-full px-2.5 text-[12px] font-medium whitespace-nowrap transition-[color,transform] duration-[var(--motion-fast)] ease-[var(--ease-standard)] active:scale-[0.96] active:duration-[var(--motion-instant)]",
                        active ? "text-foreground" : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      {active && (
                        <motion.span
                          layoutId="usage-range-pill"
                          transition={{ type: "spring", stiffness: 520, damping: 42 }}
                          className="absolute inset-0 rounded-full bg-card shadow-sm ring-1 ring-border/70"
                        />
                      )}
                      <span className="relative z-10">{item.label}</span>
                    </button>
                  );
                })}
              </React.Fragment>
            ))}
          </div>

          <Select
            value={query.vendor || "all"}
            onValueChange={(value) => onQueryChange({ ...query, vendor: value === "all" ? "" : value })}
          >
            <SelectTrigger size="sm" className="h-8 w-[140px] rounded-full text-xs" aria-label="Filter by vendor">
              <SelectValue placeholder="All vendors" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all" className="text-xs">All vendors</SelectItem>
              {vendorOptions.map((vendor) => (
                <SelectItem key={vendor} value={vendor} className="text-xs">
                  {vendor}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          <Select
            value={query.model || "all"}
            onValueChange={(value) => onQueryChange({ ...query, model: value === "all" ? "" : value })}
          >
            <SelectTrigger size="sm" className="h-8 w-[164px] rounded-full font-mono text-xs" aria-label="Filter by model">
              <SelectValue placeholder="All models" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all" className="text-xs">All models</SelectItem>
              {modelOptions.map((model) => (
                <SelectItem key={model} value={model} className="font-mono text-xs">
                  {model}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        <div className="flex items-center gap-2">
          {usage.timeZone && (
            <span className="hidden rounded-full border border-border/70 bg-surface-recessed px-2.5 py-0.5 font-mono text-[11px] text-muted-foreground xl:inline-block">
              {usage.timeZone}
            </span>
          )}
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onRefreshUsage}
            disabled={busy === "usage"}
            className="h-8 rounded-full px-3 text-xs"
          >
            <RefreshCw size={12.5} className={busy === "usage" ? "animate-spin" : undefined} />
            <span>Refresh</span>
          </Button>
        </div>
      </div>

      {/* 4 uniform single-metric KPI cards with CSS subgrid alignment */}
      <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-4 lg:grid-rows-[auto_auto_auto]">
        <KpiCard
          index={1}
          title="Total tokens"
          value={
            <span className="truncate font-mono text-2xl leading-tight font-semibold tabular-nums text-foreground" title={formatTokenCount(selected.totalTokens)}>
              {formatCompactTokenCount(selected.totalTokens)}
            </span>
          }
          sub={`${formatCompactTokenCount(uncachedInput)} uncached · ${formatCompactTokenCount(selected.outputTokens)} out`}
          subTitle={`Total input ${formatTokenCount(selected.inputTokens)} · Uncached ${formatTokenCount(uncachedInput)} · Cached ${formatTokenCount(boundedCached)} · Output ${formatTokenCount(selected.outputTokens)}`}
          badge={
            <span className="size-2 shrink-0 rounded-full bg-primary" aria-hidden="true" />
          }
        />

        <KpiCard
          index={1.4}
          title="Requests"
          value={
            <span className="truncate font-mono text-2xl leading-tight font-semibold tabular-nums text-foreground">
              {selected.requestCount.toLocaleString()}
            </span>
          }
          sub={selected.requestCount > 0 ? `${formatCompactTokenCount(avgTokensPerReq)} avg / req` : "No requests yet"}
          badge={
            <span
              className={cn(
                "rounded-full px-2 py-0.5 font-mono text-[10px] font-semibold tabular-nums",
                selected.requestCount > 0 && trackedPct < 100
                  ? "bg-warning-soft text-warning"
                  : "border border-border/70 bg-surface-recessed text-muted-foreground",
              )}
              title="Share of requests that reported token usage."
            >
              {trackedPct}% tracked
            </span>
          }
        />

        <KpiCard
          index={1.8}
          title="Est. cost"
          value={<EqualWeightCosts costs={selected.costs} />}
          sub={
            unpricedModels.length > 0
              ? `${unpricedModels.length} ${unpricedModels.length === 1 ? "model" : "models"} unpriced`
              : selected.costs.length > 0
                ? "All models priced"
                : "No pricing data"
          }
          subTitle={unpricedTooltip}
          badge={
            selected.requestCount > 0 && pricedPct < 100 ? (
              <span
                className="rounded-full bg-warning-soft px-2 py-0.5 font-mono text-[10px] font-semibold tabular-nums text-warning"
                title={unpricedTooltip}
              >
                {pricedPct}% priced
              </span>
            ) : (
              <span
                className="rounded-full border border-border/70 bg-surface-recessed px-2 py-0.5 font-mono text-[10px] font-semibold tabular-nums text-muted-foreground"
                title="Share of usage-known requests with a resolved price."
              >
                {pricedPct}% priced
              </span>
            )
          }
        />

        <KpiCard
          index={2.2}
          title="Cache hit rate"
          value={
            <span className="truncate font-mono text-2xl leading-tight font-semibold tabular-nums text-foreground">
              {cacheHitLabel}
            </span>
          }
          sub={
            cacheSavings.length > 0
              ? `Est. saved ${formatCosts(cacheSavings)}`
              : boundedCached > 0
                ? "No cached pricing delta"
                : "No cache hits"
          }
          subTitle={
            cacheSavings.length > 0
              ? `Estimated savings vs standard input price: ${formatCosts(cacheSavings)}`
              : undefined
          }
          badge={
            <span
              className={cn(
                "rounded-full px-2 py-0.5 font-mono text-[10px] font-semibold tabular-nums",
                boundedCached > 0
                  ? "bg-success-soft text-success"
                  : "border border-border/70 bg-surface-recessed text-muted-foreground",
              )}
              title={`${formatTokenCount(boundedCached)} / ${formatTokenCount(selected.inputTokens)} input tokens cached`}
            >
              {formatCompactTokenCount(boundedCached)} hit
            </span>
          }
        />
      </div>

      {/* Trend chart card */}
      <Card style={{ "--i": 3 } as React.CSSProperties} className="stagger-item gap-3">
        <CardHeader className="pb-0">
          <CardTitle className="text-[14.5px]">Usage trend · {RANGE_TITLES[activeRange]}</CardTitle>
          <CardAction className="flex flex-wrap items-center justify-end gap-2">
            <SegmentedControl
              size="sm"
              options={[
                { value: "tokens", label: "Tokens" },
                { value: "cost", label: "Cost" },
                { value: "cache", label: "Cache hit" },
              ]}
              value={chartMetric}
              onChange={setChartMetric}
              className="w-fit"
            />
          </CardAction>
        </CardHeader>
        <CardContent>
          <UsageChart days={series} granularity={granularity} metric={chartMetric} initialDelayMs={150} />
        </CardContent>
      </Card>

      {/* Aligned Breakdown table */}
      <BreakdownTableCard
        rangeLabel={RANGE_TITLES[activeRange]}
        mode={breakdownMode}
        onModeChange={setBreakdownMode}
        models={usage.models || []}
        vendors={usage.vendors || []}
        groups={groups}
        sortColumn={sortColumn}
        sortDir={sortDir}
        onSort={handleSort}
      />
    </div>
  );
}

function KpiCard({
  index,
  title,
  value,
  sub,
  subTitle,
  badge,
}: {
  index: number;
  title: string;
  value: React.ReactNode;
  sub: string;
  subTitle?: string;
  badge?: React.ReactNode;
}) {
  return (
    <div
      style={{ "--i": index } as React.CSSProperties}
      className="stagger-item flex flex-col justify-between gap-2 r-contain [--nest-gap:16px] corner-continuous border border-border bg-card px-4 py-3.5 shadow-card transition-[border-color] duration-[var(--motion-fast)] ease-[var(--ease-standard)] hover:border-foreground/15 lg:row-span-3 lg:grid lg:grid-rows-subgrid lg:gap-y-2"
    >
      <div className="flex min-h-[20px] items-center justify-between gap-2">
        <span className="text-[10.5px] font-bold tracking-wider text-muted-foreground uppercase">{title}</span>
        {badge}
      </div>
      <div className="flex min-w-0 items-center">{value}</div>
      <div className="truncate font-mono text-[11px] text-muted-foreground tabular-nums" title={subTitle || sub}>
        {sub}
      </div>
    </div>
  );
}

function EqualWeightCosts({ costs }: { costs: Array<{ currency: string; amount: number }> }) {
  if (!costs.length) {
    return (
      <span className="font-mono text-2xl leading-tight font-semibold text-muted-foreground/55">
        --
      </span>
    );
  }
  if (costs.length === 1) {
    return (
      <span className="whitespace-nowrap font-mono text-2xl leading-tight font-semibold tabular-nums text-foreground">
        {formatCosts(costs)}
      </span>
    );
  }
  const visible = costs.slice(0, 2);
  const hiddenCount = costs.length - visible.length;
  const fullTitle = costs.map((cost) => formatCosts([cost])).join(" · ");
  return (
    <div
      className="flex min-w-0 flex-col gap-0.5 font-mono text-[15px] leading-snug font-semibold tabular-nums text-foreground"
      title={fullTitle}
    >
      {visible.map((cost) => (
        <span key={cost.currency} className="whitespace-nowrap">
          {formatCosts([cost])}
        </span>
      ))}
      {hiddenCount > 0 && (
        <span className="text-[11px] font-medium text-muted-foreground">+{hiddenCount} more</span>
      )}
    </div>
  );
}

function sortGroups(groups: UsageGroup[], column: SortColumn, dir: "asc" | "desc"): UsageGroup[] {
  const factor = dir === "asc" ? 1 : -1;
  return [...groups].sort((left, right) => {
    let diff = 0;
    if (column === "totalTokens") {
      diff = left.totalTokens - right.totalTokens;
    } else if (column === "requestCount") {
      diff = left.requestCount - right.requestCount;
    } else if (column === "cacheRate") {
      const leftRate = left.inputTokens > 0 ? Math.min(left.cachedInputTokens || 0, left.inputTokens) / left.inputTokens : 0;
      const rightRate = right.inputTokens > 0 ? Math.min(right.cachedInputTokens || 0, right.inputTokens) / right.inputTokens : 0;
      diff = leftRate - rightRate;
    } else {
      const leftCost = left.costs.reduce((sum, item) => sum + item.amount, 0);
      const rightCost = right.costs.reduce((sum, item) => sum + item.amount, 0);
      diff = leftCost - rightCost;
    }
    return diff !== 0 ? diff * factor : left.name.localeCompare(right.name);
  });
}

function BreakdownTableCard({
  rangeLabel,
  mode,
  onModeChange,
  models,
  vendors,
  groups,
  sortColumn,
  sortDir,
  onSort,
}: {
  rangeLabel: string;
  mode: BreakdownMode;
  onModeChange: (next: BreakdownMode) => void;
  models: UsageGroup[];
  vendors: UsageGroup[];
  groups: UsageGroup[];
  sortColumn: SortColumn;
  sortDir: "asc" | "desc";
  onSort: (column: SortColumn) => void;
}) {
  const totalTokensSum = Math.max(1, groups.reduce((sum, group) => sum + group.totalTokens, 0));
  const sorted = React.useMemo(() => sortGroups(groups, sortColumn, sortDir), [groups, sortColumn, sortDir]);
  const [animateRows, setAnimateRows] = React.useState(true);
  const [rowBaseDelay, setRowBaseDelay] = React.useState("780ms");
  const isFirstModeRef = React.useRef(true);

  React.useEffect(() => {
    const base = isFirstModeRef.current ? "780ms" : "100ms";
    isFirstModeRef.current = false;
    setRowBaseDelay(base);
    setAnimateRows(true);
    const timer = window.setTimeout(() => setAnimateRows(false), 3400);
    return () => window.clearTimeout(timer);
  }, [mode]);

  const sortHeader = (column: SortColumn, label: string, alignRight = true) => {
    const active = sortColumn === column;
    return (
      <button
        type="button"
        onClick={() => onSort(column)}
        className={cn(
          "inline-flex cursor-pointer items-center gap-1 text-[10.5px] font-semibold tracking-wider uppercase transition-[color,transform] duration-[var(--motion-fast)] ease-[var(--ease-standard)] hover:text-foreground active:scale-[0.96] active:duration-[var(--motion-instant)]",
          alignRight && "justify-end",
          active ? "text-foreground" : "text-muted-foreground",
        )}
      >
        <span
          className={cn(
            "inline-flex w-[11px] shrink-0 items-center justify-center transition-[opacity,transform] duration-[var(--motion-fast)] ease-[var(--ease-standard)]",
            active ? "opacity-100" : "opacity-0",
          )}
          aria-hidden="true"
        >
          {sortDir === "asc" ? <ArrowUp size={11} /> : <ArrowDown size={11} />}
        </span>
        <span className="whitespace-nowrap">{label}</span>
      </button>
    );
  };

  return (
    <Card style={{ "--i": 4 } as React.CSSProperties} className="stagger-item min-h-[320px] gap-0 overflow-hidden py-0">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 px-5 py-3">
        <span className="text-[14px] font-semibold">Breakdown · {rangeLabel}</span>
        <SegmentedControl
          size="sm"
          options={[
            { value: "models", label: `By model (${models.length})` },
            { value: "vendors", label: `By vendor (${vendors.length})` },
          ]}
          value={mode}
          onChange={onModeChange}
          className="w-fit"
        />
      </div>

      {sorted.length === 0 ? (
        <div className="py-10 text-center text-xs text-muted-foreground">
          No usage recorded for this selection.
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full table-fixed border-collapse text-xs">
            <thead>
              <tr className="border-b border-border/70 text-[10.5px] font-semibold tracking-wider text-muted-foreground uppercase">
                <th className="w-[28%] px-5 py-2.5 text-left font-semibold">
                  {mode === "models" ? "Model" : "Vendor"}
                </th>
                <th className="w-[10%] px-3 py-2.5 text-right">{sortHeader("requestCount", "Reqs")}</th>
                <th className="w-[12%] px-3 py-2.5 text-right">{sortHeader("totalTokens", "Tokens")}</th>
                <th className="w-[10%] px-3 py-2.5 text-right font-semibold">Share</th>
                <th className="w-[13%] px-3 py-2.5 text-right">{sortHeader("cacheRate", "Cache hit")}</th>
                <th className="w-[14%] px-3 py-2.5 text-right">{sortHeader("cost", "Est. cost")}</th>
                <th className="w-[13%] px-5 py-2.5 text-right font-semibold">Saved</th>
              </tr>
            </thead>
            <tbody>
              {sorted.map((group, idx) => {
                const chartColor = `var(--chart-${(idx % 6) + 1})`;
                const shareRatio = group.totalTokens / totalTokensSum;
                const shareLabel = shareRatio > 0 && shareRatio < 0.01 ? "<1%" : `${Math.round(shareRatio * 100)}%`;
                const boundedCached = Math.min(group.cachedInputTokens || 0, group.inputTokens || 0);
                const uncachedInput = Math.max(0, (group.inputTokens || 0) - boundedCached);
                const cacheHitLabel = formatCacheHitPercent(boundedCached, group.inputTokens);
                const cacheSavings = group.cacheSavings || [];
                const isUnpriced = (group.usageKnownCount ?? group.requestCount) > 0 && group.costs.length === 0;
                const rowTitle = [
                  `Input ${formatTokenCount(group.inputTokens)}`,
                  `Uncached ${formatTokenCount(uncachedInput)}`,
                  `Cached ${formatTokenCount(boundedCached)} (${cacheHitLabel})`,
                  `Output ${formatTokenCount(group.outputTokens)}`,
                  cacheSavings.length > 0 ? `Est. saved ${formatCosts(cacheSavings)}` : "",
                ]
                  .filter(Boolean)
                  .join(" · ");

                return (
                  <tr
                    key={`${mode}-${group.name}`}
                    title={rowTitle}
                    style={
                      animateRows
                        ? ({ "--i": idx, "--stagger-base": rowBaseDelay } as React.CSSProperties)
                        : undefined
                    }
                    className={cn(
                      "border-b border-border/50 transition-colors duration-[var(--motion-fast)] ease-[var(--ease-standard)] last:border-b-0 hover:bg-muted/45",
                      animateRows && "stagger-item",
                    )}
                  >
                    <td className="px-5 py-2.5">
                      <span className="flex min-w-0 items-center gap-2">
                        <i className="size-2 shrink-0 rounded-full" style={{ background: chartColor }} />
                        <span className={cn("truncate font-medium text-foreground", mode === "models" && "font-mono text-[12px]")}>
                          {group.name}
                        </span>
                      </span>
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono tabular-nums text-muted-foreground">
                      {group.requestCount.toLocaleString()}
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono font-semibold tabular-nums text-foreground">
                      {formatCompactTokenCount(group.totalTokens)}
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono text-[11px] tabular-nums text-muted-foreground">
                      {shareLabel}
                    </td>
                    <td className="px-3 py-2.5 text-right">
                      {group.inputTokens > 0 ? (
                        <span
                          className={cn(
                            "inline-flex rounded-full px-2 py-0.5 font-mono text-[10.5px] font-semibold tabular-nums",
                            boundedCached > 0
                              ? "bg-success-soft text-success"
                              : "border border-border/70 bg-surface-recessed text-muted-foreground",
                          )}
                          title={`${formatTokenCount(boundedCached)} / ${formatTokenCount(group.inputTokens)} cached`}
                        >
                          {cacheHitLabel}
                        </span>
                      ) : (
                        <span className="font-mono text-muted-foreground/60">--</span>
                      )}
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono tabular-nums">
                      {isUnpriced ? (
                        <span className="text-[11.5px] font-medium text-warning">Unpriced</span>
                      ) : group.costs.length > 0 ? (
                        <span className="whitespace-nowrap font-medium text-foreground">
                          {group.costs.length > 1
                            ? group.costs.map((cost) => formatCosts([cost])).join(" · ")
                            : formatCosts(group.costs)}
                        </span>
                      ) : (
                        <span className="text-muted-foreground/60">--</span>
                      )}
                    </td>
                    <td className="px-5 py-2.5 text-right font-mono tabular-nums text-muted-foreground">
                      {cacheSavings.length > 0 ? formatCosts(cacheSavings) : "—"}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}
