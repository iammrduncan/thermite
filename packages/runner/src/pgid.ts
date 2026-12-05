import { spawn } from "node:child_process";
import type { ZoneExecResult } from "@thermite/core/plugin";

type S = "stdout" | "stderr";
type Env = Readonly<Record<string, string | undefined>>;
type O1 = { cwd?: string; env?: Env; timeoutMs?: number; killGraceMs?: number };
type O2 = {
  signal?: AbortSignal;
  maxOutputBytes?: number;
  stdin?: string | Uint8Array;
  onChunk?: (c: ExecChunk) => void;
};
export type ExecChunk = Readonly<{ stream: S; data: string; atMs: number }>;
export type PgidExecOptions = Readonly<O1 & O2>;
export type PgidExecResult = ZoneExecResult & Readonly<{ timedOut: boolean; cancelled: boolean }>;
const POSIX = process.platform !== "win32";
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const sigGrp = (pid: number, sig: NodeJS.Signals | 0): boolean => {
  for (const t of POSIX ? [-pid, pid] : [pid])
    try {
      process.kill(t, sig);
      return true;
    } catch (e) {
      const c = e instanceof Error && "code" in e ? e.code : undefined;
      if (c === "ESRCH" || (c === "EPERM" && t > 0)) return false;
      if (c !== "EPERM") throw e;
    }
  return false;
};
const pipe = (s: NodeJS.ReadableStream, stream: S, max: number, cb?: (c: ExecChunk) => void) => {
  const [dec, parts] = [new TextDecoder("utf-8"), [] as Buffer[]];
  let kept = 0;
  const emit = (data: string) => data && cb?.({ stream, data, atMs: Date.now() });
  s.on("data", (b: Buffer) => {
    emit(dec.decode(b, { stream: true }));
    if (kept >= max) return;
    const sl = b.subarray(0, max - kept);
    kept += sl.byteLength;
    parts.push(sl);
  });
  return () => {
    emit(dec.decode());
    return Buffer.concat(parts).toString("utf8");
  };
};
export function spawnInProcessGroup(argv: readonly string[], opts?: PgidExecOptions) {
  const [cmd, ...args] = argv;
  if (!cmd) return Promise.reject(new Error("spawnInProcessGroup requires a command"));
  if (opts?.signal?.aborted) {
    const r = { exitCode: null, signal: "SIGTERM", stdout: "", stderr: "" };
    return Promise.resolve<PgidExecResult>({
      ...r,
      killedFor: "cancelled",
      timedOut: false,
      cancelled: true,
    });
  }
  const [max, grace] = [opts?.maxOutputBytes ?? 256 * 1024, opts?.killGraceMs ?? 250];
  return new Promise<PgidExecResult>((resolve, reject) => {
    const so = { cwd: opts?.cwd, env: opts?.env, detached: POSIX };
    const hasStdin = opts?.stdin !== undefined;
    const child = hasStdin
      ? spawn(cmd, args, { ...so, stdio: ["pipe", "pipe", "pipe"] })
      : spawn(cmd, args, { ...so, stdio: ["ignore", "pipe", "pipe"] });
    if (hasStdin && child.stdin) {
      child.stdin.on("error", () => {});
      child.stdin.end(opts.stdin);
    }
    const out = pipe(child.stdout, "stdout", max, opts?.onChunk);
    const err = pipe(child.stderr, "stderr", max, opts?.onChunk);
    let [done, graceUntil] = [false, 0];
    let killedFor: "timeout" | "cancelled" | undefined;
    let [tmr, gTmr]: (ReturnType<typeof setTimeout> | undefined)[] = [undefined, undefined];
    const stop = (reason: "timeout" | "cancelled") => {
      if (killedFor) return;
      [killedFor, graceUntil] = [reason, Date.now() + grace];
      if (child.pid && sigGrp(child.pid, "SIGTERM"))
        gTmr = setTimeout(() => child.pid && sigGrp(child.pid, "SIGKILL"), grace);
    };
    const onAbort = () => stop("cancelled");
    opts?.signal?.addEventListener("abort", onAbort, { once: true });
    if ((opts?.timeoutMs ?? 0) > 0) tmr = setTimeout(() => stop("timeout"), opts?.timeoutMs);
    const claim = () => {
      if (done) return false;
      done = true;
      clearTimeout(tmr);
      opts?.signal?.removeEventListener("abort", onAbort);
      return true;
    };
    child.on("error", (e) => {
      if (!claim()) return;
      clearTimeout(gTmr);
      reject(e);
    });
    child.on("close", (exitCode, signal) => {
      if (!claim()) return;
      void (async () => {
        if (killedFor && child.pid && POSIX) {
          while (Date.now() < graceUntil && sigGrp(child.pid, 0)) await wait(15);
          if (sigGrp(child.pid, 0)) sigGrp(child.pid, "SIGKILL");
          for (const e = Date.now() + 250; Date.now() < e && sigGrp(child.pid, 0); ) await wait(10);
        }
        clearTimeout(gTmr);
        const f = { timedOut: killedFor === "timeout", cancelled: killedFor === "cancelled" };
        const b = { exitCode, signal, stdout: out(), stderr: err(), ...f };
        return killedFor ? { ...b, killedFor } : b;
      })().then(resolve, reject);
    });
  });
}
