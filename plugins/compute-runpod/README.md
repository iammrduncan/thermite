# RunPod Compute

Provision, enroll, and terminate on-demand RunPod GPU runner pods over GraphQL with zero exposed inbound ports, WebSocket NATS transport, and automatic wall-proof verification.

## Install & enable

Install `compute-runpod` in **Setup › Plugins** (`#/setup/plugins`) or from the CLI with your RunPod API key and preferred pool settings:

```sh
# Install with a RunPod API key (automatically sealed with AES-256-GCM)
thermite plugins install --source compute-runpod \
  --settings '{"runpod_api_key":"<your-runpod-api-key>","cloudType":"SECURE","gpuCount":"1"}' \
  --json

# Enable (or disable) the plugin
thermite plugins set-enabled compute-runpod --enabled true --json
```

See [Manage plugins and themes](../../docs/how-to/manage-plugins-and-themes.md) for general plugin management.

## Configuration & secrets

Configure `compute-runpod` via `plugins.install` settings (`--settings '<json>'` or **Setup › Plugins**):

| Setting | Secret | Default | Description |
| --- | --- | --- | --- |
| `apiUrl` | No | `https://api.runpod.io/graphql` | RunPod GraphQL API endpoint URL (HTTPS required for remote endpoints). |
| `defaultImage` | No | `ghcr.io/iammrduncan/thermite` | Default container image pulled by RunPod runner pods. |
| `cloudType` | No | `SECURE` | RunPod cloud pool (`SECURE`, `COMMUNITY`, or `ALL`). |
| `gpuCount` | No | `1` | Default GPU count per provisioned pod (integer `1`–`8`). |
| `pollIntervalMs` | No | `250` | Polling interval in milliseconds while waiting for runner enrollment. |
| `enrollTimeoutMs` | No | `60000` | Timeout in milliseconds waiting for enrollment and a passing wall proof. |
| `runpod_api_key` | Yes | *(required)* | RunPod GraphQL API bearer key. |

### Automatic secret sealing

`runpod_api_key` is declared `secret: true` in the plugin manifest. When you pass it to `plugins.install`:

- Control encrypts `runpod_api_key` with AES-256-GCM into Control's sealed secrets store and strips it from plaintext plugin settings.
- Updating non-secret settings later (such as `cloudType` or `gpuCount`) without resending `runpod_api_key` preserves the existing sealed key.
- Re-sending `runpod_api_key` rotates the key; uninstalling the plugin deletes the sealed key.
- `plugins.list` never returns secret values.

### Container runner bootstrap (`ghcr.io/iammrduncan/thermite`)

The default `ghcr.io/iammrduncan/thermite` image boots `thermite-control` by default, so `compute-runpod` launches every RunPod pod with explicit `dockerArgs` overriding the entrypoint to the ephemeral runner bootstrap command:

```text
node --experimental-strip-types --disable-warning=ExperimentalWarning packages/runner/src/bin.ts --auto-join
```

During enrollment, `compute-runpod` delivers `THERMITE_RUNNER_NAME` (bound to the unique RunPod pod ID), `THERMITE_CONTROL_URL`, `THERMITE_WS_FALLBACK_URL` (`wss://<control-host>/nats`), `THERMITE_NATS_PREFER_WS=1`, and the single-use `THERMITE_JOIN_TOKEN` with `ports: ""` (zero inbound ports). On startup, `thermite-runner --auto-join` captures and scrubs `THERMITE_JOIN_TOKEN` from `process.env` before running wall checks or workloads, enrolls via Control's join flow, and connects outbound over WebSocket NATS.

> **Wall mode note:** RunPod containers normally do not expose a nested Docker/Podman daemon inside the pod. Unless your custom image provides a container runtime for `wall-container`, verify your wall proof requirements carefully (see [Add a runner](../../docs/how-to/add-a-runner.md) and [Security and isolation model](../../docs/explanation/security-and-isolation.md)).

## Usage

Discover available GPU types, deploy pods, and terminate pods via `thermite compute-runpod <subcommand>` (or `thermite plugin compute-runpod <subcommand>`), REST, or MCP:

```sh
# List RunPod GPU types, VRAM, and availability for your configured cloudType
thermite compute-runpod discover --json

# Provision an on-demand GPU runner pod
thermite compute-runpod provision \
  --target-id "NVIDIA RTX 4090" \
  --label rp-gpu-01 --json

# Terminate a pod by instanceId (idempotent)
thermite compute-runpod terminate --instance-id <podId> --json
```

| Action | HTTP route | Capability | Summary |
| --- | --- | --- | --- |
| `compute-runpod.discover` | `GET /v1/plugins/compute-runpod/targets` | `compute-runpod:read` | Query RunPod GPU types, VRAM, and live stock availability. |
| `compute-runpod.provision` | `POST /v1/plugins/compute-runpod/provision` | `compute-runpod:manage` | Deploy an on-demand RunPod GPU runner pod with runner `dockerArgs` and zero inbound ports. |
| `compute-runpod.terminate` | `POST /v1/plugins/compute-runpod/terminate` | `compute-runpod:manage` | Terminate a RunPod runner pod (idempotent; preserves auth errors). |

## Security & isolation

- **Capabilities & secret boundary:** Actions require `compute-runpod:read` or `compute-runpod:manage`. Internal `run_worker` and `run_advisor` principals are denied (`403 FORBIDDEN`). Non-owner grants and web-paired sessions are blocked (`403 FORBIDDEN`) from installing secrets or mutating settings on plugins with sealed secrets.
- **Zero inbound ports & auto-teardown:** Provisioned pods request `ports: ""` and dial Control outbound over `wss://<control>/nats`. If bootstrap, enrollment timeout, or wall self-test (`wallPassed !== true`) fails, `compute-runpod` automatically terminates the pod so failed instances do not accrue charges. Set billing caps in your RunPod account directly.
- **Transport, input & scrubbing guards:** Rejects remote cleartext `http://` endpoints, embedded URL credentials, query strings/fragments, HTTP `3xx` redirects, and malformed image/GPU/pod identifiers. Both `runpod_api_key` and `joinToken` (raw and URL-encoded) are scrubbed from error text before truncation, and `thermite-runner --auto-join` removes `THERMITE_JOIN_TOKEN` from `process.env` before spawning any subprocess.
- **Database isolation:** `compute-runpod` creates zero PostgreSQL tables and imposes zero idle overhead when disabled.
