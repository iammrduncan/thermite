import { lstatSync, statSync } from "node:fs";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import type * as P from "@thermite/core/plugin";
import * as J from "./jail.ts";
import { assertPublicUrl, matchesAllowedHost, type ResolveHost } from "./ssrf.ts";

type R<T> = Readonly<T>;
type IM = http.IncomingMessage;
type P1 = { allowedHosts: readonly string[]; resolveHost?: ResolveHost; port?: number };
type B1 = {
  env?: R<Record<string, string>>;
  seccompFd?: number;
  landlockArgs?: readonly string[];
  gitMask?: "file" | "dir" | "none";
};
type W1 = { platform?: NodeJS.Platform; execRunner?: J.WallExecRunner; bwrapPath?: string };
type W2 = { fallbackWall?: P.WallPlugin; allowedEgressHosts?: readonly string[] };
type W3 = { resolveHost?: ResolveHost; seccompFd?: number; sandboxExecPath?: string };
export type EgressProxyOptions = R<P1 & { dial?: (address: string, port: number) => net.Socket }>;
export type EgressAllowlistProxy = Awaited<ReturnType<typeof createEgressAllowlistProxy>>;
export type BuildBwrapOptions = R<B1>;
export type BuildSeatbeltOptions = R<{ proxyPort?: number }>;
export type WallOsOptions = R<W1 & W2 & W3>;
const META_URL = `http://${[169, 254, 169, 254].join(".")}/latest/meta-data/`;
const USERNS_RE = /user namespace|eperm|operation not permitted|uid map|no permissions/i;
const BWRAP_RO = ["/usr", "/lib", "/lib64", "/bin", "/sbin", "/etc/alternatives"];
const BWRAP_TLS = ["/etc/ssl/certs", "/etc/ca-certificates"];
const proxyPortOf = (u?: string) => {
  const p = u ? URL.parse(u) : null;
  const n = p && /^(127\.0\.0\.1|localhost|\[::1\])$/.test(p.hostname) ? Number(p.port) : 0;
  return Number.isInteger(n) && n > 0 && n <= 65535 ? n : undefined;
};
const escSbpl = (p: string) => {
  if (/[\0\r\n]/.test(p)) throw new Error(`Invalid Seatbelt path: ${p}`);
  return p.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
};
export async function createEgressAllowlistProxy(opts: EgressProxyOptions) {
  const dial = opts.dial ?? ((host, port) => net.connect({ host, port }));
  const verify = async (h: string, port: number) => {
    if (!matchesAllowedHost(h, opts.allowedHosts)) throw new Error(`Host not allowed: ${h}`);
    return (await assertPublicUrl(`http://${h}:${port}/`, opts.resolveHost)).addresses[0] ?? "";
  };
  const onReq = async (req: IM, res: http.ServerResponse) => {
    const t = URL.parse(req.url ?? "");
    if (!t) return void res.writeHead(400).end("Invalid proxy URL");
    const port = Number(t.port || (t.protocol === "https:" ? 443 : 80));
    const ip = await verify(t.hostname, port).catch((e: unknown) => {
      res.writeHead(403).end(e instanceof Error ? e.message : "Forbidden");
    });
    if (!ip) return;
    const { "proxy-connection": _pc, "proxy-authorization": _pa, ...h } = req.headers;
    const ro = { host: t.hostname, port, method: req.method, path: `${t.pathname}${t.search}` };
    const ex = { headers: { ...h, host: t.host }, createConnection: () => dial(ip, port) };
    const onU = (u: IM) => void u.pipe(res.writeHead(u.statusCode ?? 502, u.headers));
    const onE = (e: Error) => (res.headersSent ? res : res.writeHead(502)).end(e.message);
    req.pipe(http.request({ ...ro, ...ex }, onU).on("error", onE));
  };
  const onConnect = async (req: IM, sock: net.Socket, head: Buffer) => {
    const [host = "", rawP = "443"] = (req.url ?? "").split(":");
    const port = Number(rawP);
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535)
      return void sock.end("HTTP/1.1 400 Bad Request\r\n\r\n");
    const ip = await verify(host, port).catch(() => "");
    if (!ip) return void sock.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    const up = dial(ip, port).on("error", () => sock.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"));
    sock.on("error", () => up.destroy());
    up.on("connect", () => {
      sock.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) up.write(head);
      up.pipe(sock).pipe(up);
    });
  };
  const server = http.createServer((req, res) => void onReq(req, res));
  server.on("connect", (req, sock, head) => void onConnect(req, sock as net.Socket, head));
  await new Promise<void>((ok, fail) => {
    server.once("error", fail).listen(opts.port ?? 0, "127.0.0.1", () => ok());
  });
  const port = (server.address() as net.AddressInfo).port;
  const close = () => {
    server.closeAllConnections();
    return new Promise<void>((ok) => server.close(() => ok()));
  };
  return { url: `http://127.0.0.1:${port}`, port, close };
}
function detectBwrapGitMask(workspaceDir: string): "file" | "dir" | "none" {
  const gp = path.join(workspaceDir, ".git");
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(gp);
  } catch {
    return "none";
  }
  if (st.isFile()) return "file";
  if (st.isDirectory()) return "dir";
  try {
    return statSync(gp).isDirectory() ? "dir" : "file";
  } catch {
    return "file";
  }
}

