import electron from "electron";
import type { MenuItemConstructorOptions, Tray as TrayType } from "electron";
import type { HealthState, RouterActionResult, UpdateState } from "../src/types.ts";

const { Menu, nativeImage, Notification, Tray } = electron;
const REFRESH_INTERVAL_MS = 15000;

interface TrayStatus {
  label: string;
  detail: string;
  isRouterActive: boolean;
}

interface TrayControllerOptions {
  createAppIcon: () => ReturnType<typeof nativeImage.createFromPath> | null;
  downloadUpdate: () => Promise<unknown>;
  getHealth: () => Promise<HealthState | null>;
  getUpdateState: () => UpdateState;
  installUpdate: () => Promise<unknown>;
  isQuitting: () => boolean;
  openLogFile: () => Promise<unknown>;
  pauseUpdate: () => Promise<unknown>;
  quitApplication: () => void;
  restartRouter: () => Promise<RouterActionResult>;
  showMainWindow: () => void;
  startRouter: () => Promise<RouterActionResult>;
  stopRouter: () => Promise<RouterActionResult>;
  getInboxMenuInfo?: () => { count: number; capsuleEnabled: boolean };
  toggleInboxPopup?: () => void;
  toggleInboxCapsule?: () => Promise<unknown>;
  clearInbox?: () => Promise<unknown>;
}

export function buildTrayUpdateMenuItems(
  updateState: UpdateState,
  actions: {
    onDownload: () => void;
    onPause: () => void;
    onInstall: () => void;
  },
): MenuItemConstructorOptions[] {
  const percent = Math.round(Number(updateState.progress?.percent || 0));
  if (updateState.status === "available") {
    return [
      { type: "separator" },
      { label: `Download update ${updateState.availableVersion}`, click: actions.onDownload },
    ];
  }
  if (updateState.status === "downloading") {
    return [
      { type: "separator" },
      { label: `Pause update download (${percent}%)`, click: actions.onPause },
    ];
  }
  if (updateState.status === "paused") {
    return [
      { type: "separator" },
      { label: `Resume update ${updateState.availableVersion} (${percent}%)`, click: actions.onDownload },
    ];
  }
  if (updateState.status === "checking" && updateState.availableVersion && updateState.progress !== null) {
    return [
      { type: "separator" },
      { label: `Checking updates (${percent}% paused)…`, enabled: false },
    ];
  }
  if (updateState.status === "downloaded") {
    return [
      { type: "separator" },
      { label: `Install update ${updateState.availableVersion}`, click: actions.onInstall },
    ];
  }
  return [];
}

