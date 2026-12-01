# `@thermite/plugin-compute-k8s`

Control-plane compute plugin (`compute-k8s`) that discovers Kubernetes CPU/GPU pools and provisions hardened runner Pods via the Kubernetes REST API with ephemeral join Secrets.

## What it provides

- **Manifest ([`plugin.json`](./plugin.json)):** `name: "compute-k8s"`, `version: "1.0.0"`, `license: "Apache-2.0"`, `minThermite: "1.0.0"`, `control: "./src/index.ts"` (no `runner` entrypoint, UI slots, migrations, or `needs`).
- **Compute hook:** registers a `ComputePlugin` (`id: "compute-k8s"`) via `t.registerCompute(compute)` and exposes `{ compute }` (`K8sComputeProvidedApi`) via `t.provide(...)`.
- **Door actions (REST + MCP):**
  - `compute-k8s.discover` (`GET /v1/plugins/compute-k8s/targets`, capability `compute-k8s:read`, idempotent, MCP `readOnly`): queries `/api/v1/nodes` and reports allocatable `k8s-nvidia-gpu` (`nvidia.com/gpu`), `k8s-amd-gpu` (`amd.com/gpu`), and `k8s-cpu` pools.
  - `compute-k8s.provision` (`POST /v1/plugins/compute-k8s/provision`, capability `compute-k8s:manage`): reserves a DNS-safe `th-<slug>-<hex>` Pod name and `<instanceId>-join` Secret name for `{ targetId, label?, image? }`.
  - `compute-k8s.terminate` (`POST /v1/plugins/compute-k8s/terminate`, capability `compute-k8s:manage`, idempotent, MCP `destructive`): deletes the runner Pod and its ephemeral join Secret.
- **Zero core edits / zero idle cost:** when disabled, the plugin registers no routes, timers, tables, or UI assets.

## Requirements

- Node.js `>= 22.19` and Thermite Control `>= 1.0.0`.
- HTTPS access from Control to the Kubernetes API server (`/api/v1/nodes`, `/api/v1/namespaces/<namespace>/pods`, `/api/v1/namespaces/<namespace>/secrets`); `kubectl` is **not** required.
- ServiceAccount bearer token stored in plugin secret `k8s_token` (or provided via `token` / `getToken`) with RBAC to list nodes and create/get/delete Pods and Secrets in the target namespace.
- A runner container image reachable by the cluster (default `ghcr.io/usethermite/thermite-runner:1.0.0`).

## Configuration & usage

**Plugin settings (`plugin.json`):**

| Setting | Secret | Default | Description |
| --- | --- | --- | --- |
| `apiServer` | No | `https://kubernetes.default.svc` | Kubernetes API server base URL |
| `namespace` | No | `thermite` | Namespace for runner Pods and ephemeral Secrets |
| `defaultImage` | No | `ghcr.io/usethermite/thermite-runner:1.0.0` | Default runner container image |
| `pollIntervalMs` | No | `250` | Poll interval (ms) while waiting for Pod readiness and enrollment |
| `enrollTimeoutMs` | No | `60000` | Timeout (ms) for Pod readiness, enrollment, and wall proof |
| `k8s_token` | Yes | — | Kubernetes ServiceAccount bearer token (`t.secrets.get("k8s_token")`) |

**Exports ([`src/index.ts`](./src/index.ts)):**

- `COMPUTE_K8S_MANIFEST` — parsed `PluginManifest`
- `createK8sComputePlugin(opts?: K8sComputePluginOptions)` — returns `{ manifest, setup }` for `PluginHost.load(...)`
- `createK8sComputeDriver(opts?: K8sComputeDriverOptions)` — creates the standalone `ComputePlugin`
- `buildRunnerPodManifest(input: RunnerPodManifestInput)` — builds the hardened `v1/Pod` manifest (`K8sPodManifest`)

`K8sComputeDriverOptions` supports `apiServer`, `namespace`, `defaultImage`, `token`, `getToken`, `fetch`, `pollIntervalMs`, `enrollTimeoutMs`, `signal`, `waitForMachine`, `listMachines`, and `log`. When loaded through `PluginHost`, `listMachines` defaults to `t.callAction("machines.list", {})`.

```ts
import { createK8sComputePlugin } from "@thermite/plugin-compute-k8s";

const plugin = createK8sComputePlugin();
await host.load({
  manifest: plugin.manifest,
  setup: plugin.setup,
  settings: {
    apiServer: "https://k8s.example:6443",
    namespace: "thermite",
  },
  secrets, // serves "k8s_token"
});
```

During `enroll(instanceId, joinToken, controlUrl)`, the Pod receives `THERMITE_RUNNER_NAME` (set to `instanceId`) and `THERMITE_NATS_PREFER_WS="1"`, plus `THERMITE_JOIN_TOKEN`, `THERMITE_CONTROL_URL`, and `THERMITE_WS_FALLBACK_URL` (`wss://<host>/nats` or `ws://<host>/nats`) via `secretKeyRef` from `<instanceId>-join`. GPU targets request/limit `1` unit of `nvidia.com/gpu` (`k8s-nvidia-gpu`) or `amd.com/gpu` (`k8s-amd-gpu`), alongside `500m` CPU / `512Mi` RAM request, `4Gi` RAM limit, and a `1Gi` scratch `emptyDir` mounted at `/tmp` and `/var/lib/thermite`.

## Security & operational notes

- **Hardened Pod security context:** `automountServiceAccountToken: false`, `restartPolicy: "Never"`, `runAsNonRoot: true`, UID/GID/fsGroup `10001`, `seccompProfile: RuntimeDefault`, `allowPrivilegeEscalation: false`, `readOnlyRootFilesystem: true`, and `capabilities.drop: ["ALL"]`.
- **Ephemeral join Secrets:** `<instanceId>-join` is created *before* the Pod (the token never appears in Pod YAML) and always deleted in `finally`, including after post-commit parse errors.
- **Fail-closed enrollment & automatic teardown:** `enroll()` snapshots pre-existing machine IDs, rejects retired runners or failed wall self-tests (`wallPassed !== true`) with `FORBIDDEN`, fails fast if a Pod enters `Failed`/`Succeeded`, and deletes both Pod and Secret on any error so GPU quota is not leaked.
- **Transport & input validation:** rejects remote cleartext `http://` (loopback only), URL credentials, query strings, fragments, HTTP `3xx` redirects (`redirect: "manual"`), invalid DNS names, and malformed image refs.
- **Secret scrubbing:** bearer and join tokens (including URL-encoded forms) are replaced with `[redacted]` before 240-character error truncation.

## Testing

```sh
node scripts/test.mjs plugins/compute-k8s/tests/compute-k8s.test.ts
npm run typecheck
```
