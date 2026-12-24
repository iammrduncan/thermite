# Contributing to Thermite

Thank you for helping. Fixes, documentation, plugins, bug reports, and ideas are all welcome. This file covers the essentials; [CONVENTIONS.md](CONVENTIONS.md) details the engineering invariants, and [docs/plan/v1/process.md](docs/plan/v1/process.md) describes the v1 workflow and 12 Red Lines.

## Terms

- Thermite is licensed under the [Apache License 2.0](LICENSE) (v0.1.0 was MIT). Section 5 of the license governs contributions.
- There is no contributor license agreement (CLA) to sign and no sign-off trailer required.
- Everyone participating in the project follows the [Code of Conduct](CODE_OF_CONDUCT.md) (Contributor Covenant 2.1).

## Before You Start

- **Security vulnerability?** Report it privately as described in [SECURITY.md](SECURITY.md) — never in a public issue, pull request, or commit message.
- **Bug report?** Open a [GitHub issue](https://github.com/iammrduncan/thermite/issues/new/choose) with your OS, Node.js version, reproduction steps, and logs.
- **Feature, plugin, or architecture change?** Discuss it in an issue or on [Discord](https://discord.gg/3Qs2uejUf9) first so it fits the [v1 roadmap](docs/plan/v1/roadmap.md) and [requirements](docs/plan/v1/requirements.md). Features and plugins follow the phase-doc workflow in [docs/plan/v1/process.md](docs/plan/v1/process.md) (copy [docs/plan/v1/phases/_template.md](docs/plan/v1/phases/_template.md)).
- **UI change?** Include a commit-pinned real-app patch mockup in `docs/plan/v1/mockups/<slug>/` authored via `npm run ui:mockup:patch` and previewed via `npm run ui:mockup` (`1440px` and `390px`, light and dark) before implementation, and keep primitives/tokens in `@iammrduncan/magnesium` (`packages/design-system`).

## Local Setup & Workflow

1. Fork the repository and create a branch for one focused change (active development is on `v1`).
2. Install dependencies and run the fast local check pipeline (requires **Node.js `>= 22.19`**, recommended `22.23.4`, plus `git`, and Docker or Podman for backing services; see [Develop from source](docs/how-to/develop-from-source.md)):

   ```sh
   npm ci
   npm run check -- --all
   ```

3. Make changes in small, reviewable commits with clear public-safe commit messages.
4. Keep documentation and registries in sync in the same pull request (see [docs/writing-docs.md](docs/writing-docs.md)):
   - Regenerate [docs/reference/api-mcp-cli.md](docs/reference/api-mcp-cli.md) with `npm run docs:generate` whenever `CORE_ACTIONS`, special endpoints, or ergonomic CLI commands change, and regenerate public registries with `npm run registries:generate` whenever templates, plugin manifests, or versions change.
   - Update affected package/plugin READMEs and canonical guides under [docs/index.md](docs/index.md) (such as [docs/tutorials/install.md](docs/tutorials/install.md) or [docs/how-to/develop-from-source.md](docs/how-to/develop-from-source.md)).
   - Credit every outside paper, system, library, bundled program, or asset in [CREDITS.md](CREDITS.md) with its license and public link in the same commit.
5. Run the checks below, then open a pull request explaining what changed, why, and which checks you ran.

## Checks

Run from the repository root before each commit:

| Command | What it checks |
| --- | --- |
| `npm run check` | Fast local pipeline: `typecheck`, `lint`, `check:public`, `check:design`, `check:boundaries`, `docs:generate --check`, `registries:generate --check`, `check:docs`, `test` (+ `build:ui` / `build:website` when affected files changed; pass `-- --all` to always build UI and website) |
| `npm run typecheck` | TypeScript types across root `tsconfig.json` and every `packages/*` and `plugins/*` workspace |
| `npm run lint` | Biome lint and formatting (`npm run format` applies fixes; enforces `noFloatingPromises`) |
| `node scripts/test.mjs <files...>` | Run targeted test files (`npm test` runs all `packages/*/tests` and `plugins/*/tests`) |
| `npm run check:public` | Ensures tracked/staged files contain no private hosts, IPs, or secret patterns (use `node scripts/checks/public.mjs --untracked` for new files) |
| `npm run check:design` | Enforces `@iammrduncan/magnesium` package boundaries, light/dark token parity, and Portal theme sync |
| `npm run check:boundaries` | Enforces Sans-I/O Core purity, package/plugin `package.json` deps, `REST_NON_ACTION_ALLOWLIST` parity, explicit plugin route/socket `auth`, and UI Magnesium rules |
| `npm run docs:generate -- --check` | Verifies `docs/reference/api-mcp-cli.md` is up to date |
| `npm run registries:generate -- --check` | Verifies `examples/registry.json`, `plugins/registry.json`, root `releases.json`, and `packages/website/public/_headers` are up to date |
| `npm run check:docs` | Verifies `docs/manifest.json`, relative Markdown links/anchors, package/plugin README coverage, Thermy↔Dockerfile parity, strict `thermite.yaml` examples, and screenshot budgets |
| `npm run build:website` | Stages canonical `docs/` + API/CLI docs into `packages/website`, builds Starlight into `out/`, and runs `scripts/check-website.mjs` |
| `bash -n setup.sh deploy/thermite && sh -n join.sh` | Verifies shell syntax on host install, lifecycle, and runner join scripts |

Visual UI changes must also be checked in a real browser at `1440px` and `390px` in both Light and Dark modes (zero console errors, zero failed requests, zero horizontal overflow), and documented screens should refresh affected captures via `npm run docs:screenshots -- --filter <target-id>`. CI (`.github/workflows/ci.yml`) additionally runs PostgreSQL 18 + NATS 2.15.1 integration checks and a full-history `gitleaks` scan.

## Core Rules Every Change Keeps

- **Agents propose; separate code judges.** Nothing an agent can write reaches measurements, verdicts, completion, or promotion.
- **Single Action Surface.** Operational capabilities belong in `CORE_ACTIONS` (`packages/core/src/api/actions.ts`) or `PluginApi.registerActions` so REST, MCP, CLI, `ThermiteClient`, and docs stay 1:1.
- **No default caps.** Runs have no hidden turn, trial, failure, time, or spending limit unless configured — only Sans-I/O safety circuit breakers.
- **Public repository hygiene.** Never commit private host/cluster names, internal IPs/MACs/domains, secret names/values, or private local paths in tracked files or commit messages. Use placeholder names such as `gpu-host-1` and `control.example.com` (RFC 5737 IPs only).

If you work with a coding agent, it reads [AGENTS.md](AGENTS.md) (imported by `CLAUDE.md`), which holds these same rules.
