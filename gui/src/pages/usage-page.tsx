import * as React from "react";
import { Info, Layers, Loader2, RefreshCw, Server } from "lucide-react";

import { SegmentedControl } from "../components/segmented-control.tsx";
import { UsageChart } from "../components/usage-chart.tsx";
import { formatCompactTokenCount, formatCosts, formatTokenCount } from "../lib/format.ts";
import { cn } from "../lib/utils.ts";
import { Button } from "../components/ui/button.tsx";
import { Card, CardAction, CardContent, CardHeader, CardTitle } from "../components/ui/card.tsx";
import type { UsageGroup, UsagePeriod, UsageSummary } from "../types.ts";

type ChartMetric = "tokens" | "cost";

interface UsagePageProps {
  usage: UsageSummary | null;
  onRefreshUsage: (options?: { vendor?: string; model?: string }) => void;
  busy: string;
}

export function UsagePage({ usage, onRefreshUsage, busy }: UsagePageProps) {
  const [chartMetric, setChartMetric] = React.useState<ChartMetric>("tokens");

  if (!usage) {
    return (
      <div className="mx-auto w-full max-w-[1360px] px-5 py-4">
        <div className="flex min-h-[260px] items-center justify-center gap-2.5 rounded-xl border border-border bg-card text-sm text-muted-foreground shadow-card">
          <Loader2 className={busy === "usage" ? "animate-spin" : ""} size={16} />
          <span>{busy === "usage" ? "Loading usage…" : "No usage data loaded."}</span>
        </div>
      </div>
    );
  }

  const periods: Array<[string, UsagePeriod]> = [
    ["Today", usage.periods.day],
    ["This week", usage.periods.week],
    ["This month", usage.periods.month],
  ];

  const vendorBreakdown = usage.vendors || [];
  const modelBreakdown = usage.models || [];

  return (
    <div className="mx-auto flex w-full max-w-[1440px] flex-col gap-4 px-7 py-5">
      <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
        {periods.map(([label, period]) => (
          <UsagePeriodCard key={label} label={label} period={period} />
        ))}
      </div>

      <Card className="gap-3">
        <CardHeader className="pb-0">
          <CardTitle className="text-[14.5px]">Last 30 days</CardTitle>
          <CardAction className="flex flex-wrap items-center justify-end gap-2">
            {usage.timeZone && (
              <span className="hidden rounded-full border border-border/70 bg-surface-recessed px-2.5 py-0.5 font-mono text-[11px] text-muted-foreground sm:inline-block">
                {usage.timeZone}
              </span>
            )}
            <SegmentedControl
              size="sm"
              options={[
                { value: "tokens", label: "Tokens" },
                { value: "cost", label: "Cost" },
              ]}
              value={chartMetric}
              onChange={setChartMetric}
              className="w-fit"
            />
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => onRefreshUsage()}
              disabled={busy === "usage"}
              className="h-8 rounded-full px-3 text-xs"
            >
              <RefreshCw size={12.5} className={busy === "usage" ? "animate-spin" : undefined} />
              <span>Refresh</span>
            </Button>
          </CardAction>
        </CardHeader>
        <CardContent>
          <UsageChart days={usage.daily} metric={chartMetric} />
        </CardContent>
      </Card>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <BreakdownCard
          title="By vendor · This month"
          icon={<Server size={14} className="text-accent-ink" />}
          groups={vendorBreakdown}
          emptyLabel="No vendor usage recorded this month."
        />
        <BreakdownCard
          title="By model · This month"
          icon={<Layers size={14} className="text-accent-ink" />}
          groups={modelBreakdown}
          monoNames
          emptyLabel="No model usage recorded this month."
        />
      </div>
    </div>
  );
}

