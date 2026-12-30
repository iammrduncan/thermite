import type { Tone } from "@iammrduncan/magnesium/parts";
import type { InputOf, OutputOf } from "@thermite/core/api";
import { type CallOptions, createThermiteClient, type ThermiteClient } from "@thermite/core/client";
import type { DeviceInfo, NeedResolution, ResourceAllocation } from "@thermite/core/machine";
import type { PolicyGrant as CorePolicyGrant } from "@thermite/core/policy";
import {
  getClientQueryCache,
  invalidateActiveQueryTags,
  invalidateClientQueries,
  stableQueryKey,
} from "./query-cache.ts";

export type { CorePolicyGrant, NeedResolution };
export { invalidateActiveQueryTags, invalidateClientQueries, stableQueryKey };

type S = string;
type B = boolean;

export const DEFAULT_CLIENT_TIMEOUT_MS = 30_000;
export const RUNS_SWR_MS = 4_000;
export const NEEDS_SWR_MS = 4_000;
export const MACHINES_SWR_MS = 5_000;
export const METADATA_SWR_MS = 30_000;
export const CATALOG_SWR_MS = 120_000;

export type RunSummary = OutputOf<"runs.list">["runs"][number];
export type RunDetail = OutputOf<"runs.get">;
export type AuthMe = Readonly<{ principalId: S; grant: CorePolicyGrant }>;
export type NeedSummary = OutputOf<"needs.list">["needs"][number];
export type MachineSummary = OutputOf<"machines.list">["machines"][number];
export type PluginSummary = OutputOf<"plugins.list">["plugins"][number];
export type PluginCatalogItem = NonNullable<OutputOf<"plugins.list">["available"]>[number];
export type ListPluginsInput = InputOf<"plugins.list">;
export type PluginsListResult = OutputOf<"plugins.list">;
export type ProviderRecord = OutputOf<"providers.list">["providers"][number];
export type SetRunArchivedResult = OutputOf<"runs.archive">;
export type SettingsResult = OutputOf<"settings.get">;
export type UpdateSettingsInput = InputOf<"settings.update">;

export type AuthStatus = {
  hasOwner: B;
  authenticated: B;
  username?: S;
  displayName?: S;
  avatarUrl?: S | null;
  principalId?: S;
  noAuthLoopback: B;
};
export type OwnerProfile = Readonly<{
  ownerId: S;
  username: S;
  displayName: S | null;
  avatarUrl: S | null;
  createdAt: S;
  updatedAt: S;
}>;
export type UpdateOwnerProfileBody = Readonly<{
  username?: S;
  displayName?: S | null;
  avatarUrl?: S | null;
}>;
export type OnboardingState = {
  step?: number;
  completed?: B;
  skippedProvider?: B;
  skippedCampaign?: B;
};
export type EventListItem = Readonly<{
  seq: number;
  at: number;
  type: S;
  runId: S | null;
  machineId: S | null;
  payload: Record<S, unknown>;
}>;

export type CachedCallOpts = Readonly<{
  signal?: AbortSignal;
  force?: B;
  staleTimeMs?: number;
}>;

let singletonClient: ThermiteClient | null = null;
let singletonFetchRef: typeof globalThis.fetch | null = null;
let singletonOrigin: string | null = null;

function resolveAppOrigin(): string {
  return typeof window !== "undefined" &&
    window.location.origin &&
    window.location.origin !== "null"
    ? window.location.origin
    : "";
}

export const createAppClient = (): ThermiteClient => {
  const origin = resolveAppOrigin();
  if (singletonClient && singletonFetchRef === globalThis.fetch && singletonOrigin === origin) {
    return singletonClient;
  }
  singletonFetchRef = globalThis.fetch;
  singletonOrigin = origin;
  singletonClient = createThermiteClient({
    baseUrl: origin,
    timeoutMs: DEFAULT_CLIENT_TIMEOUT_MS,
    fetch: (u, init) => globalThis.fetch(u, { ...init, credentials: "same-origin" }),
  });
  return singletonClient;
};

export const getAppClient = createAppClient;
export const errMsg = (e: unknown): S => (e instanceof Error ? e.message : String(e));

