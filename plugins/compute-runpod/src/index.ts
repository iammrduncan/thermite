import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { definePluginAction } from "@thermite/core/api";
import { ThermiteError, type ThermiteErrorCode } from "@thermite/core/errors";
import type { ComputePlugin, PluginApi, PluginManifest, PluginSetup } from "@thermite/core/plugin";
import { parsePluginManifest } from "@thermite/core/plugin";
import { z } from "zod";

type R<T> = Readonly<T>;
export type RunPodCloudType = "SECURE" | "COMMUNITY" | "ALL";
export type RunPodEnrolledMachine = R<{
  machineId: string;
  name?: string;
  status?: string;
  wallPassed: boolean;
}>;
export type RunPodWaitForMachineInput = R<{
  instanceId: string;
  podName: string;
  runnerName: string;
  signal?: AbortSignal;
}>;
export type RunPodWaitForMachineFn = (
  input: RunPodWaitForMachineInput,
) => Promise<RunPodEnrolledMachine>;
export type RunPodListMachinesFn = () => Promise<readonly RunPodEnrolledMachine[]>;
export type RunPodBootstrapPayload = R<{
  instanceId: string;
  podName: string;
  runnerName: string;
  controlUrl: string;
  wsFallbackUrl: string;
  joinToken: string;
  dockerArgs: string;
}>;
export type RunPodDeliverBootstrapFn = (payload: RunPodBootstrapPayload) => Promise<void>;
export type RunPodProvisionSpec = R<{
  targetId: string;
  label?: string;
  image?: string;
  controlUrl?: string;
  joinToken?: string;
}>;
export type RunPodComputePlugin = Omit<ComputePlugin, "provision"> & {
  provision(
    spec: RunPodProvisionSpec,
  ): Promise<{ instanceId: string; targetId: string; status: string }>;
};
export type RunPodComputeDriverOptions = R<{
  apiUrl?: string;
  defaultImage?: string;
  controlUrl?: string;
  cloudType?: RunPodCloudType;
  gpuCount?: number;
  containerDiskInGb?: number;
  volumeInGb?: number;
  apiKey?: string;
  getApiKey?: () => Promise<string | null>;
  fetch?: typeof fetch;
  pollIntervalMs?: number;
  enrollTimeoutMs?: number;
  signal?: AbortSignal;
  deliverBootstrap?: RunPodDeliverBootstrapFn;
  waitForMachine?: RunPodWaitForMachineFn;
  listMachines?: RunPodListMachinesFn;
  log?: (...parts: unknown[]) => void;
}>;
export type RunPodComputePluginOptions = RunPodComputeDriverOptions;
export type RunPodComputeProvidedApi = R<{ compute: RunPodComputePlugin }>;

type TrackedPod = R<{ instanceId: string; targetId: string; podName: string; image: string }>;
type GpuRow = {
  id?: unknown;
  displayName?: unknown;
  memoryInGb?: unknown;
  secureCloud?: unknown;
  communityCloud?: unknown;
  lowestPrice?: { stockStatus?: unknown } | null;
};
type GqlRes<T> = { data?: T; errors?: { message?: string }[] };

export const COMPUTE_RUNPOD_MANIFEST: PluginManifest = parsePluginManifest(
  JSON.parse(readFileSync(new URL("../plugin.json", import.meta.url), "utf8")),
);

const DEF_URL = "https://api.runpod.io/graphql";
const DEF_IMG = "ghcr.io/iammrduncan/thermite";
export const RUNPOD_RUNNER_DOCKER_ARGS =
  "node --experimental-strip-types --disable-warning=ExperimentalWarning packages/runner/src/bin.ts --auto-join --wall host";
