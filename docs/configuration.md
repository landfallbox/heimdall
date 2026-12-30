# Configuration & Behavior Reference

This guide covers Heimdall's configuration fields, supported request formats, VS Code synchronization rules, pricing/catalog updates, and runtime boundaries.

## Core Configuration Fields

In the desktop GUI (or `config.json`), configure:

- `router.apiKey`: local bearer token that clients send as `Authorization: Bearer ...` (required before the router starts).
- `router.host` / `router.port`: local listen address and port (default `127.0.0.1:4000` for packaged builds, `4100` for dev mode). Changes to host or port require a Router restart; other changes in the same save apply immediately.
- `vendors`: upstream providers ordered by priority.
- `baseUrl`: upstream API base URL, usually ending in `/v1`. For the `Custom` request format, this is the complete request URL.
- `authentication`: `none` or `api-key`.
- `models[].id`: model ID that the vendor can serve. Requests are routed only to vendors listing the requested model ID, and the same ID is forwarded upstream.
- `models[].pricing`: optional pricing mode:
  - `custom`: explicit input, cached-input, and output prices per 1M tokens.
  - Built-in catalog key (such as `openai`, `deepseek`, `anthropic`, `google`, `kimi`, `glm`, `mimo`): uses the bundled/live provider catalog for the model ID.
- `models[].enableThinking`: optional, default `false`. When `true`, the Router adds `chat_template_kwargs.enable_thinking: true` to upstream requests for that model. Only enable this for vLLM endpoints that support the parameter.

> **Keep `config.json` private.** It is gitignored and may contain API keys.

## Inbound Endpoints & Upstream Request Formats

The Router accepts:

- `POST /v1/chat/completions`
- `POST /v1/responses`
- `POST /v1/embeddings`

Each vendor can independently select its upstream request format in Vendor Settings:

- **Chat Completions**: forwards to the vendor's `/chat/completions` path (configurable via `chatCompletionsPath`).
- **Responses**: forwards to the vendor's `/responses` path (configurable via `responsesPath`).
- **Embeddings**: forwards to the vendor's `/embeddings` path (configurable via `embeddingsPath`).
- **Custom**: forwards directly to the vendor `baseUrl` as the complete request URL (for example, `http://127.0.0.1:8002/v1/embeddings`).

Chat Completions and Responses payloads are translated automatically when inbound and upstream formats differ for common non-streaming text and function-call payloads. Cross-format streaming and format-specific parameters that cannot be converted safely return `400` instead of being silently discarded. Embeddings and Custom bodies are passed through unchanged.

### Generic Client Example

Point any OpenAI-compatible client at the local endpoint using `router.apiKey`:

```json
{
  "name": "Heimdall",
  "vendor": "customendpoint",
  "apiKey": "replace-with-your-local-router-token",
  "apiType": "chat-completions",
  "models": [
    {
      "id": "model-id",
      "name": "Model Name",
      "url": "http://127.0.0.1:4000/v1/chat/completions",
      "toolCalling": true,
      "vision": true,
      "maxInputTokens": 200000,
      "maxOutputTokens": 64000
    }
  ]
}
```

## Syncing Models to VS Code

Instead of hand-editing VS Code's `chatLanguageModels.json`, enable **Sync models to VS Code** on the Application page. Every configuration save (or clicking **Sync now**) merges your enabled models into VS Code under a dedicated `Heimdall` provider pointing to the local router `/v1` endpoint and `router.apiKey`.

Merge rules:

