import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createUser, fromSeed } from "@nats-io/nkeys";
import { WebSocketServer } from "ws";
import {
  createBuiltinDevicePlugins,
  createHostTestWallPlugin,
  createNatsRunnerBus,
  createRunnerWorker,
  joinMachine,
  type PulledJob,
  type RunnerBus,
  type RunnerDevicePlugin,
  type RunnerLiveChunk,
  renderLaunchdPlist,
  renderSystemdUnit,
  resolveRunnerWsFallbackUrl,
  writeServiceFile,
} from "../src/index.ts";

type FakeControlState = {
  token: string;
  consumed: boolean;
  preflightCalls: number;
  enrollCalls: number;
  seenBodies: string[];
  enrolledPublicKey?: string;
};

async function startFakeJoinServer(state: FakeControlState) {
  const srv = createServer(async (req: IncomingMessage, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    const raw = Buffer.concat(chunks).toString("utf8");
    if (raw) state.seenBodies.push(raw);
    const json = (code: number, data: unknown) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (req.method === "GET" && req.url === "/v1/health") {
      return json(200, {
        ok: true,
        natsUrl: "tls://127.0.0.1:4222",
        wsFallbackUrl: "wss://control.example.test/nats",
        busCaPem: "-----BEGIN CERTIFICATE-----\nTESTCA\n-----END CERTIFICATE-----\n",
      });
    }
    if (req.method === "POST" && req.url === "/v1/machines/preflight") {
      state.preflightCalls += 1;
      const body = JSON.parse(raw) as { token?: string };
      if (body.token !== state.token || state.consumed) {
        return json(401, { error: { code: "UNAUTHORIZED", message: "invalid token" } });
      }
      return json(200, { valid: true, label: "lab-box", expiresAt: "2030-01-01T00:00:00Z" });
    }
    if (req.method === "POST" && req.url === "/v1/machines/enroll") {
      state.enrollCalls += 1;
      const body = JSON.parse(raw) as { token?: string; publicKey?: string };
      if (body.token !== state.token || state.consumed) {
        return json(401, { error: { code: "UNAUTHORIZED", message: "invalid token" } });
      }
      state.consumed = true;
      state.enrolledPublicKey = body.publicKey;
      return json(200, {
        machineId: "m-test-01",
        natsUrl: "tls://127.0.0.1:4222",
        wsFallbackUrl: "wss://control.example.test/nats",
        status: "online",
      });
    }
    json(404, { error: { code: "NOT_FOUND" } });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const { port } = srv.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((r) => srv.close(() => r())),
  };
}

test("joinMachine aborts on failed wall selfTest WITHOUT burning join token", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-join-fail-"));
  const state: FakeControlState = {
    token: "thm_join_unburned_token",
    consumed: false,
    preflightCalls: 0,
    enrollCalls: 0,
    seenBodies: [],
  };
  const srv = await startFakeJoinServer(state);
  try {
    await assert.rejects(
      joinMachine({
        controlUrl: srv.url,
        token: state.token,
        configDir: join(dir, "cfg-fail"),
        wall: createHostTestWallPlugin({ failProbe: "secret_read" }),
        devicePlugins: createBuiltinDevicePlugins(),
        skipService: true,
      }),
      /self-test failed/i,
    );
    assert.equal(state.preflightCalls, 1);
    assert.equal(state.enrollCalls, 0);
    assert.equal(state.consumed, false, "join token MUST remain unconsumed after preflight fail");

    // Same token still works once wall passes!
    const ok = await joinMachine({
      controlUrl: srv.url,
      token: state.token,
      configDir: join(dir, "cfg-ok"),
      name: "lab-host",
      wall: createHostTestWallPlugin(),
      devicePlugins: createBuiltinDevicePlugins(),
      platform: "linux",
    });
    assert.equal(ok.machineId, "m-test-01");
    assert.equal(state.enrollCalls, 1);
    assert.equal(state.consumed, true);
  } finally {
    await srv.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("joinMachine writes 0o600 Ed25519 NKey (seed never sent), config, and systemd/launchd units", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-join-ok-"));
  const state: FakeControlState = {
    token: "thm_join_full_flow",
    consumed: false,
    preflightCalls: 0,
    enrollCalls: 0,
    seenBodies: [],
  };
  const srv = await startFakeJoinServer(state);
  try {
    const configDir = join(dir, "runner-cfg");
    const joined = await joinMachine({
      controlUrl: srv.url,
      token: state.token,
      configDir,
      name: "gpu-workstation",
      wall: createHostTestWallPlugin(),
      devicePlugins: createBuiltinDevicePlugins(),
      platform: "linux",
      execStart: "/usr/local/bin/thermite runner --config /etc/thermite/runner.json",
    });

    const nkStat = await stat(joined.nkeyPath);
    const cfgStat = await stat(joined.configPath);
    assert.equal(nkStat.mode & 0o777, 0o600, "runner.nk must be mode 0o600");
    assert.equal(cfgStat.mode & 0o777, 0o600, "runner.json must be mode 0o600");
    assert.ok(joined.caPath);
    const caStat = await stat(joined.caPath);
    assert.equal(caStat.mode & 0o777, 0o600, "bus-ca.pem must be mode 0o600");

    const seed = (await readFile(joined.nkeyPath, "utf8")).trim();
    assert.match(seed, /^SU[A-Z2-7]+$/);
    const kp = fromSeed(new TextEncoder().encode(seed));
    assert.equal(kp.getPublicKey(), joined.publicKey);
    assert.match(joined.publicKey, /^U[A-Z2-7]+$/);
    assert.equal(state.enrolledPublicKey, joined.publicKey);
    for (const body of state.seenBodies) {
      assert.ok(!body.includes(seed), "private NKey seed must NEVER be transmitted");
    }

    const cfgJson = JSON.parse(await readFile(joined.configPath, "utf8")) as Record<
      string,
      unknown
    >;
    assert.equal(cfgJson.machineId, "m-test-01");
    assert.equal(cfgJson.wsFallbackUrl, "wss://control.example.test/nats");
    assert.equal(cfgJson.wallPlugin, "wall-host-test");

    // Verify Linux systemd unit generated by joinMachine
    assert.equal(joined.service?.format, "systemd");
    assert.ok(joined.service?.path.endsWith("thermite-runner.service"));
    assert.match(joined.service?.content ?? "", /KillMode=control-group/);
    assert.match(joined.service?.content ?? "", /Restart=always/);
    assert.match(joined.service?.content ?? "", /RestartSec=3/);
    assert.match(joined.service?.content ?? "", /NoNewPrivileges=yes/);
    assert.match(joined.service?.content ?? "", /THERMITE_RUNNER_CONFIG_DIR=/);

    // Verify macOS launchd plist generation & XML escaping
    const macSvc = await writeServiceFile({
      platform: "darwin",
      outDir: join(dir, "mac-svc"),
      configDir: "/Users/lab/Library/Thermite & Co",
      logDir: "/Users/lab/Logs/<runner>",
      programArguments: ["/usr/local/bin/thermite", "runner", "--tag", "a&b"],
      env: { EXTRA_OPT: 'val"1' },
    });
    assert.equal(macSvc.format, "launchd");
    assert.ok(macSvc.path.endsWith("com.usethermite.runner.plist"));
    assert.match(macSvc.content, /<!DOCTYPE plist/);
    assert.match(macSvc.content, /<key>Label<\/key><string>com\.usethermite\.runner<\/string>/);
    assert.match(macSvc.content, /<key>KeepAlive<\/key><true\/>/);
    assert.match(macSvc.content, /<key>RunAtLoad<\/key><true\/>/);
    assert.match(macSvc.content, /Thermite &amp; Co/);
    assert.match(macSvc.content, /&lt;runner&gt;/);
    assert.match(macSvc.content, /a&amp;b/);
    assert.match(macSvc.content, /val&quot;1/);

    // Default darwin launchd plist uses absolute /usr/local/bin/thermite path (#341)
    const macDefault = await writeServiceFile({
      platform: "darwin",
      outDir: join(dir, "mac-svc-default"),
      configDir: "/var/lib/thermite/runner",
    });
    assert.match(
      macDefault.content,
      /<key>ProgramArguments<\/key><array>\n\s*<string>\/usr\/local\/bin\/thermite<\/string>\n\s*<string>runner<\/string>/,
    );

    assert.throws(
      () => renderSystemdUnit({ execStart: "/bin/true\nEvil=1", configDir: "/tmp" }),
      /newlines/,
    );
    const plist = renderLaunchdPlist({
      programArguments: ["thermite", "runner"],
      configDir: "/opt/thermite",
      logDir: "/var/log/thermite",
    });
    assert.match(plist, /runner\.out\.log/);
    assert.match(plist, /runner\.err\.log/);
  } finally {
    await srv.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("createNatsRunnerBus falls back from failed TLS :4222 to real WS endpoint with NKey auth", async () => {
  // Reserve & close a TCP port so direct TLS connection fails immediately.
  const deadSrv = createServer();
  await new Promise<void>((r) => deadSrv.listen(0, "127.0.0.1", r));
  const deadPort = (deadSrv.address() as AddressInfo).port;
  await new Promise<void>((r) => deadSrv.close(() => r()));

  // Real WebSocket server speaking minimal NATS INFO/CONNECT/PING/PUB frames.
  const frames: string[] = [];
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0, path: "/nats" });
  await new Promise<void>((r) => wss.once("listening", r));
  const wsPort = (wss.address() as AddressInfo).port;
  wss.on("connection", (sock) => {
    const info = JSON.stringify({
      server_id: "test-nats-ws",
      version: "2.11.0",
      proto: 1,
      max_payload: 1048576,
      headers: true,
      nonce: "test-nonce-1234",
    });
    sock.send(Buffer.from(`INFO ${info}\r\n`));
    sock.on("message", (raw) => {
      const text = Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw);
      frames.push(text);
      if (text.includes("PING\r\n")) sock.send(Buffer.from("PONG\r\n"));
    });
  });

  const kp = createUser();
  const seed = new TextDecoder().decode(kp.getSeed());
  try {
    const bus = await createNatsRunnerBus({
      machineId: "m-ws-fallback",
      natsUrl: `tls://127.0.0.1:${deadPort}`,
      wsFallbackUrl: `ws://127.0.0.1:${wsPort}/nats`,
      seed,
      connectTimeoutMs: 500,
    });
    assert.equal(bus.transport, "wss");
    await bus.publishHeartbeat({
      machineId: "m-ws-fallback",
      devices: [{ id: "cpu-0", drained: true }],
      activeJobs: [],
      at: Date.now(),
    });
    await bus.close();

    const joinedFrames = frames.join("");
    assert.ok(
      joinedFrames.includes(kp.getPublicKey()),
      "CONNECT frame must carry Ed25519 NKey pubkey",
    );
    assert.ok(!joinedFrames.includes(seed), "CONNECT frame must NEVER carry private NKey seed");
    assert.ok(
      joinedFrames.includes("PUB t.machine.m-ws-fallback.hb"),
      "heartbeat must publish over WS",
    );
  } finally {
    await new Promise<void>((r) => wss.close(() => r()));
  }
});

test("worker edge cases: non-streaming stdout+stderr LIVE, alloc rollback, fresh dedup dir, nak on stop", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-worker-edge-"));
  try {
    const liveChunks: RunnerLiveChunk[] = [];
    let releasedFirst = false;
    let nakCount = 0;
    let resolvePull: ((j: PulledJob | null) => void) | null = null;
    let pullCalls = 0;
    let markPullStarted: (() => void) | null = null;
    const pullStarted = new Promise<void>((r) => {
      markPullStarted = r;
    });

    const bus: RunnerBus = {
      transport: "memory",
      pullJob() {
        pullCalls += 1;
        if (pullCalls === 1) {
          markPullStarted?.();
          return new Promise<PulledJob | null>((res) => {
            resolvePull = res;
          });
        }
        return Promise.resolve(null);
      },
      publishJobResult: async () => {},
      publishLive: async (_jobId, chunk) => {
        liveChunks.push(chunk);
      },
      publishHeartbeat: async () => {},
      subscribeCancel: async () => ({ unsubscribe() {} }),
      close: async () => {},
    };

    const p1: RunnerDevicePlugin = {
      id: "dev-a",
      version: "1.0.0",
      probe: async () => [{ id: "a-0", kind: "cpu", name: "A" }],
      allocate: async (ids) => ({
        deviceIds: ids,
        env: { DEV_A: "1" },
        release: async () => {
          releasedFirst = true;
        },
      }),
      checkDrained: async () => ({ drained: true }),
      measure: async () => ({ ok: true }),
      telemetry: async () => [{ id: "a-0", drained: true }],
    };
    const p2Fail: RunnerDevicePlugin = {
      id: "dev-b",
      version: "1.0.0",
      probe: async () => [{ id: "b-0", kind: "gpu", name: "B" }],
      allocate: async () => {
        throw new Error("gpu busy");
      },
      checkDrained: async () => ({ drained: true }),
      measure: async () => ({ ok: true }),
      telemetry: async () => [{ id: "b-0", drained: true }],
    };

    // Non-streaming wall returning BOTH stdout and stderr without calling onChunk
    const baseWall = createHostTestWallPlugin();
    const bufferedWall = {
      ...baseWall,
      async createZone(spec: Parameters<typeof baseWall.createZone>[0]) {
        const z = await baseWall.createZone(spec);
        return {
          ...z,
          exec: async () => ({
            exitCode: 0,
            signal: null,
            stdout: "OUT_LINE\n",
            stderr: "ERR_LINE\n",
          }),
        };
      },
    };

    const dedupStatePath = join(dir, "nested", "new-dir", "completed-jobs.json");
    const worker = createRunnerWorker({
      machineId: "m-edge",
      bus,
      wall: bufferedWall,
      devicePlugins: [p1, p2Fail],
      workRoot: join(dir, "work"),
      dedupStatePath,
      heartbeatIntervalMs: 60_000,
    });

    // 1 & 3. Non-streaming wall emits BOTH stdout and stderr to LIVE AND auto-creates fresh dedup dir
    let acked1 = false;
    const r1 = await worker.processOne({
      job: {
        jobId: "j-both",
        runId: "r-1",
        kind: "build",
        deviceIds: ["a-0"],
        deadlineAt: Date.now() + 5_000,
        command: ["true"],
      },
      ack: async () => {
        acked1 = true;
      },
    });
    assert.equal(r1.outcome, "ok");
    assert.equal(acked1, true);
    assert.ok(liveChunks.some((c) => c.stream === "stdout" && c.data === "OUT_LINE\n"));
    assert.ok(liveChunks.some((c) => c.stream === "stderr" && c.data === "ERR_LINE\n"));
    const savedDedup = JSON.parse(await readFile(dedupStatePath, "utf8")) as Record<
      string,
      unknown
    >;
    assert.ok("j-both" in savedDedup, "dedupStatePath parent dir must be created automatically");

    // 2. Partial device allocation failure rolls back first plugin's allocation!
    releasedFirst = false;
    const r2 = await worker.processOne({
      job: {
        jobId: "j-alloc-fail",
        runId: "r-1",
        kind: "build",
        deviceIds: ["a-0", "b-0"],
        deadlineAt: Date.now() + 5_000,
        command: ["true"],
      },
      ack: async () => {},
    });
    assert.equal(r2.outcome, "crash_infra");
    assert.equal(
      releasedFirst,
      true,
      "first device allocation MUST be released when second throws",
    );

    // 4. Stopping worker while pullJob resolves calls nak() instead of letting msg stall
    await worker.start();
    await pullStarted;
    const stopPromise = worker.stop();
    const resolveFn = resolvePull as ((j: PulledJob | null) => void) | null;
    assert.ok(resolveFn, "expected pending pullJob resolver");
    resolveFn({
      job: {
        jobId: "j-after-stop",
        runId: "r-1",
        kind: "build",
        deviceIds: [],
        deadlineAt: Date.now() + 5_000,
      },
      ack: async () => {},
      nak: async () => {
        nakCount += 1;
      },
    });
    await stopPromise;
    assert.equal(nakCount, 1, "pulled job after running=false MUST be nacked immediately");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("resolveRunnerWsFallbackUrl rewrites unroutable/internal WS URLs and joinMachine persists reachable WSS URL", async () => {
  // Rewrites wildcard, loopback, single-label internal, and missing WS URLs for remote controlUrl
  for (const reported of [
    undefined,
    "",
    "ws://0.0.0.0:8800/nats",
    "ws://[::]:8800/nats",
    "ws://127.0.0.1:8800/nats",
    "ws://localhost:8800/nats",
    "ws://[::1]:8800/nats",
    "ws://control:8800/nats",
  ]) {
    assert.equal(
      resolveRunnerWsFallbackUrl("https://thermite.example", reported),
      "wss://thermite.example/nats",
      `expected rewrite for reported=${String(reported)}`,
    );
  }

  // Preserves HTTP -> WS with explicit port and IPv4 documentation address
  assert.equal(
    resolveRunnerWsFallbackUrl("http://203.0.113.10:8800", "ws://0.0.0.0:8800/nats"),
    "ws://203.0.113.10:8800/nats",
  );

  // Preserves base pathname and custom WS pathname
  assert.equal(
    resolveRunnerWsFallbackUrl("https://thermite.example/app/", "ws://0.0.0.0:8800/nats"),
    "wss://thermite.example/app/nats",
  );
  assert.equal(
    resolveRunnerWsFallbackUrl("https://thermite.example/app/", "ws://127.0.0.1:8800/custom-ws"),
    "wss://thermite.example/app/custom-ws",
  );
  assert.equal(
    resolveRunnerWsFallbackUrl("https://thermite.example/app/", "ws://0.0.0.0:8800/app/nats"),
    "wss://thermite.example/app/nats",
  );

  // Preserves explicit non-loopback reportedWsUrl
  assert.equal(
    resolveRunnerWsFallbackUrl("https://thermite.example", "wss://bus.thermite.example/nats"),
    "wss://bus.thermite.example/nats",
  );
  assert.equal(
    resolveRunnerWsFallbackUrl("http://127.0.0.1:8800", "wss://control.example.test/nats"),
    "wss://control.example.test/nats",
  );

  // Preserves loopback in local dev, but still fixes wildcard 0.0.0.0 / ::
  assert.equal(
    resolveRunnerWsFallbackUrl("http://127.0.0.1:8800", "ws://127.0.0.1:8800/nats"),
    "ws://127.0.0.1:8800/nats",
  );
  assert.equal(
    resolveRunnerWsFallbackUrl("http://127.0.0.1:8800", "ws://localhost:9222/nats"),
    "ws://localhost:9222/nats",
  );
  assert.equal(
    resolveRunnerWsFallbackUrl("http://localhost:8800", "ws://127.0.0.1:8800/nats"),
    "ws://127.0.0.1:8800/nats",
  );
  assert.equal(
    resolveRunnerWsFallbackUrl("http://127.0.0.1:8800", "ws://0.0.0.0:8800/nats"),
    "ws://127.0.0.1:8800/nats",
  );

  // Preserves single-label internal host when joining that exact host
  assert.equal(
    resolveRunnerWsFallbackUrl("http://control:8800", "ws://control:8800/nats"),
    "ws://control:8800/nats",
  );

  // End-to-end joinMachine against a remote URL where Control reported ws://0.0.0.0:8800/nats
  const dir = await mkdtemp(join(tmpdir(), "thermite-join-remote-ws-"));
  try {
    const fakeFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "https://thermite.example/v1/health") {
        return new Response(
          JSON.stringify({
            ok: true,
            natsUrl: "nats://nats:4222",
            wsFallbackUrl: "ws://0.0.0.0:8800/nats",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url === "https://thermite.example/v1/machines/preflight") {
        return new Response(JSON.stringify({ valid: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url === "https://thermite.example/v1/machines/enroll") {
        return new Response(
          JSON.stringify({
            machineId: "m-remote-01",
            natsUrl: "nats://nats:4222",
            wsFallbackUrl: "ws://0.0.0.0:8800/nats",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    };

    const joined = await joinMachine({
      controlUrl: "https://thermite.example",
      token: "thm_join_remote_ws",
      configDir: join(dir, "cfg"),
      name: "remote-vm",
      wall: createHostTestWallPlugin(),
      devicePlugins: createBuiltinDevicePlugins(),
      fetchImpl: fakeFetch,
      skipService: true,
    });
    assert.equal(joined.config.wsFallbackUrl, "wss://thermite.example/nats");
    const persisted = JSON.parse(await readFile(joined.configPath, "utf8")) as {
      wsFallbackUrl?: string;
    };
    assert.equal(persisted.wsFallbackUrl, "wss://thermite.example/nats");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("joinMachine is unconstrained by default (omits allowedDevices) and applies explicit allowedDevices constraints", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-join-devices-"));
  const enrolledDeviceLists: Array<readonly string[]> = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith("/v1/health")) {
      return new Response(JSON.stringify({ ok: true, natsUrl: "nats://127.0.0.1:4222" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.endsWith("/v1/machines/preflight")) {
      return new Response(JSON.stringify({ valid: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.endsWith("/v1/machines/enroll")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        devices?: Array<{ id: string }>;
      };
      enrolledDeviceLists.push((body.devices ?? []).map((d) => d.id));
      return new Response(
        JSON.stringify({
          machineId: `m-dev-${enrolledDeviceLists.length}`,
          natsUrl: "nats://127.0.0.1:4222",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response("not found", { status: 404 });
  };

  const gpuCsv = [
    "0, NVIDIA RTX 4090, 24564, 128, 1, 35, 550.54.14",
    "1, NVIDIA A100, 81920, 256, 2, 36, 550.54.14",
  ].join("\n");
  const plugins = createBuiltinDevicePlugins({
    cpu: { loadAvg: () => [0.1] },
    cuda: {
      execProbe: async (argv) =>
        argv.join(" ").includes("--query-gpu=")
          ? { ok: true, stdout: gpuCsv, stderr: "", exitCode: 0 }
          : { ok: true, stdout: "", stderr: "", exitCode: 0 },
    },
    metal: { platform: "linux" },
  });

  try {
    // 1. Default (unconstrained): all detected devices enrolled; allowedDevices omitted from runner.json
    const unconstrained = await joinMachine({
      controlUrl: "http://127.0.0.1:8800",
      token: "thm_join_unconstrained_1",
      configDir: join(dir, "unconstrained"),
      wall: createHostTestWallPlugin(),
      devicePlugins: plugins,
      fetchImpl: fakeFetch,
      skipService: true,
    });
    assert.deepEqual(
      unconstrained.devices.map((d) => d.id),
      ["cpu-0", "cuda-0", "cuda-1"],
    );
    assert.deepEqual(enrolledDeviceLists[0], ["cpu-0", "cuda-0", "cuda-1"]);
    const uncJson = JSON.parse(await readFile(unconstrained.configPath, "utf8")) as Record<
      string,
      unknown
    >;
    assert.equal(Object.hasOwn(uncJson, "allowedDevices"), false);

    // 2. Explicit allowedDevices: only listed devices enrolled and persisted into runner.json
    const constrained = await joinMachine({
      controlUrl: "http://127.0.0.1:8800",
      token: "thm_join_constrained_1",
      configDir: join(dir, "constrained"),
      wall: createHostTestWallPlugin(),
      devicePlugins: plugins,
      allowedDevices: ["cpu-0", "cuda-1"],
      fetchImpl: fakeFetch,
      skipService: true,
    });
    assert.deepEqual(
      constrained.devices.map((d) => d.id),
      ["cpu-0", "cuda-1"],
    );
    assert.deepEqual(enrolledDeviceLists[1], ["cpu-0", "cuda-1"]);
    const conJson = JSON.parse(await readFile(constrained.configPath, "utf8")) as Record<
      string,
      unknown
    >;
    assert.deepEqual(conJson.allowedDevices, ["cpu-0", "cuda-1"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("joinMachine intersects recommendedArtifactPlugins with disk plugins (Decision 1a), honors --artifact-plugin and --no-artifact-plugins", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-join-art-plugins-"));
  let enrollCalls = 0;
  let recommended: string[] | undefined = ["artifact-alpha", "artifact-uninstalled"];
  const fakeFetch: typeof fetch = async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith("/v1/health")) {
      return new Response(JSON.stringify({ ok: true, natsUrl: "nats://127.0.0.1:4222" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.endsWith("/v1/machines/preflight")) {
      return new Response(JSON.stringify({ valid: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.endsWith("/v1/machines/enroll")) {
      enrollCalls += 1;
      return new Response(
        JSON.stringify({
          machineId: `m-art-${enrollCalls}`,
          natsUrl: "nats://127.0.0.1:4222",
          ...(recommended ? { recommendedArtifactPlugins: recommended } : {}),
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response("not found", { status: 404 });
  };
  const discoverArtifactPlugins = () => ["artifact-alpha", "artifact-local-only"];

  try {
    // 1. Default: intersects Control recommendedArtifactPlugins with locally installed plugins
    const auto = await joinMachine({
      controlUrl: "http://127.0.0.1:8800",
      token: "thm_art_1",
      configDir: join(dir, "auto"),
      wall: createHostTestWallPlugin(),
      devicePlugins: createBuiltinDevicePlugins(),
      discoverArtifactPlugins,
      fetchImpl: fakeFetch,
      skipService: true,
    });
    assert.deepEqual(auto.config.artifactPlugins, ["artifact-alpha"]);

    // 2. --no-artifact-plugins suppresses auto-enable
    const suppressed = await joinMachine({
      controlUrl: "http://127.0.0.1:8800",
      token: "thm_art_2",
      configDir: join(dir, "suppressed"),
      wall: createHostTestWallPlugin(),
      devicePlugins: createBuiltinDevicePlugins(),
      noArtifactPlugins: true,
      discoverArtifactPlugins,
      fetchImpl: fakeFetch,
      skipService: true,
    });
    assert.equal(suppressed.config.artifactPlugins, undefined);

    // 3. Explicit artifactPluginSlugs overrides recommendation
    const explicit = await joinMachine({
      controlUrl: "http://127.0.0.1:8800",
      token: "thm_art_3",
      configDir: join(dir, "explicit"),
      wall: createHostTestWallPlugin(),
      devicePlugins: createBuiltinDevicePlugins(),
      artifactPluginSlugs: ["artifact-local-only"],
      discoverArtifactPlugins,
      fetchImpl: fakeFetch,
      skipService: true,
    });
    assert.deepEqual(explicit.config.artifactPlugins, ["artifact-local-only"]);

    // 4. Empty/omitted recommendation -> 0 artifactPlugins persisted
    recommended = undefined;
    const noneRec = await joinMachine({
      controlUrl: "http://127.0.0.1:8800",
      token: "thm_art_4",
      configDir: join(dir, "none"),
      wall: createHostTestWallPlugin(),
      devicePlugins: createBuiltinDevicePlugins(),
      discoverArtifactPlugins,
      fetchImpl: fakeFetch,
      skipService: true,
    });
    assert.equal(noneRec.config.artifactPlugins, undefined);

    // 5. Invalid slug or conflicting flags fail BEFORE enrolling (do not consume join token)
    const callsBeforeErr = enrollCalls;
    await assert.rejects(
      () =>
        joinMachine({
          controlUrl: "http://127.0.0.1:8800",
          token: "thm_art_bad",
          configDir: join(dir, "bad"),
          wall: createHostTestWallPlugin(),
          devicePlugins: createBuiltinDevicePlugins(),
          artifactPluginSlugs: ["../evil"],
          fetchImpl: fakeFetch,
          skipService: true,
        }),
      /Invalid runner artifact plugin/i,
    );
    await assert.rejects(
      () =>
        joinMachine({
          controlUrl: "http://127.0.0.1:8800",
          token: "thm_art_conflict",
          configDir: join(dir, "conflict"),
          wall: createHostTestWallPlugin(),
          devicePlugins: createBuiltinDevicePlugins(),
          artifactPluginSlugs: ["artifact-alpha"],
          noArtifactPlugins: true,
          fetchImpl: fakeFetch,
          skipService: true,
        }),
      /Cannot combine/i,
    );
    await assert.rejects(
      () =>
        joinMachine({
          controlUrl: "http://127.0.0.1:8800",
          token: "thm_art_missing",
          configDir: join(dir, "missing"),
          wall: createHostTestWallPlugin(),
          devicePlugins: createBuiltinDevicePlugins(),
          artifactPluginSlugs: ["artifact-not-installed"],
          discoverArtifactPlugins,
          fetchImpl: fakeFetch,
          skipService: true,
        }),
      /Runner artifact plugin "artifact-not-installed" is not installed/i,
    );
    assert.equal(enrollCalls, callsBeforeErr);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
