import { app } from "electron";
import { existsSync } from "node:fs";
import type { NormalizedConfig } from "../../src/shared/config.ts";
import {
  enforceMinimumInboxEntry,
  type CapsulePosition,
  type InboxSessionItem,
  type NormalizedInboxConfig,
} from "../../src/shared/inbox.ts";
import {
  readInboxSessionsFromFile,
  upsertInboxItem,
  writeInboxSessionsAtomic,
} from "./inbox-store.ts";
import { getRouterBaseUrl } from "../../src/shared/router-urls.ts";
import {
  defaultHookEnv,
  getAgentsStatus,
  isIsolatedInboxMode,
  repairStaleAgentHooks,
  setAgentHookEnabled,
  type AgentHookId,
  type AgentHookInfo,
} from "./agent-hooks.ts";
import { createAgentHotkeyController, type HotkeyStatus } from "./agent-hotkey.ts";
import { jumpToInboxSession } from "./agent-jump.ts";
import { createInboxWindows, type InboxWindowsManager } from "./inbox-windows.ts";
import { createNativeHelperClient, type NativeHelperClient } from "./native-helper.ts";
import type { Paths } from "./paths.ts";

export interface InboxStateSnapshot {
  items: InboxSessionItem[];
  agents: AgentHookInfo[];
  hotkeyStatus: HotkeyStatus;
  config: NormalizedInboxConfig;
  isolatedMode: boolean;
}

export interface InboxControllerDeps {
  getPaths(): Paths;
  loadConfig(): Promise<{ config: NormalizedConfig; revision: string; paths: Paths }>;
  saveInboxConfig(patch: Partial<NormalizedInboxConfig>): Promise<NormalizedInboxConfig>;
  isRouterRunning(): boolean;
  openExternal(url: string): Promise<void>;
  openPath(path: string): Promise<string>;
  getTheme(): "system" | "light" | "dark";
  allowGlobalHotkey?: boolean;
  preloadPath: string;
  rendererDistIndex: string;
  validateRendererUrl(url: string): string;
  onSnapshotChanged(snapshot: InboxStateSnapshot): void;
  onChanged(): void;
}

export interface InboxController {
  initialize(config: NormalizedConfig): Promise<void>;
  syncConfig(config: NormalizedConfig): Promise<void>;
  getState(): Promise<InboxStateSnapshot>;
  getItems(): InboxSessionItem[];
  refreshFromStore(): Promise<InboxSessionItem[]>;
  removeItem(id: string): Promise<InboxStateSnapshot>;
  clearAll(): Promise<InboxStateSnapshot>;
  jumpToSession(id: string): Promise<{ ok: boolean }>;
  sendTestEvent(source: string): Promise<InboxStateSnapshot>;
  setAgentEnabled(agent: AgentHookId, enabled: boolean): Promise<InboxStateSnapshot>;
  updateSettings(patch: Partial<NormalizedInboxConfig>): Promise<InboxStateSnapshot>;
  showPopup(anchor?: "cursor" | "capsule"): void;
  hidePopup(): void;
  togglePopup(anchor?: "cursor" | "capsule"): void;
  resizePopup(height: number): void;
  toggleCapsule(): Promise<InboxStateSnapshot>;
  moveCapsule(x: number, y: number): void;
  setTheme(theme: "system" | "light" | "dark"): void;
  warmPopup(): void;
  handleRouterInboxUpdated(): void;
  isTrustedSender(sender: Electron.WebContents): boolean;
  dispose(): Promise<void>;
}

