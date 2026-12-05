#!/usr/bin/env node
// CLI: refresh data/model-info.json from official model documentation pages.
//
// Usage:
//   node scripts/model-info-refresh/refresh-model-info.mjs [options]
//
// Options:
//   --only <vendor>       Only refresh the given vendor (repeatable).
//                         Vendors: anthropic, deepseek, google, kimi, glm,
//                         openai, mimo, minimax, qwen.
//   --dry-run             Print the report without writing any file.
//   --commit              After writing, create a model-info-refresh-YYYYMMDD
//                         branch, commit, and open a PR (for CI).
//   --from-file <dir>     Read vendor pages from fixture files in <dir>
//                         instead of the network (used by tests).
//   --data-file <path>    Read/write model info from <path> instead of
//                         data/model-info.json (used by tests).
//   --alert-file <path>   Save refresh warnings and assessment to this JSON file.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  evaluateModelInfoRisk,
  fetchText,
  formatModelInfo,
  mergeModelInfo,
  validateModelInfo,
} from "./lib.mjs";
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
    url: "https://mimo.mi.com/static/docs/quick-start/summary/model.md",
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
  const args = { only: [], dryRun: false, commit: false, fromFile: null, dataFile: null, alertFile: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--only") args.only.push(argv[++i]);
    else if (arg === "--dry-run") args.dryRun = true;
    else if (arg === "--commit") args.commit = true;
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
// data/model-info.json. Used by the circuit breaker.
function baselineIds(existing, vendor) {
  const prefixes = VENDORS[vendor].idPrefixes;
  return Object.keys(existing.models ?? {}).filter((id) =>
    prefixes.some((p) => id.startsWith(p)),
  );
}

function run(cmd, args) {
  return execFileSync(cmd, args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const dataFile = args.dataFile ?? DATA_FILE;
  const raw = fs.readFileSync(dataFile, "utf8");
  const existing = JSON.parse(raw);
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

  if (args.alertFile) {
    const alertData = {
      date: new Date().toISOString().slice(0, 10),
      runId: process.env.GITHUB_RUN_ID ?? null,
      vendorsRequested: selected,
      riskLevel: assessment.riskLevel,
      isSafeForAutoMerge: assessment.isSafeForAutoMerge,
      hasErrors: assessment.riskLevel !== "green",
      fetchErrors,
      warnings,
      added,
      modified,
      keptRetired,
      reasons: assessment.reasons,
    };
    fs.writeFileSync(args.alertFile, JSON.stringify(alertData, null, 2), "utf8");
  }

  if (!changed) {
    console.log("no changes; nothing to do");
    return;
  }
  if (args.dryRun) {
    console.log("dry run: not writing any file");
    return;
  }

  fs.writeFileSync(dataFile, nextRaw);
  if (dataFile === DATA_FILE) {
    run("node", [GENERATOR]);
    console.log(`wrote ${path.relative(ROOT, dataFile)} and regenerated src/model-info-data.ts`);
  } else {
    console.log(`wrote ${dataFile} (custom data file; src/model-info-data.ts not regenerated)`);
  }

  if (args.commit) {
    const date = new Date().toISOString().slice(0, 10).replace(/-/g, "");
    const branch = `model-info-refresh-${date}`;
    run("git", ["checkout", "-B", branch]);
    run("git", ["add", "data/model-info.json", "src/model-info-data.ts"]);
    const commitMessage = `chore(model-info): refresh model info from official docs\n\nadded: ${added.join(", ")}\nmodified: ${modified.join(", ")}\nkept retired: ${keptRetired.join(", ") || "-"}\n\nwarnings:\n${warnings.map((w) => `- ${w}`).join("\n") || "- none"}`;
    run("git", ["commit", "-m", commitMessage]);
    // checkout -B reuses the dated branch name on a same-day rerun, so force
    // the push; gh pr create does not push in non-interactive mode.
    run("git", ["push", "--force", "--set-upstream", "origin", branch]);

    const riskBadge = assessment.riskLevel === "green"
      ? "🟢 GREEN (Safe for auto-merge)"
      : assessment.riskLevel === "yellow"
        ? "🟡 YELLOW (Review suggested)"
        : "🔴 RED (High risk - Manual review required)";

    const prBody = [
      "Automatic refresh of `data/model-info.json` from official model documentation.",
      "",
      `### Gatekeeper Risk Assessment: ${riskBadge}`,
      ...(assessment.reasons.length > 0 ? assessment.reasons.map((r) => `- ${r}`) : ["- All guardrail checks passed."]),
      "",
      `**Added (${added.length})**: ${added.join(", ") || "none"}`,
      `**Modified (${modified.length})**: ${modified.join(", ") || "none"}`,
      `**Kept retired (${keptRetired.length})**: ${keptRetired.join(", ") || "none"}`,
      "",
      "**Warnings**",
      ...(warnings.length > 0 ? warnings.map((w) => `- ${w}`) : ["- none"]),
    ].join("\n");

    // 关闭同系列（model-info-refresh-*）的旧 PR：每日刷新只保留最新一个，避免 PR 列表积压。
    {
      const staleJq =
        `[.[] | select((.headRefName // "") | startswith("model-info-refresh-")) | select(.headRefName != "${branch}") | .number] | .[]`;
      const staleOut = run("gh", ["pr", "list", "--state", "open", "--json", "number,headRefName", "--jq", staleJq]);
      for (const num of staleOut.split("\n").map((s) => s.trim()).filter(Boolean)) {
        console.log(`closing stale refresh PR #${num}`);
        run("gh", ["pr", "close", num]);
      }
    }

    run("gh", [
      "pr", "create",
      "--head", branch,
      "--title", `chore(model-info): refresh model info ${date}`,
      "--body", prBody,
    ]);
    console.log(`opened PR on branch ${branch}`);

    if (assessment.isSafeForAutoMerge) {
      try {
        run("gh", ["pr", "merge", branch, "--auto", "--squash"]);
        console.log(`auto-merge enabled for PR on branch ${branch} (squash)`);
      } catch (mergeError) {
        console.warn(`Could not set auto-merge for PR (repository may have auto-merge disabled): ${mergeError.message}`);
      }
    } else {
      console.log(`PR kept open for manual review (risk level: ${assessment.riskLevel.toUpperCase()}). Auto-merge skipped.`);
    }
  }
}

main().catch((error) => {
  console.error(`model-info refresh failed: ${error.message}`);
  process.exit(1);
});
