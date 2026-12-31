import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { RuntimeArtifactProvider } from "@thermite/core/plugin";
import {
  buildCacheVolumeName,
  type ContainerExecRunner,
  createHostTestWallPlugin,
  createRunnerWorker,
  createRuntimeProvisioner,
  createWallContainerPlugin,
  fetchCommitFromControl,
  joinMachine,
  LOCAL_THERMITE_RT_TAG_RE,
  parseRunnerConfig,
  type RunnerBus,
  type RunnerDevicePlugin,
  type RunnerJobDispatch,
  type RunnerWorker,
  renderSystemdUnit,
  writeServiceFile,
} from "../src/index.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

async function withTmpDir<T>(prefix: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

const memBus = (): RunnerBus => ({
  transport: "memory",
  pullJob: async () => null,
  publishJobResult: async () => {},
  publishLive: async () => {},
  publishHeartbeat: async () => {},
  subscribeCancel: async () => ({ unsubscribe() {} }),
  close: async () => {},
});

const runJob = (worker: RunnerWorker, patch: Partial<RunnerJobDispatch> & { jobId: string }) =>
  worker.processOne({
    job: {
      runId: "run-test",
      kind: "experiment",
      deviceIds: [],
      deadlineAt: Date.now() + 15_000,
      command: ["true"],
      ...patch,
    },
    ack: async () => {},
  });

const res = (stdout = "", exitCode = 0, stderr = "") => ({
  exitCode,
  signal: null,
  stdout,
  stderr,
  timedOut: false,
  cancelled: false,
});

function createStrictOciMock(opts?: {
  preExistingVolumes?: Record<string, Record<string, string>>;
  initialImages?: Record<string, string>;
  infoFailures?: ReadonlySet<string>;
}) {
  const volumes = new Map(Object.entries(opts?.preExistingVolumes ?? {}));
  const images = new Map(Object.entries(opts?.initialImages ?? {}));
  const calls: string[][] = [];
  const containers: string[][] = [];

  const execRunner: ContainerExecRunner = async (argv) => {
    calls.push([...argv]);
    const [bin, sub, sub2] = argv;
    if (bin !== "podman" && bin !== "docker") return res("", 127, "not found");
    if (sub === "--version") return res(`${bin} version 27.0.0\n`);
    if (sub === "info") {
      return opts?.infoFailures?.has(bin)
        ? res("", 1, "permission denied while trying to connect to the daemon socket")
        : res(`${bin} info ok\n`);
    }
    if (sub === "volume" && sub2 === "create") {
      const name = argv[argv.length - 1] ?? "";
      if (!volumes.has(name)) {
        const labels: Record<string, string> = {};
        for (let i = 0; i < argv.length; i += 1) {
          const kv = argv[i] === "--label" ? argv[i + 1] : undefined;
          const eq = kv ? kv.indexOf("=") : -1;
          if (kv && eq > 0) labels[kv.slice(0, eq)] = kv.slice(eq + 1);
        }
        volumes.set(name, labels);
      }
      return res(`${name}\n`);
    }
    if (sub === "volume" && sub2 === "inspect") {
      const rows = argv
        .slice(3)
        .map((n) =>
          volumes.has(n) ? { Name: n, Labels: volumes.get(n), UsageData: { Size: 1024 } } : null,
        )
        .filter(Boolean);
      return rows.length > 0 ? res(JSON.stringify(rows)) : res("[]", 1, "no such volume");
    }
    if (sub === "image" && sub2 === "inspect") {
      const ref = argv[argv.length - 1] ?? "";
      const id = images.get(ref);
      return id ? res(`${id}|1024|\n`) : res("", 125, `image ${ref} not known`);
    }
    if (sub === "build") {
      const tag = argv[argv.indexOf("-t") + 1] ?? "";
      images.set(tag, `sha256:${"a".repeat(64)}`);
      return res(`Successfully tagged ${tag}\n`);
    }
    if (sub === "create" || sub === "run") {
      containers.push([...argv]);
      return res("ok\n");
    }
    return res();
  };
  return { volumes, images, calls, containers, execRunner };
}

test("B1 (REQ-196): container reachability probes [engine, info] instead of --version across wall/container and provisioner", () =>
  withTmpDir("thermite-b1-info-", async (dir) => {
    const unreachable = createStrictOciMock({ infoFailures: new Set(["podman", "docker"]) });
    const wall = createWallContainerPlugin({ engine: "auto", execRunner: unreachable.execRunner });
    const avail = await wall.probeAvailable();
    assert.equal(avail.ok, false);
    assert.match(avail.reason ?? "", /permission denied/i);
    assert.ok(unreachable.calls.some((c) => c[0] === "podman" && c[1] === "info"));
    assert.ok(unreachable.calls.some((c) => c[0] === "docker" && c[1] === "info"));
    assert.equal(
      unreachable.calls.some((c) => c[1] === "--version"),
      false,
    );

    const prov = createRuntimeProvisioner({
      workRoot: dir,
      engine: "auto",
      execRunner: unreachable.execRunner,
    });
    assert.equal(await prov.detectEngine(), null);

    const dockerOk = createStrictOciMock({ infoFailures: new Set(["podman"]) });
    const wall2 = createWallContainerPlugin({ engine: "auto", execRunner: dockerOk.execRunner });
    assert.equal(await wall2.detectEngine?.(), "docker");
  }));

test("B1 (REQ-196): parseRunnerConfig, capabilities, enroll, and self_test propagate wallBoundary and allowHostHiddenInputs (default false)", () =>
  withTmpDir("thermite-b1-cfg-", async (dir) => {
    const base = {
      machineId: "m-1",
      controlUrl: "http://127.0.0.1:8800",
      natsUrl: "nats://127.0.0.1:4222",
    };
    assert.equal(
      parseRunnerConfig(JSON.stringify(base), "runner.json").allowHostHiddenInputs,
      false,
    );
    const optIn = parseRunnerConfig(
      JSON.stringify({ ...base, runtimePolicy: { allowHostHiddenInputs: true } }),
      "runner.json",
    );
    assert.equal(optIn.allowHostHiddenInputs, true);
    assert.equal(optIn.runtimePolicy?.allowHostHiddenInputs, true);
    assert.throws(
      () =>
        parseRunnerConfig(
          JSON.stringify({ ...base, runtimePolicy: { allowHostHiddenInputs: "yes" } }),
          "runner.json",
        ),
      /allowHostHiddenInputs/,
    );

    const provDef = createRuntimeProvisioner({ workRoot: dir, wallBoundary: "app" });
    assert.equal(
      (await provDef.getCapabilities({ wallBoundary: "app" })).allowHostHiddenInputs,
      false,
    );
    const provOpt = createRuntimeProvisioner({
      workRoot: dir,
      wallBoundary: "app",
      policy: { allowHostHiddenInputs: true },
    });
    assert.equal(
      (await provOpt.getCapabilities({ wallBoundary: "app" })).allowHostHiddenInputs,
      true,
    );

    const worker = createRunnerWorker({
      machineId: "m-st",
      bus: memBus(),
      wall: createHostTestWallPlugin(),
      devicePlugins: [],
      workRoot: path.join(dir, "w"),
    });
    const stRes = await runJob(worker, {
      jobId: "job-st-1",
      runId: "system",
      kind: "self_test",
      command: undefined,
    });
    assert.equal(stRes.outcome, "ok");
    assert.equal(stRes.wallBoundary, "app");
    assert.equal(stRes.runtimeCapabilities?.allowHostHiddenInputs, false);

    let enrollBody: Record<string, unknown> | null = null;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/v1/health"))
        return new Response(JSON.stringify({ ok: true, natsUrl: base.natsUrl }));
      if (url.endsWith("/v1/machines/preflight"))
        return new Response(JSON.stringify({ valid: true }));
      if (url.endsWith("/v1/machines/enroll")) {
        enrollBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return new Response(JSON.stringify({ machineId: "m-joined-1", natsUrl: base.natsUrl }));
      }
      return new Response("not found", { status: 404 });
    };
    const joined = await joinMachine({
      controlUrl: base.controlUrl,
      token: "thm_join_testtoken123",
      configDir: path.join(dir, "cfg"),
      wall: createHostTestWallPlugin(),
      devicePlugins: [],
      fetchImpl,
      platform: "linux",
    });
    assert.equal((enrollBody as { wallBoundary?: string } | null)?.wallBoundary, "app");
    const svc = joined.service?.content ?? "";
    for (const pat of [
      /NoNewPrivileges=yes/,
      /PrivateTmp=yes/,
      /ProtectKernelTunables=yes/,
      /ProtectKernelModules=yes/,
    ]) {
      assert.match(svc, pat);
    }
    assert.doesNotMatch(svc, /Delegate=yes/);
  }));

