# RunPod Compute

Provision, enroll, and terminate on-demand RunPod GPU runner pods over GraphQL with zero exposed inbound ports, WebSocket NATS transport, and automatic wall-proof verification.

## Install & enable

Install `compute-runpod` in **Setup › Plugins** (`#/setup/plugins`) or from the CLI with your RunPod API key and preferred pool settings:

```sh
# Install with a RunPod API key (automatically sealed with AES-256-GCM) and default Control URL
thermite plugins install --source compute-runpod \
  --settings '{"runpod_api_key":"<your-runpod-api-key>","controlUrl":"https://control.example.com","cloudType":"SECURE","gpuCount":"1"}' \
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
| `controlUrl` | No | *(none)* | Default Control plane base URL reachable from RunPod pods for runner enrollment (HTTPS required for remote hosts). |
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
node --experimental-strip-types --disable-warning=ExperimentalWarning packages/runner/src/bin.ts --auto-join --wall host
```

When you pass `--join-token` and `--control-url` (or configure `controlUrl` in plugin settings) to `compute-runpod provision`, `compute-runpod` injects `THERMITE_RUNNER_NAME`, `THERMITE_CONTROL_URL`, `THERMITE_WS_FALLBACK_URL` (`wss://<control-host>/nats`), `THERMITE_NATS_PREFER_WS=1`, and the single-use `THERMITE_JOIN_TOKEN` directly at pod launch with `ports: ""` (zero inbound ports) so the pod enrolls on initial boot without crash-looping. For two-step provisioning, `compute-runpod enroll` delivers the same credentials bound to the pod's `instanceId`, polls `machines.list` until `wallPassed: true`, and terminates the pod automatically on failure or timeout. On startup, `thermite-runner --auto-join --wall host` captures and scrubs `THERMITE_JOIN_TOKEN` from `process.env` before running wall checks or workloads, enrolls via Control's join flow, and connects outbound over WebSocket NATS.

> **Wall mode note (`--wall host` inside RunPod):** RunPod containers do not expose a nested Docker/Podman daemon, so `compute-runpod` boots `ghcr.io/iammrduncan/thermite` with `--wall host`. Inside the pod, `wall-host` honestly reports `boundary: "app"` (scrubbing host `process.env` and enforcing `-pgid` cleanup) while `device-cuda` probes `nvidia-smi` cleanly and passes `selfTest()`. Because `wall-host` refuses hidden judge inputs (`judge.hidden.*`) by default unless runner-local `runtimePolicy.allowHostHiddenInputs: true` is configured, and mixed clusters never spill unpinned jobs onto `wall-host` when container runners match, pin the RunPod machine explicitly (`resources.machine_id`, `resources.machines[]`, or `resources.pools[].machine_id`) when mixing it with container runners. Treat each RunPod pod itself as the container boundary and review [Security and isolation model](../../docs/explanation/security-and-isolation.md).

## Usage

Discover available GPU types, mint a single-use join token, deploy/enroll pods, and terminate pods via `thermite compute-runpod <subcommand>` (or `thermite plugin compute-runpod <subcommand>`), REST, or MCP:

```sh
# 1. List RunPod GPU types, VRAM, and availability for your configured cloudType
thermite compute-runpod discover --json

# 2. Mint a single-use runner join token on Control
JOIN_TOKEN=$(thermite machines token-create --label rp-gpu-01 --json | jq -r .token)

# 3a. Provision and auto-join on initial boot (recommended; avoids any startup wait)
thermite compute-runpod provision \
  --target-id "NVIDIA RTX 4090" \
  --label rp-gpu-01 \
  --control-url https://control.example.com \
  --join-token "$JOIN_TOKEN" --json

# 3b. Or enroll a previously provisioned pod and wait for wall proof (auto-terminates on failure)
thermite compute-runpod enroll \
  --instance-id <podId> \
  --control-url https://control.example.com \
  --join-token "$JOIN_TOKEN" --json

# 4. Terminate a pod by instanceId (idempotent)
thermite compute-runpod terminate --instance-id <podId> --json
```

| Action | HTTP route | Capability | Summary |
| --- | --- | --- | --- |
| `compute-runpod.discover` | `GET /v1/plugins/compute-runpod/targets` | `compute-runpod:read` | Query RunPod GPU types, VRAM, and live stock availability. |
| `compute-runpod.provision` | `POST /v1/plugins/compute-runpod/provision` | `compute-runpod:manage` | Deploy an on-demand RunPod GPU runner pod with `--auto-join --wall host`, zero inbound ports, and optional immediate join credentials (`controlUrl` + `joinToken`). |
| `compute-runpod.enroll` | `POST /v1/plugins/compute-runpod/enroll` | `compute-runpod:manage` | Deliver join credentials to a provisioned pod, poll until `wallPassed: true`, and auto-terminate the pod on failure or timeout. |
| `compute-runpod.terminate` | `POST /v1/plugins/compute-runpod/terminate` | `compute-runpod:manage` | Terminate a RunPod runner pod (idempotent; preserves auth errors). |

## Security & isolation

- **Capabilities & secret boundary:** Actions require `compute-runpod:read` or `compute-runpod:manage`. Internal `run_worker` and `run_advisor` principals are denied (`403 FORBIDDEN`). Non-owner grants and web-paired sessions are blocked (`403 FORBIDDEN`) from installing secrets or mutating settings on plugins with sealed secrets.
- **Zero inbound ports & auto-teardown:** Provisioned pods request `ports: ""` and dial Control outbound over `wss://<control>/nats`. If bootstrap, enrollment timeout, or wall self-test (`wallPassed !== true`) fails, `compute-runpod` automatically terminates the pod so failed instances do not accrue charges. Set billing caps in your RunPod account directly.
- **Transport, input & scrubbing guards:** Rejects remote cleartext `http://` endpoints, embedded URL credentials, query strings/fragments, HTTP `3xx` redirects, and malformed image/GPU/pod identifiers. Both `runpod_api_key` and `joinToken` (raw and URL-encoded) are scrubbed from error text before truncation, and `thermite-runner --auto-join` removes `THERMITE_JOIN_TOKEN` from `process.env` before spawning any subprocess.
- **Database isolation:** `compute-runpod` creates zero PostgreSQL tables and imposes zero idle overhead when disabled.
