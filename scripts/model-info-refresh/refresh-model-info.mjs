#!/usr/bin/env node
// CLI: refresh model metadata from official model documentation pages.
//
// Usage:
//   node scripts/model-info-refresh/refresh-model-info.mjs [options]
//
// Options:
//   --only <vendor>        Only refresh the given vendor (repeatable).
//                          Vendors: anthropic, deepseek, google, kimi, glm,
//                          openai, mimo, minimax, qwen.
//   --dry-run              Print the report without writing any file.
//   --from-gist            Read baseline model info from the configured GitHub Gist.
//   --publish-gist         Read baseline from Gist and publish updates directly to Gist
//                          when Gatekeeper risk is green (or with --force-publish).
//   --force-publish        Publish to Gist even when Gatekeeper risk is yellow/red.
//   --gist-id <id>         Override Gist ID (defaults to MODEL_INFO_GIST_ID env or src/remote-sources.ts).
//   --gist-file <name>     Override Gist filename (default: model-info.json).
//   --gist-token <token>   Override GitHub token (defaults to GIST_TOKEN or GH_TOKEN env).
//   --gist-api-base <url>  Override GitHub API base URL (used by tests).
//   --proposal-file <path> Write candidate model-info JSON here when Gist publish is held for review.
//   --from-file <dir>      Read vendor pages from fixture files in <dir>
//                          instead of the network (used by tests).
//   --data-file <path>     Read/write model info from <path> instead of
//                          data/model-info.json (used by tests).
//   --alert-file <path>    Save refresh warnings and assessment to this JSON file.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MODEL_INFO_GIST_FILENAME, MODEL_INFO_GIST_ID, isPlaceholderGistValue } from "../../src/remote-sources.ts";
import { fetchGistFile, updateGistFile } from "../gist-client.mjs";
import {
  evaluateModelInfoRisk,
  fetchText,
  formatModelInfo,
  mergeModelInfo,
  validateModelInfo,
} from "./lib.mjs";
import { fetchAggregateSources } from "./aggregate-sources.mjs";
import * as anthropic from "./parsers/anthropic.mjs";
import * as deepseek from "./parsers/deepseek.mjs";
import * as glm from "./parsers/glm.mjs";
import * as google from "./parsers/google.mjs";
import * as kimi from "./parsers/kimi.mjs";
import * as mimo from "./parsers/mimo.mjs";
import * as minimax from "./parsers/minimax.mjs";
import * as openai from "./parsers/openai.mjs";
import * as qwen from "./parsers/qwen.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const DATA_FILE = path.join(ROOT, "data/model-info.json");
const GENERATOR = path.join(ROOT, "scripts/generate-model-info-data.mjs");

const VENDORS = {
  anthropic: {
    url: "https://platform.claude.com/docs/en/models/overview",
    fixture: "anthropic.html",
    idPrefixes: ["claude-"],
    parser: anthropic,
  },
  deepseek: {
    url: "https://api-docs.deepseek.com/quick_start/pricing",
    fixture: "deepseek.html",
    idPrefixes: ["deepseek-"],
    parser: deepseek,
  },
  google: {
    url: "https://ai.google.dev/gemini-api/docs/models",
    fixture: "google-list.html",
    idPrefixes: ["gemini-"],
    parser: google,
  },
  kimi: {
    url: "https://platform.kimi.ai/docs/models.md",
    fixture: "kimi-models.md",
    idPrefixes: ["kimi-", "moonshot-"],
    parser: kimi,
  },
  glm: {
    url: "https://docs.bigmodel.cn/cn/guide/models",
    fixture: "glm-index.html",
    idPrefixes: ["glm-"],
    parser: glm,
  },
  openai: {
    url: "https://developers.openai.com/api/docs/models/all",
    fixture: "openai-all.html",
    // Every family OpenAI has ever shipped that still appears in
    // data/model-info.json; the circuit breaker baseline must cover all of
    // them or they would be counted as "missing" on every run.
    idPrefixes: [
      "gpt-", "o1", "o3", "o4",
      "text-embedding-", "text-moderation-", "omni-", "chat-", "chatgpt-",
      "codex-", "computer-use-", "babbage-", "davinci-",
    ],
    parser: openai,
  },
  mimo: {
    url: "https://mimo.mi.com/docs/en-US/quick-start/summary/model.md",
    fixture: "mimo-models.md",
    idPrefixes: ["mimo-"],
    parser: mimo,
  },
  minimax: {
    url: "https://platform.minimaxi.com/docs/guides/text-generation.md",
    fixture: "minimax-text-generation.md",
    idPrefixes: ["MiniMax-"],
    parser: minimax,
  },
  qwen: {
    url: "https://help.aliyun.com/zh/model-studio/model-list-text-generation",
    fixture: "qwen-index.html",
    idPrefixes: ["qwen"],
    parser: qwen,
  },
};