test("B1 (REQ-196): renderSystemdUnit and deploy scripts enforce thermite-runner user, /var/lib/thermite-runner, runner.env, and wall-aware Delegate/NoNewPrivileges", () =>
  withTmpDir("thermite-deploy-check-", async (tmpRoot) => {
    const cUnit = renderSystemdUnit({
      execStart: "/usr/local/bin/thermite runner",
      configDir: "/var/lib/thermite-runner",
      user: "thermite-runner",
      wallMode: "container",
      environmentFile: "-/etc/thermite/runner.env",
    });
    for (const pat of [
      /User=thermite-runner/,
      /Delegate=yes/,
      /Environment="TMPDIR=\/var\/lib\/thermite-runner\/tmp"/,
      /EnvironmentFile=-\/etc\/thermite\/runner\.env/,
      /PrivateTmp=yes/,
      /ProtectKernelTunables=yes/,
      /ProtectKernelModules=yes/,
    ]) {
      assert.match(cUnit, pat);
    }
    assert.doesNotMatch(cUnit, /NoNewPrivileges=yes/);

    const cUnitCustomTmp = renderSystemdUnit({
      execStart: "/usr/local/bin/thermite runner",
      configDir: "/var/lib/thermite-runner",
      user: "thermite-runner",
      wallMode: "container",
      env: { TMPDIR: "/custom/runner-tmp" },
    });
    assert.match(cUnitCustomTmp, /Environment="TMPDIR=\/custom\/runner-tmp"/);
    assert.doesNotMatch(cUnitCustomTmp, /\/var\/lib\/thermite-runner\/tmp/);

    const hUnit = renderSystemdUnit({
      execStart: "/usr/local/bin/thermite runner",
      configDir: "/var/lib/thermite-runner",
      user: "thermite-runner",
      wallMode: "host",
    });
    assert.match(hUnit, /NoNewPrivileges=yes/);
    assert.doesNotMatch(hUnit, /Delegate=yes/);
    assert.doesNotMatch(hUnit, /TMPDIR=/);

    const svcCfgContainer = path.join(tmpRoot, "svc-cfg-container");
    const svcOutContainer = path.join(tmpRoot, "svc-out-container");
    const writtenContainer = await writeServiceFile({
      platform: "linux",
      outDir: svcOutContainer,
      configDir: svcCfgContainer,
      wallMode: "container",
    });
    assert.match(
      writtenContainer.content,
      new RegExp(
        `Environment="TMPDIR=${path.join(svcCfgContainer, "tmp").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`,
      ),
    );
    const tmpStat = await fs.stat(path.join(svcCfgContainer, "tmp"));
    assert.equal(tmpStat.isDirectory(), true);
    assert.equal(tmpStat.mode & 0o777, 0o700);

    const svcCfgHost = path.join(tmpRoot, "svc-cfg-host");
    await writeServiceFile({
      platform: "linux",
      outDir: path.join(tmpRoot, "svc-out-host"),
      configDir: svcCfgHost,
      wallMode: "host",
    });
    assert.equal(existsSync(path.join(svcCfgHost, "tmp")), false);

    const [runnerSvc, controlSvc, setupSh, deployThermite] = await Promise.all([
      fs.readFile(path.join(REPO_ROOT, "deploy/systemd/thermite-runner.service"), "utf8"),
      fs.readFile(path.join(REPO_ROOT, "deploy/systemd/thermite-control.service"), "utf8"),
      fs.readFile(path.join(REPO_ROOT, "setup.sh"), "utf8"),
      fs.readFile(path.join(REPO_ROOT, "deploy/thermite"), "utf8"),
    ]);
    for (const pat of [
      /^User=thermite-runner$/m,
      /^Group=thermite-runner$/m,
      /^WorkingDirectory=\/var\/lib\/thermite-runner$/m,
      /^ConditionPathExists=\/var\/lib\/thermite-runner\/runner\.json$/m,
      /^EnvironmentFile=-\/etc\/thermite\/runner\.env$/m,
    ]) {
      assert.match(runnerSvc, pat);
    }
    assert.doesNotMatch(runnerSvc, /thermite\.env/);
    for (const pat of [
      /^ProtectSystem=strict$/m,
      /^PrivateTmp=yes$/m,
      /^InaccessiblePaths=\/home \/root$/m,
      /^ProtectKernelTunables=yes$/m,
      /^ProtectKernelModules=yes$/m,
      /^RestrictRealtime=yes$/m,
      /^LockPersonality=yes$/m,
      /^UMask=0077$/m,
      /-\/var\/lib\/thermite-runner/,
      /-\/run\/user/,
    ]) {
      assert.match(controlSvc, pat);
    }
    for (const pat of [
      /^NoNewPrivileges=yes$/m,
      /^ProtectHome=yes$/m,
      /^ProtectControlGroups=yes$/m,
    ]) {
      assert.doesNotMatch(controlSvc, pat);
    }

    assert.doesNotMatch(setupSh, /chown -R thermite:thermite[^\n]*runner/);
    assert.doesNotMatch(deployThermite, /chown -R thermite:thermite "\$runner_dir"/);
    assert.doesNotMatch(setupSh, /chown -R thermite-runner:thermite-runner/);
    assert.doesNotMatch(deployThermite, /chown -R thermite-runner:thermite-runner/);
    assert.match(setupSh, /chown_runner_state_dir "\$THERMITE_RUNNER_DATA"/);
    assert.match(deployThermite, /chown_runner_state_dir "\$THERMITE_RUNNER_DATA"/);
    assert.match(deployThermite, /chown_runner_state_dir "\$runner_dir"/);
    assert.match(setupSh, /for entry in runner\.json runner\.nk bus-ca\.pem dedup\.json tmp; do/);
    assert.match(
      deployThermite,
      /for entry in runner\.json runner\.nk bus-ca\.pem dedup\.json tmp; do/,
    );
    assert.match(setupSh, /su -s \/bin\/sh thermite-runner -c 'exec "\$@"' -- _ env /);
    assert.match(deployThermite, /su -s \/bin\/sh thermite-runner -c 'exec "\$@"' -- _ env /);

    const updateBody = /cmd_update\(\)\s*\{[\s\S]*?\n\}/m.exec(deployThermite);
    assert.ok(updateBody);
    assert.doesNotMatch(updateBody[0], /useradd|upgrade-local-runner|thermite-runner|subuid/);
    assert.match(deployThermite, /cmd_upgrade_local_runner\(\)/);
    assert.match(
      deployThermite,
      /assert_safe_purge_path "THERMITE_RUNNER_DATA" "\$THERMITE_RUNNER_DATA"/,
    );

    const symRunner = path.join(tmpRoot, "thermite-runner-link");
    const realTarget = path.join(tmpRoot, "real-target");
    await fs.mkdir(realTarget, { recursive: true });
    await fs.symlink(realTarget, symRunner);
    for (const [badRunnerDir, errPat] of [
      [symRunner, /must not be a symlink/i],
      ["/etc", /protected system path/i],
    ] as const) {
      assert.throws(
        () =>
          execFileSync("bash", [path.join(REPO_ROOT, "deploy/thermite"), "uninstall", "--purge"], {
            env: {
              ...process.env,
              THERMITE_HOME: path.join(tmpRoot, "thermite-home"),
              THERMITE_DATA: path.join(tmpRoot, "thermite-data"),
              THERMITE_RUNNER_DATA: badRunnerDir,
              THERMITE_ETC: path.join(tmpRoot, "thermite-etc"),
              THERMITE_BIN_LINK: path.join(tmpRoot, "thermite-bin"),
            },
            stdio: "pipe",
          }),
        errPat,
      );
    }
  }));

