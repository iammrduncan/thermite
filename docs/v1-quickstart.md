# Thermite v1 Quickstart & Operator Guide

This guide walks through installing Thermite v1 on a Linux host, onboarding your first campaign, joining additional Linux or macOS Apple Silicon runners, authoring `thermite.yaml`, running day-2 operations (backups, restores, zero-downtime updates, uninstall), and developing from a source checkout.

For the full generated REST, MCP, and CLI reference, see [`docs/reference/api-mcp-cli.md`](reference/api-mcp-cli.md).

---

## 1. One-Command Install (`setup.sh`) & 3-Step Onboarding

### Install Control + local runner on Linux

Supported hosts: Linux (`x86_64` or `arm64`) with `systemd` and `apt`, `dnf`, `zypper`, or `pacman`.

```sh
curl -fsSL https://usethermite.com/setup.sh | sudo bash
```

Before downloading anything or modifying the host, `setup.sh` runs preflight checks, lists only the missing packages/runtimes/images and host files it will install, and prompts `[y/N]` to proceed. Pass `-y` / `--yes` (or `THERMITE_YES=1`) for unattended/non-interactive installs.

Optional overrides:

```sh
# Pin a release version or choose port / container engine:
curl -fsSL https://usethermite.com/setup.sh | sudo THERMITE_PORT=8800 bash -s -- --engine podman v1.0.0

# Unattended install (skip interactive [y/N] confirmation):
curl -fsSL https://usethermite.com/setup.sh | sudo bash -s -- --yes

# Inspect preflight checks without mutating the host:
curl -fsSL https://usethermite.com/setup.sh | bash -s -- --check-only
```

Prefer letting an AI coding agent run setup for you? Tell it:

> Follow `https://usethermite.com/agent-setup.txt` to install and verify Thermite on this machine.

What `setup.sh` provisions:
1. **Non-destructive preflight** (before writing anything): verifies OS/arch, `systemd`, package manager, port availability (`8800`, `4222`), `>= 3 GB` free disk in `/var/lib`, and rejects snap-Docker.
2. **Container runtime & Compose v2**: reuses running Docker or Podman, or installs distro Podman + Compose v2 and records installed packages in `/etc/thermite/packages`.
3. **Zero-ceremony layout, Node runtime & sealed secrets**:
   - Verifies or installs Node.js `>= 22.19` and installs the Thermite CLI/runner runtime bundle at `/opt/thermite/app`.
   - System user `thermite` and sealed key `/etc/thermite/secret.key` (`0400`, AES-256-GCM master key for provider keys, Git tokens, and NATS CA material).
   - Non-secret overrides in `/etc/thermite/thermite.env`.
   - Stack files in `/opt/thermite/{compose.yaml, nats.conf, .env, thermite}`, symlinked to `/usr/local/bin/thermite`.
   - Persistent data in `/var/lib/thermite/{data, nats, backups, control/requests}` with root-owned `0700` `/var/lib/thermite/control/{processed, receipts}`.
4. **3-service Compose stack (`deploy/compose.yaml`) & authenticated NATS first boot**:
   - Before starting `nats` on first boot, `thermite up` runs `thermite-control --init-nats-config` to mint `0600` `control.nk` and `system.nk` NKey seeds and write `0644` `/var/lib/thermite/nats/users.conf` (`THERMITE` and `SYS` accounts) so `nats` never starts with an unauthenticated window.
   - `control`: Unified Door (REST, MCP, Web UI `/`, Portal `/docs`, SSE `/v1/runs/:runId/live`, Git Smart HTTP, and `/nats` WS proxy) bound to `127.0.0.1:8800` by default. Never mounts the host Docker/Podman socket.
   - `nats`: JetStream (`nats:2.15.1-alpine`, pinned by digest) bound to `127.0.0.1:4222` by default, with internal WS (`:9222`) proxied behind Control's `:8800`.
   - `db`: PostgreSQL 18 (`pgvector/pgvector:0.8.7-pg18-trixie`, pinned by digest) on the internal Compose network only (no published host port).
5. **Systemd units & auto-enrolled host runner**:
   - `thermite.service` (boot/shutdown via `thermite up` / `thermite down`).
   - `thermite-control.path` + `thermite-control.service` (hardened host-side request dropbox invoking `thermite apply` on `/var/lib/thermite/control/requests/*.json` for automated or future UI-triggered rollback updates without container socket exposure).
   - `thermite-runner.service` (auto-enrolled local compute runner on the host, outside Compose, unless `--no-runner` is passed).

### Reach the Web UI safely

- **Local browser:** `http://127.0.0.1:8800`
- **Over SSH:** `ssh -N -L 8800:127.0.0.1:8800 <user>@<host>` then open `http://127.0.0.1:8800`
- **Single-port HTTPS proxy (e.g., Tailscale Serve):** `sudo tailscale serve --bg 8800` (works for both the Web UI and remote runners using `wss://<control>/nats`)

### Complete the 3-step browser onboarding

Onboarding state persists in PostgreSQL so refreshing or restarting resumes where you left off:

1. **Create owner account:** Pick a username and password (`POST /v1/auth/bootstrap`). Issues an `HttpOnly` session cookie.
2. **Connect a model provider:** Choose from the embedded catalog (Anthropic, OpenAI, OpenRouter, or a keyless LAN HTTP local server such as Ollama, vLLM, or llama.cpp). Click **Test** to run an SSRF-hardened live check before saving (`Skip for now` stays available for judge-only runs). Later, use **Setup › Providers** to set a **Default model** per provider, refresh its live `/models` list, edit a custom provider endpoint (`baseUrl`) in place via the owner-session-only **Edit endpoint** form (`PATCH /v1/providers/:providerId/endpoint`), or choose the **Workspace default** provider.
3. **Run something real (`matmul-cpu`):** Click **Run `matmul-cpu` sample** to baseline and launch the pre-bundled 60-second CPU matrix-multiplication campaign on your local runner, or switch to **Point at your own repository**.

---

## 2. Joining a Second Machine (Linux & macOS Apple Silicon)

Remote runners hold zero Postgres credentials, zero UI, and zero model API keys — they only run isolated build/measure `JOBS` and stream `LIVE` logs.

### Step 1: Mint a single-use join token on Control

From **Compute › Add machine** in the Web UI, via MCP (`machines_token_create`), or from the CLI:

```sh
thermite machine token --label gpu-workstation --ttl 900
```

Tokens expire in 15 minutes by default and are **not burned** if preflight checks fail.

### Step 2: Join the machine

If `thermite` is already installed on the machine:

```sh
thermite join https://control.example.com --token thm_join_example --name gpu-workstation --wall container
```

On a fresh **Linux** (`systemd`) or **macOS Apple Silicon** (`launchd`) machine, use the POSIX `join.sh` bootstrapper:

```sh
curl -fsSL https://usethermite.com/join.sh | sh -s -- \
  https://control.example.com \
  --token thm_join_example \
  --name apple-silicon-mac
```

