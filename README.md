# Heimdall

**Local OpenAI-compatible model router, VS Code Copilot BYOK sync, and parallel agent inbox.**

[![Latest Release](https://img.shields.io/github/v/release/landfallbox/heimdall)](https://github.com/landfallbox/heimdall/releases/latest)
[![CI](https://github.com/landfallbox/heimdall/actions/workflows/ci.yml/badge.svg)](https://github.com/landfallbox/heimdall/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS-lightgrey)

English | [简体中文](README.zh-CN.md)

Heimdall solves a practical multi-vendor workflow problem: clients like VS Code Copilot BYOK make it awkward to configure the same model across multiple providers or keep model metadata up to date. Heimdall puts a single local OpenAI-compatible endpoint in front of your upstream vendors:

```text
http://127.0.0.1:4000/v1/chat/completions
```

Your clients talk to one stable local endpoint while a lightweight Rust router handles vendor priority, automatic failover, circuit breaking, usage tracking, and hot reload behind the scenes.

## Screenshots

![Heimdall Overview](docs/assets/overview.png)

| Providers & Failover | Usage & Cost Analytics | Parallel Agent Inbox |
| --- | --- | --- |
| ![Providers Priority](docs/assets/providers.png) | ![Usage & Cost Analytics](docs/assets/usage.png) | ![Agent Inbox](docs/assets/inbox.png) |

## Key Features

- **Vendor Priority & Failover**: Order upstream providers per model. Automatic fallback on timeouts, network errors, `408`/`409`/`425`/`429`, and `5xx` responses (before streaming starts), with per-vendor/model circuit breaking.
- **One-Click VS Code Copilot Sync**: Automatically merge enabled models into VS Code's `chatLanguageModels.json` under a dedicated `Heimdall` provider without touching other providers or opaque secret references.
- **Usage & Cost Analytics**: Track daily, weekly, and monthly tokens, cache hit/savings estimates, 30-day trends, and vendor/model breakdowns—stored locally as JSONL with no prompts or responses.
- **Auto-Updated Pricing & Model Info**: Built-in catalogs for OpenAI, DeepSeek (including peak/off-peak UTC pricing), Anthropic, Google Gemini, Kimi, GLM, Xiaomi MiMo, and more—refreshed daily in the background with bundled offline fallbacks.
- **Multi-Format Proxy**: Supports `POST /v1/chat/completions`, `/v1/responses`, `/v1/embeddings`, and custom endpoints with automatic non-streaming translation between Chat Completions and Responses.
- **Parallel Agent Inbox *(Optional Companion)***: Keep track of multiple parallel AI coding tasks in one place so you know which session finished first and which needs your attention next.
- **Local-First & Secure**: Required local bearer token, hot-reloaded config without restarting, optional login startup (disabled by default), and structured logs that exclude API keys, headers, and response bodies.

## Quick Start (Users)

1. **Download the installer** from [GitHub Releases](https://github.com/landfallbox/heimdall/releases/latest):
   - **Windows**: `heimdall-Setup-<version>.exe` (self-contained Rust installer)
   - **macOS**: Universal `.dmg` (Intel & Apple Silicon)
   > Unsigned builds may trigger SmartScreen or Gatekeeper warnings on first launch.
2. **Launch Heimdall** and open **Vendor Settings**.
3. **Add your upstream providers** (Base URL, API key, request format, and model IDs) in priority order, and set a local `router.apiKey`.
4. **Point your client** (or turn on **Sync models to VS Code** on the Application page) to:
   - Base URL: `http://127.0.0.1:4000/v1`
   - API Key: your local `router.apiKey`

See [Configuration & Behavior Reference](docs/configuration.md) for all config options, VS Code sync rules, failover boundaries, and data directory locations.

## Quick Start (Development)

Requires **Node.js `>= 22.18.0`** and the pinned **Rust toolchain** (`rust-toolchain.toml`).

```powershell
git clone https://github.com/landfallbox/heimdall.git
cd heimdall
npm ci
npm run gui
```

`npm run gui` launches an isolated dev app (`Heimdall Dev`, port `4100`) backed by `.dev-data/` with seeded demo data (config, 30-day usage history, logs, and inbox items), so it never interferes with a packaged installation or your real VS Code settings.

See [Development & Release Guide](docs/development.md) for architecture details, build commands, quality gates, and release automation.

## Documentation

- [Configuration & Behavior Reference](docs/configuration.md) — config fields, request formats, VS Code sync, catalogs, failover boundaries, and data directories
- [Development & Release Guide](docs/development.md) — local dev isolation, Rust + Electron architecture, tests, packaging, and CI/releases
- [Contributing Guide](CONTRIBUTING.md) — coding standards, PR checklist, and design principles
- [Security Policy](SECURITY.md) — reporting vulnerabilities and secret hygiene

## Contributing

Contributions, bug reports, and ideas are welcome! Check [CONTRIBUTING.md](CONTRIBUTING.md) to get started, and see [SECURITY.md](SECURITY.md) for reporting vulnerabilities.

## License

MIT — see [LICENSE](LICENSE).
