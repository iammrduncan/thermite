---
title: Operate NATS JetStream and run air-gapped or offline
description: Inspect and tune NATS JetStream streams in Setup › NATS Bus, route runners over the WSS /nats proxy, enable offlineMode, audit every outbound host, and deploy Control and runners in air-gapped or local-only privacy environments.
diataxis: how-to
---

Monitor and tune Thermite's NATS JetStream broker (`EVENTS`, `JOBS`, `LIVE`) from **Setup › NATS Bus** (`#/setup/nats`), route runners through the single-port `/nats` WebSocket proxy, or lock Control and runners down for fully air-gapped and local-only privacy operation.

**Prerequisites:** A running Control instance ([install guide](../tutorials/install.md)) and an owner browser session or `PolicyGrant` token with `nats:read` / `nats:configure` (included in `owner` and `autonomous_delegate`; denied to `viaWebPairing` sessions and run/campaign-scoped tokens).

## 1. Inspect broker health and streams in **Setup › NATS Bus**

Open **Setup › NATS Bus** (`#/setup/nats`). The bundled `nats` plugin surfaces three tabs with zero background polling timers:

- **Overview:** Server version, uptime, CPU/memory, active connections, slow consumers, on-demand throughput rates, JetStream disk/memory usage, and `THERMITE` / `SYS` account principals (redacted to 8-character NKey prefixes).
- **Streams & Consumers:** Live message counts, byte usage, sequence bounds, durable consumer lag (`numPending`, `numAckPending`, `numRedelivered`), and optional top-subject breakdown across `EVENTS`, `JOBS`, and `LIVE`.
- **Retention & Scaling:** Guarded tuning controls for mutable stream limits with dry-run diff previews, reset to canonical defaults, and persistent audit history (`plugin_nats.override_audit`).

> Note: Callers holding only `nats:read` see connections with client IPs redacted (`ipRedacted: true`) and cannot apply Retention & Scaling mutations.

### Canonical JetStream stream defaults and guardrails

Immutable fields (`name`, `retention`, `storage`, `subjects`) cannot be edited live. Every override validates against strict guardrails (`packages/core/src/bus/streams.ts`):

| Stream | Retention / Discard | Canonical defaults | Guardrails on tuning |
| --- | --- | --- | --- |
| **`EVENTS`** | `limits` / `new` | `maxAgeSec: 0` (unlimited), `maxBytes: -1`, `compression: s2` | Setting `discard: "old"` or `maxAgeSec > 0` (`>= 3600s`) requires `allowHistoryDiscard: true`. Finite `maxBytes` / `maxMsgsPerSubject` with `discard: "new"` is rejected to prevent PG/NATS split-brain (PostgreSQL `thermite_events` remains source of truth). |
| **`JOBS`** | `workqueue` / `new` *(locked)* | `maxAgeSec: 604800` (`7d`), `maxMsgsPerSubject: 256`, `maxMsgSizeBytes: 1 MiB`, `duplicateWindowSec: 604800` | `discard: "new"` and `discardNewPerSubject: true` are locked; `maxMsgsPerSubject >= 16`; `maxBytes >= 16 MiB` (or `-1`); `duplicateWindowSec >= 60s`. |
| **`LIVE`** | `limits` / `old` *(locked)* | `maxAgeSec: 3600` (`1h`), `maxBytes: 256 MiB`, `maxMsgsPerSubject: 1000` | `discard: "old"` is locked; `maxAgeSec` must stay in `60s..7d`; `maxBytes` in `16 MiB..16 GiB`; `maxMsgsPerSubject >= 100`. |

### Inspect, tune, or reset streams from the CLI

Always preview changes with `--dry-run` first. Applied overrides persist in PostgreSQL (`plugin_nats.stream_overrides`) and reconcile automatically onto JetStream whenever Control restarts:

```sh
# 1. Inspect broker overview (1s throughput sample), streams, connections, and subscriptions
thermite nats overview --sample-ms 1000 --json
thermite nats streams --include-subjects --max-subjects 25 --json
thermite nats connections --sort pending --limit 50 --json
thermite nats subscriptions --prefix t.run. --json

# 2. Preview a LIVE retention increase before applying
thermite nats update-stream-config LIVE \
  --patch '{"maxAgeSec":7200,"maxBytes":536870912}' \
  --dry-run --reason "Keep 2h of LIVE stream logs for multi-hour run" --json

# 3. Apply the override (drop --dry-run)
thermite nats update-stream-config LIVE \
  --patch '{"maxAgeSec":7200,"maxBytes":536870912}' \
  --reason "Keep 2h of LIVE stream logs for multi-hour run" --json

# 4. Reset a stream back to canonical Thermite defaults
thermite nats reset-stream-config LIVE --dry-run --json
thermite nats reset-stream-config LIVE --reason "Restore default LIVE retention" --json
```

