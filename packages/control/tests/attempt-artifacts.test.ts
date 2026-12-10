import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  MAX_ATTEMPT_ARTIFACT_FILE_BYTES,
  MAX_ATTEMPT_ARTIFACT_FILES,
  MAX_ATTEMPT_ARTIFACT_TOTAL_BYTES,
} from "@thermite/core/api";
import { createThermiteClient } from "@thermite/core/client";
import type { PolicyGrant } from "@thermite/core/policy";
import { createControlServer } from "../src/index.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

const sha256Hex = (buf: Uint8Array | string) =>
  createHash("sha256").update(buf).digest("hex").toLowerCase();

async function seedRunAndJob(
  ctl: Awaited<ReturnType<typeof createControlServer>>,
  opts?: {
    runId?: string;
    attemptId?: string;
    jobId?: string;
    machineId?: string;
    executionRole?: "worker_preview" | "judge" | "clean_room";
    campaignYaml?: string;
  },
) {
  const runId = opts?.runId ?? "run-art-1";
  const attemptId = opts?.attemptId ?? "att-art-1";
  const jobId = opts?.jobId ?? "job-art-1";
  const machineId = opts?.machineId ?? "m-art-1";
  const executionRole = opts?.executionRole ?? "judge";

  if (!ctl.record.getState().machines[machineId]) {
    await ctl.record.dispatch({
      type: "machine.enrolled",
      machineId,
      devices: [{ id: "cpu-0", kind: "cpu", name: "CPU 0", capabilities: [] }],
      wallPlugin: "wall-container",
      wallVersion: "1.0.0",
    });
    await ctl.record.dispatch({
      type: "machine.wall_checked",
      machineId,
      passed: true,
      proofDigest: "sha256:test-proof",
      detail: "ok",
    });
  }
  if (!ctl.record.getState().runs[runId]) {
    const campaignYaml =
      opts?.campaignYaml ??
      [
        "name: artifact-test-campaign",
        "mode: hill_climb",
        "repo: https://github.com/example/bench.git",
        "run: ./bench",
        "score: { metric: time_s, direction: min }",
      ].join("\n");
    await ctl.record.dispatch({
      type: "run.created",
      runId,
      campaignId: `cmp-${runId}`,
      mode: "hill_climb",
      repoId: "repo-art-1",
      campaignYaml,
      config: { mode: "hill_climb", live: false, gitPolicy: { onChampion: "none" } },
    });
  }
  if (!ctl.record.getState().attempts[attemptId]) {
    await ctl.record.dispatch({
      type: "attempt.submitted",
      runId,
      attemptId,
      laneId: "lane-1",
      commitRef: "a".repeat(40),
      summary: "candidate attempt",
    });
  }
  await ctl.record.dispatch({
    type: "job.dispatched",
    jobId,
    runId,
    attemptId,
    laneId: "lane-1",
    machineId,
    deviceIds: ["cpu-0"],
    kind: "measure",
    executionRole,
    deadlineAt: Date.now() + 60_000,
  });
  return { runId, attemptId, jobId, machineId };
}