export function createTrayController({
  createAppIcon,
  downloadUpdate,
  getHealth,
  getUpdateState,
  installUpdate,
  isQuitting,
  openLogFile,
  pauseUpdate,
  quitApplication,
  restartRouter,
  showMainWindow,
  startRouter,
  stopRouter,
  getInboxMenuInfo,
  toggleInboxPopup,
  toggleInboxCapsule,
  clearInbox,
}: TrayControllerOptions) {
  let tray: TrayType | null = null;
  let refreshTimer: NodeJS.Timeout | null = null;
  let busyAction = "";
  let status: TrayStatus = { label: "Checking", detail: "", isRouterActive: false };

  function showNotification(title: string, body: string) {
    if (Notification.isSupported()) {
      new Notification({ title, body: String(body || "") }).show();
    }
  }

  function updateMenu() {
    if (!tray) {
      return;
    }

    const updateState = getUpdateState();
    const items: MenuItemConstructorOptions[] = [
      { label: `Current status: ${status.label}`, enabled: false },
      { type: "separator" },
      { label: "Open Heimdall", click: showMainWindow },
      { label: "Open Logs", click: () => void openLogFile().catch((error: unknown) => showNotification("Heimdall", (error as Error).message || String(error))) },
    ];

    if (busyAction) {
      items.push({ label: busyAction, enabled: false });
    } else if (status.isRouterActive) {
      items.push(
        { label: "Stop Router", click: () => void runRouterAction("Stopping Router...", stopRouter, "Heimdall failed to stop") },
        { label: "Restart Router", click: () => void runRouterAction("Restarting Router...", restartRouter, "Heimdall failed to restart", "Heimdall restart issue") },
      );
    } else {
      items.push({ label: "Start Router", click: () => void runRouterAction("Starting Router...", startRouter, "Heimdall failed to start", "Heimdall startup issue") });
    }

    items.push(
      ...buildTrayUpdateMenuItems(updateState, {
        onDownload: () => void runUpdateDownload(),
        onPause: () => void runUpdatePause(),
        onInstall: () => void runUpdateInstall(),
      }),
    );

    if (getInboxMenuInfo && toggleInboxPopup && toggleInboxCapsule && clearInbox) {
      const inbox = getInboxMenuInfo();
      items.push(
        { type: "separator" },
        { label: inbox.count > 0 ? `弹出快捷列表 (${inbox.count})` : "弹出快捷列表", click: () => toggleInboxPopup() },
        { label: inbox.capsuleEnabled ? "隐藏悬浮胶囊" : "显示悬浮胶囊", click: () => void toggleInboxCapsule() },
        { label: "清空待处理会话", enabled: inbox.count > 0, click: () => void clearInbox() },
      );
    }

    items.push(
      { type: "separator" },
      { label: "Exit", click: () => void quitApplication() },
    );

    const routerState = status.isRouterActive ? "Running" : "Stopped";
    tray.setToolTip(`heimdall: ${routerState}${status.detail ? `\n${status.detail}` : ""}`);
    tray.setContextMenu(Menu.buildFromTemplate(items));
  }

  function create(): TrayType {
    if (tray) {
      return tray;
    }

    tray = new Tray(createAppIcon() || createFallbackIcon());
    tray.on("double-click", showMainWindow);
    updateMenu();

    refreshTimer = setInterval(() => {
      void refreshStatus(null, { notifyOnUnexpectedStop: true });
    }, REFRESH_INTERVAL_MS);
    refreshTimer.unref?.();
    return tray;
  }

  function setConfigurationIssue(detail: string) {
    status = { label: "Stopped", detail, isRouterActive: false };
    updateMenu();
  }

  async function refreshStatus(health: HealthState | null = null, { notifyOnUnexpectedStop = false }: { notifyOnUnexpectedStop?: boolean } = {}): Promise<HealthState | null> {
    if (!tray) {
      return health;
    }

    const nextHealth = health || (await getHealth());
    const nextStatus = statusFromHealth(nextHealth);
    if (notifyOnUnexpectedStop && status.isRouterActive && !nextStatus.isRouterActive && !isQuitting()) {
      showNotification("Heimdall stopped", nextStatus.detail || "The router process is no longer running.");
    }

    status = nextStatus;
    updateMenu();
    return nextHealth;
  }

  async function runRouterAction(label: string, action: () => Promise<RouterActionResult>, errorTitle: string, unhealthyTitle = "") {
    setBusy(label);
    try {
      const result = await action();
      if (unhealthyTitle && !result?.health?.ok) {
        showNotification(unhealthyTitle, healthDetail(result?.health));
      }
    } catch (error) {
      showNotification(errorTitle, (error as Error).message || String(error));
    } finally {
      setBusy("");
    }
  }

  async function runUpdateDownload() {
    try {
      await downloadUpdate();
    } catch {
      // Download failures are surfaced through the update state.
    }
  }

  async function runUpdatePause() {
    try {
      await pauseUpdate();
    } catch {
      // Pause failures are surfaced through the update state.
    }
  }

  async function runUpdateInstall() {
    try {
      await installUpdate();
    } catch (error) {
      showNotification("Heimdall update failed", (error as Error).message || String(error));
    }
  }

  function setBusy(label: string) {
    busyAction = label;
    updateMenu();
  }

  function dispose() {
    if (refreshTimer) {
      clearInterval(refreshTimer);
      refreshTimer = null;
    }
  }

  return {
    create,
    dispose,
    refreshStatus,
    setBusy,
    setConfigurationIssue,
    showNotification,
    updateMenu,
  };
}

export function healthDetail(health: HealthState | null | undefined): string {
  if (!health) {
    return "No health result is available.";
  }

  return health.error || health.text || (health.body as { model?: string } | null | undefined)?.model || health.url || "Router did not report healthy.";
}

function statusFromHealth(health: HealthState | null): TrayStatus {
  if (!health) {
    return { label: "Checking", detail: "", isRouterActive: false };
  }
  if (health.ok) {
    return { label: "Running", detail: "", isRouterActive: true };
  }
  if (Number(health.processCount || 0) > 0) {
    return { label: "Process found", detail: health.error || "Health check failed.", isRouterActive: true };
  }
  return { label: "Stopped", detail: health.error || "", isRouterActive: false };
}

function createFallbackIcon() {
  const size = 16;
  const buffer = Buffer.alloc(size * size * 4);

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const offset = (y * size + x) * 4;
      const distance = Math.hypot(x - 7.5, y - 7.5);
      if (distance > 7.5) {
        continue;
      }

      const isRouteLine = (x >= 4 && x <= 11 && y >= 4 && y <= 5) || (x >= 10 && x <= 11 && y >= 4 && y <= 11);
      buffer[offset] = isRouteLine ? 244 : 34;
      buffer[offset + 1] = isRouteLine ? 247 : 197;
      buffer[offset + 2] = isRouteLine ? 251 : 94;
      buffer[offset + 3] = 255;
    }
  }

  return nativeImage.createFromBitmap(buffer, { width: size, height: size, scaleFactor: 1 });
}