function parseArgs(argv) {
  const args = {
    only: [],
    dryRun: false,
    fromGist: false,
    publishGist: false,
    forcePublish: false,
    gistId: null,
    gistFile: MODEL_INFO_GIST_FILENAME,
    gistToken: null,
    gistApiBase: null,
    proposalFile: null,
    fromFile: null,
    dataFile: null,
    alertFile: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--only") {
      for (const item of String(argv[++i] || "").split(",").map((s) => s.trim()).filter(Boolean)) {
        args.only.push(item);
      }
    } else if (arg === "--dry-run") args.dryRun = true;
    else if (arg === "--from-gist") args.fromGist = true;
    else if (arg === "--publish-gist") args.publishGist = true;
    else if (arg === "--force-publish") args.forcePublish = true;
    else if (arg === "--gist-id") args.gistId = argv[++i];
    else if (arg === "--gist-file") args.gistFile = argv[++i];
    else if (arg === "--gist-token") args.gistToken = argv[++i];
    else if (arg === "--gist-api-base") args.gistApiBase = argv[++i];
    else if (arg === "--proposal-file") args.proposalFile = path.resolve(argv[++i]);
    else if (arg === "--from-file") args.fromFile = path.resolve(argv[++i]);
    else if (arg === "--data-file") args.dataFile = path.resolve(argv[++i]);
    else if (arg === "--alert-file") args.alertFile = path.resolve(argv[++i]);
    else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  for (const vendor of args.only) {
    if (!VENDORS[vendor]) throw new Error(`unknown vendor: ${vendor}`);
  }
  if (args.publishGist && args.dryRun) {
    throw new Error("--publish-gist and --dry-run are mutually exclusive");
  }
  return args;
}

// Fixture-mode fetcher: maps a URL to a file in the fixture directory.
function makeFixtureFetcher(dir) {
  return async (url) => {
    const file = urlToFixtureFile(url);
    const filePath = path.join(dir, file);
    if (!fs.existsSync(filePath)) {
      throw new Error(`fixture not found: ${file}`);
    }
    return fs.readFileSync(filePath, "utf8");
  };
}

function urlToFixtureFile(url) {
  const parsed = new URL(url);
  if (parsed.hostname === "platform.claude.com") {
    if (parsed.pathname === "/docs/en/build-with-claude/effort.md") return "anthropic-effort.md";
    return "anthropic.html";
  }
  if (parsed.hostname === "api-docs.deepseek.com") {
    if (parsed.pathname === "/api/create-chat-completion/") return "deepseek-api.html";
    return "deepseek.html";
  }
  if (parsed.hostname === "platform.kimi.ai") {
    if (parsed.pathname === "/docs/api/models-overview.md") return "kimi-models-overview.md";
    return "kimi-models.md";
  }
  if (parsed.hostname === "ai.google.dev") {
    if (parsed.pathname === "/gemini-api/docs/models") return "google-list.html";
    if (parsed.pathname === "/gemini-api/docs/thinking.md") return "google-thinking.md";
    const m = /^\/gemini-api\/docs\/models\/([^/]+)$/.exec(parsed.pathname);
    if (m) return `google-${m[1]}.html`;
  }
  if (parsed.hostname === "docs.bigmodel.cn") {
    if (parsed.pathname === "/cn/guide/models") return "glm-index.html";
    if (parsed.pathname === "/openapi/openapi.json") return "glm-openapi.json";
    const m = /^\/cn\/guide\/models\/[a-z-]+\/([a-z0-9._-]+)\.md$/.exec(parsed.pathname);
    if (m) return `glm-${m[1]}.md`;
  }
  if (parsed.hostname === "developers.openai.com") {
    if (parsed.pathname === "/api/docs/models/all") return "openai-all.html";
    const m = /^\/api\/docs\/models\/([^/]+)$/.exec(parsed.pathname);
    if (m) return `openai-${m[1]}.html`;
  }
  if (parsed.hostname === "help.aliyun.com") {
    if (parsed.pathname === "/zh/model-studio/model-list-text-generation") return "qwen-index.html";
    if (parsed.pathname === "/zh/model-studio/qwen-api-via-openai-responses") return "qwen-responses.html";
    const m = /^\/zh\/model-studio\/([a-z0-9.\-]+)$/.exec(parsed.pathname);
    if (m) return `qwen-${m[1]}.html`;
  }
  if (parsed.hostname === "mimo.mi.com") {
    if (parsed.pathname === "/static/docs/api/chat/responses-post.md") return "mimo-responses.md";
    return "mimo-models.md";
  }
  if (parsed.hostname === "platform.minimaxi.com" || parsed.hostname === "platform.minimax.cn") {
    if (parsed.pathname === "/docs/guides/text-generation.md") return "minimax-text-generation.md";
  }
  throw new Error(`no fixture mapping for ${url}`);
}

