import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { constants as fsConst } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ThermiteError } from "@thermite/core/errors";
import type * as P from "@thermite/core/plugin";

const POSIX = process.platform !== "win32";
const SAFE_ENV = ["PATH", "LANG", "LC_ALL", "TERM"] as const;
const META_RE = /(?:^|[\\/])\.(?:git|thermite)(?:$|[\\/])/i;
const PROBES = ["secret_read", "state_write", "sibling_read", "network_egress"] as const;
export const MAX_EDIT_FILE_BYTES = 4 * 1024 * 1024;
const MAX_SEARCH_TOTAL_BYTES = 16 * 1024 * 1024;
const READ_NOFOLLOW_FLAGS =
  fsConst.O_RDONLY | (fsConst.O_NONBLOCK ?? 0) | (fsConst.O_NOFOLLOW ?? 0);
const WRITE_NOFOLLOW_FLAGS =
  fsConst.O_WRONLY | fsConst.O_CREAT | (fsConst.O_NOFOLLOW ?? 0) | (fsConst.O_NONBLOCK ?? 0);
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

const ALL_CS = (1n << 129n) - 1n;
const csBit = (c: number, ci: boolean): bigint => {
  const b = (k: number) => 1n << BigInt(Math.min(k, 128));
  let m = b(c);
  if (ci && c >= 65 && c <= 90) m |= b(c + 32);
  else if (ci && c >= 97 && c <= 122) m |= b(c - 32);
  return m;
};
const csRange = (lo: number, hi: number, ci: boolean): bigint => {
  let m = hi >= 128 ? 1n << 128n : 0n;
  for (let c = lo; c <= hi && c < 128; c += 1) m |= csBit(c, ci);
  return m;
};
const CS_D = csRange(48, 57, false);
const CS_W = CS_D | csRange(65, 90, false) | csRange(97, 122, false) | csBit(95, false);
const CS_S = [9, 10, 11, 12, 13, 32].reduce((m, c) => m | csBit(c, false), 1n << 128n);
const ESC_CODE: R<Record<string, number>> = { n: 10, r: 13, t: 9, f: 12, v: 11, "0": 0 };
const CS_CLASS: R<Record<string, bigint>> = {
  d: CS_D,
  D: ~CS_D & ALL_CS,
  w: CS_W,
  W: ~CS_W & ALL_CS,
  s: CS_S,
  S: ~CS_S & ALL_CS,
};
const csEsc = (ch: string, ci: boolean) =>
  CS_CLASS[ch] ?? csBit(ESC_CODE[ch] ?? ch.charCodeAt(0), ci);
