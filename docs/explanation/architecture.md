---
title: Architecture overview
description: Why Thermite separates a central Control plane from thin hardware runners, isolates pure state transitions in a Sans-I/O core, unifies every interface through one action surface, and avoids hidden research caps.
diataxis: explanation
---

Autonomous research fails in two opposite ways: either agents share the execution environment with the benchmark and silently game the score, or every GPU box becomes a bespoke cluster that operators cannot steer, audit, or pool together. Thermite's v1 architecture separates **who proposes**, **who judges**, **where durable state lives**, and **where untrusted code executes**.

```mermaid
flowchart LR
  subgraph Clients["Operators & Automation"]
    UI["Web UI (/) & Portal (/docs)"]
    CLI["Unified thermite CLI"]
    MCP["External MCP / REST Clients"]
  end

  subgraph Control["Thermite Control (Single Writer)"]
    DOOR["Door (CORE_ACTIONS + PolicyGrant)"]
    CORE["@thermite/core (Sans-I/O Reducer & Breakers)"]
    ENGINE["Scheduler, Harness (libfx), Judge & Walls"]
    GIT["Read-only Git Smart HTTP Mirror"]
    PG[("PostgreSQL 18 (Events, KB, Telemetry, Sealed Secrets)")]
    NATS["NATS JetStream (EVENTS / JOBS / LIVE)"]
  end

  subgraph Runners["Thin Hardware Runners (Shared Pool)"]
    R1["Linux CUDA / ROCm / CPU (wall-container)"]
    R2["Local Linux runner (User=thermite-runner) / macOS Metal (wall-host)"]
  end

  UI --> DOOR
  CLI --> DOOR
  MCP --> DOOR
  DOOR --> CORE
  CORE --> ENGINE
  ENGINE --> PG
  ENGINE --> NATS
  R1 <-->|"Ed25519 NKey (TCP :4222 / WSS / P2P)"| NATS
  R2 <-->|"Ed25519 NKey (TCP :4222 / WSS / P2P)"| NATS
  R1 -.->|"Scoped thm_git_* fetch"| GIT
  R2 -.->|"Scoped thm_git_* fetch"| GIT
```

## Roles: Thermy vs. Worker vs. Teacher vs. Judge

Thermite splits operator assistance, candidate authoring, strategic advice, and scoring into four distinct roles with enforced boundaries:

| Role | Job | Can edit repo code? | Can judge or promote? | Where it runs |
| --- | --- | --- | --- | --- |
| **Thermy** | Built-in operator copilot across Home, Inbox, `⌘J`, and Campaign Setup; runs read-only background event reactors for ASD-STE100 Inbox and Morning Desk briefings, inspects live runs, answers docs questions offline, drafts manifests, and invokes Core plus enabled optional plugin tools under `callerGrant ∩ thermyGrant` with mandatory per-call holds on Tier 3 judge edits, `campaigns.create`/`runs.confirm_bootstrap` declaring `judge.hidden.*`, machine-token/configuration, retired machine deletion (`machines.delete`), and artifact-provider operations. | No | No *(cannot self-approve actions)* | Control (`thermy` bundled plugin) |
| **Worker** | Proposes code edits (within `editable_paths`) or research findings in an isolated lane worktree, runs previews, and submits attempts; structurally blocked (`403`) from Control Door. | Yes (`editable_paths` only) | No | Control harness + runner wall |
| **Teacher** | Strategic advisor triggered periodically, on demand, or on worker research requests/stagnation; consults KB/web and writes directives or `research/*.md` notes without touching candidate files. | No | No | Control advisor loop |
| **Judge** | Independent deterministic/statistical evaluator (plus read-only **Auditor** / **Reviewer**; Auditor never emits worker directives) running read-only snapshots, held-out suites, A/A calibration, and interleaved A/B + B/A blocks. | No | **Yes** *(sole authority on verdicts & promotion)* | Control + isolated runner wall |

## Central Control plane vs. thin hardware runners

In Thermite v1, a **run** owns its agents, model configuration, campaign snapshot, and compute share, while **machines and devices** (`machine › device`) form a shared hardware pool.