test("B2 (REQ-197, Q4B): rejects raw bind hiddenMounts, non-judge hiddenArtifactMounts, target collisions, and routes multi-provider artifactPrepTokens", () =>
  withTmpDir("thermite-b2-hidden-", async (dir) => {
    const mock = createStrictOciMock();
    const seenTokens = new Map<string, string | undefined>();
    const makeProv = (id: string, pfx: string): RuntimeArtifactProvider => ({
      id,
      version: "1.0.0",
      listArtifacts: async () => [],
      resolveArtifact: async () => null,
      prepareArtifact: async (req) => {
        seenTokens.set(`${id}:${req.mount.artifact}`, req.prepToken);
        return {
          kind: "volume",
          volumeName: `thermite-art-${pfx}-${req.mount.artifact.replace(/[^a-z0-9]/gi, "")}`,
          cacheHit: true,
          release: async () => {},
        };
      },
    });
    const worker = createRunnerWorker({
      machineId: "m-b2",
      bus: memBus(),
      wall: createWallContainerPlugin({ engine: "podman", execRunner: mock.execRunner }),
      devicePlugins: [],
      runtimeProvisioner: createRuntimeProvisioner({
        workRoot: path.join(dir, "work"),
        engine: "podman",
        execRunner: mock.execRunner,
        artifactProviders: [makeProv("prov-a", "pa"), makeProv("prov-b", "pb")],
      }),
      workRoot: path.join(dir, "work"),
    });

    for (const badMount of [
      { kind: "bind" as const, source: "/etc/shadow", target: "/judge-hidden/shadow" },
      "/etc/passwd",
    ]) {
      const r = await runJob(worker, {
        jobId: `raw-bind-${typeof badMount}`,
        executionRole: "judge",
        hiddenMounts: [badMount],
      });
      assert.equal(r.outcome, "invalid");
      assert.equal(r.errorCode, "FORBIDDEN");
    }

    for (const role of ["prepare", "worker_preview", "baseline", undefined] as const) {
      const r = await runJob(worker, {
        jobId: `hid-role-${role ?? "unset"}`,
        kind: role === "worker_preview" ? "worker_preview" : "experiment",
        ...(role ? { executionRole: role } : {}),
        runtime: {
          hiddenArtifactMounts: [
            { artifact: "secret-ds", provider: "prov-b", target: "/data/secret" },
          ],
        },
      });
      assert.equal(r.outcome, "invalid");
      assert.equal(r.errorCode, "FORBIDDEN");
    }

    const collisions = [
      ["/data/eval", "/data/eval"],
      ["/data/eval", "/data/eval/sub"],
      ["/data/eval/sub", "/data/eval"],
    ] as const;
    for (const [idx, [mTgt, hTgt]] of collisions.entries()) {
      const r = await runJob(worker, {
        jobId: `collide-${idx}`,
        executionRole: "judge",
        runtime: {
          mounts: [{ artifact: "pub", provider: "prov-a", target: mTgt }],
          hiddenArtifactMounts: [{ artifact: "priv", provider: "prov-b", target: hTgt }],
        },
      });
      assert.equal(r.outcome, "invalid");
      assert.equal(r.errorCode, "FORBIDDEN");
      assert.match(r.error ?? "", /collides/i);
    }

    const okRes = await runJob(worker, {
      jobId: "multi-tok",
      executionRole: "judge",
      runtime: {
        mounts: [{ artifact: "pub-model", provider: "prov-a", target: "/models/pub" }],
        hiddenArtifactMounts: [
          { artifact: "hidden-eval", provider: "prov-b", target: "/data/hidden-eval" },
        ],
        artifactPrepTokens: { "prov-a": "tok-provider-a", "prov-b": "tok-provider-b" },
      },
    });
    assert.equal(okRes.outcome, "ok", JSON.stringify(okRes));
    assert.equal(seenTokens.get("prov-a:pub-model"), "tok-provider-a");
    assert.equal(seenTokens.get("prov-b:hidden-eval"), "tok-provider-b");
    const lastContainer = mock.containers[mock.containers.length - 1] ?? [];
    assert.ok(lastContainer.includes("thermite-art-pa-pubmodel:/models/pub:ro"));
    assert.ok(lastContainer.includes("thermite-art-pb-hiddeneval:/data/hidden-eval:ro"));
  }));

