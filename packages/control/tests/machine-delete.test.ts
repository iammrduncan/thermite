import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { createUser } from "@nats-io/nkeys";
import { createThermiteClient } from "@thermite/core/client";
import { isThermiteError } from "@thermite/core/errors";
import { createInitialState, type PersistedDomainEvent, replay } from "@thermite/core/machine";
import { createGrantFromProfile } from "@thermite/core/policy";
import { bootControlRuntime, createControlServer } from "../src/index.ts";
import { createTestBus } from "./helpers/bus-test.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

async function bootstrapOwner(baseUrl: string) {
  const res = await fetch(`${baseUrl}/v1/auth/bootstrap`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "owner", password: "very-secure-password" }),
  });
  assert.equal(res.status, 201);
  const cookie = (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  const client = createThermiteClient({ baseUrl, headers: { cookie } });
  return { cookie, client };
}

async function enrollRunner(
  client: ReturnType<typeof createThermiteClient>,
  name: string,
  wallPlugin: "wall-container" | "wall-host" = "wall-container",
) {
  const { token, tokenId } = await client.call("machines.token_create", {
    label: name,
    ttlSeconds: 300,
  });
  const enrolled = await client.call("machines.enroll", {
    token,
    publicKey: createUser().getPublicKey(),
    name,
    wallPlugin,
    wallVersion: "1.0.0",
    devices: [{ id: "cpu-0", kind: "cpu", name: "CPU 0", capabilities: ["cpu"] }],
  });
  return { ...enrolled, tokenId };
}