- **Control (`@thermite/control`)** is the single writer to PostgreSQL 18. It runs the unified Door, schedules worker lanes and Judge jobs, executes agent turns through `HarnessPlugin` (`@thermite/harness-libfx`), seals model provider keys and Git credentials with AES-256-GCM, mirrors Git repositories, and computes verdicts.
- **Runners (`@thermite/runner`)** are stateless hardware executors. A runner holds **zero PostgreSQL credentials, zero Web UI, and zero model API keys**. It authenticates to NATS JetStream with a machine-local Ed25519 NKey, fetches candidate commits over short-lived read-only Git Smart HTTP tokens, runs isolated build/check/measure jobs (or interactive notebook kernels) inside its execution wall, and streams `LIVE` logs back to Control.
  - **OS privilege boundary & execution trust domains:** On Linux Control hosts installed by `setup.sh`, the optional co-located local runner runs under a dedicated `thermite-runner` OS user and `/var/lib/thermite-runner` (`0700`) — separated from Control's `thermite` user, `/etc/thermite/secret.key`, and `/var/lib/thermite` data — and never joins the `docker` group. Across all container runners, execution keeps worker and judge trust domains strictly apart: online image builds pin to the immutable epoch base commit (never candidate edits), build caches partition by role (`worker` vs. `judge`, stripped alongside `buildCache.env` on hidden-input and `clean_room` jobs), `judge.hidden.mounts` stages strictly on-demand inside `judge`/`clean_room` jobs (never during upfront `prepare`, because machines dynamically switch roles), and mixed clusters never spill unpinned jobs onto `wall-host` while isolated runners match.

**Why this split instead of monolithic worker nodes?** Keeping credentials and state strictly on Control shrinks the blast radius when agent-authored candidate code runs on a GPU workstation: even a container escape on a runner cannot read your Anthropic/OpenAI keys, modify the PostgreSQL event log, or alter a Judge verdict recorded by Control.

