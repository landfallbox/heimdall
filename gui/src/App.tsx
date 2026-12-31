import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { motion, MotionConfig } from "motion/react";
import { arrayMove } from "@dnd-kit/sortable";
import { XCircle } from "lucide-react";
import { toast } from "sonner";

import {
  buildBulkVendorModels,
  canLoadVendorModels,
  cloneVendor,
  endpointsFromDraft,
  findVendorHealth,
  formatUserErrorMessage,
  getModelEnableIssues,
  getVendorEnableIssues,
  getVendorModelsErrorField,
  getVendorModelsLoadMessage,
  getVendorModelsSourceKey,
  getVendorSaveIssues,
  getVsCodeSyncIssues,
  validateRouter,
} from "./app-model.ts";
import {
  defaultDraft,
  toConfig,
  toDraft,
  type CloseBehavior,
  type ConfigInput,
  type Draft,
  type ThemeMode,
  type UiScaleMode,
  type VendorDraft,
  getVendorModels,
} from "./config-draft.ts";
import { buildDraftFromPreset, type VendorPreset } from "./data/vendor-presets.ts";
import { applyTheme, setKnownOsDark } from "./theme.ts";
import { applyUiScale, getEffectiveUiScalePercent, setKnownUiScaleFromMain } from "./ui-scale.ts";
import { stepUiScale } from "../../src/shared/ui-scale.ts";
import { useLogsController, useModelInfoCache, useNotificationsController, usePricingCache, useUpdateController, useUsageController } from "./app-controllers.ts";
import { getDesktopApi, type DataDirState, type SaveConfigResult } from "./desktop-api.ts";
import type { HealthState, InboxStateSnapshot, UsageRange } from "./types.ts";
import {
  SchemeBTopChrome,
  type PageId,
} from "./components/winui-shell.tsx";
import { getVendorModelOptions } from "./app-model.ts";
import type { SaveButtonAction } from "./components/save-split-button.tsx";
import { VendorPresetDialog } from "./components/upstream-drawer.tsx";
import { RemoteNotificationDialog } from "./components/remote-notification-dialog.tsx";
import { Button } from "./components/ui/button.tsx";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "./components/ui/dialog.tsx";
import { Toaster } from "./components/ui/sonner.tsx";
import { TooltipProvider } from "./components/ui/tooltip.tsx";
import { AppSettingsPage } from "./pages/application-page.tsx";
import { FlowPage } from "./pages/flow-page.tsx";
import { UpstreamsPage } from "./pages/upstreams-page.tsx";
import { AddVendorModelsDialog } from "./pages/vendor-editor-page.tsx";
import { UsagePage } from "./pages/usage-page.tsx";
import { LogsPage } from "./pages/logs-page.tsx";
import { InboxPage } from "./pages/inbox-page.tsx";

const defaultAppName = "Heimdall";

type Page = PageId;

type DirtyToggleTarget = { kind: "vendor" } | { kind: "model"; modelIndex: number };

type VendorSaveTarget =
  | { kind: "vendor"; enabled: boolean }
  | { kind: "model"; modelIndex: number; enabled: boolean };

type ModalState =
  | { type: "delete"; index: number; name: string }
  | { type: "deleteVendorModel"; index: number; name: string }
  | { type: "addVendorModels"; models: string[] }
  | { type: "revertVendor" }
  | { type: "discardVendor" }
  | { type: "enableThinking"; modelIndex: number }
  | { type: "dirtyToggle"; target: DirtyToggleTarget; enabled: boolean }
  | { type: "validation"; title: string; description?: string; issues: string[] }
  | { type: "reloadConfig" }
  | { type: "close" }
  | { type: "changeDataDirMenu" }
  | { type: "changeDataDir"; target: string; isReset?: boolean }
  | null;

const SAVE_ACTION_STORAGE_KEY = "heimdall.vendorSaveAction";

function readSaveButtonAction(): SaveButtonAction {
  if (typeof window === "undefined") {
    return "save";
  }
  try {
    return window.localStorage.getItem(SAVE_ACTION_STORAGE_KEY) === "saveAndEnable" ? "saveAndEnable" : "save";
  } catch {
    return "save";
  }
}

interface StatusView {
  label: string;
  tone: "neutral" | "success" | "warning";
  /** 非运行态的原始错误信息，侧栏状态卡以 Popover 展示 */
  detail?: string;
}

function getStatus(health: HealthState | null): StatusView {
  if (!health) {
    return { label: "Checking", tone: "neutral" };
  }

  if (health.ok) {
    return { label: "Running", tone: "success" };
  }

  if (health.processCount > 0) {
    return { label: "Process found", tone: "warning", detail: health.error || "Router process is running but not responding." };
  }

  // 未运行时连接被拒绝是必然结果，没有信息量，不展示详情
  return { label: "Stopped", tone: "neutral" };
}

function configSaveMessage(result: SaveConfigResult | null | undefined, savedMessage: string) {
  if (result?.reloadError) {
    return `Settings saved, but Router could not reload them: ${result.reloadError}`;
  }
  if (result?.restartRequired) {
    const fields = Array.isArray(result.restartFields) && result.restartFields.length
      ? ` (${result.restartFields.join(", ")})`
      : "";
    return `Settings saved. Restart Router to apply all changes${fields}.`;
  }
  if (result?.applied) {
    return "Settings saved and applied.";
  }
  return savedMessage;
}

function vsCodeSyncToast(result: SaveConfigResult["vsCodeSync"]) {
  if (!result) {
    return "";
  }
  if (!result.ok) {
    return `VS Code sync failed: ${result.error || "unknown error"}`;
  }
  const created = result.createdProvider ? " Created the Heimdall provider." : "";
  const removed =
    result.removedCount > 0
      ? ` Removed ${result.removedCount} stale model${result.removedCount === 1 ? "" : "s"} (visible after reloading VS Code windows).`
      : "";
  return `Synced ${result.modelCount} model${result.modelCount === 1 ? "" : "s"} to VS Code.${created}${removed}`;
}

