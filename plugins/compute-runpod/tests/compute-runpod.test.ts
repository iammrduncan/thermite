import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { createDoorExecutor } from "@thermite/core/api";
import { isThermiteError } from "@thermite/core/errors";
import { createPluginHost } from "@thermite/core/plugin";
import { createGrantFromProfile } from "@thermite/core/policy";
import {
  COMPUTE_RUNPOD_MANIFEST,
  createRunPodComputeDriver,
  createRunPodComputePlugin,
  RUNPOD_RUNNER_DOCKER_ARGS,
} from "../src/index.ts";

const OWNER_GRANT = createGrantFromProfile({
  id: "grant-runpod-owner",
  label: "runpod-owner",
  principalKind: "owner_session",
  profile: "owner",
  grantedBy: "owner",
});

type GqlBody = { query?: string; variables?: Record<string, unknown> };

async function readJson(req: IncomingMessage): Promise<GqlBody> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as GqlBody;
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function startMockRunPodApi(expectedKey: string) {
  let seq = 0;
  const activePods = new Map<string, Record<string, unknown>>();
  const bootstrapInputs: Record<string, unknown>[] = [];
  const terminatedIds: string[] = [];
  let forceBootstrapHttpErrorEcho: string | null = null;
  let forceTerminateAuthError = false;
  let forceRedirect = false;

  const server = createServer(async (req, res) => {
    if (forceRedirect) {
      res.writeHead(302, { location: "https://redirect.example/leak" });
      res.end();
      return;
    }
    const auth = req.headers.authorization;
    if (auth !== `Bearer ${expectedKey}`) {
      sendJson(res, 401, { errors: [{ message: `Invalid key ${auth ?? "none"}` }] });
      return;
    }
    const body = await readJson(req);
    const query = body.query ?? "";
    const vars = body.variables ?? {};

    if (query.includes("gpuTypes")) {
      sendJson(res, 200, {
        data: {
          gpuTypes: [
            {
              id: "NVIDIA RTX 4090",
              displayName: "RTX 4090",
              memoryInGb: 24,
              secureCloud: true,
              communityCloud: true,
              lowestPrice: { stockStatus: "High" },
            },
            {
              id: "NVIDIA H100 80GB HBM3",
              displayName: "H100 SXM",
              memoryInGb: 80,
              secureCloud: true,
              communityCloud: false,
              lowestPrice: { stockStatus: "Out" },
            },
            {
              id: "NVIDIA L40S",
              displayName: "L40S",
              memoryInGb: 48,
              secureCloud: false,
              communityCloud: true,
              lowestPrice: { stockStatus: "Medium" },
            },
          ],
        },
      });
      return;
    }

    if (query.includes("podFindAndDeployOnDemand")) {
      const input = (vars.input ?? {}) as Record<string, unknown>;
      seq += 1;
      const id = `rp-pod-${seq}`;
      activePods.set(id, input);
      sendJson(res, 200, {
        data: {
          podFindAndDeployOnDemand: {
            id,
            name: String(input.name ?? id),
            desiredStatus: "RUNNING",
          },
        },
      });
      return;
    }

    if (query.includes("podEditJob")) {
      const input = (vars.input ?? {}) as Record<string, unknown>;
      bootstrapInputs.push(input);
      if (forceBootstrapHttpErrorEcho) {
        const pad = "z".repeat(228);
        res.writeHead(500, { "content-type": "text/plain" });
        res.end(`${pad}${forceBootstrapHttpErrorEcho} ${expectedKey}`);
        return;
      }
      sendJson(res, 200, { data: { podEditJob: { id: String(input.podId ?? "") } } });
      return;
    }

    if (query.includes("podTerminate")) {
      if (forceTerminateAuthError) {
        sendJson(res, 200, { errors: [{ message: "API key not found" }] });
        return;
      }
      const input = (vars.input ?? {}) as Record<string, unknown>;
      const podId = String(input.podId ?? "");
      if (!activePods.has(podId)) {
        sendJson(res, 200, { errors: [{ message: `Pod ${podId} already terminated` }] });
        return;
      }
      activePods.delete(podId);
      terminatedIds.push(podId);
      sendJson(res, 200, { data: { podTerminate: null } });
      return;
    }

    sendJson(res, 400, { errors: [{ message: "Unknown GraphQL operation" }] });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    apiUrl: `http://127.0.0.1:${port}/graphql`,
    activePods,
    bootstrapInputs,
    terminatedIds,
    setForceBootstrapHttpErrorEcho: (v: string | null) => {
      forceBootstrapHttpErrorEcho = v;
    },
    setForceTerminateAuthError: (v: boolean) => {
      forceTerminateAuthError = v;
    },
    setForceRedirect: (v: boolean) => {
      forceRedirect = v;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test("compute-runpod loads via PluginHost, waits for async wall probe without destroying healthy pods, ignores pre-existing/retired machines, and terminates idempotently", async (t) => {
  const apiKey = "rp-apikey-synthetic-77c3";
  const joinToken = "join-tok-runpod-synthetic-33a1";
  const mock = await startMockRunPodApi(apiKey);
  t.after(() => mock.close());

  let listPolls = 0;
  let activePodId = "";
  const door = createDoorExecutor({
    handlers: {
      "machines.list": async () => {
        listPolls += 1;
        const machines: {
          machineId: string;
          name: string;
          status: "online" | "retired";
          wallPlugin: string;
          wallVersion: string;
          wallPassed: boolean;
          devices: never[];
        }[] = [
          // Pre-existing retired/online machines sharing label or old id must NEVER match
          {
            machineId: "mach-rp-old-retired",
            name: "rp-gpu-01",
            status: "retired",
            wallPlugin: "wall-container",
            wallVersion: "1.0.0",
            wallPassed: true,
            devices: [],
          },
          {
            machineId: "mach-rp-preexisting",
            name: activePodId || "unrelated",
            status: "online",
            wallPlugin: "wall-container",
            wallVersion: "1.0.0",
            wallPassed: true,
            devices: [],
          },
        ];
        // Poll 1 = snapshot; Polls 2-3 = newly enrolled with wallPassed: false; Poll 4 = wallPassed: true
        if (listPolls >= 2 && activePodId) {
          machines.push({
            machineId: "mach-rp-new-001",
            name: activePodId,
            status: "online",
            wallPlugin: "wall-container",
            wallVersion: "1.0.0",
            wallPassed: listPolls >= 4,
            devices: [],
          });
        }
        return { machines };
      },
    },
    installedPluginPrefixes: ["compute-runpod"],
  });
  const secretMap = new Map<string, string>([["runpod_api_key", apiKey]]);
  const host = createPluginHost({
    thermiteVersion: "1.0.0",
    callAction: async (name, input, grant) =>
      door.execute(name, input, {
        principalId: "plugin:compute-runpod",
        grant: grant ?? OWNER_GRANT,
        nowMs: Date.now(),
      }),
    registerPluginActions: (p, b) => door.registerPluginActions(p, b),
    unregisterPluginActions: (p) => door.unregisterPluginActions(p),
  });
  const plugin = createRunPodComputePlugin();
  await host.load({
    manifest: plugin.manifest,
    setup: plugin.setup,
    pluginGrant: OWNER_GRANT,
    settings: {
      apiUrl: mock.apiUrl,
      cloudType: "SECURE",
      gpuCount: "2",
      pollIntervalMs: "5",
      enrollTimeoutMs: "2000",
    },
    secrets: {
      get: async (k) => secretMap.get(k) ?? null,
      set: async (k, v) => {
        if (v === null) secretMap.delete(k);
        else secretMap.set(k, v);
      },
    },
  });

  const compute = host.computes.get(COMPUTE_RUNPOD_MANIFEST.name);
  assert.ok(compute);

  // 1. Discover GPU types
  const targets = await compute.discover();
  assert.deepEqual(targets, [
    { id: "NVIDIA RTX 4090", label: "RTX 4090 (24 GB VRAM)", kind: "runpod", available: true },
    {
      id: "NVIDIA H100 80GB HBM3",
      label: "H100 SXM (80 GB VRAM)",
      kind: "runpod",
      available: false,
    },
    { id: "NVIDIA L40S", label: "L40S (48 GB VRAM)", kind: "runpod", available: false },
  ]);

  const doorRes = (await door.execute(
    "compute-runpod.discover",
    {},
    { principalId: "owner-1", grant: OWNER_GRANT, nowMs: Date.now() },
  )) as { targets: unknown[] };
  assert.equal(doorRes.targets.length, 3);

  // 2. Provision verifies WSS fallback env & zero inbound ports
  const inst = await compute.provision({ targetId: "NVIDIA RTX 4090", label: "rp-gpu-01" });
  activePodId = inst.instanceId;
  assert.equal(inst.instanceId, "rp-pod-1");
  assert.equal(inst.targetId, "NVIDIA RTX 4090");
  assert.equal(inst.status, "running");

  const deployed = mock.activePods.get("rp-pod-1");
  assert.ok(deployed);
  assert.equal(
    COMPUTE_RUNPOD_MANIFEST.extensions["com.usethermite"].settings?.find(
      (s) => s.name === "defaultImage",
    )?.default,
    "ghcr.io/iammrduncan/thermite",
  );
  assert.equal(deployed.imageName, "ghcr.io/iammrduncan/thermite");
  assert.equal(
    RUNPOD_RUNNER_DOCKER_ARGS,
    "node --experimental-strip-types --disable-warning=ExperimentalWarning packages/runner/src/bin.ts --auto-join --wall host",
  );
  assert.equal(deployed.dockerArgs, RUNPOD_RUNNER_DOCKER_ARGS);
  assert.equal(deployed.cloudType, "SECURE");
  assert.equal(deployed.gpuCount, 2);
  assert.equal(deployed.ports, "");
  const envArr = deployed.env as { key: string; value: string }[];
  assert.ok(envArr.some((e) => e.key === "THERMITE_NATS_PREFER_WS" && e.value === "1"));
  assert.equal(
    envArr.some((e) => e.key === "THERMITE_NATS_LEAF_MODE"),
    false,
    "dead THERMITE_NATS_LEAF_MODE env var must not be emitted",
  );

  // 3. Enroll binds THERMITE_RUNNER_NAME to unique instanceId, passes runner dockerArgs, and waits for async wallPassed: true
  const enrolled = await compute.enroll(inst.instanceId, joinToken, "https://control.example:8443");
  assert.deepEqual(enrolled, { machineId: "mach-rp-new-001" });
  assert.ok(listPolls >= 4, "must keep polling while async wall probe transitions false -> true");
  assert.equal(mock.activePods.has("rp-pod-1"), true, "healthy pod must NOT be destroyed");
  assert.equal(mock.bootstrapInputs[0]?.dockerArgs, RUNPOD_RUNNER_DOCKER_ARGS);
  const bootEnv = (mock.bootstrapInputs[0]?.env ?? []) as { key: string; value: string }[];
  assert.ok(bootEnv.some((e) => e.key === "THERMITE_RUNNER_NAME" && e.value === "rp-pod-1"));
  assert.ok(bootEnv.some((e) => e.key === "THERMITE_JOIN_TOKEN" && e.value === joinToken));
  assert.ok(
    bootEnv.some(
      (e) => e.key === "THERMITE_WS_FALLBACK_URL" && e.value === "wss://control.example:8443/nats",
    ),
  );
  assert.equal(
    bootEnv.some((e) => e.key === "THERMITE_NATS_LEAF_MODE"),
    false,
  );

  // 4. Terminate + idempotent second call
  await compute.terminate(inst.instanceId);
  assert.deepEqual(mock.terminatedIds, ["rp-pod-1"]);
  await compute.terminate(inst.instanceId);
  assert.deepEqual(mock.terminatedIds, ["rp-pod-1"]);

  await host.unload(COMPUTE_RUNPOD_MANIFEST.name);
});

test("compute-runpod auto-terminates on wall/timeout/error, scrubs before slicing, and never swallows auth errors on terminate", async (t) => {
  const apiKey = "rp-apikey-secret-99d4";
  const joinToken = "join-SUPERSCRUB-rp-88e5";
  const prefix = joinToken.slice(0, 12);
  const mock = await startMockRunPodApi(apiKey);
  t.after(() => mock.close());

  // 1. Wall proof fails -> FORBIDDEN + pod auto-terminated
  const driverWallFail = createRunPodComputeDriver({
    apiUrl: mock.apiUrl,
    apiKey,
    pollIntervalMs: 5,
    enrollTimeoutMs: 500,
    waitForMachine: async () => ({ machineId: "mach-rp-bad", wallPassed: false }),
  });
  const inst1 = await driverWallFail.provision({ targetId: "NVIDIA RTX 4090" });
  await assert.rejects(
    () => driverWallFail.enroll(inst1.instanceId, joinToken, "https://control.example"),
    (err: unknown) => isThermiteError(err) && err.code === "FORBIDDEN",
  );
  assert.equal(mock.activePods.has(inst1.instanceId), false);
  assert.ok(mock.terminatedIds.includes(inst1.instanceId));

  // 2. Timeout waiting for enrollment -> INTERNAL + pod auto-terminated
  const driverTimeout = createRunPodComputeDriver({
    apiUrl: mock.apiUrl,
    apiKey,
    pollIntervalMs: 5,
    enrollTimeoutMs: 25,
    listMachines: async () => [],
  });
  const inst2 = await driverTimeout.provision({ targetId: "NVIDIA RTX 4090" });
  await assert.rejects(
    () => driverTimeout.enroll(inst2.instanceId, joinToken, "https://control.example"),
    (err: unknown) => isThermiteError(err) && err.message.includes("Timed out"),
  );
  assert.equal(mock.activePods.has(inst2.instanceId), false);

  // 3. HTTP 500 error with joinToken straddling byte 240 -> scrub BEFORE slice hides even prefix!
  mock.setForceBootstrapHttpErrorEcho(joinToken);
  const inst3 = await driverWallFail.provision({ targetId: "NVIDIA RTX 4090" });
  await assert.rejects(
    () => driverWallFail.enroll(inst3.instanceId, joinToken, "https://control.example"),
    (err: unknown) => {
      assert.ok(isThermiteError(err));
      assert.equal(err.message.includes(prefix), false, "must scrub before slicing at 240");
      assert.equal(err.message.includes(apiKey), false);
      assert.ok(err.message.includes("[redacted]"));
      return true;
    },
  );
  assert.equal(mock.activePods.has(inst3.instanceId), false);

  // 4. "API key not found" during terminate() must NOT be swallowed by isPodGoneMessage!
  mock.setForceBootstrapHttpErrorEcho(null);
  const inst4 = await driverWallFail.provision({ targetId: "NVIDIA RTX 4090" });
  mock.setForceTerminateAuthError(true);
  await assert.rejects(
    () => driverWallFail.terminate(inst4.instanceId),
    (err: unknown) => isThermiteError(err) && err.message.includes("API key not found"),
  );
  assert.equal(mock.activePods.has(inst4.instanceId), true, "pod stays tracked when auth fails");

  // 5. Redirect rejected
  mock.setForceTerminateAuthError(false);
  mock.setForceRedirect(true);
  await assert.rejects(
    () => driverWallFail.discover(),
    (err: unknown) => isThermiteError(err) && err.message.includes("redirect"),
  );
});

test("compute-runpod fails closed on missing API key, remote cleartext http://, query/fragment URLs, and invalid config", async () => {
  for (const badApi of [
    "http://api.runpod.example/graphql",
    "https://api.runpod.example/graphql?api_key=abc",
    "https://api.runpod.example/graphql#frag",
    "https://user:pass@api.runpod.example/graphql",
  ]) {
    assert.throws(
      () => createRunPodComputeDriver({ apiUrl: badApi }),
      (err: unknown) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
      `expected VALIDATION_ERROR for apiUrl ${badApi}`,
    );
  }
  const noKey = createRunPodComputeDriver({ apiUrl: "http://127.0.0.1:9/graphql" });
  await assert.rejects(
    () => noKey.discover(),
    (err: unknown) => isThermiteError(err) && err.code === "UNAUTHORIZED",
  );
  assert.throws(
    () => createRunPodComputeDriver({ gpuCount: 0 }),
    (err: unknown) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
  );
  assert.throws(
    () => createRunPodComputeDriver({ defaultImage: "bad image; id" }),
    (err: unknown) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
  );
  await assert.rejects(
    () => noKey.terminate("../evil"),
    (err: unknown) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
  );
});

test("compute-runpod deliverBootstrap receives runner dockerArgs and preserves controlUrl base paths in wsFallbackUrl", async (t) => {
  const apiKey = "rp-apikey-synthetic-path-12b4";
  const joinToken = "join-tok-runpod-path-55c6";
  const mock = await startMockRunPodApi(apiKey);
  t.after(() => mock.close());

  const delivered: Record<string, unknown>[] = [];
  const driver = createRunPodComputeDriver({
    apiUrl: mock.apiUrl,
    apiKey,
    deliverBootstrap: async (payload) => {
      delivered.push({ ...payload });
    },
    waitForMachine: async () => ({ machineId: "mach-rp-subpath", wallPassed: true }),
  });

  const inst = await driver.provision({ targetId: "NVIDIA RTX 4090" });
  const enrolled = await driver.enroll(
    inst.instanceId,
    joinToken,
    "https://control.example:8443/thermite/",
  );
  assert.deepEqual(enrolled, { machineId: "mach-rp-subpath" });
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0]?.dockerArgs, RUNPOD_RUNNER_DOCKER_ARGS);
  assert.equal(delivered[0]?.controlUrl, "https://control.example:8443/thermite");
  assert.equal(delivered[0]?.wsFallbackUrl, "wss://control.example:8443/thermite/nats");
  assert.equal(delivered[0]?.runnerName, inst.instanceId);
});

test("compute-runpod.provision supports immediate joinToken+controlUrl boot env and compute-runpod.enroll Door action", async (t) => {
  const apiKey = "rp-apikey-synthetic-enroll-77e8";
  const joinToken = "join-tok-runpod-direct-99f1";
  const mock = await startMockRunPodApi(apiKey);
  t.after(() => mock.close());

  const door = createDoorExecutor({
    handlers: {},
    installedPluginPrefixes: ["compute-runpod"],
  });
  const secrets = new Map<string, string>([["runpod_api_key", apiKey]]);
  const host = createPluginHost({
    thermiteVersion: "1.0.0",
    callAction: async (name, input, grant) =>
      door.execute(name, input, {
        principalId: "plugin:compute-runpod",
        grant: grant ?? OWNER_GRANT,
        nowMs: Date.now(),
      }),
    registerPluginActions: (p, b) => door.registerPluginActions(p, b),
    unregisterPluginActions: (p) => door.unregisterPluginActions(p),
  });

  const plugin = createRunPodComputePlugin({
    apiUrl: mock.apiUrl,
    waitForMachine: async (inSpec) => ({
      machineId: `mach-${inSpec.instanceId}`,
      wallPassed: true,
    }),
  });
  await host.load({
    manifest: plugin.manifest,
    setup: plugin.setup,
    pluginGrant: OWNER_GRANT,
    settings: { controlUrl: "https://control.example:8443/sub" },
    secrets: {
      get: async (k) => secrets.get(k) ?? null,
      set: async (k, v) => {
        if (v === null) secrets.delete(k);
        else secrets.set(k, v);
      },
    },
  });
  const ctx = { principalId: "owner-1", grant: OWNER_GRANT, nowMs: Date.now() };

  // 1. Direct provision with joinToken injects THERMITE_CONTROL_URL, THERMITE_WS_FALLBACK_URL, and THERMITE_JOIN_TOKEN on boot
  const directProv = (await door.execute(
    "compute-runpod.provision",
    { targetId: "NVIDIA RTX 4090", label: "rp-direct-01", joinToken },
    ctx,
  )) as { instanceId: string; targetId: string; status: string };
  const directPod = mock.activePods.get(directProv.instanceId);
  assert.ok(directPod);
  assert.equal(directPod.dockerArgs, RUNPOD_RUNNER_DOCKER_ARGS);
  const directEnv = directPod.env as { key: string; value: string }[];
  assert.ok(
    directEnv.some(
      (e) => e.key === "THERMITE_CONTROL_URL" && e.value === "https://control.example:8443/sub",
    ),
  );
  assert.ok(
    directEnv.some(
      (e) =>
        e.key === "THERMITE_WS_FALLBACK_URL" && e.value === "wss://control.example:8443/sub/nats",
    ),
  );
  assert.ok(directEnv.some((e) => e.key === "THERMITE_JOIN_TOKEN" && e.value === joinToken));

  // 2. controlUrl without joinToken fails validation instead of silently ignoring controlUrl
  await assert.rejects(
    () =>
      door.execute(
        "compute-runpod.provision",
        { targetId: "NVIDIA RTX 4090", controlUrl: "https://control.example:8443" },
        ctx,
      ),
    (e: unknown) => isThermiteError(e) && e.code === "VALIDATION_ERROR",
  );

  // 3. Two-step provision -> compute-runpod.enroll uses default plugin controlUrl setting and verifies wall proof
  const twoStepProv = (await door.execute(
    "compute-runpod.provision",
    { targetId: "NVIDIA RTX 4090", label: "rp-twostep-01" },
    ctx,
  )) as { instanceId: string };
  const enrolled = (await door.execute(
    "compute-runpod.enroll",
    { instanceId: twoStepProv.instanceId, joinToken },
    ctx,
  )) as { machineId: string };
  assert.equal(enrolled.machineId, `mach-${twoStepProv.instanceId}`);
  const bootEnv = (mock.bootstrapInputs[0]?.env ?? []) as { key: string; value: string }[];
  assert.ok(
    bootEnv.some(
      (e) =>
        e.key === "THERMITE_WS_FALLBACK_URL" && e.value === "wss://control.example:8443/sub/nats",
    ),
  );

  await host.unload(COMPUTE_RUNPOD_MANIFEST.name);
});
