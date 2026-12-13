#!/usr/bin/env node
// Pricing auto-refresh CLI.
//
// Usage:
//   node scripts/pricing-refresh/refresh-pricing.mjs [options]
//
// Options:
//   --only a,b,c           Only refresh the given vendors (default: all).
//   --dry-run              Report what would change; do not write anything.
//   --from-file <path>     Parse a saved page (fixture) instead of fetching.
//                          Requires --only with exactly one vendor.
//   --data-file <path>     Read/write this local pricing file (default: data/pricing.json).
//   --from-gist            Read baseline pricing from the configured GitHub Gist.
//   --publish-gist         Read baseline from Gist and publish updates directly to Gist
//                          when Gatekeeper risk is green (or with --force-publish).
//   --force-publish        Publish to Gist even when Gatekeeper risk is yellow/red.
//   --gist-id <id>         Override Gist ID (defaults to PRICING_GIST_ID env or src/remote-sources.ts).
//   --gist-file <name>     Override Gist filename (default: pricing.json).
//   --gist-token <token>   Override GitHub token (defaults to GIST_TOKEN or GH_TOKEN env).
//   --gist-api-base <url>  Override GitHub API base URL (used by tests).
//   --proposal-file <path> Write candidate pricing JSON here when Gist publish is held for review.
//   --alert-file <path>    Save scrape warnings and errors to this JSON file.
//
// The merge is add/modify-only (retired models are kept with a warning), and a
// per-vendor circuit breaker skips any vendor whose parse produced no models
// or lost more than half of its known models.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { PRICING_GIST_FILENAME, PRICING_GIST_ID, isPlaceholderGistValue } from "../../src/remote-sources.ts";
import { fetchGistFile, updateGistFile } from "../gist-client.mjs";
import {
  evaluatePricingRisk,
  fetchText,
  formatPricing,
  mergePricing,
  validatePricing,
} from "./lib.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const GENERATOR = path.join(ROOT, "scripts", "generate-pricing-data.mjs");

// Vendors that have a parser. Each entry points at the parser module and the
// fixture used by --from-file / tests (fixture names live in
// test/fixtures/pricing/).
export const VENDORS = {
  deepseek: { parser: "./parsers/deepseek.mjs", fixture: "deepseek.html" },
  google: { parser: "./parsers/google.mjs", fixture: "google-pricing.html" },
  kimi: { parser: "./parsers/kimi.mjs", fixture: "kimi-pricing.html" },
  openai: { parser: "./parsers/openai.mjs", fixture: "openai-pricing.html" },
  anthropic: { parser: "./parsers/anthropic.mjs", fixture: "anthropic-pricing.html" },
  glm: { parser: "./parsers/glm.mjs", fixture: "glm-pricing.md" },
  mimo: { parser: "./parsers/mimo.mjs", fixture: "mimo-pricing.md" },
  minimax: { parser: "./parsers/minimax.mjs", fixture: "minimax-pricing.html" },
  stepfun: { parser: "./parsers/stepfun.mjs", fixture: "stepfun-pricing.md" },
  qwen: { parser: "./parsers/qwen.mjs", fixture: "qwen-pricing.html" },
  sensenova: { parser: "./parsers/sensenova.mjs", fixture: "sensenova-pricing.html" },
};