export default function App() {
  const [page, setPage] = useState<Page>("flow");
  const [presetPickerOpen, setPresetPickerOpen] = useState(false);
  const [draft, setDraft] = useState<Draft>(defaultDraft);
  const [persistedDraft, setPersistedDraft] = useState<Draft>(defaultDraft);
  const [health, setHealth] = useState<HealthState | null>(null);
  const [busy, setBusy] = useState("");
  const [showRouterKey, setShowRouterKey] = useState(false);
  const [modal, setModal] = useState<ModalState>(null);
  const [showVendorKey, setShowVendorKey] = useState(false);
  const [saveButtonAction, setSaveButtonActionState] = useState<SaveButtonAction>(() => readSaveButtonAction());
  const [vendorEditorIndex, setVendorEditorIndex] = useState<number | null>(null);
  const [vendorEditorDraft, setVendorEditorDraft] = useState<VendorDraft | null>(null);
  const [vendorEditorOriginal, setVendorEditorOriginal] = useState<VendorDraft | null>(null);
  const [vendorEditorIsNew, setVendorEditorIsNew] = useState(false);
  const [vendorEditorModelIndex, setVendorEditorModelIndex] = useState<number | null>(null);
  const [availableVendorModels, setAvailableVendorModels] = useState<string[]>([]);
  const [vendorModelsError, setVendorModelsError] = useState<{ field: string; message: string } | null>(null);
  const [restartRequired, setRestartRequired] = useState(false);
  const [appName, setAppName] = useState(defaultAppName);
  const [appVersion, setAppVersion] = useState("");
  const [configRevision, setConfigRevision] = useState("");
  const [configChanged, setConfigChanged] = useState(false);
  const [inboxState, setInboxState] = useState<InboxStateSnapshot | null>(null);
  const [settingsFocusSection, setSettingsFocusSection] = useState<string | null>(null);
  const [dataDirState, setDataDirState] = useState<DataDirState | null>(null);
  const [effectiveUiScalePercent, setEffectiveUiScalePercent] = useState<number>(() => getEffectiveUiScalePercent());
  const syncHashFromUrlRef = useRef<() => void>(() => {});
  const pendingDiscardActionRef = useRef<(() => void) | null>(null);
  const vendorModelsRequestRef = useRef(0);
  const vendorModelsSourceKeyRef = useRef("");
  const persistedDraftRef = useRef<Draft>(defaultDraft);
  const configRevisionRef = useRef("");
  const appSaveQueueRef = useRef<Promise<void>>(Promise.resolve());
  const uiScaleSaveTimerRef = useRef<number | null>(null);
  const uiScaleApplySeqRef = useRef(0);
  const uiScaleStateRef = useRef<{ mode: UiScaleMode; effectivePercent: number }>({
    mode: "auto",
    effectivePercent: getEffectiveUiScalePercent(),
  });

  const notify = useCallback((message: string, kind: "info" | "error" = "info") => {
    if (!message) {
      return;
    }
    const userMessage = kind === "error" ? formatUserErrorMessage(message) : message;
    if (kind === "error") {
      toast.error(userMessage);
    } else {
      // info 类型会渲染前置图标，与错误通知的排版节奏保持一致
      toast.info(userMessage);
    }
  }, []);

  const setSaveButtonAction = useCallback((action: SaveButtonAction) => {
    setSaveButtonActionState(action);
    if (typeof window === "undefined") {
      return;
    }
    try {
      window.localStorage.setItem(SAVE_ACTION_STORAGE_KEY, action);
    } catch {
      // localStorage may be unavailable; the in-memory preference still works.
    }
  }, []);

  function showValidation(title: string, issues: string[], description?: string) {
    setModal({ type: "validation", title, description, issues });
  }

  const run = useCallback(
    async (name: string, action: () => Promise<void>) => {
      setBusy(name);
      try {
        await action();
      } catch (error) {
        console.error(`[App run:${name}] failed:`, error);
        notify(formatUserErrorMessage(error), "error");
      } finally {
        setBusy("");
      }
    },
    [notify],
  );

  const endpoints = useMemo(() => endpointsFromDraft(draft), [draft]);
  const status = useMemo(() => getStatus(health), [health]);
  const routerValidation = useMemo(() => validateRouter(draft.router), [draft.router]);
  const routerActive = health?.ok || Number(health?.processCount || 0) > 0;
  const {
    logs,
    refreshLogs,
    loadOlderLogs,
    filterState: logsFilterState,
    updateFilterState: updateLogsFilterState,
  } = useLogsController({ busy, run, active: page === "inspector" });
  const logVendorOptions = useMemo(() => draft.vendors.map((vendor) => vendor.name).filter((name): name is string => Boolean(name)), [draft.vendors]);
  const logModelOptions = useMemo(() => {
    const models = new Set<string>();
    for (const vendor of draft.vendors) {
      for (const model of getVendorModels(vendor)) {
        if (model.id) {
          models.add(model.id);
        }
      }
    }
    return [...models].sort();
  }, [draft.vendors]);
  const { usage, analyticsUsage, refreshUsage, refreshAnalyticsUsage } = useUsageController();
  const [usageQuery, setUsageQuery] = useState<{ range: UsageRange; vendor: string; model: string }>({
    range: "30d",
    vendor: "",
    model: "",
  });
  useEffect(() => {
    const api = getDesktopApi();
    let mounted = true;
    void api.getInboxState().then((snapshot) => {
      if (mounted) setInboxState(snapshot);
    }).catch(() => null);
    const unsub = api.onInboxChanged?.((snapshot) => {
      if (mounted) setInboxState(snapshot);
    });
    return () => {
      mounted = false;
      unsub?.();
    };
  }, []);
  const { updateState, updateBusy, checkAppUpdate, downloadAppUpdate, pauseAppUpdate, installAppUpdate } = useUpdateController({ run, setToast: notify });
  const {
    activeNotification,
    remainingCount,
    notificationBusy,
    dismissNotification,
    snoozeNotification,
  } = useNotificationsController({ setToast: notify });
  usePricingCache();
  useModelInfoCache();

  useEffect(() => {
    void loadState();
    void refreshDataDirState();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Keep hash events connected to the latest editor state without replaying navigation on edits.
  syncHashFromUrlRef.current = () => {
    if (typeof window === "undefined") return;
    const hash = window.location.hash.toLowerCase();
    if (hash.includes("upstream") || hash.includes("vendor")) {
      setPage("flow");
      if (draft.vendors.length > 0 && vendorEditorIndex === null) {
        openVendorEditor(0);
      }
    } else if (hash.includes("usage") || hash.includes("analytics")) {
      closeVendorEditor();
      setPage("analytics");
    } else if (hash.includes("logs") || hash.includes("inspector")) {
      closeVendorEditor();
      setPage("inspector");
    } else if (hash.includes("app") || hash.includes("setting")) {
      closeVendorEditor();
      setPage("application");
    } else if (hash.includes("router") || hash.includes("routing") || hash.includes("flow") || hash === "#/") {
      closeVendorEditor();
      setPage("flow");
    }
  };

  useEffect(() => {
    const syncHashFromUrl = () => syncHashFromUrlRef.current();
    syncHashFromUrl();
    window.addEventListener("hashchange", syncHashFromUrl);
    return () => window.removeEventListener("hashchange", syncHashFromUrl);
  }, []);

  useEffect(() => {
    const timer = window.setInterval(() => {
      void refreshHealth({ silent: true, fast: true });
    }, 5000);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const syncWindowActive = () => {
      document.documentElement.classList.toggle("window-inactive", document.hidden || !document.hasFocus());
    };
    syncWindowActive();
    window.addEventListener("focus", syncWindowActive);
    window.addEventListener("blur", syncWindowActive);
    document.addEventListener("visibilitychange", syncWindowActive);
    return () => {
      window.removeEventListener("focus", syncWindowActive);
      window.removeEventListener("blur", syncWindowActive);
      document.removeEventListener("visibilitychange", syncWindowActive);
    };
  }, []);

  useEffect(() => {
    const unsubscribe = getDesktopApi().onConfirmClose?.(() => {
      setModal({ type: "close" });
    });

    return typeof unsubscribe === "function" ? unsubscribe : undefined;
  }, []);

  useEffect(() => {
    const unsubscribe = getDesktopApi().onConfigChanged?.((payload) => {
      if (payload?.inboxOnly && payload.inbox && payload.revision) {
        configRevisionRef.current = payload.revision;
        setConfigRevision(payload.revision);
        persistedDraftRef.current = {
          ...persistedDraftRef.current,
          inbox: payload.inbox,
        };
        setPersistedDraft((current) => ({
          ...current,
          inbox: payload.inbox,
        }));
        setDraft((current) => ({
          ...current,
          inbox: payload.inbox,
        }));
        return;
      }
      setConfigChanged(true);
    });

    return typeof unsubscribe === "function" ? unsubscribe : undefined;
  }, []);

  useEffect(() => {
    const api = getDesktopApi();
    const unsubscribe = api.onOsDarkChange?.((osDark) => {
      setKnownOsDark(osDark);
    });
    // 订阅握手：监听器注册后回放当前 OS 深色状态，覆盖建窗快照与注册之间
    // OS 切换导致推送丢失的窗口期（回放值取自主进程当前 nativeTheme）。
    void api.getOsDark().then((osDark) => setKnownOsDark(osDark)).catch(() => {});

    return typeof unsubscribe === "function" ? unsubscribe : undefined;
  }, []);

  function syncUiScaleState(mode: UiScaleMode, effectivePercent: number) {
    uiScaleStateRef.current = { mode, effectivePercent };
    setEffectiveUiScalePercent(effectivePercent);
  }

  function pushUiScaleToMain(mode: UiScaleMode) {
    const seq = ++uiScaleApplySeqRef.current;
    void getDesktopApi()
      .setUiScale?.(mode)
      .then((response) => {
        if (seq !== uiScaleApplySeqRef.current || !response) return;
        const synced = setKnownUiScaleFromMain(mode, response.effectivePercent);
        syncUiScaleState(mode, synced);
      })
      .catch(() => {});
  }

  useEffect(() => {
    const api = getDesktopApi();
    const unsubscribe = api.onUiScaleChange?.(({ mode, effectivePercent }) => {
      if (uiScaleStateRef.current.mode !== "auto" || mode !== "auto") {
        return;
      }
      syncUiScaleState(mode, setKnownUiScaleFromMain(mode, effectivePercent));
    });
    void api
      .getUiScale?.()
      .then(({ mode, effectivePercent }) => {
        if (uiScaleStateRef.current.mode === "auto" && mode === "auto") {
          syncUiScaleState(mode, setKnownUiScaleFromMain(mode, effectivePercent));
        }
      })
      .catch(() => {});

    return typeof unsubscribe === "function" ? unsubscribe : undefined;
  }, []);

  useEffect(() => {
    if (page === "inspector") {
      void run("logs", refreshLogs);
    }
    if (page === "analytics") {
      void run("usage", async () => {
        await Promise.all([refreshUsage(), refreshAnalyticsUsage(usageQuery)]);
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page]);

  // Upstreams 三栏支持 Esc 逐级收起：先收起模型列，再收起供应商列回到满屏队列
  useEffect(() => {
    if (page !== "upstreams" || modal || presetPickerOpen) {
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) {
        return;
      }
      if (document.querySelector('[role="listbox"]')) {
        return;
      }
      if (vendorEditorModelIndex !== null) {
        event.preventDefault();
        setVendorEditorModelIndex(null);
        return;
      }
      if (vendorEditorDraft !== null) {
        event.preventDefault();
        requestCloseVendorEditor();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  async function loadState({ toastMessage = "", keepPage }: { toastMessage?: string; keepPage?: Page } = {}) {
    let configLoaded = false;
    setBusy("load");
    if (uiScaleSaveTimerRef.current !== null) {
      window.clearTimeout(uiScaleSaveTimerRef.current);
      uiScaleSaveTimerRef.current = null;
    }
    try {
      const state = await getDesktopApi().loadConfig();
      setAppName(state.appName || defaultAppName);
      setAppVersion(state.appVersion || "");
      const loadedDraft = toDraft(state.config as ConfigInput);
      const nextRevision = state.revision || "";
      configRevisionRef.current = nextRevision;
      persistedDraftRef.current = loadedDraft;
      setConfigRevision(nextRevision);
      setDraft(loadedDraft);
      setPersistedDraft(loadedDraft);
      applyTheme(loadedDraft.app.theme);
      const initialEffectiveScale = applyUiScale(loadedDraft.app.uiScale);
      syncUiScaleState(loadedDraft.app.uiScale, initialEffectiveScale);
      try {
        const scaleResult = await getDesktopApi().setUiScale?.(loadedDraft.app.uiScale);
        if (scaleResult) {
          syncUiScaleState(
            loadedDraft.app.uiScale,
            setKnownUiScaleFromMain(loadedDraft.app.uiScale, scaleResult.effectivePercent),
          );
        }
      } catch {
        // Ignore when running against partial mocks.
      }
      setRestartRequired(false);
      setConfigChanged(false);
      configLoaded = true;
      if (typeof window !== "undefined") {
        const hash = window.location.hash.toLowerCase();
        const search = window.location.search.toLowerCase();
        const wantsUpstream =
          hash.includes("upstream") || hash.includes("vendor") || search.includes("upstream");
        const targetPage: Page = keepPage
          ? keepPage
          : wantsUpstream
            ? "upstreams"
            : hash.includes("usage") || hash.includes("analytics")
              ? "analytics"
              : hash.includes("logs") || hash.includes("inspector")
                ? "inspector"
                : hash.includes("app") || hash.includes("setting") || search.includes("app")
                  ? "application"
                  : "flow";
        setPage(targetPage);
        if (targetPage === "upstreams") {
          if (wantsUpstream && loadedDraft.vendors.length > 0) {
            const firstVendor = cloneVendor(loadedDraft.vendors[0]);
            setVendorEditorIndex(0);
            setVendorEditorDraft(firstVendor);
            setVendorEditorOriginal(cloneVendor(firstVendor));
            setVendorEditorIsNew(false);
            setVendorEditorModelIndex(null);
          } else {
            closeVendorEditor();
          }
        }
      }
      if (toastMessage) {
        notify(toastMessage);
      }
    } catch (error) {
      console.error("[App configLoad] failed:", error);
      notify(formatUserErrorMessage(error), "error");
    } finally {
      setBusy("");
      window.requestAnimationFrame(() => {
        window.requestAnimationFrame(() => {
          void getDesktopApi().rendererReady();
        });
      });
    }

    if (configLoaded) {
      void refreshHealth({ silent: true, fast: true });
      void refreshUsage().catch(() => null);
    }
  }

  async function refreshDataDirState() {
    try {
      setDataDirState(await getDesktopApi().getDataDirState());
    } catch {
      setDataDirState(null);
    }
  }

  async function pickNewDataDir() {
    await run("pickDataDir", async () => {
      const picked = await getDesktopApi().pickDataDir();
      if (!picked.canceled && picked.path) {
        setModal({ type: "changeDataDir", target: picked.path });
      }
    });
  }

  function requestChangeDataDir() {
    if (dataDirState?.isCustom) {
      setModal({ type: "changeDataDirMenu" });
      return;
    }
    void pickNewDataDir();
  }

  function requestResetDataDir() {
    if (!dataDirState) {
      return;
    }
    setModal({ type: "changeDataDir", target: dataDirState.defaultDataDir, isReset: true });
  }

  async function openDataDir() {
    await run("openDataDir", async () => {
      const result = await getDesktopApi().openDataDir();
      if (!result.ok) notify("Could not open the data directory.", "error");
    });
  }

  async function openRepo() {
    // 不走 run()：避免覆盖并存的 save 等 busy 状态（Save 按钮凭 busy==="save" 禁用）。
    try {
      const result = await getDesktopApi().openRepo();
      if (!result.ok) notify("Could not open the repository page.", "error");
    } catch (error) {
      console.error("[App openRepo] failed:", error);
      notify(formatUserErrorMessage(error), "error");
    }
  }

  async function confirmChangeDataDir() {
    if (modal?.type !== "changeDataDir") {
      return;
    }
    const target = modal.target;
    setModal(null);
    await run("changeDataDir", async () => {
      const result = await getDesktopApi().changeDataDir(target);
      void refreshDataDirState();
      notify(
        result.restartScheduled
          ? `Moved ${result.files} files to ${result.dataDir}. Restarting Heimdall…`
          : "Data directory is already in use.",
      );
      if (result.restartScheduled) {
        await new Promise((resolve) => setTimeout(resolve, 800));
      }
    });
  }

  /** 配置文件在外部被修改后：重新从磁盘加载，Router 运行时先重启以应用新配置。 */
  async function confirmReloadConfig() {
    setModal(null);
    if (routerActive) {
      await restartRouter();
    }
    await loadState({ keepPage: page });
    setConfigChanged(false);
  }

  async function startRouter() {
    await run("start", async () => {
      const result = await getDesktopApi().startRouter();
      setHealth(result.health);
      setRestartRequired(false);
      notify(result.health?.ok ? "Router started." : result.error || result.health?.error || "Router failed to start.", result.health?.ok ? "info" : "error");
      if (page === "inspector") {
        await refreshLogs();
      }
    });
  }

  async function stopRouter() {
    await run("stop", async () => {
      const result = await getDesktopApi().stopRouter();
      setHealth(result.health);
      setRestartRequired(false);
      notify("Router stopped.");
      if (page === "inspector") {
        await refreshLogs();
      }
    });
  }

  async function toggleRouter() {
    if (routerActive) {
      await stopRouter();
    } else {
      await startRouter();
    }
  }

  async function restartRouter() {
    await run("restart", async () => {
      const result = await getDesktopApi().restartRouter();
      setHealth(result.health);
      setRestartRequired(false);
      notify(result.health?.ok ? "Router restarted." : result.error || result.health?.error || "Router failed to restart.", result.health?.ok ? "info" : "error");
      if (page === "inspector") {
        await refreshLogs();
      }
    });
  }

  async function refreshHealth({ silent = false, fast = false }: { silent?: boolean; fast?: boolean } = {}) {
    try {
      const nextHealth = await getDesktopApi().checkHealth({ includeProcessCount: !fast });
      setHealth(nextHealth);
      if (!silent) {
        notify(nextHealth.ok ? "Health check passed." : "Health check failed.");
      }
      return nextHealth;
    } catch (error) {
      console.error("[App refreshHealth] failed:", error);
      if (!silent) {
        notify(formatUserErrorMessage(error), "error");
      }
      return null;
    }
  }

  async function writeConfig(nextDraft: Draft) {
    const task = appSaveQueueRef.current.then(async () => {
      const result = await getDesktopApi().saveConfig({
        config: toConfig({
          ...nextDraft,
          app: persistedDraftRef.current.app,
          inbox: persistedDraftRef.current.inbox,
        }),
        revision: configRevisionRef.current || configRevision,
      });
      const savedDraft = toDraft(result.config as ConfigInput);
      const nextRevision = result.revision || "";
      configRevisionRef.current = nextRevision;
      persistedDraftRef.current = savedDraft;
      setConfigRevision(nextRevision);
      setPersistedDraft(savedDraft);
      setRestartRequired(result.restartRequired === true || Boolean(result.reloadError));
      setConfigChanged(false);
      return { savedDraft, saveResult: result };
    });

    appSaveQueueRef.current = task.then(() => undefined, () => undefined);
    return task;
  }

  async function saveRouter() {
    if (routerValidation.hasErrors) {
      notify(routerValidation.firstError || "", "error");
      return;
    }

    await run("saveRouter", async () => {
      const { savedDraft, saveResult } = await writeConfig({
        ...persistedDraft,
        router: { ...draft.router },
      });
      setDraft((current) => ({
        ...current,
        router: savedDraft.router,
      }));
      notify(configSaveMessage(saveResult, "Router settings saved."));
    });
  }

  function updateRouter(field: string, value: string) {
    setDraft((current) => ({
      ...current,
      router: { ...current.router, [field]: value },
    }));
  }

  function enqueueAppSave(
    patch: Partial<Draft["app"]>,
    { onErrorRollback }: { onErrorRollback?: (persistedApp: Draft["app"]) => void } = {},
  ): Promise<void> {
    const task = appSaveQueueRef.current.then(async () => {
      const baseDraft = persistedDraftRef.current;
      const nextApp = { ...baseDraft.app, ...patch };
      const unchanged = (Object.keys(patch) as Array<keyof Draft["app"]>).every(
        (key) => nextApp[key] === baseDraft.app[key],
      );
      if (unchanged) {
        return;
      }

      try {
        const result = await getDesktopApi().saveConfig({
          config: toConfig({
            ...baseDraft,
            app: nextApp,
          }),
          revision: configRevisionRef.current,
        });
        const savedDraft = toDraft(result.config as ConfigInput);
        const nextRevision = result.revision || "";
        configRevisionRef.current = nextRevision;
        persistedDraftRef.current = savedDraft;
        setConfigRevision(nextRevision);
        setPersistedDraft(savedDraft);
        setDraft((current) => ({
          ...current,
          app: {
            ...savedDraft.app,
            // Preserve newer optimistic uiScale if user kept zooming while save was in flight.
            uiScale: uiScaleSaveTimerRef.current !== null ? uiScaleStateRef.current.mode : savedDraft.app.uiScale,
          },
        }));
        setConfigChanged(false);
        if (patch.theme !== undefined) {
          void getDesktopApi().setTheme(savedDraft.app.theme);
        }
        if (patch.syncVsCodeModels === true) {
          notify(vsCodeSyncToast(result.vsCodeSync));
        }
      } catch (error) {
        onErrorRollback?.(persistedDraftRef.current.app);
        throw error;
      }
    });

    appSaveQueueRef.current = task.catch(() => {});
    return task;
  }

  function rollbackUiScaleTo(persistedScale: UiScaleMode) {
    syncUiScaleState(persistedScale, applyUiScale(persistedScale));
    setDraft((current) => ({ ...current, app: { ...current.app, uiScale: persistedScale } }));
    pushUiScaleToMain(persistedScale);
  }

  async function applyUiScaleSelection(nextMode: UiScaleMode, { debounceSave }: { debounceSave: boolean }) {
    if (uiScaleSaveTimerRef.current !== null) {
      window.clearTimeout(uiScaleSaveTimerRef.current);
      uiScaleSaveTimerRef.current = null;
    }

    syncUiScaleState(nextMode, applyUiScale(nextMode));
    setDraft((current) => ({ ...current, app: { ...current.app, uiScale: nextMode } }));
    pushUiScaleToMain(nextMode);

    const persistScale = () =>
      enqueueAppSave(
        { uiScale: uiScaleStateRef.current.mode },
        { onErrorRollback: (persistedApp) => rollbackUiScaleTo(persistedApp.uiScale) },
      );

    if (debounceSave) {
      uiScaleSaveTimerRef.current = window.setTimeout(() => {
        uiScaleSaveTimerRef.current = null;
        void persistScale().catch((error) => {
          console.error("[App uiScaleSave] failed:", error);
          notify(formatUserErrorMessage(error), "error");
        });
      }, 350);
      return;
    }

    await run("saveApp", persistScale);
  }

  useEffect(() => {
    const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/i.test(navigator.platform);
    const hasPrimaryModifier = (event: { ctrlKey: boolean; metaKey: boolean; altKey: boolean }) =>
      !event.altKey && (isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey);

    let wheelDeltaAccum = 0;
    let lastWheelStepAt = 0;

    const triggerStep = (direction: "in" | "out" | "reset") => {
      const nextMode = stepUiScale(
        uiScaleStateRef.current.mode,
        uiScaleStateRef.current.effectivePercent,
        direction,
      );
      if (nextMode === uiScaleStateRef.current.mode) {
        return;
      }
      void applyUiScaleSelection(nextMode, { debounceSave: true });
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || !hasPrimaryModifier(event)) {
        return;
      }
      if (event.key === "+" || event.key === "=" || event.code === "Equal" || event.code === "NumpadAdd") {
        event.preventDefault();
        triggerStep("in");
      } else if (event.key === "-" || event.key === "_" || event.code === "Minus" || event.code === "NumpadSubtract") {
        event.preventDefault();
        triggerStep("out");
      } else if ((!event.shiftKey && (event.key === "0" || event.code === "Digit0")) || event.code === "Numpad0") {
        event.preventDefault();
        triggerStep("reset");
      }
    };

    const onWheel = (event: WheelEvent) => {
      if (!hasPrimaryModifier(event) || event.deltaY === 0) {
        return;
      }
      event.preventDefault();
      if ((wheelDeltaAccum > 0 && event.deltaY < 0) || (wheelDeltaAccum < 0 && event.deltaY > 0)) {
        wheelDeltaAccum = 0;
      }
      wheelDeltaAccum += event.deltaY;
      if (Math.abs(wheelDeltaAccum) < 40) {
        return;
      }
      const now = Date.now();
      if (now - lastWheelStepAt < 120) {
        wheelDeltaAccum = 0;
        return;
      }
      const direction = wheelDeltaAccum < 0 ? "in" : "out";
      wheelDeltaAccum = 0;
      lastWheelStepAt = now;
      triggerStep(direction);
    };

    window.addEventListener("keydown", onKeyDown, { capture: true });
    window.addEventListener("wheel", onWheel, { passive: false, capture: true });
    return () => {
      window.removeEventListener("keydown", onKeyDown, { capture: true });
      window.removeEventListener("wheel", onWheel, { capture: true });
      if (uiScaleSaveTimerRef.current !== null) {
        window.clearTimeout(uiScaleSaveTimerRef.current);
        uiScaleSaveTimerRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function setAppSetting(
    field: "closeBehavior" | "startAtLogin" | "syncVsCodeModels" | "theme" | "uiScale",
    value: CloseBehavior | boolean | ThemeMode | UiScaleMode,
  ) {
    if (field === "uiScale") {
      if (busy === "saveApp" || (value === persistedDraftRef.current.app.uiScale && uiScaleSaveTimerRef.current === null)) {
        return;
      }
      await applyUiScaleSelection(value as UiScaleMode, { debounceSave: false });
      return;
    }

    if (busy === "saveApp" || value === persistedDraftRef.current.app[field]) {
      return;
    }

    if (field === "syncVsCodeModels" && value === true) {
      const issues = getVsCodeSyncIssues(persistedDraft.vendors);
      if (issues.length) {
        showValidation(
          "VS Code auto-sync cannot be enabled yet",
          issues,
          "Complete the required model metadata (context window and max output tokens) or disable those models first.",
        );
        return;
      }
    }

    if (field === "theme") {
      applyTheme(value as ThemeMode);
    }

    const patch: Partial<Draft["app"]> = { [field]: value };
    if (uiScaleSaveTimerRef.current !== null) {
      window.clearTimeout(uiScaleSaveTimerRef.current);
      uiScaleSaveTimerRef.current = null;
      if (uiScaleStateRef.current.mode !== persistedDraftRef.current.app.uiScale) {
        patch.uiScale = uiScaleStateRef.current.mode;
      }
    }

    await run("saveApp", () =>
      enqueueAppSave(patch, {
        onErrorRollback: (persistedApp) => {
          // 保存失败（如 revision 过期）时回滚主题，避免渲染进程与持久化/外壳不一致。
          if (field === "theme") {
            applyTheme(persistedApp.theme);
          }
          if (patch.uiScale !== undefined) {
            rollbackUiScaleTo(persistedApp.uiScale);
          }
        },
      }),
    );
  }

  async function syncVsCodeModelsNow() {
    await run("vsCodeSync", async () => {
      const result = await getDesktopApi().syncVsCodeModels();
      notify(vsCodeSyncToast(result));
    });
  }

  async function persistVendorList(vendors: VendorDraft[], message?: string) {
    try {
      const { savedDraft, saveResult } = await writeConfig({ ...persistedDraft, vendors });
      setDraft((current) => ({ ...current, vendors: savedDraft.vendors }));
      if (message) {
        notify(configSaveMessage(saveResult, message));
      }
    } catch (error) {
      setDraft((current) => ({ ...current, vendors: persistedDraft.vendors }));
      throw error;
    }
  }

  function setVendorEnabled(index: number, enabled: boolean) {
    if (busy === "vendors" || busy === "save") {
      return;
    }
    const persistedVendor = persistedDraft.vendors[index];
    if (!persistedVendor) {
      return;
    }
    const isEditingSelected = vendorEditorIndex === index && vendorEditorDraft !== null;
    if (isEditingSelected && (vendorEditorIsNew || vendorEditorDirty)) {
      if (vendorEditorIsNew) {
        notify("Save this provider first before enabling it.", "error");
        return;
      }
      setModal({ type: "dirtyToggle", target: { kind: "vendor" }, enabled });
      return;
    }

    const candidate: VendorDraft = { ...cloneVendor(persistedVendor)!, enabled };
    if (enabled) {
      const issues = getVendorEnableIssues(candidate, {
        syncVsCodeModels: persistedDraft.app.syncVsCodeModels === true,
      });
      if (issues.length) {
        showValidation(
          "Cannot enable provider",
          issues,
          `Fix these issues before enabling ${candidate.name || "this provider"}.`,
        );
        return;
      }
    }

    const vendors = persistedDraft.vendors.map((vendor, vendorIndex) => (vendorIndex === index ? candidate : vendor));
    const prevEnabled = persistedVendor.enabled !== false;
    setDraft((current) => ({ ...current, vendors }));
    if (isEditingSelected) {
      setVendorEditorDraft((current) => (current ? { ...current, enabled } : current));
      setVendorEditorOriginal((current) => (current ? { ...current, enabled } : current));
    }

    void run("vendors", async () => {
      try {
        await persistVendorList(vendors);
      } catch (error) {
        if (isEditingSelected) {
          setVendorEditorDraft((current) => (current ? { ...current, enabled: prevEnabled } : current));
          setVendorEditorOriginal((current) => (current ? { ...current, enabled: prevEnabled } : current));
        }
        throw error;
      }
    });
  }

  function setVendorModelEnabled(modelIndex: number, enabled: boolean) {
    if (busy === "vendors" || busy === "save") {
      return;
    }
    if (vendorEditorIndex === null || !vendorEditorDraft) {
      return;
    }
    if (vendorEditorIsNew) {
      notify("Save this provider first before enabling its models.", "error");
      return;
    }
    if (vendorEditorDirty) {
      setModal({ type: "dirtyToggle", target: { kind: "model", modelIndex }, enabled });
      return;
    }
    const persistedVendor = persistedDraft.vendors[vendorEditorIndex];
    if (!persistedVendor) {
      return;
    }
    const candidate = cloneVendor(persistedVendor)!;
    const models = getVendorModels(candidate);
    const currentModel = models[modelIndex];
    if (!currentModel) {
      return;
    }
    const prevEnabled = currentModel.enabled !== false;
    models[modelIndex] = { ...currentModel, enabled };
    candidate.models = models;
    if (enabled) {
      const issues = getModelEnableIssues(candidate, modelIndex, {
        syncVsCodeModels: persistedDraft.app.syncVsCodeModels === true,
      });
      if (issues.length) {
        const label = String(models[modelIndex].id || "").trim() || `model #${modelIndex + 1}`;
        showValidation("Cannot enable model", issues, `Fix these issues before enabling ${label}.`);
        return;
      }
    }

    const vendors = persistedDraft.vendors.map((vendor, index) => (index === vendorEditorIndex ? candidate : vendor));
    setDraft((current) => ({ ...current, vendors }));
    setVendorEditorDraft(candidate);
    setVendorEditorOriginal(cloneVendor(candidate));

    void run("vendors", async () => {
      try {
        await persistVendorList(vendors);
      } catch (error) {
        setVendorEditorDraft((current) => {
          if (!current) return current;
          const currentModels = getVendorModels(current).map((model, index) =>
            index === modelIndex ? { ...model, enabled: prevEnabled } : model,
          );
          return { ...current, models: currentModels };
        });
        setVendorEditorOriginal((current) => {
          if (!current) return current;
          const currentModels = getVendorModels(current).map((model, index) =>
            index === modelIndex ? { ...model, enabled: prevEnabled } : model,
          );
          return { ...current, models: currentModels };
        });
        throw error;
      }
    });
  }

  function addVendorFromPreset(preset: VendorPreset | null) {
    const existingNames = draft.vendors.map((v) => v.name || "").filter(Boolean);
    const vendor = buildDraftFromPreset(preset, existingNames);

    setPresetPickerOpen(false);
    setPage("upstreams");
    setVendorEditorIndex(draft.vendors.length);
    setVendorEditorDraft(cloneVendor(vendor));
    setVendorEditorOriginal(cloneVendor(vendor));
    setVendorEditorIsNew(true);
    setVendorEditorModelIndex(null);
    setShowVendorKey(false);
    clearVendorModelOptions();
  }

  function removeVendor(index: number) {
    const vendorName = draft.vendors[index]?.name || "this vendor";
    setModal({ type: "delete", index, name: vendorName });
  }

  function confirmRemoveVendor() {
    if (!modal) return;
    const index = modal.type === "delete" ? modal.index : 0;
    const vendors = draft.vendors.filter((_vendor, vendorIndex) => vendorIndex !== index);
    setDraft((current) => ({ ...current, vendors }));
    setModal(null);
    if (vendorEditorIndex !== null && !vendorEditorIsNew) {
      if (vendorEditorIndex === index) {
        closeVendorEditor();
      } else if (vendorEditorIndex > index) {
        setVendorEditorIndex(vendorEditorIndex - 1);
      }
    }
    void run("vendors", () => persistVendorList(vendors, "Vendor deleted."));
  }

  function reorderVendors(sourceIndex: number, targetIndex: number) {
    if (
      sourceIndex === targetIndex
      || sourceIndex < 0
      || targetIndex < 0
      || sourceIndex >= draft.vendors.length
      || targetIndex >= draft.vendors.length
    ) {
      return;
    }

    const vendors = arrayMove(draft.vendors, sourceIndex, targetIndex);
    setDraft((current) => ({ ...current, vendors }));
    if (vendorEditorIndex !== null) {
      if (vendorEditorIndex === sourceIndex) {
        setVendorEditorIndex(targetIndex);
      } else if (sourceIndex < vendorEditorIndex && targetIndex >= vendorEditorIndex) {
        setVendorEditorIndex(vendorEditorIndex - 1);
      } else if (sourceIndex > vendorEditorIndex && targetIndex <= vendorEditorIndex) {
        setVendorEditorIndex(vendorEditorIndex + 1);
      }
    }
    void run("vendors", () => persistVendorList(vendors));
  }

  function openVendorEditor(index: number, focusModelId?: string) {
    const vendor = cloneVendor(draft.vendors[index]);
    const models = getVendorModels(vendor);
    const matchedIndex = focusModelId
      ? models.findIndex((model) => String(model.id || "").trim() === focusModelId.trim())
      : -1;
    setVendorEditorIndex(index);
    setVendorEditorDraft(vendor);
    setVendorEditorOriginal(cloneVendor(vendor));
    setVendorEditorIsNew(false);
    setVendorEditorModelIndex(matchedIndex >= 0 ? matchedIndex : null);
    setShowVendorKey(false);
    clearVendorModelOptions();
  }

  function closeVendorEditor() {
    setVendorEditorIndex(null);
    setVendorEditorDraft(null);
    setVendorEditorOriginal(null);
    setVendorEditorIsNew(false);
    setVendorEditorModelIndex(null);
    setShowVendorKey(false);
    clearVendorModelOptions();
  }

  function updateVendorEditor(field: string, value: unknown) {
    if (field === "enabled") {
      if (vendorEditorIndex !== null) {
        setVendorEnabled(vendorEditorIndex, value !== false);
      }
      return;
    }
    if (field === "baseUrl" || field === "apiKey" || field === "authentication") {
      clearVendorModelOptions();
    }
    setVendorEditorDraft((current) => (current ? { ...current, [field]: value } : current));
  }

  function updateVendorEditorModel(modelIndex: number, field: string, value: unknown) {
    if (field === "enabled") {
      setVendorModelEnabled(modelIndex, value !== false);
      return;
    }
    if (field === "enableThinking" && value === true) {
      setModal({ type: "enableThinking", modelIndex });
      return;
    }
    setVendorEditorDraft((current) => {
      const models = getVendorModels(current).map((model, index) => (index === modelIndex ? { ...model, [field]: value } : model));
      return { ...current, models };
    });
  }

  function confirmEnableThinking() {
    if (!modal) return;
    const modelIndex = modal.type === "enableThinking" ? modal.modelIndex : 0;
    setVendorEditorDraft((current) => {
      const models = getVendorModels(current).map((model, index) => (index === modelIndex ? { ...model, enableThinking: true } : model));
      return { ...current, models };
    });
    setModal(null);
  }

  function addVendorEditorModel() {
    const nextIndex = getVendorModels(vendorEditorDraft).length;
    setVendorEditorDraft((current) => ({
      ...current,
      models: [...getVendorModels(current), { id: "", enabled: true }],
    }));
    setVendorEditorModelIndex(nextIndex);
  }

  async function loadVendorModels(
    vendor: VendorDraft | null,
    { silent = false, force = false, sourceKey = getVendorModelsSourceKey(vendor) }: { silent?: boolean; force?: boolean; sourceKey?: string } = {},
  ): Promise<string[] | null> {
    if (!vendor) {
      return null;
    }
    if (!canLoadVendorModels(vendor)) {
      const message = getVendorModelsLoadMessage(vendor);
      setVendorModelsError(null);
      if (!silent) {
        notify(message);
      }
      return null;
    }
    if (!force && sourceKey === vendorModelsSourceKeyRef.current) {
      return null;
    }
    if (typeof getDesktopApi().listVendorModels !== "function") {
      if (!silent) {
        notify("Restart the desktop app to enable model list loading.");
      }
      return null;
    }

    const requestId = vendorModelsRequestRef.current + 1;
    vendorModelsRequestRef.current = requestId;
    vendorModelsSourceKeyRef.current = sourceKey;
    setAvailableVendorModels([]);
    setVendorModelsError(null);
    if (!silent) {
      setBusy("vendorModels");
    }

    try {
      const result = await getDesktopApi().listVendorModels(vendor);
      if (requestId !== vendorModelsRequestRef.current || sourceKey !== vendorModelsSourceKeyRef.current) {
        return null;
      }
      const loaded = result.models || [];
      setAvailableVendorModels(loaded);
      setVendorModelsError(null);
      if (!silent) {
        notify(`Loaded ${loaded.length} models.`);
      }
      return loaded;
    } catch (error) {
      if (requestId !== vendorModelsRequestRef.current || sourceKey !== vendorModelsSourceKeyRef.current) {
        return null;
      }
      const fieldError = getVendorModelsErrorField(error, vendor);
      setVendorModelsError(fieldError);
      if (!silent) {
        notify(fieldError.message, "error");
      }
      return null;
    } finally {
      if (!silent && requestId === vendorModelsRequestRef.current) {
        setBusy((current) => (current === "vendorModels" ? "" : current));
      }
    }
  }

  async function refreshVendorModels() {
    await loadVendorModels(vendorEditorDraft, { force: true });
  }

  async function openAddVendorModelsDialog() {
    const vendor = vendorEditorDraft;
    if (!vendor) {
      return;
    }
    let candidates = availableVendorModels;
    if (candidates.length === 0) {
      candidates = (await loadVendorModels(vendor, { force: true })) || [];
    }
    if (candidates.length === 0) {
      return;
    }
    const existing = new Set(getVendorModels(vendor).map((model) => String(model.id || "").trim()).filter(Boolean));
    const modelIds = [...new Set(candidates.map((modelId) => String(modelId || "").trim()).filter(Boolean))].filter(
      (modelId) => !existing.has(modelId),
    );
    if (modelIds.length === 0) {
      notify("All available models are already added.");
      return;
    }
    setModal({ type: "addVendorModels", models: modelIds });
  }

  function confirmAddVendorModels(selectedIds: string[]) {
    const current = vendorEditorDraft;
    if (!current) {
      setModal(null);
      return;
    }
    const existing = new Set(
      getVendorModels(current)
        .map((model) => String(model.id || "").trim())
        .filter(Boolean),
    );
    const rows = buildBulkVendorModels(
      selectedIds.filter((modelId) => !existing.has(String(modelId || "").trim())),
    );
    if (rows.length === 0) {
      setModal(null);
      return;
    }
    setVendorEditorDraft({ ...current, models: [...getVendorModels(current), ...rows] });
    setModal(null);
    notify(`Added ${rows.length} models.`);
  }

  async function loadVendorModelsOnSelect() {
    await loadVendorModels(vendorEditorDraft, { silent: true });
  }

  function removeVendorEditorModel(modelIndex: number) {
    setVendorEditorDraft((current) => {
      if (!current) return current;
      const models = getVendorModels(current).filter((_model, index) => index !== modelIndex);
      return { ...current, models };
    });
    setVendorEditorModelIndex((curr) => {
      if (curr === null) return null;
      if (curr === modelIndex) return null;
      return curr > modelIndex ? curr - 1 : curr;
    });
  }

  function requestRemoveVendorEditorModel(modelIndex: number) {
    const modelId = getVendorModels(vendorEditorDraft)[modelIndex]?.id || "this model";
    setModal({ type: "deleteVendorModel", index: modelIndex, name: modelId });
  }

  function confirmRemoveVendorEditorModel() {
    if (!modal) return;
    removeVendorEditorModel(modal.type === "deleteVendorModel" ? modal.index : 0);
    setModal(null);
  }

  async function saveVendorEditor(target?: VendorSaveTarget) {
    await run("save", async () => {
      if (!vendorEditorDraft) return;
      const savedVendor = cloneVendor(vendorEditorDraft)!;
      let successMessage = "Vendor saved to config.json.";
      if (target?.kind === "vendor") {
        savedVendor.enabled = target.enabled;
        successMessage = target.enabled ? "Provider saved and enabled." : "Provider saved and disabled.";
      } else if (target?.kind === "model") {
        const models = getVendorModels(savedVendor);
        if (!models[target.modelIndex]) {
          showValidation("Cannot save model", ["The selected model no longer exists."]);
          return;
        }
        models[target.modelIndex] = { ...models[target.modelIndex], enabled: target.enabled };
        savedVendor.models = models;
        const modelLabel = String(models[target.modelIndex].id || "").trim() || `model #${target.modelIndex + 1}`;
        successMessage = target.enabled
          ? `Model "${modelLabel}" saved and enabled.`
          : `Model "${modelLabel}" saved and disabled.`;
      }

      const syncVsCodeModels = persistedDraft.app.syncVsCodeModels === true;
      const issues = getVendorSaveIssues(savedVendor, {
        syncVsCodeModels,
        enableModelIndex: target?.kind === "model" ? target.modelIndex : null,
      });
      if (issues.length) {
        showValidation(
          syncVsCodeModels ? "VS Code auto-sync needs complete model details" : "Fix the vendor errors before saving",
          issues,
          syncVsCodeModels
            ? "VS Code auto-sync is enabled. Complete the required model metadata before saving."
            : "Complete the required fields before saving.",
        );
        return;
      }

      const savedIndex = vendorEditorIsNew ? persistedDraft.vendors.length : vendorEditorIndex!;
      const nextDraft: Draft = {
        ...persistedDraft,
        vendors: vendorEditorIsNew
          ? [...persistedDraft.vendors, savedVendor]
          : persistedDraft.vendors.map((vendor, index) => (index === vendorEditorIndex ? savedVendor : vendor)),
      };
      const { savedDraft, saveResult } = await writeConfig(nextDraft);
      const persistedVendor = cloneVendor(savedDraft.vendors[savedIndex]);

      setDraft((current) => ({ ...current, vendors: savedDraft.vendors }));
      setVendorEditorIndex(savedIndex);
      setVendorEditorDraft(persistedVendor);
      setVendorEditorOriginal(cloneVendor(persistedVendor));
      setVendorEditorIsNew(false);
      setVendorEditorModelIndex((curr) => (curr !== null && curr >= getVendorModels(persistedVendor).length ? null : curr));
      notify(configSaveMessage(saveResult, successMessage));
    });
  }

  function confirmDirtyToggle() {
    if (!modal || modal.type !== "dirtyToggle") {
      return;
    }
    const { target, enabled } = modal;
    setModal(null);
    void saveVendorEditor(
      target.kind === "vendor"
        ? { kind: "vendor", enabled }
        : { kind: "model", modelIndex: target.modelIndex, enabled },
    );
  }

  function revertVendorEditor() {
    const reverted = cloneVendor(vendorEditorOriginal) ?? null;
    setVendorEditorDraft(reverted);
    setVendorEditorModelIndex((curr) => (curr !== null && curr >= getVendorModels(reverted).length ? null : curr));
    notify("Vendor changes reverted.");
  }

  function requestRevertVendorEditor() {
    setModal({ type: "revertVendor" });
  }

  function confirmRevertVendorEditor() {
    revertVendorEditor();
    setModal(null);
  }

  async function copyEndpoint(endpoint: string, label: string) {
    await getDesktopApi().writeClipboard(endpoint);
    notify(`${label} endpoint copied.`);
  }

  // 校验失败时让对应输入框就地聚焦并短暂红色高亮，避免视线在通知和表单间来回找
  function flashInputError(ariaLabel: string) {
    const input = document.querySelector<HTMLInputElement>(`input[aria-label="${ariaLabel}"]`);
    if (!input) {
      return;
    }
    input.focus();
    input.classList.remove("input-error-flash");
    void input.offsetWidth; // 强制回流，允许连续触发时重启动画
    input.classList.add("input-error-flash");
  }

  async function copyRouterApiKey() {
    if (!draft.router.apiKey) {
      notify("Router API key is empty.", "error");
      flashInputError("Router API key");
      return;
    }

    await getDesktopApi().writeClipboard(draft.router.apiKey);
    notify("Router API key copied.");
  }

  async function copyVendorApiKey() {
    if (!vendorEditorDraft?.apiKey) {
      notify("Vendor API key is empty.", "error");
      flashInputError("Vendor API key");
      return;
    }

    await getDesktopApi().writeClipboard(vendorEditorDraft.apiKey);
    notify("Vendor API key copied.");
  }

  function clearVendorModelOptions() {
    vendorModelsRequestRef.current += 1;
    vendorModelsSourceKeyRef.current = "";
    setAvailableVendorModels([]);
    setVendorModelsError(null);
    setBusy((current) => (current === "vendorModels" ? "" : current));
  }

  async function hideWindowToTray() {
    setModal(null);
    await getDesktopApi().hideToTray();
  }

  async function cancelWindowClose() {
    setModal(null);
    await getDesktopApi().cancelClose();
  }

  async function quitAndStopRouter() {
    setModal(null);
    await getDesktopApi().quitAndStop();
  }

  function performWithDirtyGuard(action: () => void) {
    if (page === "upstreams" && (vendorEditorDirty || vendorEditorIsNew)) {
      pendingDiscardActionRef.current = action;
      setModal({ type: "discardVendor" });
      return;
    }
    action();
  }

  function openUpstreamsPage(preferredIndex = 0, focusModelId?: string) {
    setPage("upstreams");
    if (draft.vendors.length === 0) {
      closeVendorEditor();
      return;
    }
    const boundedIndex = Math.max(0, Math.min(preferredIndex, draft.vendors.length - 1));
    openVendorEditor(boundedIndex, focusModelId);
  }

  function requestSelectVendor(index: number, focusModelId?: string) {
    if (index === vendorEditorIndex && !vendorEditorIsNew) {
      if (focusModelId) {
        const models = getVendorModels(vendorEditorDraft);
        const matchedIndex = models.findIndex((m) => String(m.id || "").trim() === focusModelId.trim());
        setVendorEditorModelIndex(matchedIndex >= 0 ? matchedIndex : null);
      } else if (vendorEditorModelIndex !== null) {
        setVendorEditorModelIndex(null);
      }
      return;
    }
    performWithDirtyGuard(() => openVendorEditor(index, focusModelId));
  }

  function requestCloseVendorEditor() {
    performWithDirtyGuard(() => closeVendorEditor());
  }

  function requestOpenPresetPicker(preset: VendorPreset | null) {
    performWithDirtyGuard(() => {
      if (preset) {
        addVendorFromPreset(preset);
      } else {
        setPresetPickerOpen(true);
      }
    });
  }

  function navigateTo(target: PageId) {
    if (target === page) {
      return;
    }
    performWithDirtyGuard(() => {
      closeVendorEditor();
      setPage(target);
    });
  }

  function confirmDiscardVendorDrawer() {
    const pending = pendingDiscardActionRef.current;
    pendingDiscardActionRef.current = null;
    setModal(null);
    closeVendorEditor();
    pending?.();
  }

  async function copyModelIdQuick(modelId: string) {
    await getDesktopApi().writeClipboard(modelId);
    notify(`Copied model ID: ${modelId}`);
  }

  const activePage: PageId = page;
  const vendorEditorDirty = useMemo(
    () => Boolean(vendorEditorDraft && vendorEditorOriginal && JSON.stringify(vendorEditorDraft) !== JSON.stringify(vendorEditorOriginal)),
    [vendorEditorDraft, vendorEditorOriginal],
  );
  const vendorModelOptions = useMemo(
    () => (vendorEditorDraft ? getVendorModelOptions(vendorEditorDraft, availableVendorModels) : []),
    [vendorEditorDraft, availableVendorModels],
  );

  return (
    <MotionConfig reducedMotion="user">
    <TooltipProvider delayDuration={200}>
    <div className="app-shell flex h-full flex-col overflow-hidden">
      <SchemeBTopChrome
        appName={appName}
        appVersion={appVersion}
        page={activePage}
        onNavigate={navigateTo}
        status={status}
        restartRequired={restartRequired}
        routerActive={routerActive}
        configChanged={configChanged}
        busy={busy}
        updateBusy={updateBusy}
        updateState={updateState}
        onCheckUpdate={checkAppUpdate}
        onDownloadUpdate={downloadAppUpdate}
        onPauseUpdate={pauseAppUpdate}
        onInstallUpdate={installAppUpdate}
        onReloadConfig={() => setModal({ type: "reloadConfig" })}
        onDismissConfigChanged={() => setConfigChanged(false)}
        onToggleRouter={toggleRouter}
        onRestartRouter={restartRouter}
        inboxCount={inboxState?.items.length ?? 0}
      />

      <main className="flex min-w-0 min-h-0 flex-1 flex-col overflow-hidden border-t border-border/80 bg-canvas">
        <div
          className={
            page === "inspector" || page === "upstreams"
              ? "flex min-h-0 flex-1 flex-col overflow-hidden"
              : "flex-1 overflow-auto"
          }
        >
          <div
            key={page}
            className={page === "inspector" || page === "upstreams" ? "flex min-h-0 flex-1 flex-col" : "w-full"}
          >
              {page === "flow" && (
                <FlowPage
                  draft={draft}
                  persistedRouter={persistedDraft.router}
                  endpoints={endpoints}
                  health={health}
                  usage={usage}
                  routerActive={routerActive}
                  showRouterKey={showRouterKey}
                  validation={routerValidation}
                  editingVendorIndex={vendorEditorIndex}
                  busy={busy}
                  onSetShowRouterKey={setShowRouterKey}
                  onUpdateRouter={updateRouter}
                  onSaveRouter={saveRouter}
                  onCopyRouterApiKey={copyRouterApiKey}
                  onCopyEndpoint={(endpoint, label) => void copyEndpoint(endpoint, label)}
                  onCopyModelId={(modelId) => void copyModelIdQuick(modelId)}
                  onSyncVsCodeNow={syncVsCodeModelsNow}
                  onOpenVendorDrawer={(index, focusModelId) => openUpstreamsPage(index, focusModelId)}
                  onAddWithPreset={(preset) => requestOpenPresetPicker(preset)}
                  onToggleSyncVsCode={(enabled) => void setAppSetting("syncVsCodeModels", enabled)}
                  onNavigateUpstreams={() => navigateTo("upstreams")}
                />
              )}

              {page === "upstreams" && (
                <UpstreamsPage
                  vendors={draft.vendors}
                  health={health}
                  selectedVendorIndex={vendorEditorIndex}
                  editorDraft={vendorEditorDraft}
                  isEditorDirty={vendorEditorDirty}
                  isEditorNew={vendorEditorIsNew}
                  selectedModelIndex={vendorEditorModelIndex}
                  vendorModelOptions={vendorModelOptions}
                  vendorModelsError={vendorModelsError}
                  showVendorKey={showVendorKey}
                  busy={busy}
                  onSelectVendor={requestSelectVendor}
                  onCloseVendor={requestCloseVendorEditor}
                  onEnableVendorChange={(index, enabled) => setVendorEnabled(index, enabled)}
                  onSetModelEnabled={setVendorModelEnabled}
                  saveAction={saveButtonAction}
                  onSaveActionChange={setSaveButtonAction}
                  onRemoveVendor={removeVendor}
                  onReorderVendors={reorderVendors}
                  onAddWithPreset={(preset) => requestOpenPresetPicker(preset)}
                  onSelectModel={setVendorEditorModelIndex}
                  onUpdateVendor={updateVendorEditor}
                  onUpdateVendorModel={updateVendorEditorModel}
                  onAddVendorModel={addVendorEditorModel}
                  onAddAllVendorModels={() => void openAddVendorModelsDialog()}
                  onRemoveVendorModel={requestRemoveVendorEditorModel}
                  onRefreshVendorModels={refreshVendorModels}
                  onLoadVendorModelsOnSelect={loadVendorModelsOnSelect}
                  onSetShowVendorKey={setShowVendorKey}
                  onCopyVendorApiKey={copyVendorApiKey}
                  onSaveVendor={() => saveVendorEditor()}
                  onSaveVendorAndEnable={() => saveVendorEditor({ kind: "vendor", enabled: true })}
                  onRevertVendor={requestRevertVendorEditor}
                />
              )}

              {page === "analytics" && (
                <UsagePage
                  usage={analyticsUsage}
                  query={usageQuery}
                  onQueryChange={(next) => {
                    setUsageQuery(next);
                    void run("usage", () => refreshAnalyticsUsage(next));
                  }}
                  onRefreshUsage={() => void run("usage", async () => {
                    await Promise.all([refreshUsage(), refreshAnalyticsUsage(usageQuery)]);
                  })}
                  busy={busy}
                />
              )}

              {page === "inspector" && (
                <LogsPage
                  logs={logs}
                  routerActive={routerActive}
                  onRefreshLogs={() => run("logs", refreshLogs)}
                  onLoadOlderLogs={loadOlderLogs}
                  busy={busy}
                  filterState={logsFilterState}
                  onFilterChange={updateLogsFilterState}
                  vendorOptions={logVendorOptions}
                  modelOptions={logModelOptions}
                />
              )}

              {page === "inbox" && (
                <InboxPage
                  state={inboxState}
                  onStateChange={setInboxState}
                  onOpenSettings={() => {
                    setSettingsFocusSection("agent-inbox-settings");
                    navigateTo("application");
                  }}
                />
              )}

              {page === "application" && (
                <AppSettingsPage
                  app={draft.app}
                  effectiveUiScalePercent={effectiveUiScalePercent}
                  appVersion={appVersion}
                  updateState={updateState}
                  updateBusy={updateBusy}
                  onSetAppSetting={setAppSetting}
                  onCheckUpdate={checkAppUpdate}
                  onDownloadUpdate={downloadAppUpdate}
                  onPauseUpdate={pauseAppUpdate}
                  onInstallUpdate={installAppUpdate}
                  onOpenRepo={() => void openRepo()}
                  dataDirState={dataDirState}
                  onChangeDataDir={requestChangeDataDir}
                  onOpenDataDir={() => void openDataDir()}
                  busy={busy}
                  inboxState={inboxState}
                  onInboxStateChange={setInboxState}
                  focusSectionId={settingsFocusSection}
                  onFocusSectionHandled={() => setSettingsFocusSection(null)}
                />
              )}
            </div>
        </div>
      </main>

      <VendorPresetDialog
        open={presetPickerOpen}
        onOpenChange={setPresetPickerOpen}
        onSelectPreset={addVendorFromPreset}
      />

      <Dialog open={modal?.type === "delete"} onOpenChange={(open) => { if (!open) setModal(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete vendor</DialogTitle>
            <DialogDescription>This removes the vendor immediately.</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setModal(null)}>
              Cancel
            </Button>
            <Button variant="destructive" onClick={confirmRemoveVendor}>
              Delete
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={modal?.type === "deleteVendorModel"} onOpenChange={(open) => { if (!open) setModal(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete model</DialogTitle>
            <DialogDescription>This removes the model from the current vendor draft.</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setModal(null)}>
              Cancel
            </Button>
            <Button variant="destructive" onClick={confirmRemoveVendorEditorModel}>
              Delete
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AddVendorModelsDialog
        open={modal?.type === "addVendorModels"}
        models={modal?.type === "addVendorModels" ? modal.models : []}
        onConfirm={confirmAddVendorModels}
        onCancel={() => setModal(null)}
      />

      <Dialog open={modal?.type === "revertVendor"} onOpenChange={(open) => { if (!open) setModal(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Revert vendor changes</DialogTitle>
            <DialogDescription>Revert all unsaved changes for this vendor?</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setModal(null)}>
              Cancel
            </Button>
            <Button variant="destructive" onClick={confirmRevertVendorEditor}>
              Revert
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={modal?.type === "discardVendor"}
        onOpenChange={(open) => {
          if (!open) {
            pendingDiscardActionRef.current = null;
            setModal(null);
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Discard unsaved changes?</DialogTitle>
            <DialogDescription>
              Leaving or switching provider will discard unsaved edits to{" "}
              {vendorEditorDraft?.name || "this provider"}.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => {
                pendingDiscardActionRef.current = null;
                setModal(null);
              }}
            >
              Keep editing
            </Button>
            <Button variant="destructive" onClick={confirmDiscardVendorDrawer}>
              Discard
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={modal?.type === "enableThinking"} onOpenChange={(open) => { if (!open) setModal(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Enable thinking mode</DialogTitle>
            <DialogDescription>
              This only works for models served by a vLLM endpoint that supports the{" "}
              <code className="rounded-xs bg-muted px-1 font-mono">chat_template_kwargs.enable_thinking</code> parameter.
            </DialogDescription>
          </DialogHeader>
          <p className="text-sm text-muted-foreground">
            For any other model or deployment, keep it off: the parameter is ignored or rejected by the upstream.
          </p>
          <DialogFooter>
            <Button variant="outline" onClick={() => setModal(null)}>
              Cancel
            </Button>
            <Button onClick={confirmEnableThinking}>Enable</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={modal?.type === "dirtyToggle"} onOpenChange={(open) => { if (!open) setModal(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Unsaved changes</DialogTitle>
            <DialogDescription>
              {modal?.type === "dirtyToggle" &&
                (modal.target.kind === "vendor"
                  ? `You have unsaved changes to ${vendorEditorDraft?.name || "this provider"}. Save them and ${
                      modal.enabled ? "enable" : "disable"
                    } this provider?`
                  : `You have unsaved changes. Save them and ${modal.enabled ? "enable" : "disable"} ${
                      getVendorModels(vendorEditorDraft)[modal.target.modelIndex]?.id || "this model"
                    }?`)}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setModal(null)}>
              Cancel
            </Button>
            <Button onClick={confirmDirtyToggle}>
              {modal?.type === "dirtyToggle" && modal.enabled ? "Save & Enable" : "Save & Disable"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={modal?.type === "validation"} onOpenChange={(open) => { if (!open) setModal(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{modal?.type === "validation" ? modal.title : ""}</DialogTitle>
            {modal?.type === "validation" && modal.description && <DialogDescription>{modal.description}</DialogDescription>}
          </DialogHeader>
          {modal?.type === "validation" && (
            <ul className="flex max-h-72 list-disc flex-col gap-1.5 overflow-y-auto pl-5 text-xs text-muted-foreground marker:text-destructive">
              {modal.issues.map((issue, index) => (
                <li key={`${index}-${issue}`}>{issue}</li>
              ))}
            </ul>
          )}
          <DialogFooter>
            <Button onClick={() => setModal(null)}>OK</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={modal?.type === "reloadConfig"} onOpenChange={(open) => { if (!open) setModal(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Reload config</DialogTitle>
            <DialogDescription>
              The config file was changed outside the GUI. Reloading will replace
              unsaved edits in this window with the on-disk values
              {routerActive ? ", and the Router will be restarted to apply them." : "."}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setModal(null)}>Cancel</Button>
            <Button onClick={() => void confirmReloadConfig()}>Reload</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={modal?.type === "changeDataDirMenu"} onOpenChange={(open) => { if (!open) setModal(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Change data directory</DialogTitle>
            <DialogDescription>
              Choose a new folder for config, logs, and usage data, or restore the default location.
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-2 text-xs">
            <div className="r-child border border-border bg-muted/35 px-3 py-2">
              <span className="block text-[10px] font-semibold tracking-wide text-muted-foreground uppercase">Current</span>
              <span className="mt-0.5 block break-all font-mono text-foreground">{dataDirState?.dataDir || ""}</span>
            </div>
            <div className="r-child border border-border bg-muted/35 px-3 py-2">
              <span className="block text-[10px] font-semibold tracking-wide text-muted-foreground uppercase">Default</span>
              <span className="mt-0.5 block break-all font-mono text-muted-foreground">{dataDirState?.defaultDataDir || ""}</span>
            </div>
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setModal(null)}>
              Cancel
            </Button>
            <Button variant="outline" onClick={requestResetDataDir}>
              Restore default
            </Button>
            <Button
              onClick={() => {
                setModal(null);
                void pickNewDataDir();
              }}
            >
              Choose folder…
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={modal?.type === "changeDataDir"} onOpenChange={(open) => { if (!open) setModal(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {modal?.type === "changeDataDir" && modal.isReset ? "Restore default data directory" : "Move the data directory"}
            </DialogTitle>
            <DialogDescription>
              Heimdall will stop the Router, copy the config, logs and usage data to the
              destination, then restart from there.
            </DialogDescription>
          </DialogHeader>
          <p className="break-all r-child border border-border bg-muted/40 px-3 py-2 font-mono text-[12px]">
            {modal?.type === "changeDataDir" ? modal.target : ""}
          </p>
          <DialogFooter>
            <Button variant="outline" onClick={() => setModal(null)}>
              Cancel
            </Button>
            <Button onClick={() => void confirmChangeDataDir()}>
              Move and restart
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={modal?.type === "close"} onOpenChange={(open) => { if (!open) void cancelWindowClose(); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Close {appName}</DialogTitle>
          </DialogHeader>
          <div className="flex items-start gap-3.5">
            <div className="flex size-10 shrink-0 items-center justify-center rounded-full bg-warning-soft text-warning">
              <XCircle size={20} />
            </div>
            <div className="flex flex-col gap-1 text-sm text-muted-foreground">
              <p>Keep Router available from the system tray or menu bar, or exit and stop it now.</p>
              <span>Tray keeps Heimdall one double-click away.</span>
              <span>Exit stops the local Router process before closing.</span>
            </div>
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => void cancelWindowClose()}>
              Cancel
            </Button>
            <Button variant="outline" onClick={() => void quitAndStopRouter()}>
              Exit and stop Router
            </Button>
            <Button autoFocus onClick={() => void hideWindowToTray()}>
              Keep running in tray
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <RemoteNotificationDialog
        open={modal === null && activeNotification !== null}
        notification={activeNotification}
        totalCount={remainingCount}
        busy={notificationBusy}
        onDismiss={dismissNotification}
        onSnooze={snoozeNotification}
      />

      <Toaster theme={draft.app.theme} />
    </div>
    </TooltipProvider>
    </MotionConfig>
  );
}
