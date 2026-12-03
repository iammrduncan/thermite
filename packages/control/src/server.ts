import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import type { DoorExecutor } from "@thermite/core/api";
import type { Effect, ModelApplyMode } from "@thermite/core/machine";
import type { PluginHost, PluginSql } from "@thermite/core/plugin";
import { WebSocketServer } from "ws";
import { assertNotInternalCaller } from "./auth/index.ts";
import type * as B from "./bus/index.ts";
import {
  createControlDoor,
  createRestHandler,
  flatHeaders,
  type GetBootstrapLog,
  matchPath,
  type OnPluginInstall,
  type OnPluginSetEnabled,
  type OnPluginUninstall,
  type OnReverifyMachine,
  type ResolveProviderHost,
  type TestProviderInput,
  type TestProviderResult,
} from "./door/index.ts";
import { createGitHttpHandler, createJobTokenStore, type JobTokenStore } from "./git-http.ts";
import { createKnowledgeStore, type KnowledgeStore } from "./kb/index.ts";
import { createProviderModelCache, type ProviderModelCache } from "./providers/cache.ts";
import { createProviderStore, type ProviderStore } from "./providers/index.ts";
import { type ControlRecord, createControlRecord, migrateControlDb } from "./record/index.ts";
import { createSecretsStore, type SecretsStore } from "./secrets.ts";
import { attachNatsWsProxy } from "./ws-proxy.ts";

type S = string;
type NUC = Omit<B.SyncUsersConfigOptions, "runners">;
type O1 = { sql: PluginSql; bus?: B.ControlBus; record?: ControlRecord; secrets?: SecretsStore };
type O2 = { secretKeyPath?: S; pluginHost?: PluginHost; host?: S; port?: number; natsUrl?: S };
type O3 = { wsFallbackUrl?: S; busCaPem?: S; natsWsUpstreamUrl?: S; natsWsPath?: S; reposDir?: S };
type Fx = (e: Effect) => void | Promise<void>;
type O4 = { natsUsersConfig?: NUC; jobTokens?: JobTokenStore; noAuthLoopback?: boolean };
type O5 = {
  skipMigrate?: boolean;
  now?: () => number;
  onEffect?: Fx;
  devDemoTokens?: () => Record<string, unknown>;
  portalDistDir?: S;
  dataDir?: S;
  controlRequestsDir?: S;
  providerStore?: ProviderStore;
  providerModelCache?: ProviderModelCache;
  oauthFetch?: typeof fetch;
  testProvider?: (input: TestProviderInput) => Promise<TestProviderResult>;
  resolveProviderHost?: ResolveProviderHost;
  onRunConfigUpdated?: (runId: S, applyMode?: ModelApplyMode) => void;
  kb?: KnowledgeStore;
  pluginsDir?: S | null;
  onPluginInstall?: OnPluginInstall;
  onPluginUninstall?: OnPluginUninstall;
  onPluginSetEnabled?: OnPluginSetEnabled;
  onReverifyMachine?: OnReverifyMachine;
  getBootstrapLog?: GetBootstrapLog;
  installUrl?: S;
  appTarballUrl?: S;
};
export type ControlServerOptions = Readonly<O1 & O2 & O3 & O4 & O5>;
type S1 = { server: Server; url: S; port: number; natsUrl: S; wsFallbackUrl: S };
type S2 = { door: DoorExecutor; record: ControlRecord; sql: PluginSql; bus?: B.ControlBus };
type S3 = {
  kb: KnowledgeStore;
  secrets?: SecretsStore;
  providerStore?: ProviderStore;
  providerModelCache: ProviderModelCache;
  jobTokens: JobTokenStore;
  pluginHost?: PluginHost;
  machineTransports: ReadonlyMap<S, S>;
};
export type ControlServer = Readonly<S1 & S2 & S3 & { close(): Promise<void> }>;

