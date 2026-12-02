import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import type * as NC from "@nats-io/nats-core";
import { createUser } from "@nats-io/nkeys";
import WsWebSocket, { WebSocketServer } from "ws";
import { parseJoinFlags, runJoinCommand } from "../../cli/src/ergonomic.ts";
import { type CliContext, type CliIo, CliUsageError, runCli } from "../../cli/src/index.ts";
import { createTestBus } from "../../control/tests/helpers/bus-test.ts";
import {
  bootRunnerDaemon,
  createBuiltinDevicePlugins,
  createHostTestWallPlugin,
  createNatsRunnerBus,
  joinMachine,
  loadRunnerPluginModule,
  type RunnerHeartbeat,
  type RunnerTransportFactory,
  resolveJobRepoUrl,
} from "../src/index.ts";

async function waitFor(fn: () => boolean | Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

async function startMinimalNatsWsServer() {
  const frames: string[] = [];
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0, path: "/nats" });
  await new Promise<void>((r) => wss.once("listening", r));
  const port = (wss.address() as AddressInfo).port;
  wss.on("connection", (sock) => {
    const info = JSON.stringify({
      server_id: "seam-test-nats",
      version: "2.11.0",
      proto: 1,
      max_payload: 1048576,
      headers: true,
      nonce: "seam-nonce-99",
    });
    sock.send(Buffer.from(`INFO ${info}\r\n`));
    sock.on("message", (raw) => {
      const text = Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw);
      frames.push(text);
      if (text.includes("PING\r\n")) sock.send(Buffer.from("PONG\r\n"));
    });
  });
  return {
    url: `ws://127.0.0.1:${port}/nats`,
    frames,
    close: () => new Promise<void>((r) => wss.close(() => r())),
  };
}

