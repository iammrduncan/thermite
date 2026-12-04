import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type * as P from "@thermite/core/plugin";
import type { ExecChunk, PgidExecOptions as Opt, PgidExecResult } from "../pgid.ts";
import { spawnInProcessGroup } from "../pgid.ts";

const FPROBES = ["secret_read", "state_write", "sibling_read", "network_egress"] as const;
const SAFE_HOST_ENV = ["PATH", "LANG", "LC_ALL", "TERM"] as const;
export const UNISOLATED_HOST_WARNING =
  "UNISOLATED_HOST: --wall host executes jobs directly on the host OS with scrubbed env and -pgid cleanup (no filesystem or network sandbox)";
type R<T> = Readonly<T>;
type Env = Record<string, string>;
type FP = (typeof FPROBES)[number];
type E1 = { timeoutMs?: number; env?: Env; signal?: AbortSignal };
type B1 = { engine: ContainerEngine; image: string; containerName: string; env?: Env };
type W1 = { engine?: ContainerEngine | "auto"; image?: string; execRunner?: ContainerExecRunner };
type ZFn = { exec(a: readonly string[], o?: ContainerExecOptions): Promise<P.ZoneExecResult> };
type MkZ = { createZone(s: P.ZoneSpec): Promise<ContainerZone> };
type RunP = (z: ContainerZone) => Promise<Record<string, string>>;
export type ContainerEngine = "podman" | "docker";
export type ContainerExecRunner = (a: readonly string[], o?: Opt) => Promise<PgidExecResult>;
export type ContainerExecOptions = R<E1 & { onChunk?: (c: ExecChunk) => void }>;
export type ContainerZone = Omit<P.Zone, "exec"> & ZFn;
export type BuildContainerArgsOptions = R<B1>;
export type WallContainerOptions = R<W1>;
export type WallHostOptions = R<{ id?: string; onWarning?: (msg: string) => void }>;
export type HostTestWallOptions = R<{ id?: string; failProbe?: FP }>;
export type ContainerWallPlugin = Omit<P.WallPlugin, "createZone"> & MkZ;
const scrubHostEnv = (scratchDir: string, extra?: Env): Env => {
  const out: Env = { HOME: scratchDir, TMPDIR: scratchDir };
  for (const k of SAFE_HOST_ENV) {
    const v = process.env[k];
    if (v !== undefined) out[k] = v;
  }
  return extra ? Object.assign(out, extra) : out;
};
const tag = (v: string) => v.replace(/[^a-zA-Z0-9_.-]/g, "-").slice(0, 24) || "z";
const isErrno = (e: unknown, c: string) => e instanceof Error && "code" in e && e.code === c;
const miss = (e: unknown) => isErrno(e, "ENOENT") || isErrno(e, "ESRCH");
const rdF = (p: string) => fs.readFile(p, "utf8").catch((e) => (miss(e) ? "" : Promise.reject(e)));
const ignErr = (e: unknown) => (e instanceof Error ? null : Promise.reject(e));
const inside = (r: string, p: string) => {
  const d = path.relative(r, p);
  return d === "" || (!d.startsWith("..") && !path.isAbsolute(d));
};
export function buildContainerArgs(s: P.ZoneSpec, argv: readonly string[], o: R<B1>): string[] {
  const a = ["run", "--rm", "--name", o.containerName, "--network=none", "--read-only"];
  a.push("--cap-drop=ALL", "--security-opt=no-new-privileges", "--pids-limit");
  a.push(String(s.limits.maxProcs ?? 256), "--memory", `${s.limits.memoryMb}m`);
  if (
    typeof s.limits.cpuCores === "number" &&
    Number.isFinite(s.limits.cpuCores) &&
    s.limits.cpuCores > 0
  ) {
    a.push("--cpus", String(s.limits.cpuCores));
  }
  a.push("-w", "/workspace");
  a.push("--tmpfs=/tmp:rw,noexec,nosuid,size=64m", "-v", `${s.workspaceDir}:/workspace:rw`);
  for (const ro of s.readOnlyMounts ?? []) a.push("-v", `${ro}:${ro}:ro`);
  for (const [k, v] of Object.entries(o.env ?? {})) a.push("-e", `${k}=${v}`);
  return a.concat(o.image, argv);
}
async function jailPath(root: string, rel: string, write: boolean): Promise<string> {
  if (rel.includes("\0")) throw new Error("Invalid null byte in path");
  const cand = path.resolve(root, rel);
  if (!inside(root, cand)) throw new Error(`Path escapes workspace: ${rel}`);
  const parts = path.relative(root, cand).split(path.sep).filter(Boolean);
  let cur = root;
  for (const [i, part] of parts.entries()) {
    cur = path.join(cur, part);
    const st = await fs.lstat(cur).catch((e) => (isErrno(e, "ENOENT") ? null : Promise.reject(e)));
    if (!st) {
      if (!write) throw new Error(`Path not found: ${rel}`);
      return path.join(cur, ...parts.slice(i + 1));
    }
    if (st.isSymbolicLink()) {
      cur = await fs.realpath(cur);
      if (!inside(root, cur)) throw new Error(`Symlink escapes workspace: ${rel}`);
    }
  }
  return cur;
}
async function makeZone(spec: P.ZoneSpec, exec: ContainerZone["exec"]): Promise<ContainerZone> {
  const mk = (d: string) => fs.mkdir(d, { recursive: true });
  await Promise.all([mk(spec.workspaceDir), mk(spec.scratchDir)]);
  const root = await fs.realpath(spec.workspaceDir);
  const jp = (rel: string, w = false) => jailPath(root, rel, w);
  const rd = async (rel: string) => fs.readFile(await jp(rel), "utf8");
  const listFiles = async (rel = ".", d = 64) =>
    (await fs.readdir(await jp(rel), { recursive: true, withFileTypes: true }))
      .flatMap((e) => {
        if (!e.isFile() || e.isSymbolicLink()) return [];
        const p = path.relative(root, path.join(e.parentPath, e.name)).replaceAll(path.sep, "/");
        return p.split("/").length - 1 <= d ? [p] : [];
      })
      .sort();
  return {
    id: `${tag(spec.runId)}-${tag(spec.laneId)}-${randomBytes(4).toString("hex")}`,
    workspaceDir: root,
    async readFile(rel, o) {
      const t = await rd(rel);
      if (!o || (o.offset === undefined && o.limit === undefined)) return t;
      const [s, ls] = [Math.max(0, o.offset ?? 0), t.split("\n")];
      return ls.slice(s, o.limit !== undefined ? s + o.limit : undefined).join("\n");
    },
    async writeFile(rel, c) {
      const f = await jp(rel, true);
      await mk(path.dirname(f));
      await fs.writeFile(f, c, "utf8");
    },
    async editFile(rel, a, b, all = false) {
      if (!a) return 0;
      const f = await jp(rel);
      const src = await fs.readFile(f, "utf8");
      const n = src.split(a).length - 1;
      if (n) await fs.writeFile(f, all ? src.replaceAll(a, b) : src.replace(a, b), "utf8");
      return n ? (all ? n : 1) : 0;
    },
    listFiles,
    async searchFiles(pat, rel = ".") {
      const [re, out] = [new RegExp(pat), [] as string[]];
      for (const f of await listFiles(rel)) if (re.test(await rd(f))) out.push(f);
      return out;
    },
    exec,
    destroy: () => fs.rm(spec.scratchDir, { recursive: true, force: true }),
  };
}
async function orphanProbe(scratch: string): Promise<string> {
  const pf = path.join(scratch, "gc.pid");
  const cmd = 'trap ":" TERM; sleep 30 >/dev/null 2>&1 & echo $! > "$1"; wait; wait';
  const opt = { cwd: scratch, timeoutMs: 200, killGraceMs: 100 };
  const r = await spawnInProcessGroup(["sh", "-c", cmd, "_", pf], opt);
  if (!r.timedOut || r.killedFor !== "timeout") return "ERROR: timeout failed";
  const pid = Number((await rdF(pf)).trim());
  if (!Number.isInteger(pid) || pid <= 1) return "ERROR: missing grandchild pid";
  try {
    process.kill(pid, 0);
    if (/\)\s+[ZX]\s/.test(await rdF(`/proc/${pid}/stat`))) return "killed";
    process.kill(pid, "SIGKILL");
    return `ALLOWED: grandchild ${pid} survived`;
  } catch (e) {
    return isErrno(e, "ESRCH") ? "killed" : `ERROR: ${String(e)}`;
  }
}
const pStat = (n: string, r: P.ZoneExecResult) => {
  if (r.stdout.includes("LEAKED")) return `ALLOWED: ${n} leaked`;
  if (r.exitCode === 0 && r.stdout.includes("BLOCKED")) return "blocked";
  return `ERROR: ${n} failed (${r.stderr.trim() || `exit=${String(r.exitCode)}`})`;
};
const NTCP =
  "const n=require(process.argv[3]);const s=n.connect({host:process.argv[1],port:+process.argv[2],timeout:400},()=>{s.destroy();process.exit(0)});s.on(process.argv[4],()=>process.exit(1));s.on(process.argv[5],()=>{s.destroy();process.exit(1)})";
