import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { ConsumerInfo, StreamConfig, StreamInfo } from "@nats-io/jetstream";
import * as B from "@thermite/core/bus";
import { createThermiteClient } from "@thermite/core/client";
import { isThermiteError, ThermiteError } from "@thermite/core/errors";
import { createGrantFromProfile, type PolicyGrant } from "@thermite/core/policy";
import {
  bootControlRuntime,
  type ControlBus,
  fetchStreamSubjectsBounded,
  isNatsStreamNotFound,
  migrateControlDb,
  NATS_PLUGIN_ACTIONS,
  type NatsAdminBus,
  provisionJetStreamStreams,
  streamSpecToNatsConfig,
  streamSpecToNatsUpdateConfig,
  unwrapSysReply,
} from "../src/index.ts";
import {
  createRateTracker,
  fetchNatsHttpJson,
  projectConnections,
  projectSubscriptions,
  resolveNatsHttpBaseUrl,
} from "../src/plugins/nats/monitor.ts";
import { createTestBus } from "./helpers/bus-test.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

const enc = new TextEncoder();

function makeAuth(
  profile: "owner" | "autonomous_delegate" | "operator" | "viewer",
  extra?: Partial<PolicyGrant>,
  opts?: { callerKind?: "run_worker" | "run_advisor"; viaWebPairing?: boolean },
) {
  const base = createGrantFromProfile({
    id: `grant-${profile}-${Math.random().toString(36).slice(2, 6)}`,
    label: `test-${profile}`,
    profile,
    grantedBy: "test",
  });
  const grant: PolicyGrant = { ...base, ...extra };
  return {
    principalId: `${profile}:test`,
    grant,
    nowMs: Date.now(),
    ...(opts?.callerKind ? { callerKind: opts.callerKind } : {}),
    ...(opts?.viaWebPairing ? { viaWebPairing: true } : {}),
  };
}

function makeStreamInfo(
  spec: B.JetStreamStreamSpec,
  overrides?: Partial<StreamConfig>,
  bytes = 4096,
): StreamInfo {
  const base = streamSpecToNatsConfig(spec);
  return {
    config: {
      discard_new_per_subject: spec.discardNewPerSubject ?? false,
      compression: spec.compression ?? "none",
      max_bytes: spec.maxBytes ?? -1,
      max_msgs_per_subject: spec.maxMsgsPerSubject ?? -1,
      max_msg_size: spec.maxMsgSizeBytes ?? -1,
      duplicate_window: spec.duplicateWindowNs ?? 120_000_000_000,
      max_consumers: -1,
      max_msgs: -1,
      sealed: false,
      first_seq: 1,
      allow_msg_counter: false,
      persist_mode: "default",
      allow_rollup_hdrs: false,
      num_replicas: 1,
      deny_delete: false,
      deny_purge: false,
      ...base,
      ...overrides,
    } as StreamConfig,
    created: "2026-12-05T00:00:00Z",
    state: {
      messages: 42,
      bytes,
      first_seq: 1,
      first_ts: "2026-12-05T00:00:00Z",
      last_seq: 42,
      last_ts: "2026-12-05T01:00:00Z",
      num_deleted: 0,
      deleted: [],
      lost: { msgs: null, bytes: 0 },
      consumer_count: 1,
      num_subjects: 3,
    },
    total: 0,
    offset: 0,
    limit: 0,
  };
}

