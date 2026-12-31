# Local Host Container-Wall Attach & Retired Machine Deletion

**Track:** `Feature / Plugin`  
**Status:** `Completed & Archived — Shipped in v1.0.0-alpha.5 (2026-12-31)`  
**Intake (Gate 1):** Owner live-workflow feedback (`2026-12-31`) · Requirements `REQ-201`, `REQ-202` *(renumbered from proposed `REQ-196`/`REQ-197` because `boundry-fixes` @ `2e766a99` claimed `REQ-196`–`REQ-200`)* ([`requirements.md`](../../requirements.md)) · Wave / Goal `v1.0.0-alpha.5 / Compute & Isolation Honesty`  
**UX Mockup (Gate 4):** Direct-to-build approved by owner (`2026-12-31`, Decisions `1a · 2a · 3a · 4a`); verified in real headless Chromium at `1440px` and `390px` in Light & Dark modes at Gate 6 · **LOC bound:** `<= 680`

- **Honest 1-click local attach on `wall-container`:** Keep 1-click local host attachment in Onboarding, empty Compute, and **Add machine**, but default Linux hosts with Docker or Podman to isolated `wall-container`, preserve the existing wall mode on device-limit edits, match the local runner by `machineId` (not only hostname), and stop nagging at the top of Compute once any machine is enrolled.
- **Safe permanent deletion of retired machines:** Add `machines.delete` to `CORE_ACTIONS` (REST, MCP, `ThermiteClient`, CLI, and Web UI) backed by a persisted, replay-safe `machine.deleted` domain event so retired machines can be removed cleanly from Compute and plugin presence tables without breaking historical runs, attempts, logs, or telemetry.
- **Tight truth, loose flow; zero bloat:** `0` Core SQL migrations (`CONTROL_TABLES = 32`), `0` new `PLUGIN_UI_SLOTS` (`14`), `0` new runtime npm dependencies, `plugin-breaks.json: []`, and `<= 680` production LOC across Core, Control, Runner, Deploy scripts, and UI.

**What prompted this:** On a fresh Thermite deployment where the Control host was already enrolled as a `wall-container` runner, the Compute screen still prompted `"This machine · Not attached · Attach this machine"` — and clicking it silently enrolled or re-enrolled the host on unisolated `wall-host`. Separately, operators can retire machines in Compute, but retired rows stay permanently in the machine pool with no way to delete them.

---

## 0. Core or plugin (Gate 3)

**Placement:** `Core` — both capabilities operate directly on Core's compute pool (`thermite_machines`, `ControlState.machines`, `local-host.ts`, `setup.sh`, `deploy/thermite`, `deploy/systemd/thermite-runner.service`, `ComputeView`, and `MachineDetailView`), which every Thermite deployment uses regardless of installed plugins ([`README.md`](../../README.md) §1, [`decisions.md`](../../decisions.md) §1).
- **Smallest `PluginApi` hook needed:** `None`. Plugins already subscribe to persisted domain events via `t.onEvent(type, handler)` (`PERSISTED_EVENT_TYPES` derives automatically from `DOMAIN_EVENT_TYPES`). Adding `"machine.deleted"` lets optional plugins such as `plugins/machinelearning-models` drop orphaned per-machine rows cleanly (`plugin-breaks.json: []`).
- **Idle cost when unused:** `0` background processes, `0` timers, `0` new DB tables or migrations (`CONTROL_TABLES` remains `32`), `0` new UI slots.

---

## 1. Research & prior art (Gate 2)

### Thermite today — Part A (Local Host Attach)

Inspected `setup.sh`, `join.sh`, `deploy/thermite`, `deploy/compose.yaml`, `deploy/systemd/thermite-runner.service`, `deploy/systemd/thermite-control.service`, `packages/runner/src/devices/index.ts`, `packages/runner/src/service.ts`, `packages/runner/src/wall/container.ts`, `packages/control/src/door/local-host.ts`, `packages/control/src/door/handlers.ts`, `packages/control/src/door/portal.ts`, `packages/ui/src/app/LocalRunnerCard.tsx`, `packages/ui/src/app/ComputeView.tsx`, and `packages/ui/src/app/Onboarding.tsx`:

1. **Four hardcoded `"host"` defaults silently force unisolated `wall-host`:**
   - `packages/runner/src/devices/index.ts:135-144` (`detectHostHardware`): always emits `wallMode: "host"`, never probing whether Docker or Podman is available.
   - `setup.sh:1352`: sets `local_wall="${THERMITE_LOCAL_WALL:-host}"` even though `setup.sh` preflight (`setup.sh:277-288`) guarantees Docker CE or Podman is installed on the host.
   - `packages/control/src/door/local-host.ts:392`: computes `const wall = parsed.data.wall ?? host?.wallMode ?? "host"` without checking the currently attached local machine's `wallPlugin`. If a local machine is already running `wall-container`, opening **Local limits** and clicking **Apply device limits** silently **downgrades** it to `wall-host`.
   - `deploy/thermite:817` (`cmd_enroll_local_runner`): defaults `local wall="${4:-host}"`.
   - `packages/control/src/door/portal.ts:651`: documents `{ devices: null, wall: "host" }` as the default sample payload.
   - Meanwhile, `docs/tutorials/install.md:110` already states that `setup.sh` installs *"An enrolled local host runner (`thermite-runner.service`) ready to execute isolated jobs."*

