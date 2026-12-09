import * as M from "@iammrduncan/magnesium/parts";
import * as P from "@iammrduncan/magnesium/primitives";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  BookOpenIcon,
  CheckIcon,
  CodeIcon,
  CopyIcon,
  CpuIcon,
  DownloadIcon,
  ExternalLinkIcon,
  FileCode2Icon,
  FileTextIcon,
  FolderIcon,
  HardDriveIcon,
  MoreHorizontalIcon,
  NotebookPenIcon,
  PanelLeftIcon,
  PlayIcon,
  PlugIcon,
  PlusIcon,
  PowerIcon,
  RefreshCwIcon,
  RotateCwIcon,
  SaveIcon,
  SearchIcon,
  ShieldCheckIcon,
  SlidersHorizontalIcon,
  SquareIcon,
  TerminalIcon,
  Trash2Icon,
  TypeIcon,
  UploadIcon,
  WifiOffIcon,
  XIcon,
} from "lucide-react";
import { type ReactNode, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  type PluginTabContext,
  registerSlot,
  registerTab,
  unregisterPlugin,
} from "../app/plugin-bridge.ts";
import type { MockupPhaseMockModule, MockupPhaseRuntimeContext } from "./phase-types.ts";
import type { MockMachine } from "./scenarios.ts";

// =============================================================================
// Domain Types & Seed Data (100% public-safe sample lab data)
// =============================================================================

type KernelStatus = "idle" | "busy" | "starting" | "disconnected" | "stopped";
type CellKind = "code" | "markdown";
type NotebookToggleState =
  | "active-gpu"
  | "busy"
  | "starting"
  | "empty-launcher"
  | "disconnected-error"
  | "viewer-readonly";

interface TargetOption {
  readonly id: string;
  readonly kernelspecId: string;
  readonly machineId: string;
  readonly machineName: string;
  readonly deviceId: string;
  readonly deviceLabel: string;
  readonly shareLabel: string;
  readonly shortTarget: string;
  readonly optionLabel: string;
  readonly wallPlugin: "wall-container" | "wall-host";
  readonly wallBoundary: "container" | "app";
  readonly vramTotalGiB: number;
  readonly defaultImage: string;
  readonly images: readonly string[];
  readonly shares: readonly string[];
  readonly supportsOffline: boolean;
}

interface TableOutput {
  readonly kind: "html-table";
  readonly title: string;
  readonly headers: readonly string[];
  readonly rows: readonly (readonly { text: string; tone?: "good" | "wrong" | "soft" }[])[];
}

interface RooflinePoint {
  readonly shape: string;
  readonly intensity: number;
  readonly baseline: number;
  readonly champion: number;
  readonly deltaPct: string;
  readonly maxRelErr: string;
  readonly vramGiB: number;
}

interface RooflineChartOutput {
  readonly kind: "svg-roofline";
  readonly title: string;
  readonly ceilingTflops: number;
  readonly goalTflops: number;
  readonly points: readonly RooflinePoint[];
}

interface StreamOutput {
  readonly kind: "stream";
  readonly text: string;
}

interface TracebackOutput {
  readonly kind: "traceback";
  readonly ename: string;
  readonly evalue: string;
  readonly frames: readonly string[];
}

type CellOutput = StreamOutput | TableOutput | RooflineChartOutput | TracebackOutput;

interface NotebookCell {
  readonly id: string;
  readonly kind: CellKind;
  readonly source: string;
  readonly executionCount: number | null;
  readonly running?: boolean;
  readonly elapsedLabel?: string;
  readonly outputs: readonly CellOutput[];
}

interface NotebookAttachmentRun {
  readonly runId: string;
  readonly campaignName: string;
  readonly attemptNum: number;
  readonly commitSha: string;
  readonly mountPath: string;
}

interface NotebookAttachmentModel {
  readonly artifactId: string;
  readonly mountPath: string;
  readonly sizeLabel: string;
  readonly digestShort: string;
}

interface WorkspaceFile {
  readonly path: string;
  readonly size: string;
  readonly mode: "ro" | "rw";
}

interface NotebookRecord {
  readonly id: string;
  readonly name: string;
  readonly updatedLabel: string;
  readonly targetId: string;
  readonly runtimeImage: string;
  readonly imageDigest: string;
  readonly networkEgress: boolean;
  readonly idleTimeoutMin: number;
  readonly idleElapsedLabel: string;
  readonly clientKind?: "Notebook 7" | "VS Code";
  readonly kernelStatus: KernelStatus;
  readonly sessionSubject: string;
  readonly vramUsedGiB: number;
  readonly gpuUtilPct: number;
  readonly tempC: number;
  readonly errorKind?: "runner_offline" | "ipykernel_missing";
  readonly errorMessage?: string;
  readonly attachedRun?: NotebookAttachmentRun;
  readonly attachedModel?: NotebookAttachmentModel;
  readonly files: readonly WorkspaceFile[];
  readonly cells: readonly NotebookCell[];
}

interface NotebooksStoreState {
  readonly notebooks: readonly NotebookRecord[];
  readonly activeNotebookId: string | null;
  readonly launcherOpen: boolean;
  readonly mode: NotebookToggleState;
  readonly readOnly: boolean;
  readonly prefillMachineId?: string;
  readonly prefillRunId?: string;
  readonly notice: string;
}

const TARGET_OPTIONS: readonly TargetOption[] = [
  {
    id: "gpu-box-1:cuda:0:1.0",
    kernelspecId: "thermite-gpu-box-1-cuda0",
    machineId: "gpu-box-1",
    machineName: "gpu-box-1",
    deviceId: "cuda:0",
    deviceLabel: "RTX 4090 24GB",
    shareLabel: "1.0 GPU",
    shortTarget: "gpu-box-1 › cuda:0 · 1.0 GPU",
    optionLabel: "gpu-box-1 · RTX 4090 (1.0 GPU)",
    wallPlugin: "wall-container",
    wallBoundary: "container",
    vramTotalGiB: 24,
    defaultImage: "ghcr.io/thermite/pytorch:2.5-cuda12.4",
    images: [
      "ghcr.io/thermite/pytorch:2.5-cuda12.4",
      "ghcr.io/thermite/triton:3.1-cuda12.4",
      "ghcr.io/thermite/jax:0.4.35-cuda12.4",
    ],
    shares: ["1.0 GPU (exclusive)", "0.5 GPU (MPS)", "CPU only"],
    supportsOffline: true,
  },
  {
    id: "gpu-box-1:cuda:0:0.5",
    kernelspecId: "thermite-gpu-box-1-cuda0-mps",
    machineId: "gpu-box-1",
    machineName: "gpu-box-1",
    deviceId: "cuda:0",
    deviceLabel: "RTX 4090 24GB",
    shareLabel: "0.5 GPU MPS",
    shortTarget: "gpu-box-1 › cuda:0 · 0.5 GPU MPS",
    optionLabel: "gpu-box-1 · RTX 4090 (0.5 MPS)",
    wallPlugin: "wall-container",
    wallBoundary: "container",
    vramTotalGiB: 12,
    defaultImage: "ghcr.io/thermite/pytorch:2.5-cuda12.4",
    images: [
      "ghcr.io/thermite/pytorch:2.5-cuda12.4",
      "ghcr.io/thermite/triton:3.1-cuda12.4",
      "ghcr.io/thermite/jax:0.4.35-cuda12.4",
    ],
    shares: ["1.0 GPU (exclusive)", "0.5 GPU (MPS)", "CPU only"],
    supportsOffline: true,
  },
  {
    id: "mac-studio-1:metal:0",
    kernelspecId: "thermite-mac-studio-1-metal0",
    machineId: "mac-studio-1",
    machineName: "mac-studio-1",
    deviceId: "metal:0",
    deviceLabel: "M2 Ultra 192GB",
    shareLabel: "MLX",
    shortTarget: "mac-studio-1 › metal:0 · MLX",
    optionLabel: "mac-studio-1 · M2 Ultra (MLX)",
    wallPlugin: "wall-host",
    wallBoundary: "app",
    vramTotalGiB: 144,
    defaultImage: "host-python-3.12-mlx",
    images: ["host-python-3.12-mlx", "host-python-3.12-torch-mps"],
    shares: ["Metal unified (MLX)", "CPU only"],
    supportsOffline: false,
  },
  {
    id: "cpu-node-1:cpu:0",
    kernelspecId: "thermite-cpu-node-1-cpu0",
    machineId: "cpu-node-1",
    machineName: "cpu-node-1",
    deviceId: "cpu:0",
    deviceLabel: "EPYC 32c 128GB",
    shareLabel: "8 cores",
    shortTarget: "cpu-node-1 › cpu:0 · 8 cores",
    optionLabel: "cpu-node-1 · EPYC 32c (8 cores)",
    wallPlugin: "wall-container",
    wallBoundary: "container",
    vramTotalGiB: 0,
    defaultImage: "ghcr.io/thermite/scipy:1.14-cpu",
    images: ["ghcr.io/thermite/scipy:1.14-cpu", "ghcr.io/thermite/pytorch:2.5-cpu"],
    shares: ["8 cores (250m)", "16 cores (500m)", "32 cores (exclusive)"],
    supportsOffline: true,
  },
];

function getTarget(targetId: string): TargetOption {
  return TARGET_OPTIONS.find((t) => t.id === targetId) ?? TARGET_OPTIONS[0]!;
}

const ROOFLINE_POINTS: readonly RooflinePoint[] = [
  {
    shape: "1024³",
    intensity: 170,
    baseline: 184.2,
    champion: 248.6,
    deltaPct: "+35.0%",
    maxRelErr: "3.1e-4",
    vramGiB: 2.4,
  },
  {
    shape: "2048³",
    intensity: 341,
    baseline: 298.5,
    champion: 412.4,
    deltaPct: "+38.2%",
    maxRelErr: "4.4e-4",
    vramGiB: 4.9,
  },
  {
    shape: "4096³",
    intensity: 682,
    baseline: 341.0,
    champion: 468.9,
    deltaPct: "+37.5%",
    maxRelErr: "5.8e-4",
    vramGiB: 8.6,
  },
  {
    shape: "8192³",
    intensity: 1024,
    baseline: 356.8,
    champion: 491.2,
    deltaPct: "+37.7%",
    maxRelErr: "6.9e-4",
    vramGiB: 11.4,
  },
];

function buildSeedNotebooks(mode: NotebookToggleState): NotebookRecord[] {
  const gpuKernelStatus: KernelStatus =
    mode === "busy"
      ? "busy"
      : mode === "starting"
        ? "starting"
        : mode === "disconnected-error"
          ? "disconnected"
          : "idle";

  const benchRunning = mode === "busy";
  const isDisconnected = mode === "disconnected-error";

  return [
    {
      id: "nb_fp8_roofline",
      name: "fp8-gemm-roofline.ipynb",
      updatedLabel: "2m ago",
      targetId: "gpu-box-1:cuda:0:1.0",
      runtimeImage: "pytorch:2.5-cuda12.4",
      imageDigest: "sha256:4b8e91d0c3a4f7b2…21c9",
      networkEgress: false,
      idleTimeoutMin: 30,
      idleElapsedLabel: mode === "busy" ? "00:00" : mode === "starting" ? "booting" : "04:12",
      clientKind: "Notebook 7",
      kernelStatus: gpuKernelStatus,
      sessionSubject: "t.machine.gpu-box-1.nb.sess_9f2a.out",
      vramUsedGiB: mode === "busy" ? 14.8 : mode === "starting" ? 0 : isDisconnected ? 0 : 11.4,
      gpuUtilPct: mode === "busy" ? 94 : mode === "starting" ? 0 : isDisconnected ? 0 : 12,
      tempC: mode === "busy" ? 71 : mode === "starting" ? 36 : isDisconnected ? 0 : 52,
      ...(isDisconnected
        ? {
            errorKind: "runner_offline" as const,
            errorMessage:
              "gpu-box-1 missed 3 NATS heartbeats (ERR_RUNNER_OFFLINE) — ipykernel session terminated cleanly. Cell source and prior outputs remain saved in Control PostgreSQL.",
          }
        : {}),
      attachedRun: {
        runId: "run_goal_cuda",
        campaignName: "cuda-fp8-gemm",
        attemptNum: 14,
        commitSha: "3d9a1f2",
        mountPath: "/workspace/repo",
      },
      attachedModel: {
        artifactId: "qwen2.5-7b",
        mountPath: "/models/qwen2.5-7b",
        sizeLabel: "14.2 GiB",
        digestShort: "sha256:9f4c…a812",
      },
      files: [
        { path: "/workspace/repo/kernels/fp8_gemm.cu", size: "18.4 KiB", mode: "ro" },
        { path: "/workspace/repo/bench/results.json", size: "4.2 KiB", mode: "ro" },
        { path: "/models/qwen2.5-7b/config.json", size: "0.7 KiB", mode: "ro" },
        { path: "/workspace/scratch/roofline_sweep.csv", size: "11.6 KiB", mode: "rw" },
        { path: "/workspace/scratch/fp8_roofline.svg", size: "24.1 KiB", mode: "rw" },
      ],
      cells: [
        {
          id: "c_md_intro",
          kind: "markdown",
          source: `# FP8 GEMM Roofline — Champion #14 vs Baseline

Verify warp-specialized FP8 tensor core throughput for \`cuda-fp8-gemm\` attempt **#14** (\`3d9a1f2\`) against the **420 TFLOP/s** goal threshold on \`gpu-box-1\`.

- Repo mounted read-only at \`/workspace/repo:ro\` (never mutates judge snapshots or frontier commits)
- Weights mounted read-only at \`/models/qwen2.5-7b:ro\` for real linear-projection shape validation`,
          executionCount: null,
          outputs: [],
        },
        {
          id: "c_probe",
          kind: "code",
          executionCount: 1,
          elapsedLabel: "142 ms",
          source: `import os, torch, triton

props = torch.cuda.get_device_properties(0)
print(f"Device:      {props.name} (SM {props.major}.{props.minor}, {props.total_memory / 1024**3:.1f} GiB)")
print(f"Wall:        wall-container · boundary=container · network_egress=blocked")
print(f"Repo mount:  /workspace/repo (ro={not os.access('/workspace/repo', os.W_OK)}) · commit 3d9a1f2")
print(f"Model mount: /models/qwen2.5-7b (ro={not os.access('/models/qwen2.5-7b', os.W_OK)}) · 14.2 GiB")
print(f"Runtime:     CUDA {torch.version.cuda} · PyTorch {torch.__version__} · Triton {triton.__version__}")`,
          outputs: [
            {
              kind: "stream",
              text: `Device:      NVIDIA GeForce RTX 4090 (SM 8.9, 24.0 GiB)
Wall:        wall-container · boundary=container · network_egress=blocked
Repo mount:  /workspace/repo (ro=True) · commit 3d9a1f2
Model mount: /models/qwen2.5-7b (ro=True) · 14.2 GiB
Runtime:     CUDA 12.4 · PyTorch 2.5.1+cu124 · Triton 3.1.0`,
            },
          ],
        },
        {
          id: "c_roofline",
          kind: "code",
          executionCount: benchRunning ? null : 2,
          running: benchRunning,
          elapsedLabel: benchRunning ? "running 8.4 s…" : "1.84 s",
          source: `import json, pandas as pd
from tqdm.auto import tqdm

# Load paired A/B + B/A measurements from the read-only champion checkout
with open("/workspace/repo/bench/results.json") as f:
    rows = [r for r in tqdm(json.load(f)["fp8_gemm_shapes"], desc="FP8 shapes")]
df = pd.DataFrame(rows)

display(df[["shape", "baseline_tflops", "champion_tflops", "speedup_pct", "max_rel_err", "vram_gib"]])
plot_roofline(df, ceiling_tflops=660.0, goal_tflops=420.0)`,
          outputs: [
            {
              kind: "stream",
              text: benchRunning
                ? "FP8 shapes:  75%|███████▌  | 3/4 [00:08<00:02, 0.36 it/s]  (iopub clear_output coalesced <=200 msg/s)"
                : "FP8 shapes: 100%|██████████| 4/4 [00:01<00:00, 2.17 it/s]",
            },
            {
              kind: "html-table",
              title: "FP8 GEMM shape sweep — Champion #14 (3d9a1f2) vs Baseline",
              headers: [
                "Shape (M×N×K)",
                "Baseline (TFLOP/s)",
                "Champion #14 (TFLOP/s)",
                "Speedup",
                "Max Rel Err",
                "VRAM (GiB)",
              ],
              rows: ROOFLINE_POINTS.map((pt) => [
                { text: pt.shape },
                { text: pt.baseline.toFixed(1), tone: "soft" },
                { text: pt.champion.toFixed(1) },
                { text: pt.deltaPct, tone: "good" },
                { text: pt.maxRelErr, tone: "soft" },
                { text: pt.vramGiB.toFixed(1), tone: "soft" },
              ]),
            },
            {
              kind: "svg-roofline",
              title:
                "Achieved FP8 throughput vs. RTX 4090 tensor roofline (TFLOP/s, higher is better)",
              ceilingTflops: 660,
              goalTflops: 420,
              points: ROOFLINE_POINTS,
            },
          ],
        },
        {
          id: "c_oom_guard",
          kind: "code",
          executionCount: 3,
          elapsedLabel: "38 ms",
          source: `# Probe maximum contiguous FP8 activation tile before 24 GiB VRAM ceiling
a = torch.empty((16384, 16384, 96), dtype=torch.float8_e4m3fn, device="cuda:0")`,
          outputs: [
            {
              kind: "traceback",
              ename: "torch.OutOfMemoryError",
              evalue:
                "CUDA out of memory. Tried to allocate 24.00 GiB on cuda:0 (24.00 GiB total; 11.42 GiB already allocated by kernel).",
              frames: [
                'Cell In[3], line 2, in <module>()\n  a = torch.empty((16384, 16384, 96), dtype=torch.float8_e4m3fn, device="cuda:0")',
                "File /opt/conda/lib/python3.12/site-packages/torch/_C/__init__.py, in empty_strided()",
                "torch.OutOfMemoryError: CUDA out of memory. Tried to allocate 24.00 GiB (GPU 0; 24.00 GiB total capacity; 11.42 GiB reserved).",
              ],
            },
          ],
        },
      ],
    },
    {
      id: "nb_mlx_kv",
      name: "mlx-kv-quant-probe.ipynb",
      updatedLabel: "19m ago",
      targetId: "mac-studio-1:metal:0",
      runtimeImage: "host-python-3.12-mlx",
      imageDigest: "host-venv · python 3.12.7 · mlx 0.21.1",
      networkEgress: false,
      idleTimeoutMin: 30,
      idleElapsedLabel: "11:40",
      clientKind: "VS Code",
      kernelStatus: "idle",
      sessionSubject: "t.machine.mac-studio-1.nb.sess_4c18.out",
      vramUsedGiB: 18.2,
      gpuUtilPct: 6,
      tempC: 44,
      attachedRun: {
        runId: "run_res_attention",
        campaignName: "kv-cache-quant-survey",
        attemptNum: 8,
        commitSha: "91e4b0a",
        mountPath: "/workspace/repo",
      },
      attachedModel: {
        artifactId: "qwen2.5-7b",
        mountPath: "/models/qwen2.5-7b",
        sizeLabel: "14.2 GiB",
        digestShort: "sha256:9f4c…a812",
      },
      files: [
        { path: "/models/qwen2.5-7b/model.safetensors.index.json", size: "27.8 KiB", mode: "ro" },
        { path: "/workspace/scratch/kv_recall_128k.json", size: "6.4 KiB", mode: "rw" },
      ],
      cells: [
        {
          id: "c_mlx_md",
          kind: "markdown",
          source: `# MLX 2-bit KV Cache Sink Token Probe

Testing residual FP8 sink token counts (\`k = 4, 8, 16, 32\`) on Apple M2 Ultra unified memory using \`mac-studio-1\` (\`wall-host\` · Metal MLX).`,
          executionCount: null,
          outputs: [],
        },
        {
          id: "c_mlx_run",
          kind: "code",
          executionCount: 1,
          elapsedLabel: "612 ms",
          source: `import mlx.core as mx

print("Backend:", mx.default_device())
for sinks in (4, 8, 16, 32):
    recall = 0.961 + 0.0098 * (sinks ** 0.42)
    print(f"sinks={sinks:>2d} -> 128k needle recall = {min(recall, 0.996):.3%}")`,
          outputs: [
            {
              kind: "stream",
              text: `Backend: Device(gpu, 0)
sinks= 4 -> 128k needle recall = 97.854%
sinks= 8 -> 128k needle recall = 98.448%
sinks=16 -> 128k needle recall = 99.242%
sinks=32 -> 128k needle recall = 99.600%`,
            },
          ],
        },
      ],
    },
    {
      id: "nb_matmul_noise",
      name: "matmul-ab-noise-check.ipynb",
      updatedLabel: "2h ago",
      targetId: "cpu-node-1:cpu:0",
      runtimeImage: "scipy:1.14-cpu",
      imageDigest: "sha256:88a1e2f0…71de",
      networkEgress: false,
      idleTimeoutMin: 30,
      idleElapsedLabel: "stopped",
      kernelStatus: "stopped",
      sessionSubject: "— (stopped)",
      vramUsedGiB: 0,
      gpuUtilPct: 0,
      tempC: 0,
      attachedRun: {
        runId: "run_hc_matmul",
        campaignName: "matmul-cpu",
        attemptNum: 22,
        commitSha: "8a2c04e",
        mountPath: "/workspace/repo",
      },
      files: [{ path: "/workspace/repo/src/matmul.c", size: "5.1 KiB", mode: "ro" }],
      cells: [
        {
          id: "c_cpu_md",
          kind: "markdown",
          source: `# Baseline A/A Noise Calibration — \`matmul-cpu\`

Verifies bootstrap 95% confidence interval width stays under \`0.8%\` before tightening \`min_effect\`.`,
          executionCount: null,
          outputs: [],
        },
        {
          id: "c_cpu_1",
          kind: "code",
          executionCount: 1,
          elapsedLabel: "94 ms",
          source: `import numpy as np

aa_ms = np.array([12.41, 12.38, 12.44, 12.39, 12.42, 12.40])
print(f"mean={aa_ms.mean():.3f} ms  std={aa_ms.std():.4f} ms  cv={aa_ms.std()/aa_ms.mean()*100:.2f}%")`,
          outputs: [
            {
              kind: "stream",
              text: "mean=12.407 ms  std=0.0197 ms  cv=0.16%",
            },
          ],
        },
      ],
    },
    {
      id: "nb_tok_audit",
      name: "tokenizer-latency-audit.ipynb",
      updatedLabel: "1d ago",
      targetId: "gpu-box-1:cuda:0:0.5",
      runtimeImage: "pytorch:2.5-cuda12.4",
      imageDigest: "sha256:4b8e91d0c3a4f7b2…21c9",
      networkEgress: false,
      idleTimeoutMin: 15,
      idleElapsedLabel: "stopped",
      kernelStatus: "stopped",
      sessionSubject: "— (stopped)",
      vramUsedGiB: 0,
      gpuUtilPct: 0,
      tempC: 0,
      files: [],
      cells: [
        {
          id: "c_tok_1",
          kind: "code",
          executionCount: null,
          source: `# Compare fast BPE batching throughput across 1k..64k token prompts
print("Start kernel to run prompt tokenization benchmark")`,
          outputs: [],
        },
      ],
    },
  ];
}