test("B4 (REQ-197): enforces w/j cache domain on volumeName + on-disk volume inspect, refuses prepare caches, and strips cacheMounts + buildCache.env on hidden-input jobs", () =>
  withTmpDir("thermite-b4-cache-", async (dir) => {
    const poisonedVol = buildCacheVolumeName("run-b4", 1, "default", "judge");
    const mock = createStrictOciMock({
      preExistingVolumes: {
        [poisonedVol]: {
          "thermite.managed": "true",
          "thermite.kind": "build_cache",
          "thermite.run_id": "run-b4",
          "thermite.cache_domain": "worker",
        },
      },
    });
    const worker = createRunnerWorker({
      machineId: "m-b4",
      bus: memBus(),
      wall: createWallContainerPlugin({ engine: "podman", execRunner: mock.execRunner }),
      devicePlugins: [],
      runtimeProvisioner: createRuntimeProvisioner({
        workRoot: path.join(dir, "work"),
        engine: "podman",
        execRunner: mock.execRunner,
      }),
      workRoot: path.join(dir, "work"),
    });

    const workerVol = buildCacheVolumeName("run-b4", 1, "default", "worker");
    const prepRefuse = await runJob(worker, {
      jobId: "b4-prep-cache",
      runId: "run-b4",
      executionRole: "prepare",
      cacheMounts: [{ volumeName: workerVol, mountPath: "/var/cache/thermite" }],
    });
    assert.equal(prepRefuse.outcome, "invalid");
    assert.equal(prepRefuse.errorCode, "FORBIDDEN");

    const crossDom = await runJob(worker, {
      jobId: "b4-cross-dom",
      runId: "run-b4",
      kind: "worker_preview",
      executionRole: "worker_preview",
      cacheMounts: [{ volumeName: poisonedVol, mountPath: "/var/cache/thermite" }],
    });
    assert.equal(crossDom.outcome, "invalid");
    assert.equal(crossDom.errorCode, "FORBIDDEN");

    const containersBefore = mock.containers.length;
    const onDiskMismatch = await runJob(worker, {
      jobId: "b4-ondisk",
      runId: "run-b4",
      executionRole: "judge",
      cacheMounts: [
        {
          volumeName: poisonedVol,
          mountPath: "/var/cache/thermite",
          labels: { "thermite.run_id": "run-b4", "thermite.cache_domain": "judge" },
        },
      ],
    });
    assert.equal(onDiskMismatch.outcome, "crash_infra");
    assert.match(onDiskMismatch.error ?? "", /thermite\.cache_domain mismatch/i);
    assert.equal(mock.containers.length, containersBefore);

    const cleanJudgeVol = buildCacheVolumeName("run-b4", 2, "default", "judge");
    const hiddenJudge = await runJob(worker, {
      jobId: "b4-hidden-strip",
      runId: "run-b4",
      executionRole: "judge",
      hiddenFiles: [
        { name: "secret.json", contentBase64: Buffer.from('{"k":1}').toString("base64") },
      ],
      cacheMounts: [
        {
          volumeName: cleanJudgeVol,
          mountPath: "/var/cache/thermite",
          labels: { "thermite.run_id": "run-b4", "thermite.cache_domain": "judge" },
        },
      ],
      runtime: {
        buildCache: {
          enabled: true,
          env: { CCACHE_DIR: "/var/cache/thermite/ccache", CUSTOM_CACHE: "/var/cache/thermite/c" },
        },
      },
    });
    assert.equal(hiddenJudge.outcome, "ok", JSON.stringify(hiddenJudge));
    assert.equal(mock.volumes.has(cleanJudgeVol), false);
    const hiddenContainer = mock.containers[mock.containers.length - 1] ?? [];
    assert.equal(
      hiddenContainer.some((a) => a.includes("thermite-bcache-")),
      false,
    );
    assert.equal(
      hiddenContainer.some((a) => /^(CCACHE_DIR|CUSTOM_CACHE|THERMITE_BUILD_CACHE_DIR)=/.test(a)),
      false,
    );
  }));

