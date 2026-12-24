import { useEffect, useRef, useState } from "react";
import { applyModelInfo } from "../../src/shared/model-info.ts";
import { applyRemotePricing } from "../../src/shared/usage.ts";
import { DEFAULT_LOGS_FILTER, logLineMatchesFilter, toLogFilter, type LogsFilterState } from "./app-model.ts";
import { getDesktopApi } from "./desktop-api.ts";
import type { LogPage, NotificationFeedState, UpdateState, UsageQueryOptions, UsageSummary } from "./types.ts";

const PRICING_CACHE_POLL_MS = 5 * 60 * 1000;

const defaultUpdateState: UpdateState = {
  status: "unsupported",
  supported: false,
  currentVersion: "",
  availableVersion: "",
  releaseName: "",
  releaseNotes: "",
  progress: null,
  error: "",
  lastCheckedAt: "",
};

const LOG_PAGE_LIMIT = 200;
const LOG_LINES_HARD_CAP = 1500;

export function useLogsController({ busy, run, active }: { busy: string; run: (name: string, action: () => Promise<void>) => Promise<void>; active: boolean }) {
  const [logs, setLogs] = useState<LogPage>({ dir: "", lines: [], nextCursor: null, hasMore: false });
  const [filterState, setFilterState] = useState<LogsFilterState>(DEFAULT_LOGS_FILTER);

  const filterRef = useRef(filterState);
  useEffect(() => {
    filterRef.current = filterState;
  }, [filterState]);

  function appendLines(newLines: string[]) {
    if (newLines.length === 0) {
      return;
    }
    setLogs((current) => {
      const merged = [...current.lines, ...newLines];
      return {
        ...current,
        lines: merged.length > LOG_LINES_HARD_CAP ? merged.slice(merged.length - LOG_LINES_HARD_CAP) : merged,
      };
    });
  }

  async function refreshLogs() {
    const result = await getDesktopApi().readLogs({ limit: LOG_PAGE_LIMIT, ...toLogFilter(filterRef.current) });
    setLogs({ dir: result.dir, lines: result.lines, nextCursor: result.nextCursor, hasMore: result.hasMore });
  }

  async function loadOlderLogs() {
    if (!logs.hasMore || busy === "olderLogs") {
      return;
    }

    await run("olderLogs", async () => {
      const result = await getDesktopApi().readLogs({ limit: LOG_PAGE_LIMIT, cursor: logs.nextCursor, ...toLogFilter(filterRef.current) });
      setLogs((current) => ({
        dir: result.dir || current.dir,
        lines: [...result.lines, ...current.lines],
        nextCursor: result.nextCursor,
        hasMore: result.hasMore,
      }));
    });
  }

  // 过滤条件变化 → 视图重置到最新匹配项（spec §4）
  async function updateFilterState(next: LogsFilterState) {
    setFilterState(next);
    filterRef.current = next;
    await run("logs", async () => {
      const result = await getDesktopApi().readLogs({ limit: LOG_PAGE_LIMIT, ...toLogFilter(next) });
      setLogs({ dir: result.dir, lines: result.lines, nextCursor: result.nextCursor, hasMore: result.hasMore });
    });
  }

  // 仅 Logs 页挂载时订阅 follow 流；推送原始行，按当前过滤状态客户端过滤后始终追加
  useEffect(() => {
    if (!active) {
      return;
    }
    const unsubscribe = getDesktopApi().onLogsAppended?.((event) => {
      const matched = event.lines.filter((line) => logLineMatchesFilter(line, toLogFilter(filterRef.current)));
      if (matched.length === 0) {
        return;
      }
      appendLines(matched);
    });
    return () => {
      if (typeof unsubscribe === "function") {
        unsubscribe();
      }
    };
  }, [active]);

  return {
    logs,
    refreshLogs,
    loadOlderLogs,
    filterState,
    updateFilterState,
  };
}

export function useUsageController() {
  const [usage, setUsage] = useState<UsageSummary | null>(null);
  const [analyticsUsage, setAnalyticsUsage] = useState<UsageSummary | null>(null);

  async function refreshUsage() {
    const result = await getDesktopApi().readUsageSummary();
    setUsage(result);
  }

  async function refreshAnalyticsUsage(options: UsageQueryOptions = { range: "30d" }) {
    const result = await getDesktopApi().readUsageSummary(options);
    setAnalyticsUsage(result);
  }

  return { usage, analyticsUsage, refreshUsage, refreshAnalyticsUsage };
}

