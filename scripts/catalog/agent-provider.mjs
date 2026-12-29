// Provider abstraction for the catalog research agent.
//
// The concrete service is deliberately not hard-wired (see spec decision #3):
// any OpenAI-compatible endpoint can be plugged in through environment
// variables, and tests inject a mock provider. When nothing is configured
// the pipeline runs deterministic-only and the agent step is skipped.
//
// Env contract (all optional):
//   CATALOG_AGENT_API_KEY   bearer/API key for the endpoint
//   CATALOG_AGENT_BASE_URL e.g. https://generativelanguage.googleapis.com/v1beta/openai
//                          (Google, runner-reachable) or a self-hosted endpoint
//   CATALOG_AGENT_MODEL    model id to call (default: gemini-2.5-flash-lite —
//                          a cheap lightweight model; extraction tasks don't
//                          need frontier intelligence, quotes are verified in code)
//   CATALOG_AGENT_ENABLE  "true" to enable (default: enabled when key+url set)
export function catalogAgentFromEnv(env = process.env) {
  const apiKey = String(env.CATALOG_AGENT_API_KEY || "").trim();
  const baseUrl = String(env.CATALOG_AGENT_BASE_URL || "").trim();
  const model = String(env.CATALOG_AGENT_MODEL || "gemini-3.5-flash-lite").trim();
  const enable = String(env.CATALOG_AGENT_ENABLE || "").trim().toLowerCase();
  if (enable === "false" || enable === "0") return null;
  if (!apiKey || !baseUrl) return null;
  return {
    kind: "openai-compatible",
    baseUrl: baseUrl.replace(/\/+$/, ""),
    apiKey,
    model,
    async extractModelInfo({ text, vendor }) {
      return openAiCompatibleExtract({ baseUrl: this.baseUrl, apiKey: this.apiKey, model: this.model, text, vendor });
    },
    async findSourceUrl({ vendor, deadUrl }) {
      return openAiCompatibleFindUrl({ baseUrl: this.baseUrl, apiKey: this.apiKey, model: this.model, vendor, deadUrl });
    },
    async arbitrateAnomaly({ kind, payload, pageContexts }) {
      return openAiCompatibleArbitrate({ baseUrl: this.baseUrl, apiKey: this.apiKey, model: this.model, kind, payload, pageContexts });
    },
  };
}

// A minimal OpenAI-compatible /chat/completions call with JSON-mode output.
// The system prompt demands verbatim quotes for every value; the pipeline
// re-verifies them in code regardless (see agent-research.mjs).
async function openAiCompatibleExtract({ baseUrl, apiKey, model, text, vendor }) {
  const body = {
    model,
    temperature: 0,
    response_format: { type: "json_object" },
    messages: [
      {
        role: "system",
        content:
          "You extract structured model metadata from vendor documentation pages. " +
          "Only extract these fields (omit everything else, do NOT extract pricing): " +
          "displayName, contextWindow, maxOutputTokens, " +
          "capabilities ({ toolCalling, vision, thinking } as booleans), and " +
          "supportsReasoningEffort (array of none|low|medium|high|xhigh|max). " +
          "For every field you report you MUST quote the exact verbatim substring of the page " +
          "that supports it in a top-level `quotes` object keyed by `models.<modelId>.<field>`. " +
          "Never invent values or omit quotes; if the page does not explicitly state a field, omit it. " +
          "Do NOT guess or emit `false` defaults for capabilities not stated on the page (especially for ASR/TTS/embedding/audio-only models); omit unstated capability keys entirely. " +
          "Normalize display names to human-friendly brand form (e.g. claude-opus-5-5 -> 'Claude Opus 5.5'). " +
          "Always use full official API model IDs (e.g. keep the `claude-` prefix for Anthropic, never bare `opus-5-6`). " +
          "Example output: " +
          '{"models":{"claude-opus-5-5":{"displayName":"Claude Opus 5.5","contextWindow":200000,"capabilities":{"vision":true}}},' +
          '"quotes":{"models.claude-opus-5-5.displayName":"Claude Opus 5.5","models.claude-opus-5-5.contextWindow":"200K context","models.claude-opus-5-5.capabilities.vision":"Image input"}}.',
      },
      {
        role: "user",
        content: JSON.stringify({ vendor, page: text.slice(0, 60000) }),
      },
    ],
  };
  const response = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    throw new Error(`agent endpoint responded HTTP ${response.status}`);
  }
  const payload = await response.json();
  const content = payload?.choices?.[0]?.message?.content;
  if (typeof content !== "string") throw new Error("agent endpoint returned no message content");
  return JSON.parse(content);
}