2. **Root cause of why `7ece266c` originally defaulted to `wall-host` — two real systemd bugs break `wall-container` on local hosts:**
   - **`PrivateTmp=yes` breaks container bind mounts:** `deploy/systemd/thermite-runner.service:18` and `deploy/systemd/thermite-control.service:13` both set `PrivateTmp=yes`. `packages/runner/src/wall/container.ts:1278` (`runSelfTest`) creates temporary `workspaceDir`/`scratchDir` directories under `os.tmpdir()` (`/tmp/thermite-wall-*`) and bind-mounts them into the container. Under `PrivateTmp=yes`, the runner writes inside its private `/tmp/systemd-private-*` mount namespace while host `dockerd` resolves `/tmp/...` on the real host `/tmp`, mounting an empty directory and breaking `wall-container` self-tests and jobs. By contrast, `packages/runner/src/service.ts:44` (`renderSystemdUnit`, used by `join.sh` on remote Linux runners) deliberately omits `PrivateTmp=yes`.
   - **Unprivileged `User=thermite` + `NoNewPrivileges=yes` cannot drive Docker or rootful/rootless Podman:**
     - `setup.sh:1139` creates `useradd --system --user-group --home-dir /var/lib/thermite --shell /usr/sbin/nologin thermite`, and `deploy/systemd/thermite-runner.service:10` runs as `User=thermite` with `NoNewPrivileges=yes`.
     - On Docker CE hosts, `thermite` is not in the `docker` group, so `/var/run/docker.sock` returns `EACCES`.
     - On Podman hosts, `setup.sh` runs Compose as rootful Podman (`thermite.service` runs as root); system user `thermite` has no `/etc/subuid` / `/etc/subgid` ranges, and `NoNewPrivileges=yes` blocks setuid `/usr/bin/newuidmap`, so rootless Podman fails immediately. `User=thermite` also lacks `Delegate=yes` (breaking cgroup v2 `--cpuset-cpus` pinning) and `video`/`render` groups (breaking AMD ROCm/Vulkan `/dev/kfd`, `/dev/dri`).
     - Notice that `deploy/compose.yaml` keeps the **Control** container strictly unprivileged (`user: "${THERMITE_UID}:${THERMITE_GID}"`) with **zero** `/var/run/docker.sock` or container engine mounts. Running `thermite-runner.service` with the same unit profile that `join.sh | sudo sh` already installs on every Linux runner (`renderSystemdUnit` with `KillMode=control-group`, `Delegate=yes`, `NoNewPrivileges=yes`, and no `PrivateTmp=yes`) preserves full privilege separation between Control and Runner while making `wall-container` work identically on Docker CE, rootful Podman, CUDA/ROCm/Vulkan GPUs, and cgroup v2 CPU pinning.
   - **Enrolling inside `thermite-control.service`:** `deploy/systemd/thermite-control.service` runs `thermite apply` → `cmd_enroll_local_runner` with `ProtectSystem=strict`, `PrivateTmp=yes`, and `ReadWritePaths=/opt/thermite /var/lib/thermite /etc/thermite ...`. Setting `TMPDIR="${runner_dir}/tmp"` (inside `/var/lib/thermite/runner/tmp`, which is on the real host filesystem and in `ReadWritePaths`) during `cmd_enroll_local_runner` lets `wall-container.selfTest()` bind-mount cleanly without weakening `thermite-control.service`'s `PrivateTmp=yes` or `ProtectSystem=strict` hardening.

3. **Fragile hostname-only matching orphans `local-host.json`:**
   - `packages/control/src/door/local-host.ts:294-305` (`findMatchingLocalMachines`) only matches non-retired machines where `m.name.toLowerCase() === host.hostname.toLowerCase()` (or a sole machine named `"local-host"`).
   - If the operator enrolls the Control host via `join.sh --wall container --name gpu-box-01` (custom name), or retires the default runner and rejoins under another label, `localHost.machine` becomes `null` permanently even though the host is online and verified.
   - Neither `setup.sh`, `deploy/thermite enroll-local-runner`, nor `join.sh` records the enrolled `machineId` back into `local-host.json`.

4. **Top-of-page Compute nag strip fires unconditionally whenever `attachedLocal` is `null`:**
   - `packages/ui/src/app/ComputeView.tsx:1194-1196`: `showLocalAttachStrip = Boolean(localHost?.available && (!attachedLocal || localPending) && !localLimitsOpen)`.
   - Even when the pool already has enrolled machines (or the operator intentionally uses remote GPU nodes, or enrolled the Control host under a custom name), Compute renders an un-dismissible `LocalRunnerCard` banner above the machine list on every visit.
   - Furthermore, `LocalRunnerCard.tsx` never shows which wall mode will be used, never passes `wall` to `machines.local_host_configure`, and uses a tight `15_000ms` poll timeout that can falsely expire during a first-time `alpine:3.20` self-test image pull (`wall-container.selfTest()`).

