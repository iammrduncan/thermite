import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { promisify } from "node:util";
import { createUser } from "@nats-io/nkeys";
import { createThermiteClient } from "@thermite/core/client";
import {
  bootControlRuntime,
  createControlServer,
  type LocalHostStatus,
  mintLocalJoinToken,
} from "../src/index.ts";
import { createTestBus } from "./helpers/bus-test.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

const execFileP = promisify(execFile);

const SAMPLE_LOCAL_HOST = {
  hostname: "workstation-1",
  platform: "linux",
  arch: "x64",
  wallMode: "host",
  detectedAt: "2026-12-02T03:00:00.000Z",
  devices: [
    {
      id: "cpu-0",
      kind: "cpu",
      name: "16-core Host CPU",
      memoryBytes: 34_359_738_368,
      capabilities: ["cpu"],
    },
    {
      id: "cuda-0",
      kind: "cuda",
      name: "Test GPU 0",
      memoryBytes: 25_769_803_776,
      capabilities: ["cuda", "gpu"],
    },
  ],
} as const;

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

async function enrollMachine(
  client: ReturnType<typeof createThermiteClient>,
  name: string,
  devices: Array<{ id: string; kind: string; name: string; capabilities?: string[] }>,
  wallPlugin: "wall-host" | "wall-container" = "wall-host",
) {
  const { token } = await client.call("machines.token_create", { label: name, ttlSeconds: 300 });
  return client.call("machines.enroll", {
    token,
    publicKey: createUser().getPublicKey(),
    name,
    wallPlugin,
    wallVersion: "1.0.0",
    devices,
  });
}

