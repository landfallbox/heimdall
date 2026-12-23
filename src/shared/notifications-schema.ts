import { z } from "zod";

export const notificationSeveritySchema = z.enum(["info", "warning", "critical"]);
export type NotificationSeverity = z.infer<typeof notificationSeveritySchema>;

export const notificationPlatformSchema = z.enum(["win32", "darwin", "linux"]);
export type NotificationPlatform = z.infer<typeof notificationPlatformSchema>;

const SEMVER_REGEX = /^[vV]?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const NOTIFICATION_ID_REGEX = /^[a-zA-Z0-9._-]+$/;

export interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

export function parseSemver(value: string): ParsedSemver | null {
  const match = SEMVER_REGEX.exec(String(value || "").trim());
  if (!match) {
    return null;
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }
  const prerelease = match[4] ? match[4].split(".") : [];
  return { major, minor, patch, prerelease };
}

function compareIdentifiers(a: string, b: string): number {
  const aNum = /^\d+$/.test(a);
  const bNum = /^\d+$/.test(b);
  if (aNum && bNum) {
    const diff = Number(a) - Number(b);
    return diff === 0 ? 0 : diff > 0 ? 1 : -1;
  }
  if (aNum !== bNum) {
    return aNum ? -1 : 1;
  }
  return a === b ? 0 : a > b ? 1 : -1;
}

export function compareSemver(a: string, b: string): number | null {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) {
    return null;
  }
  for (const [x, y] of [
    [pa.major, pb.major],
    [pa.minor, pb.minor],
    [pa.patch, pb.patch],
  ]) {
    if (x !== y) {
      return x > y ? 1 : -1;
    }
  }
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) {
    return 0;
  }
  if (pa.prerelease.length === 0) {
    return 1;
  }
  if (pb.prerelease.length === 0) {
    return -1;
  }
  const maxLen = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < maxLen; i += 1) {
    const left = pa.prerelease[i];
    const right = pb.prerelease[i];
    if (left === undefined) return -1;
    if (right === undefined) return 1;
    const cmp = compareIdentifiers(left, right);
    if (cmp !== 0) return cmp;
  }
  return 0;
}

export function isValidHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

function isValidIsoTimestamp(value: string): boolean {
  return Number.isFinite(Date.parse(value));
}

export const notificationActionSchema = z.object({
  label: z.string().trim().min(1).max(40),
  url: z.string().trim().url().refine(isValidHttpsUrl, {
    message: "Action URL must use https://",
  }),
});

export const remoteNotificationItemSchema = z.object({
  id: z.string().trim().min(1).max(128).regex(NOTIFICATION_ID_REGEX, {
    message: "Notification id may only contain letters, digits, '.', '_' and '-'",
  }),
  title: z.string().trim().min(1).max(160),
  body: z.string().trim().min(1).max(4000),
  severity: notificationSeveritySchema.default("info"),
  dismissible: z.boolean().default(true),
  publishedAt: z.string().trim().min(1).refine(isValidIsoTimestamp, {
    message: "publishedAt must be a valid ISO timestamp",
  }).optional(),
  startsAt: z.string().trim().min(1).refine(isValidIsoTimestamp, {
    message: "startsAt must be a valid ISO timestamp",
  }).optional(),
  expiresAt: z.string().trim().min(1).refine(isValidIsoTimestamp, {
    message: "expiresAt must be a valid ISO timestamp",
  }).optional(),
  minVersion: z.string().trim().min(1).refine((v) => parseSemver(v) !== null, {
    message: "minVersion must be a valid semver string",
  }).optional(),
  maxVersion: z.string().trim().min(1).refine((v) => parseSemver(v) !== null, {
    message: "maxVersion must be a valid semver string",
  }).optional(),
  platforms: z.array(notificationPlatformSchema).min(1).optional(),
  action: notificationActionSchema.optional(),
}).superRefine((item, ctx) => {
  if (item.startsAt && item.expiresAt && Date.parse(item.startsAt) >= Date.parse(item.expiresAt)) {
    ctx.addIssue({
      code: "custom",
      path: ["expiresAt"],
      message: "expiresAt must be later than startsAt",
    });
  }
  if (item.minVersion && item.maxVersion) {
    const cmp = compareSemver(item.minVersion, item.maxVersion);
    if (cmp !== null && cmp > 0) {
      ctx.addIssue({
        code: "custom",
        path: ["maxVersion"],
        message: "maxVersion must be greater than or equal to minVersion",
      });
    }
  }
});

