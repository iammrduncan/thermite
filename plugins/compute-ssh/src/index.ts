import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { definePluginAction } from "@thermite/core/api";
import { ThermiteError, type ThermiteErrorCode } from "@thermite/core/errors";
import type { ComputePlugin, PluginApi, PluginManifest, PluginSetup } from "@thermite/core/plugin";
import { parsePluginManifest } from "@thermite/core/plugin";
import { z } from "zod";

type R<T> = Readonly<T>;
export type SshStrictHostKeyChecking = "yes" | "accept-new";
export type SshWallMode = "container" | "host";
export type SshTargetConfig = R<{
  id: string;
  label: string;
  host: string;
  port?: number;
  user: string;
  identityFile?: string;
  strictHostKeyChecking?: SshStrictHostKeyChecking;
  wallMode?: SshWallMode;
  runnerDir?: string;
}>;
export type SshExecRequest = R<{
  file: string;
  args: readonly string[];
  stdin?: string;
  timeoutMs: number;
  signal?: AbortSignal;
}>;
export type SshExecResult = R<{ exitCode: number; stdout: string; stderr: string }>;
export type SshExecFn = (req: SshExecRequest) => Promise<SshExecResult>;
export type SshComputeDriverOptions = R<{
  targets?: readonly SshTargetConfig[];
  sshBin?: string;
  connectTimeoutSeconds?: number;
  commandTimeoutMs?: number;
  signal?: AbortSignal;
  exec?: SshExecFn;
  log?: (...parts: unknown[]) => void;
}>;
export type SshComputePluginOptions = SshComputeDriverOptions;
export type SshComputeProvidedApi = R<{ compute: ComputePlugin }>;

type ValidTarget = R<
  Omit<SshTargetConfig, "port" | "strictHostKeyChecking"> & {
    port: number;
    strictHostKeyChecking: SshStrictHostKeyChecking;
  }
>;
type Tracked = {
  readonly instanceId: string;
  readonly target: ValidTarget;
  readonly label?: string;
  status: "provisioned" | "enrolled";
  machineId?: string;
};

export const COMPUTE_SSH_MANIFEST: PluginManifest = parsePluginManifest(
  JSON.parse(readFileSync(new URL("../plugin.json", import.meta.url), "utf8")),
);

const MAX_OUT = 1024 * 1024;
const ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const USER_RE = /^[a-zA-Z_][a-zA-Z0-9._-]{0,63}$/;
const HOST_RE =
  /^(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*|\[[0-9a-fA-F:]+\])$/;
const PATH_RE = /^[a-zA-Z0-9_~./][a-zA-Z0-9_~./+-]{0,255}$/;
const BIN_RE = /^[a-zA-Z0-9._/+-]{1,256}$/;
const STRICT_MODES = new Set<SshStrictHostKeyChecking>(["yes", "accept-new"]);
const WALL_MODES = new Set<SshWallMode>(["container", "host"]);
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

const err = (c: ThermiteErrorCode, m: string, d?: unknown) => new ThermiteError(c, m, d);
const shQuote = (v: string) => `'${v.replaceAll("'", "'\\''")}'`;

