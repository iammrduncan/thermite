# Scoring Modes, Attempt Artifacts & Dynamic Hidden-Input Enablers

**Track:** `Phase / Architecture`  
**Status:** `Built (2026-12-10)`  
**Intake (Gate 1):** Requirements `REQ-116`–`REQ-120` ([`requirements.md`](../requirements.md)) · Wave / Goal `v1.2 / Core Enablers`  
**UX Mockup (Gate 4):** `N/A — non-visual core slot seam` *(no new core UI screens, tabs, nav items, or plugin slots; adds per-run `matches` predicate and `renderDefault` composition to existing `run.summary.main` and `run.header.action` plugin slots)* · **LOC bound:** `<= 2,200`

- **Flexible & deterministic hill-climb scoring:** Campaigns with signed, zero-crossing, or deterministic scores can declare additive difference scoring and deterministic evaluation (`REQ-116`) and attach read-only hidden judge repositories on `hill_climb` runs (`REQ-117`).
- **Bounded judge attempt-artifact capture:** Judge and clean-room jobs can emit bounded artifacts via `THERMITE_ATTEMPT_ARTIFACTS`, uploaded directly to Control under scoped per-job tokens with SHA-256 verification and served through `CORE_ACTIONS` (`attempts.artifacts`, `attempts.artifact_get`) with `run_worker` / `run_advisor` structurally denied (`REQ-118`).
- **Per-run plugin composition & dynamic hidden-input verification:** Plugins can match individual runs on `run.summary.main` / `run.header.action` while composing over the built-in summary via `renderDefault` (`REQ-119`), and register `HiddenInputGenerator` hooks that synthesize per-attempt read-only hidden inputs (`<= 256 KiB`) after static checks improve, failing autonomously to `regress` without triggering `audit_hold` (`REQ-120`).

**What prompted this:** Multi-domain autoresearch campaigns require five general-purpose core capabilities that plugins cannot emulate safely without Core seams: (1) additive/deterministic scoring alongside log-ratio statistical testing, (2) read-only hidden judge repositories in `hill_climb` mode, (3) bounded judge-emitted artifact capture with content-addressed storage and Door parity, (4) per-run matching and fallback composition for existing run UI plugin slots, and (5) dynamic per-attempt hidden-input generation backed by Control's model router and Runner's fail-closed wall.

---

## 0. Core or plugin (Gate 3)

**Placement:** `Core` — Every enabler in this phase lives in Core because it either owns Judge measurement/verdict integrity (Enablers 1, 2, 5), enforces Runner/Control execution-wall and `PolicyGrant` boundaries (Enablers 3, 5), or extends the Core `PluginApi` / UI plugin bridge so domain-specific plugins can build cleanly outside Core without core edits (Enablers 3, 4, 5).
- **Smallest `PluginApi` hook needed:**
  - `PluginApi.registerHiddenInputGenerator(generator: HiddenInputGenerator): void` and `PluginHost.getHiddenInputGenerators(): readonly HiddenInputGenerator[]` (additive, `plugin-breaks.json: []`).
  - `PluginSlotSpec.matches?: (ctx: PluginRunSlotContext) => boolean` and `PluginSlotContext.renderDefault?: () => ReactNode` in `@thermite/ui` (additive, zero breaking changes).
  - Enriched `attempt.judged` domain event fields (`metrics?`, `dynamicSummary?`, `heldOutOk?`) delivered to `PluginApi.onEvent("attempt.judged", ...)` (additive).
- **Idle cost when unused:** `0` background processes, `0` timers, `0` dynamic model calls, `0` extra runner uploads when `THERMITE_ATTEMPT_ARTIFACTS` is empty, `0` UI bundle overhead on non-matching runs, and `1` empty additive table (`thermite_attempt_artifacts`, migration `015_attempt_artifacts`) with `0` rows unless judge jobs emit artifacts.

## 1. Research & prior art (Gate 2)

