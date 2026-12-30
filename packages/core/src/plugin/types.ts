import type { CoreActionName, InputOf, OutputOf, PluginActionBinding } from "../api/index.ts";
import {
  type ArtifactStorageTarget,
  type AttemptState,
  type CampaignRuntimeMount,
  type DeviceInfo,
  type DeviceTelemetry,
  type DomainEvent,
  type ExternalMachineLease,
  type FractionalCapabilities,
  type GpuIsolationMode,
  type JobOutcome,
  type JobState,
  type MachineArtifactSource,
  type ModeRuntimePolicy,
  type ModeRuntimeRequirements,
  type PoolIsolationPreference,
  type RunMode,
  type RunState,
  type RuntimePrepareArtifactStage,
  resolveModeRuntimeRequirements,
  type Verdict,
} from "../machine/index.ts";
import type { Capability, PolicyGrant } from "../policy/index.ts";
import type { AgentRoleExtension } from "./agent-extensions.ts";
import type { AuthProvider } from "./auth.ts";
import type { HarnessPlugin, HarnessTool } from "./harness.ts";
import type { PluginHookEvent, PluginHookHandler, PluginHookOptions } from "./hooks.ts";
import type { KbPluginHooks } from "./kb.ts";
import type { EventReactorHandle, EventReactorSpec } from "./reactors.ts";
import type { DeviceSocketMount, ReadOnlyMount, WallBoundary, WallPlugin } from "./wall.ts";

export type {
  DeviceInfo,
  DeviceSocketMount,
  ExternalMachineLease,
  FractionalCapabilities,
  GpuIsolationMode,
  ModeRuntimePolicy,
  ModeRuntimeRequirements,
  PoolIsolationPreference,
};
export { resolveModeRuntimeRequirements };

