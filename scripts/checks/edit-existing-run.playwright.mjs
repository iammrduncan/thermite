#!/usr/bin/env node
// @ts-check
// Real headless Playwright Chromium verification for Edit Existing Run
// (`docs/plan/v1/phases/_completed/edit-existing-run.md`).
// Runs outside `packages/*/tests/**/*.test.ts` so `npm test` stays fast and Node-only.
import { existsSync, readdirSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { createUser } from "@nats-io/nkeys";
import {
  bootstrapOwner,
  createControlServer,
  createMatmulSampleBareRepo,
  encodeJobPayload,
  renderNatsUsersConfig,
  writeNatsConfigAtomic,
} from "@thermite/control";
import {
  assertSubjectToken,
  JETSTREAM_STREAMS,
  jobDispatchSubject,
  jobMsgId,
  matchesNatsSubject,
} from "@thermite/core/bus";
import { createPluginHost } from "@thermite/core/plugin";
import { createGrantFromProfile } from "@thermite/core/policy";
import { chromium } from "playwright-core";

/**
 * @typedef {import("@thermite/core/api").DoorExecutor} DoorExecutor
 * @typedef {import("@thermite/core/plugin").PluginSql} PluginSql
 * @typedef {import("@thermite/control").ControlBus} ControlBus
 * @typedef {import("@thermite/control").JobResultMessage} JobResultMessage
 * @typedef {import("@thermite/control").MachineHeartbeatMessage} MachineHeartbeatMessage
 * @typedef {import("@thermite/control").LiveMessage} LiveMessage
 * @typedef {import("@electric-sql/pglite").Transaction} PgTx
 * @typedef {{
 *   innerWidth: number;
 *   innerHeight: number;
 *   location: { hash: string };
 *   localStorage: { setItem(k: string, v: string): void; removeItem(k: string): void };
 *   getComputedStyle(el: unknown): { fontSize: string; color: string };
 *   document: {
 *     documentElement: { scrollWidth: number; scrollHeight: number; classList: { contains(c: string): boolean } };
 *     querySelector(sel: string): BrowserElement | null;
 *     querySelectorAll(sel: string): Iterable<BrowserElement>;
 *   };
 * }} BrowserGlobals
 * @typedef {{
 *   scrollWidth: number;
 *   scrollHeight: number;
 *   clientHeight: number;
 *   textContent: string | null;
 *   classList: { contains(c: string): boolean };
 *   getAttribute(name: string): string | null;
 *   getBoundingClientRect(): { top: number; bottom: number; left: number; right: number; width: number; height: number };
 * }} BrowserElement
 */

/**
 * @param {boolean} cond
 * @param {string} msg
 */
function assert(cond, msg) {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}

/** @returns {string | undefined} */
function resolveChromiumExecutable() {
  const override = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  if (override && existsSync(override)) return override;
  try {
    const defaultExe = chromium.executablePath();
    if (defaultExe && existsSync(defaultExe)) return undefined;
  } catch {
    // Fall through to cache discovery.
  }
  const cacheDir =
    process.env.PLAYWRIGHT_BROWSERS_PATH || join(homedir(), ".cache", "ms-playwright");
  if (!existsSync(cacheDir)) return undefined;
  const entries = readdirSync(cacheDir);
  const headlessDirs = entries
    .filter((name) => name.startsWith("chromium_headless_shell-"))
    .sort()
    .reverse();
  for (const dir of headlessDirs) {
    const candidates = [
      join(cacheDir, dir, "chrome-headless-shell-linux64", "chrome-headless-shell"),
      join(cacheDir, dir, "chrome-linux", "headless_shell"),
    ];
    for (const candidate of candidates) {
      if (existsSync(candidate)) return candidate;
    }
  }
  const fullDirs = entries
    .filter((name) => name.startsWith("chromium-"))
    .sort()
    .reverse();
  for (const dir of fullDirs) {
    const candidates = [
      join(cacheDir, dir, "chrome-linux64", "chrome"),
      join(cacheDir, dir, "chrome-linux", "chrome"),
    ];
    for (const candidate of candidates) {
      if (existsSync(candidate)) return candidate;
    }
  }
  return undefined;
}

/** @returns {Promise<number>} */
function findFreePort() {
  return new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("Could not allocate free port.")));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolvePort(port)));
    });
  });
}

/**
 * @param {string[]} argv
 */
function parseArgs(argv) {
  let screenshotsDir = "";
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--screenshots-dir" && argv[i + 1]) {
      screenshotsDir = argv[++i] ?? "";
    }
  }
  return { screenshotsDir };
}

/**
 * @param {TemplateStringsArray} strings
 * @param {readonly unknown[]} values
 */
function compileSql(strings, values) {
  let text = strings[0] ?? "";
  for (let i = 0; i < values.length; i += 1) {
    text += `$${i + 1}${strings[i + 1] ?? ""}`;
  }
  return { text, params: [...values] };
}

/**
 * @param {PgTx} tx
 * @param {() => string} nextSp
 * @returns {PluginSql}
 */
function wrapTx(tx, nextSp) {
  /** @type {PluginSql} */
  const exec = /** @type {PluginSql} */ (
    /**
     * @template {Record<string, unknown>} [T=Record<string, unknown>]
     * @param {TemplateStringsArray} strings
     * @param {unknown[]} values
     * @returns {Promise<T[]>}
     */
    async (strings, ...values) => {
      const { text, params } = compileSql(strings, values);
      const res = await tx.query(text, params);
      return /** @type {T[]} */ (res.rows);
    }
  );
  exec.unsafe =
    /**
     * @template {Record<string, unknown>} [T=Record<string, unknown>]
     * @param {string} query
     * @param {readonly unknown[]} [params]
     * @returns {Promise<T[]>}
     */
    async (query, params) => {
      const res = await tx.query(query, params ? [...params] : undefined);
      return /** @type {T[]} */ (res.rows);
    };
  exec.begin = async (fn) => {
    const sp = nextSp();
    await tx.query(`SAVEPOINT ${sp}`);
    try {
      const out = await fn(wrapTx(tx, nextSp));
      await tx.query(`RELEASE SAVEPOINT ${sp}`);
      return out;
    } catch (err) {
      await tx.query(`ROLLBACK TO SAVEPOINT ${sp}`);
      throw err;
    }
  };
  return exec;
}