function shQuotePath(p: string): string {
  if (p === "~") return '"$HOME"';
  if (p.startsWith("~/")) return `"$HOME"/${shQuote(p.slice(2))}`;
  return shQuote(p);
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

function assertPath(raw: string, field: string): string {
  if (!raw || raw.startsWith("-") || hasCtrl(raw) || /\s/.test(raw)) {
    throw err("VALIDATION_ERROR", `Invalid SSH ${field}`);
  }
  if (!PATH_RE.test(raw) || /(?:^|\/)\.\.(?:\/|$)/.test(raw)) {
    throw err("VALIDATION_ERROR", `Invalid SSH ${field} "${raw}"`);
  }
  if (raw.startsWith("~") && raw !== "~" && !raw.startsWith("~/")) {
    throw err("VALIDATION_ERROR", `Invalid SSH ${field}: only ~/ tilde prefix is supported`);
  }
  if (raw.slice(1).includes("~")) {
    throw err("VALIDATION_ERROR", `Invalid SSH ${field}: unexpected tilde`);
  }
  return raw;
}

function validateTarget(raw: SshTargetConfig): ValidTarget {
  if (!raw || typeof raw !== "object") throw err("VALIDATION_ERROR", "SSH target must be object");
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (!ID_RE.test(id)) throw err("VALIDATION_ERROR", `Invalid SSH target id "${id}"`);
  const label = typeof raw.label === "string" ? raw.label.trim() : "";
  if (!label || hasCtrl(label) || label.length > 128) {
    throw err("VALIDATION_ERROR", `Invalid SSH label for "${id}"`);
  }
  const host = typeof raw.host === "string" ? raw.host : "";
  if (!host || host.startsWith("-") || /\s/.test(host) || hasCtrl(host) || !HOST_RE.test(host)) {
    throw err("VALIDATION_ERROR", `Invalid SSH host "${host}"`);
  }
  const user = typeof raw.user === "string" ? raw.user : "";
  if (!user || user.startsWith("-") || /\s/.test(user) || hasCtrl(user) || !USER_RE.test(user)) {
    throw err("VALIDATION_ERROR", `Invalid SSH user "${user}"`);
  }
  const port = raw.port ?? 22;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw err("VALIDATION_ERROR", `Invalid SSH port ${String(raw.port)}`);
  }
  const strict = raw.strictHostKeyChecking ?? "yes";
  if (!STRICT_MODES.has(strict)) {
    throw err(
      "VALIDATION_ERROR",
      `Invalid strictHostKeyChecking "${String(strict)}" (expected "yes" or "accept-new")`,
    );
  }
  if (raw.wallMode !== undefined && !WALL_MODES.has(raw.wallMode)) {
    throw err("VALIDATION_ERROR", `Invalid wallMode "${String(raw.wallMode)}"`);
  }
  const idFile =
    raw.identityFile !== undefined ? assertPath(raw.identityFile, "identityFile") : undefined;
  const rDir = raw.runnerDir !== undefined ? assertPath(raw.runnerDir, "runnerDir") : undefined;
  return {
    id,
    label,
    host,
    port,
    user,
    strictHostKeyChecking: strict,
    ...(idFile !== undefined ? { identityFile: idFile } : {}),
    ...(raw.wallMode !== undefined ? { wallMode: raw.wallMode } : {}),
    ...(rDir !== undefined ? { runnerDir: rDir } : {}),
  };
}

function validateControlUrl(raw: string): string {
  const s = raw.trim();
  if (!s || s.startsWith("-") || hasCtrl(s) || /\s/.test(s)) {
    throw err("VALIDATION_ERROR", "Invalid controlUrl");
  }
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    throw err("VALIDATION_ERROR", "Malformed controlUrl");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw err("VALIDATION_ERROR", `Unsupported controlUrl protocol "${u.protocol}"`);
  }
  if (u.username || u.password) throw err("VALIDATION_ERROR", "Credentials not allowed in URL");
  if (u.search || u.hash) {
    throw err("VALIDATION_ERROR", "Query strings and fragments are not allowed in controlUrl");
  }
  if (!HOST_RE.test(u.hostname)) throw err("VALIDATION_ERROR", "Invalid controlUrl host");
  if (u.protocol === "http:" && !LOOPBACK_HOSTS.has(u.hostname.toLowerCase())) {
    throw err("VALIDATION_ERROR", "Cleartext http:// controlUrl is only allowed on loopback hosts");
  }
  return u.toString().replace(/\/+$/, "");
}