type P<X> = Promise<X>;
type R<X> = Readonly<X>;
type Row = Record<string, unknown>;
type StrMap = R<Record<string, string>>;
type NumMap = R<Record<string, number>>;
type Strs = readonly string[];
type IdVer = R<{ id: string; version: string }>;
type Cleanup = () => void | P<void>;
export type RouteAuthMeta = R<{
  principalId: string;
  role?: string;
  authMethod?: string;
  viaWebPairing?: boolean;
}>;
type Rq1 = { method: string; path: string; headers: StrMap; query: StrMap };
export type RouteReq = Rq1 & {
  params?: StrMap;
  body?: unknown;
  signal: AbortSignal;
  auth?: RouteAuthMeta;
  grant?: PolicyGrant;
};
export type RouteRes = { status: number; headers?: StrMap; body?: unknown };
type Bytes = string | Uint8Array;
type Sock1 = { send(d: Bytes): void; close(code?: number, reason?: string): void };
export type Sock = Sock1 & {
  onMessage(cb: (d: Bytes) => void): void;
  onClose(cb: () => void): void;
};
export type SockReq = {
  path: string;
  headers: StrMap;
  signal: AbortSignal;
  params?: StrMap;
  query?: StrMap;
  auth?: RouteAuthMeta;
  grant?: PolicyGrant;
  hasCapability?: (cap: Capability) => boolean;
  subprotocol?: string;
};
type Ms1 = { jobId: string; deviceIds: Strs; workDir: string };
type MeasSpec = Ms1 & { command: Strs; timeoutMs?: number };
type MeasRes = { ok: boolean; metrics?: NumMap; exitCode?: number | null };
export type DeviceRuntimeHints = R<{
  baseImages?: Strs;
  defaultTmpfsMb?: number;
  defaultMaxProcs?: number;
  notes?: string;
}>;
export type DeviceAllocateOptions = R<{
  milliShare?: number;
  memoryLimitMb?: number;
  isolationPreference?: PoolIsolationPreference;
  jobKind?: string;
  exclusive?: boolean;
}>;
export type DeviceAllocation = R<{
  deviceIds: Strs;
  env: StrMap;
  containerDevices?: Strs;
  containerGroups?: Strs;
  readOnlyMounts?: readonly ReadOnlyMount[];
  deviceSocketMounts?: readonly DeviceSocketMount[];
  isolationMode?: GpuIsolationMode;
  isolationNotice?: string;
  release(): P<void>;
}>;
export type DeviceSelfTestContext = R<{
  wallId: string;
  wallBoundary: WallBoundary;
  containerEngine?: "podman" | "docker";
}>;
export type DeviceSelfTestReport = R<{
  ok: boolean;
  devicePluginId: string;
  probes: StrMap;
  detail?: string;
}>;
export type RuntimeArtifactInfo = R<{
  name: string;
  kind: "file" | "dir" | "volume";
  sizeBytes?: number;
  available: boolean;
  provider?: string;
  source?: MachineArtifactSource;
  revision?: string;
  digest?: string;
  format?: string;
  storageTarget?: ArtifactStorageTarget;
  storage?: ArtifactStorageTarget;
  managed?: boolean;
  hasPickleWeights?: boolean;
  activeRuns?: number;
  verifiedAt?: string;
  tags?: Strs;
  lastUsedAt?: number;
}>;
export type RuntimeArtifactVolumeStageSpec = R<{
  volumeName: string;
  labels: StrMap;
  helperImage: string;
  argv: Strs;
  env?: StrMap;
  stdinJson?: string;
}>;
export type RuntimeArtifactPrepareRequest = R<{
  mount: CampaignRuntimeMount;
  jobId: string;
  storageTarget: ArtifactStorageTarget;
  containerEngine?: "podman" | "docker";
  controlUrl?: string;
  prepToken?: string;
}>;
export type RuntimeArtifactPrepareProgress = R<{
  artifact: string;
  stage: RuntimePrepareArtifactStage;
  bytesDone: number;
  bytesTotal: number;
  rateBps?: number;
  digest?: string;
  detail?: string;
}>;
export type RuntimeArtifactPrepareContext = R<{
  signal: AbortSignal;
  onLine?: (line: string) => void;
  onProgress?: (p: RuntimeArtifactPrepareProgress) => void;
  stageIntoVolume?: (opts: RuntimeArtifactVolumeStageSpec) => P<void>;
  removeVolume?: (volumeName: string) => P<void>;
}>;
export type PreparedRuntimeArtifact = R<{
  kind: "file" | "dir" | "volume";
  hostPath?: string;
  volumeName?: string;
  digest?: string;
  revision?: string;
  cacheHit?: boolean;
  env?: StrMap;
  release(): P<void>;
}>;
export type RuntimeArtifactPruneOptions = R<{
  maxCacheGb?: number;
  all?: boolean;
  slug?: string;
  removeVolume?: (volumeName: string) => P<void>;
}>;
export type RuntimeArtifactPruneResult = R<{
  reclaimedBytes: number;
  cacheUsedBytes: number;
  prunedRefs: Strs;
  skippedActiveRefs?: Strs;
}>;
export type RuntimeArtifactCacheStats = R<{
  usedBytes: number;
  limitBytes: number;
}>;
export type RuntimeArtifactProvider = IdVer &
  R<{
    schemes?: Strs;
    mountPrefixes?: Strs;
    storageTargets?: readonly ArtifactStorageTarget[];
    listArtifacts(): P<readonly RuntimeArtifactInfo[]>;
    resolveArtifact(name: string): P<R<{ hostPath: string; kind: "file" | "dir" }> | null>;
    prepareArtifact?(
      req: RuntimeArtifactPrepareRequest,
      ctx: RuntimeArtifactPrepareContext,
    ): P<PreparedRuntimeArtifact | null>;
    pruneCache?(opts?: RuntimeArtifactPruneOptions): P<RuntimeArtifactPruneResult>;
    getCacheStats?(): P<RuntimeArtifactCacheStats>;
    scan?(): P<readonly RuntimeArtifactInfo[]>;
    stageIntoVolume?(opts: RuntimeArtifactVolumeStageSpec): P<void>;
    removeVolume?(volumeName: string): P<void>;
    setStorageTarget?(target: ArtifactStorageTarget): P<void>;
  }>;
export type ArtifactPrepTokenRequest = R<{
  jobId: string;
  machineId: string;
  mounts: readonly CampaignRuntimeMount[];
  ttlMs?: number;
}>;
export type ArtifactPrepTokenProvider = R<{
  issue(req: ArtifactPrepTokenRequest): P<string | null>;
  revokeByJob?(jobId: string): P<void>;
}>;
export type BootstrapExtensionContext = R<{
  runId: string;
  campaignId?: string;
  mode: RunMode;
  device?: string;
  repoUrl?: string;
  objective?: string;
  machines?: readonly Row[];
}>;
export type BootstrapExtensionTool = HarnessTool & R<{ readonly writes: false }>;
export type BootstrapExtension = R<{
  id: string;
  getPromptSection?(ctx: BootstrapExtensionContext): P<string | null> | string | null;
  getTools?(
    ctx: BootstrapExtensionContext,
  ): P<readonly BootstrapExtensionTool[]> | readonly BootstrapExtensionTool[];
  normalizeProposedMount?(
    mount: CampaignRuntimeMount,
    ctx?: BootstrapExtensionContext,
  ): P<CampaignRuntimeMount> | CampaignRuntimeMount;
}>;
export type MachineArtifactOpKind =
  "prewarm" | "verify" | "prune" | "scan" | "set_storage_target" | "set_artifact_plugins";