export function createInboxController(deps: InboxControllerDeps): InboxController {
  let nativeHelper: NativeHelperClient | null = null;
  let items: InboxSessionItem[] = [];
  let currentConfig: NormalizedInboxConfig = {
    enabled: true,
    hotkeyEnabled: true,
    capsuleEnabled: false,
    hotkey: "Ctrl+Shift+Y",
    agentsAutoInitialized: false,
    capsulePosition: null,
  };

  const windows: InboxWindowsManager = createInboxWindows({
    preloadPath: deps.preloadPath,
    rendererDistIndex: deps.rendererDistIndex,
    validateRendererUrl: deps.validateRendererUrl,
    getTheme: deps.getTheme,
    onCapsuleMoved: (pos: CapsulePosition) => {
      currentConfig = { ...currentConfig, capsulePosition: pos };
      void deps.saveInboxConfig({ capsulePosition: pos }).catch(() => null);
    },
  });

  function ensureNativeHelper(): NativeHelperClient | null {
    const helperPath = deps.getPaths().nativeHelperPath;
    if (!helperPath || !existsSync(helperPath)) {
      return null;
    }
    if (!nativeHelper) {
      nativeHelper = createNativeHelperClient(helperPath);
    }
    return nativeHelper;
  }

  let hotkeyController = createAgentHotkeyController({
    nativeHelper: null,
    onTrigger: () => {
      void refreshAndTogglePopup();
    },
  });

  function rebuildHotkeyController() {
    const helper = ensureNativeHelper();
    void hotkeyController.dispose();
    hotkeyController = createAgentHotkeyController({
      nativeHelper: helper,
      onTrigger: () => {
        void refreshAndTogglePopup();
      },
    });
  }

  function hookEnv() {
    const paths = deps.getPaths();
    return defaultHookEnv(paths.dataDir, paths.configPath);
  }

  const allowGlobalHotkey = deps.allowGlobalHotkey !== false;

  function buildSnapshot(): InboxStateSnapshot {
    const hotkeyStatus = !allowGlobalHotkey && currentConfig.enabled && currentConfig.hotkeyEnabled
      ? {
        ok: true,
        kind: "disabled" as const,
        spec: currentConfig.hotkey,
        status: "disabled" as const,
        message: "Disabled in dev mode (set HEIMDALL_DEV_ALLOW_GLOBAL_HOTKEY=1 to enable)",
      }
      : hotkeyController.getStatus();
    return {
      items,
      agents: getAgentsStatus(hookEnv()),
      hotkeyStatus,
      config: currentConfig,
      isolatedMode: isIsolatedInboxMode(app.isPackaged),
    };
  }

  function emitChanged() {
    const snapshot = buildSnapshot();
    deps.onSnapshotChanged(snapshot);
    windows.broadcast("inbox:changed", snapshot);
    deps.onChanged();
    return snapshot;
  }

  async function routerFetch(path: string, init: RequestInit = {}): Promise<Response | null> {
    if (!deps.isRouterRunning()) {
      return null;
    }
    const { config } = await deps.loadConfig();
    const url = `${getRouterBaseUrl(config)}${path}`;
    const headers: Record<string, string> = {
      ...(init.headers as Record<string, string> | undefined),
    };
    if (config.router.apiKey) {
      headers.authorization = `Bearer ${config.router.apiKey}`;
      headers["x-heimdall-token"] = config.router.apiKey;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2000);
    try {
      return await fetch(url, { ...init, headers, signal: controller.signal });
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async function refreshFromStore(): Promise<InboxSessionItem[]> {
    const resp = await routerFetch("/v1/inbox/sessions");
    if (resp && resp.ok) {
      const body = (await resp.json()) as { items?: InboxSessionItem[] };
      items = Array.isArray(body?.items) ? body.items : [];
      return items;
    }
    items = readInboxSessionsFromFile(deps.getPaths().dataDir);
    return items;
  }

  function itemsSignature(list: InboxSessionItem[]): string {
    return list.map((item) => `${item.id}:${item.updatedAt}:${item.turnCount}:${item.summary}`).join("|");
  }

  function refreshInBackground() {
    const prevSig = itemsSignature(items);
    void refreshFromStore().then((next) => {
      if (itemsSignature(next) !== prevSig) {
        emitChanged();
      }
    }).catch(() => null);
  }

  function refreshAndTogglePopup() {
    // Open instantly from in-memory cache; never block hotkey on HTTP/disk/menu rebuild.
    windows.togglePopup("cursor");
    if (windows.isPopupVisible()) {
      refreshInBackground();
    }
  }

  async function applyConfigState(config: NormalizedInboxConfig) {
    const guarded = enforceMinimumInboxEntry({
      hotkeyEnabled: config.hotkeyEnabled,
      capsuleEnabled: config.capsuleEnabled,
    });
    currentConfig = { ...config, ...guarded };
    await hotkeyController.apply(
      allowGlobalHotkey && currentConfig.enabled && currentConfig.hotkeyEnabled,
      currentConfig.hotkey,
    );
    windows.setCapsuleVisible(
      currentConfig.enabled && currentConfig.capsuleEnabled,
      currentConfig.capsulePosition,
    );
  }

  return {
    async initialize(config) {
      rebuildHotkeyController();
      await applyConfigState(config.inbox);
      await refreshFromStore();

      // Auto-enable detected agent hooks once on first non-isolated launch;
      // on subsequent launches, repair only stale/legacy Heimdall hook entries without re-enabling disabled ones.
      if (!isIsolatedInboxMode(app.isPackaged)) {
        const env = hookEnv();
        if (!currentConfig.agentsAutoInitialized) {
          const agents = getAgentsStatus(env);
          for (const agent of agents) {
            if (agent.detected && !agent.enabled) {
              try {
                setAgentHookEnabled(agent.id, true, env);
              } catch {
                // Non-fatal: user can manually toggle later.
              }
            }
          }
          try {
            currentConfig = await deps.saveInboxConfig({ agentsAutoInitialized: true });
          } catch {
            // Non-fatal.
          }
        } else {
          try {
            repairStaleAgentHooks(env);
          } catch {
            // Non-fatal: user can manually toggle later.
          }
        }
      }
      emitChanged();
    },

    async syncConfig(config) {
      await applyConfigState(config.inbox);
      emitChanged();
    },

    async getState() {
      await refreshFromStore();
      return buildSnapshot();
    },

    getItems() {
      return items;
    },

    refreshFromStore,

    async removeItem(id) {
      const resp = await routerFetch(`/v1/inbox/sessions/${encodeURIComponent(id)}`, {
        method: "DELETE",
      });
      if (resp && resp.ok) {
        await refreshFromStore();
      } else {
        const next = readInboxSessionsFromFile(deps.getPaths().dataDir).filter((item) => item.id !== id);
        writeInboxSessionsAtomic(deps.getPaths().dataDir, next);
        items = next;
      }
      return emitChanged();
    },

    async clearAll() {
      const resp = await routerFetch("/v1/inbox/sessions", { method: "DELETE" });
      if (resp && resp.ok) {
        await refreshFromStore();
      } else {
        writeInboxSessionsAtomic(deps.getPaths().dataDir, []);
        items = [];
      }
      return emitChanged();
    },

    async jumpToSession(id) {
      const target = items.find((item) => item.id === id);
      if (!target) {
        return { ok: false };
      }
      windows.hidePopup();
      await jumpToInboxSession(target, {
        nativeHelper: ensureNativeHelper(),
        openExternal: deps.openExternal,
        openPath: deps.openPath,
      });
      await this.removeItem(id);
      return { ok: true };
    },

    async sendTestEvent(source) {
      const normalizedSource = String(source || "copilot").trim().toLowerCase() || "copilot";
      const now = Date.now();
      const payload = {
        source: normalizedSource,
        sessionId: `test-${normalizedSource}-${now}`,
        cwd: deps.getPaths().appDir,
        summary: `Test notification from ${normalizedSource}`,
      };
      const resp = await routerFetch(`/v1/inbox/event?source=${encodeURIComponent(normalizedSource)}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (resp && resp.ok) {
        await refreshFromStore();
      } else {
        const current = readInboxSessionsFromFile(deps.getPaths().dataDir);
        const { items: next } = upsertInboxItem(current, payload);
        writeInboxSessionsAtomic(deps.getPaths().dataDir, next);
        items = next;
      }
      return emitChanged();
    },

    async setAgentEnabled(agent, enabled) {
      setAgentHookEnabled(agent, enabled, hookEnv());
      return emitChanged();
    },

    async updateSettings(patch) {
      const merged = { ...currentConfig, ...patch };
      const guarded = enforceMinimumInboxEntry({
        hotkeyEnabled: merged.hotkeyEnabled,
        capsuleEnabled: merged.capsuleEnabled,
      });
      const saved = await deps.saveInboxConfig({ ...patch, ...guarded });
      await applyConfigState(saved);
      return emitChanged();
    },

    showPopup(anchor = "cursor") {
      windows.showPopup(anchor);
      refreshInBackground();
    },

    hidePopup() {
      windows.hidePopup();
    },

    togglePopup(anchor = "cursor") {
      if (windows.isPopupVisible()) {
        windows.hidePopup();
      } else {
        this.showPopup(anchor);
      }
    },

    resizePopup(height) {
      windows.resizePopup(height);
    },

    async toggleCapsule() {
      return this.updateSettings({ capsuleEnabled: !currentConfig.capsuleEnabled });
    },

    moveCapsule(x, y) {
      windows.moveCapsule(x, y);
    },

    setTheme(theme) {
      windows.setTheme(theme);
    },

    warmPopup() {
      windows.warmPopup();
    },

    handleRouterInboxUpdated() {
      void refreshFromStore().then(() => emitChanged());
    },

    isTrustedSender(sender) {
      return windows.isTrustedSender(sender);
    },

    async dispose() {
      await hotkeyController.dispose();
      windows.dispose();
      if (nativeHelper) {
        await nativeHelper.stop();
        nativeHelper = null;
      }
    },
  };
}
