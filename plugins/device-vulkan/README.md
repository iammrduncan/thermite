# `@thermite/plugin-device-vulkan`

Runner-side device plugin (`device-vulkan`) for Vulkan GPUs on Linux DRM/Mesa and macOS MoltenVK using `vulkaninfo --summary` and `/dev/dri` render nodes.

## What it provides

- **Manifest ([`plugin.json`](./plugin.json)):** `name: "device-vulkan"`, `version: "1.0.0"`, `license: "Apache-2.0"`, `minThermite: "1.0.0"`, `runner: "./src/index.ts"` (no `control` entrypoint, Door actions, UI slots, migrations, or `needs`).
- **Device hook:** registers a `VulkanDevicePlugin` (`DevicePlugin` + `telemetry()`, `id: "device-vulkan"`) via `t.registerDevice(device)` and exposes `{ device }` via `t.provide(...)`.
- **Capabilities:**
  - `probe()` — runs `vulkaninfo --summary` and inspects `renderD*` nodes in `driDir`, filters out CPU software adapters (`PHYSICAL_DEVICE_TYPE_CPU`), and emits `vulkan-<index>` `DeviceInfo` entries (`kind: "gpu"`, heap `memoryBytes`, capabilities such as `gpu`, `vulkan`, `discrete`/`integrated`/`virtual`, `mesa`, `moltenvk`, `vendor:<hex>`, `device:<hex>`, `driver:<ver>`, `dri:<renderNode>`). Returns `[]` cleanly when `vulkaninfo` or `/dev/dri` is absent.
  - `allocate(ids, jobId)` — grants exclusive locks (or picks the first free GPU when `ids` is empty) with `THERMITE_DEVICE_IDS`, `THERMITE_VULKAN_DEVICE`, `MESA_VK_DEVICE_SELECT`, and optional `VK_ICD_FILENAMES`.
  - `checkDrained(ids)` — verifies no local allocation, device availability, and busy state (`<= drainMaxUtilPct`, reading `/sys/class/drm/<renderNode>/device/gpu_busy_percent` on Linux or custom `probeBusy`).
  - `measure(spec, signal)` — lazily probes unknown device IDs so `MESA_VK_DEVICE_SELECT` resolves `vendor:device`, runs the command with Vulkan env vars, and parses trailing single-line JSON numeric metrics (`parseLastLineMetrics`).
  - `telemetry()` — reports per-GPU `drained`, `utilizationPct`, `memoryUsedBytes`, and `temperatureC`.
- **Zero core edits / zero idle cost:** when disabled, the plugin registers no timers, probes, or hooks.

## Requirements

- Node.js `>= 22.19` and Thermite Runner `>= 1.0.0`.
- `vulkaninfo` on `PATH` (`vulkan-tools` on Linux, or Vulkan SDK / MoltenVK on macOS).
- On Linux: accessible `renderD*` nodes under `/dev/dri` (or configured `driDir`) and a Vulkan ICD (Mesa RADV/ANV or vendor driver). On macOS (`darwin` / MoltenVK), `/dev/dri` is not required.

## Configuration & usage

**Plugin settings (`plugin.json`):**

| Setting | Default | Description |
| --- | --- | --- |
| `icdFilenames` | — | Optional `VK_ICD_FILENAMES` path list passed to measurement processes |
| `driDir` | `"/dev/dri"` | DRM device directory inspected for `renderD*` nodes |

**Exports ([`src/index.ts`](./src/index.ts)):**

- `VULKAN_DEVICE_MANIFEST` — parsed `PluginManifest`
- `createVulkanPlugin(opts?: VulkanDeviceOptions)` — returns `{ manifest, setup }` for `PluginHost.load(...)`
- `createVulkanDevicePlugin(opts?: VulkanDeviceOptions)` — creates the standalone `VulkanDevicePlugin`
- Parsing utilities: `parseVulkanSummary`, `parseBytes`, `parseLastLineMetrics`

`VulkanDeviceOptions` supports `driDir`, `icdFilenames`, `drainMaxUtilPct` (`0`–`100`, default `15`), `killGraceMs` (default `250`), `platform`, `exec` (`VulkanExec`), `exists`, `readdir`, and `probeBusy` (`VulkanBusyProbe`).

```ts
import { createVulkanPlugin } from "@thermite/plugin-device-vulkan";

const plugin = createVulkanPlugin();
await host.load({
  manifest: plugin.manifest,
  setup: plugin.setup,
  settings: {
    driDir: "/dev/dri",
    icdFilenames: "/usr/share/vulkan/icd.d/radeon_icd.json",
  },
});
```

Allocated and measured processes receive `THERMITE_DEVICE_IDS` (`vulkan-0`), `THERMITE_VULKAN_DEVICE` (`0`), `MESA_VK_DEVICE_SELECT` (single primary GPU `vendor:device` hex selector, e.g., `1002:744c`, never comma-joined across GPUs), and `VK_ICD_FILENAMES` when configured.

## Security & operational notes

- **No shell invocation:** spawns `vulkaninfo` and measurement commands directly via `spawn(cmd, args, { detached: true })` on POSIX (default `shell: false`).
- **Process-group cleanup (`-pgid`):** on timeout or `AbortSignal`, sends `SIGTERM` to the POSIX process group (`-pid`), waits up to `killGraceMs` (default `250ms`), and escalates to `SIGKILL` so grandchild workloads do not stay resident on the GPU.
- **Exclusive token-guarded locks:** `allocate()` validates all requested IDs before acquiring any lock; conflicting or duplicate allocations throw `CONFLICT` without leaking partial locks; `release()` is idempotent and checks a unique `Symbol` token.
- **Input & adapter guards:** rejects NUL/CR/LF characters in `icdFilenames`, excludes `PHYSICAL_DEVICE_TYPE_CPU` software drivers (`llvmpipe`), handles unreadable `driDir` (`EACCES`) without throwing, and rejects negative/overflowing heap sizes (`> Number.MAX_SAFE_INTEGER`) in `parseBytes()`.
- **Bounded output:** `vulkaninfo` probes cap stdout/stderr at `1 MiB` (head); `measure()` keeps a `256 KiB` rolling tail so verbose benchmark output does not hide the final JSON metrics line.

## Testing

```sh
node scripts/test.mjs plugins/device-vulkan/tests/device-vulkan.test.ts
npm run typecheck
```