async function seedRunner(
  dir: string,
  extra?: Record<string, unknown>,
): Promise<{ machineId: string; seed: string }> {
  await mkdir(dir, { recursive: true });
  const kp = createUser();
  const seed = new TextDecoder().decode(kp.getSeed());
  const machineId = "m_transport_seam";
  await writeFile(join(dir, "runner.nk"), `${seed}\n`, { mode: 0o600 });
  await writeFile(
    join(dir, "runner.json"),
    `${JSON.stringify(
      {
        machineId,
        controlUrl: "https://control.example",
        natsUrl: "tls://127.0.0.1:4222",
        wallPlugin: "wall-host",
        wallVersion: "1.0.0",
        ...extra,
      },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  );
  return { machineId, seed };
}

describe("Runner, CLI & transport seams", () => {
  test("resolveJobRepoUrl with forceControlGitProxy rewrites dotted /git/ URLs and preserves external repos", () => {
    assert.equal(
      resolveJobRepoUrl("https://control.example/git/repo.git", "http://127.0.0.1:41234", true),
      "http://127.0.0.1:41234/git/repo.git",
    );
    assert.equal(
      resolveJobRepoUrl(
        "http://203.0.113.10:8800/git/matmul-cpu.git?depth=1",
        "http://127.0.0.1:41234/base/",
        true,
      ),
      "http://127.0.0.1:41234/base/git/matmul-cpu.git?depth=1",
    );
    // Default (forceControlGitProxy=false) keeps dotted public URLs unchanged.
    assert.equal(
      resolveJobRepoUrl("https://control.example/git/repo.git", "http://127.0.0.1:41234"),
      "https://control.example/git/repo.git",
    );
    // External non-/git/ URLs are NEVER rewritten even when forceControlGitProxy=true.
    assert.equal(
      resolveJobRepoUrl("https://github.com/org/repo.git", "http://127.0.0.1:41234", true),
      "https://github.com/org/repo.git",
    );
    assert.equal(
      resolveJobRepoUrl("https://control.example/api/repo.git", "http://127.0.0.1:41234", true),
      "https://control.example/api/repo.git",
    );
    // Never rewrites to wildcard or missing controlUrl.
    assert.equal(
      resolveJobRepoUrl("https://control.example/git/repo.git", "http://0.0.0.0:41234", true),
      "https://control.example/git/repo.git",
    );
    assert.equal(
      resolveJobRepoUrl("https://control.example/git/repo.git", undefined, true),
      "https://control.example/git/repo.git",
    );
  });

  test("createNatsRunnerBus accepts custom wsFactory and transportFactory, emits transport in heartbeats, and closes active transport", async () => {
    const srv = await startMinimalNatsWsServer();
    const kp = createUser();
    const seed = new TextDecoder().decode(kp.getSeed());
    try {
      let wsFactoryCalls = 0;
      const customWsFactory: NC.WsSocketFactory = async () => {
        wsFactoryCalls += 1;
        return { socket: new WsWebSocket(srv.url) as unknown as globalThis.WebSocket };
      };

      const bus = await createNatsRunnerBus({
        machineId: "m-custom-ws",
        natsUrl: "tls://127.0.0.1:1",
        seed,
        wsFactory: customWsFactory,
        transportLabel: "custom_tunnel",
        connectTimeoutMs: 1_000,
      });
      assert.equal(bus.transport, "wss");
      assert.equal(wsFactoryCalls, 1);

      await bus.publishHeartbeat({
        machineId: "m-custom-ws",
        devices: [{ id: "cpu-0", drained: true }],
        activeJobs: [],
        at: 1_700_000_000_000,
      });
      await bus.close();

      const allFrames = srv.frames.join("");
      assert.ok(allFrames.includes(kp.getPublicKey()), "CONNECT must authenticate via NKey");
      assert.ok(!allFrames.includes(seed), "CONNECT must never leak private NKey seed");
      assert.ok(allFrames.includes("PUB t.machine.m-custom-ws.hb"));
      assert.ok(
        allFrames.includes('"transport":"custom_tunnel"'),
        `Expected transport label in heartbeat frame, got: ${allFrames}`,
      );

      // transportFactory lifecycle: resolves wsFactory + transportLabel and closes on bus.close().
      srv.frames.length = 0;
      let closedCount = 0;
      const factory: RunnerTransportFactory = async (tfOpts) => {
        assert.equal(tfOpts.controlUrl, "https://control.example");
        assert.equal(tfOpts.machineId, "m-factory-ws");
        return {
          transportLabel: "factory_link",
          wsFactory: customWsFactory,
          async close() {
            closedCount += 1;
          },
        };
      };
      const bus2 = await createNatsRunnerBus({
        machineId: "m-factory-ws",
        controlUrl: "https://control.example",
        natsUrl: "tls://127.0.0.1:1",
        seed,
        transportFactory: factory,
        connectTimeoutMs: 1_000,
      });
      await bus2.publishHeartbeat({
        machineId: "m-factory-ws",
        devices: [],
        activeJobs: [],
        at: 1_700_000_000_001,
      });
      await bus2.close();
      assert.equal(closedCount, 1, "active.close() must run on bus.close()");
      assert.ok(srv.frames.join("").includes('"transport":"factory_link"'));

      // Failed connect after transportFactory resolves still cleans up active transport.
      let failClosed = 0;
      await assert.rejects(
        createNatsRunnerBus({
          machineId: "m-factory-fail",
          natsUrl: "tls://127.0.0.1:1",
          seed,
          connectTimeoutMs: 200,
          transportFactory: async () => ({
            transportLabel: "failing_link",
            wsFactory: async () => {
              throw new Error("dial refused");
            },
            async close() {
              failClosed += 1;
            },
          }),
        }),
        /dial refused/i,
      );
      assert.equal(failClosed, 1, "active.close() must run when NATS dial fails");
    } finally {
      await srv.close();
    }
  });

  test("joinMachine persists transport stanza and bootRunnerDaemon wires transportFactory, loopbackControlUrl, forceControlGitProxy, transportLabel, and close()", async () => {
    const dir = await mkdtemp(join(tmpdir(), "thermite-transport-seam-"));
    const bus = createTestBus();
    await bus.provisionStreams();

    const gitRequests: Array<{ url?: string; auth?: string }> = [];
    const loopbackGitSrv = createServer((req, res) => {
      gitRequests.push({ url: req.url, auth: req.headers.authorization });
      res.writeHead(404);
      res.end("not found");
    });
    await new Promise<void>((r) => loopbackGitSrv.listen(0, "127.0.0.1", r));
    const loopbackUrl = `http://127.0.0.1:${(loopbackGitSrv.address() as AddressInfo).port}`;

    try {
      // 1. joinMachine persists optional transport config into runner.json.
      const joinDir = join(dir, "join-cfg");
      const fakeFetch: typeof fetch = async (input) => {
        const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (u.endsWith("/v1/health")) {
          return new Response(JSON.stringify({ ok: true, natsUrl: "tls://127.0.0.1:4222" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (u.endsWith("/v1/machines/preflight")) {
          return new Response(JSON.stringify({ valid: true }), { status: 200 });
        }
        if (u.endsWith("/v1/machines/enroll")) {
          return new Response(
            JSON.stringify({ machineId: "m_persisted", natsUrl: "tls://127.0.0.1:4222" }),
            { status: 200 },
          );
        }
        return new Response("not found", { status: 404 });
      };
      const joined = await joinMachine({
        controlUrl: "https://control.example",
        token: "thm_join_transport_persist",
        configDir: joinDir,
        wall: createHostTestWallPlugin(),
        devicePlugins: createBuiltinDevicePlugins(),
        fetchImpl: fakeFetch,
        skipService: true,
        transport: { plugin: "mock-net", mode: "auto", config: { signalUrl: "wss://sig.example" } },
      });
      assert.deepEqual(joined.config.transport, {
        plugin: "mock-net",
        mode: "auto",
        config: { signalUrl: "wss://sig.example" },
      });
      const persisted = JSON.parse(await readFile(joined.configPath, "utf8")) as {
        transport?: unknown;
      };
      assert.deepEqual(persisted.transport, joined.config.transport);

      // 2. bootRunnerDaemon invokes transportFactory, passes loopbackControlUrl + forceControlGitProxy + transportLabel, and calls active.close() on stop().
      const cfgDir = join(dir, "daemon-cfg");
      const { machineId } = await seedRunner(cfgDir, {
        transport: { mode: "custom", config: { peerKey: "pub_test_1" } },
      });
      await bus.ensureRunnerConsumer(machineId);

      let factoryCall: Parameters<RunnerTransportFactory>[0] | null = null;
      let closeCount = 0;
      const seenHeartbeats: RunnerHeartbeat[] = [];
      const basePort = bus.createRunnerPort(machineId);
      const handle = await bootRunnerDaemon({
        configDir: cfgDir,
        bus: {
          ...basePort,
          publishHeartbeat: async (hb) => {
            seenHeartbeats.push(hb);
            return basePort.publishHeartbeat(hb);
          },
        },
        wall: createHostTestWallPlugin(),
        devicePlugins: createBuiltinDevicePlugins({ cpu: { loadAvg: () => [0.1, 0.1, 0.1] } }),
        heartbeatIntervalMs: 50,
        pollTimeoutMs: 50,
        transportFactory: async (tfOpts) => {
          factoryCall = tfOpts;
          return {
            transportLabel: "overlay_seam",
            loopbackControlUrl: loopbackUrl,
            forceControlGitProxy: true,
            async close() {
              closeCount += 1;
            },
          };
        },
      });

      try {
        assert.ok(factoryCall !== null);
        const call: Parameters<RunnerTransportFactory>[0] = factoryCall;
        assert.equal(call.controlUrl, "https://control.example");
        assert.equal(call.machineId, machineId);
        assert.deepEqual(call.config, { peerKey: "pub_test_1" });

        await waitFor(() => seenHeartbeats.some((h) => h.machineId === machineId));
        const hb = seenHeartbeats.find((h) => h.machineId === machineId);
        assert.equal(hb?.transport, "overlay_seam");

        // Dispatch a job with a dotted public repoUrl and verify forceControlGitProxy routes it to loopbackControlUrl!
        await bus.dispatchJob(machineId, {
          jobId: "job-force-proxy",
          runId: "run-proxy-1",
          kind: "measure",
          deviceIds: ["cpu-0"],
          deadlineAt: Date.now() + 10_000,
          repoUrl: "https://control.example/git/matmul-cpu.git",
          commitRef: "HEAD",
          jobToken: "thm_git_loopback_check",
          command: ["true"],
        });
        await waitFor(() => gitRequests.length >= 1);
        assert.match(gitRequests[0]?.url ?? "", /^\/git\/matmul-cpu\.git\/info\/refs/);
        assert.equal(gitRequests[0]?.auth, "Bearer thm_git_loopback_check");
      } finally {
        await handle.stop();
        await handle.stop();
      }
      assert.equal(closeCount, 1, "active.close() must be invoked once on daemon stop");

      // 3. Dynamic plugin resolution via cfg.transport.plugin + THERMITE_PLUGINS_DIR.
      const pluginsDir = join(dir, "plugins");
      await mkdir(join(pluginsDir, "demo-link", "src"), { recursive: true });
      const closedMarker = join(dir, "dyn-closed.txt");
      await writeFile(
        join(pluginsDir, "demo-link", "src", "runner-adapter.ts"),
        `import { writeFile } from "node:fs/promises";
export async function createRunnerTransport(opts: { config?: Record<string, unknown> }) {
  return {
    transportLabel: String(opts.config?.label ?? "dyn_transport"),
    async close() { await writeFile(${JSON.stringify(closedMarker)}, "closed", "utf8"); },
  };
}
`,
        "utf8",
      );
      const dynCfgDir = join(dir, "dyn-cfg");
      await seedRunner(dynCfgDir, {
        transport: { plugin: "demo-link", config: { label: "dyn_ok" } },
      });
      const prevPlugins = process.env.THERMITE_PLUGINS_DIR;
      process.env.THERMITE_PLUGINS_DIR = pluginsDir;
      try {
        const dynHeartbeats: RunnerHeartbeat[] = [];
        const dynPort = bus.createRunnerPort(machineId);
        const dynHandle = await bootRunnerDaemon({
          configDir: dynCfgDir,
          bus: {
            ...dynPort,
            publishHeartbeat: async (hb) => {
              dynHeartbeats.push(hb);
              return dynPort.publishHeartbeat(hb);
            },
          },
          wall: createHostTestWallPlugin(),
          devicePlugins: createBuiltinDevicePlugins({ cpu: { loadAvg: () => [0.1, 0.1, 0.1] } }),
          heartbeatIntervalMs: 50,
          pollTimeoutMs: 50,
        });
        await waitFor(() => dynHeartbeats.length >= 1);
        assert.equal(dynHeartbeats[0]?.transport, "dyn_ok");
        await dynHandle.stop();
        assert.equal(await readFile(closedMarker, "utf8"), "closed");
      } finally {
        if (prevPlugins === undefined) delete process.env.THERMITE_PLUGINS_DIR;
        else process.env.THERMITE_PLUGINS_DIR = prevPlugins;
      }
    } finally {
      await new Promise<void>((r) => loopbackGitSrv.close(() => r()));
      await bus.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("parseJoinFlags, runJoinCommand, and thermite pair alias handle flags, env fallback, redaction, and missing plugin errors", async () => {
    const dir = await mkdtemp(join(tmpdir(), "thermite-pair-cli-"));
    try {
      // Full flag parsing on `join`.
      const f1 = await parseJoinFlags(
        [
          "--pair",
          "thm_pair_v1_full",
          "--via",
          "webrtc",
          "--signal-url",
          "wss://signal.example/signal",
          "--turn",
          "turns://user:pass@turn.example:5349",
          "--tailscale-auth-key-file",
          "/etc/thermite/ts.key",
          "--name",
          "gpu-node",
          "--wall",
          "host",
          "--config-dir",
          "my-runner",
          "--skip-service",
        ],
        { cwd: dir },
      );
      assert.equal(f1.pair, "thm_pair_v1_full");
      assert.equal(f1.via, "webrtc");
      assert.equal(f1.signalUrl, "wss://signal.example/signal");
      assert.equal(f1.turn, "turns://user:pass@turn.example:5349");
      assert.equal(f1.tailscaleAuthKeyFile, "/etc/thermite/ts.key");
      assert.equal(f1.name, "gpu-node");
      assert.equal(f1.wallMode, "host");
      assert.equal(f1.configDir, join(dir, "my-runner"));
      assert.equal(f1.skipService, true);

      // THERMITE_PAIR_TOKEN env fallback on `join` and `pair`.
      const fEnv = await parseJoinFlags(["--via", "tailscale"], {
        cwd: dir,
        env: { THERMITE_PAIR_TOKEN: "thm_pair_v1_env_tok" },
      });
      assert.equal(fEnv.pair, "thm_pair_v1_env_tok");
      assert.equal(fEnv.via, "tailscale");

      // Direct join with explicit URL is NOT hijacked by a stale THERMITE_PAIR_TOKEN.
      const fDirect = await parseJoinFlags(["http://127.0.0.1:8800"], {
        cwd: dir,
        cliToken: "thm_join_direct",
        env: { THERMITE_PAIR_TOKEN: "thm_pair_v1_stale" },
      });
      assert.equal(fDirect.pair, undefined);
      assert.equal(fDirect.controlUrl, "http://127.0.0.1:8800");
      assert.equal(fDirect.token, "thm_join_direct");

      // `thermite pair` alias with positional token, --pair flag, and env fallback.
      const fAliasPos = await parseJoinFlags(["pair", "thm_pair_v1_alias", "--via", "wireguard"], {
        cwd: dir,
      });
      assert.equal(fAliasPos.pair, "thm_pair_v1_alias");
      assert.equal(fAliasPos.via, "wireguard");

      const fAliasFlag = await parseJoinFlags(["--pair", "thm_pair_v1_flag", "--via", "direct"], {
        cwd: dir,
        isPairAlias: true,
      });
      assert.equal(fAliasFlag.pair, "thm_pair_v1_flag");
      assert.equal(fAliasFlag.via, "direct");

      const fAliasEnv = await parseJoinFlags(["pair"], {
        cwd: dir,
        env: { THERMITE_PAIR_TOKEN: "thm_pair_v1_pair_env" },
      });
      assert.equal(fAliasEnv.pair, "thm_pair_v1_pair_env");
      assert.equal(fAliasEnv.via, "auto");

      // Validation errors throw CliUsageError.
      await assert.rejects(
        parseJoinFlags(["--pair", "thm_pair_v1_x", "--via", "bogus"]),
        CliUsageError,
      );
      await assert.rejects(parseJoinFlags(["--pair", "   "]), CliUsageError);
      await assert.rejects(parseJoinFlags(["pair"], { env: {} }), CliUsageError);
      await assert.rejects(
        parseJoinFlags(["pair", "--pair", "thm_pair_v1_a", "unexpected"]),
        CliUsageError,
      );

      // Injectable pairHandler receives parsed flags & redacts secret pair token on throw.
      const dummyCtx: CliContext = {
        baseUrl: "http://127.0.0.1:8800",
        explicitUrl: false,
        cliTokens: [],
        json: true,
        io: {
          stdout: () => {},
          stderr: () => {},
          env: {},
          cwd: dir,
          fetch: globalThis.fetch,
          execCommand: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
          joinMachine,
          bootRunnerDaemon,
        },
      };
      let seenVia = "";
      let seenPair = "";
      const res = await runJoinCommand(
        ["thm_pair_v1_secret_ok", "--via", "webrtc", "--signal-url", "wss://signal.example/s"],
        dummyCtx,
        {
          isPairAlias: true,
          pairHandler: async (o) => {
            seenVia = o.via;
            seenPair = o.pair;
            return { data: { paired: true, via: o.via, signalUrl: o.signalUrl } };
          },
        },
      );
      assert.equal(seenPair, "thm_pair_v1_secret_ok");
      assert.equal(seenVia, "webrtc");
      assert.deepEqual(res.data, {
        paired: true,
        via: "webrtc",
        signalUrl: "wss://signal.example/s",
      });

      await assert.rejects(
        runJoinCommand(["--pair", "thm_pair_v1_do_not_leak"], dummyCtx, {
          pairHandler: async (o) => {
            throw new Error(`handshake failed for ${o.pair}`);
          },
        }),
        (err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          assert.equal(msg.includes("thm_pair_v1_do_not_leak"), false);
          assert.ok(msg.includes("[redacted]"));
          return true;
        },
      );

      // M5: --turn credentials (turns://user:pass@... and turn:user:pass@...) are redacted on error.
      for (const turnVal of [
        "turns://alice:super_secret_turn_pw@turn.example:5349",
        "turn:alice:super_secret_turn_pw@turn.example:3478",
      ]) {
        await assert.rejects(
          runJoinCommand(["--pair", "thm_pair_v1_turn_tok", "--turn", turnVal], dummyCtx, {
            pairHandler: async (o) => {
              throw new Error(`ICE failed via ${o.turn} (pw super_secret_turn_pw)`);
            },
          }),
          (err: unknown) => {
            const msg = err instanceof Error ? err.message : String(err);
            assert.equal(msg.includes("super_secret_turn_pw"), false);
            assert.equal(msg.includes("alice:super_secret_turn_pw"), false);
            assert.ok(msg.includes("[redacted]"));
            return true;
          },
        );
      }

      // H1: explicit THERMITE_PLUGINS_DIR searches ONLY that directory (no fallback to repo plugins/).
      assert.equal(
        await loadRunnerPluginModule("p2p-webrtc", {
          THERMITE_PLUGINS_DIR: join(dir, "empty-plugins"),
        }),
        undefined,
      );

      // CLI `thermite pair --help` & actionable missing-plugin error via runCli.
      let out = "";
      let errOut = "";
      const io: CliIo = {
        cwd: dir,
        env: { THERMITE_PLUGINS_DIR: join(dir, "empty-plugins") },
        stdout: (s) => {
          out += s;
        },
        stderr: (s) => {
          errOut += s;
        },
      };
      const helpCode = await runCli(["pair", "--help"], io);
      assert.equal(helpCode, 0, errOut);
      assert.ok(out.includes("--pair") && out.includes("--via") && out.includes("--signal-url"));

      errOut = "";
      const missCode = await runCli(["pair", "thm_pair_v1_no_plugin"], io);
      assert.equal(missCode, 1);
      assert.match(errOut, /p2p-webrtc/i);
      assert.equal(errOut.includes("thm_pair_v1_no_plugin"), false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
