import type { NormalizedInboxConfig } from "../../src/shared/inbox.ts";
import type { RemoteModelInfoData } from "../../src/shared/model-info.ts";
import type { RemotePricingData } from "../../src/shared/usage.ts";
import type { ThemeMode, UiScaleMode } from "./config-draft.ts";
import type {
  AgentHookId,
  HealthState,
  InboxSettingsPatch,
  InboxStateSnapshot,
  LogAppendEvent,
  LogFilter,
  LogPage,
  NotificationFeedState,
  UpdateState,
  UsageQueryOptions,
  UsageSummary,
} from "./types.ts";

export interface AppState {
  appName: string;
  appVersion: string;
  isDevelopmentRuntime: boolean;
  config: unknown;
  revision: string;
}

export interface VsCodeSyncResult {
  ok: boolean;
  filePath: string;
  modelCount: number;
  createdProvider: boolean;
  removedCount: number;
  error?: string;
}

export interface SaveConfigResult {
  config: unknown;
  revision: string;
  applied?: boolean;
  restartRequired?: boolean;
  restartFields?: string[];
  reloadError?: string;
  vsCodeSync?: VsCodeSyncResult;
}

export interface RouterActionResult {
  health: HealthState;
  error?: string;
}

export interface VendorModelListResult {
  models: string[];
}

export interface PricingCacheResult {
  ok: boolean;
  data: RemotePricingData | null;
}

export interface ModelInfoCacheResult {
  ok: boolean;
  data: RemoteModelInfoData | null;
}

export interface DataDirState {
  dataDir: string;
  defaultDataDir: string;
  pointerPath: string;
  editable: boolean;
  isCustom: boolean;
  warning: string;
}

export interface DataDirChangeResult {
  ok: boolean;
  dataDir: string;
  files: number;
  bytes: number;
  skipped: number;
  restartScheduled: boolean;
}

/** 打开外部资源（文件/目录/网页）的结果。失败时渲染层弹固定友好提示，不展示原始错误。 */
export interface OpenResult {
  ok: boolean;
}

export interface HeimdallDesktopApi {
  getState(): Promise<AppState>;
  rendererReady(): Promise<void>;
  setTheme(theme: ThemeMode): Promise<{ ok: boolean }>;
  /** 当前 OS 深色状态（nativeTheme 权威值），用于 onOsDarkChange 订阅握手回放。 */
  getOsDark(): Promise<boolean>;
  setUiScale(uiScale: UiScaleMode): Promise<{ ok: boolean; effectivePercent: number }>;
  getUiScale(): Promise<{ mode: UiScaleMode; effectivePercent: number }>;
  hideToTray(): Promise<void>;
  cancelClose(): Promise<void>;
  quitAndStop(): Promise<void>;
  loadConfig(): Promise<AppState>;
  saveConfig(payload: { config: unknown; revision?: string }): Promise<SaveConfigResult>;
  listVendorModels(vendor: unknown): Promise<VendorModelListResult>;
  startRouter(): Promise<RouterActionResult>;
  stopRouter(): Promise<RouterActionResult>;
  restartRouter(): Promise<RouterActionResult>;
  checkHealth(options?: { includeProcessCount?: boolean }): Promise<HealthState>;
  readLogs(options?: { limit?: number; cursor?: string | null } & LogFilter): Promise<LogPage>;
  readUsageSummary(options?: UsageQueryOptions): Promise<UsageSummary>;
  loadPricingCache(): Promise<PricingCacheResult>;
  loadModelInfoCache(): Promise<ModelInfoCacheResult>;
  openConfig(): Promise<OpenResult>;
  openLog(): Promise<OpenResult>;
  getDataDirState(): Promise<DataDirState>;
  pickDataDir(): Promise<{ canceled: boolean; path: string }>;
  changeDataDir(target: string): Promise<DataDirChangeResult>;
  openDataDir(): Promise<OpenResult>;
  getUpdateState(): Promise<UpdateState>;
  checkForUpdates(options?: { manual?: boolean }): Promise<UpdateState>;
  downloadUpdate(): Promise<UpdateState>;
  pauseUpdate(): Promise<UpdateState>;
  installUpdate(): Promise<UpdateState>;
  openReleasePage(): Promise<OpenResult>;
  openRepo(): Promise<OpenResult>;
  writeClipboard(text: string): Promise<void>;
  syncVsCodeModels(): Promise<VsCodeSyncResult>;
  getNotifications(): Promise<NotificationFeedState>;
  dismissNotification(id: string): Promise<NotificationFeedState>;
  snoozeNotification(id: string): Promise<NotificationFeedState>;
  openNotificationAction(id: string): Promise<OpenResult>;
  getInboxState(): Promise<InboxStateSnapshot>;
  removeInboxItem(id: string): Promise<InboxStateSnapshot>;
  clearInbox(): Promise<InboxStateSnapshot>;
  jumpToInboxSession(id: string): Promise<OpenResult>;
  sendInboxTestEvent(source: string): Promise<InboxStateSnapshot>;
  setInboxAgentEnabled(agent: AgentHookId, enabled: boolean): Promise<InboxStateSnapshot>;
  updateInboxSettings(patch: InboxSettingsPatch): Promise<InboxStateSnapshot>;
  toggleInboxPopup(anchor?: "cursor" | "capsule"): Promise<OpenResult>;
  hideInboxPopup(): Promise<OpenResult>;
  resizeInboxPopup(height: number): Promise<OpenResult>;
  moveInboxCapsule(x: number, y: number): Promise<OpenResult>;
  openInboxMain(): Promise<OpenResult>;
  onConfirmClose(callback: () => void): (() => void) | undefined;
  onUpdateState(callback: (state: UpdateState) => void): (() => void) | undefined;
  /** 配置文件在外部或主进程内部（如 inboxOnly 局部更新）被修改时触发。 */
  onConfigChanged(callback: (payload: { revision: string; inboxOnly?: boolean; inbox?: NormalizedInboxConfig }) => void): (() => void) | undefined;
  /** 主进程权威推送的 OS 深色状态变化（nativeTheme updated）。 */
  onOsDarkChange(callback: (osDark: boolean) => void): (() => void) | undefined;
  /** Auto 模式下窗口移动或显示器变更触发的界面缩放变化。 */
  onUiScaleChange(callback: (payload: { mode: UiScaleMode; effectivePercent: number }) => void): (() => void) | undefined;
  /** router 运行期间日志文件新增行时触发（主进程 fs.watch，推送原始行）。 */
  onLogsAppended(callback: (event: LogAppendEvent) => void): (() => void) | undefined;
  /** 主进程推送远端弹窗通知变化（拉取更新、已读/忽略后刷新）。 */
  onNotificationsUpdated(callback: (state: NotificationFeedState) => void): (() => void) | undefined;
  /** 主进程推送 Agent 收件箱状态变化。 */
  onInboxChanged(callback: (state: InboxStateSnapshot) => void): (() => void) | undefined;
  /** 主进程推送快捷弹窗显隐信号（驱动灵动岛进出场动画与锚点方向）。 */
  onInboxPopupVisibility(
    callback: (payload: {
      visible: boolean;
      seq: number;
      alignX?: "left" | "center" | "right";
      alignY?: "top" | "bottom";
    }) => void,
  ): (() => void) | undefined;
}

declare global {
  interface Window {
    heimdall?: HeimdallDesktopApi;
  }
}

export function getDesktopApi(): HeimdallDesktopApi {
  if (!window.heimdall) {
    throw new Error("Desktop API is unavailable. Close this window and reopen the app with npm run gui or dist\\Heimdall\\gui.ps1.");
  }

  return window.heimdall;
}
