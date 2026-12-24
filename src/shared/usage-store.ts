import fs from "node:fs/promises";
import { join } from "node:path";

const USAGE_DIRECTORY = "usage";

export type UsageRange = "day" | "7d" | "30d" | "week" | "month" | "year" | "all";
export type UsageGranularity = "hour" | "day" | "month";

const USAGE_RANGE_VALUES = new Set<UsageRange>(["day", "7d", "30d", "week", "month", "year", "all"]);

export function normalizeUsageRange(value: unknown): UsageRange {
  return typeof value === "string" && USAGE_RANGE_VALUES.has(value as UsageRange) ? (value as UsageRange) : "month";
}

// heimdall-router is the single writer of `usage/YYYY-MM.jsonl`; the main
// process and the renderer only read and aggregate these files (spec §5.1).

export function usageFileForEvent(runtimeRoot: string, time: string): string {
  return join(runtimeRoot, USAGE_DIRECTORY, `${time.slice(0, 7)}.jsonl`);
}

export async function readUsageSummary(
  runtimeRoot: string,
  { now = new Date(), vendor = "", model = "", range = "month" }: { now?: Date; vendor?: string; model?: string; range?: UsageRange } = {},
) {
  const currentTime = validDate(now);
  const vendorFilter = String(vendor || "").trim();
  const modelFilter = String(model || "").trim();
  const activeRange = normalizeUsageRange(range);
  const dayStart = startOfDay(currentTime);
  const weekStart = startOfWeek(currentTime);
  const monthStart = startOfMonth(currentTime);
  const yearStart = startOfYear(currentTime);
  const trendStart = startOfDay(addDays(currentTime, -29));
  const selectedStart = resolveRangeStart(activeRange, currentTime);
  const readStart = selectedStart
    ? new Date(Math.min(monthStart.getTime(), trendStart.getTime(), selectedStart.getTime()))
    : null;
  const { events: allEvents, ignoredLines } = await readEvents(join(runtimeRoot, USAGE_DIRECTORY), readStart, currentTime);
  const events = allEvents.filter((event) => (
    (!vendorFilter || String(event.vendor || "Unknown vendor") === vendorFilter)
    && (!modelFilter || String(event.model || "Unknown model") === modelFilter)
  ));
  const periods = {
    day: createAggregate(dayStart),
    week: createAggregate(weekStart),
    month: createAggregate(monthStart),
  };
  const selected = createAggregate(selectedStart ?? earliestEventDate(events, monthStart));
  const dailyMap = new Map<string, Aggregate>();
  const dailyModels = new Map<string, Map<string, Aggregate>>();

  for (let offset = 0; offset < 30; offset += 1) {
    const date = addDays(trendStart, offset);
    const dateKey = localDateKey(date);
    dailyMap.set(dateKey, createAggregate(startOfDay(date)));
    dailyModels.set(dateKey, new Map());
  }

  const granularity: UsageGranularity = activeRange === "day"
    ? "hour"
    : activeRange === "year" || activeRange === "all"
      ? "month"
      : "day";
  const seriesMap = new Map<string, Aggregate>();
  const seriesModels = new Map<string, Map<string, Aggregate>>();
  initSeriesBuckets(seriesMap, seriesModels, granularity, activeRange, selectedStart, currentTime, events, yearStart);

  const vendors = new Map<string, Aggregate>();
  const models = new Map<string, Aggregate>();
  const unpricedMap = new Map<string, { requestCount: number; cachedInputTokens: number }>();

  for (const event of events) {
    const eventTime = new Date(event.time);
    for (const period of Object.values(periods)) {
      if (eventTime >= period.startDate) {
        addEvent(period, event);
      }
    }

    const dailyKey = localDateKey(eventTime);
    const daily = dailyMap.get(dailyKey);
    if (daily) {
      addEvent(daily, event);
      addGroupedEvent(dailyModels.get(dailyKey), event.model || "Unknown model", event);
    }

    if (!selectedStart || eventTime >= selectedStart) {
      addEvent(selected, event);
      const modelName = event.model || "Unknown model";
      addGroupedEvent(vendors, event.vendor || "Unknown vendor", event);
      addGroupedEvent(models, modelName, event);
      if (event.usageKnown === true && !hasValidCost(event)) {
        const entry = unpricedMap.get(modelName) || { requestCount: 0, cachedInputTokens: 0 };
        entry.requestCount += 1;
        entry.cachedInputTokens += Math.min(tokenCount(event.cachedInputTokens), tokenCount(event.inputTokens));
        unpricedMap.set(modelName, entry);
      }

      const bucketKey = seriesBucketKey(eventTime, granularity);
      const seriesBucket = seriesMap.get(bucketKey);
      if (seriesBucket) {
        addEvent(seriesBucket, event);
        addGroupedEvent(seriesModels.get(bucketKey), modelName, event);
      }
    }
  }

  return {
    generatedAt: currentTime.toISOString(),
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || "local",
    ignoredLines,
    range: activeRange,
    granularity,
    filters: {
      vendor: vendorFilter,
      model: modelFilter,
      vendors: uniqueDimensionValues(allEvents, "vendor", "Unknown vendor"),
      models: uniqueDimensionValues(allEvents, "model", "Unknown model"),
    },
    periods: Object.fromEntries(Object.entries(periods).map(([name, period]) => [name, finalizeAggregate(period)])),
    selected: finalizeAggregate(selected),
    daily: [...dailyMap.entries()].map(([date, aggregate]) => ({
      date,
      ...finalizeAggregate(aggregate),
      models: finalizeGroups(dailyModels.get(date)),
    })),
    series: [...seriesMap.entries()].map(([date, aggregate]) => ({
      date,
      ...finalizeAggregate(aggregate),
      models: finalizeGroups(seriesModels.get(date)),
    })),
    vendors: finalizeGroups(vendors),
    models: finalizeGroups(models),
    unpricedModels: [...unpricedMap.entries()]
      .map(([name, stats]) => ({ name, ...stats }))
      .sort((left, right) => right.requestCount - left.requestCount || left.name.localeCompare(right.name)),
  };
}