// The ids a vendor is expected to own, based on the ids already present in
// the baseline model-info data. Used by the circuit breaker.
function baselineIds(existing, vendor) {
  const prefixes = VENDORS[vendor].idPrefixes;
  return Object.keys(existing.models ?? {}).filter((id) =>
    prefixes.some((p) => id.startsWith(p)),
  );
}

function run(cmd, args) {
  return execFileSync(cmd, args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function writeFileEnsured(targetPath, content) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, content, "utf8");
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const useGistSource = Boolean((args.fromGist || args.publishGist || args.gistId) && !args.dataFile);
  const gistId = String(args.gistId || process.env.MODEL_INFO_GIST_ID || MODEL_INFO_GIST_ID).trim();
  const gistToken = String(args.gistToken || process.env.GIST_TOKEN || process.env.GH_TOKEN || "").trim();
  const gistOptions = {
    gistId,
    filename: args.gistFile,
    token: gistToken,
    ...(args.gistApiBase ? { apiBaseUrl: args.gistApiBase } : {}),
  };

  if (args.publishGist || useGistSource) {
    if (isPlaceholderGistValue(gistId)) {
      throw new Error("MODEL_INFO_GIST_ID is not configured. Set vars.MODEL_INFO_GIST_ID or fill in MODEL_INFO_GIST_ID in src/remote-sources.ts.");
    }
  }
  if (args.publishGist && !gistToken) {
    throw new Error("GIST_TOKEN is required when --publish-gist is enabled.");
  }

  const dataFile = args.dataFile ?? DATA_FILE;
  let existing;
  if (useGistSource) {
    const rawFromGist = await fetchGistFile(gistOptions);
    if (rawFromGist !== null) {
      existing = JSON.parse(rawFromGist);
      console.log(`loaded baseline from Gist ${gistId}/${args.gistFile} (updatedAt: ${existing.updatedAt || "unknown"})`);
    } else {
      existing = JSON.parse(fs.readFileSync(dataFile, "utf8"));
      console.log(`Gist ${gistId} does not contain ${args.gistFile} yet; seeded baseline from ${path.relative(ROOT, dataFile)}`);
    }
  } else {
    existing = JSON.parse(fs.readFileSync(dataFile, "utf8"));
  }

  const warnings = [];
  const fetchErrors = [];
  const vendorScrapes = [];
  const report = [];

  const selected = args.only.length > 0 ? args.only : Object.keys(VENDORS);
  const fetcher = args.fromFile ? makeFixtureFetcher(args.fromFile) : (url) => fetchText(url);

  for (const vendor of selected) {
    const { url, parser } = VENDORS[vendor];
    let content;
    try {
      content = await fetcher(url);
    } catch (error) {
      warnings.push(`${vendor}: failed to fetch ${url}: ${error.message}`);
      fetchErrors.push(`${vendor}: fetch failed (${error.message})`);
      report.push(`${vendor}: FETCH FAILED (${error.message})`);
      continue;
    }
    const ctx = {
      fetchText: fetcher,
      warn: (message) => warnings.push(`${vendor}: ${message}`),
      listUrl: url,
    };
    let models;
    try {
      models = await parser.parse(content, ctx);
    } catch (error) {
      warnings.push(`${vendor}: parse failed: ${error.message}`);
      fetchErrors.push(`${vendor}: parse failed (${error.message})`);
      report.push(`${vendor}: PARSE FAILED (${error.message})`);
      continue;
    }
    const count = Object.keys(models).length;
    report.push(`${vendor}: ${count} models scraped`);
    vendorScrapes.push({ vendor, models, baselineIds: baselineIds(existing, vendor) });
  }

  // Aggregate registries (OpenRouter, LiteLLM) enrich gaps the official pages
  // leave; skipped in fixture mode and on explicit opt-out so tests stay
  // offline.
  if (!args.fromFile && !process.env.MODEL_INFO_SKIP_AGGREGATES) {
    const aggregates = await fetchAggregateSources({
      fetchText: fetcher,
      existing,
      warn: (message) => warnings.push(message),
    });
    vendorScrapes.push(...aggregates.vendorScrapes);
    warnings.push(...aggregates.warnings);
    report.push(`aggregates: ${aggregates.vendorScrapes.length} vendor buckets`);
  }

  const merged = mergeModelInfo(existing, vendorScrapes);
  const { data, added, modified, keptRetired } = merged;
  warnings.push(...merged.warnings);
  const changed = added.length > 0 || modified.length > 0;
  if (changed) {
    // Never move the date backwards (UTC date can lag a local updatedAt).
    const today = new Date().toISOString().slice(0, 10);
    data.updatedAt = today > existing.updatedAt ? today : existing.updatedAt;
  }

  let nextRaw = null;
  if (changed) {
    validateModelInfo(data);
    nextRaw = formatModelInfo(data);
  }

  const assessment = evaluateModelInfoRisk({
    warnings,
    fetchErrors,
    added,
    modified,
  });

  console.log("model-info refresh report");
  for (const line of report) console.log(`  ${line}`);
  console.log(`  added (${added.length}): ${added.join(", ") || "-"}`);
  console.log(`  modified (${modified.length}): ${modified.join(", ") || "-"}`);
  console.log(`  kept retired (${keptRetired.length}): ${keptRetired.join(", ") || "-"}`);
  for (const warning of warnings) console.log(`  warning: ${warning}`);
  console.log(`  gatekeeper risk: ${assessment.riskLevel.toUpperCase()} (auto-merge safe: ${assessment.isSafeForAutoMerge})`);
  for (const reason of assessment.reasons) console.log(`  gatekeeper reason: ${reason}`);
  console.log(`  updatedAt: ${existing.updatedAt} -> ${changed ? data.updatedAt : existing.updatedAt}${changed ? "" : " (unchanged)"}`);

  let publishedToGist = false;
  let heldForReview = false;

  const writeAlertFile = () => {
    if (!args.alertFile) return;
    const alertData = {
      date: new Date().toISOString().slice(0, 10),
      runId: process.env.GITHUB_RUN_ID ?? null,
      vendorsRequested: selected,
      riskLevel: assessment.riskLevel,
      isSafeForAutoMerge: assessment.isSafeForAutoMerge,
      hasErrors: assessment.riskLevel !== "green",
      publishMode: args.publishGist ? "gist" : "local",
      gistId: useGistSource ? gistId : null,
      publishedToGist,
      heldForReview,
      fetchErrors,
      warnings,
      added,
      modified,
      keptRetired,
      reasons: assessment.reasons,
    };
    writeFileEnsured(args.alertFile, JSON.stringify(alertData, null, 2));
  };

  if (!changed) {
    writeAlertFile();
    console.log("no changes; nothing to do");
    return;
  }
  if (args.dryRun) {
    writeAlertFile();
    console.log("dry run: not writing any file");
    return;
  }

  if (args.publishGist) {
    const canPublish = assessment.isSafeForAutoMerge || args.forcePublish;
    if (canPublish) {
      const result = await updateGistFile({
        ...gistOptions,
        content: nextRaw,
      });
      publishedToGist = true;
      console.log(`published ${args.gistFile} to Gist ${result.id}${result.htmlUrl ? ` (${result.htmlUrl})` : ""}${args.forcePublish && !assessment.isSafeForAutoMerge ? " [forced]" : ""}`);
    } else {
      heldForReview = true;
      if (args.proposalFile) {
        writeFileEnsured(args.proposalFile, nextRaw);
        console.log(`wrote held proposal to ${path.relative(ROOT, args.proposalFile)}`);
      }
      console.log(`Gist publish held for manual review (risk level: ${assessment.riskLevel.toUpperCase()}).`);
    }
    writeAlertFile();
    return;
  }

  writeFileEnsured(dataFile, nextRaw);
  if (dataFile === DATA_FILE) {
    run("node", [GENERATOR]);
    console.log(`wrote ${path.relative(ROOT, dataFile)} and regenerated src/model-info-data.ts`);
  } else {
    console.log(`wrote ${dataFile} (custom data file; src/model-info-data.ts not regenerated)`);
  }
  writeAlertFile();
}

main().catch((error) => {
  console.error(`model-info refresh failed: ${error.message}`);
  process.exit(1);
});