### Thermite today — Part B (Deleting Retired Machines)

Inspected `packages/core/src/api/actions.ts`, `packages/core/src/machine/{events,reduce,state}.ts`, `packages/core/src/bus/subjects.ts`, `packages/core/src/plugin/reactors.ts`, `packages/control/src/record/{migrations,writer}.ts`, `packages/control/src/door/handlers.ts`, `packages/control/src/runtime.ts`, `packages/control/src/plugins/thermy/src/door-bridge.ts`, `packages/control/src/plugins/notebooks/src/session-manager.ts`, `packages/control/src/plugins/dashboards/ui/client.mjs`, `plugins/machinelearning-models/src/{index,store}.ts`, `plugins/p2p-webrtc/src/index.ts`, `plugins/net-wireguard/src/index.ts`, `packages/ui/src/app/{ComputeView,MachineDetailView}.tsx`:

1. **No delete action exists — and `machines.retire` currently occupies `DELETE /v1/machines/:machineId`:**
   - `packages/core/src/api/actions.ts:5368-5374` defines `machines.retire` on `DELETE /v1/machines/:machineId`, while `machines.drain`, `machines.undrain`, and `machines.reverify` all use `POST /v1/machines/:machineId/{drain,undrain,reverify}`.
   - `machines.retire` (`handlers.ts:2152-2180`) sets `status = 'retired'` in `ControlState.machines` and `thermite_machines`, cancels active jobs, deletes the JetStream runner consumer, and revokes NATS runner credentials (`syncRunners()`). The retired row remains in `thermite_machines` and `machines.list` forever.
   - Only one test in the repository (`packages/core/tests/api.test.ts:1831`) hardcodes `DELETE /v1/machines/`; `ThermiteClient`, `thermite` CLI, MCP, Portal, and Web UI all derive routes automatically from `CORE_ACTIONS`.

2. **Zero foreign-key constraints block deleting a retired row from `thermite_machines`:**
   - Verified across `packages/control/src/record/migrations.ts`: `thermite_events`, `thermite_join_tokens` (`consumed_by_machine_id`), `thermite_log_streams`, `thermite_log_chunks`, `thermite_metric_samples`, and `thermite_audit` store plain `machine_id TEXT` with **no** foreign keys referencing `thermite_machines`.
   - `ControlRecord` (`packages/control/src/record/writer.ts:159-165`) already implements `p.op === "delete"` (`DELETE FROM thermite_projections WHERE table_name = $1 AND id = $2`), and `diffProjections` (`packages/core/src/machine/state.ts:284-309`) already emits `deleteOp("machines", id)` whenever a key is removed from `ControlState.machines`!
   - `eventToSubject` (`packages/core/src/bus/subjects.ts:81`) automatically routes any `MEv` event (including `machine.deleted`) to `t.machine.<machineId>.ev.machine_deleted`.
   - Because `thermite_events` replays in strict `seq ASC` order, historical `job.dispatched` / `job.finished` events replay while `state.machines[machineId]` still exists, and `machine.deleted` removes `state.machines[machineId]` cleanly at the later `seq` without mutating historical `state.jobs` or `state.attempts`.
   - `dashboards/ui/client.mjs:285` already falls back gracefully to raw `machine_id` when a machine is absent from `machineNameById`.

3. **Plugin & runtime cleanup points verified:**
   - `plugins/machinelearning-models`: `plugin_machinelearning_models.machine_models` stores rows keyed by `(machine_id, slug)`. Without subscribing to `machine.deleted`, `ml.models.list` would retain ghost presence rows for deleted machines. Adding `t.onEvent("machine.deleted", ...)` removes them cleanly (`DELETE FROM plugin_machinelearning_models.machine_models WHERE machine_id = $1`).
   - `plugins/p2p-webrtc`: already revokes peers and closes active sessions on `machine.status_changed(retired)`.
   - `packages/control/src/plugins/notebooks`: already disconnects sessions on `machine.status_changed(retired)`.
   - `packages/control/src/runtime.ts`: holds in-memory `machineTransports`, `probedMachines`, `probedTopologyKeys`, `bootPreexistingMachineIds`, and `selfTestJobs` maps that should drop `machineId` on `machine.deleted`.
   - `packages/control/src/runtime.ts:12122-12141` (boot reconciliation): iterates `thermite_machines` and updates rows present in `bootState.machines`; rows absent from `bootState.machines` are skipped (safe for both deleted machines and direct-DB test fixtures).

4. **UI dead-end on retired machines:**
   - In `ComputeView.tsx:1605-1650`, retired machines show only `"View details"` in their row menu.
   - In `MachineDetailView.tsx:730-755`, when `machine.status === "retired"`, `Reverify` is disabled and `lifecycleLines` is empty — leaving zero lifecycle actions on the page.