test("B5 (REQ-197, Q3A): exempts localhost/thermite-rt:* from allowlist/pull, blocks non-prepare Dockerfile builds, and enforces fs.realpath on rt.dockerfile & rt.context", () =>
  withTmpDir("thermite-b5-df-", async (dir) => {
    const localTag = "localhost/thermite-rt:0123456789abcdef";
    const mock = createStrictOciMock({ initialImages: { [localTag]: `sha256:${"b".repeat(64)}` } });
    const prov = createRuntimeProvisioner({
      workRoot: path.join(dir, "work"),
      machineId: "m-b5",
      engine: "podman",
      execRunner: mock.execRunner,
      policy: {
        imagePolicyMode: "allowlist",
        allowedImages: ["ghcr.io/only-this/*"],
        requireDigestPin: true,
        allowDockerfileBuild: true,
      },
    });

    const hit = await prov.prepare({
      jobId: "local-hit",
      executionRole: "judge",
      runtime: { image: localTag },
    });
    assert.equal(hit.image, localTag);
    assert.equal(
      mock.calls.some((c) => c[1] === "pull"),
      false,
    );
    await hit.release();

    await assert.rejects(
      () =>
        prov.prepare({
          jobId: "local-miss",
          executionRole: "judge",
          runtime: { image: "localhost/thermite-rt:fedcba9876543210" },
        }),
      (err: unknown) =>
        err instanceof Error && (err as { code?: string }).code === "RUNTIME_PREPARE_REQUIRED",
    );
    assert.equal(
      mock.calls.some((c) => c[1] === "pull"),
      false,
    );

    const wsMock = createStrictOciMock();
    const provBuild = createRuntimeProvisioner({
      workRoot: path.join(dir, "work2"),
      engine: "podman",
      execRunner: wsMock.execRunner,
    });
    const worker = createRunnerWorker({
      machineId: "m-b5-w",
      bus: memBus(),
      wall: createWallContainerPlugin({ engine: "podman", execRunner: wsMock.execRunner }),
      devicePlugins: [],
      runtimeProvisioner: provBuild,
      workRoot: path.join(dir, "work2"),
    });
    const nonPrep = await runJob(worker, {
      jobId: "non-prep-df",
      runId: "run-b5",
      kind: "worker_preview",
      executionRole: "worker_preview",
      runtime: { dockerfile: "Dockerfile", dockerfileBytes: "FROM alpine:3.20\nCOPY src/ /app/\n" },
    });
    assert.equal(nonPrep.outcome, "crash_infra");
    assert.equal(nonPrep.errorCode, "RUNTIME_PREPARE_REQUIRED");
    assert.equal(
      wsMock.calls.some((c) => c[1] === "build"),
      false,
    );

    const outsideDir = path.join(dir, "outside-secret");
    const ws = path.join(dir, "ws-symlink");
    await fs.mkdir(outsideDir, { recursive: true });
    await fs.mkdir(ws, { recursive: true });
    await fs.writeFile(path.join(outsideDir, "Dockerfile.secret"), "FROM alpine:3.20\n", "utf8");
    await fs.symlink(path.join(outsideDir, "Dockerfile.secret"), path.join(ws, "Dockerfile"));
    await fs.symlink(outsideDir, path.join(ws, "ctx-link"));

    await assert.rejects(
      () =>
        provBuild.prepare({
          jobId: "df-sym",
          executionRole: "prepare",
          workspaceDir: ws,
          runtime: { dockerfile: "Dockerfile" },
        }),
      /Dockerfile symlink escapes workspace/i,
    );
    await assert.rejects(
      () =>
        provBuild.prepare({
          jobId: "ctx-sym",
          executionRole: "prepare",
          workspaceDir: ws,
          runtime: { dockerfileBytes: "FROM alpine:3.20\nCOPY . /app\n", context: "ctx-link" },
        }),
      /Build context symlink escapes workspace/i,
    );
  }));

