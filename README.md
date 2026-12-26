# Heimdall

Heimdall was created to work around a practical VS Code Copilot BYOK limitation: Copilot can use custom keys and endpoints, but configuring the same model through two different upstream vendors can cause conflicts.

This project puts one local OpenAI-compatible endpoint in front of those vendors. The client sees a single stable chat-completions endpoint, while the router handles vendor priority and fallback locally.

```text
http://127.0.0.1:4000/v1/chat/completions
```

The router tries enabled vendors in priority order. If the current vendor times out, returns a retryable status, or fails before a response is streamed, the next vendor is tried.

## What It Does

- OpenAI-compatible `/v1/chat/completions` proxy.
- Local vendor priority and fallback configuration.
- Per-vendor request format: Chat Completions, Responses, Embeddings, or a Custom path.
- Local API key required for access.
- Electron GUI for configuration, status, token usage, estimated cost, logs, and tray control.
- Optional login startup on Windows and macOS, disabled by default.
- Structured logs without API keys, authorization headers, secrets, or upstream response bodies.

## Quick Start

- Node.js 22.12 or newer.
- Windows or macOS for desktop development; formal installers are built in CI on their target operating system.
- At least one upstream OpenAI-compatible chat-completions provider.

```powershell
git clone https://github.com/landfallbox/heimdall.git
cd heimdall
npm install
copy config.example.json config.json
npm run gui
```

`npm run gui` starts the isolated development GUI (VS Code-style separate identity: `Heimdall Dev` / `local.heimdall.dev`, default port `4100`) using an in-repo workspace at `.dev-data/` (gitignored):

```text
.dev-data/
├── electron/   # Electron userData (window state, cache, single-instance lock)
└── data/       # Router data (config.json, logs/, usage/, inbox/, catalog caches)
```

Development runtime rules (single source of truth: `gui/electron/runtime-profile.ts`):

- **Lifecycle**: `.dev-data/` is **persistent** across launches and automatically **seeded with demo data** (config, 30-day usage history, structured logs, inbox items) on first empty run.
  - `npm run gui:fresh` (or `npm run gui -- --fresh`): wipe `.dev-data/` and restart clean with fresh seed data.
  - `npm run gui -- --seed`: overwrite existing demo target files with fresh seed data.
  - `npm run gui -- --no-seed`: start without automatic first-run seeding.
- **Isolation from production**: unpackaged runs never read or write `data-location.ini`, never register login startup, never run real auto-updates (use `--mock-update` / `--mock-update-error` to preview), never touch real agent hooks, never write VS Code's `chatLanguageModels.json` (unless `HEIMDALL_VSCODE_MODELS_FILE` is set), and disable the global inbox hotkey by default (set `HEIMDALL_DEV_ALLOW_GLOBAL_HOTKEY=1` to opt in).
- **Path precedence**:
  1. `--data-dir <path>` CLI flag
  2. `HEIMDALL_USER_DATA_DIR` / `HEIMDALL_DATA_DIR` environment variables
  3. Dev default: `<repo>/.dev-data/{electron,data}`; Packaged default: `data-location.ini` pointer → OS default `userData`
- `ROUTER_CONFIG` overrides only the `config.json` path (it does not move `logs/`, `usage/`, or `inbox/`). For normal development, edit `.dev-data/data/config.json` directly so config and data stay together.

In the GUI, set:

- `router.apiKey`: the local token clients send as `Authorization: Bearer ...`.
- `vendors`: upstream providers in priority order.
- `baseUrl`: the upstream API base URL, usually ending in `/v1`.
- `models[].id`: a model name this vendor can serve.
- `models[].pricing`: optional pricing mode. `custom` uses explicit input, cached-input, and output prices per one million tokens; `openai`, `deepseek`, `anthropic`, `google`, `kimi`, `glm`, and `mimo` select the built-in provider catalog for the model id.
- `authentication`: `none` or `api-key`.
- `models[].enableThinking`: optional, default `false`. When `true`, the Router adds `chat_template_kwargs.enable_thinking: true` to upstream requests for that model. This only works for models served by a vLLM endpoint that supports the parameter; keep it off for any other vendor or deployment.

