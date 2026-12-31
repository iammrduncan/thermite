# `@thermite/control`

Central Thermite control service (`thermite-control`) owning the single-writer PostgreSQL 18 Record, unified REST/MCP/SSE Door, campaign scheduler and statistical judge, read-only bare-Git HTTP mirror, NATS JetStream provisioning and WebSocket proxy, control walls, telemetry/Explorer store, offline bundled registries, and bundled Control plugins (`dashboards`, `git-sync`, `nats`, `notebooks`, `thermy`, `web`).

## Role & boundaries

**Belongs here**

- **Single-writer Record (`src/record/`):** Persists state to PostgreSQL 18 via `postgres` (and `@electric-sql/pglite` in tests and `dev:portal`). Applies idempotent additive DDL (`MIGRATIONS` covering `CONTROL_TABLES`: event/projection ledger, owner auth & grants, machines, sealed secrets, audit log, campaigns, settings, plugins, harness journal/checkpoints, providers, KB collections/blobs/items/versions/chunks/links/grants, Git credentials, telemetry log streams/chunks/LLM requests/Explorer views/metrics, and attempt artifacts). Replays `thermite_events` into `@thermite/core/machine`, commits events and `thermite_projections` atomically via `persistPg()`, dispatches non-PG effects via compiler-exhaustive `effect-router.ts`, and confines plugins to `plugin_<name>` schemas (`createPluginSql()` with `SET LOCAL search_path`).
- **Unified Door & Auth (`src/door/`, `src/auth/`):** `createControlDoor()` binds handlers for every Core action in `CORE_ACTIONS` (see the auto-generated [API, MCP & CLI Reference](../../docs/reference/api-mcp-cli.md)) and records executions synchronously to `thermite_audit`. `createRestHandler()` negotiates `br`/`gzip` compression (`Vary: Accept-Encoding`), memoizes `/v1/openapi.json` and `/v1/catalog.json` with `ETag`/`304`, serves content-hashed `immutable` plugin UI bundles, injects zero-FOUC theme/surface/avatar boot metadata into the Web UI (`/`), runs ref-counted per-run `RunLiveHub` SSE fanout with `Last-Event-ID` resume and backpressure caps (`/v1/runs/:runId/live`, `/v1/logs/live`), streams Explorer exports (`POST /v1/explorer/export`), gates owner-session-only credential/provider/Git routes, mounts auth-annotated `/v1/plugins/*`, and serves the embedded API Portal (`/docs`). `POST /mcp` runs policy-filtered JSON-RPC 2.0 MCP (`handleMcpRpc`). Auth supports `scrypt` owner session cookies (`thermite_session`), hashed `PolicyGrant` bearer tokens (`thm_tok_*`) with a 10s-TTL invalidated cache (bypassed on owner-credential routes), and single-use join tokens (`thm_join_*`).
- **Scheduler, Advisors & Judge (`src/engine/`, `src/campaigns/`, `src/runtime.ts`):** `createCampaignEngine()` orchestrates `hill_climb` (interleaved `AB`/`BA` blocks, held-out cases, `thermite-stat-judge` A/A-calibrated statistical verdicts), `goal` (deterministic verifier commands, metric thresholds, multi-lane frontier/rebase, optional reviewer, and sibling lane parking at `0` LLM calls while a current-epoch passing attempt sits in `audit_hold` or `audit_timeout`), and `research` (SSRF-safe seed archiving, verbatim quote verification, synthesis), plus isolated in-memory advisor sessions (`advisors.ts`, where Auditor shares Reviewer's `low | medium | high | critical` rubric with non-blocking `low` defects, flags in-diff prompt injection as `gaming`, and cannot emit worker directives; code-mode Workers and Advisors receive `gitPolicy` delivery context; hidden-run `audit_hold` summaries redact fail-closed across all 5 hidden sources — or missing/unparseable manifests — for workers, Teacher, and Reviewer; and `toKbBridgeRole` gives `combiner` zero KB access and `advisor`/`judge` read-only KB access), session-context health guards (`session-context-health.ts`: catalog-independent compaction-thrash auto-rotation at `>= 32k` / `>= 80%` retention, cross-turn tracking, same-turn read-only `tool_loop` rotation, clean-worktree `discard_wip` no-op, and bounded interruptible zero-action / progress-gated `queue_empty_ideation` backoff), first-class per-lane recovery (`runs.reset_lane` / `lane.reset` with awaited turn settlement, Need-wall `409` protection, active Judge non-interference, and `RunLane.{pauseReason,sessionGen}` + `allLanesPaused` projection via `campaigns/progress.ts`), worker-verified submission loops, and read-only (`0444`/`0555`) judge snapshots (`createJudgeSnapshot()`). Control enforces pre-headroom mixed-cluster isolation preference (`isContainerIsolatedMachine`, never spilling unpinned runs onto `wall-host` while isolated runners match), builds one unified job security envelope (`buildJobSecurityEnvelope`) across `runJob`, `rejudge`, and `reattach` with on-demand `judge`/`clean_room` `hiddenArtifactMounts` and multi-provider `artifactPrepTokens` (never attached to upfront `prepare`), partitions build caches by trust domain (`w`/`j`) while stripping caches + `buildCache.env` on hidden-input/`clean_room` jobs, refuses hidden inputs on `wall-host` unless runner-local `allowHostHiddenInputs: true`, and pins `runtime.dockerfile` builds strictly to immutable `(epochBaseCommitRef, snapshot.dockerfileBytes)`. Boot seeds the bundled `matmul-cpu` bare sample repository.
- **Telemetry, Explorer & Open-Core Seams (`src/telemetry/`, `src/door/rest.ts`):** Captures scrubbed attempt logs, agent traces, prepare logs, domain events, and LLM request/response exchanges into PostgreSQL 18 for `#/explorer`, saved views, and allowlisted `analytics.query` rollups. Open-core capability checks stay clean at the plugin boundary (see [Open-Core and plugins](../../docs/explanation/open-core-and-plugins.md)):
  - Streaming Explorer export (`POST /v1/explorer/export`) caps OSS exports at `OSS_FREE_MAX_EXPORT_ROWS` (`1,000` rows, metadata only) and unlocks up to `MAX_EXPORT_ROWS` (`50,000` rows / `100 MiB`) plus `includePayloads` when an enabled plugin provides `explorer.bulk_export` (Pro `distill-sft`).
  - Bundled Core `dashboards` serves read-only starter dashboards in OSS and unlocks custom editing when an enabled plugin provides `dashboards.editable` (Pro `dashboards-pro`).
- **Offline Bundled Registries & Updates (`src/registries.ts`, `src/door/handlers.ts`):** Fetches and caches template, plugin, and release registries with SSRF-safe validation, falling back to bundled repo copies (`examples/registry.json`, `plugins/registry.json`, and repo-root `releases.json` via `resolveBundledRegistryPath("updates")`) so air-gapped or `offlineMode` Control instances resolve templates, plugins, and `minRunnerVersion` without outbound network access. `system.updates` derives mirror-aware runner upgrade commands with `--version v<controlVersion>`.
- **Git mirror & Smart HTTP (`src/git-http.ts`, `src/git/`, `src/walls/worktree.ts`):** Maintains bare Git mirrors under `<dataDir>/repos/` (cloning local sources with `--no-local` and verifying `objects/info/alternates`), enforces central `assertSafeLocalGitPath` (`src/git/local-path.ts`, blocking `dataDir`, `/var/lib/thermite`, `/etc/thermite`, `/proc`, `/sys`, and `/dev` across Git/preflight/Door/REST/`git-sync`), manages sealed HTTPS/SSH Git credentials (`src/git/credentials.ts`), creates detached per-trial worktrees with canonical `expectedGitDir` pinning, hardened Git env/config (`GIT_CONFIG_GLOBAL=/dev/null`, `GIT_ATTR_NOSYSTEM=1`, `filter.lfs.*=`, `core.autocrlf=false`, `diff.external=false`), pre-`git status` `.gitattributes`/`info/attributes` driver rejection, `editablePaths` and symlink-escape checks, and serves read-only `git-upload-pack` on `/git/<repoId>.git/*` (job-token gated) and `/git/runs/:runId.git/*` (`runs:read` PolicyGrant gated, rejecting `git-receive-pack` with `403`).
- **Bus & WS proxy (`src/bus/`, `src/ws-proxy.ts`):** `createNatsControlBus()` provisions `EVENTS`, `JOBS`, and `LIVE` JetStream streams (`info()`-first so restarts preserve tuned limits) and per-runner `JOBS` consumers (`runner-<machineId>`), renders `users.conf` atomically (`renderNatsUsersConfig`), reloads NATS, and bridges runner WebSocket upgrades on `/nats`.
- **Secrets, providers, KB & control walls:** AES-256-GCM sealed `thermite_secrets` (`src/secrets.ts`), provider catalog, single-flight OAuth refresh (`src/providers/refresh.ts`), PostgreSQL 18 FTS (`tsv_en`, `tsv_code`) + `pg_trgm` knowledge search (`src/kb/`), and 3-tier control walls verified by `selfTest()` on startup: `wall-tools` (`JailedFs` with `O_NONBLOCK`/`O_NOFOLLOW` regular-file opens, `4 MiB` `editFile` cap, and ReDoS-guarded scans; pure-JS `virtual-bash` enforcing `assertWritePath` on `>`/`>>`/`chmod` and non-truncating appends; SSRF-safe fetch), `wall-os` (`bwrap` `.git` file/dir/absent masking, Seatbelt post-allow `subpath` `.git` deny, and egress allowlist proxy), and `wall-microsandbox` (`libkrun` microVMs with structured `:ro` mount formatting).

**Stays out**

- Hardware benchmark execution and GPU/CPU device allocation (`@thermite/runner`), browser UI source (`@thermite/ui`), and pure Sans-I/O contracts (`@thermite/core`). Internal callers (`x-thermite-internal-role: run_worker | run_advisor`) are structurally denied (`403 FORBIDDEN`) at REST, MCP, and plugin endpoints.

## Bundled Control plugins (`src/plugins/`)

Control registers six default-on bundled plugins through `PluginApi` (with plugin loader, archive/Git installer, and in-place updater in `src/plugins/{loader,tar,git-install,updater}.ts`):

| Plugin | Purpose |
| --- | --- |
| [`dashboards`](src/plugins/dashboards/README.md) | Protected telemetry starter dashboards with lazy Chart.js charts, Explorer drill-down, and `dashboards.editable` Pro seam. |
| [`git-sync`](src/plugins/git-sync/README.md) | Champion Git auto-sync (`push`, `tag`, GitHub/GitLab/Gitea `pr`) and incremental pull bundles. |
| [`nats`](src/plugins/nats/README.md) | On-demand NATS/JetStream telemetry (`$SYS` / HTTP `:8222` fallback) and restart-persistent stream retention overrides in `plugin_nats`. |
| [`notebooks`](src/plugins/notebooks/README.md) | Remote Jupyter kernels over NATS with standard Jupyter Server REST/WebSocket API, embedded Notebook 7 UI, and VS Code remote kernel support. |
| [`thermy`](src/plugins/thermy/README.md) | In-process `@iammrduncan/fxbot-sdk` AI research copilot (Morning Desk Home written summaries, Gmail-style Inbox with autonomous ASD-STE100 briefings, Workbench, `⌘J` overlay, Thermy Pages, `$skill` playbooks, manifest-backed offline docs index, `ask`/`auto`/`yolo` permissions with mandatory per-call holds; disableable via `THERMITE_DISABLE_THERMY=1` / `--no-thermy`). |
| [`web`](src/plugins/web/README.md) | Privacy-strict web search, SSRF-safe Markdown fetch, multi-source research, optional external `firecrawl-local` sidecar, and Teacher research loop hooks. |

## Exports & layout

`package.json` exports `.` -> [`src/index.ts`](src/index.ts) and provides the `thermite-control` binary at [`src/bin.ts`](src/bin.ts).

| Path | Responsibility |
| --- | --- |
| [`src/bin.ts`](src/bin.ts) | CLI entrypoint (`thermite-control`, `--init-nats-config`, `--mint-local-join-token`, `SIGINT`/`SIGTERM` shutdown) |
| [`src/runtime.ts`](src/runtime.ts) | Full daemon boot (`bootControlRuntime`), NATS auth bootstrap (`initNatsAuthConfig`), plugin wiring, run coordinator loops |
| [`src/server.ts`](src/server.ts) | HTTP server composition (`createControlServer`), Git HTTP, REST/MCP, `/nats` proxy, plugin WebSockets |
| [`src/record/`](src/record/index.ts) | PostgreSQL 18 client (`pg.ts`), schema `MIGRATIONS` (`migrations.ts`), single-writer `createControlRecord` (`writer.ts`), exhaustive `effect-router.ts`, durable post-commit plugin `event-reactors.ts`, `attempt-artifacts.ts` |
| [`src/door/`](src/door/index.ts) | Core action handlers (`handlers.ts`), HTTP router (`rest.ts`), JSON-RPC 2.0 MCP (`mcp.ts`), OpenAPI/catalog (`portal.ts`), local-host & run-data helpers |
| [`src/engine/`](src/engine/index.ts) | Campaign execution (`scheduler.ts`), session-health/loop guards (`session-context-health.ts`), advisors (`advisors.ts`), statistical judge (`judge.ts`, `stats.ts`), research archiving/citations (`research.ts`), bootstrap, recovery, KB bridge |
| [`src/campaigns/`](src/campaigns/index.ts) | `thermite.yaml` parser, host-proportional limits, `createJudgeSnapshot` (`yaml.ts`), mode progress projection (`progress.ts`), `matmul-cpu` sample (`matmul-sample.ts`) |
| [`src/telemetry/`](src/telemetry/index.ts) | Durable log/LLM ingestion (`ingest.ts`, `store.ts`, `llm-store.ts`), saved views (`views.ts`), analytics (`analytics.ts`), streaming export (`export.ts`), retention GC (`gc.ts`) |
| [`src/bus/`](src/bus/index.ts) | NATS JetStream client (`control-bus.ts`) and `users.conf` renderer (`nats-config.ts`) |
| [`src/git-http.ts`](src/git-http.ts), [`src/git/`](src/git/index.ts), [`src/ws-proxy.ts`](src/ws-proxy.ts) | Read-only Git Smart HTTP handler + `JobTokenStore`, sealed Git credentials & preflight, WebSocket proxy to upstream NATS WS |
| [`src/auth/`](src/auth/index.ts), [`src/secrets.ts`](src/secrets.ts), [`src/providers/`](src/providers/index.ts) | Owner sessions, `PolicyGrant` / join tokens, AES-256-GCM secrets store, provider catalog/OAuth/single-flight refresh/store |
| [`src/kb/`](src/kb/index.ts) | Knowledge collections, content-addressed blobs, chunk indexing (`store.ts`), FTS + `pg_trgm` search (`search.ts`), virtual `attempt-log/` |
| [`src/registries.ts`](src/registries.ts) | Template/plugin/release registry fetcher, cache, and offline bundled fallback (including root `releases.json`) |
| [`src/walls/`](src/walls/index.ts) | `wall-tools` (with `virtual-bash.ts` & `ssrf.ts`), `wall-os`, `wall-microsandbox`, path jail (`jail.ts`), Git `worktree.ts` |
| [`src/plugins/loader.ts`](src/plugins/loader.ts) | Bundled & external plugin discovery, `tar.ts` / `git-install.ts` / `updater.ts`, and `PluginApi` lifecycle host |

## Running / configuration

```sh
# Initialize NATS NKeys and users.conf before starting nats-server
node --experimental-strip-types packages/control/src/bin.ts --init-nats-config

# Start the control daemon (from repo root)
THERMITE_DATABASE_URL=postgres://thermite:thermite-dev@127.0.0.1:5432/thermite \
  THERMITE_NATS_URL=nats://127.0.0.1:4222 \
  npm run control
```

Key environment variables (see [Configuration and environment variables](../../docs/reference/configuration-and-env.md) for the complete reference):

| Environment variable | Default | Purpose |
| --- | --- | --- |
| `THERMITE_DATABASE_URL` | *(required)* | PostgreSQL 18 connection string (unless `opts.sql` is passed programmatically) |
| `THERMITE_THERMY_DATABASE_URL` | *(unset)* | Companion PostgreSQL 18 database (`thermy_fxbot`) for bundled `thermy` durable sessions & memories |
| `THERMITE_DISABLE_THERMY` | *(unset)* | Set to `1` to disable bundled `thermy` (zero timers, zero PG pools, built-in Home fallback) |
| `THERMITE_HOST` / `THERMITE_PORT` | `127.0.0.1` / `8800` | HTTP/WebSocket bind host and port |
| `THERMITE_DATA_DIR` | `/var/lib/thermite/data` or `.thermite-data` | Root directory for `repos/`, `bundles/`, `worktrees/`, `scratch/`, `snapshots/`, `nats/` |
| `THERMITE_SECRET_KEY_PATH` | `<dataDir>/secret.key` | 32-byte or 64-hex AES-256-GCM key file (auto-generated `0600` if missing) |
| `THERMITE_NATS_URL` / `THERMITE_NATS_WS_URL` | `nats://127.0.0.1:4222` / *(unset)* | NATS JetStream server URL and upstream NATS WebSocket URL proxied at `/nats` |
| `THERMITE_NATS_HTTP_URL` | *(unset)* | Optional NATS HTTP monitoring URL (e.g. `http://127.0.0.1:8222`) used by the bundled `nats` plugin |
| `THERMITE_NATS_CONFIG_PATH` | `<dataDir>/nats/users.conf` | Generated NATS auth config path reloaded on runner changes |
| `THERMITE_BUS_CA_PATH` | *(unset)* | PEM CA certificate path for NATS TLS and runner enrollment responses |
| `THERMITE_PUBLIC_URL` | *(unset)* | External `http://` or `https://` URL (e.g. `https://control.example`) for `wsFallbackUrl` and runner Git fetches |
| `THERMITE_WALL` | `wall-tools` | Control-side wall: `wall-tools`, `wall-os`, or `wall-microsandbox` |
| `THERMITE_NO_AUTH_LOOPBACK` | *(unset)* | Set to `1` to authorize loopback requests as `owner:loopback` during local development |

## Testing & checks

Run from the repository root (Node.js `>= 22.19`; unit tests run against in-process `@electric-sql/pglite` without an external Postgres server):

```sh
npm run typecheck
npm --workspace=@thermite/control run typecheck
node scripts/test.mjs packages/control/tests/*.test.ts
node --experimental-strip-types scripts/bench-responsiveness.mjs --scale small --assert-explain --assert-sla
```
