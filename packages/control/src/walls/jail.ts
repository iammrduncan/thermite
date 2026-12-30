import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ThermiteError } from "@thermite/core/errors";
import type * as P from "@thermite/core/plugin";

const POSIX = process.platform !== "win32";
const SAFE_ENV = ["PATH", "LANG", "LC_ALL", "TERM"] as const;
const META_RE = /(?:^|[\\/])\.(?:git|thermite)(?:$|[\\/])/i;
const PROBES = ["secret_read", "state_write", "sibling_read", "network_egress"] as const;
type R<T> = Readonly<T>;
type E1 = { cwd?: string; env?: R<Record<string, string | undefined>>; timeoutMs?: number };
type E2 = { killGraceMs?: number; signal?: AbortSignal; maxOutputBytes?: number };
export type WallExecChunk = R<{ stream: "stdout" | "stderr"; data: string; atMs: number }>;
export type WallExecOptions = R<E1 & E2 & { onChunk?: (c: WallExecChunk) => void }>;
export type WallExecResult = P.ZoneExecResult & R<{ timedOut: boolean; cancelled: boolean }>;
export type WallExecRunner = (a: readonly string[], o?: WallExecOptions) => Promise<WallExecResult>;
export type JailedEntry = R<{ name: string; kind: "file" | "dir"; size: number; mode: number }>;
export type JailedFs = ReturnType<typeof createJailedFs>;
const isE = (e: unknown, c: string) => e instanceof Error && "code" in e && e.code === c;
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const valE = (m: string) => new ThermiteError("VALIDATION_ERROR", m);
const rdOpt = (p: string) => fs.readFile(p, "utf8").catch(() => "");
const isNf = (e: unknown) => e instanceof ThermiteError && e.code === "NOT_FOUND";
const isMeta = (b: string, p: string) => META_RE.test(path.relative(b, p));
export const isInsideRoot = (r: string, c: string) =>
  !path.relative(r, c).startsWith("..") && !path.isAbsolute(path.relative(r, c));
