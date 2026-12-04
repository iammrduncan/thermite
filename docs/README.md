# Thermite Documentation (`v1`)

Thermite is an open-source autoresearch harness: agents propose changes, separate code they cannot touch measures, judges, and promotes them, and one central Control service steers every campaign across thin hardware runners.

**Status:** Active development on branch `v1` (`thermite@1.0.0-alpha.0`). The live API, MCP, and documentation portal is served directly by Control at `/docs` (or locally via `npm run dev:portal`).

## Core v1 Guides & Reference

| Document | What it covers |
| --- | --- |
| [v1 Quickstart](v1-quickstart.md) | One-command Linux install (`setup.sh`), onboarding, joining Linux/macOS Apple Silicon runners (`thermite join`), `thermite.yaml`, day-2 operations, backups, and source checkout workflows |
| [API, MCP & CLI Reference](reference/api-mcp-cli.md) | Auto-generated single-source reference for all `55` `CORE_ACTIONS`, `PolicyGrant` profile matrix, special non-MCP endpoints, and `18` ergonomic CLI commands (`npm run docs:generate`) |
| [Packages Overview](../packages/README.md) | Monorepo map, dependency boundaries, binaries, exports, and workspace commands (`packages/*`) |
| [Plugins Catalog](../plugins/README.md) | Optional networking, knowledge, compute, hardware device, and theme plugins (`plugins/*`) and `PluginApi` integration rules |
| [Contributing](../CONTRIBUTING.md) · [Conventions](../CONVENTIONS.md) · [Agent Instructions](../AGENTS.md) | Core v1 tenets, check commands, security rules, and review standards |

## v1 Architecture, Governance & Planning (`docs/plan/v1/`)

| Document | Purpose |
| --- | --- |
| [Direction & Foundations](plan/v1/README.md) | Cleanroom v1 architecture overview and Goal 0 synthesis |
| [Settled Decisions](plan/v1/decisions.md) | Owner-locked technical decisions (`Goal 0` + P2P runners) |
| [Roadmap](plan/v1/roadmap.md) | Waves 1–4 and Goals 1–14 |
| [Requirements (`REQ-NNN`)](plan/v1/requirements.md) | Living requirements ledger and dropped v0.x items |
| [Process & 12 Red Lines](plan/v1/process.md) | Four change tracks, six anti-slop gates, and hard red lines |
| [Design Plan](plan/v1/design-plan.md) | Core IA, six named plugin UI slots, and `@iammrduncan/magnesium` visual direction |
| [Phase Template](plan/v1/phases/_template.md) | Canonical single-file template for `Feature / Plugin` and `Phase / Architecture` work |
| [v1.0 Cutover Runbook](plan/v1/cutover-runbook.md) | Pre-cutover verification gates and owner-gated `v1 -> main` release steps |

## Legacy v0.x Archives

- Historical v0.1–v0.3 site sources and planning archives remain under `_site/`, `plan/` (outside `plan/v1/`), `writing-docs.md`, and `local-development.md` for historical reference only; all active `v1` work follows the guides and `docs/plan/v1/` documents above.
