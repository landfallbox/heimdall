# Contributing

Thanks for helping maintain Heimdall!

See [AGENTS.md](./AGENTS.md) for the shared project conventions used by both human contributors and AI coding agents, and [Development & Release Guide](docs/development.md) for full architecture and packaging details.

## Design & Engineering Principles

- **Reference mature products and open-source standards first.** Before designing new architecture, UI/UX, or developer workflows, check how established products (e.g., VS Code, Apple HIG / Google Material Design, Electron best practices, or well-maintained OSS repos) solve the same problem. Adapt proven patterns to Heimdall instead of inventing custom designs from scratch.

## Development Setup

Prerequisites: **Node.js `>= 22.18.0`** and the **Rust toolchain** pinned in `rust-toolchain.toml`.

```powershell
git clone https://github.com/landfallbox/heimdall.git
cd heimdall
npm ci
npm run gui
```

`npm run gui` launches an isolated development app backed by `<repo>/.dev-data/` (gitignored) with seeded demo data, so it never conflicts with an installed production build or your real VS Code settings. Pass `--fresh` to wipe and reset it, or `--seed` / `--no-seed` to control demo seed data.

## Architecture Rules

- Keep shared configuration schemas and domain contracts in `crates/heimdall-core` (Rust) and `src/shared/` (TypeScript); form-only conversion belongs in `gui/src/config-draft.ts`.
- Write desktop configuration through `gui/electron/config-store.ts` so revision checks and atomic replacement are preserved.
- Keep Router process ownership in the Electron main process. Desktop-started Router processes must remain attached to Electron and use stdio NDJSON control messages for graceful shutdown; do not add `detached` or `unref()`.
- Treat PID metadata and Router instance identity as abnormal-exit recovery data. Never terminate a recovered PID without matching the Router instance identity.
- Treat downstream response commitment as the failover boundary. Do not retry another vendor after headers or body bytes have reached the client.
- Register privileged renderer operations through the guarded IPC helper in `gui/electron/main.ts`.

## Pull Requests

- Keep changes focused and reviewable.
- Do not commit `config.json`, logs, build output, release artifacts, API keys, or local/private vendor endpoints.
- Add or update tests when behavior changes.
- Keep fast unit/contract tests in `test/*.test.ts` and `crates/*/`; put tests that launch Electron or exercise desktop lifecycle behavior in `test/electron-lifecycle.test.ts`.
- Run the relevant quality gates before opening a PR:

```powershell
npm run check
npm test
npm run test:electron
npm run gui:build
npm run cargo:fmt
npm run cargo:clippy
npm run cargo:test
```

- For tagged releases, verify the GitHub Release includes the Windows installer `.exe` and `latest.yml`, plus the macOS `.dmg`, `.zip`, `.zip.blockmap`, and `latest-mac.yml`.

## Configuration And Secrets

Copy `config.example.json` to `config.json` only if you need a standalone config file. Replace all placeholder tokens and keep it private.

If a key is committed, treat it as leaked: revoke it, rotate it, and remove it from history before publishing.