function defaultExec(req: SshExecRequest): Promise<SshExecResult> {
  if (req.signal?.aborted) return Promise.reject(err("INTERNAL", "SSH command aborted"));
  return new Promise((resolve, reject) => {
    const child = spawn(req.file, [...req.args], { shell: false, stdio: ["pipe", "pipe", "pipe"] });
    let [stdout, stderr, timedOut, aborted] = ["", "", false, false];
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const append = (cur: string, chunk: Buffer | string) =>
      cur.length >= MAX_OUT ? cur : cur + String(chunk).slice(0, MAX_OUT - cur.length);
    const killChild = () => {
      child.kill("SIGTERM");
      if (!killTimer) {
        killTimer = setTimeout(() => child.kill("SIGKILL"), 1_000);
        killTimer.unref();
      }
    };
    const onAbort = () => {
      aborted = true;
      killChild();
    };
    const cleanup = () => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      req.signal?.removeEventListener("abort", onAbort);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, req.timeoutMs);
    timer.unref();
    req.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", (c) => {
      stdout = append(stdout, c);
    });
    child.stderr.on("data", (c) => {
      stderr = append(stderr, c);
    });
    child.stdin.on("error", () => {});
    child.on("error", (e) => {
      cleanup();
      reject(e);
    });
    child.on("close", (code) => {
      cleanup();
      if (aborted) reject(err("INTERNAL", "SSH command aborted"));
      else if (timedOut) reject(err("INTERNAL", `SSH command timed out after ${req.timeoutMs}ms`));
      else resolve({ exitCode: code ?? 1, stdout, stderr });
    });
    if (req.stdin !== undefined) child.stdin.write(req.stdin, "utf8");
    child.stdin.end();
  });
}

function buildSshArgs(t: ValidTarget, timeoutSec: number, remoteCmd: string): string[] {
  const sshHost = t.host.startsWith("[") && t.host.endsWith("]") ? t.host.slice(1, -1) : t.host;
  return [
    "-o",
    "BatchMode=yes",
    "-o",
    `ConnectTimeout=${timeoutSec}`,
    "-o",
    `StrictHostKeyChecking=${t.strictHostKeyChecking}`,
    "-o",
    "ClearAllForwardings=yes",
    "-o",
    "ForwardAgent=no",
    "-o",
    "ForwardX11=no",
    "-p",
    String(t.port),
    ...(t.identityFile ? ["-i", t.identityFile] : []),
    "--",
    `${t.user}@${sshHost}`,
    remoteCmd,
  ];
}

