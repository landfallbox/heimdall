import { type CSSProperties, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import {
  ArrowRight,
  Check,
  ChevronRight,
  Code2,
  Copy,
  Dices,
  Loader2,
  Plus,
  RefreshCw,
  Route,
  Save,
  Search,
  Server,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  X,
} from "lucide-react";

import {
  findVendorHealth,
  resolveVendorTargetPreview,
  type ValidationResult,
} from "../app-model.ts";
import { getVendorModels, type Draft, type VendorDraft, type VendorModelDraft } from "../config-draft.ts";
import { VENDOR_PRESETS, type VendorPreset } from "../data/vendor-presets.ts";
import { formatCacheHitPercent, formatCompactTokenCount, formatCosts, formatTokenCount } from "../lib/format.ts";
import { cn } from "../lib/utils.ts";
import { getCatalogPriceView, isPricingCatalogKey } from "../../../src/shared/usage.ts";
import { Field } from "../components/field.tsx";
import { SecretInput } from "../components/secret-input.tsx";
import { EndpointRow } from "../components/endpoint-row.tsx";
import { Button } from "../components/ui/button.tsx";
import { Input } from "../components/ui/input.tsx";
import { Switch } from "../components/ui/switch.tsx";
import type { HealthState, UsageSummary } from "../types.ts";

interface FlowPageProps {
  draft: Draft;
  persistedRouter: Draft["router"];
  endpoints: { chatCompletions: string; responses: string; embeddings: string };
  health: HealthState | null;
  usage: UsageSummary | null;
  routerActive: boolean;
  showRouterKey: boolean;
  validation: ValidationResult;
  editingVendorIndex: number | null;
  busy: string;
  onSetShowRouterKey: (show: boolean) => void;
  onUpdateRouter: (field: string, value: string) => void;
  onSaveRouter: () => Promise<void>;
  onCopyRouterApiKey: () => Promise<void>;
  onCopyEndpoint: (endpoint: string, label: string) => void;
  onCopyModelId: (modelId: string) => void;
  onSyncVsCodeNow: () => Promise<void>;
  onOpenVendorDrawer: (vendorIndex: number, focusModelId?: string) => void;
  onAddWithPreset: (preset: VendorPreset | null) => void;
  onToggleSyncVsCode: (enabled: boolean) => void;
  onNavigateUpstreams: () => void;
}

type RouteFilterMode = "all" | "active" | "failover" | "alerts";

interface RouteHop {
  vendorIndex: number;
  vendor: VendorDraft;
  model: VendorModelDraft;
  active: boolean;
  circuitState: "closed" | "open" | "half-open";
  targetPreview: string;
}

interface ModelRouteEntry {
  modelId: string;
  hops: RouteHop[];
  activeHopsCount: number;
  hasCircuitAlert: boolean;
  displayName?: string;
  contextWindow?: string;
  capabilities: string[];
  priceTag?: string;
}

function generateSecureRouterKey(): string {
  const bytes = new Uint8Array(18);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `sk-heimdall-${hex}`;
}

function summarizeModelPrice(model: VendorModelDraft): string | undefined {
  if (model.pricingMode === "custom") {
    if (model.inputPerMillion || model.outputPerMillion) {
      return `${model.pricingCurrency || "USD"} ${model.inputPerMillion || "—"} / ${model.outputPerMillion || "—"}`;
    }
    return undefined;
  }
  const catalog = isPricingCatalogKey(model.pricingMode) ? model.pricingMode : "openai";
  const view = getCatalogPriceView(catalog, model.id);
  if (!view?.pricing) {
    return undefined;
  }
  return `${view.pricing.currency} ${view.pricing.inputPerMillion} / ${view.pricing.outputPerMillion}`;
}

export function FlowPage({
  draft,
  persistedRouter,
  endpoints,
  health,
  usage,
  routerActive,
  showRouterKey,
  validation,
  editingVendorIndex,
  busy,
  onSetShowRouterKey,
  onUpdateRouter,
  onSaveRouter,
  onCopyRouterApiKey,
  onCopyEndpoint,
  onCopyModelId,
  onSyncVsCodeNow,
  onOpenVendorDrawer,
  onAddWithPreset,
  onToggleSyncVsCode,
  onNavigateUpstreams,
}: FlowPageProps) {
  const [routeFilter, setRouteFilter] = useState<RouteFilterMode>("all");
  const [query, setQuery] = useState("");
  const [copiedModel, setCopiedModel] = useState("");
  const [copiedBase, setCopiedBase] = useState(false);
  const [staggerMount, setStaggerMount] = useState(true);
  const bodyMeasureRef = useRef<HTMLDivElement>(null);
  const [bodyHeight, setBodyHeight] = useState<number | "auto">("auto");

  useEffect(() => {
    const timer = window.setTimeout(() => setStaggerMount(false), 2200);
    return () => window.clearTimeout(timer);
  }, []);

  const isRouterDirty =
    draft.router.port !== persistedRouter.port ||
    draft.router.apiKey !== persistedRouter.apiKey;

  const today = usage?.periods.day;
  const todayTokenSplitTotal = today ? Math.max(1, today.inputTokens + today.outputTokens) : 1;
  const todayBoundedCached = today ? Math.min(today.cachedInputTokens, today.inputTokens) : 0;
  const todayUncachedInput = today ? Math.max(0, today.inputTokens - todayBoundedCached) : 0;
  const todayUncachedPct = (todayUncachedInput / todayTokenSplitTotal) * 100;
  const todayCachedPct = today ? (todayBoundedCached / todayTokenSplitTotal) * 100 : 0;
  const todayOutputPct = today ? (today.outputTokens / todayTokenSplitTotal) * 100 : 0;
  const todayCacheRateLabel = today ? formatCacheHitPercent(todayBoundedCached, today.inputTokens) : "0%";
  const todayCacheSavings = today?.cacheSavings || [];
  const todayHasCacheSavings = todayCacheSavings.length > 0;
  const todayCacheTitle = today
    ? [
        `${formatTokenCount(todayBoundedCached)} / ${formatTokenCount(today.inputTokens)} input tokens cached (${todayCacheRateLabel})`,
        todayHasCacheSavings ? `Est. saved ${formatCosts(todayCacheSavings)}` : "",
      ]
        .filter(Boolean)
        .join(" · ")
    : "";

  const baseUrl = useMemo(
    () => endpoints.chatCompletions.replace(/\/chat\/completions$/, ""),
    [endpoints.chatCompletions],
  );

  // 将配置实时聚合成“按模型 ID”的横向故障转移路由流
  const routes = useMemo<ModelRouteEntry[]>(() => {
    const map = new Map<string, RouteHop[]>();

    draft.vendors.forEach((vendor, vendorIndex) => {
      const vendorEnabled = vendor.enabled !== false;
      const vendorHealth = findVendorHealth(health, vendor, vendorIndex);
      const targetPreview = resolveVendorTargetPreview(vendor);

      for (const model of getVendorModels(vendor)) {
        const modelId = String(model.id || "").trim();
        if (!modelId) continue;

        const modelEnabled = model.enabled !== false;
        const active = vendorEnabled && modelEnabled;
        const circuitRaw = vendorHealth?.models?.find((m) => m.id === modelId)?.circuit?.state;
        const circuitState: "closed" | "open" | "half-open" =
          active && routerActive && circuitRaw === "open"
            ? "open"
            : active && routerActive && circuitRaw === "half-open"
              ? "half-open"
              : "closed";

        const hop: RouteHop = {
          vendorIndex,
          vendor,
          model,
          active,
          circuitState,
          targetPreview,
        };
        const existing = map.get(modelId);
        if (existing) {
          existing.push(hop);
        } else {
          map.set(modelId, [hop]);
        }
      }
    });

    const entries: ModelRouteEntry[] = [];
    for (const [modelId, hops] of map.entries()) {
      const primary = hops.find((h) => h.active) || hops[0];
      const activeHopsCount = hops.filter((h) => h.active).length;
      const hasCircuitAlert = hops.some((h) => h.circuitState === "open" || h.circuitState === "half-open");
      const vscode = primary?.model.vscode;
      const caps: string[] = [];
      if (vscode?.toolCalling) caps.push("Tools");
      if (vscode?.vision) caps.push("Vision");
      if (vscode?.thinking || primary?.model.enableThinking) caps.push("Thinking");

      entries.push({
        modelId,
        hops,
        activeHopsCount,
        hasCircuitAlert,
        displayName: vscode?.name,
        contextWindow: vscode?.contextWindow ? `${formatCompactTokenCount(Number(vscode.contextWindow))} ctx` : undefined,
        capabilities: caps,
        priceTag: primary ? summarizeModelPrice(primary.model) : undefined,
      });
    }

    return entries.sort((a, b) => {
      if (a.activeHopsCount !== b.activeHopsCount) {
        return b.activeHopsCount - a.activeHopsCount;
      }
      return b.hops.length - a.hops.length || a.modelId.localeCompare(b.modelId);
    });
  }, [draft.vendors, health, routerActive]);

  const alertRouteCount = routes.filter((r) => r.hasCircuitAlert).length;

  const filteredRoutes = useMemo(() => {
    const q = query.trim().toLowerCase();
    return routes.filter((entry) => {
      if (routeFilter === "active" && entry.activeHopsCount === 0) return false;
      if (routeFilter === "failover" && entry.activeHopsCount < 2) return false;
      if (routeFilter === "alerts" && !entry.hasCircuitAlert) return false;
      if (!q) return true;
      return (
        entry.modelId.toLowerCase().includes(q) ||
        (entry.displayName && entry.displayName.toLowerCase().includes(q)) ||
        entry.hops.some((h) => (h.vendor.name || "").toLowerCase().includes(q))
      );
    });
  }, [routes, routeFilter, query]);

  useLayoutEffect(() => {
    const el = bodyMeasureRef.current;
    if (!el) return;
    const update = () => {
      const next = Math.round(el.getBoundingClientRect().height);
      if (next > 0) {
        setBodyHeight((prev) => (prev === next ? prev : next));
      }
    };
    update();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, [routeFilter, query, routes.length, filteredRoutes.length]);

  function handleCopyModel(id: string) {
    onCopyModelId(id);
    setCopiedModel(id);
    window.setTimeout(() => setCopiedModel((curr) => (curr === id ? "" : curr)), 1400);
  }

  return (
    <div className="mx-auto flex w-full max-w-[1440px] flex-col gap-4 px-7 py-5">
      {/* 1. 顶部网关概览条：极简网关入口 + 当日流量遥测 */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1.55fr)_minmax(280px,1fr)]">
        {/* 左卡：Local Gateway */}
        <section
          aria-label="Gateway configuration"
          style={{ "--i": 0 } as CSSProperties}
          className="stagger-item flex min-w-0 flex-col justify-between gap-3 r-contain [--nest-gap:20px] corner-continuous border border-border bg-card px-5 py-4 shadow-card"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-wrap items-center gap-2.5">
              <span className="flex size-7 shrink-0 items-center justify-center rounded-md bg-accent text-accent-ink">
                <Route size={15} />
              </span>
              <h2 className="text-[14.5px] font-semibold tracking-tight text-foreground">Local Gateway</h2>
              <button
                type="button"
                onClick={() => {
                  onCopyEndpoint(baseUrl, "Base URL");
                  setCopiedBase(true);
                  window.setTimeout(() => setCopiedBase(false), 1400);
                }}
                title={`Copy Base URL: ${baseUrl}`}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-border/80 bg-surface-recessed/70 px-2.5 py-0.5 font-mono text-[11px] text-foreground/85 transition-[background-color,border-color,transform] duration-[var(--motion-fast)] ease-[var(--ease-standard)] hover:bg-surface-elevated active:scale-[0.96] active:duration-[var(--motion-instant)]"
              >
                <span>{baseUrl}</span>
                {copiedBase ? <Check size={11} className="text-success animate-in zoom-in-75 fade-in-0 duration-[var(--motion-fast)]" /> : <Copy size={11} className="text-muted-foreground" />}
              </button>
            </div>

            <div className="flex items-center gap-1.5">
              <Button
                type="button"
                size="xs"
                onClick={() => void onSaveRouter()}
                disabled={validation.hasErrors || !isRouterDirty || busy === "saveRouter"}
                variant={isRouterDirty ? "default" : "secondary"}
                className="rounded-full px-3"
              >
                {busy === "saveRouter" ? <Loader2 className="animate-spin" size={12} /> : <Save size={12} />}
                <span>Save</span>
              </Button>
            </div>
          </div>

          <div className="flex flex-wrap items-end gap-2.5">
            <div className="w-22 shrink-0">
              <Field label="Port" message={validation.fields.port?.message} tone={validation.fields.port?.tone}>
                <Input
                  value={draft.router.port}
                  inputMode="numeric"
                  onChange={(event) => onUpdateRouter("port", event.target.value)}
                  aria-label="Router port"
                  className="font-mono text-xs"
                />
              </Field>
            </div>

            <div className="min-w-[180px] flex-1">
              <Field label="API key">
                <SecretInput
                  value={draft.router.apiKey}
                  onChange={(value) => onUpdateRouter("apiKey", value)}
                  show={showRouterKey}
                  onToggleShow={() => onSetShowRouterKey(!showRouterKey)}
                  onCopy={() => void onCopyRouterApiKey()}
                  ariaLabel="Router API key"
                  placeholder="Required bearer token for clients"
                />
              </Field>
            </div>

            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => onUpdateRouter("apiKey", generateSecureRouterKey())}
              title="Generate a new random gateway API key"
              className="h-8"
            >
              <Dices size={13.5} className="text-accent-ink" />
              <span>Generate key</span>
            </Button>
          </div>

          <div
            className="grid grid-cols-1 gap-2 border-t border-border/60 pt-2.5 sm:grid-cols-[1.06fr_0.94fr_1.06fr]"
            aria-label="Router endpoints"
          >
            <EndpointRow compact label="Chat" endpoint={endpoints.chatCompletions} displayValue="/chat/completions" onCopy={onCopyEndpoint} />
            <EndpointRow compact label="Responses" endpoint={endpoints.responses} displayValue="/responses" onCopy={onCopyEndpoint} />
            <EndpointRow compact label="Embeddings" endpoint={endpoints.embeddings} displayValue="/embeddings" onCopy={onCopyEndpoint} />
          </div>
        </section>

        {/* 右卡：当日流量构成与客户端同步 */}
        <section
          style={{ "--i": 1 } as CSSProperties}
          className="stagger-item flex flex-col justify-between gap-3 r-contain [--nest-gap:20px] corner-continuous border border-border bg-card px-5 py-4 shadow-card"
        >
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <span className="text-[11.5px] font-medium text-muted-foreground">
                Today · {today?.requestCount ?? 0} requests
              </span>
              <div className="mt-1 flex items-baseline gap-2">
                <strong className="font-mono text-2xl font-bold tabular-nums text-foreground">
                  {today ? formatCompactTokenCount(today.totalTokens) : "—"}
                </strong>
                {today && today.costs.length > 0 && (
                  <span className="font-mono text-xs font-medium text-muted-foreground">
                    {formatCosts(today.costs)}
                  </span>
                )}
                {today && today.inputTokens > 0 && (
                  <span
                    className={cn(
                      "rounded-full px-2 py-0.5 font-mono text-[10px] font-semibold tabular-nums",
                      todayBoundedCached > 0
                        ? "bg-success-soft text-success"
                        : "border border-border/70 bg-surface-recessed text-muted-foreground",
                    )}
                    title={todayCacheTitle}
                  >
                    {todayCacheRateLabel} cache
                  </span>
                )}
              </div>
            </div>

            <span
              className={cn(
                "inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-medium",
                alertRouteCount > 0
                  ? "bg-warning-soft text-warning"
                  : routerActive
                    ? "bg-success-soft text-success"
                    : "bg-surface-recessed text-muted-foreground",
              )}
            >
              {alertRouteCount > 0 ? <ShieldAlert size={12.5} /> : <ShieldCheck size={12.5} className="text-success" />}
              <span>
                {alertRouteCount > 0
                  ? `${alertRouteCount} degraded`
                  : routerActive
                    ? "All circuits healthy"
                    : "Standing by"}
              </span>
            </span>
          </div>

          <div className="flex flex-col gap-1.5">
            <div className="flex h-1.5 w-full overflow-hidden rounded-full bg-surface-recessed" aria-hidden="true">
              {today && today.totalTokens > 0 && (
                <>
                  <span className="h-full bg-chart-1" style={{ width: `${todayUncachedPct}%` }} />
                  <span className="h-full bg-chart-2" style={{ width: `${todayCachedPct}%` }} />
                  <span className="h-full bg-chart-3" style={{ width: `${todayOutputPct}%` }} />
                </>
              )}
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-[11px] text-muted-foreground">
              <span
                className="inline-flex items-center gap-1.5"
                title={today ? `${formatTokenCount(todayUncachedInput)} uncached input tokens (${formatTokenCount(today.inputTokens)} total input)` : undefined}
              >
                <i className="size-1.5 rounded-full bg-chart-1" />
                <span>Uncached {today ? formatCompactTokenCount(todayUncachedInput) : "0"}</span>
              </span>
              <span
                className="inline-flex items-center gap-1.5"
                title={todayCacheTitle || undefined}
              >
                <i className="size-1.5 rounded-full bg-chart-2" />
                <span>Cached {today ? formatCompactTokenCount(todayBoundedCached) : "0"}</span>
              </span>
              <span
                className="inline-flex items-center gap-1.5"
                title={today ? `${formatTokenCount(today.outputTokens)} output tokens` : undefined}
              >
                <i className="size-1.5 rounded-full bg-chart-3" />
                <span>Out {today ? formatCompactTokenCount(today.outputTokens) : "0"}</span>
              </span>
            </div>
          </div>

          <div className="flex min-h-[30px] items-center justify-between gap-2 border-t border-border/60 pt-2.5">
            <span
              className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground"
              title="Automatically write enabled models into VS Code chatLanguageModels.json when saving"
            >
              <Code2 size={14} className="shrink-0 text-accent-ink" />
              <span>VS Code auto-sync</span>
            </span>

            <div className="flex items-center gap-2.5">
              <Button
                type="button"
                variant="outline"
                size="xs"
                onClick={() => void onSyncVsCodeNow()}
                disabled={busy === "vsCodeSync"}
                title="Sync enabled models to VS Code now"
                className="h-7 rounded-full px-2.5"
              >
                <RefreshCw size={11.5} className={busy === "vsCodeSync" ? "animate-spin" : undefined} />
                <span>Sync now</span>
              </Button>
              <Switch
                checked={draft.app.syncVsCodeModels === true}
                onCheckedChange={onToggleSyncVsCode}
                disabled={busy === "saveApp" || busy === "vsCodeSync"}
                aria-label="Auto-sync models to VS Code"
                title="Auto-sync enabled models on save"
              />
            </div>
          </div>
        </section>
      </div>

      {/* 2. 主体：模型实时路由流（Framer Motion AnimatePresence popLayout + 平滑高度自适应，筛选无空白断层与底部跳变） */}
      <section
        aria-label="Model route matrix"
        style={{ "--i": 2 } as CSSProperties}
        className="stagger-item flex flex-col overflow-hidden r-contain corner-continuous border border-border bg-card shadow-card"
      >
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-border/70 px-5 py-3.5">
          <div className="flex items-center gap-2.5">
            <h2 className="text-[14.5px] font-semibold tracking-tight text-foreground">Live Model Routing Flow</h2>
            <span className="rounded-full bg-surface-recessed px-2.5 py-0.5 font-mono text-[11px] font-medium tabular-nums text-muted-foreground">
              {routes.length} routes
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-0.5 rounded-full border border-border/80 bg-surface-recessed p-1 text-[11.5px]">
              {(
                [
                  ["all", "All"],
                  ["active", "Active"],
                  ["failover", "Failover"],
                  ...(alertRouteCount > 0 ? [["alerts", `Alerts (${alertRouteCount})`]] : []),
                ] as Array<[RouteFilterMode, string]>
              ).map(([mode, label]) => {
                const active = routeFilter === mode;
                return (
                  <button
                    key={mode}
                    type="button"
                    onClick={() => setRouteFilter(mode)}
                    className={cn(
                      "relative cursor-pointer rounded-full px-3 py-1 font-medium transition-[color,transform] duration-[var(--motion-fast)] ease-[var(--ease-standard)] active:scale-[0.97] active:duration-[var(--motion-instant)]",
                      active ? "font-semibold text-foreground" : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {active && (
                      <motion.span
                        layoutId="flow-route-filter-pill"
                        transition={{ type: "spring", stiffness: 520, damping: 42 }}
                        className="absolute inset-0 rounded-full border border-border/80 bg-card"
                      />
                    )}
                    <span className="relative z-10">{label}</span>
                  </button>
                );
              })}
            </div>

            <div className="relative w-44">
              <Search size={13} className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Filter routes..."
                className="h-8 rounded-full pl-8 pr-7 text-xs"
              />
              {query && (
                <button
                  type="button"
                  onClick={() => setQuery("")}
                  className="absolute top-1/2 right-2.5 -translate-y-1/2 cursor-pointer text-muted-foreground transition-[color,transform] duration-[var(--motion-fast)] hover:text-foreground active:scale-90"
                  aria-label="Clear search"
                >
                  <X size={12} />
                </button>
              )}
            </div>

            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={onNavigateUpstreams}
              title="Open Providers Priority page to reorder or add providers"
              className="h-8 rounded-full px-3"
            >
              <Server size={12.5} className="text-accent-ink" />
              <span>Providers ({draft.vendors.length})</span>
            </Button>
          </div>
        </div>

        <motion.div
          initial={false}
          animate={{ height: bodyHeight }}
          transition={{ duration: 0.52, ease: [0.4, 0, 0.2, 1] }}
          className="overflow-hidden"
        >
        <div ref={bodyMeasureRef} className="relative">
        {routes.length === 0 ? (
          <div className="flex flex-col items-center gap-4 px-6 py-10 text-center">
            <div className="flex size-10 items-center justify-center rounded-full bg-accent text-accent-ink">
              <Sparkles size={18} />
            </div>
            <div>
              <p className="text-sm font-semibold text-foreground">No model routes yet</p>
              <p className="mt-1 text-xs text-muted-foreground">
                Pick a preset to configure your first provider route.
              </p>
            </div>
            <div className="flex flex-wrap justify-center gap-2">
              {VENDOR_PRESETS.slice(0, 5).map((preset) => (
                <Button key={preset.id} type="button" variant="outline" size="sm" onClick={() => onAddWithPreset(preset)} className="rounded-full">
                  <Plus size={12} />
                  <span>{preset.label}</span>
                </Button>
              ))}
            </div>
          </div>
        ) : filteredRoutes.length === 0 ? (
          <motion.div
            key="empty-filtered"
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.36, ease: [0.4, 0, 0.2, 1] }}
            className="flex min-h-[96px] items-center justify-center py-8 text-center text-xs text-muted-foreground"
          >
            No routes match the current filter.
          </motion.div>
        ) : (
          <div className="flex flex-col divide-y divide-border/60">
            <AnimatePresence initial={false} mode="popLayout">
            {filteredRoutes.map((route, routeIdx) => {
              const metaItems = [route.priceTag, route.contextWindow, ...route.capabilities].filter(Boolean);
              return (
                <motion.div
                  layout
                  key={route.modelId}
                  initial={staggerMount ? undefined : { opacity: 0, y: 8 }}
                  animate={staggerMount ? undefined : { opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -6, transition: { duration: 0.28, ease: [0.4, 0, 0.2, 1] } }}
                  transition={{
                    opacity: { duration: 0.32, ease: [0.4, 0, 0.2, 1] },
                    y: { duration: 0.34, ease: [0.4, 0, 0.2, 1] },
                    layout: { duration: 0.48, ease: [0.4, 0, 0.2, 1] },
                  }}
                  style={staggerMount ? ({ "--i": 3 + Math.min(routeIdx, 3) } as CSSProperties) : undefined}
                  className={cn(
                    "grid grid-cols-1 items-center gap-4 px-5 py-3 transition-colors duration-[var(--motion-fast)] ease-[var(--ease-standard)] hover:bg-surface-recessed/35 md:grid-cols-[minmax(220px,275px)_minmax(0,1fr)_auto]",
                    staggerMount && "stagger-item",
                  )}
                >
                  <div className="flex min-w-0 flex-col gap-0.5">
                    <div className="flex items-center gap-2">
                      <span
                        className={cn(
                          "size-2 shrink-0 rounded-full",
                          route.hasCircuitAlert
                            ? "bg-warning"
                            : route.activeHopsCount > 0
                              ? "bg-success"
                              : "bg-muted-foreground/40",
                        )}
                      />
                      <button
                        type="button"
                        onClick={() => handleCopyModel(route.modelId)}
                        title={`Copy model ID: ${route.modelId}`}
                        className="group flex min-w-0 cursor-pointer items-center gap-1.5 text-left active:scale-[0.98] transition-transform duration-[var(--motion-instant)]"
                      >
                        <code className="truncate font-mono text-[13px] font-semibold text-foreground transition-colors duration-[var(--motion-fast)] group-hover:text-accent-ink">
                          {route.modelId}
                        </code>
                        {copiedModel === route.modelId ? (
                          <Check size={12} className="shrink-0 text-success animate-in zoom-in-75 fade-in-0 duration-[var(--motion-fast)]" />
                        ) : (
                          <Copy size={11.5} className="shrink-0 text-muted-foreground opacity-0 transition-opacity duration-[var(--motion-fast)] group-hover:opacity-100" />
                        )}
                      </button>
                    </div>

                    {metaItems.length > 0 && (
                      <div className="truncate pl-4 font-mono text-[11px] text-muted-foreground/85">
                        {metaItems.join(" · ")}
                      </div>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    {route.hops.map((hop, idx) => {
                      const isEditing = editingVendorIndex === hop.vendorIndex;
                      return (
                        <div key={`${hop.vendorIndex}-${hop.vendor.name}`} className="flex items-center gap-2">
                          {idx > 0 && <ArrowRight size={13} className="shrink-0 text-muted-foreground/45" aria-hidden="true" />}
                          <button
                            type="button"
                            onClick={() => onOpenVendorDrawer(hop.vendorIndex, route.modelId)}
                            title={
                              hop.targetPreview
                                ? `Open ${hop.vendor.name || "provider"} · Edit ${route.modelId} (#${hop.vendorIndex + 1} · ${hop.targetPreview})`
                                : `Open ${hop.vendor.name || "provider"} · Edit ${route.modelId}`
                            }
                            className={cn(
                              "group flex cursor-pointer items-center gap-1.5 rounded-full border px-3 py-1 text-xs transition-[background-color,border-color,color,opacity,transform] duration-[var(--motion-fast)] ease-[var(--ease-standard)] active:scale-[0.96] active:duration-[var(--motion-instant)]",
                              isEditing
                                ? "border-primary bg-accent font-semibold text-accent-ink"
                                : !hop.active
                                  ? "border-dashed border-border/75 bg-surface-recessed/25 text-muted-foreground opacity-75 hover:border-primary/50 hover:bg-surface-recessed/60 hover:opacity-100"
                                  : hop.circuitState === "open"
                                    ? "border-destructive/35 bg-destructive-soft text-destructive hover:border-destructive/60"
                                    : hop.circuitState === "half-open"
                                      ? "border-warning/35 bg-warning-soft text-warning hover:border-warning/60"
                                      : "border-border/80 bg-surface-recessed/70 text-foreground hover:border-primary/55 hover:bg-surface-elevated",
                            )}
                          >
                            <span className="font-mono text-[10.5px] opacity-65">#{hop.vendorIndex + 1}</span>
                            <span
                              className={cn(
                                "size-1.5 shrink-0 rounded-full",
                                !hop.active
                                  ? "bg-muted-foreground/45"
                                  : hop.circuitState === "open"
                                    ? "bg-destructive"
                                    : hop.circuitState === "half-open"
                                      ? "bg-warning"
                                      : "bg-success",
                              )}
                            />
                            <span className="max-w-[160px] truncate font-medium">{hop.vendor.name || "Unnamed"}</span>
                            <ChevronRight
                              size={11.5}
                              aria-hidden="true"
                              className="shrink-0 opacity-45 transition-[transform,opacity,color] duration-[var(--motion-fast)] ease-[var(--ease-standard)] group-hover:translate-x-0.5 group-hover:text-accent-ink group-hover:opacity-100"
                            />
                          </button>
                        </div>
                      );
                    })}
                  </div>

                  <div className="text-right">
                    {route.activeHopsCount >= 2 ? (
                      <span className="inline-flex rounded-full bg-success-soft px-2.5 py-0.5 text-[11px] font-medium text-success">
                        Failover ready
                      </span>
                    ) : route.activeHopsCount === 1 ? (
                      <span className="text-[11.5px] text-muted-foreground/80">Primary only</span>
                    ) : (
                      <span className="text-[11.5px] text-muted-foreground/60">Disabled</span>
                    )}
                  </div>
                </motion.div>
              );
            })}
            </AnimatePresence>
          </div>
        )}
        </div>
        </motion.div>
      </section>
    </div>
  );
}
