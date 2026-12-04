import type { Tone } from "@iammrduncan/magnesium/parts";
import type { DeviceSignInState, ProviderCatalogEntry } from "@iammrduncan/magnesium/providers";
import type { InputOf, OutputOf, ThemeMeta } from "@thermite/core/api";
import { createThermiteClient, type ThermiteClient } from "@thermite/core/client";
import type {
  GitCheckMatchedCredential,
  GitCheckResult,
  GitCredentialKind,
  GitCredentialSummary,
  GitForge,
  GitTransport,
  MatchGitCredentialResult,
  ParsedGitRemote,
  ValidateGitRemoteResult,
} from "@thermite/core/git";
import type { DeviceInfo, ResourceAllocation } from "@thermite/core/machine";

export {
  hostsMatchWithAliases,
  matchGitCredential,
  normalizeGitHost,
  normalizePathPrefix,
  parseGitRemoteUrl,
  validateSafeRepoUrl,
} from "@thermite/core/git";
export type {
  AdvisorModelsConfig,
  AdvisorModelsConfigPatch,
  AdvisorRole,
  AttemptModelProvenance,
  BootstrapGoalSpec,
  BootstrapProposal,
  BootstrapStatus,
  ComputeMachineRef,
  ComputePoolValidationInput,
  ComputePoolValidationResult,
  ComputeRunRef,
  GuardMetric,
  GuardOp,
  MachineResourceAllocation,
  MetricDirection,
  MetricSpec,
  ModelApplyMode,
  ModelRole,
  ModelSpec,
  ReasoningEffort,
  RunBootstrapState,
  RunBriefingEntry,
  RunKbConfig,
  RunModelConfig,
  RunModelConfigPatch,
  RunStatus,
} from "@thermite/core/machine";
export {
  deviceMatchesPool,
  getAllocationForMachine,
  getMachineAllocations,
  isGpuDevicePool,
  machineMatchesDevicePool,
  resolveAdvisorModelSpec,
  resolveCombinerModelSpec,
  resolveRunModelSpec,
  resolveTeacherModelSpecs,
  validateComputePoolMatch,
} from "@thermite/core/machine";
export type {
  DeviceInfo,
  GitCheckMatchedCredential,
  GitCheckResult,
  GitCredentialKind,
  GitCredentialSummary,
  GitForge,
  GitTransport,
  MatchGitCredentialResult,
  ParsedGitRemote,
  ResourceAllocation,
  ThemeMeta,
  ValidateGitRemoteResult,
};

type S = string;
type B = boolean;
export type RunSummary = OutputOf<"runs.list">["runs"][number];
export type RunDetail = OutputOf<"runs.get">;
export type AttemptSummary = OutputOf<"attempts.list">["attempts"][number];
export type AttemptRow = AttemptSummary;
export type StartRunInput = InputOf<"runs.start">;
export type UpdateRunConfigInput = InputOf<"runs.update_config">;
export type ConfirmBootstrapInput = InputOf<"runs.confirm_bootstrap">;
export type ConfirmBootstrapResult = OutputOf<"runs.confirm_bootstrap">;
export type RetryBootstrapInput = InputOf<"runs.retry_bootstrap">;
export type RetryBootstrapResult = OutputOf<"runs.retry_bootstrap">;
export type BootstrapLogResult = Readonly<{ runId: S; entries: readonly LiveMessage[] }>;
export type NeedSummary = OutputOf<"needs.list">["needs"][number];
export type MachineSummary = OutputOf<"machines.list">["machines"][number];
export type KbCollection = OutputOf<"kb.collections_list">["collections"][number];
export type KbHit = OutputOf<"kb.search">["hits"][number];
export type KbItemDetail = OutputOf<"kb.item_get">["item"];
export type KbGrant = OutputOf<"kb.grants_list">["grants"][number];
export type PolicyGrant = OutputOf<"tokens.list">["grants"][number];
export type PluginSummary = OutputOf<"plugins.list">["plugins"][number];
export type PluginCatalogItem = NonNullable<OutputOf<"plugins.list">["available"]>[number];
export type PluginsListResult = OutputOf<"plugins.list">;
export type DryRunOut = OutputOf<"campaigns.dry_run">;
export type HealthInfo = { ok: B; version: S; natsUrl: S; wsFallbackUrl: S };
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
export type DemoLoginInfo = { username: S; password: S };
export type ProviderCatalogItem = ProviderCatalogEntry & { defaultModels?: readonly S[] };
export type ProviderRecord = OutputOf<"providers.list">["providers"][number];
export type ProviderModelOption = OutputOf<"providers.models">["models"][number];
export type ProviderModelsResult = OutputOf<"providers.models">;
export type UpdateProviderPatch = Omit<InputOf<"providers.update">, "providerId">;
export type ProviderTestResult = {
  ok: B;
  latencyMs: number;
  models?: Array<{ id: S; name?: S }>;
  error?: S;
};
export type ProviderSignInState = Readonly<
  DeviceSignInState & {
    kind: S;
    intervalMs?: number;
    supportsPasteFallback?: B;
    supportsDeviceFallback?: B;
  }