/** @returns {Promise<PluginSql & { end(): Promise<void> }>} */
async function createInProcessPgSql() {
  const db = new PGlite("memory://", { extensions: { pg_trgm } });
  await db.waitReady;
  let spCounter = 0;
  const nextSp = () => `sp_${++spCounter}`;

  const sql = /** @type {PluginSql & { end(): Promise<void> }} */ (
    /**
     * @template {Record<string, unknown>} [T=Record<string, unknown>]
     * @param {TemplateStringsArray} strings
     * @param {unknown[]} values
     * @returns {Promise<T[]>}
     */
    async (strings, ...values) => {
      const { text, params } = compileSql(strings, values);
      const res = await db.query(text, params);
      return /** @type {T[]} */ (res.rows);
    }
  );
  sql.unsafe =
    /**
     * @template {Record<string, unknown>} [T=Record<string, unknown>]
     * @param {string} query
     * @param {readonly unknown[]} [params]
     * @returns {Promise<T[]>}
     */
    async (query, params) => {
      const res = await db.query(query, params ? [...params] : undefined);
      return /** @type {T[]} */ (res.rows);
    };
  sql.begin = (fn) => db.transaction((tx) => fn(wrapTx(tx, nextSp)));
  sql.end = () => db.close();
  return sql;
}

/** @returns {ControlBus} */
function createInProcessBus() {
  const seenEvents = new Set();
  const seenJobs = new Set();
  /** @type {Set<(msg: JobResultMessage) => void | Promise<void>>} */
  const jobResultSubs = new Set();
  /** @type {Set<(msg: MachineHeartbeatMessage) => void | Promise<void>>} */
  const hbSubs = new Set();
  /** @type {Set<{ pattern: string; handler: (msg: LiveMessage) => void | Promise<void> }>} */
  const liveSubs = new Set();

  return {
    async provisionStreams() {
      void Object.keys(JETSTREAM_STREAMS);
    },
    async ensureRunnerConsumer(machineId) {
      const id = assertSubjectToken(machineId, "machineId");
      void jobDispatchSubject(id);
    },
    async publishEvent(_subject, _payload, opts) {
      if (opts?.msgId) {
        if (seenEvents.has(opts.msgId)) return;
        seenEvents.add(opts.msgId);
      }
    },
    async dispatchJob(machineId, job) {
      const id = assertSubjectToken(machineId, "machineId");
      encodeJobPayload(job);
      const msgId = jobMsgId(id, job.jobId, "dispatch");
      if (seenJobs.has(msgId)) return { duplicate: true };
      seenJobs.add(msgId);
      return { duplicate: false };
    },
    async cancelJob(machineId) {
      assertSubjectToken(machineId, "machineId");
    },
    async publishLive(subject, data) {
      const msg = { subject, data, at: Date.now() };
      for (const sub of [...liveSubs]) {
        if (matchesNatsSubject(sub.pattern, subject)) await sub.handler(msg);
      }
    },
    async subscribeJobResults(handler) {
      jobResultSubs.add(handler);
      return { unsubscribe: () => void jobResultSubs.delete(handler) };
    },
    async subscribeHeartbeats(handler) {
      hbSubs.add(handler);
      return { unsubscribe: () => void hbSubs.delete(handler) };
    },
    async subscribeLive(pattern, handler) {
      const entry = { pattern, handler };
      liveSubs.add(entry);
      return { unsubscribe: () => void liveSubs.delete(entry) };
    },
    async reloadServer() {},
    async syncUsersConfig(opts) {
      await writeNatsConfigAtomic(opts.configPath, renderNatsUsersConfig(opts));
    },
    async close() {
      jobResultSubs.clear();
      hbSubs.clear();
      liveSubs.clear();
    },
  };
}

/**
 * @param {import("playwright-core").Page} page
 * @param {string} label
 */
async function assertNoHorizontalOverflow(page, label) {
  const m = await page.evaluate(() => {
    const g = /** @type {BrowserGlobals} */ (/** @type {unknown} */ (globalThis));
    return {
      innerWidth: g.innerWidth,
      scrollWidth: g.document.documentElement.scrollWidth,
    };
  });
  assert(
    m.scrollWidth <= m.innerWidth,
    `${label}: horizontal overflow (${m.scrollWidth}px > ${m.innerWidth}px)`,
  );
}

/**
 * @param {import("playwright-core").Page} page
 * @param {string} screenshotsDir
 * @param {string} name
 */
async function maybeScreenshot(page, screenshotsDir, name) {
  if (!screenshotsDir) return;
  await page.screenshot({ path: join(screenshotsDir, `${name}.png`), fullPage: false });
}

const SAMPLE_CAMPAIGN_YAML = `# Preserved comment at top of campaign manifest
name: matmul-edit-demo
mode: hill_climb
device: cpu
editable_paths:
  - src/matmul.mjs
build: echo build-ok
run: node bench.mjs --size 64
check: node check.mjs
score: { metric: time_ms, direction: min, minEffect: 0.02 }
# Hidden holdout cases preserved verbatim by surgical YAML patch
cases:
  small: { size: 64 }
  holdout: { size: 128, hidden: true }
git: { onChampion: none }
live: false
`;

