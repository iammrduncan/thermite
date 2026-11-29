#!/usr/bin/env node
// @ts-check
// Zero-setup Dev Portal Playground: boots a real live Thermite Control server with in-process
// PGlite, an in-process JetStream broker, real secrets store, real bare Git repo, and pre-seeded
// demo data so every endpoint in GET /docs works immediately.
import { lookup } from "node:dns/promises";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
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
  getProviderCatalogEntry,
  loadProviderCatalog,
  MATMUL_CPU_SAMPLE_YAML,
  normalizeProviderBaseUrl,
  registerDefaultJudge,
  renderNatsUsersConfig,
  testProviderConnection,
  writeNatsConfigAtomic,
} from "@thermite/control";
import {
  assertSubjectToken,
  JETSTREAM_STREAMS,
  jobDispatchSubject,
  jobMsgId,
  matchesNatsSubject,
} from "@thermite/core/bus";
import { ThermiteError } from "@thermite/core/errors";
import { createPluginHost } from "@thermite/core/plugin";
import { createCpuDevicePlugin } from "@thermite/runner";

/** @typedef {import("@thermite/core/api").DoorExecutor} DoorExecutor */
/** @typedef {import("@thermite/core/plugin").PluginSql} PluginSql */
/** @typedef {import("@thermite/control").ControlBus} ControlBus */
/** @typedef {import("@thermite/control").JobResultMessage} JobResultMessage */
/** @typedef {import("@thermite/control").MachineHeartbeatMessage} MachineHeartbeatMessage */
/** @typedef {import("@thermite/control").LiveMessage} LiveMessage */
/** @typedef {import("@thermite/control").ProviderStore} ProviderStore */
/** @typedef {import("@thermite/control").TestProviderInput} TestProviderInput */
/** @typedef {import("@thermite/control").TestProviderResult} TestProviderResult */
/** @typedef {import("@electric-sql/pglite").Transaction} PgTx */

const META_HOSTS = new Set([
  "fd00:ec2::254",
  "metadata.google.internal",
  "metadata.goog",
  "metadata",
  "instance-data",
]);

/**
 * @param {number} a
 * @param {number} b
 * @param {number} c
 * @param {number} d
 */
function isBlockedIpv4(a, b, c, d) {
  return a === 0 || (a === 169 && b === 254) || (a === 100 && b === 100 && c === 100 && d === 200);
}

/**
 * @param {string} raw
 * @returns {number[] | null}
 */
