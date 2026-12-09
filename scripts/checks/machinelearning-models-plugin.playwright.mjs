#!/usr/bin/env node
// @ts-check
// Real headless Playwright Chromium E2E verification for
// `docs/plan/v1/phases/_completed/machinelearning-models-plugin.md` (Gate 6 M3).
// Verifies BOTH Plugin Enabled and Plugin Disabled states across 1440x900 & 390x844
// in Light and Dark modes against an in-process PGlite + Control + built UI server.
import { existsSync, readdirSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { createUser } from "@nats-io/nkeys";
import { bootstrapOwner, createControlServer, createMatmulSampleBareRepo } from "@thermite/control";
import { createPluginHost } from "@thermite/core/plugin";
import { createGrantFromProfile } from "@thermite/core/policy";
import { chromium } from "playwright-core";
import {
  createMachineLearningModelsPlugin,
  createMlModelStore,
} from "../../plugins/machinelearning-models/src/index.ts";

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

const COMMIT_SHA = "7a3f9c2e1b8d4a0f6c5e3d2b1a9f8e7d6c5b4a3f";
const WEIGHT_SHA = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";
const CONFIG_SHA = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

/** @returns {typeof fetch} */
function createFakeHfFetch() {
  return /** @type {typeof fetch} */ (
    async (input) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/models/Qwen/Qwen2.5-7B-Instruct-GGUF/revision/")) {
        return new Response(
          JSON.stringify({
            sha: COMMIT_SHA,
            gated: false,
            private: false,
            cardData: { license: "apache-2.0" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes(`/api/models/Qwen/Qwen2.5-7B-Instruct-GGUF/tree/${COMMIT_SHA}`)) {
        return new Response(
          JSON.stringify([
            {
              type: "file",
              path: "qwen2.5-7b-instruct-q4_k_m.gguf",
              size: 5_025_112_064,
              lfs: { oid: WEIGHT_SHA, size: 5_025_112_064 },
            },
            {
              type: "file",
              path: "config.json",
              size: 1024,
              lfs: { oid: CONFIG_SHA, size: 1024 },
            },
          ]),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/whoami-v2")) {
        return new Response(JSON.stringify({ name: "demo-owner", type: "user" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("Not Found", { status: 404 });
    }
  );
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

const screenshotDir = process.env.THERMITE_PW_SCREENSHOT_DIR
  ? resolve(process.env.THERMITE_PW_SCREENSHOT_DIR)
  : null;
if (screenshotDir) {
  await mkdir(screenshotDir, { recursive: true });
}
/** @type {Array<{ path: string; desc: string }>} */
const savedScreenshots = [];

/**
 * @param {import("playwright-core").Page} page
 * @param {string} filename
 * @param {string} desc
 */
async function maybeScreenshot(page, filename, desc) {
  if (!screenshotDir) return;
  const fullPath = join(screenshotDir, filename);
  await page.screenshot({ path: fullPath, fullPage: false });
  savedScreenshots.push({ path: fullPath, desc });
}

const tempDir = await mkdtemp(join(tmpdir(), "thermite-ml-pw-"));
const sql = await createPgSql();
const sampleRepo = await createMatmulSampleBareRepo(join(tempDir, "repos"), "ml-demo");
const commitRef = sampleRepo.initialCommit;

/** @type {import("@thermite/core/api").DoorExecutor | null} */
let doorRef = null;
/** @type {Awaited<ReturnType<typeof createControlServer>> | null} */
let ctlRef = null;
const pluginSecretsMap = new Map();
const pluginSecrets = {
  /** @param {string} k */
  async get(k) {
    return pluginSecretsMap.get(k) ?? null;
  },
  /** @param {string} k @param {string} v */
  async set(k, v) {
    pluginSecretsMap.set(k, v);
  },
  /** @param {string} k */
  async delete(k) {
    pluginSecretsMap.delete(k);
  },
};

const pluginHost = createPluginHost({
  thermiteVersion: "1.0.0",
  callAction: (n, i, g) => {
    if (!doorRef) throw new Error("door not ready");
    return doorRef.execute(n, i, { principalId: "plugin:pw", grant: g, nowMs: Date.now() });
  },
  registerPluginActions: (p, b) => doorRef?.registerPluginActions(p, b),
  unregisterPluginActions: (p) => doorRef?.unregisterPluginActions(p),
  dispatchMachineArtifactOp: async (_pluginName, req) => ({
    jobId: `job_art_${req.op}_${req.machineId}`,
    machineId: req.machineId,
    queued: true,
    outcome: "ok",
    detail: `Queued ${req.op} on ${req.machineId}`,
  }),
});

/** @type {Record<string, any>} */
const machineSeeds = {};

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
  onSetMachineArtifactStorage: async (machineId, artifactStorage) => {
    const seed = machineSeeds[machineId];
    const previousStorage = seed?.runtimeCapabilities?.artifactStorage;
    if (seed && ctlRef) {
      seed.runtimeCapabilities = {
        ...seed.runtimeCapabilities,
        artifactStorage,
      };
      await ctlRef.record.dispatch(
        /** @type {any} */ ({
          type: "machine.heartbeat",
          machineId,
          devices: [],
          activeJobs: [],
          runtimeCapabilities: seed.runtimeCapabilities,
          artifacts: seed.artifacts,
        }),
      );
    }
    return {
      machineId,
      artifactStorage,
      ...(previousStorage ? { previousStorage } : {}),
      updatedAt: new Date().toISOString(),
    };
  },
});
doorRef = ctl.door;
ctlRef = ctl;

// Load real plugins/machinelearning-models into Control's PluginHost
const mlPlugin = createMachineLearningModelsPlugin({
  fetch: createFakeHfFetch(),
  resolveHost: async () => ["203.0.113.10"],
});
await pluginHost.load({
  manifest: mlPlugin.manifest,
  setup: mlPlugin.setup,
  sql,
  secrets: pluginSecrets,
});

/** @type {import("playwright-core").Browser | null} */
let browser = null;

try {
  const creds = { username: "owner", password: "thermite-pw-password" };
  await bootstrapOwner(sql, creds.username, creds.password);
  const auth = {
    principalId: "owner:owner",
    grant: createGrantFromProfile({
      id: "gr-ml-pw",
      label: "pw",
      profile: "owner",
      grantedBy: "owner",
    }),
    nowMs: Date.now(),
  };

  await ctl.door.execute(
    "settings.update",
    { patch: { onboarding: { step: 3, completed: true } } },
    auth,
  );
  if (ctl.providerStore) {
    const pv = await ctl.providerStore.connectProvider({
      id: "prv_ml_pw",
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

  /** @param {any} m */
  const seedMachine = async (m) => {
    machineSeeds[m.machineId] = m;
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
        proofDigest: "a".repeat(64),
        detail: m.wallDetail,
        deviceProbes: m.deviceProbes,
        runtimeCapabilities: m.runtimeCapabilities,
        artifacts: m.artifacts,
      }),
    );
    await ctl.record.dispatch(
      /** @type {any} */ ({
        type: "machine.heartbeat",
        machineId: m.machineId,
        devices: [],
        activeJobs: [],
        runtimeCapabilities: m.runtimeCapabilities,
        artifacts: m.artifacts,
      }),
    );
  };

  await seedMachine({
    machineId: "mach_gpu_ok",
    name: "gpu-node-01",
    status: "online",
    wallPassed: true,
    wallDetail: "All container isolation and CDI probes passed",
    devices: [
      { id: "cpu-0", kind: "cpu", name: "CPU (64 cores)", memoryBytes: 128 * 1024 ** 3 },
      ...Array.from({ length: 4 }, (_, idx) => ({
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
      cacheLimitBytes: 42_949_672_960,
      defaultImage: "docker.io/library/alpine:3.20",
      artifactStorage: "container_volume",
      artifactStorageLocked: false,
      artifactCacheUsedBytes: 5_025_112_064,
      artifactCacheLimitBytes: 214_748_364_800,
      artifactProviders: ["machinelearning-models"],
    },
    artifacts: [
      {
        name: "ml/qwen2.5-7b-instruct-gguf",
        kind: "dir",
        provider: "machinelearning-models",
        source: "cached",
        storage: "container_volume",
        digest: `sha256:${WEIGHT_SHA}`,
        revision: COMMIT_SHA,
        sizeBytes: 5_025_112_064,
        available: true,
      },
      { name: "datasets/bench-manifest", kind: "file", sizeBytes: 4096, available: true },
    ],
  });

  await seedMachine({
    machineId: "mach_host_ok",
    name: "gpu-node-02",
    status: "online",
    wallPassed: true,
    wallDetail: "Container isolation verified (runner_host CAS enabled)",
    devices: [
      { id: "cpu-0", kind: "cpu", name: "CPU (32 cores)", memoryBytes: 64 * 1024 ** 3 },
      { id: "cuda-0", kind: "cuda", name: "NVIDIA A100", memoryBytes: 80 * 1024 ** 3 },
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
      cacheUsedBytes: 2_147_483_648,
      cacheLimitBytes: 42_949_672_960,
      artifactStorage: "runner_host",
      artifactStorageLocked: false,
      artifactCacheUsedBytes: 8_589_934_592,
      artifactCacheLimitBytes: 214_748_364_800,
      artifactProviders: ["machinelearning-models"],
    },
    artifacts: [
      {
        name: "ml/local/llama-3.2-3b",
        kind: "dir",
        provider: "machinelearning-models",
        source: "local",
        storage: "runner_host",
        sizeBytes: 8_589_934_592,
        available: true,
      },
    ],
  });

  // Pin a real model via plugin action so Models catalog has rich files/machines/manifest data
  const pinnedRes = /** @type {any} */ (
    await ctl.door.execute(
      /** @type {any} */ ("ml.models.pin"),
      {
        slug: "ml/qwen2.5-7b-instruct-gguf",
        sourceKind: "huggingface",
        repoId: "Qwen/Qwen2.5-7B-Instruct-GGUF",
        revision: "main",
      },
      auth,
    )
  );
  const pinnedSlug = pinnedRes.model.slug;
  assert(pinnedSlug === "ml/qwen2.5-7b-instruct-gguf", `unexpected pinned slug: ${pinnedSlug}`);

  // Also record machine presence in plugin store so Models > Machines tab shows live presence
  await createMlModelStore(sql).upsertMachinePresence({
    machineId: "mach_gpu_ok",
    slug: pinnedSlug,
    source: "cached",
    storageTarget: "container_volume",
    status: "verified",
    digest: `sha256:${WEIGHT_SHA}`,
    sizeBytes: 5_025_112_064,
    activeRunCount: 1,
    format: "gguf",
    hasPickleWeights: false,
  });

  // Seed a Run Preparing run in Stage 1: prepare_artifacts
  const prepYaml = [
    "name: ml-stage1-preparing",
    "mode: goal",
    `repo: ${sampleRepo.bareRepoPath}`,
    "device: cuda",
    "runtime:",
    "  image: ghcr.io/acme/cuda12.9-llama@sha256:4f8a0123456789abcdef0123456789abcdef0123456789abcdef0123456789ab",
    "  mounts:",
    `    - artifact: ${pinnedSlug}`,
    "      target: /models/qwen2.5-7b",
    "      env: MODEL_PATH",
    "      provider: machinelearning-models",
    "      source: hf:Qwen/Qwen2.5-7B-Instruct-GGUF",
    `      revision: ${COMMIT_SHA}`,
    `      digest: sha256:${WEIGHT_SHA}`,
    "build: make -j8",
    "check: make test",
    "goals:",
    '  - { id: smoke, run: "./bench --smoke" }',
  ].join("\n");
  const cPrep = await ctl.door.execute(
    "campaigns.create",
    { name: "ml-stage1-preparing", yaml: prepYaml },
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
  await ctl.record.dispatch(
    /** @type {any} */ ({
      type: "run.runtime_prepare_updated",
      runId: rPrep.runId,
      status: "preparing",
      stage: "prepare_artifacts",
      machineId: "mach_gpu_ok",
      detail: "Staging verified artifact ml/qwen2.5-7b-instruct-gguf into thermite-art-* volume",
      artifacts: [
        {
          artifact: pinnedSlug,
          provider: "machinelearning-models",
          stage: "downloading",
          storageTarget: "container_volume",
          bytesDone: 3_366_825_082,
          bytesTotal: 5_025_112_064,
          rateBps: 125_829_120,
          digest: `sha256:${WEIGHT_SHA}`,
          detail: "Streaming qwen2.5-7b-instruct-q4_k_m.gguf (67%)",
        },
      ],
    }),
  );

  // Seed a Bootstrap Confirm run with proposed runtime mounts
  const bootYaml = [
    "name: ml-bootstrap-confirm",
    "mode: goal",
    `repo: ${sampleRepo.bareRepoPath}`,
    "device: cuda",
    "runtime:",
    "  bootstrap: true",
    'objective: "Optimize Qwen2.5-7B quantization throughput."',
  ].join("\n");
  const cBoot = await ctl.door.execute(
    "campaigns.create",
    { name: "ml-bootstrap-confirm", yaml: bootYaml },
    auth,
  );
  const rBoot = await ctl.door.execute(
    "runs.start",
    {
      campaignId: cBoot.campaignId,
      live: false,
      resources: {
        machines: [{ machineId: "mach_gpu_ok", cpuCores: 4, memoryMb: 8192, gpuCount: 1 }],
      },
    },
    auth,
  );
  await ctl.record.dispatch(
    /** @type {any} */ ({
      type: "run.bootstrap_proposed",
      runId: rBoot.runId,
      proposal: {
        yaml: prepYaml,
        summary: "Detected GGUF benchmark requiring Qwen2.5-7B pinned artifact mount.",
        editablePaths: ["kernel.py"],
        build: "make -j8",
        check: "make test",
        goals: [{ id: "smoke", run: "./bench --smoke" }],
        device: "cuda",
        runtime: {
          image:
            "ghcr.io/acme/cuda12.9-llama@sha256:4f8a0123456789abcdef0123456789abcdef0123456789abcdef0123456789ab",
          mounts: [
            {
              artifact: pinnedSlug,
              target: "/models/qwen2.5-7b",
              env: "MODEL_PATH",
              provider: "machinelearning-models",
              source: "hf:Qwen/Qwen2.5-7B-Instruct-GGUF",
              revision: COMMIT_SHA,
              digest: `sha256:${WEIGHT_SHA}`,
            },
          ],
        },
      },
    }),
  );

  // Seed an active run for RunConfigSheet inspection
  const cActive = await ctl.door.execute(
    "campaigns.create",
    { name: "ml-active-run", yaml: prepYaml },
    auth,
  );
  const rActive = await ctl.door.execute(
    "runs.start",
    {
      campaignId: cActive.campaignId,
      live: false,
      resources: {
        machines: [{ machineId: "mach_gpu_ok", cpuCores: 4, memoryMb: 8192, gpuCount: 1 }],
      },
    },
    auth,
  );
  await ctl.record.dispatch({
    type: "run.runtime_prepare_updated",
    runId: rActive.runId,
    status: "ready",
    stage: "ready",
    machineId: "mach_gpu_ok",
    image:
      "ghcr.io/acme/cuda12.9-llama@sha256:4f8a0123456789abcdef0123456789abcdef0123456789abcdef0123456789ab",
    imageDigest: "sha256:4f8a0123456789abcdef0123456789abcdef0123456789abcdef0123456789ab",
    cacheHit: true,
    detail: "Warm digest cache hit",
  });
  await ctl.record.dispatch({
    type: "attempt.submitted",
    runId: rActive.runId,
    attemptId: "att_ml_1",
    laneId: "lane-1",
    commitRef,
    summary: "Baseline Q4_K_M matvec kernel",
  });

  const exe = resolveChromium();
  browser = await chromium.launch({ headless: true, ...(exe ? { executablePath: exe } : {}) });

  /**
   * Verifies 0px horizontal overflow AND 0 non-selected colored/thick left borders
   * (`left-border = selected only`).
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
        '[role="alert"], [role="status"], [data-slot="callout"], [data-testid^="machine-card-"], [data-testid="machine-wall-section"], [data-testid="machine-storage-section"], section',
      );
      for (const el of staticEls) {
        if (
          el.getAttribute("aria-selected") === "true" ||
          el.getAttribute("aria-checked") === "true" ||
          el.getAttribute("aria-current") === "page"
        ) {
          continue;
        }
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
   * @param {boolean} pluginEnabled
   */
  const runMatrix = async (pluginEnabled) => {
    if (!browser) throw new Error("browser not launched");
    const activeBrowser = browser;
    const modeTag = pluginEnabled ? "enabled" : "disabled";
    for (const vp of [
      { width: 1440, height: 900 },
      { width: 390, height: 844 },
    ]) {
      for (const theme of /** @type {const} */ (["light", "dark"])) {
        const lbl = `${modeTag}-${vp.width}x${vp.height}-${theme}`;
        const ctx = await activeBrowser.newContext({
          viewport: vp,
          colorScheme: theme,
        });
        const page = await ctx.newPage();
        page.setDefaultTimeout(12_000);
        /** @type {string[]} */
        const errs = [];
        let mlUiRequested = false;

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
        page.on("request", (req) => {
          if (req.url().includes("/v1/plugins/machinelearning-models/ui.js")) {
            mlUiRequested = true;
          }
        });
        page.on("response", async (r) => {
          if (r.status() >= 400) {
            const body = await r.text().catch(() => "");
            errs.push(`HTTP ${r.status()} ${r.url()} ${body.slice(0, 300)}`);
            console.error(`[${lbl}] HTTP ${r.status()}`, r.url(), body.slice(0, 300));
          }
        });
        await page.addInitScript((mode) => {
          /** @type {any} */ (globalThis).localStorage.setItem("thermite-theme", mode);
          /** @type {any} */ (globalThis).localStorage.removeItem(
            "thermite:callout:dismissed:machine-storage-boundary",
          );
          /** @type {any} */ (globalThis).localStorage.removeItem(
            "thermite:callout:dismissed:ml-setup-access-note",
          );
        }, theme);

        const loginRes = await ctx.request.post(`${ctl.url}/v1/auth/login`, { data: creds });
        assert(loginRes.ok(), `login failed (${lbl})`);

        // -------------------------------------------------------------------
        // 1. COMPUTE VIEW (clean 1-line summary, no redundant bottom link)
        // -------------------------------------------------------------------
        await page.goto(`${ctl.url}/#/compute`, { waitUntil: "domcontentloaded" });
        const gpuCard = page.getByTestId("machine-card-mach_gpu_ok");
        await gpuCard.waitFor({ state: "visible" });

        if (pluginEnabled) {
          const summaryBand = page.getByTestId("machine-plugin-summary-mach_gpu_ok");
          await summaryBand.waitFor({ state: "visible" });
          const summaryTxt = (await summaryBand.textContent()) ?? "";
          assert(
            summaryTxt.includes("ML Models: 1 cached"),
            `${lbl}: expected 1-line ML Models summary, got "${summaryTxt}"`,
          );
          const cardTxt = (await gpuCard.textContent()) ?? "";
          assert(
            !cardTxt.includes("Inspect cache & models"),
            `${lbl}: redundant bottom link found in Compute card`,
          );
          assert(
            (await gpuCard.locator("table").count()) === 0,
            `${lbl}: Compute list card must not contain multi-row tables`,
          );
        } else {
          // Wait briefly so plugin loader settles, then confirm 0 ML chrome
          await page.waitForTimeout(300);
          assert(
            (await page.getByTestId("machine-plugin-summary-mach_gpu_ok").count()) === 0,
            `${lbl}: disabled plugin must render 0 compute.machine.summary nodes`,
          );
        }
        await checkLayoutAndCraft(page, `${lbl}-compute`);

        // Click Details -> MachineDetailView (#/compute/mach_gpu_ok)
        await page.getByTestId("machine-details-btn-mach_gpu_ok").click();
        await page.getByTestId("machine-detail-view").waitFor({ state: "visible" });
        assert(
          page.url().includes("#/compute/mach_gpu_ok"),
          `${lbl}: expected #/compute/mach_gpu_ok, got ${page.url()}`,
        );

        // Verify Core MachineDetailView sections work in BOTH enabled & disabled modes
        await page.getByTestId("machine-wall-section").waitFor({ state: "visible" });
        await page.getByTestId("machine-storage-section").waitFor({ state: "visible" });
        const volOpt = page.getByTestId("artifact-storage-opt-container_volume");
        const hostOpt = page.getByTestId("artifact-storage-opt-runner_host");
        await volOpt.waitFor({ state: "visible" });
        await hostOpt.waitFor({ state: "visible" });

        // Verify dismissible M.Callout hide & restore on MachineDetailView
        const boundaryCallout = page.getByTestId("machine-storage-boundary-callout");
        await boundaryCallout.waitFor({ state: "visible" });
        await boundaryCallout.locator('[data-slot="callout-dismiss"]').click();
        await boundaryCallout.waitFor({ state: "hidden" });
        const restoreBtn = page.getByTestId("machine-storage-boundary-callout-restore");
        await restoreBtn.waitFor({ state: "visible" });
        await restoreBtn.click();
        await boundaryCallout.waitFor({ state: "visible" });

        if (pluginEnabled) {
          const detailSlot = page.getByTestId("machine-detail-plugin-slots");
          await detailSlot.waitFor({ state: "visible" });
          const detailTxt = (await detailSlot.textContent()) ?? "";
          assert(
            detailTxt.includes("ML Models & Cache") && detailTxt.includes(pinnedSlug),
            `${lbl}: compute.machine.detail missing ML Models inventory: "${detailTxt}"`,
          );
          if (vp.width === 1440 && theme === "light") {
            await maybeScreenshot(
              page,
              "01-machine-detail-1440-light.png",
              "MachineDetailView (#/compute/mach_gpu_ok) with Artifact storage selector, dismissible M.Callout, and ML Models & Cache slot (1440x900 Light)",
            );
            // Live switch container_volume -> runner_host -> container_volume via Core action
            const switchResp = page.waitForResponse(
              (r) =>
                r.url().includes("/v1/machines/mach_gpu_ok/artifact-storage") &&
                r.request().method() === "PATCH",
            );
            await hostOpt.click();
            assert((await switchResp).ok(), `${lbl}: set_artifact_storage -> runner_host failed`);
            await page.waitForFunction(
              () =>
                /** @type {any} */ (globalThis).document
                  .querySelector('[data-testid="artifact-storage-opt-runner_host"]')
                  ?.getAttribute("aria-checked") === "true",
            );
            const revertResp = page.waitForResponse(
              (r) =>
                r.url().includes("/v1/machines/mach_gpu_ok/artifact-storage") &&
                r.request().method() === "PATCH",
            );
            await volOpt.click();
            assert(
              (await revertResp).ok(),
              `${lbl}: set_artifact_storage -> container_volume failed`,
            );
            await page.waitForFunction(
              () =>
                /** @type {any} */ (globalThis).document
                  .querySelector('[data-testid="artifact-storage-opt-container_volume"]')
                  ?.getAttribute("aria-checked") === "true",
            );
          }
        } else {
          assert(
            (await page.getByTestId("machine-detail-plugin-slots").count()) === 0,
            `${lbl}: disabled plugin must render 0 compute.machine.detail nodes`,
          );
        }
        await checkLayoutAndCraft(page, `${lbl}-machine-detail`);

        // -------------------------------------------------------------------
        // 2. SETUP › ML MODELS + showNavItem toggle + Models workspace
        // -------------------------------------------------------------------
        if (pluginEnabled) {
          await page.goto(`${ctl.url}/#/setup/machinelearning-models`, {
            waitUntil: "domcontentloaded",
          });
          await page
            .getByText("Show 'Models' in left navigation", { exact: true })
            .waitFor({ state: "visible" });
          const openCatalogBtn = page.getByRole("button", { name: /Open Models catalog/i });
          await openCatalogBtn.waitFor({ state: "visible" });

          // Verify dismissible M.Callout hide & restore on Setup > ML Models
          const setupCallout = page.getByTestId("ml-setup-access-callout");
          await setupCallout.waitFor({ state: "visible" });
          await setupCallout.locator('[data-slot="callout-dismiss"]').click();
          await setupCallout.waitFor({ state: "hidden" });
          const setupRestoreBtn = page.getByTestId("ml-setup-access-callout-restore");
          await setupRestoreBtn.waitFor({ state: "visible" });
          await setupRestoreBtn.click();
          await setupCallout.waitFor({ state: "visible" });

          await checkLayoutAndCraft(page, `${lbl}-setup-ml`);

          if (vp.width === 1440 && theme === "light") {
            await maybeScreenshot(
              page,
              "02-setup-ml-models-1440-light.png",
              "Setup > ML Models with showNavItem toggle, Open Models catalog link, HF Access, and Cache Policy (1440x900 Light)",
            );

            // Verify Models nav item is visible, toggle OFF, verify hidden, click Open Models catalog -> works!
            const modelsNavLink = page.locator('a[href="#/plugins/ml-models"]');
            await modelsNavLink.first().waitFor({ state: "visible" });
            const navSwitch = page
              .locator("div", { hasText: /^Show 'Models' in left navigation$/ })
              .locator("..")
              .locator('[role="switch"]')
              .first();
            const hideResp = page.waitForResponse(
              (r) =>
                r.url().includes("/v1/plugins/machinelearning-models/settings") &&
                r.request().method() === "PATCH",
            );
            await navSwitch.click();
            assert((await hideResp).ok(), `${lbl}: PATCH settings showNavItem=false failed`);
            await page.waitForFunction(
              () =>
                /** @type {any} */ (globalThis).document.querySelectorAll(
                  'a[href="#/plugins/ml-models"]',
                ).length === 0,
            );

            // Direct navigation via Open Models catalog -> still opens workbench!
            await openCatalogBtn.click();
            await page.getByTestId("plugin-workbench-ml-models").waitFor({ state: "visible" });
            assert(
              page.url().includes("#/plugins/ml-models"),
              `${lbl}: expected #/plugins/ml-models after Open Models catalog click`,
            );

            // Restore showNavItem = true
            await page.goto(`${ctl.url}/#/setup/machinelearning-models`, {
              waitUntil: "domcontentloaded",
            });
            await page
              .getByText("Show 'Models' in left navigation", { exact: true })
              .waitFor({ state: "visible" });
            const navSwitchRestore = page
              .locator("div", { hasText: /^Show 'Models' in left navigation$/ })
              .locator("..")
              .locator('[role="switch"]')
              .first();
            const showResp = page.waitForResponse(
              (r) =>
                r.url().includes("/v1/plugins/machinelearning-models/settings") &&
                r.request().method() === "PATCH",
            );
            await navSwitchRestore.click();
            assert((await showResp).ok(), `${lbl}: PATCH settings showNavItem=true failed`);
            await modelsNavLink.first().waitFor({ state: "visible" });
          }

          // Visit Models workspace directly and inspect pinned model
          await page.goto(`${ctl.url}/#/plugins/ml-models`, { waitUntil: "domcontentloaded" });
          await page.getByTestId("plugin-workbench-ml-models").waitFor({ state: "visible" });
          await page.getByText(pinnedSlug, { exact: true }).first().waitFor({ state: "visible" });
          await page.getByText(pinnedSlug, { exact: true }).first().click();
          await page
            .getByText("qwen2.5-7b-instruct-q4_k_m.gguf")
            .first()
            .waitFor({ state: "visible" });
          if (vp.width === 1440 && theme === "dark") {
            await maybeScreenshot(
              page,
              "03-models-workspace-1440-dark.png",
              "Models catalog workbench (#/plugins/ml-models) with pinned Hugging Face model & file inspector (1440x900 Dark)",
            );
          }
          await checkLayoutAndCraft(page, `${lbl}-models-workspace`);
        } else {
          await page.goto(`${ctl.url}/#/setup`, { waitUntil: "domcontentloaded" });
          await page.waitForTimeout(250);
          assert(
            (await page.getByText("ML Models", { exact: true }).count()) === 0,
            `${lbl}: disabled plugin must not appear in Setup nav`,
          );
          assert(
            (await page.locator('a[href="#/plugins/ml-models"]').count()) === 0,
            `${lbl}: disabled plugin must not appear in left nav`,
          );
          await checkLayoutAndCraft(page, `${lbl}-setup-disabled`);
        }

        // -------------------------------------------------------------------
        // 3. NEW CAMPAIGN (collapsed runtime.artifacts fold vs disabled Core)
        // -------------------------------------------------------------------
        await page.goto(`${ctl.url}/#/campaigns/new`, { waitUntil: "domcontentloaded" });
        await page.getByRole("radio", { name: "Goal", exact: true }).waitFor({ state: "visible" });
        await page.getByRole("radio", { name: "Goal", exact: true }).click();

        if (pluginEnabled) {
          const foldSummary = page
            .locator("details > summary", { hasText: /Model artifacts & weights/i })
            .first();
          await foldSummary.waitFor({ state: "visible" });
          const isOpenInitially = await foldSummary.evaluate(
            (el) => /** @type {any} */ (el).parentElement?.open === true,
          );
          assert(!isOpenInitially, `${lbl}: runtime.artifacts M.Fold must start collapsed`);
          await foldSummary.click();
          await page.getByTestId("campaign-runtime-artifacts-slot").waitFor({ state: "visible" });
        } else {
          assert(
            (await page.getByTestId("campaign-runtime-artifacts-slot").count()) === 0,
            `${lbl}: disabled plugin must render 0 runtime.artifacts nodes`,
          );
          // Core RuntimeFields still works cleanly with domain-neutral copy
          const foldAdv = page.getByTestId("fold-advanced");
          await foldAdv.locator("summary").click();
          await page.getByTestId("check-runtime-bootstrap").click();
          const advTxt = (await foldAdv.textContent()) ?? "";
          assert(
            !advTxt.includes("models/llama-3") && !advTxt.includes("MODEL_PATH"),
            `${lbl}: Core RuntimeFields must not contain ML placeholders`,
          );
        }
        await checkLayoutAndCraft(page, `${lbl}-campaigns-new`);

        // -------------------------------------------------------------------
        // 4. BOOTSTRAP CONFIRM & RUN PREPARING STAGE 1 & RUN CONFIG SHEET
        // -------------------------------------------------------------------
        if (pluginEnabled) {
          await page.goto(`${ctl.url}/#/runs/${rBoot.runId}`, { waitUntil: "domcontentloaded" });
          await page.getByTestId("bootstrap-runtime-artifacts-slot").waitFor({ state: "visible" });
          await checkLayoutAndCraft(page, `${lbl}-bootstrap-confirm`);

          await page.goto(`${ctl.url}/#/runs/${rPrep.runId}`, { waitUntil: "domcontentloaded" });
          await page.getByTestId("runtime-preparing-screen").waitFor({ state: "visible" });
          await page.getByTestId("prepare-stage-prepare_artifacts").waitFor({ state: "visible" });
          const stage1El = page.getByTestId("prepare-stage-prepare_artifacts");
          const stage1Txt = (await stage1El.textContent()) ?? "";
          assert(
            stage1Txt.includes("Stage & verify artifacts") &&
              (await stage1El.getAttribute("data-step-state")) === "active",
            `${lbl}: expected active Stage 1 StepFlow item, got "${stage1Txt}"`,
          );
          await page.getByTestId("runtime-prepare-artifacts").waitFor({ state: "visible" });
          await page.getByTestId(`prepare-artifact-row-${pinnedSlug}`).waitFor({
            state: "visible",
          });
          if (vp.width === 1440 && theme === "light") {
            await maybeScreenshot(
              page,
              "04-run-preparing-stage1-1440-light.png",
              "Run Preparing Stage 1 (1. Stage & verify artifacts) with streaming progress & container_volume badge (1440x900 Light)",
            );
          }
          await checkLayoutAndCraft(page, `${lbl}-run-preparing`);

          // Active run -> open RunConfigSheet -> verify config-runtime-artifacts-slot
          await page.goto(`${ctl.url}/#/runs/${rActive.runId}`, { waitUntil: "domcontentloaded" });
          await page.getByTestId("run-more-menu").first().click();
          await page.getByTestId("menu-item-config").click();
          await page.getByTestId("run-config-sheet").waitFor({ state: "visible" });
          await page.getByTestId("config-runtime-artifacts-slot").waitFor({ state: "visible" });
          await checkLayoutAndCraft(page, `${lbl}-run-config-sheet`);
        }

        if (!pluginEnabled) {
          assert(
            !mlUiRequested,
            `${lbl}: disabled plugin must load 0 UI bundle bytes (requested ui.js!)`,
          );
        }
        assert(errs.length === 0, `${lbl}: runtime/console/HTTP errors: ${errs.join(" | ")}`);
        await ctx.close();
      }
    }
  };

  // Pass 1: Plugin Enabled
  await runMatrix(true);

  // Unload plugin cleanly and run Pass 2: Plugin Disabled
  await pluginHost.unload("machinelearning-models");
  await runMatrix(false);

  console.log(
    "machinelearning-models-plugin.playwright: ok (Enabled & Disabled; 1440x900 & 390x844; Light & Dark; Compute 1-line summary -> MachineDetailView storage switch & dismissible M.Callout -> Setup > ML Models showNavItem toggle & Open Models catalog -> Models workbench -> New Campaign collapsed fold -> Bootstrap Confirm -> Run Preparing Stage 1 -> RunConfigSheet; Disabled = 0 UI bytes & 0 ML chrome; 0 console/page/HTTP errors, 0px overflow, 0 static left borders)",
  );
  for (const s of savedScreenshots) {
    console.log(`Screenshot: ${s.path} | ${s.desc}`);
  }
} finally {
  if (browser) await browser.close().catch(() => {});
  await ctl.close().catch(() => {});
  await sql.end().catch(() => {});
  await rm(tempDir, { recursive: true, force: true }).catch(() => {});
}