What happens automatically during join:
1. **Non-destructive preflight & confirmation:** Calls `GET <control>/v1/health` and `POST <control>/v1/machines/preflight` before installing anything or burning the token, then lists missing downloads (Node.js `>= 22.19`, thin runner bundle) and the enrollment target and prompts `[y/N]` before making changes. Pass `-y` / `--yes` (or `THERMITE_YES=1`) for unattended/non-interactive joins, or `--dry-run` to inspect without prompting.
2. **Thin runner bootstrap:** When `thermite` is not yet installed on the machine, `join.sh` verifies Node.js `>= 22.19` and installs only the thin runner bundle (`core`, `runner`, `cli`) to `THERMITE_RUNNER_APP_DIR` (defaults to `/var/lib/thermite/runner` config dir on macOS to match `deploy/launchd/com.usethermite.runner.plist`).
3. **Generic baseline prerequisites & hardware device probe (zero per-campaign host toolchains):**
   - **Linux:** Ensures baseline `git` + `podman` (defaults to `--wall container`), runs `nvidia-ctk cdi generate --output=/etc/cdi/nvidia.yaml` when NVIDIA drivers are detected, checks Linux non-root `video`/`render`/`dialout` group membership for AMD ROCm / Vulkan / serial device passthrough, bundles optional `device-rocm`/`device-vulkan` runner plugins alongside built-in `device-cpu` and `device-cuda`, and prints an honest `Devices / CDI` readiness summary before enrollment. Per-campaign compilers and SDKs (CUDA/Zig, ROCm/PyTorch, Rust, embedded toolchains) live declaratively in `thermite.yaml` `runtime:` rather than snowflake host installs.
   - **macOS Apple Silicon:** `device-cpu` and native **`device-metal`** (Apple Silicon GPU, unified memory, and MLX availability) running natively via `launchd` (`--wall host` default) without container GPU limitations.
4. **Wall self-test:** Runs the fail-closed wall isolation `selfTest()` before registering.
5. **Zero-YAML Ed25519 NKey enrollment:** Invokes `thermite join --wall <mode> --config-dir <dir>`, minting a local Ed25519 NKey (`runner.nk`, `0600`) whose private seed stays on disk, registering only its public key via `POST /v1/machines/enroll`, receiving a scoped `runner:<machineId>` NATS credential, and connecting over direct NATS TLS (`:4222`) or WebSocket fallback (`wss://<control>/nats`).
6. **OS service file & activation:** Writes `thermite-runner.service` (`systemd`, `KillMode=control-group`) on Linux or `com.usethermite.runner.plist` (`launchd`, aligned to `/var/lib/thermite/runner`) on macOS and prints the exact `cp` + `systemctl enable --now` / `launchctl load -w` activation command (or prints current status if `thermite-runner.service` is already installed).

To disconnect and optionally retire a runner:

```sh
thermite leave --retire
```

---

## Adding Remote Machines (P2P Runners — Easy WebRTC Default & Tailscale / WireGuard)

When your runners live behind home routers, cloud VPC NATs, or different networks without open inbound ports on Control, enable the optional **`plugins/p2p-webrtc`** plugin (Phase A, Easy default) and, if you want managed overlay helpers, **`plugins/net-wireguard`** (Phase B, Advanced). When disabled, both plugins cost `0` processes, `0` timers, `0` tables, and `0` UI bytes.

### Step 1: Configure Control's reachable addresses once (`Setup › P2P Runners`)

Open **Setup › P2P Runners** in the Web UI (or call `PATCH /v1/p2p/network` / `p2p.configure_network`):

1. Click **Detect local interfaces** to inspect live LAN, Tailscale, WireGuard, and localhost addresses reported by Control (`GET /v1/p2p/status`).
2. Save whichever reachable Control endpoints apply to your lab — **Local network (LAN IP)** (e.g., `http://203.0.113.10:8800`), **Public / Reverse Proxy URL** (e.g., `https://control.example`), **Tailscale** / **WireGuard** address (e.g., `http://198.51.100.1:8800`), and **Localhost** — then click **Save addresses**.

### Step 2: Copy-paste one Easy command from `Compute › Add machine`

Open **Compute › Add machine**. Thermite automatically bakes your saved Setup addresses, signaling URL, `controlPubKey`, and a single-use expiring `enrollToken` into one `thm_pair_v1_...` pairing token, with a 2-way toggle above the command box:

- **`Fresh machine (curl | bash)` [default]** — bootstraps the thin runner bundle if `thermite` is not installed yet, then delegates to `thermite join --pair`:

  ```sh
  curl -fsSL https://usethermite.com/join.sh | bash -s -- --pair thm_pair_v1_example
  ```

- **`CLI installed`** — when `thermite` is already installed on the machine (also accepts `thermite pair <token>`):

  ```sh
  thermite join --pair thm_pair_v1_example
  ```

Tokens expire automatically (with a live countdown and `Mask` / `New token` / `Copy command` controls) and are never listed again after creation.

### Two distinct transport orderings

Thermite intentionally separates the **UI onboarding default** from the **runtime connection priority**:

1. **UI Easy onboarding default (`Compute › Add machine`):**  
   `WebRTC P2P (Auto)` **>** `Direct NATS` **>** `WireGuard / Tailscale (Advanced)`  
   The Easy button works across NATs with zero open ports or VPN configuration.
2. **Runtime auto-selected priority (`--via auto`, default when the command runs):**  
   `Direct NATS (TLS :4222 / WSS :8800/nats)` **>** `WireGuard / Tailscale` **>** `WebRTC P2P`  
   If a joining machine can already reach Control directly on the LAN/network or over an existing WireGuard/Tailscale interface, it automatically picks that lower-overhead path and skips WebRTC.

### Zero user data through Thermite servers (and self-hosted signaling)

By default, WebRTC pairing uses `wss://signal.usethermite.com`, an auditable stateless Cloudflare Worker + Durable Object handshake signal server ([`deploy/signal/README.md`](../deploy/signal/README.md) — **not** a data or TURN relay):

- **Handshakes only, zero data relay:** Enforces a hard `<= 4 KiB` UTF-8 frame cap, `60s` in-memory room TTL, `32`-message per-session cap, zero disk/KV/D1/R2 persistence, zero payload/IP logging, and **zero Thermite-hosted TURN**.
- **Direct encrypted tunnel after ICE:** Signaling closes as soon as ICE connects. NATS JetStream (`JOBS`/`LIVE`/heartbeats) and authenticated Git-HTTP fetches (`127.0.0.1` loopback bridge) flow directly between Control and the runner with mutual Noise/Ed25519 authentication pinned to `controlPubKey`, DTLS fingerprint binding, runner Ed25519 NKeys, and short-lived `thm_git_*` bearer tokens.
- **Self-host signaling:** Run your own Node 22 signal server or deploy to your own Cloudflare account from [`deploy/signal/`](../deploy/signal/README.md), then set your URL in **Setup › P2P Runners** or pass `--signal-url wss://signal.example/signal`:

  ```sh
  # Self-hosted Node 22 signal server (handshake only, not a data relay; terminate TLS in front in production)
  HOST=0.0.0.0 PORT=8787 node --experimental-strip-types deploy/signal/src/node-server.ts

  # Or deploy to your own Cloudflare Workers account
  cd deploy/signal && npx wrangler deploy
  ```

- **Strict symmetric NAT / UDP-blocked networks:** Thermite never falls back to a Thermite-hosted relay. Instead, it fails loudly with private fallback commands under your control — Direct WSS, Tailscale, WireGuard, or an optional strictly **user-owned** TURN server configured in **Setup › P2P Runners** or via `--turn turns:turn.example:5349`.

### Advanced overlays: Tailscale & WireGuard (Phase B, `plugins/net-wireguard`)

Skip auto-probing with `--via direct | tailscale | wireguard | webrtc`, or use the Phase B CLI-assisted overlay helpers (zero bundled VPN binaries and zero silent `sudo`):

- **Tailscale (`--via tailscale`):** Control exposes **Setup › WireGuard & Tailscale** (`GET /v1/net/tailscale/probe`) to inspect `tailscale status --json` and non-root `tailscaled -tun=userspace-networking` guidance. On a runner, join explicitly over Tailscale — optionally authenticating from a `0600` regular file so secrets never appear in `argv`:

  ```sh
  thermite join --pair thm_pair_v1_example --via tailscale --tailscale-auth-key-file /etc/thermite/tailscale.key
  ```

