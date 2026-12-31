import { type CSSProperties, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import {
  closestCenter,
  DndContext,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import { SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { ChevronRight, GripVertical, Plus, Search, Server, Trash2, X } from "lucide-react";

import { findVendorHealth, getVendorCircuitSummary, validateVendor } from "../app-model.ts";
import type { SaveButtonAction } from "../components/save-split-button.tsx";
import { getVendorModels, type VendorDraft } from "../config-draft.ts";
import { VENDOR_PRESETS, type VendorPreset } from "../data/vendor-presets.ts";
import { cn } from "../lib/utils.ts";
import { SelectedModelDetailPane, VendorEditorPage } from "./vendor-editor-page.tsx";
import { Button } from "../components/ui/button.tsx";
import { Input } from "../components/ui/input.tsx";
import { Switch } from "../components/ui/switch.tsx";
import type { HealthState, VendorHealth } from "../types.ts";

interface UpstreamsPageProps {
  vendors: VendorDraft[];
  health: HealthState | null;
  selectedVendorIndex: number | null;
  editorDraft: VendorDraft | null;
  isEditorDirty: boolean;
  isEditorNew: boolean;
  selectedModelIndex: number | null;
  vendorModelOptions: string[];
  vendorModelsError: { field: string; message: string } | null;
  showVendorKey: boolean;
  busy: string;
  onSelectVendor: (vendorIndex: number, focusModelId?: string) => void;
  onCloseVendor: () => void;
  onEnableVendorChange: (vendorIndex: number, enabled: boolean) => void;
  onSetModelEnabled: (modelIndex: number, enabled: boolean) => void;
  saveAction: SaveButtonAction;
  onSaveActionChange: (action: SaveButtonAction) => void;
  onRemoveVendor: (vendorIndex: number) => void;
  onReorderVendors: (sourceIndex: number, targetIndex: number) => void;
  onAddWithPreset: (preset: VendorPreset | null) => void;
  onSelectModel: (modelIndex: number | null) => void;
  onUpdateVendor: (field: string, value: unknown) => void;
  onUpdateVendorModel: (modelIndex: number, field: string, value: unknown) => void;
  onAddVendorModel: () => void;
  onAddAllVendorModels: () => void;
  onRemoveVendorModel: (modelIndex: number) => void;
  onRefreshVendorModels: () => Promise<void>;
  onLoadVendorModelsOnSelect: () => Promise<void>;
  onSetShowVendorKey: (value: boolean) => void;
  onCopyVendorApiKey: () => Promise<void>;
  onSaveVendor: () => Promise<void>;
  onSaveVendorAndEnable: () => Promise<void>;
  onRevertVendor: () => void;
}

type UpstreamFilterMode = "all" | "enabled" | "disabled";

const PANEL_GAP = 12;

const COLUMN_WIDTH_TRANSITION = { duration: 0.38, ease: [0.22, 0.85, 0.32, 1] as const };

const COLUMN_PANEL_TRANSITION = {
  width: COLUMN_WIDTH_TRANSITION,
  paddingLeft: COLUMN_WIDTH_TRANSITION,
  opacity: { duration: 0.26, delay: 0.04, ease: [0.16, 1, 0.3, 1] as const },
};

const INLINE_COLLAPSE_TRANSITION = {
  width: { duration: 0.22, ease: [0.16, 1, 0.3, 1] as const },
  opacity: { duration: 0.16, ease: [0.16, 1, 0.3, 1] as const },
};

function useIsDesktop(): boolean {
  const [isDesktop, setIsDesktop] = useState(() =>
    typeof window !== "undefined" ? window.matchMedia("(min-width: 768px)").matches : true,
  );
  useEffect(() => {
    const mq = window.matchMedia("(min-width: 768px)");
    const update = () => setIsDesktop(mq.matches);
    mq.addEventListener("change", update);
    return () => mq.removeEventListener("change", update);
  }, []);
  return isDesktop;
}

function parseVendorSortableId(id: string | number): number {
  return Number(String(id).replace(/^vendor-/, ""));
}

function hostFromUrl(rawUrl: string | undefined): string {
  if (!rawUrl) return "No URL";
  try {
    return new URL(rawUrl).host;
  } catch {
    return rawUrl.replace(/^https?:\/\//i, "").split("/")[0] || rawUrl;
  }
}

function formatLabel(requestFormat: VendorDraft["requestFormat"] | undefined): string {
  switch (requestFormat) {
    case "responses":
      return "Responses";
    case "embeddings":
      return "Embeddings";
    case "custom":
      return "Custom";
    default:
      return "Chat";
  }
}

/**
 * Upstreams 三级渐进推拉分栏（Miller Columns）：
 * 1. 未选供应商：Upstreams Priority 占满全屏（1 栏）
 * 2. 点击供应商：列表向左收拢，右侧滑出供应商详情，二者共享屏幕（2 栏）
 * 3. 点击模型：供应商再向左让位，右侧滑出模型详情，三者共享屏幕（3 栏）
 */
export function UpstreamsPage({
  vendors,
  health,
  selectedVendorIndex,
  editorDraft,
  isEditorDirty,
  isEditorNew,
  selectedModelIndex,
  vendorModelOptions,
  vendorModelsError,
  showVendorKey,
  busy,
  onSelectVendor,
  onCloseVendor,
  onEnableVendorChange,
  onSetModelEnabled,
  saveAction,
  onSaveActionChange,
  onRemoveVendor,
  onReorderVendors,
  onAddWithPreset,
  onSelectModel,
  onUpdateVendor,
  onUpdateVendorModel,
  onAddVendorModel,
  onAddAllVendorModels,
  onRemoveVendorModel,
  onRefreshVendorModels,
  onLoadVendorModelsOnSelect,
  onSetShowVendorKey,
  onCopyVendorApiKey,
  onSaveVendor,
  onSaveVendorAndEnable,
  onRevertVendor,
}: UpstreamsPageProps) {
  const [filterMode, setFilterMode] = useState<UpstreamFilterMode>("all");
  const [query, setQuery] = useState("");
  const [splitFilterOpen, setSplitFilterOpen] = useState(false);
  const [staggerMount, setStaggerMount] = useState(true);
  const isDesktop = useIsDesktop();
  const trackRef = useRef<HTMLDivElement>(null);
  const [trackWidth, setTrackWidth] = useState(0);
  const mountedWithVendorRef = useRef(Boolean(editorDraft));
  const mountedWithModelRef = useRef(
    Boolean(editorDraft && selectedModelIndex !== null && selectedModelIndex >= 0 && selectedModelIndex < getVendorModels(editorDraft).length),
  );

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setStaggerMount(false);
      mountedWithVendorRef.current = false;
      mountedWithModelRef.current = false;
    }, 2400);
    return () => window.clearTimeout(timer);
  }, []);

  useLayoutEffect(() => {
    const el = trackRef.current;
    if (!el) return;
    const syncWidth = () => {
      const next = Math.round(el.clientWidth);
      setTrackWidth((prev) => (prev === next ? prev : next));
    };
    syncWidth();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(syncWidth);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  const enabledCount = useMemo(
    () =>
      vendors.filter((v, index) => {
        const candidate = !isEditorNew && selectedVendorIndex === index && editorDraft ? editorDraft : v;
        return candidate.enabled !== false && !validateVendor(candidate).hasErrors;
      }).length,
    [vendors, isEditorNew, selectedVendorIndex, editorDraft],
  );

  const isFiltered = filterMode !== "all" || query.trim().length > 0;

  const visibleVendors = useMemo(() => {
    const q = query.trim().toLowerCase();
    return vendors
      .map((vendor, index) => ({
        vendor,
        index,
        isEnabled: vendor.enabled !== false && !validateVendor(vendor).hasErrors,
      }))
      .filter(({ vendor, isEnabled }) => {
        if (filterMode === "enabled" && !isEnabled) return false;
        if (filterMode === "disabled" && isEnabled) return false;
        if (!q) return true;
        const models = getVendorModels(vendor);
        return (
          (vendor.name || "").toLowerCase().includes(q) ||
          (vendor.baseUrl || "").toLowerCase().includes(q) ||
          models.some((m) => (m.id || "").toLowerCase().includes(q))
        );
      });
  }, [vendors, filterMode, query]);

  const hasVendorPanel = Boolean(editorDraft);
  const models = editorDraft ? getVendorModels(editorDraft) : [];
  const activeModelIndex =
    hasVendorPanel && selectedModelIndex !== null && selectedModelIndex >= 0 && selectedModelIndex < models.length
      ? selectedModelIndex
      : null;
  const activeModel = activeModelIndex !== null ? models[activeModelIndex] : null;
  const hasModelPanel = Boolean(activeModel);
  const activeVendorHealth =
    editorDraft && selectedVendorIndex !== null && !isEditorNew
      ? findVendorHealth(health, editorDraft, selectedVendorIndex)
      : undefined;
  const activeModelCircuitState =
    activeModel?.id && activeVendorHealth?.models
      ? activeVendorHealth.models.find((entry) => entry.id === activeModel.id)?.circuit?.state
      : undefined;

  function handleDragEnd({ active, over }: DragEndEvent) {
    if (isFiltered || !over || active.id === over.id) return;
    onReorderVendors(parseVendorSortableId(active.id), parseVendorSortableId(over.id));
  }

  const hasMeasuredTrack = isDesktop && trackWidth > 0;
  const stage2Col1Px = hasMeasuredTrack ? Math.max(240, Math.round(trackWidth * 0.36)) : 0;
  const stage2Col2SlotPx = hasMeasuredTrack ? Math.max(352, trackWidth - stage2Col1Px) : 0;
  const stage2Col2InnerPx = hasMeasuredTrack ? Math.max(340, stage2Col2SlotPx - PANEL_GAP) : 0;

  const stage3Col1Px = hasMeasuredTrack ? Math.max(210, Math.round(trackWidth * 0.245)) : 0;
  const stage3Col2SlotPx = hasMeasuredTrack ? Math.max(332, Math.round(trackWidth * 0.375)) : 0;
  const stage3Col2InnerPx = hasMeasuredTrack ? Math.max(320, stage3Col2SlotPx - PANEL_GAP) : 0;
  const stage3Col3SlotPx = hasMeasuredTrack ? Math.max(332, trackWidth - stage3Col1Px - stage3Col2SlotPx) : 0;
  const stage3Col3InnerPx = hasMeasuredTrack ? Math.max(320, stage3Col3SlotPx - PANEL_GAP) : 0;

  // 在列 2 从 0 滑入或收起至 0 时锁定目标内宽，仅在「3 栏 -> 2 栏」反向放宽期间临时释放，保证右端按钮始终贴边可见
  const prevModelPanelRef = useRef(hasModelPanel);
  const [unlockCol2Grow, setUnlockCol2Grow] = useState(false);

  useLayoutEffect(() => {
    const wasModelOpen = prevModelPanelRef.current;
    prevModelPanelRef.current = hasModelPanel;
    if (wasModelOpen && !hasModelPanel && hasVendorPanel) {
      setUnlockCol2Grow(true);
      const timer = window.setTimeout(() => setUnlockCol2Grow(false), 390);
      return () => window.clearTimeout(timer);
    }
    if (!hasVendorPanel) {
      setUnlockCol2Grow(false);
      setSplitFilterOpen(false);
    } else if (hasModelPanel) {
      setUnlockCol2Grow(false);
    }
  }, [hasModelPanel, hasVendorPanel]);

  const col1TargetWidth: number | string = hasMeasuredTrack
    ? !hasVendorPanel
      ? trackWidth
      : hasModelPanel
        ? stage3Col1Px
        : stage2Col1Px
    : !hasVendorPanel
      ? "100%"
      : hasModelPanel
        ? "24.5%"
        : "36%";

  const col2TargetWidth: number | string = hasMeasuredTrack
    ? hasModelPanel
      ? stage3Col2SlotPx
      : stage2Col2SlotPx
    : hasModelPanel
      ? "37.5%"
      : "64%";

  const col3TargetWidth: number | string = hasMeasuredTrack ? stage3Col3SlotPx : "38%";
  const col2CurrentInnerPx = hasModelPanel ? stage3Col2InnerPx : stage2Col2InnerPx;
  const showSplitFilterDrawer = hasVendorPanel && (splitFilterOpen || isFiltered);

  return (
    <div className="mx-auto flex min-h-0 w-full max-w-[1440px] flex-1 flex-col px-7 py-5">
      <div ref={trackRef} className="flex min-h-0 w-full flex-1 flex-col gap-3 md:flex-row md:gap-0 md:overflow-x-auto">
        {/* 第 1 栏：Providers Priority（全阶段固定单行顶栏 + 固定行骨架卡片，杜绝任何行跳变） */}
        <motion.aside
          aria-label="Providers priority"
          initial={false}
          animate={isDesktop ? { width: col1TargetWidth } : undefined}
          transition={COLUMN_WIDTH_TRANSITION}
          className={cn(
            "flex min-h-0 flex-col overflow-hidden border transition-[border-color,background-color,box-shadow] duration-[380ms] ease-[cubic-bezier(0.22,0.85,0.32,1)]",
            isDesktop ? "h-full shrink-0" : "w-full",
            staggerMount && "stagger-item",
            hasVendorPanel
              ? cn(
                  "r-contain [--nest-gap:8px] corner-continuous border-border bg-card shadow-card",
                  !isDesktop && (hasModelPanel ? "max-h-[210px]" : "max-h-[250px]"),
                )
              : "rounded-xl border-transparent bg-transparent shadow-none",
          )}
        >
          {/* 恒定 52px 单行顶栏：无论 1 栏 / 2 栏 / 3 栏永不折行、永不上下跳动 */}
          <motion.div
            initial={false}
            animate={
              isDesktop
                ? {
                    paddingLeft: hasVendorPanel ? 14 : 0,
                    paddingRight: hasVendorPanel ? 14 : 0,
                  }
                : undefined
            }
            transition={COLUMN_WIDTH_TRANSITION}
            className={cn(
              "flex h-[52px] shrink-0 items-center justify-between gap-2.5 overflow-hidden border-b transition-colors duration-[var(--motion-page)] ease-[var(--ease-standard)]",
              hasVendorPanel ? "border-border/70" : "border-transparent",
              !isDesktop && (hasVendorPanel ? "px-3.5" : "px-0"),
            )}
          >
            <div className="flex min-w-0 items-center gap-2">
              <h1 className="truncate text-[16px] font-semibold tracking-tight text-foreground">
                Providers Priority
              </h1>
              <span
                title={`${enabledCount} active · ${vendors.length} total`}
                className="shrink-0 rounded-full bg-surface-recessed px-2 py-0.5 font-mono text-[11px] font-medium tabular-nums text-accent-ink"
              >
                {enabledCount}/{vendors.length}
              </span>
            </div>

            <div className="flex shrink-0 items-center">
              <AnimatePresence initial={false} mode="popLayout">
                {!hasVendorPanel ? (
                  <motion.div
                    key="header-full-controls"
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit={{ opacity: 0 }}
                    transition={{ duration: 0.16, ease: "easeOut" }}
                    className="flex shrink-0 items-center gap-2 whitespace-nowrap"
                  >
                    {vendors.length > 0 && (
                      <div className="flex items-center gap-0.5 rounded-full border border-border/80 bg-surface-recessed p-1 text-[11.5px]">
                        {(
                          [
                            ["all", "All"],
                            ["enabled", "Active"],
                            ["disabled", "Disabled"],
                          ] as Array<[UpstreamFilterMode, string]>
                        ).map(([mode, label]) => {
                          const active = filterMode === mode;
                          return (
                            <button
                              key={mode}
                              type="button"
                              onClick={() => setFilterMode(mode)}
                              className={cn(
                                "relative cursor-pointer rounded-full px-3 py-1 font-medium transition-[color,transform] duration-[var(--motion-fast)] ease-[var(--ease-standard)] active:scale-[0.97] active:duration-[var(--motion-instant)]",
                                active ? "font-semibold text-foreground" : "text-muted-foreground hover:text-foreground",
                              )}
                            >
                              {active && (
                                <motion.span
                                  layoutId="upstreams-filter-pill"
                                  transition={{ type: "spring", stiffness: 520, damping: 42 }}
                                  className="absolute inset-0 rounded-full border border-border/80 bg-card"
                                />
                              )}
                              <span className="relative z-10">{label}</span>
                            </button>
                          );
                        })}
                      </div>
                    )}

                    {vendors.length > 0 && (
                      <div className="relative w-44">
                        <Search
                          size={13}
                          className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground"
                        />
                        <Input
                          value={query}
                          onChange={(e) => setQuery(e.target.value)}
                          placeholder="Filter providers..."
                          className="h-8 rounded-full pl-8 pr-7 text-xs"
                        />
                        {query && (
                          <button
                            type="button"
                            onClick={() => setQuery("")}
                            className="absolute right-2.5 top-1/2 -translate-y-1/2 cursor-pointer text-muted-foreground transition-[color,transform] duration-[var(--motion-fast)] hover:text-foreground active:scale-90"
                            aria-label="Clear search"
                          >
                            <X size={12} />
                          </button>
                        )}
                      </div>
                    )}

                    <Button
                      type="button"
                      variant="default"
                      size="sm"
                      onClick={() => onAddWithPreset(null)}
                      aria-label="Add provider"
                      title="Add provider"
                      className="h-8 shrink-0 rounded-full px-3.5"
                    >
                      <Plus size={13.5} />
                      <span>Add provider</span>
                    </Button>
                  </motion.div>
                ) : (
                  <motion.div
                    key="header-split-controls"
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit={{ opacity: 0 }}
                    transition={{ duration: 0.18, ease: "easeOut" }}
                    className="flex shrink-0 items-center gap-1.5 whitespace-nowrap"
                  >
                    {vendors.length > 0 && (
                      <Button
                        type="button"
                        variant={showSplitFilterDrawer ? "secondary" : "ghost"}
                        size="icon-xs"
                        onClick={() => setSplitFilterOpen((prev) => !prev)}
                        aria-label="Toggle provider filter"
                        aria-expanded={showSplitFilterDrawer}
                        title={isFiltered ? "Filters active — click to edit" : "Search & filter providers"}
                        className={cn(
                          "relative h-7 w-7 rounded-full",
                          isFiltered && "text-accent-ink",
                        )}
                      >
                        <Search size={13} />
                        {isFiltered && (
                          <span className="absolute right-1 top-1 size-1.5 rounded-full bg-primary" aria-hidden="true" />
                        )}
                      </Button>
                    )}

                    <Button
                      type="button"
                      variant="default"
                      size="icon-xs"
                      onClick={() => onAddWithPreset(null)}
                      aria-label="Add provider"
                      title="Add provider"
                      className="h-7 w-7 shrink-0 rounded-full"
                    >
                      <Plus size={13.5} />
                    </Button>
                  </motion.div>
                )}
              </AnimatePresence>
            </div>
          </motion.div>

          {/* 分栏模式按需展开的极简筛选条：仅在点击搜索图标或已有筛选条件时显示 */}
          <AnimatePresence initial={false}>
            {showSplitFilterDrawer && vendors.length > 0 && (
              <motion.div
                key="split-filter-drawer"
                initial={{ height: 0, opacity: 0 }}
                animate={{ height: "auto", opacity: 1 }}
                exit={{ height: 0, opacity: 0 }}
                transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
                className="shrink-0 overflow-hidden border-b border-border/60"
              >
                <div className="flex flex-col gap-1.5 px-3 py-2">
                  <div className="relative">
                    <Search
                      size={12}
                      className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground"
                    />
                    <Input
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                      placeholder="Filter providers..."
                      className="h-7 rounded-full pl-7 pr-6 text-[11.5px]"
                    />
                    {query && (
                      <button
                        type="button"
                        onClick={() => setQuery("")}
                        className="absolute right-2 top-1/2 -translate-y-1/2 cursor-pointer text-muted-foreground transition-[color,transform] duration-[var(--motion-fast)] hover:text-foreground active:scale-90"
                        aria-label="Clear search"
                      >
                        <X size={11.5} />
                      </button>
                    )}
                  </div>
                  <div className="grid grid-cols-3 gap-0.5 rounded-full border border-border/80 bg-surface-recessed p-0.5 text-[10.5px]">
                    {(
                      [
                        ["all", "All"],
                        ["enabled", "Active"],
                        ["disabled", "Disabled"],
                      ] as Array<[UpstreamFilterMode, string]>
                    ).map(([mode, label]) => {
                      const active = filterMode === mode;
                      return (
                        <button
                          key={mode}
                          type="button"
                          onClick={() => setFilterMode(mode)}
                          className={cn(
                            "relative cursor-pointer rounded-full py-0.5 font-medium transition-[color,transform] duration-[var(--motion-fast)] ease-[var(--ease-standard)] active:scale-[0.97] active:duration-[var(--motion-instant)]",
                            active ? "font-semibold text-foreground" : "text-muted-foreground hover:text-foreground",
                          )}
                        >
                          {active && (
                            <motion.span
                              layoutId="upstreams-split-filter-pill"
                              transition={{ type: "spring", stiffness: 520, damping: 42 }}
                              className="absolute inset-0 rounded-full border border-border/80 bg-card"
                            />
                          )}
                          <span className="relative z-10">{label}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              </motion.div>
            )}
          </AnimatePresence>

          {/* 列表体：与外层容器边同步缓冲内边距，避免第 0 帧 8px 跳变 */}
          <motion.div
            initial={false}
            animate={
              isDesktop
                ? {
                    paddingTop: 8,
                    paddingBottom: 8,
                    paddingLeft: hasVendorPanel ? 8 : 0,
                    paddingRight: hasVendorPanel ? 8 : 0,
                  }
                : undefined
            }
            transition={COLUMN_WIDTH_TRANSITION}
            className={cn(
              "flex min-h-0 flex-1 flex-col overflow-y-auto",
              !isDesktop && (hasVendorPanel ? "p-2" : "py-2"),
            )}
          >
            {vendors.length === 0 && !isEditorNew ? (
              <section
                aria-label="Empty providers"
                className="flex flex-1 flex-col items-center justify-center gap-4 r-contain corner-continuous border border-dashed border-border bg-card/60 px-6 py-12 text-center"
              >
                <div className="flex size-11 items-center justify-center rounded-full bg-accent text-accent-ink">
                  <Server size={19} />
                </div>
                <div>
                  <p className="text-sm font-semibold text-foreground">No providers configured</p>
                  <p className="mt-1 text-xs text-muted-foreground">
                    Add one or more providers; Heimdall automatically fails over down the priority queue.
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
              </section>
            ) : visibleVendors.length === 0 && !isEditorNew ? (
              <div className="flex flex-col items-center gap-2 r-contain corner-continuous border border-border bg-card py-10 text-center">
                <p className="text-xs text-muted-foreground">No matching providers.</p>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={() => {
                    setFilterMode("all");
                    setQuery("");
                  }}
                  className="rounded-full text-accent-ink"
                >
                  Reset filters
                </Button>
              </div>
            ) : (
              <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
                <SortableContext items={visibleVendors.map((item) => `vendor-${item.index}`)} strategy={verticalListSortingStrategy}>
                  <div className={cn("flex flex-col gap-2", staggerMount && "overflow-y-clip")}>
                    {visibleVendors.map(({ vendor, index }, visibleIdx) => {
                      const isSelected = !isEditorNew && selectedVendorIndex === index;
                      const displayedVendor = isSelected && editorDraft ? editorDraft : vendor;
                      return (
                        <SortableUpstreamItem
                          key={`${vendor.name}-${index}`}
                          vendor={displayedVendor}
                          index={index}
                          staggerIndex={staggerMount && !isFiltered ? visibleIdx : null}
                          selected={isSelected}
                          compact={hasVendorPanel}
                          ultraCompact={hasModelPanel}
                          vendorHealth={findVendorHealth(health, displayedVendor, index)}
                          onSelect={(focusModelId) => onSelectVendor(index, focusModelId)}
                          onEnableChange={(enabled) => onEnableVendorChange(index, enabled)}
                          onRemove={() => onRemoveVendor(index)}
                          busy={false}
                          reorderDisabled={isFiltered}
                        />
                      );
                    })}
                  </div>
                </SortableContext>
              </DndContext>
            )}

            {isEditorNew && editorDraft && hasVendorPanel && (
              <div className="mt-2 flex items-center justify-between gap-2 r-child border border-dashed border-primary bg-accent/20 px-3 py-2">
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <span className="rounded-full bg-accent px-1.5 py-px font-mono text-[10px] font-semibold text-accent-ink">
                      New
                    </span>
                    <span className="truncate text-[12px] font-semibold text-foreground">
                      {editorDraft.name || "New provider"}
                    </span>
                  </div>
                  <div className="mt-0.5 font-mono text-[10px] text-muted-foreground">Unsaved draft</div>
                </div>
              </div>
            )}

            {isFiltered && visibleVendors.length > 0 && (
              <p className="px-1 pt-2 text-center text-[10.5px] text-muted-foreground">
                Clear filters to drag-reorder priority
              </p>
            )}
          </motion.div>
        </motion.aside>

        {/* 第 2 栏：供应商连接详情 + 扁平模型列表（从 Home 直达时直接三栏就位，只做内部卡片慢速浮现，不做侧推） */}
        <AnimatePresence>
          {hasVendorPanel && editorDraft && (
            <motion.div
              key="vendor-detail-column"
              initial={
                isDesktop
                  ? mountedWithVendorRef.current
                    ? false
                    : { width: 0, paddingLeft: 0, opacity: 0 }
                  : { opacity: 0, y: 12 }
              }
              animate={isDesktop ? { width: col2TargetWidth, paddingLeft: PANEL_GAP, opacity: 1 } : { opacity: 1, y: 0 }}
              exit={isDesktop ? { width: 0, paddingLeft: 0, opacity: 0 } : { opacity: 0, y: 12 }}
              transition={isDesktop ? COLUMN_PANEL_TRANSITION : { duration: 0.26 }}
              className={cn("min-h-0 overflow-hidden", isDesktop ? "h-full shrink-0" : "w-full flex-1")}
            >
              <motion.section
                aria-label="Provider details"
                initial={isDesktop ? (mountedWithVendorRef.current ? false : { x: 28 }) : undefined}
                animate={isDesktop ? { x: 0 } : undefined}
                exit={
                  isDesktop
                    ? {
                        x: 24,
                        ...(hasMeasuredTrack ? { minWidth: col2CurrentInnerPx } : {}),
                      }
                    : undefined
                }
                transition={COLUMN_WIDTH_TRANSITION}
                style={
                  isDesktop && hasMeasuredTrack
                    ? { minWidth: unlockCol2Grow ? 340 : col2CurrentInnerPx }
                    : undefined
                }
                className="flex h-full min-h-0 w-full flex-col overflow-hidden r-contain [--nest-gap:16px] corner-continuous border border-border bg-card shadow-card"
              >
                <VendorEditorPage
                  vendor={editorDraft}
                  vendorHealth={activeVendorHealth}
                  priorityIndex={selectedVendorIndex}
                  selectedModelIndex={selectedModelIndex}
                  onSelectModel={onSelectModel}
                  isDirty={isEditorDirty}
                  isNew={isEditorNew}
                  isDrawer={false}
                  compact={hasModelPanel}
                  staggerBaseMs={mountedWithVendorRef.current ? 280 : 200}
                  onUpdateVendor={onUpdateVendor}
                  onUpdateVendorModel={onUpdateVendorModel}
                  onSetVendorEnabled={(enabled) => {
                    if (selectedVendorIndex !== null) {
                      onEnableVendorChange(selectedVendorIndex, enabled);
                    }
                  }}
                  onSetModelEnabled={onSetModelEnabled}
                  saveAction={saveAction}
                  onSaveActionChange={onSaveActionChange}
                  onAddVendorModel={onAddVendorModel}
                  onAddAllVendorModels={onAddAllVendorModels}
                  onRemoveVendorModel={onRemoveVendorModel}
                  vendorModelsError={vendorModelsError}
                  onRefreshVendorModels={onRefreshVendorModels}
                  showVendorKey={showVendorKey}
                  onSetShowVendorKey={onSetShowVendorKey}
                  onCopyVendorApiKey={onCopyVendorApiKey}
                  onSaveVendor={onSaveVendor}
                  onSaveVendorAndEnable={onSaveVendorAndEnable}
                  onRevertVendor={onRevertVendor}
                  onDeleteVendor={selectedVendorIndex !== null && !isEditorNew ? () => onRemoveVendor(selectedVendorIndex) : undefined}
                  onClose={onCloseVendor}
                  busy={busy}
                />
              </motion.section>
            </motion.div>
          )}
        </AnimatePresence>

        {/* 第 3 栏：具体模型详情配置（从 Home 直达时直接就位，只做内部卡片慢速浮现，不做侧推） */}
        <AnimatePresence>
          {hasVendorPanel && activeModel && activeModelIndex !== null && (
            <motion.div
              key="model-detail-column"
              initial={
                isDesktop
                  ? mountedWithModelRef.current
                    ? false
                    : { width: 0, paddingLeft: 0, opacity: 0 }
                  : { opacity: 0, y: 12 }
              }
              animate={isDesktop ? { width: col3TargetWidth, paddingLeft: PANEL_GAP, opacity: 1 } : { opacity: 1, y: 0 }}
              exit={isDesktop ? { width: 0, paddingLeft: 0, opacity: 0 } : { opacity: 0, y: 12 }}
              transition={isDesktop ? COLUMN_PANEL_TRANSITION : { duration: 0.26 }}
              className={cn("min-h-0 overflow-hidden", isDesktop ? "h-full shrink-0" : "w-full flex-1")}
            >
              <motion.section
                aria-label="Model details"
                initial={isDesktop ? (mountedWithModelRef.current ? false : { x: 28 }) : undefined}
                animate={isDesktop ? { x: 0 } : undefined}
                exit={isDesktop ? { x: 24 } : undefined}
                transition={COLUMN_WIDTH_TRANSITION}
                style={isDesktop && hasMeasuredTrack ? { minWidth: stage3Col3InnerPx } : undefined}
                className="flex h-full min-h-0 w-full flex-col overflow-hidden r-contain [--nest-gap:16px] corner-continuous border border-border bg-card shadow-card md:min-w-[320px]"
              >
                <SelectedModelDetailPane
                  model={activeModel}
                  index={activeModelIndex}
                  modelOptions={vendorModelOptions}
                  circuitState={activeModelCircuitState}
                  isNew={isEditorNew}
                  busy={busy}
                  staggerBaseMs={mountedWithModelRef.current ? 540 : 200}
                  onClose={() => onSelectModel(null)}
                  onUpdateVendorModel={onUpdateVendorModel}
                  onSetModelEnabled={onSetModelEnabled}
                  onRemoveVendorModel={onRemoveVendorModel}
                  onLoadVendorModelsOnSelect={() => void onLoadVendorModelsOnSelect()}
                />
              </motion.section>
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </div>
  );
}

function SortableUpstreamItem({
  vendor,
  index,
  staggerIndex,
  selected,
  compact,
  ultraCompact,
  vendorHealth,
  onSelect,
  onEnableChange,
  onRemove,
  busy,
  reorderDisabled,
}: {
  vendor: VendorDraft;
  index: number;
  staggerIndex: number | null;
  selected: boolean;
  compact: boolean;
  ultraCompact: boolean;
  vendorHealth?: VendorHealth;
  onSelect: (focusModelId?: string) => void;
  onEnableChange: (enabled: boolean) => void;
  onRemove: () => void;
  busy: boolean;
  reorderDisabled: boolean;
}) {
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: `vendor-${index}`, disabled: reorderDisabled });

  const validation = validateVendor(vendor);
  const isEnabled = vendor.enabled !== false && !validation.hasErrors;
  const models = getVendorModels(vendor);
  const enabledModels = models.filter((m) => m.enabled !== false && String(m.id || "").trim());
  const previewModels = (enabledModels.length > 0 ? enabledModels : models).filter((m) => String(m.id || "").trim());
  const circuitSummary = isEnabled ? getVendorCircuitSummary(vendorHealth) : null;

  const style: CSSProperties = {
    transform: CSS.Transform.toString(transform),
    transition,
    ...(staggerIndex !== null
      ? ({ "--i": staggerIndex, "--stagger-opacity": !isEnabled && !selected ? 0.75 : 1 } as CSSProperties)
      : {}),
  };

  return (
    <div
      ref={setNodeRef}
      style={style}
      data-dragging={isDragging ? "true" : undefined}
      role="button"
      tabIndex={0}
      aria-pressed={selected}
      aria-label={`Edit ${vendor.name || "provider"}`}
      onClick={() => onSelect()}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onSelect();
        }
      }}
      className={cn(
        "upstream-card group flex cursor-pointer items-center justify-between gap-2 border px-3 py-2.5 outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
        compact ? "r-child" : "r-contain corner-continuous",
        staggerIndex !== null && "stagger-item",
        selected
          ? "border-primary bg-accent/25 ring-1 ring-primary/20"
          : compact
            ? "border-border/85 bg-surface-recessed/35 hover:border-foreground/20 hover:bg-surface-elevated/70"
            : "border-border bg-card shadow-card hover:border-foreground/20 hover:bg-surface-elevated/70",
        !isEnabled && !selected && "opacity-75",
        isDragging && "z-20 border-primary opacity-95 shadow-float",
      )}
    >
      {/* 恒定双行左区 + 右侧齐中操作区：卡片行高、排版骨架 100% 稳定无折行跳动 */}
      <div className="flex min-w-0 flex-1 items-center gap-1.5">
        <button
          ref={setActivatorNodeRef}
          type="button"
          className={cn(
            "flex size-4 shrink-0 items-center justify-center rounded-xs text-muted-foreground/45 transition-colors",
            reorderDisabled ? "cursor-default opacity-30" : "cursor-grab touch-none hover:text-foreground",
          )}
          title={reorderDisabled ? "Reordering disabled while filtering" : "Drag to reorder failover priority"}
          aria-label="Reorder vendor"
          onClick={(e) => e.stopPropagation()}
          disabled={reorderDisabled}
          {...attributes}
          {...listeners}
        >
          <GripVertical size={12.5} />
        </button>

        <span
          className={cn(
            "shrink-0 rounded-full px-1.5 py-0.5 font-mono text-[10.5px] font-semibold transition-colors duration-[460ms] ease-[cubic-bezier(0.4,0,0.2,1)]",
            selected || isEnabled ? "bg-accent text-accent-ink" : "bg-muted text-muted-foreground",
          )}
        >
          #{index + 1}
        </span>

        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-1.5">
            <span
              className={cn(
                "size-2 shrink-0 rounded-full transition-colors duration-[460ms] ease-[cubic-bezier(0.4,0,0.2,1)]",
                !isEnabled
                  ? "bg-muted-foreground/40"
                  : circuitSummary?.tone === "danger"
                    ? "bg-destructive"
                    : circuitSummary?.tone === "warning"
                      ? "bg-warning"
                      : "bg-success",
              )}
            />
            <span className="min-w-0 truncate text-[13.5px] font-semibold text-foreground">
              {vendor.name || "New provider"}
            </span>
            <AnimatePresence initial={false}>
              {!ultraCompact && (
                <motion.span
                  key="protocol-badge"
                  initial={{ width: 0, opacity: 0 }}
                  animate={{ width: "auto", opacity: 1 }}
                  exit={{ width: 0, opacity: 0 }}
                  transition={INLINE_COLLAPSE_TRANSITION}
                  className="inline-flex shrink-0 overflow-hidden whitespace-nowrap"
                >
                  <span className="rounded-full border border-border/70 bg-surface-recessed px-2 py-px font-mono text-[10px] text-muted-foreground">
                    {formatLabel(vendor.requestFormat)}
                  </span>
                </motion.span>
              )}
            </AnimatePresence>
            {circuitSummary && (
              <span
                className={cn(
                  "shrink-0 rounded-full px-1.5 py-px text-[9.5px] font-semibold",
                  circuitSummary.tone === "danger" ? "bg-destructive-soft text-destructive" : "bg-warning-soft text-warning",
                )}
              >
                {circuitSummary.tone === "danger" ? "Open" : "Probe"}
              </span>
            )}
          </div>

          <div className="mt-0.5 flex min-w-0 items-center gap-1 overflow-hidden whitespace-nowrap font-mono text-[11px] text-muted-foreground">
            <span className="min-w-0 truncate">{hostFromUrl(vendor.baseUrl)}</span>
            <span className="shrink-0 text-muted-foreground/80">
              · {enabledModels.length}/{models.length}
            </span>
            <AnimatePresence initial={false}>
              {!ultraCompact && (
                <motion.span
                  key="auth-suffix"
                  initial={{ width: 0, opacity: 0 }}
                  animate={{ width: "auto", opacity: 1 }}
                  exit={{ width: 0, opacity: 0 }}
                  transition={INLINE_COLLAPSE_TRANSITION}
                  className="inline-flex shrink-0 overflow-hidden whitespace-nowrap text-muted-foreground/75"
                >
                  {!compact ? " models" : ""} · {vendor.authentication === "api-key" ? "API key" : "No auth"}
                </motion.span>
              )}
            </AnimatePresence>
          </div>
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-2" onClick={(e) => e.stopPropagation()}>
        <AnimatePresence initial={false}>
          {!compact && (
            <motion.div
              key="stage1-chips-and-remove"
              initial={{ width: 0, opacity: 0 }}
              animate={{ width: "auto", opacity: 1 }}
              exit={{ width: 0, opacity: 0 }}
              transition={INLINE_COLLAPSE_TRANSITION}
              className="flex shrink-0 items-center gap-2 overflow-hidden whitespace-nowrap"
            >
              {previewModels.length > 0 && (
                <div className="hidden items-center gap-1.5 lg:flex">
                  {previewModels.slice(0, 3).map((model) => (
                    <button
                      key={model.id}
                      type="button"
                      onClick={() => onSelect(model.id)}
                      title={`Open ${vendor.name || "provider"} & inspect ${model.id}`}
                      className={cn(
                        "max-w-[165px] cursor-pointer truncate rounded-full border px-2.5 py-0.5 font-mono text-[11px] transition-[background-color,border-color,color,transform] duration-[460ms] ease-[cubic-bezier(0.4,0,0.2,1)] active:scale-[0.95] active:duration-[var(--motion-instant)]",
                        isEnabled && model.enabled !== false
                          ? "border-border/80 bg-surface-recessed/70 text-foreground/85 hover:border-primary/60 hover:bg-surface-elevated hover:text-accent-ink"
                          : "border-dashed border-border/70 text-muted-foreground/75 hover:border-primary/50 hover:text-foreground",
                      )}
                    >
                      {model.id}
                    </button>
                  ))}
                  {previewModels.length > 3 && (
                    <span className="rounded-full bg-surface-recessed px-2 py-0.5 font-mono text-[10.5px] text-muted-foreground">
                      +{previewModels.length - 3}
                    </span>
                  )}
                </div>
              )}

              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                onClick={onRemove}
                aria-label={`Remove ${vendor.name || "vendor"}`}
                title="Remove"
                className="rounded-full text-muted-foreground opacity-0 scale-95 transition-[opacity,transform,background-color,color] duration-[var(--motion-fast)] ease-[var(--ease-standard)] hover:bg-destructive-soft hover:text-destructive group-hover:scale-100 group-hover:opacity-100 focus-visible:scale-100 focus-visible:opacity-100"
              >
                <Trash2 size={12.5} />
              </Button>
            </motion.div>
          )}
        </AnimatePresence>

        <div className="flex w-8 shrink-0 items-center justify-end">
          <Switch
            checked={isEnabled}
            onCheckedChange={onEnableChange}
            disabled={busy || validation.hasErrors}
            aria-label={isEnabled ? `Disable ${vendor.name || "vendor"}` : `Enable ${vendor.name || "vendor"}`}
            className="origin-right scale-90"
          />
        </div>

        <AnimatePresence initial={false}>
          {!compact && (
            <motion.span
              key="stage1-chevron"
              initial={{ width: 0, opacity: 0 }}
              animate={{ width: 15, opacity: 1 }}
              exit={{ width: 0, opacity: 0 }}
              transition={INLINE_COLLAPSE_TRANSITION}
              className="inline-flex shrink-0 items-center justify-end overflow-hidden"
            >
              <ChevronRight
                size={15}
                aria-hidden="true"
                className="text-muted-foreground/45 transition-[transform,color] duration-[var(--motion-fast)] ease-[var(--ease-standard)] group-hover:translate-x-0.5 group-hover:text-foreground"
              />
            </motion.span>
          )}
        </AnimatePresence>
      </div>
    </div>
  );
}