function parseCharClass(pat: string, start: number, ci: boolean): { cs: bigint; next: number } {
  let i = start + 1;
  const neg = pat[i] === "^";
  if (neg) i += 1;
  let cs = 0n;
  const nextAtom = (): [bigint, number] => {
    if (pat[i] === "\\" && i + 1 < pat.length) {
      const esc = pat[i + 1] ?? "";
      i += 2;
      return [csEsc(esc, ci), esc in CS_CLASS ? -1 : (ESC_CODE[esc] ?? esc.charCodeAt(0))];
    }
    const c = pat.charCodeAt(i++);
    return [csBit(c, ci), c];
  };
  for (let first = true; i < pat.length && (first || pat[i] !== "]"); first = false) {
    const [cur, code] = nextAtom();
    if (code >= 0 && pat[i] === "-" && i + 1 < pat.length && pat[i + 1] !== "]") {
      i += 1;
      const [, hi] = nextAtom();
      cs |= hi >= code ? csRange(code, hi, ci) : cur;
    } else cs |= cur;
  }
  return { cs: neg ? ~cs & ALL_CS : cs, next: i < pat.length ? i + 1 : i };
}
const QUANT_RE = /^(?:(\*)|(\+)|(\?)|\{(\d+)(?:,(\d*))?\})\??/;
function parseQuantifier(pat: string, i: number) {
  const m = QUANT_RE.exec(pat.slice(i));
  if (!m) return null;
  const min = m[1] || m[3] ? 0 : m[2] ? 1 : Number.parseInt(m[4] ?? "0", 10);
  const max =
    m[1] || m[2]
      ? Number.POSITIVE_INFINITY
      : m[3]
        ? 1
        : m[5] === undefined
          ? min
          : m[5] === ""
            ? Number.POSITIVE_INFINITY
            : Number.parseInt(m[5], 10);
  return { min, max, next: i + m[0].length };
}
type GInfo = {
  next: number;
  hasQuant: boolean;
  hasAmbigAlt: boolean;
  nullable: boolean;
  first: bigint;
};
export function compileSafeRegex(pat: string, flags = "", maxLength = 512): RegExp {
  if (pat.length > maxLength) throw valE(`Search pattern exceeds ${maxLength} characters`);
  let re: RegExp;
  try {
    re = new RegExp(pat, flags);
  } catch {
    throw valE(`Invalid search regex: ${pat}`);
  }
  const ci = flags.includes("i");
  let unboundedCount = 0;
  const parseGroup = (start: number, isRoot: boolean): GInfo => {
    const branches: Array<{ nullable: boolean; first: bigint }> = [];
    let [hasQuant, hasAmbigAlt, bFirst, bNull, prevUnb, i] = [false, false, 0n, true, 0n, start];
    const pushBranch = () => {
      branches.push({ nullable: bNull, first: bFirst });
      [bFirst, bNull, prevUnb] = [0n, true, 0n];
    };
    while (i < pat.length) {
      const ch = pat[i];
      if (!isRoot && ch === ")") {
        i += 1;
        break;
      }
      if (ch === "|") {
        pushBranch();
        i += 1;
        continue;
      }
      let [atomCs, atomNull, atomQuant, atomAmbig, zw, isLook] = [
        0n,
        false,
        false,
        false,
        false,
        false,
      ];
      let sub: GInfo | null = null;
      if (ch === "(") {
        let gs = i + 1;
        if (pat[gs] === "?") {
          const m = /^\?(?:(:)|([=!])|(<[=!])|<[^>]+>)/.exec(pat.slice(gs));
          if (m) {
            isLook = Boolean(m[2] || m[3]);
            gs += m[0].length;
          }
        }
        sub = parseGroup(gs, false);
        i = sub.next;
        [atomCs, atomNull, atomQuant, atomAmbig, zw] = [
          sub.first,
          isLook || sub.nullable,
          sub.hasQuant,
          sub.hasAmbigAlt,
          isLook,
        ];
      } else if (ch === "[") {
        const cls = parseCharClass(pat, i, ci);
        [atomCs, i] = [cls.cs, cls.next];
      } else if (ch === "\\") {
        const esc = pat[i + 1] ?? "";
        if ((esc >= "1" && esc <= "9") || esc === "k") {
          throw valE("Unsafe regex: backreferences are not permitted");
        }
        if (esc === "b" || esc === "B") zw = true;
        else atomCs = csEsc(esc, ci);
        i += 2;
      } else if (ch === "^" || ch === "$") [zw, i] = [true, i + 1];
      else if (ch === ".") [atomCs, i] = [ALL_CS, i + 1];
      else [atomCs, i] = [csBit(pat.charCodeAt(i), ci), i + 1];
      const q = parseQuantifier(pat, i) ?? { min: 1, max: 1, next: i };
      i = q.next;
      if (Number.isFinite(q.max) && q.max > 100) {
        throw valE("Unsafe regex: quantifier bound exceeds 100");
      }
      const [isRep, isUnb] = [q.max > 1, !Number.isFinite(q.max)];
      if (isUnb && ++unboundedCount > 4) {
        throw valE("Unsafe regex: too many unbounded quantifiers");
      }
      if (sub && isRep && (isLook || sub.hasQuant || sub.nullable || sub.hasAmbigAlt)) {
        throw valE("Unsafe regex: nested or ambiguous quantified group");
      }
      if (!zw) {
        if (isUnb) {
          if ((prevUnb & atomCs) !== 0n)
            throw valE("Unsafe regex: adjacent overlapping quantifiers");
          prevUnb = atomCs;
        } else if (q.min > 0) prevUnb = 0n;
        if (bNull) bFirst |= atomCs;
        if (q.min > 0 && !atomNull) bNull = false;
      }
      hasQuant ||= isRep || atomQuant;
      hasAmbigAlt ||= atomAmbig;
    }
    pushBranch();
    if (branches.length >= 2) {
      let seen = 0n;
      for (const b of branches) {
        if (b.nullable || (seen & b.first) !== 0n) hasAmbigAlt = true;
        seen |= b.first;
      }
    }
    return {
      next: i,
      hasQuant,
      hasAmbigAlt,
      nullable: branches.some((b) => b.nullable),
      first: branches.reduce((acc, b) => acc | b.first, 0n),
    };
  };
  parseGroup(0, true);
  return re;
}

