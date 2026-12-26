# Vulkan GPUs

Runner-side GPU device plugin for Vulkan accelerators on Linux (DRM/Mesa or vendor ICDs) and macOS (MoltenVK) using `vulkaninfo` and `/dev/dri` render nodes.

## Install & enable

`device-vulkan` runs on **compute runners** (`thermite-runner`), not on Control. Enable it when enrolling a runner with `--device-plugin device-vulkan`:

```sh
thermite join https://control.example.com --token "$THERMITE_JOIN_TOKEN" \
  --device-plugin device-vulkan
```

This persists `"devicePlugins": ["device-vulkan"]` in the runner's `runner.json`. If you store optional plugins outside the default directory, set `THERMITE_PLUGINS_DIR` on the runner (see [Add a runner](../../docs/how-to/add-a-runner.md)).

**Prerequisites on the runner host:**

- `vulkaninfo` on `PATH` (`vulkan-tools` on Linux, or Vulkan SDK / MoltenVK on macOS).
- On Linux: accessible `renderD*` nodes under `/dev/dri` (or configured `driDir`) and a Vulkan ICD (Mesa RADV/ANV or vendor driver). On macOS (MoltenVK), `/dev/dri` is not required.
- Node.js `>= 22.19` and `thermite-runner >= 1.0.0`.

## Configuration & secrets

`device-vulkan` requires no secrets. Optional settings can be configured under `pluginSettings["device-vulkan"]` in the runner's `runner.json`:

| Setting | Secret | Default | Description |
| --- | --- | --- | --- |
| `icdFilenames` | No | *(unset)* | Optional `VK_ICD_FILENAMES` path list passed to measurement processes. |
| `driDir` | No | `"/dev/dri"` | DRM device directory inspected on Linux for `renderD*` render nodes. |

Example `runner.json` snippet:

```json
{
  "devicePlugins": ["device-vulkan"],
  "pluginSettings": {
    "device-vulkan": {
      "driDir": "/dev/dri",
      "icdFilenames": "/usr/share/vulkan/icd.d/radeon_icd.json"
    }
  }
}
```

## Usage

Once enrolled, hardware Vulkan GPUs appear in **Compute** (`#/compute`) as `vulkan-0`, `vulkan-1`, and so on with heap VRAM size and capabilities (`gpu`, `vulkan`, `discrete`/`integrated`/`virtual`, `mesa`/`moltenvk`, vendor/device IDs, driver version, and `dri:<renderNode>`). CPU software adapters (such as `llvmpipe` / `PHYSICAL_DEVICE_TYPE_CPU`) are filtered out automatically.

Target Vulkan GPUs from `thermite.yaml` using `device: gpu`:

```yaml
device: gpu
resources:
  gpu_count: 1
```

During execution, the runner injects device selection environment variables into allocated workloads:

- `THERMITE_DEVICE_IDS` (for example `vulkan-0`)
- `THERMITE_VULKAN_DEVICE` (numeric GPU index, for example `0`)
- `MESA_VK_DEVICE_SELECT` (single primary GPU `vendor:device` hex selector, for example `1002:744c`)
- `VK_ICD_FILENAMES` (when `icdFilenames` is configured)

Telemetry heartbeats report per-GPU `drained`, `utilizationPct` (from Linux `/sys/class/drm/<renderNode>/device/gpu_busy_percent`), `memoryUsedBytes`, and `temperatureC`.

## Security & isolation

- **Zero Control footprint:** Runs strictly on compute runners with zero Control routes, zero Door actions, and zero PostgreSQL tables.
- **No shell execution & `-pgid` cleanup:** Spawns `vulkaninfo` and workload commands directly (`shell: false`, detached POSIX process groups). On timeout or abort, signals the entire process group (`-pid`) with `SIGTERM` followed by `SIGKILL` escalation.
- **Exclusive device locks & input validation:** Validates all requested device IDs before acquiring any lock (rejecting conflicts cleanly) and rejects NUL/CR/LF characters in `icdFilenames`. Unreadable `/dev/dri` directories degrade cleanly to an empty GPU list rather than crashing the runner.
- **Bounded output:** `vulkaninfo` probes cap output at `1 MiB`, and measurements retain a `256 KiB` rolling tail so trailing JSON metrics are preserved.
