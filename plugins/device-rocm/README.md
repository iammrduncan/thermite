# AMD ROCm Devices

Runner-side GPU device plugin for AMD ROCm accelerators using `/dev/kfd` and `rocm-smi` for device discovery, exclusive allocation, drain verification, telemetry, and process-group-isolated measurement.

## Install & enable

`device-rocm` runs on **compute runners** (`thermite-runner`), not on Control.

- **Automatic detection on Linux:** During `thermite join`, if `/dev/kfd` exists and `rocm-smi` detects at least one GPU, Thermite automatically enables `device-rocm` and records it in `runner.json` (`devicePlugins: ["device-rocm"]`).
- **Explicit enrollment:** Pass `--device-plugin device-rocm` when joining a runner:
  ```sh
  thermite join https://control.example.com --token "$THERMITE_JOIN_TOKEN" \
    --device-plugin device-rocm
  ```
- **Custom plugin directory:** If the runner loads optional plugins from a non-default directory, set `THERMITE_PLUGINS_DIR` in the runner environment (see [Add a runner](../../docs/how-to/add-a-runner.md)).

**Prerequisites on the runner host:**

- Linux with AMD ROCm drivers installed, an accessible `/dev/kfd` device node (user in the `render`/`video` group), and `rocm-smi` on `PATH`.
- Node.js `>= 22.19` and `thermite-runner >= 1.0.0`.

## Configuration & secrets

`device-rocm` requires no secrets. Optional settings can be placed under `pluginSettings["device-rocm"]` in the runner's `runner.json`:

| Setting | Secret | Default | Description |
| --- | --- | --- | --- |
| `drainMaxUtilPct` | No | `"15"` | Maximum GPU utilization percentage (`0`–`100`) considered drained before scheduling exclusive measurements. |
| `kfdPath` | No | `"/dev/kfd"` | Path to the AMD Kernel Fusion Driver device node. |

Example `runner.json` snippet:

```json
{
  "devicePlugins": ["device-rocm"],
  "pluginSettings": {
    "device-rocm": {
      "kfdPath": "/dev/kfd",
      "drainMaxUtilPct": "15"
    }
  }
}
```

## Usage

Once the runner enrolls, discovered AMD GPUs appear in **Compute** (`#/compute`) as `rocm-0`, `rocm-1`, and so on with VRAM size and capabilities (`gpu`, `rocm`, `hip`, `driver:<version>`). Target them from `thermite.yaml` using `device: gpu` (and optional `resources` pinning):

```yaml
device: gpu
resources:
  gpu_count: 1
```

During execution, the runner injects device isolation environment variables into every allocated build and measurement job:

- `THERMITE_DEVICE_IDS` (for example `rocm-0` or `rocm-0,rocm-2`)
- `ROCR_VISIBLE_DEVICES` (for example `0` or `0,2`)
- `HIP_VISIBLE_DEVICES` (for example `0` or `0,2`)

Telemetry heartbeats report per-GPU `drained`, `utilizationPct`, `memoryUsedBytes`, and `temperatureC` back to Control and **Dashboards**. If `/dev/kfd` or `rocm-smi` is absent, probing returns an empty list cleanly so CPU-only fallback continues working.

## Security & isolation

- **Zero Control footprint:** Runs strictly on compute runners with zero Control routes, zero Door actions, and zero PostgreSQL tables.
- **No shell execution & `-pgid` cleanup:** Spawns `rocm-smi` and measurement processes directly (`shell: false`, POSIX detached process groups). On timeout or cancellation, signals the entire process group (`-pid`) with `SIGTERM` followed by `SIGKILL` escalation so grandchild GPU kernels cannot linger.
- **Exclusive locks & fail-closed drain checks:** `allocate()` validates every requested GPU ID before locking and rejects double allocation with `CONFLICT`. `checkDrained()` fails closed (`drained: false`) if `/dev/kfd` or `rocm-smi` is missing, active KFD compute PIDs remain on the GPU, or utilization exceeds `drainMaxUtilPct`.
- **Bounded output:** Probe output is capped at `1 MiB`; measurement output keeps a `256 KiB` rolling tail so verbose logs never drop trailing metric JSON lines.