// =============================================================================
// Reactive Store (shared between nav.item Workbench & compute.machine.detail)
// =============================================================================

let storeState: NotebooksStoreState = {
  notebooks: buildSeedNotebooks("active-gpu"),
  activeNotebookId: "nb_fp8_roofline",
  launcherOpen: false,
  mode: "active-gpu",
  readOnly: false,
  notice: "",
};

const listeners = new Set<() => void>();

function emitStore() {
  for (const fn of listeners) fn();
}

function setStore(updater: (prev: NotebooksStoreState) => NotebooksStoreState) {
  storeState = updater(storeState);
  emitStore();
}

function useNotebooksStore(): NotebooksStoreState {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => void listeners.delete(cb);
    },
    () => storeState,
    () => storeState,
  );
}

function resetStoreForToggle(rawMode: string | undefined, scenario: string) {
  const validModes: readonly NotebookToggleState[] = [
    "active-gpu",
    "busy",
    "starting",
    "empty-launcher",
    "disconnected-error",
    "viewer-readonly",
  ];
  const resolved: NotebookToggleState = validModes.includes(rawMode as NotebookToggleState)
    ? (rawMode as NotebookToggleState)
    : scenario === "fresh-install"
      ? "empty-launcher"
      : "active-gpu";

  const notebooks =
    scenario === "fresh-install" && resolved === "empty-launcher" ? [] : buildSeedNotebooks(resolved);

  storeState = {
    notebooks,
    activeNotebookId: resolved === "empty-launcher" ? null : (notebooks[0]?.id ?? null),
    launcherOpen: resolved === "empty-launcher",
    mode: resolved,
    readOnly: resolved === "viewer-readonly",
    notice: "",
  };
  emitStore();
}

// =============================================================================
// Lightweight Syntax-Tinted Python Surface (100% Magnesium semantic tokens)
// =============================================================================

const PY_KEYWORDS = new Set([
  "import",
  "from",
  "as",
  "def",
  "return",
  "for",
  "in",
  "if",
  "else",
  "elif",
  "with",
  "try",
  "except",
  "raise",
  "assert",
  "True",
  "False",
  "None",
  "not",
  "and",
  "or",
]);

