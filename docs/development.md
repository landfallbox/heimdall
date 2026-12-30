# Development & Release Guide

This guide is for contributors building, testing, and releasing Heimdall.

## Prerequisites

- **Node.js `>= 22.18.0`** (matches `engines` in `package.json`)
- **Rust toolchain** (pinned via `rust-toolchain.toml`)
- **Windows or macOS** for desktop development (formal installers are built in CI on their target OS)

## Getting Started

```powershell
git clone https://github.com/landfallbox/heimdall.git
cd heimdall
npm ci
npm run gui
```

`npm run gui` launches the isolated development desktop app (`Heimdall Dev` / `local.heimdall.dev`, default port `4100`) backed by an in-repo workspace at `.dev-data/` (gitignored):

```text
.dev-data/
├── electron/   # Electron userData (window state, cache, single-instance lock)
└── data/       # Router data (config.json, logs/, usage/, inbox/, catalog caches)
```

### Development Runtime Isolation

Single source of truth: `gui/electron/runtime-profile.ts`.

- **Persistent demo data**: `.dev-data/` persists across launches and is automatically seeded with demo data (config, 30-day usage history, structured logs, inbox items) on first empty run.
  - `npm run gui:fresh` (or `npm run gui -- --fresh`): wipe `.dev-data/` and restart with fresh seed data.
  - `npm run gui -- --seed`: overwrite existing demo target files with fresh seed data.
  - `npm run gui -- --no-seed`: start without automatic first-run seeding.
- **Isolation from production**: unpackaged runs never read or write `data-location.ini`, never register login startup, never run real auto-updates, never touch real agent hooks, never write VS Code's `chatLanguageModels.json` (unless `HEIMDALL_VSCODE_MODELS_FILE` is set), and disable the global inbox hotkey by default (set `HEIMDALL_DEV_ALLOW_GLOBAL_HOTKEY=1` to opt in).
- **Path precedence**:
  1. `--data-dir <path>` CLI flag
  2. `HEIMDALL_USER_DATA_DIR` / `HEIMDALL_DATA_DIR` environment variables
  3. Dev default: `<repo>/.dev-data/{electron,data}`; packaged default: `data-location.ini` pointer → OS default `userData`
- `ROUTER_CONFIG` overrides only the `config.json` path (it does not move `logs/`, `usage/`, or `inbox/`). For normal development, edit `.dev-data/data/config.json` directly.

### Previewing Update & Notification States

- `npm run gui:update`: simulates an available release preview (click **Update available** in the sidebar to inspect progress and restart states without touching GitHub).
- `npm run gui:update-error`: simulates a download failure with retry state.
- `npm run gui:notification`: previews an in-app remote announcement modal.
- `HEIMDALL_MOCK_UPDATE`: set to `available`, `downloaded`, `not-available`, or `error` before `npm run gui` (override version with `HEIMDALL_MOCK_UPDATE_VERSION`).

## Architecture Overview

Heimdall is split into a Rust core and a TypeScript/Electron desktop layer:

| Path | Responsibility |
| --- | --- |
| `crates/heimdall-router` | Standalone Rust HTTP proxy: routing, protocol conversion, streaming, failover, circuit breaking, usage & cost accounting, catalog cache refresh, config hot reload, logging, auth, `/health`. |
| `crates/heimdall-core` | Shared Rust domain logic and contracts: config schema, data-directory pointer, atomic writes, usage/pricing/model-info formats, control protocol, proxy resolution. |
| `crates/heimdall-native` | Windows native helper (double-modifier hotkey, window enumeration/focus) over stdio NDJSON; other platforms build a stub. |
| `crates/heimdall-installer` | Self-contained Windows installer/uninstaller engine with optional WebView2 wizard (`--features webview2`). |
| `src/shared/` | Shared TypeScript contracts used by the desktop layer: config normalization, logging, usage aggregation, pricing/model-info cache readers, proxy/remote-source helpers, notifications schema, VS Code sync. |
| `data/` | Bundled offline catalogs (`pricing.json`, `model-info.json`) shared byte-for-byte with Rust binaries. |
| `gui/electron/main.ts` | Electron lifecycle, tray, IPC registration, and supervision of the Rust router and native helper. |
| `gui/electron/router-process.ts`, `router-control.ts` | Router process ownership (`router_ready`, health ownership, `router.pid`, reload, shutdown) over stdio NDJSON. |
| `gui/electron/config-store.ts` | Validated, revision-checked, atomic configuration writes. |
| `gui/electron/data-location.ts` | Data directory pointer, target validation, and file migration. |
| `gui/electron/log-store.ts` | Cross-file log reading with cursor pagination, filtering, and 30-day cleanup. |
| `gui/src/config-draft.ts` | Lossless conversion between persisted configuration and form state. |

