---
title: Troubleshoot Thermite Control, runners, and runs
description: Diagnose and resolve runner join, NAT/Tailscale/CDI, wall.selfTest(), Disallowed editable path(s), build_loop, compaction/tool-loop and allLanesPaused lane stalls, model_not_found, RUNNER_UPGRADE_REQUIRED, runner artifact provider, and Thermy offlineMode issues.
diataxis: how-to
---

Use this symptom-to-fix checklist when a runner fails to join or pass its wall self-test, a run pauses on a blocker or model error, a notebook rejects an older runner, or Thermy reports offline mode.

**Prerequisites:** Access to the Control Web UI or `thermite` CLI, plus shell access on the affected runner host for hardware or container diagnostics.

## Runner join, NAT, Tailscale, and CDI GPU issues

### Symptom: WebRTC P2P join stalls or times out across networks

- **Cause:** Strict symmetric NAT or blocked outbound UDP prevents ICE direct peer-to-peer hole punching. Thermite never falls back to a Thermite-hosted data/TURN relay.
- **Fix:**
  1. Verify Control's saved endpoints in **Setup › P2P Runners** (`GET /v1/p2p/status`) include a reachable LAN, reverse-proxy HTTPS (`wss://<control>/nats`), Tailscale, or WireGuard URL.
  2. Re-run join with an explicit private transport under your control:
     ```sh
     # Prefer Direct WSS/TLS, Tailscale, or WireGuard
     thermite join --pair <pairToken> --via direct
     thermite join --pair <pairToken> --via tailscale
     thermite join --pair <pairToken> --via wireguard

     # Or supply your own TURN relay when UDP hole punching is blocked
     thermite join --pair <pairToken> --turn turns:turn.example:5349
     ```
  3. On non-root hosts without `CAP_NET_ADMIN`, use Tailscale userspace networking (`tailscaled -tun=userspace-networking`) or Direct WSS instead of kernel WireGuard. See [Add a runner](add-a-runner.md).

### Symptom: GPU not detected or container jobs cannot access NVIDIA, ROCm, or Vulkan devices

- **Cause:** Missing NVIDIA CDI specification (`/etc/cdi/nvidia.yaml`), missing Linux `video`/`render` group membership for the runner service user, or unbundled optional device plugin.
- **Fix:**
  1. Run the runner device probe directly on the target host:
     ```sh
     thermite detect-devices --json
     ```
  2. For NVIDIA GPUs under Podman/Docker container walls, generate the CDI specification and verify it exists:
     ```sh
     sudo nvidia-ctk cdi generate --output=/etc/cdi/nvidia.yaml
     ls -la /etc/cdi/nvidia.yaml
     ```
  3. For AMD ROCm (`/dev/kfd`, `/dev/dri`) or Vulkan devices, ensure the runner user (`thermite-runner` on `setup.sh` Linux hosts) belongs to the `video` and `render` groups and restart `thermite-runner.service` (`sudo thermite upgrade-local-runner` configures `video`/`render` automatically on the Control host).
  4. On Apple Silicon macOS, use native `--wall host` (default on macOS `join.sh`) so `device-metal` accesses Metal/MLX directly without Linux container limitations.

### Symptom: `device-cuda` `selfTest()` reports `cdi_version: incompatible (... with podman 4.9.x)` or Podman fails to parse `/etc/cdi/nvidia.yaml`

- **Cause:** Newer `nvidia-ctk` releases emit NVIDIA CDI specs with `cdiVersion: 0.8.0` or `1.0.0` (and `additionalGids:` entries from CDI `>= 0.6.0`), while Podman `< 5.0` (such as Podman `4.9.3` on Ubuntu 24.04) rejects CDI `>= 0.7.0` unconditionally and rejects `additionalGids` at any CDI version. Because `nvidia-ctk cdi list` still succeeds on those specs, the mismatch surfaces either in `device-cuda` `selfTest()` (`cdi_version`) or at container launch.
- **Fix:** Apply one of the following on the runner host and restart `thermite-runner.service`:
  1. **Downgrade `/etc/cdi/nvidia.yaml` for Podman `4.9.x`:** Edit `/etc/cdi/nvidia.yaml` to set `cdiVersion: 0.5.0` and remove any `additionalGids:` blocks, then confirm `nvidia-ctk cdi list` still lists `nvidia.com/gpu=` entries (re-apply after any future `nvidia-ctk cdi generate` run).
  2. **Upgrade Podman to `>= 5.0`:** Podman `5.0+` supports CDI `>= 0.7.0` and `additionalGids` natively.
  3. **Use Docker instead of Podman:** On hosts where Docker is configured for the runner user and Podman is not active on `PATH`, the runner's `wall-container` automatically selects Docker, which supports CDI `>= 0.7.0` and `additionalGids`.

