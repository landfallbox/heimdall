import * as React from "react";
import { AnimatePresence, motion } from "motion/react";
import {
  AlertCircle,
  ArrowLeftRight,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  Layers,
  ListFilter,
  Loader2,
  PencilLine,
  Plus,
  RefreshCw,
  Save,
  Search,
  Server,
  Trash2,
  Undo2,
  X,
} from "lucide-react";

import { Field } from "../components/field.tsx";
import { SecretInput } from "../components/secret-input.tsx";
import { SegmentedControl } from "../components/segmented-control.tsx";
import { SaveSplitButton, type SaveButtonAction } from "../components/save-split-button.tsx";
import { formatCompactTokenCount, formatPeakHours, formatTokenCount } from "../lib/format.ts";
import { cn } from "../lib/utils.ts";
import {
  applyModelSwitch,
  getVendorCircuitSummary,
  getVendorModelsLoadMessage,
  isValidCustomPricing,
  resolveVendorTargetPreview,
  suggestCatalogSwitch,
  validateVendor,
} from "../app-model.ts";
import {
  REASONING_EFFORT_LEVELS,
  type ReasoningEffortLevel,
  type RequestFormat,
  type VendorDraft,
  type VendorModelDraft,
  type VendorModelVsCodeDraft,
  getVendorModels,
} from "../config-draft.ts";
import { getDesktopApi } from "../desktop-api.ts";
import { getModelInfo } from "../../../src/shared/model-info.ts";
import {
  getCatalogPriceView,
  isPeakHour,
  isPricingCatalogKey,
  PRICING_CATALOG_KEYS,
  PRICING_CATALOG_LABELS,
} from "../../../src/shared/usage.ts";
import { Badge } from "../components/ui/badge.tsx";
import { Button } from "../components/ui/button.tsx";
import { Checkbox } from "../components/ui/checkbox.tsx";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../components/ui/dialog.tsx";
import { Input } from "../components/ui/input.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "../components/ui/popover.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../components/ui/select.tsx";
import { Switch } from "../components/ui/switch.tsx";
import type { VendorHealth } from "../types.ts";

function cleanTierCondition(raw: string): string {
  const trimmed = raw.trim();
  const upToMatch = trimmed.match(/^0\s*<\s*Tokens?\s*≤\s*(.+)$/i);
  if (upToMatch) {
    return `≤ ${upToMatch[1]}`;
  }
  const rangeMatch = trimmed.match(/^(.+?)\s*<\s*Tokens?\s*≤\s*(.+)$/i);
  if (rangeMatch) {
    return `${rangeMatch[1]} ~ ${rangeMatch[2]}`;
  }
  const gtMatch = trimmed.match(/^Tokens?\s*>\s*(.+)$/i);
  if (gtMatch) {
    return `> ${gtMatch[1]}`;
  }
  return trimmed;
}

const requestFormatOptions: Array<{ value: RequestFormat; label: string }> = [
  { value: "chat-completions", label: "Chat Completions" },
  { value: "responses", label: "Responses" },
  { value: "embeddings", label: "Embeddings" },
  { value: "custom", label: "Custom" },
];

const apiKeyHeaderOptions = [
  { value: "authorization", label: "Authorization (Bearer)" },
  { value: "api-key", label: "api-key" },
  { value: "x-api-key", label: "x-api-key" },
];

const currencyOptions = ["USD", "CNY"];

function pathFieldForFormat(format: RequestFormat | undefined): { key: string; placeholder: string } | null {
  switch (format) {
    case "responses":
      return { key: "responsesPath", placeholder: "/responses" };
    case "embeddings":
      return { key: "embeddingsPath", placeholder: "/embeddings" };
    case "custom":
      return null;
    default:
      return { key: "chatCompletionsPath", placeholder: "/chat/completions" };
  }
}

interface VendorEditorPageProps {
  vendor: VendorDraft | null;
  vendorHealth?: VendorHealth;
  priorityIndex?: number | null;
  selectedModelIndex?: number | null;
  onSelectModel?: (modelIndex: number | null) => void;
  isDirty?: boolean;
  isNew?: boolean;
  isDrawer?: boolean;
  compact?: boolean;
  staggerBaseMs?: number;
  onUpdateVendor: (field: string, value: unknown) => void;
  onUpdateVendorModel: (modelIndex: number, field: string, value: unknown) => void;
  onSetVendorEnabled: (enabled: boolean) => void;
  onSetModelEnabled: (modelIndex: number, enabled: boolean) => void;
  saveAction: SaveButtonAction;
  onSaveActionChange: (action: SaveButtonAction) => void;
  onAddVendorModel: () => void;
  onAddAllVendorModels: () => void;
  onRemoveVendorModel: (modelIndex: number) => void;
  vendorModelsError: { field: string; message: string } | null;
  onRefreshVendorModels: () => Promise<void>;
  showVendorKey: boolean;
  onSetShowVendorKey: (value: boolean) => void;
  onCopyVendorApiKey: () => Promise<void>;
  onSaveVendor: () => Promise<void>;
  onSaveVendorAndEnable: () => Promise<void>;
  onRevertVendor: () => void;
  onDeleteVendor?: () => void;
  onClose?: () => void;
  busy: string;
}

