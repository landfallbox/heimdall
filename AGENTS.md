# AGENTS.md

Shared instructions for AI coding agents and contributors working in this repository.

## Core Principle: Reference Mature Products First

Before designing new architecture, UI/UX, developer workflows, or cross-cutting conventions:

1. **Search and study mature references first.** Look at how established products and open-source projects already solve the same problem — for example VS Code (dev/prod isolation, settings, layout), Apple Human Interface Guidelines / Google Material Design (visual hierarchy and interaction), Electron official docs (packaging, IPC, lifecycle), and well-maintained open-source repos in the same domain.
2. **Adopt proven patterns and adapt them to Heimdall.** Avoid inventing bespoke mechanisms from scratch when a widely tested pattern already exists.
3. **Briefly cite the reference in proposals/specs.** When recommending a design change, note which reference pattern you followed and why any deviation is necessary for Heimdall.

The goal is to get architecture and UX right the first time instead of cycling through repeated rewrites.

## Repository Map

- `crates/`: Rust workspace (`heimdall-core`, `heimdall-router`, `heimdall-native`, `heimdall-installer`).
- `src/shared/`: Shared TypeScript normalization, URLs, usage, logging, pricing/model-info loaders, VS Code sync.
- `gui/electron/`: Electron main process, IPC contracts, router supervision, tray, inbox, updater, runtime profile.
- `gui/src/`: React + Vite renderer (including `mock-desktop-api.ts` for plain browser previews).
- `scripts/`: Dev launcher (`start-electron-dev.mjs`), build/release scripts, catalog refresh scripts.
- `test/`: Fast Node unit/contract tests (`npm test`) and Playwright Electron lifecycle test (`npm run test:electron`).

## Key Architecture & Safety Rules

See [CONTRIBUTING.md](./CONTRIBUTING.md) for the full list. The essentials:

- Persisted config normalization lives in `src/shared/config.ts`; form-only draft state lives in `gui/src/config-draft.ts`.
- Desktop config writes go through `gui/electron/config-store.ts` (revision checks + atomic replace).
- Router process ownership stays in the Electron main process (no `detached`/`unref()`, identity-checked PID recovery).
- Downstream response commitment is the failover boundary — never retry another vendor after headers/bytes reach the client.
- Register privileged renderer IPC handlers through the guarded helper in `gui/electron/main.ts`.
- **Single source of truth for dev/prod isolation:** `gui/electron/runtime-profile.ts`. Never scatter ad-hoc `process.env.HEIMDALL_DEV_MODE` checks or let unpackaged runs touch production `data-location.ini`, login startup, real auto-update, host VS Code settings, agent hooks, or global hotkeys.

## Development Workspace

- `npm run gui` launches the isolated dev build using `<repo>/.dev-data/` (`electron/` + `data/`, gitignored).
- Default lifecycle is persistent with first-run seed data; use `npm run gui -- --fresh` to reset, `--seed` to force-reseed, or `--no-seed` to skip seeding.

## Verification

Before finishing changes, run the checks relevant to what you touched:

- `npm run check`
- `npm test`
- `npm run gui:build` (when `gui/` changes)
- `npm run test:electron` (when Electron lifecycle/IPC/startup changes)
- `cargo test --workspace` / `cargo clippy --workspace --all-targets -- -D warnings` (when `crates/` changes)