## `wall.selfTest()` failures

### Symptom: `missing: git binary not found on runner host`

- **Cause:** Both `wall-container` and `wall-host` probe `git --version` during `selfTest()` because runners fetch candidate commits via Control's read-only Git Smart HTTP mirror.
- **Fix:** Install `git` on the runner host (`apt install git`, `dnf install git`, or Xcode Command Line Tools on macOS) and re-run `thermite join` or restart `thermite-runner.service`.

### Symptom: Local attach fails with `Container wall requires upgrading thermite-runner.service`

- **Cause:** Explicit `wall-container` enrollment was requested on a host whose existing `/etc/systemd/system/thermite-runner.service` unit still contains legacy `User=thermite` or `NoNewPrivileges=yes`. Because `thermite-control.service` runs under `ProtectSystem=strict`, Control refuses to rewrite host systemd units automatically and fails fast before consuming a join token.
- **Fix:** Run the explicit host migration command with `--wall container` once on the Control host (once rootless containers are reachable as `thermite-runner`), then retry attaching or configuring the local runner:
  ```sh
  sudo thermite upgrade-local-runner --wall container
  ```
  Plain `sudo thermite upgrade-local-runner` preserves `wall-host` (`NoNewPrivileges=yes`) when `/var/lib/thermite-runner/runner.json` already specifies `"wallPlugin": "wall-host"`. Passing `--wall container` migrates any legacy `User=thermite` state, provisions `/var/lib/thermite-runner/tmp` (`TMPDIR`) and rootless Podman prerequisites, and writes the container-capable `thermite-runner.service` unit (`Delegate=yes`, `TMPDIR=/var/lib/thermite-runner/tmp`, without `NoNewPrivileges=yes`).

### Symptom: `wall-container` fails `selfTest()` with engine, `subuid`, or permission errors

- **Cause:** Podman or Docker is unreachable under the active runner UID (`podman info` / `docker info` fails), rootless Podman `subuid`/`subgid`, user linger, `XDG_RUNTIME_DIR`, or systemd `Delegate=yes` is missing, `NoNewPrivileges=yes` is blocking `newuidmap`/`newgidmap`, the host runs Docker-only (where `thermite-runner` is intentionally kept out of the host-root-equivalent `docker` group), or the default wall image (`docker.io/library/alpine:3.20`) cannot be pulled.
- **Fix:**
  1. On a `setup.sh` Linux Control host, run `sudo thermite upgrade-local-runner --wall container` (or `sudo thermite upgrade-local-runner` on an existing container-wall unit) to provision the `thermite-runner` user, `/var/lib/thermite-runner` (`0700`), `/etc/subuid` and `/etc/subgid`, `loginctl enable-linger thermite-runner`, `TMPDIR=/var/lib/thermite-runner/tmp`, `Delegate=yes` (omitting `NoNewPrivileges=yes` only when `--wall container` is active), and `video`/`render` groups.
  2. Verify `podman info` succeeds as the runner user (`sudo -u thermite-runner env XDG_RUNTIME_DIR="/run/user/$(id -u thermite-runner)" podman info`) and inspect `systemctl status thermite-runner.service` and `journalctl -u thermite-runner.service -n 50`.
  3. Pre-pull the base wall image on restricted networks (`podman pull docker.io/library/alpine:3.20`) or set a local mirror image.
  4. On Docker-only Linux hosts without rootless Podman (or bare-metal macOS Apple Silicon), `setup.sh` and **Attach this machine** automatically fall back to `--wall host` (still running under dedicated `User=thermite-runner` on Linux). To enroll manually with host execution, pass `--wall host`. Note that `wall-host` honestly reports `boundary: "app"` and `unisolated_host` probes, scrubs host env, enforces `-pgid` cleanup, and refuses hidden judge inputs by default.

### Symptom: `FORBIDDEN` refusing hidden judge inputs on a `wall-host` runner