- **WireGuard (`--via wireguard`):** Generate a host-scoped `/32` peer config in **Setup › WireGuard & Tailscale** (or `POST /v1/net/wireguard/peer-config` — strictly rejects `0.0.0.0/0` and `::/0`), install your `0600` `thermite0.conf`, bring up the interface explicitly, and join:

  ```sh
  wg genkey | tee thermite0.key | wg pubkey
  # Paste the public key into Setup › WireGuard & Tailscale (e.g. 198.51.100.2/32),
  # insert your private key into thermite0.conf, then activate explicitly:
  chmod 600 thermite0.key thermite0.conf
  sudo install -m 600 thermite0.conf /etc/wireguard/thermite0.conf
  sudo wg-quick up thermite0

  thermite join --pair thm_pair_v1_example --via wireguard
  ```

On non-root hosts without `CAP_NET_ADMIN`, use Tailscale userspace mode or the Phase A WebRTC P2P default instead. See [`docs/plan/v1/phases/_completed/p2p-runners.md`](plan/v1/phases/_completed/p2p-runners.md) for architecture and benchmark details.

---

## 3. Running Your Own Campaign

### Scaffold `thermite.yaml`

```sh
thermite init --mode hill_climb --name my-kernel
```

Or write a minimal manifest directly — or lead a `hill_climb` or `goal` campaign with just a `repo` and a plain-English `objective` and let Teacher inspect the repository to propose the build, benchmark/goals, check, metrics, and safety guards:

```yaml
# Option A: Objective-first hill-climb or goal (Teacher inspects repo and proposes full setup)
name: my-kernel
mode: hill_climb   # or: goal
repo: https://github.com/org/my-kernel.git
device: cpu
objective: "Minimize p99 latency on the benchmark suite without degrading numerical accuracy."
```

When an objective-only `hill_climb` or `goal` campaign starts (with no `run` command, and no `goals` for `goal` mode), the run enters `bootstrapping`: Teacher 1 inspects the mirrored repo inside a read-only wall zone while streaming live thinking and tool calls to the Run Workspace (buffered at `GET /v1/runs/:runId/bootstrap/log` so refreshes never drop early steps). When Teacher submits its proposal (`run`/`score` for `hill_climb`, or structured `goals[]` for `goal`), the run enters `awaiting_confirmation` with an editable form and live `thermite.yaml` preview — review or tweak it, then click **Approve & Start Run** (`runs.confirm_bootstrap`) or **Ask Teacher to revise** (`runs.retry_bootstrap`).

Or write the full hill-climb manifest up front (with optional `secondary_metrics`, `tertiary_metrics`, `guards`, multi-machine `resources.machines`, and `knowledge`):

```yaml
# Option B: Explicit hill-climb manifest
name: my-kernel
mode: hill_climb
repo: https://github.com/org/my-kernel.git
device: cpu
build: cc -O2 -o bench bench.c src/kernel.c
run: ./bench --size {size} --out {out}/res.json
check: ./check.sh {out}/res.json
cases:
  small: { size: 128 }
  large: { size: 512 }
  held: { size: 384, hidden: true }
score: { metric: time_ms, direction: min }
secondary_metrics:
  - { metric: peak_mb, direction: min, unit: MiB }
guards:
  - { metric: max_err, op: "<=", value: 1e-6, label: "Accuracy guard" }
git: { onChampion: push, branch: thermite/my-kernel }
```

### Multi-Machine Compute Allocation & Hard Device-Pool Validation

In **Campaigns › New campaign**, use **Compute allocation** (`+ Add machine`) to attach one or more online runners (`cpu`, `cuda`, `metal` — also matching `mps`/`mlx` aliases — `rocm`, or `vulkan-gpu`) with per-machine CPU, RAM, and GPU slices (`resources.machines[]`). Multi-machine runs schedule concurrent worker lanes across the attached machines. Both the UI and Control (`campaigns.dry_run`, `campaigns.create`, `runs.start`) hard-block launch whenever attached machines are offline, lack the target device pool, allocate `0` GPUs for a GPU pool, or exceed remaining headroom (research campaigns run on Control and skip runner pool checks).

```yaml
resources:
  machines:
    - { machine_id: mach_gpu_a, cpu_cores: 8, memory_mb: 16384, gpu_count: 1 }
    - { machine_id: mach_gpu_b, cpu_cores: 8, memory_mb: 16384, gpu_count: 1 }
```

### Declarative Campaign Runtime Environments, Named Artifacts & Shared-Workspace Goals

After a one-command `join.sh` baseline join (`git`, `podman`, CDI/device groups, `thermite-runner`), a single machine can run heterogeneous campaigns dynamically via an optional `runtime:` block in `thermite.yaml`:

- **Simple default (`runtime.bootstrap: true`):** In **Campaigns › New campaign**, **Runtime Environment** stays tucked inside the collapsed **Advanced (build, metrics, runtime & guards)** fold (`Runtime: Auto (Bootstrap)`). By default, **Let bootstrap choose runtime** is ON alongside an optional **Runtime guidance** hint (for example `"CUDA 12.9 sm_70, Zig 0.17.0, Python 3.11"`). Teacher inspects the repository and matched runner capabilities, chooses among the runner default, an OCI image, a repo `Dockerfile`, or an inline `dockerfile_inline` (`<= 16 KiB`), and presents it in **Bootstrap Confirmation** (`BootstrapView` / `runs.get` / `runs.confirm_bootstrap`) where you can switch modes or edit the Dockerfile before any container build runs.
- **Manual override & two-phase security wall:** Uncheck **Let bootstrap choose runtime** (or declare `runtime:` directly in YAML) to pin an OCI `image`, a repo `dockerfile`, or an inline `dockerfile_inline` (mutually exclusive). Runners execute a **two-phase** boundary:
  1. **Online `prepare_runtime` (zero secrets, zero devices):** On fresh starts, bootstrap confirms, and Tier 3 runtime edits across all campaign modes (including non-deterministic `hill_climb`), Control stages pinned `runtime.mounts` and pulls/inspects `runtime.image` or builds the epoch's immutable Judge-snapshotted `Dockerfile` / `dockerfile_inline` (`runtime.dockerfile` is auto-excluded from worker `editable_paths`) into a content-addressed local digest (`localhost/thermite-rt:<hash16>`), streaming live progress to the unified Run Initialization screen before workers start (with a `30m` minimum upfront staging timeout floor and zero mid-run screen hijacks during previews or trials).
  2. **Offline execution (`--network=none`):** Runs candidate builds, checks, and Judge evaluations strictly offline (`--network=none --read-only --cap-drop=ALL --security-opt=no-new-privileges`, `512m` `/tmp` and `1024` pids defaults) against the pinned `@sha256:...` digest, with device plugins (`device-cuda`, `device-rocm`, `device-vulkan`) supplying vendor-neutral `--device` / `--group-add` passthrough.
- **Named read-only host artifacts (never raw host paths):** Runners register local aliases in `runner.json` (`"artifacts": { "models/llama-3": "/srv/artifacts/llama-3" }`) and advertise only logical metadata (`name`, `kind`, `sizeBytes`, `available`). Campaigns mount them `:ro` under `/artifacts/`, `/models/`, or `/data/` with optional env-var binding (`campaigns.dry_run` checks readiness before launch). Under `--wall host`, `runtime.host_env_allowlist` forwards non-secret host variables only when also allowed by runner-local `allowedHostEnv`.
- **Single-build shared-workspace Goal mode:** Multi-goal attempts run `build` (1×), `check` (1×), and `goals 1..N` sequentially inside one shared `/workspace` + `$THERMITE_ATTEMPT_ARTIFACTS` directory under one device lease so downstream verification goals can inspect receipts written by earlier goals without rebuilding N times.

