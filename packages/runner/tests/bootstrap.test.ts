import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import {
  bootRunnerDaemon,
  bootstrapAndStartRunner,
  createHostTestWallPlugin,
  type JoinOptions,
  type JoinResult,
  joinMachine,
  parseRunnerBinArgs,
  type RunnerDaemonHandle,
  type RunnerDaemonOptions,
  validateExplicitWsFallbackUrl,
} from "../src/index.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const RUNNER_BIN = join(REPO_ROOT, "packages/runner/src/bin.ts");

function makeDummyHandle(machineId = "m-boot-1"): RunnerDaemonHandle {
  return {
    machineId,
    bootId: "boot-1",
    runnerVersion: "1.0.0-test",
    wallProofDigest: "deadbeef".repeat(8),
    stop: async () => {},
  };
}

function makeDummyWallProof(): JoinResult["wallProof"] {
  return {
    passed: true,
    proofDigest: "0".repeat(64),
    detail: "ok",
    report: {
      ok: true,
      wallId: "wall-container",
      boundary: "container",
      probes: {},
      skipped: [],
    },
  };
}

test("parseRunnerBinArgs parses CLI flags, env vars, --auto-join, and validates THERMITE_WS_FALLBACK_URL", () => {
  const parsed = parseRunnerBinArgs(
    [
      "--config-dir=/tmp/r-cfg",
      "--work-dir",
      "/tmp/r-work",
      "--wall=host",
      "--heartbeat-ms=250",
      "--auto-join",
    ],
    {
      THERMITE_CONTROL_URL: "https://control.example.test:8443",
      THERMITE_RUNNER_NAME: "rp-pod-42",
      THERMITE_WS_FALLBACK_URL: "wss://control.example.test:8443/nats",
    },
  );
  assert.deepEqual(parsed, {
    configDir: "/tmp/r-cfg",
    workRoot: "/tmp/r-work",
    wallMode: "host",
    heartbeatIntervalMs: 250,
    autoJoin: true,
    controlUrl: "https://control.example.test:8443",
    runnerName: "rp-pod-42",
    wsFallbackUrl: "wss://control.example.test:8443/nats",
  });

  assert.throws(() => parseRunnerBinArgs(["--wall", "invalid"], {}), /Invalid --wall/);
  assert.throws(() => parseRunnerBinArgs(["--heartbeat-ms", "10"], {}), /Invalid --heartbeat-ms/);
  assert.throws(
    () =>
      parseRunnerBinArgs([], {
        THERMITE_WS_FALLBACK_URL: "wss://control.example.test/nats\n",
      }),
    /THERMITE_WS_FALLBACK_URL/,
  );
  for (const badWs of [
    "https://control.example.test/nats",
    "wss://user:pass@control.example.test/nats",
    "wss://control.example.test/nats\n",
    "not a url",
  ]) {
    assert.throws(
      () => validateExplicitWsFallbackUrl(badWs),
      /THERMITE_WS_FALLBACK_URL/,
      `expected invalid THERMITE_WS_FALLBACK_URL for "${badWs}"`,
    );
  }
});