See [`packages/control/src/plugins/nats/README.md`](../../packages/control/src/plugins/nats/README.md) for full action and fallback telemetry details.

## 2. Route runners over the WSS `/nats` proxy

In locked-down networks where opening raw TCP port `4222` is impractical, Control proxies NATS WebSockets on its main HTTP/HTTPS port at `/nats` (forwarding internally to `THERMITE_NATS_WS_URL`, set to `ws://nats:9222` in `deploy/compose.yaml`).

- Ensure your reverse proxy upgrades WebSocket connections on `/nats` (passing `Upgrade` and `Connection` headers).
- On the runner host, set `THERMITE_NATS_PREFER_WS=1` (or join with `--via direct` against `https://control.example.com`) so the runner authenticates with its Ed25519 NKey over `wss://control.example.com/nats`.

## 3. Enable air-gapped / offline and local-only privacy mode

When running inside a disconnected VPC or handling restricted data that must never touch external APIs or search backends:

### Step 1: Turn on `offlineMode: true`

- **Web UI:** Open **Setup › System** (`#/setup/system`), locate the **System registries** section, toggle **Fully offline mode** ON, and save.
- **CLI:**
  ```sh
  thermite settings update --patch '{"registries":{"offlineMode":true}}' --json
  ```

With `offlineMode: true` active:
- Control makes **zero outbound registry checks** and falls back cleanly to its bundled `releases.json` (still checking `minRunnerVersion` locally), bundled starter templates, and bundled documentation.
- The bundled `web` plugin refuses every `web.search`, `web.fetch`, and `web.research` call (`403 FORBIDDEN` `OFFLINE_MODE`) and removes `thermite_web_*` tools from Thermy while keeping Thermy's local BM25 docs search (`thermite_docs_search` / `thermite_docs_read`) operational.
- External remote Git URLs are blocked during worktree setup — use local repository paths or LAN Git servers only.

### Step 2: Connect strictly local models and disable optional external plugins

1. In **Setup › Providers**, connect only local LAN/loopback inference servers (**Ollama**, **llama.cpp**, or **vLLM**) — do not save cloud API keys.
2. Disable `p2p-webrtc` if runners connect over LAN NATS, WSS `/nats`, or private WireGuard so no public STUN or signaling calls occur:
   ```sh
   thermite plugins set-enabled p2p-webrtc --enabled false --json
   ```
3. In **Setup › Web**, leave **Parallel Free MCP** and all external search backends disabled.

### Complete inventory of outbound hosts Control and runners can contact

Use this table to audit firewall egress rules and replace or disable every external endpoint:

| Outbound destination | Component & trigger | How to eliminate or mirror locally |
| --- | --- | --- |
| `https://usethermite.com/{examples,plugins}/registry.json`, `/releases.json` | Control registry & update checks (`DEFAULT_SYSTEM_REGISTRIES`) | Enable `offlineMode: true`, or point `settings.registries.{templates,plugins,updates}.url` to internal HTTPS mirrors. |
| `https://usethermite.com/{setup.sh,join.sh}` | Host install/upgrade commands printed by Control | Set `THERMITE_INSTALL_URL` to an internal mirror, or deploy directly from Compose / Git checkout. |
| `ghcr.io/iammrduncan/thermite` | Control container pulls (`deploy/compose.yaml`, `thermite update`) | Mirror the image to an internal registry and set `THERMITE_IMAGE=<internal-registry>/thermite:v1.0.0`. |
| `github.com/iammrduncan/thermite` | Release tarball downloads during `setup.sh` / `join.sh` | Set `THERMITE_APP_TARBALL_URL` to an internal mirror, or pass `THERMITE_SOURCE_DIR=/path/to/thermite` to `join.sh --upgrade`. |
| `docker.io/library/alpine:3.20` & campaign `runtime.image` | Runner `wall-container` self-test & `prepare` phase (`executionRole: "prepare"`) | Pre-load OCI images onto each runner (`docker load` / `podman load`) or reference an internal registry mirror in `runtime.image` so Phase 1 `prepare` never needs internet access. |
| Cloud LLM APIs (`api.anthropic.com`, `api.openai.com`, `openrouter.ai`, `opencode.ai`, `router.huggingface.co`, OAuth hosts) | Control `HarnessPlugin` & Thermy turns | Configure local **Ollama**, **llama.cpp**, or **vLLM** endpoints only in **Setup › Providers**. |
| `mcp.parallel.ai` & configured web search/fetch backends | Bundled `web` plugin (Parallel Free MCP is OFF by default) | Keep all external providers OFF and enable `offlineMode: true`. |
| `wss://signal.usethermite.com`, `stun.l.google.com:19302`, `stun.cloudflare.com:3478` | Optional `p2p-webrtc` plugin during runner pairing | Disable `p2p-webrtc` (or point `signalingUrl` / `stunServers` to self-hosted LAN servers) and connect runners via direct LAN NATS or WSS `/nats`. |
| `huggingface.co` | Optional `machinelearning-models` downloads | Pre-stage weight files on runner disks and mount them read-only (`runtime.mounts`). |
| External Git forges (`github.com`, `gitlab.com`, etc.) | Control repo mirroring & `git-sync` | Use local bare repositories or an internal LAN GitLab/Gitea mirror with `git.onChampion: none` (pull via `thermite pull`). |

### Step 3: Pre-build offline container images (avoiding online `prepare`)

By default, `wall-container` runs a two-phase lifecycle: online `prepare` (`executionRole: "prepare"`, pulling/building immutable epoch-base images with zero secrets, zero GPUs, and zero hidden judge mounts) followed by `--network=none` offline execution. In an air-gapped environment:

1. Build and tag your campaign container image in your internal CI pipeline (or pre-load `docker.io/library/alpine:3.20` plus your campaign base image onto each runner with `docker load` / `podman load`).
2. Reference the pre-loaded image by internal registry name and digest in `thermite.yaml`:
   ```yaml
   runtime:
     image: registry.internal.example/bench/cuda-toolchain@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
   ```
3. Avoid `runtime.dockerfile` builds that fetch packages from PyPI, apt, or crates.io at prepare time unless your internal mirror is reachable from the runner during `prepare`.

### Step 4: Deploy without `setup.sh` (Compose in air-gapped environments)

When Infosec policy forbids `curl | sudo bash`, deploy directly with Docker or Podman Compose from a verified source tree or release bundle:

1. Mirror the `control` (`ghcr.io/iammrduncan/thermite`), `nats` (`nats:2.15.1-alpine`), and PostgreSQL (`pgvector/pgvector:0.8.7-pg18-trixie`) images into your internal registry and pin them by digest in `deploy/compose.yaml`.
2. Generate `/etc/thermite/secret.key` (`0400`, 32 random bytes hex/base64), configure `THERMITE_PG_PASSWORD`, `THERMY_PG_PASSWORD`, and `THERMITE_IMAGE` in `.env`, and set `THERMITE_ENABLE_PLUGINS=""` if you do not want `p2p-webrtc` or `net-wireguard` enabled on first boot.
3. Start the stack with `docker compose -f deploy/compose.yaml up -d`, enable `offlineMode: true` in **Setup › System**, and enroll runners offline using `THERMITE_SOURCE_DIR=/path/to/thermite` with `join.sh` (or `thermite join` from the local Node bundle).

## Verify it worked

- `thermite nats overview --json` returns `mode: "live"` with zero `slowConsumers` and expected runner principals connected.
- `thermite system updates --json` returns `"offlineMode": true` and resolves `minRunnerVersion` from the bundled `releases.json` with zero outbound network requests.
- `thermite plugin web.status --json` reports `"offlineMode": true`, `"activeSearchProviders": []`, and `"activeFetchProviders": []`.

## Next steps

- [Back up, update, and operate](backup-update-and-operate.md) — backups, updates, rollback limits, and host lifecycle commands.
- [Add a runner](add-a-runner.md) — direct LAN, WSS, and WireGuard runner enrollment.
- [Configuration and environment reference](../reference/configuration-and-env.md) — all NATS, Compose, and offline environment variables.
- [Bundled `nats` plugin](../../packages/control/src/plugins/nats/README.md) — complete stream validation rules and telemetry fallback modes.