- **Cause:** Both Control and Runner refuse `judge.hidden.repo`, `judge.hidden.mounts`, and hidden files on `wall-host` (`boundary: "app"`) by default so untrusted host-level runs cannot inspect held-out assets.
- **Fix:**
  1. **Recommended:** Run hidden-input campaigns on a `wall-container` runner (Control automatically prefers isolated runners ahead of `wall-host` on mixed clusters).
  2. **Explicit opt-in (trusted single-user host only):** Set `"runtimePolicy": { "allowHostHiddenInputs": true }` inside the runner's local `runner.json` (`/var/lib/thermite-runner/runner.json` on a `setup.sh` Control host, or `/var/lib/thermite/runner/runner.json` on standalone runners) and restart `thermite-runner.service`. This is intentionally a runner-local host setting, never a campaign YAML field.

### Symptom: Unpinned campaign waits for compute even though a `wall-host` machine is idle

- **Cause:** Mixed-cluster non-spillover excludes `wall-host` runners whenever at least one container-, OS-, or microVM-isolated runner matches the campaign's `device` pool, even if the isolated runners are currently busy.
- **Fix:** Wait for an isolated runner slot to free up, add another container runner, or explicitly pin the `wall-host` machine in `thermite.yaml` via `resources.machine_id`, `resources.machines[].machine_id`, or `resources.pools[].machine_id`.

### Symptom: `FORBIDDEN` local Git path or `git-sync` local push rejected

- **Cause:** Control's `assertSafeLocalGitPath` blocks any local Git path or `file://` URL (including symlinks and `objects/info/alternates`) resolving inside Control `dataDir`, `/var/lib/thermite`, `/etc/thermite`, `/proc`, `/sys`, or `/dev`. Separately, `git-sync` denies local filesystem push targets by default (`allowLocalPush` defaults to `"false"`) across both `push_to_remote` and `sync_now`.
- **Fix:**
  1. Keep user-owned local Git repositories outside Control and system directories (for example under `/srv/repos/...`), and use empty or `localhost` authority for `file://` URLs.
  2. To push champions to a user-owned local bare repository via `git-sync`, explicitly enable `allowLocalPush: "true"` in the `git-sync` plugin settings (`push_to_remote` also requires `allowedHosts` to be unset for local targets).

### Symptom: Control `wall-os` reports `bwrap unprivileged userns disabled`

- **Cause:** The Linux host restricts unprivileged user namespaces (for example Ubuntu AppArmor userns restrictions or `kernel.unprivileged_userns_clone=0`).
- **Fix:** Either allow unprivileged user namespaces for `bwrap`, or run Control with its default `wall-tools` app boundary (`THERMITE_WALL=tools`) or `wall-microsandbox` when `/dev/kvm` and `msb`/`krunvm` are available. See [Security and isolation](../explanation/security-and-isolation.md).

## Campaign setup, `base_ref`, and bootstrap failures

### Symptom: Campaign setup fails (`bootstrap.status === "failed"`) without proposing commands or goals

- **Cause:** A headless CLI/MCP or `--no-thermy` Teacher bootstrap run exited without submitting a valid proposal (for example due to an ambiguous objective, missing toolchain details, or model/provider error).
- **Fix:**
  1. Open the run workspace to read the error summary, expanded output log, tool call trace, and seeded starting `thermite.yaml`.
  2. **With Thermy enabled:** Click **Fix setup with Thermy** to open Guided Campaign Studio pre-loaded with the starting YAML and failure details so Thermy can author concrete `goals:` / `run:` and explicit runtime settings directly (or edit the YAML in place and click **Confirm & start run**).
  3. **On `--no-thermy` deployments:** Click **Switch model** or **Ask Teacher to revise** with concrete instructions (`thermite runs retry-bootstrap <runId>`), or edit the seeded YAML in place and click **Confirm & start run** (`thermite runs confirm-bootstrap <runId>`).

### Symptom: Launch fails with `VALIDATION_ERROR` on `base_ref` (or dry-run warns that `base_ref` is missing from mirror cache)

- **Cause:** `base_ref` uses disallowed Git ref syntax (leading `-`, whitespace/control characters, `..`, `@{`, or glob characters) or refers to a commit SHA, tag, or branch that does not exist in the mirrored repository. Control fails closed at launch rather than silently checking out upstream `HEAD`.
- **Fix:**
  1. Verify the commit SHA, tag, or branch exists on the configured `repo` remote and is spelled cleanly (`git ls-remote <repo>`).
  2. If `campaigns.dry_run` emits a non-blocking warning that `base_ref` is not yet in Control's local remote mirror cache, launching automatically fetches upstream refs/tags before resolving `base_ref` fail-closed.
  3. To change `base_ref` on an existing run before any attempts have run, edit it in **`⋯ → Config`** (Tier 3); once attempts exist, `base_ref` is Tier 4 immutable — use **`⋯ → Clone as new run`**.

