import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { createDoorExecutor } from "@thermite/core/api";
import { isThermiteError } from "@thermite/core/errors";
import { createPluginHost } from "@thermite/core/plugin";
import { createGrantFromProfile } from "@thermite/core/policy";
import {
  buildRunnerPodManifest,
  COMPUTE_K8S_MANIFEST,
  createK8sComputeDriver,
  createK8sComputePlugin,
  type K8sPodManifest,
} from "../src/index.ts";

const OWNER_GRANT = createGrantFromProfile({
  id: "grant-k8s-owner",
  label: "k8s-owner",
  principalKind: "owner_session",
  profile: "owner",
  grantedBy: "owner",
});

type StoredSecret = {
  metadata: { name: string; namespace: string; labels?: Record<string, string> };
  stringData: Record<string, string>;
};

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? JSON.parse(raw) : null;
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function startMockK8sApi(expectedToken: string) {
  const pods = new Map<string, { manifest: K8sPodManifest; polls: number; phase: string }>();
  const secrets = new Map<string, StoredSecret>();
  const createdSecrets: StoredSecret[] = [];
  const createOrder: string[] = [];
  const deletedSecrets: string[] = [];
  const deletedPods: string[] = [];
  let forcePodPhase: "Failed" | "Succeeded" | null = null;
  let forceSecretErrorEcho: string | null = null;
  let forceSecretBadJsonAfterCommit = false;
  let forceRedirect = false;

  const nodes = [
    {
      status: {
        allocatable: { cpu: "8", "nvidia.com/gpu": "2" },
        conditions: [{ type: "Ready", status: "True" }],
      },
    },
    {
      status: {
        allocatable: { cpu: "16000m", "amd.com/gpu": "4" },
        conditions: [{ type: "Ready", status: "True" }],
      },
    },
    {
      spec: { unschedulable: true },
      status: {
        allocatable: { cpu: "32", "nvidia.com/gpu": "8" },
        conditions: [{ type: "Ready", status: "True" }],
      },
    },
  ];

  const server = createServer(async (req, res) => {
    if (forceRedirect) {
      res.writeHead(302, { location: "https://redirect.example/evil" });
      res.end();
      return;
    }
    const auth = req.headers.authorization;
    if (auth !== `Bearer ${expectedToken}`) {
      sendJson(res, 401, { message: `Unauthorized token: ${auth ?? "none"}` });
      return;
    }
    const method = req.method ?? "GET";
    const url = req.url ?? "/";

    if (method === "GET" && url === "/api/v1/nodes") {
      sendJson(res, 200, { items: nodes });
      return;
    }

    const podListMatch = /^\/api\/v1\/namespaces\/([^/]+)\/pods$/.exec(url);
    if (method === "POST" && podListMatch) {
      const body = (await readJsonBody(req)) as K8sPodManifest;
      pods.set(body.metadata.name, { manifest: body, polls: 0, phase: "Pending" });
      createOrder.push(`pod:${body.metadata.name}`);
      sendJson(res, 201, body);
      return;
    }

    const podItemMatch = /^\/api\/v1\/namespaces\/([^/]+)\/pods\/([^/]+)$/.exec(url);
    if (podItemMatch) {
      const podName = podItemMatch[2] ?? "";
      if (method === "GET") {
        const entry = pods.get(podName);
        if (!entry) {
          sendJson(res, 404, { message: "pod not found" });
          return;
        }
        entry.polls += 1;
        if (forcePodPhase) {
          sendJson(res, 200, {
            status: { phase: forcePodPhase, message: `exit with ${expectedToken}` },
          });
          return;
        }
        if (entry.polls >= 2) {
          entry.phase = "Running";
          sendJson(res, 200, {
            status: { phase: "Running", conditions: [{ type: "Ready", status: "True" }] },
          });
          return;
        }
        sendJson(res, 200, { status: { phase: "Pending", conditions: [] } });
        return;
      }
      if (method === "DELETE") {
        if (!pods.has(podName)) {
          sendJson(res, 404, { message: "pod not found" });
          return;
        }
        pods.delete(podName);
        deletedPods.push(podName);
        sendJson(res, 200, { status: "Success" });
        return;
      }
    }

    const secretListMatch = /^\/api\/v1\/namespaces\/([^/]+)\/secrets$/.exec(url);
    if (method === "POST" && secretListMatch) {
      const body = (await readJsonBody(req)) as StoredSecret;
      if (forceSecretErrorEcho) {
        const pad = "x".repeat(228);
        res.writeHead(500, { "content-type": "text/plain" });
        res.end(`${pad}${forceSecretErrorEcho} ${expectedToken}`);
        return;
      }
      secrets.set(body.metadata.name, body);
      createdSecrets.push(body);
      createOrder.push(`secret:${body.metadata.name}`);
      if (forceSecretBadJsonAfterCommit) {
        res.writeHead(201, { "content-type": "application/json" });
        res.end("{not-valid-json");
        return;
      }
      sendJson(res, 201, body);
      return;
    }

    const secretItemMatch = /^\/api\/v1\/namespaces\/([^/]+)\/secrets\/([^/]+)$/.exec(url);
    if (secretItemMatch && method === "DELETE") {
      const secName = secretItemMatch[2] ?? "";
      if (!secrets.has(secName)) {
        sendJson(res, 404, { message: "secret not found" });
        return;
      }
      secrets.delete(secName);
      deletedSecrets.push(secName);
      sendJson(res, 200, { status: "Success" });
      return;
    }

    sendJson(res, 404, { message: `Unhandled ${method} ${url}` });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    pods,
    secrets,
    createdSecrets,
    createOrder,
    deletedSecrets,
    deletedPods,
    setForcePodPhase: (v: "Failed" | "Succeeded" | null) => {
      forcePodPhase = v;
    },
    setForceSecretErrorEcho: (v: string | null) => {
      forceSecretErrorEcho = v;
    },
    setForceSecretBadJsonAfterCommit: (v: boolean) => {
      forceSecretBadJsonAfterCommit = v;
    },
    setForceRedirect: (v: boolean) => {
      forceRedirect = v;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test("compute-k8s discovers pools, creates Secret BEFORE hardened Pod, waits for async wall probe while ignoring pre-existing/retired machines, and deletes ephemeral Secret", async (t) => {
  const k8sToken = "k8s-sa-token-synthetic-44b1";
  const joinToken = "join-tok-k8s-synthetic-88c2";
  const mock = await startMockK8sApi(k8sToken);
  t.after(() => mock.close());

  let listPolls = 0;
  let activeInstanceId = "";
  const door = createDoorExecutor({
    handlers: {
      "machines.list": async () => {
        listPolls += 1;
        const machines: {
          machineId: string;
          name: string;
          status: "online" | "retired" | "offline";
          wallPlugin: string;
          wallVersion: string;
          wallPassed: boolean;
          devices: never[];
        }[] = [
          // Pre-existing retired/online machines with same label must NEVER match
          {
            machineId: "mach-old-retired",
            name: "k8s-gpu-runner-1",
            status: "retired",
            wallPlugin: "wall-container",
            wallVersion: "1.0.0",
            wallPassed: true,
            devices: [],
          },
          {
            machineId: "mach-old-preexisting",
            name: activeInstanceId || "unrelated",
            status: "online",
            wallPlugin: "wall-container",
            wallVersion: "1.0.0",
            wallPassed: true,
            devices: [],
          },
        ];
        // Poll 1 = pre-enrollment snapshot; Polls 2-3 = newly enrolled with wallPassed: false (async probe pending); Poll 4 = wallPassed: true!
        if (listPolls >= 2 && activeInstanceId) {
          machines.push({
            machineId: "mach-k8s-new-001",
            name: activeInstanceId,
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
    installedPluginPrefixes: ["compute-k8s"],
  });
  const secretMap = new Map<string, string>([["k8s_token", k8sToken]]);
  const host = createPluginHost({
    thermiteVersion: "1.0.0",
    callAction: async (name, input, grant) =>
      door.execute(name, input, {
        principalId: "plugin:compute-k8s",
        grant: grant ?? OWNER_GRANT,
        nowMs: Date.now(),
      }),
    registerPluginActions: (p, b) => door.registerPluginActions(p, b),
    unregisterPluginActions: (p) => door.unregisterPluginActions(p),
  });
  const plugin = createK8sComputePlugin();
  await host.load({
    manifest: plugin.manifest,
    setup: plugin.setup,
    pluginGrant: OWNER_GRANT,
    settings: {
      apiServer: mock.baseUrl,
      namespace: "thermite-ci",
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

  const compute = host.computes.get(COMPUTE_K8S_MANIFEST.name);
  assert.ok(compute);

  // 1. Discover summarizes NVIDIA + AMD + CPU pools
  const targets = await compute.discover();
  assert.equal(targets.length, 3);
  const nv = targets.find((x) => x.id === "k8s-nvidia-gpu");
  const amd = targets.find((x) => x.id === "k8s-amd-gpu");
  const cpu = targets.find((x) => x.id === "k8s-cpu");
  assert.ok(nv?.available && nv.kind === "k8s" && nv.label.includes("2 ready"));
  assert.ok(amd?.available && amd.kind === "k8s" && amd.label.includes("4 ready"));
  assert.ok(cpu?.available && cpu.kind === "k8s" && cpu.label.includes("24 cores"));

  // 2. Provision reserves instance; Secret is created BEFORE Pod during enroll
  const inst = await compute.provision({
    targetId: "k8s-nvidia-gpu",
    label: "k8s-gpu-runner-1",
    image: "ghcr.io/usethermite/thermite-runner:1.0.0",
  });
  activeInstanceId = inst.instanceId;
  assert.equal(inst.status, "pending");
  assert.equal(inst.targetId, "k8s-nvidia-gpu");

  // 3. Enroll creates Secret FIRST, then Pod, keeps polling until wallPassed becomes true, then deletes Secret
  const enrolled = await compute.enroll(inst.instanceId, joinToken, "https://control.example:8443");
  assert.deepEqual(enrolled, { machineId: "mach-k8s-new-001" });
  assert.ok(listPolls >= 4, "must keep polling while async wall probe transitions false -> true");
  assert.deepEqual(mock.createOrder, [`secret:${inst.instanceId}-join`, `pod:${inst.instanceId}`]);

  const created = mock.pods.get(inst.instanceId);
  assert.ok(created);
  const pod = created.manifest;
  assert.equal(pod.metadata.namespace, "thermite-ci");
  assert.equal(pod.metadata.labels["app.kubernetes.io/managed-by"], "thermite");
  assert.equal(pod.metadata.labels["thermite.instance-id"], inst.instanceId);
  assert.equal(pod.metadata.labels["thermite.label"], "k8s-gpu-runner-1");
  assert.equal(pod.spec.automountServiceAccountToken, false);
  const container = pod.spec.containers[0];
  assert.equal(container.securityContext.runAsNonRoot, true);
  assert.equal(container.securityContext.allowPrivilegeEscalation, false);
  assert.equal(container.securityContext.readOnlyRootFilesystem, true);
  assert.deepEqual(container.securityContext.capabilities.drop, ["ALL"]);
  assert.equal(container.resources.limits["nvidia.com/gpu"], "1");
  assert.ok(pod.spec.volumes.some((v) => v.name === "scratch" && "emptyDir" in v));

  // Runner name bound strictly to unique instanceId, join token strictly via secretKeyRef
  const nameEnv = container.env.find((e) => e.name === "THERMITE_RUNNER_NAME");
  assert.equal(nameEnv?.value, inst.instanceId);
  const tokEnv = container.env.find((e) => e.name === "THERMITE_JOIN_TOKEN");
  assert.equal(tokEnv?.value, undefined);
  assert.deepEqual(tokEnv?.valueFrom, {
    secretKeyRef: { name: `${inst.instanceId}-join`, key: "THERMITE_JOIN_TOKEN" },
  });
  assert.equal(JSON.stringify(pod).includes(joinToken), false);

  const createdSec = mock.createdSecrets[0];
  assert.ok(createdSec);
  assert.equal(createdSec.stringData.THERMITE_JOIN_TOKEN, joinToken);
  assert.equal(createdSec.stringData.THERMITE_CONTROL_URL, "https://control.example:8443");
  assert.equal(createdSec.stringData.THERMITE_WS_FALLBACK_URL, "wss://control.example:8443/nats");
  assert.equal(mock.secrets.size, 0, "ephemeral join Secret must be deleted after enroll");
  assert.ok(mock.deletedSecrets.includes(`${inst.instanceId}-join`));

  const doorTargets = (await door.execute(
    "compute-k8s.discover",
    {},
    { principalId: "owner-1", grant: OWNER_GRANT, nowMs: Date.now() },
  )) as { targets: unknown[] };
  assert.equal(doorTargets.targets.length, 3);

  // 4. Terminate deletes Pod + Secret and is idempotent on 404
  await compute.terminate(inst.instanceId);
  assert.equal(mock.pods.size, 0);
  assert.ok(mock.deletedPods.includes(inst.instanceId));
  await compute.terminate(inst.instanceId);

  await host.unload(COMPUTE_K8S_MANIFEST.name);
});

test("compute-k8s deletes BOTH Pod and Secret on wall failure, pod Failed/Succeeded, and post-commit Secret error; scrubs before slicing", async (t) => {
  const k8sToken = "k8s-sa-token-secret-77e1";
  const joinToken = "join-SUPERSCRUB-k8s-55f9";
  const prefix = joinToken.slice(0, 12);
  const mock = await startMockK8sApi(k8sToken);
  t.after(() => mock.close());

  const driver = createK8sComputeDriver({
    apiServer: mock.baseUrl,
    namespace: "thermite",
    token: k8sToken,
    pollIntervalMs: 5,
    enrollTimeoutMs: 1000,
    waitForMachine: async () => ({ machineId: "mach-bad", wallPassed: false }),
  });

  // 1. Wall failure -> FORBIDDEN + BOTH Pod AND Secret deleted!
  const inst1 = await driver.provision({ targetId: "k8s-cpu" });
  await assert.rejects(
    () => driver.enroll(inst1.instanceId, joinToken, "https://control.example"),
    (err: unknown) => isThermiteError(err) && err.code === "FORBIDDEN",
  );
  assert.equal(mock.secrets.size, 0, "Secret must be deleted on wall failure");
  assert.equal(mock.pods.size, 0, "Pod must be deleted on wall failure (no GPU quota leak)");
  assert.ok(mock.deletedPods.includes(inst1.instanceId));

  // 2. Pod Succeeded prematurely -> fails fast + deletes Pod & Secret + scrubs token
  mock.setForcePodPhase("Succeeded");
  const inst2 = await driver.provision({ targetId: "k8s-cpu" });
  await assert.rejects(
    () => driver.enroll(inst2.instanceId, joinToken, "https://control.example"),
    (err: unknown) => {
      assert.ok(isThermiteError(err));
      assert.ok(err.message.includes("Succeeded"));
      assert.equal(err.message.includes(k8sToken), false);
      return true;
    },
  );
  assert.equal(mock.secrets.size, 0);
  assert.equal(mock.pods.size, 0);

  // 3. Post-commit error on POST /secrets (201 invalid JSON) -> Secret STILL cleaned up in finally!
  mock.setForcePodPhase(null);
  mock.setForceSecretBadJsonAfterCommit(true);
  const inst3 = await driver.provision({ targetId: "k8s-cpu" });
  await assert.rejects(
    () => driver.enroll(inst3.instanceId, joinToken, "https://control.example"),
    (err: unknown) => isThermiteError(err) && err.code === "INTERNAL",
  );
  assert.equal(mock.secrets.size, 0, "post-commit Secret must still be deleted in finally");
  assert.ok(mock.deletedSecrets.includes(`${inst3.instanceId}-join`));

  // 4. Secret API error with token straddling byte 240 -> scrub-before-slice hides even prefix!
  mock.setForceSecretBadJsonAfterCommit(false);
  mock.setForceSecretErrorEcho(joinToken);
  const inst4 = await driver.provision({ targetId: "k8s-cpu" });
  await assert.rejects(
    () => driver.enroll(inst4.instanceId, joinToken, "https://control.example"),
    (err: unknown) => {
      assert.ok(isThermiteError(err));
      assert.equal(err.message.includes(prefix), false, "must scrub before slicing at 240");
      assert.equal(err.message.includes(k8sToken), false);
      assert.ok(err.message.includes("[redacted]"));
      return true;
    },
  );

  // 5. HTTP 302 redirect rejected
  mock.setForceSecretErrorEcho(null);
  mock.setForceRedirect(true);
  await assert.rejects(
    () => driver.discover(),
    (err: unknown) => isThermiteError(err) && err.message.includes("redirect"),
  );
});

test("compute-k8s rejects remote cleartext http://, query/fragment URLs, bad namespace/image, and missing k8s_token", async () => {
  for (const badApi of [
    "http://k8s.example:6443",
    "https://k8s.example?foo=bar",
    "https://k8s.example#frag",
    "https://user:pass@k8s.example",
  ]) {
    assert.throws(
      () => createK8sComputeDriver({ apiServer: badApi }),
      (err: unknown) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
      `expected VALIDATION_ERROR for apiServer ${badApi}`,
    );
  }
  assert.throws(
    () => createK8sComputeDriver({ namespace: "Bad_Namespace" }),
    (err: unknown) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
  );
  assert.throws(
    () =>
      buildRunnerPodManifest({
        podName: "runner-1",
        secretName: "runner-1-join",
        namespace: "thermite",
        image: "bad image; rm -rf /",
        targetId: "k8s-cpu",
      }),
    (err: unknown) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
  );

  const noToken = createK8sComputeDriver({
    apiServer: "http://127.0.0.1:9",
    namespace: "thermite",
  });
  await assert.rejects(
    () => noToken.discover(),
    (err: unknown) => isThermiteError(err) && err.code === "UNAUTHORIZED",
  );
  await assert.rejects(
    () => noToken.terminate("../kube-system"),
    (err: unknown) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
  );
});