- **Thermite today:**
  - `packages/core/src/campaign/yaml.ts`, `packages/control/src/engine/stats.ts`, `packages/control/src/engine/judge.ts`, and `packages/control/src/engine/scheduler.ts` implement paired log-ratio hill-climb testing (`evaluatePairedBlocks`) and hidden judge repo support for `goal` mode.
  - `packages/control/src/git-http.ts` already issues scoped, revocable per-job tokens (`JobTokenStore`) for Git Smart HTTP mirrors; `packages/runner/src/worker.ts` already creates per-job `THERMITE_ATTEMPT_ARTIFACTS` and isolates hidden inputs in `hasHiddenInputs` fail-closed checks.
  - `packages/ui/src/app/plugin-bridge.ts` and `packages/ui/src/app/RunView.tsx` already host the 12 locked plugin UI slots (`run.summary.main` with built-in `order: 1000` fallback, `run.header.action` in desktop/mobile overflow menus).
  - `packages/control/src/telemetry/llm-store.ts` and `packages/harness-libfx` already log LLM exchanges to `thermite_llm_requests` keyed by `role`.
- **Prior art:**
  - Content-addressed 2-hex-sharded blob storage (`<sha256[0..2]>/<sha256>`) follows the same immutable digest layout already used by Core KB blobs and Git objects.
  - `ETag` + `Cache-Control: private, max-age=31536000, immutable` streaming for content-addressed artifacts follows standard HTTP immutable caching (RFC 8246 / RFC 9110).
- **Spikes / measurements:** Verified via unit, integration, and security tests across `@thermite/core`, `@thermite/control` (PGlite), `@thermite/runner`, and `@thermite/ui` (Vite SSR). Live multi-machine container wall testing with Docker/Podman remains a human verification item in Section 4.

## 2. Key takeaways

1. **Fail-closed wall isolation across every new data flow:** Both artifact upload (`THERMITE_ATTEMPT_ARTIFACTS`) and dynamic hidden inputs (`hiddenFiles`) are structurally restricted to `judge` / `clean_room` execution roles. `worker_preview` jobs never receive `hiddenFiles` (unconditionally rejected with `FORBIDDEN`), never receive upload-capable job tokens, and never upload artifacts.
2. **Scoped per-job authentication + content-addressed deduplication:** Artifact upload (`PUT /v1/jobs/:jobId/artifacts/:name`) validates a scoped `jobToken` bound to `(jobId, machineId, executionRole ∈ {judge, clean_room})` plus exact `X-Thermite-Sha256` digest, flat safe filenames (`^[A-Za-z0-9._-]{1,128}$`), `lstat` no-symlink checks, and hard caps (`16` files/job, `2 MiB`/file, `4 MiB`/attempt).
3. **Autonomous `regress` without `audit_hold`:** Dynamic hidden-input failures set `heldOutOk = 0` so the statistical judge autonomously emits `regress` rather than pausing the campaign on `audit_hold`. Worker feedback receives only the sanitized category string when `judge.hidden.hidden_feedback === "category"` (and a binary message otherwise), and raw dynamic job stderr/error text is redacted from worker prompts.
4. **Zero-overhead per-run UI composition:** Exposing `RunDetail.extensions` on `runs.get` and adding fail-closed `matches` + `renderDefault` lets plugins enhance specific runs while leaving all other runs on the untouched built-in `thermite-core` summary.

## 3. Contract, UX & implementation

### `core/api` actions & `PolicyGrant` (Gate 3 — Surface Parity)

| `ActionDef` name | HTTP / MCP / CLI | `PolicyGrant` capability | Idempotent? |
| --- | --- | --- | --- |
| `attempts.artifacts` | `GET /v1/runs/:runId/attempts/:attemptId/artifacts` · `attempts_artifacts` · `thermite attempts artifacts` | `runs:read` | Yes |
| `attempts.artifact_get` | `GET /v1/runs/:runId/attempts/:attemptId/artifacts/:name` · `attempts_artifact_get` · `thermite attempts artifact-get` | `runs:read` | Yes |
| *(non-action upload)* | `PUT /v1/jobs/:jobId/artifacts/:name` *(listed in `REST_NON_ACTION_ALLOWLIST`)* | Scoped `jobToken` (`jobId` + `machineId` + `judge`/`clean_room`) | Yes (content-addressed) |

