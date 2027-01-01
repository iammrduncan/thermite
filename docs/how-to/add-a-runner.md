---
title: Add a runner
description: Enroll Linux or macOS Apple Silicon compute runners directly, over WebRTC P2P, or over Tailscale/WireGuard; verify wall proofs; and upgrade, drain, retire, or delete machines.
diataxis: how-to
---

Enroll additional Linux (`x86_64` / `arm64`) or macOS Apple Silicon machines to pool their CPUs and GPUs into Control. Runners hold zero PostgreSQL credentials, zero Web UI, and zero model API keys — they execute isolated `JOBS` and stream `LIVE` logs over NATS.

## Option 1: Join directly (LAN, VPN, or HTTPS reverse proxy)

Use this path when the new machine can reach Control directly over HTTPS, LAN, or an existing VPN.

### 1. Mint a single-use join token

Open **Compute › Add machine** in the Web UI, select the target platform (**Linux (systemd)**, **macOS MLX (launchd)**, or **CLI Join**), enter a machine label, and click **Mint join token**. Or mint one from the CLI:

```sh
thermite machine token --label gpu-workstation --ttl 900
```

Tokens expire in `15` minutes (`900` seconds) by default and are **not burned** if preflight checks fail.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../assets/screenshots/compute-add-machine-dark.webp" />
  <img src="../assets/screenshots/compute-add-machine-light.webp" alt="Add compute machine dialog over the Compute pool showing target platform tabs, container isolation wall, masked one-time join token, and generated join command" />
</picture>

### 2. Run the join command on the new machine

On a fresh **Linux** machine (defaults to `--wall container` with `systemd`):

```sh
curl -fsSL https://usethermite.com/join.sh | sudo sh -s -- \
  https://control.example.com \
  --token thm_join_example \
  --wall container \
  --name gpu-workstation
```

On a fresh **macOS Apple Silicon** machine (defaults to `--wall host` with `launchd` for native `device-metal` / MLX access):

```sh
curl -fsSL https://usethermite.com/join.sh | sh -s -- \
  https://control.example.com \
  --token thm_join_example \
  --wall host \
  --name apple-silicon-mac
```

If `thermite` is already installed on the machine:

```sh
thermite join https://control.example.com \
  --token thm_join_example \
  --name gpu-workstation \
  --wall container
```

Before modifying disk or burning the token, `join.sh` calls `GET <control>/v1/health` and `POST <control>/v1/machines/preflight`, prints the join plan (Node.js `>= 22.19`, `git`, `podman` on Linux, detected `Devices / CDI` readiness, thin runner bundle, and enrollment directory `/var/lib/thermite/runner`), and prompts `[y/N]`. Pass `--dry-run` to inspect without prompting or `-y` / `--yes` for unattended joins.

During enrollment, the runner mints a local Ed25519 NKey (`runner.nk`, `0600`), probes container engine reachability (`podman info` / `docker info`) under the active runner user, runs its fail-closed `wall.selfTest()`, registers only its public key via `POST /v1/machines/enroll`, connects over NATS TLS (`:4222`) or WebSocket fallback (`wss://<control>/nats`), and writes its OS service unit (`thermite-runner.service` on Linux or `/Library/LaunchDaemons/com.usethermite.runner.plist` on macOS). On Linux, generated `systemd` units enable `PrivateTmp=yes`, `ProtectKernelTunables=yes`, and `ProtectKernelModules=yes`, setting `Delegate=yes` (and omitting `NoNewPrivileges=yes` for rootless Podman `newuidmap`/`newgidmap` and `--cpuset-cpus`) under `--wall container` while retaining `NoNewPrivileges=yes` under `--wall host`. Follow any printed activation commands if you did not run as root. *(Note: standalone runners joined with `join.sh` default to `/var/lib/thermite/runner`; the co-located local runner installed by `setup.sh` runs under dedicated `User=thermite-runner` with state in `/var/lib/thermite-runner`.)*

