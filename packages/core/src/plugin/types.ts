import type { CoreActionName, InputOf, OutputOf, PluginActionBinding } from "../api/index.ts";
import {
  type AttemptState,
  type DeviceInfo,
  type DomainEvent,
  type JobState,
  type ModeRuntimePolicy,
  type ModeRuntimeRequirements,
  type RunMode,
  type RunState,
  resolveModeRuntimeRequirements,
  type Verdict,
} from "../machine/index.ts";
import type { Capability, PolicyGrant } from "../policy/index.ts";
import type { HarnessPlugin } from "./harness.ts";
import type { KbPluginHooks } from "./kb.ts";
import type { ReadOnlyMount, WallBoundary, WallPlugin } from "./wall.ts";

export type { DeviceInfo, ModeRuntimePolicy, ModeRuntimeRequirements };
export { resolveModeRuntimeRequirements };

type P<X> = Promise<X>;
type R<X> = Readonly<X>;
type Row = Record<string, unknown>;
type StrMap = R<Record<string, string>>;
type NumMap = R<Record<string, number>>;
type Strs = readonly string[];
type IdVer = R<{ id: string; version: string }>;
type Cleanup = () => void | P<void>;
type Rq1 = { method: string; path: string; headers: StrMap; query: StrMap };
type RouteReq = Rq1 & { body?: unknown; signal: AbortSignal };
type RouteRes = { status: number; headers?: StrMap; body?: unknown };
type Bytes = string | Uint8Array;
type Sock1 = { send(d: Bytes): void; close(code?: number, reason?: string): void };
type Sock = Sock1 & { onMessage(cb: (d: Bytes) => void): void; onClose(cb: () => void): void };
type SockReq = { path: string; headers: StrMap; signal: AbortSignal };
type Ms1 = { jobId: string; deviceIds: Strs; workDir: string };
type MeasSpec = Ms1 & { command: Strs; timeoutMs?: number };
type MeasRes = { ok: boolean; metrics?: NumMap; exitCode?: number | null };
export type DeviceRuntimeHints = R<{
  baseImages?: Strs;
  defaultTmpfsMb?: number;
  defaultMaxProcs?: number;
  notes?: string;
}>;
export type DeviceAllocation = R<{
  deviceIds: Strs;
  env: StrMap;
  containerDevices?: Strs;
  containerGroups?: Strs;
  readOnlyMounts?: readonly ReadOnlyMount[];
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
  kind: "file" | "dir";
  sizeBytes?: number;
  available: boolean;
}>;
export type RuntimeArtifactProvider = IdVer &
  R<{
    listArtifacts(): P<readonly RuntimeArtifactInfo[]>;
    resolveArtifact(name: string): P<R<{ hostPath: string; kind: "file" | "dir" }> | null>;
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
  allocate(ids: Strs, jobId: string): P<DeviceAllocation>;
};
type Dev2 = {
  checkDrained(ids: Strs): P<Drain>;
  measure(s: MeasSpec, g: AbortSignal): P<MeasRes>;
  selfTest?(ctx: DeviceSelfTestContext): P<DeviceSelfTestReport>;
  readonly runtimeHints?: DeviceRuntimeHints;
};
export type DevicePlugin = IdVer & Dev1 & Dev2;
type Comp1 = { discover(): P<readonly Target[]>; provision(spec: Prov): P<Inst> };
type Comp2 = { enroll(id: string, tok: string, u: string): P<{ machineId: string }> };
export type ComputePlugin = IdVer & Comp1 & Comp2 & { terminate(id: string): P<void> };
type Cal1 = { ok: boolean; judgePlugin: string; judgeVersion: string; sampleCount: number };
export type JudgeCalibrationReport = Cal1 & { falsePositiveRate?: number; detail?: string };
type Ev1 = { runId: string; attemptId: string; mode: RunMode };
type Ev2 = { baselineMetrics?: NumMap; candidateMetrics?: NumMap; rejudgeOf?: string };
export type JudgeEvalContext = Ev1 & Ev2;
type JudgeOut = { verdict: Verdict; judgePlugin: string; judgeVersion: string };
type J1 = { calibrateAA(): P<JudgeCalibrationReport> };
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
  | "public"
  | "authenticated"
  | "owner"
  | { readonly capability: Capability };
export type PluginEndpointOptions = R<{ readonly auth?: PluginEndpointAuth }>;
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
type A7 = { route(m: string, p: string, h: PluginRoute, o?: PluginEndpointOptions): void };
type A8 = {
  socket(p: string, h: PluginSocketHandler, o?: PluginEndpointOptions): void;
  registerJudge(j: JudgePlugin): void;
};
type A9 = { registerHarness(h: HarnessPlugin): void; registerDevice(d: DevicePlugin): void };
type A10 = {
  registerCompute(c: ComputePlugin): void;
  registerWall(w: WallPlugin): void;
  registerCampaign(c: CampaignPlugin): void;
  registerRuntimeArtifactProvider(p: RuntimeArtifactProvider): void;
};
type ApiCore = A1 & A2 & A3 & A4 & A5;
export type PluginApi = ApiCore & A6 & A7 & A8 & A9 & A10;