```yaml
name: kernel-bench-v1
mode: goal
repo: https://github.com/org/kernel-bench.git
device: cuda
runtime:
  # Pick at most one: image, dockerfile, or dockerfile_inline (<= 16 KiB)
  dockerfile_inline: |
    FROM nvidia/cuda:12.9.0-devel-ubuntu24.04
    RUN apt-get update && apt-get install -y --no-install-recommends python3
  tmpfs_mb: 1024          # default 512 (64..16384); set tmpfs_exec: true only if needed
  max_procs: 1024         # default 1024 (64..8192)
  mounts:
    - { artifact: models/llama-3, target: /models/llama-3, env: MODEL_PATH }
  env:
    OPTIMIZE_ARCH: sm_70
build: zig build -Doptimize=fast
check: zig build test
goals:
  - { id: smoke, run: "python3 bench.py smoke --out $THERMITE_ATTEMPT_ARTIFACTS/smoke.json" }
  - { id: verify, run: "python3 bench.py verify --dir $THERMITE_ATTEMPT_ARTIFACTS", review: true }
```

```sh
# Confirm a Teacher-proposed runtime (or override with an inline Dockerfile / reset with null)
thermite runs confirm-bootstrap <runId> --runtime '{"dockerfile_inline":"FROM python:3.12-slim\nRUN pip install numpy\n"}'

# Edit runtime.image mid-run as a Tier 3 Judge-epoch edit (re-baselines cleanly)
thermite edit <runId> --image ghcr.io/org/cuda-env@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef --confirm-comparability-break

# Reclaim unused runtime container images on a runner without disturbing active jobs (also in Compute UI)
thermite machines prune-cache <machineId>
```

### Knowledge Base Auto-Collections, Briefings & Run Journal

- **Campaign collection & grants:** `campaigns.create` automatically creates a campaign KB collection and applies any `readableCollectionIds` (or YAML `knowledge.readable_collections`) grants. Use **Knowledge** to browse collection item counts and recent items immediately without typing a query, inspect full item bodies and version history (`kb.item_get`), and manage **Reads** / **Read by** grants (`kb.grants_list`, `kb.grant_create`, `kb.grant_revoke`).
- **Briefings & mediated agent tools:** Attach readable collections, KB briefing items (`briefing_items`), or a briefing note (`briefing_text`) under **Knowledge & briefing** on New Campaign (or `runs.start`). Control mediates `kb_search`, `kb_read`, and `kb_write` in-process with server-bound `collectionId`/`runId`/`slot` (`auditor` and `reviewer` stay read-only and never see worker self-justification notes, while internal `run_worker`/`run_advisor` tokens stay `403 FORBIDDEN` on all Door/MCP routes).
- **Authoritative records:** The engine automatically records judged/promoted verdicts, advisor findings/directives, and archived research sources/reports into the campaign collection (`slot: "records"`), viewable live on the Run Workspace **Journal** tab.

Goal and Research campaigns use the same manifest format:

```yaml
# Goal mode
name: add-fp16
mode: goal
repo: https://github.com/org/engine.git
build: cmake --build build
goals:
  - { id: tests, run: ctest --output-on-failure }
  - { id: speed, run: ./bench --fp16, metric: tok_s, op: ">=", value: 120 }
git: { onChampion: pr, branch: thermite/add-fp16 }
```

```yaml
# Research mode
name: allocator-tail-latency
mode: research
topic: How modern allocators keep p99 latency low under high thread contention
questions:
  - Which thread-local caching designs avoid lock contention?
  - What do published benchmarks show for jemalloc vs mimalloc vs snmalloc?
seeds: [https://example.com/allocators-overview]
live: true
```

### Dry-run, launch, and pull champions

```sh
# 1. Validate YAML and verify matched compute machines before spending tokens
thermite run thermite.yaml --dry-run

# 2. Create the campaign and start a run
thermite run thermite.yaml

# 3. Monitor from the CLI (or watch live SSE traces in the Web UI)
thermite status
thermite runs list --json

# 4. Pull an incremental Git bundle of confirmed champions when git.onChampion is "none" (or anytime)
thermite pull <runId> --out champion.bundle
git fetch ./champion.bundle HEAD:refs/heads/thermite-champion
```

### Selecting & Switching Models (Per-Run, YAML, CLI, REST & MCP)

Every run owns its active model configuration (`RunConfig.models`) inside a 3-tier precedence cascade:

1. **Setup › Providers (workspace default):** Choose a default provider and per-provider **Default model** in **Setup › Providers** or via the CLI/MCP `providers.*` actions (`providers.list`, `providers.models`, `providers.update`). Changing Setup defaults later never mutates already-running runs.
2. **Optional portable `thermite.yaml` hint:** Minimal manifests omit `model:` / `models:` completely and inherit Setup defaults. When you want a committed repo manifest to suggest a portable baseline across machines, key it by **`provider_kind`** (never machine-local `prv_*` IDs — `campaigns.dry_run` validates matched enabled providers and warns if `prv_*` appears):

```yaml
# Optional portable model hint (omitted by default)
model:
  provider_kind: anthropic
  model: claude-sonnet-4-5
  effort: high

# Or split roles / advisors / fallback / lanes across ANY connected provider under models:
# models:
#   default: { provider_kind: anthropic, model: claude-sonnet-4-5, effort: medium }
#   fallback: { provider_kind: openai, model: gpt-5.4, effort: low }
#   roles:
#     planner: { provider_kind: anthropic, model: claude-opus-4-1, effort: high }
#   advisors:
#     teachers:
#       - { provider_kind: anthropic, model: claude-opus-4-1, effort: high }
#       - { provider_kind: openai, model: gpt-5.4, effort: high }
#     combiner: { provider_kind: anthropic, model: claude-sonnet-4-5 } # defaults to Teacher 1 when >=2 teachers; set combiner: false to disable
#     auditor: { provider_kind: openai, model: gpt-5.4 }               # defaults to Teacher 1
#     strategist: { provider_kind: anthropic, model: claude-opus-4-1 } # defaults to Teacher 1
#     reviewer: { provider_kind: openai, model: gpt-5.4 }              # defaults to Teacher 1
```

Advisor model precedence cascades cleanly without cross-provider model-ID bleed: `auditor`, `strategist`, `reviewer`, and `combiner` inherit from **Teacher 1** (`teachers[0]`), which inherits from `roles.advisor` and then `default`. When 2–5 teachers are configured, Control fans them out in parallel (tolerating partial failures) and runs the combiner with an anti-loss check so unique teacher directives are never silently dropped.

3. **Per-run selection at launch & live mid-run switching (authoritative):** `runs.start` snapshots the resolved `{ providerId, providerKind, modelId, effort }` into `run.created`, and every submitted attempt stamps immutable `{ providerId, providerKind, providerName, modelId, effort, harness }` provenance in `EVENTS` (visible in **Attempts**, **Attempt Diff**, **Results**, and the **Explorer** `Model` facet).

```sh
# Inspect connected providers, refresh live /models (SSRF-hardened, 5-min cache), and set defaults
thermite providers list
thermite providers models <providerId> --refresh
thermite providers update <providerId> \
  --default-model claude-sonnet-4-5 \
  --default-effort medium \
  --set-as-workspace-default

# Launch a run with an explicit per-run provider, model, or effort override
thermite run thermite.yaml --provider <providerId> --model claude-opus-4-1 --effort high

# Switch model or effort live mid-run on the next attempt (default — preserves warm prompt caches)
thermite runs update-config <runId> \
  --patch '{"models":{"default":{"providerId":"<providerId>","modelId":"claude-sonnet-4-5","effort":"high"}}}'

# Opt-in immediate switch: cancels only the in-flight worker turn (never an active Judge run)
thermite runs update-config <runId> \
  --patch '{"models":{"default":{"modelId":"claude-sonnet-4-5","effort":"xhigh"}}}' \
  --apply-mode apply_now
```