- **REST vs. MCP/Client parity for `attempts.artifact_get`:** REST returns raw artifact bytes with `Content-Type`, `ETag`, `If-None-Match` (`304`), and `Cache-Control: private, max-age=31536000, immutable` by default. MCP, CLI, and `ThermiteClient.call("attempts.artifact_get", ...)` (which sends `x-thermite-artifact-format: json`, or REST `?format=json`) receive a typed JSON envelope `{ runId, attemptId, name, sha256, bytes, mime, encoding: "base64", contentBase64, createdAt }`. `ThermiteClient.fetchAttemptArtifact(...)` streams raw `Uint8Array` bytes directly for browser/plugin UIs.
- **Agent wall check:** Internal `run_worker` and `run_advisor` principals are structurally denied (`403 FORBIDDEN`) on `attempts.artifacts`, `attempts.artifact_get`, and every Door endpoint across REST and MCP. `PUT /v1/jobs/:jobId/artifacts/:name` rejects missing tokens (`401`), regular API/session tokens (`403`), `worker_preview` job tokens (`403`), hidden-repo tokens (`403`), cross-job/cross-machine tokens (`403`), and finished/revoked jobs (`403`).

### UX & IA check (Gate 4)

- **Nav / plugin slot:** Reuses existing locked slots `run.summary.main` and `run.header.action` (`0` new core nav items, `0` new run tabs, `0` new plugin slots).
- **Clutter & subtraction:** No visual changes to runs without matching plugins; non-matching plugins render strictly `0` DOM nodes on `run.header.action` and fall back cleanly to built-in `thermite-core` on `run.summary.main`.
- **One home, one word:** `RunDetail.extensions` is the single source of per-run extension state on `runs.get`; `renderDefault` lets plugins compose over the canonical core summary rather than duplicating KPIs or charts.

### Files, schema & cut line

| Package / path | Change | Est. LOC |
| --- | --- | ---: |
| `packages/core/src/api/{artifacts,actions,index}.ts` & `client.ts` | Artifact validation/constants, `attempts.artifacts` / `attempts.artifact_get`, `RunDetail.extensions`, `"judge"` model role, `fetchAttemptArtifact` | `~180` |
| `packages/core/src/machine/{types,state,events,reduce}.ts` & `plugin/{harness,types,host}.ts` | `JobHiddenFileSpec`, `UploadedAttemptArtifact`, `"judge"` / `"judge_generator"` roles, `HiddenInputGenerator` contract & `PluginHost` registry, enriched `attempt.judged` | `~170` |
| `packages/core/src/campaign/yaml.ts`, `packages/control/src/engine/{stats,judge}.ts` | Additive diff scoring, deterministic hill-climb mode, hidden judge repo on `hill_climb` (Enablers 1–2) | `~260` |
| `packages/control/src/record/{migrations,attempt-artifacts,index}.ts` & `git-http.ts` | Migration `015_attempt_artifacts`, content-addressed blob store, `executionRole` on `JobTokenStore` + `validateForJob` | `~240` |
| `packages/control/src/door/{rest,handlers,portal}.ts`, `bus/control-bus.ts`, `server.ts` | `PUT /v1/jobs/:jobId/artifacts/:name`, `attempts.artifacts`/`artifact_get` handlers + raw streaming, `RunDetail.extensions`, catalog examples | `~230` |
| `packages/control/src/engine/{dynamic-hidden,scheduler,index}.ts` & `runtime.ts` | Dynamic hidden-input orchestration, `judge_generator` LLM logging, scoped upload URLs & `hiddenFiles` dispatch, hidden error redaction | `~420` |
| `packages/runner/src/{nats,worker,devices/device-cpu}.ts` | Judge/clean-room artifact scanner & uploader, `hiddenFiles` fail-closed guard & `:ro` staging (`THERMITE_HIDDEN_DYNAMIC_DIR`), category parser | `~250` |
| `packages/ui/src/app/{plugin-bridge,RunView,api}.ts` & `mockup/mock-control.ts` | `PluginSlotSpec.matches`, `PluginSlotContext.renderDefault`, fail-closed slot filtering, `"judge"` role preservation in `buildModelPatch` | `~110` |

- **Schema / migrations:** Additive core migration `015_attempt_artifacts` (`thermite_attempt_artifacts` + `idx_attempt_artifacts_run`; `CONTROL_TABLES` `29 → 30`). Safe zero-downtime upgrade; existing runs unaffected.
- **Not in this phase:** Domain-specific plugins, external artifact object stores (S3/GCS), or browser UI artifact viewers (owned by plugins via `attempts.artifacts` / `attempts.artifact_get`).

## 4. Checklist (Gate 6)

**M1. Core logic / contract**
- [x] Pure Sans-I/O core types, artifact validators, and `PluginHost.registerHiddenInputGenerator` tests pass cleanly (`npm run check:boundaries` green).
- [x] Unified `core/api` parity verified across REST, policy-filtered MCP, `ThermiteClient`, OpenAPI, `/v1/catalog.json`, and generated API docs (`node scripts/generate-api-docs.mjs --check`).

