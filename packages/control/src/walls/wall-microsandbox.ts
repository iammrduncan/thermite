import fs from "node:fs/promises";
import type * as P from "@thermite/core/plugin";
import * as J from "./jail.ts";

type R<T> = Readonly<T>;
type B1 = { runtime?: MicrosandboxRuntime; image?: string; kernel?: string; vcpus?: number };
type B2 = { env?: R<Record<string, string>>; proxyBridge?: string };
type P1 = { platform?: NodeJS.Platform; arch?: string; runtime?: MicrosandboxRuntime };
type P2 = { checkAccess?: (p: string, m: number) => Promise<void>; execRunner?: J.WallExecRunner };
type M1 = { image?: string; kernel?: string; vcpus?: number };
type M2 = { onTeardown?: (id: string) => void | Promise<void> };
export type MicrosandboxRuntime = "msb" | "krunvm" | "krunkit";
export type BuildMicrosandboxOptions = R<B1 & B2>;
export type ProbeMicrosandboxOptions = R<P1 & P2>;
export type MicrosandboxProbeResult = Awaited<ReturnType<typeof probeMicrosandboxHost>>;
export type WallMicrosandboxOptions = ProbeMicrosandboxOptions & R<M1 & M2>;

export function buildMicrosandboxArgs(s: P.ZoneSpec, argv: readonly string[], o?: R<B1 & B2>) {
  const [rt, img] = [o?.runtime ?? "msb", o?.image ?? "thermite-microvm:latest"];
  const [vcpus, br] = [Math.max(1, o?.vcpus ?? 2), o?.proxyBridge ?? s.proxySocketOrUrl];
  const a = rt === "msb" ? ["run"] : rt === "krunvm" ? ["start"] : [];
  a.push("--image", img, ...(o?.kernel ? ["--kernel", o.kernel] : []));
  a.push("--memory", `${s.limits.memoryMb}`, "--cpus", `${vcpus}`, "--workdir", "/workspace");
  a.push("--mount", `${s.workspaceDir}:/workspace:rw`, "--mount", `${s.scratchDir}:/tmp:rw`);
  for (const ro of s.readOnlyMounts ?? []) {
    const [src, tgt] = typeof ro === "string" ? [ro, ro] : [ro.source, ro.target];
    a.push("--mount", `${src}:${tgt}:ro`);
  }
  a.push(...(br ? ["--network=proxy", "--proxy", br] : ["--network=none"]));
  const pEnv = br ? { HTTP_PROXY: br, HTTPS_PROXY: br } : undefined;
  for (const [k, v] of Object.entries(J.scrubEnv({ ...o?.env, ...pEnv })))
    a.push("--env", `${k}=${v}`);
  return a.concat("--", argv);
}
export async function probeMicrosandboxHost(o?: ProbeMicrosandboxOptions) {
  const [plat, arch] = [o?.platform ?? process.platform, o?.arch ?? process.arch];
  const check = o?.checkAccess ?? ((p: string, m: number) => fs.access(p, m));
  const run = o?.execRunner ?? J.spawnWallProcessGroup;
  const rw = fs.constants.R_OK | fs.constants.W_OK;
  if (plat !== "linux" && plat !== "darwin")
    return { ok: false, reason: `Unsupported platform for libkrun microVM: ${plat}/${arch}` };
  if (plat === "darwin" && arch !== "arm64")
    return { ok: false, reason: `macOS libkrun requires Apple Silicon (arm64 HVF), got ${arch}` };
  if (plat === "linux" && (await check("/dev/kvm", rw).catch(() => true)))
    return { ok: false, reason: "/dev/kvm is not accessible (R/W required for libkrun)" };
  const hypervisor = plat === "linux" ? ("kvm" as const) : ("hvf" as const);
  const bins = o?.runtime ? [o.runtime] : (["msb", "krunvm", "krunkit"] as const);
  for (const bin of bins) {
    const r = await run([bin, "--version"], { timeoutMs: 5_000 }).catch(() => null);
    if (r?.exitCode === 0 && !r.timedOut && !r.cancelled)
      return { ok: true, runtime: bin, hypervisor };
  }
  return { ok: false, reason: `No libkrun runtime binary found (tried ${bins.join(", ")})` };
}
export function createWallMicrosandboxPlugin(opts?: WallMicrosandboxOptions): P.WallPlugin {
  const run = opts?.execRunner ?? J.spawnWallProcessGroup;
  const createZone = async (spec: P.ZoneSpec): Promise<P.Zone> => {
    const p = await probeMicrosandboxHost(opts);
    if (!p.ok || !p.runtime) throw new Error(p.reason ?? "wall-microsandbox unavailable");
    const [runtime, { root, scratch, id, base }] = [p.runtime, await J.initZoneFs(spec, "vm")];
    const bo0 = { runtime, image: opts?.image, kernel: opts?.kernel, vcpus: opts?.vcpus };
    return {
      ...base,
      async exec(argv, o) {
        const bo = { ...bo0, env: o?.env };
        const s = { ...spec, workspaceDir: root, scratchDir: scratch };
        const args = buildMicrosandboxArgs(s, argv, bo);
        const timeoutMs = o?.timeoutMs ?? spec.limits.timeoutMs;
        const r = await run([runtime, ...args], { cwd: root, timeoutMs, signal: o?.signal });
        if (r.timedOut || r.cancelled) await opts?.onTeardown?.(id);
        return r;
      },
      async destroy() {
        await opts?.onTeardown?.(id);
        await fs.rm(spec.scratchDir, { recursive: true, force: true });
      },
    };
  };
  return {
    id: "wall-microsandbox",
    version: "1.0.0",
    capabilities: { boundary: "microvm", localShell: true, externalCli: true, networkProxy: true },
    probeAvailable: async () => {
      const p = await probeMicrosandboxHost(opts);
      return p.ok ? { ok: true } : { ok: false, reason: p.reason };
    },
    createZone,
    async selfTest(t: P.WallSelfTestTargets): Promise<P.WallSelfTestReport> {
      const p = await probeMicrosandboxHost(opts);
      if (!p.ok) return J.unavailReport("wall-microsandbox", "microvm", p.reason, ["orphan_kill"]);
      return J.runExecWallSelfTest("wall-microsandbox", "microvm", createZone, t);
    },
  };
}
