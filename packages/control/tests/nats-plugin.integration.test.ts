import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { createUser } from "@nats-io/nkeys";
import * as B from "@thermite/core/bus";
import { createThermiteClient } from "@thermite/core/client";
import { RUNNER_CONSUMER_MAX_DELIVER } from "../src/bus/control-bus.ts";
import { bootControlRuntime, createNatsControlBus, NATS_PLUGIN_ACTIONS } from "../src/index.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

const LIVE_NATS_ENABLED = process.env.THERMITE_NATS_INTEGRATION === "1";
const SKIP_REASON =
  "Requires live NATS 2.15.1 (set THERMITE_NATS_INTEGRATION=1; exercised in CI integration-services job)";

function requireEnv(name: string): string {
  const val = process.env[name]?.trim();
  if (!val) {
    throw new Error(`Missing required env var ${name} while THERMITE_NATS_INTEGRATION=1`);
  }
  return val;
}

describe("Real NATS 2.15.1 bundled nats plugin integration", () => {
  test("$SYS account (VARZ/JSZ/CONNZ/SUBSZ), stream overrides, restart preservation, reset baselines, boot reconcile, and >500 bounded subjects", async (t) => {
    if (!LIVE_NATS_ENABLED) {
      t.skip(SKIP_REASON);
      return;
    }

    const sysUrl = requireEnv("THERMITE_CI_NATS_SYS_URL");
    const controlSeed = requireEnv("THERMITE_CI_NATS_CONTROL_SEED");
    const systemSeed = requireEnv("THERMITE_CI_NATS_SYSTEM_SEED");
    const prevHttpUrl = process.env.THERMITE_NATS_HTTP_URL;
    delete process.env.THERMITE_NATS_HTTP_URL;

    const dataDir = await mkdtemp(join(tmpdir(), "thermite-nats-int-sys-"));
    const sql = await createTestPgSql();
    const bus = await createNatsControlBus({
      servers: sysUrl,
      controlSeed,
      systemSeed,
      timeoutMs: 5_000,
    });

    let rt: Awaited<ReturnType<typeof bootControlRuntime>> | null = null;
    try {
      assert.ok(bus.natsAdmin, "createNatsControlBus must populate natsAdmin");
      rt = await bootControlRuntime({
        dataDir,
        sql,
        bus,
        natsUrl: sysUrl,
        port: 0,
        noAuthLoopback: true,
        connectRetries: 1,
        retryDelayMs: 10,
        enablePlugins: [],
      });
      await bus.ensureRunnerConsumer("ci-m1");

      const client = createThermiteClient({ baseUrl: rt.url });

      // 1. $SYS VARZ + JSZ + CONNZ + live paired sampleMs rate calculation
      const overview = await client.callAction(NATS_PLUGIN_ACTIONS.overview, { sampleMs: 600 });
      assert.equal(overview.mode, "live");
      assert.equal(overview.source, "sys");
      assert.equal(overview.degradedReason, null);
      assert.ok(overview.server, "server VARZ metrics should be populated over $SYS");
      assert.match(overview.server.version, /^2\.15\./);
      assert.ok(overview.server.maxPayloadBytes > 0);
      assert.ok(overview.jetstream?.enabled);
      assert.ok(overview.jetstream.streams >= 3);
      assert.ok(
        overview.rates.windowSec !== null && overview.rates.windowSec >= 0.5,
        `Expected valid paired rate window, got ${JSON.stringify(overview.rates)}`,
      );
      const thermiteAcct = overview.accounts.find((a) => a.account === "THERMITE");
      const sysAcct = overview.accounts.find((a) => a.account === "SYS");
      assert.ok(thermiteAcct && thermiteAcct.activeConnections >= 1);
      assert.ok(sysAcct && sysAcct.activeConnections >= 1);
      assert.ok(
        thermiteAcct.principals.some(
          (p) =>
            p.role === "control" &&
            p.connected &&
            p.nkeyPrefix.endsWith("…") &&
            p.nkeyPrefix.length <= 9,
        ),
      );
      assert.ok(
        sysAcct.principals.some(
          (p) =>
            p.role === "system" &&
            p.connected &&
            p.nkeyPrefix.endsWith("…") &&
            p.nkeyPrefix.length <= 9,
        ),
      );

      // 2. $SYS CONNZ with explicit connection names ("control", "system")
      const conns = await client.callAction(NATS_PLUGIN_ACTIONS.connections, {
        limit: 50,
        sort: "in_msgs",
      });
      assert.equal(conns.mode, "live");
      assert.equal(conns.source, "sys");
      assert.equal(conns.ipRedacted, false);
      assert.ok(conns.connections.some((c) => c.name === "control" && c.account === "THERMITE"));
      assert.ok(conns.connections.some((c) => c.name === "system" && c.account === "SYS"));

      // 3. $SYS SUBSZ using updated systemPrincipal() SUBSZ ACL, filtered strictly to THERMITE
      const subs = await client.callAction(NATS_PLUGIN_ACTIONS.subscriptions, { limit: 200 });
      assert.equal(subs.mode, "live");
      assert.equal(subs.source, "sys");
      assert.ok(
        subs.subscriptions.some((s) => s.subject === B.CORE_NATS_SUBJECTS.heartbeat),
        "Expected THERMITE heartbeat subscription to appear in SUBSZ",
      );
      for (const s of subs.subscriptions) {
        assert.ok(
          !s.subject.startsWith("_INBOX.") &&
            !s.subject.startsWith("$SYS.") &&
            !s.subject.startsWith("$JS.API."),
          `Internal subject leaked into nats.subscriptions: ${s.subject}`,
        );
      }

      // 4. Streams + consumer delivery metadata (without eager subjects when includeSubjects=false)
      const jobsStreams = await client.callAction(NATS_PLUGIN_ACTIONS.streams, { stream: "JOBS" });
      assert.equal(jobsStreams.streams.length, 1);
      const jobsStream = jobsStreams.streams[0];
      assert.ok(jobsStream);
      assert.equal(jobsStream.topSubjects, undefined);
      const runnerConsumer = jobsStream.consumers.find((c) => c.name === "runner-ci-m1");
      assert.ok(runnerConsumer, "Expected runner-ci-m1 consumer on JOBS");
      assert.equal(runnerConsumer.maxDeliver, RUNNER_CONSUMER_MAX_DELIVER);
      assert.ok(runnerConsumer.ackWaitMs !== null && runnerConsumer.ackWaitMs > 0);

      // 5. LIVE override dryRun -> apply -> provisionStreams() non-clobber -> reset-to-defaults
      const dryLive = await client.callAction(NATS_PLUGIN_ACTIONS.updateStreamConfig, {
        stream: "LIVE",
        patch: { maxAgeSec: 7_200, maxBytes: 512 * 1024 * 1024, compression: "s2" },
        dryRun: true,
        reason: "ci-live-preview",
      });
      assert.equal(dryLive.dryRun, true);
      assert.equal(dryLive.applied, false);
      assert.equal(dryLive.diff.length, 3);

      const appliedLive = await client.callAction(NATS_PLUGIN_ACTIONS.updateStreamConfig, {
        stream: "LIVE",
        patch: { maxAgeSec: 7_200, maxBytes: 512 * 1024 * 1024, compression: "s2" },
        reason: "ci-live-scale",
      });
      assert.equal(appliedLive.applied, true);
      assert.ok(appliedLive.auditId);

      const liveAfterApply = await bus.natsAdmin.getStreamInfo("LIVE");
      assert.equal(liveAfterApply.config.max_age, 7_200 * 1_000_000_000);
      assert.equal(liveAfterApply.config.max_bytes, 512 * 1024 * 1024);
      assert.equal(liveAfterApply.config.compression, "s2");

      // Re-running Core Step 6 provisionStreams() must preserve live overrides
      await bus.provisionStreams();
      const liveAfterProvision = await bus.natsAdmin.getStreamInfo("LIVE");
      assert.equal(liveAfterProvision.config.max_age, 7_200 * 1_000_000_000);
      assert.equal(liveAfterProvision.config.max_bytes, 512 * 1024 * 1024);
      assert.equal(liveAfterProvision.config.compression, "s2");

      const resetLive = await client.callAction(NATS_PLUGIN_ACTIONS.resetStreamConfig, {
        stream: "LIVE",
        reason: "ci-live-reset",
      });
      assert.equal(resetLive.applied, true);
      const liveAfterReset = await bus.natsAdmin.getStreamInfo("LIVE");
      assert.equal(liveAfterReset.config.max_age, 3_600 * 1_000_000_000);
      assert.equal(liveAfterReset.config.max_bytes, 256 * 1024 * 1024);
      assert.equal(liveAfterReset.config.compression, "none");

      const liveCfg = await client.callAction(NATS_PLUGIN_ACTIONS.getStreamConfig, {
        stream: "LIVE",
      });
      assert.equal(liveCfg.hasOverrides, false);
      assert.ok(liveCfg.recentAudit.length >= 2);
      assert.equal(liveCfg.recentAudit[0]?.action, "reset");

      // 6. EVENTS optional-field override + explicit reset baseline proof (max_msg_size: -1)
      await client.callAction(NATS_PLUGIN_ACTIONS.updateStreamConfig, {
        stream: "EVENTS",
        patch: { maxMsgSizeBytes: 262_144, duplicateWindowSec: 300 },
        reason: "ci-events-override",
      });
      const eventsAfterApply = await bus.natsAdmin.getStreamInfo("EVENTS");
      assert.equal(eventsAfterApply.config.max_msg_size, 262_144);
      assert.equal(eventsAfterApply.config.duplicate_window, 300 * 1_000_000_000);

      await client.callAction(NATS_PLUGIN_ACTIONS.resetStreamConfig, {
        stream: "EVENTS",
        reason: "ci-events-reset",
      });
      const eventsAfterReset = await bus.natsAdmin.getStreamInfo("EVENTS");
      assert.equal(eventsAfterReset.config.max_msg_size, -1);
      assert.ok(
        eventsAfterReset.config.duplicate_window === 0 ||
          eventsAfterReset.config.duplicate_window === 120 * 1_000_000_000,
        `Expected EVENTS duplicate_window reset to 0 or 120s default, got ${String(eventsAfterReset.config.duplicate_window)}`,
      );

      // 7. Boot reconciliation restores persisted overrides if NATS volume/config drifted
      await client.callAction(NATS_PLUGIN_ACTIONS.updateStreamConfig, {
        stream: "JOBS",
        patch: { maxBytes: 32 * 1024 * 1024 },
        reason: "ci-reconcile",
      });
      await bus.natsAdmin.updateStreamConfig(
        "JOBS",
        B.normalizeStreamSpec(B.JETSTREAM_STREAMS.JOBS),
      );
      const jobsDrifted = await bus.natsAdmin.getStreamInfo("JOBS");
      assert.equal(jobsDrifted.config.max_bytes, -1);

      await rt.close();
      rt = await bootControlRuntime({
        dataDir,
        sql,
        bus,
        natsUrl: sysUrl,
        port: 0,
        noAuthLoopback: true,
        connectRetries: 1,
        retryDelayMs: 10,
        enablePlugins: [],
      });
      const jobsReconciled = await bus.natsAdmin.getStreamInfo("JOBS");
      assert.equal(jobsReconciled.config.max_bytes, 32 * 1024 * 1024);

      const client2 = createThermiteClient({ baseUrl: rt.url });
      await client2.callAction(NATS_PLUGIN_ACTIONS.resetStreamConfig, {
        stream: "JOBS",
        reason: "ci-reconcile-cleanup",
      });

      // 8. Bounded subject paging under > 500 distinct subjects on LIVE
      const totalPublished = 600;
      const batchSize = 50;
      for (let start = 0; start < totalPublished; start += batchSize) {
        const batch: Promise<void>[] = [];
        for (let i = start; i < Math.min(totalPublished, start + batchSize); i += 1) {
          batch.push(bus.publishLive(`t.run.ci-s${i}.live.out`, { i }));
        }
        await Promise.all(batch);
      }
      const totalErrSubjects = 40;
      await Promise.all(
        Array.from({ length: totalErrSubjects }, (_, i) =>
          bus.publishLive(`t.run.ci-s${i}.live.err`, { i }),
        ),
      );

      const boundedRes = await client2.callAction(NATS_PLUGIN_ACTIONS.streams, {
        stream: "LIVE",
        includeSubjects: true,
        maxSubjects: 50,
      });
      const liveWithSubj = boundedRes.streams[0];
      assert.ok(liveWithSubj);
      assert.ok(
        liveWithSubj.state.numSubjects >= totalPublished + totalErrSubjects,
        `Expected >= ${totalPublished + totalErrSubjects} subjects, got ${liveWithSubj.state.numSubjects}`,
      );
      assert.equal(liveWithSubj.topSubjects?.length, 50);
      assert.equal(liveWithSubj.subjectsTruncated, true);
      assert.ok((liveWithSubj.totalSubjects ?? 0) >= totalPublished + totalErrSubjects);

      // NATS subject wildcards match whole dot-separated tokens (not substring prefixes like ci-s1*).
      const filtered = await bus.natsAdmin.getStreamSubjectsBounded("LIVE", {
        maxSubjects: 25,
        filter: "t.run.*.live.err",
      });
      assert.equal(Object.keys(filtered.subjects).length, 25);
      assert.equal(filtered.truncated, true);
      assert.ok(filtered.total >= totalErrSubjects);
      for (const subj of Object.keys(filtered.subjects)) {
        assert.match(subj, /^t\.run\.ci-s\d+\.live\.err$/);
      }
    } finally {
      if (rt) await rt.close();
      await bus.close();
      await sql.end();
      await rm(dataDir, { recursive: true, force: true });
      if (prevHttpUrl === undefined) delete process.env.THERMITE_NATS_HTTP_URL;
      else process.env.THERMITE_NATS_HTTP_URL = prevHttpUrl;
    }
  });

  test("HTTP :8222 fallback when real NATS 2.15.1 runs without SYS account", async (t) => {
    if (!LIVE_NATS_ENABLED) {
      t.skip(SKIP_REASON);
      return;
    }

    const noSysUrl = requireEnv("THERMITE_CI_NATS_NO_SYS_URL");
    const noSysHttpUrl = requireEnv("THERMITE_CI_NATS_NO_SYS_HTTP_URL");
    const prevHttpUrl = process.env.THERMITE_NATS_HTTP_URL;
    process.env.THERMITE_NATS_HTTP_URL = noSysHttpUrl;

    const dataDir = await mkdtemp(join(tmpdir(), "thermite-nats-int-http-"));
    const sql = await createTestPgSql();
    const bus = await createNatsControlBus({
      servers: noSysUrl,
      controlSeed: createUser().getSeed(),
      systemSeed: createUser().getSeed(),
      timeoutMs: 3_000,
    });

    let rt: Awaited<ReturnType<typeof bootControlRuntime>> | null = null;
    try {
      rt = await bootControlRuntime({
        dataDir,
        sql,
        bus,
        natsUrl: noSysUrl,
        port: 0,
        noAuthLoopback: true,
        connectRetries: 1,
        retryDelayMs: 10,
        enablePlugins: [],
      });

      const client = createThermiteClient({ baseUrl: rt.url });
      const overview = await client.callAction(NATS_PLUGIN_ACTIONS.overview, {});
      assert.equal(overview.mode, "live");
      assert.equal(overview.source, "http");
      assert.ok(
        overview.degradedReason,
        "Expected degradedReason explaining $SYS -> HTTP fallback",
      );
      assert.ok(overview.server, "Expected server metrics via HTTP /varz");
      assert.match(overview.server.version, /^2\.15\./);
      assert.ok(overview.jetstream?.enabled);

      const conns = await client.callAction(NATS_PLUGIN_ACTIONS.connections, { limit: 50 });
      assert.equal(conns.mode, "live");
      assert.equal(conns.source, "http");
      assert.ok(conns.connections.some((c) => c.name === "control"));

      const subs = await client.callAction(NATS_PLUGIN_ACTIONS.subscriptions, { limit: 100 });
      assert.equal(subs.mode, "live");
      assert.equal(subs.source, "http");

      const streams = await client.callAction(NATS_PLUGIN_ACTIONS.streams, {});
      assert.equal(streams.mode, "live");
      assert.deepEqual(
        streams.streams.map((s) => s.name),
        ["EVENTS", "JOBS", "LIVE"],
      );
    } finally {
      if (rt) await rt.close();
      await bus.close();
      await sql.end();
      await rm(dataDir, { recursive: true, force: true });
      if (prevHttpUrl === undefined) delete process.env.THERMITE_NATS_HTTP_URL;
      else process.env.THERMITE_NATS_HTTP_URL = prevHttpUrl;
    }
  });
});
