import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { definePluginAction } from "@thermite/core/api";
import { ThermiteError, type ThermiteErrorCode } from "@thermite/core/errors";
import type { ComputePlugin, PluginApi, PluginManifest, PluginSetup } from "@thermite/core/plugin";
import { parsePluginManifest } from "@thermite/core/plugin";
import { z } from "zod";

type R<T> = Readonly<T>;
export type K8sEnrolledMachine = R<{
  machineId: string;
  name?: string;
  status?: string;
  wallPassed: boolean;
}>;
export type K8sWaitForMachineInput = R<{
  instanceId: string;
  podName: string;
  runnerName: string;
  signal?: AbortSignal;
}>;
export type K8sWaitForMachineFn = (input: K8sWaitForMachineInput) => Promise<K8sEnrolledMachine>;
export type K8sListMachinesFn = () => Promise<readonly K8sEnrolledMachine[]>;
export type K8sComputeDriverOptions = R<{
  apiServer?: string;
  namespace?: string;
  defaultImage?: string;
  token?: string;
  getToken?: () => Promise<string | null>;
  fetch?: typeof fetch;
  pollIntervalMs?: number;
  enrollTimeoutMs?: number;
  signal?: AbortSignal;
  waitForMachine?: K8sWaitForMachineFn;
  listMachines?: K8sListMachinesFn;
  log?: (...parts: unknown[]) => void;
}>;
export type K8sComputePluginOptions = K8sComputeDriverOptions;
export type K8sComputeProvidedApi = R<{ compute: ComputePlugin }>;
export type RunnerPodManifestInput = R<{
  podName: string;
  secretName: string;
  namespace: string;
  image: string;
  targetId: string;
  label?: string;
}>;
export type K8sEnvVar = R<{
  name: string;
  value?: string;
  valueFrom?: R<{ secretKeyRef: R<{ name: string; key: string; optional?: boolean }> }>;
}>;
export type K8sPodManifest = ReturnType<typeof buildRunnerPodManifest>;

type TrackedPod = R<{
  instanceId: string;
  podName: string;
  secretName: string;
  targetId: string;
  runnerName: string;
  manifest: K8sPodManifest;
}>;
type K8sNode = {
  spec?: { unschedulable?: boolean };
  status?: {
    allocatable?: Record<string, string | undefined>;
    conditions?: { type?: string; status?: string }[];
  };
};
type K8sPodStatus = {
  status?: { phase?: string; message?: string; conditions?: { type?: string; status?: string }[] };
};

export const COMPUTE_K8S_MANIFEST: PluginManifest = parsePluginManifest(
  JSON.parse(readFileSync(new URL("../plugin.json", import.meta.url), "utf8")),
);

