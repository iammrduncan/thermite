---
name: compute-triage
description: Troubleshoot compute runners, wall self-test proofs, GPU pools, P2P/NAT networking, cache pressure, and quarantine holds.
---

# Compute Triage Playbook

## 1. Inspect pool health in parallel
- `thermite_machines_list` — status (`online`, `draining`, `offline`, `retired`), devices, wall mode/proofs, runner versions, quarantine.
- `thermite_machines_local_host_get`, `thermite_needs_list` (`status: "open"`), `thermite_logs_query`, `thermite_analytics_query` (`dataset: "machines"`).
- Drill into affected runners with `thermite_machines_get` and check `thermite_docs_search` / `thermite_docs_read` (`add-a-runner`, `plugin-p2p-webrtc`, `plugin-net-wireguard`, `plugin-device-rocm`, `plugin-device-vulkan`) for exact flags.

## 2. Failure modes to check
1. **Honest wall boundary:** `--wall host` reports `boundary: "app"` only (no OS/network isolation; standard on native macOS Metal). Linux runners should use `--wall container` (`--network=none --cap-drop=ALL`, `--read-only` on non-CDI).
2. **Failed `wall.selfTest()`:** check failing probes (`secret_read`, `state_write`, `sibling_read`, `network_egress`, `orphan_kill`); fix the root cause and reverify.
3. **GPU passthrough:** NVIDIA CDI (`/etc/cdi/nvidia.yaml` via `nvidia-ctk cdi generate`), AMD ROCm (`/dev/kfd`, `/dev/dri`, `video`/`render` groups), Vulkan DRM/MoltenVK, or macOS `device-metal`.
4. **3-strike quarantine (`infra_paused`):** fix container/disk/OOM/device failures before undraining or resuming.
5. **P2P & NAT:** verify Setup › P2P Runners did not save a container-bridge IP as Control's LAN URL; on symmetric NAT check `udpPortRange`, Direct WSS (`wss://<control>/nats`), `--via tailscale`, `--via wireguard`, or user-owned TURN.
6. **Runner CLI drift:** check `thermite_system_updates` (`409 RUNNER_UPGRADE_REQUIRED` → run `join.sh --upgrade`).
7. **Notebook GPU contention & caches:** check active remote Jupyter notebook leases on `thermite_machines_get` (can disturb Hill-Climb Judge timing) and OCI/artifact/build cache pressure.

## 3. Ask-gated remediation
Confirm root cause and blast radius before calling `thermite_machines_reverify`, `thermite_machines_prune_runtime_cache`, `thermite_machines_drain`, `thermite_machines_undrain`, `thermite_machines_retire`, `thermite_machines_delete`, `thermite_machines_local_host_configure`, or `thermite_machines_token_create`. Deleting a machine with `thermite_machines_delete` requires retiring it first with zero active jobs, and `thermite_machines_delete`, `thermite_machines_local_host_configure`, and `thermite_machines_token_create` always enforce a mandatory per-call human hold.
