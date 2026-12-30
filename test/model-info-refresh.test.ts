import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  evaluateModelInfoRisk,
  isValidModelId,
  mergeModelInfo,
  NOISE_WORDS,
} from "../scripts/model-info-refresh/lib.mjs";
import {
  collectLiteLLM,
  collectOpenRouter,
  fetchAggregateSources,
} from "../scripts/model-info-refresh/aggregate-sources.mjs";
import * as anthropic from "../scripts/model-info-refresh/parsers/anthropic.mjs";
import * as deepseek from "../scripts/model-info-refresh/parsers/deepseek.mjs";
import * as glm from "../scripts/model-info-refresh/parsers/glm.mjs";
import * as google from "../scripts/model-info-refresh/parsers/google.mjs";
import * as kimi from "../scripts/model-info-refresh/parsers/kimi.mjs";
import * as mimo from "../scripts/model-info-refresh/parsers/mimo.mjs";
import * as minimax from "../scripts/model-info-refresh/parsers/minimax.mjs";
import * as openai from "../scripts/model-info-refresh/parsers/openai.mjs";
import * as qwen from "../scripts/model-info-refresh/parsers/qwen.mjs";

const FIXTURES = new URL("./fixtures/model-info/", import.meta.url);
const fixture = (name: string) => readFileSync(new URL(name, FIXTURES), "utf8");

// .mjs parsers are typed as returning {}; narrow the results here.
type ScrapedModel = {
  contextWindow?: number;
  maxOutputTokens?: number;
  capabilities?: Record<string, boolean>;
  displayName?: string;
  supportsReasoningEffort?: string[];
};
type ScrapedModels = Record<string, ScrapedModel>;

// --- anthropic parser (overview + effort page, fixture-backed fetch) ---
{
  const warnings: string[] = [];
  const effortUrls: string[] = [];
  const models = (await anthropic.parse(fixture("anthropic.html"), {
    fetchText: async (url: string) => {
      const parsed = new URL(url);
      if (parsed.pathname === "/docs/en/build-with-claude/effort.md") {
        effortUrls.push(url);
        return fixture("anthropic-effort.md");
      }
      throw new Error(`unexpected fetch ${url}`);
    },
    warn: (message: string) => warnings.push(message),
  })) as ScrapedModels;
  const expected = ["claude-fable-5-1", "claude-haiku-5-5", "claude-opus-5-5", "claude-sonnet-5-5"];
  assert.deepEqual(Object.keys(models).sort(), expected);
  // The effort page is fetched exactly once.
  assert.equal(effortUrls.length, 1);
  for (const id of expected) {
    assert.equal(models[id].contextWindow, 1048576);
    assert.equal(models[id].maxOutputTokens, 131072);
    assert.deepEqual(models[id].capabilities, { thinking: true });
    // All four fixture models are in both the xhigh and max lists.
    assert.deepEqual(models[id].supportsReasoningEffort, ["low", "medium", "high", "xhigh", "max"]);
  }
  assert.equal(warnings.length, 0);
}

// --- anthropic parser: per-model effort tiers (max-only, base-only, unsupported) ---
{
  const warnings: string[] = [];
  const models = (await anthropic.parse(fixture("anthropic.html"), {
    fetchText: async (url: string) => {
      if (new URL(url).pathname === "/docs/en/build-with-claude/effort.md")
        return fixture("anthropic-effort-tiered.md");
      throw new Error(`unexpected fetch ${url}`);
    },
    warn: (message: string) => warnings.push(message),
  })) as ScrapedModels;
  // Fable 5.1 is in both the xhigh and max lists.
  assert.deepEqual(models["claude-fable-5-1"].supportsReasoningEffort, ["low", "medium", "high", "xhigh", "max"]);
  // Opus 5.5 is xhigh-only.
  assert.deepEqual(models["claude-opus-5-5"].supportsReasoningEffort, ["low", "medium", "high", "xhigh"]);
  // Sonnet 5.5 is in supportedModels but no higher level.
  assert.deepEqual(models["claude-sonnet-5-5"].supportsReasoningEffort, ["low", "medium", "high"]);
  // Haiku 5.5 is not in supportedModels at all.
  assert.equal("supportsReasoningEffort" in models["claude-haiku-5-5"], false);
  assert.equal(warnings.length, 0);
}

// --- anthropic parser: effort fetch failure degrades to no effort ---
{
  const warnings: string[] = [];
  const models = (await anthropic.parse(fixture("anthropic.html"), {
    fetchText: async () => {
      throw new Error("boom");
    },
    warn: (message: string) => warnings.push(message),
  })) as ScrapedModels;
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0].includes("failed to fetch effort page"));
  for (const id of Object.keys(models)) {
    assert.equal("supportsReasoningEffort" in models[id], false);
    // Core fields still parsed.
    assert.equal(models[id].contextWindow, 1048576);
  }
}

// --- anthropic parser: negative Thinking cell ---
{
  const models = (await anthropic.parse(fixture("anthropic-thinking-negative.html"))) as ScrapedModels;
  assert.deepEqual(Object.keys(models).sort(), ["claude-affirm-1-0", "claude-neg-1-0"]);
  assert.deepEqual(models["claude-affirm-1-0"].capabilities, { thinking: true });
  // "No" must not be treated as thinking support.
  assert.equal(models["claude-neg-1-0"].capabilities, undefined);
}

// --- deepseek parser ---
{
  const warnings: string[] = [];
  const models = (await deepseek.parse(fixture("deepseek.html"), {
    fetchText: async (url: string) => {
      assert.ok(url.includes("create-chat-completion"), `unexpected fetch ${url}`);
      return fixture("deepseek-api.html");
    },
    warn: (message: string) => warnings.push(message),
  })) as ScrapedModels;
  assert.deepEqual(Object.keys(models).sort(), ["deepseek-flash", "deepseek-v4-pro"]);
  for (const id of ["deepseek-flash", "deepseek-v4-pro"]) {
    assert.equal(models[id].contextWindow, 1048576);
    assert.equal(models[id].maxOutputTokens, 393216);
    // Global effort enum from the API reference; minimal/medium/xhigh are
    // compatibility aliases and must not appear.
    assert.deepEqual(models[id].supportsReasoningEffort, ["none", "low", "high", "max"]);
  }
  // Vision is per-model in the fixture: flash supports it, v4-pro does not.
  assert.deepEqual(models["deepseek-flash"].capabilities, { thinking: true, toolCalling: true, vision: true });
  assert.deepEqual(models["deepseek-v4-pro"].capabilities, { thinking: true, toolCalling: true, vision: false });
  assert.equal(warnings.length, 0);
}