export const remoteNotificationsSchema = z.object({
  schemaVersion: z.literal(1),
  updatedAt: z.string().trim().min(1),
  notifications: z.array(remoteNotificationItemSchema),
}).superRefine((data, ctx) => {
  const seen = new Set<string>();
  data.notifications.forEach((item, index) => {
    if (seen.has(item.id)) {
      ctx.addIssue({
        code: "custom",
        path: ["notifications", index, "id"],
        message: `Duplicate notification id: ${item.id}`,
      });
    }
    seen.add(item.id);
  });
});

export type RemoteNotificationAction = z.infer<typeof notificationActionSchema>;
export type RemoteNotificationItem = z.infer<typeof remoteNotificationItemSchema>;
export type RemoteNotificationsData = z.infer<typeof remoteNotificationsSchema>;

export function parseRemoteNotifications(value: unknown): RemoteNotificationsData {
  const result = remoteNotificationsSchema.safeParse(value);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `${issue.path.length ? issue.path.join(".") : "value"}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid remote notifications data: ${details}`);
  }
  return result.data;
}

const SEVERITY_RANK: Record<NotificationSeverity, number> = {
  critical: 0,
  warning: 1,
  info: 2,
};

export interface NotificationTargetContext {
  appVersion: string;
  platform: string;
  nowMs?: number;
}

export function isNotificationActiveForClient(
  item: RemoteNotificationItem,
  { appVersion, platform, nowMs = Date.now() }: NotificationTargetContext,
): boolean {
  if (item.startsAt) {
    const startsMs = Date.parse(item.startsAt);
    if (!Number.isFinite(startsMs) || nowMs < startsMs) {
      return false;
    }
  }
  if (item.expiresAt) {
    const expiresMs = Date.parse(item.expiresAt);
    if (!Number.isFinite(expiresMs) || nowMs >= expiresMs) {
      return false;
    }
  }
  if (item.platforms && item.platforms.length > 0) {
    if (!item.platforms.includes(platform as NotificationPlatform)) {
      return false;
    }
  }
  if (item.minVersion) {
    const cmp = compareSemver(appVersion, item.minVersion);
    if (cmp === null || cmp < 0) {
      return false;
    }
  }
  if (item.maxVersion) {
    const cmp = compareSemver(appVersion, item.maxVersion);
    if (cmp === null || cmp > 0) {
      return false;
    }
  }
  return true;
}

export function selectActiveNotifications(
  data: RemoteNotificationsData | null,
  {
    appVersion,
    platform,
    nowMs = Date.now(),
    dismissedIds = [],
    snoozedIds = [],
  }: NotificationTargetContext & {
    dismissedIds?: Iterable<string>;
    snoozedIds?: Iterable<string>;
  },
): RemoteNotificationItem[] {
  if (!data) {
    return [];
  }
  const hidden = new Set<string>([...dismissedIds, ...snoozedIds]);
  return data.notifications
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => !hidden.has(item.id) && isNotificationActiveForClient(item, { appVersion, platform, nowMs }))
    .sort((a, b) => {
      const rankDiff = SEVERITY_RANK[a.item.severity] - SEVERITY_RANK[b.item.severity];
      return rankDiff !== 0 ? rankDiff : a.index - b.index;
    })
    .map(({ item }) => item);
}
