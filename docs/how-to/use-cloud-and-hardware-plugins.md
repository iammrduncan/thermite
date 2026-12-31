---
title: Use optional cloud, hardware, networking, and extension plugins
description: Install and operate optional compute (compute-ssh, compute-runpod), GPU device (device-rocm, device-vulkan), ML weight caching (machinelearning-models), networking (p2p-webrtc, net-wireguard), and agent/KB plugins (skills-mcp, knowledge-ingest-pdf), plus current platform and HPC boundaries.
diataxis: how-to
---

Extend Thermite Control and runners with open-source (Apache-2.0) optional plugins for cloud GPU provisioning, SSH host enrollment, AMD ROCm / Vulkan GPUs, cached ML model weights, NAT-traversing networking, external MCP skills, and PDF/DOCX ingestion. Disabled plugins incur zero processes, zero timers, zero database tables, and zero UI bytes.

**Prerequisites:** A running Thermite Control instance ([install guide](../tutorials/install.md)) and an owner browser session or `PolicyGrant` token with `plugins:manage` (install/uninstall) and `settings:write` (enable/disable).

## 1. Install, enable, and seal plugin secrets

Install any optional plugin from **Setup › Plugins** (`#/setup/plugins`) or via the `thermite` CLI:

```sh
# Install an optional community plugin by registry slug
thermite plugins install --source compute-runpod --json

# Enable or disable an installed plugin
thermite plugins set-enabled compute-runpod --enabled true --json

# List installed plugins and their status
thermite plugins list --json
```

> **Automatic secret sealing (`secret: true`):** Whenever a plugin's `plugin.json` declares a setting with `"secret": true` (such as `compute-runpod`'s `runpod_api_key` or `knowledge-semantic`'s `embedder_api_key`), Control automatically strips the value from plaintext `thermite_plugins.settings` and seals it into AES-256-GCM encrypted `thermite_secrets` (`t.secrets`) keyed by `/etc/thermite/secret.key`. Pass secret settings safely via **Setup › Plugins** or `thermite plugins install --source <slug> --settings '{"runpod_api_key":"..."}'`.

## 2. Cloud and SSH compute provisioners

### Provision runners over SSH (`compute-ssh`)

Use **`compute-ssh`** ([plugin guide](../../plugins/compute-ssh/README.md)) to probe, preflight (`discover`, `provision`), and decommission (`terminate`) Linux workstations or lab servers over hardened OpenSSH:

- Configure `targets` (`[{ id, label, host, port?, user, identityFile?, strictHostKeyChecking?, wallMode?, runnerDir? }]`), `sshBin`, and `connectTimeoutSeconds`.
- `compute-ssh`'s `ComputePlugin.enroll` driver pipes join tokens strictly over SSH `stdin` (never placed in remote command-line `argv`) and verifies `wallProof.passed === true` before marking the machine ready.

### Spin up on-demand GPUs on RunPod (`compute-runpod`)

Use **`compute-runpod`** ([plugin guide](../../plugins/compute-runpod/README.md)) to provision, enroll, and tear down rented GPU pods through the RunPod GraphQL API (`https://api.runpod.io/graphql`):

1. Install and enable `compute-runpod`, supplying your `runpod_api_key` (sealed automatically into AES-256-GCM `t.secrets`), your reachable `controlUrl` (optional default for enrollment), and optional pool defaults (`cloudType`: `SECURE` | `COMMUNITY` | `ALL`, `gpuCount`, `defaultImage`: `ghcr.io/iammrduncan/thermite`).
2. Mint a single-use join token (`thermite machines token-create --label rp-gpu-01 --json`) and deploy the pod with `thermite compute-runpod provision --target-id "NVIDIA RTX 4090" --label rp-gpu-01 --control-url https://control.example.com --join-token <token> --json` (or run `compute-runpod provision` followed by `compute-runpod enroll --instance-id <podId> --join-token <token> --control-url https://control.example.com --json` to poll for `wallPassed: true` with automatic teardown on failure). The pod launches `ghcr.io/iammrduncan/thermite` with `--auto-join --wall host` over Control's WSS `/nats` fallback transport (`THERMITE_NATS_PREFER_WS=1`), scrubbing `THERMITE_JOIN_TOKEN` from `process.env` before running wall checks or workloads.
3. Confirm the RunPod machine appears online with `wallPassed: true` in `thermite machines list --json` (inside RunPod pods, `wall-host` reports `boundary: "app"` and `device-cuda` verifies `nvidia-smi` cleanly without requiring nested Docker/Podman). Because `wall-host` refuses hidden judge inputs by default unless runner-local `runtimePolicy.allowHostHiddenInputs: true` is configured, and mixed clusters never spill unpinned jobs onto `wall-host` when container runners match, pin the RunPod machine explicitly in **Compute allocation** (`resources.machine_id`, `resources.machines[]`, or `resources.pools[].machine_id`) when mixing with container runners. Run `thermite compute-runpod terminate --instance-id <podId> --json` when the run finishes so you stop paying for idle GPUs.