The router runs as a child process owned by the Electron main process: shutdown and config reload travel over stdin as NDJSON, and closing stdin stops the router. PID metadata and instance identity are retained for abnormal-exit recovery.

## Quality Gates & Testing

TypeScript and Electron checks:

```powershell
npm run check
npm test
npm run test:electron
npm run gui:build
```

Rust checks:

```powershell
npm run cargo:fmt
npm run cargo:clippy
npm run cargo:test
npm run test:router-contract
```

`npm test` runs the fast Router and repository tests. `npm run test:electron` launches the real Electron dev app with isolated config to verify Router ownership, window hide/show behavior, and graceful exit cleanup. CI runs the fast and Electron lifecycle suites on both Windows and macOS.

## Building Packages

Renderer only:

```powershell
npm run gui:build
```

Windows:

```powershell
npm run dist:windows:dir   # unpacked app
npm run dist:windows       # self-contained Rust installer + latest.yml
```

`npm run dist:windows` builds release Rust binaries (LTO, stripped symbols), the packaged Electron app, and `release/heimdall-Setup-<version>.exe` + `release/latest.yml`. No external installer framework or `node.exe` runtime is bundled. Set `CSC_LINK` / `CSC_KEY_PASSWORD` (and optionally `HEIMDALL_SIGNTOOL`) to Authenticode-sign binaries; without a certificate the build continues unsigned.

macOS (on macOS):

```powershell
npm run dist:mac:dir       # unpacked Universal app
npm run dist:mac           # Universal DMG and ZIP installers
```

## Releases & Auto-Update

Tag pushes matching `v*` build both Windows and macOS installers and publish them to a single GitHub Release:

- **Windows**: `heimdall-Setup-<version>.exe` and `latest.yml` (downloaded directly from the release; no blockmap required). Legacy NSIS/Inno Setup installs also consume `latest.yml` and upgrade in place while preserving the data directory.
- **macOS**: `.dmg`, `.zip`, `.zip.blockmap`, and `latest-mac.yml` (standard `electron-updater` feed).

Packaged builds automatically check GitHub Releases for updates after startup; downloads start only after the user clicks the update button.

### macOS Signing & Notarization Secrets

To produce signed and notarized public macOS releases, configure these repository secrets:

- `MAC_CSC_LINK`: Base64-encoded Developer ID Application certificate or certificate URL.
- `MAC_CSC_KEY_PASSWORD`: certificate password.
- `APPLE_ID`: Apple developer account email.
- `APPLE_APP_SPECIFIC_PASSWORD`: app-specific password for notarization.
- `APPLE_TEAM_ID`: Apple Developer Team ID.

Without these secrets, CI builds unsigned Universal packages suitable for local testing (Gatekeeper may warn on first open).

### Automated Release Notes

Release notes can be generated by an OpenAI-compatible LLM before publishing via `scripts/generate-release-notes.mjs`:

- Secret: `RELEASE_NOTES_API_KEY` (bearer token). Without it, or if generation fails, GitHub's default generated changelog is used.
- Optional variables: `RELEASE_NOTES_BASE_URL` (e.g. `https://your-openai-compatible-endpoint/v1`) and `RELEASE_NOTES_MODEL` (your preferred model ID).

## Updating Bundled Catalogs

To refresh the bundled offline pricing and model-info tables from the live Gist sources before a release:

```powershell
npm run pricing:generate -- --from-gist
npm run modelinfo:generate -- --from-gist
```
