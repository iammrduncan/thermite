import type { ConsumerInfo, StreamInfo } from "@nats-io/jetstream";
import * as B from "@thermite/core/bus";
import { ThermiteError } from "@thermite/core/errors";
import type { ControlBus, JetStreamAccountInfo, NatsSysOp } from "../../bus/control-bus.ts";
import type {
  NatsConnectionsOutput,
  NatsOverviewOutput,
  NatsStreamsOutput,
  NatsSubscriptionsOutput,
} from "./actions.ts";

export type NatsPrincipalEntry = Readonly<{
  account: "THERMITE" | "SYS";
  role: string;
  nkeyPrefix: string;
}>;

export type NatsMonitorOptions = Readonly<{
  bus?: ControlBus;
  natsUrl?: string;
  natsHttpUrl?: string;
  getPrincipalDirectory?: () => Promise<readonly NatsPrincipalEntry[]>;
  fetch?: typeof fetch;
  monoNow?: () => number;
  now?: () => number;
  signal: AbortSignal;
}>;

type Rates = NatsOverviewOutput["rates"];
type RateSample = {
  serverId: string;
  start: string;
  inMsgs: number;
  outMsgs: number;
  inBytes: number;
  outBytes: number;
};
type RateBaseline = RateSample & { monoMs: number; lastRates: Rates };

const MAX_HTTP_BYTES = 2 * 1024 * 1024;
const HTTP_TIMEOUT_MS = 3_000;
const IN_MEMORY_REASON =
  "Control is running on an in-memory bus without a live NATS JetStream broker.";
const NULL_RATES: Rates = {
  windowSec: null,
  inMsgsPerSec: null,
  outMsgsPerSec: null,
  inBytesPerSec: null,
  outBytesPerSec: null,
};
const HTTP_PATHS: Readonly<Record<NatsSysOp, string>> = {
  VARZ: "/varz",
  JSZ: "/jsz",
  CONNZ: "/connz?auth=1&subs=0",
  SUBSZ: "/subsz?subs=1",
};
const SYS_PAYLOADS: Readonly<Record<NatsSysOp, Record<string, unknown>>> = {
  VARZ: {},
  JSZ: {},
  CONNZ: { auth: true, subs: 0 },
  SUBSZ: { subscriptions: true },
};
const UPTIME_MULT: Readonly<Record<string, number>> = {
  y: 365 * 86_400,
  d: 86_400,
  h: 3_600,
  m: 60,
  s: 1,
  ms: 0.001,
};

const rec = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const num = (v: unknown, fb = 0): number => (typeof v === "number" && Number.isFinite(v) ? v : fb);
const nonNeg = (v: unknown, fb = 0): number => Math.max(0, num(v, fb));
const nonNegInt = (v: unknown, fb = 0): number => Math.max(0, Math.trunc(num(v, fb)));
const round2 = (v: number): number => Math.round(v * 100) / 100;
const normHost = (h: string): string =>
  h
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
const isLoopback = (h: string): boolean => h === "127.0.0.1" || h === "localhost" || h === "::1";
const fmtUrlHost = (h: string): string => (h.includes(":") && !h.startsWith("[") ? `[${h}]` : h);
const sanitizePrefix = (raw: string): string => `${raw.trim().replace(/…$/, "").slice(0, 8)}…`;
const errSummary = (err: unknown): string =>
  err instanceof ThermiteError
    ? err.message
    : err instanceof Error
      ? err.message.slice(0, 160)
      : "request failed";

function parseServerHosts(servers: readonly string[]): string[] {
  const hosts: string[] = [];
  for (const item of servers) {
    for (const part of item.split(",")) {
      const raw = part.trim();
      if (!raw) continue;
      const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `nats://${raw}`;
      try {
        const host = normHost(new URL(withScheme).hostname);
        if (host && !hosts.includes(host)) hosts.push(host);
      } catch {
        // ignore unparseable server entries
      }
    }
  }
  return hosts;
}