export type MachineArtifactOpSpec = R<{
  providerId: string;
  op: MachineArtifactOpKind;
  params: R<Row>;
  prepToken?: string;
}>;
export type MachineArtifactOpRequest = R<{
  jobId?: string;
  machineId: string;
  providerId?: string;
  op: MachineArtifactOpKind;
  params?: R<Row>;
  prepToken?: string;
  timeoutMs?: number;
  idempotencyKey?: string;
}>;
export type MachineArtifactOpResult = R<{
  jobId: string;
  machineId: string;
  queued: boolean;
  outcome?: JobOutcome;
  detail?: string;
  data?: R<Row>;
}>;
type Drain = { drained: boolean; detail?: string };
type Target = { id: string; label: string; kind: string; available: boolean };
type Prov = { targetId: string; label?: string; image?: string };
type Inst = { instanceId: string; targetId: string; status: string };
type Dep = { name: string; version: string; needs: R<Row>; api: Row | null };
type Sec = { get(k: string): P<string | null> } & { set(k: string, v: string | null): P<void> };
type Ev<K> = K extends "*" ? DomainEvent : Extract<DomainEvent, { type: K }>;
type EvFn<K> = (ev: Ev<K>) => void | P<void>;
export type PluginSql = {
  <T extends Row = Row>(strings: TemplateStringsArray, ...values: readonly unknown[]): P<T[]>;
  begin?<T>(fn: (tx: PluginSql) => P<T>): P<T>;
  unsafe?<T extends Row = Row>(query: string, params?: readonly unknown[]): P<T[]>;
};
type Dev1 = {
  probe(): P<readonly DeviceInfo[]>;
  allocate(ids: Strs, jobId: string, opts?: DeviceAllocateOptions): P<DeviceAllocation>;
};
type Dev2 = {
  checkDrained(ids: Strs, opts?: DeviceAllocateOptions): P<Drain>;
  measure(s: MeasSpec, g: AbortSignal): P<MeasRes>;
  selfTest?(ctx: DeviceSelfTestContext): P<DeviceSelfTestReport>;
  telemetry?(): P<readonly DeviceTelemetry[]>;
  readonly runtimeHints?: DeviceRuntimeHints;
};
export type DevicePlugin = IdVer & Dev1 & Dev2;
type Comp1 = { discover(): P<readonly Target[]>; provision(spec: Prov): P<Inst> };
type Comp2 = { enroll(id: string, tok: string, u: string): P<{ machineId: string }> };
export type ComputePlugin = IdVer & Comp1 & Comp2 & { terminate(id: string): P<void> };
type Cal1 = { ok: boolean; judgePlugin: string; judgeVersion: string; sampleCount: number };
export type JudgeCalibrationReport = Cal1 & { falsePositiveRate?: number; detail?: string };
export type JudgePluginKind = "statistical" | "deterministic" | "llm" | "decision_s1";
export type JudgePluginCapabilities = R<{ canWriteText?: boolean }>;
export type JudgeEvalRole = "statistical" | "reviewer" | "auditor";
export type JudgeEvalEvidence = R<{
  cumulativeDiff?: string;
  incrementalDiff?: string;
  changedFiles?: Strs;
  stepDiagnostics?: readonly Row[];
  goalChecks?: readonly Row[];
  hiddenResults?: readonly Row[];
  researchSummary?: string;
}>;
type Ev1 = { runId: string; attemptId: string; mode: RunMode };
type Ev2 = {
  baselineMetrics?: NumMap;
  candidateMetrics?: NumMap;
  rejudgeOf?: string;
  role?: JudgeEvalRole;
  signal?: AbortSignal;
  goalSpec?: R<Row>;
  evidence?: JudgeEvalEvidence;
};
export type JudgeEvalContext = Ev1 & Ev2;
type JudgeOut = { verdict: Verdict; judgePlugin: string; judgeVersion: string };
type J1 = {
  readonly kind?: JudgePluginKind;
  readonly capabilities?: JudgePluginCapabilities;
  calibrateAA(): P<JudgeCalibrationReport>;
};
export type JudgePlugin = IdVer & J1 & { evaluate(ctx: JudgeEvalContext): P<JudgeOut> };
export type CampaignProgressState = "met" | "failing" | "running" | "pending" | "info";
type CItem1 = { id: string; label: string; state: CampaignProgressState; value?: string };
export type CampaignProgressItem = R<
  CItem1 & { target?: string; detail?: string; attemptId?: string }