**M2. Integration, UI & docs**
- [x] Security & wall enforcement tests cover filename traversal/symlink rejection, size/count caps, SHA-256 mismatch, scoped `jobToken` enforcement, `worker_preview` fail-closed `FORBIDDEN` on both artifact uploads and `hiddenFiles`, and `run_worker`/`run_advisor` `403 FORBIDDEN`.
- [x] Dynamic hidden-input orchestration verified: enabled-extension gating, `models.roles.judge` -> `models.default` routing, `thermite_llm_requests` logging with `role = 'judge_generator'`, autonomous `regress` (no `audit_hold`), category-only vs. binary feedback, and enriched `attempt.judged` plugin events.
- [x] UI slot matching (`matches` + `renderDefault` + non-matching fallback) verified via Vite SSR rendering tests (`packages/ui/tests/`).
- [x] Fast local checks pass: `npm run typecheck`, `npm run lint`, `npm run check:design`, `npm run check:boundaries`, `node scripts/checks/public.mjs --untracked`, `npm run build:ui`, and test suites.
- [x] Generated API reference (`docs/reference/api-mcp-cli.md`) and `REQ-116`–`REQ-120` in [`requirements.md`](../requirements.md) updated in the same commit.

**Human checks (owner runs before moving to `phases/_completed/`)**
- [ ] Run an end-to-end containerized judge job emitting files to `THERMITE_ATTEMPT_ARTIFACTS` and confirm Control stores deduplicated blobs and serves them via `thermite attempts artifacts` / `artifact-get`.
- [ ] Run a campaign with a registered `HiddenInputGenerator` plugin inside Docker/Podman wall and verify `:ro` `/judge-hidden/dynamic` mount (`THERMITE_HIDDEN_DYNAMIC_DIR`) and `thermite_llm_requests` `role = 'judge_generator'` rows in live PostgreSQL 18.
- [ ] Verify a per-run UI plugin matching `run.summary.main` and `run.header.action` in Chromium at `1440px` and `390px` (Light & Dark), confirming non-matching runs remain visually unchanged.

## 5. Open questions & Owner Sign-Off (Gate 5 — Hard Stop)

1. **Dynamic hidden failure verdict behavior?** *Locked:* Set `heldOutOk = 0` -> autonomous `regress` (never trigger `audit_hold`), keeping unattended loops moving while preserving strict promotion safety.
2. **Artifact upload authentication?** *Locked:* Reuse Control's revocable per-job `JobTokenStore` scoped with `executionRole` (`judge` | `clean_room` only) + `X-Thermite-Sha256` verification rather than introducing a second runner credential.
3. **Model role for `HiddenInputGenerator.callModel`?** *Locked:* Resolve `models.roles.judge` falling back to `models.default` and log every request to `thermite_llm_requests` with `role: "judge_generator"`.

- **Owner Sign-Off:** `[x] Approved to build` — Owner: `Owner` · Date: `2026-12-10` · Decisions locked: All 5 domain-agnostic Core enablers approved for implementation on feature branch.

---

## What the build changed

- **Plan vs. built deltas:**
  - Enablers 3, 4, and 5 implemented cleanly in `@thermite/core`, `@thermite/control`, `@thermite/runner`, and `@thermite/ui` (coordinated cleanly with Enablers 1–2 in `yaml.ts`/`stats.ts`/`judge.ts`).
  - Added `"judge"` to `ModelRole` / `ACTIVE_MODEL_ROLES` / `RunView.tsx` `buildModelPatch` so `models.roles.judge` validates across YAML, API, and UI config edits without being stripped.
  - Added container mountpoint pre-creation (`mkdir(join(hiddenRepoDir, "dynamic"))`) in `packages/runner/src/worker.ts` to prevent `EROFS` when bind-mounting `/judge-hidden/dynamic:ro` inside a `:ro` `/judge-hidden` repo mount.
  - Added defense-in-depth redaction in `execJob` and `formatRecentRunnerFeedback` so raw stderr/error output from failed dynamic hidden jobs cannot leak into worker prompts.
- **Not tested / follow-ups:** Live Docker/Podman nested `:ro` mount verification and real PostgreSQL 18 container integration are queued for the owner human checks and CI integration job.