**The trade-off:** Runners require network connectivity to Control (directly over NATS TLS `:4222`, through Control's single-port WebSocket proxy `wss://<control>/nats`, over Tailscale/WireGuard, or over `p2p-webrtc`), and Control itself is a single logical coordinator per deployment rather than a multi-master distributed database.

## Sans-I/O core (`@thermite/core`)

All campaign parsing, 4-tier edit classification, run state transitions, resource admission math, `PolicyGrant` evaluation, and safety circuit breakers live in `@thermite/core` with **zero I/O**: it imports only `zod` externally, with no `node:*` modules, no wall-clock calls, no randomness, no timers, and no environment variables. Callers pass explicit timestamps and receive new immutable state plus typed side-effect descriptors (`Effect`s).

**Why enforce Sans-I/O strictly?** State-machine bugs in long-running research harnesses (lost leases, double-promotions, breaker races, or replay drift) are notoriously difficult to reproduce when database calls and timers are entangled with business logic. A pure reducer guarantees deterministic event replay from `thermite_events` and makes adversarial state tests run in milliseconds without containers or mock clocks.

**The trade-off:** Every new capability has to thread explicit `nowMs` timestamps and express side effects as data, adding small upfront ceremony compared to ad-hoc imperative handlers.

## PostgreSQL 18 + NATS JetStream

Thermite uses **PostgreSQL 18** (`postgres.js`, with `pgvector` available for semantic search and Thermy memory) as its sole durable store: append-only domain events (`thermite_events`), Knowledge Base full-text search + `pg_trgm`, Explorer logs/LLM telemetry, sealed secrets, and isolated `plugin_<name>` schemas. **NATS JetStream** carries ephemeral job dispatch (`JOBS`), live log/trace streaming (`LIVE`), runner heartbeats, and notebook kernel frames.

- External side effects (NATS job dispatch, live events) are published **only after** the corresponding PostgreSQL transaction commits.
- Nothing is silently overwritten: candidate commits are preserved before measurement, and corrections append invalidation records with downstream propagation rather than mutating history.
- **Goal verification pipeline, single honest frontier, sibling parking & restart re-attachment:** In `goal` mode, Control maintains one shared, audit-gated run frontier (plus per-lane WIP drafts) so un-audited, `held`, or `declined` attempts never claim `met` status or poison carry-forward, while passing deterministic+review work at `all_det_pass` accumulates review refinements without rolling back. When all public deterministic goals pass, verification runs **Incremental Judge → Scoped Reviewer → Uncached Clean-Room → Auditor**, skipping expensive Clean-Room sweeps when Reviewer flags a blocking in-scope defect. Whenever a current-epoch passing Goal attempt sits in `status: "held"` awaiting `audit_hold` or `audit_timeout` review, Control parks sibling worker lanes cleanly at `0` LLM calls (staying parked after `needs.resolve(approve)` until `promotions.approve` promotes or completes, or waking immediately on decline). Across Control restarts, non-preview Judge, Clean-Room, and Baseline jobs persist an evaluation continuation descriptor inside the event log so Control re-attaches to still-running runner jobs (or unread JetStream results) instead of cancelling long GPU evaluations.
- **Per-lane recovery (`lane.reset`) & paused-lane projection (`summarizeAllLanesPaused`):** Persisted `lane.reset` domain events model operator `fresh_session`, `discard_wip`, `pause`, and `resume` transitions deterministically in `@thermite/core/machine` — bumping `RunLane.sessionGen`, preserving `workingPhase: "awaiting_verdict"` (never interrupting active Judge jobs), preserving `pauseReason: "manual"` across run-level `runs.resume`, and refusing to clobber or bypass Need-owned pauses. Pure Sans-I/O `summarizeAllLanesPaused` inspects every configured worker lane (`resolveConfiguredWorkerLaneIds`) alongside Goal held-pass parking to project `allLanesPaused`, `"all lanes paused (audit review | manual | breaker)"` in `progressSummary`, and `RunLane.{pauseReason,sessionGen}` uniformly across REST, MCP, CLI, Thermy, and the Web UI.

### Post-commit plugin event reactors (`t.registerEventReactor`)

Plugins that need durable, restart-safe background automation subscribe to persisted `thermite_events` through Core's `PluginApi.registerEventReactor(spec)` (`packages/core/src/plugin/reactors.ts` and `packages/control/src/record/event-reactors.ts`) instead of rolling ad-hoc polling loops or `LISTEN/NOTIFY` listeners:

- **Committed log as source of truth:** Control notifies reactors asynchronously after PostgreSQL commits (`persistPg`), so `ControlRecord.dispatch` never blocks on slow plugin I/O. Across restarts, each reactor pages `thermite_events` from its own cursor stored inside `plugin_<name>` with a pure Sans-I/O contiguous watermark and bounded-RAM spillover.
- **Built-in cancellation, backoff, and loop safety:** Reactors declare multi-key `cancelOn` rules (for example cancelling an in-flight Inbox briefing when `need.resolved` or a terminal `run.status_changed` commits), retry with exponential backoff and a circuit breaker, isolate causal loops (`originReactor` self-suppression plus `MAX_REACTION_DEPTH = 2` with non-leaking ALS exit), and drain gracefully before plugin unload or Control shutdown.
- **Read-only Door seam and zero idle cost:** Background handlers inspect runs, attempts, and scoped machines strictly through read-only event-`runId`-scoped `ctx.callReadAction(...)` (audited in `thermite_audit`). When no plugin registers a reactor, the notification hook performs a single empty-set check with zero timers or SQL queries.

**The trade-off:** Event reactors are eventually consistent and strictly read-only at the Core seam rather than transactional hooks inside `reduce()`. Keeping them outside the state-machine transaction preserves deterministic replay and keeps slow LLM or webhook I/O from ever stalling scheduling or judging.

## Single Action Surface (`CORE_ACTIONS`)

Every operational read or write is declared once as an `ActionDef` in `packages/core/src/api/actions.ts` (or `PluginApi.registerActions` for plugins) with Zod input/output schemas, HTTP method/path, `PolicyGrant` capability, and scope extractor. From that one declaration, Thermite automatically derives:

- REST endpoints (`/v1/*`)
- Policy-filtered MCP tools (`POST /mcp`)
- Typed browser/Node `ThermiteClient` (`@thermite/core/client`)
- Auto-generated CLI subcommands plus dynamic `/v1/catalog.json` plugin dispatch
- OpenAPI (`/v1/openapi.json`), `/v1/catalog.json`, `thermite_audit` rows, and the [API, MCP & CLI reference](../reference/api-mcp-cli.md)

The Web UI (`@thermite/ui`) sits strictly on top of `ThermiteClient` rather than maintaining parallel private backend endpoints, so anything a human operator can do in the browser can also be audited, permission-scoped, and automated over REST, MCP, or CLI. The sole deliberate carve-out is the bounded owner-session credential boundary (`isOwnerSessionAuth`) protecting secret ingestion and rotation (see [Security and isolation](security-and-isolation.md)).

## No default research caps

Thermite never stops a campaign behind your back with a hidden default turn, attempt, duration, or spend limit. Research runs stop only when:

1. **The campaign mode's completion rule is satisfied** (for example, all `goal` checks pass, a `hill_climb` `score.target` is met, or `research` questions reach their target grades), decided strictly by Control — never by a worker claiming it is done.
2. **An explicit user-configured budget** (`limits.max_turns`, `limits.max_attempts`, `limits.max_duration_ms`, `limits.max_spend_usd`, or `limits.max_failed_attempts`) is reached.
3. **A safety circuit breaker intervenes** — such as repeated runner infrastructure crashes (`infra_paused` after `infraCrashLimit`, default `3`), an Auditor `gaming` or `medium`/`high`/`critical` defect flag (`audit_hold`), or a worker escalating an external blocker outside `editable_paths` (`worker_blocked`) — always with a durable Need explaining why. Repetitive compaction storms, same-turn read-only tool loops, and empty-turn/empty-queue spins are handled via automatic `sessionGen` rotation, bounded interruptible backoff, and explicit operator `runs.reset_lane` rather than hidden turn limits.

**The trade-off:** When running against paid model APIs, you are responsible for setting `limits.max_spend_usd` or `limits.max_duration_ms` whenever you want an unattended spend ceiling. In exchange, long multi-hour kernel optimizations and deep literature investigations never silently halt halfway through productive work.

For how judging protects experimental integrity within this architecture, continue to [Judging and statistics](judging-and-statistics.md).