## Run blockers: `Disallowed editable path(s)` and `build_loop`

### Symptom: Run pauses or attempts fail with `Disallowed editable path(s): ...`

- **Cause:** A worker modified a file outside `editable_paths` in `thermite.yaml` (or attempted to edit `runtime.dockerfile`, which is always Judge-snapshotted and read-only to workers).
- **Fix:** Widening `editable_paths` is a **Tier 2** edit — it preserves `judgeEpoch` and all prior score comparability:
  - **Web UI:** Click **Edit editable paths** on the recovery banner in the Run Workspace (`⋯ → Config`), click **`+ Add <path>`**, then click **Save & resume**.
  - **CLI:**
    ```sh
    thermite edit <runId> \
      --editable-paths "src/**,include/**,build.zig" \
      --resume \
      --resolve-blocking-needs \
      --json
    ```
  - `--resolve-blocking-needs` clears eligible non-audit `trial_err` blockers while leaving `audit_hold` and `approval` holds untouched.

### Symptom: Lane pauses with `worker_blocked`, `build_loop`, or `goal_stalled`, or repeats the same error

- **Cause:** By default Thermite imposes zero automatic research pause caps (`limits.*` budgets in `thermite.yaml` such as `limits.max_failed_attempts`, `limits.max_turns`, `limits.max_attempts`, and `limits.max_spend_usd` are strictly opt-in) and instead triggers non-blocking Teacher rescue automatically after 3 identical worker preview errors, 4 non-submitting turns, or 5 identical invalid Judge failures — surfacing a non-blocking **advisory** `worker_blocked` Need after 3 unproductive Teacher cycles (`12` non-submitting turns or `9` identical preview failures) or when Teacher confirms an external/harness blocker (`advisoryBlocker`), while keeping the lane active. A lane pauses with blocking `worker_blocked` / `build_loop` / `goal_stalled` only when an explicit run-level stall limit (`goalStallLimit` / `identicalBuildLimit`, via `runs.update_config`) is opted in and trips or a worker calls `escalate_blocker`. See [Review attempts, Ideas Queue, and holds](review-attempts-ideas-and-holds.md) for all 11 Need kinds.
- **Fix:**
  1. Inspect the failing command output in **Explorer** (`source:attempt_log run:<runId>`) or on the run's **Live trace** tab.
  2. If the issue is a steering hint, send guidance in the bottom steering composer (or `thermite terminal input --run-id <runId> --data "..."`) and trigger Teacher if needed (`runs.trigger_teacher`).
  3. If the build/run command or runtime image itself is broken, update it via **`⋯ → Config`** or `thermite edit <runId>` (note that editing `build`, `run`, `check`, or `runtime.*` is a **Tier 3** Judge-epoch edit requiring `--confirm-comparability-break` once attempts exist).

## Stalled, looping, compacted, or all-paused worker lanes

### Symptom: A worker lane loops on compaction, repeats read-only tool calls, or spins on empty turns

- **Cause & built-in guards:** Persistent worker sessions can hit provider-side native compaction well below a model's catalog context window, re-read the same files in a loop, or issue empty `discard_wip` turns on an already-clean worktree. Control defends against these storms automatically without adding hidden turn caps:
  - **Compaction-thrash auto-rotation:** Whenever pre-compaction input is `>= 32,000` tokens and post-compaction input retains `>= 80%`, Control marks compaction ineffective regardless of catalog `contextWindow` and cancels mid-turn on repeat compaction or `>= 3` compactions above `32,000` tokens. Across persistent `resume: true` turns on the same `sessionGen`, Control also rotates `sessionGen` after `2` consecutive compacting turns or `>= 3` cumulative compactions.
  - **Same-turn read-only `tool_loop` rotation:** Control cancels and rotates mid-turn (`rotateReason: "tool_loop"`) if the exact same read-only tool call and normalized arguments fire `>= 4` times in one turn without intervening mutating calls, or `>= 2` times separated by a compaction (ignoring missing or `512`-char truncated previews and distinguishing read-only vs. mutating `bash` commands).
  - **Clean-worktree `discard_wip` no-op & bounded backoff:** Calling `discard_wip` on an already-clean base worktree with no prior WIP checkpoint returns a clean no-op without emitting a fake `lane.wip_shelved` event or churning `sessionGen`. Consecutive zero-action turns apply interruptible backoff (`15s → 30s → 60s`, waking immediately on lane resets, directives, or Need resolution), and `queue_empty_ideation` backs off exponentially (`60s → 5m → 15m`) until real progress occurs (dirty tree-hash change, `run_experiment`, `attempt.submitted`, or `idea.enqueued`).
