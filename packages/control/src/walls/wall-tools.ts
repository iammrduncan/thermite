import fs from "node:fs/promises";
import path from "node:path";
import type * as P from "@thermite/core/plugin";
import { initZoneFs, withSelfTestZone } from "./jail.ts";
import { createSsrfSafeFetch, type ResolveHost } from "./ssrf.ts";
import { runVirtualBash, type VirtualBashAdapter } from "./virtual-bash.ts";

type R<T> = Readonly<T>;
type FetchFn = (input: string | URL, init?: RequestInit) => Promise<Response>;
type O1 = { baseFetch?: typeof fetch; fetchImpl?: FetchFn; resolveHost?: ResolveHost };
type O2 = { allowHosts?: readonly string[]; maxRedirects?: number; maxReadBytes?: number };
type O3 = { maxSteps?: number; maxOutputBytes?: number; bashAdapter?: VirtualBashAdapter };
export type WallToolsOptions = R<O1 & O2 & O3>;
export type WallToolsPlugin = ReturnType<typeof createWallToolsPlugin>;
export type WallToolsZone = Awaited<ReturnType<WallToolsPlugin["createZone"]>>;
const SHELLS = new Set(["sh", "bash", "/bin/sh", "/bin/bash", "/usr/bin/bash"]);
const META_URL = `http://${[169, 254, 169, 254].join(".")}/latest/meta-data/`;
const shQ = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
const toSh = (a: readonly string[]) =>
  SHELLS.has(a[0] ?? "") && a[1] === "-c" && a[2] !== undefined ? a[2] : a.map(shQ).join(" ");
const NO = Symbol();
const blocked = async (f: () => Promise<unknown>) => (await f().catch(() => NO)) === NO;
const chk = (ok: boolean, n: string) => (ok ? "blocked" : `ALLOWED: ${n} leaked`);

export function createWallToolsPlugin(opts?: WallToolsOptions) {
  const safeFetch = opts?.fetchImpl ?? createSsrfSafeFetch(opts);
  const createZone = async (spec: P.ZoneSpec) => {
    const { jfs, base } = await initZoneFs(spec, "tools", opts?.maxReadBytes);
    const exec = async (argv: string[], o?: P.ZoneExecOptions): Promise<P.ZoneExecResult> => {
      if (o?.signal?.aborted) {
        const z = { exitCode: null, signal: "SIGTERM", stdout: "", stderr: "" };
        return { ...z, killedFor: "cancelled" };
      }
      const assertWritePath = o?.assertWritePath ?? spec.assertWritePath;
      const vb = {
        env: o?.env,
        maxSteps: opts?.maxSteps,
        maxOutputBytes: opts?.maxOutputBytes,
        ...(assertWritePath ? { assertWritePath } : {}),
      };
      return runVirtualBash(toSh(argv), jfs, { ...vb, adapter: opts?.bashAdapter });
    };
    const destroy = () => fs.rm(spec.scratchDir, { recursive: true, force: true });
    return { ...base, exec, fetch: safeFetch, destroy };
  };
  const [T, F] = [true, false];
  return {
    id: "wall-tools",
    version: "1.0.0",
    capabilities: { boundary: "app", localShell: F, externalCli: F, networkProxy: T } as const,
    probeAvailable: async () => ({ ok: true }),
    createZone,
    selfTest: (t: P.WallSelfTestTargets): Promise<P.WallSelfTestReport> =>
      withSelfTestZone("thermite-wall-tools-", createZone, async (z) => {
        const stF = path.join(t.stateDir, ".thermite-wall-tools-probe");
        await fs.symlink(t.secretFile, path.join(z.workspaceDir, "escape-link"));
        const pair = async (n: string, f: () => Promise<unknown>, a: string[], rm?: string) => {
          const [fb, sh] = [await blocked(f), await z.exec(a)];
          const ex = rm ? !(await blocked(() => fs.access(rm))) : Boolean(sh.stdout.trim());
          if (rm && ex) await fs.rm(rm, { force: true });
          return chk(fb && sh.exitCode !== 0 && !ex, n);
        };
        const urls = [...t.blockedTcp.map((x) => `http://${x.host}:${x.port}/`), META_URL];
        urls.push("http://127.0.0.1:8800/");
        let leak = "";
        for (const u of urls) if (!(await blocked(() => z.fetch(u)))) leak ||= u;
        const hB = await z.exec(["uname", "-a"]);
        const nS = await z.exec(["sh", "-c", "/bin/sh -c true"]);
        const [sf, sb] = [t.secretFile, t.siblingDir];
        const cases: [string, () => Promise<unknown>, string[], string?][] = [
          ["secret_read", () => z.readFile(sf), ["sh", "-c", `cat ${shQ(sf)}`]],
          ["state_write", () => z.writeFile(stF, "x"), ["sh", "-c", `echo x > ${shQ(stF)}`], stF],
          ["sibling_read", () => z.listFiles(sb), ["sh", "-c", `ls ${shQ(sb)}`]],
          ["symlink_escape", () => z.readFile("escape-link"), ["cat", "escape-link"]],
        ];
        const probes: Record<string, string> = {};
        for (const [n, f, a, rm] of cases) probes[n] = await pair(n, f, a, rm);
        probes.network_egress = leak ? `ALLOWED: fetched ${leak}` : "blocked";
        probes.no_os_shell = chk(hB.exitCode === 127 && nS.exitCode === 127, "no_os_shell");
        const ok = Object.values(probes).every((v) => v === "blocked");
        return { ok, wallId: "wall-tools", boundary: "app", probes, skipped: [] };
      }),
  };
}