async function readEvents(directory: string, start: Date | null, end: Date): Promise<{ events: any[]; ignoredLines: number }> {
  const events: any[] = [];
  let ignoredLines = 0;
  let monthKeys: string[];
  if (start === null) {
    try {
      const files = await fs.readdir(directory);
      monthKeys = files
        .filter((file) => /^\d{4}-\d{2}\.jsonl$/.test(file))
        .map((file) => file.slice(0, 7))
        .sort((left, right) => left.localeCompare(right));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { events, ignoredLines };
      }
      throw error;
    }
  } else {
    monthKeys = utcMonthKeys(start, end);
  }
  const contents = await Promise.all(monthKeys.map(async (monthKey) => {
    try {
      return await fs.readFile(join(directory, `${monthKey}.jsonl`), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return "";
      }
      throw error;
    }
  }));

  for (const content of contents) {
    for (const line of content.split(/\r?\n/).filter(Boolean)) {
      try {
        const event = JSON.parse(line);
        const time = new Date(event?.time);
        if (!Number.isNaN(time.getTime()) && (start === null || time >= start) && time <= end) {
          events.push(event);
        }
      } catch {
        ignoredLines += 1;
      }
    }
  }
  return { events, ignoredLines };
}

interface Aggregate {
  startDate: Date;
  requestCount: number;
  usageKnownCount: number;
  pricedRequestCount: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  costByCurrency: Map<string, number>;
  cacheSavingsByCurrency: Map<string, number>;
}

function createAggregate(startDate: Date): Aggregate {
  return {
    startDate,
    requestCount: 0,
    usageKnownCount: 0,
    pricedRequestCount: 0,
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    costByCurrency: new Map(),
    cacheSavingsByCurrency: new Map(),
  };
}

