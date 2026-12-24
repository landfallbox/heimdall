export type Tone = "neutral" | "success" | "warning" | "danger";

export interface VendorHealthModel {
  id: string;
  enabled?: boolean;
  circuit?: {
    state?: string;
    consecutiveFailures?: number;
    ejectionCount?: number;
    retryAt?: string;
    probeInFlight?: boolean;
  };
}

export interface VendorHealth {
  name?: string;
  priority?: number;
  enabled?: boolean;
  models?: VendorHealthModel[];
}

export interface HealthBody {
  model?: string;
  instanceId?: string;
  configRevision?: string;
  restartRequired?: boolean;
  restartFields?: string[];
  vendorCount?: number;
  vendors?: VendorHealth[];
}

export interface HealthState {
  ok: boolean;
  status?: number;
  url: string;
  body?: HealthBody | null;
  text?: string;
  error?: string;
  processCount: number;
  processLogPath?: string;
}

export interface RouterActionResult {
  health: HealthState;
  started?: boolean;
  stopped?: boolean;
  via?: "existing" | "process";
  pid?: number;
  error?: string;
}

export interface LogEntry {
  id: string;
  raw: string;
  time: string;
  level: string;
  tone: Tone;
  event: string;
  vendor: string;
  statusCode?: number;
  elapsedMs?: number;
  totalElapsedMs?: number;
  model: string;
  requestId: string;
  message: string;
}

export interface LogPage {
  dir: string;
  lines: string[];
  nextCursor: string | null;
  hasMore: boolean;
}

export interface LogFilter {
  levels?: string[];
  vendor?: string;
  model?: string;
  keyword?: string;
  startTime?: number;
  endTime?: number;
}

export interface LogAppendEvent {
  lines: string[];
  ts: number;
}

export interface UpdateState {
  status: string;
  supported: boolean;
  currentVersion: string;
  availableVersion: string;
  releaseName: string;
  releaseNotes: string;
  progress: {
    percent: number;
    bytesPerSecond?: number;
    transferred?: number;
    total?: number;
  } | null;
  error: string;
  lastCheckedAt: string;
}

export type RemoteNotificationSeverity = "info" | "warning" | "critical";

export interface RemoteNotificationAction {
  label: string;
  url: string;
}

export interface RemoteNotification {
  id: string;
  title: string;
  body: string;
  severity: RemoteNotificationSeverity;
  dismissible: boolean;
  publishedAt?: string;
  action?: RemoteNotificationAction;
}

export interface NotificationFeedState {
  notifications: RemoteNotification[];
  totalCount: number;
}

export type UsageRange = "day" | "7d" | "30d" | "week" | "month" | "year" | "all";
export type UsageGranularity = "hour" | "day" | "month";

export interface UsageQueryOptions {
  range?: UsageRange;
  vendor?: string;
  model?: string;
}

export interface UsageCost {
  currency: string;
  amount: number;
}

export interface UsageUnpricedModel {
  name: string;
  requestCount: number;
  cachedInputTokens: number;
}

export interface UsagePeriod {
  startsAt?: string;
  totalTokens: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningTokens?: number;
  requestCount: number;
  usageKnownCount?: number;
  usageCoverage: number;
  pricedRequestCount?: number;
  priceCoverage: number;
  costs: UsageCost[];
  cacheSavings?: UsageCost[];
}

export interface UsageGroup extends UsagePeriod {
  name: string;
}

export interface UsageDailyModel {
  name: string;
  totalTokens: number;
  cachedInputTokens?: number;
}

export interface UsageDaily {
  date: string;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
  reasoningTokens?: number;
  requestCount?: number;
  costs: UsageCost[];
  cacheSavings?: UsageCost[];
  models?: UsageDailyModel[];
}

export interface UsageSummary {
  generatedAt?: string;
  timeZone?: string;
  ignoredLines?: number;
  range?: UsageRange;
  granularity?: UsageGranularity;
  filters: {
    vendor: string;
    model: string;
    vendors: string[];
    models: string[];
  };
  periods: {
    day: UsagePeriod;
    week: UsagePeriod;
    month: UsagePeriod;
  };
  selected?: UsagePeriod;
  daily: UsageDaily[];
  series?: UsageDaily[];
  vendors?: UsageGroup[];
  models?: UsageGroup[];
  unpricedModels?: UsageUnpricedModel[];
}

export interface ChartSegment {
  name: string;
  totalTokens: number;
  color: string | undefined;
}

export type AgentHookId = "copilot" | "antigravity" | "codex";

export interface InboxSessionItem {
  id: string;
  source: string;
  sessionId: string;
  cwd: string;
  project: string;
  branch: string | null;
  summary: string;
  transcriptPath: string | null;
  turnCount: number;
  createdAt: number;
  updatedAt: number;
}

export interface AgentHookInfo {
  id: AgentHookId;
  name: string;
  detected: boolean;
  enabled: boolean;
  configPath: string;
  detail: string;
}

export interface HotkeyStatus {
  ok: boolean;
  kind: "standard" | "modifierChord" | "disabled" | "invalid";
  spec: string;
  status: "active" | "conflict" | "invalid" | "disabled" | "unavailable";
  message: string;
}

export interface InboxConfig {
  enabled: boolean;
  hotkeyEnabled: boolean;
  capsuleEnabled: boolean;
  hotkey: string;
  agentsAutoInitialized: boolean;
  capsulePosition: { x: number; y: number } | null;
}

export interface InboxSettingsPatch {
  enabled?: boolean;
  hotkeyEnabled?: boolean;
  capsuleEnabled?: boolean;
  hotkey?: string;
  capsulePosition?: { x: number; y: number } | null;
}

export interface InboxStateSnapshot {
  items: InboxSessionItem[];
  agents: AgentHookInfo[];
  hotkeyStatus: HotkeyStatus;
  config: InboxConfig;
  isolatedMode: boolean;
}