function UsagePeriodCard({ label, period }: { label: string; period: UsagePeriod }) {
  const hasCosts = period.costs.length > 0;
  const total = Math.max(1, period.inputTokens + period.outputTokens);
  const uncachedInput = Math.max(0, period.inputTokens - period.cachedInputTokens);
  const uncachedPct = (uncachedInput / total) * 100;
  const cachedPct = (period.cachedInputTokens / total) * 100;
  const outputPct = (period.outputTokens / total) * 100;
  const cacheHitRate = period.inputTokens > 0 ? Math.round((period.cachedInputTokens / period.inputTokens) * 100) : 0;

  return (
    <Card className="gap-3">
      <CardContent className="flex flex-col gap-3 pt-4">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[11px] font-bold tracking-wider text-muted-foreground uppercase">{label}</span>
          <div className="flex items-center gap-1.5">
            {period.inputTokens > 0 && (
              <span className="rounded-full bg-success-soft px-2 py-0.5 font-mono text-[10px] font-semibold tabular-nums text-success">
                {cacheHitRate}% cache
              </span>
            )}
            <span className="rounded-full border border-border/70 bg-surface-recessed px-2 py-0.5 font-mono text-[10.5px] font-semibold tabular-nums text-muted-foreground">
              {period.requestCount.toLocaleString()} reqs
            </span>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div className="flex min-w-0 flex-col gap-0.5">
            <span className="flex items-center gap-1.5 text-[10.5px] font-semibold tracking-wide text-muted-foreground uppercase">
              <i className="h-2.5 w-[3px] rounded-sm bg-primary" />
              Tokens
            </span>
            <strong className="truncate font-mono text-xl leading-tight font-semibold tabular-nums">
              {formatTokenCount(period.totalTokens)}
            </strong>
          </div>

          <div className="flex min-w-0 flex-col gap-0.5 text-right">
            <span className="flex items-center justify-end gap-1.5 text-[10.5px] font-semibold tracking-wide text-muted-foreground uppercase">
              <i className="h-2.5 w-[3px] rounded-sm bg-success" />
              Est. cost
            </span>
            {hasCosts ? (
              <strong
                className={cn(
                  "truncate font-mono leading-tight font-semibold tabular-nums",
                  period.costs.length > 1 ? "text-[14px]" : "text-xl",
                )}
              >
                {formatCosts(period.costs)}
              </strong>
            ) : (
              <span
                className="flex items-center justify-end gap-1 font-mono text-xl leading-tight font-semibold text-muted-foreground/55"
                title="Some models have no pricing configured, so their cost is not counted."
              >
                --
                <Info size={13} className="shrink-0 text-muted-foreground/50" aria-hidden="true" />
              </span>
            )}
          </div>
        </div>

        <div className="flex h-1.5 w-full overflow-hidden rounded-full bg-surface-recessed" aria-hidden="true">
          {period.totalTokens > 0 && (
            <>
              <span className="h-full bg-chart-1" style={{ width: `${uncachedPct}%` }} />
              <span className="h-full bg-chart-2" style={{ width: `${cachedPct}%` }} />
              <span className="h-full bg-chart-3" style={{ width: `${outputPct}%` }} />
            </>
          )}
        </div>

        <div className="grid grid-cols-3 gap-2 border-t border-border/70 pt-2.5">
          <Metric label="Input" value={formatCompactTokenCount(period.inputTokens)} title={`${formatTokenCount(period.inputTokens)} input tokens`} dotClass="bg-chart-1" />
          <Metric
            label="Cached"
            value={formatCompactTokenCount(period.cachedInputTokens)}
            title={`${formatTokenCount(period.cachedInputTokens)} cached input tokens`}
            dotClass="bg-chart-2"
          />
          <Metric label="Output" value={formatCompactTokenCount(period.outputTokens)} title={`${formatTokenCount(period.outputTokens)} output tokens`} dotClass="bg-chart-3" />
        </div>

        {(period.usageCoverage < 1 || period.priceCoverage < 1) && period.requestCount > 0 && (
          <div className="flex items-center justify-between gap-2 border-t border-border/50 pt-2">
            <CoverageTag kind="tracked" coverage={period.usageCoverage} requestCount={period.requestCount} />
            <CoverageTag kind="priced" coverage={period.priceCoverage} requestCount={period.requestCount} />
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function CoverageTag({ kind, coverage, requestCount }: { kind: "tracked" | "priced"; coverage: number; requestCount: number }) {
  if (requestCount === 0) {
    return <span className="text-[10.5px] font-medium tabular-nums text-muted-foreground/60">-- {kind}</span>;
  }
  const percent = Math.round(coverage * 100);
  const partial = coverage < 1;
  return (
    <span
      className={cn("flex items-center gap-1 text-[10.5px] font-medium tabular-nums", partial ? "text-warning" : "text-muted-foreground")}
      title={
        kind === "tracked"
          ? "Share of requests that reported token usage."
          : "Share of usage-known requests with a resolved price."
      }
    >
      {partial && <Info size={10.5} className="shrink-0" aria-hidden="true" />}
      {percent}% {kind}
    </span>
  );
}

function Metric({ label, value, title, dotClass }: { label: string; value: string; title?: string; dotClass?: string }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5" title={title}>
      <span className="flex items-center gap-1 text-[10px] font-semibold tracking-wide text-muted-foreground uppercase">
        {dotClass && <i className={cn("size-1.5 shrink-0 rounded-full", dotClass)} />}
        {label}
      </span>
      <strong className="truncate font-mono text-[12.5px] font-semibold tabular-nums">{value}</strong>
    </div>
  );
}

function BreakdownCard({
  title,
  icon,
  groups,
  monoNames = false,
  emptyLabel,
}: {
  title: string;
  icon: React.ReactNode;
  groups: UsageGroup[];
  monoNames?: boolean;
  emptyLabel: string;
}) {
  const [expanded, setExpanded] = React.useState(false);
  const maxTokens = Math.max(1, ...groups.map((g) => g.totalTokens));
  const totalTokensSum = Math.max(1, groups.reduce((sum, g) => sum + g.totalTokens, 0));
  const visibleGroups = expanded ? groups : groups.slice(0, 8);

  return (
    <Card className="gap-3">
      <CardHeader className="pb-0">
        <CardTitle className="flex items-center gap-2 text-[14px]">
          <span className="flex size-6.5 items-center justify-center rounded-[8px] bg-accent">{icon}</span>
          <span>{title}</span>
        </CardTitle>
        {groups.length > 8 && (
          <CardAction>
            <button
              type="button"
              onClick={() => setExpanded((v) => !v)}
              className="cursor-pointer rounded-full px-2 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-surface-recessed hover:text-foreground"
            >
              {expanded ? "Top 8" : `All ${groups.length}`}
            </button>
          </CardAction>
        )}
      </CardHeader>
      <CardContent>
        {groups.length === 0 ? (
          <div className="rounded-[10px] border border-dashed border-border bg-surface-recessed/40 py-8 text-center text-xs text-muted-foreground">
            {emptyLabel}
          </div>
        ) : (
          <div className="flex flex-col gap-1.5">
            {visibleGroups.map((group, idx) => {
              const barPct = Math.max(2, Math.round((group.totalTokens / maxTokens) * 100));
              const sharePct = Math.round((group.totalTokens / totalTokensSum) * 100);
              const chartColor = `var(--chart-${(idx % 6) + 1})`;
              return (
                <div
                  key={group.name}
                  className="flex flex-col gap-1.5 rounded-[10px] border border-transparent bg-surface-recessed/55 px-3 py-2 text-left"
                >
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="flex min-w-0 items-center gap-2">
                      <i className="size-2 shrink-0 rounded-[2px]" style={{ background: chartColor }} />
                      <span className={cn("truncate font-medium text-foreground", monoNames && "font-mono text-[11.5px]")}>
                        {group.name}
                      </span>
                    </span>
                    <div className="flex shrink-0 items-center gap-2.5 font-mono text-[11px] tabular-nums">
                      <span className="text-muted-foreground">{group.requestCount} reqs</span>
                      <span className="font-semibold text-foreground">{formatCompactTokenCount(group.totalTokens)}</span>
                      {group.costs.length > 0 && <span className="text-success">{formatCosts(group.costs)}</span>}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <div className="h-1 flex-1 overflow-hidden rounded-full bg-muted">
                      <div className="h-full rounded-full transition-all duration-300" style={{ width: `${barPct}%`, background: chartColor }} />
                    </div>
                    <span className="w-8 text-right font-mono text-[10px] tabular-nums text-muted-foreground">{sharePct}%</span>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
