import { join } from "node:path";
import { z } from "zod";
import type { Logger } from "../../src/shared/logger.ts";
import {
  isValidHttpsUrl,
  parseRemoteNotifications,
  selectActiveNotifications,
  type NotificationSeverity,
  type RemoteNotificationAction,
  type RemoteNotificationItem,
  type RemoteNotificationsData,
} from "../../src/shared/notifications-schema.ts";
import {
  GIST_OWNER,
  NOTIFICATIONS_GIST_FILENAME,
  NOTIFICATIONS_GIST_ID,
  buildGistRawUrl,
  fetchRemoteJson,
  isPlaceholderGistValue,
  readJsonCache,
  resolveRemoteSourceUrl,
  writeJsonCacheAtomic,
} from "../../src/shared/remote-sources.ts";

export const NOTIFICATIONS_CACHE_FILENAME = "notifications-cache.json";
export const NOTIFICATIONS_STATE_FILENAME = "notifications-state.json";
export const NOTIFICATIONS_REMOTE_URL = buildGistRawUrl(
  GIST_OWNER,
  NOTIFICATIONS_GIST_ID,
  NOTIFICATIONS_GIST_FILENAME,
);
export const NOTIFICATIONS_REFRESH_INTERVAL_MS = 6 * 60 * 60 * 1000;
export const NOTIFICATIONS_WINDOW_REFRESH_COOLDOWN_MS = 15 * 60 * 1000;
const NOTIFICATIONS_FETCH_TIMEOUT_MS = 8000;
const MAX_PERSISTED_DISMISSED_IDS = 500;

export interface ClientNotification {
  id: string;
  title: string;
  body: string;
  severity: NotificationSeverity;
  dismissible: boolean;
  publishedAt?: string;
  action?: RemoteNotificationAction;
}

export interface NotificationFeedState {
  notifications: ClientNotification[];
  totalCount: number;
}

const persistedStateSchema = z.object({
  dismissedIds: z.array(z.string().min(1)).default([]),
  lastCheckedAt: z.string().optional(),
});
type PersistedNotificationState = z.infer<typeof persistedStateSchema>;

export function resolveNotificationsRemoteUrl(): string {
  return resolveRemoteSourceUrl("HEIMDALL_NOTIFICATIONS_URL", NOTIFICATIONS_REMOTE_URL);
}

function parsePersistedState(value: unknown): PersistedNotificationState {
  const result = persistedStateSchema.safeParse(value);
  if (!result.success) {
    return { dismissedIds: [] };
  }
  return result.data;
}

function toClientNotification(item: RemoteNotificationItem): ClientNotification {
  return {
    id: item.id,
    title: item.title,
    body: item.body,
    severity: item.severity,
    dismissible: item.dismissible,
    ...(item.publishedAt ? { publishedAt: item.publishedAt } : {}),
    ...(item.action ? { action: item.action } : {}),
  };
}

export function buildMockNotificationsData(mode: string): RemoteNotificationsData | null {
  const normalized = String(mode || "").trim().toLowerCase();
  if (!normalized || normalized === "0" || normalized === "false") {
    return null;
  }
  const isCriticalOnly = normalized === "critical";
  const nowIso = new Date().toISOString();
  const notifications: RemoteNotificationItem[] = [
    {
      id: "mock-critical-notice",
      title: "Important routing notice (Preview)",
      body: "This is a high-priority in-app modal notification preview.\n\nRemote notifications can alert installed users about service incidents, breaking upstream changes, or urgent updates without shipping a new installer.",
      severity: "critical",
      dismissible: true,
      publishedAt: nowIso,
      action: {
        label: "Open Heimdall Repo",
        url: "https://github.com/landfallbox/heimdall",
      },
    },
  ];
  if (!isCriticalOnly) {
    notifications.push({
      id: "mock-info-notice",
      title: "Model catalog synced from Gist (Preview)",
      body: "Secondary announcement in the queue.\n\nAfter acknowledging the first dialog, the next unread announcement appears cleanly.",
      severity: "info",
      dismissible: true,
      publishedAt: nowIso,
    });
  }
  return {
    schemaVersion: 1,
    updatedAt: nowIso,
    notifications,
  };
}

type NotificationLogger = Pick<Logger, "info" | "warn">;

export interface NotificationManagerOptions {
  dataDir: string;
  appVersion: string;
  platform: string;
  url?: string;
  intervalMs?: number;
  mockMode?: string;
  logger?: NotificationLogger;
  now?: () => number;
  openExternal?: (url: string) => Promise<void>;
  onChange?: (state: NotificationFeedState) => void;
}