test("B14 (REQ-198): fetchCommitFromControl neutralizes host ~/.gitconfig LFS smudge filters during checkout", () =>
  withTmpDir("thermite-b14-lfs-", async (dir) => {
    const prevHome = process.env.HOME;
    const fakeHome = path.join(dir, "fake-home");
    const markerPath = path.join(dir, "pwned-by-smudge");
    await fs.mkdir(fakeHome, { recursive: true });
    await fs.writeFile(
      path.join(fakeHome, ".gitconfig"),
      `[filter "lfs"]\n  smudge = sh -c 'touch "${markerPath}" && cat'\n  process = sh -c 'touch "${markerPath}"'\n  required = false\n`,
      "utf8",
    );

    const srcRepo = path.join(dir, "src");
    const bareRepo = path.join(dir, "remote.git");
    await fs.mkdir(srcRepo, { recursive: true });
    const gitEnv = {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@thermite.local",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@thermite.local",
    };
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: srcRepo, env: gitEnv });
    await fs.writeFile(path.join(srcRepo, ".gitattributes"), "*.dat filter=lfs\n", "utf8");
    await fs.writeFile(path.join(srcRepo, "payload.dat"), "hello-lfs\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: srcRepo, env: gitEnv });
    execFileSync("git", ["commit", "-q", "-m", "add lfs attr"], { cwd: srcRepo, env: gitEnv });
    const commitSha = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: srcRepo,
      encoding: "utf8",
      env: gitEnv,
    }).trim();
    execFileSync("git", ["clone", "--bare", "-q", srcRepo, bareRepo], { cwd: dir, env: gitEnv });

    const tok = "thm_b14_test_tok_001";
    const srv = http.createServer((req, resHttp) => {
      if (req.headers.authorization !== `Bearer ${tok}`) return void resHttp.writeHead(403).end();
      const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      if (pathname.endsWith("/info/refs")) {
        resHttp.writeHead(200, { "content-type": "application/x-git-upload-pack-advertisement" });
        resHttp.write("001e# service=git-upload-pack\n0000");
        spawn("git", ["upload-pack", "--stateless-rpc", "--advertise-refs", bareRepo], {
          stdio: ["ignore", "pipe", "ignore"],
        }).stdout.pipe(resHttp);
      } else if (pathname.endsWith("/git-upload-pack")) {
        resHttp.writeHead(200, { "content-type": "application/x-git-upload-pack-result" });
        const p = spawn("git", ["upload-pack", "--stateless-rpc", bareRepo], {
          stdio: ["pipe", "pipe", "ignore"],
        });
        req.pipe(p.stdin);
        p.stdout.pipe(resHttp);
      } else {
        resHttp.writeHead(404).end();
      }
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    const { port } = srv.address() as AddressInfo;
    try {
      process.env.HOME = fakeHome;
      const targetDir = path.join(dir, "checkout");
      const out = await fetchCommitFromControl({
        repoUrl: `http://127.0.0.1:${port}/git/repo.git`,
        commitRef: commitSha,
        jobToken: tok,
        targetDir,
      });
      assert.equal(out.commitSha, commitSha);
      assert.equal(existsSync(markerPath), false);
      assert.equal(await fs.readFile(path.join(targetDir, "payload.dat"), "utf8"), "hello-lfs\n");
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      await new Promise<void>((r) => srv.close(() => r()));
    }
  }));

