#!/usr/bin/env node
// @ts-check
// Real headless Playwright Chromium E2E verification for
// `docs/plan/v1/phases/_completed/campaign-runtime-and-device-walls.md`.
// Runs outside `packages/*/tests/**/*.test.ts` so `npm test` stays fast and Node-only.
import { existsSync, readdirSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { createUser } from "@nats-io/nkeys";
import { bootstrapOwner, createControlServer, createMatmulSampleBareRepo } from "@thermite/control";
import { createPluginHost } from "@thermite/core/plugin";
import { createGrantFromProfile } from "@thermite/core/policy";
import { chromium } from "playwright-core";

/** @param {boolean} cond @param {string} msg */
function assert(cond, msg) {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}

/** @returns {string | undefined} */
function resolveChromium() {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
    return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  }
  try {
    if (existsSync(chromium.executablePath())) return undefined;
  } catch {
    // Fall through to cache lookup.
  }
  const dir = process.env.PLAYWRIGHT_BROWSERS_PATH || join(homedir(), ".cache", "ms-playwright");
  if (!existsSync(dir)) return undefined;
  for (const pre of ["chromium_headless_shell-", "chromium-"]) {
    for (const d of readdirSync(dir)
      .filter((n) => n.startsWith(pre))
      .sort()
      .reverse()) {
      for (const rel of [
        "chrome-headless-shell-linux64/chrome-headless-shell",
        "chrome-linux64/chrome",
        "chrome-linux/chrome",
      ]) {
        const p = join(dir, d, rel);
        if (existsSync(p)) return p;
      }
    }
  }
  return undefined;
}

/** @returns {Promise<import("@thermite/core/plugin").PluginSql & { end(): Promise<void> }>} */
async function createPgSql() {
  const db = new PGlite("memory://", { extensions: { pg_trgm } });
  await db.waitReady;
  let sp = 0;
  /** @param {any} t */
  const wrap = (t) => {
    const fn = async (/** @type {TemplateStringsArray} */ s, /** @type {unknown[]} */ ...v) => {
      let q = s[0] ?? "";
      for (let i = 0; i < v.length; i += 1) q += `$${i + 1}${s[i + 1] ?? ""}`;
      return (await t.query(q, v)).rows;
    };
    fn.unsafe = async (/** @type {string} */ q, /** @type {readonly unknown[] | undefined} */ p) =>
      (await t.query(q, p ? [...p] : undefined)).rows;
    fn.begin = async (/** @type {(tx: any) => Promise<any>} */ cb) => {
      if (t === db) return db.transaction((tx) => cb(wrap(tx)));
      const name = `sp_${++sp}`;
      await t.query(`SAVEPOINT ${name}`);
      try {
        const out = await cb(wrap(t));
        await t.query(`RELEASE SAVEPOINT ${name}`);
        return out;
      } catch (err) {
        await t.query(`ROLLBACK TO SAVEPOINT ${name}`);
        throw err;
      }
    };
    return /** @type {any} */ (fn);
  };
  const sql = wrap(db);
  sql.end = () => db.close();
  return sql;
}

const noop = async () => {};
const unsub = async () => ({ unsubscribe() {} });
const noopBus = /** @type {any} */ ({
  provisionStreams: noop,
  ensureRunnerConsumer: noop,
  publishEvent: noop,
  dispatchJob: async () => ({ duplicate: false }),
  cancelJob: noop,
  publishLive: noop,
  subscribeJobResults: unsub,
  subscribeHeartbeats: unsub,
  subscribeLive: unsub,
  reloadServer: noop,
  syncUsersConfig: noop,
  close: noop,
});

const repoRoot = process.cwd();
assert(
  existsSync(resolve(repoRoot, "packages/ui/dist/index.html")),
  "packages/ui/dist/index.html missing — run `npm run build:ui` first.",
);

const tempDir = await mkdtemp(join(tmpdir(), "thermite-rtw-pw-"));
const sql = await createPgSql();
const sampleRepo = await createMatmulSampleBareRepo(join(tempDir, "repos"), "rtw-demo");
const commitRef = sampleRepo.initialCommit;

/** @type {import("@thermite/core/api").DoorExecutor | null} */
let doorRef = null;
const pluginHost = createPluginHost({
  thermiteVersion: "1.0.0",
  callAction: (n, i, g) => {
    if (!doorRef) throw new Error("door not ready");
    return doorRef.execute(n, i, { principalId: "plugin:pw", grant: g, nowMs: Date.now() });
  },
  registerPluginActions: (p, b) => doorRef?.registerPluginActions(p, b),
  unregisterPluginActions: (p) => doorRef?.unregisterPluginActions(p),
});

const draculaCss = await readFile(resolve(repoRoot, "plugins/theme-dracula/theme.css"), "utf8");
await pluginHost.load({
  manifest: {
    name: "theme-dracula",
    version: "1.0.0",
    description: "Dracula theme",
    extensions: { "com.usethermite": { minThermite: "1.0.0", css: "./theme.css" } },
  },
  setup: (t) => {
    t.route(
      "GET",
      "/theme.css",
      () => ({ status: 200, headers: { "content-type": "text/css" }, body: draculaCss }),
      { auth: "public" },
    );
  },
});