*(Optional runner plugins: pass repeatable `--device-plugin device-rocm` or `--device-plugin device-vulkan` for AMD/Vulkan GPUs; `join.sh` also auto-detects NVIDIA drivers and runs `nvidia-ctk cdi generate --output=/etc/cdi/nvidia.yaml` when run with `sudo`. For artifact provider plugins such as `machinelearning-models`, `machines.enroll` returns `recommendedArtifactPlugins` for active Control artifact plugins and `join.sh` / `thermite join` automatically enables any matching plugin already staged on disk — pass repeatable `--artifact-plugin <slug>` to override with an explicit list, or `--no-artifact-plugins` to keep artifact providers disabled at join time. You can also toggle installed artifact providers live after enrollment from **Compute › Machine Detail** or `thermite machines set-artifact-plugins` without SSH or restarting the runner.)*

## Option 2: Join across NAT with WebRTC P2P (`--pair`)

When runners sit behind home routers or private VPC NATs with no inbound ports open on Control, enable the optional [`plugins/p2p-webrtc`](../../plugins/p2p-webrtc/README.md) plugin under **Setup › Plugins**.

### 1. Save Control's reachable addresses once

Open **Setup › P2P Runners** (or call `p2p.configure_network`):

1. Click **Detect local interfaces** to inspect live LAN, Tailscale, WireGuard, and localhost addresses.
2. Save whichever endpoints apply to your lab (for example `http://203.0.113.10:8800` for LAN, `https://control.example.com` for reverse proxy, or `http://198.51.100.1:8800` for WireGuard/Tailscale) and click **Save addresses**.

### 2. Copy and run the pairing command

Open **Compute › Add machine**. Control encodes your saved addresses, signaling URL, `controlPubKey`, and a single-use expiring enrollment token into one `thm_pair_v1_...` pairing token:

- **Fresh machine (`curl | sh`):**

  ```sh
  curl -fsSL https://usethermite.com/join.sh | sh -s -- --pair thm_pair_v1_example
  ```

- **CLI already installed** (also accepts `thermite pair <token>`):

  ```sh
  thermite join --pair thm_pair_v1_example
  ```

By default (`--via auto`), the runner prefers the lowest-overhead reachable path at runtime:

1. Direct NATS (`TLS :4222` or `WSS :8800/nats`)
2. WireGuard / Tailscale
3. WebRTC P2P

If a runner can reach Control directly on the LAN or an existing VPN, it skips WebRTC automatically.

### Self-host the stateless signal server (optional)

WebRTC pairing defaults to `wss://signal.usethermite.com` — an auditable stateless handshake signal server (`<= 4 KiB` frames, `60s` room TTL, `32`-message cap, zero disk/IP logging, and **zero Thermite-hosted TURN or data relay**). Once ICE connects, signaling closes and NATS plus Git-HTTP traffic flow directly peer-to-peer under mutual Noise/Ed25519 + DTLS encryption.

To run your own signal server from [`deploy/signal/`](../../deploy/signal/README.md):

```sh
# Self-hosted Node 22 signal server (terminate TLS in front in production)
HOST=0.0.0.0 PORT=8787 node --experimental-strip-types deploy/signal/src/node-server.ts

# Or deploy to your own Cloudflare Workers account
cd deploy/signal && npx wrangler deploy
```

Set your custom URL in **Setup › P2P Runners** or pass `--signal-url wss://signal.example/signal`. On strict symmetric NATs or UDP-blocked networks, Thermite never falls back to a Thermite-hosted relay — use Direct WSS, Tailscale, WireGuard, or your own TURN server via `--turn turns:turn.example:5349`.

## Option 3: Join over Tailscale or WireGuard (`--via`)

To skip auto-probing or use managed overlay helpers, enable [`plugins/net-wireguard`](../../plugins/net-wireguard/README.md) (no bundled VPN binaries and no silent `sudo`) and specify `--via`:

- **Tailscale (`--via tailscale`):** Check **Setup › WireGuard & Tailscale** for `tailscale status --json` and non-root `tailscaled -tun=userspace-networking` status. On the runner, authenticate from a `0600` file so keys never appear in `argv`:

  ```sh
  thermite join --pair thm_pair_v1_example \
    --via tailscale \
    --tailscale-auth-key-file /etc/thermite/tailscale.key
  ```

