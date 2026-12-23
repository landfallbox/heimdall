import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFile, mkdir } from "node:fs/promises";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { normalizeConfig, validateConfig } from "../../src/shared/config.ts";
import { readDataDirPointer } from "../../gui/electron/data-location.ts";
import { usageFileForEvent } from "../../src/shared/usage-store.ts";
import { normalizeUsage, normalizeUsageEvent, estimateUsageCost } from "../../src/shared/usage.ts";
import { createLogger } from "../../src/shared/logger.ts";
import { parseRemotePricing, validateRemotePricing } from "../../src/shared/pricing-updater.ts";
import { parseRemoteModelInfo } from "../../src/shared/model-info-schema.ts";

const fixtureRoot = resolve("test/fixtures/contracts");
const readJson = (relativePath: string) => JSON.parse(readFileSync(join(fixtureRoot, relativePath), "utf8"));

// Config normalization / validation / runtime revision.
for (const item of readJson("config.json").cases) {
  const normalized = normalizeConfig(item.input);
  assert.deepStrictEqual(normalized, item.expectedNormalized, `config normalized: ${item.name}`);
  const revision = createHash("sha256")
    .update(JSON.stringify({ router: normalized.router, vendors: normalized.vendors }))
    .digest("hex");
  assert.equal(revision, item.expectedRevision, `config revision: ${item.name}`);

  const validateWithout = () => validateConfig(normalized, { requireVendors: false, configPath: "config.json" });
  const validateWith = () => validateConfig(normalized, { requireVendors: true, configPath: "config.json" });
  if (item.validWithoutVendors) {
    assert.doesNotThrow(validateWithout, `config valid without vendors: ${item.name}`);
  } else {
    assert.throws(validateWithout, `config invalid without vendors: ${item.name}`);
  }
  if (item.validWithVendors) {
    assert.doesNotThrow(validateWith, `config valid with vendors: ${item.name}`);
  } else {
    assert.throws(validateWith, `config invalid with vendors: ${item.name}`);
  }
}

// data-location.ini decode / parse compatibility.
const pointerExpected = readJson("pointer/expected.json");
for (const [fileName, expected] of Object.entries(pointerExpected)) {
  assert.equal(readDataDirPointer(join(fixtureRoot, "pointer", fileName)), expected, `pointer: ${fileName}`);
}

// Usage event normalization (observed through the real store writer).
const usageTemp = mkdtempSync(join(tmpdir(), "heimdall-contract-usage-"));
try {
  // The Rust router writes the files; TS must produce the identical record
    // shape from the same raw event.
    for (const item of readJson("usage/events.json").cases) {
      const entry = normalizeUsageEvent(item.input);
      const filePath = usageFileForEvent(usageTemp, entry.time);
      await mkdir(join(usageTemp, "usage"), { recursive: true });
      await appendFile(filePath, `${JSON.stringify(entry)}\n`, "utf8");
    const lines = readFileSync(filePath, "utf8").trim().split(/\r?\n/);
    const parsed = JSON.parse(lines[lines.length - 1]);
    assert.deepStrictEqual(parsed, item.expected, `usage event: ${item.name}`);
  }
} finally {
  rmSync(usageTemp, { recursive: true, force: true });
}

for (const item of readJson("usage/normalize.json").cases) {
  assert.deepStrictEqual(normalizeUsage(item.body, item.format), item.expected, `normalizeUsage: ${item.name}`);
}

for (const item of readJson("usage/cost.json").cases) {
  assert.deepStrictEqual(estimateUsageCost(item.usage, item.pricing), item.expected, `estimateUsageCost: ${item.name}`);
}

// Log format / redaction.
const logTemp = mkdtempSync(join(tmpdir(), "heimdall-contract-log-"));
try {
  const logger = createLogger(logTemp) as any;
  const cases = readJson("log/cases.json").cases;
  for (const item of cases) {
    logger[item.level](item.event, item.data);
  }
  await new Promise<void>((resolveClose) => logger.close(resolveClose));
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, "0");
  const fileName = `router-${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}.log`;
  const lines = readFileSync(join(logTemp, "logs", fileName), "utf8").trim().split(/\r?\n/).map((line) => JSON.parse(line));
  assert.equal(lines.length, cases.length, "log line count");
  cases.forEach((item: any, index: number) => {
    const { time: _time, ...actual } = lines[index];
    assert.deepStrictEqual(actual, item.expected, `log line: ${item.event}`);
  });
} finally {
  rmSync(logTemp, { recursive: true, force: true });
}

// Cached / shared JSON schemas.
const validPricing = readJson("cache/pricing-valid.json");
assert.deepStrictEqual(validateRemotePricing(validPricing), validPricing);
assert.throws(() => parseRemotePricing(readJson("cache/pricing-invalid.json")));
const validModelInfo = readJson("cache/model-info-valid.json");
assert.deepStrictEqual(parseRemoteModelInfo(validModelInfo), validModelInfo);
assert.throws(() => parseRemoteModelInfo(readJson("cache/model-info-invalid.json")));

assert.doesNotThrow(() => validateRemotePricing(JSON.parse(readFileSync(resolve("data/pricing.json"), "utf8"))));
assert.doesNotThrow(() => parseRemoteModelInfo(JSON.parse(readFileSync(resolve("data/model-info.json"), "utf8"))));

// Control fixture is valid JSON (protocol structure is asserted on the Rust side).
assert.ok(readJson("control/messages.json").mainToRouter.length > 0);

console.log("contract fixtures: TS side passed");