>;
export type ProviderSignInPollResult = Readonly<{
  status: "pending" | "done" | "error";
  signIn?: ProviderSignInState;
  provider?: ProviderRecord;
  error?: S;
}>;
export type ConnectProviderBody = {
  kind: S;
  name?: S;
  baseUrl?: S;
  apiKey?: S;
  serviceAccount?: S;
  config?: Record<S, unknown>;
};
export type OnboardingState = {
  step?: number;
  completed?: B;
  skippedProvider?: B;
  skippedCampaign?: B;
};
export type GitSettings = { mode?: "push" | "pr" | "tag" | "none"; remote?: S };
export type CreateGitCredentialInput = Readonly<{
  name: S;
  kind: GitCredentialKind;
  forge?: GitForge | null;
  host: S;
  pathPrefix?: S | null;
  username?: S | null;
  token?: S;
  privateKey?: S;
  passphrase?: S;
  generateSshKey?: B;
  knownHosts?: S | null;
  apiBase?: S | null;
  isDefault?: B;
}>;
export type UpdateGitCredentialInput = Readonly<{
  name?: S;
  forge?: GitForge | null;
  host?: S;
  pathPrefix?: S | null;
  username?: S | null;
  token?: S;
  privateKey?: S;
  passphrase?: S | null;
  knownHosts?: S | null;
  apiBase?: S | null;
  isDefault?: B;
}>;
export type TestGitCredentialInput = Readonly<{
  repoUrl: S;
  credentialId?: S;
  kind?: GitCredentialKind;
  forge?: GitForge | null;
  username?: S | null;
  token?: S;
  privateKey?: S;
  passphrase?: S;
  knownHosts?: S | null;
}>;
export type TestGitCredentialResult = Readonly<{
  ok: B;
  latencyMs: number;
  defaultBranch?: S;
  headCommit?: S;
  refCount?: number;
  error?: S;
}>;
export type LocalHostInfo = Readonly<{
  hostname: S;
  platform: S;
  arch: S;
  wallMode: "host" | "container";
  detectedAt?: S;
  devices: readonly DeviceInfo[];
}>;
export type LocalHostStatus = Readonly<{
  available: B;
  canConfigure: B;
  host?: LocalHostInfo;
  machine?: MachineSummary | null;
  allowedDevices: readonly S[] | null;
}>;
export type ConfigureLocalHostBody = Readonly<{
  name?: S;
  devices?: readonly S[] | null;
  wall?: "host" | "container";
}>;
export type ConfigureLocalHostResult = Readonly<{
  queued: true;
  requestId: S;
  devices: readonly S[] | null;
}>;
export type LiveMessage = { id: number; subject: S; data: unknown; at: S };
export type LiveStatus = "connecting" | "open" | "error";
export type CampaignListItem = Readonly<{
  campaignId: S;
  name: S;
  mode: S;
  repoUrl: S | null;
  gitCredentialId?: S | null;
  yaml: S;
  createdAt: S;
}>;
export type EventListItem = Readonly<{
  seq: number;
  at: number;
  type: S;
  runId: S | null;
  machineId: S | null;
  payload: Record<S, unknown>;
}>;
export type AttemptDiffResult = Readonly<{
  attemptId: S;
  runId: S;
  commitRef: S;
  parentRef: S | null;
  files: readonly S[];
  diffText: S;
}>;
export type RunDirectiveItem = NonNullable<RunDetail["directives"]>[number];
export type AddDirectiveInput = Readonly<{
  kind: "avoid" | "focus" | "constraint";
  instruction: S;
  laneId?: S;
  pathPattern?: S;
  condition?: S;
}>;