test("Enabler 3: PUT /v1/jobs/:jobId/artifacts/:name enforces scoped jobToken, role, sha256, filenames, and size/count caps", async () => {
  const sql = await createTestPgSql();
  const dataDir = await mkdtemp(join(tmpdir(), "thermite-art-sec-"));
  const ctl = await createControlServer({
    sql,
    dataDir,
    port: 0,
    noAuthLoopback: false,
  });
  try {
    const { runId, attemptId, jobId, machineId } = await seedRunAndJob(ctl, {
      runId: "run-sec-1",
      attemptId: "att-sec-1",
      jobId: "job-sec-judge",
      machineId: "m-sec-1",
      executionRole: "judge",
    });
    const previewJob = await seedRunAndJob(ctl, {
      runId,
      attemptId,
      jobId: "job-sec-preview",
      machineId,
      executionRole: "worker_preview",
    });

    const bootRes = await fetch(`${ctl.url}/v1/auth/bootstrap`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "owner", password: "super-strong-password" }),
    });
    assert.equal(bootRes.status, 201);
    const ownerCookie = (bootRes.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const ownerClient = createThermiteClient({
      baseUrl: ctl.url,
      headers: { cookie: ownerCookie },
    });
    const ownerToken = await ownerClient.call("tokens.create", {
      label: "Owner",
      principalKind: "operator_token",
      profile: "owner",
    });

    const judgeToken = ctl.jobTokens.issue({
      jobId,
      machineId,
      repoId: "repo-art-1",
      executionRole: "judge",
      ttlMs: 60_000,
    });
    const previewToken = ctl.jobTokens.issue({
      jobId: previewJob.jobId,
      machineId,
      repoId: "repo-art-1",
      executionRole: "worker_preview",
      ttlMs: 60_000,
    });
    const hiddenRepoToken = ctl.jobTokens.issue({
      jobId,
      machineId,
      repoId: "repo-hidden-1",
      hidden: true,
      executionRole: "judge",
      ttlMs: 60_000,
    });
    const wrongMachineToken = ctl.jobTokens.issue({
      jobId,
      machineId: "m-other-99",
      repoId: "repo-art-1",
      executionRole: "judge",
      ttlMs: 60_000,
    });

    const body = Buffer.from(JSON.stringify({ score: 42, ok: true }), "utf8");
    const digest = sha256Hex(body);

    // 1. Missing Authorization -> 401
    const noAuth = await fetch(`${ctl.url}/v1/jobs/${jobId}/artifacts/metrics.json`, {
      method: "PUT",
      headers: { "x-thermite-sha256": digest, "content-type": "application/json" },
      body,
    });
    assert.equal(noAuth.status, 401);

    // 2. Regular owner API token -> 403 (must be scoped jobToken)
    const apiTokRes = await fetch(`${ctl.url}/v1/jobs/${jobId}/artifacts/metrics.json`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${ownerToken.token}`,
        "x-thermite-sha256": digest,
        "content-type": "application/json",
      },
      body,
    });
    assert.equal(apiTokRes.status, 403);

    // 3. worker_preview jobToken -> 403
    const previewRes = await fetch(
      `${ctl.url}/v1/jobs/${previewJob.jobId}/artifacts/metrics.json`,
      {
        method: "PUT",
        headers: {
          authorization: `Bearer ${previewToken}`,
          "x-thermite-sha256": digest,
          "content-type": "application/json",
        },
        body,
      },
    );
    assert.equal(previewRes.status, 403);

    // 4. Hidden-repo jobToken -> 403
    const hiddenTokRes = await fetch(`${ctl.url}/v1/jobs/${jobId}/artifacts/metrics.json`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${hiddenRepoToken}`,
        "x-thermite-sha256": digest,
        "content-type": "application/json",
      },
      body,
    });
    assert.equal(hiddenTokRes.status, 403);

    // 5. Wrong machineId -> 403
    const wrongMachRes = await fetch(`${ctl.url}/v1/jobs/${jobId}/artifacts/metrics.json`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${wrongMachineToken}`,
        "x-thermite-sha256": digest,
        "content-type": "application/json",
      },
      body,
    });
    assert.equal(wrongMachRes.status, 403);

    // 6. Wrong jobId -> 403
    const wrongJobRes = await fetch(
      `${ctl.url}/v1/jobs/${previewJob.jobId}/artifacts/metrics.json`,
      {
        method: "PUT",
        headers: {
          authorization: `Bearer ${judgeToken}`,
          "x-thermite-sha256": digest,
          "content-type": "application/json",
        },
        body,
      },
    );
    assert.equal(wrongJobRes.status, 403);

    // 7. Invalid filenames rejected at both HTTP (400/404) and store (VALIDATION_ERROR) layers
    for (const rawBadName of ["%2e%2e", "%2e"]) {
      const statusCode = await new Promise<number>((resolve, reject) => {
        const u = new URL(ctl.url);
        const req = httpRequest(
          {
            hostname: u.hostname,
            port: u.port,
            method: "PUT",
            path: `/v1/jobs/${jobId}/artifacts/${rawBadName}`,
            headers: {
              authorization: `Bearer ${judgeToken}`,
              "x-thermite-sha256": digest,
              "content-type": "application/json",
              "content-length": String(body.byteLength),
            },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on("error", reject);
        req.end(body);
      });
      assert.ok(
        statusCode === 400 || statusCode === 404,
        `expected 400/404 for raw path name "${rawBadName}", got ${statusCode}`,
      );
    }
    for (const dotBad of ["..", ".", "sub/file.json"]) {
      await assert.rejects(
        () =>
          ctl.attemptArtifacts.storeUpload({
            runId,
            attemptId,
            jobId,
            name: dotBad,
            expectedSha256: digest,
            data: body,
          }),
        (err: unknown) =>
          typeof err === "object" &&
          err !== null &&
          (err as { code?: string }).code === "VALIDATION_ERROR",
      );
    }
    for (const badName of ["bad%20space.json", "a".repeat(129), "sub%2Ffile.json"]) {
      const badRes = await fetch(`${ctl.url}/v1/jobs/${jobId}/artifacts/${badName}`, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${judgeToken}`,
          "x-thermite-sha256": digest,
          "content-type": "application/json",
        },
        body,
      });
      assert.equal(badRes.status, 400, `expected 400 for invalid name "${badName}"`);
    }

    // 8. Missing or mismatched X-Thermite-Sha256 -> 400
    const missingSha = await fetch(`${ctl.url}/v1/jobs/${jobId}/artifacts/metrics.json`, {
      method: "PUT",
      headers: { authorization: `Bearer ${judgeToken}`, "content-type": "application/json" },
      body,
    });
    assert.equal(missingSha.status, 400);

    const wrongSha = await fetch(`${ctl.url}/v1/jobs/${jobId}/artifacts/metrics.json`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${judgeToken}`,
        "x-thermite-sha256": "0".repeat(64),
        "content-type": "application/json",
      },
      body,
    });
    assert.equal(wrongSha.status, 400);

    // 9. Oversized single file (> 2 MiB) -> 400
    const tooBig = Buffer.alloc(MAX_ATTEMPT_ARTIFACT_FILE_BYTES + 1, 0x41);
    const tooBigRes = await fetch(`${ctl.url}/v1/jobs/${jobId}/artifacts/huge.bin`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${judgeToken}`,
        "x-thermite-sha256": sha256Hex(tooBig),
        "content-type": "application/octet-stream",
      },
      body: tooBig,
    });
    assert.equal(tooBigRes.status, 400);

    // 10. Valid judge upload succeeds (201) & stores content-addressed blob under dataDir/attempt-artifacts/<sha[0..2]>/<sha>
    const okRes = await fetch(`${ctl.url}/v1/jobs/${jobId}/artifacts/metrics.json`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${judgeToken}`,
        "x-thermite-sha256": digest,
        "content-type": "application/json",
      },
      body,
    });
    assert.equal(okRes.status, 201);
    const storedMeta = (await okRes.json()) as {
      name: string;
      sha256: string;
      bytes: number;
      mime: string;
    };
    assert.equal(storedMeta.name, "metrics.json");
    assert.equal(storedMeta.sha256, digest);
    assert.equal(storedMeta.bytes, body.byteLength);
    assert.equal(storedMeta.mime, "application/json");
    const expectedBlobPath = join(dataDir, "attempt-artifacts", digest.slice(0, 2), digest);
    assert.equal(existsSync(expectedBlobPath), true);

    // 11. Total attempt cap (> 4 MiB) -> 413
    const chunk2m = Buffer.alloc(MAX_ATTEMPT_ARTIFACT_FILE_BYTES, 0x42);
    const chunk2mSha = sha256Hex(chunk2m);
    const up1 = await fetch(`${ctl.url}/v1/jobs/${jobId}/artifacts/part1.bin`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${judgeToken}`,
        "x-thermite-sha256": chunk2mSha,
        "content-type": "application/octet-stream",
      },
      body: chunk2m,
    });
    assert.equal(up1.status, 201);
    // part2 (2 MiB) + metrics.json (> 0) > 4 MiB total -> rejected 400
    const up2 = await fetch(`${ctl.url}/v1/jobs/${jobId}/artifacts/part2.bin`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${judgeToken}`,
        "x-thermite-sha256": chunk2mSha,
        "content-type": "application/octet-stream",
      },
      body: chunk2m,
    });
    assert.equal(up2.status, 400);

    // 12. Max 16 files per job cap (new clean_room job on second attempt)
    const crJob = await seedRunAndJob(ctl, {
      runId,
      attemptId: "att-sec-2",
      jobId: "job-sec-cleanroom",
      machineId,
      executionRole: "clean_room",
    });
    const crToken = ctl.jobTokens.issue({
      jobId: crJob.jobId,
      machineId,
      repoId: "repo-art-1",
      executionRole: "clean_room",
      ttlMs: 60_000,
    });
    const tiny = Buffer.from("ok", "utf8");
    const tinySha = sha256Hex(tiny);
    for (let i = 0; i < MAX_ATTEMPT_ARTIFACT_FILES; i += 1) {
      const r = await fetch(`${ctl.url}/v1/jobs/${crJob.jobId}/artifacts/f_${i}.txt`, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${crToken}`,
          "x-thermite-sha256": tinySha,
          "content-type": "text/plain; charset=utf-8",
        },
        body: tiny,
      });
      assert.equal(r.status, 201, `expected file ${i} to upload`);
    }
    const overCap = await fetch(`${ctl.url}/v1/jobs/${crJob.jobId}/artifacts/f_16.txt`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${crToken}`,
        "x-thermite-sha256": tinySha,
        "content-type": "text/plain; charset=utf-8",
      },
      body: tiny,
    });
    assert.equal(overCap.status, 400);

    // 13. Finished job rejects further uploads (403)
    await ctl.record.dispatch({
      type: "job.finished",
      jobId,
      runId,
      machineId,
      outcome: "ok",
    });
    const afterFinish = await fetch(`${ctl.url}/v1/jobs/${jobId}/artifacts/late.txt`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${judgeToken}`,
        "x-thermite-sha256": tinySha,
        "content-type": "text/plain",
      },
      body: tiny,
    });
    assert.equal(afterFinish.status, 403);
    assert.ok(MAX_ATTEMPT_ARTIFACT_TOTAL_BYTES === 4 * 1024 * 1024);
  } finally {
    await ctl.close();
    await sql.end();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("Enabler 3 + 4: attempts.artifacts & attempts.artifact_get enforce runs:read/worker wall, stream raw bytes + ETag/Cache-Control, and runs.get exposes extensions", async () => {
  const sql = await createTestPgSql();
  const dataDir = await mkdtemp(join(tmpdir(), "thermite-art-door-"));
  const ctl = await createControlServer({
    sql,
    dataDir,
    port: 0,
    noAuthLoopback: false,
  });
  try {
    const yamlWithExt = [
      "name: ext-enabled-campaign",
      "mode: hill_climb",
      "repo: https://github.com/example/bench.git",
      "run: ./bench",
      "score: { metric: time_s, direction: min }",
      "extensions:",
      "  custom-viz:",
      "    enabled: true",
    ].join("\n");
    const { runId, attemptId, jobId, machineId } = await seedRunAndJob(ctl, {
      runId: "run-door-1",
      attemptId: "att-door-1",
      jobId: "job-door-1",
      machineId: "m-door-1",
      executionRole: "judge",
      campaignYaml: yamlWithExt,
    });
    const plainRun = await seedRunAndJob(ctl, {
      runId: "run-door-plain",
      attemptId: "att-door-plain",
      jobId: "job-door-plain",
      machineId,
      executionRole: "judge",
    });

    const payload = Buffer.from(JSON.stringify({ summary: "artifact-payload", n: 7 }), "utf8");
    const digest = sha256Hex(payload);
    const jTok = ctl.jobTokens.issue({
      jobId,
      machineId,
      repoId: "repo-art-1",
      executionRole: "judge",
      ttlMs: 60_000,
    });
    const up = await fetch(`${ctl.url}/v1/jobs/${jobId}/artifacts/trace.json`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${jTok}`,
        "x-thermite-sha256": digest,
        "content-type": "application/json",
      },
      body: payload,
    });
    assert.equal(up.status, 201);

    const bootRes = await fetch(`${ctl.url}/v1/auth/bootstrap`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "owner", password: "super-strong-password" }),
    });
    assert.equal(bootRes.status, 201);
    const ownerCookie = (bootRes.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const ownerClient = createThermiteClient({
      baseUrl: ctl.url,
      headers: { cookie: ownerCookie },
    });
    const viewerTok = await ownerClient.call("tokens.create", {
      label: "Viewer",
      principalKind: "operator_token",
      profile: "viewer",
    });
    const scopedOtherTok = await ownerClient.call("tokens.create", {
      label: "Other Run Viewer",
      principalKind: "operator_token",
      profile: "viewer",
      scope: { runIds: [plainRun.runId] },
    });

    // 1. Internal run_worker and run_advisor principals are structurally denied (403 FORBIDDEN)
    for (const kind of ["run_worker", "run_advisor"] as const) {
      const internalGrant = {
        id: `gr-${kind}`,
        label: kind,
        principalKind: kind,
        capabilities: ["runs:read"] as const,
        grantedBy: "owner",
      } as unknown as PolicyGrant;
      await assert.rejects(
        () =>
          ctl.door.execute(
            "attempts.artifacts",
            { runId, attemptId },
            { principalId: `${kind}:1`, grant: internalGrant, nowMs: Date.now() },
          ),
        (err: unknown) =>
          typeof err === "object" &&
          err !== null &&
          (err as { code?: string }).code === "FORBIDDEN",
      );
      await assert.rejects(
        () =>
          ctl.door.execute(
            "attempts.artifact_get",
            { runId, attemptId, name: "trace.json" },
            { principalId: `${kind}:1`, grant: internalGrant, nowMs: Date.now() },
          ),
        (err: unknown) =>
          typeof err === "object" &&
          err !== null &&
          (err as { code?: string }).code === "FORBIDDEN",
      );
    }

    // 2. Out-of-scope PolicyGrant gets 403 on REST
    const outScopeList = await fetch(
      `${ctl.url}/v1/runs/${runId}/attempts/${attemptId}/artifacts`,
      { headers: { authorization: `Bearer ${scopedOtherTok.token}` } },
    );
    assert.equal(outScopeList.status, 403);
    const outScopeGet = await fetch(
      `${ctl.url}/v1/runs/${runId}/attempts/${attemptId}/artifacts/trace.json`,
      { headers: { authorization: `Bearer ${scopedOtherTok.token}` } },
    );
    assert.equal(outScopeGet.status, 403);

    // 3. Authorized runs:read gets 200 JSON list
    const listRes = await fetch(`${ctl.url}/v1/runs/${runId}/attempts/${attemptId}/artifacts`, {
      headers: { authorization: `Bearer ${viewerTok.token}` },
    });
    assert.equal(listRes.status, 200);
    const listed = (await listRes.json()) as {
      artifacts: Array<{
        name: string;
        sha256: string;
        bytes: number;
        mime: string;
        createdAt: string;
      }>;
    };
    assert.equal(listed.artifacts.length, 1);
    assert.equal(listed.artifacts[0]?.name, "trace.json");
    assert.equal(listed.artifacts[0]?.sha256, digest);
    assert.equal(listed.artifacts[0]?.bytes, payload.byteLength);
    assert.equal(listed.artifacts[0]?.mime, "application/json");

    // 4. REST attempts.artifact_get streams raw bytes with Content-Type, ETag, immutable Cache-Control, and 304 on If-None-Match
    const rawRes = await fetch(
      `${ctl.url}/v1/runs/${runId}/attempts/${attemptId}/artifacts/trace.json`,
      { headers: { authorization: `Bearer ${viewerTok.token}` } },
    );
    assert.equal(rawRes.status, 200);
    assert.equal(rawRes.headers.get("content-type"), "application/json");
    assert.equal(rawRes.headers.get("etag"), `"${digest}"`);
    assert.equal(rawRes.headers.get("cache-control"), "private, max-age=31536000, immutable");
    const rawBytes = Buffer.from(await rawRes.arrayBuffer());
    assert.deepEqual(rawBytes, payload);

    const notMod = await fetch(
      `${ctl.url}/v1/runs/${runId}/attempts/${attemptId}/artifacts/trace.json`,
      {
        headers: {
          authorization: `Bearer ${viewerTok.token}`,
          "if-none-match": `"${digest}"`,
        },
      },
    );
    assert.equal(notMod.status, 304);

    // 5. ThermiteClient parity (JSON call + fetchAttemptArtifact raw binary)
    const client = createThermiteClient({ baseUrl: ctl.url, token: viewerTok.token });
    const viaClientList = await client.call("attempts.artifacts", { runId, attemptId });
    assert.equal(viaClientList.artifacts.length, 1);
    assert.equal(viaClientList.artifacts[0]?.sha256, digest);

    const viaClientJson = await client.call("attempts.artifact_get", {
      runId,
      attemptId,
      name: "trace.json",
    });
    assert.equal(viaClientJson.encoding, "base64");
    assert.equal(
      Buffer.from(viaClientJson.contentBase64, "base64").toString("utf8"),
      payload.toString("utf8"),
    );

    assert.ok(client.fetchAttemptArtifact, "fetchAttemptArtifact must be defined on client");
    const viaClientBin = await client.fetchAttemptArtifact({
      runId,
      attemptId,
      name: "trace.json",
    });
    assert.deepEqual(Buffer.from(viaClientBin.bytes), payload);
    assert.equal(viaClientBin.mime, "application/json");
    assert.equal(viaClientBin.sha256, digest);

    // 6. MCP parity (tools/call attempts_artifacts & attempts_artifact_get)
    const mcpRes = await fetch(`${ctl.url}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${viewerTok.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "attempts_artifact_get",
          arguments: { runId, attemptId, name: "trace.json" },
        },
      }),
    });
    assert.equal(mcpRes.status, 200);
    const mcpJson = (await mcpRes.json()) as {
      result?: { content?: Array<{ type: string; text?: string }> };
    };
    const mcpPayload = JSON.parse(mcpJson.result?.content?.[0]?.text ?? "{}") as {
      contentBase64?: string;
      sha256?: string;
    };
    assert.equal(mcpPayload.sha256, digest);
    assert.equal(
      Buffer.from(mcpPayload.contentBase64 ?? "", "base64").toString("utf8"),
      payload.toString("utf8"),
    );

    // 7. Enabler 4: runs.get surfaces RunDetail.extensions from active campaign manifest and omits when absent
    const runDetail = await client.call("runs.get", { runId });
    assert.deepEqual(runDetail.extensions, { "custom-viz": { enabled: true } });

    const plainDetail = await client.call("runs.get", { runId: plainRun.runId });
    assert.equal(plainDetail.extensions, undefined);
  } finally {
    await ctl.close();
    await sql.end();
    await rm(dataDir, { recursive: true, force: true });
  }
});