export function withDefaultTimeout(
  signal?: AbortSignal | null,
  timeoutMs = DEFAULT_CLIENT_TIMEOUT_MS,
): AbortSignal | undefined {
  const timeoutSignal =
    typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
      ? AbortSignal.timeout(timeoutMs)
      : undefined;
  if (signal && timeoutSignal) {
    return typeof AbortSignal.any === "function"
      ? AbortSignal.any([signal, timeoutSignal])
      : signal;
  }
  return signal ?? timeoutSignal;
}

export async function reqJson<T>(path: S, init?: RequestInit): Promise<T> {
  const headers = {
    accept: "application/json",
    ...(init?.body ? { "content-type": "application/json" } : {}),
    ...init?.headers,
  };
  const signal = withDefaultTimeout(init?.signal);
  const res = await fetch(path, {
    ...init,
    credentials: "same-origin",
    headers,
    ...(signal ? { signal } : {}),
  });
  const text = await res.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { message: text };
    }
  }
  if (!res.ok) {
    const r = data && typeof data === "object" ? (data as Record<S, unknown>) : {};
    const inner = r.error && typeof r.error === "object" ? (r.error as Record<S, unknown>) : r;
    throw new Error(
      typeof inner.message === "string" && inner.message ? inner.message : `HTTP ${res.status}`,
    );
  }
  return data as T;
}