const writeErr = (res: ServerResponse, status: number, code: S, message: S) => {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify({ error: { code, message, status } }));
};
const endWs = (s: Duplex, st: S) => void s.end(`HTTP/1.1 ${st}\r\n\r\n`);
function attachPluginWs(server: Server, host: PluginHost | undefined, wsPath: S, proxied: boolean) {
  const wss = new WebSocketServer({ noServer: true });
  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const rawUrl = req.url ?? "/";
    if (!rawUrl.startsWith("/") || rawUrl.startsWith("//") || rawUrl.startsWith("/\\"))
      return endWs(socket, "400 Bad Request");
    let p: S;
    try {
      p = new URL(rawUrl, "http://localhost").pathname;
    } catch {
      return endWs(socket, "400 Bad Request");
    }
    if (proxied && p === wsPath) return;
    if (!host || !p.startsWith("/v1/plugins/")) return endWs(socket, "404 Not Found");
    try {
      assertNotInternalCaller(req);
    } catch {
      return endWs(socket, "403 Forbidden");
    }
    let ep: ReturnType<PluginHost["sockets"]["values"]> extends Iterable<infer V>
      ? V | undefined
      : never;
    try {
      ep = [...host.sockets.values()].find((e) => matchPath(e.fullPath, p));
    } catch {
      return endWs(socket, "400 Bad Request");
    }
    if (!ep) return endWs(socket, "404 Not Found");
    wss.handleUpgrade(req, socket, head, (ws) => {
      const ac = new AbortController();
      ws.on("close", () => ac.abort());
      const sock = {
        send: (d: S | Uint8Array) => ws.send(d),
        close: (c?: number, r?: S) => ws.close(c, r),
        onMessage: (cb: (d: S | Uint8Array) => void) =>
          ws.on("message", (raw, bin) => cb(bin ? (raw as Buffer) : String(raw))),
        onClose: (cb: () => void) => ws.on("close", cb),
      };
      const out = ep.handler(sock, { path: p, headers: flatHeaders(req), signal: ac.signal });
      void Promise.resolve(out).catch(() => ws.close(1011));
    });
  };
  server.on("upgrade", onUpgrade);
  return async () => {
    server.off("upgrade", onUpgrade);
    await new Promise<void>((r) => wss.close(() => r()));
  };
}
export async function createControlServer(opts: ControlServerOptions): Promise<ControlServer> {
  const { sql, bus, pluginHost, busCaPem, reposDir } = opts;
  const now = opts.now ?? Date.now;
  if (!opts.skipMigrate) await migrateControlDb(sql);
  const kp = opts.secretKeyPath;
  const secrets = opts.secrets ?? (kp ? await createSecretsStore(sql, kp) : undefined);
  const providerStore =
    opts.providerStore ?? (secrets ? createProviderStore(sql, secrets) : undefined);
  const providerModelCache =
    opts.providerModelCache ??
    createProviderModelCache({
      now,
      ...(opts.resolveProviderHost ? { resolveHost: opts.resolveProviderHost } : {}),
    });
  const record =
    opts.record ?? (await createControlRecord({ sql, bus, now, onEffect: opts.onEffect }));
  const kb = opts.kb ?? createKnowledgeStore({ sql, pluginHost, bus });
  const jobTokens = opts.jobTokens ?? createJobTokenStore({ now });
  const git = reposDir && createGitHttpHandler({ reposDir, validateToken: jobTokens.validate });
  const natsUrl = opts.natsUrl ?? "nats://127.0.0.1:4222";
  const [wsPath, host] = [opts.natsWsPath ?? "/nats", opts.host ?? "127.0.0.1"];
  const mt = new Map<S, S>();
  const d1 = { record, sql, bus, kb, pluginHost, natsUrl, machineTransports: mt };
  const door = createControlDoor({
    ...d1,
    natsUsersConfig: opts.natsUsersConfig,
    providerStore,
    providerModelCache,
    resolveProviderHost: opts.resolveProviderHost,
    onRunConfigUpdated: opts.onRunConfigUpdated,
    pluginsDir: opts.pluginsDir,
    onPluginInstall: opts.onPluginInstall,
    onPluginUninstall: opts.onPluginUninstall,
    onPluginSetEnabled: opts.onPluginSetEnabled,
    installUrl: opts.installUrl,
    appTarballUrl: opts.appTarballUrl,
  });
  let rest: ReturnType<typeof createRestHandler> | null = null;
  const server = createServer((req, res) => {
    void (async () => {
      if ((git && (await git(req, res))) || (rest && (await rest(req, res)))) return;
      writeErr(res, 404, "NOT_FOUND", "Route not found.");
    })().catch((e) => {
      if (!res.headersSent)
        writeErr(res, 500, "INTERNAL", e instanceof Error ? e.message : "Error");
    });
  });
  const up = opts.natsWsUpstreamUrl;
  const wOpts = up ? { upstreamUrl: up, path: wsPath, upstreamCaPem: busCaPem } : null;
  const wsProxy = wOpts ? attachNatsWsProxy(server, wOpts) : null;
  const closePluginWs = attachPluginWs(server, pluginHost, wsPath, wsProxy !== null);
  const subs: B.SubscriptionHandle[] = [];
  if (bus) {
    const onJob = async ({ exitCode: _e, ...m }: B.JobResultMessage) => {
      await record.dispatch({ type: "job.finished", ...m });
    };
    const onHb = async ({ at: _a, transport, ...m }: B.MachineHeartbeatMessage) => {
      const t = typeof transport === "string" ? transport.trim() : "";
      if (t && t.length <= 64) mt.set(m.machineId, t);
      else mt.delete(m.machineId);
      await record.dispatch({ type: "machine.heartbeat", ...m });
    };
    subs.push(await bus.subscribeJobResults(onJob), await bus.subscribeHeartbeats(onHb));
  }
  await new Promise<void>((res, rej) => {
    server.once("error", rej);
    server.listen(opts.port ?? 8800, host, () => {
      server.off("error", rej);
      res();
    });
  });
  const port = (server.address() as AddressInfo).port;
  const urlHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  const url = `http://${urlHost}:${port}`;
  const wsHost =
    host === "0.0.0.0" ? "127.0.0.1" : host === "::" || host === "[::]" ? "[::1]" : urlHost;
  const wsFallbackUrl = opts.wsFallbackUrl?.trim() || `ws://${wsHost}:${port}${wsPath}`;
  const noAuthLoopback = opts.noAuthLoopback ?? process.env.THERMITE_NO_AUTH_LOOPBACK === "1";
  const r1 = {
    door,
    record,
    sql,
    bus,
    pluginHost,
    providerStore,
    providerModelCache,
    natsUrl,
    wsFallbackUrl,
    busCaPem,
  };
  rest = createRestHandler({
    ...r1,
    noAuthLoopback,
    now,
    devDemoTokens: opts.devDemoTokens,
    portalDistDir: opts.portalDistDir,
    dataDir: opts.dataDir,
    reposDir,
    controlRequestsDir: opts.controlRequestsDir,
    machineTransports: mt,
    oauthFetch: opts.oauthFetch,
    testProvider: opts.testProvider,
    resolveProviderHost: opts.resolveProviderHost,
    onReverifyMachine: opts.onReverifyMachine,
    getBootstrapLog: opts.getBootstrapLog,
  });
  const c1 = { server, url, port, natsUrl, wsFallbackUrl, door, record };
  const c2 = {
    sql,
    bus,
    kb,
    secrets,
    providerStore,
    providerModelCache,
    jobTokens,
    pluginHost,
    machineTransports: mt,
  };
  const close = async () => {
    for (const s of subs) s.unsubscribe();
    await wsProxy?.close();
    await closePluginWs();
    server.closeAllConnections?.();
    await new Promise<void>((r) => server.close(() => r()));
  };
  return { ...c1, ...c2, close };
}