Each vendor can support multiple models. Requests are routed only to vendors that list the requested model id, and the same model id is sent to the selected upstream provider.

The Usage page reports daily, weekly, and monthly input/output token totals, a 30-day trend, and current-month vendor/model breakdowns. Known model ids use the standard API prices published by each provider; the bundled catalogs (OpenAI, DeepSeek, Anthropic, Google Gemini, Kimi, GLM, Xiaomi MiMo) come from the shared `data/pricing.json` (loaded by `src/shared/shared-data.ts` in TypeScript and embedded in the Rust binaries) and record their source URL and update date there. DeepSeek moved to peak/off-peak billing on 2026-08-16, so DeepSeek estimates pick the peak or off-peak rate card from the request's UTC hour (peak hours 01:00-04:00 and 06:00-10:00 UTC). Select `Custom` in Vendor Settings to override prices or price models outside the built-in catalogs. Each event stores its price snapshot so later configuration changes do not rewrite historical estimates.

Catalogs can be updated without shipping a new app release. Live updates for model pricing, model metadata, and remote announcements are hosted on GitHub Gist (configured in `src/shared/remote-sources.ts`), while `data/pricing.json` and `data/model-info.json` hold the bundled offline fallbacks shared by TypeScript and the Rust router. The Rust router fetches pricing and model metadata through its proxy-aware HTTP client (`crates/heimdall-core/src/proxy.rs`, override with `HEIMDALL_PRICING_URL` / `HEIMDALL_MODEL_INFO_URL`), caches them next to `config.json`, and re-checks every 24 hours; when a fetch fails, the last cache and bundled tables keep working. Remote announcements (`HEIMDALL_NOTIFICATIONS_URL`) are fetched by the Electron main process (`gui/electron/notifications.ts`) and displayed as an in-app modal dialog when the window is open. To refresh the bundled fallback tables from Gist before a release, run `npm run pricing:generate -- --from-gist` and `npm run modelinfo:generate -- --from-gist`. The GUI shows the effective catalog source on the Application page.

Keep `config.json` private. It is ignored by git and may contain API keys. The desktop app manages the Router process and performs health checks internally.

## Client Configuration

Point any OpenAI-compatible client at the local endpoint and use the same token as `router.apiKey`.

The Router accepts `POST /v1/chat/completions`, `POST /v1/responses`, and `POST /v1/embeddings`. Each vendor can independently use an upstream request format; the desktop app exposes this choice in Vendor Settings:

- **Chat Completions** — forwards to the vendor's `/chat/completions` path (configurable via `chatCompletionsPath`).
- **Responses** — forwards to the vendor's `/responses` path (configurable via `responsesPath`).
- **Embeddings** — forwards to the vendor's `/embeddings` path (configurable via `embeddingsPath`).
- **Custom** — forwards directly to the vendor Base URL, which is the complete request path (not a base to append a path to). Use this when the upstream endpoint does not match any of the built-in formats, for example `http://127.0.0.1:8002/v1/embeddings`.

Chat Completions and Responses bodies are translated automatically when the inbound and upstream formats differ. Embeddings and Custom bodies are passed through unchanged.

Example client entry:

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

### Syncing models to VS Code

Instead of hand-editing VS Code's `chatLanguageModels.json`, the GUI can write the file for you. On the Application page, turn on **Sync models to VS Code**. From then on, every time you save the configuration, Heimdall merges your enabled models into VS Code's file under a dedicated `Heimdall` provider (the router base URL plus `/v1`, and your `router.apiKey`).

The sync keeps the rest of the file intact but makes the `Heimdall` provider mirror your configuration:

- Other providers in the file (for example VS Code's own `Copilot` provider) and their settings are left untouched.
- The `Heimdall` provider's model list is rebuilt from your enabled models on every sync, so models you disable or remove in heimdall are dropped from the file. VS Code does not hot-reload this file, so a removal only takes effect after a window reload.
- If VS Code already stores the provider's `apiKey` as a secret reference (`${input:chat.lm.secret.…}`), that reference is never replaced — opaque secrets can only be managed inside VS Code.
- Every request under the `Heimdall` provider is routed through the heimdall router, so a model that is not enabled in heimdall cannot work anyway — there is no need to keep one around.

Per-model VS Code metadata (display name, tool calling, vision, thinking, context window, max output tokens, supported reasoning effort) is optional in general. However, while VS Code auto-sync is enabled, enabling or saving a model requires a positive **context window** and **max output tokens** with `contextWindow > maxOutputTokens` (the display name falls back to the model ID); tool calling and vision remain optional. Expand **VS Code metadata** on a model row in Vendor Settings to fill it in; only the fields you set are written.

The target file follows VS Code's per-platform user settings directory (`%APPDATA%\Code\User\chatLanguageModels.json` on Windows, `~/Library/Application Support/Code/User/chatLanguageModels.json` on macOS, `~/.config/Code/User/chatLanguageModels.json` on Linux) and can be overridden with `HEIMDALL_VSCODE_MODELS_FILE`. A **Sync now** button on the Application page runs the merge immediately without changing the configuration.

## Important Boundaries

- Fallback is enabled for request timeouts, network failures before a response, `408`, `409`, `425`, `429`, `500`, `502`, `503`, `504`, and other `5xx` responses.
- Fallback is not enabled by default for `400`, `401`, `403`, or `404`, because those usually indicate configuration, authentication, or request-format problems.
- Circuit breaking is tracked independently for each vendor and model. Two consecutive fallback-eligible failures open the circuit for 10 seconds. Repeated failed probes increase that duration linearly up to 60 seconds; one successful probe restores the configured vendor priority.
- When every matching vendor has an open circuit, the Router probes the vendor whose circuit expires first instead of immediately reporting that no vendor is available.
- Saved Router credentials, limits, fallback settings, vendors, priorities, and models are applied to new requests without restarting the Router. Requests already in progress continue with the configuration snapshot they started with.
- Changes to `router.host` or `router.port` require a Router restart. Other changes in the same save are still applied immediately.
- Manual edits to `config.json` are detected automatically. Invalid or incomplete edits are logged and ignored, so the Router keeps serving with its last valid configuration.
- Requests and responses are forwarded unchanged when the client and vendor use the same format, including streaming. For different formats, the Router converts common non-streaming text and function-call payloads. Cross-format streaming and format-specific parameters that cannot be converted safely return `400` instead of being silently discarded.
- If an upstream fails before streaming starts, another vendor can be tried. Once partial output has reached the client, the router cannot switch vendors without corrupting the stream.
- Token totals depend on the upstream response's `usage` metadata. Streaming providers that omit final usage are counted as requests but excluded from token and cost totals; the Usage page displays token and price coverage instead of treating missing metadata as zero.
- Usage events contain request metadata and token counts, not prompts or generated content. They are stored as monthly JSONL files under the data directory's `usage` folder.
- Runtime logs are stored as daily JSONL files under the data directory's `logs` folder (`router-YYYY-MM-DD.log`, local date), and files older than 30 days are removed when the app starts. The legacy single `router.log` file is kept as-is and stays readable from the Logs page.
- Packaged builds keep every local file in one data directory: configuration, logs, usage journals, and Electron state. The Windows installer asks where to put it, and the Application settings page can move it later; moving stops the Router, copies the existing files, verifies them, and restarts the app.
- The chosen directory is recorded in a pointer file that always stays in the default location, so the app can find it on the next start:
  - Windows: `%APPDATA%\Heimdall\data-location.ini`, with `%APPDATA%\Heimdall` as the default data directory.
  - macOS: `~/Library/Application Support/Heimdall/data-location.ini`. The drag-to-install disk image has no installer page, so the directory is only changed from settings.
- If a recorded directory is unavailable at startup (an external drive that is not plugged in, for example) the app reports it and uses the default folder for that session instead of creating a second copy of the configuration. The pointer is kept, so the data is found again once the directory is reachable. A structurally invalid pointer (a relative path, a drive root, or a folder inside the installation directory) can never become valid, so the app resets it on startup and reports the reset.

## Development

The app is split into a Rust core (router, native helper, installer) and a TypeScript desktop/renderer layer:

- `crates/heimdall-router`: the local OpenAI-compatible HTTP proxy as a standalone Rust binary — routing, protocol conversion, streaming, failover, circuit breaking, usage and cost accounting, pricing/model-info cache refresh, config hot reload, logging, auth, and `/health`.
- `crates/heimdall-core`: shared Rust domain logic and contracts (config schema, data-directory pointer, atomic writes, usage/pricing/model-info formats, control protocol, proxy resolution) used by the router, installer, and tests.
- `crates/heimdall-native`: Windows native helper (double-modifier hotkey, window enumeration/focus) over a stdio NDJSON protocol; other platforms build a stub.
- `crates/heimdall-installer`: self-contained Windows installer/uninstaller engine with an optional WebView2 wizard (`--features webview2`).
- `src/shared/`: the TypeScript contracts the desktop layer still needs — config normalization, logging, usage aggregation, pricing/model-info cache readers, proxy/remote-source helpers, notifications schema, VS Code sync.
- `data/pricing.json` / `data/model-info.json`: bundled offline catalogs shared byte-for-byte with the Rust binaries (`npm run pricing:generate` / `npm run modelinfo:generate`, `--from-gist` to sync from Gist).
- `gui/electron/main.ts`: Electron lifecycle, tray, IPC registration, and orchestration; it spawns and supervises the Rust router and native helper.
- `gui/electron/router-process.ts` / `router-control.ts`: router lifecycle (spawn, `router_ready`, health ownership, `router.pid`, reload, shutdown) over the stdio NDJSON control protocol.
- `gui/electron/config-store.ts`: validated, revision-checked, atomic configuration writes.
- `gui/electron/data-location.ts`: data directory pointer, target validation, and file migration.
- `gui/electron/log-store.ts`: cross-file log reading with cursor pagination, server-side filtering, and 30-day cleanup.
- `gui/src/config-draft.ts`: lossless conversion between persisted configuration and form state.

The router is a child process owned by the Electron main process and does not outlive an explicit app exit: shutdown and config reload travel over the parent's stdin as NDJSON, and closing stdin stops the router. PID metadata and instance identity are retained so an abnormal exit can be recovered.

Build the renderer:

```powershell
npm run gui:build
```

Build an unpacked Windows app:

```powershell
npm run dist:windows:dir
```

Build the Rust binaries (release profile with LTO and stripped symbols), the packaged app, and the self-contained Windows installer:

```powershell
npm run dist:windows
```

`npm run dist:windows` produces `release/heimdall-Setup-<version>.exe` and `release/latest.yml`. The setup executable embeds the app payload, the router, the native helper, and the uninstaller; no external installer framework or `node.exe` runtime is bundled. Set `CSC_LINK` / `CSC_KEY_PASSWORD` (and optionally `HEIMDALL_SIGNTOOL`) to Authenticode-sign the shipped binaries and the setup executable; without a certificate the build continues unsigned.

Run the Rust quality gates locally:

```powershell
npm run cargo:fmt
npm run cargo:clippy
npm run cargo:test
npm run test:router-contract
```

Build an unpacked macOS Universal app on macOS:

```powershell
npm run dist:mac:dir
```

Build the macOS Universal DMG and ZIP installers on macOS:

```powershell
npm run dist:mac
```

Packaged Windows and macOS builds check GitHub Releases for updates after startup. The app only checks for a newer version automatically; users click the update button before the update is downloaded.

For auto-update to work, each GitHub Release must include the Windows installer `.exe` and `latest.yml` plus the macOS `.dmg`, `.zip`, `.zip.blockmap`, and `latest-mac.yml` from the `release` directory. Windows downloads the installer asset directly from the release (no blockmap needed); macOS uses the standard `electron-updater` feed.

Windows installations made with the old NSIS installer (releases up to 0.16.1) and with the former Inno Setup installer check updates through the `latest.yml` feed. Releases keep publishing that feed pointing at the self-contained Rust installer (`heimdall-Setup-<version>.exe`), so old installs see the usual in-app "update available" notice and upgrade with one click — the new installer upgrades in place and keeps the data directory. (The current updater resolves the same release asset; `latest.yml` is also consumed by legacy NSIS installs.)

Tag pushes matching `v*` build both platforms and publish their artifacts in one GitHub Release. macOS builds are Universal binaries for Intel and Apple Silicon. To produce signed and notarized public macOS releases, configure these repository secrets:

- `MAC_CSC_LINK`: Base64-encoded Developer ID Application certificate or certificate URL.
- `MAC_CSC_KEY_PASSWORD`: certificate password.
- `APPLE_ID`: Apple developer account email.
- `APPLE_APP_SPECIFIC_PASSWORD`: app-specific password for notarization.
- `APPLE_TEAM_ID`: Apple Developer Team ID.

Without those secrets, CI still creates an unsigned macOS package suitable for internal testing, but Gatekeeper will warn users before opening it.

Release notes are generated by an LLM before publishing. Configure the repository secret `RELEASE_NOTES_API_KEY` (bearer token for an OpenAI-compatible endpoint) to enable this; without it, or if generation fails, GitHub's default generated changelog is used. Optional repository variables: `RELEASE_NOTES_BASE_URL` (default `http://122.193.22.119:8000/v1`) and `RELEASE_NOTES_MODEL` (default `Qwen3.8-27B`). Generation runs with the project's Node.js runtime (`scripts/generate-release-notes.mjs`).

Preview the complete update UI in development mode without contacting GitHub or installing anything:

```powershell
npm run gui:update
```

This simulates an available `0.3.0-dev-preview` release. Use the update button below the app identity in the sidebar to preview download progress, then restart-to-update state. The mock flow does not close the app or change the installed version.

Preview a download that fails after reaching partial progress:

```powershell
npm run gui:update-error
```

Click `Update available`; the progress bar will stop and change to `Update failed · Retry`.

Set `HEIMDALL_MOCK_UPDATE` before `npm run gui` to preview a specific initial result: `available`, `downloaded`, `not-available`, or `error`. Override the preview version with `HEIMDALL_MOCK_UPDATE_VERSION`.

Run checks:

```powershell
npm run check
npm test
npm run test:electron
npm run gui:build
```

`npm test` contains the fast Router and repository tests. `npm run test:electron` launches the real Electron development app with isolated temporary configuration, verifies that it owns the Router process, verifies that hiding the window keeps Router running, and verifies that an explicit app exit stops Router. CI runs the fast and Electron lifecycle suites on both Windows and macOS.

## Security And Contributing

- Keep `config.json` private.
- Rotate any key that appears in git history, screenshots, logs, issues, or crash reports.
- Do not bind the router to a public interface unless you understand the network exposure.
- `router.apiKey` is required before the router starts.

See [SECURITY.md](SECURITY.md) for vulnerability reporting and [CONTRIBUTING.md](CONTRIBUTING.md) for development guidelines.

## License

MIT. See [LICENSE](LICENSE).