// --- google parser (list + detail, fixture-backed fetch) ---
{
  const listIds = google.extractListIds(fixture("google-list.html"));
  // The (Shut down) row's slug is skipped; the rest come back in document
  // order without duplicates.
  assert.deepEqual(listIds, ["gemini-4-carbon", "gemini-omni-flash", "gemini-2.5-flash"]);
  assert.ok(!listIds.includes("gemini-2.0-flash"));
  assert.equal(new Set(listIds).size, listIds.length);

  // parseDetail keeps the concrete model code in `id`; parse() deletes it.
  const detail = google.parseDetail(fixture("google-gemini-4-carbon.html")) as ScrapedModel & { id?: string };
  assert.equal(detail.id, "gemini-4-carbon");
  assert.equal(detail.contextWindow, 1048576);
  assert.equal(detail.maxOutputTokens, 65536);
  assert.deepEqual(detail.capabilities, { vision: true, toolCalling: true, thinking: true });

  const warnings: string[] = [];
  const thinkingUrls: string[] = [];
  const models = await google.parse(fixture("google-list.html"), {
    fetchText: async (url: string) => {
      const parsed = new URL(url);
      if (parsed.pathname === "/gemini-api/docs/thinking.md") {
        thinkingUrls.push(url);
        return fixture("google-thinking.md");
      }
      const id = parsed.pathname.split("/").pop();
      return fixture(`google-${id}.html`);
    },
    warn: (message: string) => warnings.push(message),
  }) as ScrapedModels;
  // The omni detail page names a concrete model code, so the scraped entry
  // is keyed gemini-omni-1.2-flash rather than the list-page slug.
  assert.deepEqual(Object.keys(models).sort(), [
    "gemini-2.5-flash",
    "gemini-4-carbon",
    "gemini-omni-1.2-flash",
  ]);
  assert.equal(models["gemini-4-carbon"].contextWindow, 1048576);
  assert.equal(models["gemini-omni-1.2-flash"].contextWindow, 131072);
  assert.equal(models["gemini-omni-1.2-flash"].maxOutputTokens, 65536);
  // The thinking page is fetched exactly once and maps models to their
  // supported levels.
  assert.equal(thinkingUrls.length, 1);
  assert.deepEqual(models["gemini-4-carbon"].supportsReasoningEffort, ["low", "medium", "high"]);
  assert.equal(warnings.length, 0);

  // A failed thinking-page fetch degrades to "no effort" without dropping the
  // model or failing the parse.
  const degradedWarnings: string[] = [];
  const degraded = await google.parse(fixture("google-list.html"), {
    fetchText: async (url: string) => {
      if (url.includes("/thinking.md")) throw new Error("network down");
      const id = new URL(url).pathname.split("/").pop();
      return fixture(`google-${id}.html`);
    },
    warn: (message: string) => degradedWarnings.push(message),
  }) as ScrapedModels;
  assert.equal(Object.keys(degraded).length, 3);
  assert.equal("supportsReasoningEffort" in degraded["gemini-4-carbon"], false);
  assert.match(degradedWarnings.join("\n"), /thinking page/);
}

// --- google parser: AI Studio markdown list (current page shape) ---
{
  // The list arrives as the <noscript> markdown payload (browser fetch); the
  // raw markdown response takes the same code path through parse().
  // Slugs without a captured detail page get a minimal stub (title + model
  // code) so their presence can be asserted.
  const stubTitles: Record<string, string> = {
    "gemini-nano-banana-3": "Nano Banana 3",
    "gemini-embedding-2": "Gemini Embedding 2",
  };
  const parseStudio = async (listFixture: string) => {
    const warnings: string[] = [];
    const models = (await google.parse(fixture(listFixture), {
      fetchText: async (url: string) => {
        if (url.endsWith("/thinking.md")) return fixture("google-thinking.md");
        if (url.endsWith("/gemini-4-carbon")) {
          return fixture("google-gemini-4-carbon-studio.html");
        }
        const slug = url.split("/").pop() as string;
        const title = stubTitles[slug];
        return title
          ? `<noscript><pre># ${title}\n\n<table><tr><th>Model code</th><th>\`${slug}\`</th></tr></table></pre></noscript>`
          : "";
      },
      warn: (message: string) => warnings.push(message),
    })) as ScrapedModels;
    return { models, warnings };
  };

  const { models, warnings } = await parseStudio("google-list-studio-shell.html");
  const raw = await parseStudio("google-list-studio.md");
  assert.deepEqual(Object.keys(raw.models).sort(), Object.keys(models).sort());
  assert.equal(warnings.length, 0);

  // Shut-down entries are skipped; current models are kept.
  assert.ok(!("gemini-2.0-flash" in models), "shut-down model must be skipped");
  assert.ok(!("lyria-realtime-exp" in models), "shut-down model must be skipped");
  assert.ok("gemini-3.8-flash" in models);
  // Stubbed detail pages contribute their entry (title + model code).
  assert.equal(models["gemini-nano-banana-3"].displayName, "Nano Banana 3");
  assert.equal(models["gemini-embedding-2"].displayName, "Gemini Embedding 2");

  // Detail pages override the list-page card data and add capabilities,
  // display names, and effort levels.
  assert.equal(models["gemini-4-carbon"].contextWindow, 1048576);
  assert.equal(models["gemini-4-carbon"].maxOutputTokens, 65536);
  assert.deepEqual(models["gemini-4-carbon"].capabilities, {
    vision: true,
    toolCalling: true,
    thinking: true,
  });
  assert.equal(models["gemini-4-carbon"].displayName, "Gemini Carbon");
  assert.deepEqual(models["gemini-4-carbon"].supportsReasoningEffort, ["low", "medium", "high"]);

  // A model without a reachable detail page carries no invented title.
  assert.equal(models["gemini-3.8-flash"].displayName, undefined);

  // Degraded run: every fetch fails — the bullet cards alone must still
  // yield limits, modalities, and display names for the six card models.
  const cardOnly = (await google.parse(fixture("google-list-studio.md"), {
    fetchText: async () => {
      throw new Error("network down");
    },
    warn: () => {},
  })) as ScrapedModels;
  assert.equal(cardOnly["gemini-4-carbon"].contextWindow, 1048576);
  assert.equal(cardOnly["gemini-4-carbon"].maxOutputTokens, 65536);
  assert.equal(cardOnly["gemini-4-carbon"].displayName, "Gemini Carbon");
  assert.deepEqual(cardOnly["gemini-4-carbon"].capabilities, { vision: true, toolCalling: true });
}