## 3. Additional GPU hardware drivers

Linux NVIDIA CUDA (`device-cuda`), macOS Apple Silicon Metal (`device-metal`), and CPU (`device-cpu`) ship in core `@thermite/runner`. Install optional runner device plugins for other GPU vendors:

- **AMD ROCm GPUs (`device-rocm` — [plugin guide](../../plugins/device-rocm/README.md)):** Probes AMD GPUs via `rocm-smi` and `/dev/kfd`, exposes `rocm` devices for `device: rocm` campaigns, and enforces drain checks (`drainMaxUtilPct`, default `15%`). Ensure the runner user belongs to the Linux `video` and `render` groups.
- **Vulkan GPUs (`device-vulkan` — [plugin guide](../../plugins/device-vulkan/README.md)):** Discovers Linux DRM/Mesa (`/dev/dri`) and macOS MoltenVK devices for `device: vulkan-gpu` campaigns, with optional `icdFilenames` (`VK_ICD_FILENAMES`).

Verify detected devices on any runner host with `thermite detect-devices --json`.

## 4. Cache ML weights and datasets (`machinelearning-models`)

Install **`machinelearning-models`** ([plugin guide](../../plugins/machinelearning-models/README.md)) to avoid re-downloading multi-gigabyte Hugging Face checkpoints on every run while keeping execution containers `--network=none`:

- Adds a **Models** view (`nav.item`, configurable via `showNavItem`), **Setup › ML Models**, and machine-level cache telemetry (`compute.machine.summary` / `compute.machine.detail`).
- Fresh runners auto-enable `machinelearning-models` on join via `recommendedArtifactPlugins` when staged on disk (override with `--artifact-plugin` or `--no-artifact-plugins`), while already-enrolled runners toggle it live with zero SSH or restarts in **Compute › Machine Detail** or `thermite machines set-artifact-plugins`. Once enabled on Control, Thermy immediately gains read-only `ml.models.{list,get,resolve}` and opted-in mutating `ml.models.{pin,unpin,prewarm,verify,prune,scan}` tools under `callerGrant ∩ thermyGrant` and your permission mode.
- Downloads pinned Hugging Face revisions or HTTP(S) files during Phase 1 `prepare` (or discovers pre-staged local weights on runner disk), verifies SHA-256 digests, caches them in content-addressed runner storage (`container_volume` or `runner_host`), and mounts them read-only under `/models/...` via `runtime.mounts[]`.
- See [Configure runtimes and artifacts](configure-runtimes-and-artifacts.md) for `runtime.mounts[]` YAML syntax.

## 5. Networking and NAT traversal (`p2p-webrtc`, `net-wireguard`)

Both plugins are enabled by default in `deploy/compose.yaml` (`THERMITE_ENABLE_PLUGINS=p2p-webrtc,net-wireguard`):

- **WebRTC P2P pairing (`p2p-webrtc` — [plugin guide](../../plugins/p2p-webrtc/README.md)):** Pairs remote runners across NATs via `thermite join --pair <token>` using stateless handshake-only signaling (`wss://signal.usethermite.com`, zero data relay, zero Thermite-hosted TURN) and mutual Noise/Ed25519 + DTLS authentication. Supply your own TURN server (`turnUrl` / `--turn`) behind strict symmetric NATs.
- **Tailscale & WireGuard (`net-wireguard` — [plugin guide](../../plugins/net-wireguard/README.md)):** Inspects Tailscale peers and generates least-privilege `/32` WireGuard peer configs (`controlEndpoint`, `controlTunnelIp`, `interfaceName`) with zero bundled VPN binaries.