test("bootstrapAndStartRunner auto-joins with --auto-join or env vars, scrubs THERMITE_JOIN_TOKEN before join/boot, and skips join when credentials exist", async () => {
  const token = "thm_join_secret_scrub_11a2";
  const joinCalls: JoinOptions[] = [];
  const bootCalls: RunnerDaemonOptions[] = [];
  let tokenSeenDuringJoin: string | undefined = "not-checked";
  let tokenSeenDuringBoot: string | undefined = "not-checked";

  // 1. Explicit --auto-join with no credentials on disk
  const env1: Record<string, string | undefined> = {
    THERMITE_CONTROL_URL: "https://control.example.test",
    THERMITE_JOIN_TOKEN: token,
    THERMITE_RUNNER_NAME: "rp-pod-7",
    THERMITE_WS_FALLBACK_URL: "wss://control.example.test/nats",
  };
  const args1 = parseRunnerBinArgs(["--auto-join", "--config-dir", "/tmp/no-creds"], env1);
  let joinedMachineId = "";
  const handle1 = await bootstrapAndStartRunner({
    args: args1,
    env: env1,
    existsSyncImpl: () => false,
    joinImpl: async (opts) => {
      tokenSeenDuringJoin = env1.THERMITE_JOIN_TOKEN;
      joinCalls.push(opts);
      return {
        machineId: "m-rp-7",
        publicKey: "UABC",
        nkeyPath: "/tmp/no-creds/runner.nk",
        configPath: "/tmp/no-creds/runner.json",
        config: {
          machineId: "m-rp-7",
          controlUrl: opts.controlUrl,
          natsUrl: "tls://127.0.0.1:4222",
          wsFallbackUrl: opts.wsFallbackUrl,
          wallPlugin: "wall-container",
          wallVersion: "1.0.0",
        },
        devices: [],
        wallProof: makeDummyWallProof(),
      } satisfies JoinResult;
    },
    bootImpl: async (opts) => {
      tokenSeenDuringBoot = env1.THERMITE_JOIN_TOKEN;
      bootCalls.push(opts);
      return makeDummyHandle("m-rp-7");
    },
    onJoined: (res) => {
      joinedMachineId = res.machineId;
    },
  });

  assert.equal(handle1.machineId, "m-rp-7");
  assert.equal(joinedMachineId, "m-rp-7");
  assert.equal(tokenSeenDuringJoin, undefined, "THERMITE_JOIN_TOKEN must be scrubbed before join");
  assert.equal(tokenSeenDuringBoot, undefined, "THERMITE_JOIN_TOKEN must be scrubbed before boot");
  assert.equal("THERMITE_JOIN_TOKEN" in env1, false);
  assert.equal(joinCalls.length, 1);
  assert.equal(joinCalls[0]?.controlUrl, "https://control.example.test");
  assert.equal(joinCalls[0]?.token, token);
  assert.equal(joinCalls[0]?.name, "rp-pod-7");
  assert.equal(joinCalls[0]?.wsFallbackUrl, "wss://control.example.test/nats");
  assert.equal(joinCalls[0]?.skipService, true);
  assert.equal(bootCalls.length, 1);
  assert.equal(bootCalls[0]?.wsFallbackUrl, "wss://control.example.test/nats");

  // 2. Implicit env-driven auto-join (THERMITE_JOIN_TOKEN + THERMITE_CONTROL_URL, no --auto-join)
  const env2: Record<string, string | undefined> = {
    THERMITE_CONTROL_URL: "https://control.example.test",
    THERMITE_JOIN_TOKEN: token,
  };
  const args2 = parseRunnerBinArgs(["--config-dir", "/tmp/implicit-join"], env2);
  assert.equal(args2.autoJoin, false);
  await bootstrapAndStartRunner({
    args: args2,
    env: env2,
    existsSyncImpl: () => false,
    joinImpl: async (opts) => {
      assert.equal(env2.THERMITE_JOIN_TOKEN, undefined);
      joinCalls.push(opts);
      return {
        machineId: "m-implicit-1",
        publicKey: "UABC",
        nkeyPath: "/tmp/implicit-join/runner.nk",
        configPath: "/tmp/implicit-join/runner.json",
        config: {
          machineId: "m-implicit-1",
          controlUrl: opts.controlUrl,
          natsUrl: "tls://127.0.0.1:4222",
          wallPlugin: "wall-container",
          wallVersion: "1.0.0",
        },
        devices: [],
        wallProof: makeDummyWallProof(),
      } satisfies JoinResult;
    },
    bootImpl: async (opts) => {
      bootCalls.push(opts);
      return makeDummyHandle("m-implicit-1");
    },
  });
  assert.equal(joinCalls.length, 2);
  assert.equal(bootCalls.length, 2);

  // 3. Pre-existing credentials: MUST skip joinMachine and STILL scrub THERMITE_JOIN_TOKEN
  const env3: Record<string, string | undefined> = {
    THERMITE_CONTROL_URL: "https://control.example.test",
    THERMITE_JOIN_TOKEN: token,
  };
  const args3 = parseRunnerBinArgs(["--auto-join", "--config-dir", "/tmp/existing"], env3);
  await bootstrapAndStartRunner({
    args: args3,
    env: env3,
    existsSyncImpl: () => true,
    joinImpl: async () => {
      throw new Error("joinImpl must not be called when credentials already exist");
    },
    bootImpl: async (opts) => {
      assert.equal(env3.THERMITE_JOIN_TOKEN, undefined);
      bootCalls.push(opts);
      return makeDummyHandle("m-existing");
    },
  });
  assert.equal(env3.THERMITE_JOIN_TOKEN, undefined);
  assert.equal(bootCalls.length, 3);

  // 4. Normal systemd/CLI boot without --auto-join and without THERMITE_JOIN_TOKEN (even if THERMITE_CONTROL_URL is in shell env)
  const env4: Record<string, string | undefined> = {
    THERMITE_CONTROL_URL: "https://control.example.test",
  };
  const args4 = parseRunnerBinArgs(["--config-dir", "/tmp/normal-boot"], env4);
  await bootstrapAndStartRunner({
    args: args4,
    env: env4,
    existsSyncImpl: () => false,
    joinImpl: async () => {
      throw new Error("joinImpl must not be called without --auto-join or THERMITE_JOIN_TOKEN");
    },
    bootImpl: async (opts) => {
      bootCalls.push(opts);
      return makeDummyHandle("m-normal");
    },
  });
  assert.equal(bootCalls.length, 4);
});

