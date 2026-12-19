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
          "For every field you report you MUST quote the exact substring of the page that " +
          "supports it (the `quotes` object, keyed by the same field path). Never invent " +
          "values; if the page does not state a field, omit it. Normalize display names to " +
          "human-friendly brand form (e.g. claude-opus-5-5 -> 'Claude Opus 5.5'). Keys of " +
          "`models` are the model ids as spelled on the page.",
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

/** Test/double provider: returns canned extractions without any network. */
export function mockCatalogAgent({ extractModelInfo, findSourceUrl } = {}) {
  return {
    kind: "mock",
    extractModelInfo: extractModelInfo ?? (async () => ({ models: {} })),
    findSourceUrl: findSourceUrl ?? (async () => null),
  };
}
