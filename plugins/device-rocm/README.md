# `@thermite/plugin-device-rocm`

Runner-side device plugin (`device-rocm`) for AMD ROCm GPUs using `/dev/kfd` and `rocm-smi` for discovery, exclusive allocation, drain verification, telemetry, and process-group-isolated measurement.

## What it provides

- **Manifest ([`plugin.json`](./plugin.json)):** `name: "device-rocm"`, `version: "1.0.0"`, `license: "Apache-2.0"`, `minThermite: "1.0.0"`, `runner: "./src/index.ts"` (no `control` entrypoint, Door actions, UI slots, migrations, or `needs`).
- **Device hook:** registers a `RocmDevicePlugin` (`DevicePlugin` + `telemetry()`, `id: "device-rocm"`) via `t.registerDevice(device)` and exposes `{ device }` via `t.provide(...)`.
- **Capabilities:**
  - `probe()` — checks `kfdPath` and parses `rocm-smi --showproductname --showmeminfo vram --showuse --json` (with `--csv` fallback) into `rocm-<index>` `DeviceInfo` entries (`kind: "gpu"`, `capabilities: ["gpu", "rocm", "hip", "driver:<ver>"]`, VRAM bytes). Returns `[]` cleanly when `/dev/kfd` or `rocm-smi` is absent.
  - `allocate(ids, jobId)` — grants exclusive locks (or picks the first free GPU when `ids` is empty) with `THERMITE_DEVICE_IDS`, `ROCR_VISIBLE_DEVICES`, and `HIP_VISIBLE_DEVICES`.
  - `checkDrained(ids)` — verifies no local allocation, `/dev/kfd` and `rocm-smi` availability, zero active KFD compute PIDs (`rocm-smi --showpids`), and utilization `<= drainMaxUtilPct`.
  - `measure(spec, signal)` — runs measurement commands with ROCm device env vars and parses trailing single-line JSON numeric metrics (`parseLastLineMetrics`).
  - `telemetry()` — reports per-GPU `drained`, `utilizationPct`, `memoryUsedBytes`, and `temperatureC`.
- **Zero core edits / zero idle cost:** when disabled, the plugin registers no timers, probes, or hooks.

## Requirements

- Node.js `>= 22.19` and Thermite Runner `>= 1.0.0`.
- Linux host with AMD ROCm installed: accessible `/dev/kfd` (or configured `kfdPath`) and `rocm-smi` on `PATH`.

## Configuration & usage

**Plugin settings (`plugin.json`):**

| Setting | Default | Description |
| --- | --- | --- |
| `drainMaxUtilPct` | `"15"` | Maximum GPU utilization percentage (`0`–`100`) considered drained |
| `kfdPath` | `"/dev/kfd"` | Path to the AMD Kernel Fusion Driver device node |

**Exports ([`src/index.ts`](./src/index.ts)):**

- `ROCM_DEVICE_MANIFEST` — parsed `PluginManifest`
- `createRocmPlugin(opts?: RocmDeviceOptions)` — returns `{ manifest, setup }` for `PluginHost.load(...)`
- `createRocmDevicePlugin(opts?: RocmDeviceOptions)` — creates the standalone `RocmDevicePlugin`
- Parsing utilities: `parseRocmSmiOutput`, `parseRocmSmiPids`, `parseBytes`, `parseLastLineMetrics`

`RocmDeviceOptions` supports `kfdPath`, `drainMaxUtilPct` (`0`–`100`, default `15`), `killGraceMs` (default `250`), `exec` (`RocmExec`), and `exists`.

```ts
import { createRocmPlugin } from "@thermite/plugin-device-rocm";

const plugin = createRocmPlugin();
await host.load({
  manifest: plugin.manifest,
  setup: plugin.setup,
  settings: { kfdPath: "/dev/kfd", drainMaxUtilPct: "15" },
});
```

Allocated and measured processes receive `THERMITE_DEVICE_IDS` (`rocm-0,rocm-2`), `ROCR_VISIBLE_DEVICES` (`0,2`), and `HIP_VISIBLE_DEVICES` (`0,2`).

## Security & operational notes

- **No shell invocation:** spawns `rocm-smi` and measurement commands directly via `spawn(cmd, args, { detached: true })` on POSIX (default `shell: false`).
- **Process-group cleanup (`-pgid`):** on timeout or `AbortSignal`, sends `SIGTERM` to the POSIX process group (`-pid`), waits up to `killGraceMs` (default `250ms`), and escalates to `SIGKILL` so grandchild compute jobs cannot linger on the GPU.
- **Exclusive token-guarded locks:** `allocate()` validates all requested IDs before locking any device so partial failures never leak locks; double allocation throws `CONFLICT`; `release()` is idempotent and verifies a unique `Symbol` token so stale handles cannot unlock later jobs.
- **Fail-closed drain & safe parsing:** `checkDrained()` returns `drained: false` when `/dev/kfd` or `rocm-smi` is missing or when a KFD PID row omits its GPU count; `parseBytes()` rejects negative numbers, `Infinity`, and values above `Number.MAX_SAFE_INTEGER`; blank `drainMaxUtilPct` settings throw `VALIDATION_ERROR`.
- **Bounded output:** `rocm-smi` probes cap stdout/stderr at `1 MiB` (head); `measure()` keeps a `256 KiB` rolling tail so verbose benchmark output does not drop the final JSON metrics line.

## Testing

```sh
node scripts/test.mjs plugins/device-rocm/tests/device-rocm.test.ts
npm run typecheck
```