### Prior art & spikes
- **Prior art:** Kubernetes node lifecycle (`cordon`/`drain` → `delete` separated from admission credentials), Docker/GitHub Actions self-hosted runner removal (revoke credentials first, then delete stale runner record while keeping job audit logs intact), and Thermite's own `renderSystemdUnit` (`packages/runner/src/service.ts`) + `ControlState` projection-delete machinery (`packages/core/src/machine/state.ts:276`). No new external libraries or papers adopted.
- **Not yet tested in this planning step:** Live systemd `wall-container` enrollment on both a fresh Docker CE host and a fresh rootful Podman host (covered in Gate 6 Human Checks + shell/integration tests).

---

## 2. Key takeaways

1. **Make `wall-container` the real default for local attach, not cosmetic copy:** Fixing `deploy/systemd/thermite-runner.service`, `TMPDIR` in `cmd_enroll_local_runner`, `detectHostHardware`, `setup.sh`, `deploy/thermite`, and `local-host.ts` fixes the actual root cause so 1-click local attach runs real isolated containers out of the box on Linux (with `wall-host` remaining an explicit opt-in with an honest `UNISOLATED_HOST` notice, or automatic default only where no container engine exists such as macOS).
2. **Match by `machineId` first, and remove the Compute nag banner once a pool exists:** Recording `machineId` + `wallMode` in `local-host.json` fixes custom-named local runners; moving unattached local attach out of the top of Compute into **Add machine → This machine** once `machines.length > 0` eliminates nagging even on pre-upgrade hosts or Control-only servers, while keeping 1-click attach front-and-center in Onboarding and empty Compute.
3. **Preserve wall mode on device-limit edits:** `configureLocalHost` and `LocalRunnerCard` must default to the existing local machine's `wallPlugin` (or `"container"` when an engine is detected) so restricting GPUs never silently downgrades `wall-container` → `wall-host`.
4. **Two-step retire → delete with full replay safety:** Requiring `status === "retired"` (and `0` active jobs) before `machines.delete` guarantees NATS credentials and P2P/notebook sessions are already revoked, keeps `thermite_events` replay deterministic via `machine.deleted`, cleans `thermite_machines` + `thermite_projections` + `plugin_machinelearning_models.machine_models`, and preserves 100% of historical run/attempt/log/telemetry records.

---

## 3. Contract, UX & implementation

### `core/api` actions & `PolicyGrant` (Gate 3 — Surface Parity)

| `ActionDef` name | HTTP / MCP / CLI | `PolicyGrant` capability | Idempotent? |
| --- | --- | --- | --- |
| `machines.retire` *(Decision 3a route alignment)* | `POST /v1/machines/:machineId/retire` · `machines_retire` · `thermite machines retire` | `compute:manage` | Yes (destructive) |
| `machines.delete` *(+1 `CORE_ACTIONS`: `96 → 97`, Decision 3a)* | `DELETE /v1/machines/:machineId` · `machines_delete` · `thermite machines delete` | `compute:manage` | No (`404` once deleted; `409` if not retired) |
| `machines.local_host_get` *(additive output fields)* | `GET /v1/machines/local-host` · `machines_local_host_get` · `thermite machines local-host-get` | `compute:read` | Yes (read-only) |
| `machines.local_host_configure` *(wall-preserving semantics)* | `POST /v1/machines/local-host/configure` · `machines_local_host_configure` · `thermite machines local-host-configure` | `compute:manage` | No (queues host action) |

- **Additive schema fields (`packages/core/src/api/actions.ts`, depth-3 `.describe(...)`):**
  - `LocalHostInfoS`: add optional `containerEngine: e(["docker", "podman"]).nullable().optional()` and optional `machineId: s.max(128).optional()`.
  - `machines.delete` input: `{ machineId: id.describe("Retired compute machine identifier to permanently remove.") }` (plus optional `reason` if desired for audit notes).
  - `machines.delete` output: `{ machineId: s, deleted: lit(true), deletedAt: s }`.
- **Domain event (`packages/core/src/machine/events.ts` & `reduce.ts`):**
  - Add `"machine.deleted"` to `DOMAIN_EVENT_TYPES` and `MEv<"machine.deleted", { reason?: string; actor?: ActorRef }>` to `DomainEvent`.
  - Pure reducer guard: only deletes `s.machines[e.machineId]` when `m.status === "retired"` and zero non-finished jobs reference `e.machineId`; emits `deleteOp("machines", e.machineId)` automatically via `diffProjections`.
- **Agent wall check:** Internal `run_worker` and `run_advisor` principals remain structurally blocked (`403 FORBIDDEN`) across Door, REST, MCP, and plugin routes regardless of grant. `machines.local_host_configure` stays in `THERMY_ALWAYS_MANDATORY_HOLD_ACTIONS`; `machines.delete` is added to `THERMY_ALWAYS_MANDATORY_HOLD_ACTIONS` (Decision 4a — always requires explicit per-call human approval even in `yolo`/`auto`, and stays blocked in autonomous background briefings).

