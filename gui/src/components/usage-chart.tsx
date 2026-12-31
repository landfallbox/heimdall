import * as React from "react";

import { formatCacheHitPercent, formatCompactTokenCount, formatCosts, formatTokenCount } from "../lib/format.ts";
import { cn } from "../lib/utils.ts";
import type { ChartSegment, UsageCost, UsageDaily, UsageGranularity } from "../types.ts";

export type UsageChartMetric = "tokens" | "cost" | "cache";

function sumCostAmount(costs: UsageCost[] | undefined) {
  return (costs || []).reduce((sum, cost) => sum + cost.amount, 0);
}

function cacheHitPercentValue(day: UsageDaily) {
  if (!day.inputTokens || day.inputTokens <= 0) {
    return 0;
  }
  const boundedCached = Math.min(day.cachedInputTokens || 0, day.inputTokens);
  return (boundedCached / day.inputTokens) * 100;
}

function formatCompactCost(value: number) {
  return new Intl.NumberFormat(undefined, {
    notation: value >= 1000 ? "compact" : "standard",
    maximumFractionDigits: value >= 1000 ? 1 : 2,
  }).format(value);
}

function usageModelColor(index: number, model: string) {
  if (model === "Other") {
    return "var(--chart-other)";
  }
  const colors = ["var(--chart-1)", "var(--chart-2)", "var(--chart-3)", "var(--chart-4)", "var(--chart-5)", "var(--chart-6)"];
  return colors[index % colors.length];
}

function niceChartMaximum(value: number) {
  const magnitude = 10 ** Math.floor(Math.log10(value));
  const normalized = value / magnitude;
  const rounded = normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 5 ? 5 : 10;
  return rounded * magnitude;
}

// 与 grid-rows-[188px_18px] 的绘图区高度保持一致
const CHART_HEIGHT_PX = 188;
const MIN_SEGMENT_PX = 2.5;
const MIN_SEGMENT_PCT = (MIN_SEGMENT_PX / CHART_HEIGHT_PX) * 100;

interface DrawnSegment extends ChartSegment {
  heightPercent: number;
}

// 为有数据的切片应用最小保底高度，避免极端倾斜数据下小切片被舍入为 0 像素。
function allocateSegmentHeights(segments: ChartSegment[], chartMaximum: number): DrawnSegment[] {
  const raw = segments.map((segment) => (segment.totalTokens > 0 ? (segment.totalTokens / chartMaximum) * 100 : 0));
  const withData = raw.filter((value) => value > 0).length;
  const reserved = withData * MIN_SEGMENT_PCT;
  if (reserved >= 100) {
    const even = 100 / withData;
    return segments.map((segment, index) => ({ ...segment, heightPercent: raw[index] > 0 ? even : 0 }));
  }
  const excess = raw.map((value) => Math.max(0, value - MIN_SEGMENT_PCT));
  const totalExcess = excess.reduce((sum, value) => sum + value, 0);
  const scale = totalExcess > 0 ? Math.min(1, (100 - reserved) / totalExcess) : 0;
  return segments.map((segment, index) => ({ ...segment, heightPercent: raw[index] > 0 ? MIN_SEGMENT_PCT + excess[index] * scale : 0 }));
}

function usageModelSegments(day: UsageDaily, activeModels: string[], otherBaseModels: string[], otherVisible: boolean, modelColors: Map<string, string>): ChartSegment[] {
  const totals = new Map((day.models || []).map((model) => [model.name, model.totalTokens]));
  const segments: ChartSegment[] = activeModels.map((name) => ({ name, totalTokens: totals.get(name) || 0, color: modelColors.get(name) }));
  if (otherVisible) {
    segments.push({
      name: "Other",
      totalTokens: (day.models || []).reduce((sum, model) => sum + (otherBaseModels.includes(model.name) ? 0 : model.totalTokens), 0),
      color: modelColors.get("Other"),
    });
  }
  return segments;
}

function formatAxisLabel(dateKey: string, granularity: UsageGranularity) {
  if (granularity === "hour") {
    return dateKey.slice(11, 16) || dateKey;
  }
  if (granularity === "month") {
    return dateKey;
  }
  return dateKey.slice(5);
}

function shouldShowAxisLabel(index: number, total: number, granularity: UsageGranularity) {
  if (total <= 12) {
    return true;
  }
  if (index === 0 || index === total - 1) {
    return true;
  }
  const step = granularity === "hour" ? 6 : Math.max(2, Math.ceil(total / 5));
  return index % step === 0 && index < total - Math.max(2, Math.floor(step / 2));
}