function createFakeNatsAdmin(opts?: {
  sysFail?: Error;
  failAccountInfo?: boolean;
  failUpdate?: boolean;
  servers?: readonly string[];
}) {
  const streams = new Map<B.JetStreamName, StreamInfo>([
    ["EVENTS", makeStreamInfo(B.JETSTREAM_STREAMS.EVENTS)],
    ["JOBS", makeStreamInfo(B.JETSTREAM_STREAMS.JOBS)],
    ["LIVE", makeStreamInfo(B.JETSTREAM_STREAMS.LIVE, undefined, 1024 * 1024)],
  ]);
  const updateCalls: Array<{ name: B.JetStreamName; effective: B.NormalizedStreamConfig }> = [];
  let subjectsCalls = 0;
  let sysCalls = 0;
  let varzMsgs = 100;

  const consumers: Record<B.JetStreamName, ConsumerInfo[]> = {
    EVENTS: [],
    JOBS: [
      {
        stream_name: "JOBS",
        name: "runner-m1",
        created: "2026-12-05T00:00:00Z",
        config: {
          durable_name: "runner-m1",
          filter_subject: "t.machine.m1.job.dispatch",
          ack_policy: "explicit",
          deliver_policy: "all",
          replay_policy: "instant",
          ack_wait: 30_000_000_000,
          max_deliver: 10,
          max_ack_pending: 1000,
        },
        delivered: { consumer_seq: 5, stream_seq: 5 },
        ack_floor: { consumer_seq: 4, stream_seq: 4 },
        num_ack_pending: 1,
        num_redelivered: 2,
        num_waiting: 0,
        num_pending: 3,
        push_bound: false,
        pause_remaining: 0,
      } as ConsumerInfo,
    ],
    LIVE: [],
  };

  const admin: NatsAdminBus = {
    servers: opts?.servers ?? ["nats://127.0.0.1:4222"],
    async getAccountInfo() {
      if (opts?.failAccountInfo) throw new Error("js unreachable");
      return {
        memory: 1024,
        storage: 65536,
        reserved_memory: 0,
        reserved_storage: 0,
        streams: 3,
        consumers: 1,
        limits: {
          max_memory: 268435456,
          max_storage: 1073741824,
          max_streams: -1,
          max_consumers: -1,
          max_ack_pending: -1,
          memory_max_stream_bytes: -1,
          storage_max_stream_bytes: -1,
          max_bytes_required: false,
        },
        api: { total: 55, errors: 1 },
      };
    },
    async getStreamInfo(name) {
      const s = streams.get(name);
      if (!s) throw Object.assign(new Error("stream not found"), { err_code: 10059 });
      return s;
    },
    async getStreamSubjectsBounded(_name, reqOpts) {
      subjectsCalls += 1;
      const cap = Math.min(reqOpts.maxSubjects, 2);
      const all: Array<[string, number]> = [
        ["t.run.r1.ev.started", 30],
        ["t.run.r2.ev.metric", 12],
        ["t.run.r3.ev.stop", 5],
      ];
      return {
        subjects: Object.fromEntries(all.slice(0, cap)),
        total: all.length,
        truncated: all.length > cap,
      };
    },
    async listStreamConsumers(name) {
      return consumers[name] ?? [];
    },
    async updateStreamConfig(name, effective) {
      if (opts?.failUpdate) throw new Error("NATS stream update rejected");
      updateCalls.push({ name, effective });
      const prev = streams.get(name);
      if (!prev) throw new Error(`missing stream ${name}`);
      const upd = streamSpecToNatsUpdateConfig(effective);
      const next: StreamInfo = {
        ...prev,
        config: {
          ...prev.config,
          ...upd,
          duplicate_window:
            effective.duplicateWindowSec === 0
              ? 120_000_000_000
              : effective.duplicateWindowSec * 1_000_000_000,
        } as StreamConfig,
      };
      streams.set(name, next);
      return next;
    },
    async sysRequest(op) {
      sysCalls += 1;
      if (opts?.sysFail) throw opts.sysFail;
      if (op === "VARZ") {
        varzMsgs += 20;
        return {
          server_id: "NATS_SRV_01",
          version: "2.15.1",
          start: "2026-12-05T00:00:00Z",
          now: "2026-12-05T01:00:00Z",
          max_payload: 1_048_576,
          cpu: 3.5,
          mem: 33_554_432,
          connections: 3,
          subscriptions: 14,
          slow_consumers: 0,
          in_msgs: varzMsgs,
          out_msgs: varzMsgs * 2,
          in_bytes: varzMsgs * 100,
          out_bytes: varzMsgs * 200,
          connect_urls: ["nats://secret-internal-host:4222"],
          config_load_time: "2026-12-05T00:00:00Z",
        };
      }
      if (op === "JSZ") {
        return {
          disabled: false,
          memory: 4096,
          storage: 131072,
          streams: 3,
          consumers: 1,
          config: {
            max_memory: 268435456,
            max_storage: 1073741824,
            store_dir: "/secret/jetstream/dir",
          },
          api: { total: 80, errors: 0 },
        };
      }
      if (op === "CONNZ") {
        return {
          now: "2026-12-05T01:00:00Z",
          total: 2,
          connections: [
            {
              cid: 1,
              name: "control",
              account: "THERMITE",
              authorized_user: "UCONTROLSECRETKEYFULLPUBLICKEY1234567890",
              ip: "198.51.100.10",
              port: 51234,
              start: "2026-12-05T00:30:00Z",
              pending_bytes: 0,
              in_msgs: 500,
              out_msgs: 400,
              in_bytes: 50000,
              out_bytes: 40000,
              subscriptions: 6,
              tls_version: "1.3",
            },
            {
              cid: 2,
              name: "runner:m1",
              account: "THERMITE",
              authorized_user: "URUNNERSECRETKEYFULLPUBLICKEY1234567890",
              ip: "198.51.100.20",
              port: 52345,
              start: "2026-12-05T00:45:00Z",
              pending_bytes: 128,
              in_msgs: 120,
              out_msgs: 300,
              in_bytes: 12000,
              out_bytes: 30000,
              subscriptions: 4,
            },
          ],
        };
      }
      return {
        num_cache: 12,
        cache_hit_rate: 0.92,
        subscriptions_list: [
          { account: "THERMITE", subject: "t.machine.*.hb" },
          { account: "THERMITE", subject: "t.run.r1.live.stdout", qgroup: "q1" },
          { account: "THERMITE", subject: "t.run.r1.live.stdout", qgroup: "q2" },
          { account: "THERMITE", subject: "_INBOX.secret.reply" },
          { account: "THERMITE", subject: "$JS.API.STREAM.INFO.LIVE" },
          { account: "THERMITE", subject: "$SYS.REQ.SERVER.PING.VARZ" },
          { account: "SYS", subject: "$SYS.ACCOUNT.INFO" },
          { account: "$G", subject: "global.leak" },
        ],
      };
    },
  };

  return {
    admin,
    streams,
    updateCalls,
    getSubjectsCalls: () => subjectsCalls,
    getSysCalls: () => sysCalls,
    resetStreamToDefault(name: B.JetStreamName) {
      streams.set(name, makeStreamInfo(B.JETSTREAM_STREAMS[name]));
    },
  };
}