### UX & IA check (Gate 4)

- **Nav / plugin slot:** Existing Core `Compute` (`#/compute`, `#/compute/:machineId`) and `Onboarding` Step 3 (`#/onboarding`). `0` new nav items, `0` new plugin slots.
- **Clutter & subtraction:**
  - **Removes** the unrequested top-of-page `This machine · Not attached` nag strip on Compute whenever `machines.length > 0` (kept only when `machines.length === 0`, during active `localPending` attach progress, or on Onboarding Step 3).
  - **Moves** 1-click local host attach into the existing **Add machine** dialog (`ComputeView.tsx`) as a clean `"This machine"` option inside the enrollment mode segmented control whenever `localHost?.available && !attachedLocal` — keeping 1-click attach always 1 click away without cluttering the machine table.
  - **Clarifies** `LocalRunnerCard`: adds a compact **Execution wall** selector (defaulting to **Container wall** with detected engine label `docker` / `podman` when available; showing a flat 1px `tone="needs"` `M.Callout` with the exact `UNISOLATED_HOST` boundary notice only when **Host wall** is selected or no container engine exists), never downgrading `wall-container` on device-limit updates, and raising attach poll timeout from `15s` to `45s` for first-time `alpine:3.20` pull.
  - **Adds** **Delete** (`Trash2Icon`, `red: true`) to the Compute row overflow menu for `status === "retired"` machines and a direct **Delete machine** action button in `MachineDetailView` header when `machine.status === "retired"`, backed by `M.Confirm` explicitly explaining that past run, attempt, event, and log history is preserved, then navigating back to `#/compute` after deletion.
  - **Magnesium compliance:** `0` colored static left borders, tight `4px/6px/8px` geometry, flat `1px` hairlines, zero raw `<select>`/`<input type="checkbox">`, zero hardcoded plugin names.
- **One home, one word:**
  - **Retire** = stop scheduling, revoke runner credentials, keep record visible as `Retired`.
  - **Delete** = permanently remove a retired machine record from Compute (preserving run/log history).
  - **Local limits** = adjust device allowlist or wall mode on an already-attached local host.
  - **This machine** = 1-click local host attach (in Onboarding, empty Compute, and **Add machine**).
- **Real-app browser verification:** Direct-to-build approved by owner (`2026-12-31`); verified in headless Chromium at `1440px` and `390px` in Light & Dark covering: (1) empty Compute + Onboarding Step 3 with 1-click `wall-container` attach and explicit `wall-host` warning toggle, (2) enrolled lab pool with zero top nag strip, **Add machine → This machine** tab, and **Local limits** preserving `wall-container`, and (3) retired machine row **Delete** menu, `MachineDetailView` **Delete machine** button, confirmation modal, and redirect to `#/compute`.

### Files, schema & cut line

| Package / path | Change | Est. LOC |
| --- | --- | ---: |
| `packages/core/src/machine/{events,reduce}.ts` | Add `machine.deleted` persisted event + pure retired-only reducer delete | `~25` |
| `packages/core/src/api/actions.ts` | Add `machines.delete` (`DELETE /v1/machines/:machineId`), move `machines.retire` to `POST /v1/machines/:machineId/retire` (Decision 3a), add optional `containerEngine` & `machineId` to `LocalHostInfoS` | `~40` |
| `packages/runner/src/devices/index.ts` | Probe host container engine (`docker`/`podman`) in `detectHostHardware`; default Linux `wallMode` to `"container"` when engine present | `~35` |
| `packages/control/src/door/local-host.ts` | Read/match `machineId` before hostname; preserve attached machine's `wallPlugin`; default to `"container"` when engine present | `~55` |
| `packages/control/src/door/{handlers,portal}.ts`, `packages/control/src/runtime.ts` | Implement `machines.delete` handler (retired + 0 active jobs → `machine.deleted` + `DELETE FROM thermite_machines` + runtime map cleanup) + Portal samples | `~65` |
| `packages/control/src/plugins/thermy/src/door-bridge.ts` | Add `machines.delete` to `THERMY_ALWAYS_MANDATORY_HOLD_ACTIONS` (Decision 4a) | `~20` |
| `plugins/machinelearning-models/src/{index,store}.ts` | Clean `machine_models` rows on `machine.deleted` event | `~15` |
| `deploy/systemd/thermite-runner.service`, `setup.sh`, `deploy/thermite`, `join.sh` | Rootful container-capable runner unit matching `join.sh` parity (`Delegate=yes`, no `PrivateTmp=yes`, Decision 1a); `TMPDIR="${runner_dir}/tmp"` in `cmd_enroll_local_runner`; default `wall=container`; persist `machineId` + `wallMode` in `local-host.json`; fail-fast legacy unit check | `~85` |
| `packages/ui/src/app/{LocalRunnerCard,ComputeView,MachineDetailView,api}.tsx`, `packages/ui/src/mockup/mock-control.ts` | Wall mode display/selector + `UNISOLATED_HOST` notice + 45s poll in `LocalRunnerCard`; remove Compute nag when pool non-empty + add **This machine** tab in **Add machine** (Decision 2a); **Delete** flow for retired machines + `mock-control.ts` parity | `~210` |
| **Total estimated production delta** | *(excludes unit/integration tests and generated docs)* | **`~550` (`<= 680` bound)** |