// --- google parser: rendered AI Studio card layout (post-migration page) ---
{
  const cardText = [
    "Gemini Carbon",
    "Our strongest reasoning model for complex software engineering.",
    "Model code",
    "gemini-4-carbon",
    "Context",
    "1M tokens",
    "Max output",
    "64K / 1M tokens",
    "Modalities",
    "Text, Image, Audio, Video, Documents (PDF, Office, OpenDocument)",
    "Try in AI Studio",
    "arrow_forward",
  ].join("\n");
  const models = google.parseCardText(cardText) as ScrapedModels;
  assert.deepEqual(Object.keys(models), ["gemini-4-carbon"]);
  assert.equal(models["gemini-4-carbon"].displayName, "Gemini Carbon");
  assert.equal(models["gemini-4-carbon"].contextWindow, 1048576);
  assert.equal(models["gemini-4-carbon"].maxOutputTokens, 65536);
  assert.deepEqual(models["gemini-4-carbon"].capabilities, { vision: true, toolCalling: true });
}

// --- kimi parser (models + models-overview effort page, fixture-backed fetch) ---
{
  const warnings: string[] = [];
  const overviewUrls: string[] = [];
  const models = (await kimi.parse(fixture("kimi-models.md"), {
    fetchText: async (url: string) => {
      if (url.endsWith("/docs/api/models-overview.md")) {
        overviewUrls.push(url);
        return fixture("kimi-models-overview.md");
      }
      throw new Error(`unexpected fetch ${url}`);
    },
    warn: (message: string) => warnings.push(message),
  })) as ScrapedModels;
  assert.deepEqual(Object.keys(models).sort(), [
    "kimi-k2.6",
    "kimi-k2.7-code",
    "kimi-k2.7-code-highspeed",
    "kimi-k3",
    "kimi-k3.1-pro",
    "kimi-k3.1-pro-highspeed",
  ]);
  assert.equal(models["kimi-k3.1-pro"].contextWindow, 1048576);
  assert.deepEqual(models["kimi-k3.1-pro"].capabilities, { vision: true });
  assert.deepEqual(models["kimi-k3.1-pro-highspeed"], { supportsReasoningEffort: ["low", "high", "max"] });
  assert.equal(models["kimi-k3"].contextWindow, 1048576);
  assert.deepEqual(models["kimi-k3"].capabilities, { vision: true });
  assert.equal(models["kimi-k2.7-code"].contextWindow, 262144);
  assert.equal("capabilities" in models["kimi-k2.7-code"], false);
  assert.deepEqual(models["kimi-k2.7-code-highspeed"], {});
  assert.equal(models["kimi-k2.6"].contextWindow, 262144);
  assert.deepEqual(models["kimi-k2.6"].capabilities, { vision: true, thinking: true });
  // Deprecated models must not appear.
  assert.equal("kimi-k2.5" in models, false);
  assert.equal("moonshot-v1-8k" in models, false);
  // The models-overview page is fetched exactly once; the K3 series column
  // maps to low/high/max, the other models do not support reasoning effort.
  assert.equal(overviewUrls.length, 1);
  assert.deepEqual(models["kimi-k3"].supportsReasoningEffort, ["low", "high", "max"]);
  assert.deepEqual(models["kimi-k3.1-pro"].supportsReasoningEffort, ["low", "high", "max"]);
  assert.deepEqual(models["kimi-k3.1-pro-highspeed"].supportsReasoningEffort, ["low", "high", "max"]);
  assert.equal("supportsReasoningEffort" in models["kimi-k2.7-code"], false);
  assert.equal("supportsReasoningEffort" in models["kimi-k2.6"], false);
  assert.equal(warnings.length, 0);

  // A failed models-overview fetch degrades to "no effort".
  const degraded = (await kimi.parse(fixture("kimi-models.md"), {
    fetchText: async (url: string) => {
      if (url.endsWith("/docs/api/models-overview.md")) throw new Error("network down");
      return fixture("kimi-models.md");
    },
    warn: () => {},
  })) as ScrapedModels;
  assert.equal("supportsReasoningEffort" in degraded["kimi-k3"], false);
}