In the Web UI, pick models across **any connected provider** in **Campaigns › New campaign** (`Model` section with collapsed `Role overrides & fallback` covering `Worker`, `Planner`, `Teacher 1..5`, `Combiner`, `Auditor`, `Strategist`, `Reviewer`, and `Fallback`) or switch live from the **Run Workspace** single-line topbar **`⋯ → Model`** menu item (with auto-clearing `Next attempt` strip + `Undo`, and 1-click **Change model → Save & resume** recovery if a provider rejects a model with `model_not_found`). Raw provider credentials and `baseUrl` remain strictly rejected by `providers.update` and MCP; editing a provider's custom `baseUrl` in place is restricted to the owner-session-only **Setup › Providers › Edit endpoint** route (`PATCH /v1/providers/:providerId/endpoint`). Internal `run_worker` / `run_advisor` agents stay structurally blocked from the Control Door and Judge.

### Live Trace: Agent Thread View & Live Steering

Open the **Live trace** tab on any active or completed run to follow workers, planners, and advisors without outer page scrolling (at both `1440px` desktop and `390px` mobile):

- **`Agent | Events` toggle** *(saved in `localStorage`)*:
  - **Agent view:** A single-rail CLI stream scoped to **one lane/actor at a time** (`planner`, `lane-1`, `lane-2`, `advisor` tabs with live status dots — no interleaved `"All"` feed) rendering streaming Markdown, compact 1-line tool rows with durations, folded reasoning blocks, and left-aligned `> ...` operator steers. Hydrates with zero gaps from both persisted `DomainEvent` history (for reloads and completed runs) and Control's bounded in-memory `RunLiveBuffer` (`25` turns / `256 KiB` per active run) delivered inline as the first SSE `snapshot` frame on `GET /v1/runs/:runId/live`.
  - **Events view:** Chronological (`tail -f`) stream with `"All"` + per-lane filters, consecutive delta coalescing (`×N`), and a 300-row windowed tail (`Show earlier`) plus a `Jump to latest` button when scrolled up.
- **Viewport-locked bottom-docked steering composer:** Anchored across both Agent view and Events view inside `ThreadViewport` / `SteeringComposer` (`M.KpiStrip` hides on `Live trace` for maximum reading height). Selecting a lane in Agent view automatically syncs the composer's target lane, with an explicit `"All lanes"` override:
  - Plain **Send** (`Enter` on desktop, `Shift+Enter` for newline; tap **Send** on mobile) calls `terminal.input` (`POST /v1/runs/:runId/terminal`), routing straight into `HarnessSession.steer()` (`delivery: "live"`) for active lanes or queueing 1 turn (`delivery: "queued"`) for idle lanes or paused runs (`"All lanes"` broadcasts live to active lanes and queues idle lanes; completed/closed runs reject with `409`).
  - Opt-in **Keep as active rule** (`Focus` / `Avoid` / `Constraint`, OFF by default and auto-resetting OFF after saving) persists a directive via `runs.directives_mutate` (`POST /v1/runs/:runId/directives`).
- **Deduplicated Inspector on `Live trace`:** When on `Live trace`, the right Inspector drawer shows only **Diff** (suppressing duplicate `Live trace` and `Steer & rules` tabs), while the topbar **Rules** button toggles a compact in-place popover to view and dismiss active rules. On `Summary`, `Attempts`, `Results`, and `Journal`, the Inspector retains all 3 tabs (`Live trace` read-only `Agent | Events`, `Diff`, and `Steer & rules`).

```sh
# Steer an active lane (or omit --lane-id to broadcast to all active lanes / queue idle lanes)
thermite terminal input --run-id <runId> --lane-id lane-1 --data "Focus on register tiling next"

# Save or dismiss a persistent prompt directive
thermite runs directives-mutate --run-id <runId> --action add --kind focus --instruction "Avoid unaligned loads"
```

### Editing an Existing Run In Place (`⋯ → Config`, `thermite edit`, REST & MCP)

Every run snapshots its own authoritative campaign manifest (`campaignYaml`, `campaignRevision`, `judgeEpoch`, `judgeContractDigest`, and pinned `repoId`) inside `thermite_events` so editing a run never mutates `thermite_campaigns.yaml` or sibling runs. All edits follow a 4-tier mutability contract (`@thermite/core/campaign`):

- **Tier 1 (`runtime`) & Tier 2 (`scope`):** Live runtime knobs (`models`, `resources`, `limits`, `git`, `live`) and execution scope (`editable_paths`, `objective`, `limits.{timeoutMs,memoryMb}`, `score.{minEffect,equivalenceBand}`, observational metrics, `knowledge` scope) preserve numerical comparability and save in one step (`next_attempt` by default, or opt-in `apply_now` which aborts only in-flight worker turns and never interrupts Judge jobs).
- **Tier 3 (`judge`):** Evaluation contract edits (`build`, `run`, `check`, `score.{metric,direction}`, `goals`, `guards`, `cases`, `reviewPanel`, `device`, `runtime.*`, research `topic`/`questions`/`seeds`) require the `runs:edit_judge` capability (matched automatically by `autonomous_delegate`'s `runs:*` and `owner`'s `*`; denied to default `operator` unless granted) and `confirmComparabilityBreak: true` when the current epoch has attempts. Control bumps `judgeEpoch`, re-materializes the read-only Judge snapshot outside worker worktrees, carries forward champion code while scoping KPI rollups to the active epoch, and runs a Judge-only Epoch Baseline (1 paired block by default, or 3-block `runAACalibration` with `--calibrate-aa`) before spending Epoch `E+1` worker tokens.
- **Tier 4 (`immutable`):** Identity fields (`mode`, `repo`, `campaignId`, `knowledge.collectionId`) stay immutable — use **Clone as new run** to launch a fresh run pre-hydrated with the modified YAML.

In the Web UI, open **`⋯ → Config`** (or **`⋯ → Git & Mirror`**) in the single-line Run Workspace topbar — or follow deep link `#/runs/<runId>?config=git|paths|commands|limits|yaml|history` — for the lossless **Structured ↔ Raw YAML ↔ History (N)** slide-over drawer, which includes a dedicated **`Git & Mirror`** section alongside Paths, Commands & Goals, Limits & Budgets, Models & Compute, and History. When a run pauses on `Disallowed editable path(s)`, `build_loop`, or `invalid_yaml`, a top recovery banner offers a 2-click **`Edit editable paths` → `+ Add <path>` → `Save & resume`** flow that resolves eligible non-audit blocker needs cleanly without touching `audit_hold` or `approval` holds. Read-only `viewer` grants and `completed`/`closed` runs open a clean **`Overview | YAML | History (N)`** inspection drawer.

```sh
# Interactive TTY edit ($VISUAL / $EDITOR) with server --dry-run diff preview and confirmation
thermite edit <runId>

# Non-interactive paused-run recovery: widen editable_paths, clear non-audit trial_err blockers, and resume
thermite edit <runId> --editable-paths "src/**,build.zig" --resume --resolve-blocking-needs --json

# Tier 3 judge edit from file (or stdin via --yaml -) with explicit comparability break + 3-block A/A calibration
thermite edit <runId> --yaml updated.yaml --confirm-comparability-break --calibrate-aa --reason "Fix bench flags"

# Inspect effective campaign YAML, mutability flags, and revision history via CORE_ACTIONS
thermite runs get-campaign <runId> --json
```