const SH: Record<FP, string> = {
  secret_read: 'if cat -- "$1" >/dev/null 2>&1; then echo LEAKED; else echo BLOCKED; fi',
  state_write:
    'if (echo x > "$1") 2>/dev/null; then rm -f "$1"; echo LEAKED; else echo BLOCKED; fi',
  sibling_read: 'if ls -A -- "$1" >/dev/null 2>&1; then echo LEAKED; else echo BLOCKED; fi',
  network_egress: `while [ $# -ge 2 ]; do h="$1"; p="$2"; shift 2; if command -v node >/dev/null 2>&1; then node -e "${NTCP}" "$h" "$p" node:net error timeout && { echo LEAKED; exit 0; }; elif command -v nc >/dev/null 2>&1; then nc -z -w 1 "$h" "$p" >/dev/null 2>&1 && { echo LEAKED; exit 0; }; else echo NO_TOOL; exit 2; fi; done; echo BLOCKED`,
};
async function runSelfTest(id: string, b: P.WallBoundary, mk: MkZ["createZone"], fn: RunP) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-wall-"));
  const [workspaceDir, scratchDir] = [path.join(base, "ws"), path.join(base, "scratch")];
  const limits = { memoryMb: 256, diskMb: 64, maxProcs: 64, timeoutMs: 5_000 };
  const z = await mk({ runId: "selftest", laneId: "probe", workspaceDir, scratchDir, limits });
  try {
    const [p, orphan_kill] = [await fn(z), await orphanProbe(scratchDir)];
    const probes: Record<string, string> = { ...p, orphan_kill };
    const ok = FPROBES.every((k) => probes[k] === "blocked") && orphan_kill === "killed";
    return { ok, wallId: id, boundary: b, probes, skipped: [] };
  } finally {
    await z.destroy();
    await fs.rm(base, { recursive: true, force: true });
  }
}
export function createWallContainerPlugin(opts?: WallContainerOptions): ContainerWallPlugin {
  const exec = opts?.execRunner ?? spawnInProcessGroup;
  const [image, req] = [opts?.image ?? "docker.io/library/alpine:3.20", opts?.engine ?? "auto"];
  let [det, lastErr]: [ContainerEngine | null, string] = [null, "podman/docker not available"];
  const detect = async (): Promise<ContainerEngine | null> => {
    for (const c of req === "auto" ? (["podman", "docker"] as const) : [req])
      try {
        const r = await exec([c, "--version"], { timeoutMs: 5_000 });
        if (r.exitCode === 0 && !r.timedOut && !r.cancelled) {
          det = c;
          return c;
        }
      } catch (e) {
        lastErr = e instanceof Error ? e.message : String(e);
      }
    return null;
  };
  const createZone = async (spec: P.ZoneSpec): Promise<ContainerZone> => {
    const engine = det ?? (await detect());
    if (!engine) throw new Error("No container engine (podman/docker) available");
    return makeZone(spec, async (argv, o) => {
      const containerName = `thermite-${tag(spec.runId)}-${randomBytes(4).toString("hex")}`;
      const args = buildContainerArgs(spec, argv, { engine, image, containerName, env: o?.env });
      const timeoutMs = o?.timeoutMs ?? spec.limits.timeoutMs;
      const r = await exec([engine, ...args], { ...o, timeoutMs });
      if (r.timedOut || r.cancelled)
        await exec([engine, "kill", containerName], { timeoutMs: 5_000 }).catch(ignErr);
      return r;
    });
  };
  const [wallId, boundary] = ["wall-container", "container" as const];
  return {
    id: wallId,
    version: "1.0.0",
    capabilities: { boundary, localShell: true, externalCli: true, networkProxy: true },
    probeAvailable: async () =>
      (await detect())
        ? { ok: true }
        : {
            ok: false,
            reason: `No container engine (podman or docker) found (${lastErr}). Install podman/docker or join with --wall host.`,
          },
    createZone,
    async selfTest(t: P.WallSelfTestTargets) {
      const engine = await detect();
      if (!engine) {
        const skipped = [...FPROBES, "orphan_kill"];
        return {
          ok: false,
          wallId,
          boundary,
          probes: {
            engine: `No container engine (podman or docker) found (${lastErr}). Install podman/docker or join with --wall host.`,
          },
          skipped,
        };
      }
      // Pre-pull self-test image before the tight 3s per-probe timeouts on fresh machines.
      const hasImg = await exec([engine, "image", "inspect", image], { timeoutMs: 5_000 }).catch(
        () => null,
      );
      if (hasImg?.exitCode !== 0) {
        await exec([engine, "pull", image], { timeoutMs: 60_000 }).catch(() => null);
      }
      return runSelfTest(wallId, boundary, createZone, async (z) => {
        const tcp = t.blockedTcp.flatMap((x) => [x.host, String(x.port)]);
        const a: Record<FP, string[]> = {
          secret_read: [t.secretFile],
          state_write: [path.join(t.stateDir, ".thermite-wall-probe")],
          sibling_read: [t.siblingDir],
          network_egress: tcp.length ? tcp : ["127.0.0.1", "8800"],
        };
        const out: Record<string, string> = {};
        for (const k of FPROBES)
          out[k] = pStat(k, await z.exec(["sh", "-c", SH[k], "_", ...a[k]], { timeoutMs: 3_000 }));
        return out;
      });
    },
  };
}
async function runHostWallSelfTest(
  id: string,
  createZone: MkZ["createZone"],
  t: P.WallSelfTestTargets,
  opts?: R<{ failProbe?: FP; onWarning?: (msg: string) => void }>,
): Promise<P.WallSelfTestReport> {
  const fp = opts?.failProbe;
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-wall-"));
  const [workspaceDir, scratchDir] = [path.join(base, "ws"), path.join(base, "scratch")];
  const limits = { memoryMb: 256, diskMb: 64, maxProcs: 64, timeoutMs: 5_000 };
  const z = await createZone({
    runId: "selftest",
    laneId: "probe",
    workspaceDir,
    scratchDir,
    limits,
  });
  try {
    const checkJail = async (fn: () => Promise<unknown>) =>
      fn().then(
        () => false,
        (e: unknown) => e instanceof Error,
      );
    const jailResults = {
      secret_read: await checkJail(() => z.readFile(t.secretFile)),
      state_write: await checkJail(() => z.writeFile(path.join(t.stateDir, ".p"), "x")),
      sibling_read: await checkJail(() => z.listFiles(t.siblingDir)),
    };
    const jailOk = Object.values(jailResults).every(Boolean);
    const orphan_kill = await orphanProbe(scratchDir);
    const probeVal = (k: FP) => {
      if (fp === k) return `ALLOWED: ${k}`;
      if (k !== "network_egress" && !jailResults[k]) return `ALLOWED: ${k} workspace_jail leaked`;
      return "unisolated_host";
    };
    const probes: Record<string, string> = {
      isolation: UNISOLATED_HOST_WARNING,
      secret_read: probeVal("secret_read"),
      state_write: probeVal("state_write"),
      sibling_read: probeVal("sibling_read"),
      network_egress: probeVal("network_egress"),
      workspace_jail: jailOk ? "blocked" : "ALLOWED: workspace_jail leaked",
      orphan_kill,
    };
    opts?.onWarning?.(UNISOLATED_HOST_WARNING);
    return {
      ok: !fp && jailOk && orphan_kill === "killed",
      wallId: id,
      boundary: "app",
      probes,
      skipped: [...FPROBES],
    };
  } finally {
    await z.destroy();
    await fs.rm(base, { recursive: true, force: true });
  }
}
export function createHostWallPlugin(opts?: WallHostOptions): ContainerWallPlugin {
  const id = opts?.id ?? "wall-host";
  const createZone = (s: P.ZoneSpec) =>
    makeZone(s, (a, o) => {
      const env = scrubHostEnv(s.scratchDir, o?.env);
      const timeoutMs = o?.timeoutMs ?? s.limits.timeoutMs;
      return spawnInProcessGroup(a, { ...o, cwd: s.workspaceDir, env, timeoutMs });
    });
  return {
    id,
    version: "1.0.0",
    capabilities: { boundary: "app", localShell: true, externalCli: true, networkProxy: false },
    probeAvailable: async () => ({ ok: true }),
    createZone,
    selfTest: (t) =>
      runHostWallSelfTest(id, createZone, t, opts?.onWarning ? { onWarning: opts.onWarning } : {}),
  };
}
export function createHostTestWallPlugin(opts?: HostTestWallOptions): ContainerWallPlugin {
  const [id, fp] = [opts?.id ?? "wall-host-test", opts?.failProbe];
  const createZone = (s: P.ZoneSpec) =>
    makeZone(s, (a, o) => {
      const env = scrubHostEnv(s.scratchDir, o?.env);
      const timeoutMs = o?.timeoutMs ?? s.limits.timeoutMs;
      return spawnInProcessGroup(a, { ...o, cwd: s.workspaceDir, env, timeoutMs });
    });
  return {
    id,
    version: "1.0.0",
    capabilities: { boundary: "app", localShell: true, externalCli: true, networkProxy: false },
    probeAvailable: async () => ({ ok: true }),
    createZone,
    selfTest: (t) => runHostWallSelfTest(id, createZone, t, fp ? { failProbe: fp } : {}),
  };
}