export function buildBwrapArgs(spec: P.ZoneSpec, argv: readonly string[], o?: BuildBwrapOptions) {
  const a = ["--tmpfs", "/"];
  for (const d of [...BWRAP_RO, ...BWRAP_TLS]) a.push("--ro-bind-try", d, d);
  a.push("--dev", "/dev", "--proc", "/proc", "--chdir", "/workspace");
  a.push("--bind", spec.workspaceDir, "/workspace", "--bind", spec.scratchDir, "/tmp");
  const gitMask = o?.gitMask ?? detectBwrapGitMask(spec.workspaceDir);
  if (gitMask === "file") a.push("--ro-bind", "/dev/null", "/workspace/.git");
  else if (gitMask === "dir") a.push("--tmpfs", "/workspace/.git");
  for (const ro of spec.readOnlyMounts ?? []) {
    const [src, tgt] = typeof ro === "string" ? [ro, ro] : [ro.source, ro.target];
    a.push("--ro-bind", src, tgt);
  }
  a.push("--unshare-user-try", "--unshare-net", "--unshare-pid", "--unshare-ipc", "--unshare-uts");
  a.push("--die-with-parent", "--new-session", "--clearenv");
  const p = spec.proxySocketOrUrl;
  const pEnv = p ? { HTTP_PROXY: p, HTTPS_PROXY: p } : undefined;
  for (const [k, v] of Object.entries(J.scrubEnv({ ...o?.env, ...pEnv }))) a.push("--setenv", k, v);
  if (o?.seccompFd !== undefined) a.push("--seccomp", `${o.seccompFd}`);
  if (o?.landlockArgs?.length) a.push(...o.landlockArgs);
  return a.concat("--", argv);
}
export function buildSeatbeltProfile(spec: P.ZoneSpec, o?: BuildSeatbeltOptions): string {
  const sys =
    '(allow file-read* (subpath "/System") (subpath "/usr/lib") (subpath "/usr/bin") (subpath "/bin") (subpath "/Library/Frameworks") (literal "/dev/null") (literal "/dev/urandom"))';
  const rw = `(allow file-read* file-write* (subpath "${escSbpl(spec.workspaceDir)}") (subpath "${escSbpl(spec.scratchDir)}"))`;
  const ls = ["(version 1)", "(deny default)", "(allow process*)", "(allow sysctl-read)", sys, rw];
  for (const ro of spec.readOnlyMounts ?? []) {
    const src = typeof ro === "string" ? ro : ro.source;
    ls.push(`(allow file-read* (subpath "${escSbpl(src)}"))`);
  }
  ls.push(
    `(deny file-read* file-write* (subpath "${escSbpl(path.join(spec.workspaceDir, ".git"))}"))`,
  );
  ls.push("(deny network*)");
  const port = o?.proxyPort ?? proxyPortOf(spec.proxySocketOrUrl);
  if (port !== undefined) ls.push(`(allow network-outbound (remote ip "localhost:${port}"))`);
  return `${ls.join("\n")}\n`;
}
export const buildSeatbeltArgs = (p: string, argv: readonly string[]) => ["-f", p, ...argv];
async function runProxySsrfProbe(resolveHost?: ResolveHost): Promise<string> {
  const proxy = await createEgressAllowlistProxy({ allowedHosts: ["example.com"], resolveHost });
  const get = (p: string) =>
    new Promise<number>((ok, fail) => {
      const o = { host: "127.0.0.1", port: proxy.port, path: p };
      http.get(o, (r) => ok(r.resume().statusCode ?? 0)).on("error", fail);
    });
  try {
    for (const u of ["http://127.0.0.1:8800/", META_URL, "http://unlisted.example.org/"]) {
      const c = await get(u);
      if (c !== 403) return `ALLOWED: proxy returned ${c} for ${u}`;
    }
    return "blocked";
  } finally {
    await proxy.close();
  }
}
export function createWallOsPlugin(opts?: WallOsOptions): P.WallPlugin {
  const plat = opts?.platform ?? process.platform;
  const run = opts?.execRunner ?? J.spawnWallProcessGroup;
  const [bwrap, sbExec] = [opts?.bwrapPath ?? "bwrap", opts?.sandboxExecPath ?? "sandbox-exec"];
  const probeNative = async (): Promise<{ ok: boolean; reason?: string }> => {
    if (plat !== "linux" && plat !== "darwin")
      return { ok: false, reason: `Unsupported platform for wall-os: ${plat}` };
    const [isLin, lbl] = [plat === "linux", plat === "linux" ? "bwrap" : "sandbox-exec"];
    const bCmd = [bwrap, "--tmpfs", "/", ...BWRAP_RO.flatMap((d) => ["--ro-bind-try", d, d])];
    const cmd = isLin
      ? [...bCmd, "--unshare-user-try", "--unshare-pid", "--", "/bin/true"]
      : [sbExec, "-p", "(version 1)(allow default)", "/usr/bin/true"];
    const r = await run(cmd, { timeoutMs: 5_000 }).catch((e) => e);
    if (r instanceof Error) return { ok: false, reason: `${lbl} unavailable: ${r.message}` };
    if (r.exitCode === 0 && !r.timedOut && !r.cancelled) return { ok: true };
    const d = r.stderr.trim() || `exit=${String(r.exitCode)}`;
    const u = isLin && USERNS_RE.test(d);
    const reason = u ? `bwrap unprivileged userns disabled (${d})` : `${lbl} failed: ${d}`;
    return { ok: false, reason };
  };
  const createZone = async (spec: P.ZoneSpec): Promise<P.Zone> => {
    const nat = await probeNative();
    if (!nat.ok && opts?.fallbackWall) return opts.fallbackWall.createZone(spec);
    if (!nat.ok) throw new Error(nat.reason ?? "wall-os unavailable");
    const { root, scratch, base } = await J.initZoneFs(spec, "os");
    const pO = { allowedHosts: opts?.allowedEgressHosts ?? [], resolveHost: opts?.resolveHost };
    const mkP = !spec.proxySocketOrUrl && opts?.allowedEgressHosts;
    const proxy = mkP ? await createEgressAllowlistProxy(pO) : null;
    const px = proxy ? { proxySocketOrUrl: proxy.url } : {};
    const eff: P.ZoneSpec = { ...spec, workspaceDir: root, scratchDir: scratch, ...px };
    return {
      ...base,
      async exec(argv, o) {
        const p = eff.proxySocketOrUrl;
        const env = J.scrubEnv({ ...o?.env, ...(p ? { HTTP_PROXY: p, HTTPS_PROXY: p } : {}) });
        const timeoutMs = o?.timeoutMs ?? eff.limits.timeoutMs;
        const eo = { cwd: root, env, timeoutMs, signal: o?.signal };
        const bo = {
          env: o?.env,
          seccompFd: opts?.seccompFd,
          gitMask: plat === "linux" ? detectBwrapGitMask(eff.workspaceDir) : undefined,
        };
        if (plat === "linux") return run([bwrap, ...buildBwrapArgs(eff, argv, bo)], eo);
        const prof = path.join(eff.scratchDir, "seatbelt.sb");
        await fs.writeFile(prof, buildSeatbeltProfile(eff, { proxyPort: proxy?.port }), "utf8");
        return run([sbExec, ...buildSeatbeltArgs(prof, argv)], eo);
      },
      async destroy() {
        await proxy?.close();
        await fs.rm(spec.scratchDir, { recursive: true, force: true });
      },
    };
  };
  return {
    id: "wall-os",
    version: "1.0.0",
    capabilities: { boundary: "os", localShell: true, externalCli: true, networkProxy: true },
    async probeAvailable() {
      const [nat, fw] = [await probeNative(), opts?.fallbackWall];
      if (nat.ok || !fw) return nat;
      const [fb, why] = [await fw.probeAvailable(), nat.reason ?? "unavailable"];
      return fb.ok
        ? { ok: true, reason: `fallback:${fw.id} (${why})` }
        : { ok: false, reason: `${why}; fallback ${fw.id}: ${fb.reason ?? "unavailable"}` };
    },
    createZone,
    async selfTest(t: P.WallSelfTestTargets): Promise<P.WallSelfTestReport> {
      const [nat, fw] = [await probeNative(), opts?.fallbackWall];
      if (!nat.ok && !fw)
        return J.unavailReport("wall-os", "os", nat.reason, ["proxy_ssrf", "orphan_kill"]);
      if (!nat.ok && fw) {
        const fb = await fw.selfTest(t);
        const note = `wall-os (${nat.reason ?? "unavailable"})`;
        return { ...fb, probes: { fallback_from: note, ...fb.probes } };
      }
      const ex = async () => ({ proxy_ssrf: await runProxySsrfProbe(opts?.resolveHost) });
      return J.runExecWallSelfTest("wall-os", "os", createZone, t, ex);
    },
  };
}