- Other providers in the file (for example VS Code's own `Copilot` provider) and their settings are left untouched.
- The `Heimdall` provider's model list is rebuilt from your enabled models on every sync, so models you disable or remove in Heimdall are removed from the file. VS Code does not hot-reload this file; reload the VS Code window to see removals.
- If VS Code already stores the provider's `apiKey` as a secret reference (`${input:chat.lm.secret.…}`), that reference is preserved.
- While VS Code auto-sync is enabled, saving or enabling a model requires a positive **context window** and **max output tokens** with `contextWindow > maxOutputTokens` (display name falls back to model ID). Tool calling and vision remain optional.

Target file paths:

- Windows: `%APPDATA%\Code\User\chatLanguageModels.json`
- macOS: `~/Library/Application Support/Code/User/chatLanguageModels.json`
- Linux: `~/.config/Code/User/chatLanguageModels.json`
- Override: `HEIMDALL_VSCODE_MODELS_FILE`

## Usage, Pricing & Live Catalogs

- The Usage page tracks daily, weekly, and monthly input/output token totals, cache hit/savings estimates, a 30-day trend, and current-month vendor/model breakdowns.
- Token totals depend on the upstream response's `usage` metadata. Streaming providers that omit final usage are counted as requests and excluded from token/cost totals; the Usage page displays token and price coverage instead of treating missing metadata as zero.
- DeepSeek pricing accounts for peak/off-peak billing by request UTC hour (peak hours `01:00–04:00` and `06:00–10:00` UTC).
- Each usage event stores its price snapshot so later catalog or config changes do not rewrite historical estimates.
- Usage events record request metadata and token counts only (no prompts or generated content), stored as monthly JSONL files under `<dataDir>/usage/`.
- Live updates for model pricing, model metadata, and remote announcements are hosted on GitHub Gist (`src/shared/remote-sources.ts`), while `data/pricing.json` and `data/model-info.json` hold bundled offline fallbacks shared by TypeScript and Rust.
  - The Rust router refreshes pricing and model metadata every 24 hours through its proxy-aware HTTP client (`crates/heimdall-core/src/proxy.rs`; override with `HEIMDALL_PRICING_URL` / `HEIMDALL_MODEL_INFO_URL`) and caches them next to `config.json`.
  - Remote announcements (`HEIMDALL_NOTIFICATIONS_URL`) are fetched by the Electron main process (`gui/electron/notifications.ts`).
  - To refresh bundled fallback tables before a release: `npm run pricing:generate -- --from-gist` and `npm run modelinfo:generate -- --from-gist`.

## Failover & Circuit Breaking Boundaries

- **Fallback triggers**: request timeouts, network failures before a response, and HTTP `408`, `409`, `425`, `429`, `500`, `502`, `503`, `504`, or other `5xx` responses.
- **No fallback by default**: `400`, `401`, `403`, and `404` (these usually indicate configuration, auth, or request-format errors).
- **Stream commitment**: failover happens only before headers/partial output reach the client. Once streaming has started, the router will not switch vendors mid-stream.
- **Circuit breaker**: tracked independently per vendor and model. Two consecutive fallback-eligible failures open the circuit for 10 seconds. Repeated failed probes increase the duration linearly up to 60 seconds; one successful probe restores configured priority. If every matching vendor has an open circuit, the Router probes the vendor whose circuit expires first.
- **Hot reload**: saved credentials, limits, fallback settings, vendors, priorities, and models apply to new requests without restarting the Router. Manual edits to `config.json` are detected automatically; invalid edits are logged and ignored so the last valid configuration keeps serving.

## Logs & Data Directory

- Runtime logs are stored as daily JSONL files under `<dataDir>/logs/` (`router-YYYY-MM-DD.log`, local date). Files older than 30 days are cleaned up on startup. The legacy single `router.log` file remains readable in the Logs page.
- Logs exclude API keys, authorization headers, secrets, and upstream response bodies.
- Packaged builds keep configuration, logs, usage journals, and Electron state in one data directory:
  - Windows default: `%APPDATA%\Heimdall` (pointer file: `%APPDATA%\Heimdall\data-location.ini`). The installer lets you choose a custom path, and Application settings can migrate it later.
  - macOS default: `~/Library/Application Support/Heimdall` (pointer file: `~/Library/Application Support/Heimdall/data-location.ini`). Move it from Application settings.
- If a recorded directory is temporarily unavailable at startup (for example, an unplugged external drive), the app reports it, falls back to the default folder for that session, and keeps the pointer so data is recovered once reachable. Structurally invalid pointers (relative path, drive root, or inside the installation directory) are reset on startup.