// URL self-heal: the vendor moved its docs page (404). The agent searches for
// the new location and returns a candidate URL; the pipeline verifies it with
// a real fetch before adopting it.
async function openAiCompatibleFindUrl({ baseUrl, apiKey, model, vendor, deadUrl }) {
  const body = {
    model,
    temperature: 0,
    response_format: { type: "json_object" },
    messages: [
      {
        role: "system",
        content:
          "You find the current official documentation URL for a vendor's model list or pricing page. " +
          "The old URL is dead. Search the web for the vendor's official docs and return " +
          "{\"url\": \"https://...\"} with the single best official URL. Never return a community mirror.",
      },
      { role: "user", content: JSON.stringify({ vendor, deadUrl }) },
    ],
  };
  const response = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`agent endpoint responded HTTP ${response.status}`);
  const payload = await response.json();
  const content = payload?.choices?.[0]?.message?.content;
  if (typeof content !== "string") throw new Error("agent endpoint returned no message content");
  const parsed = JSON.parse(content);
  return typeof parsed?.url === "string" ? parsed.url : null;
}

// Anomaly arbitration: the agent judges whether a deterministic-anomaly
// (batch addition / price delta) reflects a real vendor change or an
// extraction error. Returns { decision: "approved"|"suspicious", reason }.
async function openAiCompatibleArbitrate({ baseUrl, apiKey, model, kind, payload, pageContexts }) {
  const systemPrompt = kind === "price_delta"
    ? "You arbitrate model-catalog price-change anomalies. You get the model id, " +
      "the changed field, the previous value and the new value, plus excerpts of the " +
      "vendor's fetched documentation pages. Decide whether the change reflects a " +
      "real, legitimate vendor price change (vendors cut or raise prices as a business " +
      "decision, including large cuts like a 10x price drop) or a likely extraction " +
      "error (the page does not mention the model or the numbers, values look like a " +
      "wrong-column read). Answer with JSON {\"decision\": \"approved\"|\"suspicious\", \"reason\": \"...\"}. " +
      "approved = real-world change, publish it. suspicious = extraction error, hold it."
    : "You arbitrate model-catalog batch-addition anomalies. You get the vendor name " +
      "and the list of newly discovered model ids, plus an excerpt of the vendor's " +
      "fetched documentation page. Decide whether these are real models a vendor " +
      "just released (vendors often launch several models at once, e.g. a family " +
      "of three variants) or look like extraction garbage (scraped nav links, " +
      "non-model strings, ids not present on the page). Answer with JSON " +
      "{\"decision\": \"approved\"|\"suspicious\", \"reason\": \"...\"}. " +
      "approved = real models, publish them. suspicious = extraction error, hold it.";
  const body = {
    model,
    temperature: 0,
    response_format: { type: "json_object" },
    messages: [
      { role: "system", content: systemPrompt },
      {
        role: "user",
        content: JSON.stringify({
          kind,
          anomaly: payload,
          pages: (pageContexts ?? []).map((c) => ({ vendor: c.vendor, url: c.url, excerpt: c.text?.slice(0, 12000) })),
        }),
      },
    ],
  };
  const response = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`agent endpoint responded HTTP ${response.status}`);
  const payloadJson = await response.json();
  const content = payloadJson?.choices?.[0]?.message?.content;
  if (typeof content !== "string") throw new Error("agent endpoint returned no message content");
  const parsed = JSON.parse(content);
  return { decision: parsed?.decision, reason: parsed?.reason };
}

/** Test/double provider: returns canned extractions without any network. */
export function mockCatalogAgent({ extractModelInfo, findSourceUrl, arbitrateAnomaly } = {}) {
  return {
    kind: "mock",
    extractModelInfo: extractModelInfo ?? (async () => ({ models: {} })),
    findSourceUrl: findSourceUrl ?? (async () => null),
    arbitrateAnomaly: arbitrateAnomaly ?? null,
  };
}