- **Schema / migrations:** `None` (`CONTROL_TABLES` stays `32`; `plugin-breaks.json: []`).
- **Not in this phase:** Bulk multi-select machine delete, renaming an already-enrolled machine in-place, auto-deleting historical logs/metrics/attempts on machine delete, or auto-rewriting `/etc/systemd/system/thermite-runner.service` from inside `ProtectSystem=strict` `thermite-control.service`.
- **Cut order if LOC bound is pressured:** Drop `join.sh` best-effort `local-host.json` `machineId` backfill first (Compute no longer nags once any machine is enrolled anyway); keep `wall-container` default, `wallPlugin` preservation, `thermite-runner.service` fix, non-nagging Compute IA, and full `machines.delete` parity.

### Docs, Screenshots & Registries Impact

| Surface | Impact (`None` if N/A) |
| --- | --- |
| **Canonical Guides (`docs/`)** | `docs/tutorials/install.md` (note `wall-container` default for local runner), `docs/how-to/add-a-runner.md` (add **Delete a retired machine** alongside drain/retire, update `machines.retire`/`machines.delete` CLI examples), `docs/how-to/allocate-compute-and-gpu-pools.md` (§7 **This machine** moved to **Add machine** / **Local limits** with `wall-container` default & explicit `wall-host` opt-in), `docs/how-to/backup-update-and-operate.md` (note re-running `setup.sh` if upgrading a pre-`alpha.5` local `thermite-runner.service` unit for `wall-container`), `docs/how-to/troubleshoot.md` (legacy unit error remediation), `docs/index.md` (`add-a-runner` blurb). |
| **Package & Plugin `README.md`s** | `packages/ui/README.md` (Compute delete + local attach description), `packages/runner/README.md` (`detectHostHardware` container engine detection), `packages/control/src/plugins/thermy/README.md` (`machines.delete` mandatory-hold policy), `plugins/machinelearning-models/README.md` (optional note on retired/deleted cleanup). |
| **Portal & Thermy Manifest (`docs/manifest.json`)** | Update `add-a-runner` description to mention deleting retired machines. |
| **Screenshots (`docs/assets/screenshots/`)** | Regenerate `compute-add-machine` (and `compute-list` if affected) via `npm run docs:screenshots -- --filter compute` if visual layout changes. |
| **Registries & API Docs** | Run `npm run docs:generate` (`docs/reference/api-mcp-cli.md`) and `npm run build:website` (updates `/api/machines/delete/`, `/api/machines/retire/`, `/api/openapi.json`, `/api/catalog.json`). `npm run registries:generate -- --check` verified unchanged. |

---

## 4. Checklist (Gate 6)

**M1. Core logic / contract**
- [x] Pure Sans-I/O reducer tests prove `machine.deleted` removes a retired machine with `0` active jobs, emits `deleteOp("machines", id)`, no-ops on non-retired or active-job machines, and replays identically from `thermite_events` without disturbing historical `jobs` / `attempts`.
- [x] Unified `core/api` parity verified across REST, policy-filtered MCP, `ThermiteClient`, and CLI (`machines.delete`, `machines.retire`, `machines.local_host_get`, `machines.local_host_configure`); `run_worker` / `run_advisor` stay `403 FORBIDDEN`.
- [x] `detectHostHardware` and `local-host.ts` unit tests prove `wall-container` default when Docker/Podman exists, `wall-host` fallback when absent, `machineId`-first matching (immune to custom `--name`), and zero silent downgrade of `wall-container` → `wall-host` on device-limit edits.

**M2. Integration, UI & docs**
- [x] Control + plugin integration tests prove `machines.delete` returns `409 CONFLICT` on active/draining/offline machines, deletes retired machines from `thermite_machines` + `thermite_projections` + `plugin_machinelearning_models.machine_models`, preserves `thermite_events`/`thermite_log_streams`/`thermite_metric_samples`, and returns `404 NOT_FOUND` on subsequent delete; shell tests (`packages/cli/tests/deploy.test.ts` + `bash -n setup.sh deploy/thermite && sh -n join.sh`) verify `wall=container` default, `TMPDIR`, `machineId` writeback, and legacy-unit fail-fast check.
- [x] Real browser check in Chromium at `1440px` & `390px` in Light and Dark modes across `#/compute`, `#/compute/:machineId`, **Add machine** dialog, **Local limits** dialog, and `#/onboarding`: `0` console errors, `0` failed requests, `0px` horizontal overflow (including `0px` segmented-control clipping at `390x844` on Onboarding Step 3 and Add machine), and verified `wall-host` warning + retired delete confirmation & redirect.
- [x] Full check pipeline passes: `npm run check -- --all`, `bash -n setup.sh deploy/thermite && sh -n join.sh`, `node scripts/checks/public.mjs --untracked` (`0` hits).
- [x] Generated API, MCP & CLI reference (`npm run docs:generate -- --check`), registries (`npm run registries:generate -- --check`), structural docs (`npm run check:docs`), and website build (`npm run build:website`) all pass.
- [x] Affected screenshots checked (`docs/assets/screenshots/compute-add-machine-{light,dark}.webp` are driven by `dev:portal`, which runs without `local-host.json` or retired machines, so zero visual delta occurred; byte budgets and `0` orphans verified by `npm run check:docs`).
- [x] Canonical `docs/`, `docs/manifest.json`, and affected package/plugin `README.md` files updated in the same commit.
- [x] Fresh subagent docs review completed against the phase diff with all findings resolved.
- [x] `REQ-201` and `REQ-202` added and marked `Implemented` in [`docs/plan/v1/requirements.md`](../../requirements.md).