export function createNotificationManager({
  dataDir,
  appVersion,
  platform,
  url,
  intervalMs = NOTIFICATIONS_REFRESH_INTERVAL_MS,
  mockMode = "",
  logger,
  now = () => Date.now(),
  openExternal,
  onChange,
}: NotificationManagerOptions) {
  const cachePath = join(dataDir, NOTIFICATIONS_CACHE_FILENAME);
  const statePath = join(dataDir, NOTIFICATIONS_STATE_FILENAME);
  const resolvedMockData = buildMockNotificationsData(mockMode);

  let cachedData: RemoteNotificationsData | null = resolvedMockData;
  let persistedState: PersistedNotificationState = { dismissedIds: [] };
  const sessionSnoozedIds = new Set<string>();
  let lastCheckedMs = 0;
  let lastSignature = "";
  let refreshTimer: NodeJS.Timeout | null = null;
  let inFlightRefresh: Promise<NotificationFeedState> | null = null;
  let disposed = false;

  function loadPersistedFromDisk(): void {
    if (!resolvedMockData) {
      cachedData = readJsonCache(cachePath, parseRemoteNotifications);
    }
    persistedState = readJsonCache(statePath, parsePersistedState) ?? { dismissedIds: [] };
  }

  function savePersistedState(): void {
    const trimmedIds = persistedState.dismissedIds.slice(-MAX_PERSISTED_DISMISSED_IDS);
    persistedState = { ...persistedState, dismissedIds: trimmedIds };
    writeJsonCacheAtomic(statePath, persistedState);
  }

  function computeState(): NotificationFeedState {
    const active = selectActiveNotifications(cachedData, {
      appVersion,
      platform,
      nowMs: now(),
      dismissedIds: persistedState.dismissedIds,
      snoozedIds: sessionSnoozedIds,
    }).map(toClientNotification);

    return {
      notifications: active,
      totalCount: active.length,
    };
  }

  function emitIfChanged(force = false): NotificationFeedState {
    const next = computeState();
    const signature = JSON.stringify(next);
    if (force || signature !== lastSignature) {
      lastSignature = signature;
      onChange?.(next);
    }
    return next;
  }

  async function refresh(): Promise<NotificationFeedState> {
    if (resolvedMockData) {
      return emitIfChanged();
    }
    if (inFlightRefresh) {
      return inFlightRefresh;
    }

    const targetUrl = url ?? resolveNotificationsRemoteUrl();
    if (isPlaceholderGistValue(targetUrl)) {
      return computeState();
    }

    inFlightRefresh = (async () => {
      try {
        const fetched = await fetchRemoteJson(targetUrl, parseRemoteNotifications, {
          timeoutMs: NOTIFICATIONS_FETCH_TIMEOUT_MS,
          label: "Notifications",
        });
        if (disposed) {
          return computeState();
        }
        lastCheckedMs = now();
        // 即使内容相同也更新 lastCheckedAt，但只有清单变更时才覆写缓存文件，避免无意义磁盘写。
        if (!cachedData || JSON.stringify(cachedData) !== JSON.stringify(fetched)) {
          cachedData = fetched;
          writeJsonCacheAtomic(cachePath, fetched);
          logger?.info("notifications_remote_updated", {
            updatedAt: fetched.updatedAt,
            count: fetched.notifications.length,
          });
        }
        return emitIfChanged();
      } catch (error) {
        logger?.warn("notifications_remote_failed", {
          error: (error as Error).message || String(error),
        });
        return computeState();
      } finally {
        inFlightRefresh = null;
      }
    })();

    return inFlightRefresh;
  }

  function initialize(): NotificationFeedState {
    loadPersistedFromDisk();
    const initial = emitIfChanged(true);
    if (!resolvedMockData) {
      void refresh();
      if (intervalMs > 0) {
        refreshTimer = setInterval(() => {
          void refresh();
        }, intervalMs);
        refreshTimer.unref?.();
      }
    }
    return initial;
  }

  async function refreshIfStale(cooldownMs = NOTIFICATIONS_WINDOW_REFRESH_COOLDOWN_MS): Promise<NotificationFeedState> {
    if (resolvedMockData) {
      return computeState();
    }
    if (lastCheckedMs > 0 && now() - lastCheckedMs < cooldownMs) {
      return computeState();
    }
    return refresh();
  }

  function dismiss(id: string): NotificationFeedState {
    const cleanId = String(id || "").trim();
    if (!cleanId) {
      return computeState();
    }
    sessionSnoozedIds.delete(cleanId);
    if (!persistedState.dismissedIds.includes(cleanId)) {
      persistedState = {
        ...persistedState,
        dismissedIds: [...persistedState.dismissedIds, cleanId],
      };
      try {
        savePersistedState();
      } catch (error) {
        logger?.warn("notifications_state_save_failed", {
          error: (error as Error).message || String(error),
        });
      }
    }
    return emitIfChanged();
  }

  function snooze(id: string): NotificationFeedState {
    const cleanId = String(id || "").trim();
    if (!cleanId) {
      return computeState();
    }
    const target = cachedData?.notifications.find((item) => item.id === cleanId);
    if (target && !target.dismissible) {
      return computeState();
    }
    sessionSnoozedIds.add(cleanId);
    return emitIfChanged();
  }

  function resetSessionSnooze(): NotificationFeedState {
    if (sessionSnoozedIds.size === 0) {
      return computeState();
    }
    sessionSnoozedIds.clear();
    return emitIfChanged();
  }

  async function openAction(id: string): Promise<{ ok: boolean }> {
    const cleanId = String(id || "").trim();
    const item = cachedData?.notifications.find((entry) => entry.id === cleanId);
    const actionUrl = item?.action?.url;
    if (!actionUrl || !isValidHttpsUrl(actionUrl) || !openExternal) {
      return { ok: false };
    }
    try {
      await openExternal(actionUrl);
      return { ok: true };
    } catch {
      return { ok: false };
    }
  }

  function dispose(): void {
    disposed = true;
    if (refreshTimer) {
      clearInterval(refreshTimer);
      refreshTimer = null;
    }
  }

  return {
    initialize,
    refresh,
    refreshIfStale,
    getActiveState: computeState,
    dismiss,
    snooze,
    resetSessionSnooze,
    openAction,
    dispose,
  };
}
