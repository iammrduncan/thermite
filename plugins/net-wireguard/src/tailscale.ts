import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { resolve } from "node:path";
import { ThermiteError } from "@thermite/core/errors";

type S = string;
type B = boolean;
type R<T> = Readonly<T>;
type EO = R<{ timeout: number; shell: false; maxBuffer: number }>;
type LStat = { isFile(): B; isSymbolicLink(): B; mode: number };
export const DARWIN_TAILSCALE_BIN = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";
export const MAX_CLI_TIMEOUT_MS = 5_000;
const USPACE = "tailscaled -tun=userspace-networking --socks5-server=127.0.0.1:1055";
const UP = 'Run "tailscale up --auth-key=file:<0600-path>".';

export type ExecFileResult = R<{ stdout: S; stderr: S }>;
export type ExecFileImpl = (file: S, args: readonly S[], opts: EO) => Promise<ExecFileResult>;
type P1 = { hostName: S; dnsName?: S; ips: readonly S[]; online: B; direct?: B };
export type TailscalePeer = R<P1>;
type T1 = { installed: B; running: B; backendState: S; selfDnsName?: S; selfIps: readonly S[] };
export type TailscaleStatus = R<T1 & { peers: readonly TailscalePeer[]; userspaceRecommended: B }>;
export type TailscaleProbeResult = TailscaleStatus &
  R<{ binary?: S; diagnostic?: S; inContainer?: B }>;
type O1 = {
  execFileImpl?: ExecFileImpl;
  existsSyncImpl?: (p: S) => B;
  geteuidImpl?: () => number;
  inContainer?: B;
  env?: R<Record<S, S | undefined>>;
};
export type TailscaleProbeOptions = R<O1 & { platform?: NodeJS.Platform; timeoutMs?: number }>;
type A1 = { lstatImpl?: (p: S) => Promise<LStat>; acceptDns?: B };
export type TailscaleAuthUpOptions = TailscaleProbeOptions & R<A1>;

export const badInput = (m: S): never => {
  throw new ThermiteError("VALIDATION_ERROR", m);
};
export const isEnoent = (e: unknown): B =>
  Boolean(e && typeof e === "object" && "code" in e && e.code === "ENOENT");
export const clampTimeoutMs = (ms: number | undefined, fallback = MAX_CLI_TIMEOUT_MS): number =>
  ms === undefined
    ? fallback
    : typeof ms === "number" && Number.isFinite(ms)
      ? Math.max(100, Math.min(Math.trunc(ms), MAX_CLI_TIMEOUT_MS))
      : MAX_CLI_TIMEOUT_MS;
const isObj = (v: unknown): v is Record<S, unknown> =>
  Boolean(v && typeof v === "object" && !Array.isArray(v));
const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const strs = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is S => str(x).length > 0) : []);
const dns = (v: unknown) => str(v).replace(/\.+$/, "") || undefined;
const usMsg = (p: S) => `${p} Start "${USPACE}" (ALL_PROXY=socks5://127.0.0.1:1055) or WebRTC P2P.`;
const blank = (installed: B, backendState: S, userspaceRecommended = false): TailscaleStatus => {
  const h = { installed, running: false, backendState };
  return { ...h, selfIps: [], peers: [], userspaceRecommended };
};
const hasCtrl = (v: S): B => {
  for (let i = 0; i < v.length; i++) {
    const c = v.charCodeAt(i);
    if (c <= 0x1f || c === 0x7f) return true;
  }
  return false;
};

export const defaultExecFile: ExecFileImpl = (file, args, opts) =>
  new Promise((ok, rej) => {
    execFile(file, [...args], { ...opts, encoding: "utf8" }, (err, out, serr) => {
      if (!err) return ok({ stdout: String(out ?? ""), stderr: String(serr ?? "") });
      const e = err as NodeJS.ErrnoException & { stdout?: S; stderr?: S };
      [e.stdout, e.stderr] = [String(out ?? ""), String(serr ?? "")];
      rej(e);
    });
  });

async function runTs(args: readonly S[], o?: TailscaleProbeOptions) {
  const [exec, plat] = [o?.execFileImpl ?? defaultExecFile, o?.platform ?? process.platform];
  const exists = o?.existsSyncImpl ?? existsSync;
  const eo: EO = {
    timeout: clampTimeoutMs(o?.timeoutMs, 4_000),
    shell: false,
    maxBuffer: 2 * 1024 * 1024,
  };
  try {
    return { binary: "tailscale", res: await exec("tailscale", args, eo) };
  } catch (err) {
    if (isEnoent(err) && plat === "darwin" && exists(DARWIN_TAILSCALE_BIN)) {
      return { binary: DARWIN_TAILSCALE_BIN, res: await exec(DARWIN_TAILSCALE_BIN, args, eo) };
    }
    throw err;
  }
}