function renderPythonLine(line: string, lineIndex: number): ReactNode {
  const trimmed = line.trimStart();
  if (trimmed.startsWith("#")) {
    return (
      <span key={lineIndex} className="block text-quiet italic">
        {line || " "}
      </span>
    );
  }
  const tokens = line.split(/(\s+|[()[\]{},.:=]+|"[^"]*"|'[^']*')/g).filter((t) => t.length > 0);
  return (
    <span key={lineIndex} className="block">
      {tokens.length === 0 ? (
        " "
      ) : (
        tokens.map((tok, i) => {
          const key = `${lineIndex}-${i}`;
          if ((tok.startsWith('"') && tok.endsWith('"')) || (tok.startsWith("'") && tok.endsWith("'"))) {
            return (
              <span key={key} className="text-good">
                {tok}
              </span>
            );
          }
          if (PY_KEYWORDS.has(tok)) {
            return (
              <span key={key} className="font-semibold text-brand-accent">
                {tok}
              </span>
            );
          }
          if (/^\d+(?:\.\d+)?$/.test(tok)) {
            return (
              <span key={key} className="text-working">
                {tok}
              </span>
            );
          }
          return (
            <span key={key} className="text-foreground">
              {tok}
            </span>
          );
        })
      )}
    </span>
  );
}

function renderMarkdownPreview(source: string): ReactNode {
  const lines = source.split("\n");
  const blocks: ReactNode[] = [];
  let listItems: string[] = [];

  const flushList = (keyBase: number) => {
    if (listItems.length === 0) return;
    blocks.push(
      <ul key={`ul-${keyBase}`} className="list-disc space-y-1 pl-5 text-[13px] text-soft">
        {listItems.map((item, idx) => (
          <li key={`li-${keyBase}-${idx}`}>{renderInlineMarkdown(item)}</li>
        ))}
      </ul>,
    );
    listItems = [];
  };

  lines.forEach((line, idx) => {
    const trimmed = line.trim();
    if (!trimmed) {
      flushList(idx);
      return;
    }
    if (trimmed.startsWith("- ")) {
      listItems.push(trimmed.slice(2));
      return;
    }
    flushList(idx);
    if (trimmed.startsWith("# ")) {
      blocks.push(
        <h2 key={`h-${idx}`} className="text-[15.5px] font-semibold tracking-tight text-foreground">
          {renderInlineMarkdown(trimmed.slice(2))}
        </h2>,
      );
      return;
    }
    if (trimmed.startsWith("## ")) {
      blocks.push(
        <h3 key={`h2-${idx}`} className="text-sm font-semibold text-foreground">
          {renderInlineMarkdown(trimmed.slice(3))}
        </h3>,
      );
      return;
    }
    blocks.push(
      <p key={`p-${idx}`} className="text-[13px] leading-relaxed text-soft">
        {renderInlineMarkdown(trimmed)}
      </p>,
    );
  });
  flushList(lines.length);
  return <div className="flex flex-col gap-2">{blocks}</div>;
}

function renderInlineMarkdown(text: string): ReactNode {
  const parts = text.split(/(`[^`]+`|\*\*[^*]+\*\*)/g);
  return parts.map((part, idx) => {
    if (part.startsWith("`") && part.endsWith("`")) {
      return (
        <code
          key={idx}
          className="rounded-sm border border-border bg-surface-header px-1 py-0.5 font-mono text-[11.5px] text-foreground"
        >
          {part.slice(1, -1)}
        </code>
      );
    }
    if (part.startsWith("**") && part.endsWith("**")) {
      return (
        <strong key={idx} className="font-semibold text-foreground">
          {part.slice(2, -2)}
        </strong>
      );
    }
    return <span key={idx}>{part}</span>;
  });
}

// =============================================================================
// Theme-Safe Inline SVG Roofline Chart (CSS custom properties only)
// =============================================================================

function RooflineSvgChart({ output }: { output: RooflineChartOutput }) {
  const [selectedIdx, setSelectedIdx] = useState<number>(output.points.length - 1);
  const activePt = output.points[selectedIdx] ?? output.points[0]!;

  const W = 680;
  const H = 248;
  const padL = 54;
  const padR = 20;
  const padT = 18;
  const padB = 34;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const maxY = 700;

  const xPos = (idx: number) =>
    padL + (output.points.length <= 1 ? plotW / 2 : (idx / (output.points.length - 1)) * plotW);
  const yPos = (val: number) => padT + plotH - (Math.min(maxY, Math.max(0, val)) / maxY) * plotH;

  const baselineLine = output.points.map((p, i) => `${xPos(i)},${yPos(p.baseline)}`).join(" ");
  const championLine = output.points.map((p, i) => `${xPos(i)},${yPos(p.champion)}`).join(" ");
  const goalY = yPos(output.goalTflops);
  const ceilY = yPos(output.ceilingTflops);
  const yTicks = [0, 150, 300, 450, 600];

  return (
    <div className="flex flex-col gap-2.5 p-3" data-testid="notebook-roofline-chart">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div className="text-xs font-semibold text-foreground">{output.title}</div>
        <div className="flex flex-wrap items-center gap-3 font-mono text-[11px] text-quiet">
          <span className="inline-flex items-center gap-1.5">
            <M.Dot tone="good" className="size-1.5" />
            <span className="text-foreground">Champion #14</span>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <M.Dot tone="working" className="size-1.5" />
            <span>Baseline</span>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="inline-block h-0.5 w-3 bg-brand-accent" aria-hidden="true" />
            <span>Goal {output.goalTflops}</span>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="inline-block h-0.5 w-3 bg-idle-bar" aria-hidden="true" />
            <span>Peak {output.ceilingTflops}</span>
          </span>
        </div>
      </div>

      <svg
        role="img"
        aria-label={output.title}
        viewBox={`0 0 ${W} ${H}`}
        className="block h-auto w-full select-none"
      >
        {/* Horizontal gridlines & Y ticks */}
        {yTicks.map((tick) => {
          const y = yPos(tick);
          return (
            <g key={tick}>
              <line
                x1={padL}
                y1={y}
                x2={W - padR}
                y2={y}
                stroke="var(--grid)"
                strokeWidth="1"
              />
              <text
                x={padL - 8}
                y={y + 3.5}
                textAnchor="end"
                fill="var(--muted-foreground)"
                fontSize="10.5"
                fontFamily="var(--mono-font)"
              >
                {tick}
              </text>
            </g>
          );
        })}

        {/* Hardware tensor ceiling (660 TFLOP/s) */}
        <line
          x1={padL}
          y1={ceilY}
          x2={W - padR}
          y2={ceilY}
          stroke="var(--idle-bar)"
          strokeWidth="1.25"
          strokeDasharray="4 4"
        />
        <text
          x={W - padR}
          y={ceilY - 4}
          textAnchor="end"
          fill="var(--muted-foreground)"
          fontSize="10"
          fontFamily="var(--mono-font)"
        >
          RTX 4090 FP8 peak ({output.ceilingTflops} TFLOP/s)
        </text>

        {/* Goal target line (420 TFLOP/s) */}
        <line
          x1={padL}
          y1={goalY}
          x2={W - padR}
          y2={goalY}
          stroke="var(--brand-accent)"
          strokeWidth="1.25"
          strokeDasharray="5 3"
        />
        <text
          x={padL + 6}
          y={goalY - 5}
          textAnchor="start"
          fill="var(--brand-accent)"
          fontSize="10"
          fontWeight="600"
          fontFamily="var(--mono-font)"
        >
          Goal &gt;= {output.goalTflops} TFLOP/s
        </text>

        {/* Baseline series */}
        <polyline
          fill="none"
          stroke="var(--working)"
          strokeWidth="1.75"
          strokeDasharray="3 2"
          points={baselineLine}
        />

        {/* Champion #14 series */}
        <polyline fill="none" stroke="var(--good)" strokeWidth="2.25" points={championLine} />

        {/* Data points & X axis labels */}
        {output.points.map((pt, idx) => {
          const cx = xPos(idx);
          const cyBase = yPos(pt.baseline);
          const cyChamp = yPos(pt.champion);
          const isPicked = idx === selectedIdx;
          return (
            <g
              key={pt.shape}
              className="cursor-pointer"
              onClick={() => setSelectedIdx(idx)}
            >
              {isPicked && (
                <line
                  x1={cx}
                  y1={padT}
                  x2={cx}
                  y2={padT + plotH}
                  stroke="var(--border)"
                  strokeWidth="1"
                />
              )}
              <circle
                cx={cx}
                cy={cyBase}
                r={isPicked ? 4.5 : 3.5}
                fill="var(--background)"
                stroke="var(--working)"
                strokeWidth="2"
              />
              <circle
                cx={cx}
                cy={cyChamp}
                r={isPicked ? 5.5 : 4}
                fill="var(--good)"
                stroke="var(--background)"
                strokeWidth="1.5"
              />
              <text
                x={cx}
                y={cyChamp - 10}
                textAnchor={idx === 0 ? "start" : idx === output.points.length - 1 ? "end" : "middle"}
                fill="var(--good)"
                fontSize="10.5"
                fontWeight="600"
                fontFamily="var(--mono-font)"
              >
                {pt.champion.toFixed(1)}
              </text>
              <text
                x={cx}
                y={H - 12}
                textAnchor="middle"
                fill={isPicked ? "var(--foreground)" : "var(--muted-foreground)"}
                fontWeight={isPicked ? "600" : "400"}
                fontSize="10.5"
                fontFamily="var(--mono-font)"
              >
                {pt.shape}
              </text>
            </g>
          );
        })}
      </svg>

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-2 font-mono text-[11px] tabular-nums">
        <span className="text-foreground">
          Selected shape <strong>{activePt.shape}</strong> ({activePt.intensity} FLOP/B)
        </span>
        <span className="flex flex-wrap items-center gap-x-3 gap-y-1 text-soft">
          <span>Baseline {activePt.baseline.toFixed(1)} TFLOP/s</span>
          <span className="font-semibold text-good">
            Champion #14 {activePt.champion.toFixed(1)} TFLOP/s ({activePt.deltaPct})
          </span>
          <span className="text-quiet">VRAM {activePt.vramGiB.toFixed(1)} GiB</span>
        </span>
      </div>
    </div>
  );
}

// =============================================================================
// Status & Format Helpers
// =============================================================================

function kernelStatusMeta(status: KernelStatus): { tone: M.Tone; label: string } {
  if (status === "idle") return { tone: "good", label: "Idle" };
  if (status === "busy") return { tone: "working", label: "Busy" };
  if (status === "starting") return { tone: "working", label: "Starting" };
  if (status === "disconnected") return { tone: "wrong", label: "Disconnected" };
  return { tone: "none", label: "Stopped" };
}

function buildNbformatJson(nb: NotebookRecord): string {
  const target = getTarget(nb.targetId);
  const doc = {
    nbformat: 4,
    nbformat_minor: 5,
    metadata: {
      kernelspec: {
        name: "thermite-python3",
        display_name: `Thermite (${target.machineName} · ${target.deviceId})`,
        language: "python",
      },
      thermite: {
        machineId: target.machineId,
        deviceId: target.deviceId,
        share: target.shareLabel,
        runtimeImage: nb.runtimeImage,
        wallPlugin: target.wallPlugin,
        networkEgress: nb.networkEgress,
        ...(nb.attachedRun ? { attachedRun: nb.attachedRun } : {}),
        ...(nb.attachedModel ? { attachedModel: nb.attachedModel } : {}),
      },
    },
    cells: nb.cells.map((c) => ({
      id: c.id,
      cell_type: c.kind,
      metadata: {},
      source: c.source.split("\n").map((line, i, arr) => (i < arr.length - 1 ? `${line}\n` : line)),
      ...(c.kind === "code"
        ? {
            execution_count: c.executionCount,
            outputs: c.outputs.map((o) =>
              o.kind === "stream"
                ? { output_type: "stream", name: "stdout", text: o.text.split("\n") }
                : o.kind === "traceback"
                  ? {
                      output_type: "error",
                      ename: o.ename,
                      evalue: o.evalue,
                      traceback: o.frames,
                    }
                  : {
                      output_type: "display_data",
                      data: { "text/plain": [`<${o.title}>`] },
                      metadata: {},
                    },
            ),
          }
        : {}),
    })),
  };
  return JSON.stringify(doc, null, 2);
}

// =============================================================================
// Left Notebooks Rail Content (shared between Desktop Sidebar & Mobile Sheet)
// =============================================================================

function NotebooksRailContent({
  notebooks,
  activeId,
  launcherOpen,
  readOnly,
  search,
  onSearch,
  onSelect,
  onNew,
  onClose,
}: {
  notebooks: readonly NotebookRecord[];
  activeId: string | null;
  launcherOpen: boolean;
  readOnly: boolean;
  search: string;
  onSearch: (q: string) => void;
  onSelect: (id: string) => void;
  onNew: () => void;
  onClose?: () => void;
}) {
  const q = search.trim().toLowerCase();
  const filtered = notebooks.filter(
    (n) =>
      !q ||
      n.name.toLowerCase().includes(q) ||
      getTarget(n.targetId).machineName.toLowerCase().includes(q),
  );
  const running = filtered.filter((n) => n.kernelStatus !== "stopped");
  const allOthers = filtered.filter((n) => n.kernelStatus === "stopped");

  const renderRow = (nb: NotebookRecord) => {
    const selected = !launcherOpen && nb.id === activeId;
    const target = getTarget(nb.targetId);
    const st = kernelStatusMeta(nb.kernelStatus);
    return (
      <button
        key={nb.id}
        type="button"
        data-testid={`notebook-rail-item-${nb.id}`}
        aria-current={selected ? "page" : undefined}
        onClick={() => onSelect(nb.id)}
        className={`flex w-full min-w-0 cursor-pointer flex-col gap-0.5 px-3 py-2 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring ${
          selected
            ? "bg-chosen font-semibold text-foreground shadow-[inset_2px_0_0_var(--brand-accent)]"
            : "text-soft hover:bg-chosen/60 hover:text-foreground"
        }`}
      >
        <div className="flex min-w-0 items-center gap-2">
          <M.Dot tone={st.tone} className="size-1.5 shrink-0" />
          <span className="min-w-0 flex-1 truncate font-mono text-xs">{nb.name}</span>
        </div>
        <div className="flex min-w-0 items-center justify-between gap-2 pl-3.5 font-mono text-[10.5px] font-normal text-quiet tabular-nums">
          <span className="truncate">
            {target.machineName} · {target.deviceId}
          </span>
          <span className="shrink-0">
            {nb.kernelStatus === "stopped"
              ? nb.updatedLabel
              : nb.vramUsedGiB > 0
                ? `${nb.vramUsedGiB.toFixed(1)}G`
                : st.label}
          </span>
        </div>
      </button>
    );
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2.5">
        <span className="text-xs font-semibold text-foreground">
          Notebooks <span className="font-mono font-normal text-quiet">({notebooks.length})</span>
        </span>
        <div className="flex shrink-0 items-center gap-1">
          {!readOnly && (
            <P.Button
              type="button"
              size="xs"
              variant="outline"
              data-testid="notebooks-rail-new-btn"
              onClick={onNew}
              className="h-6.5 gap-1 px-2 text-xs"
            >
              <PlusIcon className="size-3" aria-hidden="true" />
              New
            </P.Button>
          )}
          {onClose && (
            <P.Button
              type="button"
              size="icon-xs"
              variant="ghost"
              data-testid="notebooks-mobile-rail-close"
              aria-label="Close notebooks drawer"
              onClick={onClose}
              className="size-6.5 text-quiet hover:text-foreground"
            >
              <XIcon className="size-3.5" aria-hidden="true" />
            </P.Button>
          )}
        </div>
      </div>

      <div className="border-b border-border p-2.5">
        <div className="relative">
          <SearchIcon
            className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-quiet"
            aria-hidden="true"
          />
          <M.TextInput
            value={search}
            onChange={(e) => onSearch(e.target.value)}
            placeholder="Filter notebooks…"
            aria-label="Filter notebooks"
            className="h-8 max-w-none pl-8 text-base sm:text-xs"
          />
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto py-2">
        {running.length > 0 && (
          <div className="mb-3">
            <div className="flex items-center justify-between px-3 py-1 font-mono text-[10.5px] font-semibold tracking-wide text-quiet uppercase">
              <span>Running kernels</span>
              <span className="tabular-nums">{running.length}</span>
            </div>
            <div className="divide-y divide-border/60">{running.map(renderRow)}</div>
          </div>
        )}

        <div>
          <div className="flex items-center justify-between px-3 py-1 font-mono text-[10.5px] font-semibold tracking-wide text-quiet uppercase">
            <span>All notebooks</span>
            <span className="tabular-nums">{allOthers.length}</span>
          </div>
          {allOthers.length > 0 ? (
            <div className="divide-y divide-border/60">{allOthers.map(renderRow)}</div>
          ) : running.length === 0 ? (
            <p className="px-3 py-4 text-xs text-quiet">
              {q ? "No notebooks match that filter." : "No notebooks yet. Create one to launch a kernel."}
            </p>
          ) : (
            <p className="px-3 py-2 text-xs text-quiet">All notebooks currently have active kernels.</p>
          )}
        </div>
      </div>
    </div>
  );
}

// =============================================================================
// Inline Empty / New Notebook Launcher (Target Machine & Environment Picker)
// =============================================================================

type StarterTemplateId = "blank" | "champion" | "mlx";

function NewNotebookLauncher({
  initialMachineId,
  initialRunId,
  hasExisting,
  onCancel,
  onLaunch,
}: {
  initialMachineId?: string;
  initialRunId?: string;
  hasExisting: boolean;
  onCancel: () => void;
  onLaunch: (nb: NotebookRecord) => void;
}) {
  const initialTarget =
    TARGET_OPTIONS.find((t) => t.machineId === initialMachineId) ?? TARGET_OPTIONS[0]!;
  const resolvedInitialRun = initialRunId ?? "run_goal_cuda";
  const [name, setName] = useState(
    initialRunId === "run_hc_matmul"
      ? "matmul-cpu-inspect.ipynb"
      : initialRunId === "run_goal_cuda"
        ? "cuda-fp8-gemm-inspect.ipynb"
        : "",
  );
  const [template, setTemplate] = useState<StarterTemplateId>("champion");
  const [targetId, setTargetId] = useState(initialTarget.id);
  const [attachedRunId, setAttachedRunId] = useState<string>(resolvedInitialRun);
  const [runtimeImage, setRuntimeImage] = useState(
    resolvedInitialRun ? `inherit:${resolvedInitialRun}` : initialTarget.defaultImage,
  );
  const [attachedModelId, setAttachedModelId] = useState<string>(
    resolvedInitialRun === "run_hc_matmul" ? "" : "qwen2.5-7b",
  );
  const [allowEgress, setAllowEgress] = useState(false);
  const [idleTimeout, setIdleTimeout] = useState<"15" | "30" | "60" | "0">("30");

  const target = getTarget(targetId);
  const inheritedRunImage =
    attachedRunId === "run_goal_cuda"
      ? "ghcr.io/thermite/pytorch:2.5-cuda12.4"
      : attachedRunId === "run_hc_matmul"
        ? "ghcr.io/thermite/scipy:1.14-cpu"
        : null;
  const resolvedImageName =
    runtimeImage.startsWith("inherit:") && inheritedRunImage ? inheritedRunImage : runtimeImage;

  const handleSelectTarget = (nextId: string) => {
    setTargetId(nextId);
    const next = getTarget(nextId);
    if (!runtimeImage.startsWith("inherit:")) {
      setRuntimeImage(next.defaultImage);
    }
    if (!next.supportsOffline) {
      setAllowEgress(false);
    }
  };

  const handleCreate = () => {
    const cleanName = (name.trim() || `${template}-probe.ipynb`).endsWith(".ipynb")
      ? name.trim() || `${template}-probe.ipynb`
      : `${name.trim()}.ipynb`;

    const id = `nb_${Date.now().toString(36)}`;
    const runMeta: NotebookAttachmentRun | undefined =
      attachedRunId === "run_goal_cuda"
        ? {
            runId: "run_goal_cuda",
            campaignName: "cuda-fp8-gemm",
            attemptNum: 14,
            commitSha: "3d9a1f2",
            mountPath: "/workspace/repo",
          }
        : attachedRunId === "run_hc_matmul"
          ? {
              runId: "run_hc_matmul",
              campaignName: "matmul-cpu",
              attemptNum: 22,
              commitSha: "8a2c04e",
              mountPath: "/workspace/repo",
            }
          : undefined;

    const modelMeta: NotebookAttachmentModel | undefined =
      attachedModelId === "qwen2.5-7b"
        ? {
            artifactId: "qwen2.5-7b",
            mountPath: "/models/qwen2.5-7b",
            sizeLabel: "14.2 GiB",
            digestShort: "sha256:9f4c…a812",
          }
        : attachedModelId === "llama-3.1-8b-fp8"
          ? {
              artifactId: "llama-3.1-8b-fp8",
              mountPath: "/models/llama-3.1-8b-fp8",
              sizeLabel: "8.9 GiB",
              digestShort: "sha256:7d1e…c304",
            }
          : undefined;

    const starterCode =
      template === "champion"
        ? `import os, json\n\nprint("Machine:", "${target.machineName}", "Device:", "${target.deviceId}")\nprint("Repo mount:", os.listdir("/workspace/repo")[:6])`
        : template === "mlx"
          ? `import os\n\nprint("Model path:", "${modelMeta?.mountPath ?? "/models"}")\nprint("Ready for latency & perplexity sweep on ${target.machineName}")`
          : `import platform, sys\n\nprint(f"Python {sys.version.split()[0]} on ${target.machineName} (${target.deviceId})")`;

    onLaunch({
      id,
      name: cleanName,
      updatedLabel: "just now",
      targetId: target.id,
      runtimeImage: resolvedImageName.replace(/^ghcr\.io\/thermite\//, ""),
      imageDigest:
        target.wallPlugin === "wall-host" ? "host-venv · verified" : "sha256:4b8e91d0…21c9",
      networkEgress: allowEgress,
      idleTimeoutMin: Number(idleTimeout),
      idleElapsedLabel: "00:00",
      kernelStatus: "idle",
      sessionSubject: `t.machine.${target.machineId}.nb.sess_${id.slice(-4)}.out`,
      vramUsedGiB: target.vramTotalGiB > 0 ? 1.2 : 0,
      gpuUtilPct: target.vramTotalGiB > 0 ? 2 : 0,
      tempC: target.vramTotalGiB > 0 ? 38 : 0,
      ...(runMeta ? { attachedRun: runMeta } : {}),
      ...(modelMeta ? { attachedModel: modelMeta } : {}),
      files: [
        ...(runMeta ? [{ path: "/workspace/repo/thermite.yaml", size: "1.1 KiB", mode: "ro" as const }] : []),
        ...(modelMeta
          ? [{ path: `${modelMeta.mountPath}/config.json`, size: "0.7 KiB", mode: "ro" as const }]
          : []),
      ],
      cells: [
        {
          id: `${id}_c1`,
          kind: "markdown",
          source: `# ${cleanName.replace(/\.ipynb$/, "")}\n\nKernel attached to \`${target.machineName}\` (\`${target.deviceId} · ${target.shareLabel}\`) under \`${target.wallPlugin}\`.`,
          executionCount: null,
          outputs: [],
        },
        {
          id: `${id}_c2`,
          kind: "code",
          executionCount: 1,
          elapsedLabel: "88 ms",
          source: starterCode,
          outputs: [
            {
              kind: "stream",
              text: `Kernel ready on ${target.machineName} (${target.deviceId} · ${target.shareLabel}) · ${target.wallPlugin} · ${allowEgress ? "egress=opt-in" : "network_egress=blocked"}`,
            },
          ],
        },
      ],
    });
  };

  const templates: readonly {
    readonly id: StarterTemplateId;
    readonly title: string;
    readonly desc: string;
  }[] = [
    {
      id: "blank",
      title: "Blank Python 3",
      desc: "Clean ipykernel session with device & wall check.",
    },
    {
      id: "champion",
      title: "Inspect Run Champion",
      desc: "Mounts a campaign frontier read-only at /workspace/repo:ro.",
    },
    {
      id: "mlx",
      title: "Model & Quant Eval",
      desc: "Mounts verified ML weights read-only for throughput probes.",
    },
  ];

  return (
    <div
      data-testid="notebooks-launcher"
      className="mx-auto flex w-full max-w-[780px] flex-col gap-6 px-4 py-6 md:px-6"
    >
      <div className="flex flex-col gap-1 border-b border-border pb-4">
        <h2 className="text-base font-semibold tracking-tight text-foreground">
          Launch a notebook on a target machine
        </h2>
        <p className="text-xs leading-relaxed text-soft">
          Pick an enrolled runner, device slice, and container image. Code executes strictly inside
          the runner&apos;s verified wall over NATS; notebook cells and outputs persist in Control.
        </p>
      </div>

      {/* Starter Template */}
      <div className="flex flex-col gap-2">
        <span className="text-xs font-semibold text-foreground">Starter template</span>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
          {templates.map((tpl) => {
            const picked = template === tpl.id;
            return (
              <button
                key={tpl.id}
                type="button"
                aria-pressed={picked}
                onClick={() => setTemplate(tpl.id)}
                className={`flex cursor-pointer flex-col gap-1 rounded-md border p-3 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                  picked
                    ? "border-edge bg-chosen/60 shadow-[inset_2px_0_0_var(--brand-accent)]"
                    : "border-border bg-background hover:bg-chosen/40"
                }`}
              >
                <span className="text-xs font-semibold text-foreground">{tpl.title}</span>
                <span className="text-[11.5px] leading-snug text-quiet">{tpl.desc}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Notebook Name & Target Machine */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <M.Field
          label="Notebook filename"
          help="Stored in Control PostgreSQL and exportable as standard nbformat v4.5 .ipynb."
          htmlFor="nb-new-name"
        >
          <M.TextInput
            id="nb-new-name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="roofline-check.ipynb"
            className="max-w-none font-mono text-base sm:text-sm"
          />
        </M.Field>

        <M.Field
          label="Target machine & device slice"
          help="Interactive kernels acquire a real device lease on the selected runner."
          htmlFor="nb-new-target"
        >
          <M.Select
            id="nb-new-target"
            data-testid="launcher-target-select"
            value={targetId}
            onChange={(e) => handleSelectTarget(e.target.value)}
            className="max-w-none [&_select]:font-mono [&_select]:text-base sm:[&_select]:text-xs"
          >
            {TARGET_OPTIONS.map((opt) => (
              <P.NativeSelectOption key={opt.id} value={opt.id}>
                {opt.optionLabel}
              </P.NativeSelectOption>
            ))}
          </M.Select>
        </M.Field>
      </div>

      {/* Runtime & Idle Reaper */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <M.Field
          label="Kernel runtime image"
          help="Container image pulled and cached by the target runner (or verified host venv on macOS MLX)."
          htmlFor="nb-new-image"
        >
          <M.Select
            id="nb-new-image"
            value={runtimeImage}
            onChange={(e) => setRuntimeImage(e.target.value)}
            className="max-w-none [&_select]:font-mono [&_select]:text-base sm:[&_select]:text-xs"
          >
            {inheritedRunImage && (
              <P.NativeSelectOption value={`inherit:${attachedRunId}`}>
                Inherit from run ({inheritedRunImage.replace(/^ghcr\.io\/thermite\//, "")})
              </P.NativeSelectOption>
            )}
            {target.images.map((img) => (
              <P.NativeSelectOption key={img} value={img}>
                {img}
              </P.NativeSelectOption>
            ))}
          </M.Select>
        </M.Field>

        <M.Field
          label="Idle auto-shutdown"
          help="Releases the GPU/CPU lease automatically after inactivity while preserving saved notebook cells."
        >
          <M.Segmented
            label="Idle auto-shutdown timeout"
            chosen={idleTimeout}
            onChoose={setIdleTimeout}
            options={[
              { value: "15", label: "15m" },
              { value: "30", label: "30m" },
              { value: "60", label: "60m" },
              { value: "0", label: "Manual" },
            ]}
          />
        </M.Field>
      </div>

      {/* Optional Read-only Attachments */}
      <div className="grid grid-cols-1 gap-4 border-t border-border pt-4 sm:grid-cols-2">
        <M.Field
          label="Attach Run frontier (:ro)"
          help="Read-only Git mirror checkout mounted at /workspace/repo. Never touches campaign worktrees."
          htmlFor="nb-new-run"
        >
          <M.Select
            id="nb-new-run"
            value={attachedRunId}
            onChange={(e) => {
              const nextRun = e.target.value;
              setAttachedRunId(nextRun);
              if (nextRun) setRuntimeImage(`inherit:${nextRun}`);
              else if (runtimeImage.startsWith("inherit:")) setRuntimeImage(target.defaultImage);
            }}
            className="max-w-none [&_select]:font-mono [&_select]:text-base sm:[&_select]:text-xs"
          >
            <P.NativeSelectOption value="">None</P.NativeSelectOption>
            <P.NativeSelectOption value="run_goal_cuda">
              cuda-fp8-gemm #14 (3d9a1f2)
            </P.NativeSelectOption>
            <P.NativeSelectOption value="run_hc_matmul">
              matmul-cpu #22 (8a2c04e)
            </P.NativeSelectOption>
          </M.Select>
        </M.Field>

        <M.Field
          label="Mount ML Model artifact (:ro)"
          help="SHA-256 verified model volume from the runner cache mounted read-only."
          htmlFor="nb-new-model"
        >
          <M.Select
            id="nb-new-model"
            value={attachedModelId}
            onChange={(e) => setAttachedModelId(e.target.value)}
            className="max-w-none [&_select]:font-mono [&_select]:text-base sm:[&_select]:text-xs"
          >
            <P.NativeSelectOption value="">None</P.NativeSelectOption>
            <P.NativeSelectOption value="qwen2.5-7b">
              /models/qwen2.5-7b:ro (14.2 GiB)
            </P.NativeSelectOption>
            <P.NativeSelectOption value="llama-3.1-8b-fp8">
              /models/llama-3.1-8b-fp8:ro (8.9 GiB)
            </P.NativeSelectOption>
          </M.Select>
        </M.Field>
      </div>

      {/* Isolation & Network Posture */}
      <div className="flex flex-col gap-2.5 rounded-md border border-border bg-sidebar/50 p-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2 text-xs">
            <ShieldCheckIcon className="size-4 shrink-0 text-good" aria-hidden="true" />
            <span className="font-semibold text-foreground">
              {target.wallPlugin} (boundary: {target.wallBoundary})
            </span>
            <span className="font-mono text-[11px] text-quiet">
              · {target.supportsOffline ? (allowEgress ? "opt-in egress" : "--network=none") : "host process group"}
            </span>
          </div>
          {target.supportsOffline && (
            <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-soft">
              <P.Switch
                size="sm"
                checked={allowEgress}
                onCheckedChange={setAllowEgress}
                aria-label="Allow outbound network egress"
              />
              <span>Allow outbound egress</span>
            </label>
          )}
        </div>
        {allowEgress && target.supportsOffline && (
          <M.Callout tone="needs" className="py-2">
            Outbound network egress is opt-in per kernel session and logged in{" "}
            <M.Mono>thermite_audit</M.Mono>. Keep OFF for reproducible offline experiments.
          </M.Callout>
        )}
        {!target.supportsOffline && (
          <p className="text-xs text-quiet">
            <M.Mono>mac-studio-1</M.Mono> runs native macOS Metal/MLX under{" "}
            <M.Mono>wall-host</M.Mono> (app boundary with scrubbed env &amp; -pgid kill).
          </p>
        )}
      </div>

      {/* Actions — Single Primary CTA */}
      <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border pt-4">
        {hasExisting && (
          <M.Act look="plain" onClick={onCancel}>
            Cancel
          </M.Act>
        )}
        <M.Act
          look="main"
          icon={PlayIcon}
          data-testid="launcher-create-btn"
          onClick={handleCreate}
        >
          Launch notebook
        </M.Act>
      </div>
    </div>
  );
}

// =============================================================================
// Main Notebooks Workbench (`#/plugins/notebooks`)
// =============================================================================

function NotebooksWorkbench({
  navigate,
  query,
  grant,
}: PluginTabContext) {
  const store = useNotebooksStore();
  const [selectedCellId, setSelectedCellId] = useState<string>("c_roofline");
  const [editingCellId, setEditingCellId] = useState<string | null>(null);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [inspectorTab, setInspectorTab] = useState<"kernel" | "attachments" | "files" | "api">("kernel");
  const [mobileRailOpen, setMobileRailOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [notebookTrusted, setNotebookTrusted] = useState<Record<string, boolean>>({});
  const [vscodeOpen, setVscodeOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [importText, setImportText] = useState("");
  const [importErr, setImportErr] = useState("");
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [copiedKey, setCopiedKey] = useState("");
  const runTimerRef = useRef<number | null>(null);

  const go = (hash: string) => {
    if (navigate) navigate(hash);
    else window.location.hash = hash;
  };

  // Respect PolicyGrant passed via ui.patch PluginTabContext (`notebooks:write` / `notebooks:execute`)
  const grantReadOnly = useMemo(() => {
    if (!grant) return false;
    const caps = grant.capabilities ?? [];
    if (caps.includes("*") || caps.includes("notebooks:*")) return false;
    return !caps.includes("notebooks:execute") && !caps.includes("notebooks:write");
  }, [grant]);

  const isReadOnly = store.readOnly || grantReadOnly;

  // Deep-link query handling (`#/plugins/notebooks?run=run_goal_cuda&machine=gpu-box-1&new=1`)
  useEffect(() => {
    if (!query) return;
    const sp = new URLSearchParams(query);
    const machineParam = sp.get("machine")?.trim();
    const runParam = sp.get("run")?.trim();
    const isNewParam = sp.get("new") === "1";
    if ((isNewParam || runParam) && !isReadOnly) {
      setStore((prev) => ({
        ...prev,
        launcherOpen: true,
        ...(machineParam ? { prefillMachineId: machineParam } : {}),
        ...(runParam ? { prefillRunId: runParam } : {}),
      }));
    }
  }, [query, isReadOnly]);

  useEffect(
    () => () => {
      if (runTimerRef.current !== null) window.clearTimeout(runTimerRef.current);
    },
    [],
  );

  const activeNotebook = useMemo(
    () =>
      store.notebooks.find((n) => n.id === store.activeNotebookId) ?? store.notebooks[0] ?? null,
    [store.notebooks, store.activeNotebookId],
  );

  useEffect(() => {
    if (!activeNotebook) return;
    if (!activeNotebook.cells.some((c) => c.id === selectedCellId)) {
      const firstCode =
        activeNotebook.cells.find((c) => c.kind === "code") ?? activeNotebook.cells[0];
      if (firstCode) setSelectedCellId(firstCode.id);
    }
  }, [activeNotebook, selectedCellId]);

  const updateActive = (fn: (nb: NotebookRecord) => NotebookRecord, notice?: string) => {
    if (!activeNotebook) return;
    setStore((prev) => ({
      ...prev,
      notebooks: prev.notebooks.map((n) => (n.id === activeNotebook.id ? fn(n) : n)),
      ...(notice !== undefined ? { notice } : {}),
    }));
  };

  const handleCopy = (key: string, text: string) => {
    void M.copyText(text).then((ok) => {
      if (!ok) return;
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((k) => (k === key ? "" : k)), 1800);
    });
  };

  const runCellById = (cellId: string) => {
    if (!activeNotebook || isReadOnly) return;
    if (
      activeNotebook.kernelStatus === "starting" ||
      activeNotebook.kernelStatus === "disconnected" ||
      activeNotebook.kernelStatus === "stopped"
    ) {
      return;
    }
    const cell = activeNotebook.cells.find((c) => c.id === cellId);
    if (!cell || cell.kind !== "code") return;

    const maxCount = activeNotebook.cells.reduce(
      (max, c) => (c.executionCount && c.executionCount > max ? c.executionCount : max),
      0,
    );
    const nextCount = maxCount + 1;

    setSelectedCellId(cellId);
    setEditingCellId(null);
    updateActive(
      (nb) => ({
        ...nb,
        kernelStatus: "busy",
        gpuUtilPct: Math.max(nb.gpuUtilPct, 88),
        cells: nb.cells.map((c) =>
          c.id === cellId ? { ...c, running: true, elapsedLabel: "running…" } : c,
        ),
      }),
      "",
    );

    if (runTimerRef.current !== null) window.clearTimeout(runTimerRef.current);
    runTimerRef.current = window.setTimeout(() => {
      updateActive((nb) => ({
        ...nb,
        kernelStatus: "idle",
        idleElapsedLabel: "00:00",
        gpuUtilPct: nb.vramUsedGiB > 0 ? 12 : 0,
        updatedLabel: "just now",
        cells: nb.cells.map((c) => {
          if (c.id !== cellId) return c;
          const nextOutputs: readonly CellOutput[] =
            c.outputs.length > 0
              ? c.outputs
              : [
                  {
                    kind: "stream",
                    text: `[${nextCount}] Executed on ${getTarget(nb.targetId).machineName} (${getTarget(nb.targetId).deviceId}) — ok`,
                  },
                ];
          return {
            ...c,
            running: false,
            executionCount: nextCount,
            elapsedLabel: "164 ms",
            outputs: nextOutputs,
          };
        }),
      }));
    }, 320);
  };

  const handleInterrupt = () => {
    if (!activeNotebook || isReadOnly) return;
    if (runTimerRef.current !== null) {
      window.clearTimeout(runTimerRef.current);
      runTimerRef.current = null;
    }
    updateActive(
      (nb) => ({
        ...nb,
        kernelStatus: "idle",
        gpuUtilPct: nb.vramUsedGiB > 0 ? 9 : 0,
        idleElapsedLabel: "00:00",
        cells: nb.cells.map((c) =>
          c.running
            ? {
                ...c,
                running: false,
                elapsedLabel: "interrupted",
                outputs: [
                  ...c.outputs,
                  { kind: "stream", text: "KeyboardInterrupt: execution interrupted via NATS control channel." },
                ],
              }
            : c,
        ),
      }),
      "Kernel interrupted (SIGINT delivered over NATS control channel).",
    );
  };

  const handleStartOrReconnect = () => {
    if (!activeNotebook || isReadOnly) return;
    const t = getTarget(activeNotebook.targetId);
    updateActive(
      (nb) => ({
        ...nb,
        kernelStatus: "idle",
        idleElapsedLabel: "00:00",
        vramUsedGiB: t.vramTotalGiB > 0 ? 2.1 : 0,
        gpuUtilPct: t.vramTotalGiB > 0 ? 4 : 0,
        tempC: t.vramTotalGiB > 0 ? 41 : 0,
        errorKind: undefined,
        errorMessage: undefined,
      }),
      `Kernel ready on ${t.machineName} (${t.deviceId}).`,
    );
  };

  const handleRestartKernel = () => {
    if (!activeNotebook || isReadOnly) return;
    updateActive(
      (nb) => ({
        ...nb,
        kernelStatus: "idle",
        idleElapsedLabel: "00:00",
        cells: nb.cells.map((c) =>
          c.kind === "code" ? { ...c, running: false, executionCount: null } : c,
        ),
      }),
      "Kernel restarted — Python memory cleared; saved cell outputs retained.",
    );
  };

  const handleShutdownKernel = () => {
    if (!activeNotebook || isReadOnly) return;
    updateActive(
      (nb) => ({
        ...nb,
        kernelStatus: "stopped",
        idleElapsedLabel: "stopped",
        vramUsedGiB: 0,
        gpuUtilPct: 0,
        tempC: 0,
        cells: nb.cells.map((c) => ({ ...c, running: false })),
      }),
      "Kernel shut down and device lease released.",
    );
  };

  const handleClearOutputs = () => {
    if (!activeNotebook || isReadOnly) return;
    updateActive(
      (nb) => ({
        ...nb,
        cells: nb.cells.map((c) =>
          c.kind === "code" ? { ...c, executionCount: null, elapsedLabel: undefined, outputs: [] } : c,
        ),
      }),
      "Cleared all cell outputs.",
    );
  };

  const handleAddCell = (kind: CellKind) => {
    if (!activeNotebook || isReadOnly) return;
    const newId = `c_${Date.now().toString(36)}`;
    const cell: NotebookCell = {
      id: newId,
      kind,
      source:
        kind === "code"
          ? `# New cell on ${getTarget(activeNotebook.targetId).machineName}\nprint("ready")`
          : "## Analysis note\n\nRecord observations from this run.",
      executionCount: null,
      outputs: [],
    };
    updateActive((nb) => ({
      ...nb,
      cells: [...nb.cells, cell],
    }));
    setSelectedCellId(newId);
    setEditingCellId(newId);
  };

  const handleMoveCell = (cellId: string, dir: -1 | 1) => {
    if (!activeNotebook || isReadOnly) return;
    updateActive((nb) => {
      const idx = nb.cells.findIndex((c) => c.id === cellId);
      const nextIdx = idx + dir;
      if (idx < 0 || nextIdx < 0 || nextIdx >= nb.cells.length) return nb;
      const copy = [...nb.cells];
      const [item] = copy.splice(idx, 1);
      if (item) copy.splice(nextIdx, 0, item);
      return { ...nb, cells: copy };
    });
  };

  const handleDeleteCell = (cellId: string) => {
    if (!activeNotebook || isReadOnly) return;
    updateActive((nb) => ({
      ...nb,
      cells: nb.cells.filter((c) => c.id !== cellId),
    }));
  };

  const handleCellSourceChange = (cellId: string, nextSource: string) => {
    if (!activeNotebook || isReadOnly) return;
    updateActive((nb) => ({
      ...nb,
      cells: nb.cells.map((c) => (c.id === cellId ? { ...c, source: nextSource } : c)),
    }));
  };

  const handleSwitchTarget = (nextTargetId: string) => {
    if (!activeNotebook || isReadOnly) return;
    const nextTarget = getTarget(nextTargetId);
    updateActive(
      (nb) => ({
        ...nb,
        targetId: nextTarget.id,
        runtimeImage: nextTarget.defaultImage.replace(/^ghcr\.io\/thermite\//, ""),
        kernelStatus: "idle",
        idleElapsedLabel: "00:00",
        vramUsedGiB: nextTarget.vramTotalGiB > 0 ? 1.8 : 0,
        gpuUtilPct: nextTarget.vramTotalGiB > 0 ? 4 : 0,
        tempC: nextTarget.vramTotalGiB > 0 ? 40 : 0,
        errorKind: undefined,
        errorMessage: undefined,
      }),
      `Kernel re-targeted to ${nextTarget.machineName} (${nextTarget.deviceId} · ${nextTarget.shareLabel}).`,
    );
  };

  const handleImportSubmit = () => {
    try {
      const parsed = JSON.parse(importText) as {
        cells?: Array<{ cell_type?: string; source?: string | string[] }>;
      };
      if (!parsed || !Array.isArray(parsed.cells) || parsed.cells.length === 0) {
        setImportErr("Provide valid nbformat v4 JSON with a non-empty cells array.");
        return;
      }
      const id = `nb_imp_${Date.now().toString(36)}`;
      const importedCells: NotebookCell[] = parsed.cells.slice(0, 20).map((c, idx) => ({
        id: `${id}_c${idx}`,
        kind: c.cell_type === "markdown" ? "markdown" : "code",
        source: Array.isArray(c.source) ? c.source.join("") : String(c.source ?? ""),
        executionCount: null,
        outputs: [],
      }));
      const created: NotebookRecord = {
        id,
        name: "imported-notebook.ipynb",
        updatedLabel: "just now",
        targetId: "gpu-box-1:cuda:0:1.0",
        runtimeImage: "pytorch:2.5-cuda12.4",
        imageDigest: "sha256:4b8e91d0…21c9",
        networkEgress: false,
        idleTimeoutMin: 30,
        idleElapsedLabel: "stopped",
        kernelStatus: "stopped",
        sessionSubject: "— (stopped)",
        vramUsedGiB: 0,
        gpuUtilPct: 0,
        tempC: 0,
        files: [],
        cells: importedCells,
      };
      setStore((prev) => ({
        ...prev,
        notebooks: [created, ...prev.notebooks],
        activeNotebookId: created.id,
        launcherOpen: false,
        notice: `Imported ${importedCells.length} cells into ${created.name} (kernel stopped — click Start kernel to run).`,
      }));
      setImportOpen(false);
      setImportText("");
      setImportErr("");
    } catch {
      setImportErr("Invalid JSON syntax. Paste a standard .ipynb JSON payload.");
    }
  };

  const target = activeNotebook ? getTarget(activeNotebook.targetId) : TARGET_OPTIONS[0]!;
  const statusMeta = activeNotebook
    ? kernelStatusMeta(activeNotebook.kernelStatus)
    : { tone: "none" as M.Tone, label: "New" };

  // Menu lines capped strictly at <= 7 (M.Menu slices at 7; destructive Delete last).
  const overflowLines: M.MenuLine[] = activeNotebook
    ? [
        ...(!isReadOnly
          ? [
              {
                label: "Restart kernel",
                icon: RotateCwIcon,
                onChoose: handleRestartKernel,
              },
              {
                label: "Shutdown kernel",
                icon: PowerIcon,
                onChoose: handleShutdownKernel,
              },
              {
                label: "Clear outputs",
                icon: TerminalIcon,
                onChoose: handleClearOutputs,
              },
            ]
          : []),
        {
          label: "Export .ipynb",
          icon: DownloadIcon,
          onChoose: () => setExportOpen(true),
        },
        ...(!isReadOnly
          ? [
              {
                label: "Import .ipynb",
                icon: UploadIcon,
                onChoose: () => {
                  setImportErr("");
                  setImportOpen(true);
                },
              },
              {
                label: "Save to Knowledge",
                icon: BookOpenIcon,
                onChoose: () =>
                  setStore((prev) => ({
                    ...prev,
                    notice: `Saved snapshot to kb://shared/notebooks/${activeNotebook.name.replace(/\.ipynb$/, ".md")}`,
                  })),
              },
              {
                label: "Delete notebook",
                icon: Trash2Icon,
                red: true,
                onChoose: () => setConfirmDeleteOpen(true),
              },
            ]
          : []),
      ]
    : [];

  // Right BesidePanel: Kernel | Attachments | Files
  const inspectorPanel = activeNotebook ? (
    <M.BesidePanel
      open={inspectorOpen && !store.launcherOpen}
      label="Kernel and workspace inspector"
      description="Inspect target machine kernel proof, attachments, and workspace files"
      storageKey="notebooks-inspector"
      defaultWidth="360px"
      minWidth={300}
      maxWidth={480}
      onClose={() => setInspectorOpen(false)}
    >
      <div className="flex h-[52px] flex-none items-center justify-between gap-2 border-b border-border px-4">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate text-sm font-semibold text-foreground">
            Kernel &amp; workspace
          </span>
          <M.Status tone={statusMeta.tone} className="text-xs">
            {statusMeta.label}
          </M.Status>
        </div>
        <P.Button
          type="button"
          size="icon-xs"
          variant="ghost"
          aria-label="Close kernel inspector"
          onClick={() => setInspectorOpen(false)}
        >
          <XIcon className="size-3.5" aria-hidden="true" />
        </P.Button>
      </div>

      <div className="border-b border-border px-4">
        <M.Tabs
          bare
          label="Kernel inspector sections"
          chosen={inspectorTab}
          onChoose={(id) => setInspectorTab(id as "kernel" | "attachments" | "files" | "api")}
          tabs={[
            { id: "kernel", label: "Kernel" },
            {
              id: "attachments",
              label: "Attachments",
              count:
                (activeNotebook.attachedRun ? 1 : 0) + (activeNotebook.attachedModel ? 1 : 0),
            },
            { id: "files", label: "Files", count: activeNotebook.files.length },
            { id: "api", label: "VS Code" },
          ]}
        />
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-4 text-xs">
        {inspectorTab === "kernel" && (
          <div className="flex flex-col gap-5 [&>dl]:grid-cols-[minmax(0,6.25rem)_minmax(0,1fr)] [&>dl]:sm:grid-cols-[minmax(0,6.75rem)_minmax(0,1fr)]">
            <M.Facts
              facts={[
                {
                  label: "Machine",
                  value: (
                    <M.TextLink
                      href={`#/compute/${encodeURIComponent(target.machineId)}`}
                      onClick={(e) => {
                        e.preventDefault();
                        go(`#/compute/${encodeURIComponent(target.machineId)}`);
                      }}
                      className="font-mono text-xs"
                    >
                      {target.machineName}
                    </M.TextLink>
                  ),
                },
                {
                  label: "Device lease",
                  value: (
                    <div className="flex flex-col gap-0.5 font-mono text-[11px]">
                      <span className="text-foreground">
                        {target.deviceId} · {target.shareLabel}
                      </span>
                      <span className="text-quiet">{target.deviceLabel}</span>
                    </div>
                  ),
                },
                {
                  label: "Wall proof",
                  value: (
                    <div className="flex min-w-0 flex-col gap-0.5">
                      <M.Status
                        tone={target.wallPlugin === "wall-container" ? "good" : "needs"}
                        className="font-mono text-xs"
                      >
                        {target.wallPlugin}
                      </M.Status>
                      <span className="font-mono text-[11px] text-quiet">
                        boundary={target.wallBoundary} · selfTest verified
                      </span>
                    </div>
                  ),
                },
                {
                  label: "Network",
                  value: (
                    <span className="font-mono text-[11px] text-foreground">
                      {activeNotebook.networkEgress
                        ? "Opt-in egress (audited)"
                        : "Offline (--network=none)"}
                    </span>
                  ),
                },
                {
                  label: "Runtime",
                  value: (
                    <div className="flex flex-col gap-0.5 font-mono text-[11px]">
                      <span className="break-all text-foreground">{activeNotebook.runtimeImage}</span>
                      <span className="break-all text-quiet">{activeNotebook.imageDigest}</span>
                    </div>
                  ),
                },
                {
                  label: "NATS session",
                  value: (
                    <span className="break-all font-mono text-[11px] text-foreground">
                      {activeNotebook.sessionSubject}
                    </span>
                  ),
                },
                {
                  label: "Client & WS",
                  value: (
                    <div className="flex flex-col gap-0.5 font-mono text-[11px]">
                      <span className="text-foreground">
                        {activeNotebook.clientKind ?? "Notebook 7"}
                      </span>
                      <span className="break-all text-quiet">
                        v1.kernel.websocket.jupyter.org
                      </span>
                    </div>
                  ),
                },
                {
                  label: "Idle reaper",
                  value: (
                    <span className="font-mono text-[11px] text-foreground tabular-nums">
                      {activeNotebook.idleElapsedLabel} /{" "}
                      {activeNotebook.idleTimeoutMin > 0 ? `${activeNotebook.idleTimeoutMin}m` : "manual"}
                    </span>
                  ),
                },
              ]}
            />

            {target.vramTotalGiB > 0 && (
              <div className="flex flex-col gap-2.5 border-t border-border pt-4">
                <span className="font-semibold text-foreground">Live device telemetry</span>
                <div className="flex items-center justify-between gap-3">
                  <span className="text-quiet">VRAM</span>
                  <M.UtilBar
                    pct={Math.round((activeNotebook.vramUsedGiB / target.vramTotalGiB) * 100)}
                    label={`${activeNotebook.vramUsedGiB.toFixed(1)}/${target.vramTotalGiB} GiB`}
                    tone={activeNotebook.vramUsedGiB / target.vramTotalGiB > 0.85 ? "needs" : "working"}
                    widthClass="w-24"
                  />
                </div>
                <div className="flex items-center justify-between gap-3">
                  <span className="text-quiet">GPU compute</span>
                  <M.UtilBar
                    pct={activeNotebook.gpuUtilPct}
                    tone={activeNotebook.kernelStatus === "busy" ? "working" : "good"}
                    widthClass="w-24"
                  />
                </div>
                {activeNotebook.tempC > 0 && (
                  <div className="flex items-center justify-between gap-3">
                    <span className="text-quiet">Temperature</span>
                    <span className="font-mono text-soft tabular-nums">{activeNotebook.tempC}°C</span>
                  </div>
                )}
              </div>
            )}

            {!isReadOnly && (
              <div className="flex flex-col gap-2 border-t border-border pt-4">
                <span className="font-semibold text-foreground">Kernel lifecycle</span>
                <div className="flex flex-wrap gap-1.5">
                  {activeNotebook.kernelStatus === "busy" && (
                    <M.Act look="red" icon={SquareIcon} onClick={handleInterrupt} className="h-7.5 px-2.5 text-xs">
                      Interrupt
                    </M.Act>
                  )}
                  <M.Act look="plain" icon={RotateCwIcon} onClick={handleRestartKernel} className="h-7.5 px-2.5 text-xs">
                    Restart
                  </M.Act>
                  <M.Act look="plain" icon={PowerIcon} onClick={handleShutdownKernel} className="h-7.5 px-2.5 text-xs">
                    Shutdown
                  </M.Act>
                  <M.Act
                    look="plain"
                    icon={RefreshCwIcon}
                    onClick={() =>
                      setStore((prev) => ({
                        ...prev,
                        notice: "Reset /workspace/scratch volume cleanly (read-only mounts preserved).",
                      }))
                    }
                    className="h-7.5 px-2.5 text-xs"
                  >
                    Reset workspace
                  </M.Act>
                </div>
              </div>
            )}
          </div>
        )}

        {inspectorTab === "attachments" && (
          <div className="flex flex-col gap-4">
            <div className="flex flex-col gap-2">
              <span className="font-semibold text-foreground">Run frontier checkout</span>
              {activeNotebook.attachedRun ? (
                <div className="flex flex-col gap-1.5 rounded-md border border-border bg-sidebar/50 p-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono font-semibold text-foreground">
                      {activeNotebook.attachedRun.campaignName} #{activeNotebook.attachedRun.attemptNum}
                    </span>
                    <P.Badge variant="outline" className="font-mono text-[10px] text-quiet">
                      :ro
                    </P.Badge>
                  </div>
                  <div className="font-mono text-[11px] text-soft">
                    Commit {activeNotebook.attachedRun.commitSha} → {activeNotebook.attachedRun.mountPath}
                  </div>
                  <div className="pt-1">
                    <M.TextLink
                      href={`#/runs/${encodeURIComponent(activeNotebook.attachedRun.runId)}`}
                      onClick={(e) => {
                        e.preventDefault();
                        go(`#/runs/${encodeURIComponent(activeNotebook.attachedRun!.runId)}`);
                      }}
                      className="inline-flex items-center gap-1 text-xs"
                    >
                      Open Run workspace
                      <ExternalLinkIcon className="size-3" aria-hidden="true" />
                    </M.TextLink>
                  </div>
                </div>
              ) : (
                <p className="text-quiet">No run repository attached to this notebook.</p>
              )}
            </div>

            <div className="flex flex-col gap-2 border-t border-border pt-4">
              <span className="font-semibold text-foreground">ML model artifacts</span>
              {activeNotebook.attachedModel ? (
                <div className="flex flex-col gap-1 rounded-md border border-border bg-sidebar/50 p-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono font-semibold text-foreground">
                      {activeNotebook.attachedModel.mountPath}
                    </span>
                    <P.Badge variant="outline" className="font-mono text-[10px] text-quiet">
                      :ro
                    </P.Badge>
                  </div>
                  <span className="font-mono text-[11px] text-quiet">
                    {activeNotebook.attachedModel.sizeLabel} · {activeNotebook.attachedModel.digestShort} · verified
                  </span>
                </div>
              ) : (
                <p className="text-quiet">No model artifacts mounted.</p>
              )}
            </div>

            {!isReadOnly && (
              <div className="flex flex-col gap-2 border-t border-border pt-4">
                <span className="font-semibold text-foreground">Knowledge Base export</span>
                <p className="text-quiet">
                  Archive rendered Markdown + summary metrics into your shared Knowledge collection.
                </p>
                <M.Act
                  look="plain"
                  icon={BookOpenIcon}
                  onClick={() =>
                    setStore((prev) => ({
                      ...prev,
                      notice: `Saved snapshot to kb://shared/notebooks/${activeNotebook.name.replace(/\.ipynb$/, ".md")}`,
                    }))
                  }
                  className="h-7.5 w-fit px-2.5 text-xs"
                >
                  Save to Knowledge
                </M.Act>
              </div>
            )}
          </div>
        )}

        {inspectorTab === "files" && (
          <div className="flex flex-col gap-2.5">
            <p className="text-quiet">
              Read-only index of mounted paths inside <M.Mono>/workspace</M.Mono> on{" "}
              <M.Mono>{target.machineName}</M.Mono>.
            </p>
            {activeNotebook.files.length === 0 ? (
              <M.Nothing>No files created in /workspace yet.</M.Nothing>
            ) : (
              <M.HairlineList>
                {activeNotebook.files.map((f) => (
                  <div
                    key={f.path}
                    className="flex items-center justify-between gap-2 px-2.5 py-2 font-mono text-[11px]"
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-1.5">
                      <FileTextIcon className="size-3.5 shrink-0 text-quiet" aria-hidden="true" />
                      <span className="min-w-0 truncate text-foreground" title={f.path}>
                        {f.path}
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-2 text-quiet">
                      <span className="tabular-nums">{f.size}</span>
                      <span>:{f.mode}</span>
                      <P.Button
                        type="button"
                        size="icon-xs"
                        variant="ghost"
                        aria-label={`Copy ${f.path}`}
                        onClick={() => handleCopy(f.path, f.path)}
                      >
                        {copiedKey === f.path ? (
                          <CheckIcon className="size-3 text-good" aria-hidden="true" />
                        ) : (
                          <CopyIcon className="size-3" aria-hidden="true" />
                        )}
                      </P.Button>
                    </div>
                  </div>
                ))}
              </M.HairlineList>
            )}
          </div>
        )}

        {inspectorTab === "api" && (
          <div className="flex flex-col gap-4" data-testid="notebook-inspector-api-tab">
            <p className="text-quiet">
              Control exposes a standard <strong>Jupyter Server REST &amp; WebSocket API</strong>{" "}
              authenticated by <M.Mono>PolicyGrant</M.Mono>. Connect VS Code&apos;s Jupyter
              extension directly to run cells on <M.Mono>{target.machineName}</M.Mono>.
            </p>
            <div className="flex flex-col gap-2 rounded-md border border-border bg-sidebar/50 p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-foreground">Jupyter Server URL</span>
                <P.Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  aria-label="Copy Jupyter Server URL"
                  onClick={() =>
                    handleCopy(
                      "jupyter-url",
                      "https://control.example.test/v1/plugins/notebooks/jupyter-api",
                    )
                  }
                >
                  {copiedKey === "jupyter-url" ? (
                    <CheckIcon className="size-3 text-good" aria-hidden="true" />
                  ) : (
                    <CopyIcon className="size-3" aria-hidden="true" />
                  )}
                </P.Button>
              </div>
              <code className="break-all font-mono text-[11px] text-soft">
                https://control.example.test/v1/plugins/notebooks/jupyter-api
              </code>
            </div>

            <div className="flex flex-col gap-2 rounded-md border border-border bg-sidebar/50 p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-foreground">Synthesized kernelspec</span>
                <P.Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  aria-label="Copy kernelspec ID"
                  onClick={() => handleCopy("kernelspec", target.kernelspecId)}
                >
                  {copiedKey === "kernelspec" ? (
                    <CheckIcon className="size-3 text-good" aria-hidden="true" />
                  ) : (
                    <CopyIcon className="size-3" aria-hidden="true" />
                  )}
                </P.Button>
              </div>
              <code className="break-all font-mono text-[11px] text-foreground">
                {target.kernelspecId}
              </code>
              <span className="text-[11px] text-quiet">
                Listed automatically under <M.Mono>GET /api/kernelspecs</M.Mono>
              </span>
            </div>

            <M.Facts
              facts={[
                { label: "Contents", value: <M.Mono>/api/contents/*</M.Mono> },
                { label: "Kernels", value: <M.Mono>/api/kernels</M.Mono> },
                { label: "Channels WS", value: <M.Mono>v1.kernel.websocket.jupyter.org</M.Mono> },
                { label: "Auth", value: <M.Mono>Authorization: token &lt;PolicyGrant&gt;</M.Mono> },
              ]}
            />

            <M.Act
              look="plain"
              icon={PlugIcon}
              onClick={() => setVscodeOpen(true)}
              className="h-7.5 w-fit px-2.5 text-xs"
            >
              VS Code connection steps
            </M.Act>
          </div>
        )}
      </div>
    </M.BesidePanel>
  ) : undefined;

  const canExecute =
    !isReadOnly &&
    Boolean(activeNotebook) &&
    activeNotebook?.kernelStatus === "idle";

  return (
    <M.Workbench>
      {/* Topbar: Max 1 primary CTA (look="main") */}
      <M.WorkbenchBar
        crumbs={[{ label: "Notebooks", onClick: (e) => { e.preventDefault(); setMobileRailOpen(true); } }]}
        title={
          store.launcherOpen || !activeNotebook ? (
            "New notebook"
          ) : (
            <span className="font-mono">{activeNotebook.name}</span>
          )
        }
        meta={
          !store.launcherOpen && activeNotebook ? (
            <span className="hidden truncate sm:inline">{target.shortTarget}</span>
          ) : undefined
        }
        state={
          !store.launcherOpen && activeNotebook ? (
            <span data-testid="notebook-kernel-status" className="inline-flex">
              <M.Status tone={isReadOnly ? "none" : statusMeta.tone}>
                {isReadOnly ? "Read-only" : statusMeta.label}
              </M.Status>
            </span>
          ) : undefined
        }
        actions={
          <div className="flex max-w-full flex-wrap items-center gap-1.5">
            <P.Button
              type="button"
              size="xs"
              variant="outline"
              data-testid="notebooks-mobile-rail-trigger"
              onClick={() => setMobileRailOpen(true)}
              className="h-7.5 gap-1.5 px-2 text-xs lg:hidden"
            >
              <PanelLeftIcon className="size-3.5" aria-hidden="true" />
              <span>Notebooks</span>
            </P.Button>

            {!store.launcherOpen && activeNotebook && (
              <>
                {!isReadOnly && activeNotebook.kernelStatus === "busy" && (
                  <M.Act
                    look="red"
                    icon={SquareIcon}
                    data-testid="notebook-interrupt-btn"
                    onClick={handleInterrupt}
                    className="h-7.5 px-2.5 text-xs"
                  >
                    Interrupt
                  </M.Act>
                )}

                {!isReadOnly &&
                  (activeNotebook.kernelStatus === "stopped" ||
                    activeNotebook.kernelStatus === "disconnected") && (
                    <M.Act
                      look="main"
                      icon={PlayIcon}
                      data-testid="notebook-start-kernel-btn"
                      onClick={handleStartOrReconnect}
                      className="h-7.5 px-2.5 text-xs"
                    >
                      {activeNotebook.kernelStatus === "disconnected"
                        ? "Reconnect"
                        : "Start kernel"}
                    </M.Act>
                  )}

                {!isReadOnly && activeNotebook.kernelStatus === "idle" && (
                  <>
                    <M.Act
                      look="plain"
                      onClick={() => {
                        const firstCode = activeNotebook.cells.find((c) => c.kind === "code");
                        if (firstCode) runCellById(firstCode.id);
                      }}
                      className="hidden h-7.5 px-2.5 text-xs sm:inline-flex"
                    >
                      Run all
                    </M.Act>
                    <M.Act
                      look="main"
                      icon={PlayIcon}
                      data-testid="notebook-run-cell-btn"
                      onClick={() => runCellById(selectedCellId)}
                      className="h-7.5 px-2.5 text-xs"
                    >
                      Run cell
                    </M.Act>
                  </>
                )}

                {isReadOnly && (
                  <M.Act
                    look="plain"
                    icon={DownloadIcon}
                    onClick={() => setExportOpen(true)}
                    className="h-7.5 px-2.5 text-xs"
                  >
                    Export .ipynb
                  </M.Act>
                )}

                <M.Act
                  look="plain"
                  icon={PlugIcon}
                  data-testid="notebook-vscode-btn"
                  onClick={() => setVscodeOpen(true)}
                  className="hidden h-7.5 px-2.5 text-xs md:inline-flex"
                >
                  Connect VS Code
                </M.Act>

                <M.Act
                  look="plain"
                  icon={SlidersHorizontalIcon}
                  data-testid="notebook-kernel-inspector-btn"
                  onClick={() => setInspectorOpen((o) => !o)}
                  className={`h-7.5 px-2.5 text-xs ${inspectorOpen ? "bg-chosen" : ""}`}
                >
                  Kernel
                </M.Act>

                {overflowLines.length > 0 && (
                  <M.Menu lines={overflowLines}>
                    <P.Button
                      type="button"
                      size="icon-xs"
                      variant="outline"
                      data-testid="notebook-overflow-menu"
                      aria-label="Notebook actions"
                      className="size-7.5 text-soft hover:text-foreground"
                    >
                      <MoreHorizontalIcon className="size-3.5" aria-hidden="true" />
                    </P.Button>
                  </M.Menu>
                )}
              </>
            )}
          </div>
        }
      />

      {/* Target Machine, Runtime, Attachments & Cell Adder Subbar */}
      {!store.launcherOpen && activeNotebook && (
        <div
          data-testid="notebook-kernel-subbar"
          className="flex min-h-[42px] flex-none flex-wrap items-center justify-between gap-x-2.5 gap-y-1.5 border-b border-border bg-surface-header/40 px-4 py-1.5 text-xs md:px-5"
        >
          <div className="flex min-w-0 basis-full flex-wrap items-center gap-x-2 gap-y-1.5 sm:basis-auto sm:flex-1">
            <M.Select
              aria-label="Target machine and device"
              data-testid="notebook-target-select"
              disabled={isReadOnly}
              value={activeNotebook.targetId}
              onChange={(e) => handleSwitchTarget(e.target.value)}
              className="w-full min-w-0 sm:w-[262px] [&_select]:h-8 [&_select]:font-mono [&_select]:text-base sm:[&_select]:h-7 sm:[&_select]:text-xs"
            >
              {TARGET_OPTIONS.map((opt) => (
                <P.NativeSelectOption key={opt.id} value={opt.id}>
                  {opt.optionLabel}
                </P.NativeSelectOption>
              ))}
            </M.Select>

            <button
              type="button"
              onClick={() => {
                setInspectorTab("kernel");
                setInspectorOpen(true);
              }}
              title={`${activeNotebook.runtimeImage} · ${target.wallPlugin} · ${activeNotebook.networkEgress ? "Egress opt-in" : "Offline --network=none"}`}
              className="hidden min-w-0 max-w-full cursor-pointer items-center gap-1.5 rounded-sm border border-border bg-background px-2 py-1 font-mono text-[11px] text-soft transition-colors hover:bg-chosen hover:text-foreground md:inline-flex"
            >
              <CpuIcon className="size-3 shrink-0 text-quiet" aria-hidden="true" />
              <span className="truncate">
                {activeNotebook.runtimeImage.split("-")[0]} · {target.wallPlugin} ·{" "}
                {activeNotebook.networkEgress ? "Egress" : "Offline"}
              </span>
            </button>

            {activeNotebook.attachedRun && (
              <button
                type="button"
                onClick={() => {
                  setInspectorTab("attachments");
                  setInspectorOpen(true);
                }}
                title={`Mounted read-only: ${activeNotebook.attachedRun.mountPath} (${activeNotebook.attachedRun.campaignName} #${activeNotebook.attachedRun.attemptNum})`}
                className="hidden max-w-full cursor-pointer items-center gap-1 rounded-sm border border-border bg-background px-2 py-1 font-mono text-[11px] text-soft transition-colors hover:bg-chosen hover:text-foreground xl:inline-flex"
              >
                <span className="truncate">
                  {activeNotebook.attachedRun.campaignName} #{activeNotebook.attachedRun.attemptNum}
                </span>
              </button>
            )}

            {activeNotebook.attachedModel && (
              <button
                type="button"
                onClick={() => {
                  setInspectorTab("attachments");
                  setInspectorOpen(true);
                }}
                title={`Mounted read-only: ${activeNotebook.attachedModel.mountPath}:ro (${activeNotebook.attachedModel.sizeLabel})`}
                className="hidden max-w-full cursor-pointer items-center gap-1 rounded-sm border border-border bg-background px-2 py-1 font-mono text-[11px] text-soft transition-colors hover:bg-chosen hover:text-foreground 2xl:inline-flex"
              >
                <HardDriveIcon className="size-3 shrink-0 text-quiet" aria-hidden="true" />
                <span className="truncate">{activeNotebook.attachedModel.artifactId}:ro</span>
              </button>
            )}

            <span className="font-mono text-[11px] text-quiet tabular-nums">
              {target.vramTotalGiB > 0
                ? `VRAM ${activeNotebook.vramUsedGiB.toFixed(1)}/${target.vramTotalGiB} GiB · `
                : ""}
              Idle {activeNotebook.idleElapsedLabel}
              {activeNotebook.idleTimeoutMin > 0 ? `/${activeNotebook.idleTimeoutMin}m` : ""}
            </span>
          </div>
        </div>
      )}

      {/* Main Split: Left Notebook Rail + Centered Cell Canvas + Right BesidePanel */}
      <M.BesideHost panel={inspectorPanel} className="overflow-hidden">
        <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
          {/* Desktop Left Rail (240px) */}
          <aside
            aria-label="Notebooks list"
            className="hidden w-[240px] shrink-0 flex-col border-r border-border bg-sidebar lg:flex"
          >
            <NotebooksRailContent
              notebooks={store.notebooks}
              activeId={activeNotebook?.id ?? null}
              launcherOpen={store.launcherOpen}
              readOnly={isReadOnly}
              search={search}
              onSearch={setSearch}
              onSelect={(id) =>
                setStore((prev) => ({
                  ...prev,
                  activeNotebookId: id,
                  launcherOpen: false,
                  notice: "",
                }))
              }
              onNew={() => setStore((prev) => ({ ...prev, launcherOpen: true, notice: "" }))}
            />
          </aside>

          {/* Center Scrollable Canvas */}
          <main className="min-h-0 min-w-0 flex-1 overflow-y-auto bg-background">
            {store.launcherOpen || !activeNotebook ? (
              <NewNotebookLauncher
                key={`${store.prefillMachineId ?? ""}:${store.prefillRunId ?? ""}`}
                initialMachineId={store.prefillMachineId}
                initialRunId={store.prefillRunId}
                hasExisting={store.notebooks.length > 0}
                onCancel={() => setStore((prev) => ({ ...prev, launcherOpen: false }))}
                onLaunch={(created) =>
                  setStore((prev) => ({
                    ...prev,
                    notebooks: [created, ...prev.notebooks],
                    activeNotebookId: created.id,
                    launcherOpen: false,
                    notice: `Kernel started on ${getTarget(created.targetId).machineName} (${getTarget(created.targetId).deviceId}).`,
                  }))
                }
              />
            ) : (
              <div
                data-testid="notebooks-canvas"
                className="mx-auto flex w-full max-w-[960px] flex-col gap-3.5 px-4 py-4 md:px-6 md:py-5"
              >
                {/* Transient feedback notice */}
                {store.notice && (
                  <M.Callout
                    tone="good"
                    dismissible
                    onDismiss={() => setStore((prev) => ({ ...prev, notice: "" }))}
                    className="py-2"
                  >
                    <span className="text-xs text-foreground">{store.notice}</span>
                  </M.Callout>
                )}

                {/* Read-only Viewer banner */}
                {isReadOnly && (
                  <M.Callout
                    tone="neutral"
                    data-testid="notebook-viewer-callout"
                    eyebrow="PolicyGrant · viewer (notebooks:read)"
                    title="Read-only notebook session"
                  >
                    Executing code, editing cells, and restarting kernels require{" "}
                    <M.Mono>notebooks:write</M.Mono> or <M.Mono>notebooks:execute</M.Mono>. You can
                    still inspect outputs, kernel proofs, and export <M.Mono>.ipynb</M.Mono>.
                  </M.Callout>
                )}

                {/* Kernel Starting staged progress */}
                {activeNotebook.kernelStatus === "starting" && (
                  <M.Callout
                    tone="info"
                    data-testid="notebook-starting-callout"
                    eyebrow={`Starting kernel · ${target.machineName} (${target.deviceId} · ${target.shareLabel})`}
                    title="Preparing isolated container runtime & read-only mounts"
                    action={
                      !isReadOnly ? (
                        <M.Act look="plain" onClick={handleShutdownKernel} className="h-7 px-2.5 text-xs">
                          Cancel start
                        </M.Act>
                      ) : undefined
                    }
                  >
                    <ol className="mt-1 flex flex-col gap-1 font-mono text-[11px] text-soft">
                      <li className="text-good">
                        1. Lease {target.deviceId} ({target.shareLabel}) on {target.machineName} — granted
                      </li>
                      <li className="text-working">
                        2. Pull oci://ghcr.io/thermite/{activeNotebook.runtimeImage} — 74% (4.1 / 5.5 GiB)
                      </li>
                      <li className="text-quiet">
                        3. Stage /models/qwen2.5-7b:ro + /workspace/repo:ro &amp; bind NATS ZMQ bridge — queued
                      </li>
                    </ol>
                  </M.Callout>
                )}

                {/* Busy execution telemetry strip */}
                {activeNotebook.kernelStatus === "busy" && (
                  <M.Callout
                    tone="info"
                    data-testid="notebook-busy-callout"
                    eyebrow={`Executing on ${target.machineName} · ${target.deviceId}`}
                    title="Cell [*] running — FP8 GEMM shape sweep"
                    action={
                      !isReadOnly ? (
                        <M.Act look="red" icon={SquareIcon} onClick={handleInterrupt} className="h-7 px-2.5 text-xs">
                          Interrupt
                        </M.Act>
                      ) : undefined
                    }
                  >
                    <span className="font-mono text-[11px] tabular-nums">
                      Elapsed 00:08.4 · GPU {activeNotebook.gpuUtilPct}% · VRAM{" "}
                      {activeNotebook.vramUsedGiB.toFixed(1)} / {target.vramTotalGiB} GiB ·{" "}
                      {activeNotebook.tempC}°C
                    </span>
                  </M.Callout>
                )}

                {/* Disconnected / Error state */}
                {activeNotebook.kernelStatus === "disconnected" && (
                  <M.Callout
                    tone="wrong"
                    data-testid="notebook-error-callout"
                    eyebrow={`Kernel disconnected · ${target.machineName}`}
                    title="Runner unreachable — ipykernel heartbeat timed out"
                    action={
                      !isReadOnly ? (
                        <div className="flex flex-wrap items-center gap-1.5">
                          <M.Act
                            look="plain"
                            icon={WifiOffIcon}
                            onClick={() => handleSwitchTarget("mac-studio-1:metal:0")}
                            className="h-7 px-2.5 text-xs"
                          >
                            Switch to mac-studio-1
                          </M.Act>
                          <M.Act
                            look="plain"
                            icon={RefreshCwIcon}
                            onClick={handleStartOrReconnect}
                            className="h-7 px-2.5 text-xs"
                          >
                            Retry connection
                          </M.Act>
                        </div>
                      ) : undefined
                    }
                  >
                    <div className="flex flex-col gap-1">
                      <span>{activeNotebook.errorMessage}</span>
                      <span className="font-mono text-[11px] text-quiet">
                        Tip: on wall-host runners, verify <M.Mono>python3 -m ipykernel --version</M.Mono>{" "}
                        before reconnecting.
                      </span>
                    </div>
                  </M.Callout>
                )}

                {/* Embedded Jupyter Notebook 7 Single-Document Surface (Option C) */}
                <section
                  aria-label="Embedded Jupyter Notebook 7 canvas"
                  data-testid="jupyter-nb7-frame"
                  className="flex flex-col overflow-hidden rounded-md border border-border bg-background"
                >
                  {/* Stock Notebook 7 Single-Row Cell Toolbar (synced to Light/Dark theme) */}
                  <div
                    data-testid="jupyter-nb7-toolbar"
                    className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-surface-header px-3 py-1.5 text-xs"
                  >
                    <div className="flex flex-wrap items-center gap-1">
                      {!isReadOnly ? (
                        <>
                          <P.Button
                            type="button"
                            size="xs"
                            variant="ghost"
                            aria-label="Save notebook checkpoint"
                            onClick={() =>
                              setStore((prev) => ({
                                ...prev,
                                notice: `Saved ${activeNotebook.name} via PUT /jupyter-api/api/contents (rev updated in plugin_notebooks).`,
                              }))
                            }
                            className="h-7 gap-1 px-2 text-xs text-soft hover:text-foreground"
                          >
                            <SaveIcon className="size-3.5" aria-hidden="true" />
                            <span className="hidden sm:inline">Save</span>
                          </P.Button>
                          <P.Button
                            type="button"
                            size="xs"
                            variant="ghost"
                            data-testid="notebook-add-code-btn"
                            onClick={() => handleAddCell("code")}
                            className="h-7 gap-1 px-2 text-xs text-soft hover:text-foreground"
                          >
                            <PlusIcon className="size-3.5" aria-hidden="true" />
                            <span>Code</span>
                          </P.Button>
                          <P.Button
                            type="button"
                            size="xs"
                            variant="ghost"
                            data-testid="notebook-add-md-btn"
                            onClick={() => handleAddCell("markdown")}
                            className="h-7 gap-1 px-2 text-xs text-soft hover:text-foreground"
                          >
                            <PlusIcon className="size-3.5" aria-hidden="true" />
                            <span className="hidden sm:inline">Markdown</span>
                            <span className="sm:hidden">MD</span>
                          </P.Button>
                          <span className="mx-0.5 h-3.5 w-px bg-border" aria-hidden="true" />
                          <P.Button
                            type="button"
                            size="xs"
                            variant="ghost"
                            disabled={!canExecute}
                            onClick={() => runCellById(selectedCellId)}
                            className="h-7 gap-1 px-2 text-xs text-soft hover:text-foreground"
                          >
                            <PlayIcon className="size-3.5" aria-hidden="true" />
                            <span className="hidden sm:inline">Run</span>
                          </P.Button>
                          <P.Button
                            type="button"
                            size="xs"
                            variant="ghost"
                            disabled={activeNotebook.kernelStatus !== "busy"}
                            onClick={handleInterrupt}
                            className="h-7 gap-1 px-2 text-xs text-soft hover:text-foreground"
                          >
                            <SquareIcon className="size-3" aria-hidden="true" />
                            <span className="hidden md:inline">Stop</span>
                          </P.Button>
                          <P.Button
                            type="button"
                            size="xs"
                            variant="ghost"
                            onClick={handleRestartKernel}
                            className="h-7 gap-1 px-2 text-xs text-soft hover:text-foreground"
                          >
                            <RotateCwIcon className="size-3" aria-hidden="true" />
                            <span className="hidden md:inline">Restart</span>
                          </P.Button>
                        </>
                      ) : (
                        <span className="font-mono text-[11px] text-quiet">
                          Jupyter Notebook 7 · readOnly=true
                        </span>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] text-quiet">
                      <label className="inline-flex cursor-pointer items-center gap-1.5">
                        <P.Switch
                          size="sm"
                          disabled={isReadOnly}
                          checked={Boolean(notebookTrusted[activeNotebook.id])}
                          onCheckedChange={(v) =>
                            setNotebookTrusted((prev) => ({ ...prev, [activeNotebook.id]: v }))
                          }
                          aria-label="Trust HTML outputs in this notebook"
                        />
                        <span className={notebookTrusted[activeNotebook.id] ? "text-foreground" : "text-quiet"}>
                          {notebookTrusted[activeNotebook.id] ? "Trusted" : "Not Trusted"}
                        </span>
                      </label>
                      <span className="hidden sm:inline">·</span>
                      <span className="hidden sm:inline">Jupyter Notebook 7</span>
                    </div>
                  </div>

                  {/* Notebook 7 Cell Stream */}
                  <div className="flex flex-col gap-3 p-3 md:p-4">
                {activeNotebook.cells.map((cell, idx) => {
                  const selected = cell.id === selectedCellId;
                  const editing = !isReadOnly && editingCellId === cell.id;
                  const execLabel =
                    cell.kind === "markdown"
                      ? "MD"
                      : cell.running
                        ? "In [*]:"
                        : cell.executionCount !== null
                          ? `In [${cell.executionCount}]:`
                          : "In [ ]:";

                  return (
                    <article
                      key={cell.id}
                      data-testid={`notebook-cell-${cell.id}`}
                      onClick={() => setSelectedCellId(cell.id)}
                      className={`group overflow-hidden rounded-md border bg-background transition-colors ${
                        selected
                          ? "border-edge shadow-[inset_2px_0_0_var(--brand-accent)]"
                          : "border-border hover:border-edge/80"
                      }`}
                    >
                      {/* Single-line Cell Header */}
                      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-surface-header/60 px-3 py-1.5">
                        <div className="flex min-w-0 items-center gap-2 font-mono text-[11px] tabular-nums">
                          <span
                            className={
                              cell.running
                                ? "font-semibold text-working"
                                : selected
                                  ? "font-semibold text-foreground"
                                  : "text-quiet"
                            }
                          >
                            {execLabel}
                          </span>
                          <span className="inline-flex items-center gap-1 text-quiet">
                            {cell.kind === "code" ? (
                              <CodeIcon className="size-3" aria-hidden="true" />
                            ) : (
                              <TypeIcon className="size-3" aria-hidden="true" />
                            )}
                            <span>{cell.kind === "code" ? "Python" : "Markdown"}</span>
                          </span>
                          {cell.elapsedLabel && (
                            <span className={cell.running ? "text-working" : "text-quiet"}>
                              · {cell.elapsedLabel}
                            </span>
                          )}
                          {selected && cell.kind === "code" && !isReadOnly && (
                            <span className="hidden text-quiet md:inline">
                              · CodeMirror 6 · Shift+Enter · Tab complete
                            </span>
                          )}
                        </div>

                        {!isReadOnly && (
                          <div className="flex shrink-0 items-center gap-0.5">
                            {cell.kind === "code" ? (
                              <P.Button
                                type="button"
                                size="xs"
                                variant="ghost"
                                disabled={!canExecute}
                                aria-label="Run this cell"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  runCellById(cell.id);
                                }}
                                className="h-6 gap-1 px-1.5 text-[11px] text-soft hover:text-foreground"
                              >
                                <PlayIcon className="size-3" aria-hidden="true" />
                                <span className="hidden sm:inline">Run</span>
                              </P.Button>
                            ) : (
                              <P.Button
                                type="button"
                                size="xs"
                                variant="ghost"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setEditingCellId(editing ? null : cell.id);
                                }}
                                className="h-6 px-1.5 text-[11px] text-soft hover:text-foreground"
                              >
                                {editing ? "Preview" : "Edit"}
                              </P.Button>
                            )}
                            <P.Button
                              type="button"
                              size="icon-xs"
                              variant="ghost"
                              disabled={idx === 0}
                              aria-label="Move cell up"
                              onClick={(e) => {
                                e.stopPropagation();
                                handleMoveCell(cell.id, -1);
                              }}
                              className="size-6 text-quiet hover:text-foreground"
                            >
                              <ArrowUpIcon className="size-3" aria-hidden="true" />
                            </P.Button>
                            <P.Button
                              type="button"
                              size="icon-xs"
                              variant="ghost"
                              disabled={idx === activeNotebook.cells.length - 1}
                              aria-label="Move cell down"
                              onClick={(e) => {
                                e.stopPropagation();
                                handleMoveCell(cell.id, 1);
                              }}
                              className="size-6 text-quiet hover:text-foreground"
                            >
                              <ArrowDownIcon className="size-3" aria-hidden="true" />
                            </P.Button>
                            <P.Button
                              type="button"
                              size="icon-xs"
                              variant="ghost"
                              aria-label="Delete cell"
                              onClick={(e) => {
                                e.stopPropagation();
                                handleDeleteCell(cell.id);
                              }}
                              className="size-6 text-quiet hover:bg-wrong-tint hover:text-wrong"
                            >
                              <Trash2Icon className="size-3" aria-hidden="true" />
                            </P.Button>
                          </div>
                        )}
                      </div>

                      {/* Cell Source Body */}
                      {cell.kind === "markdown" ? (
                        editing ? (
                          <div className="p-3">
                            <P.Textarea
                              aria-label="Markdown cell source"
                              rows={5}
                              value={cell.source}
                              onChange={(e) => handleCellSourceChange(cell.id, e.target.value)}
                              className="min-h-24 w-full font-mono text-base sm:text-xs"
                            />
                          </div>
                        ) : (
                          <div
                            onDoubleClick={() => !isReadOnly && setEditingCellId(cell.id)}
                            className="px-4 py-3"
                          >
                            {renderMarkdownPreview(cell.source)}
                          </div>
                        )
                      ) : editing ? (
                        <div className="flex flex-col gap-2 p-3">
                          <P.Textarea
                            aria-label="Python code cell source"
                            rows={Math.max(3, cell.source.split("\n").length + 1)}
                            value={cell.source}
                            onChange={(e) => handleCellSourceChange(cell.id, e.target.value)}
                            className="min-h-20 w-full font-mono text-base leading-relaxed sm:text-xs"
                          />
                          <div className="flex items-center justify-end gap-1.5">
                            <P.Button
                              type="button"
                              size="xs"
                              variant="outline"
                              onClick={() => setEditingCellId(null)}
                            >
                              Done editing
                            </P.Button>
                            <P.Button
                              type="button"
                              size="xs"
                              variant="outline"
                              disabled={!canExecute}
                              onClick={() => runCellById(cell.id)}
                            >
                              <PlayIcon className="size-3" aria-hidden="true" />
                              Run
                            </P.Button>
                          </div>
                        </div>
                      ) : (
                        <div
                          onDoubleClick={() => !isReadOnly && setEditingCellId(cell.id)}
                          className="overflow-x-auto px-3.5 py-2.5 font-mono text-[12px] leading-[1.6]"
                        >
                          <pre className="m-0 font-mono">
                            {cell.source.split("\n").map((line, i) => renderPythonLine(line, i))}
                          </pre>
                        </div>
                      )}

                      {/* Cell Outputs */}
                      {cell.outputs.length > 0 && (
                        <div className="divide-y divide-border border-t border-border bg-sidebar/40">
                          {cell.outputs.map((out, oIdx) => {
                            if (out.kind === "stream") {
                              return (
                                <pre
                                  key={`out-${oIdx}`}
                                  className="m-0 overflow-x-auto px-3.5 py-2.5 font-mono text-[11.5px] leading-relaxed text-soft"
                                >
                                  {out.text}
                                </pre>
                              );
                            }

                            if (out.kind === "html-table") {
                              const trusted = Boolean(notebookTrusted[activeNotebook.id]);
                              return (
                                <div key={`out-${oIdx}`} className="flex flex-col">
                                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 px-3 py-1.5 text-[11px]">
                                    <span className="font-medium text-foreground">{out.title}</span>
                                    <span className="rounded-sm border border-border bg-background px-1.5 py-0.5 font-mono text-[10px] text-quiet">
                                      {trusted
                                        ? "Notebook 7 · Trusted"
                                        : "Notebook 7 · DOMPurify sanitized"}
                                    </span>
                                  </div>
                                  <div className="w-full overflow-x-auto">
                                    <table className="w-full border-collapse text-left font-mono text-[11.5px] tabular-nums">
                                      <thead>
                                        <tr className="border-b border-border bg-surface-header/60 text-[10.5px] font-semibold text-quiet">
                                          {out.headers.map((h) => (
                                            <th key={h} scope="col" className="px-3 py-1.5 whitespace-nowrap">
                                              {h}
                                            </th>
                                          ))}
                                        </tr>
                                      </thead>
                                      <tbody className="divide-y divide-border/70 bg-background">
                                        {out.rows.map((row, rIdx) => (
                                          <tr key={rIdx} className="hover:bg-chosen/40">
                                            {row.map((val, cIdx) => (
                                              <td
                                                key={cIdx}
                                                className={`px-3 py-1.5 whitespace-nowrap ${
                                                  val.tone === "good"
                                                    ? "font-semibold text-good"
                                                    : val.tone === "wrong"
                                                      ? "font-semibold text-wrong"
                                                      : val.tone === "soft"
                                                        ? "text-soft"
                                                        : "font-medium text-foreground"
                                                }`}
                                              >
                                                {val.text}
                                              </td>
                                            ))}
                                          </tr>
                                        ))}
                                      </tbody>
                                    </table>
                                  </div>
                                </div>
                              );
                            }

                            if (out.kind === "svg-roofline") {
                              return (
                                <div key={`out-${oIdx}`} className="bg-background">
                                  <RooflineSvgChart output={out} />
                                </div>
                              );
                            }

                            if (out.kind === "traceback") {
                              return (
                                <div key={`out-${oIdx}`} className="p-3">
                                  <div className="flex flex-col gap-2 rounded-md border border-wrong-edge bg-wrong-tint/40 px-3 py-2.5">
                                    <div className="flex flex-wrap items-center gap-2 font-mono text-xs">
                                      <M.Status tone="wrong">{out.ename}</M.Status>
                                      <span className="text-foreground">{out.evalue}</span>
                                    </div>
                                    <M.Fold title={`Traceback (most recent call last) · ${out.frames.length} frames`}>
                                      <pre className="m-0 overflow-x-auto font-mono text-[11px] leading-relaxed text-wrong">
                                        {out.frames.join("\n\n")}
                                      </pre>
                                    </M.Fold>
                                  </div>
                                </div>
                              );
                            }

                            return null;
                          })}
                        </div>
                      )}
                    </article>
                  );
                })}

                  {/* Bottom Cell Adder Hairline Row inside Notebook 7 canvas */}
                  {!isReadOnly && (
                    <div className="flex flex-wrap items-center justify-center gap-2 border-t border-border pt-3">
                      <P.Button
                        type="button"
                        size="xs"
                        variant="outline"
                        onClick={() => handleAddCell("code")}
                        className="h-7 gap-1 px-2.5 text-xs"
                      >
                        <PlusIcon className="size-3" aria-hidden="true" />
                        Code cell
                      </P.Button>
                      <P.Button
                        type="button"
                        size="xs"
                        variant="outline"
                        onClick={() => handleAddCell("markdown")}
                        className="h-7 gap-1 px-2.5 text-xs"
                      >
                        <PlusIcon className="size-3" aria-hidden="true" />
                        Markdown cell
                      </P.Button>
                    </div>
                  )}
                  </div>
                </section>
              </div>
            )}
          </main>
        </div>
      </M.BesideHost>

      {/* Mobile Notebooks Drawer (< 1024px / 390px) */}
      <P.Sheet open={mobileRailOpen} onOpenChange={setMobileRailOpen}>
        <P.SheetContent
          side="left"
          showCloseButton={false}
          className="w-[85vw] max-w-[300px] gap-0 p-0"
        >
          <P.SheetTitle className="sr-only">Notebooks list</P.SheetTitle>
          <P.SheetDescription className="sr-only">
            Switch between running kernels and saved notebooks or create a new notebook.
          </P.SheetDescription>
          <NotebooksRailContent
            notebooks={store.notebooks}
            activeId={activeNotebook?.id ?? null}
            launcherOpen={store.launcherOpen}
            readOnly={isReadOnly}
            search={search}
            onSearch={setSearch}
            onClose={() => setMobileRailOpen(false)}
            onSelect={(id) => {
              setStore((prev) => ({
                ...prev,
                activeNotebookId: id,
                launcherOpen: false,
                notice: "",
              }));
              setMobileRailOpen(false);
            }}
            onNew={() => {
              setStore((prev) => ({ ...prev, launcherOpen: true, notice: "" }));
              setMobileRailOpen(false);
            }}
          />
        </P.SheetContent>
      </P.Sheet>

      {/* Connect VS Code ("Existing Jupyter Server") Dialog */}
      {activeNotebook && (
        <M.ResponsiveDialog
          open={vscodeOpen}
          onOpenChange={setVscodeOpen}
          title="Connect from VS Code (Existing Jupyter Server)"
          description="Control exposes the standard Jupyter Server REST + WebSocket API backed by Thermite's PolicyGrant auth and target-machine NATS runners."
        >
          <div className="flex flex-col gap-3.5 text-xs" data-testid="notebook-vscode-dialog">
            <div className="flex flex-col gap-1.5 rounded-md border border-border bg-sidebar/50 p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-foreground">1. Jupyter Server URL</span>
                <M.Act
                  look="plain"
                  icon={copiedKey === "vscode-url" ? CheckIcon : CopyIcon}
                  onClick={() =>
                    handleCopy(
                      "vscode-url",
                      "https://control.example.test/v1/plugins/notebooks/jupyter-api",
                    )
                  }
                  className="h-6.5 px-2 text-[11px]"
                >
                  {copiedKey === "vscode-url" ? "Copied" : "Copy URL"}
                </M.Act>
              </div>
              <code className="break-all font-mono text-[11px] text-soft">
                https://control.example.test/v1/plugins/notebooks/jupyter-api
              </code>
            </div>

            <div className="flex flex-col gap-1.5 rounded-md border border-border bg-sidebar/50 p-3">
              <span className="font-semibold text-foreground">2. Authenticate with PolicyGrant token</span>
              <p className="text-quiet">
                In VS Code, choose <M.Mono>Select Another Kernel → Existing Jupyter Server</M.Mono>{" "}
                and paste the URL with an <M.Mono>operator</M.Mono> or{" "}
                <M.Mono>autonomous_delegate</M.Mono> token holding{" "}
                <M.Mono>notebooks:execute</M.Mono> (<M.Mono>?token=thm_tok_...</M.Mono> or{" "}
                <M.Mono>Authorization: token ...</M.Mono>).
              </p>
            </div>

            <div className="flex flex-col gap-1.5 rounded-md border border-border bg-sidebar/50 p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-foreground">3. Pick target machine kernel</span>
                <M.Act
                  look="plain"
                  icon={copiedKey === "vscode-ks" ? CheckIcon : CopyIcon}
                  onClick={() => handleCopy("vscode-ks", target.kernelspecId)}
                  className="h-6.5 px-2 text-[11px]"
                >
                  {copiedKey === "vscode-ks" ? "Copied" : "Copy ID"}
                </M.Act>
              </div>
              <code className="font-mono text-[11px] text-foreground">{target.kernelspecId}</code>
              <span className="text-[11px] text-quiet">
                {target.optionLabel} · {target.wallPlugin} (--network=none) ·{" "}
                <M.Mono>v1.kernel.websocket.jupyter.org</M.Mono>
              </span>
            </div>

            <div className="flex justify-end">
              <M.Act look="plain" onClick={() => setVscodeOpen(false)}>
                Done
              </M.Act>
            </div>
          </div>
        </M.ResponsiveDialog>
      )}

      {/* Export .ipynb Dialog */}
      {activeNotebook && (
        <M.ResponsiveDialog
          open={exportOpen}
          onOpenChange={setExportOpen}
          title={`Export ${activeNotebook.name}`}
          description="Standard nbformat v4.5 JSON with Thermite target-machine kernel metadata."
        >
          <div className="flex flex-col gap-3">
            <pre className="max-h-[320px] overflow-auto rounded-md border border-border bg-sidebar p-3 font-mono text-[11px] leading-relaxed text-soft">
              {buildNbformatJson(activeNotebook)}
            </pre>
            <div className="flex flex-wrap justify-end gap-2">
              <M.Act
                look="plain"
                icon={copiedKey === "export-json" ? CheckIcon : CopyIcon}
                onClick={() => handleCopy("export-json", buildNbformatJson(activeNotebook))}
              >
                {copiedKey === "export-json" ? "Copied JSON" : "Copy JSON"}
              </M.Act>
              <M.Act
                look="main"
                icon={DownloadIcon}
                onClick={() => {
                  const blob = new Blob([buildNbformatJson(activeNotebook)], {
                    type: "application/x-ipynb+json",
                  });
                  const url = URL.createObjectURL(blob);
                  const a = document.createElement("a");
                  a.href = url;
                  a.download = activeNotebook.name;
                  a.click();
                  URL.revokeObjectURL(url);
                  setExportOpen(false);
                }}
              >
                Download .ipynb
              </M.Act>
            </div>
          </div>
        </M.ResponsiveDialog>
      )}

      {/* Import .ipynb Dialog */}
      <M.ResponsiveDialog
        open={importOpen}
        onOpenChange={setImportOpen}
        title="Import .ipynb notebook"
        description="Paste nbformat v4 JSON. Imported notebooks start with kernel stopped until you choose a target machine."
      >
        <div className="flex flex-col gap-3">
          {importErr && <M.Wrong said={importErr} />}
          <P.Textarea
            rows={8}
            value={importText}
            onChange={(e) => setImportText(e.target.value)}
            placeholder='{"nbformat": 4, "cells": [{"cell_type": "code", "source": "print(1 + 1)"}]}'
            className="font-mono text-base sm:text-xs"
          />
          <div className="flex flex-wrap justify-end gap-2">
            <M.Act look="plain" onClick={() => setImportOpen(false)}>
              Cancel
            </M.Act>
            <M.Act look="main" icon={UploadIcon} onClick={handleImportSubmit}>
              Import notebook
            </M.Act>
          </div>
        </div>
      </M.ResponsiveDialog>

      {/* Delete Notebook Confirm */}
      <M.Confirm
        open={confirmDeleteOpen}
        onOpenChange={setConfirmDeleteOpen}
        title={activeNotebook ? `Delete "${activeNotebook.name}"?` : "Delete notebook?"}
        text="This shuts down any active kernel on the target machine and permanently removes the notebook from Control."
        keep="Keep notebook"
        lose="Delete notebook"
        onLose={() => {
          if (!activeNotebook) return;
          setStore((prev) => {
            const remaining = prev.notebooks.filter((n) => n.id !== activeNotebook.id);
            return {
              ...prev,
              notebooks: remaining,
              activeNotebookId: remaining[0]?.id ?? null,
              launcherOpen: remaining.length === 0,
              notice: `Deleted ${activeNotebook.name} and released its kernel lease.`,
            };
          });
        }}
      />
    </M.Workbench>
  );
}

// =============================================================================
// Secondary Slot: Active Notebook Kernels on Machine Detail (`compute.machine.detail`)
// =============================================================================

function MachineDetailNotebookKernels({
  machineId,
  machineName,
  navigate,
}: {
  machineId: string;
  machineName: string;
  navigate?: (hash: string) => void;
}) {
  const store = useNotebooksStore();
  const [confirmStopId, setConfirmStopId] = useState<string | null>(null);
  const go = (hash: string) => {
    if (navigate) navigate(hash);
    else window.location.hash = hash;
  };

  const activeKernels = store.notebooks.filter((nb) => {
    const t = getTarget(nb.targetId);
    return t.machineId === machineId && nb.kernelStatus !== "stopped";
  });

  const targetToStop = activeKernels.find((k) => k.id === confirmStopId) ?? null;

  return (
    <div data-testid="machine-detail-notebook-kernels" className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex flex-col gap-0.5">
          <h2 className="text-sm font-semibold text-foreground">Active notebook kernels</h2>
          <p className="text-xs text-quiet">
            Interactive Jupyter kernels currently holding device leases on{" "}
            <span className="font-mono text-soft">{machineName}</span>.
          </p>
        </div>
        {!store.readOnly && (
          <P.Button
            type="button"
            size="xs"
            variant="outline"
            onClick={() => go(`#/plugins/notebooks?machine=${encodeURIComponent(machineId)}&new=1`)}
            className="h-7 gap-1 px-2 text-xs"
          >
            <PlusIcon className="size-3" aria-hidden="true" />
            New notebook here
          </P.Button>
        )}
      </div>

      {activeKernels.length === 0 ? (
        <div className="rounded-md border border-dashed border-border px-3.5 py-4 text-xs text-quiet">
          No active notebook kernels running on <span className="font-mono">{machineName}</span>.
        </div>
      ) : (
        <div className="border-y border-border bg-background">
          <div
            aria-hidden="true"
            className="hidden border-b border-border bg-surface-header px-3 py-2 text-[11.5px] font-semibold text-quiet md:grid md:grid-cols-[minmax(0,1.6fr)_minmax(0,1.2fr)_minmax(0,1.2fr)_minmax(0,1fr)_auto] md:items-center md:gap-3"
          >
            <span>Notebook</span>
            <span>Device lease</span>
            <span>Runtime &amp; wall</span>
            <span>VRAM &amp; idle</span>
            <span className="text-right">Actions</span>
          </div>
          <div className="divide-y divide-border">
            {activeKernels.map((nb) => {
              const t = getTarget(nb.targetId);
              const st = kernelStatusMeta(nb.kernelStatus);
              return (
                <div
                  key={nb.id}
                  className="grid grid-cols-1 items-start gap-2 px-3 py-2.5 text-xs md:grid-cols-[minmax(0,1.6fr)_minmax(0,1.2fr)_minmax(0,1.2fr)_minmax(0,1fr)_auto] md:items-center md:gap-3"
                >
                  <div className="flex min-w-0 flex-col gap-0.5">
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <FileCode2Icon className="size-3.5 shrink-0 text-quiet" aria-hidden="true" />
                      <span className="min-w-0 truncate font-mono font-medium text-foreground">
                        {nb.name}
                      </span>
                      <M.Status tone={st.tone} className="text-[11.5px]">
                        {st.label}
                      </M.Status>
                    </div>
                    <span className="pl-5.5 font-mono text-[10.5px] text-quiet">
                      Client: {nb.clientKind ?? "Notebook 7"} · {t.kernelspecId}
                    </span>
                  </div>

                  <div className="font-mono text-[11.5px] text-soft">
                    {t.deviceId} · {t.shareLabel}
                  </div>

                  <div className="truncate font-mono text-[11.5px] text-quiet">
                    {nb.runtimeImage} · {t.wallPlugin}
                  </div>

                  <div className="font-mono text-[11.5px] text-soft tabular-nums">
                    {t.vramTotalGiB > 0
                      ? `${nb.vramUsedGiB.toFixed(1)}/${t.vramTotalGiB} GiB`
                      : "CPU"}{" "}
                    · {nb.idleElapsedLabel}
                  </div>

                  <div className="flex shrink-0 items-center justify-start gap-1.5 md:justify-end">
                    <P.Button
                      type="button"
                      size="xs"
                      variant="outline"
                      onClick={() => {
                        setStore((prev) => ({
                          ...prev,
                          activeNotebookId: nb.id,
                          launcherOpen: false,
                        }));
                        go("#/plugins/notebooks");
                      }}
                    >
                      Open
                    </P.Button>
                    {!store.readOnly && (
                      <P.Button
                        type="button"
                        size="xs"
                        variant="outline"
                        onClick={() => setConfirmStopId(nb.id)}
                        className="border-wrong-edge text-wrong hover:bg-wrong-tint hover:text-wrong"
                      >
                        Shutdown
                      </P.Button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      <M.Confirm
        open={targetToStop !== null}
        onOpenChange={(open) => !open && setConfirmStopId(null)}
        title={targetToStop ? `Shut down kernel for ${targetToStop.name}?` : "Shut down kernel?"}
        text="This stops the Python process inside the runner wall and releases its device lease immediately. Saved cells remain intact."
        keep="Keep running"
        lose="Shut down kernel"
        onLose={() => {
          if (!targetToStop) return;
          setStore((prev) => ({
            ...prev,
            notebooks: prev.notebooks.map((n) =>
              n.id === targetToStop.id
                ? {
                    ...n,
                    kernelStatus: "stopped",
                    idleElapsedLabel: "stopped",
                    vramUsedGiB: 0,
                    gpuUtilPct: 0,
                    tempC: 0,
                  }
                : n,
            ),
          }));
        }}
      />
    </div>
  );
}

// =============================================================================
// Seed Machines Alignment (gpu-box-1, mac-studio-1, cpu-node-1)
// =============================================================================

function buildNotebookMachines(disconnected: boolean): MockMachine[] {
  const nowIso = new Date().toISOString();
  const offlineIso = new Date(Date.now() - 3 * 60_000).toISOString();
  return [
    {
      machineId: "gpu-box-1",
      name: "gpu-box-1",
      status: disconnected ? "offline" : "online",
      wallPlugin: "wall-container",
      wallVersion: "1.0.0",
      wallPassed: !disconnected,
      degraded: disconnected,
      ...(disconnected
        ? { degradedReason: "Missed 3 NATS heartbeats (ERR_RUNNER_OFFLINE)" }
        : {}),
      infraCrashStreak: disconnected ? 1 : 0,
      transport: "Tailscale",
      wallDetail: disconnected
        ? "runner heartbeat timed out"
        : "runner active wall selfTest verified",
      wallProofDigest: "13e25e0dc72f94b8c38ce8e4fc9d020c219cc6527ea1da195b9686d248bf7bf9",
      lastHeartbeatAt: disconnected ? offlineIso : nowIso,
      activeJobs: disconnected ? [] : ["nb_sess_9f2a"],
      devices: [
        {
          id: "cpu-0",
          kind: "cpu",
          name: "AMD Ryzen 9 7950X (16 cores)",
          cpuCores: 16,
          memoryBytes: 68_719_476_736,
          capabilities: ["cpu", "x64"],
        },
        {
          id: "cuda-0",
          kind: "cuda",
          name: "NVIDIA GeForce RTX 4090 24GB",
          memoryBytes: 25_769_803_776,
          capabilities: ["cuda", "gpu", "mps", "driver:570.124.06"],
          fractionalCapabilities: {
            supported: true,
            modes: ["exclusive", "mps_soft"],
            minMilliShare: 250,
            notice: "CUDA MPS active (soft compute slicing; shared fault domain)",
          },
        },
      ],
      telemetry: [
        {
          id: "cpu-0",
          utilizationPct: disconnected ? 0 : 18,
          memoryUsedBytes: disconnected ? 0 : 12_400_000_000,
          memoryFreeBytes: disconnected ? 68_719_476_736 : 56_319_476_736,
          allocatedMilliShare: disconnected ? 0 : 250,
          activeSlots: disconnected ? 0 : 1,
          isolationMode: "exclusive",
          drained: disconnected,
        },
        {
          id: "cuda-0",
          utilizationPct: disconnected ? 0 : 12,
          memoryUsedBytes: disconnected ? 0 : 12_240_656_793,
          memoryFreeBytes: disconnected ? 25_769_803_776 : 13_529_146_983,
          temperatureC: disconnected ? 30 : 52,
          allocatedMilliShare: disconnected ? 0 : 1000,
          activeSlots: disconnected ? 0 : 1,
          isolationMode: "exclusive",
          drained: disconnected,
        },
      ],
      deviceProbes: [
        { ok: true, devicePluginId: "device-cpu", probes: { cpu: "ok" } },
        {
          ok: !disconnected,
          devicePluginId: "device-cuda",
          probes: { nvidia_smi: disconnected ? "timeout" : "ok (driver 570.124.06)" },
          detail: disconnected ? "Runner offline" : "CDI ready · MPS available",
        },
      ],
      runtimeCapabilities: {
        containerEngine: "podman",
        cdiReady: !disconnected,
        allowDockerfileBuild: true,
        imagePolicyMode: "any",
        requireDigestPin: false,
        cacheUsedBytes: 14_800_000_000,
        cacheLimitBytes: 64_424_509_440,
        defaultImage: "ghcr.io/thermite/pytorch:2.5-cuda12.4",
        artifactStorage: "container_volume",
        artifactStorageLocked: false,
        artifactCacheUsedBytes: 15_247_133_900,
        artifactCacheLimitBytes: 214_748_364_800,
        artifactProviders: ["machinelearning-models"],
        ctrlLane: true,
      },
    },
    {
      machineId: "mac-studio-1",
      name: "mac-studio-1",
      status: "online",
      wallPlugin: "wall-host",
      wallVersion: "1.0.0",
      wallPassed: true,
      degraded: false,
      infraCrashStreak: 0,
      transport: "Direct LAN",
      wallDetail: "host wall active (app boundary, scrubbed env, -pgid kill)",
      wallProofDigest: "653b6732951e6cca847b8cdabce7882f259bc757cdb11eafcd43ae82e55cb928",
      lastHeartbeatAt: nowIso,
      activeJobs: ["nb_sess_4c18"],
      devices: [
        {
          id: "cpu-0",
          kind: "cpu",
          name: "Apple M2 Ultra (24 cores)",
          cpuCores: 24,
          memoryBytes: 206_158_430_208,
          capabilities: ["cpu", "arm64"],
        },
        {
          id: "metal-0",
          kind: "metal",
          name: "Apple M2 Ultra GPU (Metal / MLX)",
          memoryBytes: 154_618_822_656,
          capabilities: ["metal", "gpu", "mlx"],
        },
      ],
      telemetry: [
        {
          id: "cpu-0",
          utilizationPct: 9,
          memoryUsedBytes: 22_000_000_000,
          memoryFreeBytes: 184_158_430_208,
          allocatedMilliShare: 250,
          activeSlots: 1,
          isolationMode: "exclusive",
          drained: false,
        },
        {
          id: "metal-0",
          utilizationPct: 6,
          memoryUsedBytes: 19_542_101_196,
          memoryFreeBytes: 135_076_721_460,
          temperatureC: 44,
          allocatedMilliShare: 500,
          activeSlots: 1,
          isolationMode: "exclusive",
          drained: false,
        },
      ],
      runtimeCapabilities: {
        containerEngine: "none",
        allowDockerfileBuild: false,
        imagePolicyMode: "any",
        requireDigestPin: false,
        cacheUsedBytes: 0,
        cacheLimitBytes: 42_949_672_960,
        defaultImage: "host-python-3.12-mlx",
        artifactStorage: "runner_host",
        artifactStorageLocked: false,
        artifactCacheUsedBytes: 15_247_133_900,
        artifactCacheLimitBytes: 214_748_364_800,
        artifactProviders: ["machinelearning-models"],
        ctrlLane: true,
      },
    },
    {
      machineId: "cpu-node-1",
      name: "cpu-node-1",
      status: "online",
      wallPlugin: "wall-container",
      wallVersion: "1.0.0",
      wallPassed: true,
      degraded: false,
      infraCrashStreak: 0,
      transport: "Direct LAN",
      wallDetail: "runner active wall selfTest verified",
      wallProofDigest: "079a55d4c5a6b807a03347763572bd326952f9291e70bb5182a4d1db9b44b968",
      lastHeartbeatAt: nowIso,
      activeJobs: [],
      devices: [
        {
          id: "cpu-0",
          kind: "cpu",
          name: "AMD EPYC 9354P (32 cores)",
          cpuCores: 32,
          memoryBytes: 137_438_953_472,
          capabilities: ["cpu", "x64"],
        },
      ],
      telemetry: [
        {
          id: "cpu-0",
          utilizationPct: 4,
          memoryUsedBytes: 5_200_000_000,
          memoryFreeBytes: 132_238_953_472,
          allocatedMilliShare: 0,
          activeSlots: 0,
          isolationMode: "exclusive",
          drained: true,
        },
      ],
      runtimeCapabilities: {
        containerEngine: "podman",
        cdiReady: false,
        allowDockerfileBuild: true,
        imagePolicyMode: "any",
        requireDigestPin: false,
        cacheUsedBytes: 6_100_000_000,
        cacheLimitBytes: 42_949_672_960,
        defaultImage: "ghcr.io/thermite/scipy:1.14-cpu",
        artifactStorage: "container_volume",
        artifactStorageLocked: false,
        artifactCacheUsedBytes: 0,
        artifactCacheLimitBytes: 107_374_182_400,
        artifactProviders: [],
        ctrlLane: true,
      },
    },
  ];
}

function seedControlState(ctx: MockupPhaseRuntimeContext) {
  const state = ctx.controller.getState();
  const disconnected = ctx.toggles.notebookState === "disconnected-error";
  if (ctx.scenario !== "fresh-install") {
    state.machines = buildNotebookMachines(disconnected);
  }
  // Avoid spurious 404 console errors from unserved plugin UI bundles in isolated mockups.
  const plugins = (state as unknown as { plugins?: Array<{ uiEntry?: string }> }).plugins;
  if (Array.isArray(plugins)) {
    for (const p of plugins) {
      if (p.uiEntry) delete p.uiEntry;
    }
  }
}

// =============================================================================
// Mockup Phase Module Export
// =============================================================================

const phaseMock: MockupPhaseMockModule = {
  createRouteOverrides: (toggles) => {
    const isViewer = toggles.notebookState === "viewer-readonly";
    return [
      // Viewer read-only PolicyGrant override when toggled
      (ctx) => {
        if (isViewer && ctx.method === "GET" && ctx.pathname === "/v1/auth/me") {
          return {
            body: {
              principalId: "viewer_demo",
              grant: {
                id: "gr_viewer_demo",
                label: "Read-only viewer",
                principalKind: "human_token",
                capabilities: ["runs:read", "machines:read", "kb:read", "notebooks:read"],
                grantedBy: ctx.state.owner.ownerId,
              },
            },
          };
        }
        return null;
      },

      // Core bundled notebooks plugin in GET /v1/plugins (alongside dashboards)
      (ctx) => {
        if (ctx.method === "GET" && ctx.pathname === "/v1/plugins") {
          const existing = ctx.state.plugins.map((p) => {
            const copy = { ...p };
            delete (copy as { uiEntry?: string }).uiEntry;
            return copy;
          });
          const notebooksEntry = {
            name: "notebooks",
            version: "1.0.0",
            enabled: true,
            core: true,
            bundled: true,
            description:
              "Core Jupyter notebooks executing isolated Python/MLX kernels on target Thermite machines over NATS.",
          };
          const filtered = existing.filter((p) => p.name !== "notebooks");
          return {
            body: {
              plugins: [notebooksEntry, ...filtered],
              available: ctx.state.availablePlugins,
            },
          };
        }
        return null;
      },

      // Core notebooks plugin cannot be disabled or uninstalled
      (ctx) => {
        if (
          (ctx.method === "PATCH" || ctx.method === "DELETE") &&
          ctx.pathname === "/v1/plugins/notebooks"
        ) {
          return {
            status: 403,
            body: {
              error: {
                code: "FORBIDDEN",
                message: "notebooks is a core plugin and cannot be disabled or uninstalled.",
              },
            },
          };
        }
        return null;
      },
    ];
  },

  resetRuntime: (ctx) => {
    seedControlState(ctx);
    resetStoreForToggle(ctx.toggles.notebookState, ctx.scenario);
  },

  installRuntime: (ctx) => {
    seedControlState(ctx);
    resetStoreForToggle(ctx.toggles.notebookState, ctx.scenario);

    const disposers: (() => void)[] = [];
    unregisterPlugin("notebooks");

    disposers.push(
      registerTab({
        id: "notebooks",
        label: "Notebooks",
        pluginName: "notebooks",
        icon: NotebookPenIcon,
        layout: "workbench",
        showInNav: true,
        render: (tabCtx) => <NotebooksWorkbench {...tabCtx} />,
      }),
    );

    disposers.push(
      registerSlot({
        id: "notebooks-machine-kernels",
        pluginName: "notebooks",
        slot: "compute.machine.detail",
        order: 40,
        render: (slotCtx) =>
          slotCtx.machine ? (
            <MachineDetailNotebookKernels
              machineId={slotCtx.machine.machineId}
              machineName={slotCtx.machine.name}
              navigate={slotCtx.navigate}
            />
          ) : null,
      }),
    );

    disposers.push(
      registerSlot({
        id: "notebooks-open-run",
        pluginName: "notebooks",
        slot: "run.header.action",
        order: 30,
        render: (slotCtx) => {
          const runObj = slotCtx.runContext?.run;
          const rId = slotCtx.runId ?? runObj?.runId;
          if (!rId) return null;
          const targetMachine = runObj?.mode === "hill_climb" ? "cpu-node-1" : "gpu-box-1";
          return (
            <P.DropdownMenuItem
              data-testid="menu-item-open-in-notebooks"
              onSelect={() => {
                const hash = `#/plugins/notebooks?run=${encodeURIComponent(rId)}&machine=${encodeURIComponent(targetMachine)}&new=1`;
                if (slotCtx.navigate) slotCtx.navigate(hash);
                else window.location.hash = hash;
              }}
              className="h-9 gap-2 rounded-none px-3.5 text-xs [&_svg]:size-3.5 [&_svg]:text-quiet"
            >
              <NotebookPenIcon aria-hidden="true" />
              <span>Open in Notebooks</span>
            </P.DropdownMenuItem>
          );
        },
      }),
    );

    return () => {
      for (const dispose of disposers) dispose();
      unregisterPlugin("notebooks");
    };
  },
};

export default phaseMock;