export const postJson = <T>(path: S, body?: unknown) =>
  reqJson<T>(path, {
    method: "POST",
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

export const getAuthStatus = () => reqJson<AuthStatus>("/v1/auth/status");
export const getAuthMe = () => reqJson<AuthMe>("/v1/auth/me");
export const logoutOwner = () => postJson<{ ok: true }>("/v1/auth/logout");

const RUNS_CACHE_KEYS = [
  stableQueryKey("runs.list", { archived: false, includeCost: false }),
  stableQueryKey("runs.list", { archived: false }),
  stableQueryKey("runs.list", { includeCost: false }),
  stableQueryKey("runs.list", {}),
] as const;

/** Looks up a cached `RunSummary` from recent `runs.list` responses for instant RunView header paint. */
export function peekCachedRunSummary(client: ThermiteClient, runId: S): RunSummary | undefined {
  const cache = getClientQueryCache(client);
  for (const key of RUNS_CACHE_KEYS) {
    const hit = cache.peek<OutputOf<"runs.list">>(key);
    const match = hit?.runs.find((r) => r.runId === runId);
    if (match) return match;
  }
  return undefined;
}

export function listRuns(
  client: ThermiteClient,
  input: InputOf<"runs.list"> = {},
  opts?: CachedCallOpts,
): Promise<OutputOf<"runs.list">> {
  const cache = getClientQueryCache(client);
  const key = stableQueryKey("runs.list", input);
  return cache.fetch(key, (signal) => client.call("runs.list", input, { signal }), {
    staleTimeMs: opts?.staleTimeMs ?? RUNS_SWR_MS,
    tags: ["runs"],
    retries: 2,
    ...(opts?.signal ? { signal: opts.signal } : {}),
    ...(opts?.force ? { force: true } : {}),
  });
}

export function getRun(
  client: ThermiteClient,
  runId: S,
  opts?: Readonly<{ view?: "summary" | "full"; signal?: AbortSignal; force?: B }>,
): Promise<RunDetail> {
  const input: InputOf<"runs.get"> =
    opts?.view !== undefined ? { runId, view: opts.view } : { runId };
  const callOpts: CallOptions | undefined = opts?.signal ? { signal: opts.signal } : undefined;
  return getClientQueryCache(client).fetch(
    stableQueryKey("runs.get", input),
    (signal) => client.call("runs.get", input, callOpts ? { ...callOpts, signal } : { signal }),
    {
      staleTimeMs: 0,
      tags: ["runs", `run:${runId}`],
      retries: 2,
      ...(opts?.signal ? { signal: opts.signal } : {}),
      ...(opts?.force ? { force: true } : {}),
    },
  );
}

export function listNeeds(
  client: ThermiteClient,
  input: InputOf<"needs.list"> = {},
  opts?: CachedCallOpts,
): Promise<OutputOf<"needs.list">> {
  const cache = getClientQueryCache(client);
  const key = stableQueryKey("needs.list", input);
  return cache.fetch(key, (signal) => client.call("needs.list", input, { signal }), {
    staleTimeMs: opts?.staleTimeMs ?? NEEDS_SWR_MS,
    tags: ["needs", ...(input.runId ? [`run:${input.runId}`] : [])],
    retries: 2,
    ...(opts?.signal ? { signal: opts.signal } : {}),
    ...(opts?.force ? { force: true } : {}),
  });
}

export function listMachines(
  client: ThermiteClient,
  input: InputOf<"machines.list"> = {},
  opts?: CachedCallOpts,
): Promise<OutputOf<"machines.list">> {
  return getClientQueryCache(client).fetch(
    stableQueryKey("machines.list", input),
    (signal) => client.call("machines.list", input, { signal }),
    {
      staleTimeMs: opts?.staleTimeMs ?? MACHINES_SWR_MS,
      tags: ["machines"],
      retries: 2,
      ...(opts?.signal ? { signal: opts.signal } : {}),
      ...(opts?.force ? { force: true } : {}),
    },
  );
}

export function setRunArchived(
  client: ThermiteClient,
  runId: S,
  archived: B,
): Promise<SetRunArchivedResult> {
  return client.call(archived ? "runs.archive" : "runs.unarchive", { runId }).then((res) => {
    invalidateClientQueries(client, ["runs", `run:${runId}`]);
    invalidateActiveQueryTags(["runs", `run:${runId}`]);
    return res;
  });
}

export const listProviders = (opts?: CachedCallOpts, client: ThermiteClient = createAppClient()) =>
  getClientQueryCache(client).fetch(
    "providers.list",
    (signal) => client.call("providers.list", {}, { signal }),
    {
      staleTimeMs: opts?.staleTimeMs ?? METADATA_SWR_MS,
      tags: ["providers"],
      retries: 2,
      ...(opts?.signal ? { signal: opts.signal } : {}),
      ...(opts?.force ? { force: true } : {}),
    },
  );

export const listEvents = (
  params?: {
    runId?: S;
    type?: S;
    sinceSeq?: number;
    limit?: number;
  },
  client: ThermiteClient = createAppClient(),
  opts?: CallOptions,
): Promise<{ events: EventListItem[] }> =>
  client.call(
    "events.list",
    {
      ...(params?.runId ? { runId: params.runId } : {}),
      ...(params?.type ? { type: params.type } : {}),
      ...(params?.sinceSeq !== undefined ? { sinceSeq: params.sinceSeq } : {}),
      ...(params?.limit !== undefined ? { limit: params.limit } : {}),
    },
    opts,
  );

export const listPlugins = (
  client: ThermiteClient = createAppClient(),
  input: ListPluginsInput = {},
  opts?: CachedCallOpts,
): Promise<PluginsListResult> =>
  getClientQueryCache(client).fetch(
    stableQueryKey("plugins.list", input),
    (signal) => client.call("plugins.list", input, { signal }),
    {
      staleTimeMs: opts?.staleTimeMs ?? METADATA_SWR_MS,
      tags: ["plugins"],
      retries: 2,
      ...(opts?.signal ? { signal: opts.signal } : {}),
      ...(opts?.force ? { force: true } : {}),
    },
  );

export const getSettings = (
  section?: S,
  client: ThermiteClient = createAppClient(),
  opts?: CachedCallOpts,
): Promise<SettingsResult> =>
  getClientQueryCache(client).fetch(
    stableQueryKey("settings.get", section !== undefined ? { section } : {}),
    (signal) => client.call("settings.get", section !== undefined ? { section } : {}, { signal }),
    {
      staleTimeMs: opts?.staleTimeMs ?? METADATA_SWR_MS,
      tags: ["settings", ...(section ? [`settings:${section}`] : [])],
      retries: 2,
      ...(opts?.signal ? { signal: opts.signal } : {}),
      ...(opts?.force ? { force: true } : {}),
    },
  );

export const isOpenRun = (run: Pick<RunSummary, "status">): B =>
  run.status === "bootstrapping" ||
  run.status === "awaiting_confirmation" ||
  run.status === "running" ||
  run.status === "paused";

export type NeedActionLook = "plain" | "main" | "red";
export type NeedActionSpec = Readonly<{
  resolution: NeedResolution;
  label: S;
  look: NeedActionLook;
  description?: S;
}>;

/**
 * Context-specific NeedCard resolution actions matching `need.kind` (Subtraction #8 / GOAL-21).
 * Never emits one-size-fits-all buttons across unrelated Need kinds.
 */
export function getNeedResolutionActions(
  kind: S,
  opts?: Readonly<{ goalId?: S; advisory?: boolean }>,
): readonly NeedActionSpec[] {
  switch (kind) {
    case "worker_blocked":
      if (opts?.advisory) {
        return opts.goalId
          ? [
              { resolution: "override", label: "Redirect lane to other goal", look: "plain" },
              { resolution: "dismiss", label: "Acknowledge", look: "main" },
            ]
          : [{ resolution: "dismiss", label: "Acknowledge", look: "main" }];
      }
      return opts?.goalId
        ? [
            { resolution: "dismiss", label: "Dismiss", look: "plain" },
            { resolution: "override", label: "Redirect lane to other goal", look: "plain" },
            { resolution: "resume", label: "Resolve & resume lane", look: "main" },
          ]
        : [
            { resolution: "dismiss", label: "Dismiss", look: "plain" },
            { resolution: "resume", label: "Resolve & resume lane", look: "main" },
          ];
    case "build_loop":
    case "goal_stalled":
      return [
        { resolution: "override", label: "Override", look: "plain" },
        { resolution: "resume", label: "Resume lane", look: "main" },
      ];
    case "audit_hold":
      return [
        {
          resolution: "decline",
          label: "Decline attempt & continue",
          look: "red",
          description:
            "Agree with the Auditor, reject this candidate attempt, and resume the lane to fix the finding.",
        },
        {
          resolution: "approve",
          label: "Override hold & allow attempt",
          look: "main",
          description:
            "Override the Auditor hold, release this attempt to judged (ready to promote), and resume the lane.",
        },
      ];
    case "audit_timeout":
      return [
        {
          resolution: "decline",
          label: "Decline attempt & continue",
          look: "red",
          description: "Reject this unaudited candidate attempt and resume the lane.",
        },
        {
          resolution: "approve",
          label: "Allow attempt (skip audit)",
          look: "main",
          description:
            "Override the Auditor timeout, release this attempt to judged (ready to promote), and resume the lane.",
        },
      ];
    case "approval":
      return [
        {
          resolution: "decline",
          label: "Decline attempt",
          look: "red",
          description: "Reject this candidate attempt so it will not be promoted.",
        },
        {
          resolution: "approve",
          label: "Approve attempt",
          look: "main",
          description: "Approve this candidate attempt and release it for promotion.",
        },
      ];
    case "research_question_proposal":
      return [
        { resolution: "dismiss", label: "Dismiss", look: "plain" },
        { resolution: "approve", label: "Add to research", look: "main" },
      ];
    case "research_oscillation":
      return [
        {
          resolution: "dismiss",
          label: "Accept grade & settle",
          look: "plain",
          description:
            "Mark this question settled at its current Judge grade so remaining questions or final synthesis can proceed.",
        },
        {
          resolution: "resume",
          label: "Keep researching",
          look: "main",
          description:
            "Reset the oscillation streak and keep researching this question without wrapping up.",
        },
      ];
    case "infra_paused":
      return [
        { resolution: "dismiss", label: "Dismiss", look: "plain" },
        { resolution: "resume", label: "Resume run", look: "main" },
      ];
    default:
      return [{ resolution: "dismiss", label: "Dismiss", look: "plain" }];
  }
}

export const runTone = (s: S): Tone =>
  s === "running" || s === "bootstrapping"
    ? "working"
    : s === "completed"
      ? "good"
      : s === "paused" || s === "awaiting_confirmation"
        ? "needs"
        : "none";

export const machineTone = (s: S): Tone =>
  s === "online" ? "good" : s === "draining" ? "needs" : s === "offline" ? "wrong" : "none";

export function formatRelativeAge(iso?: S | number): S {
  if (iso === undefined || iso === null || iso === "") return "";
  const ms = typeof iso === "number" ? iso : Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const diffSec = Math.floor((Date.now() - ms) / 1000);
  if (diffSec < 5) return "just now";
  if (diffSec < 60) return `${diffSec}s ago`;
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

export const formatBytes = (b?: number): S =>
  !b || b <= 0
    ? ""
    : b >= 1024 ** 3
      ? `${(b / 1024 ** 3).toFixed(1)} GiB`
      : `${Math.round(b / 1024 ** 2)} MiB`;

export const formatMemoryMb = (mb?: number): S => {
  if (!mb || !Number.isFinite(mb) || mb <= 0) return "";
  if (mb >= 1024) {
    const gib = mb / 1024;
    const rounded = Math.round(gib);
    return Math.abs(gib - rounded) < 0.05 ? `${rounded} GiB` : `${gib.toFixed(1)} GiB`;
  }
  return `${Math.round(mb)} MiB`;
};

export type GpuDeviceSummary = Readonly<{
  id: S;
  kind: S;
  name: S;
  memoryBytes: number;
}>;

export type MachineResourceSummary = Readonly<{
  cpuCores: number;
  ramBytes: number;
  gpus: readonly GpuDeviceSummary[];
  totalGpuVramBytes: number;
}>;

const CPU_CORES_RE = /\((\d+)\s+cores?\)/i;

function extractCpuCores(device: DeviceInfo): number {
  if (
    typeof device.cpuCores === "number" &&
    Number.isFinite(device.cpuCores) &&
    device.cpuCores > 0
  ) {
    return Math.round(device.cpuCores);
  }
  const match = CPU_CORES_RE.exec(device.name);
  if (!match?.[1]) return 0;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

export function summarizeMachineResources(devices: readonly DeviceInfo[]): MachineResourceSummary {
  let cpuCores = 0;
  let ramBytes = 0;
  const gpus: GpuDeviceSummary[] = [];
  let totalGpuVramBytes = 0;

  for (const d of devices) {
    const isGpu = d.kind !== "cpu" || Boolean(d.capabilities?.includes("gpu"));
    if (isGpu) {
      const memoryBytes =
        typeof d.memoryBytes === "number" && Number.isFinite(d.memoryBytes) && d.memoryBytes > 0
          ? d.memoryBytes
          : 0;
      gpus.push({ id: d.id, kind: d.kind, name: d.name, memoryBytes });
      totalGpuVramBytes += memoryBytes;
    } else {
      cpuCores += extractCpuCores(d);
      const memoryBytes =
        typeof d.memoryBytes === "number" && Number.isFinite(d.memoryBytes) && d.memoryBytes > 0
          ? d.memoryBytes
          : 0;
      if (memoryBytes > ramBytes) ramBytes = memoryBytes;
    }
  }

  return { cpuCores, ramBytes, gpus, totalGpuVramBytes };
}

export function formatMachineResources(summary: MachineResourceSummary): S {
  const parts: S[] = [];
  if (summary.cpuCores > 0) {
    parts.push(`${summary.cpuCores} ${summary.cpuCores === 1 ? "CPU core" : "CPU cores"}`);
  }
  if (summary.ramBytes > 0) {
    parts.push(`${formatBytes(summary.ramBytes)} RAM`);
  }
  if (summary.gpus.length > 0) {
    const gpuLabel = `${summary.gpus.length} ${summary.gpus.length === 1 ? "GPU" : "GPUs"}`;
    const vram =
      summary.totalGpuVramBytes > 0 ? formatMemoryMb(summary.totalGpuVramBytes / 1024 ** 2) : "";
    parts.push(vram ? `${gpuLabel} (${vram} VRAM)` : gpuLabel);
  }
  return parts.join(" · ");
}

function formatAllocationSlice(
  cpuCores?: number,
  memoryMb?: number,
  gpuCount?: number,
  gpuMemoryMb?: number,
): S[] {
  const parts: S[] = [];
  if (typeof cpuCores === "number" && Number.isFinite(cpuCores) && cpuCores > 0) {
    const cores = Number.isInteger(cpuCores) ? cpuCores : Number(cpuCores.toFixed(1));
    parts.push(`${cores} ${cores === 1 ? "CPU core" : "CPU cores"}`);
  }
  if (typeof memoryMb === "number" && Number.isFinite(memoryMb) && memoryMb > 0) {
    parts.push(`${formatMemoryMb(memoryMb)} RAM`);
  }
  if (typeof gpuCount === "number" && Number.isFinite(gpuCount) && gpuCount > 0) {
    const gpuLabel = `${gpuCount} ${gpuCount === 1 ? "GPU" : "GPUs"}`;
    const vram =
      typeof gpuMemoryMb === "number" && Number.isFinite(gpuMemoryMb) && gpuMemoryMb > 0
        ? formatMemoryMb(gpuMemoryMb)
        : "";
    parts.push(vram ? `${gpuLabel} (${vram} VRAM)` : gpuLabel);
  } else if (typeof gpuMemoryMb === "number" && Number.isFinite(gpuMemoryMb) && gpuMemoryMb > 0) {
    parts.push(`${formatMemoryMb(gpuMemoryMb)} VRAM`);
  }
  return parts;
}

export function formatResourceAllocation(res?: ResourceAllocation | null): S {
  if (!res) return "";
  if (res.pools && res.pools.length > 0) {
    let cpuCores = 0;
    let memoryMb = 0;
    let gpuShare = 0;
    let gpuMemoryMb = 0;
    for (const p of res.pools) {
      if (typeof p.cpuCores === "number" && Number.isFinite(p.cpuCores) && p.cpuCores > 0)
        cpuCores += p.cpuCores;
      if (typeof p.memoryMb === "number" && Number.isFinite(p.memoryMb) && p.memoryMb > 0)
        memoryMb += p.memoryMb;
      if (p.devices?.length) {
        for (const d of p.devices) {
          const share = d.gpuMilliShare !== undefined ? d.gpuMilliShare / 1000 : (d.gpuShare ?? 1);
          if (Number.isFinite(share) && share > 0) gpuShare += share;
          if (
            typeof d.gpuMemoryMb === "number" &&
            Number.isFinite(d.gpuMemoryMb) &&
            d.gpuMemoryMb > 0
          ) {
            gpuMemoryMb += d.gpuMemoryMb;
          }
        }
      } else if (typeof p.gpuShare === "number" && Number.isFinite(p.gpuShare) && p.gpuShare > 0) {
        gpuShare += p.gpuShare;
      } else if (p.deviceIds?.length) {
        gpuShare += p.deviceIds.length;
      }
      if (
        typeof p.gpuMemoryMb === "number" &&
        Number.isFinite(p.gpuMemoryMb) &&
        p.gpuMemoryMb > 0
      ) {
        gpuMemoryMb += p.gpuMemoryMb;
      }
    }
    const parts: S[] = [`${res.pools.length} ${res.pools.length === 1 ? "pool" : "pools"}`];
    if (gpuShare > 0) {
      const shareFmt = Number.isInteger(gpuShare) ? String(gpuShare) : gpuShare.toFixed(2);
      parts.push(`${shareFmt} GPU`);
    }
    if (cpuCores > 0) {
      const cores = Number.isInteger(cpuCores) ? cpuCores : Number(cpuCores.toFixed(1));
      parts.push(`${cores} ${cores === 1 ? "CPU core" : "CPU cores"}`);
    }
    if (memoryMb > 0) parts.push(`${formatMemoryMb(memoryMb)} RAM`);
    if (gpuMemoryMb > 0) parts.push(`${formatMemoryMb(gpuMemoryMb)} VRAM`);
    return parts.join(" · ");
  }
  if (res.machines && res.machines.length > 0) {
    let cpuCores = 0;
    let memoryMb = 0;
    let gpuCount = 0;
    let gpuMemoryMb = 0;
    for (const m of res.machines) {
      if (typeof m.cpuCores === "number" && Number.isFinite(m.cpuCores) && m.cpuCores > 0)
        cpuCores += m.cpuCores;
      if (typeof m.memoryMb === "number" && Number.isFinite(m.memoryMb) && m.memoryMb > 0)
        memoryMb += m.memoryMb;
      if (typeof m.gpuCount === "number" && Number.isFinite(m.gpuCount) && m.gpuCount > 0)
        gpuCount += m.gpuCount;
      if (typeof m.gpuMemoryMb === "number" && Number.isFinite(m.gpuMemoryMb) && m.gpuMemoryMb > 0)
        gpuMemoryMb += m.gpuMemoryMb;
    }
    const parts = formatAllocationSlice(cpuCores, memoryMb, gpuCount, gpuMemoryMb);
    if (res.machines.length > 1) {
      parts.unshift(`${res.machines.length} machines`);
    }
    return parts.join(" · ");
  }
  return formatAllocationSlice(res.cpuCores, res.memoryMb, res.gpuCount, res.gpuMemoryMb).join(
    " · ",
  );
}