**Human checks (owner runs before moving to `phases/_completed/`)**
- [ ] Fresh Linux host with **rootless Podman** (or another container engine reachable as `thermite-runner`): run `setup.sh`, verify local runner auto-enrolls on `wall-container` (`wallPassed: true`), open Compute, confirm **no** `"This machine · Not attached"` banner appears, open **Local limits**, restrict one device, apply, and confirm it stays on `wall-container` (also verifying Control-triggered `thermite apply` → `enroll-local-runner --wall container` under `thermite-control.service`'s `NoNewPrivileges=yes` / `ProtectSystem=strict`). On a **rootful Docker-only** Linux host (where `REQ-196` intentionally keeps `thermite-runner` out of the `docker` group), confirm honest fallback to `wall-host` (`UNISOLATED_HOST · boundary: app`).
- [ ] On a host with an already-enrolled custom-named `wall-container` runner: confirm Compute shows zero top-of-page local attach nag banner, **Local limits** preserves both `wall-container` and the custom runner name, and **Add machine** still offers 1-click **This machine** if detached.
- [ ] Retire a test machine in Compute, delete it from either the Compute row menu or Machine Detail header, refresh the page, verify it stays gone while its past run/log history remains viewable, and verify `ml.models.list` shows no ghost entries for that machine ID.

---

## 5. Open questions & Owner Sign-Off (Gate 5 — Locked)

1. **Systemd user model for the local host `thermite-runner.service` (`wall-container`)?** → **Locked: Option 1a (reconciled with `REQ-196` / `boundry-fixes` `2e766a99`)** — originally planned to match rootful `join.sh | sudo sh` parity, then reconciled at Gate 6 because `boundry-fixes` (`2e766a99`) landed dedicated `User=thermite-runner` privilege separation (`/var/lib/thermite-runner` `0700`, `/etc/thermite/runner.env` `0600 root:root`, rootless Podman `subuid`/`subgid`/`linger`/`Delegate=yes`, `PrivateTmp=yes`) right before this build. `REQ-196` privilege separation was preserved 100% intact (never reverting `thermite-runner.service` to root or dropping `PrivateTmp=yes`); instead, `write_local_runner_service_unit`, `setup.sh`, and `cmd_enroll_local_runner` configure `TMPDIR=/var/lib/thermite-runner/tmp` (`0700 thermite-runner:thermite-runner`) so container bind mounts succeed cleanly under `PrivateTmp=yes` and `ProtectSystem=strict`, while failing fast before consuming a join token with `sudo thermite upgrade-local-runner` guidance if an older `User=thermite` or `NoNewPrivileges=yes` unit is present.
2. **Where should 1-click `"This machine"` attach live once at least one machine is already enrolled in Compute?** → **Locked: Option 2a** — prominent on Onboarding Step 3 and empty Compute (`0` machines); once `>= 1` machine is enrolled, hide the top banner and place 1-click **This machine** inside **Add machine** (keeping the quiet **Local limits** subbar trigger once attached).
3. **REST route alignment for `machines.retire` vs. `machines.delete`?** → **Locked: Option 3a** — move `machines.retire` to `POST /v1/machines/:machineId/retire` and assign `DELETE /v1/machines/:machineId` to `machines.delete`.
4. **Thermy tool access for `machines.delete`?** → **Locked: Option 4a** — expose `thermite_machines_delete` to interactive chats under `THERMY_ALWAYS_MANDATORY_HOLD_ACTIONS` (explicit per-call human **Allow once** / **Deny** required even in `yolo`/`auto`; blocked in autonomous background briefings).

- **Owner Sign-Off:** `[x] Approved to build` — Owner: repo owner · Date: `2026-12-31` · Decisions locked: `1a · 2a · 3a · 4a` (direct to Gate 6 build).

---

## What the build changed

*Gate 6 implementation, independent code/security review, headless Chromium QA (`1440px`/`390px` Light & Dark), and fresh docs review completed on `v1/alpha.5` (`2026-12-31`). Kept unarchived in `docs/plan/v1/phases/local-host-container-attach-and-machine-delete.md` pending owner Human Checks before `git mv` to `docs/plan/v1/phases/_completed/local-host-container-attach-and-machine-delete.md`.*

- **Commit stack on `v1/alpha.5` (`2e766a99..HEAD`):**
  - `4bda2331` `feat(core,control,thermy,ml-models): add retired machine deletion and wall-preserving local-host attach`
  - `2ec69592` `feat(runner,deploy): probe container engine in detectHostHardware, fix PrivateTmp TMPDIR, persist local-host machineId, and fail fast on legacy runner units`
  - `a644f82e` `feat(ui): add local-host container wall selector, quiet Compute attach, and retired machine deletion`
  - `096e381c` `fix(cli,thermy,control): align detect-devices wallMode test, docs-check action count (156), and Thermy Door tool 64 KiB budget`
  - `d071941d` `docs: sync API reference, guides, READMEs, REQ-201..202, and phase doc for local container attach and retired machine deletion`
  - `68d2ca3d` `fix(compute,deploy,ui,docs): resolve Gate 6 review findings for local-host attach and machine delete`
  - *(+ final surgical Gate 6 fix commit ordering `disp("machine.deleted")` before `DELETE FROM thermite_machines ... RETURNING`, gating `existingCustomName` on `MACHINE_NAME_RE`, and syncing Compute UI label copy)*
- **Plan vs. built deltas:**
  - **Reconciled Decision 1a with `REQ-196` (`boundry-fixes`, `2e766a99`):** Right before Gate 6, `boundry-fixes` landed dedicated `User=thermite-runner` OS privilege separation (`/var/lib/thermite-runner` `0700`, `/etc/thermite/runner.env`, rootless Podman `subuid`/`subgid`/`linger`/`Delegate=yes`, `PrivateTmp=yes`). Rather than reverting `thermite-runner.service` to root or removing `PrivateTmp=yes`, the build preserved `REQ-196` 100% intact and resolved the `PrivateTmp=yes` bind-mount bug cleanly by setting `TMPDIR=/var/lib/thermite-runner/tmp` (`0700 thermite-runner:thermite-runner`, created/cleaned/`chmod`ed strictly as `thermite-runner`) in `thermite-runner.service`, `setup.sh`, and `cmd_enroll_local_runner`, with a fail-fast legacy unit check directing `sudo thermite upgrade-local-runner --wall container` whenever explicit `wall-container` is requested against a `User=thermite` or `NoNewPrivileges=yes` unit.
  - **Requirement ID renumbering (`REQ-196`/`197` → `REQ-201`/`202`):** Because `boundry-fixes` (`2e766a99`) claimed `REQ-196`–`REQ-200`, this phase is recorded under §5.46 as `REQ-201` (Part A) and `REQ-202` (Part B) in `docs/plan/v1/requirements.md`.
  - **Thermy Door tool schema budget (`096e381c`):** Adding `machines.delete` pushed serialized Thermy Door tool schemas to `65,765 B` (`> 64 KiB`); tightening `THERMY_PROP_DESC_MAX_CHARS` from `48` to `40` in `packages/control/src/plugins/thermy/src/door-bridge.ts` kept the full catalog strictly `<= 64 KiB`.
  - **Locked Gate 5 invariants honored (`2a · 3a · 4a` + `REQ-196`-safe `1a`):** `CORE_ACTIONS` `96 → 97` (`+1` `machines.delete`), `0` Core SQL migrations (`CONTROL_TABLES = 32`), `0` new `PLUGIN_UI_SLOTS` (`14`), `0` new runtime npm dependencies, `plugin-breaks.json: []`.
- **Actual LOC vs. bound (`git diff --numstat 2e766a99..HEAD`):**
  - **Runtime prod (`18` files, excl. `mock-control.ts`):** `+801 / -150` (**net `+651` LOC**, cleanly within the `<= 680` bound): Backend `+198/-20` (net `+178`), Runner `+66/-6` (net `+60`), UI app `+280/-54` (net `+226`), Deploy scripts `+257/-70` (net `+187`, deduplicating `local-host.json` metadata sync from `setup.sh` into `deploy/thermite` while retaining `join.sh` best-effort sync).
  - **Mockup control (`1` file):** `packages/ui/src/mockup/mock-control.ts` `+178 / -13` (net `+165`).
  - **Tests (`27` files):** `+2,512 / -38` (net `+2,474`).
- **Not tested / follow-ups:**
  - Live systemd `wall-container` enrollment on a **rootless Podman** Linux host (specifically verifying both `setup.sh` auto-enrollment AND Control-triggered `thermite apply` → `cmd_enroll_local_runner --wall container` while `thermite-control.service` retains `NoNewPrivileges=yes` and omits `-/run/user` from `ReadWritePaths` per `REQ-196`), plus clean `wall-host` fallback on a rootful Docker-only Linux host, remain in **Human checks** above for owner verification prior to archiving to `docs/plan/v1/phases/_completed/`.
