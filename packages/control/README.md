# `@thermite/control`

Central Thermite control service (`thermite-control`) owning the PostgreSQL 18 Record, unified REST/MCP Door, campaign scheduler and statistical judge, read-only bare-Git HTTP mirror, NATS JetStream provisioning and WebSocket proxy, control walls, knowledge store, and bundled `git-sync` and `nats` plugins.

## Role & boundaries

**Belongs here**

- **Record (`src/record/`):** Single-writer persistence backed by PostgreSQL 18 (`postgres` client). Applies idempotent DDL (`MIGRATIONS`, `23` tables in `CONTROL_TABLES`), replays `thermite_events` into `@thermite/core/machine`, atomically commits events and `thermite_projections` via `persistPg()`, forwards non-PG effects to NATS, and gives plugins schema-isolated SQL handles (`createPluginSql()` -> `plugin_<name>` via `SET LOCAL search_path`).
- **Door (`src/door/`, `src/auth/`):** `createControlDoor()` registers handlers for all `35` `CORE_ACTIONS` and logs executions to `thermite_audit`. `createRestHandler()` serves `/v1/*`, `/v1/openapi.json`, `/v1/catalog.json`, `/v1/runs/:runId/live` SSE, `/v1/providers/*` (with SSRF/metadata address blocking), `/v1/plugins/*`, the Web UI (`/`), and the API Portal (`/docs`). `POST /mcp` runs policy-filtered JSON-RPC 2.0 MCP (`handleMcpRpc`). Auth supports `scrypt` owner login cookies (`thermite_session`), hashed `PolicyGrant` bearer tokens (`thm_tok_*`), and single-use join tokens (`thm_join_*`).
- **Scheduler & Judge (`src/engine/`, `src/campaigns/`):** `createCampaignEngine()` orchestrates `hill_climb` (interleaved `AB`/`BA` blocks, held-out cases, `thermite-stat-judge` A/A-calibrated statistical verdicts), `goal` (deterministic verifier commands, metric thresholds, optional reviewer), and `research` (SSRF-safe seed archiving, verbatim quote verification, report synthesis). `parseCampaignYaml()` validates manifests, `createJudgeSnapshot()` writes read-only (`0444`/`0555`) snapshots outside worker worktrees, and boot seeds the bundled `matmul-cpu` bare sample repository.
- **Git mirror & Smart HTTP (`src/git-http.ts`, `src/walls/worktree.ts`, `src/plugins/git-sync/`):** Maintains bare Git mirrors under `<dataDir>/repos/`, creates per-trial detached worktrees with `editablePaths` and symlink-escape checks, serves read-only `git-upload-pack` on `/git/<repoId>.git/*` gated by `JobTokenStore` (`thm_git_*`, rejecting `git-receive-pack` with `403`), and runs the bundled `git-sync` plugin (`push`, `tag`, GitHub/GitLab/Gitea `pr`, and incremental `git-sync.pull_bundle`).
- **Bus, WS proxy & bundled `nats` plugin (`src/bus/`, `src/ws-proxy.ts`, [`src/plugins/nats/`](src/plugins/nats/README.md)):** `createNatsControlBus()` provisions `EVENTS`, `JOBS`, and `LIVE` JetStream streams (`info()`-first so restarts preserve tuned limits) plus per-runner `JOBS` consumers (`runner-<machineId>`), renders `users.conf` atomically (`renderNatsUsersConfig`), reloads NATS, bridges runner WebSocket upgrades on `/nats` via `attachNatsWsProxy()`, and exposes optional `natsAdmin` handles consumed by the disableable bundled [`nats`](src/plugins/nats/README.md) plugin (`nats.*` telemetry, `$SYS`/HTTP `:8222` fallback, guarded stream retention overrides in `plugin_nats`, and dynamic **Setup › NATS Bus** UI).
- **Secrets, providers, KB & control walls:** AES-256-GCM sealed `thermite_secrets` (`src/secrets.ts`), provider catalog and encrypted credentials (`src/providers/`), PostgreSQL 18 FTS (`tsv_en`, `tsv_code`) + `pg_trgm` knowledge search (`src/kb/`), and 3-tier control walls (`wall-tools` with virtual bash and SSRF-safe fetch, `wall-os` with `bwrap`/Seatbelt and egress allowlist proxy, `wall-microsandbox` for `libkrun` microVMs) verified by `selfTest()` on startup.

**Stays out**

- Hardware benchmark execution and GPU/CPU device allocation (`@thermite/runner`), browser UI source (`@thermite/ui`), and pure Sans-I/O contracts (`@thermite/core`). Internal callers (`x-thermite-internal-role: run_worker | run_advisor`) are rejected at REST, MCP, and plugin WebSocket entrypoints.

## Exports & layout

`package.json` exports `.` -> [`src/index.ts`](src/index.ts) and provides the `thermite-control` binary at [`src/bin.ts`](src/bin.ts).