### Explorer Saved Views, Streaming Export & Core Dashboards

- **Explorer (`#/explorer` — Logs & Events):** Filter durable attempt/prepare/system logs, agent traces, domain events, and scrubbed LLM exchanges with structured chips and comma-separated multi-value filters (for example `level:error,warn`, `source:attempt_log,prepare_log`, `run:<runId>`). Save and share custom filter presets in PostgreSQL (`explorer.views_{list,save,delete}`), share deep links via `#/explorer?view=<id>`, inspect full scrubbed prompts/tool calls/responses in the flat right-hand Inspector, and export matching rows as **JSONL** or **CSV** (RFC 4180 with formula neutralization, capped at `50,000` rows / `100 MiB` per request). For full repository history and code artifacts (Plane 1), the export dialog also provides copyable `git clone` and `thermite pull` commands.

```sh
# Stream filtered logs to stdout or a file (Plane 2 telemetry export)
thermite explorer export --query "level:error,warn" --format jsonl --out errors.jsonl
thermite explorer export --run <runId> --format csv --include-payloads --out run-logs.csv

# Manage persisted Explorer Saved Views and run grouped analytics rollups
thermite explorer views --json
thermite analytics query --dataset llm_requests --measures '[{"agg":"sum","field":"cost_usd","alias":"spend"}]' --group-by '["model"]' --json
```

- **Core Dashboards (`#/plugins/dashboards`):** Ships as an always-enabled Core bundled plugin (`core: true`) in the main sidebar with three protected built-in starters (**Token & LLM Request Analytics**, **Run Reliability**, and **Compute & GPU Utilization**). Every chart renders via lazy-loaded `@iammrduncan/magnesium/charts` (`Chart.js`, zero initial-bundle weight outside Dashboards) over typed `analytics.query` rollups and `thermite_metric_samples`, while `Table` widgets support both live Explorer `logs.query` rows (with inline LLM prompt/response previews) and grouped `analytics.query` rollups. Click any chart bar or table row to drill straight into pre-filtered `#/explorer` logs, or click **Duplicate & edit** on a starter to customize a 12-column drag-and-drop dashboard (`thermite plugin dashboards list`).

### Core Notebooks (`#/plugins/notebooks`) & VS Code Remote Kernels

Thermite ships **Notebooks** as a Core bundled plugin (`core: true`) that runs isolated Jupyter kernels (`ipykernel` or any installed kernelspec) directly on enrolled Linux CUDA, Apple Silicon MLX, or CPU runners over NATS — with zero exposed runner ports, zero JupyterLab installed on runners, and coordinated GPU leases so active notebooks never corrupt Hill-Climb Judge timing. See [`packages/control/src/plugins/notebooks/README.md`](../packages/control/src/plugins/notebooks/README.md) for the complete action and Jupyter Server API reference.

- **In the Web UI:** Open **Notebooks** (`#/plugins/notebooks`) from the sidebar — or click **`⋯ → Open in Notebooks`** on any run (`#/runs/:runId`) to launch a notebook pre-wired with that run's frontier commit (`/workspace/repo:ro`), target machine, and container image. Select a target `machine › device` (whole or fractional GPU share), optionally attach pinned `:ro` model/artifact mounts, and work inside the embedded **Jupyter Notebook 7** canvas (synced to Light/Dark mode). Kernels run with `--network=none` by default, persist `/workspace` in a per-notebook volume (`thermite-nbws-<id>`), and auto-stop after `30m` idle.
- **From VS Code ("Existing Jupyter Server"):**
  1. Create a `PolicyGrant` token with `operator` (or `notebooks:{read,write,execute}`) capabilities in **Setup › Access tokens**.
  2. In VS Code's Jupyter extension, pick **Select Another Kernel → Existing Jupyter Server** and enter `https://<control>/v1/plugins/notebooks/jupyter-api` with your token.
  3. Choose any enrolled online machine from the synthesized kernelspec list (for example `thermite-gpu-box-1-cuda0`). Active VS Code kernels register the same GPU leases and appear in **Compute › Machine Detail**.
- **From the CLI & MCP:**

```sh
# List notebooks, create one from a starter template, and start a kernel on a target runner
thermite notebooks list --json
thermite notebooks create --title "Profile champion" --template champion_inspect --json
thermite notebooks kernel-start <notebookId> --machine-id <machineId> --device-ids cuda-0 --json

# Execute a cell synchronously from CLI or MCP (bounded <= 300s) and snapshot findings into Knowledge
thermite notebooks cell-execute <sessionId> --code "import torch; print(torch.cuda.get_device_name(0))" --json
thermite notebooks snapshot-kb <notebookId> --collection-id <collectionId> --json
```

> **Upgrading older runners:** Existing runners continue executing campaign jobs normally and return `409 RUNNER_UPGRADE_REQUIRED` if targeted by a notebook kernel until updated with `join.sh --upgrade`. Opt-in filtered egress (`networkMode: "egress"`) is OFF by default and requires `"allowNotebookEgress": true` in the runner's config (still keeping `--network=none` via a runner-hosted SSRF-filtered Unix-socket HTTP proxy, and blocked over `viaWebPairing`).

### Core Thermy Assistant (`$skills`, `/compact`, Per-Campaign `⌘J` Overlay & Offline Docs)

Thermite ships **Thermy** as a bundled default-on core assistant (`packages/control/src/plugins/thermy/`, opt out with `setup.sh --no-thermy` / `THERMITE_DISABLE_THERMY=1`) running in-process on `@iammrduncan/fxbot-sdk` with Morning Desk Home, Gmail-style Inbox (`#/plugins/inbox`), full-screen Workbench (`#/plugins/thermy`), and a page-aware `⌘J` / `Ctrl+J` corner overlay:

- **7 bundled zero-network `$skill` playbooks:** Invoke any playbook from the composer with `$<slug>` or leading `/<slug>` (with autocomplete), and enable or disable individual skills per owner in **Setup › Thermy › Bot plugins**:
  - `$campaign-setup` — author, validate, and dry-run `thermite.yaml` campaigns
  - `$inspect-run` — fast health and status briefing on active, paused, or finished runs
  - `$goal-diagnosis` — triage stalled, build-looping, or non-converging `goal` runs
  - `$experiment-review` — scientific audit of candidate diffs, A/A noise, guards, and Inbox holds
  - `$compute-triage` — debug runner joins, wall proofs, GPU pools, P2P/overlay links, and quarantine
  - `$template-guide` — choose campaign mode (`hill_climb`, `goal`, `research`) and adapt starter templates
  - `$kb-research` — cross-collection Knowledge Base search, KB grants, and optional online web blending