function parseArgs(argv) {
  const args = {
    only: null,
    dryRun: false,
    fromFile: null,
    dataFile: null,
    fromGist: false,
    publishGist: false,
    forcePublish: false,
    gistId: null,
    gistFile: PRICING_GIST_FILENAME,
    gistToken: null,
    gistApiBase: null,
    proposalFile: null,
    alertFile: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--only") args.only = argv[++i];
    else if (arg === "--dry-run") args.dryRun = true;
    else if (arg === "--from-file") args.fromFile = argv[++i];
    else if (arg === "--data-file") args.dataFile = argv[++i];
    else if (arg === "--from-gist") args.fromGist = true;
    else if (arg === "--publish-gist") args.publishGist = true;
    else if (arg === "--force-publish") args.forcePublish = true;
    else if (arg === "--gist-id") args.gistId = argv[++i];
    else if (arg === "--gist-file") args.gistFile = argv[++i];
    else if (arg === "--gist-token") args.gistToken = argv[++i];
    else if (arg === "--gist-api-base") args.gistApiBase = argv[++i];
    else if (arg === "--proposal-file") args.proposalFile = argv[++i];
    else if (arg === "--alert-file") args.alertFile = argv[++i];
    else if (arg === "--help" || arg === "-h") args.help = true;
    else {
      console.error(`Unknown option: ${arg}`);
      process.exit(2);
    }
  }
  return args;
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

async function writeTextFile(filePath, content) {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, content, "utf8");
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log("Usage: node scripts/pricing-refresh/refresh-pricing.mjs [--only a,b] [--dry-run] [--from-file <path>] [--data-file <path>] [--from-gist] [--publish-gist] [--force-publish] [--gist-id <id>] [--gist-file <name>] [--proposal-file <path>] [--alert-file <path>]");
    return;
  }

  let vendorNames = Object.keys(VENDORS);
  if (args.only) {
    vendorNames = args.only.split(",").map((s) => s.trim()).filter(Boolean);
    for (const name of vendorNames) {
      if (!VENDORS[name]) {
        console.error(`Unknown vendor: ${name} (known: ${Object.keys(VENDORS).join(", ")})`);
        process.exit(2);
      }
    }
  }
  if (args.fromFile) {
    if (vendorNames.length !== 1) {
      console.error("--from-file requires --only with exactly one vendor");
      process.exit(2);
    }
    if (!existsSync(args.fromFile)) {
      console.error(`--from-file: file not found: ${args.fromFile}`);
      process.exit(2);
    }
  }
  if (args.publishGist && args.dryRun) {
    console.error("--publish-gist and --dry-run are mutually exclusive");
    process.exit(2);
  }

  const useGistSource = Boolean((args.fromGist || args.publishGist || args.gistId) && !args.dataFile);
  const gistId = String(args.gistId || process.env.PRICING_GIST_ID || PRICING_GIST_ID).trim();
  const gistToken = String(args.gistToken || process.env.GIST_TOKEN || process.env.GH_TOKEN || "").trim();
  const gistOptions = {
    gistId,
    filename: args.gistFile,
    token: gistToken,
    ...(args.gistApiBase ? { apiBaseUrl: args.gistApiBase } : {}),
  };

  if (args.publishGist || useGistSource) {
    if (isPlaceholderGistValue(gistId)) {
      throw new Error("PRICING_GIST_ID is not configured. Set vars.PRICING_GIST_ID or fill in PRICING_GIST_ID in src/remote-sources.ts.");
    }
  }
  if (args.publishGist && !gistToken) {
    throw new Error("GIST_TOKEN is required when --publish-gist is enabled.");
  }

  const dataFile = path.resolve(ROOT, args.dataFile ?? "data/pricing.json");
  const repoPricingPath = path.join(ROOT, "data", "pricing.json");
  const repoModelInfoPath = path.join(ROOT, "data", "model-info.json");
  const repoCatalogs = existsSync(repoPricingPath)
    ? (JSON.parse(await readFile(repoPricingPath, "utf8")).catalogs ?? {})
    : {};
  const retiredModelIds = new Set();
  if (existsSync(repoModelInfoPath)) {
    try {
      const modelInfo = JSON.parse(await readFile(repoModelInfoPath, "utf8"));
      for (const [id, entry] of Object.entries(modelInfo.models ?? {})) {
        if (entry?.retired) retiredModelIds.add(id);
      }
    } catch {}
  }

  let existing;
  if (useGistSource) {
    const rawFromGist = await fetchGistFile(gistOptions);
    if (rawFromGist !== null) {
      existing = JSON.parse(rawFromGist);
      console.log(`loaded baseline from Gist ${gistId}/${args.gistFile} (updatedAt: ${existing.updatedAt || "unknown"})`);
    } else {
      existing = JSON.parse(await readFile(dataFile, "utf8"));
      console.log(`Gist ${gistId} does not contain ${args.gistFile} yet; seeded baseline from ${path.relative(ROOT, dataFile)}`);
    }
  } else {
    existing = JSON.parse(await readFile(dataFile, "utf8"));
  }

  const vendorScrapes = [];
  const fetchErrors = [];
  for (const vendor of vendorNames) {
    const spec = VENDORS[vendor];
    const sourceUrl =
      (useGistSource ? repoCatalogs?.[vendor]?.sourceUrl : undefined) ??
      existing.catalogs?.[vendor]?.sourceUrl ??
      repoCatalogs?.[vendor]?.sourceUrl;
    let content;
    try {
      content = args.fromFile
        ? await readFile(args.fromFile, "utf8")
        : await fetchText(sourceUrl);
    } catch (error) {
      fetchErrors.push(`${vendor}: ${error.message}`);
      continue;
    }
    const { parse } = await import(new URL(spec.parser, import.meta.url));
    let models;
    try {
      models = await parse(content);
    } catch (error) {
      fetchErrors.push(`${vendor}: parse failed: ${error.message}`);
      continue;
    }
    const baseline = existing.catalogs?.[vendor]?.models
      ? Object.keys(existing.catalogs[vendor].models)
      : [];
    const activeBaseline = baseline.filter((id) => !retiredModelIds.has(id));
    vendorScrapes.push({ vendor, models, baselineIds: baseline, activeBaselineIds: activeBaseline });
  }

  const { data, added, modified, keptRetired, warnings, acceptedVendors, priceDeltaAnomalies = [] } =
    mergePricing(existing, vendorScrapes);

  if (useGistSource) {
    for (const vendor of vendorNames) {
      const repoUrl = repoCatalogs?.[vendor]?.sourceUrl;
      if (repoUrl && data.catalogs?.[vendor] && data.catalogs[vendor].sourceUrl !== repoUrl) {
        data.catalogs[vendor] = { ...data.catalogs[vendor], sourceUrl: repoUrl };
      }
    }
  }

  const stampChanged = () => {
    for (const vendor of vendorNames) {
      if (added.some((e) => e.startsWith(`${vendor}/`)) || modified.some((e) => e.startsWith(`${vendor}/`))) {
        data.catalogs[vendor] = { ...data.catalogs[vendor], updatedAt: today() };
      }
    }
    data.updatedAt = today();
  };

  const changed = added.length > 0 || modified.length > 0;
  if (changed) stampChanged();

  const assessment = evaluatePricingRisk({
    warnings,
    fetchErrors,
    added,
    modified,
    priceDeltaAnomalies,
  });

  console.log(`vendors: ${vendorNames.join(", ")}`);
  for (const w of warnings) console.log(`warn: ${w}`);
  for (const e of fetchErrors) console.log(`error: ${e}`);
  console.log(`added: ${added.length ? added.join(", ") : "none"}`);
  console.log(`modified: ${modified.length ? modified.join(", ") : "none"}`);
  console.log(`kept retired: ${keptRetired.length ? keptRetired.join(", ") : "none"}`);
  console.log(`gatekeeper risk: ${assessment.riskLevel.toUpperCase()} (auto-merge safe: ${assessment.isSafeForAutoMerge})`);
  for (const r of assessment.reasons) console.log(`gatekeeper reason: ${r}`);

  let publishedToGist = false;
  let heldForReview = false;

  const writeAlerts = async () => {
    if (!args.alertFile) return;
    const alertData = {
      date: today(),
      runId: process.env.GITHUB_RUN_ID ?? null,
      vendorsRequested: vendorNames,
      riskLevel: assessment.riskLevel,
      isSafeForAutoMerge: assessment.isSafeForAutoMerge,
      hasErrors: assessment.riskLevel !== "green",
      publishMode: args.publishGist ? "gist" : "local",
      gistId: useGistSource ? gistId : null,
      publishedToGist,
      heldForReview,
      fetchErrors,
      warnings,
      priceDeltaAnomalies,
      added,
      modified,
      keptRetired,
      reasons: assessment.reasons,
    };
    await writeTextFile(path.resolve(ROOT, args.alertFile), JSON.stringify(alertData, null, 2));
  };

  await writeAlerts();

  const allRequestedFailed = vendorNames.length > 0 && acceptedVendors.length === 0;

  if (!changed) {
    console.log("no changes; nothing to do");
    await writeAlerts();
    if (allRequestedFailed) process.exit(1);
    return;
  }

  const validated = validatePricing(data);
  const serialized = formatPricing(validated);

  if (args.dryRun) {
    console.log("dry-run: would update " + (useGistSource ? `Gist ${gistId}/${args.gistFile}` : path.relative(ROOT, dataFile)));
    if (!useGistSource) {
      console.log("dry-run: would regenerate src/pricing-data.ts");
    }
    await writeAlerts();
    if (allRequestedFailed) process.exit(1);
    return;
  }

  if (args.publishGist) {
    const canPublish = assessment.isSafeForAutoMerge || args.forcePublish;
    if (canPublish) {
      const result = await updateGistFile({
        ...gistOptions,
        content: serialized,
      });
      publishedToGist = true;
      console.log(`published ${args.gistFile} to Gist ${result.id}${result.htmlUrl ? ` (${result.htmlUrl})` : ""}${args.forcePublish && !assessment.isSafeForAutoMerge ? " [forced]" : ""}`);
    } else {
      heldForReview = true;
      if (args.proposalFile) {
        const proposalPath = path.resolve(ROOT, args.proposalFile);
        await writeTextFile(proposalPath, serialized);
        console.log(`wrote held proposal to ${path.relative(ROOT, proposalPath)}`);
      }
      console.log(`Gist publish held for manual review (risk level: ${assessment.riskLevel.toUpperCase()}).`);
    }
    await writeAlerts();
    if (allRequestedFailed) process.exit(1);
    return;
  }

  await writeTextFile(dataFile, serialized);
  if (!args.dataFile) {
    execFileSync(process.execPath, [GENERATOR], { cwd: ROOT, stdio: "inherit" });
    console.log(`updated ${path.relative(ROOT, dataFile)} and regenerated src/pricing-data.ts`);
  } else {
    console.log(`updated ${dataFile} (custom data file; src/pricing-data.ts not regenerated)`);
  }

  await writeAlerts();
  if (allRequestedFailed) process.exit(1);
}

main().catch((error) => {
  console.error(error.message ?? String(error));
  process.exit(1);
});