export const createAppClient = (): ThermiteClient =>
  createThermiteClient({
    baseUrl: window.location.origin,
    fetch: (u, init) => fetch(u, { ...init, credentials: "same-origin" }),
  });
export const errMsg = (e: unknown): S => (e instanceof Error ? e.message : String(e));

async function reqJson<T>(path: S, init?: RequestInit): Promise<T> {
  const headers = {
    accept: "application/json",
    ...(init?.body ? { "content-type": "application/json" } : {}),
    ...init?.headers,
  };
  const res = await fetch(path, { ...init, credentials: "same-origin", headers });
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

const post = <T>(path: S, body?: unknown) =>
  reqJson<T>(path, {
    method: "POST",
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

export const getHealth = () => reqJson<HealthInfo>("/v1/health");
export const getAuthStatus = () => reqJson<AuthStatus>("/v1/auth/status");
export const bootstrapOwner = (username: S, password: S) =>
  post<{ ownerId: S; username: S }>("/v1/auth/bootstrap", { username, password });
export const loginOwner = (username: S, password: S) =>
  post<{ ownerId: S; username: S }>("/v1/auth/login", { username, password });
export const logoutOwner = () => post<{ ok: true }>("/v1/auth/logout");
export const getOwnerProfile = () => reqJson<{ profile: OwnerProfile }>("/v1/auth/profile");
export const updateOwnerProfile = (body: UpdateOwnerProfileBody) =>
  reqJson<{ profile: OwnerProfile }>("/v1/auth/profile", {
    method: "PATCH",
    body: JSON.stringify(body),
  });
export const changeOwnerPassword = (currentPassword: S, newPassword: S) =>
  post<{ ok: true }>("/v1/auth/password", { currentPassword, newPassword });

/** Reads ONLY optional dev ownerLogin credentials; never reads or exposes any raw tokens. */
export async function getDevDemoLogin(): Promise<DemoLoginInfo | null> {
  try {
    const res = await fetch("/v1/dev/demo-tokens", { credentials: "same-origin" });
    if (!res.ok) return null;
    const d = (await res.json()) as { ownerLogin?: { username?: unknown; password?: unknown } };
    const [u, p] = [d?.ownerLogin?.username, d?.ownerLogin?.password];
    return typeof u === "string" && typeof p === "string" && u && p
      ? { username: u, password: p }
      : null;
  } catch {
    return null;
  }
}

export const getProviderCatalog = () =>
  reqJson<{ providers: ProviderCatalogItem[] }>("/v1/providers/catalog");
export const listProviders = () => reqJson<{ providers: ProviderRecord[] }>("/v1/providers");
export const listProviderModels = (id: S, refresh?: B) =>
  reqJson<ProviderModelsResult>(
    `/v1/providers/${encodeURIComponent(id)}/models${refresh ? "?refresh=1" : ""}`,
  );
export const updateProvider = (id: S, patch: UpdateProviderPatch) =>
  reqJson<{ provider: ProviderRecord }>(`/v1/providers/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
export const updateProviderEndpoint = (providerId: S, baseUrl: S) =>
  reqJson<{ provider: ProviderRecord }>(
    `/v1/providers/${encodeURIComponent(providerId)}/endpoint`,
    {
      method: "PATCH",
      body: JSON.stringify({ baseUrl }),
    },
  );
export const connectProvider = (body: ConnectProviderBody) =>
  post<{ provider: ProviderRecord }>("/v1/providers", body);
export const startProviderSignIn = (body: {
  kind: S;
  way?: "device" | "redirect" | "paste";
  name?: S;
  callbackOrigin?: S;
}) => post<{ signIn: ProviderSignInState }>("/v1/providers/signin/start", body);
export const pollProviderSignIn = (id: S) =>
  reqJson<ProviderSignInPollResult>(`/v1/providers/signin/${encodeURIComponent(id)}`);
export const finishProviderSignIn = (id: S, code: S) =>
  post<{ status: "done"; provider: ProviderRecord }>(
    `/v1/providers/signin/${encodeURIComponent(id)}/finish`,
    { code },
  );
export const cancelProviderSignIn = (id: S) =>
  reqJson<{ cancelled: true }>(`/v1/providers/signin/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
export const testProvider = (body: { providerId?: S; kind: S; baseUrl?: S; apiKey?: S }) =>
  post<ProviderTestResult>("/v1/providers/test", body);
export const removeProvider = (id: S) =>
  reqJson<{ providerId: S; removed: true }>(`/v1/providers/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
export const listGitCredentials = () =>
  reqJson<{ credentials: GitCredentialSummary[] }>("/v1/git/credentials");
export const createGitCredential = (input: CreateGitCredentialInput) =>
  post<{ credential: GitCredentialSummary }>("/v1/git/credentials", input);
export const updateGitCredential = (id: S, patch: UpdateGitCredentialInput) =>
  reqJson<{ credential: GitCredentialSummary }>(`/v1/git/credentials/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
export const deleteGitCredential = (id: S) =>
  reqJson<{ deleted: true; id: S }>(`/v1/git/credentials/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
export const testGitCredential = (input: TestGitCredentialInput) =>
  post<TestGitCredentialResult>("/v1/git/credentials/test", input);
export const getMatmulSample = () => reqJson<{ name: S; yaml: S }>("/v1/samples/matmul-cpu");
export const getLocalHost = () => reqJson<LocalHostStatus>("/v1/machines/local-host");
export const configureLocalHost = (body: ConfigureLocalHostBody = {}) =>
  post<ConfigureLocalHostResult>("/v1/machines/local-host/configure", body);
export const reverifyMachine = (machineId: S) =>
  post<{ queued: true; machineId: S }>(`/v1/machines/${encodeURIComponent(machineId)}/reverify`);
export const listCampaigns = () => reqJson<{ campaigns: CampaignListItem[] }>("/v1/campaigns");
export const listEvents = (params?: { runId?: S; type?: S; sinceSeq?: number; limit?: number }) => {
  const sp = new URLSearchParams();
  if (params?.runId) sp.set("runId", params.runId);
  if (params?.type) sp.set("type", params.type);
  if (params?.sinceSeq !== undefined) sp.set("sinceSeq", String(params.sinceSeq));
  if (params?.limit !== undefined) sp.set("limit", String(params.limit));
  const qs = sp.toString();
  return reqJson<{ events: EventListItem[] }>(`/v1/events${qs ? `?${qs}` : ""}`);
};
export const getAttemptDiff = (runId: S, attemptId: S) =>
  reqJson<AttemptDiffResult>(
    `/v1/runs/${encodeURIComponent(runId)}/attempts/${encodeURIComponent(attemptId)}/diff`,
  );
export const addRunDirective = (runId: S, body: AddDirectiveInput) =>
  post<{ runId: S; directives: RunDirectiveItem[] }>(
    `/v1/runs/${encodeURIComponent(runId)}/directives`,
    { action: "add", ...body },
  );
export const removeRunDirective = (runId: S, directiveId: S) =>
  post<{ runId: S; directives: RunDirectiveItem[] }>(
    `/v1/runs/${encodeURIComponent(runId)}/directives`,
    { action: "remove", directiveId },
  );
export const confirmBootstrap = (runId: S, body?: Omit<ConfirmBootstrapInput, "runId">) =>
  post<ConfirmBootstrapResult>(
    `/v1/runs/${encodeURIComponent(runId)}/bootstrap/confirm`,
    body ?? {},
  );
export const retryBootstrap = (runId: S, body?: Omit<RetryBootstrapInput, "runId">) =>
  post<RetryBootstrapResult>(`/v1/runs/${encodeURIComponent(runId)}/bootstrap/retry`, body ?? {});
export const getBootstrapLog = (runId: S) =>
  reqJson<BootstrapLogResult>(`/v1/runs/${encodeURIComponent(runId)}/bootstrap/log`);
export const getKbItem = (itemId: S | number) =>
  reqJson<OutputOf<"kb.item_get">>(`/v1/kb/items/${encodeURIComponent(String(itemId))}`);
export const listKbGrants = (params?: InputOf<"kb.grants_list">) => {
  const sp = new URLSearchParams();
  if (params?.granteeCollection) sp.set("granteeCollection", params.granteeCollection);
  if (params?.targetCollection) sp.set("targetCollection", params.targetCollection);
  const qs = sp.toString();
  return reqJson<OutputOf<"kb.grants_list">>(`/v1/kb/grants${qs ? `?${qs}` : ""}`);
};
export const grantKbCollection = (granteeCollection: S, targetCollection: S) =>
  post<OutputOf<"kb.grant_create">>("/v1/kb/grants", { granteeCollection, targetCollection });
export const revokeKbGrant = (granteeCollection: S, targetCollection: S) => {
  const sp = new URLSearchParams({ granteeCollection, targetCollection });
  return reqJson<OutputOf<"kb.grant_revoke">>(`/v1/kb/grants?${sp.toString()}`, {
    method: "DELETE",
  });
};
export const setPluginEnabled = (name: S, enabled: B) =>
  reqJson<OutputOf<"plugins.set_enabled">>(`/v1/plugins/${encodeURIComponent(name)}`, {
    method: "PATCH",
    body: JSON.stringify({ enabled }),
  });

function normalizeIsoTimestamp(raw: unknown): S {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    const d = new Date(raw);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  if (typeof raw === "string" && raw.trim()) {
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) {
      const d = new Date(Number(trimmed));
      if (!Number.isNaN(d.getTime())) return d.toISOString();
    }
    return trimmed;
  }
  return new Date().toISOString();
}

let liveSeq = 0;
export function subscribeRunLive(
  runId: S,
  onEvent: (m: LiveMessage) => void,
  onStatus: (s: LiveStatus) => void,
): () => void {
  onStatus("connecting");
  const es = new EventSource(`/v1/runs/${encodeURIComponent(runId)}/live`);
  es.addEventListener("connected", () => onStatus("open"));
  es.addEventListener("live", (ev) => {
    const raw = (ev as MessageEvent<S>).data;
    try {
      const p = JSON.parse(raw) as { subject?: unknown; data?: unknown; at?: unknown };
      onEvent({
        id: ++liveSeq,
        subject: typeof p.subject === "string" ? p.subject : "live",
        data: p.data,
        at: normalizeIsoTimestamp(p.at),
      });
    } catch {
      onEvent({ id: ++liveSeq, subject: "live", data: raw, at: new Date().toISOString() });
    }
  });
  es.onerror = () => onStatus("error");
  return () => es.close();
}

export const isOpenRun = (run: Pick<RunSummary, "status">): B =>
  run.status === "bootstrapping" ||
  run.status === "awaiting_confirmation" ||
  run.status === "running" ||
  run.status === "paused";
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