- **WireGuard (`--via wireguard`):** Generate a host-scoped `/32` peer config in **Setup › WireGuard & Tailscale** (rejects `0.0.0.0/0` and `::/0`), install the `0600` config, bring up the interface explicitly, and join:

  ```sh
  wg genkey | tee thermite0.key | wg pubkey
  # Paste the public key into Setup > WireGuard & Tailscale (e.g. 198.51.100.2/32),
  # insert your private key into thermite0.conf, then activate:
  chmod 600 thermite0.key thermite0.conf
  sudo install -m 600 thermite0.conf /etc/wireguard/thermite0.conf
  sudo wg-quick up thermite0

  thermite join --pair thm_pair_v1_example --via wireguard
  ```

## Verify devices and wall proofs

Open **Compute** (`#/compute`) and click the new machine to open **Machine Detail**:

1. Confirm the machine shows **Online** and lists every expected `cpu`, `cuda`, `metal`, `rocm`, or `vulkan` device with **Ready** probe status.
2. Check the **Wall proof** indicator:
   - `--wall container` verifies container isolation (`boundary: "container"`, `--network=none`, dropped capabilities, `no-new-privileges`, `-pgid` orphan process kills, and `--read-only` rootfs on non-CDI jobs; NVIDIA CDI GPU jobs run in an ephemeral overlay so device hooks can initialize).
   - `--wall host` reports `boundary: "app"` honestly with unisolated OS probes explicitly marked skipped, host `process.env` scrubbed, and hidden judge inputs refused by default unless runner-local `runtimePolicy.allowHostHiddenInputs: true` is set in `runner.json`.
3. To re-run the wall self-test on demand after fixing drivers, CDI, or container permissions, click **Reverify wall** in Machine Detail or run:

```sh
thermite machines reverify --machine-id <machineId>
```

## Upgrade, drain, retire, or delete a runner

- **Upgrade in place (no new join token required):** Preserves `runner.json` and `runner.nk` (`/var/lib/thermite/runner/` on standalone `join.sh` runners, or `/var/lib/thermite-runner/` on a `setup.sh` local host runner) and restarts the OS service:

  ```sh
  curl -fsSL https://usethermite.com/join.sh | sudo sh -s -- --upgrade --version v1.0.0-alpha.6
  ```

- **Drain before maintenance:** Stops new job leases while letting active jobs finish cleanly; restore with `undrain`:

  ```sh
  thermite machines drain --machine-id <machineId> --reason "Kernel update"
  thermite machines undrain --machine-id <machineId>
  ```

- **Disconnect and retire permanently (`POST /v1/machines/:machineId/retire`):** Stops scheduling, cancels active jobs, revokes NATS runner credentials, and keeps the machine visible in **Compute** as **Retired**. Run on the runner host to remove local enrollment files and retire the machine record in Control:

  ```sh
  thermite leave --retire
  ```

  Or retire a machine directly from Control via **Compute** / **Machine Detail** or the CLI:

  ```sh
  thermite machines retire --machine-id <machineId> --reason "Decommissioned"
  ```

- **Delete a retired machine (`DELETE /v1/machines/:machineId`):** Once a machine is **Retired** and has zero active jobs, permanently remove its row from **Compute** and clean up plugin presence tables (while preserving historical runs, attempts, events, logs, and telemetry). Open **Compute** (`#/compute`) and choose **Delete** from the retired row's `⋯` menu, click **Delete machine** in **Machine Detail** (`#/compute/:machineId`), or run:

  ```sh
  thermite machines delete --machine-id <machineId> --reason "Decommissioned"
  ```

  Attempting to delete a non-retired machine or one with active jobs returns `409 CONFLICT`; retire the machine first.

You are done when the machine appears **Online** in **Compute** with passing wall proofs and ready devices.

## Next steps

- [Configure runtimes and artifacts](configure-runtimes-and-artifacts.md) — set up CDI GPU passthrough, custom containers, and read-only host artifacts.
- [Troubleshoot](troubleshoot.md) — resolve NAT failures, wall self-test errors, and `RUNNER_UPGRADE_REQUIRED`.
- [Security and isolation](../explanation/security-and-isolation.md) — how runner walls, Ed25519 NKeys, and job tokens isolate execution.
- [API, MCP, and CLI reference](../reference/api-mcp-cli.md#machines) — complete `machines.*` action reference.