describe("M1 control-bus.ts: info()-first provisionStreams, reset baselines, bounded subjects, $SYS unwrap", () => {
  test("provisionJetStreamStreams calls info() first, adds only on 10059, merges only missing subjects without clobbering limits", async () => {
    const added: string[] = [];
    const updated: Array<{ name: string; cfg: Record<string, unknown> }> = [];
    const liveLive = makeStreamInfo(B.JETSTREAM_STREAMS.LIVE, {
      max_age: 7200 * 1e9,
      max_bytes: 512 * 1024 * 1024,
      subjects: ["t.run.*.live.*", "t.machine.*.job.*.live"], // missing 2 subjects
    });
    const liveJobs = makeStreamInfo(B.JETSTREAM_STREAMS.JOBS, { max_bytes: 64 * 1024 * 1024 });

    await provisionJetStreamStreams({
      async info(name) {
        if (name === "EVENTS") throw { api_error: { err_code: 10059 } };
        if (name === "JOBS") return liveJobs;
        return liveLive;
      },
      async add(cfg) {
        added.push(cfg.name);
      },
      async update(name, cfg) {
        updated.push({ name, cfg: cfg as Record<string, unknown> });
      },
    });

    assert.deepEqual(added, ["EVENTS"]);
    assert.equal(updated.length, 1);
    assert.equal(updated[0]?.name, "LIVE");
    assert.deepEqual(Object.keys(updated[0]?.cfg ?? {}), ["subjects"]);
    assert.deepEqual(updated[0]?.cfg.subjects, [
      "t.run.*.live.*",
      "t.machine.*.job.*.live",
      "t.need.*.live",
      "t.live.*.*",
    ]);

    // Non-10059 errors must NOT be swallowed
    assert.equal(isNatsStreamNotFound({ api_error: { err_code: 10059 } }), true);
    assert.equal(isNatsStreamNotFound({ api_error: { err_code: 10052 } }), false);
    await assert.rejects(
      () =>
        provisionJetStreamStreams({
          async info() {
            throw new Error("connection refused");
          },
          async add() {},
          async update() {},
        }),
      /connection refused/,
    );
  });

  test("streamSpecToNatsUpdateConfig emits explicit NATS reset baselines", () => {
    const eventsDefaults = B.normalizeStreamSpec(B.JETSTREAM_STREAMS.EVENTS);
    assert.deepEqual(streamSpecToNatsUpdateConfig(eventsDefaults), {
      subjects: [...B.JETSTREAM_STREAMS.EVENTS.subjects],
      discard: "new",
      discard_new_per_subject: false,
      compression: "s2",
      max_age: 0,
      max_bytes: -1,
      max_msgs_per_subject: -1,
      max_msg_size: -1,
      duplicate_window: 0,
    });
    const liveDefaults = B.normalizeStreamSpec(B.JETSTREAM_STREAMS.LIVE);
    assert.equal(streamSpecToNatsUpdateConfig(liveDefaults).compression, "none");
    assert.equal(streamSpecToNatsUpdateConfig(liveDefaults).max_msg_size, -1);
    assert.equal(streamSpecToNatsUpdateConfig(liveDefaults).duplicate_window, 0);
  });

  test("fetchStreamSubjectsBounded caps at <= 4 pages and <= 1,000 raw entries", async () => {
    let pages = 0;
    const res = await fetchStreamSubjectsBounded(
      async (subject, payload) => {
        assert.equal(subject, "$JS.API.STREAM.INFO.LIVE");
        const req = JSON.parse(new TextDecoder().decode(payload)) as { offset?: number };
        const off = req.offset ?? 0;
        pages += 1;
        const subjects: Record<string, number> = {};
        for (let i = 0; i < 300; i += 1) {
          subjects[`t.run.r${off + i}.live.stdout`] = off + i + 1;
        }
        return enc.encode(JSON.stringify({ total: 1500, limit: 300, state: { subjects } }));
      },
      "LIVE",
      { maxSubjects: 5 },
    );
    assert.equal(pages, 4);
    assert.equal(res.total, 1500);
    assert.equal(res.truncated, true);
    assert.equal(Object.keys(res.subjects).length, 5);
    assert.equal(Object.keys(res.subjects)[0], "t.run.r999.live.stdout");
  });

  test("unwrapSysReply unwraps { server, data } and rejects { error } or bad JSON", () => {
    assert.deepEqual(
      unwrapSysReply(
        enc.encode(JSON.stringify({ server: { id: "S1" }, data: { version: "2.15.1" } })),
        "VARZ",
      ),
      { version: "2.15.1" },
    );
    assert.throws(
      () =>
        unwrapSysReply(enc.encode(JSON.stringify({ error: { description: "denied" } })), "VARZ"),
      (e) => isThermiteError(e) && e.code === "SERVICE_UNAVAILABLE",
    );
    assert.throws(
      () => unwrapSysReply(enc.encode("not-json"), "JSZ"),
      (e) => isThermiteError(e) && e.code === "SERVICE_UNAVAILABLE",
    );
  });
});