| Path | Responsibility |
| --- | --- |
| [`src/bin.ts`](src/bin.ts) | CLI entrypoint (`thermite-control`, `--init-nats-config`, `SIGINT`/`SIGTERM` shutdown) |
| [`src/runtime.ts`](src/runtime.ts) | Full daemon boot (`bootControlRuntime`), NATS auth bootstrap (`initNatsAuthConfig`), run coordinator loops |
| [`src/server.ts`](src/server.ts) | HTTP server composition (`createControlServer`), Git HTTP, REST/MCP, `/nats` proxy, plugin WebSockets |
| [`src/record/`](src/record/index.ts) | PostgreSQL 18 client (`pg.ts`), schema `MIGRATIONS` (`migrations.ts`), single-writer `createControlRecord` (`writer.ts`) |
| [`src/door/`](src/door/index.ts) | Core action handlers (`handlers.ts`), HTTP router (`rest.ts`), JSON-RPC 2.0 MCP (`mcp.ts`), OpenAPI/portal (`portal.ts`) |
| [`src/engine/`](src/engine/index.ts) | Campaign execution (`scheduler.ts`), statistical judge (`judge.ts`, `stats.ts`), research archiving/citations (`research.ts`) |
| [`src/campaigns/`](src/campaigns/index.ts) | `thermite.yaml` parser, host-proportional limits, `createJudgeSnapshot` (`yaml.ts`), `matmul-cpu` sample (`matmul-sample.ts`) |
| [`src/bus/`](src/bus/index.ts) | NATS JetStream client (`control-bus.ts`) and `users.conf` renderer (`nats-config.ts`) |
| [`src/git-http.ts`](src/git-http.ts), [`src/ws-proxy.ts`](src/ws-proxy.ts) | Read-only Git Smart HTTP handler + `JobTokenStore`; WebSocket proxy to upstream NATS WS |
| [`src/auth/`](src/auth/index.ts), [`src/secrets.ts`](src/secrets.ts), [`src/providers/`](src/providers/index.ts) | Owner sessions, `PolicyGrant` / join tokens, AES-256-GCM secrets store, provider catalog/OAuth/store |
| [`src/kb/`](src/kb/index.ts) | Knowledge collections, content-addressed blobs, chunk indexing (`store.ts`), FTS + `pg_trgm` search (`search.ts`) |
| [`src/walls/`](src/walls/index.ts) | `wall-tools` (with `virtual-bash.ts` & `ssrf.ts`), `wall-os`, `wall-microsandbox`, path jail (`jail.ts`), Git `worktree.ts` |
| [`src/plugins/git-sync/`](src/plugins/git-sync/index.ts) | Bundled `git-sync` plugin (GitHub, GitLab, Gitea PR/MR sync, branch push/tag, incremental bundles) |
| [`src/plugins/nats/`](src/plugins/nats/README.md) | Bundled `nats` plugin (on-demand NATS/JetStream telemetry, `$SYS`/HTTP fallback, restart-persistent stream retention overrides in `plugin_nats`, dynamic **Setup › NATS Bus** UI) |

## Running / configuration

```sh
# Initialize NATS NKeys and users.conf before starting nats-server
node --experimental-strip-types packages/control/src/bin.ts --init-nats-config

# Start the control daemon (from repo root)
THERMITE_DATABASE_URL=postgres://thermite:thermite-dev@127.0.0.1:5432/thermite \
  THERMITE_NATS_URL=nats://127.0.0.1:4222 \
  npm run control
```

| Environment variable | Default | Purpose |
| --- | --- | --- |
| `THERMITE_DATABASE_URL` | *(required)* | PostgreSQL 18 connection string (unless `opts.sql` is passed programmatically) |
| `THERMITE_HOST` | `127.0.0.1` | HTTP/WebSocket bind host |
| `THERMITE_PORT` | `8800` | HTTP/WebSocket listen port |
| `THERMITE_DATA_DIR` | `/var/lib/thermite/data` or `.thermite-data` | Root directory for `repos/`, `bundles/`, `worktrees/`, `scratch/`, `snapshots/`, `nats/` |
| `THERMITE_SECRET_KEY_PATH` | `<dataDir>/secret.key` | 32-byte or 64-hex AES-256-GCM key file (auto-generated `0600` if missing) |
| `THERMITE_NATS_URL` | `nats://127.0.0.1:4222` | NATS JetStream server URL |
| `THERMITE_NATS_HTTP_URL` | *(unset)* | Optional NATS HTTP monitoring URL (e.g. `http://127.0.0.1:8222`) used by the bundled `nats` plugin when `$SYS` is unavailable |
| `THERMITE_NATS_WS_URL` | *(unset)* | Upstream NATS WebSocket URL proxied at `/nats` |
| `THERMITE_NATS_CONFIG_PATH` | `<dataDir>/nats/users.conf` | Generated NATS auth config path reloaded on runner changes |
| `THERMITE_NATS_OMIT_JETSTREAM` | *(unset)* | Set to `1` to omit the `jetstream {}` block from generated `users.conf` |
| `THERMITE_BUS_CA_PATH` | *(unset)* | PEM CA certificate path for NATS TLS and runner enrollment responses |
| `THERMITE_PUBLIC_URL` | *(unset)* | External `http://` or `https://` URL (e.g. `https://control.example`) for `wsFallbackUrl` and runner Git fetches |
| `THERMITE_WALL` | `wall-tools` | Control-side wall: `wall-tools`, `wall-os`, or `wall-microsandbox` |
| `THERMITE_NO_AUTH_LOOPBACK` | *(unset)* | Set to `1` to authorize loopback requests as `owner:loopback` during local development |

## Testing & checks

Run from the repository root (Node.js `>= 22.19`; tests run against in-process `@electric-sql/pglite` without an external Postgres server):

```sh
npm run typecheck
npm --workspace=@thermite/control run typecheck
node scripts/test.mjs packages/control/tests/*.test.ts
```