- **Per-campaign `⌘J` / `Ctrl+J` overlay & live read-only tab switching:** Opening `⌘J` on any run loads that campaign's dedicated overlay thread (`0` empty threads created while browsing; the thread is created on your first message). If you navigate to another campaign while Thermy is mid-reply, the active stream stays pinned until completion with an inline **Switch to `<campaign>` thread** button, and the header's **Start fresh thread** icon resets only the current overlay scope. Thermy inspects structured view state (`thermite_screen_read`) and can switch allowlisted read-only `RunView` tabs, toggle the Inspector, open Attempt diffs, adjust Attempts/Journal filters, and preview Config sections live (`thermite_screen_navigate`) — strictly read-only, with zero mutating DOM clicks.
- **Context commands (`/clear`, `/fresh`, `/compact`, `/new`, `/stop`) & Soul override (`Setup › Thermy › General`):**
  - Type `/` in any Thermy composer (Morning Desk Home, Workbench, or `⌘J` overlay; navigate with `↑`/`↓`, accept with `Tab` or `Enter`, dismiss with `Esc`) for context commands and installed bot-plugin commands: `/clear [next]` (or `/new [next]`) starts a clean thread with no prior summary on campaign/inbox scopes (and rotates cleanly on general chat), `/fresh [next]` rolls over from a targeted summary, `/compact [keep]` summarizes the current thread into a fresh session (the UI rebinds automatically via `session_moved` SSE without snapping back), and `/stop` cancels an active turn.
  - Idle compaction defaults to `30` minutes idle (`0` disables, or `5–1440` minutes) and `30,000` minimum tokens (`1,000–1,000,000`) for both general and campaign threads, editable under **Setup › Thermy › General › Compaction** (API/CLI `thermy.config_update` also accepts `compactProvider` and `compactModel`).
  - Expand the collapsed **Thermy Soul** fold in **Setup › Thermy › General** to customize Thermy's persona (`soulOverride`, preserved across upgrades) or click **Reset to default** to return to the auto-updating Thermite default Soul.
- **Offline-first bundled v1 docs (`thermite_docs_search` / `thermite_docs_read`):** Thermy searches and reads `35` canonical v1 documentation, package/plugin README, and starter template files directly from the running Control build (`0` network calls, full `offlineMode` support). When online and enabled in **Setup › Web**, `thermite_web_*` tools remain available as an optional fallback for external docs (`usethermite.com` and GitHub).

### Setup › Plugins (Installed vs. Available & Deterministic Fingerprints)

**Setup › Plugins** separates **Installed plugins** (with Enable/Disable toggles via `plugins.set_enabled`, Uninstall, and a `Default` badge for plugins seeded via `THERMITE_ENABLE_PLUGINS`) from **Available bundled plugins** discovered from `plugins/` (with 1-click Install). Unknown plugin sources are rejected by `plugins.install` instead of inserting placeholder rows. Every plugin row, Setup plugin tab, and sidebar plugin tab renders a deterministic `<PluginIcon>` bloom fingerprint that adapts automatically to both Light and Dark themes.

### Appearance, Surface Styles, Pluggable Themes & Thermy Avatar (`Setup › Appearance`)

Open **Setup › Appearance** (or follow **Manage themes** from your profile menu) to configure color mode (`System | Light | Dark`, persisted per browser in `localStorage["thermite-theme"]` across both `/` and `/docs`), surface style, color theme, and Thermy's avatar:

- **Surface Style (`Cozy` [default] · `Glass` · `Crisp`):** Built directly into `@iammrduncan/magnesium` and persisted in `settings.theme.surface` (pre-paint cached in `localStorage["thermite-theme-surface"]` across `/` and `/docs`). **`Cozy`** (default) uses an airy alabaster Light / lifted charcoal-slate Dark canvas with pure elevated cards and softer corners; **`Glass`** floats neutral frosted panes over an atmospheric backdrop (automatically falling back to opaque surfaces under `prefers-reduced-transparency: reduce` or unsupported browsers); and **`Crisp`** renders the tight `4px / 6px / 8px` flat `1px`-hairline baseline.
- **Thermite (Default) + Bundled CSS-only theme plugins (orthogonal to Surface Style):** **Thermite (Default)** pairs Warm Orange accents with **Blue Flame Thermy**. Optional bundled themes (off by default) harmonize across `Crisp`, `Cozy`, and `Glass` via pure `--cozy-*`, `--glass-*`, and `--scrollbar-*` tokens: **`plugins/theme-cobalt`** (Cool Blue Flame oxy-cobalt palette with separated indigo working status), `plugins/theme-dracula` (official Dracula Dark & Alucard Light), `plugins/theme-slate` (cool blue-slate Light & Dark), and `plugins/theme-high-contrast` (WCAG AAA Light & Dark, locking opaque rendering even when `Glass` is selected). Click **Install & apply** on any bundled theme in **Setup › Appearance** — Control injects `<link id="thermite-theme-css">` server-side on `/` and `/docs` for zero-FOUC cold loads, and automatically resets `thermite_settings["theme"].plugin` to `null` (preserving `surface` and `avatar`) if the active theme plugin is disabled or uninstalled.
- **Blue Flame Thermy & Avatar Studio:** Thermite's live cursor-following **Blue Flame Thermy** (`@iammrduncan/magnesium/avatars`) is customizable right inside **Setup › Appearance** via the embedded `<LookEditor />` (`34` SVG shapes × `12` OKLCH colors, moods, and accessories, persisted in `settings.theme.avatar` with 1-click Reset to Blue Flame default) and updates the sidebar `<Mark />`, Login `<Thermy />`, and empty states immediately.
- **2-file theme plugin contract (`plugin.json` + `theme.css`):** Theme plugins require zero JavaScript, zero PostgreSQL schemas, and cost zero runtime resources when disabled. Place a folder with `plugin.json` and `theme.css` under `plugins/` (or install from a local path via **Setup › Plugins** or `thermite plugins install`):

```json
{
  "name": "theme-my-palette",
  "version": "1.0.0",
  "description": "Custom token palette for Light and Dark modes.",
  "license": "Apache-2.0",
  "extensions": {
    "com.usethermite": {
      "minThermite": "1.0.0",
      "css": "./theme.css",
      "theme": {
        "label": "My Palette",
        "modes": ["light", "dark"],
        "swatches": { "bg": "#0f172a", "card": "#162033", "fg": "#f1f5f9", "accent": "#6366f1" }
      }
    }
  }
}
```

```css
/* theme.css — token-only overrides (no !important needed) */
:root,
:root.light {
  color-scheme: light;
  --background: #f8fafc;
  --card: #ffffff;
  --surface-header: #eef2f6;
  --primary: #4338ca;
  --primary-foreground: #ffffff;
}
:root.dark {
  color-scheme: dark;
  --background: #0f172a;
  --card: #162033;
  --surface-header: #1e293b;
  --primary: #818cf8;
  --primary-foreground: #090d16;
}
```

- **Token-only CSS safety rules:** Before mounting `GET /v1/plugins/<name>/theme.css?v=<hash>` (`text/css; charset=utf-8`, `X-Content-Type-Options: nosniff`, immutable cache), Control validates and sanitizes the stylesheet (`<= 64 KiB` UTF-8, comments stripped, backslash escapes rejected/decoded):
  - **Allowed:** `:root`, `html`, `:root.light`, `:root.dark`, `html.light`, `html.dark`, `:root[data-theme="<name>"]` (with `.light`/`.dark`), `@media (prefers-color-scheme: light|dark)`, CSS custom properties (`--*`), `color-scheme`, and `.lucide { stroke-width }`.
  - **Blocked:** `url(`, `image-set(`, `src(`, `cross-fade(`, `element(`, `expression(`, `@import`, `data:`, `http://`, `https://`, `//`, `javascript:`, `</style`, arbitrary element/class/attribute selectors, and UI redressing rules. Any unsafe stylesheet is rejected on install/load with `VALIDATION_ERROR`.

---

## 4. Day-2 Operations

When installed via `setup.sh`, `/usr/local/bin/thermite` wraps both host lifecycle operations (`deploy/thermite`) and the unified CLI:

| Operation | Command | Behavior |
| --- | --- | --- |
| **Status & health** | `thermite status [--json]` | Reports Control `/v1/health`, running campaigns, open needs, and enrolled machines (host wrapper forwards `--json`/`--url`/`--token` to the Node CLI, falling back to `compose exec -T control` if `/opt/thermite/app` is absent). |
| **Logs** | `thermite logs [control\|nats\|db] --follow --tail 100` | Streams container logs from the 3-service Compose stack. |
| **Start / stop** | `thermite up` / `thermite down` | Bootstraps authenticated NATS NKeys/`users.conf` (`--init-nats-config`) before first `nats` start and starts or stops `control`, `nats`, and `db` without removing volumes. |
| **Backup PostgreSQL** | `thermite backup [--out /path/to/backup.sql]` | Runs `pg_dump` against `db` and writes an atomic `0600` SQL dump (accepts positional or `--out`; default under `/var/lib/thermite/backups/`). |
| **Restore PostgreSQL** | `thermite restore --in /path/to/backup.sql` | Restores a SQL dump via `psql -v ON_ERROR_STOP=1` (accepts positional or `--in`). |
| **Zero-downtime update with rollback** | `thermite update [v1.x.y]` | Takes a pre-update PostgreSQL backup, updates `THERMITE_IMAGE` in `/opt/thermite/.env`, pulls and restarts `control`, polls `/v1/health`, and **automatically rolls back `.env` and restarts the previous version** if health does not return `200`. |
| **Safe host update dropbox** | `thermite-control.path` -> `thermite apply` | Because `control` never mounts the host container socket, host `systemd` (`thermite-control.path` -> `thermite-control.service`) watches `/var/lib/thermite/control/requests/*.json` and runs `thermite apply`. Each request is atomically moved into root-owned `0700` `processed/` before opening with `O_NOFOLLOW`, version tags are strictly validated against shell metacharacters, `thermite update` runs, and an atomic `0600` receipt is written to root-owned `receipts/`. Ready for automated or future UI-triggered updates; **Setup › System** currently displays the copyable CLI `thermite update` and `thermite backup` commands. |
| **Rotate secret key** | `thermite rotate-key` | Guides safe `/etc/thermite/secret.key` rotation and guards against invalidating active sealed secrets. |
| **Uninstall** | `thermite uninstall [--purge]` | Stops and removes `systemd` units and `/opt/thermite` (with canonical path guards blocking `/` or system directories), prints packages recorded in `/etc/thermite/packages`, and preserves `/var/lib/thermite` unless `--purge` is explicitly passed. |

---

## 5. Running from Source Checkout

Prerequisites: **Node.js `>= 22.19`** (`22.22+` recommended), `git`, and Docker or Podman for backing services.

```sh
# Install workspace dependencies, build Magnesium bundles (/ and /docs), and extract pinned Notebook 7 static UI assets
npm ci
npm run build:ui
npm run build:notebooks-ui
```

### Option A: Zero-container Dev Playground (fastest UI/API/CLI loop)

Boots a real Control server backed by in-process PGlite (`pg_trgm` enabled), an in-process JetStream broker, a real bare Git mirror, and seeded demo data (`owner` / `thermite-dev`):

```sh
npm run dev:portal
# Web UI: http://127.0.0.1:8800/
# Portal: http://127.0.0.1:8800/docs
```

### Option B: Full local stack with real PostgreSQL 18 + NATS JetStream

```sh
# 1. Start backing services (PG 18 pgvector + NATS 2.15.1 JetStream)
docker compose -f deploy/compose.dev.yaml up -d

# 2. Boot production Control daemon directly from TypeScript source
THERMITE_DATABASE_URL=postgres://thermite:thermite-dev@127.0.0.1:5432/thermite \
  THERMITE_NATS_URL=nats://127.0.0.1:4222 \
  THERMITE_DATA_DIR=./.dev/v1-data \
  THERMITE_NO_AUTH_LOOPBACK=1 \
  npm run control

# 3. In another terminal, enroll and run a local runner from source
node packages/cli/src/bin.ts machine token --label dev-local --json
node packages/cli/src/bin.ts join http://127.0.0.1:8800 --token <token> --skip-service
npm run runner
```

### Installing `v1` from a Git Checkout (Pre-Release VM Dogfooding)

Before `v1.0.0` images and release tarballs are published to `ghcr.io`, install Control, remote runners, and the signal server directly from a `v1` checkout:

#### Control VM

Full `systemd` install (provisions `/etc/thermite/secret.key`, `/var/lib/thermite/*`, `/opt/thermite/app` with `plugins/p2p-webrtc` and `plugins/net-wireguard`, builds the Control image locally from `deploy/Dockerfile`, and boots with `THERMITE_PLUGINS_DIR=/app/plugins` and `THERMITE_ENABLE_PLUGINS=p2p-webrtc,net-wireguard`):

```sh
git clone -b v1 https://github.com/iammrduncan/thermite.git
cd thermite
THERMITE_SOURCE_DIR="$PWD" \
  THERMITE_INSTALL_URL=https://raw.githubusercontent.com/iammrduncan/thermite/v1 \
  THERMITE_APP_TARBALL_URL=https://github.com/iammrduncan/thermite/archive/refs/heads/v1.tar.gz \
  sudo -E bash setup.sh
```

`THERMITE_INSTALL_URL` (or `--install-url`) defaults to `https://usethermite.com` (`setup.sh` / `join.sh`). Setting it during a pre-release `v1` install persists in `/opt/thermite/.env` so **Compute › Add machine** copies a working `curl | sh` join command pointing at `v1` automatically.

Or run Compose directly from the checkout after `/etc/thermite/secret.key`, `/var/lib/thermite/{data,nats,control/requests}`, and `THERMITE_PG_PASSWORD` (for example via `/opt/thermite/.env`) are provisioned:

```sh
docker compose -f deploy/compose.yaml build control
docker compose -f deploy/compose.yaml run --rm --no-deps control \
  node --experimental-strip-types --disable-warning=ExperimentalWarning \
  packages/control/src/bin.ts --init-nats-config
docker compose -f deploy/compose.yaml up -d --build
```

#### Stateless signal server (`deploy/signal/` — not a data/TURN relay)

Deploy the stateless WebRTC handshake signal server to your own Cloudflare Workers account (Free Tier Durable Object), or self-host it with Node 22:

```sh
# Option 1: Cloudflare Workers (attach your custom domain such as signal.example in Cloudflare)
cd deploy/signal
npx wrangler deploy

# Option 2: Self-hosted Node 22 signal server (terminate TLS in front for wss://signal.example/signal)
HOST=0.0.0.0 PORT=8787 node --experimental-strip-types --disable-warning=ExperimentalWarning \
  deploy/signal/src/node-server.ts
```

Point Control at your signal server URL in **Setup › P2P Runners**, or pass `--signal-url wss://signal.example/signal` when joining runners.

#### Remote Runner VM (Linux or macOS Apple Silicon)

Create a pairing token in Control (**Compute › Add machine**), then join from a `v1` checkout (copies `plugins/p2p-webrtc` and `node_modules` with `node-datachannel` into the local runner bundle):

```sh
git clone -b v1 https://github.com/iammrduncan/thermite.git
cd thermite
npm ci
THERMITE_SOURCE_DIR="$PWD" sh join.sh --pair thm_pair_v1_example
```

Append `--signal-url wss://signal.example/signal` when using a self-hosted signal server, `--name runner-vm` for a custom label, or `--wall host` when running without container isolation.

### Useful dev scripts

```sh
npm run check -- --all             # typecheck, Biome lint, check:public, check:design, all tests, build:ui
npm run build:notebooks-ui -- --check  # verify SHA-256-pinned BSD-3-Clause Notebook 7 static bundle
npm run docs:generate              # regenerate docs/reference/api-mcp-cli.md from CORE_ACTIONS
npm run design:dev                 # dev-only @iammrduncan/magnesium design system gallery (:5174)
```