export function parseTailscaleStatusJson(raw: S): TailscaleStatus {
  let p: unknown;
  try {
    p = JSON.parse(raw);
  } catch {
    return blank(true, "InvalidStatus");
  }
  if (!isObj(p)) return blank(true, "InvalidStatus");
  const backendState = str(p.BackendState) || "Unknown";
  const self = isObj(p.Self) ? p.Self : undefined;
  const selfDnsName = dns(self?.DNSName);
  const peers: TailscalePeer[] = [];
  for (const x of isObj(p.Peer) ? Object.values(p.Peer).filter(isObj) : []) {
    const [d, cur, rel] = [dns(x.DNSName), str(x.CurAddr), str(x.Relay)];
    const dir = typeof x.Direct === "boolean" ? x.Direct : cur ? true : rel ? false : undefined;
    const h = {
      hostName: typeof x.HostName === "string" ? x.HostName : "",
      online: x.Online === true,
    };
    const opt = { ...(d ? { dnsName: d } : {}), ...(dir !== undefined ? { direct: dir } : {}) };
    peers.push({ ...h, ips: strs(x.TailscaleIPs), ...opt });
  }
  const health = strs(p.Health).join(" ");
  const userspaceRecommended = p.TUN === false || /\/dev\/net\/tun|userspace/i.test(health);
  const h = { installed: true, running: backendState === "Running", backendState };
  const t = { selfIps: strs(self?.TailscaleIPs), peers, userspaceRecommended };
  return { ...h, ...(selfDnsName ? { selfDnsName } : {}), ...t };
}

function detectInContainer(exists: (p: S) => B, env: R<Record<S, S | undefined>> = process.env): B {
  const flag = env.THERMITE_IN_CONTAINER?.trim().toLowerCase();
  if (flag === "1" || flag === "true") return true;
  if (flag === "0" || flag === "false") return false;
  return exists("/.dockerenv") || exists("/run/.containerenv");
}

export async function probeTailscale(opts?: TailscaleProbeOptions): Promise<TailscaleProbeResult> {
  const [plat, exists] = [opts?.platform ?? process.platform, opts?.existsSyncImpl ?? existsSync];
  const euid = (opts?.geteuidImpl ?? (() => process.geteuid?.() ?? -1))();
  const inContainer = opts?.inContainer ?? detectInContainer(exists, opts?.env ?? process.env);
  const noTun = plat === "linux" && euid !== 0 && !exists("/dev/net/tun");
  const fin = (st: TailscaleStatus, binary?: S): TailscaleProbeResult => {
    const us = st.userspaceRecommended || noTun;
    const d = us
      ? usMsg(`No /dev/net/tun (${st.backendState}).`)
      : !st.running
        ? `${st.backendState}. ${UP}`
        : "";
    const ex = { ...(binary ? { binary } : {}), ...(d ? { diagnostic: d } : {}), inContainer };
    return { ...st, userspaceRecommended: us, ...ex };
  };
  try {
    const { binary, res } = await runTs(["status", "--json"], opts);
    return fin(parseTailscaleStatusJson(res.stdout), binary);
  } catch (err) {
    if (isEnoent(err)) {
      if (inContainer) {
        return {
          ...blank(false, "NotInstalled", false),
          inContainer: true,
          diagnostic:
            "Tailscale CLI not found inside the Control container. Control runs inside a container; run Tailscale on the host and configure your Tailscale URL in Setup › P2P Runners.",
        };
      }
      const m = `Tailscale not found${plat === "darwin" ? ` (PATH or ${DARWIN_TAILSCALE_BIN})` : ""}.`;
      const diagnostic = noTun ? usMsg(m) : `${m} Install Tailscale.`;
      return { ...blank(false, "NotInstalled", noTun), inContainer: false, diagnostic };
    }
    const e = err as { stdout?: S; stderr?: S; message?: S };
    if (str(e.stdout).startsWith("{")) return fin(parseTailscaleStatusJson(str(e.stdout)));
    const det = `${e.stderr ?? ""} ${e.message ?? ""}`.trim();
    const us = noTun || /\/dev\/net\/tun|permission|tailscaled/i.test(det);
    const diagnostic = us ? usMsg("Tailscale unavailable.") : `${det || "Stopped"}. ${UP}`;
    return { ...blank(true, "Stopped", us), inContainer, diagnostic };
  }
}

export async function bringUpTailscaleWithAuthKeyFile(
  authKeyFile: S,
  opts?: TailscaleAuthUpOptions,
) {
  if (typeof authKeyFile !== "string" || hasCtrl(authKeyFile)) badInput("Invalid auth key path.");
  const trimmed = authKeyFile.trim();
  if (!trimmed || trimmed.startsWith("-")) badInput("Invalid auth key path.");
  const p = resolve(trimmed);
  const st = await (opts?.lstatImpl ?? lstat)(p).catch(() => badInput("Auth key file not found."));
  if (st.isSymbolicLink() || !st.isFile()) badInput("Auth key file must be a regular file.");
  if ((opts?.platform ?? process.platform) !== "win32" && (st.mode & 0o077) !== 0) {
    badInput("Auth key file must have 0600 permissions (group/world access rejected).");
  }
  const args = ["up", `--auth-key=file:${p}`];
  if (opts?.acceptDns !== false) args.push("--accept-dns=true");
  const { binary } = await runTs(args, opts);
  return { ok: true as const, binary, authKeyFile: p };
}