function parseJoinOutput(stdout: string, secrets: readonly string[]): { machineId: string } {
  const trimmed = stdout.trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw err("INTERNAL", `Invalid thermite join JSON: ${scrub(trimmed, secrets).slice(0, 200)}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw err("INTERNAL", "Remote thermite join returned non-object payload");
  }
  const obj = parsed as Record<string, unknown>;
  const proof =
    obj.wallProof && typeof obj.wallProof === "object"
      ? (obj.wallProof as Record<string, unknown>)
      : null;
  if (proof?.passed !== true) {
    const detail = typeof proof?.detail === "string" ? proof.detail : "wall proof failed";
    throw err("FORBIDDEN", `Runner wall self-test failed: ${scrub(detail, secrets).slice(0, 240)}`);
  }
  const machineId = typeof obj.machineId === "string" ? obj.machineId.trim() : "";
  if (!machineId || !ID_RE.test(machineId)) {
    throw err("INTERNAL", "Remote thermite join returned missing or invalid machineId");
  }
  return { machineId };
}

export function createSshComputeDriver(opts?: SshComputeDriverOptions): ComputePlugin {
  const sshBin = (opts?.sshBin ?? "ssh").trim();
  if (!sshBin || sshBin.startsWith("-") || !BIN_RE.test(sshBin) || hasCtrl(sshBin)) {
    throw err("VALIDATION_ERROR", `Invalid sshBin "${opts?.sshBin ?? ""}"`);
  }
  const connectTimeoutSec = opts?.connectTimeoutSeconds ?? 5;
  if (!Number.isInteger(connectTimeoutSec) || connectTimeoutSec < 1 || connectTimeoutSec > 120) {
    throw err("VALIDATION_ERROR", "Invalid connectTimeoutSeconds");
  }
  const cmdTimeoutMs = opts?.commandTimeoutMs ?? 30_000;
  if (!Number.isInteger(cmdTimeoutMs) || cmdTimeoutMs < 1 || cmdTimeoutMs > 600_000) {
    throw err("VALIDATION_ERROR", "Invalid commandTimeoutMs");
  }
  const execFn = opts?.exec ?? defaultExec;
  const targetMap = new Map<string, ValidTarget>();
  for (const raw of opts?.targets ?? []) {
    const valid = validateTarget(raw);
    if (targetMap.has(valid.id)) throw err("VALIDATION_ERROR", `Duplicate target "${valid.id}"`);
    targetMap.set(valid.id, valid);
  }
  const instances = new Map<string, Tracked>();

  const runRemote = async (
    target: ValidTarget,
    cmd: string,
    extra?: { stdin?: string; timeoutMs?: number; secrets?: readonly string[] },
  ): Promise<SshExecResult> => {
    const secrets = extra?.secrets ?? [];
    if (opts?.signal?.aborted) throw err("INTERNAL", `SSH command aborted on "${target.id}"`);
    try {
      return await execFn({
        file: sshBin,
        args: buildSshArgs(target, connectTimeoutSec, cmd),
        ...(extra?.stdin !== undefined ? { stdin: extra.stdin } : {}),
        ...(opts?.signal ? { signal: opts.signal } : {}),
        timeoutMs: extra?.timeoutMs ?? cmdTimeoutMs,
      });
    } catch (e) {
      if (e instanceof ThermiteError) {
        const det = e.details !== undefined ? scrubUnknown(e.details, secrets) : undefined;
        throw err(e.code, scrub(e.message, secrets), det);
      }
      const m = scrub(e instanceof Error ? e.message : String(e), secrets);
      throw err("INTERNAL", `SSH execution failed on "${target.id}": ${m}`);
    }
  };

  return {
    id: COMPUTE_SSH_MANIFEST.name,
    version: COMPUTE_SSH_MANIFEST.version,
    async discover() {
      return Promise.all(
        [...targetMap.values()].map(async (t) => {
          try {
            const res = await runRemote(t, "true", { timeoutMs: (connectTimeoutSec + 5) * 1_000 });
            return { id: t.id, label: t.label, kind: "ssh", available: res.exitCode === 0 };
          } catch {
            return { id: t.id, label: t.label, kind: "ssh", available: false };
          }
        }),
      );
    },
    async provision(spec) {
      const target = targetMap.get(spec.targetId);
      if (!target) throw err("NOT_FOUND", `Unknown SSH target "${spec.targetId}"`);
      const label = spec.label?.trim();
      if (label !== undefined && !ID_RE.test(label)) {
        throw err("VALIDATION_ERROR", `Invalid instance label "${spec.label}"`);
      }
      const pre = await runRemote(target, "node -v && thermite --version");
      if (pre.exitCode !== 0) {
        const msg = (pre.stderr || pre.stdout).trim() || `exit ${pre.exitCode}`;
        throw err("INTERNAL", `SSH preflight failed on "${target.id}": ${msg.slice(0, 240)}`);
      }
      const instanceId = `ssh_${target.id}_${randomBytes(6).toString("hex")}`;
      instances.set(instanceId, {
        instanceId,
        target,
        ...(label ? { label } : {}),
        status: "provisioned",
      });
      return { instanceId, targetId: target.id, status: "provisioned" };
    },
    async enroll(instanceId, joinToken, controlUrl) {
      const inst = instances.get(instanceId);
      if (!inst) throw err("NOT_FOUND", `Unknown SSH instance "${instanceId}"`);
      const tok = joinToken.trim();
      if (!tok || hasCtrl(joinToken)) {
        throw err("VALIDATION_ERROR", "Invalid joinToken: expected non-empty single-line string");
      }
      const url = validateControlUrl(controlUrl);
      const secrets = [tok];
      const parts = ["thermite", "join", shQuote(url), "--json"];
      if (inst.label) parts.push("--name", shQuote(inst.label));
      if (inst.target.runnerDir) parts.push("--config-dir", shQuotePath(inst.target.runnerDir));
      if (inst.target.wallMode) parts.push("--wall", shQuote(inst.target.wallMode));
      const cmd = `IFS= read -r THERMITE_JOIN_TOKEN && [ -n "$THERMITE_JOIN_TOKEN" ] && export THERMITE_JOIN_TOKEN && exec ${parts.join(" ")}`;
      const res = await runRemote(inst.target, cmd, { stdin: `${tok}\n`, secrets });
      if (res.exitCode !== 0) {
        const rawErr = (res.stderr || res.stdout).trim() || `exit ${res.exitCode}`;
        const d = scrub(rawErr, secrets).slice(0, 240);
        throw err("INTERNAL", `Remote thermite join failed on "${inst.target.id}": ${d}`);
      }
      const { machineId } = parseJoinOutput(res.stdout, secrets);
      inst.machineId = machineId;
      inst.status = "enrolled";
      return { machineId };
    },
    async terminate(instanceId) {
      const inst = instances.get(instanceId);
      if (!inst) return;
      const parts = ["thermite", "leave"];
      if (inst.target.runnerDir) parts.push("--config-dir", shQuotePath(inst.target.runnerDir));
      if (inst.machineId) parts.push("--machine-id", shQuote(inst.machineId));
      const res = await runRemote(inst.target, parts.join(" "));
      if (res.exitCode !== 0) {
        const d = (res.stderr || res.stdout).trim() || `exit ${res.exitCode}`;
        throw err(
          "INTERNAL",
          `Remote thermite leave failed on "${inst.target.id}": ${d.slice(0, 240)}`,
        );
      }
      instances.delete(instanceId);
    },
  };
}

export function createSshComputePlugin(opts?: SshComputePluginOptions): {
  manifest: PluginManifest;
  setup: PluginSetup;
} {
  const setup: PluginSetup = (t: PluginApi) => {
    let targets = opts?.targets;
    if (!targets) {
      const raw = t.settings.targets?.trim();
      if (raw) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch {
          throw err("VALIDATION_ERROR", "compute-ssh setting 'targets' must be valid JSON");
        }
        if (!Array.isArray(parsed)) {
          throw err("VALIDATION_ERROR", "compute-ssh setting 'targets' must be a JSON array");
        }
        targets = parsed as SshTargetConfig[];
      }
    }
    const rawTimeout = t.settings.connectTimeoutSeconds?.trim();
    const compute = createSshComputeDriver({
      ...opts,
      targets: targets ?? [],
      sshBin: opts?.sshBin ?? (t.settings.sshBin?.trim() || "ssh"),
      connectTimeoutSeconds: opts?.connectTimeoutSeconds ?? (rawTimeout ? Number(rawTimeout) : 5),
      signal: opts?.signal ?? t.signal,
      log: opts?.log ?? t.log,
    });
    t.registerCompute(compute);
    const s1 = z.string().min(1);
    const tOut = z.object({ id: s1, label: s1, kind: s1, available: z.boolean() });
    t.registerActions([
      definePluginAction(
        {
          name: "compute-ssh.discover",
          summary: "Discover reachable SSH compute targets.",
          capability: "compute-ssh:read",
          idempotent: true,
          mcp: { readOnly: true },
          http: { method: "GET", path: "/v1/plugins/compute-ssh/targets" },
          input: z.object({}),
          output: z.object({ targets: z.array(tOut) }),
        },
        async () => ({ targets: [...(await compute.discover())] }),
      ),
      definePluginAction(
        {
          name: "compute-ssh.provision",
          summary: "Preflight and provision an SSH compute target.",
          capability: "compute-ssh:manage",
          http: { method: "POST", path: "/v1/plugins/compute-ssh/provision" },
          input: z.object({ targetId: s1, label: s1.optional(), image: s1.optional() }),
          output: z.object({ instanceId: s1, targetId: s1, status: s1 }),
        },
        async (input) => compute.provision(input),
      ),
      definePluginAction(
        {
          name: "compute-ssh.terminate",
          summary: "Leave and remove a provisioned SSH compute instance.",
          capability: "compute-ssh:manage",
          idempotent: true,
          mcp: { destructive: true },
          http: { method: "POST", path: "/v1/plugins/compute-ssh/terminate" },
          input: z.object({ instanceId: s1 }),
          output: z.object({ instanceId: s1, terminated: z.literal(true) }),
        },
        async ({ instanceId }) => {
          await compute.terminate(instanceId);
          return { instanceId, terminated: true as const };
        },
      ),
    ]);
    t.provide({ compute } satisfies SshComputeProvidedApi);
  };
  return { manifest: COMPUTE_SSH_MANIFEST, setup };
}