describe("machines.delete & Decision 3a route alignment", () => {
  test("enforces auth/scope/404/409 guards, deletes retired machine + projections + transports, and preserves historical events/jobs/logs/metrics/audit/tokens", async () => {
    const sql = await createTestPgSql();
    const ctl = await createControlServer({ sql, port: 0, noAuthLoopback: false });
    try {
      const { cookie, client } = await bootstrapOwner(ctl.url);
      const viewerTok = await client.call("tokens.create", {
        label: "del-viewer",
        principalKind: "operator_token",
        profile: "viewer",
      });
      const scopedTok = await client.call("tokens.create", {
        label: "del-scoped",
        principalKind: "operator_token",
        capabilities: ["compute:manage", "compute:read", "runs:read"],
        scope: { runIds: ["run_other"] },
      });

      // 1. Unauthenticated -> 401; viewer / internal worker & advisor / scoped token -> 403
      assert.equal(
        (await fetch(`${ctl.url}/v1/machines/m_missing`, { method: "DELETE" })).status,
        401,
      );
      assert.equal(
        (
          await fetch(`${ctl.url}/v1/machines/m_missing`, {
            method: "DELETE",
            headers: { authorization: `Bearer ${viewerTok.token}` },
          })
        ).status,
        403,
      );
      for (const internalRole of ["run_worker", "run_advisor"] as const) {
        assert.equal(
          (
            await fetch(`${ctl.url}/v1/machines/m_missing`, {
              method: "DELETE",
              headers: { cookie, "x-thermite-internal-role": internalRole },
            })
          ).status,
          403,
          `${internalRole} must be structurally denied on DELETE /v1/machines/:machineId`,
        );
      }
      assert.equal(
        (
          await fetch(`${ctl.url}/v1/machines/m_missing`, {
            method: "DELETE",
            headers: { authorization: `Bearer ${scopedTok.token}` },
          })
        ).status,
        403,
      );

      // 2. Missing machine -> 404 NOT_FOUND
      await assert.rejects(
        () => client.call("machines.delete", { machineId: "m_missing" }),
        (err: unknown) => isThermiteError(err) && err.code === "NOT_FOUND",
      );

      // 3. Enroll machine + run a job + write logs & metrics referencing machineId
      const { machineId, tokenId } = await enrollRunner(client, "gpu-box-1", "wall-container");
      await ctl.record.dispatch({
        type: "machine.wall_checked",
        machineId,
        passed: true,
        proofDigest: createHash("sha256").update("proof-del").digest("hex"),
      });
      (ctl.machineTransports as Map<string, string>).set(machineId, "nats_tcp");
      assert.equal(ctl.machineTransports.get(machineId), "nats_tcp");

      // Non-retired statuses (online, draining, offline) MUST reject with 409 + actionable message
      for (const stateLabel of ["online", "draining", "offline"] as const) {
        if (stateLabel === "draining") {
          await client.call("machines.drain", { machineId });
        } else if (stateLabel === "offline") {
          await ctl.record.dispatch({
            type: "machine.status_changed",
            machineId,
            status: "offline",
          });
        }
        const conflictRes = await fetch(`${ctl.url}/v1/machines/${machineId}`, {
          method: "DELETE",
          headers: { cookie },
        });
        assert.equal(conflictRes.status, 409, `${stateLabel} machine must reject delete with 409`);
        const body = (await conflictRes.json()) as { error: { code: string; message: string } };
        assert.equal(body.error.code, "CONFLICT");
        assert.equal(body.error.message, `Retire machine "${machineId}" before deleting it.`);
      }

      // Restore online and create a run + attempt + job on machineId
      await ctl.record.dispatch({
        type: "machine.status_changed",
        machineId,
        status: "online",
      });
      const runId = "run_hist_1";
      const attemptId = "att_hist_1";
      const jobId = "job_hist_1";
      await ctl.record.dispatch({
        type: "run.created",
        runId,
        campaignId: "cmp_hist_1",
        mode: "goal",
        config: {
          mode: "goal",
          live: false,
          gitPolicy: { onChampion: "pr", branch: "thermite/champion", base: "main" },
        },
      });
      await ctl.record.dispatch({
        type: "attempt.submitted",
        runId,
        attemptId,
        laneId: "lane-1",
        commitRef: "deadbeef",
        summary: "baseline",
      });
      await ctl.record.dispatch({
        type: "job.dispatched",
        jobId,
        runId,
        attemptId,
        laneId: "lane-1",
        machineId,
        deviceIds: ["cpu-0"],
        kind: "measure",
        deadlineAt: Date.now() + 60_000,
      });
      // Heartbeat reports both the tracked job AND an untracked job
      await ctl.record.dispatch({
        type: "machine.heartbeat",
        machineId,
        devices: [{ id: "cpu-0", drained: false }],
        activeJobs: [jobId, "untracked_job_9"],
      });

      // Seed historical log stream, log chunk, and metric sample tied to machineId
      const nowMs = Date.now();
      await sql`
        INSERT INTO thermite_log_streams (
          id, source, run_id, campaign_id, attempt_id, job_id, machine_id, lane_id, outcome,
          line_count, total_bytes, kept_bytes, dropped_bytes, truncated, started_at_ms, ended_at_ms, retained_until_ms
        ) VALUES (
          'stream_hist_1', 'job', ${runId}, 'cmp_hist_1', ${attemptId}, ${jobId}, ${machineId}, 'lane-1', 'ok',
          1, 12, 12, 0, FALSE, ${nowMs}, ${nowMs}, ${nowMs + 86_400_000}
        )
      `;
      await sql`
        INSERT INTO thermite_log_chunks (
          stream_id, source, stream, level, run_id, campaign_id, attempt_id, job_id, machine_id, lane_id,
          seq_start, seq_end, line_count, byte_count, start_ms, end_ms, body
        ) VALUES (
          'stream_hist_1', 'job', 'stdout', 'info', ${runId}, 'cmp_hist_1', ${attemptId}, ${jobId}, ${machineId}, 'lane-1',
          1, 1, 1, 12, ${nowMs}, ${nowMs}, 'hello world\n'
        )
      `;
      await sql`
        INSERT INTO thermite_metric_samples (
          bucket_ms, metric, scope_key, run_id, campaign_id, machine_id, sample_count, val_sum, val_min, val_max
        ) VALUES (
          ${nowMs}, 'gpu.util', ${`machine:${machineId}`}, ${runId}, 'cmp_hist_1', ${machineId}, 1, 88, 88, 88
        )
      `;

      // 4. Decision 3a: POST /v1/machines/:machineId/retire retires the machine
      const retireHttp = await fetch(`${ctl.url}/v1/machines/${machineId}/retire`, {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ reason: "decommissioning" }),
      });
      assert.equal(retireHttp.status, 200);
      assert.deepEqual(await retireHttp.json(), { machineId, status: "retired" });

      // Still has active tracked job (cancelling) -> 409 CONFLICT; reportedActiveJobs cleared on retire
      assert.equal(ctl.record.getState().machines[machineId]?.reportedActiveJobs, undefined);
      await assert.rejects(
        () => client.call("machines.delete", { machineId }),
        (err: unknown) =>
          isThermiteError(err) && err.code === "CONFLICT" && /active jobs/i.test(err.message),
      );

      // Once tracked job finishes, untracked reportedActiveJobs (untracked_job_9) must NOT deadlock delete
      await ctl.record.dispatch({
        type: "job.finished",
        jobId,
        runId,
        machineId,
        outcome: "cancelled",
        error: "machine_retired",
      });
      const delM1 = await client.call("machines.delete", {
        machineId,
        reason: "retired after untracked heartbeat job",
      });
      assert.equal(delM1.machineId, machineId);
      assert.equal(delM1.deleted, true);

      // Concurrent delete on a retired machine must let strictly one caller win 200 and reject the loser with 404
      const mRace = await enrollRunner(client, "gpu-box-race", "wall-container");
      await client.call("machines.retire", { machineId: mRace.machineId });
      const raceResults = await Promise.allSettled([
        client.call("machines.delete", { machineId: mRace.machineId, reason: "race-a" }),
        client.call("machines.delete", { machineId: mRace.machineId, reason: "race-b" }),
      ]);
      const raceWon = raceResults.filter((r) => r.status === "fulfilled");
      const raceLost = raceResults.filter((r) => r.status === "rejected");
      assert.equal(raceWon.length, 1, "exactly one concurrent delete must succeed");
      assert.equal(raceLost.length, 1, "the concurrent loser must fail");
      assert.ok(
        raceLost[0]?.status === "rejected" &&
          isThermiteError(raceLost[0].reason) &&
          raceLost[0].reason.code === "NOT_FOUND",
      );

      // Enroll a second machine to test full historical log/metric/replay preservation on deletion:
      const m2 = await enrollRunner(client, "gpu-box-2", "wall-container");
      (ctl.machineTransports as Map<string, string>).set(m2.machineId, "webrtc_p2p");
      await ctl.record.dispatch({
        type: "machine.wall_checked",
        machineId: m2.machineId,
        passed: true,
        proofDigest: createHash("sha256").update("proof-del-2").digest("hex"),
      });
      await ctl.record.dispatch({
        type: "job.dispatched",
        jobId: "job_hist_2",
        runId,
        attemptId,
        laneId: "lane-1",
        machineId: m2.machineId,
        deviceIds: ["cpu-0"],
        kind: "measure",
        deadlineAt: Date.now() + 60_000,
      });
      await ctl.record.dispatch({
        type: "machine.heartbeat",
        machineId: m2.machineId,
        devices: [{ id: "cpu-0", drained: false }],
        activeJobs: ["job_hist_2"],
      });
      await client.call("machines.retire", { machineId: m2.machineId, reason: "done" });
      await ctl.record.dispatch({
        type: "job.finished",
        jobId: "job_hist_2",
        runId,
        machineId: m2.machineId,
        outcome: "cancelled",
        error: "machine_retired",
      });

      // Seed log/metric rows for m2 too so we assert preservation on the deleted machine itself
      await sql`
        INSERT INTO thermite_log_streams (
          id, source, run_id, campaign_id, attempt_id, job_id, machine_id, lane_id, outcome,
          line_count, total_bytes, kept_bytes, dropped_bytes, truncated, started_at_ms, ended_at_ms, retained_until_ms
        ) VALUES (
          'stream_hist_2', 'job', ${runId}, 'cmp_hist_1', ${attemptId}, 'job_hist_2', ${m2.machineId}, 'lane-1', 'cancelled',
          1, 10, 10, 0, FALSE, ${nowMs}, ${nowMs}, ${nowMs + 86_400_000}
        )
      `;
      await sql`
        INSERT INTO thermite_log_chunks (
          stream_id, source, stream, level, run_id, campaign_id, attempt_id, job_id, machine_id, lane_id,
          seq_start, seq_end, line_count, byte_count, start_ms, end_ms, body
        ) VALUES (
          'stream_hist_2', 'job', 'stdout', 'info', ${runId}, 'cmp_hist_1', ${attemptId}, 'job_hist_2', ${m2.machineId}, 'lane-1',
          1, 1, 1, 10, ${nowMs}, ${nowMs}, 'm2 output\n'
        )
      `;
      await sql`
        INSERT INTO thermite_metric_samples (
          bucket_ms, metric, scope_key, run_id, campaign_id, machine_id, sample_count, val_sum, val_min, val_max
        ) VALUES (
          ${nowMs}, 'cpu.util', ${`machine:${m2.machineId}`}, ${runId}, 'cmp_hist_1', ${m2.machineId}, 1, 50, 50, 50
        )
      `;

      // 5. Delete retired m2 via ThermiteClient (DELETE /v1/machines/:machineId)
      const deleted = await client.call("machines.delete", {
        machineId: m2.machineId,
        reason: "decommissioned",
      });
      assert.equal(deleted.machineId, m2.machineId);
      assert.equal(deleted.deleted, true);
      assert.ok(Date.parse(deleted.deletedAt) > 0);

      // Deleted from ControlState, thermite_machines, thermite_projections, and machineTransports
      assert.equal(ctl.record.getState().machines[m2.machineId], undefined);
      assert.equal(ctl.machineTransports.has(m2.machineId), false);
      const mRows =
        await sql`SELECT machine_id FROM thermite_machines WHERE machine_id = ${m2.machineId}`;
      assert.equal(mRows.length, 0);
      const projRows =
        await sql`SELECT id FROM thermite_projections WHERE table_name = 'machines' AND id = ${m2.machineId}`;
      assert.equal(projRows.length, 0);

      // Absent from machines.list and machines.get, and second delete returns 404
      const listAfter = await client.call("machines.list", {});
      assert.equal(
        listAfter.machines.some((m) => m.machineId === m2.machineId),
        false,
      );
      await assert.rejects(
        () => client.call("machines.get", { machineId: m2.machineId }),
        (err: unknown) => isThermiteError(err) && err.code === "NOT_FOUND",
      );
      await assert.rejects(
        () => client.call("machines.delete", { machineId: m2.machineId }),
        (err: unknown) => isThermiteError(err) && err.code === "NOT_FOUND",
      );

      // Historical records MUST remain intact
      const evRows = await sql<{ seq: number; at: number; type: string; payload: unknown }>`
        SELECT seq, at, type, payload FROM thermite_events ORDER BY seq ASC
      `;
      assert.ok(
        evRows.some((r) => r.type === "machine.deleted"),
        "machine.deleted must be persisted in thermite_events",
      );
      assert.equal(
        (await sql`SELECT id FROM thermite_log_streams WHERE machine_id = ${m2.machineId}`).length,
        1,
      );
      assert.equal(
        (await sql`SELECT id FROM thermite_log_chunks WHERE machine_id = ${m2.machineId}`).length,
        1,
      );
      assert.equal(
        (await sql`SELECT metric FROM thermite_metric_samples WHERE machine_id = ${m2.machineId}`)
          .length,
        1,
      );
      assert.equal(
        (await sql`SELECT id FROM thermite_join_tokens WHERE id = ${m2.tokenId}`).length,
        1,
      );
      assert.ok(
        (await sql`SELECT id FROM thermite_audit WHERE action = 'machines.delete'`).length >= 1,
      );
      assert.ok(tokenId.length > 0);
      assert.equal(ctl.record.getState().jobs.job_hist_2?.machineId, m2.machineId);
      assert.equal(ctl.record.getState().attempts[attemptId]?.attemptId, attemptId);

      // Replay from thermite_events reproduces identical state (m2 absent, job_hist_2 preserved)
      const replayed = replay(
        createInitialState(),
        evRows.map((r) => ({
          seq: Number(r.seq),
          now: Number(r.at),
          event: (typeof r.payload === "string"
            ? JSON.parse(r.payload)
            : r.payload) as PersistedDomainEvent,
        })),
      );
      assert.equal(replayed.machines[m2.machineId], undefined);
      assert.equal(replayed.jobs.job_hist_2?.machineId, m2.machineId);
      assert.equal(replayed.attempts[attemptId]?.attemptId, attemptId);

      // 6. MCP surface parity: machines_delete tool is exposed to owner and executes via /mcp
      const m3 = await enrollRunner(client, "gpu-box-mcp", "wall-container");
      await client.call("machines.retire", { machineId: m3.machineId });
      const mcpOwnerTok = await client.call("tokens.create", {
        label: "mcp-owner",
        principalKind: "operator_token",
        profile: "owner",
      });
      const mcpRes = await fetch(`${ctl.url}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${mcpOwnerTok.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "machines_delete",
            arguments: { machineId: m3.machineId, reason: "mcp cleanup" },
          },
        }),
      });
      assert.equal(mcpRes.status, 200);
      const mcpBody = (await mcpRes.json()) as {
        result?: { content?: Array<{ text?: string }> };
      };
      const mcpParsed = JSON.parse(mcpBody.result?.content?.[0]?.text ?? "{}") as {
        machineId?: string;
        deleted?: boolean;
      };
      assert.equal(mcpParsed.machineId, m3.machineId);
      assert.equal(mcpParsed.deleted, true);
    } finally {
      await ctl.close();
      await sql.end();
    }
  });

  test("bootControlRuntime cleans runtime machine maps on machine.deleted and stays absent across reboot replay", async () => {
    const dir = await mkdtemp(join(tmpdir(), "thermite-machine-delete-rt-"));
    const sql = await createTestPgSql();
    const bus = createTestBus();
    const ownerGrant = createGrantFromProfile({
      id: "g-rt-del",
      label: "Owner",
      profile: "owner",
      grantedBy: "owner",
    });
    const auth = () => ({ principalId: "owner", grant: ownerGrant, nowMs: Date.now() });

    const rt1 = await bootControlRuntime({
      dataDir: dir,
      sql,
      bus,
      port: 0,
      noAuthLoopback: true,
      connectRetries: 1,
      retryDelayMs: 10,
    });
    let deletedMachineId = "";
    try {
      const { token } = await rt1.server.door.execute(
        "machines.token_create",
        { label: "rt-box", ttlSeconds: 300 },
        auth(),
      );
      const enrolled = await rt1.server.door.execute(
        "machines.enroll",
        {
          token,
          publicKey: createUser().getPublicKey(),
          name: "rt-box",
          wallPlugin: "wall-container",
          wallVersion: "1.0.0",
          devices: [{ id: "cpu-0", kind: "cpu", name: "CPU 0", capabilities: ["cpu"] }],
        },
        auth(),
      );
      deletedMachineId = enrolled.machineId;
      (rt1.server.machineTransports as Map<string, string>).set(deletedMachineId, "nats_tcp");

      await rt1.server.door.execute("machines.retire", { machineId: deletedMachineId }, auth());
      const res = await rt1.server.door.execute(
        "machines.delete",
        { machineId: deletedMachineId, reason: "cleanup" },
        auth(),
      );
      assert.equal(res.deleted, true);
      await rt1.drainEffects();
      assert.equal(rt1.server.record.getState().machines[deletedMachineId], undefined);
      assert.equal(rt1.server.machineTransports.has(deletedMachineId), false);
    } finally {
      await rt1.close();
    }

    // Reboot against same PG store: deleted machine must remain absent
    const rt2 = await bootControlRuntime({
      dataDir: dir,
      sql,
      bus,
      port: 0,
      noAuthLoopback: true,
      connectRetries: 1,
      retryDelayMs: 10,
    });
    try {
      assert.equal(rt2.server.record.getState().machines[deletedMachineId], undefined);
      const list = await rt2.server.door.execute("machines.list", {}, auth());
      assert.equal(
        list.machines.some((m) => m.machineId === deletedMachineId),
        false,
      );
    } finally {
      await rt2.close();
      await bus.close();
      await sql.end();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