test("bootstrapAndStartRunner fails closed on incomplete auto-join env and redacts join tokens in errors", async () => {
  const secretToken = "thm_join_REDACT_ME+plus/slash=99";

  // Missing THERMITE_JOIN_TOKEN with --auto-join
  const envMissingTok: Record<string, string | undefined> = {
    THERMITE_CONTROL_URL: "https://control.example.test",
  };
  await assert.rejects(
    () =>
      bootstrapAndStartRunner({
        args: parseRunnerBinArgs(["--auto-join", "--config-dir", "/tmp/empty"], envMissingTok),
        env: envMissingTok,
        existsSyncImpl: () => false,
      }),
    /Auto-join requires THERMITE_CONTROL_URL and THERMITE_JOIN_TOKEN/,
  );

  // THERMITE_JOIN_TOKEN without THERMITE_CONTROL_URL (no --auto-join) scrubs token and rejects
  const envMissingUrl: Record<string, string | undefined> = {
    THERMITE_JOIN_TOKEN: secretToken,
  };
  await assert.rejects(
    () =>
      bootstrapAndStartRunner({
        args: parseRunnerBinArgs(["--config-dir", "/tmp/empty"], envMissingUrl),
        env: envMissingUrl,
        existsSyncImpl: () => false,
      }),
    /THERMITE_JOIN_TOKEN is set without THERMITE_CONTROL_URL/,
  );
  assert.equal(envMissingUrl.THERMITE_JOIN_TOKEN, undefined);

  // Join failure echoing raw and URL-encoded token must redact both
  const envFail: Record<string, string | undefined> = {
    THERMITE_CONTROL_URL: "https://control.example.test",
    THERMITE_JOIN_TOKEN: secretToken,
  };
  await assert.rejects(
    () =>
      bootstrapAndStartRunner({
        args: parseRunnerBinArgs(["--auto-join", "--config-dir", "/tmp/empty"], envFail),
        env: envFail,
        existsSyncImpl: () => false,
        joinImpl: async () => {
          throw new Error(
            `Control rejected ${secretToken} (encoded=${encodeURIComponent(secretToken)})`,
          );
        },
      }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.equal(err.message.includes(secretToken), false);
      assert.equal(err.message.includes(encodeURIComponent(secretToken)), false);
      assert.ok(err.message.includes("[redacted]"));
      return true;
    },
  );
  assert.equal(envFail.THERMITE_JOIN_TOKEN, undefined);
});