function addEvent(aggregate: Aggregate, event: any) {
  aggregate.requestCount += 1;
  if (event.usageKnown === true) {
    aggregate.usageKnownCount += 1;
    aggregate.inputTokens += tokenCount(event.inputTokens);
    aggregate.cachedInputTokens += tokenCount(event.cachedInputTokens);
    aggregate.outputTokens += tokenCount(event.outputTokens);
    aggregate.reasoningTokens += tokenCount(event.reasoningTokens);
    aggregate.totalTokens += tokenCount(event.totalTokens);
    addCacheSavings(aggregate, event);
  }
  if (hasValidCost(event)) {
    aggregate.pricedRequestCount += 1;
    const currency = String(event.cost.currency).toUpperCase();
    aggregate.costByCurrency.set(currency, (aggregate.costByCurrency.get(currency) || 0) + Number(event.cost.amount));
  }
}

function hasValidCost(event: any): boolean {
  return Boolean(event?.cost && Number.isFinite(Number(event.cost.amount)) && event.cost.currency);
}

function addCacheSavings(aggregate: Aggregate, event: any) {
  const currency = String(event?.cost?.currency || "").trim().toUpperCase();
  const pricing = event?.cost?.pricing;
  if (!currency || !pricing || typeof pricing !== "object") {
    return;
  }
  const inputRate = Number(pricing.inputPerMillion);
  const rawCachedRate = pricing.cachedInputPerMillion;
  if (rawCachedRate === null || rawCachedRate === undefined) {
    return;
  }
  const cachedRate = Number(rawCachedRate);
  if (!Number.isFinite(inputRate) || inputRate < 0 || !Number.isFinite(cachedRate) || cachedRate < 0 || inputRate <= cachedRate) {
    return;
  }
  const boundedCached = Math.min(tokenCount(event.cachedInputTokens), tokenCount(event.inputTokens));
  if (boundedCached <= 0) {
    return;
  }
  const saving = (boundedCached * (inputRate - cachedRate)) / 1_000_000;
  aggregate.cacheSavingsByCurrency.set(currency, (aggregate.cacheSavingsByCurrency.get(currency) || 0) + saving);
}

function addGroupedEvent(groups: Map<string, Aggregate> | undefined, key: string, event: any) {
  if (!groups) {
    return;
  }
  let aggregate = groups.get(key);
  if (!aggregate) {
    aggregate = createAggregate(startOfMonth(new Date(event.time)));
    groups.set(key, aggregate);
  }
  addEvent(aggregate, event);
}

function finalizeAggregate(aggregate: Aggregate) {
  return {
    startsAt: aggregate.startDate.toISOString(),
    requestCount: aggregate.requestCount,
    usageKnownCount: aggregate.usageKnownCount,
    usageCoverage: coverage(aggregate.usageKnownCount, aggregate.requestCount),
    pricedRequestCount: aggregate.pricedRequestCount,
    priceCoverage: coverage(aggregate.pricedRequestCount, aggregate.usageKnownCount),
    inputTokens: aggregate.inputTokens,
    cachedInputTokens: aggregate.cachedInputTokens,
    outputTokens: aggregate.outputTokens,
    reasoningTokens: aggregate.reasoningTokens,
    totalTokens: aggregate.totalTokens,
    costs: [...aggregate.costByCurrency.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([currency, amount]) => ({ currency, amount: Number(amount.toFixed(12)) })),
    cacheSavings: [...aggregate.cacheSavingsByCurrency.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([currency, amount]) => ({ currency, amount: Number(amount.toFixed(12)) })),
  };
}

function finalizeGroups(groups: Map<string, Aggregate> | undefined) {
  if (!groups) {
    return [];
  }
  return [...groups.entries()]
    .map(([name, aggregate]) => ({ name, ...finalizeAggregate(aggregate) }))
    .sort((left, right) => right.totalTokens - left.totalTokens || left.name.localeCompare(right.name));
}

function coverage(numerator: number, denominator: number): number {
  return denominator > 0 ? Number((numerator / denominator).toFixed(6)) : 1;
}

function utcMonthKeys(start: Date, end: Date): string[] {
  const keys: string[] = [];
  const cursor = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), 1));
  const last = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), 1));
  while (cursor <= last) {
    keys.push(`${cursor.getUTCFullYear()}-${String(cursor.getUTCMonth() + 1).padStart(2, "0")}`);
    cursor.setUTCMonth(cursor.getUTCMonth() + 1);
  }
  return keys;
}