const args = parseArgs(process.argv.slice(2));
const repoRoot = process.cwd();
if (!existsSync(resolve(repoRoot, "packages/ui/dist/index.html"))) {
  throw new Error("packages/ui/dist/index.html missing — run `npm run build:ui` first.");
}
if (args.screenshotsDir) {
  await mkdir(args.screenshotsDir, { recursive: true });
}

const tempDir = await mkdtemp(join(tmpdir(), "thermite-edit-run-pw-"));
const sql = await createInProcessPgSql();
const bus = createInProcessBus();
await bus.provisionStreams();

const reposDir = join(tempDir, "repos");
const sampleRepo = await createMatmulSampleBareRepo(reposDir, "matmul-edit-demo");
const commitRef = sampleRepo.initialCommit;
const ctrlPubKey = createUser().getPublicKey();
const sysPubKey = createUser().getPublicKey();

/** @type {DoorExecutor | null} */
let doorRef = null;
const pluginHost = createPluginHost({
  thermiteVersion: "1.0.0",
  callAction: async (name, input, grant) => {
    if (!doorRef) throw new Error("door not ready");
    return doorRef.execute(name, input, {
      principalId: "plugin:pw",
      grant,
      nowMs: Date.now(),
    });
  },
  registerPluginActions: (p, bindings) => doorRef?.registerPluginActions(p, bindings),
  unregisterPluginActions: (p) => doorRef?.unregisterPluginActions(p),
});

const port = await findFreePort();
const baseUrl = `http://127.0.0.1:${port}`;
const ctl = await createControlServer({
  sql,
  bus,
  pluginHost,
  host: "127.0.0.1",
  port,
  reposDir,
  secretKeyPath: join(tempDir, "secret.key"),
  natsUrl: "nats://127.0.0.1:4222",
  natsUsersConfig: {
    configPath: join(tempDir, "nats-users.conf"),
    controlPubKey: ctrlPubKey,
    systemPubKey: sysPubKey,
  },
  noAuthLoopback: false,
});
doorRef = ctl.door;

/** @type {import("playwright-core").Browser | null} */
let browser = null;