export function UsageChart({
  days,
  metric = "tokens",
  granularity = "day",
  emptyLabel,
  initialDelayMs = 0,
}: {
  days: UsageDaily[];
  metric?: UsageChartMetric;
  granularity?: UsageGranularity;
  emptyLabel?: string;
  initialDelayMs?: number;
}) {
  const [hiddenModels, setHiddenModels] = React.useState<Set<string>>(() => new Set());
  const [hoveredModel, setHoveredModel] = React.useState<string | null>(null);
  const [mountDelayActive, setMountDelayActive] = React.useState(() => initialDelayMs > 0);

  React.useEffect(() => {
    if (!mountDelayActive) return;
    const timer = window.setTimeout(() => setMountDelayActive(false), initialDelayMs + 1900);
    return () => window.clearTimeout(timer);
  }, [mountDelayActive, initialDelayMs]);

  const rawDailyValues = days.map((day) => (
    metric === "cost"
      ? sumCostAmount(day.costs)
      : metric === "cache"
        ? cacheHitPercentValue(day)
        : day.totalTokens
  ));
  const hasRawData = metric === "cache"
    ? days.some((day) => day.inputTokens > 0)
    : rawDailyValues.some((value) => value > 0);

  if (!hasRawData || days.length === 0) {
    return (
      <div className="flex h-[200px] items-center justify-center r-child border border-dashed border-border bg-surface-recessed/40 text-xs text-muted-foreground">
        {emptyLabel || (
          metric === "cost"
            ? "No cost recorded for this range."
            : metric === "cache"
              ? "No input tokens recorded for this range."
              : "No usage recorded for this range."
        )}
      </div>
    );
  }

  const modelTotals = new Map<string, number>();
  for (const day of days) {
    for (const model of day.models || []) {
      modelTotals.set(model.name, (modelTotals.get(model.name) || 0) + model.totalTokens);
    }
  }
  const rankedModels = [...modelTotals.entries()]
    .filter(([, total]) => total > 0)
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]));
  const visibleModels = rankedModels.slice(0, 5).map(([name]) => name);
  const hasOtherModels = rankedModels.length > visibleModels.length;
  const legendModels = [...visibleModels, ...(hasOtherModels ? ["Other"] : [])];
  const modelColors = new Map(legendModels.map((name, index) => [name, usageModelColor(index, name)]));

  const isTokens = metric === "tokens";
  const isCache = metric === "cache";
  const hoverDimModel = hoveredModel && !hiddenModels.has(hoveredModel) ? hoveredModel : null;
  const activeModels = isTokens ? visibleModels.filter((name) => !hiddenModels.has(name)) : [];
  const activeModelSet = new Set(activeModels);
  const otherVisible = hasOtherModels && !hiddenModels.has("Other");

  const dailyValues = days.map((day) => {
    if (metric === "cost") {
      return sumCostAmount(day.costs);
    }
    if (isCache) {
      return cacheHitPercentValue(day);
    }
    const models = day.models || [];
    let sum = models.reduce((acc, model) => acc + (activeModelSet.has(model.name) ? model.totalTokens : 0), 0);
    if (otherVisible) {
      sum += models.reduce((acc, model) => acc + (visibleModels.includes(model.name) ? 0 : model.totalTokens), 0);
    }
    return sum;
  });

  const hasMultipleCurrencies = new Set(days.flatMap((day) => (day.costs || []).map((cost) => cost.currency))).size > 1;
  const chartMaximum = isCache ? 100 : niceChartMaximum(Math.max(metric === "cost" ? 0.01 : 1, ...dailyValues));
  const formatTick = metric === "cost"
    ? formatCompactCost
    : isCache
      ? (value: number) => `${Math.round(value)}%`
      : formatCompactTokenCount;
  const ticks = [chartMaximum, chartMaximum * 0.75, chartMaximum * 0.5, chartMaximum * 0.25, 0];
  const barStaggerStepMs = days.length > 1 ? Math.min(85, Math.round(1150 / (days.length - 1))) : 0;
  const gridColumnsStyle = { gridTemplateColumns: `repeat(${days.length}, minmax(4px, 1fr))` };

  function toggleModel(model: string) {
    setHiddenModels((current) => {
      const next = new Set(current);
      if (next.has(model)) {
        next.delete(model);
      } else {
        next.add(model);
      }
      return next;
    });
  }

  function clearHover(model: string) {
    setHoveredModel((current) => (current === model ? null : current));
  }

  return (
    <div className="flex flex-col gap-3">
      {isTokens ? (
        <div className="flex min-w-0 flex-wrap items-center gap-x-3.5 gap-y-1.5" aria-label="Chart legend">
          {legendModels.map((model) => {
            const hidden = hiddenModels.has(model);
            return (
              <button
                key={model}
                type="button"
                aria-pressed={hidden}
                title={hidden ? `Show ${model}` : `Hide ${model}`}
                onClick={() => toggleModel(model)}
                onMouseEnter={() => setHoveredModel(model)}
                onMouseLeave={() => clearHover(model)}
                onFocus={() => setHoveredModel(model)}
                onBlur={() => clearHover(model)}
                className={cn(
                  "flex min-w-0 max-w-[190px] cursor-pointer items-center gap-1.5 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground outline-none transition-[background-color,color,opacity,transform] duration-[var(--motion-fast)] ease-[var(--ease-standard)] hover:bg-muted/60 hover:text-foreground active:scale-[0.96] active:duration-[var(--motion-instant)] focus-visible:ring-2 focus-visible:ring-ring/50",
                  hidden && "opacity-40 line-through",
                )}
              >
                <i
                  className="size-2 shrink-0 rounded-full transition-[background-color,box-shadow] duration-[var(--motion-fast)] ease-[var(--ease-standard)]"
                  style={
                    hidden
                      ? { background: "transparent", boxShadow: `inset 0 0 0 1.5px ${modelColors.get(model)}` }
                      : { background: modelColors.get(model) }
                  }
                />
                <span className="truncate font-mono text-[11px]">{model}</span>
              </button>
            );
          })}
        </div>
      ) : (
        <div className="flex min-w-0 items-center justify-between gap-2 px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground" aria-label="Chart legend">
          <span className="flex items-center gap-1.5">
            <i className="size-2 shrink-0 rounded-full" style={{ background: isCache ? "var(--chart-2)" : "var(--chart-1)" }} />
            <span>{isCache ? "Cache hit rate (% of input tokens)" : "Estimated cost (hover for currency breakdown)"}</span>
          </span>
          {metric === "cost" && hasMultipleCurrencies && (
            <span className="text-[10.5px] text-warning">Mixed currencies summed nominally</span>
          )}
        </div>
      )}

      <div className="grid grid-cols-[50px_minmax(0,1fr)] grid-rows-[188px_18px] gap-x-2.5 gap-y-1.5">
        <div className="flex flex-col justify-between text-right font-mono text-[10px] tabular-nums text-muted-foreground" aria-hidden="true">
          {ticks.map((tick) => (
            <span key={tick}>{formatTick(tick)}</span>
          ))}
        </div>

        <div
          className="relative min-w-0"
          aria-label={
            metric === "cost"
              ? "Estimated cost trend"
              : isCache
                ? "Cache hit rate trend"
                : "Token usage trend"
          }
        >
          <div className="pointer-events-none absolute inset-0 flex flex-col justify-between" aria-hidden="true">
            {ticks.map((tick, idx) => (
              <span
                key={tick}
                className={cn(
                  "w-full border-t",
                  idx === ticks.length - 1 ? "border-border" : "border-dashed border-border/65",
                )}
              />
            ))}
          </div>
          <div className="absolute inset-0 z-[1] grid gap-1" style={gridColumnsStyle}>
            {days.map((day, index) => {
              const segments = metric === "cost"
                ? [{ name: "Estimated cost", totalTokens: sumCostAmount(day.costs), color: "var(--chart-1)" }]
                : isCache
                  ? [{ name: "Cache hit rate", totalTokens: cacheHitPercentValue(day), color: "var(--chart-2)" }]
                  : usageModelSegments(day, activeModels, visibleModels, otherVisible, modelColors);
              const drawnSegments = isTokens
                ? allocateSegmentHeights(segments, chartMaximum)
                : segments.map((segment) => ({
                  ...segment,
                  heightPercent: segment.totalTokens > 0 ? Math.max(1.5, (segment.totalTokens / chartMaximum) * 100) : 0,
                }));
              const barHeightPercent = Math.min(100, drawnSegments.reduce((sum, segment) => sum + segment.heightPercent, 0));
              const edge = index < Math.min(4, Math.ceil(days.length * 0.2))
                ? "start"
                : index > days.length - Math.min(5, Math.ceil(days.length * 0.25))
                  ? "end"
                  : "";
              return (
                <div
                  className="group relative flex min-w-0 items-end rounded-t-xs transition-colors duration-[var(--motion-fast)] ease-[var(--ease-standard)] hover:bg-muted/35"
                  key={day.date}
                >
                  <div
                    key={`${day.date}-${metric}-${days.length}`}
                    className={cn(
                      "chart-bar-rise flex w-full flex-col-reverse overflow-hidden rounded-t-xs transition-[filter] duration-[var(--motion-fast)] ease-[var(--ease-standard)] group-hover:brightness-110",
                      days.length <= 7 && "mx-auto max-w-[72px]",
                    )}
                    style={
                      {
                        height: `${barHeightPercent}%`,
                        "--bar-i": index,
                        "--bar-step": `${barStaggerStepMs}ms`,
                        "--chart-base-delay": mountDelayActive ? `${initialDelayMs}ms` : "0ms",
                      } as React.CSSProperties
                    }
                  >
                    {drawnSegments.map((segment) => (
                      <i
                        key={segment.name}
                        className="w-full shrink-0 transition-opacity duration-[var(--motion-fast)] ease-[var(--ease-standard)]"
                        style={{
                          height: barHeightPercent > 0 ? `${(segment.heightPercent / barHeightPercent) * 100}%` : "0%",
                          background: segment.color,
                          opacity: hoverDimModel && hoverDimModel !== segment.name ? 0.35 : 1,
                        }}
                      />
                    ))}
                  </div>
                  <UsageChartTooltip day={day} segments={segments} metric={metric} edge={edge} />
                </div>
              );
            })}
          </div>
        </div>

        <div aria-hidden="true" />
        <div className="grid gap-1 font-mono text-[10px] text-muted-foreground" style={gridColumnsStyle} aria-hidden="true">
          {days.map((day, index) => {
            const isLast = index === days.length - 1;
            const showLabel = shouldShowAxisLabel(index, days.length, granularity);
            return (
              <span key={day.date} className={cn("whitespace-nowrap", isLast && days.length > 1 && "text-right", days.length <= 12 && "text-center")}>
                {showLabel ? formatAxisLabel(day.date, granularity) : ""}
              </span>
            );
          })}
        </div>
      </div>
    </div>
  );
}

