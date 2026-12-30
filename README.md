# Thermite

**Agents propose changes; code they cannot touch measures, judges, and promotes them.**

Thermite is an open-source **autoresearch harness** for long-running engineering, optimization, and evidence-backed research on your own hardware. One central Control plane owns the ledger, scheduler, agent runtime, and judge; thin hardware runners execute isolated build/measure jobs over NATS JetStream; and a single typed action registry powers the Web UI, REST API, MCP server, and CLI with zero surface drift.

[![ci](https://github.com/iammrduncan/thermite/actions/workflows/ci.yml/badge.svg)](https://github.com/iammrduncan/thermite/actions/workflows/ci.yml)
[![License: Apache 2.0](https://img.shields.io/badge/license-Apache%202.0-blue.svg)](LICENSE)
![Node.js 22.19+](https://img.shields.io/badge/node-%E2%89%A522.19-339933)
[![Discord](https://img.shields.io/badge/Discord-join-5865F2?logo=discord&logoColor=white)](https://discord.gg/3Qs2uejUf9)

[Documentation](docs/index.md) · [Install](docs/tutorials/install.md) · [First Campaign](docs/tutorials/first-campaign.md) · [API, MCP & CLI Reference](docs/reference/api-mcp-cli.md) · [Security](docs/explanation/security-and-isolation.md) · [Open-Core & Plugins](docs/explanation/open-core-and-plugins.md) · [Credits](CREDITS.md) · [Discord](https://discord.gg/3Qs2uejUf9)

<picture>
  <source media="(max-width: 640px) and (prefers-color-scheme: dark)" srcset="docs/assets/screenshots/home-morning-desk-dark-mobile.webp" />
  <source media="(max-width: 640px)" srcset="docs/assets/screenshots/home-morning-desk-light-mobile.webp" />
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/home-morning-desk-dark.webp" />
  <img src="docs/assets/screenshots/home-morning-desk-light.webp" alt="Thermite Morning Desk Home with Blue Flame Thermy composer, active runs, and Inbox overview" />
</picture>

---

## Install in one command

### Linux host (Control + local runner)

Installs the 3-service Compose stack (`control`, `nats`, PostgreSQL 18 `db` — zero host container socket mounts inside Compose), `systemd` boot and atomic update units, sealed `/etc/thermite/secret.key`, the `/usr/local/bin/thermite` CLI, and an auto-enrolled local `thermite-runner.service`:

```sh
curl -fsSL https://usethermite.com/setup.sh | sudo bash
```

Open `http://127.0.0.1:8800` and complete the 3-step onboarding: create the owner account, connect and test a model provider, and click **Launch matmul-cpu sample** (or point Thermite at your own repository). See the [Install tutorial](docs/tutorials/install.md) and [First campaign tutorial](docs/tutorials/first-campaign.md) for the step-by-step walkthrough.

Prefer handing installation to a coding agent? Point it at `https://usethermite.com/agent-setup.txt`.

### Join any Linux or macOS Apple Silicon machine

Mint a single-use join token from **Compute › Add machine**, the CLI (`thermite machine token --label gpu-box`), or MCP (`machines_token_create`), then run one command on the target machine:

```sh
# With the thermite CLI installed:
thermite join https://control.example.com --token thm_join_example

# Or bootstrap a fresh Linux / macOS Apple Silicon runner in one command:
curl -fsSL https://usethermite.com/join.sh | sh -s -- https://control.example.com --token thm_join_example
```

`join` runs a non-destructive preflight before consuming the token, probes hardware (`device-cpu`, `device-cuda` with CDI passthrough, or native macOS `device-metal` / MLX), generates a local Ed25519 NATS NKey (`runner.nk`, `0600`) whose private seed never leaves the machine, connects via direct NATS TLS (`:4222`), WebSocket fallback (`wss://<control>/nats`), or optional P2P WebRTC / Tailscale / WireGuard plugins, and writes a `systemd` or `launchd` service definition. See [Add a runner](docs/how-to/add-a-runner.md).

---

## Campaign manifest (`thermite.yaml`)

Control snapshots judge scripts and hidden cases read-only outside worker workspaces so agents never read or modify the evaluator. Default limits are host-proportional — Thermite adds no hidden default turn, trial, time, or spend caps, relying on explicit user budgets and Sans-I/O safety circuit breakers.

```yaml
name: matmul-cpu
mode: hill_climb
device: cpu
run: node bench.mjs --size {size} --out {out}/res.json
check: node check.mjs {out}/res.json
cases:
  small: { size: 32 }
  large: { size: 64 }
  held: { size: 48, hidden: true }
score: { metric: time_ms, direction: min }
git: { onChampion: push, branch: thermite/matmul-cpu }
live: false
```

Validate, dry-run, start, or pull commits from any surface:

```sh
thermite run thermite.yaml --dry-run
thermite run thermite.yaml
thermite pull <runId>
```

---

## Three campaign modes

| Mode | Goal | How the judge decides |
| --- | --- | --- |
| **Hill climb** (`hill_climb`) | Push a target metric (latency, throughput, memory, accuracy) while guard metrics hold. | Automatic baseline A/A noise calibration, interleaved A/B + B/A timed blocks on the same device, statistical confidence intervals, and hidden held-out cases before promotion. |
| **Goal** (`goal`) | Satisfy an explicit list of build, test, correctness, and threshold checks. | Runs deterministic verifier commands and metric predicates outside worker zones; promotes when required gates pass. |
| **Research** (`research`) | Answer technical questions from archived, verifiable primary sources. | SSRF-safe source fetch and archiving, verbatim quote verification against archived snapshots, oscillation freeze breaker, and structured synthesis. |

On confirmed promotions, the bundled `git-sync` plugin applies `git.onChampion` (`push`, `pr`, `tag`, or `none`) from Control's bare Git mirror, or lets you pull commits via `thermite pull <runId>`. See [Create a campaign](docs/how-to/create-a-campaign.md) and [Campaign modes](docs/explanation/campaign-modes.md).

---

## Unified API, MCP & CLI parity

Every Core capability is declared once in [`packages/core/src/api/actions.ts`](packages/core/src/api/actions.ts) (`CORE_ACTIONS`):

- **REST (`/v1/*`) & Embedded Portal (`/docs`):** Auto-generated OpenAPI 3.1 (`/v1/openapi.json`), machine-readable action catalog (`/v1/catalog.json`), and interactive Magnesium portal served at `/docs` with offline repository guides.
- **Policy-filtered MCP (`POST /mcp`):** Every Core action is exposed as a JSON-RPC 2.0 MCP tool, filtered live against the caller's `PolicyGrant`.
- **Composable delegation (`@thermite/core/policy`):** Built-in profiles (`viewer`, `operator`, `autonomous_delegate`, `owner`) allow autonomous campaign delegation without hardcoded owner-only walls, while internal `run_worker` and `run_advisor` principals are structurally denied the Control Door (`403 FORBIDDEN`) regardless of grant. Credential-handling routes remain restricted to interactive owner browser sessions.
- **Unified CLI (`packages/cli`):** Auto-registers all Core actions alongside dynamic `/v1/catalog.json` plugin action discovery (`thermite plugin`), ergonomic campaign/runner/telemetry workflows, and host lifecycle commands (`deploy/thermite`) with pure `--json` output everywhere.

See the auto-generated [API, MCP & CLI Reference](docs/reference/api-mcp-cli.md) for the live count and full specification of every Core action, special endpoint, policy profile, and CLI workflow.

---

## Web UI, Thermy & Bundled Control Plugins

Control serves the thin React 19 / Vite Web UI (`packages/ui`) at `/` and the interactive API & MCP Portal at `/docs`, built on [`@iammrduncan/magnesium`](packages/design-system/README.md). Magnesium ships Light and Dark modes, three composable surface materialities (**Cozy** default, **Glass**, and **Crisp**), and optional CSS-only theme packs. All UI operations talk through the browser-safe `@thermite/core/client` client and policy-scoped SSE (`/v1/runs/:runId/live`, `/v1/logs/live`):

- **Campaign Setup v3 (`#/campaigns/new`):** Two-step workflow opening with a 3-path picker (**Thermy Guided Setup** with live side-by-side Draft + Dry-Run studio, read-only repo inspection, and parent-run lineage handoff; **Template + Thermy Setup**; or **Template / Full Manual Setup**, routing incomplete drafts back to Thermy when enabled and keeping `runtime.bootstrap: false` + optional Teacher bootstrap on `--no-thermy`). See [Create a campaign](docs/how-to/create-a-campaign.md).
- **Thermy + Pages (bundled `thermy` plugin):** In-process `@iammrduncan/fxbot-sdk` AI research copilot (disableable via `--no-thermy`) providing the Morning Desk Home, Gmail-style Inbox, `#/plugins/thermy` workbench, `⌘J` / `Ctrl+J` per-campaign corner overlay, `$skill` playbooks, manifest-backed offline v1 docs search, **Thermy Pages** (versioned Markdown and sandboxed HTML artifacts), and `ask` / `auto` / `yolo` permission controls under `callerGrant ∩ thermyGrant`. See [Use Thermy and Pages](docs/how-to/use-thermy-and-pages.md).
- **Run Workspace (`#/runs/:runId`):** Mode-native `Summary`, viewport-locked `Live trace` (`Agent | Events` toggle with bottom steering composer and opt-in standing rules), `Attempts`, `Results`, `Journal`, and in-place `⋯ → Config` 4-tier campaign editing with Judge epochs.
- **Compute, Knowledge & Explorer:** Machine & device inventory (`machine › device`) with wall proofs and runtime cache controls, PostgreSQL 18 FTS + `pg_trgm` Knowledge collections, and the unified `#/explorer` workbench for scrubbed logs, agent traces, and LLM requests.
- **Bundled Control plugins (`packages/control/src/plugins/`):** Control ships default-on bundled plugins on `PluginApi` for **`thermy`** (copilot + Inbox + Pages), **`web`** (privacy-strict web search, SSRF-safe Markdown fetch, and Teacher research loop), **`dashboards`** (protected telemetry starters with lazy Chart.js charts and Explorer drill-down), **`notebooks`** (remote Jupyter kernels over NATS with embedded Notebook 7 UI and VS Code remote kernel support), **`nats`** (on-demand JetStream observability and stream tuning), and **`git-sync`** (champion sync and pull bundles).

<picture>
  <source media="(max-width: 640px) and (prefers-color-scheme: dark)" srcset="docs/assets/screenshots/run-summary-hillclimb-dark-mobile.webp" />
  <source media="(max-width: 640px)" srcset="docs/assets/screenshots/run-summary-hillclimb-light-mobile.webp" />
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/run-summary-hillclimb-dark.webp" />
  <img src="docs/assets/screenshots/run-summary-hillclimb-light.webp" alt="Thermite Hill-Climb Run Summary showing baseline time_ms progression, promoted champion delta, and live trace inspector" />
</picture>

---

## Open-Core & Plugin Ecosystem

Thermite follows an **Apache-2.0 Open-Core** model with strict plugin boundaries — unused or disabled plugins consume zero processes, zero timers, zero DB tables, and zero UI bundle bytes.

- **Community (Apache-2.0, included in this repository):** Complete single-owner Control plane, unlimited runners and hardware devices, all campaign modes, statistical judge, Thermy + Pages, bundled `web` / `notebooks` / `nats` / `git-sync` plugins, read-only Core `dashboards`, Explorer log inspection & exports (up to `1,000` rows), and the open-source plugin catalog under [`plugins/`](plugins/README.md) (networking, semantic/PDF knowledge, SSH/RunPod compute, ROCm/Vulkan devices, ML model staging, Skills/MCP, and CSS themes).
- **Pro & Enterprise (commercial plugins):** Multi-user workspace accounts (`auth-users`), editable custom dashboards (`dashboards-pro`), 50k-row Explorer exports with LLM payloads & SFT/DPO dataset distillation (`distill-sft`), SIEM audit streaming & org permission ceilings (`audit-siem`), SSO/SCIM (`auth-sso`), and Kubernetes runner autoscaling (`compute-k8s`).

See [Open-Core and plugins](docs/explanation/open-core-and-plugins.md) and [`plugins/README.md`](plugins/README.md) for the full catalog and extension contract.

---

## Architecture (`packages/*`)

```mermaid
flowchart TB
  User[Operators, CLI & MCP Agents] --> Control
  subgraph Control[Control Plane — packages/control]
    UI[Magnesium Web UI / & Portal /docs]
    Door[Unified Door: REST + MCP + PolicyGrant]
    Core[Sans-I/O Reducers & Breakers — packages/core]
    Harness[Agent Runtime — packages/harness-libfx + Walls]
    Plugins[Bundled Plugins: thermy · web · dashboards · notebooks · nats · git-sync]
  end
  Control <--> PG[(PostgreSQL 18 · pgvector-ready)]
  Control <--> NATS((NATS JetStream · EVENTS / JOBS / LIVE))
  NATS <--> Runner[Thin Runners — packages/runner<br/>CPU · CUDA · macOS Metal/MLX]
  Runner -- read-only Git Smart HTTP --> Control
```

| Package | Role |
| --- | --- |
| [`packages/core`](packages/core/README.md) | Pure Sans-I/O state machine & circuit breakers, NATS JetStream & NKey contracts, `CORE_ACTIONS` registry, `PolicyGrant` evaluator, browser-safe `ThermiteClient`, campaign YAML/diff/patch, KB/telemetry/provider/registry/SSRF primitives, and `PluginHost`. |
| [`packages/control`](packages/control/README.md) | Central `thermite-control` daemon: single-writer PostgreSQL 18 Record, REST/MCP/SSE Door, WSS `/nats` proxy, read-only Git Smart HTTP mirror, sealed secrets, control walls, campaign scheduler & statistical judge, telemetry/Explorer store, offline bundled registries, and bundled Control plugins. |
| [`packages/runner`](packages/runner/README.md) | Hardware-only `thermite-runner` daemon (zero Postgres, zero UI, zero model keys): enrollment, Ed25519 NKey auth, device probes & CDI passthrough, two-phase `prepare_runtime` + offline container/host walls with honest `selfTest()`, named `:ro` artifact mounts, notebook kernel supervisor, and `-pgid` kills. |
| [`packages/harness-libfx`](packages/harness-libfx/README.md) | Built-in `HarnessPlugin` wrapping `libfx@0.0.18`: fenced PostgreSQL checkpoints, isolated in-memory advisor sessions, reasoning `effort` routing, LAN HTTP routing, Anthropic prompt caching, SSE usage/LLM capture, stall/retry/budget guards, and 60 KiB UTF-8 tool caps. |
| [`packages/cli`](packages/cli/README.md) | Auto-generated CLI over `CORE_ACTIONS`, dynamic `/v1/catalog.json` plugin dispatch (`thermite plugin`), and ergonomic campaign, telemetry, runner, and Compose workflows (`--json` everywhere). |
| [`packages/ui`](packages/ui/README.md) | Thin React 19 / Vite Web UI (`/`) and manifest-driven API & MCP Portal (`/docs`) plus frozen same-origin plugin runtime bridge (`window.__THERMITE_PLUGIN_RUNTIME__`). |
| [`packages/design-system`](packages/design-system/README.md) | Shared `@iammrduncan/magnesium` primitives, operator parts, pure-SVG avatars, lazy charts, provider logos, chat/editor entries, and `Cozy` / `Glass` / `Crisp` surface styles. |
| [`packages/website`](packages/website/README.md) | Public site ([usethermite.com](https://usethermite.com)) built with Astro Starlight from canonical `docs/` + `docs/manifest.json`, live `CORE_ACTIONS`, and root registries into `out/`. |

See [`packages/README.md`](packages/README.md) for dependency boundaries, subpaths, and workspace commands.

---

## Local source checkout development

Requires **Node.js `>= 22.19`** (recommended `22.23.4`, see `.node-version`) and Docker or Podman for backing services:

```sh
npm ci
npm run build:ui

# Option A: zero-container live playground (in-process PGlite + JetStream + seeded demo data)
npm run dev:portal

# Option B: real PostgreSQL 18 + NATS JetStream backing services
docker compose -f deploy/compose.dev.yaml up -d
THERMITE_DATABASE_URL=postgres://thermite:thermite-dev@127.0.0.1:5432/thermite \
  THERMITE_NATS_URL=nats://127.0.0.1:4222 \
  THERMITE_NO_AUTH_LOOPBACK=1 \
  npm run control

# Run the full local verification pipeline
npm run check -- --all
```

See [Develop from source](docs/how-to/develop-from-source.md) for source workflows, Notebook UI builds, website previews, and commit-pinned UI mockups.

---

## Community, security & credits

- **Documentation:** [Docs Hub](docs/index.md) · [API, MCP & CLI Reference](docs/reference/api-mcp-cli.md) · [v1 Roadmap](docs/plan/v1/roadmap.md) · [Architecture Decisions](docs/plan/v1/decisions.md)
- **Community:** [Hackers in the Loop Discord](https://discord.gg/3Qs2uejUf9) · [GitHub Issues](https://github.com/iammrduncan/thermite/issues)
- **Contributing:** [CONTRIBUTING.md](CONTRIBUTING.md) · [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)
- **Security:** Read [Security and isolation](docs/explanation/security-and-isolation.md) and report vulnerabilities privately via [SECURITY.md](SECURITY.md) — never in public issues or pull requests.
- **Credits:** [CREDITS.md](CREDITS.md) lists the papers, systems, runtimes, sandboxes, libraries, and provider logos Thermite draws on or ships.
- **License:** [Apache License 2.0](LICENSE) (v0.1.0 was MIT).