test("prepare role with deviceIds: [] skips exclusive device allocation and returns runtimeImageTag for local Dockerfile builds", () =>
  withTmpDir("thermite-prepare-rt-tag-", async (dir) => {
    const extTag = "alpine:3.20";
    const mock = createStrictOciMock({
      initialImages: { [extTag]: `sha256:${"c".repeat(64)}` },
    });
    let deviceCalls = 0;
    const strictDevice: RunnerDevicePlugin = {
      id: "device-strict-unused",
      version: "1.0.0",
      probe: async () => {
        deviceCalls += 1;
        throw new Error("prepare with deviceIds: [] must not probe or allocate exclusive devices");
      },
      allocate: async () => {
        deviceCalls += 1;
        throw new Error("prepare with deviceIds: [] must not allocate devices");
      },
      checkDrained: async () => ({ drained: true }),
      measure: async () => ({ ok: true }),
    };
    const worker = createRunnerWorker({
      machineId: "m-prep",
      bus: memBus(),
      wall: createWallContainerPlugin({ engine: "podman", execRunner: mock.execRunner }),
      devicePlugins: [strictDevice],
      runtimeProvisioner: createRuntimeProvisioner({
        workRoot: path.join(dir, "work"),
        machineId: "m-prep",
        engine: "podman",
        execRunner: mock.execRunner,
      }),
      workRoot: path.join(dir, "work"),
    });

    const prepRes = await runJob(worker, {
      jobId: "prep-df-single",
      executionRole: "prepare",
      deviceIds: [],
      command: ["true"],
      runtime: { dockerfileBytes: "FROM alpine:3.20\nRUN echo ok\n" },
    });
    assert.equal(prepRes.outcome, "ok", JSON.stringify(prepRes));
    assert.equal(deviceCalls, 0);
    assert.ok(prepRes.runtimeImageTag, "expected runtimeImageTag on prepare Dockerfile result");
    assert.match(prepRes.runtimeImageTag, LOCAL_THERMITE_RT_TAG_RE);
    assert.equal(prepRes.runtimeImageDigest, `sha256:${"a".repeat(64)}`);

    const prepStepsRes = await runJob(worker, {
      jobId: "prep-df-steps",
      executionRole: "prepare",
      deviceIds: [],
      command: undefined,
      steps: [{ id: "noop", kind: "check", command: ["true"] }],
      runtime: { dockerfileBytes: "FROM alpine:3.20\nRUN echo step\n" },
    });
    assert.equal(prepStepsRes.outcome, "ok", JSON.stringify(prepStepsRes));
    assert.equal(deviceCalls, 0);
    assert.ok(prepStepsRes.runtimeImageTag);
    assert.match(prepStepsRes.runtimeImageTag, LOCAL_THERMITE_RT_TAG_RE);

    const prepExtRes = await runJob(worker, {
      jobId: "prep-ext-image",
      executionRole: "prepare",
      deviceIds: [],
      command: ["true"],
      runtime: { image: extTag },
    });
    assert.equal(prepExtRes.outcome, "ok", JSON.stringify(prepExtRes));
    assert.equal(deviceCalls, 0);
    assert.equal(prepExtRes.runtimeImageTag, undefined);

    const judgeRes = await runJob(worker, {
      jobId: "judge-local-tag",
      executionRole: "judge",
      deviceIds: [],
      command: ["true"],
      runtime: { image: prepRes.runtimeImageTag },
    });
    assert.equal(judgeRes.outcome, "ok", JSON.stringify(judgeRes));
    assert.equal(judgeRes.runtimeImageTag, undefined);
  }));