function UsageChartTooltip({
  day,
  segments,
  metric = "tokens",
  edge,
}: {
  day: UsageDaily;
  segments: ChartSegment[];
  metric?: UsageChartMetric;
  edge: string;
}) {
  const boundedCached = Math.min(day.cachedInputTokens || 0, day.inputTokens || 0);
  const cacheHitLabel = formatCacheHitPercent(boundedCached, day.inputTokens);
  const cacheSavings = day.cacheSavings || [];
  const hasSavings = cacheSavings.length > 0;

  return (
    <div
      className={cn(
        "pointer-events-none absolute top-2 left-1/2 z-10 flex w-56 -translate-x-1/2 translate-y-1 scale-95 flex-col gap-2 rounded-2xl corner-continuous border border-border bg-popover p-3 text-popover-foreground opacity-0 shadow-float transition-[opacity,transform] duration-[var(--motion-fast)] ease-[var(--ease-standard)] group-hover:translate-y-0 group-hover:scale-100 group-hover:opacity-100",
        edge === "start" && "left-0 translate-x-0",
        edge === "end" && "right-0 left-auto translate-x-0",
      )}
    >
      <div className="flex items-center justify-between border-b border-border/60 pb-1.5">
        <strong className="font-mono text-xs font-semibold">{day.date}</strong>
        {day.requestCount !== undefined && (
          <span className="text-[10.5px] tabular-nums text-muted-foreground">{day.requestCount} reqs</span>
        )}
      </div>
      <dl className="grid gap-1">
        {metric === "cost" ? (
          <>
            <div className="grid grid-cols-[minmax(0,1fr)_max-content] items-start gap-2.5">
              <dt className="text-[11px] text-muted-foreground">Est. cost</dt>
              <dd className="flex flex-col items-end font-mono text-[11px] font-medium tabular-nums">
                {day.costs.length > 0
                  ? day.costs.map((cost) => <span key={cost.currency}>{formatCosts([cost])}</span>)
                  : <span className="text-muted-foreground">--</span>}
              </dd>
            </div>
            {hasSavings && (
              <div className="grid grid-cols-[minmax(0,1fr)_max-content] items-center gap-2.5">
                <dt className="text-[11px] text-muted-foreground">Est. saved</dt>
                <dd className="font-mono text-[11px] font-medium tabular-nums text-muted-foreground">{formatCosts(cacheSavings)}</dd>
              </div>
            )}
          </>
        ) : metric === "cache" ? (
          <>
            <div className="grid grid-cols-[minmax(0,1fr)_max-content] items-center gap-2.5">
              <dt className="text-[11px] text-muted-foreground">Cache hit</dt>
              <dd className="font-mono text-[11px] font-semibold tabular-nums">{cacheHitLabel}</dd>
            </div>
            <div className="grid grid-cols-[minmax(0,1fr)_max-content] items-center gap-2.5">
              <dt className="text-[11px] text-muted-foreground">Cached</dt>
              <dd className="font-mono text-[11px] tabular-nums">{formatTokenCount(boundedCached)}</dd>
            </div>
            <div className="grid grid-cols-[minmax(0,1fr)_max-content] items-center gap-2.5">
              <dt className="text-[11px] text-muted-foreground">Input</dt>
              <dd className="font-mono text-[11px] tabular-nums">{formatTokenCount(day.inputTokens)}</dd>
            </div>
            {hasSavings && (
              <div className="grid grid-cols-[minmax(0,1fr)_max-content] items-center gap-2.5">
                <dt className="text-[11px] text-muted-foreground">Est. saved</dt>
                <dd className="font-mono text-[11px] tabular-nums text-muted-foreground">{formatCosts(cacheSavings)}</dd>
              </div>
            )}
          </>
        ) : (
          <>
            <div className="grid grid-cols-[minmax(0,1fr)_max-content] items-center gap-2.5">
              <dt className="text-[11px] text-muted-foreground">Total tokens</dt>
              <dd className="font-mono text-[11px] font-semibold tabular-nums">{formatTokenCount(day.totalTokens)}</dd>
            </div>
            <div className="grid grid-cols-[minmax(0,1fr)_max-content] items-center gap-2.5">
              <dt className="text-[11px] text-muted-foreground">Input</dt>
              <dd className="font-mono text-[11px] tabular-nums">{formatTokenCount(day.inputTokens)}</dd>
            </div>
            <div className="grid grid-cols-[minmax(0,1fr)_max-content] items-center gap-2.5">
              <dt className="text-[11px] text-muted-foreground">Cached</dt>
              <dd className="font-mono text-[11px] tabular-nums">
                {formatTokenCount(boundedCached)}
                {day.inputTokens > 0 && (
                  <span className="ml-1 text-[10px] text-muted-foreground">({cacheHitLabel})</span>
                )}
              </dd>
            </div>
            <div className="grid grid-cols-[minmax(0,1fr)_max-content] items-center gap-2.5">
              <dt className="text-[11px] text-muted-foreground">Output</dt>
              <dd className="font-mono text-[11px] tabular-nums">{formatTokenCount(day.outputTokens)}</dd>
            </div>
            <div className="grid grid-cols-[minmax(0,1fr)_max-content] items-start gap-2.5">
              <dt className="text-[11px] text-muted-foreground">Est. cost</dt>
              <dd className="flex flex-col items-end font-mono text-[11px] tabular-nums">
                {day.costs.length > 0
                  ? day.costs.map((cost) => <span key={cost.currency}>{formatCosts([cost])}</span>)
                  : <span className="text-muted-foreground">--</span>}
              </dd>
            </div>
            {hasSavings && (
              <div className="grid grid-cols-[minmax(0,1fr)_max-content] items-center gap-2.5">
                <dt className="text-[11px] text-muted-foreground">Est. saved</dt>
                <dd className="font-mono text-[11px] tabular-nums text-muted-foreground">{formatCosts(cacheSavings)}</dd>
              </div>
            )}
          </>
        )}
      </dl>
      {metric === "tokens" && segments.length > 1 && (
        <div className="grid gap-1 border-t border-border/60 pt-1.5">
          {segments
            .filter((segment) => segment.totalTokens > 0)
            .map((segment) => (
              <span key={segment.name} className="grid grid-cols-[8px_minmax(0,1fr)_max-content] items-center gap-2 text-[11px] text-muted-foreground">
                <i className="size-2 rounded-full" style={{ background: segment.color }} />
                <b className="truncate font-mono text-[10.5px] font-medium text-foreground" title={segment.name}>
                  {segment.name}
                </b>
                <span className="font-mono text-[10.5px] tabular-nums">{formatTokenCount(segment.totalTokens)}</span>
              </span>
            ))}
        </div>
      )}
    </div>
  );
}

export { usageModelSegments };