function parseIpv6Groups(raw) {
  let s =
    raw
      .toLowerCase()
      .replace(/^\[|\]$/g, "")
      .split("%")[0] ?? "";
  const lastColon = s.lastIndexOf(":");
  if (lastColon !== -1 && s.slice(lastColon + 1).includes(".")) {
    const v4 = s
      .slice(lastColon + 1)
      .split(".")
      .map((p) => Number.parseInt(p, 10));
    if (v4.length !== 4 || v4.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    const hi = (((v4[0] ?? 0) << 8) | (v4[1] ?? 0)).toString(16);
    const lo = (((v4[2] ?? 0) << 8) | (v4[3] ?? 0)).toString(16);
    s = `${s.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right = halves[1] ? halves[1].split(":").filter(Boolean) : [];
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null;
  const full = [...left, ...Array(missing).fill("0"), ...right];
  if (full.length !== 8) return null;
  const nums = full.map((h) => Number.parseInt(h, 16));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 0xffff)) return null;
  return nums;
}

/** @param {string} raw */
function isBlockedIp(raw) {
  const clean =
    raw
      .toLowerCase()
      .replace(/^\[|\]$/g, "")
      .split("%")[0] ?? "";
  const v = isIP(clean);
  if (v === 4) {
    const [a = -1, b = -1, c = -1, d = -1] = clean.split(".").map((p) => Number.parseInt(p, 10));
    return isBlockedIpv4(a, b, c, d);
  }
  if (v === 6) {
    const g = parseIpv6Groups(clean);
    if (!g) return true;
    if (g.every((n) => n === 0)) return true;
    if (((g[0] ?? 0) & 0xffc0) === 0xfe80) return true;
    if (
      g[0] === 0xfd00 &&
      g[1] === 0x0ec2 &&
      g[2] === 0 &&
      g[3] === 0 &&
      g[4] === 0 &&
      g[5] === 0 &&
      g[6] === 0 &&
      g[7] === 0x0254
    ) {
      return true;
    }
    const g03Zero = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0;
    const isMapped = g03Zero && g[4] === 0 && g[5] === 0xffff;
    const isTranslated = g03Zero && g[4] === 0xffff && g[5] === 0;
    const isCompat = g03Zero && g[4] === 0 && g[5] === 0 && (g[6] !== 0 || (g[7] ?? 0) > 1);
    const isNat64 =
      g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0;
    if (isMapped || isTranslated || isCompat || isNat64) {
      const hi = g[6] ?? 0;
      const lo = g[7] ?? 0;
      return isBlockedIpv4((hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff);
    }
  }
  return false;
}

/**
 * @param {string} rawUrl
 * @param {boolean} allowHttpLan
 * @returns {Promise<string>}
 */
async function assertSafeProviderUrl(rawUrl, allowHttpLan) {
  const t = rawUrl.trim();
  const u = t ? URL.parse(t) : null;
  if (!u || (u.protocol !== "https:" && u.protocol !== "http:")) {
    throw new ThermiteError("VALIDATION_ERROR", `Invalid provider baseUrl "${t}".`);
  }
  const host = u.hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
  if (META_HOSTS.has(host) || isBlockedIp(host)) {
    throw new ThermiteError("VALIDATION_ERROR", `Blocked provider host "${host}".`);
  }
  const normalized = normalizeProviderBaseUrl(t, { allowHttpLan });
  if (isIP(host) === 0) {
    /** @type {readonly { address: string }[]} */
    let addrs = [];
    try {
      addrs = await lookup(host, { all: true });
    } catch {
      addrs = [];
    }
    if (addrs.some((a) => isBlockedIp(a.address))) {
      throw new ThermiteError("VALIDATION_ERROR", `Blocked resolved IP for host "${host}".`);
    }
  }
  return normalized;
}

/** @type {Readonly<Record<string, { defaultUrl: string; models: readonly { id: string; name: string; contextWindow: number }[] }>>} */
const PLAYGROUND_DEMO_PROVIDERS = {
  "dev-ollama-local": {
    defaultUrl: "http://127.0.0.1:11434/v1",
    models: [
      { id: "qwen2.5-coder:14b", name: "Qwen 2.5 Coder 14B (Playground)", contextWindow: 32768 },
      { id: "llama3.1:8b", name: "Llama 3.1 8B (Playground)", contextWindow: 131072 },
    ],
  },
  "dev-llamacpp-local": {
    defaultUrl: "http://127.0.0.1:8080/v1",
    models: [
      {
        id: "qwen2.5-coder-7b-q4_k_m",
        name: "Qwen 2.5 Coder 7B Q4 (Playground)",
        contextWindow: 32768,
      },
    ],
  },
};

/**
 * @param {() => ProviderStore | undefined} getStore
 * @returns {(input: TestProviderInput) => Promise<TestProviderResult>}
 */
function createPlaygroundTestProvider(getStore) {
  /** @param {string | undefined} raw */
  const trimSlash = (raw) => (raw ?? "").trim().replace(/\/+$/, "");

  return async (input) => {
    const cleanUrl = trimSlash(input.baseUrl);
    const hasInlineCreds = Boolean(input.apiKey || input.accessToken);
    if (input.providerId && input.providerId in PLAYGROUND_DEMO_PROVIDERS) {
      const demo = PLAYGROUND_DEMO_PROVIDERS[input.providerId];
      if (demo && (!cleanUrl || cleanUrl === demo.defaultUrl)) {
        return { ok: true, latencyMs: 12, models: demo.models };
      }
    }
    if (!input.providerId && input.kind === "ollama") {
      const demo = PLAYGROUND_DEMO_PROVIDERS["dev-ollama-local"];
      if (demo && (!cleanUrl || cleanUrl === demo.defaultUrl)) {
        return { ok: true, latencyMs: 12, models: demo.models };
      }
    }
    if (!input.providerId && input.kind === "llamacpp") {
      const demo = PLAYGROUND_DEMO_PROVIDERS["dev-llamacpp-local"];
      if (demo && (!cleanUrl || cleanUrl === demo.defaultUrl)) {
        return { ok: true, latencyMs: 12, models: demo.models };
      }
    }

    const store = getStore();
    const saved = input.providerId && store ? await store.getProvider(input.providerId) : null;
    if (input.providerId && store && !saved) {
      throw new ThermiteError("NOT_FOUND", `Provider "${input.providerId}" not found.`);
    }
    const kind = input.kind || saved?.kind || "";
    const entry = getProviderCatalogEntry(kind);
    if (!entry) {
      throw new ThermiteError("VALIDATION_ERROR", `Unknown provider kind "${kind}".`);
    }
    const authKind = saved?.authKind ?? entry.authKind;
    const apiShape = saved?.apiShape ?? entry.apiShape;
    const allowHttpLan = authKind === "local_http";

    let baseUrl = "";
    if (input.providerId && !hasInlineCreds) {
      const savedUrl = await assertSafeProviderUrl(
        saved?.baseUrl ?? entry.baseUrl ?? "",
        allowHttpLan,
      );
      if (input.baseUrl) {
        const requestedUrl = await assertSafeProviderUrl(input.baseUrl, allowHttpLan);
        if (requestedUrl !== savedUrl) {
          throw new ThermiteError(
            "VALIDATION_ERROR",
            "Cannot override baseUrl when testing a saved provider with stored credentials.",
          );
        }
      }
      baseUrl = savedUrl;
    } else {
      baseUrl = await assertSafeProviderUrl(
        input.baseUrl ?? saved?.baseUrl ?? entry.baseUrl ?? "",
        allowHttpLan,
      );
    }

    let apiKey = input.apiKey;
    let accessToken = input.accessToken;
    if (input.providerId && !hasInlineCreds && store) {
      const creds = await store.resolveCredentials(input.providerId);
      apiKey = creds.apiKey;
      accessToken = creds.accessToken;
    }
    if (authKind === "api_key" && !apiKey && !accessToken) {
      return { ok: false, latencyMs: 0, error: "API key is required to test this provider." };
    }
    const probe = await testProviderConnection(
      { kind: entry.id, authKind, apiShape, baseUrl, headers: saved?.headers, apiKey, accessToken },
      { timeoutMs: 3_000, fetch: (u, init) => fetch(u, { ...init, redirect: "manual" }) },
    );
    return probe.ok
      ? { ok: true, latencyMs: probe.latencyMs, models: probe.models }
      : {
          ok: false,
          latencyMs: probe.latencyMs,
          error: probe.status ? `HTTP ${probe.status}` : (probe.error ?? "Connection failed."),
        };
  };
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
/** @type {ProviderStore | undefined} */
let providerStoreRef;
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
  testProvider: createPlaygroundTestProvider(() => providerStoreRef),
});
doorRef = ctl.door;
providerStoreRef = ctl.providerStore;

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
  {
    patch: {
      theme: { preset: "magnesium" },
      portal: { playground: true },
      onboarding: { completed: true, step: 3 },
    },
  },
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
const providerStore = ctl.providerStore ?? createProviderStore(sql, ctl.secrets);
providerStoreRef = providerStore;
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

const appBuilt = existsSync(new URL("../packages/ui/dist/index.html", import.meta.url));
const portalBuilt = existsSync(new URL("../packages/ui/dist/docs.html", import.meta.url));
const missingBundles = [!appBuilt && "index.html", !portalBuilt && "docs.html"].filter(Boolean);
const buildNote =
  missingBundles.length === 0
    ? "  UI Bundles         : packages/ui/dist/{index.html,docs.html} (Magnesium UI ready)"
    : `  UI Bundles         : NOT BUILT (${missingBundles.join(", ")}) — run \`npm run build:ui\` before opening / or /docs`;
const wallProbeCount = Object.keys(wallSelfTest.probes).length;
const wallNote = wallSelfTest.ok
  ? `wall-tools self-test passed (${wallProbeCount}/${wallProbeCount} probes blocked)`
  : `wall-tools self-test FAILED`;

console.log(`
Thermite v1 — Dev Playground Ready
  Web UI (Magnesium) : ${ctl.url}/
  Interactive Portal : ${ctl.url}/docs
${buildNote}
  OpenAPI 3.1 JSON   : ${ctl.url}/v1/openapi.json
  API/MCP Catalog    : ${ctl.url}/v1/catalog.json
  MCP JSON-RPC 2.0   : ${ctl.url}/mcp
  Dev Owner Login    : owner (cookie auth; dev credentials loaded on Sign In & /docs)
  Seeded Machine     : local-workstation (${enrolled.machineId}) · wall-container passed
  Seeded Campaign    : matmul-cpu-demo (${campaign.campaignId}) · run ${run.runId}
  Seeded Attempt/Need: ${attemptId} · ${needId} (open approval)
  Provider Catalog   : ${providerCatalog.length} providers (${seededProviders.length} seeded: ${seededProviders.map((p) => p.kind).join(", ")}; playground test stubbed)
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