export function usePricingCache() {
  const [pricingUpdatedAt, setPricingUpdatedAt] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    let lastUpdatedAt: string | null = null;

    async function refreshPricingCache() {
      try {
        const result = await getDesktopApi().loadPricingCache();
        const data = result?.data;
        if (!active || !data || !data.updatedAt || data.updatedAt === lastUpdatedAt) {
          return;
        }
        lastUpdatedAt = data.updatedAt;
        applyRemotePricing(data);
        setPricingUpdatedAt(data.updatedAt);
      } catch {
        // Best-effort: the built-in catalogs stay available when the cache is missing or invalid.
      }
    }

    void refreshPricingCache();
    const timer = window.setInterval(() => {
      void refreshPricingCache();
    }, PRICING_CACHE_POLL_MS);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, []);

  return { pricingUpdatedAt };
}

export function useModelInfoCache() {
  const [modelInfoUpdatedAt, setModelInfoUpdatedAt] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    let lastUpdatedAt: string | null = null;
    // Same-day catalog changes keep the same updatedAt date, so the model
    // content is fingerprinted as well to pick them up.
    let lastModelsFingerprint: string | null = null;

    async function refreshModelInfoCache() {
      try {
        const result = await getDesktopApi().loadModelInfoCache();
        const data = result?.data;
        if (!active || !data || !data.updatedAt) {
          return;
        }
        const modelsFingerprint = JSON.stringify(data.models);
        if (data.updatedAt === lastUpdatedAt && modelsFingerprint === lastModelsFingerprint) {
          return;
        }
        lastUpdatedAt = data.updatedAt;
        lastModelsFingerprint = modelsFingerprint;
        applyModelInfo(data);
        setModelInfoUpdatedAt(data.updatedAt);
      } catch {
        // Best-effort: the built-in model info stays available when the cache is missing or invalid.
      }
    }

    void refreshModelInfoCache();
    const timer = window.setInterval(() => {
      void refreshModelInfoCache();
    }, PRICING_CACHE_POLL_MS);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, []);

  return { modelInfoUpdatedAt };
}

export type UpdateActionBusy = "" | "check" | "download" | "pause" | "install";

export function useUpdateController({ run, setToast }: { run: (name: string, action: () => Promise<void>) => Promise<void>; setToast: (toast: string, kind?: "info" | "error") => void }) {
  const [updateState, setUpdateState] = useState<UpdateState>(defaultUpdateState);
  const [updateBusy, setUpdateBusy] = useState<UpdateActionBusy>("");
  const updateStateRef = useRef<UpdateState>(defaultUpdateState);
  const downloadInFlightRef = useRef(false);

  function syncUpdateState(next: UpdateState) {
    updateStateRef.current = next;
    setUpdateState(next);
  }

  useEffect(() => {
    const api = getDesktopApi();
    void api.getUpdateState?.().then((state) => {
      if (state) {
        syncUpdateState(state);
      }
    }).catch(() => null);

    const unsubscribe = api.onUpdateState?.((state) => {
      if (state) {
        syncUpdateState(state);
        if (state.status === "downloading" || state.status === "paused" || state.status === "downloaded") {
          setUpdateBusy((current) => (current === "download" ? "" : current));
        }
      }
    });

    return typeof unsubscribe === "function" ? unsubscribe : undefined;
  }, []);

  async function checkAppUpdate() {
    if (updateBusy === "check" || updateStateRef.current.status === "downloading" || updateStateRef.current.status === "checking") {
      return;
    }
    const wasPaused = updateStateRef.current.status === "paused";
    const previousVersion = updateStateRef.current.availableVersion;
    setUpdateBusy("check");
    try {
      const state = await getDesktopApi().checkForUpdates({ manual: true });
      syncUpdateState(state);
      if (state?.error) {
        setToast(state.error, "error");
      } else if (wasPaused && state?.status === "paused") {
        const version = state.availableVersion || previousVersion;
        setToast(version ? `v${version} is still the latest version. Resume download when ready.` : "No newer version found. Resume download when ready.");
      } else {
        const isError = state?.status === "error";
        setToast(updateToastForState(state, "Update check completed."), isError ? "error" : "info");
      }
    } catch (error) {
      setToast(error instanceof Error ? error.message : String(error), "error");
    } finally {
      setUpdateBusy((current) => (current === "check" ? "" : current));
    }
  }

  async function downloadAppUpdate() {
    if (downloadInFlightRef.current || updateStateRef.current.status === "downloading" || updateBusy === "pause" || updateBusy === "check") {
      return;
    }
    downloadInFlightRef.current = true;
    setUpdateBusy((current) => current || "download");
    try {
      const state = await getDesktopApi().downloadUpdate();
      syncUpdateState(state);
      if (state?.status === "paused") {
        return;
      }
      if (state?.status === "downloaded" || state?.status === "error" || !state?.supported) {
        const isError = state?.status === "error";
        setToast(updateToastForState(state, "Update download started."), isError ? "error" : "info");
      }
    } catch (error) {
      setToast(error instanceof Error ? error.message : String(error), "error");
    } finally {
      downloadInFlightRef.current = false;
      setUpdateBusy((current) => (current === "download" ? "" : current));
    }
  }

  async function pauseAppUpdate() {
    if (updateBusy === "pause" || updateStateRef.current.status !== "downloading") {
      return;
    }
    setUpdateBusy("pause");
    try {
      const state = await getDesktopApi().pauseUpdate();
      syncUpdateState(state);
      if (state?.status === "paused") {
        setToast("Update download paused.");
      } else if (state?.status === "available") {
        setToast("Update download cancelled.");
      } else if (state?.status === "error") {
        setToast(state.error || "Failed to pause update.", "error");
      }
    } catch (error) {
      setToast(error instanceof Error ? error.message : String(error), "error");
    } finally {
      setUpdateBusy((current) => (current === "pause" ? "" : current));
    }
  }

  async function installAppUpdate() {
    await run("updateInstall", async () => {
      const state = await getDesktopApi().installUpdate();
      syncUpdateState(state);
      const isError = state?.status === "error";
      setToast(updateToastForState(state, "Installing update."), isError ? "error" : "info");
    });
  }

  return { updateState, updateBusy, checkAppUpdate, downloadAppUpdate, pauseAppUpdate, installAppUpdate };
}