See [Add a runner](add-a-runner.md) for step-by-step multi-machine enrollment.

## 6. Agent extensions and document ingestion (`skills-mcp`, `knowledge-ingest-pdf`, `knowledge-semantic`)

- **Skills & External MCP (`skills-mcp` — [plugin guide](../../plugins/skills-mcp/README.md)):** Attach SHA-256 verified static `skill_package` bundles and external MCP tool servers (`http_mcp` / `stdio_mcp`) to campaigns (configured in **Setup** and campaign advanced settings). Under the Core Trust-Wall, `teacher` and `worker_research` can use both static skills and approved read-only MCP tools; `worker_code`, `reviewer`, and `auditor` may receive static `skill_package` instructions only (external MCP tools are structurally denied on all three); and `combiner` is structurally excluded from all extensions.
- **PDF, HTML, and DOCX ingestion (`knowledge-ingest-pdf` — [plugin guide](../../plugins/knowledge-ingest-pdf/README.md)):** Adds document upload and extraction to the **Knowledge** toolbar, running extraction in a bounded subprocess with `-pgid` cleanup (`maxBytes`: `25 MiB`, `maxPages`: `200`, `maxChars`: `500,000`, `timeoutMs`: `15s`, using `pdftotext` when present with a pure-Node fallback).
- **Semantic vector search (`knowledge-semantic` — [plugin guide](../../plugins/knowledge-semantic/README.md)):** Adds `pgvector` `halfvec` HNSW search fused into Knowledge Base RRF using a local OpenAI-compatible `/v1/embeddings` server or a remote HTTPS embedder (`embedder_api_key` sealed automatically via `secret: true`).

## Current platform and HPC boundaries

Know what works today vs. what is not yet built before planning your deployment:

| Environment | Current v1 support | Notes & workarounds |
| --- | --- | --- |
| **Control host on Linux (`systemd`)** | **Fully supported** (`setup.sh` + Compose) | `setup.sh` requires Linux with `systemd` and Docker CE or Podman. |
| **Control on macOS / non-root hosts** | **Dev & custom Compose** | No native macOS `setup.sh` installer; evaluate via `npm run dev:portal` or run `deploy/compose.yaml` with Docker Desktop / OrbStack / Podman ([install guide](../tutorials/install.md)). |
| **Linux & macOS Apple Silicon runners** | **Fully supported** | Linux uses `wall-container` (rootless Podman/Docker + CDI) or `--wall host`; macOS Apple Silicon uses `--wall host` for native Metal/MLX. |
| **Shared HPC clusters (Slurm + Singularity / Apptainer)** | **Not natively supported yet** | There is **no native Slurm batch-scheduler plugin or rootless Singularity/Apptainer wall plugin yet**. Today you can run a user-space runner with `--wall host` inside a dedicated interactive/allocated node that can reach Control over WSS `/nats` (or bridge dedicated lab servers via `compute-ssh`), noting that `--wall host` provides env scrubbing and `-pgid` cleanup rather than container isolation. |

## Verify it worked

- Open **Setup › Plugins** (`#/setup/plugins`) or run `thermite plugins list --json` and confirm each installed plugin shows `enabled: true` and `compatible: true`.
- For newly provisioned cloud/SSH runners or GPU device plugins, run `thermite machines list --json` and confirm the machine is `online`, `wallPassed: true`, and lists the expected devices.

## Next steps

- [Manage plugins and themes](manage-plugins-and-themes.md) — UI installation, plugin updates, surface styles, and CSS themes.
- [Author a plugin](author-a-plugin.md) — build your own custom compute, device, judge, or UI plugin.
- [Plugins directory](../../plugins/README.md) — full catalog of bundled and optional plugins.
- [Open-core and plugins](../explanation/open-core-and-plugins.md) — Community (Apache-2.0) vs. self-hosted Pro and Enterprise plugins.