// --- mimo parser ---
{
  const models = (await mimo.parse(fixture("mimo-models.md"))) as ScrapedModels;
  assert.deepEqual(Object.keys(models).sort(), [
    "mimo-v2.6-flash",
    "mimo-v2.6-pro",
    "mimo-v2.6-pro-ultraspeed",
  ]);
  // All three models share the rowspan capability/length cells.
  for (const id of Object.keys(models)) {
    assert.equal(models[id].contextWindow, 1048576);
    assert.equal(models[id].maxOutputTokens, 131072);
    assert.deepEqual(models[id].capabilities, { vision: true, thinking: true, toolCalling: true });
  }
  // ASR/TTS models are out of scope (chat-only).
  assert.equal("mimo-v2.5-asr" in models, false);

  // Reasoning effort from the responses API doc: all v2.6 models accept the
  // canonical levels (minimal/ultra are aliases, not canonical).
  const warnings: string[] = [];
  const withEffort = (await mimo.parse(fixture("mimo-models.md"), {
    fetchText: async (url: string) => {
      assert.match(url, /responses-post\.md$/);
      return fixture("mimo-responses.md");
    },
    warn: (message: string) => warnings.push(message),
  })) as ScrapedModels;
  for (const id of Object.keys(withEffort)) {
    assert.deepEqual(withEffort[id].supportsReasoningEffort, [
      "none",
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
  }
  assert.equal(warnings.length, 0);

  // Degraded: a failed effort fetch leaves the models effort-free and
  // warns instead of failing the vendor.
  const degradedWarnings: string[] = [];
  const degraded = (await mimo.parse(fixture("mimo-models.md"), {
    fetchText: async () => {
      throw new Error("boom");
    },
    warn: (message: string) => degradedWarnings.push(message),
  })) as ScrapedModels;
  assert.equal("supportsReasoningEffort" in degraded["mimo-v2.6-flash"], false);
  assert.equal(degradedWarnings.length, 1);
  assert.match(degradedWarnings[0], /responses API doc/);
}

// --- minimax parser ---
{
  const models = (await minimax.parse(fixture("minimax-text-generation.md"))) as ScrapedModels;
  assert.deepEqual(Object.keys(models).sort(), ["MiniMax-M3", "MiniMax-M3.1-Flash"]);
  // Context window is the literal table value (1,000,000), not a power of two.
  for (const id of ["MiniMax-M3", "MiniMax-M3.1-Flash"]) {
    assert.equal(models[id].contextWindow, 1000000);
    assert.ok(models[id].capabilities?.vision);
  }
  // Only M3.1-Flash has adjustable thinking depth.
  assert.ok(models["MiniMax-M3.1-Flash"].capabilities?.thinking);
  assert.deepEqual(models["MiniMax-M3.1-Flash"].supportsReasoningEffort, ["low", "medium", "high", "xhigh", "max"]);
  assert.equal(models["MiniMax-M3"].capabilities?.thinking, undefined);
  assert.equal("supportsReasoningEffort" in models["MiniMax-M3"], false);
}

// --- glm parser (index + detail + OpenAPI, fixture-backed fetch) ---
{
  const warnings: string[] = [];
  const openapiUrls: string[] = [];
  const models = await glm.parse(fixture("glm-index.html"), {
    fetchText: async (url: string) => {
      const parsed = new URL(url);
      if (parsed.pathname === "/openapi/openapi.json") {
        openapiUrls.push(url);
        return fixture("glm-openapi.json");
      }
      const file = `glm-${parsed.pathname.split("/").pop()?.replace(/\.md$/, "")}.md`;
      return fixture(file);
    },
    warn: (message: string) => warnings.push(message),
  }) as ScrapedModels;
  // Only glm-5.3-flash has a fixture; the other four detail pages fail and warn.
  assert.equal(warnings.length, 4);
  assert.deepEqual(Object.keys(models).sort(), ["glm-5.3-flash", "glm-5.3-flashx", "glm-5.3-flashx-legal"]);
  // The OpenAPI spec is fetched exactly once for the effort universe.
  assert.equal(openapiUrls.length, 1);
  for (const id of Object.keys(models)) {
    assert.equal(models[id].contextWindow, 1048576);
    assert.equal(models[id].maxOutputTokens, 131072);
    assert.deepEqual(models[id].capabilities, { thinking: true, toolCalling: true, vision: true });
    // All three are GLM-5.3 series: thinking always on, only low/high/max.
    assert.deepEqual(models[id].supportsReasoningEffort, ["low", "high", "max"]);
  }
}

// --- openai parser (list + detail, fixture-backed fetch) ---
{
  const entries = openai.extractListEntries(fixture("openai-all.html"));
  assert.deepEqual(
    entries.map((entry) => entry.id),
    ["gpt-6-astra", "gpt-5.6-sol", "gpt-oss-120b"],
  );
  assert.equal(entries[0].displayName, "GPT-6 Astra");
  // Deprecated cards (gpt-4.1) are skipped.
  assert.ok(!entries.some((entry) => entry.id === "gpt-4.1"));

  // <code>-style effort wording, without "none".
  const astra = openai.parseDetail(fixture("openai-gpt-6-astra.html")) as ScrapedModel;
  assert.equal(astra.contextWindow, 1050000);
  assert.equal(astra.maxOutputTokens, 128000);
  assert.deepEqual(astra.capabilities, { toolCalling: true, vision: true, thinking: true });
  assert.deepEqual(astra.supportsReasoningEffort, ["low", "medium", "high", "xhigh", "max"]);

  // Plain-text effort wording with "(default)" annotations, including "none".
  const sol = openai.parseDetail(fixture("openai-gpt-5.6-sol.html")) as ScrapedModel;
  assert.deepEqual(sol.supportsReasoningEffort, ["none", "low", "medium", "high", "xhigh", "max"]);
  // The Tools section lists other supported tools, but Function calling is
  // "Not supported" in the Features section, so toolCalling must be false.
  assert.deepEqual(sol.capabilities, { toolCalling: false, vision: true, thinking: true });

  // Old-style page: no Tools section and no effort -> toolCalling/thinking
  // are omitted so the merge keeps the existing values.
  const oss = openai.parseDetail(fixture("openai-gpt-oss-120b.html")) as ScrapedModel;
  assert.equal(oss.contextWindow, 131072);
  assert.equal(oss.maxOutputTokens, 131072);
  assert.deepEqual(oss.capabilities, { vision: false });
  assert.equal("supportsReasoningEffort" in oss, false);

  const warnings: string[] = [];
  const models = await openai.parse(fixture("openai-all.html"), {
    fetchText: async (url: string) => {
      const id = new URL(url).pathname.split("/").pop();
      return fixture(`openai-${id}.html`);
    },
    warn: (message: string) => warnings.push(message),
  }) as ScrapedModels;
  assert.deepEqual(Object.keys(models).sort(), ["gpt-5.6-sol", "gpt-6-astra", "gpt-oss-120b"]);
  assert.equal(models["gpt-6-astra"].displayName, "GPT-6 Astra");
  assert.equal(warnings.length, 0);
}

// --- qwen parser (index + detail, fixture-backed fetch) ---
{
  const warnings: string[] = [];
  const models = await qwen.parse(fixture("qwen-index.html"), {
    fetchText: async (url: string) => {
      if (url.endsWith("/qwen-api-via-openai-responses")) return fixture("qwen-responses.html");
      const slug = new URL(url).pathname.split("/").pop();
      return fixture(`qwen-${slug}.html`);
    },
    warn: (message: string) => warnings.push(message),
  }) as ScrapedModels;
  // deepseek-v4-pro is filtered out (not a qwen id); qwen-max has no detail
  // fixture, so it warns and is skipped.
  assert.deepEqual(Object.keys(models).sort(), ["qwen3-coder-flash", "qwen3.8-27b"]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /qwen-max/);

  // Vision + thinking + tool calling, 1M context, 128K max output.
  assert.equal(models["qwen3.8-27b"].contextWindow, 1000000);
  assert.equal(models["qwen3.8-27b"].maxOutputTokens, 131072);
  assert.deepEqual(models["qwen3.8-27b"].capabilities, { vision: true, toolCalling: true, thinking: true });
  // The per-model effort table lists qwen3.8-27b with none/low/medium/xhigh
  // (high and max map to xhigh, so they are not accepted levels).
  assert.deepEqual(models["qwen3.8-27b"].supportsReasoningEffort, ["none", "low", "medium", "xhigh"]);
  // qwen3-coder-flash is not in the effort table (thinking_budget only).
  assert.equal("supportsReasoningEffort" in models["qwen3-coder-flash"], false);

  // Text-only, no thinking, tool calling, 1M context, 64K max output.
  assert.equal(models["qwen3-coder-flash"].contextWindow, 1000000);
  assert.equal(models["qwen3-coder-flash"].maxOutputTokens, 65536);
  assert.deepEqual(models["qwen3-coder-flash"].capabilities, { vision: false, toolCalling: true, thinking: false });

  // Degraded: a failed effort fetch leaves the models effort-free and
  // warns instead of failing the vendor.
  const degradedWarnings: string[] = [];
  const degraded = await qwen.parse(fixture("qwen-index.html"), {
    fetchText: async (url: string) => {
      if (url.endsWith("/qwen-api-via-openai-responses")) throw new Error("boom");
      const slug = new URL(url).pathname.split("/").pop();
      return fixture(`qwen-${slug}.html`);
    },
    warn: (message: string) => degradedWarnings.push(message),
  }) as ScrapedModels;
  assert.equal("supportsReasoningEffort" in degraded["qwen3.8-27b"], false);
  assert.equal(degradedWarnings.length, 2); // qwen-max detail + effort page
  assert.match(degradedWarnings[1], /reasoning effort page/);
}

// --- merge semantics ---
{
  const existing = {
    schemaVersion: 1,
    updatedAt: "2026-01-01",
    models: {
      "claude-3-5-sonnet": {
        displayName: "Claude 3.5 Sonnet",
        contextWindow: 200000,
        capabilities: { toolCalling: true },
        supportsReasoningEffort: ["low", "high"],
      },
      "gpt-4o": { displayName: "GPT-4o", contextWindow: 128000 },
    },
  };

  // Adds new models, modifies changed ones, never deletes, never touches
  // manual-only fields.
  const { data, added, modified, keptRetired, warnings } = mergeModelInfo(existing, [
    {
      vendor: "anthropic",
      baselineIds: ["claude-3-5-sonnet"],
      models: {
        "claude-3-5-sonnet": {
          contextWindow: 1000000,
          capabilities: { toolCalling: true, thinking: true, displayName: "hacked" },
        },
        "claude-opus-5-5": { contextWindow: 1000000 },
      },
    },
    {
      vendor: "openai",
      baselineIds: ["gpt-4o"],
      models: {
        "gpt-4o": { contextWindow: 128000 },
      },
    },
  ]);
  assert.deepEqual(added, ["claude-opus-5-5"]);
  assert.deepEqual(modified, ["claude-3-5-sonnet"]);
  assert.equal(keptRetired.length, 0);
  assert.equal(warnings.length, 0);
  assert.equal(data.models["claude-3-5-sonnet"].contextWindow, 1000000);
  assert.deepEqual(data.models["claude-3-5-sonnet"].capabilities, { toolCalling: true, thinking: true });
  // Manual-only fields survive untouched.
  assert.equal(data.models["claude-3-5-sonnet"].displayName, "Claude 3.5 Sonnet");
  assert.deepEqual(data.models["claude-3-5-sonnet"].supportsReasoningEffort, ["low", "high"]);
  // Unscraped vendor models are never deleted.
  assert.ok(data.models["gpt-4o"]);

  // supportsReasoningEffort is fill-if-empty: an empty current value is filled
  // by the scrape, an existing (manual) value always wins.
  const effortFill = mergeModelInfo(
    {
      schemaVersion: 1,
      updatedAt: "2026-01-01",
      models: {
        "claude-empty": { contextWindow: 200000 },
        "claude-manual": { contextWindow: 200000, supportsReasoningEffort: ["high"] },
      },
    },
    [
      {
        vendor: "anthropic",
        baselineIds: ["claude-empty", "claude-manual"],
        models: {
          "claude-empty": { contextWindow: 200000, supportsReasoningEffort: ["low", "medium", "high"] },
          "claude-manual": { contextWindow: 200000, supportsReasoningEffort: ["low", "medium", "high"] },
        },
      },
    ],
  );
  assert.deepEqual(effortFill.data.models["claude-empty"].supportsReasoningEffort, ["low", "medium", "high"]);
  assert.deepEqual(effortFill.data.models["claude-manual"].supportsReasoningEffort, ["high"]);
  assert.deepEqual(effortFill.modified, ["claude-empty"]);

  // displayName is fill-if-empty: scraped sources backfill missing names,
  // an existing (manual) name always wins.
  const nameFill = mergeModelInfo(
    {
      schemaVersion: 1,
      updatedAt: "2026-01-01",
      models: {
        "claude-noname": { contextWindow: 200000 },
        "claude-named": { displayName: "Claude 3.5 Sonnet", contextWindow: 200000 },
      },
    },
    [
      {
        vendor: "anthropic",
        baselineIds: ["claude-noname", "claude-named"],
        models: {
          "claude-noname": { displayName: "Claude 3.5 Sonnet", contextWindow: 200000 },
          "claude-named": { displayName: "Something Else", contextWindow: 200000 },
        },
      },
    ],
  );
  assert.equal(nameFill.data.models["claude-noname"].displayName, "Claude 3.5 Sonnet");
  assert.equal(nameFill.data.models["claude-named"].displayName, "Claude 3.5 Sonnet");
  assert.deepEqual(nameFill.modified, ["claude-noname"]);

  // Circuit breaker: zero parsed models -> vendor skipped, nothing merged.
  const zero = mergeModelInfo(existing, [{ vendor: "anthropic", baselineIds: ["claude-3-5-sonnet"], models: {} }]);
  assert.equal(zero.added.length, 0);
  assert.equal(zero.modified.length, 0);
  assert.match(zero.warnings[0], /no models parsed/);
  assert.equal(zero.data.models["claude-3-5-sonnet"].contextWindow, 200000);

  // Circuit breaker: more than half of the baseline missing -> partial merge.
  // The scraped models are still merged; the missing ones are kept but left
  // unretired so a page anomaly can never retire half the catalog.
  const drop = mergeModelInfo(
    {
      schemaVersion: 1,
      updatedAt: "2026-01-01",
      models: {
        "claude-3-5-sonnet": { contextWindow: 200000 },
        "claude-3-opus": { contextWindow: 200000 },
        "claude-3-haiku": { contextWindow: 200000 },
      },
    },
    [
      { vendor: "anthropic", baselineIds: ["claude-3-5-sonnet", "claude-3-opus", "claude-3-haiku"], models: { "claude-3-5-sonnet": { contextWindow: 500000 } } },
    ],
  );
  assert.deepEqual(drop.modified, ["claude-3-5-sonnet"]);
  assert.deepEqual(drop.keptRetired, ["claude-3-opus", "claude-3-haiku"]);
  assert.equal(drop.data.models["claude-3-opus"].retired, undefined);
  assert.equal(drop.data.models["claude-3-haiku"].retired, undefined);
  assert.match(drop.warnings[0], /model count dropped from 3 to 1/);
  assert.match(drop.warnings[0], /merged partial results/);

  // An active baseline model missing from the scrape is kept, flagged
  // retired, reported, and counts as modified.
  const retired = mergeModelInfo(existing, [
    { vendor: "anthropic", baselineIds: ["claude-3-5-sonnet"], models: { "claude-opus-5-5": { contextWindow: 1 } } },
  ]);
  assert.deepEqual(retired.keptRetired, ["claude-3-5-sonnet"]);
  assert.deepEqual(retired.modified, ["claude-3-5-sonnet"]);
  assert.match(retired.warnings[0], /keeping retired models: claude-3-5-sonnet/);
  assert.ok(retired.data.models["claude-3-5-sonnet"]);
  assert.equal(retired.data.models["claude-3-5-sonnet"].retired, true);

  // Already-retired models are expected to be absent: no breaker, no
  // warning, no re-flagging.
  const alreadyRetired = mergeModelInfo(
    {
      schemaVersion: 1,
      updatedAt: "2026-01-01",
      models: {
        "claude-old": { contextWindow: 200000, retired: true },
        "claude-new": { contextWindow: 200000 },
      },
    },
    [
      {
        vendor: "anthropic",
        baselineIds: ["claude-old", "claude-new"],
        models: { "claude-new": { contextWindow: 200000 } },
      },
    ],
  );
  assert.deepEqual(alreadyRetired.keptRetired, ["claude-old"]);
  assert.equal(alreadyRetired.modified.length, 0);
  assert.equal(alreadyRetired.warnings.length, 0);
  assert.equal(alreadyRetired.data.models["claude-old"].retired, true);

  // A retired model back on the vendor's page is active again: the flag is
  // cleared and the change counts as modified.
  const revived = mergeModelInfo(
    {
      schemaVersion: 1,
      updatedAt: "2026-01-01",
      models: { "claude-old": { contextWindow: 200000, retired: true } },
    },
    [
      {
        vendor: "anthropic",
        baselineIds: ["claude-old"],
        models: { "claude-old": { contextWindow: 200000 } },
      },
    ],
  );
  assert.equal(revived.data.models["claude-old"].retired, undefined);
  assert.deepEqual(revived.modified, ["claude-old"]);
  assert.equal(revived.warnings.length, 0);
}

// --- Guardrail Tests: Model ID & Noise Word Filtering ----------------------
{
  assert.equal(isValidModelId("gpt-4o"), true);
  assert.equal(isValidModelId("claude-3-5-sonnet"), true);
  assert.equal(isValidModelId("gemini-2.5-flash"), true);
  assert.equal(isValidModelId("MiniMax-M3.1-Flash"), true);
  // Noise words
  assert.equal(isValidModelId("pricing"), false);
  assert.equal(isValidModelId("Pricing"), false);
  assert.equal(isValidModelId("overview"), false);
  assert.equal(isValidModelId("documentation"), false);
  assert.equal(isValidModelId("learn-more"), false);
  assert.equal(isValidModelId("contact-us"), false);
  assert.equal(isValidModelId("tokens"), false);
  assert.equal(isValidModelId("input"), false);
  assert.equal(isValidModelId("output"), false);
  assert.equal(isValidModelId("tier"), false);
  assert.equal(isValidModelId("model"), false);
  assert.equal(isValidModelId("models"), false);
  // Syntax violations
  assert.equal(isValidModelId("a"), false, "length < 2");
  assert.equal(isValidModelId("x".repeat(65)), false, "length > 64");
  assert.equal(isValidModelId("invalid model name"), false, "contains space");
  assert.equal(isValidModelId("invalid\nmodel"), false, "contains newline");
  assert.equal(isValidModelId("通义千问-max"), false, "contains chinese");
  assert.equal(isValidModelId("gpt-4o<script>"), false, "contains html");
  assert.equal(isValidModelId("### gpt-4o"), false, "contains markdown");

  // Filtered during mergeModelInfo
  const existing = { schemaVersion: 1, updatedAt: "2026-01-01", models: {} };
  const merged = mergeModelInfo(existing, [
    {
      vendor: "anthropic",
      baselineIds: [],
      models: {
        "pricing": { contextWindow: 1000000 },
        "claude-valid-4-0": { contextWindow: 1000000 },
        "bad id with space": { contextWindow: 1000000 },
      },
    },
  ]);
  assert.deepEqual(merged.added, ["claude-valid-4-0"]);
  assert.ok(merged.warnings.some((w) => w.includes('rejected invalid or noisy model id "pricing"')));
  assert.ok(merged.warnings.some((w) => w.includes('rejected invalid or noisy model id "bad id with space"')));
}

// --- Guardrail Tests: Context Window Bounds (1,000 ~ 10,000,000) -----------
{
  const existing = { schemaVersion: 1, updatedAt: "2026-01-01", models: {} };
  const merged = mergeModelInfo(existing, [
    {
      vendor: "anthropic",
      baselineIds: [],
      models: {
        "claude-good": { contextWindow: 200000 },
        "claude-too-small": { contextWindow: 500 },
        "claude-too-large": { contextWindow: 50000000 },
      },
    },
  ]);
  assert.equal(merged.data.models["claude-good"].contextWindow, 200000);
  assert.equal(merged.data.models["claude-too-small"].contextWindow, undefined);
  assert.equal(merged.data.models["claude-too-large"].contextWindow, undefined);
  assert.ok(merged.warnings.some((w) => w.includes("rejected invalid contextWindow 500")));
  assert.ok(merged.warnings.some((w) => w.includes("rejected invalid contextWindow 50000000")));
}

// --- Guardrail Tests: Flood Protection Circuit Breaker ---------------------
{
  const existing = {
    schemaVersion: 1,
    updatedAt: "2026-01-01",
    models: {
      "claude-1": { contextWindow: 100000 },
      "claude-2": { contextWindow: 100000 },
    },
  };
  const floodScrape = {
    vendor: "anthropic",
    baselineIds: ["claude-1", "claude-2"],
    models: {
      "claude-1": { contextWindow: 100000 },
      "claude-new-1": { contextWindow: 100000 },
      "claude-new-2": { contextWindow: 100000 },
      "claude-new-3": { contextWindow: 100000 },
      "claude-new-4": { contextWindow: 100000 },
      "claude-new-5": { contextWindow: 100000 },
      "claude-new-6": { contextWindow: 100000 },
    },
  };
  const floodResult = mergeModelInfo(existing, [floodScrape]);
  assert.ok(floodResult.warnings.some((w) => w.includes("flood risk: abnormally large batch of new models")));

  // Models outside idPrefixes that already exist in data.models must not count as new flood models
  const nonPrefixExisting = {
    schemaVersion: 1,
    updatedAt: "2026-01-01",
    models: {
      "gemini-1": { contextWindow: 100000 },
      "genie-4": { contextWindow: 100000 },
      "lyria-1": { contextWindow: 100000 },
      "lyria-2": { contextWindow: 100000 },
      "lyria-3": { contextWindow: 100000 },
      "deep-research-1": { contextWindow: 100000 },
      "deep-research-2": { contextWindow: 100000 },
    },
  };
  const nonPrefixScrape = {
    vendor: "google",
    baselineIds: ["gemini-1"],
    models: {
      "gemini-1": { contextWindow: 100000 },
      "genie-4": { contextWindow: 100000 },
      "lyria-1": { contextWindow: 100000 },
      "lyria-2": { contextWindow: 100000 },
      "lyria-3": { contextWindow: 100000 },
      "deep-research-1": { contextWindow: 100000 },
      "deep-research-2": { contextWindow: 100000 },
    },
  };
  const nonPrefixResult = mergeModelInfo(nonPrefixExisting, [nonPrefixScrape]);
  assert.ok(!nonPrefixResult.warnings.some((w) => /flood risk/i.test(w)));
}

// --- Guardrail Tests: Gatekeeper Risk Evaluation ---------------------------
{
  // Green light: clean run, <= 3 added
  const green = evaluateModelInfoRisk({
    warnings: [],
    fetchErrors: [],
    added: ["claude-new-1", "claude-new-2"],
    modified: [],
  });
  assert.equal(green.riskLevel, "green");
  assert.equal(green.isSafeForAutoMerge, true);

  // Green light: information-class warnings alone do not hold auto-publish
  // (retired models absent from pages, noisy ids filtered, registry noise,
  // and single-field agent claims already dropped by quote verification).
  const greenInformational = evaluateModelInfoRisk({
    warnings: [
      "anthropic: keeping retired models: claude-3-haiku",
      "openai: rejected invalid or noisy model id \"gpt-4o@2024\"",
      "litellm: skipped 120 entries without a provider separator",
      "agent: mimo-v2-5-asr: missing quote for capabilities.vision; dropped",
      "agent: glm-5-4: maxOutputTokens failed verification (quote not found in scraped text); dropped",
      "agent: agent endpoint responded HTTP 503; retrying (1/2)",
      "minimax: page is JS-rendered; re-extracted via headless Chromium",
    ],
    fetchErrors: [],
    added: [],
    modified: [],
  });
  assert.equal(greenInformational.riskLevel, "green");
  assert.equal(greenInformational.isSafeForAutoMerge, true);

  // Agent-wide failures (extraction errors / timeouts) remain blocking.
  const yellowAgentFailure = evaluateModelInfoRisk({
    warnings: ["agent: extraction failed (HTTP 503); falling back to scraping"],
    fetchErrors: [],
    added: [],
    modified: [],
  });
  assert.equal(yellowAgentFailure.riskLevel, "yellow");
  assert.equal(yellowAgentFailure.isSafeForAutoMerge, false);

  // Yellow light: warnings present
  const yellowWarn = evaluateModelInfoRisk({
    warnings: ["minor warning"],
    fetchErrors: [],
    added: [],
    modified: [],
  });
  assert.equal(yellowWarn.riskLevel, "yellow");
  assert.equal(yellowWarn.isSafeForAutoMerge, false);

  // Yellow light: added models > 3
  const yellowAdded = evaluateModelInfoRisk({
    warnings: [],
    fetchErrors: [],
    added: ["m-1", "m-2", "m-3", "m-4"],
    modified: [],
  });
  assert.equal(yellowAdded.riskLevel, "yellow");
  assert.equal(yellowAdded.isSafeForAutoMerge, false);

  // Red light: fetch error
  const redError = evaluateModelInfoRisk({
    warnings: [],
    fetchErrors: ["fetch failed"],
    added: [],
    modified: [],
  });
  assert.equal(redError.riskLevel, "red");
  assert.equal(redError.isSafeForAutoMerge, false);

  // Yellow light: flood risk warning. New models are real (the page parsed
  // fine), just unusual in volume - worth a look, not a blocker.
  const yellowFlood = evaluateModelInfoRisk({
    warnings: ["flood risk: abnormally large batch"],
    fetchErrors: [],
    added: [],
    modified: [],
  });
  assert.equal(yellowFlood.riskLevel, "yellow");
  assert.equal(yellowFlood.isSafeForAutoMerge, false);

  // Red light: vendor skipped entirely (zero models parsed)
  const redSkip = evaluateModelInfoRisk({
    warnings: ["openai: no models parsed; skipped vendor entirely"],
    fetchErrors: [],
    added: [],
    modified: [],
  });
  assert.equal(redSkip.riskLevel, "red");
  assert.equal(redSkip.isSafeForAutoMerge, false);

  // Arbitration (decision #5): batch additions the agent confirmed as a real
  // release wave neither trip the >3 threshold nor the flood warning hold.
  const approvedWave = evaluateModelInfoRisk({
    warnings: ["anthropic: flood risk: abnormally large batch (5 new models; threshold: 5)"],
    fetchErrors: [],
    added: ["a-1", "a-2", "a-3", "a-4", "a-5"],
    modified: [],
    approvedAdditions: {
      approvedVendors: ["anthropic"],
      approvedIds: ["a-1", "a-2", "a-3", "a-4", "a-5"],
    },
  });
  assert.equal(approvedWave.riskLevel, "green");
  assert.equal(approvedWave.isSafeForAutoMerge, true);

  // Only approved ids are subtracted: a mixed wave (some suspicious) still
  // holds when the unapproved remainder exceeds the threshold.
  const mixedWave = evaluateModelInfoRisk({
    warnings: [],
    fetchErrors: [],
    added: ["a-1", "a-2", "a-3", "a-4", "b-1", "b-2"],
    modified: [],
    approvedAdditions: { approvedVendors: ["anthropic"], approvedIds: ["a-1", "a-2"] },
  });
  assert.equal(mixedWave.riskLevel, "yellow");
  assert.ok(mixedWave.reasons.some((r) => r.includes("4 models added") && r.includes("2 arbitrated")));
  console.log("gatekeeper risk evaluation tests passed");
}

// --- aggregate registries (OpenRouter + LiteLLM enrichment) ---
{
  const warnings: string[] = [];
  const buckets = new Map<string, Map<string, Record<string, unknown>>>();
  collectOpenRouter(
    {
      data: [
        {
          id: "anthropic/claude-opus-4.6:online",
          name: "Claude Opus 4.6",
          context_length: 200000,
          top_provider: { max_completion_tokens: 64000 },
          architecture: { input_modalities: ["text", "image"] },
          supported_parameters: ["tools", "reasoning"],
        },
        { id: "not-a-vendor-model", name: "broken entry" },
      ],
    },
    buckets,
    (message: string) => warnings.push(message),
  );
  const anthropic = buckets.get("anthropic");
  assert.ok(anthropic);
  assert.deepEqual([...anthropic.keys()], ["claude-opus-4-6"]);
  const opus = anthropic?.get("claude-opus-4-6");
  assert.equal(opus?.displayName, "Claude Opus 4.6");
  assert.equal(opus?.contextWindow, 200000);
  assert.equal(opus?.maxOutputTokens, 64000);
  assert.deepEqual(opus?.capabilities, { vision: true, toolCalling: true, thinking: true });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /skipped 1 entries/);
}

{
  const warnings: string[] = [];
  const buckets = new Map<string, Map<string, Record<string, unknown>>>();
  collectLiteLLM(
    {
      "anthropic.claude-sonnet-4-v1:0": {
        mode: "chat",
        max_input_tokens: 1048576,
        max_output_tokens: 16384,
        supports_vision: true,
        supports_function_calling: true,
        supports_reasoning: true,
      },
      "together/some-hosted-model": { mode: "chat", max_input_tokens: 1000 },
      "gpt-4o": { mode: "chat", max_input_tokens: 128000 },
    },
    buckets,
    (message: string) => warnings.push(message),
  );
  const anthropic = buckets.get("anthropic");
  assert.deepEqual([...(anthropic?.keys() ?? [])], ["claude-sonnet-4"]);
  const sonnet = anthropic?.get("claude-sonnet-4");
  assert.equal(sonnet?.contextWindow, 1048576);
  assert.equal(sonnet?.maxOutputTokens, 16384);
  assert.deepEqual(sonnet?.capabilities, { vision: true, toolCalling: true, thinking: true });
  assert.equal(buckets.has("together"), false);
  // Bare ids without a provider separator are skipped.
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /skipped 1 entries/);
}