describe("Local host runner API & --mint-local-join-token", () => {
  test("GET /v1/machines/local-host handles absent/present local-host.json, machine matching, policy, and symlink rejection", async () => {
    const dir = await mkdtemp(join(tmpdir(), "thermite-local-host-get-"));
    const dataDir = join(dir, "data");
    const reqDir = join(dir, "requests");
    await mkdir(dataDir, { recursive: true });
    await mkdir(reqDir, { recursive: true });

    const sql = await createTestPgSql();
    const ctl = await createControlServer({
      sql,
      port: 0,
      noAuthLoopback: false,
      dataDir,
      controlRequestsDir: reqDir,
    });

    try {
      // Unauthenticated -> 401
      assert.equal((await fetch(`${ctl.url}/v1/machines/local-host`)).status, 401);

      const { cookie, client } = await bootstrapOwner(ctl.url);
      const viewerTok = await client.call("tokens.create", {
        label: "lh-viewer",
        principalKind: "operator_token",
        profile: "viewer",
      });
      const runsOnlyTok = await client.call("tokens.create", {
        label: "lh-runs-only",
        principalKind: "operator_token",
        capabilities: ["runs:read"],
      });
      const ownerHdrs = { cookie };
      const viewerHdrs = { authorization: `Bearer ${viewerTok.token}` };

      // Internal caller and token lacking compute:read -> 403
      assert.equal(
        (
          await fetch(`${ctl.url}/v1/machines/local-host`, {
            headers: { cookie, "x-thermite-internal-role": "run_worker" },
          })
        ).status,
        403,
      );
      assert.equal(
        (
          await fetch(`${ctl.url}/v1/machines/local-host`, {
            headers: { authorization: `Bearer ${runsOnlyTok.token}` },
          })
        ).status,
        403,
      );

      // 1. Absent local-host.json -> available: false, canConfigure: false, machine: null, allowedDevices: null
      const absentRes = await fetch(`${ctl.url}/v1/machines/local-host`, { headers: ownerHdrs });
      assert.equal(absentRes.status, 200);
      assert.equal(absentRes.headers.get("cache-control"), "no-store");
      const absent = (await absentRes.json()) as LocalHostStatus;
      assert.deepEqual(absent, {
        available: false,
        canConfigure: false,
        machine: null,
        allowedDevices: null,
      });

      // 2. Malformed local-host.json -> gracefully treated as unavailable
      await writeFile(join(dataDir, "local-host.json"), "{not-valid-json", "utf8");
      const badJsonRes = await fetch(`${ctl.url}/v1/machines/local-host`, { headers: ownerHdrs });
      assert.equal(badJsonRes.status, 200);
      assert.equal(((await badJsonRes.json()) as LocalHostStatus).available, false);

      // 3. Valid local-host.json -> available: true, allowedDevices: null unconstrained default
      await writeFile(
        join(dataDir, "local-host.json"),
        `${JSON.stringify(SAMPLE_LOCAL_HOST, null, 2)}\n`,
        "utf8",
      );
      const presentOwner = (await (
        await fetch(`${ctl.url}/v1/machines/local-host`, { headers: ownerHdrs })
      ).json()) as LocalHostStatus;
      assert.equal(presentOwner.available, true);
      assert.equal(presentOwner.canConfigure, true);
      assert.equal(presentOwner.host?.hostname, "workstation-1");
      assert.equal(presentOwner.host?.devices.length, 2);
      assert.equal(presentOwner.machine, null);
      assert.equal(presentOwner.allowedDevices, null);

      // Viewer can read local-host but cannot configure
      const presentViewer = (await (
        await fetch(`${ctl.url}/v1/machines/local-host`, { headers: viewerHdrs })
      ).json()) as LocalHostStatus;
      assert.equal(presentViewer.available, true);
      assert.equal(presentViewer.canConfigure, false);

      // Single enrolled machine named "local-host" matches fallback
      const fallbackMachine = await enrollMachine(client, "local-host", [
        { id: "cpu-0", kind: "cpu", name: "CPU", capabilities: ["cpu"] },
      ]);
      const withFallback = (await (
        await fetch(`${ctl.url}/v1/machines/local-host`, { headers: ownerHdrs })
      ).json()) as LocalHostStatus;
      assert.equal(withFallback.machine?.machineId, fallbackMachine.machineId);
      assert.equal(withFallback.machine?.name, "local-host");
      await client.call("machines.retire", { machineId: fallbackMachine.machineId });

      // Unrelated remote machine does NOT match local host
      await enrollMachine(client, "remote-gpu-99", [
        { id: "cuda-0", kind: "cuda", name: "Remote GPU", capabilities: ["cuda"] },
      ]);
      const onlyRemote = (await (
        await fetch(`${ctl.url}/v1/machines/local-host`, { headers: ownerHdrs })
      ).json()) as LocalHostStatus;
      assert.equal(onlyRemote.machine, null);

      // Enrolling machine matching host.hostname matches + reflects live wallPassed
      const localMachine = await enrollMachine(client, "workstation-1", [
        { id: "cpu-0", kind: "cpu", name: "16-core Host CPU", capabilities: ["cpu"] },
        { id: "cuda-0", kind: "cuda", name: "Test GPU 0", capabilities: ["cuda", "gpu"] },
      ]);
      await ctl.record.dispatch({
        type: "machine.wall_checked",
        machineId: localMachine.machineId,
        passed: true,
        proofDigest: createHash("sha256").update("lh-proof").digest("hex"),
      });
      const matched = (await (
        await fetch(`${ctl.url}/v1/machines/local-host`, { headers: ownerHdrs })
      ).json()) as LocalHostStatus;
      assert.equal(matched.machine?.machineId, localMachine.machineId);
      assert.equal(matched.machine?.name, "workstation-1");
      assert.equal(matched.machine?.status, "online");
      assert.equal(matched.machine?.wallPassed, true);
      assert.equal(matched.machine?.devices.length, 2);

      // Retired local machine is no longer matched
      await client.call("machines.retire", { machineId: localMachine.machineId });
      const afterRetire = (await (
        await fetch(`${ctl.url}/v1/machines/local-host`, { headers: ownerHdrs })
      ).json()) as LocalHostStatus;
      assert.equal(afterRetire.machine, null);

      // Symlinked local-host.json MUST be rejected with 403
      await rm(join(dataDir, "local-host.json"));
      const secretTarget = join(dir, "outside.json");
      await writeFile(secretTarget, JSON.stringify(SAMPLE_LOCAL_HOST), "utf8");
      await symlink(secretTarget, join(dataDir, "local-host.json"));
      const symRes = await fetch(`${ctl.url}/v1/machines/local-host`, { headers: ownerHdrs });
      assert.equal(symRes.status, 403);
    } finally {
      await ctl.close();
      await sql.end();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("POST /v1/machines/local-host/configure validates input, normalizes unconstrained devices, retires idle machine, enforces active-job conflict and viewer 403", async () => {
    const dir = await mkdtemp(join(tmpdir(), "thermite-local-host-cfg-"));
    const dataDir = join(dir, "data");
    const reqDir = join(dir, "requests");
    await mkdir(dataDir, { recursive: true });
    await mkdir(reqDir, { recursive: true });
    await writeFile(
      join(dataDir, "local-host.json"),
      `${JSON.stringify(SAMPLE_LOCAL_HOST, null, 2)}\n`,
      "utf8",
    );

    const sql = await createTestPgSql();
    const ctl = await createControlServer({
      sql,
      port: 0,
      noAuthLoopback: false,
      dataDir,
      controlRequestsDir: reqDir,
    });

    try {
      const { cookie, client } = await bootstrapOwner(ctl.url);
      const viewerTok = await client.call("tokens.create", {
        label: "cfg-viewer",
        principalKind: "operator_token",
        profile: "viewer",
      });
      const ownerHdrs = { cookie, "content-type": "application/json" };
      const viewerHdrs = {
        authorization: `Bearer ${viewerTok.token}`,
        "content-type": "application/json",
      };

      // Unauthenticated (401), viewer (403), internal caller (403)
      assert.equal(
        (
          await fetch(`${ctl.url}/v1/machines/local-host/configure`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: "{}",
          })
        ).status,
        401,
      );
      assert.equal(
        (
          await fetch(`${ctl.url}/v1/machines/local-host/configure`, {
            method: "POST",
            headers: viewerHdrs,
            body: "{}",
          })
        ).status,
        403,
      );
      assert.equal(
        (
          await fetch(`${ctl.url}/v1/machines/local-host/configure`, {
            method: "POST",
            headers: { ...ownerHdrs, "x-thermite-internal-role": "run_worker" },
            body: "{}",
          })
        ).status,
        403,
      );

      // Strict input validation rejects malformed name/devices/wall with 400
      for (const badPayload of [
        { name: "" },
        { name: "bad;rm -rf /" },
        { name: "a".repeat(65) },
        { devices: ["CPU_0"] },
        { devices: ["cpu-0;id"] },
        { devices: "cpu-0" },
        { wall: "privileged" },
      ]) {
        const res = await fetch(`${ctl.url}/v1/machines/local-host/configure`, {
          method: "POST",
          headers: ownerHdrs,
          body: JSON.stringify(badPayload),
        });
        assert.equal(
          res.status,
          400,
          `Expected 400 for invalid payload ${JSON.stringify(badPayload)}`,
        );
      }

      // Enroll an existing idle local machine to verify clean retirement on reconfigure
      const oldMachine = await enrollMachine(client, "workstation-1", [
        { id: "cpu-0", kind: "cpu", name: "CPU", capabilities: ["cpu"] },
      ]);

      // 1. Unconstrained default ({}) -> writes request WITHOUT `devices`, retires old machine, mints valid join token
      const res1 = await fetch(`${ctl.url}/v1/machines/local-host/configure`, {
        method: "POST",
        headers: ownerHdrs,
        body: JSON.stringify({}),
      });
      assert.equal(res1.status, 202);
      const body1 = (await res1.json()) as {
        queued: boolean;
        requestId: string;
        devices: string[] | null;
      };
      assert.equal(body1.queued, true);
      assert.equal(body1.devices, null);
      assert.match(body1.requestId, /^local-runner-\d+-[0-9a-f]{8}$/);

      const reqPath1 = join(reqDir, `${body1.requestId}.json`);
      assert.equal((await stat(reqPath1)).mode & 0o777, 0o660);
      const reqJson1 = JSON.parse(await readFile(reqPath1, "utf8")) as Record<string, unknown>;
      assert.equal(reqJson1.action, "enroll-local-runner");
      assert.equal(reqJson1.wall, "host");
      assert.equal("devices" in reqJson1, false, "unconstrained request must omit devices");
      assert.equal("name" in reqJson1, false);
      assert.match(String(reqJson1.token), /^thm_join_[A-Za-z0-9_-]{8,128}$/);

      // Minted token passes /v1/machines/preflight
      const pre1 = await fetch(`${ctl.url}/v1/machines/preflight`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: reqJson1.token }),
      });
      assert.equal(pre1.status, 200);
      const pre1Body = (await pre1.json()) as { valid: boolean; label: string };
      assert.equal(pre1Body.valid, true);
      assert.equal(pre1Body.label, "workstation-1");

      // Old idle local machine was retired
      const oldStatus = await client.call("machines.get", { machineId: oldMachine.machineId });
      assert.equal(oldStatus.status, "retired");

      // Constraints file reflects unconstrained null
      const c1 = JSON.parse(await readFile(join(dataDir, "local-host-constraints.json"), "utf8"));
      assert.deepEqual(c1, { allowedDevices: null });

      // 2. Constrained subset (["cpu-0"]) -> writes `devices: ["cpu-0"]` and updates GET immediately
      const res2 = await fetch(`${ctl.url}/v1/machines/local-host/configure`, {
        method: "POST",
        headers: ownerHdrs,
        body: JSON.stringify({ name: "workstation-1", devices: ["cpu-0"], wall: "container" }),
      });
      assert.equal(res2.status, 202);
      const body2 = (await res2.json()) as {
        queued: boolean;
        requestId: string;
        devices: string[] | null;
      };
      assert.deepEqual(body2.devices, ["cpu-0"]);
      const reqJson2 = JSON.parse(
        await readFile(join(reqDir, `${body2.requestId}.json`), "utf8"),
      ) as Record<string, unknown>;
      assert.equal(reqJson2.name, "workstation-1");
      assert.deepEqual(reqJson2.devices, ["cpu-0"]);
      assert.equal(reqJson2.wall, "container");

      const statusAfterConstrain = (await (
        await fetch(`${ctl.url}/v1/machines/local-host`, { headers: { cookie } })
      ).json()) as LocalHostStatus;
      assert.deepEqual(statusAfterConstrain.allowedDevices, ["cpu-0"]);

      // 3. Selecting EVERY detected device normalizes back to unconstrained null (omitting `devices`)
      const res3 = await fetch(`${ctl.url}/v1/machines/local-host/configure`, {
        method: "POST",
        headers: ownerHdrs,
        body: JSON.stringify({ devices: ["cpu-0", "cuda-0"] }),
      });
      assert.equal(res3.status, 202);
      const body3 = (await res3.json()) as {
        queued: boolean;
        requestId: string;
        devices: string[] | null;
      };
      assert.equal(body3.devices, null);
      const reqJson3 = JSON.parse(
        await readFile(join(reqDir, `${body3.requestId}.json`), "utf8"),
      ) as Record<string, unknown>;
      assert.equal("devices" in reqJson3, false);

      const statusAfterAll = (await (
        await fetch(`${ctl.url}/v1/machines/local-host`, { headers: { cookie } })
      ).json()) as LocalHostStatus;
      assert.equal(statusAfterAll.allowedDevices, null);

      // 4. Active-job conflict -> rejects with 409 CONFLICT and does NOT retire or queue request
      const busyMachine = await enrollMachine(client, "workstation-1", [
        { id: "cpu-0", kind: "cpu", name: "CPU", capabilities: ["cpu"] },
      ]);
      await ctl.record.dispatch({
        type: "machine.heartbeat",
        machineId: busyMachine.machineId,
        devices: [{ id: "cpu-0", drained: false }],
        activeJobs: ["job_active_1"],
      });
      const filesBeforeConflict = (await readdir(reqDir)).length;
      const conflictRes = await fetch(`${ctl.url}/v1/machines/local-host/configure`, {
        method: "POST",
        headers: ownerHdrs,
        body: JSON.stringify({ devices: ["cpu-0"] }),
      });
      assert.equal(conflictRes.status, 409);
      const conflictBody = (await conflictRes.json()) as {
        error: { code: string; message: string };
      };
      assert.equal(conflictBody.error.code, "CONFLICT");
      assert.equal(
        conflictBody.error.message,
        "Wait for active jobs on this machine to finish before changing device constraints.",
      );
      assert.equal((await readdir(reqDir)).length, filesBeforeConflict);
      assert.equal(
        (await client.call("machines.get", { machineId: busyMachine.machineId })).status,
        "online",
      );
    } finally {
      await ctl.close();
      await sql.end();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("POST /v1/machines/local-host/configure rejects symlinked controlRequestsDir with 403", async () => {
    const dir = await mkdtemp(join(tmpdir(), "thermite-local-host-sym-"));
    const dataDir = join(dir, "data");
    const realTarget = join(dir, "real-target");
    const symReqDir = join(dir, "requests-link");
    await mkdir(dataDir, { recursive: true });
    await mkdir(realTarget, { recursive: true });
    await symlink(realTarget, symReqDir);
    await writeFile(join(dataDir, "local-host.json"), JSON.stringify(SAMPLE_LOCAL_HOST), "utf8");

    const sql = await createTestPgSql();
    const ctl = await createControlServer({
      sql,
      port: 0,
      noAuthLoopback: false,
      dataDir,
      controlRequestsDir: symReqDir,
    });
    try {
      const { cookie } = await bootstrapOwner(ctl.url);
      const getRes = (await (
        await fetch(`${ctl.url}/v1/machines/local-host`, { headers: { cookie } })
      ).json()) as LocalHostStatus;
      assert.equal(getRes.available, true);
      assert.equal(getRes.canConfigure, false);

      const postRes = await fetch(`${ctl.url}/v1/machines/local-host/configure`, {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: "{}",
      });
      assert.equal(postRes.status, 403);
    } finally {
      await ctl.close();
      await sql.end();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("mintLocalJoinToken mints a valid thm_join_ token accepted by /v1/machines/preflight and fails closed without DB URL", async () => {
    const sql = await createTestPgSql();
    const ctl = await createControlServer({ sql, port: 0, noAuthLoopback: false });
    try {
      const minted = await mintLocalJoinToken({ sql });
      assert.match(minted.token, /^thm_join_[A-Za-z0-9_-]{8,128}$/);
      assert.equal(minted.label, "local-host");
      assert.ok(Date.parse(minted.expiresAt) > Date.now());

      const preRes = await fetch(`${ctl.url}/v1/machines/preflight`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: minted.token }),
      });
      assert.equal(preRes.status, 200);
      const preBody = (await preRes.json()) as { valid: boolean; label: string; expiresAt: string };
      assert.equal(preBody.valid, true);
      assert.equal(preBody.label, "local-host");
      assert.ok(Math.abs(Date.parse(preBody.expiresAt) - Date.parse(minted.expiresAt)) < 1_000);

      // Missing THERMITE_DATABASE_URL fails closed both programmatically and via bin.ts CLI
      const prevUrl = process.env.THERMITE_DATABASE_URL;
      delete process.env.THERMITE_DATABASE_URL;
      try {
        await assert.rejects(mintLocalJoinToken(), /THERMITE_DATABASE_URL/i);
        await assert.rejects(
          execFileP(
            process.execPath,
            [
              "--experimental-strip-types",
              "--disable-warning=ExperimentalWarning",
              join(process.cwd(), "packages/control/src/bin.ts"),
              "--mint-local-join-token",
            ],
            { env: { ...process.env, THERMITE_DATABASE_URL: "" } },
          ),
          /THERMITE_DATABASE_URL/i,
        );
      } finally {
        if (prevUrl !== undefined) process.env.THERMITE_DATABASE_URL = prevUrl;
      }
    } finally {
      await ctl.close();
      await sql.end();
    }
  });

  test("bootControlRuntime forwards dataDir and controlRequestsDir to local-host endpoints", async () => {
    const dir = await mkdtemp(join(tmpdir(), "thermite-local-host-rt-"));
    const dataDir = join(dir, "data");
    const reqDir = join(dir, "requests");
    await mkdir(dataDir, { recursive: true });
    await mkdir(reqDir, { recursive: true });
    await writeFile(
      join(dataDir, "local-host.json"),
      `${JSON.stringify(SAMPLE_LOCAL_HOST, null, 2)}\n`,
      "utf8",
    );

    const sql = await createTestPgSql();
    const bus = createTestBus();
    const rt = await bootControlRuntime({
      dataDir,
      controlRequestsDir: reqDir,
      sql,
      bus,
      port: 0,
      noAuthLoopback: true,
      connectRetries: 1,
      retryDelayMs: 10,
    });
    try {
      const res = await fetch(`${rt.url}/v1/machines/local-host`);
      assert.equal(res.status, 200);
      const status = (await res.json()) as LocalHostStatus;
      assert.equal(status.available, true);
      assert.equal(status.canConfigure, true);
      assert.equal(status.host?.hostname, "workstation-1");
      assert.equal(status.allowedDevices, null);
    } finally {
      await rt.close();
      await bus.close();
      await sql.end();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("matches local machine by machineId before hostname, surfaces containerEngine/machineId, and preserves wall-container on device-limit edits", async () => {
    const dir = await mkdtemp(join(tmpdir(), "thermite-local-host-wall-"));
    const dataDir = join(dir, "data");
    const reqDir = join(dir, "requests");
    await mkdir(dataDir, { recursive: true });
    await mkdir(reqDir, { recursive: true });

    const sql = await createTestPgSql();
    const ctl = await createControlServer({
      sql,
      port: 0,
      noAuthLoopback: false,
      dataDir,
      controlRequestsDir: reqDir,
    });

    try {
      const { cookie, client } = await bootstrapOwner(ctl.url);
      const ownerHdrs = { cookie, "content-type": "application/json" };

      // Enroll a custom-named local wall-container runner AND an unrelated host sharing the hostname
      const customContainer = await enrollMachine(
        client,
        "gpu-box-01",
        [
          { id: "cpu-0", kind: "cpu", name: "CPU", capabilities: ["cpu"] },
          { id: "cuda-0", kind: "cuda", name: "GPU 0", capabilities: ["cuda", "gpu"] },
        ],
        "wall-container",
      );
      const sameHostnameOther = await enrollMachine(
        client,
        "workstation-1",
        [{ id: "cpu-0", kind: "cpu", name: "CPU", capabilities: ["cpu"] }],
        "wall-host",
      );

      // local-host.json has stale wallMode: "host" + containerEngine: "docker" + machineId -> must match customContainer FIRST
      await writeFile(
        join(dataDir, "local-host.json"),
        `${JSON.stringify(
          {
            ...SAMPLE_LOCAL_HOST,
            wallMode: "host",
            containerEngine: "docker",
            machineId: customContainer.machineId,
          },
          null,
          2,
        )}\n`,
        "utf8",
      );

      const status1 = (await (
        await fetch(`${ctl.url}/v1/machines/local-host`, { headers: { cookie } })
      ).json()) as LocalHostStatus;
      assert.equal(status1.available, true);
      assert.equal(status1.host?.containerEngine, "docker");
      assert.equal(status1.host?.machineId, customContainer.machineId);
      assert.equal(
        status1.machine?.machineId,
        customContainer.machineId,
        "machineId match must take priority over hostname match",
      );
      assert.equal(status1.machine?.wallPlugin, "wall-container");

      // Device-limit edit WITHOUT wall MUST preserve wall-container (never silently downgrade to wall-host)
      const editRes = await fetch(`${ctl.url}/v1/machines/local-host/configure`, {
        method: "POST",
        headers: ownerHdrs,
        body: JSON.stringify({ devices: ["cpu-0"] }),
      });
      assert.equal(editRes.status, 202);
      const editBody = (await editRes.json()) as { requestId: string; devices: string[] | null };
      assert.deepEqual(editBody.devices, ["cpu-0"]);
      const editReq = JSON.parse(
        await readFile(join(reqDir, `${editBody.requestId}.json`), "utf8"),
      ) as Record<string, unknown>;
      assert.equal(editReq.wall, "container");
      assert.equal(
        editReq.name,
        "gpu-box-01",
        "device-limit edits without explicit name must preserve the attached local machine name",
      );
      assert.equal(
        (await client.call("machines.get", { machineId: customContainer.machineId })).status,
        "retired",
      );
      assert.equal(
        (await client.call("machines.get", { machineId: sameHostnameOther.machineId })).status,
        "online",
      );

      // Explicit wall: "host" opt-in overrides an attached wall-container machine
      const customContainer2 = await enrollMachine(
        client,
        "gpu-box-02",
        [{ id: "cpu-0", kind: "cpu", name: "CPU", capabilities: ["cpu"] }],
        "wall-container",
      );
      // Verify local-host-constraints.json optional machineId works too
      await writeFile(
        join(dataDir, "local-host.json"),
        `${JSON.stringify(
          {
            hostname: "workstation-1",
            platform: "linux",
            arch: "x64",
            containerEngine: "podman",
            devices: SAMPLE_LOCAL_HOST.devices,
          },
          null,
          2,
        )}\n`,
        "utf8",
      );
      await writeFile(
        join(dataDir, "local-host-constraints.json"),
        `${JSON.stringify({ allowedDevices: null, machineId: customContainer2.machineId })}\n`,
        "utf8",
      );
      const status2 = (await (
        await fetch(`${ctl.url}/v1/machines/local-host`, { headers: { cookie } })
      ).json()) as LocalHostStatus;
      assert.equal(status2.host?.containerEngine, "podman");
      assert.equal(status2.host?.wallMode, "container");
      assert.equal(status2.host?.machineId, customContainer2.machineId);
      assert.equal(status2.machine?.machineId, customContainer2.machineId);

      const optOutRes = await fetch(`${ctl.url}/v1/machines/local-host/configure`, {
        method: "POST",
        headers: ownerHdrs,
        body: JSON.stringify({ devices: ["cpu-0"], wall: "host" }),
      });
      assert.equal(optOutRes.status, 202);
      const optOutBody = (await optOutRes.json()) as { requestId: string };
      const optOutReq = JSON.parse(
        await readFile(join(reqDir, `${optOutBody.requestId}.json`), "utf8"),
      ) as Record<string, unknown>;
      assert.equal(optOutReq.wall, "host");

      // Custom local runner whose display name fails MACHINE_NAME_RE (e.g. contains spaces) must omit reqPayload.name
      const spacedLocal = await enrollMachine(
        client,
        "Lab GPU Box",
        [{ id: "cpu-0", kind: "cpu", name: "CPU", capabilities: ["cpu"] }],
        "wall-container",
      );
      await writeFile(
        join(dataDir, "local-host.json"),
        `${JSON.stringify(
          {
            hostname: "workstation-1",
            platform: "linux",
            arch: "x64",
            containerEngine: "podman",
            machineId: spacedLocal.machineId,
            devices: SAMPLE_LOCAL_HOST.devices,
          },
          null,
          2,
        )}\n`,
        "utf8",
      );
      await writeFile(
        join(dataDir, "local-host-constraints.json"),
        `${JSON.stringify({ allowedDevices: null })}\n`,
        "utf8",
      );
      const spacedRes = await fetch(`${ctl.url}/v1/machines/local-host/configure`, {
        method: "POST",
        headers: ownerHdrs,
        body: JSON.stringify({ devices: ["cpu-0"] }),
      });
      assert.equal(spacedRes.status, 202);
      const spacedBody = (await spacedRes.json()) as { requestId: string };
      const spacedReq = JSON.parse(
        await readFile(join(reqDir, `${spacedBody.requestId}.json`), "utf8"),
      ) as Record<string, unknown>;
      assert.equal(spacedReq.wall, "container");
      assert.equal(
        "name" in spacedReq,
        false,
        "names failing MACHINE_NAME_RE must be omitted so deploy/thermite falls back cleanly to hostname",
      );

      // Retire sameHostnameOther so no local machine is attached, then verify containerEngine: null -> host default
      await client.call("machines.retire", { machineId: sameHostnameOther.machineId });
      await writeFile(
        join(dataDir, "local-host.json"),
        `${JSON.stringify(
          {
            hostname: "workstation-1",
            platform: "linux",
            arch: "x64",
            containerEngine: null,
            devices: SAMPLE_LOCAL_HOST.devices,
          },
          null,
          2,
        )}\n`,
        "utf8",
      );
      const statusNoEngine = (await (
        await fetch(`${ctl.url}/v1/machines/local-host`, { headers: { cookie } })
      ).json()) as LocalHostStatus;
      assert.equal(statusNoEngine.host?.containerEngine, null);
      assert.equal(statusNoEngine.host?.wallMode, "host");
      const noEngineRes = await fetch(`${ctl.url}/v1/machines/local-host/configure`, {
        method: "POST",
        headers: ownerHdrs,
        body: JSON.stringify({}),
      });
      assert.equal(noEngineRes.status, 202);
      const noEngineBody = (await noEngineRes.json()) as { requestId: string };
      const noEngineReq = JSON.parse(
        await readFile(join(reqDir, `${noEngineBody.requestId}.json`), "utf8"),
      ) as Record<string, unknown>;
      assert.equal(noEngineReq.wall, "host");
    } finally {
      await ctl.close();
      await sql.end();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