try {
  // Seed owner account, completed onboarding, local machine, provider, and viewer token.
  const ownerCreds = { username: "owner", password: "thermite-pw-password" };
  await bootstrapOwner(sql, ownerCreds.username, ownerCreds.password);
  const ownerAuth = {
    principalId: `owner:${ownerCreds.username}`,
    grant: createGrantFromProfile({
      id: "gr-pw-owner",
      label: "pw-owner",
      profile: "owner",
      grantedBy: ownerCreds.username,
    }),
    nowMs: Date.now(),
  };

  await ctl.door.execute(
    "settings.update",
    { patch: { onboarding: { step: 3, completed: true } } },
    ownerAuth,
  );

  // Enroll an online CPU machine so Compute & ResourceAllocationPicker work cleanly.
  const joinTok = await ctl.door.execute(
    "machines.token_create",
    { label: "local-cpu", ttlSeconds: 300 },
    ownerAuth,
  );
  const machineKp = createUser();
  const enrolled = await ctl.door.execute(
    "machines.enroll",
    {
      token: joinTok.token,
      publicKey: machineKp.getPublicKey(),
      name: "local-cpu",
      wallPlugin: "wall-host",
      wallVersion: "1.0.0",
      devices: [
        {
          id: "cpu-0",
          kind: "cpu",
          name: "Local CPU (8 cores)",
          cpuCores: 8,
          memoryBytes: 16 * 1024 ** 3,
          capabilities: ["cpu"],
        },
      ],
    },
    ownerAuth,
  );

  if (ctl.providerStore) {
    const prov = await ctl.providerStore.connectProvider({
      id: "prv_pw_ollama",
      kind: "ollama",
      name: "Local Ollama",
      authKind: "local_http",
      apiShape: "openai_chat",
      baseUrl: "http://127.0.0.1:11434/v1",
      config: { defaultModel: "qwen2.5-coder:7b", modelIds: ["qwen2.5-coder:7b"] },
      enabled: true,
    });
    await ctl.providerStore.setWorkspaceDefaultProviderId(prov.id);
  }

  // Create a real viewer Bearer token for read-only mode verification.
  const viewerTokRes = await ctl.door.execute(
    "tokens.create",
    { label: "pw-viewer", profile: "viewer", principalKind: "operator_token" },
    ownerAuth,
  );
  const viewerToken = viewerTokRes.token;

  // Create a shared campaign template (verifies edits stay isolated per run!).
  const camp = await ctl.door.execute(
    "campaigns.create",
    {
      name: "matmul-edit-demo",
      yaml: SAMPLE_CAMPAIGN_YAML,
    },
    ownerAuth,
  );

  // -------------------------------------------------------------------------
  // Seed Run A: Paused with Disallowed editable path(s) (trial_err blocker)
  // -------------------------------------------------------------------------
  const pausedRun = await ctl.door.execute(
    "runs.start",
    {
      campaignId: camp.campaignId,
      live: false,
      resources: {
        machines: [{ machineId: enrolled.machineId, cpuCores: 2, memoryMb: 2048 }],
      },
    },
    ownerAuth,
  );
  const ownerActor = /** @type {const} */ ({
    principalId: `owner:${ownerCreds.username}`,
    principalKind: "owner_session",
  });

  await ctl.record.dispatch({
    type: "need.opened",
    runId: pausedRun.runId,
    needId: "need_pw_paths_1",
    kind: "custom",
    scope: {},
    summary:
      "Trial blocked: Disallowed editable path(s): build.zig, zig/src/kernels/matmul.zig (allowed: src/matmul.mjs)",
  });
  await ctl.record.dispatch({
    type: "run.status_changed",
    runId: pausedRun.runId,
    status: "paused",
    reason:
      "trial_err: Disallowed editable path(s): build.zig, zig/src/kernels/matmul.zig (allowed: src/matmul.mjs)",
    actor: ownerActor,
  });

  // -------------------------------------------------------------------------
  // Seed Run B: Active running run with 3 judged Epoch 1 attempts (1 champion)
  // -------------------------------------------------------------------------
  const activeRun = await ctl.door.execute(
    "runs.start",
    {
      campaignId: camp.campaignId,
      live: false,
      resources: {
        machines: [{ machineId: enrolled.machineId, cpuCores: 2, memoryMb: 2048 }],
      },
    },
    ownerAuth,
  );
  for (const spec of [
    {
      id: "att_ep1_1",
      summary: "Baseline tiled kernel check",
      primary: 2.0,
      delta: 0,
      outcome: /** @type {"improve" | "neutral"} */ ("neutral"),
      promote: false,
    },
    {
      id: "att_ep1_2",
      summary: "Cache-line aligned panel reuse",
      primary: 1.72,
      delta: -0.14,
      outcome: /** @type {"improve" | "neutral"} */ ("improve"),
      promote: true,
    },
    {
      id: "att_ep1_3",
      summary: "4x4 micro-kernel unroll",
      primary: 1.54,
      delta: -0.23,
      outcome: /** @type {"improve" | "neutral"} */ ("improve"),
      promote: true,
    },
  ]) {
    await ctl.record.dispatch({
      type: "attempt.submitted",
      runId: activeRun.runId,
      attemptId: spec.id,
      laneId: "lane-1",
      commitRef,
      summary: spec.summary,
      campaignRevision: 0,
      judgeEpoch: 1,
    });
    await ctl.record.dispatch({
      type: "attempt.judged",
      runId: activeRun.runId,
      attemptId: spec.id,
      verdict: {
        outcome: spec.outcome,
        metricDelta: spec.delta,
        metrics: { primary: spec.primary, extra: { baselinePrimary: 2.0 } },
      },
      judgePlugin: "default",
      judgeVersion: "1.0.0",
      campaignRevision: 0,
      judgeEpoch: 1,
      judgeDigest: "sha256:epoch1digest",
    });
    if (spec.promote) {
      await ctl.record.dispatch({
        type: "attempt.promoted",
        runId: activeRun.runId,
        attemptId: spec.id,
        commitRef,
        metricDelta: spec.delta,
        actor: ownerActor,
      });
    }
  }

  // -------------------------------------------------------------------------
  // Seed Run C: Closed run with 1 prior revision for read-only + Clone test
  // -------------------------------------------------------------------------
  const closedRun = await ctl.door.execute(
    "runs.start",
    {
      campaignId: camp.campaignId,
      live: false,
    },
    ownerAuth,
  );
  await ctl.door.execute(
    "runs.update_campaign",
    {
      runId: closedRun.runId,
      patch: { objective: "Verify closed-run history and clone handoff" },
      expectedRevision: 0,
      reason: "Seed revision 1 before closing",
    },
    ownerAuth,
  );
  await ctl.door.execute("runs.close", { runId: closedRun.runId, reason: "Finished" }, ownerAuth);

  // Launch headless Chromium
  const executablePath = resolveChromiumExecutable();
  browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
    env: {
      ...process.env,
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME || tmpdir(),
      XDG_CACHE_HOME: process.env.XDG_CACHE_HOME || tmpdir(),
    },
  });

  /**
   * Opens a browser context logged in either as Owner (cookie) or Viewer (Bearer header).
   * @param {{ theme: "light" | "dark"; viewport: { width: number; height: number }; bearerToken?: string }} opts
   */
  async function openContext(opts) {
    if (!browser) throw new Error("Browser not initialized");
    const context = await browser.newContext({
      viewport: opts.viewport,
      colorScheme: opts.theme,
      ...(opts.bearerToken
        ? { extraHTTPHeaders: { Authorization: `Bearer ${opts.bearerToken}` } }
        : {}),
    });
    const page = await context.newPage();
    /** @type {string[]} */
    const consoleErrors = [];
    /** @type {string[]} */
    const pageErrors = [];
    /** @type {string[]} */
    const failedRequests = [];
    let allow409 = false;

    page.on("console", (msg) => {
      if (msg.type() === "error") {
        const txt = msg.text();
        if (allow409 && txt.includes("409")) return;
        consoleErrors.push(txt);
      }
    });
    page.on("pageerror", (err) => {
      pageErrors.push(err.message);
    });
    page.on("response", (res) => {
      const st = res.status();
      if (st >= 400) {
        if (allow409 && st === 409 && res.url().includes("/campaign")) return;
        failedRequests.push(`${st} ${res.request().method()} ${res.url()}`);
      }
    });

    await page.addInitScript((mode) => {
      const g = /** @type {BrowserGlobals} */ (/** @type {unknown} */ (globalThis));
      g.localStorage.setItem("thermite-theme", mode);
    }, opts.theme);

    if (!opts.bearerToken) {
      const loginRes = await context.request.post(`${baseUrl}/v1/auth/login`, {
        data: ownerCreds,
      });
      assert(loginRes.ok(), `Owner login failed (${opts.theme})`);
    }

    return {
      context,
      page,
      setAllow409: (/** @type {boolean} */ v) => {
        allow409 = v;
      },
      assertClean: (/** @type {string} */ label) => {
        assert(
          consoleErrors.length === 0,
          `${label}: console errors: ${consoleErrors.join(" | ")}`,
        );
        assert(pageErrors.length === 0, `${label}: page errors: ${pageErrors.join(" | ")}`);
        assert(
          failedRequests.length === 0,
          `${label}: failed HTTP requests: ${failedRequests.join(" | ")}`,
        );
      },
    };
  }

  // =========================================================================
  // 1. Desktop 1440x900 Light & Dark: Header, KPI Strip, Paused Recovery,
  //    Dirty-Close Confirm, 409 Conflict Reload, Tier 3 Review & Epoch 2,
  //    Viewer & Closed Read-Only, Clone as new run
  // =========================================================================
  for (const theme of /** @type {const} */ (["light", "dark"])) {
    const label = `desktop-1440-${theme}`;
    const sess = await openContext({ theme, viewport: { width: 1440, height: 900 } });
    const { page } = sess;
    try {
      // --- 1a. Active run: single-line WorkbenchBar, Config in `⋯` (not standalone),
      //         Close run red/last in `⋯`, KPI strip expanded by default & collapsible
      await page.goto(`${baseUrl}/#/runs/${encodeURIComponent(activeRun.runId)}`, {
        waitUntil: "domcontentloaded",
      });
      await page.getByTestId("run-more-menu").waitFor({ state: "visible" });
      await assertNoHorizontalOverflow(page, `${label}-active`);

      // Verify WorkbenchBar is single-line on 1440px and Config is NOT a standalone button
      const barMetrics = await page.evaluate(() => {
        const g = /** @type {BrowserGlobals} */ (/** @type {unknown} */ (globalThis));
        const more = g.document.querySelector('[data-testid="run-more-menu"]');
        const header = g.document.querySelector("header, [data-slot='workbench-bar']") ?? null;
        const topBtns = Array.from(g.document.querySelectorAll("button")).filter((b) => {
          const r = b.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && r.top < 110;
        });
        const standaloneConfig = topBtns.some(
          (b) => (b.textContent ?? "").trim().toLowerCase() === "config",
        );
        const standaloneClose = topBtns.some((b) => {
          const t = (b.textContent ?? "").trim().toLowerCase();
          return t === "close" || t === "close run";
        });
        const moreRect = more?.getBoundingClientRect();
        return {
          standaloneConfig,
          standaloneClose,
          moreTop: moreRect?.top ?? -1,
          moreHeight: moreRect?.height ?? -1,
          headerHeight: header?.getBoundingClientRect().height ?? 0,
        };
      });
      assert(
        !barMetrics.standaloneConfig,
        `${label}: Config must be inside ⋯ menu, NOT a standalone header button`,
      );
      assert(
        !barMetrics.standaloneClose,
        `${label}: Close run must be inside ⋯ menu, NOT a standalone header button`,
      );
      assert(
        barMetrics.moreTop >= 0 && barMetrics.moreTop < 70,
        `${label}: WorkbenchBar wrapped onto multiple rows (moreTop=${barMetrics.moreTop}px)`,
      );

      // Verify KPI strip starts EXPANDED on 1440px and toggles cleanly
      await page.getByTestId("kpi-expanded-strip").waitFor({ state: "visible" });
      await page.getByTestId("btn-kpi-collapse").click();
      await page.getByTestId("kpi-compact-bar").waitFor({ state: "visible" });
      await page.getByTestId("btn-kpi-expand").click();
      await page.getByTestId("kpi-expanded-strip").waitFor({ state: "visible" });

      // Open `⋯` menu: verify `Config` is first and `Close run` is red & last
      await page.getByTestId("run-more-menu").click();
      await page.getByTestId("menu-item-config").waitFor({ state: "visible" });
      await page.getByTestId("menu-item-close-run").waitFor({ state: "visible" });
      const menuOrder = await page.evaluate(() => {
        const g = /** @type {BrowserGlobals} */ (/** @type {unknown} */ (globalThis));
        const items = Array.from(g.document.querySelectorAll('[role="menuitem"]'));
        return items.map((el) => ({
          testId: el.getAttribute("data-testid"),
          text: (el.textContent ?? "").trim(),
          isRed: el.classList.contains("text-wrong"),
        }));
      });
      assert(
        menuOrder[0]?.testId === "menu-item-config",
        `${label}: Config must be first item in ⋯ menu (got ${JSON.stringify(menuOrder)})`,
      );
      const lastMenuItem = menuOrder.at(-1);
      assert(
        lastMenuItem?.testId === "menu-item-close-run" && lastMenuItem?.isRed === true,
        `${label}: Close run must be red and last in ⋯ menu (got ${JSON.stringify(lastMenuItem)})`,
      );

      // Click Config to open RunConfigSheet
      await page.getByTestId("menu-item-config").click();
      const desktopSheet = page.getByTestId("run-config-sheet");
      await desktopSheet.waitFor({ state: "visible" });
      // Wait for open transition to settle before measuring sheet width
      await page.waitForTimeout(260);
      const desktopSheetBox = await desktopSheet.boundingBox();
      assert(
        Boolean(desktopSheetBox && desktopSheetBox.width >= 680 && desktopSheetBox.width <= 740),
        `${label}: desktop RunConfigSheet must be 680-740px wide (got ${JSON.stringify(desktopSheetBox)})`,
      );
      await assertNoHorizontalOverflow(page, `${label}-sheet-open`);
      await maybeScreenshot(page, args.screenshotsDir, `${label}-config-sheet`);

      // Full interactive mutation flows run once on light (so mutations are deterministic),
      // while dark verifies visual rendering, Epoch 2 divider/chart, and read-only states too!
      if (theme === "light") {
        // --- Dirty-close M.Confirm ---
        const objArea = page.locator("textarea").first();
        await objArea.waitFor({ state: "visible" });
        await objArea.fill("Unsaved dirty edit to verify discard confirmation");
        await page.getByRole("button", { name: "Close config drawer" }).click();
        await page
          .getByText("Discard unsaved configuration changes?")
          .waitFor({ state: "visible" });
        // Cancel confirm -> stays open
        await page.getByRole("button", { name: "Keep editing" }).click();
        await page.getByTestId("run-config-sheet").waitFor({ state: "visible" });
        // Close again and discard
        await page.getByRole("button", { name: "Close config drawer" }).click();
        await page
          .getByText("Discard unsaved configuration changes?")
          .waitFor({ state: "visible" });
        await page.getByRole("button", { name: "Discard" }).click();
        await page.getByTestId("run-config-sheet").waitFor({ state: "hidden" });

        // --- 409 CONFLICT reload recovery ---
        await page.getByTestId("run-more-menu").click();
        await page.getByTestId("menu-item-config").click();
        await page.getByTestId("run-config-sheet").waitFor({ state: "visible" });
        await page.getByText("rev 0 · Epoch 1").waitFor({ state: "visible" });

        // Mutate the run behind the scenes via Control Door so rev becomes 1
        await ctl.door.execute(
          "runs.update_campaign",
          {
            runId: activeRun.runId,
            patch: { objective: "Concurrent operator edit (rev 1)" },
            expectedRevision: 0,
            reason: "Simulate concurrent operator",
          },
          ownerAuth,
        );

        // Now make a local edit in the stale rev 0 sheet and attempt save -> expect 409
        const nameInput = page.locator('[data-testid="run-config-sheet"] input').first();
        await nameInput.fill("matmul-edit-stale-attempt");
        sess.setAllow409(true);
        await page.getByTestId("config-save-btn").click();
        await page.getByTestId("config-reload-latest-btn").waitFor({ state: "visible" });
        sess.setAllow409(false);

        // Click Reload latest -> clears conflict and shows rev 1
        await page.getByTestId("config-reload-latest-btn").click();
        await page.getByText("rev 1 · Epoch 1").waitFor({ state: "visible" });
        await page.getByRole("button", { name: "Close config drawer" }).click();
        await page.getByTestId("run-config-sheet").waitFor({ state: "hidden" });

        // --- Tier 3 Review & confirm + M.DiffView + A/A calibration checkbox + Epoch 2 ---
        await page.getByTestId("run-more-menu").click();
        await page.getByTestId("menu-item-config").click();
        await page.getByTestId("run-config-sheet").waitFor({ state: "visible" });

        // Switch to Raw YAML tab and edit `run:` (Tier 3 judge field) while preserving comments/cases
        await page
          .locator('[aria-label="Config editor views"] [role="tab"]', { hasText: "Raw YAML" })
          .click();
        const rawArea = page.getByTestId("config-raw-yaml-textarea");
        await rawArea.waitFor({ state: "visible" });
        const curYaml = await rawArea.inputValue();
        assert(
          curYaml.includes("# Preserved comment at top of campaign manifest"),
          `${label}: surgical YAML patch must preserve top comments`,
        );
        assert(
          curYaml.includes("secret_holdout") || curYaml.includes("holdout"),
          `${label}: surgical YAML patch must preserve hidden cases`,
        );
        const nextYaml = curYaml.replace(
          "run: node bench.mjs --size 64",
          "run: node bench.mjs --size 64 --threads 4",
        );
        assert(nextYaml !== curYaml, `${label}: expected run command in YAML`);
        await rawArea.fill(nextYaml);

        // Footer button must switch to Review & confirm (Tier 3 gate)
        await page.getByTestId("config-review-btn").waitFor({ state: "visible" });
        await page.getByTestId("config-review-btn").click();
        await page.getByTestId("config-review-step").waitFor({ state: "visible" });
        await page.getByText("Epoch 1 → Epoch 2").waitFor({ state: "visible" });
        await page.getByText("thermite.yaml", { exact: true }).waitFor({ state: "visible" });
        await page.getByText("+++ b/thermite.yaml").waitFor({ state: "visible" });
        await page.getByText("Run 3-block A/A calibration").waitFor({ state: "visible" });

        // Apply & re-baseline must stay disabled until confirmation checkbox is checked
        const applyBtn = page.getByTestId("config-apply-rebaseline-btn");
        assert(
          await applyBtn.isDisabled(),
          `${label}: Apply & re-baseline must be disabled before confirmation checkbox`,
        );

        // Toggle 3-block A/A calibration checkbox and confirmation checkbox
        await page.getByText("Run 3-block A/A calibration").click();
        await page.getByTestId("config-confirm-checkbox").click();
        assert(
          !(await applyBtn.isDisabled()),
          `${label}: Apply & re-baseline should enable after confirmation checkbox`,
        );
        await maybeScreenshot(page, args.screenshotsDir, `${label}-tier3-review`);

        await applyBtn.click();
        await page.getByTestId("run-config-sheet").waitFor({ state: "hidden" });

        // Record Epoch 2 baseline + judged Epoch 2 attempt so Epoch 2 divider & StepChart appear
        await ctl.record.dispatch({
          type: "run.epoch_baseline_recorded",
          runId: activeRun.runId,
          judgeEpoch: 2,
          campaignRevision: 2,
          baseCommitRef: commitRef,
          status: "measured",
          primary: 1.48,
          noiseFloor: 0.008,
          falsePositiveRate: 0.01,
          judgeDigest: "sha256:epoch2digest",
        });
        await ctl.record.dispatch({
          type: "attempt.submitted",
          runId: activeRun.runId,
          attemptId: "att_ep2_1",
          laneId: "lane-1",
          commitRef,
          summary: "Multi-threaded Epoch 2 kernel optimization",
          campaignRevision: 2,
          judgeEpoch: 2,
        });
        await ctl.record.dispatch({
          type: "attempt.judged",
          runId: activeRun.runId,
          attemptId: "att_ep2_1",
          verdict: {
            outcome: "improve",
            metricDelta: -0.11,
            metrics: { primary: 1.31, extra: { baselinePrimary: 1.48 } },
          },
          judgePlugin: "default",
          judgeVersion: "1.0.0",
          campaignRevision: 2,
          judgeEpoch: 2,
          judgeDigest: "sha256:epoch2digest",
        });
        await ctl.record.dispatch({
          type: "attempt.promoted",
          runId: activeRun.runId,
          attemptId: "att_ep2_1",
          commitRef,
          metricDelta: -0.11,
          actor: ownerActor,
        });

        await page.reload({ waitUntil: "domcontentloaded" });
        await page.getByTestId("epoch-divider-2").waitFor({ state: "visible" });
        await page.getByText("Showing Judge Epoch 2 of 2").waitFor({ state: "visible" });
        await page
          .getByText(/· Epoch 2/)
          .first()
          .waitFor({ state: "visible" });
        await assertNoHorizontalOverflow(page, `${label}-epoch2`);
        await maybeScreenshot(page, args.screenshotsDir, `${label}-epoch2`);

        // --- 1b. Paused run: 2-click Disallowed editable path(s) -> Edit editable paths -> + Add chip -> Save & resume ---
        await page.goto(`${baseUrl}/#/runs/${encodeURIComponent(pausedRun.runId)}`, {
          waitUntil: "domcontentloaded",
        });
        await page.getByTestId("config-error-banner").waitFor({ state: "visible" });
        const ctaText = ((await page.getByTestId("config-error-cta").textContent()) ?? "").trim();
        assert(
          ctaText === "Edit editable paths",
          `${label}: expected "Edit editable paths" CTA, got "${ctaText}"`,
        );
        await page.getByTestId("config-error-cta").click();
        await page.getByTestId("run-config-sheet").waitFor({ state: "visible" });

        // Click 1-click path chips (`+ Add build.zig` and `+ Add zig/src/kernels/**`)
        const pathChip = page.getByTestId("path-chip-file").first();
        await pathChip.waitFor({ state: "visible" });
        const chipText = ((await pathChip.textContent()) ?? "").trim();
        assert(
          chipText === "+ Add build.zig",
          `${label}: expected "+ Add build.zig" chip, got "${chipText}"`,
        );
        await pathChip.click();
        const dirChip = page.getByTestId("path-chip-dir").first();
        await dirChip.waitFor({ state: "visible" });
        await dirChip.click();

        // Save button should read "Save & resume"
        const saveBtn = page.getByTestId("config-save-btn");
        await saveBtn.waitFor({ state: "visible" });
        const saveLabel = ((await saveBtn.textContent()) ?? "").trim();
        assert(
          saveLabel.includes("Save & resume"),
          `${label}: expected "Save & resume" CTA on paused recovery, got "${saveLabel}"`,
        );
        await saveBtn.click();
        await page.getByTestId("run-config-sheet").waitFor({ state: "hidden" });

        // Error banner clears and run status becomes running
        await page.getByTestId("config-error-banner").waitFor({ state: "hidden" });
        const resumedState = ctl.record.getState().runs[pausedRun.runId];
        assert(
          resumedState?.status === "running",
          `${label}: expected pausedRun status "running" after Save & resume, got "${resumedState?.status}"`,
        );
        assert(
          resumedState?.campaignRevision === 1,
          `${label}: expected pausedRun campaignRevision === 1, got ${resumedState?.campaignRevision}`,
        );
      } else {
        // Dark mode: also verify Epoch 2 divider & StepChart are visible and clean
        await page.getByRole("button", { name: "Close config drawer" }).click();
        await page.getByTestId("run-config-sheet").waitFor({ state: "hidden" });
        await page.getByTestId("epoch-divider-2").waitFor({ state: "visible" });
        await page.getByText("Showing Judge Epoch 2 of 2").waitFor({ state: "visible" });
        await maybeScreenshot(page, args.screenshotsDir, `${label}-epoch2`);
      }

      // --- 1c. Closed run: read-only `Overview | YAML | History (N)` + `Clone as new run` -> `#/campaigns/new` ---
      await page.goto(`${baseUrl}/#/runs/${encodeURIComponent(closedRun.runId)}`, {
        waitUntil: "domcontentloaded",
      });
      await page.getByTestId("run-more-menu").waitFor({ state: "visible" });
      await page.getByTestId("run-more-menu").click();
      await page.getByTestId("menu-item-config").click();
      await page.getByTestId("run-config-sheet").waitFor({ state: "visible" });

      // Must show Read-only tabs: Overview | YAML | History
      const roTabs = page.locator('[aria-label="Read-only config views"] [role="tab"]');
      await roTabs.first().waitFor({ state: "visible" });
      const roTabLabels = (await roTabs.allTextContents()).map((t) => t.trim());
      assert(
        Boolean(
          roTabLabels.length === 3 &&
            roTabLabels[0]?.startsWith("Overview") &&
            roTabLabels[1]?.startsWith("YAML") &&
            roTabLabels[2]?.startsWith("History"),
        ),
        `${label}: expected Read-only tabs Overview|YAML|History, got ${JSON.stringify(roTabLabels)}`,
      );
      assert(
        (await page.getByTestId("config-save-btn").count()) === 0,
        `${label}: closed read-only sheet must not show Save button`,
      );
      // Click YAML and History tabs cleanly
      await roTabs.nth(1).click();
      await page.getByRole("button", { name: "Copy YAML" }).first().waitFor({ state: "visible" });
      await roTabs.nth(2).click();
      await page.getByText("Seed revision 1 before closing").waitFor({ state: "visible" });

      // Clone as new run pre-hydrates `#/campaigns/new`
      await page.getByTestId("config-clone-btn").click();
      await page.waitForFunction(
        () => {
          const g = /** @type {BrowserGlobals} */ (/** @type {unknown} */ (globalThis));
          return g.location.hash.includes("#/campaigns/new");
        },
        undefined,
        { timeout: 10_000 },
      );
      await assertNoHorizontalOverflow(page, `${label}-cloned-new`);
      sess.assertClean(label);
    } finally {
      await sess.context.close();
    }
  }

  // =========================================================================
  // 2. Real `viewer` PolicyGrant session (1440x900 Light): read-only `Overview | YAML | History (N)`
  // =========================================================================
  {
    const label = "desktop-1440-viewer";
    const sess = await openContext({
      theme: "light",
      viewport: { width: 1440, height: 900 },
      bearerToken: viewerToken,
    });
    const { page } = sess;
    try {
      await page.goto(`${baseUrl}/#/runs/${encodeURIComponent(activeRun.runId)}`, {
        waitUntil: "domcontentloaded",
      });
      await page.getByTestId("run-more-menu").waitFor({ state: "visible" });
      await page.getByTestId("run-more-menu").click();
      // Viewer must NOT see Close run or Clone as new run
      assert(
        (await page.getByTestId("menu-item-close-run").count()) === 0,
        `${label}: viewer must not see Close run in ⋯ menu`,
      );
      await page.getByTestId("menu-item-config").click();
      await page.getByTestId("run-config-sheet").waitFor({ state: "visible" });
      const roTabs = page.locator('[aria-label="Read-only config views"] [role="tab"]');
      await roTabs.first().waitFor({ state: "visible" });
      assert((await roTabs.count()) === 3, `${label}: viewer must see Overview | YAML | History`);
      assert(
        (await page.getByTestId("config-save-btn").count()) === 0,
        `${label}: viewer must not see Save button`,
      );
      await assertNoHorizontalOverflow(page, label);
      sess.assertClean(label);
    } finally {
      await sess.context.close();
    }
  }

  // =========================================================================
  // 3. Mobile 390x844 Light & Dark: KPI strip collapsed (~34px) by default & toggles,
  //    Config sheet 100vw full-width, >= 16px input font floor, 0px overflow
  // =========================================================================
  for (const theme of /** @type {const} */ (["light", "dark"])) {
    const label = `mobile-390-${theme}`;
    const sess = await openContext({ theme, viewport: { width: 390, height: 844 } });
    const { page } = sess;
    try {
      await page.goto(`${baseUrl}/#/runs/${encodeURIComponent(activeRun.runId)}`, {
        waitUntil: "domcontentloaded",
      });
      await page.getByTestId("run-more-menu").waitFor({ state: "visible" });
      await assertNoHorizontalOverflow(page, `${label}-run`);

      // KPI strip MUST start collapsed on 390px into ~34px summary bar
      const compactBar = page.getByTestId("kpi-compact-bar");
      await compactBar.waitFor({ state: "visible" });
      const compactBox = await compactBar.boundingBox();
      assert(
        Boolean(compactBox && compactBox.height >= 26 && compactBox.height <= 46),
        `${label}: mobile collapsed KPI summary bar expected ~34px height (got ${JSON.stringify(compactBox)})`,
      );
      await maybeScreenshot(page, args.screenshotsDir, `${label}-collapsed-kpi`);

      // Toggle KPI strip expanded & back collapsed on mobile
      await page.getByTestId("btn-kpi-expand").click();
      await page.getByTestId("kpi-expanded-strip").waitFor({ state: "visible" });
      await assertNoHorizontalOverflow(page, `${label}-kpi-expanded`);
      await page.getByTestId("btn-kpi-collapse").click();
      await compactBar.waitFor({ state: "visible" });

      // Open Config sheet via `⋯` menu on mobile
      await page.getByTestId("run-more-menu").click();
      await page.getByTestId("menu-item-config").click();
      const sheet = page.getByTestId("run-config-sheet");
      await sheet.waitFor({ state: "visible" });
      await page.waitForTimeout(260);
      const sheetBox = await sheet.boundingBox();
      assert(
        Boolean(sheetBox && sheetBox.width >= 385 && sheetBox.width <= 392),
        `${label}: mobile RunConfigSheet should span 100vw (got ${JSON.stringify(sheetBox)})`,
      );
      await assertNoHorizontalOverflow(page, `${label}-sheet-open`);

      // Verify >= 16px input font-size floor on mobile (prevents iOS auto-zoom)
      const mobileInputFont = await page.evaluate(() => {
        const g = /** @type {BrowserGlobals} */ (/** @type {unknown} */ (globalThis));
        const inp = g.document.querySelector('[data-testid="run-config-sheet"] input');
        return inp ? Number.parseFloat(g.getComputedStyle(inp).fontSize) : 0;
      });
      assert(
        mobileInputFont >= 16,
        `${label}: mobile config input font-size must be >= 16px (got ${mobileInputFont}px)`,
      );

      // Verify History tab renders revisions cleanly and expands rev 1 with Load into editor
      await page
        .locator('[aria-label="Config editor views"] [role="tab"]', { hasText: "History" })
        .click();
      await page.getByText("rev 1").first().click();
      await page.getByRole("button", { name: "Load into editor" }).waitFor({ state: "visible" });
      await assertNoHorizontalOverflow(page, `${label}-history`);
      await maybeScreenshot(page, args.screenshotsDir, `${label}-sheet-history`);

      await page.getByRole("button", { name: "Close config drawer" }).click();
      await sheet.waitFor({ state: "hidden" });
      sess.assertClean(label);
    } finally {
      await sess.context.close();
    }
  }

  console.log(
    "edit-existing-run.playwright: ok (1440x900 & 390x844 Light/Dark; single-line header + Config/Close inside ⋯; collapsible KPI strip; 2-click editable_paths Save & resume recovery; dirty-close Confirm; 409 Reload latest; Tier 3 Review & confirm + M.DiffView + A/A checkbox + Epoch 2 divider & StepChart; viewer & closed read-only Overview/YAML/History + Clone as new run; 0 console/page/HTTP errors; 0px overflow)",
  );
} finally {
  if (browser) await browser.close().catch(() => {});
  await ctl.close().catch(() => {});
  await sql.end().catch(() => {});
  await rm(tempDir, { recursive: true, force: true }).catch(() => {});
}
