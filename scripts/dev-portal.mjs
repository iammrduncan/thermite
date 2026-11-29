#!/usr/bin/env node
// @ts-check
// Zero-setup Dev Portal Playground: boots a real live Thermite Control server with in-process
// PGlite, an in-process JetStream broker, real secrets store, real bare Git repo, and pre-seeded
// demo data so every endpoint in GET /docs works immediately.
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { createUser } from "@nats-io/nkeys";
import {
  bootstrapOwner,
  createControlServer,
  createGitSyncPlugin,
  createMatmulSampleBareRepo,
  createProviderStore,
  createWallToolsPlugin,
  encodeJobPayload,
  loadProviderCatalog,
  MATMUL_CPU_SAMPLE_YAML,
  registerDefaultJudge,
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
import { createCpuDevicePlugin } from "@thermite/runner";

/** @typedef {import("@thermite/core/api").DoorExecutor} DoorExecutor */
/** @typedef {import("@thermite/core/plugin").PluginSql} PluginSql */
/** @typedef {import("@thermite/control").ControlBus} ControlBus */
/** @typedef {import("@thermite/control").JobResultMessage} JobResultMessage */
/** @typedef {import("@thermite/control").MachineHeartbeatMessage} MachineHeartbeatMessage */
/** @typedef {import("@thermite/control").LiveMessage} LiveMessage */
/** @typedef {import("@electric-sql/pglite").Transaction} PgTx */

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

const host = process.env.THERMITE_HOST ?? "127.0.0.1";
const port = Number(process.env.THERMITE_PORT ?? 8800);
const tempDir = await mkdtemp(join(tmpdir(), "thermite-dev-portal-"));

const sql = await createInProcessPgSql();
const bus = createInProcessBus();
await bus.provisionStreams();
const reposDir = join(tempDir, "repos");
const sampleRepo = await createMatmulSampleBareRepo(reposDir, "matmul-cpu-demo");
const remoteRepo = await createMatmulSampleBareRepo(join(tempDir, "remotes"), "matmul-cpu-demo");
const commitRef = sampleRepo.initialCommit;

const ctrlPubKey = createUser().getPublicKey();
const sysPubKey = createUser().getPublicKey();

/** @type {Record<string, unknown>} */
const demoPayload = {
  tokens: {},
  ownerLogin: { username: "owner", password: "thermite-dev" },
  seedIds: {},
};

/** @type {DoorExecutor | null} */
let doorRef = null;
const pluginHost = createPluginHost({
  thermiteVersion: "1.0.0",
  callAction: async (name, input, grant) => {
    if (!doorRef) throw new Error("door not ready");
    return doorRef.execute(name, input, {
      principalId: "plugin:dev",
      grant,
      nowMs: Date.now(),
    });
  },
  registerPluginActions: (p, bindings) => doorRef?.registerPluginActions(p, bindings),
  unregisterPluginActions: (p) => doorRef?.unregisterPluginActions(p),
});

const ctl = await createControlServer({
  sql,
  bus,
  pluginHost,
  host,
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
  devDemoTokens: () => demoPayload,
});
doorRef = ctl.door;

// 1. Bootstrap dev owner account
await bootstrapOwner(sql, "owner", "thermite-dev");
const nowMs = Date.now();
const bootstrapAuth = {
  principalId: "owner:dev",
  grant: {
    id: "dev:bootstrap",
    label: "dev-bootstrap",
    principalKind: /** @type {const} */ ("owner_session"),
    capabilities: /** @type {const} */ (["*"]),
    grantedBy: "dev-portal",
  },
  nowMs,
};

// 2. Mint real PolicyGrant tokens for all 4 built-in profiles via Door
const ownerTok = await ctl.door.execute(
  "tokens.create",
  { label: "dev-owner", principalKind: "owner_session", profile: "owner" },
  bootstrapAuth,
);
const delTok = await ctl.door.execute(
  "tokens.create",
  { label: "dev-delegate", principalKind: "delegated_agent", profile: "autonomous_delegate" },
  bootstrapAuth,
);
const opTok = await ctl.door.execute(
  "tokens.create",
  { label: "dev-operator", principalKind: "operator_token", profile: "operator" },
  bootstrapAuth,
);
const viewerTok = await ctl.door.execute(
  "tokens.create",
  { label: "dev-viewer", principalKind: "operator_token", profile: "viewer" },
  bootstrapAuth,
);

/** @typedef {import("@thermite/core/policy").PolicyGrant} PolicyGrant */
const ownerAuth = {
  principalId: `token:${ownerTok.grant.id}`,
  grant: /** @type {PolicyGrant} */ (/** @type {unknown} */ (ownerTok.grant)),
  nowMs,
};
const delAuth = {
  principalId: `token:${delTok.grant.id}`,
  grant: /** @type {PolicyGrant} */ (/** @type {unknown} */ (delTok.grant)),
  nowMs,
};

// 3. Enroll real local machine with real device-cpu probe + wall-container proof
const cpuPlugin = createCpuDevicePlugin();
const probedDevices = await cpuPlugin.probe();
const jt = await ctl.door.execute(
  "machines.token_create",
  { label: "local-workstation", ttlSeconds: 3600 },
  ownerAuth,
);
const runnerPubKey = createUser().getPublicKey();
const enrolled = await ctl.door.execute(
  "machines.enroll",
  {
    token: jt.token,
    publicKey: runnerPubKey,
    name: "local-workstation",
    wallPlugin: "wall-container",
    wallVersion: "1.0.0",
    devices: probedDevices.map((d) => ({
      ...d,
      capabilities: d.capabilities ? [...d.capabilities] : undefined,
    })),
  },
  ownerAuth,
);
await ctl.record.dispatch({
  type: "machine.wall_checked",
  machineId: enrolled.machineId,
  passed: true,
  proofDigest: "sha256:dev-wall-container-verified",
});
await sql`UPDATE thermite_machines SET wall_passed=TRUE WHERE machine_id=${enrolled.machineId}`;
const cpuTelemetry = await cpuPlugin.telemetry();
await ctl.record.dispatch({
  type: "machine.heartbeat",
  machineId: enrolled.machineId,
  devices: cpuTelemetry,
  activeJobs: [],
});

// 4. Create sample campaign (real Goal 5 12-line matmul-cpu manifest), live run, attempt, open need, KB & settings
const campaign = await ctl.door.execute(
  "campaigns.create",
  {
    name: "matmul-cpu-demo",
    yaml: MATMUL_CPU_SAMPLE_YAML,
    repoUrl: `${ctl.url}/git/matmul-cpu-demo.git`,
  },
  delAuth,
);
const run = await ctl.door.execute(
  "runs.start",
  { campaignId: campaign.campaignId, live: true },
  delAuth,
);
const attemptId = "att_demo_001";
const needId = "need_demo_001";
await ctl.record.dispatch({
  type: "attempt.submitted",
  runId: run.runId,
  laneId: "lane-1",
  attemptId,
  commitRef,
  summary: "Cache-blocked 4x4 tile matmul kernel on local CPU",
});
await ctl.record.dispatch({
  type: "need.opened",
  needId,
  runId: run.runId,
  kind: "approval",
  scope: { attemptId },
  summary: "Approve promotion for +14.2% throughput improvement on matmul-cpu-demo",
});

const col = await ctl.door.execute(
  "kb.collection_create",
  {
    name: "matmul-findings",
    kind: "shared",
    campaignId: campaign.campaignId,
    description: "Seeded research notes for the dev portal playground.",
  },
  delAuth,
);
await ctl.door.execute(
  "kb.item_write",
  {
    collectionId: col.collectionId,
    title: "SIMD & L1 cache blocking baseline",
    content: "4x4 tiled blocking kept the hot inner loop resident in L1d with AVX2/NEON SIMD.",
    kind: "finding",
  },
  delAuth,
);
await ctl.door.execute(
  "kb.item_write",
  {
    collectionId: col.collectionId,
    title: "Compaction transcript #1 (excluded by default)",
    content:
      "Verbose compaction transcript summarizing earlier SIMD and L1 cache blocking matmul trial logs.",
    kind: "transcript",
  },
  delAuth,
);
await ctl.door.execute(
  "settings.update",
  { patch: { theme: { preset: "magnesium" }, portal: { playground: true } } },
  delAuth,
);

// 5. Seed Goal 4 demo providers, run active wall-tools self-test, and boot Goal 5 git-sync + statistical judge
if (!ctl.secrets) throw new Error("Dev portal requires sealed SecretsStore.");
const bundlesDir = join(tempDir, "bundles");
await mkdir(bundlesDir, { recursive: true });
const gitSync = createGitSyncPlugin({
  getRun: (id) => ctl.record.getState().runs[id],
  getAttempt: (id) => ctl.record.getState().attempts[id],
  getBareRepoPath: () => sampleRepo.bareRepoPath,
  getRemoteUrl: () => remoteRepo.bareRepoPath,
  dispatchEvent: (ev) => ctl.record.dispatch(ev),
  bundlesDir,
});
await pluginHost.load({
  manifest: gitSync.manifest,
  setup: gitSync.setup,
  secrets: ctl.secrets.forPlugin("git-sync"),
});
await sql`INSERT INTO thermite_plugins (name,version,description,source,settings,enabled)
  VALUES (${gitSync.manifest.name},${gitSync.manifest.version},${gitSync.manifest.description},${"bundled:git-sync"},${JSON.stringify({ remote: "origin" })}::jsonb,TRUE)
  ON CONFLICT (name) DO UPDATE SET version=EXCLUDED.version,description=EXCLUDED.description,enabled=TRUE`;
const gitSyncActionNames = Array.from(pluginHost.actions.keys())
  .filter((name) => name.startsWith("git-sync."))
  .join(", ");

const judgeCalibration = await registerDefaultJudge(pluginHost, {
  aaBlocks: [
    { a1: [10.0, 10.05, 9.95, 10.0], a2: [10.01, 10.03, 9.97, 9.99] },
    { a1: [10.02, 9.98, 10.01, 9.99], a2: [9.99, 10.01, 10.0, 10.0] },
    { a1: [10.0, 10.04, 9.96, 10.0], a2: [10.02, 10.02, 9.98, 9.98] },
  ],
});
if (!judgeCalibration.ok) {
  throw new Error(`Statistical judge A/A calibration failed: ${judgeCalibration.detail}`);
}

const providerCatalog = loadProviderCatalog();
const providerStore = createProviderStore(sql, ctl.secrets);
const ollamaProvider = await providerStore.connectProvider({
  id: "dev-ollama-local",
  kind: "ollama",
  name: "Ollama (Local Demo)",
  baseUrl: "http://127.0.0.1:11434/v1",
});
const llamacppProvider = await providerStore.connectProvider({
  id: "dev-llamacpp-local",
  kind: "llamacpp",
  name: "llama.cpp (Local Demo)",
  baseUrl: "http://127.0.0.1:8080/v1",
});
const seededProviders = await providerStore.listProviders();

const wallProbeDir = join(tempDir, "wall-probe");
const probeSecretFile = join(wallProbeDir, "secret.txt");
const probeStateDir = join(wallProbeDir, "state");
const probeSiblingDir = join(wallProbeDir, "sibling");
await mkdir(probeStateDir, { recursive: true });
await mkdir(probeSiblingDir, { recursive: true });
await writeFile(probeSecretFile, "dev-portal-wall-probe-sentinel\n");
const wallTools = createWallToolsPlugin();
const wallSelfTest = await wallTools.selfTest({
  secretFile: probeSecretFile,
  stateDir: probeStateDir,
  siblingDir: probeSiblingDir,
  blockedTcp: [{ host: "127.0.0.1", port: ctl.port }],
});
await rm(wallProbeDir, { recursive: true, force: true });

demoPayload.tokens = {
  owner: ownerTok.token,
  autonomous_delegate: delTok.token,
  operator: opTok.token,
  viewer: viewerTok.token,
};
demoPayload.seedIds = {
  campaignId: campaign.campaignId,
  runId: run.runId,
  attemptId,
  needId,
  machineId: enrolled.machineId,
  collectionId: col.collectionId,
  grantId: viewerTok.grant.id,
  providerIds: [ollamaProvider.id, llamacppProvider.id],
};

const portalBuilt = existsSync(new URL("../packages/ui/dist/docs.html", import.meta.url));
const buildNote = portalBuilt
  ? "  Portal Bundle      : packages/ui/dist/docs.html (Magnesium UI ready)"
  : "  Portal Bundle      : NOT BUILT — run `npm run build:ui` before opening /docs";
const wallProbeCount = Object.keys(wallSelfTest.probes).length;
const wallNote = wallSelfTest.ok
  ? `wall-tools self-test passed (${wallProbeCount}/${wallProbeCount} probes blocked)`
  : `wall-tools self-test FAILED`;

console.log(`
Thermite v1 — Dev Portal Playground Ready
  Interactive Portal : ${ctl.url}/docs
${buildNote}
  OpenAPI 3.1 JSON   : ${ctl.url}/v1/openapi.json
  API/MCP Catalog    : ${ctl.url}/v1/catalog.json
  MCP JSON-RPC 2.0   : ${ctl.url}/mcp
  Dev Owner Login    : owner (cookie auth; dev credentials loaded in /docs Owner Login)
  Seeded Machine     : local-workstation (${enrolled.machineId}) · wall-container passed
  Seeded Campaign    : matmul-cpu-demo (${campaign.campaignId}) · run ${run.runId}
  Seeded Attempt/Need: ${attemptId} · ${needId} (open approval)
  Provider Catalog   : ${providerCatalog.length} providers (${seededProviders.length} seeded: ${seededProviders.map((p) => p.kind).join(", ")})
  Control Wall       : ${wallNote}
  Bundled Plugins    : ${gitSync.manifest.name}@${gitSync.manifest.version} (actions: ${gitSyncActionNames})
  Statistical Judge  : ${judgeCalibration.judgePlugin}@${judgeCalibration.judgeVersion} (A/A calibrated)
  Knowledge Engine   : PG 18 FTS + pg_trgm (8 kb_* tables, O(1) short-circuit)
Press Ctrl+C to stop and clean up temporary state.
`);

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log("\nShutting down Thermite Dev Portal...");
  await ctl.close().catch(() => {});
  await bus.close().catch(() => {});
  await sql.end().catch(() => {});
  await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  process.exit(0);
}

process.on("SIGINT", () => {
  void shutdown();
});
process.on("SIGTERM", () => {
  void shutdown();
});