>;
type CProg = { summary: string; metrics?: R<Record<string, number | string | boolean>> };
export type CampaignProgress = R<CProg & { items?: readonly CampaignProgressItem[] }>;
type CSum = { run: RunState; attempts: readonly AttemptState[]; activeJobs: readonly JobState[] };
export type CampaignSummaryContext = R<CSum & { manifest?: R<Row> }>;
type Camp1 = {
  mode: string;
  label: string;
  hasRepository?: boolean;
  runtimeRequirements?: ModeRuntimeRequirements;
};
export type CampaignPlugin = IdVer &
  R<Camp1 & { summarizeRun(ctx: CampaignSummaryContext): CampaignProgress | P<CampaignProgress> }>;
export type PluginEndpointAuth =
  "public" | "authenticated" | "owner" | { readonly capability: Capability };
export type PluginEndpointOptions = R<{
  readonly auth?: PluginEndpointAuth;
  readonly acceptJupyterToken?: boolean;
  readonly deferScopeToHandler?: boolean;
}>;
export type RouteOpts = PluginEndpointOptions;
export type SocketOpts = R<
  PluginEndpointOptions & {
    readonly subprotocols?: Strs;
    readonly maxPayloadBytes?: number;
  }
>;
export type HiddenInputFile = R<{ name: string; content: string | Uint8Array }>;
export type HiddenInputModelRequest = R<{
  system: string;
  prompt: string;
  maxTokens?: number;
  jsonSchema?: Record<string, unknown>;
}>;
export type HiddenInputPublicArtifact = R<{
  name: string;
  bytes: number;
  readText(): P<string>;
}>;
export type HiddenInputGeneratorContext = R<{
  runId: string;
  attemptId: string;
  commitRef: string;
  diff: string;
  changedFiles: Strs;
  publicMetrics: NumMap;
  publicArtifacts: readonly HiddenInputPublicArtifact[];
  callModel: (req: HiddenInputModelRequest) => P<{ text: string }>;
}>;
export type HiddenInputGeneratorResult = R<{
  files: readonly HiddenInputFile[];
  summary?: string;
}>;
export type HiddenInputGenerator = R<{
  id: string;
  pluginName?: string;
  generate(ctx: HiddenInputGeneratorContext): P<HiddenInputGeneratorResult | null>;
}>;
export type ResourceLeaseProvider = () => readonly ExternalMachineLease[];
export type PluginRoute = (req: RouteReq) => RouteRes | P<RouteRes>;
export type PluginSocketHandler = (ws: Sock, req: SockReq) => void | P<void>;
type SetupRet = void | Cleanup | P<void> | P<Cleanup | undefined>;
export type PluginSetup = (t: PluginApi) => SetupRet;
type Call = <K extends CoreActionName>(n: K, i: InputOf<K>, g?: PolicyGrant) => P<OutputOf<K>>;
type A1 = R<{ name: string; settings: StrMap; sql: PluginSql; secrets: Sec }>;
type A2 = R<{ localUrl: string; signal: AbortSignal; kb: KbPluginHooks }>;
type A3 = { log(...p: unknown[]): void; provide(api: Row): void };
type A4 = { need<T = Row>(name: string): T | null; dependents(): readonly Dep[] };
type A5 = { onEvent<K extends DomainEvent["type"] | "*">(f: K, fn: EvFn<K>): void };
type A6 = { registerActions(a: readonly PluginActionBinding[]): void; callAction: Call };
type A7 = { route(m: string, p: string, h: PluginRoute, o?: RouteOpts): void };
type A8 = {
  socket(p: string, h: PluginSocketHandler, o?: SocketOpts): void;
  registerJudge(j: JudgePlugin): void;
};
type A9 = { registerHarness(h: HarnessPlugin): void; registerDevice(d: DevicePlugin): void };
type A10 = {
  registerCompute(c: ComputePlugin): void;
  registerWall(w: WallPlugin): void;
  registerCampaign(c: CampaignPlugin): void;
  registerAuthProvider(provider: AuthProvider): void;
  registerRuntimeArtifactProvider(p: RuntimeArtifactProvider): void;
  registerArtifactPrepTokenProvider(providerId: string, provider: ArtifactPrepTokenProvider): void;
  registerBootstrapExtension(ext: BootstrapExtension): void;
  registerAgentExtension(ext: AgentRoleExtension): void;
  registerHiddenInputGenerator(gen: HiddenInputGenerator): void;
  registerResourceLeaseProvider(fn: ResourceLeaseProvider): () => void;
  registerHook<E extends PluginHookEvent>(
    event: E,
    handler: PluginHookHandler<E>,
    opts?: PluginHookOptions,
  ): () => void;
  registerEventReactor(spec: EventReactorSpec): EventReactorHandle;
  isOfflineMode(): P<boolean>;
  dispatchMachineArtifactOp(req: MachineArtifactOpRequest): P<MachineArtifactOpResult>;
};
type ApiCore = A1 & A2 & A3 & A4 & A5;
export type PluginApi = ApiCore & A6 & A7 & A8 & A9 & A10;
