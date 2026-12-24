# Thermite

**Agents propose changes; code they cannot touch measures, judges, and promotes them.**

Thermite is an open-source **autoresearch harness** for long-running engineering, optimization, and evidence-backed research on your own hardware. One central Control plane owns the ledger, scheduler, agent runtime, and judge; thin hardware runners execute isolated build/measure jobs over NATS JetStream; and a single typed action registry powers the Web UI, REST API, MCP server, and CLI with zero surface drift.

[![ci](https://github.com/iammrduncan/thermite/actions/workflows/ci.yml/badge.svg)](https://github.com/iammrduncan/thermite/actions/workflows/ci.yml)
[![License: Apache 2.0](https://img.shields.io/badge/license-Apache%202.0-blue.svg)](LICENSE)
![Node.js 22.19+](https://img.shields.io/badge/node-%E2%89%A522.19-339933)
[![Discord](https://img.shields.io/badge/Discord-join-5865F2?logo=discord&logoColor=white)](https://discord.gg/3Qs2uejUf9)

[v1 Quickstart](docs/v1-quickstart.md) · [API, MCP & CLI Reference](docs/reference/api-mcp-cli.md) · [v1 Roadmap](docs/plan/v1/roadmap.md) · [Decisions](docs/plan/v1/decisions.md) · [Credits](CREDITS.md) · [Security](SECURITY.md) · [Discord](https://discord.gg/3Qs2uejUf9)

---

## Install in one command

### Linux host (Control + local runner)

Installs the 3-service Compose stack (`control`, `nats`, PostgreSQL 18 `db` — zero host container socket mounts inside Compose), `systemd` boot and atomic update units, sealed `/etc/thermite/secret.key`, the `/usr/local/bin/thermite` CLI, and an auto-enrolled local `thermite-runner.service`:

```sh
curl -fsSL https://usethermite.com/setup.sh | sudo bash
```

Open `http://127.0.0.1:8800` and complete the 3-step onboarding (owner account, model provider with live connectivity test, and 1-click bundled `matmul-cpu` run).

Prefer handing installation to a coding agent? Point it at `https://usethermite.com/agent-setup.txt`.

### Join any Linux or macOS Apple Silicon machine

Mint a single-use join token from **Compute › Add machine**, the CLI (`thermite machine token --label gpu-box`), or MCP (`machines_token_create`), then run one command on the target machine:

```sh
# With the thermite CLI installed:
thermite join https://control.example.com --token thm_join_example

# Or bootstrap a fresh Linux / macOS Apple Silicon runner in one command:
curl -fsSL https://usethermite.com/join.sh | sh -s -- https://control.example.com --token thm_join_example
```

`join` runs a non-destructive preflight before burning the token, probes hardware (`device-cpu`, `device-cuda`, or native macOS `device-metal` / MLX), generates a local Ed25519 NATS NKey (`runner.nk`, `0600`) whose private seed never leaves the machine, connects via direct NATS TLS (`:4222`) or WebSocket fallback (`wss://<control>/nats`), and writes a `systemd` or `launchd` service definition with exact activation commands.

---

## 12-line campaign manifest (`thermite.yaml`)

Control snapshots judge scripts and hidden cases outside worker workspaces so agents never read or modify the evaluator. Default limits are host-proportional (no hidden turn, trial, or spend caps unless configured — only Sans-I/O safety circuit breakers).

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

Validate or start it from any surface:

```sh
thermite run thermite.yaml --dry-run
thermite run thermite.yaml
thermite pull <runId>
```

---

## Three campaign modes

| Mode | Goal | How the judge decides |
| --- | --- | --- |
| **Hill climb** (`hill_climb`) | Push one metric (latency, throughput, memory, accuracy) while guard metrics hold. | Automatic baseline A/A noise calibration, interleaved A/B + B/A timed blocks on the same device, statistical confidence intervals, and hidden held-out cases before promotion. |
| **Goal** (`goal`) | Satisfy an explicit list of build, test, correctness, and threshold checks. | Runs deterministic verifier commands and metric predicates outside worker zones; promotes when required gates pass. |
| **Research** (`research`) | Answer technical questions from archived, verifiable primary sources. | SSRF-safe source fetch/archiving, verbatim quote verification against archived snapshots, 3-round `(decision, certainty)` oscillation freeze breaker, and structured synthesis. |

On every confirmed promotion, the bundled `git-sync` plugin applies `git.onChampion` (`push`, `pr`, `tag`, or `none`) from Control's bare Git mirror, or lets you pull incremental Git bundles with `thermite pull <runId>`.

---

## Unified API, MCP & CLI parity

Every Core capability is declared once in [`packages/core/src/api/actions.ts`](packages/core/src/api/actions.ts) (`CORE_ACTIONS`, `89` actions):

- **REST (`/v1/*`) & Live Portal (`/docs`):** Auto-generated OpenAPI 3.1 (`/v1/openapi.json`), machine-readable catalog (`/v1/catalog.json`), and interactive Magnesium portal at `/docs`.
- **Policy-filtered MCP (`POST /mcp`):** `100%` of Core actions (`89 / 89`) are exposed as JSON-RPC 2.0 MCP tools, filtered live against the caller's `PolicyGrant`.
- **Composable delegation (`@thermite/core/policy`):** Built-in profiles (`viewer`, `operator`, `autonomous_delegate`, `owner`) allow full autonomous campaign delegation without hardcoded owner-only walls, while internal `run_worker` and `run_advisor` principals are structurally denied the Control Door regardless of grant.
- **Unified CLI (`packages/cli`):** Auto-registers all `89` Core actions alongside dynamic `/v1/catalog.json` plugin action discovery (`thermite plugin`) and `19` ergonomic workflows (`init`, `run`, `edit`, `status`, `pull`, `machine token`, `join`, `pair`, `detect-devices`, `plugin`, `leave`, `runner`, `up`, `down`, `logs`, `update`, `backup`, `restore`, `apply`) with pure `--json` output.

See the auto-generated [API, MCP & CLI Reference](docs/reference/api-mcp-cli.md) for every route, MCP tool, CLI command, schema field, and policy matrix.

---

## Thin Magnesium Web UI

Control serves the React 19 / Vite Web UI (`packages/ui`) at `/` and the interactive API & MCP Portal at `/docs`, built on the shared [`@iammrduncan/magnesium`](packages/design-system) design system (clean white & black OKLCH neutrals, restrained Thermite flame accents, tight `4px / 6px / 8px` geometry, light/dark modes, and `390px` mobile layouts). The UI talks exclusively through the browser-safe typed client (`@thermite/core/client`) and policy-scoped SSE (`/v1/runs/:runId/live`) with zero UI-only backdoors:

- **3-step resumable Onboarding** (Owner account -> Provider catalog + live test -> 1-click `matmul-cpu` or own repo)
- **Home / Needs you** (auto-clearing readiness strip + non-blocking approval cards)
- **Compute** (`machine › device` inventory + copy-only masked `thermite join` tokens)
- **Knowledge** (PostgreSQL 18 FTS + `pg_trgm` collections & search, excluding compaction transcripts by default)
- **Campaigns + Run** (sticky campaign creator with per-run `Model` & effort picker, dry-run, in-place `⋯ → Config` campaign editor with 4-tier mutability, Judge epochs & 2-click paused-run recovery, live mid-run model switching, Summary with collapsible mobile KPIs, viewport-locked `Live trace` with `Agent | Events` toggle — single-lane CLI stream + chronological Events view, bottom-docked steering composer wired to `HarnessSession.steer()` + opt-in `Keep as active rule`, and `Diff`-only Inspector deduplication — Attempts with immutable model/epoch provenance, Results)
- **Setup** (Providers with live `/models` refresh & per-provider default models, Git, PolicyGrant tokens, Plugins, System status & updates)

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
    KB[PG 18 FTS + pg_trgm Knowledge & git-sync]
  end
  Control <--> PG[(PostgreSQL 18 · pgvector-ready)]
  Control <--> NATS((NATS JetStream · EVENTS / JOBS / LIVE))
  NATS <--> Runner[Thin Runners — packages/runner<br/>CPU · CUDA · macOS Metal/MLX]
  Runner -- read-only Git Smart HTTP --> Control
```

| Package | Role |
| --- | --- |
| [`packages/core`](packages/core) | Pure Sans-I/O state machine & 7 reliability breakers (zero `node:*`/DB/NATS/clock imports), NATS JetStream subject & NKey principal contract, 89-action `core/api` registry, browser-safe `ThermiteClient`, `PolicyGrant` evaluator, pure campaign YAML/diff/patch primitives (`@thermite/core/campaign`), pure KB query/chunker/RRF, Git remote parser, and `PluginHost`. |
| [`packages/control`](packages/control) | Production `thermite-control` daemon: single-writer `EVENTS` -> PostgreSQL 18 (`postgres.js` + `plugin_<name>` schemas), NATS provisioning & WSS `/nats` proxy, read-only Git Smart HTTP mirror, AES-256-GCM sealed secrets, 3-tier control walls (`wall-tools` with virtual bash, `wall-os`, `wall-microsandbox`), campaign modes + statistical judge, PG 18 FTS KB, and bundled `git-sync`. |
| [`packages/runner`](packages/runner) | Hardware-only `thermite-runner` daemon (zero Postgres, zero UI, zero model keys): `thermite join`, Ed25519 NKey auth, `device-cpu` / `device-cuda` / `device-metal`, hardened `wall-container` + fail-closed `selfTest()`, `-pgid` process-group timeout kills, and `systemd` / `launchd` units. |
| [`packages/harness-libfx`](packages/harness-libfx) | Built-in agent execution loop on `libfx` (`createFxEngine`) behind `HarnessPlugin`: fenced PostgreSQL checkpoints, LAN HTTP loopback routing, Anthropic Messages caching translator, SSE usage telemetry, stall/retry guards, and 60 KiB UTF-8 tool caps. |
| [`packages/cli`](packages/cli) | Auto-generated CLI over `CORE_ACTIONS` plus ergonomic campaign, runner enrollment, and Compose lifecycle commands (`--json` everywhere). |
| [`packages/ui`](packages/ui) | Thin React 19 Web UI (`/`) and API & MCP Portal (`/docs`) plus frozen same-origin plugin UI bridge (`window.__THERMITE_PLUGIN_RUNTIME__`). |
| [`packages/website`](packages/website) | Public site, searchable documentation and generated action reference. Run `npm run build:website` for the Cloudflare Pages artifact in `out/`. |
| [`packages/design-system`](packages/design-system) | Shared `@iammrduncan/magnesium` primitives, operator parts (`SecretValue`, `SettingsShell`, `NeedCard`, `ThreadViewport`, `SteeringComposer`), chat trace parts (`TraceSteps`, `Markdown`, `MessageScroller`), dual presets (`thermite.css`, `fxbot.css`), and lazy MIT provider logos (`./provider-logos`). |

---

## Local source checkout development

Requires **Node.js `>= 22.19`** (recommended `22.22+`) and Docker or Podman for backing services:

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

# Run the fast local check pipeline (typecheck, Biome lint, public, design-system, boundaries, docs freshness, tests)
npm run check -- --all
```

See the full [v1 Quickstart](docs/v1-quickstart.md) for deployment, multi-machine joins, day-2 operations, backups, and source workflows.

---

## Community, security & credits

- **Quickstart & Reference:** [v1 Quickstart](docs/v1-quickstart.md) · [API, MCP & CLI Reference](docs/reference/api-mcp-cli.md)
- **Community:** [Hackers in the Loop Discord](https://discord.gg/3Qs2uejUf9) · [GitHub Issues](https://github.com/iammrduncan/thermite/issues)
- **Contributing:** [CONTRIBUTING.md](CONTRIBUTING.md) · [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)
- **Security:** Report vulnerabilities privately via [SECURITY.md](SECURITY.md) — never in public issues or pull requests.
- **Credits:** [CREDITS.md](CREDITS.md) lists the papers, systems, runtimes, sandboxes, libraries, and provider logos Thermite draws on or ships.
- **License:** [Apache License 2.0](LICENSE) (v0.1.0 was MIT).