export function VendorEditorPage({
  vendor,
  vendorHealth,
  priorityIndex = null,
  selectedModelIndex = null,
  onSelectModel,
  isDirty = false,
  isNew = false,
  isDrawer = false,
  compact = false,
  staggerBaseMs = 0,
  onUpdateVendor,
  onUpdateVendorModel,
  onSetVendorEnabled,
  onSetModelEnabled,
  saveAction,
  onSaveActionChange,
  onAddVendorModel,
  onAddAllVendorModels,
  onRemoveVendorModel,
  vendorModelsError,
  onRefreshVendorModels,
  showVendorKey,
  onSetShowVendorKey,
  onCopyVendorApiKey,
  onSaveVendor,
  onSaveVendorAndEnable,
  onRevertVendor,
  onDeleteVendor,
  onClose,
  busy,
}: VendorEditorPageProps) {
  const [modelQuery, setModelQuery] = React.useState("");
  const [showPathOverride, setShowPathOverride] = React.useState(false);
  const [staggerVendor, setStaggerVendor] = React.useState(true);
  const vendorKey = `${priorityIndex ?? "none"}-${isNew ? "new" : "saved"}`;

  React.useEffect(() => {
    setModelQuery("");
    setShowPathOverride(false);
    setStaggerVendor(true);
    const timer = window.setTimeout(() => setStaggerVendor(false), 2400);
    return () => window.clearTimeout(timer);
  }, [vendor?.name, priorityIndex, isNew]);

  React.useEffect(() => {
    if (selectedModelIndex !== null) {
      setModelQuery("");
    }
  }, [selectedModelIndex]);

  // 支持 Ctrl+S / Cmd+S 快捷键保存当前供应商配置
  React.useEffect(() => {
    if (!vendor) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        if (busy !== "save") {
          void onSaveVendor();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [vendor, busy, onSaveVendor]);

  if (!vendor) {
    return (
      <div className="flex h-full min-h-[360px] flex-col items-center justify-center gap-2 text-muted-foreground">
        <Server size={22} className="opacity-50" aria-hidden="true" />
        <p className="text-sm">No provider selected.</p>
      </div>
    );
  }

  const validation = validateVendor(vendor);
  const vendorValidation = {
    ...validation,
    fields: {
      ...validation.fields,
      ...(vendorModelsError && vendorModelsError.field !== "models"
        ? { [vendorModelsError.field]: { tone: "error" as const, message: vendorModelsError.message } }
        : {}),
    },
  };
  const models = getVendorModels(vendor);
  const modelLoadMessage = getVendorModelsLoadMessage(vendor);
  const targetPreview = resolveVendorTargetPreview(vendor);
  const pathMeta = pathFieldForFormat(vendor.requestFormat);
  const pathOverrideValue = pathMeta ? String(vendor[pathMeta.key] || "") : "";
  const circuitSummary = vendor.enabled !== false ? getVendorCircuitSummary(vendorHealth) : null;
  const normalizedQuery = modelQuery.trim().toLowerCase();
  const indexedModels = models.map((model, index) => ({ model, index }));
  const filteredModels = normalizedQuery
    ? indexedModels.filter(
        ({ model }) =>
          model.id.toLowerCase().includes(normalizedQuery) ||
          String(model.vscode?.name || "").toLowerCase().includes(normalizedQuery),
      )
    : indexedModels;

  const modelHealthById = new Map((vendorHealth?.models || []).map((entry) => [entry.id, entry.circuit?.state]));
  const activeModelIndex =
    selectedModelIndex !== null && selectedModelIndex >= 0 && selectedModelIndex < models.length
      ? selectedModelIndex
      : null;

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* 粘性供应商顶栏 */}
      <div
        className={cn(
          "flex h-[52px] shrink-0 items-center justify-between gap-2 border-b border-border/70 bg-card/85",
          compact ? "px-4" : "px-6",
        )}
      >
        <div className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden">
          {priorityIndex !== null && (
            <span className="shrink-0 rounded-full bg-accent px-2 py-0.5 font-mono text-[11px] font-semibold text-accent-ink">
              #{priorityIndex + 1}
            </span>
          )}
          <h2
            className="min-w-0 truncate text-[14.5px] font-semibold tracking-tight text-foreground"
            title={vendor.name || "New provider"}
          >
            {vendor.name || "New provider"}
          </h2>

          {compact ? (
            <>
              {validation.hasErrors && (
                <span
                  title={validation.firstError || "Incomplete configuration"}
                  aria-label="Incomplete configuration"
                  className="inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-destructive-soft text-destructive"
                >
                  <AlertCircle size={12} />
                </span>
              )}
              {circuitSummary && (
                <Badge
                  variant={circuitSummary.tone === "danger" ? "destructive" : "warning"}
                  title={circuitSummary.label}
                  className="shrink-0 px-1.5 py-px text-[9.5px]"
                >
                  {circuitSummary.tone === "danger" ? "Open" : "Probe"}
                </Badge>
              )}
            </>
          ) : (
            <>
              {validation.hasErrors ? (
                <Badge variant="destructive" className="shrink-0 text-[10.5px]">
                  Incomplete
                </Badge>
              ) : vendor.enabled !== false ? (
                <Badge variant="success" className="shrink-0 text-[10.5px]">
                  Enabled
                </Badge>
              ) : (
                <Badge variant="muted" className="shrink-0 text-[10.5px]">
                  Disabled
                </Badge>
              )}

              {circuitSummary && (
                <Badge
                  variant={circuitSummary.tone === "danger" ? "destructive" : "warning"}
                  title={circuitSummary.label}
                  className="min-w-0 max-w-[160px] shrink text-[10.5px]"
                >
                  <span className="truncate">{circuitSummary.label}</span>
                </Badge>
              )}

              {(isDirty || isNew) && (
                <Badge variant="warning" className="shrink-0 text-[10.5px]">
                  {isNew ? "Draft" : "Unsaved"}
                </Badge>
              )}
            </>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <Switch
            checked={vendor.enabled !== false}
            onCheckedChange={onSetVendorEnabled}
            disabled={isNew || busy === "save"}
            aria-label="Enable provider in editor"
            title={
              isNew
                ? "Save this provider first"
                : vendor.enabled !== false
                  ? "Disable provider"
                  : "Enable provider"
            }
            className="mr-0.5 scale-90"
          />
          <Button
            type="button"
            variant="ghost"
            size={compact ? "icon-xs" : isDrawer ? "icon-sm" : "sm"}
            onClick={onRevertVendor}
            disabled={!isDirty && !isNew}
            title="Revert unsaved changes"
            aria-label="Revert unsaved changes"
          >
            <Undo2 size={13.5} />
            {!isDrawer && !compact && <span>Revert</span>}
          </Button>
          {onDeleteVendor && !isNew && (
            <Button
              type="button"
              variant="ghost"
              size={compact ? "icon-xs" : "icon-sm"}
              onClick={onDeleteVendor}
              title="Delete provider"
              aria-label="Delete provider"
              className="text-muted-foreground hover:bg-destructive-soft hover:text-destructive"
            >
              <Trash2 size={13.5} />
            </Button>
          )}
          <SaveSplitButton
            action={saveAction}
            onActionChange={onSaveActionChange}
            onSave={onSaveVendor}
            onSaveAndEnable={onSaveVendorAndEnable}
            busy={busy === "save"}
            emphasized={isDirty || isNew}
            saveTitle={
              isDirty || isNew
                ? `${isNew ? "Draft" : "Unsaved changes"} — Save vendor to config.json (Ctrl+S)`
                : "Save vendor to config.json (Ctrl+S)"
            }
            saveAndEnableTitle={
              isNew
                ? "Save this provider and enable it"
                : "Save provider details and enable"
            }
          />
          {onClose && (
            <Button
              type="button"
              variant="ghost"
              size={compact ? "icon-xs" : "icon-sm"}
              onClick={onClose}
              title="Collapse vendor details (Esc)"
              aria-label="Close vendor details"
              className="rounded-full text-muted-foreground hover:text-foreground"
            >
              <X size={15} />
            </Button>
          )}
        </div>
      </div>

      {/* 主内容区：占满或共享屏幕宽度，点击任意模型行后向左让位给第三栏模型详情 */}
      <div className={cn("min-h-0 flex-1 overflow-y-auto", compact ? "px-4 py-4" : "px-6 py-5")}>
        <div
          key={vendorKey}
          style={{ "--stagger-base": `${staggerBaseMs}ms` } as React.CSSProperties}
          className={cn("flex flex-col gap-5", !compact && "mx-auto w-full max-w-[680px]")}
        >
          {/* 上游连接与协议 */}
          <section className="flex flex-col">
            <div className="grid grid-cols-12 gap-x-3.5 gap-y-4">
              <div style={{ "--i": 0 } as React.CSSProperties} className="stagger-item col-span-12 sm:col-span-6">
                <Field label="Name" message={vendorValidation.fields.name?.message} tone={vendorValidation.fields.name?.tone}>
                  <Input
                    value={vendor.name || ""}
                    onChange={(event) => onUpdateVendor("name", event.target.value)}
                    aria-label="Vendor name"
                  />
                </Field>
              </div>

              <div style={{ "--i": 0 } as React.CSSProperties} className="stagger-item col-span-12 sm:col-span-6">
                <Field
                  label="Authentication"
                  message={vendorValidation.fields.authentication?.message}
                  tone={vendorValidation.fields.authentication?.tone}
                >
                  <SegmentedControl
                    options={[
                      { value: "none", label: "None" },
                      { value: "api-key", label: "API key" },
                    ]}
                    value={vendor.authentication === "api-key" ? "api-key" : "none"}
                    onChange={(value) => onUpdateVendor("authentication", value)}
                  />
                </Field>
              </div>

              <div style={{ "--i": 1 } as React.CSSProperties} className="stagger-item col-span-12">
                <Field
                  label="Request format"
                  message={vendorValidation.fields.requestFormat?.message}
                  tone={vendorValidation.fields.requestFormat?.tone}
                >
                  <SegmentedControl
                    size={compact ? "sm" : "default"}
                    options={requestFormatOptions}
                    value={vendor.requestFormat || "chat-completions"}
                    onChange={(value) => onUpdateVendor("requestFormat", value)}
                  />
                </Field>
              </div>

              <div style={{ "--i": 2 } as React.CSSProperties} className="stagger-item col-span-12">
                <Field
                  label="Base URL"
                  message={vendorValidation.fields.baseUrl?.message}
                  tone={vendorValidation.fields.baseUrl?.tone}
                  hint={
                    vendor.requestFormat === "custom" ? (
                      <>
                        In Custom mode, Base URL is the complete upstream endpoint URL (nothing is appended), e.g.{" "}
                        <code>http://127.0.0.1:8002/v1/embeddings</code>.
                      </>
                    ) : targetPreview ? (
                      <span className="flex flex-wrap items-center justify-between gap-2">
                        <span className="truncate font-mono text-[11px] text-muted-foreground">
                          Upstream target: <span className="text-foreground/85">{targetPreview}</span>
                        </span>
                        {pathMeta && (
                          <button
                            type="button"
                            onClick={() => setShowPathOverride((v) => !v)}
                            className="cursor-pointer font-sans text-[11px] font-medium text-accent-ink hover:underline"
                          >
                            {showPathOverride || pathOverrideValue ? "Hide custom path" : "Customize path"}
                          </button>
                        )}
                      </span>
                    ) : undefined
                  }
                >
                  <Input
                    value={vendor.baseUrl || ""}
                    onChange={(event) => onUpdateVendor("baseUrl", event.target.value)}
                    aria-label="Base URL"
                    className="font-mono text-[12.5px]"
                  />
                </Field>
              </div>
            </div>

            <AnimatePresence initial={false}>
              {pathMeta && (showPathOverride || Boolean(pathOverrideValue)) && (
                <motion.div
                  key="path-override"
                  initial={{ height: 0, opacity: 0 }}
                  animate={{ height: "auto", opacity: 1 }}
                  exit={{ height: 0, opacity: 0 }}
                  transition={{
                    height: { duration: 0.2, ease: [0.16, 1, 0.3, 1] },
                    opacity: { duration: 0.12, ease: "easeOut" },
                  }}
                  className="overflow-hidden"
                >
                  <div className="pt-4">
                    <Field
                      label="Endpoint path override"
                      hint={`Optional subpath appended to Base URL (defaults to ${pathMeta.placeholder}).`}
                    >
                      <Input
                        value={pathOverrideValue}
                        placeholder={pathMeta.placeholder}
                        onChange={(event) => onUpdateVendor(pathMeta.key, event.target.value)}
                        aria-label="Endpoint path override"
                        className="font-mono text-[12.5px]"
                      />
                    </Field>
                  </div>
                </motion.div>
              )}
            </AnimatePresence>

            <AnimatePresence initial={false}>
              {vendor.authentication === "api-key" && (
                <motion.div
                  key="api-key-fields"
                  initial={{ height: 0, opacity: 0 }}
                  animate={{ height: "auto", opacity: 1 }}
                  exit={{ height: 0, opacity: 0 }}
                  transition={{
                    height: { duration: 0.2, ease: [0.16, 1, 0.3, 1] },
                    opacity: { duration: 0.12, ease: "easeOut" },
                  }}
                  className="overflow-hidden"
                >
                  <div
                    key={staggerVendor ? `${vendorKey}-apikey` : "apikey-live"}
                    style={{ "--i": 3 } as React.CSSProperties}
                    className={cn(
                      "grid grid-cols-12 gap-x-3.5 gap-y-4 pt-4",
                      staggerVendor && "stagger-item",
                    )}
                  >
                    <div className="col-span-12 sm:col-span-6">
                      <Field
                        label="Vendor API key"
                        message={vendorValidation.fields.apiKey?.message}
                        tone={vendorValidation.fields.apiKey?.tone}
                      >
                        <SecretInput
                          value={vendor.apiKey || ""}
                          onChange={(value) => onUpdateVendor("apiKey", value)}
                          show={showVendorKey}
                          onToggleShow={() => onSetShowVendorKey(!showVendorKey)}
                          onCopy={() => void onCopyVendorApiKey()}
                          ariaLabel="Vendor API key"
                        />
                      </Field>
                    </div>
                    <div className="col-span-12 sm:col-span-6">
                      <Field label="Auth header">
                        <Select
                          value={String(vendor.apiKeyHeader || "authorization").toLowerCase()}
                          onValueChange={(value) => onUpdateVendor("apiKeyHeader", value)}
                        >
                          <SelectTrigger aria-label="Auth header">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            {apiKeyHeaderOptions.map((opt) => (
                              <SelectItem key={opt.value} value={opt.value}>
                                {opt.label}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </Field>
                    </div>
                  </div>
                </motion.div>
              )}
            </AnimatePresence>
          </section>

          {/* 模型目录与计价规则 */}
          <section className="flex min-w-0 flex-col gap-3.5 border-t border-border/70 pt-5">
            <div
              style={{ "--i": vendor.authentication === "api-key" ? 4 : 3 } as React.CSSProperties}
              className="stagger-item flex flex-wrap items-center justify-between gap-2"
            >
              <div className="flex items-center gap-2">
                <h3 className="text-[14px] font-semibold tracking-tight text-foreground">Models</h3>
                <span className="font-mono text-xs tabular-nums text-muted-foreground">{models.length}</span>
              </div>

              <div className="flex flex-wrap items-center gap-1">
                {models.length >= 4 && (
                  <div className="relative mr-1">
                    <Search size={12.5} className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-muted-foreground" />
                    <Input
                      value={modelQuery}
                      onChange={(e) => setModelQuery(e.target.value)}
                      placeholder="Filter models..."
                      className="h-7.5 w-38 rounded-full pl-7 pr-6 text-xs"
                    />
                    {modelQuery && (
                      <button
                        type="button"
                        onClick={() => setModelQuery("")}
                        className="absolute top-1/2 right-1.5 -translate-y-1/2 cursor-pointer text-muted-foreground hover:text-foreground"
                        aria-label="Clear model filter"
                      >
                        <X size={12} />
                      </button>
                    )}
                  </div>
                )}

                <Button variant="outline" size="sm" onClick={onAddVendorModel}>
                  <Plus size={13.5} />
                  <span>Add model</span>
                </Button>
                <Button variant="ghost" size="sm" onClick={onAddAllVendorModels} disabled={busy === "vendorModels"}>
                  {busy === "vendorModels" ? <Loader2 className="animate-spin" size={13.5} /> : <Layers size={13.5} />}
                  <span>Import</span>
                </Button>
                <Button variant="ghost" size="sm" onClick={() => void onRefreshVendorModels()} disabled={busy === "vendorModels"}>
                  {busy === "vendorModels" ? <Loader2 className="animate-spin" size={13.5} /> : <RefreshCw size={13.5} />}
                  <span>Fetch</span>
                </Button>
              </div>
            </div>

            {models.length === 0 ? (
              <div className="flex flex-col items-center justify-center gap-1.5 r-child border border-dashed border-border bg-surface-recessed/40 py-10 text-center">
                <Layers size={18} className="text-muted-foreground/60" />
                <p className="text-xs font-medium text-foreground/80">No models yet</p>
              </div>
            ) : filteredModels.length === 0 ? (
              <div className="r-child border border-dashed border-border py-8 text-center text-xs text-muted-foreground">
                No configured models match "{modelQuery}".
              </div>
            ) : (
              <div className="flex flex-col gap-2">
                {filteredModels.map(({ model, index }, listIdx) => (
                  <ModelListRow
                    key={`${index}-${models.length}`}
                    model={model}
                    index={index}
                    staggerIndex={
                      staggerVendor && !normalizedQuery
                        ? (vendor.authentication === "api-key" ? 5 : 4) + Math.min(listIdx, 3)
                        : null
                    }
                    selected={activeModelIndex === index}
                    circuitState={model.id ? modelHealthById.get(model.id) : undefined}
                    onSelect={() => onSelectModel?.(activeModelIndex === index ? null : index)}
                    onUpdateVendorModel={onUpdateVendorModel}
                    onSetModelEnabled={onSetModelEnabled}
                    switchesDisabled={isNew || busy === "save"}
                    onRemoveVendorModel={onRemoveVendorModel}
                  />
                ))}
              </div>
            )}

            {modelLoadMessage && <small className="text-[11px] leading-snug text-warning">{modelLoadMessage}</small>}
            {vendorModelsError?.field === "models" && (
              <small className="text-[11px] leading-snug text-destructive">{vendorModelsError.message}</small>
            )}
            {vendorValidation.fields.models?.message &&
              !/Enter valid non-negative prices/.test(vendorValidation.fields.models.message) && (
                <small className="text-[11px] leading-snug text-destructive">{vendorValidation.fields.models.message}</small>
              )}
          </section>
        </div>
      </div>
    </div>
  );
}

function VllmThinkingPill({
  checked,
  disabled = false,
  onToggle,
}: {
  checked: boolean;
  disabled?: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      onClick={onToggle}
      className={cn("vllm-thinking-pill", checked && "is-active")}
      data-tooltip="Map reasoning/thinking fields between OpenAI and vLLM"
    >
      <ArrowLeftRight size={12} className="vllm-thinking-pill-icon" />
      <span>vLLM Thinking</span>
    </button>
  );
}

function summarizeModelMeta(model: VendorModelDraft) {
  const customPricing = model.pricingMode === "custom";
  const catalogKey = isPricingCatalogKey(model.pricingMode) ? model.pricingMode : "openai";
  const pricingView = getCatalogPriceView(catalogKey, model.id);

  const priceParts: string[] = [];
  const priceValue = (value: string | number | undefined) => (value === undefined || value === "" ? "—" : String(value));
  if (customPricing || pricingView) {
    priceParts.push(
      priceValue(customPricing ? model.inputPerMillion : pricingView?.pricing?.inputPerMillion),
      priceValue(customPricing ? model.cachedInputPerMillion : pricingView?.pricing?.cachedInputPerMillion ?? pricingView?.pricing?.inputPerMillion),
      priceValue(customPricing ? model.outputPerMillion : pricingView?.pricing?.outputPerMillion),
    );
  }
  const priceCurrency = customPricing ? normalizeCurrency(model.pricingCurrency) : pricingView?.pricing?.currency;
  const priceSummary = priceParts.length ? `${priceCurrency} ${priceParts.join(" / ")}` : null;
  const isTimeWindow = !customPricing && Boolean(pricingView?.offPeakPricing && pricingView?.peakHours);
  const isTiered = !customPricing && Boolean(pricingView?.tiers?.length);

  return {
    priceSummary,
    specialPricingBadge: isTimeWindow ? "Peak / Off-Peak" : isTiered ? "Tiered" : null,
    contextSummary: vscodeSummaryContext(model),
    capabilitySummary: vscodeSummaryCapabilities(model),
  };
}

/** 左栏扁平模型列表行：不作行内手风琴展开，点击后在右侧逐层展开独立配置面板 */
function ModelListRow({
  model,
  index,
  staggerIndex,
  selected,
  circuitState,
  onSelect,
  onUpdateVendorModel,
  onSetModelEnabled,
  switchesDisabled = false,
  onRemoveVendorModel,
}: {
  model: VendorModelDraft;
  index: number;
  staggerIndex: number | null;
  selected: boolean;
  circuitState?: string;
  onSelect: () => void;
  onUpdateVendorModel: (modelIndex: number, field: string, value: unknown) => void;
  onSetModelEnabled: (modelIndex: number, enabled: boolean) => void;
  switchesDisabled?: boolean;
  onRemoveVendorModel: (modelIndex: number) => void;
}) {
  const isModelEnabled = model.enabled !== false;
  const rowRef = React.useRef<HTMLDivElement>(null);
  const { priceSummary, specialPricingBadge, contextSummary, capabilitySummary } = summarizeModelMeta(model);

  React.useEffect(() => {
    if (!selected) return;
    const timer = window.setTimeout(() => {
      rowRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }, 120);
    return () => window.clearTimeout(timer);
  }, [selected]);

  const subtitleParts = [priceSummary, contextSummary, ...capabilitySummary].filter(Boolean);

  return (
    <div
      ref={rowRef}
      style={
        staggerIndex !== null
          ? ({ "--i": staggerIndex, "--stagger-opacity": !isModelEnabled && !selected ? 0.75 : 1 } as React.CSSProperties)
          : undefined
      }
      role="button"
      tabIndex={0}
      aria-pressed={selected}
      aria-label={`Configure model ${model.id || "Untitled"}`}
      onClick={onSelect}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onSelect();
        }
      }}
      className={cn(
        "group flex cursor-pointer items-center justify-between gap-2.5 r-child border px-3.5 py-2.5 transition-[background-color,border-color,opacity] duration-[460ms] ease-[cubic-bezier(0.4,0,0.2,1)] outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
        staggerIndex !== null && "stagger-item",
        selected
          ? "border-primary bg-accent/25 ring-1 ring-primary/20"
          : "border-border bg-card hover:border-foreground/20 hover:bg-surface-elevated/60",
        !isModelEnabled && !selected && "opacity-75",
      )}
    >
      <div className="flex min-w-0 flex-1 items-center gap-2.5">
        <div onClick={(event) => event.stopPropagation()} className="flex shrink-0 items-center">
          <Switch
            checked={isModelEnabled}
            onCheckedChange={(checked) => onSetModelEnabled(index, checked)}
            disabled={switchesDisabled}
            aria-label={isModelEnabled ? "Disable model" : "Enable model"}
            title={switchesDisabled ? "Save this provider first" : isModelEnabled ? "Disable model" : "Enable model"}
          />
        </div>

        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-1.5">
            <span
              className={cn(
                "truncate font-mono text-[12.5px] font-semibold",
                model.id ? "text-foreground" : "italic text-muted-foreground",
              )}
            >
              {model.id || "Select model ID..."}
            </span>
            {model.enableThinking && (
              <span className="shrink-0 rounded-full border border-primary/30 bg-primary/10 px-1.5 py-px text-[9.5px] font-medium text-primary">
                vLLM
              </span>
            )}
            {specialPricingBadge && (
              <span className="shrink-0 rounded-full border border-warning/30 bg-warning-soft px-1.5 py-px text-[9.5px] font-medium text-warning">
                {specialPricingBadge}
              </span>
            )}
            {circuitState === "open" && (
              <Badge variant="destructive" className="shrink-0 px-1.5 py-px text-[9.5px]">
                Open
              </Badge>
            )}
            {circuitState === "half-open" && (
              <Badge variant="warning" className="shrink-0 px-1.5 py-px text-[9.5px]">
                Probe
              </Badge>
            )}
          </div>

          {subtitleParts.length > 0 && (
            <div className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground">
              {subtitleParts.join(" · ")}
            </div>
          )}
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-1" onClick={(event) => event.stopPropagation()}>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          onClick={() => onRemoveVendorModel(index)}
          title="Remove model"
          aria-label="Remove model"
          className="rounded-full text-muted-foreground opacity-0 scale-95 transition-[opacity,transform,background-color,color] duration-[var(--motion-fast)] ease-[var(--ease-standard)] hover:bg-destructive-soft hover:text-destructive group-hover:scale-100 group-hover:opacity-100 focus-visible:scale-100 focus-visible:opacity-100"
        >
          <Trash2 size={12.5} />
        </Button>
        <ChevronRight
          size={14}
          aria-hidden="true"
          className={cn(
            "transition-transform duration-[var(--motion-fast)] ease-[var(--ease-standard)]",
            selected ? "translate-x-0.5 text-accent-ink" : "text-muted-foreground/45 group-hover:text-foreground",
          )}
        />
      </div>
    </div>
  );
}

/** 单层右侧模型详情面板：由 ModelDetailDrawer 承载，专注配置选中模型的 ID、定价与能力 */
export function SelectedModelDetailPane({
  vendorName,
  priorityIndex = null,
  model,
  index,
  modelOptions,
  circuitState,
  isDirty = false,
  isNew = false,
  busy = "",
  staggerBaseMs = 0,
  onClose,
  onSaveVendor,
  onUpdateVendorModel,
  onSetModelEnabled,
  onRemoveVendorModel,
  onLoadVendorModelsOnSelect,
}: {
  vendorName?: string;
  priorityIndex?: number | null;
  model: VendorModelDraft;
  index: number;
  modelOptions: string[];
  circuitState?: string;
  isDirty?: boolean;
  isNew?: boolean;
  busy?: string;
  staggerBaseMs?: number;
  onClose: () => void;
  onSaveVendor?: () => Promise<void>;
  onUpdateVendorModel: (modelIndex: number, field: string, value: unknown) => void;
  onSetModelEnabled: (modelIndex: number, enabled: boolean) => void;
  onRemoveVendorModel: (modelIndex: number) => void;
  onLoadVendorModelsOnSelect: () => void;
}) {
  const customPricing = model.pricingMode === "custom";
  const catalogKey = isPricingCatalogKey(model.pricingMode) ? model.pricingMode : "openai";
  const pricingView = getCatalogPriceView(catalogKey, model.id);
  const [manualInputMode, setManualInputMode] = React.useState(false);
  const [copied, setCopied] = React.useState(false);
  const copiedTimeoutRef = React.useRef<number | undefined>(undefined);
  const mountedRef = React.useRef(false);

  React.useEffect(() => {
    setManualInputMode(false);
  }, [index]);

  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      window.clearTimeout(copiedTimeoutRef.current);
    };
  }, []);

  function commitModelIdChange(rawId: string) {
    const modelId = rawId.trim();
    const oldId = String(model.id || "").trim();
    if (modelId === oldId) {
      return;
    }
    onUpdateVendorModel(index, "id", modelId);
    if (!modelId) {
      return;
    }
    const switchTo = suggestCatalogSwitch(model.pricingMode, modelId);
    if (switchTo) {
      onUpdateVendorModel(index, "pricingMode", switchTo);
    }
    const next = applyModelSwitch(model, modelId, getModelInfo(modelId));
    if (next.pricingMode) {
      onUpdateVendorModel(index, "pricingMode", next.pricingMode);
    }
    if (next.pricingCurrency !== undefined) {
      onUpdateVendorModel(index, "pricingCurrency", next.pricingCurrency);
    }
    if (next.vscodeModelCache) {
      onUpdateVendorModel(index, "vscodeModelCache", next.vscodeModelCache);
    }
    onUpdateVendorModel(index, "vscode", next.vscode);
    onUpdateVendorModel(index, "inputPerMillion", next.inputPerMillion ?? "");
    onUpdateVendorModel(index, "cachedInputPerMillion", next.cachedInputPerMillion ?? "");
    onUpdateVendorModel(index, "outputPerMillion", next.outputPerMillion ?? "");
  }

  async function copyModelId() {
    if (!model.id) {
      return;
    }
    try {
      await getDesktopApi().writeClipboard(model.id);
    } catch {
      await navigator.clipboard.writeText(model.id);
    }
    if (!mountedRef.current) {
      return;
    }
    setCopied(true);
    window.clearTimeout(copiedTimeoutRef.current);
    copiedTimeoutRef.current = window.setTimeout(() => setCopied(false), 1500);
  }

  const isTimeWindow = !customPricing && Boolean(pricingView?.offPeakPricing && pricingView?.peakHours);
  const isTiered = !customPricing && Boolean(pricingView?.tiers?.length);
  const hasSpecialPricing = isTimeWindow || isTiered;
  const isPeakNow = isTimeWindow && pricingView?.peakHours ? isPeakHour(new Date(), pricingView.peakHours) : true;

  const specialPricingKey = hasSpecialPricing && pricingView ? `${catalogKey}:${model.id}` : null;
  const [specialTier, setSpecialTier] = React.useState<string | null>(null);
  React.useEffect(() => {
    setSpecialTier(null);
  }, [specialPricingKey]);
  const defaultTierKey = isTimeWindow
    ? isPeakNow
      ? "peak"
      : "off-peak"
    : isTiered && pricingView?.tiers
      ? String(Math.max(0, pricingView.tiers.findIndex((tier) => tier.isBase)))
      : "0";
  const activeTierKey = specialTier ?? defaultTierKey;

  const displayPricing =
    customPricing || !pricingView
      ? null
      : isTimeWindow
        ? activeTierKey === "off-peak" && pricingView.offPeakPricing
          ? pricingView.offPeakPricing
          : pricingView.pricing
        : isTiered
          ? (() => {
              const tier = pricingView.tiers?.[Number(activeTierKey)];
              return tier
                ? {
                    currency: pricingView.pricing.currency,
                    inputPerMillion: tier.inputPerMillion,
                    cachedInputPerMillion: tier.cachedInputPerMillion ?? null,
                    outputPerMillion: tier.outputPerMillion,
                  }
                : pricingView.pricing;
            })()
          : pricingView.pricing;

  const tierBadge = isTimeWindow
    ? activeTierKey === "off-peak"
      ? "Off-Peak"
      : "Peak"
    : isTiered && pricingView?.tiers
      ? cleanTierCondition(pricingView.tiers[Number(activeTierKey)]?.condition || "")
      : null;

  const isModelEnabled = model.enabled !== false;

  return (
    <div className="flex h-full min-h-0 flex-col bg-card">
      {/* 模型详情列顶栏 */}
      <div className="flex h-[52px] shrink-0 items-center justify-between gap-2 border-b border-border/70 bg-card/90 px-4">
        <div className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden">
          <span className="shrink-0 rounded-full bg-surface-recessed px-2 py-0.5 font-mono text-[10.5px] font-semibold text-muted-foreground">
            Model #{index + 1}
          </span>
          <h3
            className="min-w-0 truncate font-mono text-[14px] font-semibold text-foreground"
            title={model.id || "New model"}
          >
            {model.id || "New model"}
          </h3>
          {circuitState === "open" && (
            <Badge variant="destructive" title="Circuit open" className="shrink-0 px-1.5 py-px text-[9.5px]">
              Open
            </Badge>
          )}
          {circuitState === "half-open" && (
            <Badge variant="warning" title="Recovering" className="shrink-0 px-1.5 py-px text-[9.5px]">
              Probe
            </Badge>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <Switch
            checked={isModelEnabled}
            onCheckedChange={(checked) => onSetModelEnabled(index, checked)}
            disabled={isNew || busy === "save"}
            aria-label={isModelEnabled ? "Disable model in detail" : "Enable model in detail"}
            title={
              isNew
                ? "Save this provider first"
                : isModelEnabled
                  ? "Disable model"
                  : "Enable model"
            }
            className="mr-0.5 scale-90"
          />
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            onClick={() => void copyModelId()}
            disabled={!model.id}
            title="Copy model id"
            aria-label="Copy model id"
          >
            {copied ? <Check size={13} className="text-success animate-in zoom-in-75 fade-in-0 duration-[var(--motion-fast)]" /> : <Copy size={13} />}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            onClick={() => onRemoveVendorModel(index)}
            title="Remove model"
            aria-label="Remove model from detail"
            className="hover:bg-destructive-soft hover:text-destructive"
          >
            <Trash2 size={13} />
          </Button>
          {onSaveVendor && (
            <Button
              type="button"
              size="xs"
              onClick={() => void onSaveVendor()}
              disabled={busy === "save"}
              variant={isDirty || isNew ? "default" : "secondary"}
              title="Save provider and models (Ctrl+S)"
              className="rounded-full px-3"
            >
              {busy === "save" ? <Loader2 className="animate-spin" size={12} /> : <Save size={12} />}
              <span>Save</span>
            </Button>
          )}
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            onClick={onClose}
            title="Close model details (Esc)"
            aria-label="Close model details"
            className="rounded-full text-muted-foreground hover:text-foreground"
          >
            <X size={15} />
          </Button>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
        <div
          key={index}
          style={{ "--stagger-base": `${staggerBaseMs}ms` } as React.CSSProperties}
          className="flex flex-col gap-5"
        >
        {/* 模型标识与思维链兼容 */}
        <section style={{ "--i": 0 } as React.CSSProperties} className="stagger-item flex flex-col gap-3">
          <div className="flex flex-col gap-1.5">
            <span className="text-xs font-semibold text-muted-foreground">Model ID</span>
            <div className="flex items-center gap-1.5">
              {manualInputMode ? (
                <Input
                  value={model.id || ""}
                  placeholder="Enter model id (e.g. gpt-5-mini)"
                  aria-label="Model id"
                  className="h-8 min-w-0 flex-1 font-mono text-xs"
                  onChange={(event) => onUpdateVendorModel(index, "id", event.target.value)}
                  onBlur={(event) => commitModelIdChange(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      commitModelIdChange((event.target as HTMLInputElement).value);
                    }
                  }}
                />
              ) : (
                <Select
                  key={index}
                  value={String(model.id || "").trim()}
                  onValueChange={commitModelIdChange}
                  onOpenChange={(open) => {
                    if (open) {
                      onLoadVendorModelsOnSelect();
                    }
                  }}
                >
                  <SelectTrigger size="sm" className="h-8 min-w-0 flex-1 bg-card font-mono text-xs" aria-label="Model id">
                    <SelectValue placeholder="Select model" />
                  </SelectTrigger>
                  <SelectContent>
                    {modelOptions.length === 0 ? (
                      <div className="px-2.5 py-1.5 text-center text-xs text-muted-foreground">
                        No models available
                      </div>
                    ) : (
                      modelOptions.map((modelId) => (
                        <SelectItem key={modelId} value={modelId} className="font-mono text-xs">
                          {modelId}
                        </SelectItem>
                      ))
                    )}
                  </SelectContent>
                </Select>
              )}

              <Button
                type="button"
                variant="outline"
                size="icon-sm"
                onClick={() => setManualInputMode((v) => !v)}
                title={manualInputMode ? "Pick from model list" : "Type custom model id"}
                aria-label={manualInputMode ? "Pick from model list" : "Type custom model id"}
              >
                {manualInputMode ? <ListFilter size={13} /> : <PencilLine size={13} />}
              </Button>
            </div>
          </div>

          <div className="flex items-center justify-between gap-3 r-child border border-border/70 bg-card/75 px-3.5 py-2.5">
            <div className="min-w-0">
              <div className="text-xs font-medium text-foreground">vLLM Thinking field mapping</div>
              <div className="text-[11px] text-muted-foreground">
                Map reasoning / thinking fields between OpenAI and vLLM
              </div>
            </div>
            <VllmThinkingPill
              checked={model.enableThinking === true}
              disabled={!isModelEnabled}
              onToggle={() => onUpdateVendorModel(index, "enableThinking", model.enableThinking !== true)}
            />
          </div>
        </section>

        {/* 计价规则 */}
        <section style={{ "--i": 1 } as React.CSSProperties} className="stagger-item flex flex-col gap-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="shrink-0 text-[11px] font-semibold text-muted-foreground">Pricing</span>
            <div className="h-px min-w-3 flex-1 bg-border/60" />
            {hasSpecialPricing && pricingView && (
              <SpecialPricingPopover
                isTimeWindow={isTimeWindow}
                isTiered={isTiered}
                isPeakNow={isPeakNow}
                activeTierKey={activeTierKey}
                onSelectTier={setSpecialTier}
                pricingView={pricingView}
                currency={normalizeCurrency(customPricing ? model.pricingCurrency : displayPricing?.currency)}
                tierBadge={tierBadge}
              />
            )}
          </div>

          <div className={cn("grid min-w-0 items-end gap-2.5", customPricing ? "grid-cols-2" : "grid-cols-1")}>
            <div className="flex min-w-0 flex-col gap-1.5">
              <div className="flex h-4 items-center">
                <span className="text-xs font-semibold text-muted-foreground">Price source</span>
              </div>
              <Select
                value={model.pricingMode || "openai"}
                onValueChange={(value) => onUpdateVendorModel(index, "pricingMode", value)}
              >
                <SelectTrigger size="sm" className="w-full" aria-label="Price source">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {PRICING_CATALOG_KEYS.map((key) => (
                    <SelectItem key={key} value={key}>
                      {PRICING_CATALOG_LABELS[key]}
                    </SelectItem>
                  ))}
                  <SelectItem value="custom">Custom</SelectItem>
                </SelectContent>
              </Select>
            </div>

            {customPricing && (
              <div className="flex min-w-0 flex-col gap-1.5">
                <div className="flex h-4 items-center">
                  <span className="text-xs font-semibold text-muted-foreground">Currency</span>
                </div>
                <Select
                  value={normalizeCurrency(model.pricingCurrency)}
                  onValueChange={(value) => onUpdateVendorModel(index, "pricingCurrency", value)}
                >
                  <SelectTrigger size="sm" className="w-full font-mono text-xs" aria-label="Pricing currency">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {currencyOptions.map((curr) => (
                      <SelectItem key={curr} value={curr} className="font-mono text-xs">
                        {curr}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}
          </div>

          <div className="grid min-w-0 grid-cols-3 items-end gap-2.5">
            <PriceInput
              label={`Input / 1M (${normalizeCurrency(customPricing ? model.pricingCurrency : displayPricing?.currency)})`}
              value={String(customPricing ? model.inputPerMillion : displayPricing?.inputPerMillion ?? "")}
              onChange={(value) => onUpdateVendorModel(index, "inputPerMillion", value)}
              numeric
              readOnly={!customPricing}
              unavailable={!customPricing && !displayPricing}
            />
            <PriceInput
              label="Cached / 1M"
              value={String(
                customPricing
                  ? model.cachedInputPerMillion
                  : displayPricing?.cachedInputPerMillion ?? displayPricing?.inputPerMillion ?? "",
              )}
              onChange={(value) => onUpdateVendorModel(index, "cachedInputPerMillion", value)}
              numeric
              optional
              readOnly={!customPricing}
              unavailable={!customPricing && !displayPricing}
            />
            <PriceInput
              label="Output / 1M"
              value={String(customPricing ? model.outputPerMillion : displayPricing?.outputPerMillion ?? "")}
              onChange={(value) => onUpdateVendorModel(index, "outputPerMillion", value)}
              numeric
              readOnly={!customPricing}
              unavailable={!customPricing && !displayPricing}
            />
          </div>

          {customPricing && !isValidCustomPricing(model) && (
            <small className="text-[11px] leading-snug text-destructive">
              Enter valid non-negative prices for {model.id || "this model"}.
            </small>
          )}
        </section>

        {/* 元信息与客户端能力 */}
        <div style={{ "--i": 2 } as React.CSSProperties} className="stagger-item">
          <VsCodeModelFields model={model} onUpdateVendorModel={onUpdateVendorModel} modelIndex={index} />
        </div>
        </div>
      </div>
    </div>
  );
}

function normalizeCurrency(value: string | undefined) {
  const normalized = String(value || "USD").trim().toUpperCase();
  return normalized === "CNY" ? "CNY" : "USD";
}

function SpecialPricingPopover({
  isTimeWindow,
  isTiered,
  isPeakNow,
  activeTierKey,
  onSelectTier,
  pricingView,
  currency,
  tierBadge,
}: {
  isTimeWindow: boolean;
  isTiered: boolean;
  isPeakNow: boolean;
  activeTierKey: string;
  onSelectTier: (tierKey: string) => void;
  pricingView: ReturnType<typeof getCatalogPriceView>;
  currency: string;
  tierBadge: string | null;
}) {
  if (isTimeWindow) {
    const isPeakSelected = activeTierKey !== "off-peak";
    return (
      <Popover>
        <PopoverTrigger asChild>
          <button
            type="button"
            className={cn(
              "inline-flex min-w-0 cursor-pointer items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium transition-[background-color,border-color,color,opacity,transform] duration-[var(--motion-fast)] ease-[var(--ease-standard)] active:scale-[0.96] active:duration-[var(--motion-instant)] outline-none",
              isPeakSelected
                ? "border-warning/35 bg-warning-soft text-warning hover:opacity-90"
                : "border-success/35 bg-success-soft text-success hover:opacity-90",
            )}
            onClick={(e) => e.stopPropagation()}
            title="View time-of-use rate details"
          >
            <Clock size={10} className="shrink-0" />
            <span className="truncate">{tierBadge || (isPeakSelected ? "Peak" : "Off-Peak")}</span>
            <ChevronDown size={10} className="shrink-0 opacity-70" />
          </button>
        </PopoverTrigger>
        <PopoverContent align="end" className="w-80 space-y-2.5 p-3 text-xs" onClick={(e) => e.stopPropagation()}>
          <div className="flex items-center justify-between border-b border-border/60 pb-2">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
              <Clock size={13} className="text-warning" />
              <span>Time-of-Use Rates</span>
            </div>
            <span
              className={cn(
                "rounded-xs border px-1.5 py-0.5 text-[10px] font-medium",
                isPeakNow
                  ? "border-warning/30 bg-warning-soft text-warning"
                  : "border-success/30 bg-success-soft text-success",
              )}
            >
              {isPeakNow ? "Peak Active" : "Off-Peak Active"}
            </span>
          </div>

          <div className="space-y-1.5">
            {pricingView?.offPeakPricing && (
              <button
                type="button"
                onClick={() => onSelectTier("off-peak")}
                className={cn(
                  "w-full cursor-pointer r-child border p-2 text-left transition-[background-color,border-color,color,transform] duration-[var(--motion-fast)] ease-[var(--ease-standard)] active:scale-[0.985] active:duration-[var(--motion-instant)]",
                  activeTierKey === "off-peak"
                    ? "border-success/40 bg-success-soft text-foreground"
                    : "border-border/60 bg-surface-recessed text-muted-foreground hover:bg-muted/60",
                )}
              >
                <div className="flex items-center justify-between text-xs font-medium">
                  <span className="flex items-center gap-1.5 text-foreground">
                    <span className={cn("h-1.5 w-1.5 rounded-full", !isPeakNow ? "bg-success" : "bg-muted-foreground/40")} />
                    Off-Peak Discount
                  </span>
                  <span className="font-mono text-[10px] text-success">{!isPeakNow ? "● Current" : "Discount"}</span>
                </div>
                <div className="mt-1 flex items-center justify-between font-mono text-[11px] tabular-nums">
                  <span>In: {pricingView.offPeakPricing.inputPerMillion}</span>
                  <span>Cache: {pricingView.offPeakPricing.cachedInputPerMillion ?? "-"}</span>
                  <span>Out: {pricingView.offPeakPricing.outputPerMillion}</span>
                  <span className="font-sans text-[10px] text-muted-foreground">/ 1M {currency}</span>
                </div>
              </button>
            )}

            {pricingView?.pricing && (
              <button
                type="button"
                onClick={() => onSelectTier("peak")}
                className={cn(
                  "w-full cursor-pointer r-child border p-2 text-left transition-[background-color,border-color,color,transform] duration-[var(--motion-fast)] ease-[var(--ease-standard)] active:scale-[0.985] active:duration-[var(--motion-instant)]",
                  activeTierKey === "peak"
                    ? "border-warning/40 bg-warning-soft text-foreground"
                    : "border-border/60 bg-surface-recessed text-muted-foreground hover:bg-muted/60",
                )}
              >
                <div className="flex items-center justify-between text-xs font-medium">
                  <span className="flex items-center gap-1.5 text-foreground">
                    <span className={cn("h-1.5 w-1.5 rounded-full", isPeakNow ? "bg-warning" : "bg-muted-foreground/40")} />
                    Daytime Peak (Base)
                  </span>
                  <span className="font-mono text-[10px] text-muted-foreground">{formatPeakHours(pricingView.peakHours)}</span>
                </div>
                <div className="mt-1 flex items-center justify-between font-mono text-[11px] tabular-nums">
                  <span>In: {pricingView.pricing.inputPerMillion}</span>
                  <span>Cache: {pricingView.pricing.cachedInputPerMillion ?? "-"}</span>
                  <span>Out: {pricingView.pricing.outputPerMillion}</span>
                  <span className="font-sans text-[10px] text-muted-foreground">/ 1M {currency}</span>
                </div>
              </button>
            )}
          </div>

          <p className="text-[10.5px] leading-relaxed text-muted-foreground">
            Click a rate tier to preview values. Heimdall bills incoming requests automatically by arrival time.
          </p>
        </PopoverContent>
      </Popover>
    );
  }

  if (isTiered && pricingView?.tiers?.length) {
    return (
      <Popover>
        <PopoverTrigger asChild>
          <button
            type="button"
            className="inline-flex min-w-0 cursor-pointer items-center gap-1 rounded-full border border-primary/30 bg-primary/10 px-2 py-0.5 text-[10px] font-medium text-primary transition-[background-color,transform] duration-[var(--motion-fast)] ease-[var(--ease-standard)] outline-none hover:bg-primary/18 active:scale-[0.96] active:duration-[var(--motion-instant)]"
            onClick={(e) => e.stopPropagation()}
            title="View tiered pricing rules"
          >
            <Layers size={10} className="shrink-0" />
            <span className="truncate">Tiered · {tierBadge}</span>
            <ChevronDown size={10} className="shrink-0 opacity-70" />
          </button>
        </PopoverTrigger>
        <PopoverContent align="end" className="w-80 space-y-2.5 p-3 text-xs" onClick={(e) => e.stopPropagation()}>
          <div className="flex items-center justify-between border-b border-border/60 pb-2">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
              <Layers size={13} className="text-primary" />
              <span>Tiered Pricing Rules</span>
            </div>
            <span className="rounded-xs border border-primary/25 bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary">
              {pricingView.tiers.length} Tiers
            </span>
          </div>

          <div className="space-y-1.5">
            {pricingView.tiers.map((tier, idx) => {
              const isCurrentActive = activeTierKey === String(idx);
              const cond = cleanTierCondition(tier.condition);
              return (
                <button
                  key={idx}
                  type="button"
                  onClick={() => onSelectTier(String(idx))}
                  className={cn(
                    "w-full cursor-pointer r-child border p-2 text-left transition-[background-color,border-color,color,transform] duration-[var(--motion-fast)] ease-[var(--ease-standard)] active:scale-[0.985] active:duration-[var(--motion-instant)]",
                    isCurrentActive
                      ? "border-primary/35 bg-primary/10 text-foreground"
                      : "border-border/60 bg-surface-recessed text-muted-foreground hover:bg-muted/60",
                  )}
                >
                  <div className="flex items-center justify-between text-xs font-medium">
                    <span className="flex items-center gap-1.5 text-foreground">
                      <span className={cn("h-1.5 w-1.5 rounded-full", isCurrentActive ? "bg-primary" : "bg-muted-foreground/40")} />
                      {cond}
                    </span>
                    {tier.isBase && <span className="text-[10px] font-medium text-primary">Default Base</span>}
                  </div>
                  <div className="mt-1 flex items-center justify-between font-mono text-[11px] tabular-nums">
                    <span>In: {tier.inputPerMillion}</span>
                    <span>Cache: {tier.cachedInputPerMillion ?? "-"}</span>
                    <span>Out: {tier.outputPerMillion}</span>
                    <span className="font-sans text-[10px] text-muted-foreground">/ 1M {currency}</span>
                  </div>
                </button>
              );
            })}
          </div>

          <p className="text-[10.5px] leading-relaxed text-muted-foreground">
            Tiers are for reference. Heimdall estimates cost using the base tier. Click any tier to preview values.
          </p>
        </PopoverContent>
      </Popover>
    );
  }

  return null;
}

function PriceInput({
  label,
  value,
  onChange,
  numeric = false,
  optional = false,
  readOnly = false,
  unavailable = false,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  numeric?: boolean;
  optional?: boolean;
  readOnly?: boolean;
  unavailable?: boolean;
}) {
  return (
    <label className="flex min-w-0 flex-col gap-1.5">
      <span className="text-xs font-semibold leading-tight text-muted-foreground">{label}</span>
      <Input
        value={value}
        inputMode={numeric ? "decimal" : "text"}
        placeholder={unavailable ? "N/A" : optional ? "Same as input" : ""}
        readOnly={readOnly}
        onChange={(event) => onChange(event.target.value)}
        aria-label={label}
        className={cn("h-7.5 font-mono text-xs tabular-nums", unavailable && "border-dashed opacity-55")}
      />
    </label>
  );
}

function VsCodeModelFields({
  model,
  onUpdateVendorModel,
  modelIndex,
}: {
  model: VendorModelDraft;
  onUpdateVendorModel: (modelIndex: number, field: string, value: unknown) => void;
  modelIndex: number;
}) {
  const vscode = model.vscode;

  function updateVsCode(patch: Partial<VendorModelVsCodeDraft>) {
    const next: VendorModelVsCodeDraft = { ...vscode, ...patch };
    for (const key of Object.keys(next) as Array<keyof VendorModelVsCodeDraft>) {
      const value = next[key];
      if (value === undefined || value === "" || (Array.isArray(value) && !value.length)) {
        delete next[key];
      }
    }
    onUpdateVendorModel(modelIndex, "vscode", Object.keys(next).length ? next : undefined);
  }

  function toggleReasoningEffort(level: ReasoningEffortLevel) {
    const current = vscode?.supportsReasoningEffort || [];
    const next = current.includes(level) ? current.filter((item) => item !== level) : [...current, level];
    updateVsCode({ supportsReasoningEffort: next });
  }

  return (
    <div className="flex flex-col gap-2.5">
      <div className="flex items-center gap-2.5 pt-0.5">
        <span className="shrink-0 text-[11px] font-semibold text-muted-foreground">Metadata</span>
        <div className="h-px flex-1 bg-border/60" />
      </div>
      <div className="grid grid-cols-3 gap-2.5">
        <label className="flex min-w-0 flex-col gap-1">
          <span className="text-xs font-semibold text-muted-foreground">Display name</span>
          <Input
            value={vscode?.name || ""}
            placeholder={model.id || "Model id"}
            className="h-7.5 text-xs"
            onChange={(event) => updateVsCode({ name: event.target.value })}
          />
        </label>
        <label className="flex min-w-0 flex-col gap-1">
          <span className="text-xs font-semibold text-muted-foreground">Context window</span>
          <div className="relative">
            <Input
              value={formatTokenInput(vscode?.contextWindow)}
              inputMode="numeric"
              placeholder="e.g. 128000"
              className="h-7.5 pr-12 font-mono text-xs tabular-nums"
              onChange={(event) => updateVsCode({ contextWindow: event.target.value.replace(/\D/g, "") })}
            />
            <span className="pointer-events-none absolute inset-y-0 right-2.5 flex items-center text-[10.5px] text-muted-foreground">
              tokens
            </span>
          </div>
        </label>
        <label className="flex min-w-0 flex-col gap-1">
          <span className="text-xs font-semibold text-muted-foreground">Max output tokens</span>
          <div className="relative">
            <Input
              value={formatTokenInput(vscode?.maxOutputTokens)}
              inputMode="numeric"
              placeholder="e.g. 16384"
              className="h-7.5 pr-12 font-mono text-xs tabular-nums"
              onChange={(event) => updateVsCode({ maxOutputTokens: event.target.value.replace(/\D/g, "") })}
            />
            <span className="pointer-events-none absolute inset-y-0 right-2.5 flex items-center text-[10.5px] text-muted-foreground">
              tokens
            </span>
          </div>
        </label>
      </div>
      <div className="flex flex-wrap items-start gap-x-8 gap-y-2.5">
        <div className="flex min-w-0 flex-col gap-1.5">
          <span className="text-xs font-semibold text-muted-foreground">Capabilities</span>
          <div className="flex flex-wrap gap-1.5">
            <CapabilityPill
              label="Tool calling"
              active={vscode?.toolCalling === true}
              onClick={() => updateVsCode({ toolCalling: vscode?.toolCalling !== true })}
            />
            <CapabilityPill label="Vision" active={vscode?.vision === true} onClick={() => updateVsCode({ vision: vscode?.vision !== true })} />
            <CapabilityPill
              label="Thinking"
              active={vscode?.thinking === true}
              onClick={() => updateVsCode({ thinking: vscode?.thinking !== true })}
            />
          </div>
        </div>
        <div
          className={cn(
            "flex min-w-0 flex-col gap-1.5 transition-[opacity,transform] duration-[var(--motion-base)] ease-[var(--ease-standard)]",
            vscode?.thinking === true ? "translate-x-0 opacity-100" : "pointer-events-none -translate-x-2 opacity-0",
          )}
          aria-hidden={vscode?.thinking !== true}
        >
          <span className="text-xs font-semibold text-muted-foreground">Reasoning effort</span>
          <div className="flex flex-wrap gap-1">
            {REASONING_EFFORT_LEVELS.map((level) => {
              const active = vscode?.supportsReasoningEffort?.includes(level);
              return (
                <button
                  key={level}
                  type="button"
                  onClick={() => toggleReasoningEffort(level)}
                  className={cn(
                    "h-6 cursor-pointer rounded-full border px-2.5 font-mono text-[11px] transition-[background-color,border-color,color,transform] duration-[var(--motion-fast)] ease-[var(--ease-standard)] active:scale-[0.94] active:duration-[var(--motion-instant)]",
                    active
                      ? "border-primary/40 bg-primary/14 font-semibold text-primary"
                      : "border-border bg-surface-recessed font-medium text-muted-foreground hover:border-foreground/20 hover:text-foreground",
                  )}
                >
                  {level}
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}

function formatTokenInput(raw: string | undefined) {
  const digits = String(raw || "").replace(/\D/g, "");
  if (!digits) {
    return "";
  }
  return formatTokenCount(Number(digits));
}

function vscodeSummaryContext(model: VendorModelDraft): string | null {
  const raw = String(model.vscode?.contextWindow || "").replace(/\D/g, "");
  return raw ? `${formatCompactTokenCount(Number(raw))} ctx` : null;
}

function vscodeSummaryCapabilities(model: VendorModelDraft): string[] {
  const vscode = model.vscode;
  const items: string[] = [];
  if (vscode?.toolCalling === true) {
    items.push("Tools");
  }
  if (vscode?.vision === true) {
    items.push("Vision");
  }
  if (vscode?.thinking === true) {
    items.push("Thinking");
  }
  return items;
}

function CapabilityPill({ label, active, onClick }: { label: string; active: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "h-6.5 cursor-pointer rounded-full border px-2.5 text-[11px] font-medium transition-[background-color,border-color,color,transform] duration-[var(--motion-fast)] ease-[var(--ease-standard)] active:scale-[0.94] active:duration-[var(--motion-instant)]",
        active
          ? "border-primary/45 bg-primary/14 text-primary"
          : "border-border bg-surface-recessed text-muted-foreground hover:border-foreground/20 hover:text-foreground",
      )}
    >
      {label}
    </button>
  );
}

export function AddVendorModelsDialog({
  open,
  models,
  onConfirm,
  onCancel,
}: {
  open: boolean;
  models: string[];
  onConfirm: (modelIds: string[]) => void;
  onCancel: () => void;
}) {
  const [checked, setChecked] = React.useState<Set<string>>(() => new Set(models));
  const [query, setQuery] = React.useState("");

  React.useEffect(() => {
    if (open) {
      setChecked(new Set(models));
      setQuery("");
    }
  }, [open, models]);

  const visibleModels = React.useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? models.filter((m) => m.toLowerCase().includes(q)) : models;
  }, [models, query]);

  const allChecked = visibleModels.length > 0 && visibleModels.every((modelId) => checked.has(modelId));
  const someChecked = visibleModels.some((modelId) => checked.has(modelId));
  const headerChecked: boolean | "indeterminate" = allChecked ? true : someChecked ? "indeterminate" : false;

  function toggleModel(modelId: string, value: boolean) {
    setChecked((current) => {
      const next = new Set(current);
      if (value) {
        next.add(modelId);
      } else {
        next.delete(modelId);
      }
      return next;
    });
  }

  function toggleAll(value: boolean) {
    setChecked((current) => {
      const next = new Set(current);
      for (const id of visibleModels) {
        if (value) {
          next.add(id);
        } else {
          next.delete(id);
        }
      }
      return next;
    });
  }

  return (
    <Dialog open={open} onOpenChange={(value) => { if (!value) onCancel(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Add models</DialogTitle>
          <DialogDescription>{models.length} models available from this vendor. Select the models to add.</DialogDescription>
        </DialogHeader>
        {models.length > 6 && (
          <div className="relative">
            <Search size={13} className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search models..."
              className="h-8 pl-8 font-mono text-xs"
            />
          </div>
        )}
        <div className="max-h-72 overflow-y-auto r-child border border-border/80">
          <div className="sticky top-0 z-10 flex items-center gap-2 border-b border-border/70 bg-surface-recessed px-3 py-2">
            <Checkbox
              checked={headerChecked}
              onCheckedChange={(value) => toggleAll(value === true)}
              aria-label="Select all models"
            />
            <span className="text-xs font-medium text-muted-foreground">
              {query ? `Matching models (${visibleModels.length})` : "All models"}
            </span>
          </div>
          <div className="flex flex-col">
            {visibleModels.map((modelId) => (
              <label key={modelId} className="flex cursor-pointer items-center gap-2 px-3 py-1.5 transition-colors duration-[var(--motion-fast)] ease-[var(--ease-standard)] hover:bg-muted/50">
                <Checkbox
                  checked={checked.has(modelId)}
                  onCheckedChange={(value) => toggleModel(modelId, value === true)}
                  aria-label={`Add ${modelId}`}
                />
                <span className="font-mono text-xs">{modelId}</span>
              </label>
            ))}
          </div>
        </div>
        <DialogFooter>
          <span className="mr-auto text-xs text-muted-foreground">
            {checked.size} of {models.length} selected
          </span>
          <Button variant="outline" onClick={onCancel}>
            Cancel
          </Button>
          <Button disabled={checked.size === 0} onClick={() => onConfirm(models.filter((modelId) => checked.has(modelId)))}>
            Add {checked.size > 0 ? `(${checked.size})` : ""}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