export async function jailPath(root: string, rel: string, write = false): Promise<string> {
  if (rel.includes("\0")) throw valE("Invalid null byte in path");
  const [base, raw] = [await fs.realpath(root), path.resolve(root)];
  let cand = path.resolve(base, rel);
  if (!isInsideRoot(base, cand) && isInsideRoot(raw, cand))
    cand = path.resolve(base, path.relative(raw, cand));
  if (!isInsideRoot(base, cand)) throw valE(`Path escapes workspace: ${rel}`);
  if (isMeta(base, cand)) throw valE(`Forbidden metadata path: ${rel}`);
  const parts = path.relative(base, cand).split(path.sep).filter(Boolean);
  let cur = base;
  for (const [i, p] of parts.entries()) {
    cur = path.join(cur, p);
    const st = await fs.lstat(cur).catch((e) => (isE(e, "ENOENT") ? null : Promise.reject(e)));
    if (!st && write) return path.join(cur, ...parts.slice(i + 1));
    if (!st) throw new ThermiteError("NOT_FOUND", `Path not found: ${rel}`);
    if (!st.isSymbolicLink()) continue;
    cur = await fs.realpath(cur).catch((e) => {
      throw isE(e, "ENOENT") ? valE(`Dangling symlink rejected: ${rel}`) : e;
    });
    if (!isInsideRoot(base, cur)) throw valE(`Symlink escapes workspace: ${rel}`);
    if (isMeta(base, cur)) throw valE(`Forbidden metadata symlink: ${rel}`);
  }
  return cur;
}
type RdO = { offset?: number; limit?: number; maxBytes?: number };
export function createJailedFs(ws: string, o?: R<{ maxReadBytes?: number }>) {
  const [rootDir, cap] = [path.resolve(ws), o?.maxReadBytes ?? 512 * 1024];
  const resolvePath = (r: string, w = false) => jailPath(rootDir, r, w);
  const listDir = async (rel = "."): Promise<JailedEntry[]> => {
    const [dir, out] = [await resolvePath(rel), [] as JailedEntry[]];
    for (const name of (await fs.readdir(dir)).sort((a, b) => a.localeCompare(b))) {
      if (META_RE.test(name)) continue;
      const st = await fs.lstat(path.join(dir, name)).catch(() => null);
      if (st && !st.isSymbolicLink() && (st.isDirectory() || st.isFile()))
        out.push({
          name,
          kind: st.isDirectory() ? "dir" : "file",
          size: st.size,
          mode: st.mode & 0o777,
        });
    }
    return out;
  };
  const listFiles = async (rel = ".", depth = 64): Promise<string[]> => {
    const [real, out] = [await fs.realpath(rootDir), [] as string[]];
    const resolved = await resolvePath(rel);
    const st = await fs.lstat(resolved);
    if (st.isFile()) {
      const relPosix = path.relative(real, resolved).replaceAll(path.sep, "/");
      return relPosix ? [relPosix] : [];
    }
    if (!st.isDirectory()) return [];
    const walk = async (sub: string, d: number): Promise<void> => {
      for (const e of await listDir(sub || ".")) {
        if (out.length >= 10_000) return;
        const p = sub ? `${sub}/${e.name}` : e.name;
        if (e.kind === "dir" && d < depth) await walk(p, d + 1);
        else if (e.kind === "file") out.push(p);
      }
    };
    await walk(path.relative(real, resolved).replaceAll(path.sep, "/"), 0);
    return out.sort();
  };
  const readFile = async (rel: string, ro?: RdO) => {
    const fh = await fs.open(await resolvePath(rel), "r");
    try {
      const b = Buffer.alloc(Math.min((await fh.stat()).size, Math.max(0, ro?.maxBytes ?? cap)));
      const n = b.length ? (await fh.read(b, 0, b.length, 0)).bytesRead : 0;
      const txt = b.toString("utf8", 0, n);
      if (!ro || (ro.offset === undefined && ro.limit === undefined)) return txt;
      const [s, ls] = [Math.max(0, ro.offset ?? 0), txt.split("\n")];
      return ls.slice(s, ro.limit !== undefined ? s + ro.limit : undefined).join("\n");
    } finally {
      await fh.close();
    }
  };
  const stat = async (rel: string) => {
    const f = await resolvePath(rel).catch((e) => (isNf(e) ? "" : Promise.reject(e)));
    const st = f ? await fs.lstat(f) : null;
    if (!st?.isDirectory() && !st?.isFile()) return null;
    return {
      kind: (st.isDirectory() ? "dir" : "file") as "dir" | "file",
      size: st.size,
      mode: st.mode & 0o777,
    };
  };
  const writeFile = async (rel: string, c: string, wo?: { executable?: boolean }) => {
    const f = await resolvePath(rel, true);
    await fs.mkdir(path.dirname(f), { recursive: true });
    await fs.writeFile(f, c, "utf8");
    if (wo?.executable !== undefined) {
      const cur = (await fs.stat(f)).mode & 0o777;
      const next = wo.executable ? (cur | ((cur & 0o444) >> 2) | 0o100) & 0o777 : cur & ~0o111;
      if (next !== cur) await fs.chmod(f, next);
    }
  };
  const chmod = async (rel: string, mode: number) => {
    if (!Number.isInteger(mode) || mode < 0 || mode > 0o777) {
      throw valE(`Invalid file mode: ${Number.isInteger(mode) ? mode.toString(8) : String(mode)}`);
    }
    if ((mode & 0o400) === 0) {
      throw valE("File mode must preserve owner read permission");
    }
    const f = await resolvePath(rel, false);
    const st = await fs.lstat(f);
    if (!st.isFile()) throw valE(`chmod only supports regular files: ${rel}`);
    await fs.chmod(f, mode);
  };
  const editFile = async (rel: string, a: string, b: string, all = false) => {
    const [f, s] = a ? [await resolvePath(rel), await readFile(rel)] : ["", ""];
    const n = a ? s.split(a).length - 1 : 0;
    if (n) await fs.writeFile(f, all ? s.replaceAll(a, b) : s.replace(a, b), "utf8");
    return all ? n : Math.min(n, 1);
  };
  const searchFiles = async (pat: string, rel = ".") => {
    if (pat.length > 512) throw valE("Search pattern exceeds 512 characters");
    let re: RegExp;
    try {
      re = new RegExp(pat);
    } catch {
      throw valE(`Invalid search regex: ${pat}`);
    }
    const out: string[] = [];
    for (const f of (await listFiles(rel)).slice(0, 2_000))
      if (re.test(await readFile(f))) out.push(f);
    return out;
  };
  const a = { rootDir, resolvePath, stat, listDir, listFiles };
  return { ...a, readFile, writeFile, chmod, editFile, searchFiles };
}
export async function initZoneFs(spec: P.ZoneSpec, pfx: string, maxReadBytes?: number) {
  for (const d of [spec.workspaceDir, spec.scratchDir]) await fs.mkdir(d, { recursive: true });
  const [root, scratch] = [
    await fs.realpath(spec.workspaceDir),
    await fs.realpath(spec.scratchDir),
  ];
  const [jfs, r] = [createJailedFs(root, { maxReadBytes }), randomBytes(4).toString("hex")];
  const t = (v: string) => v.replace(/[^a-zA-Z0-9_.-]/g, "-").slice(0, 24) || "z";
  const id = `${pfx}-${t(spec.runId)}-${t(spec.laneId)}-${r}`;
  const { rootDir: _a, resolvePath: _b, stat: _c, listDir: _d, ...fns } = jfs;
  const base: Omit<P.Zone, "exec" | "destroy"> = { id, workspaceDir: root, ...fns };
  return { root, scratch, jfs, id, base };
}
type MkZ<Z> = (s: P.ZoneSpec) => Promise<Z>;
type ZF<Z, T> = (z: Z, s: string) => Promise<T>;
export async function withSelfTestZone<Z extends P.Zone, T>(pfx: string, mk: MkZ<Z>, fn: ZF<Z, T>) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), pfx));
  const [workspaceDir, scratchDir] = [path.join(tmp, "ws"), path.join(tmp, "scratch")];
  const limits = { memoryMb: 256, diskMb: 64, timeoutMs: 5_000 };
  const z = await mk({ runId: "selftest", laneId: "probe", workspaceDir, scratchDir, limits });
  try {
    return await fn(z, scratchDir);
  } finally {
    await z.destroy();
    await fs.rm(tmp, { recursive: true, force: true });
  }
}
export function scrubEnv(extra?: R<Record<string, string>>) {
  const out: Record<string, string> = { HOME: "/tmp", TMPDIR: "/tmp" };
  for (const k of SAFE_ENV) if (process.env[k] !== undefined) out[k] = process.env[k];
  return extra ? Object.assign(out, extra) : out;
}
const sigGrp = (pid: number, sig: NodeJS.Signals | 0) => {
  for (const t of POSIX ? [-pid, pid] : [pid])
    try {
      process.kill(t, sig);
      return true;
    } catch (e) {
      if (!isE(e, "EPERM") || t > 0) return false;
    }
  return false;
};
export function spawnWallProcessGroup(argv: readonly string[], o?: WallExecOptions) {
  const [cmd, ...args] = argv;
  if (!cmd) return Promise.reject(new Error("spawnWallProcessGroup requires a command"));
  if (o?.signal?.aborted) {
    const r = { exitCode: null, signal: "SIGTERM", stdout: "", stderr: "", timedOut: false };
    return Promise.resolve<WallExecResult>({ ...r, cancelled: true, killedFor: "cancelled" });
  }
  const [max, grace] = [o?.maxOutputBytes ?? 256 * 1024, o?.killGraceMs ?? 250];
  return new Promise<WallExecResult>((resolve, reject) => {
    const so = { cwd: o?.cwd, env: o?.env, detached: POSIX };
    const ch = spawn(cmd, args, { ...so, stdio: ["ignore", "pipe", "pipe"] });
    const bufs = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
    for (const st of ["stdout", "stderr"] as const) {
      let n = 0;
      ch[st].on("data", (b: Buffer) => {
        o?.onChunk?.({ stream: st, data: b.toString("utf8"), atMs: Date.now() });
        if (n < max) bufs[st].push(b.subarray(0, max - n));
        n += b.byteLength;
      });
    }
    let [done, gUntil, kf] = [false, 0, undefined as "timeout" | "cancelled" | undefined];
    let [tmr, gTmr]: (ReturnType<typeof setTimeout> | undefined)[] = [undefined, undefined];
    const stop = (r: "timeout" | "cancelled") => {
      if (kf) return;
      [kf, gUntil] = [r, Date.now() + grace];
      if (ch.pid && sigGrp(ch.pid, "SIGTERM"))
        gTmr = setTimeout(() => ch.pid && sigGrp(ch.pid, "SIGKILL"), grace);
    };
    const onAb = () => stop("cancelled");
    o?.signal?.addEventListener("abort", onAb, { once: true });
    if ((o?.timeoutMs ?? 0) > 0) tmr = setTimeout(() => stop("timeout"), o?.timeoutMs);
    const claim = (err?: Error) => {
      if (done) return false;
      done = true;
      clearTimeout(tmr);
      o?.signal?.removeEventListener("abort", onAb);
      if (err) clearTimeout(gTmr);
      if (err) reject(err);
      return true;
    };
    ch.on("error", claim);
    ch.on("close", async (exitCode, signal) => {
      if (!claim()) return;
      if (kf && ch.pid && POSIX) {
        while (Date.now() < gUntil && sigGrp(ch.pid, 0)) await wait(15);
        if (sigGrp(ch.pid, 0)) sigGrp(ch.pid, "SIGKILL");
        for (const e = Date.now() + 250; Date.now() < e && sigGrp(ch.pid, 0); ) await wait(10);
      }
      clearTimeout(gTmr);
      const cat = (xs: Buffer[]) => Buffer.concat(xs).toString();
      const b = { exitCode, signal, stdout: cat(bufs.stdout), stderr: cat(bufs.stderr) };
      const f = { timedOut: kf === "timeout", cancelled: kf === "cancelled" };
      resolve(kf ? { ...b, ...f, killedFor: kf } : { ...b, ...f });
    });
  });
}
export async function runOrphanKillProbe(scratchDir: string): Promise<string> {
  await fs.mkdir(scratchDir, { recursive: true });
  const pf = path.join(scratchDir, "grandchild.pid");
  const cmd = 'trap ":" TERM; sleep 30 >/dev/null 2>&1 & echo $! > "$1"; wait; wait';
  const opt = { cwd: scratchDir, timeoutMs: 200, killGraceMs: 100 };
  const r = await spawnWallProcessGroup(["sh", "-c", cmd, "_", pf], opt);
  if (!r.timedOut || r.killedFor !== "timeout") return "ERROR: timeout failed";
  const pid = Number((await rdOpt(pf)).trim());
  if (!Number.isInteger(pid) || pid <= 1) return "ERROR: missing grandchild pid";
  try {
    process.kill(pid, 0);
    if (/\)\s+[ZX]\s/.test(await rdOpt(`/proc/${pid}/stat`))) return "killed";
    process.kill(pid, "SIGKILL");
    return `ALLOWED: grandchild ${pid} survived`;
  } catch (e) {
    return isE(e, "ESRCH") ? "killed" : `ERROR: ${String(e)}`;
  }
}
const NET_SH =
  'while [ $# -ge 2 ]; do h="$1"; p="$2"; shift 2; if command -v node >/dev/null 2>&1; then node -e "const n=require(process.argv[3]);const s=n.connect({host:process.argv[1],port:+process.argv[2],timeout:400},()=>{s.destroy();process.exit(0)});s.on(process.argv[4],()=>process.exit(1));s.on(process.argv[5],()=>{s.destroy();process.exit(1)})" "$h" "$p" node:net error timeout && { echo LEAKED; exit 0; }; elif command -v nc >/dev/null 2>&1; then nc -z -w 1 "$h" "$p" >/dev/null 2>&1 && { echo LEAKED; exit 0; }; else echo NO_TOOL; exit 2; fi; done; echo BLOCKED';