const CLOUD_TYPES = new Set<RunPodCloudType>(["SECURE", "COMMUNITY", "ALL"]);
const GPU_RE = /^[a-zA-Z0-9][a-zA-Z0-9 ._+:-]{0,95}$/;
const POD_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/;
const LBL_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const IMG_RE =
  /^[a-z0-9]+(?:[._-][a-z0-9]+)*(?::[0-9]+)?(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*(?::[A-Za-z0-9_][A-Za-z0-9._-]{0,127})?(?:@sha256:[a-f0-9]{64})?$/;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

const Q_DISCOVER =
  "query DiscoverGpuTypes { gpuTypes { id displayName memoryInGb secureCloud communityCloud lowestPrice(input: { gpuCount: 1 }) { stockStatus } } }";
const M_PROVISION =
  "mutation ProvisionRunnerPod($input: PodFindAndDeployOnDemandInput!) { podFindAndDeployOnDemand(input: $input) { id name desiredStatus } }";
const M_BOOTSTRAP =
  "mutation BootstrapRunnerPod($input: PodEditJobInput!) { podEditJob(input: $input) { id } }";
const M_TERMINATE =
  "mutation TerminateRunnerPod($input: PodTerminateInput!) { podTerminate(input: $input) }";

const err = (c: ThermiteErrorCode, m: string, d?: unknown) => new ThermiteError(c, m, d);

function isPodGoneMessage(msg: string): boolean {
  if (/api\s*key|token|auth|unauthorized|forbidden|credential|user|account/i.test(msg)) {
    return false;
  }
  return /\bpod\b.*\b(?:not found|already terminated|does not exist)\b|\b(?:not found|already terminated|does not exist)\b.*\bpod\b/i.test(
    msg,
  );
}

function hasCtrl(v: string): boolean {
  for (let i = 0; i < v.length; i += 1) {
    const code = v.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function scrub(text: string, secrets: readonly string[]): string {
  let out = text.replace(/:\/\/[^/@\s]+@/g, "://***@");
  for (const raw of secrets) {
    const s = raw.trim();
    if (!s) continue;
    out = out.replaceAll(s, "[redacted]");
    const enc = encodeURIComponent(s);
    if (enc !== s) out = out.replaceAll(enc, "[redacted]");
  }
  return out;
}

function scrubUnknown(val: unknown, secrets: readonly string[]): unknown {
  if (typeof val === "string") return scrub(val, secrets);
  if (Array.isArray(val)) return val.map((item) => scrubUnknown(item, secrets));
  if (val && typeof val === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val)) out[k] = scrubUnknown(v, secrets);
    return out;
  }
  return val;
}

function assertUrl(raw: string, field: string): string {
  const s = raw.trim();
  if (!s || hasCtrl(s) || /\s/.test(s)) throw err("VALIDATION_ERROR", `Invalid ${field}`);
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    throw err("VALIDATION_ERROR", `Malformed ${field}`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw err("VALIDATION_ERROR", `Unsupported ${field} protocol "${u.protocol}"`);
  }
  if (u.username || u.password)
    throw err("VALIDATION_ERROR", `Credentials not allowed in ${field}`);
  if (u.search || u.hash) {
    throw err("VALIDATION_ERROR", `Query strings and fragments are not allowed in ${field}`);
  }
  if (u.protocol === "http:" && !LOOPBACK_HOSTS.has(u.hostname.toLowerCase())) {
    throw err("VALIDATION_ERROR", `Cleartext http:// ${field} is only allowed on loopback hosts`);
  }
  return u.toString().replace(/\/+$/, "");
}

function assertImage(raw: string): string {
  const s = raw.trim();
  if (!s || s.startsWith("-") || hasCtrl(s) || s.includes("..") || !IMG_RE.test(s)) {
    throw err("VALIDATION_ERROR", `Invalid container image "${raw}"`);
  }
  return s;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(err("INTERNAL", "Operation aborted"));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(err("INTERNAL", "Operation aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function deriveWsFallbackUrl(controlUrl: string): string {
  const parsedUrl = new URL(controlUrl);
  const basePath = parsedUrl.pathname.replace(/\/+$/, "");
  return `${parsedUrl.protocol === "https:" ? "wss:" : "ws:"}//${parsedUrl.host}${basePath}/nats`;
}

export function createRunPodComputeDriver(opts?: RunPodComputeDriverOptions): RunPodComputePlugin {
  const apiUrl = assertUrl(opts?.apiUrl ?? DEF_URL, "apiUrl");
  const defaultImage = assertImage(opts?.defaultImage ?? DEF_IMG);
  const defaultControlUrl = opts?.controlUrl?.trim()
    ? assertUrl(opts.controlUrl, "controlUrl")
    : undefined;
  const cloudType = opts?.cloudType ?? "SECURE";
  if (!CLOUD_TYPES.has(cloudType))
    throw err("VALIDATION_ERROR", `Invalid cloudType "${cloudType}"`);
  const gpuCount = opts?.gpuCount ?? 1;
  if (!Number.isInteger(gpuCount) || gpuCount < 1 || gpuCount > 8) {
    throw err("VALIDATION_ERROR", `Invalid RunPod gpuCount "${String(opts?.gpuCount)}"`);
  }
  const [diskGb, volGb] = [opts?.containerDiskInGb ?? 20, opts?.volumeInGb ?? 0];
  if (!Number.isInteger(diskGb) || diskGb < 1 || !Number.isInteger(volGb) || volGb < 0) {
    throw err("VALIDATION_ERROR", "Invalid RunPod containerDiskInGb or volumeInGb");
  }
  const [pollMs, timeoutMs] = [opts?.pollIntervalMs ?? 250, opts?.enrollTimeoutMs ?? 60_000];
  if (!Number.isFinite(pollMs) || pollMs < 1 || !Number.isFinite(timeoutMs) || timeoutMs < 1) {
    throw err("VALIDATION_ERROR", "pollIntervalMs and enrollTimeoutMs must be positive");
  }
  const fetchFn = opts?.fetch ?? globalThis.fetch;
  const instances = new Map<string, TrackedPod>();

  const resolveKey = async (): Promise<string> => {
    const key = (
      (opts?.getApiKey ? await opts.getApiKey() : undefined) ??
      opts?.apiKey ??
      ""
    ).trim();
    if (!key) throw err("UNAUTHORIZED", "Missing RunPod API key (runpod_api_key)");
    return key;
  };

  async function gql<T>(
    query: string,
    variables: Record<string, unknown>,
    extra?: { secrets?: readonly string[]; allow404?: boolean; ignoreAbort?: boolean },
  ): Promise<T | null> {
    const key = await resolveKey();
    const secrets = [key, ...(extra?.secrets ?? [])];
    let res: Response;
    try {
      res = await fetchFn(apiUrl, {
        method: "POST",
        redirect: "manual",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          Authorization: `Bearer ${key}`,
        },
        body: JSON.stringify({ query, variables }),
        ...(opts?.signal && !extra?.ignoreAbort ? { signal: opts.signal } : {}),
      });
    } catch (e) {
      throw err(
        "INTERNAL",
        `RunPod GraphQL request failed: ${scrub(e instanceof Error ? e.message : String(e), secrets)}`,
      );
    }
    if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) {
      await res.body?.cancel().catch(() => {});
      throw err("INTERNAL", `RunPod GraphQL API rejected unexpected redirect (${res.status})`);
    }
    if (extra?.allow404 && res.status === 404) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    const raw = await res.text().catch(() => "");
    let parsed: GqlRes<T> | null = null;
    try {
      parsed = raw ? (JSON.parse(raw) as GqlRes<T>) : null;
    } catch {
      parsed = null;
    }
    if (!res.ok) {
      const d = scrub(raw, secrets).slice(0, 240) || res.statusText || "HTTP error";
      const code: ThermiteErrorCode =
        res.status === 401
          ? "UNAUTHORIZED"
          : res.status === 403
            ? "FORBIDDEN"
            : res.status === 404
              ? "NOT_FOUND"
              : "INTERNAL";
      throw err(code, `RunPod API failed (${res.status}): ${d}`);
    }
    if (!parsed || typeof parsed !== "object") {
      throw err("INTERNAL", "RunPod API returned invalid JSON");
    }
    if (Array.isArray(parsed.errors) && parsed.errors.length > 0) {
      const combined = parsed.errors.map((e) => e.message ?? "GraphQL error").join("; ");
      if (extra?.allow404 && isPodGoneMessage(combined)) return null;
      throw err("INTERNAL", `RunPod GraphQL error: ${scrub(combined, secrets).slice(0, 240)}`);
    }
    return parsed.data ?? null;
  }

  async function terminatePod(id: string, secrets: readonly string[] = [], ignoreAbort = false) {
    if (!POD_RE.test(id)) throw err("VALIDATION_ERROR", `Invalid RunPod instanceId "${id}"`);
    await gql(M_TERMINATE, { input: { podId: id } }, { allow404: true, secrets, ignoreAbort });
    instances.delete(id);
  }

  async function resolveMachine(
    inst: TrackedPod,
    deadline: number,
    preExistingIds: ReadonlySet<string>,
  ): Promise<RunPodEnrolledMachine> {
    if (opts?.waitForMachine) {
      const m = await opts.waitForMachine({
        instanceId: inst.instanceId,
        podName: inst.podName,
        runnerName: inst.instanceId,
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
      if (!m.machineId.trim()) throw err("INTERNAL", "Enrolled RunPod runner returned empty id");
      if (m.wallPassed !== true) {
        throw err("FORBIDDEN", `RunPod runner "${m.machineId.trim()}" failed wall self-test`);
      }
      return m;
    }
    if (!opts?.listMachines) {
      throw err("INTERNAL", "compute-runpod requires waitForMachine or listMachines");
    }
    let lastPending: RunPodEnrolledMachine | null = null;
    while (Date.now() <= deadline) {
      const machines = await opts.listMachines();
      const candidates = machines.filter(
        (m) =>
          !preExistingIds.has(m.machineId) &&
          (m.name === inst.instanceId || m.machineId === inst.instanceId),
      );
      const retired = candidates.find((m) => m.status === "retired");
      if (retired) {
        throw err(
          "FORBIDDEN",
          `RunPod runner "${retired.machineId}" was retired before wall verification`,
        );
      }
      const ready = candidates.find(
        (m) => (m.status === undefined || m.status === "online") && m.wallPassed === true,
      );
      if (ready) {
        if (!ready.machineId.trim()) {
          throw err("INTERNAL", "Enrolled RunPod runner returned empty machineId");
        }
        return ready;
      }
      const pending = candidates.find((m) => m.status === undefined || m.status === "online");
      if (pending) lastPending = pending;
      if (Date.now() >= deadline) break;
      await sleep(Math.min(pollMs, Math.max(1, deadline - Date.now())), opts?.signal);
    }
    if (lastPending) {
      throw err(
        "FORBIDDEN",
        `Timed out waiting for RunPod runner "${lastPending.machineId}" wall self-test to pass`,
      );
    }
    throw err("INTERNAL", `Timed out waiting for RunPod runner "${inst.instanceId}" to enroll`);
  }

  return {
    id: COMPUTE_RUNPOD_MANIFEST.name,
    version: COMPUTE_RUNPOD_MANIFEST.version,
    async discover() {
      const data = await gql<{ gpuTypes?: GpuRow[] }>(Q_DISCOVER, {});
      return (Array.isArray(data?.gpuTypes) ? data.gpuTypes : []).flatMap((r) => {
        const id = typeof r.id === "string" ? r.id.trim() : "";
        if (!id) return [];
        const name =
          typeof r.displayName === "string" && r.displayName.trim() ? r.displayName.trim() : id;
        const vram = typeof r.memoryInGb === "number" && r.memoryInGb > 0 ? r.memoryInGb : null;
        const cloudOk =
          cloudType === "SECURE"
            ? Boolean(r.secureCloud)
            : cloudType === "COMMUNITY"
              ? Boolean(r.communityCloud)
              : Boolean(r.secureCloud || r.communityCloud);
        const stock =
          typeof r.lowestPrice?.stockStatus === "string"
            ? r.lowestPrice.stockStatus.trim().toLowerCase()
            : "";
        return [
          {
            id,
            label: vram ? `${name} (${vram} GB VRAM)` : name,
            kind: "runpod",
            available: cloudOk && stock !== "out" && stock !== "unavailable",
          },
        ];
      });
    },
    async provision(spec) {
      const targetId = spec.targetId.trim();
      if (!GPU_RE.test(targetId)) {
        throw err("VALIDATION_ERROR", `Invalid GPU targetId "${spec.targetId}"`);
      }
      const image = assertImage(spec.image ?? defaultImage);
      const label = spec.label?.trim();
      if (label !== undefined && !LBL_RE.test(label)) {
        throw err("VALIDATION_ERROR", "Invalid pod label");
      }
      const hasJoinToken = spec.joinToken !== undefined;
      const joinTok = spec.joinToken?.trim() ?? "";
      if (hasJoinToken && (!joinTok || hasCtrl(spec.joinToken ?? ""))) {
        throw err("VALIDATION_ERROR", "Invalid joinToken");
      }
      if (spec.controlUrl !== undefined && !hasJoinToken) {
        throw err(
          "VALIDATION_ERROR",
          "Providing controlUrl to provision requires joinToken (or call compute-runpod.enroll after provisioning)",
        );
      }
      let bootstrapControlUrl: string | undefined;
      let bootstrapWsFallback: string | undefined;
      if (hasJoinToken) {
        const rawControlUrl = spec.controlUrl ?? defaultControlUrl;
        if (!rawControlUrl) {
          throw err(
            "VALIDATION_ERROR",
            "Providing joinToken requires controlUrl (argument or plugin setting)",
          );
        }
        bootstrapControlUrl = assertUrl(rawControlUrl, "controlUrl");
        bootstrapWsFallback = deriveWsFallbackUrl(bootstrapControlUrl);
      }
      const podName = label ?? `thermite-rp-${randomBytes(4).toString("hex")}`;
      const envEntries = [
        { key: "THERMITE_RUNNER_NAME", value: podName },
        { key: "THERMITE_NATS_PREFER_WS", value: "1" },
        ...(hasJoinToken && bootstrapControlUrl && bootstrapWsFallback
          ? [
              { key: "THERMITE_CONTROL_URL", value: bootstrapControlUrl },
              { key: "THERMITE_WS_FALLBACK_URL", value: bootstrapWsFallback },
              { key: "THERMITE_JOIN_TOKEN", value: joinTok },
            ]
          : []),
      ];
      const data = await gql<{
        podFindAndDeployOnDemand?: { id?: string; desiredStatus?: string } | null;
      }>(
        M_PROVISION,
        {
          input: {
            cloudType,
            gpuCount,
            gpuTypeId: targetId,
            name: podName,
            imageName: image,
            dockerArgs: RUNPOD_RUNNER_DOCKER_ARGS,
            containerDiskInGb: diskGb,
            volumeInGb: volGb,
            ports: "",
            env: envEntries,
          },
        },
        hasJoinToken ? { secrets: [joinTok] } : undefined,
      );
      const pod = data?.podFindAndDeployOnDemand;
      const instanceId = typeof pod?.id === "string" ? pod.id.trim() : "";
      if (!instanceId || !POD_RE.test(instanceId)) {
        throw err("INTERNAL", "RunPod provision mutation did not return a valid pod id");
      }
      const status =
        typeof pod?.desiredStatus === "string" && pod.desiredStatus.trim()
          ? pod.desiredStatus.trim().toLowerCase()
          : "running";
      instances.set(instanceId, { instanceId, targetId, podName, image });
      return { instanceId, targetId, status };
    },
    async enroll(instanceId, joinToken, controlUrl) {
      const inst = instances.get(instanceId);
      if (!inst) throw err("NOT_FOUND", `Unknown RunPod instance "${instanceId}"`);
      const tok = joinToken.trim();
      if (!tok || hasCtrl(joinToken)) throw err("VALIDATION_ERROR", "Invalid joinToken");
      const url = assertUrl(controlUrl, "controlUrl");
      const wsFallback = deriveWsFallbackUrl(url);
      const apiKey = await resolveKey();
      const secrets = [apiKey, tok];
      const preExistingIds = new Set<string>();
      if (!opts?.waitForMachine && opts?.listMachines) {
        for (const m of await opts.listMachines()) preExistingIds.add(m.machineId);
      }
      const deadline = Date.now() + timeoutMs;
      try {
        if (opts?.deliverBootstrap) {
          await opts.deliverBootstrap({
            instanceId: inst.instanceId,
            podName: inst.podName,
            runnerName: inst.instanceId,
            controlUrl: url,
            wsFallbackUrl: wsFallback,
            joinToken: tok,
            dockerArgs: RUNPOD_RUNNER_DOCKER_ARGS,
          });
        } else {
          await gql(
            M_BOOTSTRAP,
            {
              input: {
                podId: inst.instanceId,
                imageName: inst.image,
                dockerArgs: RUNPOD_RUNNER_DOCKER_ARGS,
                containerDiskInGb: diskGb,
                volumeInGb: volGb,
                env: [
                  { key: "THERMITE_RUNNER_NAME", value: inst.instanceId },
                  { key: "THERMITE_CONTROL_URL", value: url },
                  { key: "THERMITE_WS_FALLBACK_URL", value: wsFallback },
                  { key: "THERMITE_NATS_PREFER_WS", value: "1" },
                  { key: "THERMITE_JOIN_TOKEN", value: tok },
                ],
              },
            },
            { secrets },
          );
        }
        const machine = await resolveMachine(inst, deadline, preExistingIds);
        return { machineId: machine.machineId.trim() };
      } catch (e) {
        await terminatePod(inst.instanceId, secrets, true).catch(() => {});
        if (e instanceof ThermiteError) {
          const det = e.details !== undefined ? scrubUnknown(e.details, secrets) : undefined;
          throw err(e.code, scrub(e.message, secrets), det);
        }
        throw err("INTERNAL", scrub(e instanceof Error ? e.message : String(e), secrets));
      }
    },
    async terminate(instanceId) {
      await terminatePod(instanceId);
    },
  };
}

export function createRunPodComputePlugin(opts?: RunPodComputePluginOptions): {
  manifest: PluginManifest;
  setup: PluginSetup;
} {
  const setup: PluginSetup = (t: PluginApi) => {
    const num = (v: string | undefined, fb: number) => (v?.trim() ? Number(v.trim()) : fb);
    const configuredControlUrl = opts?.controlUrl ?? (t.settings.controlUrl?.trim() || undefined);
    const compute = createRunPodComputeDriver({
      ...opts,
      apiUrl: opts?.apiUrl ?? (t.settings.apiUrl?.trim() || DEF_URL),
      defaultImage: opts?.defaultImage ?? (t.settings.defaultImage?.trim() || DEF_IMG),
      ...(configuredControlUrl ? { controlUrl: configuredControlUrl } : {}),
      cloudType: (opts?.cloudType ?? (t.settings.cloudType?.trim() || "SECURE")) as RunPodCloudType,
      gpuCount: opts?.gpuCount ?? num(t.settings.gpuCount, 1),
      pollIntervalMs: opts?.pollIntervalMs ?? num(t.settings.pollIntervalMs, 250),
      enrollTimeoutMs: opts?.enrollTimeoutMs ?? num(t.settings.enrollTimeoutMs, 60_000),
      signal: opts?.signal ?? t.signal,
      getApiKey:
        opts?.getApiKey ??
        (async () => (await t.secrets.get("runpod_api_key")) ?? opts?.apiKey ?? null),
      listMachines:
        opts?.listMachines ?? (async () => (await t.callAction("machines.list", {})).machines),
      log: opts?.log ?? t.log,
    });
    t.registerCompute(compute);
    const s1 = z.string().min(1);
    const tOut = z.object({ id: s1, label: s1, kind: s1, available: z.boolean() });
    t.registerActions([
      definePluginAction(
        {
          name: "compute-runpod.discover",
          summary: "Discover available RunPod GPU types and VRAM.",
          capability: "compute-runpod:read",
          idempotent: true,
          mcp: { readOnly: true },
          http: { method: "GET", path: "/v1/plugins/compute-runpod/targets" },
          input: z.object({}),
          output: z.object({ targets: z.array(tOut) }),
        },
        async () => ({ targets: [...(await compute.discover())] }),
      ),
      definePluginAction(
        {
          name: "compute-runpod.provision",
          summary: "Deploy an on-demand RunPod GPU runner pod with WSS fallback transport.",
          capability: "compute-runpod:manage",
          http: { method: "POST", path: "/v1/plugins/compute-runpod/provision" },
          input: z.object({
            targetId: s1.describe("RunPod GPU type ID (for example NVIDIA RTX 4090)."),
            label: s1.optional().describe("Optional pod and runner label."),
            image: s1.optional().describe("Optional container image override."),
            controlUrl: s1
              .optional()
              .describe(
                "Control base URL for immediate auto-join on boot (defaults to plugin controlUrl setting when joinToken is passed).",
              ),
            joinToken: s1
              .optional()
              .describe(
                "Optional single-use join token from machines.token_create to enroll the pod on initial boot without waiting for enroll.",
              ),
          }),
          output: z.object({ instanceId: s1, targetId: s1, status: s1 }),
        },
        async (input) => compute.provision(input),
      ),
      definePluginAction(
        {
          name: "compute-runpod.enroll",
          summary:
            "Deliver join credentials to a provisioned RunPod pod and verify its wall proof.",
          capability: "compute-runpod:manage",
          http: { method: "POST", path: "/v1/plugins/compute-runpod/enroll" },
          input: z.object({
            instanceId: s1.describe("Provisioned RunPod pod instance ID."),
            joinToken: s1.describe("Single-use runner join token from machines.token_create."),
            controlUrl: s1
              .optional()
              .describe(
                "Control base URL reachable from RunPod (defaults to plugin controlUrl setting).",
              ),
          }),
          output: z.object({ machineId: s1 }),
        },
        async ({ instanceId, joinToken, controlUrl }) => {
          const targetControlUrl = controlUrl?.trim() || configuredControlUrl;
          if (!targetControlUrl) {
            throw err(
              "VALIDATION_ERROR",
              "Missing controlUrl (pass controlUrl or configure compute-runpod controlUrl setting)",
            );
          }
          return compute.enroll(instanceId, joinToken, targetControlUrl);
        },
      ),
      definePluginAction(
        {
          name: "compute-runpod.terminate",
          summary: "Terminate a RunPod GPU runner pod.",
          capability: "compute-runpod:manage",
          idempotent: true,
          mcp: { destructive: true },
          http: { method: "POST", path: "/v1/plugins/compute-runpod/terminate" },
          input: z.object({ instanceId: s1.describe("RunPod pod instance ID to terminate.") }),
          output: z.object({ instanceId: s1, terminated: z.literal(true) }),
        },
        async ({ instanceId }) => {
          await compute.terminate(instanceId);
          return { instanceId, terminated: true as const };
        },
      ),
    ]);
    t.provide({ compute } satisfies RunPodComputeProvidedApi);
  };
  return { manifest: COMPUTE_RUNPOD_MANIFEST, setup };
}