export function useNotificationsController({ setToast }: { setToast: (toast: string, kind?: "info" | "error") => void }) {
  const [feedState, setFeedState] = useState<NotificationFeedState>({ notifications: [], totalCount: 0 });
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let active = true;
    const api = getDesktopApi();
    const unsubscribe = api.onNotificationsUpdated?.((nextState) => {
      if (active && nextState) {
        setFeedState(nextState);
      }
    });

    void api.getNotifications?.().then((state) => {
      if (active && state) {
        setFeedState(state);
      }
    }).catch(() => null);

    return () => {
      active = false;
      if (typeof unsubscribe === "function") {
        unsubscribe();
      }
    };
  }, []);

  async function dismissNotification(id: string) {
    setBusy(true);
    try {
      const next = await getDesktopApi().dismissNotification(id);
      setFeedState(next);
    } catch {
      setToast("Could not update notification state.", "error");
    } finally {
      setBusy(false);
    }
  }

  async function snoozeNotification(id: string) {
    setBusy(true);
    try {
      const next = await getDesktopApi().snoozeNotification(id);
      setFeedState(next);
    } catch {
      setToast("Could not close notification.", "error");
    } finally {
      setBusy(false);
    }
  }

  async function openNotificationAction(id: string) {
    try {
      const result = await getDesktopApi().openNotificationAction(id);
      if (!result.ok) {
        setToast("Could not open the link.", "error");
      }
    } catch {
      setToast("Could not open the link.", "error");
    }
  }

  return {
    activeNotification: feedState.notifications[0] ?? null,
    remainingCount: feedState.totalCount,
    notificationBusy: busy,
    dismissNotification,
    snoozeNotification,
    openNotificationAction,
  };
}

function updateToastForState(updateState: UpdateState, fallback: string): string {
  if (!updateState) {
    return fallback;
  }
  if (!updateState.supported) {
    return updateState.error || "Updates are available only in supported packaged builds.";
  }
  if (updateState.status === "available") {
    return `Version ${updateState.availableVersion} is available.`;
  }
  if (updateState.status === "paused") {
    return "Update download paused.";
  }
  if (updateState.status === "downloaded") {
    return "Update downloaded. Restart to update.";
  }
  if (updateState.status === "installed") {
    return "Mock update install completed.";
  }
  if (updateState.status === "not-available") {
    return "You are up to date.";
  }
  if (updateState.status === "error") {
    return updateState.error || "Update failed.";
  }
  return fallback;
}