{
  // fetchAggregateSources degrades to warnings when a registry is down and
  // only enriches models already present in the baseline.
  const existing = { models: { "claude-opus-4-6": { displayName: "Claude Opus 4.6" } } };
  const result = await fetchAggregateSources({
    fetchText: async (url) =>
      url.includes("openrouter")
        ? JSON.stringify({ data: [{ id: "anthropic/claude-opus-4-6", name: "Claude Opus 4.6", context_length: 200000 }] })
        : JSON.stringify({ "customvendor.new-thing": { mode: "chat", max_input_tokens: 1000 } }),
    existing,
    warn: () => {},
  });
  const anthropic = result.vendorScrapes.find((s) => s.vendor === "anthropic");
  assert.ok(anthropic);
  assert.deepEqual(Object.keys(anthropic.models), ["claude-opus-4-6"]);
  // Unknown vendor's new model is dropped (enrichment-only policy).
  assert.equal(result.vendorScrapes.find((s) => s.vendor === "customvendor"), undefined);
}

// --- CLI dry run against fixtures (no network, no writes) ---
{
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  // A fixed baseline keeps the run deterministic regardless of the real
  // data/model-info.json content; it also exercises the openai merge path
  // (one added model, one modified, one kept retired).
  const dataFile = new URL("fixtures/model-info/baseline-data.json", import.meta.url);
  const before = readFileSync(dataFile, "utf8");
  const output = execFileSync(
    process.execPath,
    [
      path.join("scripts", "model-info-refresh", "refresh-model-info.mjs"),
      "--from-file", path.join("test", "fixtures", "model-info"),
      "--data-file", path.join("test", "fixtures", "model-info", "baseline-data.json"),
      "--dry-run",
    ],
    { cwd: root, encoding: "utf8" },
  );
  assert.match(output, /anthropic: 4 models scraped/);
  assert.match(output, /deepseek: 2 models scraped/);
  assert.match(output, /google: \d+ models scraped/);
  assert.match(output, /kimi: 6 models scraped/);
  assert.match(output, /glm: 3 models scraped/);
  assert.match(output, /openai: 3 models scraped/);
  assert.match(output, /mimo: 3 models scraped/);
  assert.match(output, /minimax: 2 models scraped/);
  assert.match(output, /qwen: 2 models scraped/);
  // google contributes 3 added models (gemini-4-carbon, gemini-omni-
  // 1.2-flash, gemini-2.5-flash); the baseline has no gemini ids.
  assert.match(output, /added \(26\):/);
  // claude-sonnet-5-5 is in the baseline without an effort field, so the
  // anthropic parser's new supportsReasoningEffort now marks it modified;
  // gpt-5.6-sol exercises the openai merge path; gpt-4o is active in the
  // baseline but missing from the scrape, so it gets flagged retired and
  // counts as modified.
  assert.match(output, /modified \(3\): claude-sonnet-5-5, gpt-4o, gpt-5\.6-sol/);
  assert.match(output, /kept retired \(1\): gpt-4o/);
  assert.match(output, /warning: openai: keeping retired models: gpt-4o/);
  assert.match(output, /dry run: not writing any file/);
  // Dry run must not touch the data file.
  assert.equal(readFileSync(dataFile, "utf8"), before);
}

// --- OpenAI list parser skips non-model navigation routes (compare/all) ---
{
  const html = `
    <a href="/api/docs/models/all"><div class="font-semibold">All models</div></a>
    <a href="/api/docs/models/compare"><div class="font-semibold">Compare</div></a>
    <a href="/api/docs/models/gpt-6-astra"><div class="font-semibold">GPT-6 Astra</div></a>
  `;
  const entries = openai.extractListEntries(html);
  assert.deepEqual(entries.map((e) => e.id), ["gpt-6-astra"]);
}

// --- fetchText retries transient HTTP 525 (Cloudflare SSL handshake error) ---
{
  const http = await import("node:http");
  const { fetchText } = await import("../scripts/model-info-refresh/lib.mjs");
  let attempts = 0;
  const server = http.createServer((_req, res) => {
    attempts += 1;
    if (attempts === 1) {
      res.writeHead(525, { "content-type": "text/plain" });
      res.end("SSL Handshake Failed");
      return;
    }
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("ok after retry");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  try {
    const body = await fetchText(`http://127.0.0.1:${port}/`, { retries: 1 });
    assert.equal(body, "ok after retry");
    assert.equal(attempts, 2);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