const ctl = await createControlServer({
  sql,
  bus: noopBus,
  pluginHost,
  host: "127.0.0.1",
  port: 0,
  reposDir: join(tempDir, "repos"),
  secretKeyPath: join(tempDir, "secret.key"),
  natsUrl: "nats://127.0.0.1:4222",
  natsUsersConfig: {
    configPath: join(tempDir, "nats.conf"),
    controlPubKey: createUser().getPublicKey(),
    systemPubKey: createUser().getPublicKey(),
  },
  noAuthLoopback: false,
});
doorRef = ctl.door;

/** @type {import("playwright-core").Browser | null} */
let browser = null;

try {
  const creds = { username: "owner", password: "thermite-pw-password" };
  await bootstrapOwner(sql, creds.username, creds.password);
  const auth = {
    principalId: "owner:owner",
    grant: createGrantFromProfile({
      id: "gr-pw",
      label: "pw",
      profile: "owner",
      grantedBy: "owner",
    }),
    nowMs: Date.now(),
  };
  const actor = /** @type {const} */ ({
    principalId: "owner:owner",
    principalKind: "owner_session",
  });

  await ctl.door.execute(
    "settings.update",
    { patch: { onboarding: { step: 3, completed: true } } },
    auth,
  );
  if (ctl.providerStore) {
    const pv = await ctl.providerStore.connectProvider({
      id: "prv_pw",
      kind: "ollama",
      name: "Local Ollama",
      authKind: "local_http",
      apiShape: "openai_chat",
      baseUrl: "http://127.0.0.1:11434/v1",
      config: { defaultModel: "qwen2.5-coder:7b", modelIds: ["qwen2.5-coder:7b"] },
      enabled: true,
    });
    await ctl.providerStore.setWorkspaceDefaultProviderId(pv.id);
  }

  /**
   * @param {{
   *   machineId: string;
   *   name: string;
   *   status: "online" | "draining" | "offline" | "retired";
   *   wallPassed: boolean;
   *   wallDetail: string;
   *   devices: readonly Record<string, unknown>[];
   *   deviceProbes: readonly { devicePluginId: string; ok: boolean; probes: Record<string, string>; detail?: string }[];
   *   runtimeCapabilities: Record<string, unknown>;
   *   artifacts: readonly { name: string; kind: "file" | "dir"; sizeBytes?: number; available: boolean }[];
   * }} m
   */
  const seedMachine = async (m) => {
    await sql`
      INSERT INTO thermite_machines (machine_id, name, public_key, status, wall_plugin, wall_version, wall_passed, devices)
      VALUES (${m.machineId}, ${m.name}, ${`UKEY_${m.machineId}`}, ${m.status}, 'wall-container', '1.0.0', ${m.wallPassed}, ${JSON.stringify(m.devices)}::jsonb)
    `;
    await ctl.record.dispatch(
      /** @type {any} */ ({
        type: "machine.enrolled",
        machineId: m.machineId,
        devices: m.devices,
        wallPlugin: "wall-container",
        wallVersion: "1.0.0",
        deviceProbes: m.deviceProbes,
        runtimeCapabilities: m.runtimeCapabilities,
        artifacts: m.artifacts,
      }),
    );
    await ctl.record.dispatch(
      /** @type {any} */ ({
        type: "machine.wall_checked",
        machineId: m.machineId,
        passed: m.wallPassed,
        proofDigest: m.wallPassed ? "a".repeat(64) : "0".repeat(64),
        detail: m.wallDetail,
        deviceProbes: m.deviceProbes,
        runtimeCapabilities: m.runtimeCapabilities,
        artifacts: m.artifacts,
      }),
    );
    if (m.status !== "online") {
      await ctl.record.dispatch({
        type: "machine.status_changed",
        machineId: m.machineId,
        status: m.status,
      });
    }
  };

  // Machine 1: healthy CUDA + CDI ready + registered artifacts + cache
  await seedMachine({
    machineId: "mach_gpu_ok",
    name: "gpu-node-01",
    status: "online",
    wallPassed: true,
    wallDetail: "All container isolation and CDI probes passed",
    devices: [
      { id: "cpu-0", kind: "cpu", name: "CPU (64 cores)", memoryBytes: 128 * 1024 ** 3 },
      ...Array.from({ length: 8 }, (_, idx) => ({
        id: `cuda-${idx}`,
        kind: "cuda",
        name: "NVIDIA RTX 4090",
        memoryBytes: 24 * 1024 ** 3,
      })),
    ],
    deviceProbes: [
      {
        devicePluginId: "device-cuda",
        ok: true,
        probes: { CDI: "ready", driver: "580.178" },
        detail: "CDI ready · driver 580.178",
      },
    ],
    runtimeCapabilities: {
      containerEngine: "podman",
      cdiReady: true,
      allowDockerfileBuild: true,
      imagePolicyMode: "any",
      cacheUsedBytes: 5_368_709_120,
      cacheLimitBytes: 21_474_836_480,
      defaultImage: "docker.io/library/alpine:3.20",
    },
    artifacts: [
      { name: "models/llama-3", kind: "dir", sizeBytes: 15_000_000_000, available: true },
      { name: "datasets/bench-manifest", kind: "file", sizeBytes: 4096, available: true },
    ],
  });

  // Machine 2: degraded CUDA missing CDI spec (online with failing wall + deviceProbe)
  await seedMachine({
    machineId: "mach_gpu_deg",
    name: "gpu-node-02",
    status: "online",
    wallPassed: false,
    wallDetail: "Device readiness check failed: CUDA CDI spec missing.",
    devices: [
      { id: "cpu-0", kind: "cpu", name: "CPU (8 cores)", memoryBytes: 32 * 1024 ** 3 },
      {
        id: "cuda-0",
        kind: "cuda",
        name: "NVIDIA A100",
        memoryBytes: 80 * 1024 ** 3,
      },
    ],
    deviceProbes: [
      {
        devicePluginId: "device-cuda",
        ok: false,
        probes: { CDI: "missing" },
        detail:
          "CUDA container passthrough unavailable: /etc/cdi/nvidia.yaml not found. Run 'sudo nvidia-ctk cdi generate --output=/etc/cdi/nvidia.yaml' on gpu-node-02, then click Reverify & recover.",
      },
    ],
    runtimeCapabilities: {
      containerEngine: "podman",
      cdiReady: false,
      allowDockerfileBuild: true,
      imagePolicyMode: "any",
      cacheUsedBytes: 1_073_741_824,
      cacheLimitBytes: 21_474_836_480,
    },
    artifacts: [],
  });

  const proposedDockerfile = [
    "FROM nvidia/cuda:12.9.0-devel-ubuntu24.04",
    "RUN apt-get update && apt-get install -y --no-install-recommends python3 git",
  ].join("\n");

  /** @param {string} name */
  const seedBootstrapConfirmRun = async (name) => {
    const initialYaml = [
      `name: ${name}`,
      "mode: goal",
      `repo: ${sampleRepo.bareRepoPath}`,
      "device: cuda",
      "runtime:",
      "  bootstrap: true",
      '  guidance: "CUDA 12.9 sm_89, Python 3.11"',
      'objective: "Build and verify CUDA kernel smoke suite."',
    ].join("\n");
    const c = await ctl.door.execute("campaigns.create", { name, yaml: initialYaml }, auth);
    const r = await ctl.door.execute(
      "runs.start",
      {
        campaignId: c.campaignId,
        live: false,
        resources: {
          machines: [{ machineId: "mach_gpu_ok", cpuCores: 4, memoryMb: 8192, gpuCount: 1 }],
        },
      },
      auth,
    );
    const proposedYaml = [
      `name: ${name}`,
      "mode: goal",
      `repo: ${sampleRepo.bareRepoPath}`,
      "device: cuda",
      "runtime:",
      "  dockerfile_inline: |",
      "    FROM nvidia/cuda:12.9.0-devel-ubuntu24.04",
      "    RUN apt-get update && apt-get install -y --no-install-recommends python3 git",
      "  tmpfs_mb: 1024",
      "  max_procs: 1024",
      'objective: "Build and verify CUDA kernel smoke suite."',
      "build: python3 -m py_compile kernel.py",
      "check: python3 test_kernel.py",
      "goals:",
      '  - { id: smoke, run: "python3 bench.py --smoke" }',
    ].join("\n");
    await ctl.record.dispatch({
      type: "run.bootstrap_proposed",
      runId: r.runId,
      proposal: {
        yaml: proposedYaml,
        summary: "Detected CUDA + Python repo without Dockerfile; proposed inline Dockerfile.",
        editablePaths: ["kernel.py"],
        build: "python3 -m py_compile kernel.py",
        check: "python3 test_kernel.py",
        goals: [{ id: "smoke", run: "python3 bench.py --smoke" }],
        device: "cuda",
        runtime: {
          dockerfileInline: proposedDockerfile,
          tmpfsMb: 1024,
          tmpfsExec: false,
          maxProcs: 1024,
          prepareTimeoutMs: 600_000,
        },
      },
    });
    return r.runId;
  };

  // Run 1a (inspect across all 6 viewports/themes) & Run 1b (confirm click on 1440-light)
  const rBootInspect = await seedBootstrapConfirmRun("boot-runtime-inspect");
  const rBootConfirm = await seedBootstrapConfirmRun("boot-runtime-confirm");

  // Run 2: Focused blocking "Preparing runtime" screen (running, 0 attempts, building image)
  const prepYaml = [
    "name: goal-preparing-runtime",
    "mode: goal",
    `repo: ${sampleRepo.bareRepoPath}`,
    "device: cuda",
    "runtime:",
    "  dockerfile_inline: |",
    "    FROM nvidia/cuda:12.9.0-devel-ubuntu24.04",
    "    RUN apt-get update && apt-get install -y python3",
    "  tmpfs_mb: 1024",
    "  max_procs: 1024",
    "build: make -j8",
    "check: make test",
    "goals:",
    '  - { id: smoke, run: "./bench --smoke" }',
  ].join("\n");
  const cPrep = await ctl.door.execute(
    "campaigns.create",
    { name: "goal-preparing-runtime", yaml: prepYaml },
    auth,
  );
  const rPrep = await ctl.door.execute(
    "runs.start",
    {
      campaignId: cPrep.campaignId,
      live: false,
      resources: {
        machines: [{ machineId: "mach_gpu_ok", cpuCores: 4, memoryMb: 8192, gpuCount: 1 }],
      },
    },
    auth,
  );
  await ctl.record.dispatch({
    type: "run.runtime_prepare_updated",
    runId: rPrep.runId,
    status: "preparing",
    stage: "prepare_image",
    machineId: "mach_gpu_ok",
    image: "localhost/thermite-rt:a1b2c3d4e5f60708",
    detail: "STEP 2/3: RUN apt-get update && apt-get install -y python3 (zero secrets, online)",
  });

  /** @param {string} name */
  const seedActiveGoalRun = async (name) => {
    const activeYaml = [
      `name: ${name}`,
      "mode: goal",
      `repo: ${sampleRepo.bareRepoPath}`,
      "device: cuda",
      "runtime:",
      "  image: ghcr.io/acme/cuda12.9-zig0.17@sha256:4f8a0123456789abcdef0123456789abcdef0123456789abcdef0123456789ab",
      "  tmpfs_mb: 1024",
      "  max_procs: 1024",
      "  mounts:",
      "    - { artifact: models/llama-3, target: /models/llama-3, env: MODEL_PATH }",
      "build: zig build -Doptimize=fast",
      "check: zig build test",
      "goals:",
      '  - { id: smoke, run: "python3 bench.py smoke --out $THERMITE_ATTEMPT_ARTIFACTS/smoke.json" }',
      '  - { id: verify, run: "python3 bench.py verify --dir $THERMITE_ATTEMPT_ARTIFACTS" }',
    ].join("\n");
    const c = await ctl.door.execute("campaigns.create", { name, yaml: activeYaml }, auth);
    const r = await ctl.door.execute(
      "runs.start",
      {
        campaignId: c.campaignId,
        live: false,
        resources: {
          machines: [{ machineId: "mach_gpu_ok", cpuCores: 4, memoryMb: 8192, gpuCount: 1 }],
        },
      },
      auth,
    );
    const digest = "sha256:4f8a0123456789abcdef0123456789abcdef0123456789abcdef0123456789ab";
    const attId = `att_${name.replace(/[^a-z0-9]/gi, "_")}_1`;
    await ctl.record.dispatch({
      type: "run.runtime_prepare_updated",
      runId: r.runId,
      status: "ready",
      stage: "ready",
      machineId: "mach_gpu_ok",
      image: `ghcr.io/acme/cuda12.9-zig0.17@${digest}`,
      imageDigest: digest,
      cacheHit: true,
      detail: "Warm digest cache hit",
    });
    await ctl.record.dispatch({
      type: "attempt.submitted",
      runId: r.runId,
      attemptId: attId,
      laneId: "lane-1",
      commitRef,
      summary: "Single-build CUDA kernel + receipt verification",
    });
    await ctl.record.dispatch({
      type: "job.dispatched",
      runId: r.runId,
      machineId: "mach_gpu_ok",
      jobId: `job_${attId}`,
      kind: "experiment",
      attemptId: attId,
      laneId: "lane-1",
      deviceIds: ["cuda-0"],
      deadlineAt: Date.now() + 60_000,
    });
    await ctl.record.dispatch({
      type: "job.finished",
      runId: r.runId,
      machineId: "mach_gpu_ok",
      jobId: `job_${attId}`,
      outcome: "ok",
      runtimeImageDigest: digest,
      runtimeCacheHit: true,
      stepResults: [
        { id: "build", kind: "build", outcome: "ok", exitCode: 0, durationMs: 1850 },
        { id: "check", kind: "check", outcome: "ok", exitCode: 0, durationMs: 620 },
        { id: "smoke", kind: "goal", outcome: "ok", exitCode: 0, durationMs: 910 },
        { id: "verify", kind: "goal", outcome: "ok", exitCode: 0, durationMs: 410 },
      ],
    });
    await ctl.record.dispatch({
      type: "attempt.judged",
      runId: r.runId,
      attemptId: attId,
      runtimeImageDigest: digest,
      runtimeCacheHit: true,
      verdict: {
        outcome: "pass",
        metrics: { extra: { verifiersPassed: 2, thresholdsPassed: 2 } },
        details: {
          goalChecks: [
            {
              goalId: "smoke",
              command: "python3 bench.py smoke --out $THERMITE_ATTEMPT_ARTIFACTS/smoke.json",
              passed: true,
            },
            {
              goalId: "verify",
              command: "python3 bench.py verify --dir $THERMITE_ATTEMPT_ARTIFACTS",
              passed: true,
            },
          ],
        },
      },
      judgePlugin: "default",
      judgeVersion: "1.0.0",
    });
    await ctl.record.dispatch({
      type: "attempt.promoted",
      runId: r.runId,
      attemptId: attId,
      commitRef,
      metricDelta: 0,
      actor,
    });
    return { runId: r.runId, attemptId: attId };
  };

  const rActiveInspect = await seedActiveGoalRun("goal-active-inspect");
  const rActiveSave = await seedActiveGoalRun("goal-active-rebaseline");

  const exe = resolveChromium();
  browser = await chromium.launch({ headless: true, ...(exe ? { executablePath: exe } : {}) });

  /**
   * Checks zero horizontal overflow AND zero static colored/thick left borders on
   * static callouts/alerts/cards (`borderLeftWidth <= 1.5px` and no `inset 2px 0 0` stripe).
   * @param {import("playwright-core").Page} page
   * @param {string} lbl
   */
  const checkLayoutAndCraft = async (page, lbl) => {
    const res = await page.evaluate(() => {
      const g = /** @type {any} */ (globalThis);
      const iw = g.innerWidth;
      const sw = g.document.documentElement.scrollWidth;
      /** @type {string[]} */
      const leftBorderViolations = [];
      const staticEls = g.document.querySelectorAll(
        '[role="alert"], [data-slot="callout"], [data-testid^="machine-degraded-alert-"], [data-testid="mode-contract-note"], [data-testid^="machine-card-"]',
      );
      for (const el of staticEls) {
        const cs = g.getComputedStyle(el);
        const blw = Number.parseFloat(cs.borderLeftWidth || "0");
        const btw = Number.parseFloat(cs.borderTopWidth || "0");
        const boxShadow = cs.boxShadow || "";
        const isThickLeft = blw > 1.5 && blw > btw + 0.5;
        const isInsetStripe = /inset\s+[2-9]px\s+0px\s+0px/i.test(boxShadow);
        if (isThickLeft || isInsetStripe) {
          leftBorderViolations.push(
            `${el.tagName}[data-testid=${el.getAttribute("data-testid") || ""}]: blw=${blw}px shadow=${boxShadow}`,
          );
        }
      }
      return { iw, sw, leftBorderViolations };
    });
    assert(res.sw <= res.iw, `${lbl}: horizontal overflow ${res.sw}px > ${res.iw}px`);
    assert(
      res.leftBorderViolations.length === 0,
      `${lbl}: static colored/thick left border violation(s): ${res.leftBorderViolations.join("; ")}`,
    );
  };

  /**
   * Verifies 4-mode switcher buttons do not clip text and arrange 2x2 on mobile (390px).
   * @param {import("playwright-core").Page} page
   * @param {string} prefix
   * @param {number} viewportWidth
   * @param {string} lbl
   */
  const checkModeSwitcher = async (page, prefix, viewportWidth, lbl) => {
    const metrics = await page.evaluate((pfx) => {
      const g = /** @type {any} */ (globalThis);
      const keys = ["default", "oci", "dockerfile", "inline"];
      return keys.map((k) => {
        const el = g.document.querySelector(`[data-testid="${pfx}-mode-${k}"]`);
        if (!el) return { k, missing: true, clip: false, top: 0, left: 0, width: 0 };
        const rect = el.getBoundingClientRect();
        return {
          k,
          missing: false,
          clip: el.scrollWidth > el.clientWidth + 2,
          top: Math.round(rect.top),
          left: Math.round(rect.left),
          width: Math.round(rect.width),
        };
      });
    }, prefix);
    for (const m of metrics) {
      assert(!m.missing, `${lbl}: mode button ${prefix}-mode-${m.k} missing`);
      assert(!m.clip, `${lbl}: mode button ${prefix}-mode-${m.k} clipped text`);
      assert(m.width > 40, `${lbl}: mode button ${prefix}-mode-${m.k} collapsed (${m.width}px)`);
    }
    if (viewportWidth <= 420) {
      // Mobile 2x2 grid: 2 distinct rows, 2 items per row
      const uniqueRows = new Set(metrics.map((m) => Math.round(m.top / 8)));
      assert(
        uniqueRows.size === 2,
        `${lbl}: expected 2x2 mode switcher rows on mobile (${viewportWidth}px), got rows=${uniqueRows.size} (${JSON.stringify(metrics)})`,
      );
    }
  };

  for (const vp of [
    { width: 1440, height: 900 },
    { width: 390, height: 844 },
  ]) {
    for (const theme of /** @type {const} */ (["light", "dark", "dracula"])) {
      const lbl = `${vp.width}x${vp.height}-${theme}`;
      await ctl.door.execute(
        "settings.update",
        { patch: { theme: { plugin: theme === "dracula" ? "theme-dracula" : null } } },
        auth,
      );
      const ctx = await browser.newContext({
        viewport: vp,
        colorScheme: theme === "light" ? "light" : "dark",
      });
      const page = await ctx.newPage();
      page.setDefaultTimeout(10_000);
      /** @type {string[]} */
      const errs = [];
      page.on("console", (m) => {
        if (m.type() === "error") {
          errs.push(`console.error: ${m.text()}`);
          console.error(`[${lbl}] console.error:`, m.text());
        }
      });
      page.on("pageerror", (e) => {
        errs.push(`pageerror: ${e.message}`);
        console.error(`[${lbl}] pageerror:`, e.message);
      });
      page.on("response", async (r) => {
        if (r.status() >= 400) {
          const body = await r.text().catch(() => "");
          errs.push(`HTTP ${r.status()} ${r.url()} ${body.slice(0, 300)}`);
          console.error(`[${lbl}] HTTP ${r.status()}`, r.url(), body.slice(0, 300));
        }
      });
      await page.addInitScript(
        (mode) => {
          /** @type {any} */ (globalThis).localStorage.setItem("thermite-theme", mode);
        },
        theme === "light" ? "light" : "dark",
      );
      const loginRes = await ctx.request.post(`${ctl.url}/v1/auth/login`, { data: creds });
      assert(loginRes.ok(), `login failed (${lbl})`);

      // -----------------------------------------------------------------------
      // 1. COMPUTE VIEW
      // -----------------------------------------------------------------------
      await page.goto(`${ctl.url}/#/compute`, { waitUntil: "domcontentloaded" });
      await page.getByTestId("machine-card-mach_gpu_ok").waitFor({ state: "visible" });
      if (theme === "dracula") {
        await page.waitForFunction(
          () =>
            /** @type {any} */ (globalThis).document.documentElement.getAttribute("data-theme") ===
            "theme-dracula",
        );
      }

      const devicesTxt =
        (await page.getByTestId("machine-devices-summary-mach_gpu_ok").textContent()) ?? "";
      assert(
        devicesTxt.includes("Devices:") && devicesTxt.includes("CUDA"),
        `${lbl}: expected compact inline Devices summary with CUDA, got "${devicesTxt}"`,
      );
      const footTxt =
        (await page.getByTestId("machine-runtime-foot-mach_gpu_ok").textContent()) ?? "";
      assert(
        footTxt.includes("Artifacts (2)") && footTxt.includes("Cache ("),
        `${lbl}: expected Artifacts (2) & Cache summary, got "${footTxt}"`,
      );
      await page.getByTestId("prune-cache-mach_gpu_ok").waitFor({ state: "visible" });

      // Single inline M.Callout tone="wrong" inside degraded card, zero top-level duplicate banner
      const degCard = page.getByTestId("machine-card-mach_gpu_deg");
      await degCard.waitFor({ state: "visible" });
      const degAlert = page.getByTestId("machine-degraded-alert-mach_gpu_deg");
      await degAlert.waitFor({ state: "visible" });
      await degCard.getByTestId("reverify-recover-mach_gpu_deg").waitFor({ state: "visible" });
      const alertPlacement = await page.evaluate(() => {
        const g = /** @type {any} */ (globalThis);
        const insideCard = Boolean(
          g.document
            .querySelector('[data-testid="machine-degraded-alert-mach_gpu_deg"]')
            ?.closest('[data-testid="machine-card-mach_gpu_deg"]'),
        );
        const topAlerts = Array.from(g.document.querySelectorAll('[role="alert"]')).filter(
          (/** @type {any} */ el) => !el.closest('[data-testid^="machine-card-"]'),
        );
        const reverifyBtns = Array.from(g.document.querySelectorAll("button")).filter(
          (/** @type {any} */ b) => (b.textContent || "").includes("Reverify & recover"),
        );
        return {
          insideCard,
          topAlertCount: topAlerts.length,
          reverifyBtnCount: reverifyBtns.length,
        };
      });
      assert(alertPlacement.insideCard, `${lbl}: degraded alert must live inside degraded card`);
      assert(
        alertPlacement.topAlertCount === 0,
        `${lbl}: found redundant top-level degraded banner (${alertPlacement.topAlertCount})`,
      );
      assert(
        alertPlacement.reverifyBtnCount === 1,
        `${lbl}: expected single deduplicated Reverify & recover button, got ${alertPlacement.reverifyBtnCount}`,
      );
      await checkLayoutAndCraft(page, `${lbl}-compute`);

      if (vp.width === 1440 && theme === "light") {
        // Click Prune cache & Reverify & recover live against Control
        const pruneResp = page.waitForResponse(
          (r) =>
            r.url().includes("/v1/machines/mach_gpu_ok/runtime-cache/prune") &&
            r.request().method() === "POST",
        );
        await page.getByTestId("prune-cache-mach_gpu_ok").click();
        assert((await pruneResp).status() === 202, `${lbl}: prune_runtime_cache expected 202`);

        const reverifyResp = page.waitForResponse(
          (r) =>
            r.url().includes("/v1/machines/mach_gpu_deg/reverify") &&
            r.request().method() === "POST",
        );
        await page.getByTestId("reverify-recover-mach_gpu_deg").click();
        assert((await reverifyResp).ok(), `${lbl}: reverify expected 2xx`);
      }

      // -----------------------------------------------------------------------
      // 2. CAMPAIGNS > NEW
      // -----------------------------------------------------------------------
      await page.goto(`${ctl.url}/#/campaigns/new`, { waitUntil: "domcontentloaded" });
      await page
        .getByRole("radio", { name: "Research", exact: true })
        .waitFor({ state: "visible" });

      // 2a. Research hides device pool & runtime via modeRequirements
      await page.getByRole("radio", { name: "Research", exact: true }).click();
      await page.getByTestId("mode-contract-note").waitFor({ state: "visible" });
      assert(
        (await page.getByTestId("select-device-pool").count()) === 0,
        `${lbl}: Research must hide device pool`,
      );
      assert(
        (await page.getByTestId("rt-runtime-section").count()) === 0,
        `${lbl}: Research must hide runtime section`,
      );
      await checkLayoutAndCraft(page, `${lbl}-campaigns-new-research`);

      // 2b. Goal has zero top-level runtime clutter; collapsed Advanced shows Runtime: Auto (Bootstrap)
      await page.getByRole("radio", { name: "Goal", exact: true }).click();
      const foldAdv = page.getByTestId("fold-advanced");
      await foldAdv.waitFor({ state: "visible" });
      const advInitiallyOpen = await foldAdv.evaluate(
        (el) => /** @type {any} */ (el).open === true,
      );
      assert(!advInitiallyOpen, `${lbl}: Advanced fold should start collapsed`);
      const advSummaryTxt =
        (await page.getByTestId("advanced-runtime-summary").textContent()) ?? "";
      assert(
        advSummaryTxt.includes("Runtime: Auto (Bootstrap)"),
        `${lbl}: expected "Runtime: Auto (Bootstrap)" caption, got "${advSummaryTxt}"`,
      );
      await checkLayoutAndCraft(page, `${lbl}-campaigns-new-goal-collapsed`);

      // 2c. Expand Advanced -> Let bootstrap choose runtime ON by default + guidance
      await foldAdv.locator("summary").click();
      const bootCheck = page.getByTestId("check-runtime-bootstrap");
      await bootCheck.waitFor({ state: "visible" });
      assert(
        (await bootCheck.getAttribute("aria-checked")) === "true",
        `${lbl}: Let bootstrap choose runtime must be ON by default`,
      );
      await page.getByTestId("input-bootstrap-guidance").waitFor({ state: "visible" });

      // 2d. Uncheck -> manual override -> Inline Dockerfile starts EMPTY + live YAML updates
      await bootCheck.click();
      await checkModeSwitcher(page, "rt", vp.width, `${lbl}-campaigns-new-manual`);
      await page.getByTestId("rt-mode-inline").click();
      const inlineTa = page.getByTestId("rt-inline-dockerfile");
      await inlineTa.waitFor({ state: "visible" });
      assert(
        (await inlineTa.inputValue()) === "",
        `${lbl}: manual Inline Dockerfile must start EMPTY`,
      );
      const sampleInline = "FROM ubuntu:24.04\nRUN echo ok";
      await inlineTa.fill(sampleInline);
      const byteCounter = (await page.getByTestId("rt-inline-bytes").textContent()) ?? "";
      assert(
        !byteCounter.startsWith("0 "),
        `${lbl}: byte counter should update after typing, got "${byteCounter}"`,
      );
      const yamlPreviewTxt = (await page.locator("aside pre").first().textContent()) ?? "";
      assert(
        yamlPreviewTxt.includes("dockerfile_inline:") &&
          yamlPreviewTxt.includes("FROM ubuntu:24.04"),
        `${lbl}: live YAML preview missing dockerfile_inline update`,
      );
      await checkLayoutAndCraft(page, `${lbl}-campaigns-new-goal-manual`);

      // -----------------------------------------------------------------------
      // 3. BOOTSTRAP CONFIRMATION
      // -----------------------------------------------------------------------
      await page.goto(`${ctl.url}/#/runs/${rBootInspect}`, { waitUntil: "domcontentloaded" });
      await page.getByTestId("boot-chosen-badge").waitFor({ state: "visible" });
      const chosenTxt = (await page.getByTestId("boot-chosen-badge").textContent()) ?? "";
      assert(
        chosenTxt.includes("Chosen by bootstrap"),
        `${lbl}: expected Chosen by bootstrap badge, got "${chosenTxt}"`,
      );
      await checkModeSwitcher(page, "boot-rt", vp.width, `${lbl}-bootstrap-confirm`);
      const bootTa = page.getByTestId("boot-rt-inline-dockerfile");
      await bootTa.waitFor({ state: "visible" });
      assert(
        (await bootTa.inputValue()).includes("FROM nvidia/cuda:12.9.0-devel-ubuntu24.04"),
        `${lbl}: BootstrapView missing Teacher-proposed dockerfile_inline`,
      );
      await page.getByTestId("btn-confirm-bootstrap").waitFor({ state: "visible" });
      await checkLayoutAndCraft(page, `${lbl}-bootstrap-confirm`);

      if (vp.width === 1440 && theme === "light") {
        await page.goto(`${ctl.url}/#/runs/${rBootConfirm}`, { waitUntil: "domcontentloaded" });
        const confirmTa = page.getByTestId("boot-rt-inline-dockerfile");
        await confirmTa.waitFor({ state: "visible" });
        await confirmTa.fill(`${proposedDockerfile}\nENV THERMITE_TEST=1`);
        const confirmResp = page.waitForResponse(
          (r) =>
            r.url().includes(`/v1/runs/${rBootConfirm}/bootstrap/confirm`) &&
            r.request().method() === "POST",
        );
        await page.getByTestId("btn-confirm-bootstrap").click();
        assert((await confirmResp).ok(), `${lbl}: runs.confirm_bootstrap expected 200`);
      }

      // -----------------------------------------------------------------------
      // 4. RUN WORKSPACE — FOCUSED BLOCKING "PREPARING RUNTIME" SCREEN
      // -----------------------------------------------------------------------
      await page.goto(`${ctl.url}/#/runs/${rPrep.runId}`, { waitUntil: "domcontentloaded" });
      await page.getByTestId("runtime-preparing-screen").waitFor({ state: "visible" });
      await page.getByTestId("runtime-prepare-log").waitFor({ state: "visible" });
      assert(
        (await page.getByTestId("run-ops-rail").count()) === 0,
        `${lbl}: Preparing runtime screen must NOT show KPI/ops rail`,
      );
      assert(
        (await page.locator('[aria-label="Run views"] [role="tab"]').count()) === 0,
        `${lbl}: Preparing runtime screen must NOT show Run views tabs`,
      );
      assert(
        (await page.getByTestId("summary-goal").count()) === 0,
        `${lbl}: Preparing runtime screen must NOT show empty Summary view`,
      );
      await checkLayoutAndCraft(page, `${lbl}-run-preparing`);

      // -----------------------------------------------------------------------
      // 5. RUN WORKSPACE — ACTIVE WARM-CACHE RUN + SINGLE-BUILD STEPS + CONFIG SHEET
      // -----------------------------------------------------------------------
      await page.goto(`${ctl.url}/#/runs/${rActiveInspect.runId}`, {
        waitUntil: "domcontentloaded",
      });
      await page.getByTestId("runtime-provenance-strip").waitFor({ state: "visible" });
      const provTxt = (await page.getByTestId("runtime-provenance-strip").textContent()) ?? "";
      assert(
        provTxt.includes("sha256:4f8a") && provTxt.toLowerCase().includes("cached"),
        `${lbl}: runtime provenance strip missing digest/cached: "${provTxt}"`,
      );
      // Open Attempts tab -> select judged attempt -> verify shared-workspace steps[] checklist
      await page.locator('[aria-label="Run views"] [role="tab"]', { hasText: "Attempts" }).click();
      await page.getByText("Single-build CUDA kernel + receipt verification").first().click();
      await page.getByTestId("attempt-step-results").waitFor({ state: "visible" });
      const stepsTxt = (await page.getByTestId("attempt-step-results").textContent()) ?? "";
      assert(
        stepsTxt.includes("build") &&
          stepsTxt.includes("check") &&
          stepsTxt.includes("smoke") &&
          stepsTxt.includes("verify"),
        `${lbl}: attempt-step-results missing steps: "${stepsTxt}"`,
      );
      await checkLayoutAndCraft(page, `${lbl}-run-active-steps`);

      // Close mobile inspector sheet before opening the topbar More menu
      if (vp.width < 1024) {
        await page.keyboard.press("Escape");
        await page
          .locator('[data-slot="sheet-content"]')
          .waitFor({ state: "hidden" })
          .catch(() => {});
      }

      // Open Run Config Sheet via More menu -> Tier 3 runtime.* edit -> Review step
      await page.getByTestId("run-more-menu").first().click();
      await page.getByTestId("menu-item-config").click();
      await page.getByTestId("run-config-sheet").waitFor({ state: "visible" });
      const cfgImageInput = page.getByTestId("cfg-rt-oci-image");
      await cfgImageInput.waitFor({ state: "visible" });
      await cfgImageInput.fill(
        "ghcr.io/acme/cuda12.9-zig0.17@sha256:99990123456789abcdef0123456789abcdef0123456789abcdef0123456789ab",
      );
      await page.getByTestId("config-review-btn").click();
      await page.getByTestId("config-review-step").waitFor({ state: "visible" });
      const reviewTxt = (await page.getByTestId("config-review-step").textContent()) ?? "";
      assert(
        reviewTxt.includes("Judge contract change") && reviewTxt.includes("thermite.yaml"),
        `${lbl}: Tier 3 review step missing Judge contract callout or DiffView`,
      );
      await page.getByTestId("config-confirm-checkbox").waitFor({ state: "visible" });
      await page.getByTestId("config-apply-rebaseline-btn").waitFor({ state: "visible" });
      await checkLayoutAndCraft(page, `${lbl}-run-config-tier3`);

      // Live Tier 3 Apply & re-baseline once on 1440-light using dedicated run
      if (vp.width === 1440 && theme === "light") {
        await page.goto(`${ctl.url}/#/runs/${rActiveSave.runId}`, {
          waitUntil: "domcontentloaded",
        });
        await page.getByTestId("run-more-menu").first().click();
        await page.getByTestId("menu-item-config").click();
        await page.getByTestId("run-config-sheet").waitFor({ state: "visible" });
        await page
          .getByTestId("cfg-rt-oci-image")
          .fill(
            "ghcr.io/acme/cuda12.9-zig0.17@sha256:88880123456789abcdef0123456789abcdef0123456789abcdef0123456789ab",
          );
        await page.getByTestId("config-review-btn").click();
        await page.getByTestId("config-confirm-checkbox").click();
        const patchResp = page.waitForResponse(
          (r) =>
            r.url().includes(`/v1/runs/${rActiveSave.runId}/campaign`) &&
            r.request().method() === "PATCH",
        );
        await page.getByTestId("config-apply-rebaseline-btn").click();
        assert((await patchResp).ok(), `${lbl}: Tier 3 runtime Apply & re-baseline expected 200`);
      }

      assert(errs.length === 0, `${lbl}: runtime/console/HTTP errors: ${errs.join(" | ")}`);
      await ctx.close();
    }
  }

  console.log(
    "campaign-runtime-walls.playwright: ok (1440x900 & 390x844; Light/Dark/Dracula; Compute CDI/Artifacts/Cache/Prune/Inline Degraded Alert; Campaigns New Research hide & Goal Advanced Bootstrap/Manual empty Inline Dockerfile; BootstrapView editable Dockerfile & Confirm; Preparing runtime blocking screen; Active RunView provenance + 1x build steps[]; RunConfigSheet Tier 3 runtime diff & Apply & re-baseline; 0 errors, 0px overflow, 0 static left borders)",
  );
} finally {
  if (browser) await browser.close().catch(() => {});
  await ctl.close().catch(() => {});
  await sql.end().catch(() => {});
  await rm(tempDir, { recursive: true, force: true }).catch(() => {});
}