test("joinMachine and bootRunnerDaemon honor explicit THERMITE_WS_FALLBACK_URL end-to-end", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-autojoin-e2e-"));
  const token = "thm_join_e2e_ws_77b2";
  let enrolledName = "";

  const controlSrv = createServer(async (req: IncomingMessage, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    const raw = Buffer.concat(chunks).toString("utf8");
    const json = (code: number, data: unknown) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (req.method === "GET" && req.url === "/v1/health") {
      return json(200, {
        ok: true,
        natsUrl: "nats://127.0.0.1:1",
        wsFallbackUrl: "wss://control-reported.example.test/nats",
      });
    }
    if (req.method === "POST" && req.url === "/v1/machines/preflight") {
      return json(200, { valid: true });
    }
    if (req.method === "POST" && req.url === "/v1/machines/enroll") {
      const body = JSON.parse(raw) as { name?: string };
      enrolledName = body.name ?? "";
      return json(200, {
        machineId: "m-rp-e2e-1",
        natsUrl: "nats://127.0.0.1:1",
        wsFallbackUrl: "wss://control-reported.example.test/nats",
        status: "online",
      });
    }
    json(404, { error: { code: "NOT_FOUND" } });
  });
  await new Promise<void>((r) => controlSrv.listen(0, "127.0.0.1", r));
  const controlPort = (controlSrv.address() as AddressInfo).port;
  const controlUrl = `http://127.0.0.1:${controlPort}`;

  // Local WS probe server to confirm bootRunnerDaemon dials THERMITE_WS_FALLBACK_URL override
  const wsHits: string[] = [];
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0, path: "/custom-nats" });
  await new Promise<void>((r) => wss.once("listening", () => r()));
  const wsPort = (wss.address() as AddressInfo).port;
  const customWsUrl = `ws://127.0.0.1:${wsPort}/custom-nats`;
  wss.on("connection", (sock, req) => {
    wsHits.push(req.url ?? "");
    sock.close();
  });

  const prevWsEnv = process.env.THERMITE_WS_FALLBACK_URL;
  const prevPreferWs = process.env.THERMITE_NATS_PREFER_WS;
  try {
    const env: Record<string, string | undefined> = {
      THERMITE_CONTROL_URL: controlUrl,
      THERMITE_JOIN_TOKEN: token,
      THERMITE_RUNNER_NAME: "rp-pod-e2e",
      THERMITE_WS_FALLBACK_URL: customWsUrl,
    };
    const args = parseRunnerBinArgs(["--auto-join", "--config-dir", dir], env);
    const bootSeen: RunnerDaemonOptions[] = [];

    await bootstrapAndStartRunner({
      args,
      env,
      joinImpl: (opts) =>
        joinMachine({
          ...opts,
          wall: createHostTestWallPlugin(),
          devicePlugins: [],
          autoDetectDevicePlugins: false,
        }),
      bootImpl: async (opts) => {
        bootSeen.push(opts);
        return makeDummyHandle("m-rp-e2e-1");
      },
    });

    assert.equal(env.THERMITE_JOIN_TOKEN, undefined);
    assert.equal(enrolledName, "rp-pod-e2e");
    assert.equal(existsSync(join(dir, "service")), false, "auto-join must skip OS service files");
    const writtenCfg = JSON.parse(await readFile(join(dir, "runner.json"), "utf8")) as {
      machineId: string;
      wsFallbackUrl?: string;
    };
    assert.equal(writtenCfg.machineId, "m-rp-e2e-1");
    assert.equal(writtenCfg.wsFallbackUrl, customWsUrl);
    assert.equal(bootSeen[0]?.wsFallbackUrl, customWsUrl);

    // Overwrite runner.json with an unreachable wsFallbackUrl and confirm bootRunnerDaemon honors
    // THERMITE_WS_FALLBACK_URL env override when THERMITE_NATS_PREFER_WS=1
    await writeFile(
      join(dir, "runner.json"),
      `${JSON.stringify({ ...writtenCfg, controlUrl, natsUrl: "nats://127.0.0.1:1", wsFallbackUrl: "ws://127.0.0.1:1/dead", wallPlugin: "wall-host", wallVersion: "1.0.0" }, null, 2)}\n`,
      "utf8",
    );
    process.env.THERMITE_NATS_PREFER_WS = "1";
    process.env.THERMITE_WS_FALLBACK_URL = customWsUrl;

    await assert.rejects(() =>
      bootRunnerDaemon({
        configDir: dir,
        wall: createHostTestWallPlugin(),
        devicePlugins: [],
      }),
    );
    assert.ok(
      wsHits.includes("/custom-nats"),
      `bootRunnerDaemon must dial THERMITE_WS_FALLBACK_URL (${customWsUrl}), saw: ${JSON.stringify(wsHits)}`,
    );
  } finally {
    if (prevWsEnv === undefined) delete process.env.THERMITE_WS_FALLBACK_URL;
    else process.env.THERMITE_WS_FALLBACK_URL = prevWsEnv;
    if (prevPreferWs === undefined) delete process.env.THERMITE_NATS_PREFER_WS;
    else process.env.THERMITE_NATS_PREFER_WS = prevPreferWs;
    await new Promise<void>((r) => wss.close(() => r()));
    await new Promise<void>((r) => controlSrv.close(() => r()));
    await rm(dir, { recursive: true, force: true });
  }
});

test("packages/runner/src/bin.ts runs under RunPod dockerArgs flags and fails closed cleanly without env credentials", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-bin-smoke-"));
  try {
    const cleanEnv = { ...process.env };
    delete cleanEnv.THERMITE_CONTROL_URL;
    delete cleanEnv.THERMITE_JOIN_TOKEN;
    delete cleanEnv.THERMITE_WS_FALLBACK_URL;

    const res = spawnSync(
      process.execPath,
      [
        "--experimental-strip-types",
        "--disable-warning=ExperimentalWarning",
        RUNNER_BIN,
        "--auto-join",
        "--config-dir",
        dir,
      ],
      { cwd: REPO_ROOT, env: cleanEnv, encoding: "utf8", timeout: 10_000 },
    );
    assert.equal(res.error, undefined);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /Auto-join requires THERMITE_CONTROL_URL and THERMITE_JOIN_TOKEN/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("validateExplicitWsFallbackUrl scrubs embedded credentials before formatting validation errors", () => {
  for (const bad of [
    "https://alice:supersecret99@control.example/nats",
    "wss://alice:supersecret99@control.example/nats\n",
    "wss://alice:supersecret99@control.example/na ts",
  ]) {
    assert.throws(
      () => validateExplicitWsFallbackUrl(bad),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal(
          err.message.includes("supersecret99"),
          false,
          `leaked credential: ${err.message}`,
        );
        assert.equal(err.message.includes("alice"), false, `leaked username: ${err.message}`);
        return true;
      },
    );
  }
});