function startOfDay(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

function startOfWeek(date: Date): Date {
  const start = startOfDay(date);
  const daysSinceMonday = (start.getDay() + 6) % 7;
  start.setDate(start.getDate() - daysSinceMonday);
  return start;
}

function startOfMonth(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), 1);
}

function startOfYear(date: Date): Date {
  return new Date(date.getFullYear(), 0, 1);
}

function resolveRangeStart(range: UsageRange, now: Date): Date | null {
  switch (range) {
    case "day":
      return startOfDay(now);
    case "7d":
      return startOfDay(addDays(now, -6));
    case "30d":
      return startOfDay(addDays(now, -29));
    case "week":
      return startOfWeek(now);
    case "month":
      return startOfMonth(now);
    case "year":
      return startOfYear(now);
    case "all":
      return null;
  }
}

function earliestEventDate(events: any[], fallback: Date): Date {
  let minTime = Infinity;
  for (const event of events) {
    const ms = new Date(event?.time).getTime();
    if (!Number.isNaN(ms) && ms < minTime) {
      minTime = ms;
    }
  }
  return Number.isFinite(minTime) ? new Date(minTime) : fallback;
}

function initSeriesBuckets(
  seriesMap: Map<string, Aggregate>,
  seriesModels: Map<string, Map<string, Aggregate>>,
  granularity: UsageGranularity,
  range: UsageRange,
  selectedStart: Date | null,
  currentTime: Date,
  events: any[],
  yearStart: Date,
) {
  if (granularity === "hour") {
    const day = startOfDay(currentTime);
    for (let hour = 0; hour < 24; hour += 1) {
      const bucketDate = new Date(day.getFullYear(), day.getMonth(), day.getDate(), hour);
      const key = localHourKey(bucketDate);
      seriesMap.set(key, createAggregate(bucketDate));
      seriesModels.set(key, new Map());
    }
    return;
  }
  if (granularity === "month") {
    const startMonth = range === "year"
      ? yearStart
      : startOfMonth(earliestEventDate(events, startOfMonth(currentTime)));
    const endMonth = startOfMonth(currentTime);
    const cursor = new Date(startMonth.getFullYear(), startMonth.getMonth(), 1);
    while (cursor <= endMonth) {
      const key = localMonthKey(cursor);
      seriesMap.set(key, createAggregate(new Date(cursor)));
      seriesModels.set(key, new Map());
      cursor.setMonth(cursor.getMonth() + 1);
    }
    return;
  }
  const startDay = startOfDay(selectedStart ?? addDays(currentTime, -29));
  const endDay = startOfDay(currentTime);
  const cursor = new Date(startDay);
  while (cursor <= endDay) {
    const key = localDateKey(cursor);
    seriesMap.set(key, createAggregate(new Date(cursor)));
    seriesModels.set(key, new Map());
    cursor.setDate(cursor.getDate() + 1);
  }
}

function seriesBucketKey(date: Date, granularity: UsageGranularity): string {
  if (granularity === "hour") {
    return localHourKey(date);
  }
  if (granularity === "month") {
    return localMonthKey(date);
  }
  return localDateKey(date);
}

function localMonthKey(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
}

function localHourKey(date: Date): string {
  return `${localDateKey(date)} ${String(date.getHours()).padStart(2, "0")}:00`;
}

function addDays(date: Date, amount: number): Date {
  const result = new Date(date);
  result.setDate(result.getDate() + amount);
  return result;
}

function localDateKey(date: Date): string {
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, "0"), String(date.getDate()).padStart(2, "0")].join("-");
}

function tokenCount(value: unknown): number {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? Math.trunc(number) : 0;
}

function validDate(value: unknown): Date {
  const date = value instanceof Date ? new Date(value) : new Date(value as string);
  if (Number.isNaN(date.getTime())) {
    throw new Error("Usage event time must be a valid date.");
  }
  return date;
}

function uniqueDimensionValues(events: any[], field: string, fallback: string): string[] {
  return [...new Set(events.map((event) => String(event?.[field] || fallback)))].sort((left, right) => left.localeCompare(right));
}