- **Fix (operator lane recovery):**
  1. Check each lane's `status`, `pauseReason`, and `sessionGen`:
     ```sh
     thermite runs get <runId> --json
     ```
  2. Reset the stuck lane directly via `thermite runs reset-lane` without swapping models (keeps active Judge jobs untouched):
     ```sh
     # Force a clean harness session while preserving checkpointed WIP
     thermite runs reset-lane <runId> lane-1 --mode fresh_session \
       --note "Avoid re-reading unchanged headers; implement the fix directly" --json

     # Or shelve dead-end WIP and restart from the lane's base commit
     thermite runs reset-lane <runId> lane-1 --mode discard_wip \
       --reason "Shelve stalled attempt" --json
     ```
     See [Steer and edit a run](steer-and-edit-a-run.md#reset-discard-wip-pause-or-resume-a-worker-lane-runsreset_lane) for all modes (`fresh_session`, `discard_wip`, `pause`, `resume`) and `"all"` lane targeting.

### Symptom: Run shows `status: "running"` with `allLanesPaused: true` and `progressSummary` `"all lanes paused (...)"`

- **Cause:** Every configured worker lane is either paused (`manual`, breaker, or `audit_hold`/`audit_timeout`) or parked on a current-epoch passing Goal attempt awaiting `audit_hold` or `audit_timeout` review (`all lanes paused (audit review)`, `all lanes paused (manual)`, `all lanes paused (breaker)`, or `all lanes paused`).
- **Fix:**
  1. Inspect per-lane `pauseReason` and `sessionGen` alongside open Needs:
     ```sh
     thermite runs get <runId> --json
     thermite needs list --run-id <runId> --status open --json
     ```
  2. **For `audit_hold`, `audit_timeout`, or breaker Needs:** Resolve the open Need via `thermite needs resolve` (and `thermite promotions approve` if manual promotion is pending). `thermite runs reset-lane --mode resume` enforces the Need wall and returns `409 CONFLICT` on Need-held lanes.
  3. **For `pauseReason: "manual"`:** Resume the lane explicitly (run-level `runs.resume` preserves manual lane pauses):
     ```sh
     thermite runs reset-lane <runId> lane-1 --mode resume --json
     ```

## Provider errors: `model_not_found`, `provider_auth`, and unsupported effort

### Symptom: Run pauses with `model_not_found`, `LIBFX_MODEL_UNSUPPORTED_EFFORT`, or `provider_auth`

- **Cause:** The configured model ID was deprecated or renamed by the provider, the chosen reasoning `effort` is unsupported for that model, or an API key / OAuth token expired.
- **Fix:**
  1. Refresh the provider's live model list:
     ```sh
     thermite providers list
     thermite providers models <providerId> --refresh
     ```
  2. For `model_not_found` or unsupported effort on a paused run, open **`⋯ → Model`** in the Run Workspace (or click **Change model → Save & resume** on the recovery banner), pick a valid model/effort, and resume. From the CLI:
     ```sh
     thermite runs update-config <runId> \
       --patch '{"models":{"default":{"modelId":"claude-sonnet-4-5","effort":"medium"}}}'
     ```
  3. For `provider_auth` (HTTP `401`/`403` or expired OAuth refresh), open **Setup › Providers** in an interactive owner browser session to rotate credentials or re-run sign-in, click **Test**, and resume the run.

## `409 RUNNER_UPGRADE_REQUIRED` when starting a Notebook

### Symptom: Starting a notebook kernel fails with `409 RUNNER_UPGRADE_REQUIRED`

- **Cause:** The target machine is running an older `thermite-runner` build that supports campaign jobs but predates the remote notebook kernel runtime.
- **Fix:**
  1. Inspect the exact upgrade command from Control:
     ```sh
     thermite system updates --json
     ```
  2. Run the returned `join.sh --upgrade` command (including `--version v<controlVersion>`) on the target runner machine and restart `thermite-runner.service` (or `com.usethermite.runner.plist` on macOS).

## Artifact provider plugin errors on runners

### Symptom: Campaign dry-run reports a missing artifact provider, Compute shows `"Provider off"`, or Machine Detail shows `"Provider off on runner"` / `404` / `403` / `409`

- **Cause:** The artifact plugin (for example `machinelearning-models`) is enabled on Control, but the target runner has not enabled that provider locally, is busy running jobs holding mounts, has locked its policy on host, or is missing the plugin on disk.
- **Fix:**
  1. Open **Compute › Machine Detail** (`#/compute/:machineId`) and toggle the provider on under **Runtime Storage & Caches › Artifact providers** (or click **Enable on `<machine>`** in **ML Models & Cache**), or run from the CLI:
     ```sh
     thermite machines set-artifact-plugins \
       --machine-id <machineId> \
       --artifact-plugins '["machinelearning-models"]' --json
     ```
  2. **`409 CONFLICT` (active jobs):** Wait for active jobs holding `:ro` mounts to finish, then retry the toggle.
  3. **`403 FORBIDDEN` (locked on host):** The runner host explicitly sets `"lockArtifactPlugins": true` under `runtimePolicy` in `runner.json` (`/var/lib/thermite-runner/runner.json` on a `setup.sh` Control host, or `/var/lib/thermite/runner/runner.json` on standalone runners). Update `runner.json` on the host if you want remote Control management.
  4. **`404 NOT_FOUND` (not installed on runner disk):** Runners never download arbitrary plugin code from Control. Re-stage the thin runner bundle with `join.sh --upgrade` (or install the plugin package under `THERMITE_PLUGINS_DIR`) so `availableArtifactProviders` advertises it.

### Symptom: Updating runner artifact providers returns `409 CONFLICT` asking for `join.sh --upgrade`

- **Cause:** The enrolled machine is running a pre-`v1.0.0-alpha.4` `thermite-runner` build that does not recognize the live `set_artifact_plugins` artifact operation.
- **Fix:**
  1. Fetch the exact upgrade command from Control (`thermite system updates --json`) or copy it directly from the error callout in **Compute › Machine Detail**.
  2. Run `join.sh --upgrade` on the target runner host. Upgrading preserves `runner.json` and `runner.nk` (`/var/lib/thermite/runner/` on standalone `join.sh` runners, or `/var/lib/thermite-runner/` on a `setup.sh` local host runner) without re-enrolling, and enables live artifact provider toggling immediately after the service restarts.

## Thermy `offlineMode` and disabled web tools

### Symptom: Thermy declines web lookups or `thermite plugin web.search` fails with an offline error

- **Cause:** Control is configured with `offlineMode: true` in workspace settings. In offline mode, Control blocks all `web.*` actions and removes `thermite_web_*` tools from Thermy while keeping Thermy's bundled offline documentation tools (`thermite_docs_search` and `thermite_docs_read`) fully operational.
- **Fix:**
  1. Check current status:
     ```sh
     thermite settings get --json
     thermite plugin web.status --json
     ```
  2. If the host is not meant to be air-gapped, disable **Offline mode** in **Setup › System** (or via `thermite settings update`).
  3. If you intentionally run air-gapped, keep `offlineMode: true` — Thermy continues answering Thermite documentation questions from the bundled offline index with zero outbound requests.

## `403 FORBIDDEN` when editing provider or Git credentials via CLI / MCP

### Symptom: A Bearer token (even `autonomous_delegate`) receives `403 FORBIDDEN` on provider secret or Git credential routes

- **Cause:** By design, routes that ingest, rotate, test, or delete owner credentials or sealed provider/Git secrets require an interactive owner browser session (`isOwnerSessionAuth`) and reject Bearer tokens.
- **Fix:** Perform provider key rotation, endpoint edits (`PATCH /v1/providers/:providerId/endpoint`), OAuth sign-in, and Git credential management from an interactive owner browser session under **Setup › Providers** or **Setup › Git & Sync** (`#/setup/git`). See [Security and isolation](../explanation/security-and-isolation.md).

## Verify recovery

- Confirm `thermite status --json` shows target machines `online` with passing wall proofs and zero unexpected open Needs.
- Check **Explorer** (`level:error,warn run:<runId>`) to confirm new turns or attempts proceed without repeating the original failure.