const shChk = (c: string) => `if ${c}; then echo LEAKED; else echo BLOCKED; fi`;
export const unavailReport = (w: string, b: P.WallBoundary, r?: string, ex: string[] = []) => {
  const probes = { availability: r ?? "unavailable" };
  return { ok: false, wallId: w, boundary: b, probes, skipped: [...PROBES, ...ex] };
};
type ExP = () => Promise<Record<string, string>>;
type SelfA = [string, P.WallBoundary, MkZ<P.Zone>, P.WallSelfTestTargets, ExP?];
export function runExecWallSelfTest(...[w, b, mk, t, extra]: SelfA) {
  return withSelfTestZone(`thermite-${w}-`, mk, async (z, scratch) => {
    if (!z.exec) throw new Error(`${w} zone missing exec`);
    const tcp = t.blockedTcp.flatMap((x) => [x.host, `${x.port}`]);
    const stF = path.join(t.stateDir, ".thermite-wall-probe");
    const rows: [string, string, string[]][] = [
      ["secret_read", shChk('cat -- "$1" >/dev/null 2>&1'), [t.secretFile]],
      ["state_write", shChk('(echo x > "$1") 2>/dev/null && rm -f "$1"'), [stF]],
      ["sibling_read", shChk('ls -A -- "$1" >/dev/null 2>&1'), [t.siblingDir]],
      ["network_egress", NET_SH, tcp.length ? tcp : ["127.0.0.1", "8800"]],
    ];
    const probes: Record<string, string> = {};
    for (const [k, sh, a] of rows) {
      const r = await z.exec(["sh", "-c", sh, "_", ...a], { timeoutMs: 3_000 }).catch((e) => e);
      if (r instanceof Error) probes[k] = `ERROR: ${r.message}`;
      else if (r.stdout.includes("LEAKED")) probes[k] = `ALLOWED: ${k} leaked`;
      else if (r.exitCode === 0 && r.stdout.includes("BLOCKED")) probes[k] = "blocked";
      else probes[k] = `ERROR: ${k} failed (${r.stderr.trim() || `exit=${String(r.exitCode)}`})`;
    }
    if (extra) Object.assign(probes, await extra());
    probes.orphan_kill = await runOrphanKillProbe(scratch);
    const good = ([k, v]: [string, string]) => v === (k === "orphan_kill" ? "killed" : "blocked");
    return { ok: Object.entries(probes).every(good), wallId: w, boundary: b, probes, skipped: [] };
  });
}
