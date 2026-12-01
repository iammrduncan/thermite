# `@thermite/plugin-compute-runpod`

Control-plane compute plugin (`compute-runpod`) that discovers RunPod GPU inventory and provisions, enrolls, and terminates on-demand runner pods via the RunPod GraphQL API.

## What it provides

- **Manifest ([`plugin.json`](./plugin.json)):** `name: "compute-runpod"`, `version: "1.0.0"`, `license: "Apache-2.0"`, `minThermite: "1.0.0"`, `control: "./src/index.ts"` (no `runner` entrypoint, UI slots, migrations, or `needs`).
- **Compute hook:** registers a `ComputePlugin` (`id: "compute-runpod"`) via `t.registerCompute(compute)` and exposes `{ compute }` (`RunPodComputeProvidedApi`) via `t.provide(...)`.
- **Door actions (REST + MCP):**
  - `compute-runpod.discover` (`GET /v1/plugins/compute-runpod/targets`, capability `compute-runpod:read`, idempotent, MCP `readOnly`): queries RunPod `gpuTypes` with VRAM, `cloudType` filter, and stock status (`out`/`unavailable` marked unavailable).
  - `compute-runpod.provision` (`POST /v1/plugins/compute-runpod/provision`, capability `compute-runpod:manage`): deploys an on-demand pod (`podFindAndDeployOnDemand`) for `{ targetId, label?, image? }`.
  - `compute-runpod.terminate` (`POST /v1/plugins/compute-runpod/terminate`, capability `compute-runpod:manage`, idempotent, MCP `destructive`): terminates a pod via `podTerminate`.
- **Zero core edits / zero idle cost:** when disabled, the plugin registers no routes, timers, tables, or UI assets.

## Requirements

- Node.js `>= 22.19` and Thermite Control `>= 1.0.0`.
- A RunPod API key stored in plugin secret `runpod_api_key` (or provided via `apiKey` / `getApiKey`).
- Outbound HTTPS access from Control to `https://api.runpod.io/graphql` (or configured `apiUrl`).
- A runner container image pullable by RunPod (default `ghcr.io/usethermite/thermite-runner:1.0.0`).

## Configuration & usage

**Plugin settings (`plugin.json`):**

| Setting | Secret | Default | Description |
| --- | --- | --- | --- |
| `apiUrl` | No | `https://api.runpod.io/graphql` | RunPod GraphQL API endpoint URL |
| `defaultImage` | No | `ghcr.io/usethermite/thermite-runner:1.0.0` | Default container image for runner pods |
| `cloudType` | No | `SECURE` | RunPod cloud pool (`SECURE`, `COMMUNITY`, or `ALL`) |
| `gpuCount` | No | `1` | GPUs per provisioned pod (integer `1`–`8`) |
| `pollIntervalMs` | No | `250` | Poll interval (ms) while waiting for enrollment |
| `enrollTimeoutMs` | No | `60000` | Timeout (ms) for runner enrollment and wall proof |
| `runpod_api_key` | Yes | — | RunPod GraphQL API bearer key (`t.secrets.get("runpod_api_key")`) |

**Exports ([`src/index.ts`](./src/index.ts)):**

- `COMPUTE_RUNPOD_MANIFEST` — parsed `PluginManifest`
- `createRunPodComputePlugin(opts?: RunPodComputePluginOptions)` — returns `{ manifest, setup }` for `PluginHost.load(...)`
- `createRunPodComputeDriver(opts?: RunPodComputeDriverOptions)` — creates the standalone `ComputePlugin`

`RunPodComputeDriverOptions` supports `apiUrl`, `defaultImage`, `cloudType`, `gpuCount`, `containerDiskInGb` (default `20`), `volumeInGb` (default `0`), `apiKey`, `getApiKey`, `fetch`, `pollIntervalMs`, `enrollTimeoutMs`, `signal`, `deliverBootstrap`, `waitForMachine`, `listMachines`, and `log`. When loaded through `PluginHost`, `listMachines` defaults to `t.callAction("machines.list", {})`.

```ts
import { createRunPodComputePlugin } from "@thermite/plugin-compute-runpod";

const plugin = createRunPodComputePlugin();
await host.load({
  manifest: plugin.manifest,
  setup: plugin.setup,
  settings: {
    cloudType: "SECURE",
    gpuCount: "1",
  },
  secrets, // serves "runpod_api_key"
});
```

Pods are provisioned with `ports: ""` and `THERMITE_NATS_PREFER_WS="1"`, `THERMITE_NATS_LEAF_MODE="1"`. During `enroll(instanceId, joinToken, controlUrl)`, bootstrap env vars (`THERMITE_RUNNER_NAME` bound to `instanceId`, `THERMITE_CONTROL_URL`, `THERMITE_WS_FALLBACK_URL` as `ws(s)://<host>/nats`, `THERMITE_NATS_PREFER_WS`, `THERMITE_NATS_LEAF_MODE`, and `THERMITE_JOIN_TOKEN`) are delivered via `podEditJob` (or a custom `deliverBootstrap` callback).

## Security & operational notes

- **No exposed inbound ports:** provisioned pods request `ports: ""` and connect outbound using NATS WebSocket leaf mode (`THERMITE_WS_FALLBACK_URL`).
- **Automatic teardown on failure:** if bootstrap, enrollment timeout, or wall self-test (`wallPassed !== true`, throwing `FORBIDDEN`) fails, `enroll()` automatically invokes `podTerminate` (`ignoreAbort: true`) so failed pods do not keep accruing charges. Account spend caps are enforced in RunPod rather than inside this plugin.
- **Safe idempotent termination:** `terminate()` treats pod-not-found and already-terminated messages as success while explicitly refusing to swallow auth/API-key errors.
- **Enrollment matching guards:** pre-existing machine IDs are snapshotted before bootstrap; retired runners matching the instance ID fail closed with `FORBIDDEN`.
- **Transport & input validation:** rejects remote cleartext `http://` (loopback only), URL credentials, query strings, fragments, HTTP `3xx` redirects (`redirect: "manual"`), invalid GPU/pod/label/image names, and invalid disk/GPU counts.
- **Secret scrubbing:** `runpod_api_key` and `joinToken` (plus URL-encoded variants) are replaced with `[redacted]` before 240-character error truncation.

## Testing

```sh
node scripts/test.mjs plugins/compute-runpod/tests/compute-runpod.test.ts
npm run typecheck
```