export async function readRegularFileSafe(
  absPath: string,
  label: string,
  maxBytes: number,
  rejectExceeds = false,
): Promise<string> {
  const lst = await fs.lstat(absPath);
  if (!lst.isFile()) throw valE(`Not a regular file: ${label}`);
  if (rejectExceeds && lst.size > maxBytes) {
    throw valE(`File exceeds maximum size (${maxBytes} bytes): ${label}`);
  }
  const fh = await fs.open(absPath, READ_NOFOLLOW_FLAGS);
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw valE(`Not a regular file: ${label}`);
    if (rejectExceeds && st.size > maxBytes) {
      throw valE(`File exceeds maximum size (${maxBytes} bytes): ${label}`);
    }
    const b = Buffer.alloc(Math.min(st.size, Math.max(0, maxBytes)));
    let off = 0;
    while (off < b.length) {
      const { bytesRead } = await fh.read(b, off, b.length - off, off);
      if (bytesRead === 0) break;
      off += bytesRead;
    }
    return b.toString("utf8", 0, off);
  } finally {
    await fh.close();
  }
}

async function writeAll(fh: fs.FileHandle, buf: Buffer): Promise<void> {
  for (let off = 0; off < buf.length; ) {
    const { bytesWritten } = await fh.write(buf, off, buf.length - off);
    if (bytesWritten === 0) break;
    off += bytesWritten;
  }
}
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
    const txt = await readRegularFileSafe(
      await resolvePath(rel),
      rel,
      Math.max(0, ro?.maxBytes ?? cap),
    );
    if (!ro || (ro.offset === undefined && ro.limit === undefined)) return txt;
    const [s, ls] = [Math.max(0, ro.offset ?? 0), txt.split("\n")];
    return ls.slice(s, ro.limit !== undefined ? s + ro.limit : undefined).join("\n");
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
  const writeRegular = async (rel: string, c: string, flag: number, verb: string) => {
    const f = await resolvePath(rel, true);
    const existing = await fs.lstat(f).catch((e) => (isE(e, "ENOENT") ? null : Promise.reject(e)));
    if (existing && !existing.isFile()) throw valE(`Cannot ${verb} non-regular file: ${rel}`);
    await fs.mkdir(path.dirname(f), { recursive: true });
    const fh = await fs.open(f, WRITE_NOFOLLOW_FLAGS | flag, 0o666);
    try {
      if (!(await fh.stat()).isFile()) throw valE(`Cannot ${verb} non-regular file: ${rel}`);
      await writeAll(fh, Buffer.from(c, "utf8"));
    } finally {
      await fh.close();
    }
    return f;
  };
  const writeFile = async (rel: string, c: string, wo?: { executable?: boolean }) => {
    const f = await writeRegular(rel, c, fsConst.O_TRUNC, "write to");
    if (wo?.executable !== undefined) {
      const cur = (await fs.stat(f)).mode & 0o777;
      const next = wo.executable ? (cur | ((cur & 0o444) >> 2) | 0o100) & 0o777 : cur & ~0o111;
      if (next !== cur) await fs.chmod(f, next);
    }
  };
  const appendFile = async (rel: string, c: string) => {
    await writeRegular(rel, c, fsConst.O_APPEND, "append to");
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
    if (!a) return 0;
    const f = await resolvePath(rel);
    const s = await readRegularFileSafe(f, rel, MAX_EDIT_FILE_BYTES, true);
    const n = s.split(a).length - 1;
    if (n) await writeFile(rel, all ? s.replaceAll(a, b) : s.replace(a, b));
    return all ? n : Math.min(n, 1);
  };
  const searchFiles = async (pat: string, rel = ".") => {
    const re = compileSafeRegex(pat, "", 512);
    const out: string[] = [];
    let totalBytes = 0;
    for (const f of (await listFiles(rel)).slice(0, 2_000)) {
      const txt = await readFile(f);
      totalBytes += Buffer.byteLength(txt, "utf8");
      if (re.test(txt)) out.push(f);
      if (totalBytes >= MAX_SEARCH_TOTAL_BYTES) break;
    }
    return out;
  };
  const a = { rootDir, resolvePath, stat, listDir, listFiles, appendFile };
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
  const { rootDir: _a, resolvePath: _b, stat: _c, listDir: _d, appendFile: _e, ...fns } = jfs;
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