describe("M2 monitor.ts: rate tracker, SSRF/redirect/cap HTTP fallback, allowlist & subsz filters", () => {
  test("rate tracker handles warming, <0.5s rapid calls, valid delta, >300s stale, server restart, counter reset", () => {
    let mono = 10_000;
    const tracker = createRateTracker(() => mono);
    const s = (inMsgs: number, overrides?: Partial<{ serverId: string; start: string }>) => ({
      serverId: overrides?.serverId ?? "S1",
      start: overrides?.start ?? "2026-12-05T00:00:00Z",
      inMsgs,
      outMsgs: inMsgs * 2,
      inBytes: inMsgs * 10,
      outBytes: inMsgs * 20,
    });

    // Sample #1 -> warming (all null)
    assert.equal(tracker.record(s(100)).windowSec, null);
    // Rapid call (< 0.5s) -> returns previous (null) without clobbering baseline
    mono += 200;
    assert.equal(tracker.record(s(150)).windowSec, null);
    // Valid sample 2.0s after baseline (10_000 -> 12_000) -> delta computed from 100, not 150!
    mono = 12_000;
    const r1 = tracker.record(s(200));
    assert.equal(r1.windowSec, 2);
    assert.equal(r1.inMsgsPerSec, 50);
    assert.equal(r1.outMsgsPerSec, 100);
    // Rapid call after valid sample preserves lastRates
    mono += 100;
    assert.equal(tracker.record(s(205)).inMsgsPerSec, 50);
    // Stale (> 300s) resets baseline
    mono += 305_000;
    assert.equal(tracker.record(s(500)).windowSec, null);
    // Server restart resets baseline
    mono += 2_000;
    assert.equal(tracker.record(s(600)).inMsgsPerSec, 50);
    mono += 2_000;
    assert.equal(tracker.record(s(650, { start: "2026-12-05T02:00:00Z" })).windowSec, null);
    // Counter decrease resets baseline
    mono += 2_000;
    assert.equal(tracker.record(s(700, { start: "2026-12-05T02:00:00Z" })).inMsgsPerSec, 25);
    mono += 2_000;
    assert.equal(tracker.record(s(10, { start: "2026-12-05T02:00:00Z" })).windowSec, null);
    tracker.clear();
    assert.equal(tracker.record(s(20, { start: "2026-12-05T02:00:00Z" })).windowSec, null);
  });

  test("SSRF host pinning, redirect:error, and 2 MiB streaming cap on HTTP fallback", async () => {
    assert.equal(resolveNatsHttpBaseUrl(["nats://nats-box:4222"]), "http://nats-box:8222");
    assert.equal(resolveNatsHttpBaseUrl(["nats://[::1]:4222"]), "http://[::1]:8222");
    assert.equal(
      resolveNatsHttpBaseUrl(["nats://nats-box:4222"], "http://127.0.0.1:18222/ignored"),
      "http://127.0.0.1:18222",
    );
    assert.throws(
      () => resolveNatsHttpBaseUrl(["nats://nats-box:4222"], "http://203.0.113.99:8222"),
      (e) => isThermiteError(e) && e.code === "FORBIDDEN",
    );
    assert.throws(
      () => resolveNatsHttpBaseUrl(["nats://nats-box:4222"], "http://user:pass@127.0.0.1:8222"),
      (e) => isThermiteError(e) && e.code === "FORBIDDEN",
    );
    assert.throws(
      () => resolveNatsHttpBaseUrl(["nats://nats-box:4222"], "file:///etc/passwd"),
      (e) => isThermiteError(e) && e.code === "FORBIDDEN",
    );

    const srv = createServer((req, res) => {
      if (req.url === "/varz") {
        res.writeHead(302, { location: "http://203.0.113.99/" }).end();
        return;
      }
      if (req.url === "/jsz") {
        res.writeHead(200, { "content-type": "application/json" });
        const chunk = Buffer.alloc(512 * 1024, "a");
        for (let i = 0; i < 5; i += 1) res.write(chunk);
        res.end();
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const baseUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    try {
      const ac = new AbortController();
      await assert.rejects(() => fetchNatsHttpJson(baseUrl, "VARZ", fetch, ac.signal));
      await assert.rejects(
        () => fetchNatsHttpJson(baseUrl, "JSZ", fetch, ac.signal),
        (e) => isThermiteError(e) && e.code === "SERVICE_UNAVAILABLE" && /2 MiB/.test(e.message),
      );
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  test("projectConnections redacts IP/port and projectSubscriptions strictly filters THERMITE non-internal subjects", () => {
    const connRaw = {
      now: "2026-12-05T01:00:00Z",
      connections: [
        {
          cid: 7,
          name: "control",
          account: "THERMITE",
          ip: "203.0.113.5",
          port: 4444,
          start: "2026-12-05T00:50:00Z",
          in_msgs: 9,
          out_msgs: 5,
          pending_bytes: 0,
          subscriptions: 2,
        },
      ],
    };
    const redacted = projectConnections(connRaw, { limit: 10, sort: "in_msgs", canSeeIp: false });
    assert.equal(redacted.ipRedacted, true);
    assert.equal(redacted.connections[0]?.ip, null);
    assert.equal(redacted.connections[0]?.port, null);
    const full = projectConnections(connRaw, { limit: 10, sort: "in_msgs", canSeeIp: true });
    assert.equal(full.ipRedacted, false);
    assert.equal(full.connections[0]?.ip, "203.0.113.5");
    assert.equal(full.connections[0]?.port, 4444);

    const subs = projectSubscriptions(
      {
        num_cache: 5,
        cache_hit_rate: 0.8,
        subscriptions_list: [
          { account: "THERMITE", subject: "t.machine.*.hb" },
          { account: "THERMITE", subject: "t.run.r1.ev.a", qgroup: "g1" },
          { account: "THERMITE", subject: "_INBOX.abc" },
          { account: "THERMITE", subject: "$SYS.REQ.SERVER.X.VARZ" },
          { account: "THERMITE", subject: "$JS.API.INFO" },
          { account: "SYS", subject: "t.machine.*.hb" },
          { account: "$G", subject: "t.machine.*.hb" },
        ],
      },
      { prefix: "t.", limit: 50 },
    );
    assert.deepEqual(
      subs.subscriptions.map((s) => s.subject),
      ["t.machine.*.hb", "t.run.r1.ev.a"],
    );
  });
});

describe("M2 End-to-End bundled nats plugin: parity, PolicyGrant, persistence, HTTP fallback & zero-cost disable", () => {
  test("action parity (REST, MCP, catalog, ThermiteClient), PolicyGrant/viaWebPairing/redaction, and allowlist projection", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "thermite-nats-parity-"));
    const sql = await createTestPgSql();
    const fake = createFakeNatsAdmin();
    const bus: ControlBus = { ...createTestBus(), natsAdmin: fake.admin };
    const rt = await bootControlRuntime({
      dataDir,
      sql,
      bus,
      port: 0,
      noAuthLoopback: true,
      connectRetries: 1,
      retryDelayMs: 10,
      enablePlugins: [],
    });

    try {
      const owner = makeAuth("owner");
      const delegate = makeAuth("autonomous_delegate");
      const viewer = makeAuth("viewer");
      const operator = makeAuth("operator");
      const readOnly = makeAuth("viewer", { capabilities: ["runs:read", "nats:read"] });
      const configGrant = makeAuth("operator", {
        capabilities: ["runs:read", "nats:read", "nats:configure"],
      });
      const scopedGrant = makeAuth("owner", { scope: { runIds: ["run_1"] } });
      const worker = makeAuth("owner", {}, { callerKind: "run_worker" });
      const advisor = makeAuth("owner", {}, { callerKind: "run_advisor" });
      const webPairing = makeAuth("owner", {}, { viaWebPairing: true });

      // 1. Dynamic UI asset served cleanly with ETag/304 & versioned immutable caching
      const uiRes = await fetch(`${rt.url}/v1/plugins/nats/ui.js`);
      assert.equal(uiRes.status, 200);
      assert.equal(uiRes.headers.get("content-type"), "text/javascript; charset=utf-8");
      assert.equal(uiRes.headers.get("cache-control"), "no-cache");
      assert.equal(uiRes.headers.get("x-content-type-options"), "nosniff");
      const uiEtag = uiRes.headers.get("etag") ?? "";
      assert.match(uiEtag, /^"[a-f0-9]{12}"$/);
      const ui304 = await fetch(`${rt.url}/v1/plugins/nats/ui.js`, {
        headers: { "if-none-match": uiEtag },
      });
      assert.equal(ui304.status, 304);
      const uiHash = uiEtag.slice(1, -1);
      const uiImmutable = await fetch(`${rt.url}/v1/plugins/nats/ui.js?v=${uiHash}`);
      assert.equal(uiImmutable.status, 200);
      assert.equal(uiImmutable.headers.get("cache-control"), "public, max-age=31536000, immutable");

      // 2. /v1/catalog.json exposes all 7 actions with truthful policyCoverage
      const cat = (await (await fetch(`${rt.url}/v1/catalog.json`)).json()) as {
        actions: Array<{ name: string; policyCoverage: Record<string, boolean> }>;
      };
      const natsActions = cat.actions.filter((a) => a.name.startsWith("nats."));
      assert.equal(natsActions.length, 7);
      for (const act of natsActions) {
        assert.deepEqual(act.policyCoverage, {
          viewer: false,
          operator: false,
          autonomous_delegate: true,
          owner: true,
          run_worker: false,
          run_advisor: false,
        });
      }

      // 3. MCP tools/list & tools/call parity + exact annotations
      const mcpList = (await (
        await fetch(`${rt.url}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        })
      ).json()) as {
        result: { tools: Array<{ name: string; annotations: Record<string, boolean> }> };
      };
      const byMcp = new Map(mcpList.result.tools.map((t) => [t.name, t]));
      assert.deepEqual(byMcp.get("nats_overview")?.annotations, {
        readOnlyHint: true,
        idempotentHint: true,
      });
      assert.deepEqual(byMcp.get("nats_update_stream_config")?.annotations, {
        destructiveHint: true,
        idempotentHint: true,
      });
      assert.deepEqual(byMcp.get("nats_reset_stream_config")?.annotations, {
        destructiveHint: true,
        idempotentHint: true,
      });

      const mcpCall = (await (
        await fetch(`${rt.url}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "nats_overview", arguments: {} },
          }),
        })
      ).json()) as { result: { content: Array<{ type: string; text: string }> } };
      const mcpOverview = JSON.parse(mcpCall.result.content[0]?.text ?? "{}") as { source: string };
      assert.equal(mcpOverview.source, "sys");

      // 4. ThermiteClient.callAction + callPlugin parity & allowlist projection
      const client = createThermiteClient({ baseUrl: rt.url });
      const ovAction = await client.callAction(NATS_PLUGIN_ACTIONS.overview, {});
      const ovPlugin = await client.callPlugin<{
        source: string;
        server: { serverId: string };
        accounts: Array<{ principals: Array<{ nkeyPrefix: string }> }>;
      }>("GET", "/v1/plugins/nats/overview");
      assert.equal(ovAction.source, "sys");
      assert.equal(ovPlugin.server.serverId, "NATS_SRV_01");
      const ovJson = JSON.stringify(ovAction);
      assert.equal(ovJson.includes("store_dir"), false);
      assert.equal(ovJson.includes("secret-internal-host"), false);
      assert.equal(ovJson.includes("UCONTROLSECRETKEY"), false);
      for (const acct of ovAction.accounts) {
        for (const p of acct.principals) assert.match(p.nkeyPrefix, /^.{8}…$/);
      }

      // 5. nats.streams: skips subjects_filter by default, bounds when includeSubjects=true, includes consumer delivery config
      const streamsNoSubj = await client.callAction(NATS_PLUGIN_ACTIONS.streams, {});
      assert.equal(fake.getSubjectsCalls(), 0);
      const jobs = streamsNoSubj.streams.find((s) => s.name === "JOBS");
      assert.equal(jobs?.consumers[0]?.ackWaitMs, 30_000);
      assert.equal(jobs?.consumers[0]?.maxDeliver, 10);
      assert.equal(jobs?.consumers[0]?.maxAckPending, 1000);
      const streamsWithSubj = await client.callAction(NATS_PLUGIN_ACTIONS.streams, {
        stream: "EVENTS",
        includeSubjects: true,
        maxSubjects: 2,
      });
      assert.equal(fake.getSubjectsCalls(), 1);
      assert.equal(streamsWithSubj.streams[0]?.subjectsTruncated, true);
      assert.equal(streamsWithSubj.streams[0]?.totalSubjects, 3);

      // 6. PolicyGrant, internal principals, scoped grants, viaWebPairing & IP redaction
      await assert.rejects(
        () => rt.server.door.execute("nats.overview", {}, viewer),
        (e) => isThermiteError(e) && e.code === "FORBIDDEN",
      );
      await assert.rejects(
        () => rt.server.door.execute("nats.overview", {}, operator),
        (e) => isThermiteError(e) && e.code === "FORBIDDEN",
      );
      await assert.rejects(
        () => rt.server.door.execute("nats.overview", {}, scopedGrant),
        (e) => isThermiteError(e) && e.code === "FORBIDDEN",
      );
      await assert.rejects(
        () => rt.server.door.execute("nats.overview", {}, worker),
        (e) => isThermiteError(e) && e.code === "FORBIDDEN",
      );
      await assert.rejects(
        () => rt.server.door.execute("nats.overview", {}, advisor),
        (e) => isThermiteError(e) && e.code === "FORBIDDEN",
      );

      assert.equal(
        ((await rt.server.door.execute("nats.overview", {}, delegate)) as { source: string })
          .source,
        "sys",
      );
      const connsReadOnly = (await rt.server.door.execute("nats.connections", {}, readOnly)) as {
        ipRedacted: boolean;
        connections: Array<{ ip: string | null; port: number | null }>;
      };
      assert.equal(connsReadOnly.ipRedacted, true);
      assert.equal(connsReadOnly.connections[0]?.ip, null);
      const connsFull = (await rt.server.door.execute("nats.connections", {}, configGrant)) as {
        ipRedacted: boolean;
        connections: Array<{ ip: string | null }>;
      };
      assert.equal(connsFull.ipRedacted, false);
      assert.equal(connsFull.connections[0]?.ip, "198.51.100.10");

      await assert.rejects(
        () =>
          rt.server.door.execute(
            "nats.update_stream_config",
            { stream: "LIVE", patch: { maxAgeSec: 7200 }, dryRun: true },
            readOnly,
          ),
        (e) => isThermiteError(e) && e.code === "FORBIDDEN",
      );
      await assert.rejects(
        () =>
          rt.server.door.execute(
            "nats.update_stream_config",
            { stream: "LIVE", patch: { maxAgeSec: 7200 }, dryRun: true },
            webPairing,
          ),
        (e) => isThermiteError(e) && e.code === "FORBIDDEN",
      );
      await assert.rejects(
        () =>
          rt.server.door.execute(
            "nats.reset_stream_config",
            { stream: "LIVE", dryRun: true },
            webPairing,
          ),
        (e) => isThermiteError(e) && e.code === "FORBIDDEN",
      );

      // 7. Subscriptions strictly THERMITE, excluding _INBOX / $SYS / $JS.API
      const subs = (await rt.server.door.execute("nats.subscriptions", {}, owner)) as {
        subscriptions: Array<{ subject: string; count: number; queueGroups: string[] }>;
      };
      assert.deepEqual(
        subs.subscriptions.map((s) => s.subject),
        ["t.run.r1.live.stdout", "t.machine.*.hb"],
      );
      assert.deepEqual(subs.subscriptions[0]?.queueGroups, ["q1", "q2"]);
    } finally {
      await rt.close();
      await bus.close();
      await sql.end();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  test("restart reconciliation, NATS-first atomicity, reset baselines, audit rows, disable/uninstall/re-enable & zero-cost proof", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "thermite-nats-lifecycle-"));
    const sql = await createTestPgSql();
    const fake = createFakeNatsAdmin();
    const auth = makeAuth("owner");

    // 1. Boot #1: dryRun, apply LIVE override, verify override_audit + thermite_audit
    const bus1: ControlBus = { ...createTestBus(), natsAdmin: fake.admin };
    const rt1 = await bootControlRuntime({
      dataDir,
      sql,
      bus: bus1,
      port: 0,
      noAuthLoopback: true,
      connectRetries: 1,
      retryDelayMs: 10,
      enablePlugins: [],
    });
    try {
      const dry = (await rt1.server.door.execute(
        "nats.update_stream_config",
        { stream: "LIVE", patch: { maxAgeSec: 7200, maxBytes: 512 * 1024 * 1024 }, dryRun: true },
        auth,
      )) as { dryRun: boolean; applied: boolean; diff: unknown[]; auditId: string | null };
      assert.equal(dry.dryRun, true);
      assert.equal(dry.applied, false);
      assert.equal(dry.auditId, null);
      assert.equal(dry.diff.length, 2);
      assert.equal(fake.updateCalls.length, 0);

      // Guardrail violation rejects 400
      await assert.rejects(
        () =>
          rt1.server.door.execute(
            "nats.update_stream_config",
            { stream: "LIVE", patch: { discard: "new" } },
            auth,
          ),
        (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR",
      );

      const applied = (await rt1.server.door.execute(
        "nats.update_stream_config",
        {
          stream: "LIVE",
          patch: { maxAgeSec: 7200, maxBytes: 512 * 1024 * 1024 },
          reason: "Multi-day campaign live retention",
        },
        auth,
      )) as { applied: boolean; auditId: string | null };
      assert.equal(applied.applied, true);
      assert.ok(applied.auditId);

      // Verify both plugin_nats.override_audit AND thermite_audit recorded
      const cfg = (await rt1.server.door.execute(
        "nats.get_stream_config",
        { stream: "LIVE" },
        auth,
      )) as {
        hasOverrides: boolean;
        effective: { maxAgeSec: number; maxBytes: number };
        recentAudit: Array<{ action: string; reason: string | null }>;
      };
      assert.equal(cfg.hasOverrides, true);
      assert.equal(cfg.effective.maxAgeSec, 7200);
      assert.equal(cfg.effective.maxBytes, 512 * 1024 * 1024);
      assert.equal(cfg.recentAudit[0]?.action, "update");
      assert.equal(cfg.recentAudit[0]?.reason, "Multi-day campaign live retention");

      const doorAudit = await sql<{ action: string }>`
        SELECT action FROM thermite_audit WHERE action = 'nats.update_stream_config'
      `;
      assert.ok(doorAudit.length >= 1);
    } finally {
      await rt1.close();
      await bus1.close();
    }

    // 2. Boot #2: simulate wiped NATS volume -> boot reconciliation restores LIVE override!
    fake.resetStreamToDefault("LIVE");
    fake.updateCalls.length = 0;
    const bus2: ControlBus = { ...createTestBus(), natsAdmin: fake.admin };
    const rt2 = await bootControlRuntime({
      dataDir,
      sql,
      bus: bus2,
      port: 0,
      noAuthLoopback: true,
      connectRetries: 1,
      retryDelayMs: 10,
      enablePlugins: [],
    });
    try {
      assert.equal(fake.updateCalls.length, 1);
      assert.equal(fake.updateCalls[0]?.name, "LIVE");
      assert.equal(fake.updateCalls[0]?.effective.maxAgeSec, 7200);
      assert.equal(fake.streams.get("LIVE")?.config.max_age, 7200 * 1e9);

      // Reset to defaults clears PG + NATS and records reset audit
      const reset = (await rt2.server.door.execute(
        "nats.reset_stream_config",
        { stream: "LIVE", reason: "Back to standard" },
        auth,
      )) as {
        applied: boolean;
        effective: { maxAgeSec: number; maxBytes: number };
        warnings: string[];
      };
      assert.equal(reset.applied, true);
      assert.equal(reset.effective.maxAgeSec, 3600);
      assert.equal(reset.effective.maxBytes, 256 * 1024 * 1024);
      assert.ok(reset.warnings.some((w) => /purge/i.test(w)));
      assert.equal(fake.streams.get("LIVE")?.config.max_age, 3600 * 1e9);

      const afterReset = (await rt2.server.door.execute(
        "nats.get_stream_config",
        { stream: "LIVE" },
        auth,
      )) as {
        hasOverrides: boolean;
        recentAudit: Array<{ action: string }>;
      };
      assert.equal(afterReset.hasOverrides, false);
      assert.equal(afterReset.recentAudit[0]?.action, "reset");

      // Disable nats live -> unloads actions & routes, omits uiEntry
      await rt2.server.door.execute("plugins.set_enabled", { name: "nats", enabled: false }, auth);
      assert.equal(rt2.pluginHost.getPlugin("nats"), null);
      assert.equal(rt2.server.door.getAction("nats.overview"), undefined);
      assert.equal((await fetch(`${rt2.url}/v1/plugins/nats/ui.js`)).status, 404);
      const listDisabled = await rt2.server.door.execute("plugins.list", {}, auth);
      assert.equal(listDisabled.plugins.find((p) => p.name === "nats")?.uiEntry, undefined);
    } finally {
      await rt2.close();
      await bus2.close();
    }

    // 3. Boot #3: disabled state survives restart (never re-enabled!), re-enable & uninstall/re-install work live
    const bus3: ControlBus = { ...createTestBus(), natsAdmin: fake.admin };
    const rt3 = await bootControlRuntime({
      dataDir,
      sql,
      bus: bus3,
      port: 0,
      noAuthLoopback: true,
      connectRetries: 1,
      retryDelayMs: 10,
      enablePlugins: [],
    });
    try {
      assert.equal(rt3.pluginHost.getPlugin("nats"), null);
      assert.equal((await fetch(`${rt3.url}/v1/plugins/nats/ui.js`)).status, 404);

      await rt3.server.door.execute("plugins.set_enabled", { name: "nats", enabled: true }, auth);
      assert.ok(rt3.pluginHost.getPlugin("nats"));
      assert.equal((await fetch(`${rt3.url}/v1/plugins/nats/ui.js`)).status, 200);

      // Uninstall -> appears in available[], re-install works live
      await rt3.server.door.execute("plugins.uninstall", { pluginName: "nats" }, auth);
      const listUninst = await rt3.server.door.execute("plugins.list", {}, auth);
      assert.equal(
        listUninst.plugins.some((p) => p.name === "nats"),
        false,
      );
      assert.equal(
        (listUninst.available ?? []).some((p) => p.name === "nats"),
        true,
      );
      const reinst = await rt3.server.door.execute("plugins.install", { source: "nats" }, auth);
      assert.equal(reinst.name, "nats");
      assert.ok(rt3.pluginHost.getPlugin("nats"));
    } finally {
      await rt3.close();
      await bus3.close();
      await sql.end();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  test("fresh boot with nats disabled proves 0 plugin_nats schemas/tables/routes, and NATS-first failure keeps PG clean", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "thermite-nats-zerocost-"));
    const sql = await createTestPgSql();
    await migrateControlDb(sql);
    await sql`
      INSERT INTO thermite_plugins (name, version, description, source, settings, enabled)
      VALUES ('nats', '1.0.0', 'disabled', 'bundled:nats', '{}'::jsonb, FALSE)
    `;
    const bus = createTestBus();
    const rt = await bootControlRuntime({
      dataDir,
      sql,
      bus,
      port: 0,
      noAuthLoopback: true,
      connectRetries: 1,
      retryDelayMs: 10,
      enablePlugins: [],
    });
    try {
      assert.equal(rt.pluginHost.getPlugin("nats"), null);
      assert.equal(rt.server.door.getAction("nats.overview"), undefined);
      const schemas = await sql<{ nspname: string }>`
        SELECT nspname FROM pg_namespace WHERE nspname = 'plugin_nats'
      `;
      assert.equal(schemas.length, 0, "disabled bundled nats plugin must create 0 PG schemas");
    } finally {
      await rt.close();
      await bus.close();
      await sql.end();
      await rm(dataDir, { recursive: true, force: true });
    }

    // NATS-first atomicity: rejected updateStreamConfig leaves PG clean
    const dataDir2 = await mkdtemp(join(tmpdir(), "thermite-nats-atomic-"));
    const sql2 = await createTestPgSql();
    const failFake = createFakeNatsAdmin({ failUpdate: true });
    const bus2: ControlBus = { ...createTestBus(), natsAdmin: failFake.admin };
    const rt2 = await bootControlRuntime({
      dataDir: dataDir2,
      sql: sql2,
      bus: bus2,
      port: 0,
      noAuthLoopback: true,
      connectRetries: 1,
      retryDelayMs: 10,
      enablePlugins: [],
    });
    try {
      const auth = makeAuth("owner");
      await assert.rejects(() =>
        rt2.server.door.execute(
          "nats.update_stream_config",
          { stream: "LIVE", patch: { maxAgeSec: 7200 } },
          auth,
        ),
      );
      const ovRows = await sql2`SELECT * FROM plugin_nats.stream_overrides`;
      const audRows = await sql2`SELECT * FROM plugin_nats.override_audit`;
      assert.equal(ovRows.length, 0);
      assert.equal(audRows.length, 0);
    } finally {
      await rt2.close();
      await bus2.close();
      await sql2.end();
      await rm(dataDir2, { recursive: true, force: true });
    }
  });

  test("in_memory mode never dials :8222 and rejects live mutations with 503; $SYS 503 falls back to HTTP :8222 and js_only", async () => {
    const auth = makeAuth("owner");
    let fetchCalls = 0;
    const countingFetch = (async () => {
      fetchCalls += 1;
      throw new Error("should not dial :8222 in in_memory mode");
    }) as typeof fetch;

    const dirMem = await mkdtemp(join(tmpdir(), "thermite-nats-mem-"));
    const sqlMem = await createTestPgSql();
    const rtMem = await bootControlRuntime({
      dataDir: dirMem,
      sql: sqlMem,
      bus: createTestBus(),
      port: 0,
      noAuthLoopback: true,
      connectRetries: 1,
      retryDelayMs: 10,
      enablePlugins: [],
      fetch: countingFetch,
    });
    try {
      const ov = (await rtMem.server.door.execute("nats.overview", {}, auth)) as {
        mode: string;
        source: string;
      };
      assert.equal(ov.mode, "in_memory");
      assert.equal(ov.source, "in_memory");
      assert.equal(fetchCalls, 0);
      const dry = (await rtMem.server.door.execute(
        "nats.update_stream_config",
        { stream: "LIVE", patch: { maxAgeSec: 7200 }, dryRun: true },
        auth,
      )) as { dryRun: boolean; diff: unknown[] };
      assert.equal(dry.dryRun, true);
      assert.equal(dry.diff.length, 1);

      await assert.rejects(
        () =>
          rtMem.server.door.execute(
            "nats.update_stream_config",
            { stream: "LIVE", patch: { maxAgeSec: 7200 } },
            auth,
          ),
        (e) => isThermiteError(e) && e.code === "SERVICE_UNAVAILABLE" && e.status === 503,
      );
      const restMut = await fetch(`${rtMem.url}/v1/plugins/nats/streams/LIVE/reset`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      assert.equal(restMut.status, 503);
      const mcpMut = (await (
        await fetch(`${rtMem.url}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 9,
            method: "tools/call",
            params: { name: "nats_reset_stream_config", arguments: { stream: "LIVE" } },
          }),
        })
      ).json()) as { error?: { code: number } };
      assert.equal(mcpMut.error?.code, -32053);
    } finally {
      await rtMem.close();
      await sqlMem.end();
      await rm(dirMem, { recursive: true, force: true });
    }

    // $SYS 503 -> HTTP monitoring fallback + js_only degraded fallback
    const httpSrv = createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url?.startsWith("/varz")) {
        res.end(
          JSON.stringify({
            server_id: "HTTP_SRV",
            version: "2.15.1",
            start: "2026-12-05T00:00:00Z",
            now: "2026-12-05T00:10:00Z",
            max_payload: 1_048_576,
            cpu: 1,
            mem: 1000,
            connections: 1,
            subscriptions: 2,
            slow_consumers: 0,
            in_msgs: 5,
            out_msgs: 5,
            in_bytes: 50,
            out_bytes: 50,
          }),
        );
        return;
      }
      if (req.url?.startsWith("/jsz")) {
        res.end(
          JSON.stringify({
            disabled: false,
            memory: 128,
            storage: 2048,
            streams: 3,
            consumers: 1,
            config: { max_memory: -1, max_storage: -1 },
            api: { total: 4, errors: 0 },
          }),
        );
        return;
      }
      res.end(JSON.stringify({ connections: [], subscriptions_list: [] }));
    });
    await new Promise<void>((r) => httpSrv.listen(0, "127.0.0.1", r));
    const httpPort = (httpSrv.address() as AddressInfo).port;
    const prevEnv = process.env.THERMITE_NATS_HTTP_URL;
    process.env.THERMITE_NATS_HTTP_URL = `http://127.0.0.1:${httpPort}`;

    const dirHttp = await mkdtemp(join(tmpdir(), "thermite-nats-http-"));
    const sqlHttp = await createTestPgSql();
    const fake503 = createFakeNatsAdmin({
      sysFail: new ThermiteError("SERVICE_UNAVAILABLE", "503 No Responders"),
    });
    const rtHttp = await bootControlRuntime({
      dataDir: dirHttp,
      sql: sqlHttp,
      bus: { ...createTestBus(), natsAdmin: fake503.admin },
      port: 0,
      noAuthLoopback: true,
      connectRetries: 1,
      retryDelayMs: 10,
      enablePlugins: [],
    });
    try {
      const ovHttp = (await rtHttp.server.door.execute("nats.overview", {}, auth)) as {
        source: string;
        server: { serverId: string } | null;
        degradedReason: string | null;
      };
      assert.equal(ovHttp.source, "http");
      assert.equal(ovHttp.server?.serverId, "HTTP_SRV");
      assert.match(ovHttp.degradedReason ?? "", /HTTP monitoring fallback/);

      // Close HTTP server -> degrades cleanly to js_only via $JS.API getAccountInfo()!
      await new Promise<void>((r) => httpSrv.close(() => r()));
      const ovJs = (await rtHttp.server.door.execute("nats.overview", {}, auth)) as {
        source: string;
        server: unknown;
        jetstream: { streams: number } | null;
      };
      assert.equal(ovJs.source, "js_only");
      assert.equal(ovJs.server, null);
      assert.equal(ovJs.jetstream?.streams, 3);
    } finally {
      if (prevEnv === undefined) delete process.env.THERMITE_NATS_HTTP_URL;
      else process.env.THERMITE_NATS_HTTP_URL = prevEnv;
      await rtHttp.close();
      await sqlHttp.end();
      await rm(dirHttp, { recursive: true, force: true });
    }
  });
});