export function resolveNatsHttpBaseUrl(
  servers: readonly string[],
  explicitHttpUrl?: string,
): string | null {
  const allowedHosts = parseServerHosts(servers);
  const raw = explicitHttpUrl?.trim();
  if (!raw) {
    const first = allowedHosts[0];
    return first ? `http://${fmtUrlHost(first)}:8222` : null;
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ThermiteError("VALIDATION_ERROR", "Invalid THERMITE_NATS_HTTP_URL.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ThermiteError("FORBIDDEN", "NATS HTTP monitoring URL must use http or https.");
  }
  if (url.username || url.password) {
    throw new ThermiteError("FORBIDDEN", "NATS HTTP monitoring URL must not include credentials.");
  }
  const host = normHost(url.hostname);
  if (!allowedHosts.includes(host) && !isLoopback(host)) {
    throw new ThermiteError(
      "FORBIDDEN",
      "NATS HTTP monitoring host is not pinned to configured NATS servers.",
    );
  }
  return `${url.protocol}//${url.host}`;
}

async function readBodyCapped(res: Response): Promise<Uint8Array> {
  const cl = Number(res.headers.get("content-length") ?? "");
  if (Number.isFinite(cl) && cl > MAX_HTTP_BYTES) {
    await res.body?.cancel().catch(() => {});
    throw new ThermiteError("SERVICE_UNAVAILABLE", "NATS HTTP response exceeded 2 MiB limit.");
  }
  if (!res.body) {
    const ab = await res.arrayBuffer();
    if (ab.byteLength > MAX_HTTP_BYTES) {
      throw new ThermiteError("SERVICE_UNAVAILABLE", "NATS HTTP response exceeded 2 MiB limit.");
    }
    return new Uint8Array(ab);
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > MAX_HTTP_BYTES) {
        await reader.cancel().catch(() => {});
        throw new ThermiteError("SERVICE_UNAVAILABLE", "NATS HTTP response exceeded 2 MiB limit.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

export async function fetchNatsHttpJson(
  baseUrl: string,
  op: NatsSysOp,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
): Promise<unknown> {
  const res = await fetchImpl(`${baseUrl}${HTTP_PATHS[op]}`, {
    method: "GET",
    redirect: "error",
    headers: { accept: "application/json" },
    signal: AbortSignal.any([signal, AbortSignal.timeout(HTTP_TIMEOUT_MS)]),
  });
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new ThermiteError("SERVICE_UNAVAILABLE", `NATS HTTP ${op} returned HTTP ${res.status}.`);
  }
  const buf = await readBodyCapped(res);
  try {
    return JSON.parse(new TextDecoder().decode(buf));
  } catch {
    throw new ThermiteError("SERVICE_UNAVAILABLE", `NATS HTTP ${op} returned invalid JSON.`);
  }
}

export function parseNatsUptimeSec(
  nowStr?: unknown,
  startStr?: unknown,
  uptimeStr?: unknown,
): number {
  if (typeof nowStr === "string" && typeof startStr === "string") {
    const delta = Date.parse(nowStr) - Date.parse(startStr);
    if (Number.isFinite(delta) && delta >= 0) return round2(delta / 1_000);
  }
  if (typeof uptimeStr !== "string") return 0;
  let sec = 0;
  for (const m of uptimeStr.matchAll(/(\d+(?:\.\d+)?)(y|d|h|ms|m|s)/gi)) {
    const mult = UPTIME_MULT[(m[2] ?? "").toLowerCase()];
    if (mult) sec += Number(m[1]) * mult;
  }
  return round2(Math.max(0, sec));
}

export function createRateTracker(monoNow: () => number = () => performance.now()) {
  let prev: RateBaseline | null = null;
  return {
    record(sample: RateSample): Rates {
      const nowMono = monoNow();
      if (!prev || prev.serverId !== sample.serverId || prev.start !== sample.start) {
        prev = { ...sample, monoMs: nowMono, lastRates: NULL_RATES };
        return NULL_RATES;
      }
      const dtSec = (nowMono - prev.monoMs) / 1_000;
      if (!Number.isFinite(dtSec) || dtSec < 0.5) return prev.lastRates;
      if (
        dtSec > 300 ||
        sample.inMsgs < prev.inMsgs ||
        sample.outMsgs < prev.outMsgs ||
        sample.inBytes < prev.inBytes ||
        sample.outBytes < prev.outBytes
      ) {
        prev = { ...sample, monoMs: nowMono, lastRates: NULL_RATES };
        return NULL_RATES;
      }
      const rates: Rates = {
        windowSec: round2(dtSec),
        inMsgsPerSec: round2((sample.inMsgs - prev.inMsgs) / dtSec),
        outMsgsPerSec: round2((sample.outMsgs - prev.outMsgs) / dtSec),
        inBytesPerSec: round2((sample.inBytes - prev.inBytes) / dtSec),
        outBytesPerSec: round2((sample.outBytes - prev.outBytes) / dtSec),
      };
      prev = { ...sample, monoMs: nowMono, lastRates: rates };
      return rates;
    },
    clear() {
      prev = null;
    },
  };
}

export function projectVarz(raw: unknown): {
  server: NonNullable<NatsOverviewOutput["server"]>;
  start: string;
} {
  const r = rec(raw);
  const maxPayload = nonNegInt(r.max_payload, 1_048_576);
  return {
    start: typeof r.start === "string" ? r.start : "",
    server: {
      serverId: typeof r.server_id === "string" ? r.server_id : "unknown",
      version: typeof r.version === "string" ? r.version : "unknown",
      uptimeSec: parseNatsUptimeSec(r.now, r.start, r.uptime),
      maxPayloadBytes: maxPayload > 0 ? maxPayload : 1_048_576,
      cpuPct: nonNeg(r.cpu),
      memBytes: nonNeg(r.mem),
      connections: nonNegInt(r.connections),
      subscriptions: nonNegInt(r.subscriptions),
      slowConsumers: nonNegInt(r.slow_consumers),
      inMsgs: nonNeg(r.in_msgs),
      outMsgs: nonNeg(r.out_msgs),
      inBytes: nonNeg(r.in_bytes),
      outBytes: nonNeg(r.out_bytes),
    },
  };
}

export function projectJsz(raw: unknown): NonNullable<NatsOverviewOutput["jetstream"]> {
  const [r, cfg, api] = [rec(raw), rec(rec(raw).config), rec(rec(raw).api)];
  return {
    enabled: r.disabled !== true,
    memoryBytes: nonNeg(r.memory),
    storageBytes: nonNeg(r.storage),
    maxMemoryBytes: Math.trunc(num(cfg.max_memory, -1)),
    maxStorageBytes: Math.trunc(num(cfg.max_storage, -1)),
    streams: nonNegInt(r.streams),
    consumers: nonNegInt(r.consumers),
    apiTotal: nonNeg(api.total),
    apiErrors: nonNeg(api.errors),
  };
}

const projectAccountStats = (
  a: JetStreamAccountInfo,
): NonNullable<NatsOverviewOutput["jetstream"]> => ({
  enabled: true,
  memoryBytes: nonNeg(a.memory),
  storageBytes: nonNeg(a.storage),
  maxMemoryBytes: Math.trunc(num(a.limits?.max_memory, -1)),
  maxStorageBytes: Math.trunc(num(a.limits?.max_storage, -1)),
  streams: nonNegInt(a.streams),
  consumers: nonNegInt(a.consumers),
  apiTotal: nonNeg(a.api?.total),
  apiErrors: nonNeg(a.api?.errors),
});

export function streamInfoToNormalized(info: StreamInfo): B.NormalizedStreamConfig {
  const c = info.config;
  const posInt = (v: unknown) => (typeof v === "number" && v > 0 ? Math.trunc(v) : -1);
  const posSec = (v: unknown) => (typeof v === "number" && v > 0 ? Math.round(v / 1e9) : 0);
  return {
    name: c.name as B.JetStreamName,
    subjects: [...(c.subjects ?? [])],
    retention: c.retention === "workqueue" ? "workqueue" : "limits",
    storage: c.storage === "memory" ? "memory" : "file",
    discard: c.discard === "new" ? "new" : "old",
    discardNewPerSubject: Boolean(c.discard_new_per_subject),
    compression: c.compression === "s2" ? "s2" : "none",
    maxAgeSec: posSec(c.max_age),
    maxBytes: posInt(c.max_bytes),
    maxMsgsPerSubject: posInt(c.max_msgs_per_subject),
    maxMsgSizeBytes: posInt(c.max_msg_size),
    duplicateWindowSec: posSec(c.duplicate_window),
  };
}

function projectConsumer(c: ConsumerInfo) {
  const cfg = c.config;
  const filterSubject =
    cfg.filter_subject ??
    (Array.isArray(cfg.filter_subjects) && cfg.filter_subjects.length > 0
      ? cfg.filter_subjects.join(",")
      : null);
  return {
    name: c.name,
    durableName: cfg.durable_name ?? null,
    filterSubject,
    numPending: nonNegInt(c.num_pending),
    numAckPending: nonNegInt(c.num_ack_pending),
    numRedelivered: nonNegInt(c.num_redelivered),
    numWaiting: nonNegInt(c.num_waiting),
    ackWaitMs:
      typeof cfg.ack_wait === "number" && cfg.ack_wait > 0 ? Math.round(cfg.ack_wait / 1e6) : null,
    maxDeliver: typeof cfg.max_deliver === "number" ? Math.trunc(cfg.max_deliver) : null,
    maxAckPending: typeof cfg.max_ack_pending === "number" ? Math.trunc(cfg.max_ack_pending) : null,
  };
}

const inferConnRole = (name: string, account: string): string =>
  name === "control" || name === "system" || name.startsWith("runner:")
    ? name
    : account === "SYS"
      ? "system"
      : name || "client";

export function projectConnections(
  raw: unknown,
  opts: { limit: number; sort: "in_msgs" | "out_msgs" | "pending" | "uptime"; canSeeIp: boolean },
) {
  const r = rec(raw);
  const nowStr = typeof r.now === "string" ? r.now : undefined;
  const mapped = (Array.isArray(r.connections) ? r.connections : []).map((item) => {
    const c = rec(item);
    const name = typeof c.name === "string" ? c.name : "";
    const account = typeof c.account === "string" && c.account ? c.account : "THERMITE";
    return {
      cid: nonNegInt(c.cid),
      name,
      account,
      role: inferConnRole(name, account),
      ip: opts.canSeeIp && typeof c.ip === "string" && c.ip ? c.ip : null,
      port: opts.canSeeIp && typeof c.port === "number" && c.port >= 0 ? Math.trunc(c.port) : null,
      uptimeSec: parseNatsUptimeSec(nowStr, c.start, c.uptime),
      pendingBytes: nonNeg(c.pending_bytes),
      inMsgs: nonNeg(c.in_msgs),
      outMsgs: nonNeg(c.out_msgs),
      inBytes: nonNeg(c.in_bytes),
      outBytes: nonNeg(c.out_bytes),
      subscriptions: nonNegInt(c.subscriptions),
      tls: Boolean(c.tls_version || c.tls_cipher_suite),
    };
  });
  mapped.sort((a, b) => {
    const diff =
      opts.sort === "out_msgs"
        ? b.outMsgs - a.outMsgs
        : opts.sort === "pending"
          ? b.pendingBytes - a.pendingBytes
          : opts.sort === "uptime"
            ? b.uptimeSec - a.uptimeSec
            : b.inMsgs - a.inMsgs;
    return diff !== 0 ? diff : a.cid - b.cid;
  });
  const total = Math.max(nonNegInt(r.total, mapped.length), mapped.length);
  const connections = mapped.slice(0, opts.limit);
  return { total, truncated: total > connections.length, ipRedacted: !opts.canSeeIp, connections };
}

const isInternalSubject = (s: string): boolean =>
  s === "_INBOX" ||
  s.startsWith("_INBOX.") ||
  s === "$SYS" ||
  s.startsWith("$SYS.") ||
  s === "$JS.API" ||
  s.startsWith("$JS.API.");

export function projectSubscriptions(raw: unknown, opts: { prefix?: string; limit: number }) {
  const r = rec(raw);
  const agg = new Map<string, { count: number; qgroups: Set<string> }>();
  const prefix = opts.prefix?.trim() ?? "";
  for (const item of Array.isArray(r.subscriptions_list) ? r.subscriptions_list : []) {
    const s = rec(item);
    const subject = typeof s.subject === "string" ? s.subject : "";
    if (s.account !== "THERMITE" || !subject || isInternalSubject(subject)) continue;
    if (prefix && !subject.startsWith(prefix)) continue;
    let entry = agg.get(subject);
    if (!entry) {
      entry = { count: 0, qgroups: new Set() };
      agg.set(subject, entry);
    }
    entry.count += 1;
    if (typeof s.qgroup === "string" && s.qgroup.trim()) entry.qgroups.add(s.qgroup.trim());
  }
  const all = [...agg.entries()]
    .map(([subject, { count, qgroups }]) => ({ subject, count, queueGroups: [...qgroups].sort() }))
    .sort((a, b) => b.count - a.count || a.subject.localeCompare(b.subject));
  const subscriptions = all.slice(0, opts.limit);
  return {
    total: all.length,
    truncated: all.length > subscriptions.length,
    numCache: nonNegInt(r.num_cache),
    cacheHitRate: nonNeg(r.cache_hit_rate),
    subscriptions,
  };
}

function waitAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

const STREAMS_CACHE_TTL_MS = 2_000;

export function createNatsMonitor(opts: NatsMonitorOptions) {
  const fetchImpl = opts.fetch ?? globalThis.fetch;
  const now = opts.now ?? Date.now;
  const rateTracker = createRateTracker(opts.monoNow);
  const streamsCache = new Map<string, { at: number; value: NatsStreamsOutput }>();
  const ac = new AbortController();
  const onParentAbort = () => ac.abort();
  if (opts.signal.aborted) ac.abort();
  else opts.signal.addEventListener("abort", onParentAbort, { once: true });

  const getServers = (): readonly string[] => {
    const s = opts.bus?.natsAdmin?.servers;
    return s && s.length > 0 ? s : opts.natsUrl ? [opts.natsUrl] : [];
  };
  const recordVarz = (p: ReturnType<typeof projectVarz>): Rates =>
    rateTracker.record({
      serverId: p.server.serverId,
      start: p.start,
      inMsgs: p.server.inMsgs,
      outMsgs: p.server.outMsgs,
      inBytes: p.server.inBytes,
      outBytes: p.server.outBytes,
    });

  async function querySysOrHttp(op: NatsSysOp): Promise<{
    source: "sys" | "http" | "unavailable";
    data: unknown | null;
    degradedReason: string | null;
  }> {
    const admin = opts.bus?.natsAdmin;
    if (!admin) return { source: "unavailable", data: null, degradedReason: IN_MEMORY_REASON };
    let sysErrMsg = "unavailable";
    try {
      return {
        source: "sys",
        data: await admin.sysRequest(op, SYS_PAYLOADS[op], ac.signal),
        degradedReason: null,
      };
    } catch (err) {
      sysErrMsg = errSummary(err);
    }
    try {
      const baseUrl = resolveNatsHttpBaseUrl(
        getServers(),
        opts.natsHttpUrl ?? process.env.THERMITE_NATS_HTTP_URL,
      );
      if (!baseUrl) {
        return {
          source: "unavailable",
          data: null,
          degradedReason: `$SYS unavailable (${sysErrMsg}); no NATS host configured for HTTP fallback.`,
        };
      }
      return {
        source: "http",
        data: await fetchNatsHttpJson(baseUrl, op, fetchImpl, ac.signal),
        degradedReason: `$SYS unavailable (${sysErrMsg}); using HTTP monitoring fallback.`,
      };
    } catch (err) {
      return {
        source: "unavailable",
        data: null,
        degradedReason: `$SYS (${sysErrMsg}) and HTTP monitoring (${errSummary(err)}) unavailable.`,
      };
    }
  }

  async function buildAccounts(connzRaw: unknown | null) {
    const dir = (await opts.getPrincipalDirectory?.().catch(() => [])) ?? [];
    const conns = Array.isArray(rec(connzRaw).connections)
      ? (rec(connzRaw).connections as unknown[]).map(rec)
      : [];
    const byAcct: Record<"THERMITE" | "SYS", NatsPrincipalEntry[]> = { THERMITE: [], SYS: [] };
    for (const p of dir) {
      byAcct[p.account].push({
        account: p.account,
        role: p.role,
        nkeyPrefix: sanitizePrefix(p.nkeyPrefix),
      });
    }
    const connMatches = (c: Record<string, unknown>, p: NatsPrincipalEntry): boolean => {
      if (typeof c.name === "string" && c.name === p.role) return true;
      const authUser = typeof c.authorized_user === "string" ? c.authorized_user : "";
      const stem = p.nkeyPrefix.replace(/…$/, "");
      return Boolean(authUser && stem.length >= 6 && authUser.startsWith(stem));
    };
    return (["THERMITE", "SYS"] as const).map((account) => ({
      account,
      activeConnections: conns.filter((c) => {
        const acct = typeof c.account === "string" ? c.account : "";
        return (
          acct === account ||
          (account === "THERMITE" && (!acct || acct === "$G") && c.name !== "system")
        );
      }).length,
      principals: byAcct[account].map((p) => ({
        role: p.role,
        nkeyPrefix: p.nkeyPrefix,
        connected: conns.some((c) => connMatches(c, p)),
      })),
    }));
  }

  return {
    async getOverview(sampleMs = 0): Promise<NatsOverviewOutput> {
      const collectedAt = new Date(now()).toISOString();
      const admin = opts.bus?.natsAdmin;
      if (!admin) {
        return {
          collectedAt,
          mode: "in_memory",
          source: "in_memory",
          degradedReason: IN_MEMORY_REASON,
          server: null,
          rates: NULL_RATES,
          jetstream: null,
          accounts: await buildAccounts(null),
        };
      }
      const [varzRes, jszRes, connzRes] = await Promise.all([
        querySysOrHttp("VARZ"),
        querySysOrHttp("JSZ"),
        querySysOrHttp("CONNZ"),
      ]);
      if (varzRes.data !== null) {
        let projected = projectVarz(varzRes.data);
        let rates = recordVarz(projected);
        if (sampleMs > 0 && rates.windowSec === null && !ac.signal.aborted) {
          await waitAbortable(Math.max(500, Math.min(2_000, Math.trunc(sampleMs))), ac.signal);
          if (!ac.signal.aborted) {
            const second = await querySysOrHttp("VARZ");
            if (second.data !== null) {
              projected = projectVarz(second.data);
              rates = recordVarz(projected);
            }
          }
        }
        let jetstream = jszRes.data !== null ? projectJsz(jszRes.data) : null;
        if (!jetstream) {
          const acct = await admin.getAccountInfo().catch(() => null);
          if (acct) jetstream = projectAccountStats(acct);
        }
        return {
          collectedAt: new Date(now()).toISOString(),
          mode: "live",
          source: varzRes.source === "http" ? "http" : "sys",
          degradedReason: varzRes.degradedReason,
          server: projected.server,
          rates,
          jetstream,
          accounts: await buildAccounts(connzRes.data),
        };
      }
      let acct: JetStreamAccountInfo;
      try {
        acct = await admin.getAccountInfo();
      } catch (err) {
        throw new ThermiteError(
          "SERVICE_UNAVAILABLE",
          `NATS broker unreachable: ${errSummary(err)}`,
        );
      }
      return {
        collectedAt,
        mode: "live",
        source: "js_only",
        degradedReason: varzRes.degradedReason,
        server: null,
        rates: NULL_RATES,
        jetstream: projectAccountStats(acct),
        accounts: await buildAccounts(null),
      };
    },

    async getStreams(params: {
      stream?: B.JetStreamName;
      includeSubjects: boolean;
      maxSubjects: number;
      overridesByStream: ReadonlyMap<B.JetStreamName, B.StreamOverridePatch>;
    }): Promise<NatsStreamsOutput> {
      const collectedAt = new Date(now()).toISOString();
      const names: readonly B.JetStreamName[] = params.stream
        ? [params.stream]
        : (["EVENTS", "JOBS", "LIVE"] as const);
      const admin = opts.bus?.natsAdmin;
      if (!admin) {
        return {
          collectedAt,
          mode: "in_memory",
          degradedReason: IN_MEMORY_REASON,
          streams: names.map((name) => {
            const ov = params.overridesByStream.get(name) ?? {};
            const cfg = B.mergeStreamOverride(B.normalizeStreamSpec(B.JETSTREAM_STREAMS[name]), ov);
            return {
              name,
              subjects: [...cfg.subjects],
              state: {
                messages: 0,
                bytes: 0,
                firstSeq: 0,
                lastSeq: 0,
                consumerCount: 0,
                numSubjects: 0,
              },
              config: { ...cfg, subjects: [...cfg.subjects] },
              hasOverrides: Object.keys(ov).length > 0,
              consumers: [],
            };
          }),
        };
      }
      const overridesSig = names
        .map((n) => `${n}:${JSON.stringify(params.overridesByStream.get(n) ?? {})}`)
        .join("|");
      const cacheKey = `${params.stream ?? "ALL"}|${params.includeSubjects ? 1 : 0}|${params.maxSubjects}|${overridesSig}`;
      const nowMs = now();
      const cached = streamsCache.get(cacheKey);
      if (cached && nowMs - cached.at < STREAMS_CACHE_TTL_MS) {
        return cached.value;
      }

      const streams = await Promise.all(
        names.map(async (name) => {
          const [info, rawConsumers, subjExtras] = await Promise.all([
            admin.getStreamInfo(name).catch((err) => {
              throw new ThermiteError(
                "SERVICE_UNAVAILABLE",
                `NATS JetStream stream "${name}" unreachable: ${errSummary(err)}`,
              );
            }),
            admin.listStreamConsumers(name).catch(() => []),
            params.includeSubjects
              ? admin.getStreamSubjectsBounded(name, { maxSubjects: params.maxSubjects })
              : Promise.resolve(null),
          ]);
          const consumers = rawConsumers.map(projectConsumer);
          const ov = params.overridesByStream.get(name) ?? {};
          const norm = streamInfoToNormalized(info);
          return {
            name,
            subjects: [...norm.subjects],
            state: {
              messages: nonNegInt(info.state.messages),
              bytes: nonNegInt(info.state.bytes),
              firstSeq: nonNegInt(info.state.first_seq),
              lastSeq: nonNegInt(info.state.last_seq),
              consumerCount: nonNegInt(info.state.consumer_count),
              numSubjects: nonNegInt(info.state.num_subjects),
            },
            config: { ...norm, subjects: [...norm.subjects] },
            hasOverrides: Object.keys(ov).length > 0,
            consumers,
            ...(subjExtras
              ? {
                  topSubjects: Object.entries(subjExtras.subjects).map(([subject, messages]) => ({
                    subject,
                    messages,
                  })),
                  subjectsTruncated: subjExtras.truncated,
                  totalSubjects: subjExtras.total,
                }
              : {}),
          };
        }),
      );
      const out: NatsStreamsOutput = { collectedAt, mode: "live", degradedReason: null, streams };
      streamsCache.set(cacheKey, { at: now(), value: out });
      return out;
    },

    async getConnections(params: {
      limit: number;
      sort: "in_msgs" | "out_msgs" | "pending" | "uptime";
      canSeeIp: boolean;
    }): Promise<NatsConnectionsOutput> {
      const collectedAt = new Date(now()).toISOString();
      const empty = (
        mode: "live" | "in_memory",
        source: "unavailable" | "in_memory",
        degradedReason: string | null,
      ): NatsConnectionsOutput => ({
        collectedAt,
        mode,
        source,
        degradedReason,
        total: 0,
        truncated: false,
        ipRedacted: !params.canSeeIp,
        connections: [],
      });
      if (!opts.bus?.natsAdmin) return empty("in_memory", "in_memory", IN_MEMORY_REASON);
      const res = await querySysOrHttp("CONNZ");
      if (res.data === null) return empty("live", "unavailable", res.degradedReason);
      return {
        collectedAt,
        mode: "live",
        source: res.source,
        degradedReason: res.degradedReason,
        ...projectConnections(res.data, params),
      };
    },

    async getSubscriptions(params: {
      prefix?: string;
      limit: number;
    }): Promise<NatsSubscriptionsOutput> {
      const collectedAt = new Date(now()).toISOString();
      const empty = (
        mode: "live" | "in_memory",
        source: "unavailable" | "in_memory",
        degradedReason: string | null,
      ): NatsSubscriptionsOutput => ({
        collectedAt,
        mode,
        source,
        degradedReason,
        total: 0,
        truncated: false,
        numCache: 0,
        cacheHitRate: 0,
        subscriptions: [],
      });
      if (!opts.bus?.natsAdmin) return empty("in_memory", "in_memory", IN_MEMORY_REASON);
      const res = await querySysOrHttp("SUBSZ");
      if (res.data === null) return empty("live", "unavailable", res.degradedReason);
      return {
        collectedAt,
        mode: "live",
        source: res.source,
        degradedReason: res.degradedReason,
        ...projectSubscriptions(res.data, params),
      };
    },

    async getLiveStreamMeta(stream: B.JetStreamName): Promise<{
      mode: "live" | "in_memory";
      live: B.NormalizedStreamConfig | null;
      currentBytes?: number;
      serverMaxPayloadBytes: number | null;
    }> {
      const admin = opts.bus?.natsAdmin;
      if (!admin) return { mode: "in_memory", live: null, serverMaxPayloadBytes: null };
      const [info, varzRes] = await Promise.all([
        admin.getStreamInfo(stream).catch(() => null),
        querySysOrHttp("VARZ").catch(() => ({ data: null })),
      ]);
      return {
        mode: "live",
        live: info ? streamInfoToNormalized(info) : null,
        ...(info ? { currentBytes: nonNegInt(info.state.bytes) } : {}),
        serverMaxPayloadBytes:
          varzRes.data !== null ? projectVarz(varzRes.data).server.maxPayloadBytes : null,
      };
    },

    invalidateStreamsCache() {
      streamsCache.clear();
    },

    dispose() {
      streamsCache.clear();
      rateTracker.clear();
      opts.signal.removeEventListener("abort", onParentAbort);
      ac.abort();
    },
  };
}