const DEF_API = "https://kubernetes.default.svc";
const DEF_NS = "thermite";
const DEF_IMG = "ghcr.io/usethermite/thermite-runner:1.0.0";
const DNS_RE = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;
const LBL_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9._-]{0,61}[a-zA-Z0-9])?$/;
const IMG_RE =
  /^[a-z0-9]+(?:[._-][a-z0-9]+)*(?::[0-9]+)?(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*(?::[A-Za-z0-9_][A-Za-z0-9._-]{0,127})?(?:@sha256:[a-f0-9]{64})?$/;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

const err = (c: ThermiteErrorCode, m: string, d?: unknown) => new ThermiteError(c, m, d);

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

function assertDns(raw: string, field: string): string {
  if (!DNS_RE.test(raw)) throw err("VALIDATION_ERROR", `Invalid Kubernetes ${field} "${raw}"`);
  return raw;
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

function parseCpu(raw: string | undefined): number {
  if (!raw) return 0;
  const s = raw.trim();
  const n = s.endsWith("m") ? Number(s.slice(0, -1)) / 1000 : Number(s);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function parseQty(raw: string | undefined): number {
  if (!raw) return 0;
  const n = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function nodeReady(n: K8sNode): boolean {
  if (n.spec?.unschedulable) return false;
  const c = n.status?.conditions;
  return (
    !Array.isArray(c) || c.length === 0 || c.some((x) => x.type === "Ready" && x.status === "True")
  );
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

export function buildRunnerPodManifest(input: RunnerPodManifestInput) {
  const podName = assertDns(input.podName, "pod name");
  const secretName = assertDns(input.secretName, "secret name");
  const namespace = assertDns(input.namespace, "namespace");
  const image = assertImage(input.image);
  const targetId = input.targetId.trim();
  if (!LBL_RE.test(targetId)) throw err("VALIDATION_ERROR", `Invalid targetId "${input.targetId}"`);
  const label = input.label?.trim();
  if (label !== undefined && !LBL_RE.test(label)) {
    throw err("VALIDATION_ERROR", `Invalid pod label "${input.label}"`);
  }
  const gpuKey =
    targetId === "k8s-nvidia-gpu"
      ? "nvidia.com/gpu"
      : targetId === "k8s-amd-gpu"
        ? "amd.com/gpu"
        : null;
  const gpuRes: Record<string, string> = gpuKey ? { [gpuKey]: "1" } : {};
  const env: readonly K8sEnvVar[] = [
    { name: "THERMITE_RUNNER_NAME", value: podName },
    { name: "THERMITE_NATS_PREFER_WS", value: "1" },
    {
      name: "THERMITE_JOIN_TOKEN",
      valueFrom: { secretKeyRef: { name: secretName, key: "THERMITE_JOIN_TOKEN" } },
    },
    {
      name: "THERMITE_CONTROL_URL",
      valueFrom: { secretKeyRef: { name: secretName, key: "THERMITE_CONTROL_URL" } },
    },
    {
      name: "THERMITE_WS_FALLBACK_URL",
      valueFrom: {
        secretKeyRef: { name: secretName, key: "THERMITE_WS_FALLBACK_URL", optional: true },
      },
    },
  ];
  return {
    apiVersion: "v1" as const,
    kind: "Pod" as const,
    metadata: {
      name: podName,
      namespace,
      labels: {
        "app.kubernetes.io/managed-by": "thermite",
        "thermite.instance-id": podName,
        "thermite.target-id": targetId,
        ...(label ? { "thermite.label": label } : {}),
      } as R<Record<string, string>>,
    },
    spec: {
      automountServiceAccountToken: false as const,
      restartPolicy: "Never" as const,
      securityContext: {
        runAsNonRoot: true as const,
        runAsUser: 10001,
        runAsGroup: 10001,
        fsGroup: 10001,
        seccompProfile: { type: "RuntimeDefault" as const },
      },
      containers: [
        {
          name: "runner" as const,
          image,
          imagePullPolicy: "IfNotPresent" as const,
          env,
          resources: {
            requests: { cpu: "500m", memory: "512Mi", ...gpuRes } as R<Record<string, string>>,
            limits: { memory: "4Gi", ...gpuRes } as R<Record<string, string>>,
          },
          securityContext: {
            runAsNonRoot: true as const,
            allowPrivilegeEscalation: false as const,
            readOnlyRootFilesystem: true as const,
            capabilities: { drop: ["ALL"] as const },
          },
          volumeMounts: [
            { name: "scratch", mountPath: "/tmp" },
            { name: "scratch", mountPath: "/var/lib/thermite", subPath: "thermite" },
          ],
        },
      ] as const,
      volumes: [{ name: "scratch", emptyDir: { sizeLimit: "1Gi" } }],
    },
  };
}

export function createK8sComputeDriver(opts?: K8sComputeDriverOptions): ComputePlugin {
  const apiServer = assertUrl(opts?.apiServer ?? DEF_API, "apiServer");
  const namespace = assertDns(opts?.namespace ?? DEF_NS, "namespace");
  const defaultImage = assertImage(opts?.defaultImage ?? DEF_IMG);
  const fetchFn = opts?.fetch ?? globalThis.fetch;
  const pollMs = opts?.pollIntervalMs ?? 250;
  const timeoutMs = opts?.enrollTimeoutMs ?? 60_000;
  if (!Number.isFinite(pollMs) || pollMs < 1 || !Number.isFinite(timeoutMs) || timeoutMs < 1) {
    throw err("VALIDATION_ERROR", "pollIntervalMs and enrollTimeoutMs must be positive");
  }
  const instances = new Map<string, TrackedPod>();

  const resolveToken = async (): Promise<string> => {
    const tok = ((opts?.getToken ? await opts.getToken() : undefined) ?? opts?.token ?? "").trim();
    if (!tok) throw err("UNAUTHORIZED", "Missing Kubernetes API bearer token (k8s_token)");
    return tok;
  };

  async function k8sReq<T>(
    method: "GET" | "POST" | "DELETE",
    path: string,
    extra?: {
      body?: unknown;
      allow404?: boolean;
      ignoreAbort?: boolean;
      secrets?: readonly string[];
    },
  ): Promise<T | null> {
    const tok = await resolveToken();
    const secrets = [tok, ...(extra?.secrets ?? [])];
    let res: Response;
    try {
      res = await fetchFn(`${apiServer}${path}`, {
        method,
        redirect: "manual",
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${tok}`,
          ...(extra?.body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        ...(extra?.body !== undefined ? { body: JSON.stringify(extra.body) } : {}),
        ...(opts?.signal && !extra?.ignoreAbort ? { signal: opts.signal } : {}),
      });
    } catch (e) {
      throw err(
        "INTERNAL",
        `Kubernetes API ${method} ${path} failed: ${scrub(e instanceof Error ? e.message : String(e), secrets)}`,
      );
    }
    if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) {
      await res.body?.cancel().catch(() => {});
      throw err("INTERNAL", `Kubernetes API ${method} ${path} rejected redirect (${res.status})`);
    }
    if (extra?.allow404 && res.status === 404) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    const text = await res.text().catch(() => "");
    if (!res.ok) {
      const d = scrub(text, secrets).slice(0, 240) || res.statusText || "HTTP error";
      const code: ThermiteErrorCode =
        res.status === 401
          ? "UNAUTHORIZED"
          : res.status === 403
            ? "FORBIDDEN"
            : res.status === 404
              ? "NOT_FOUND"
              : "INTERNAL";
      throw err(code, `Kubernetes API ${method} ${path} failed (${res.status}): ${d}`);
    }
    if (!text.trim()) return null;
    try {
      return JSON.parse(text) as T;
    } catch {
      throw err("INTERNAL", `Kubernetes API ${method} ${path} returned invalid JSON`);
    }
  }

  async function checkPodStatus(podName: string, secrets: readonly string[]): Promise<boolean> {
    const pod = await k8sReq<K8sPodStatus>(
      "GET",
      `/api/v1/namespaces/${namespace}/pods/${podName}`,
      { secrets },
    );
    const phase = pod?.status?.phase ?? "";
    if (phase === "Failed" || phase === "Succeeded") {
      const msg = scrub(pod?.status?.message ?? `pod entered ${phase} phase`, secrets).slice(
        0,
        240,
      );
      throw err("INTERNAL", `Runner pod "${podName}" terminated prematurely (${phase}): ${msg}`);
    }
    const conds = pod?.status?.conditions ?? [];
    return (
      phase === "Running" &&
      (conds.length === 0 || conds.some((c) => c.type === "Ready" && c.status === "True"))
    );
  }

  async function waitPodReady(podName: string, deadline: number, secrets: readonly string[]) {
    while (Date.now() <= deadline) {
      if (await checkPodStatus(podName, secrets)) return;
      if (Date.now() >= deadline) break;
      await sleep(Math.min(pollMs, Math.max(1, deadline - Date.now())), opts?.signal);
    }
    throw err("INTERNAL", `Timed out waiting for Kubernetes pod "${podName}" to become ready`);
  }

  async function resolveMachine(
    inst: TrackedPod,
    deadline: number,
    preExistingIds: ReadonlySet<string>,
    secrets: readonly string[],
  ): Promise<K8sEnrolledMachine> {
    if (opts?.waitForMachine) {
      const m = await opts.waitForMachine({
        instanceId: inst.instanceId,
        podName: inst.podName,
        runnerName: inst.runnerName,
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
      if (!m.machineId.trim())
        throw err("INTERNAL", "Enrolled Kubernetes runner returned empty id");
      if (m.wallPassed !== true) {
        throw err("FORBIDDEN", `Runner "${m.machineId.trim()}" failed wall self-test`);
      }
      return m;
    }
    if (!opts?.listMachines) {
      throw err("INTERNAL", "compute-k8s requires waitForMachine or listMachines");
    }
    let lastPending: K8sEnrolledMachine | null = null;
    while (Date.now() <= deadline) {
      await checkPodStatus(inst.podName, secrets);
      const machines = await opts.listMachines();
      const candidates = machines.filter(
        (m) =>
          !preExistingIds.has(m.machineId) &&
          (m.name === inst.runnerName || m.machineId === inst.instanceId),
      );
      const retired = candidates.find((m) => m.status === "retired");
      if (retired) {
        throw err(
          "FORBIDDEN",
          `Runner "${retired.machineId}" was retired before wall verification`,
        );
      }
      const ready = candidates.find(
        (m) => (m.status === undefined || m.status === "online") && m.wallPassed === true,
      );
      if (ready) {
        if (!ready.machineId.trim()) {
          throw err("INTERNAL", "Enrolled Kubernetes runner returned empty machineId");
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
        `Timed out waiting for runner "${lastPending.machineId}" wall self-test to pass`,
      );
    }
    throw err("INTERNAL", `Timed out waiting for runner "${inst.runnerName}" to enroll`);
  }

  return {
    id: COMPUTE_K8S_MANIFEST.name,
    version: COMPUTE_K8S_MANIFEST.version,
    async discover() {
      const data = await k8sReq<{ items?: K8sNode[] }>("GET", "/api/v1/nodes");
      const nodes = Array.isArray(data?.items) ? data.items : [];
      let [cpuCores, cpuN, nvTot, nvRdy, nvN, amdTot, amdRdy, amdN] = [0, 0, 0, 0, 0, 0, 0, 0];
      for (const n of nodes) {
        const a = n.status?.allocatable ?? {};
        const rdy = nodeReady(n);
        const cpu = parseCpu(a.cpu);
        if (cpu > 0 && rdy) [cpuCores, cpuN] = [cpuCores + cpu, cpuN + 1];
        const nv = parseQty(a["nvidia.com/gpu"]);
        if (nv > 0) {
          nvTot += nv;
          if (rdy) [nvRdy, nvN] = [nvRdy + nv, nvN + 1];
        }
        const amd = parseQty(a["amd.com/gpu"]);
        if (amd > 0) {
          amdTot += amd;
          if (rdy) [amdRdy, amdN] = [amdRdy + amd, amdN + 1];
        }
      }
      const out: { id: string; label: string; kind: string; available: boolean }[] = [];
      if (nvTot > 0) {
        out.push({
          id: "k8s-nvidia-gpu",
          label: `Kubernetes NVIDIA GPU (${nvRdy} ready across ${nvN} node(s))`,
          kind: "k8s",
          available: nvRdy > 0,
        });
      }
      if (amdTot > 0) {
        out.push({
          id: "k8s-amd-gpu",
          label: `Kubernetes AMD GPU (${amdRdy} ready across ${amdN} node(s))`,
          kind: "k8s",
          available: amdRdy > 0,
        });
      }
      if (nodes.length > 0) {
        out.push({
          id: "k8s-cpu",
          label: `Kubernetes CPU (${Math.floor(cpuCores)} cores across ${cpuN} node(s))`,
          kind: "k8s",
          available: cpuCores > 0,
        });
      }
      return out;
    },
    async provision(spec) {
      await resolveToken();
      const image = assertImage(spec.image ?? defaultImage);
      const targetId = spec.targetId.trim();
      if (!LBL_RE.test(targetId)) {
        throw err("VALIDATION_ERROR", `Invalid targetId "${spec.targetId}"`);
      }
      const label = spec.label?.trim();
      if (label !== undefined && !LBL_RE.test(label)) {
        throw err("VALIDATION_ERROR", "Invalid label");
      }
      const slug =
        targetId
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-+|-+$/g, "")
          .slice(0, 24) || "pool";
      const instanceId = assertDns(`th-${slug}-${randomBytes(4).toString("hex")}`, "instanceId");
      const secretName = assertDns(`${instanceId}-join`, "secret name");
      const manifest = buildRunnerPodManifest({
        podName: instanceId,
        secretName,
        namespace,
        image,
        targetId,
        ...(label ? { label } : {}),
      });
      instances.set(instanceId, {
        instanceId,
        podName: instanceId,
        secretName,
        targetId,
        runnerName: instanceId,
        manifest,
      });
      return { instanceId, targetId, status: "pending" };
    },
    async enroll(instanceId, joinToken, controlUrl) {
      const inst = instances.get(instanceId);
      if (!inst) throw err("NOT_FOUND", `Unknown Kubernetes instance "${instanceId}"`);
      const tok = joinToken.trim();
      if (!tok || hasCtrl(joinToken)) throw err("VALIDATION_ERROR", "Invalid joinToken");
      const url = assertUrl(controlUrl, "controlUrl");
      const parsedUrl = new URL(url);
      const wsFallback = `${parsedUrl.protocol === "https:" ? "wss:" : "ws:"}//${parsedUrl.host}/nats`;
      const apiToken = await resolveToken();
      const secrets = [apiToken, tok];
      const preExistingIds = new Set<string>();
      if (!opts?.waitForMachine && opts?.listMachines) {
        for (const m of await opts.listMachines()) preExistingIds.add(m.machineId);
      }
      const deadline = Date.now() + timeoutMs;
      try {
        await k8sReq("POST", `/api/v1/namespaces/${namespace}/secrets`, {
          secrets,
          body: {
            apiVersion: "v1",
            kind: "Secret",
            metadata: {
              name: inst.secretName,
              namespace,
              labels: {
                "app.kubernetes.io/managed-by": "thermite",
                "thermite.instance-id": inst.instanceId,
              },
            },
            type: "Opaque",
            stringData: {
              THERMITE_JOIN_TOKEN: tok,
              THERMITE_CONTROL_URL: url,
              THERMITE_WS_FALLBACK_URL: wsFallback,
            },
          },
        });
        await k8sReq("POST", `/api/v1/namespaces/${namespace}/pods`, {
          body: inst.manifest,
          secrets,
        });
        await waitPodReady(inst.podName, deadline, secrets);
        const machine = await resolveMachine(inst, deadline, preExistingIds, secrets);
        return { machineId: machine.machineId.trim() };
      } catch (e) {
        await k8sReq("DELETE", `/api/v1/namespaces/${namespace}/pods/${inst.podName}`, {
          allow404: true,
          ignoreAbort: true,
          secrets,
        }).catch(() => {});
        instances.delete(inst.instanceId);
        if (e instanceof ThermiteError) {
          const det = e.details !== undefined ? scrubUnknown(e.details, secrets) : undefined;
          throw err(e.code, scrub(e.message, secrets), det);
        }
        throw err("INTERNAL", scrub(e instanceof Error ? e.message : String(e), secrets));
      } finally {
        await k8sReq("DELETE", `/api/v1/namespaces/${namespace}/secrets/${inst.secretName}`, {
          allow404: true,
          ignoreAbort: true,
          secrets,
        }).catch(() => {});
      }
    },
    async terminate(instanceId) {
      const safeId = assertDns(instanceId, "instanceId");
      const inst = instances.get(safeId);
      const podName = inst?.podName ?? safeId;
      const secretName = inst?.secretName ?? (safeId.length <= 58 ? `${safeId}-join` : null);
      await k8sReq("DELETE", `/api/v1/namespaces/${namespace}/pods/${podName}`, { allow404: true });
      if (secretName) {
        await k8sReq("DELETE", `/api/v1/namespaces/${namespace}/secrets/${secretName}`, {
          allow404: true,
        });
      }
      instances.delete(safeId);
    },
  };
}

export function createK8sComputePlugin(opts?: K8sComputePluginOptions): {
  manifest: PluginManifest;
  setup: PluginSetup;
} {
  const setup: PluginSetup = (t: PluginApi) => {
    const num = (v: string | undefined, fb: number) => (v?.trim() ? Number(v.trim()) : fb);
    const compute = createK8sComputeDriver({
      ...opts,
      apiServer: opts?.apiServer ?? (t.settings.apiServer?.trim() || DEF_API),
      namespace: opts?.namespace ?? (t.settings.namespace?.trim() || DEF_NS),
      defaultImage: opts?.defaultImage ?? (t.settings.defaultImage?.trim() || DEF_IMG),
      pollIntervalMs: opts?.pollIntervalMs ?? num(t.settings.pollIntervalMs, 250),
      enrollTimeoutMs: opts?.enrollTimeoutMs ?? num(t.settings.enrollTimeoutMs, 60_000),
      signal: opts?.signal ?? t.signal,
      getToken:
        opts?.getToken ?? (async () => (await t.secrets.get("k8s_token")) ?? opts?.token ?? null),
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
          name: "compute-k8s.discover",
          summary: "Discover allocatable Kubernetes CPU and GPU pools.",
          capability: "compute-k8s:read",
          idempotent: true,
          mcp: { readOnly: true },
          http: { method: "GET", path: "/v1/plugins/compute-k8s/targets" },
          input: z.object({}),
          output: z.object({ targets: z.array(tOut) }),
        },
        async () => ({ targets: [...(await compute.discover())] }),
      ),
      definePluginAction(
        {
          name: "compute-k8s.provision",
          summary: "Provision a hardened Kubernetes runner Pod.",
          capability: "compute-k8s:manage",
          http: { method: "POST", path: "/v1/plugins/compute-k8s/provision" },
          input: z.object({ targetId: s1, label: s1.optional(), image: s1.optional() }),
          output: z.object({ instanceId: s1, targetId: s1, status: s1 }),
        },
        async (input) => compute.provision(input),
      ),
      definePluginAction(
        {
          name: "compute-k8s.terminate",
          summary: "Delete a Kubernetes runner Pod and its ephemeral join Secret.",
          capability: "compute-k8s:manage",
          idempotent: true,
          mcp: { destructive: true },
          http: { method: "POST", path: "/v1/plugins/compute-k8s/terminate" },
          input: z.object({ instanceId: s1 }),
          output: z.object({ instanceId: s1, terminated: z.literal(true) }),
        },
        async ({ instanceId }) => {
          await compute.terminate(instanceId);
          return { instanceId, terminated: true as const };
        },
      ),
    ]);
    t.provide({ compute } satisfies K8sComputeProvidedApi);
  };
  return { manifest: COMPUTE_K8S_MANIFEST, setup };
}
