#!/usr/bin/env node
// @ts-check
// Zero-setup Dev Portal Playground: boots a real live Thermite Control server with in-process
// PGlite, an in-process JetStream broker, real secrets store, real bare Git repo, and pre-seeded
// demo data so every endpoint in GET /docs works immediately.
import { lookup } from "node:dns/promises";
import { existsSync } from "node:fs";
import { chmod, cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { createUser } from "@nats-io/nkeys";
import {
  bootstrapOwner,
  commitTrialChanges,
  createControlServer,
  createGitSyncPlugin,
  createMatmulSampleBareRepo,
  createNatsPlugin,
  createPluginSql,
  createProviderStore,
  createWallToolsPlugin,
  createWorktreeManager,
  encodeJobPayload,
  getProviderCatalogEntry,
  loadProviderCatalog,
  MATMUL_CPU_OPTIMIZED_KERNEL,
  MATMUL_CPU_SAMPLE_YAML,
  NATS_PLUGIN_MANIFEST,
  normalizeProviderBaseUrl,
  registerDefaultJudge,
  renderNatsUsersConfig,
  testProviderConnection,
  writeNatsConfigAtomic,
} from "@thermite/control";
import { THERMITE_VERSION } from "@thermite/core";
import {
  assertSubjectToken,
  JETSTREAM_STREAMS,
  jobDispatchSubject,
  jobMsgId,
  matchesNatsSubject,
} from "@thermite/core/bus";
import { ThermiteError } from "@thermite/core/errors";
import { createPluginHost, PluginHookTimeoutError } from "@thermite/core/plugin";
import { createCpuDevicePlugin } from "@thermite/runner";
import {
  createDashboardsPlugin,
  DASHBOARDS_PLUGIN_MANIFEST,
} from "../packages/control/src/plugins/dashboards/src/index.ts";
import {
  createPluginSlugMutex,
  derivePluginSlugFromSource,
  loadPluginFromDisk,
  PLUGIN_SLUG_STRICT_RE,
  removePluginOverlay,
  resolveEffectivePluginDir,
  resolvePluginsDir,
} from "../packages/control/src/plugins/loader.ts";
import {
  createNotebooksPlugin,
  NOTEBOOKS_PLUGIN_MANIFEST,
} from "../packages/control/src/plugins/notebooks/src/index.ts";
import {
  createThermyPlugin,
  isEnvTruthy,
  THERMY_PLUGIN_MANIFEST,
} from "../packages/control/src/plugins/thermy/src/index.ts";
import {
  createWebPlugin,
  WEB_PLUGIN_MANIFEST,
} from "../packages/control/src/plugins/web/src/index.ts";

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
 * @param {() => import("@thermite/control").ProviderAuthCoordinator | undefined} getAuthCoord
 * @returns {(input: TestProviderInput) => Promise<TestProviderResult>}
 */
function createPlaygroundTestProvider(getStore, getAuthCoord) {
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
    /** @type {import("@thermite/control").ProviderCredentials | undefined} */
    let creds;
    const authCoord = getAuthCoord();
    if (input.providerId && !hasInlineCreds && store) {
      creds = await store.resolveCredentials(input.providerId);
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
    if (saved && !hasInlineCreds && authCoord) {
      if (probe.ok) {
        await authCoord.recordSuccess(saved.id);
      } else if (probe.status === 401 || probe.status === 403) {
        await authCoord.recordFailure(
          saved.id,
          new ThermiteError("UNAUTHORIZED", probe.error ?? `HTTP ${probe.status}`, {
            status: probe.status,
          }),
          creds,
        );
      }
    }
    const latestSaved = saved && store ? ((await store.getProvider(saved.id)) ?? saved) : saved;
    const authSummary =
      latestSaved && !hasInlineCreds && authCoord
        ? await authCoord.summarizeAuth(latestSaved)
        : undefined;
    return probe.ok
      ? {
          ok: true,
          latencyMs: probe.latencyMs,
          models: probe.models,
          ...(authSummary ? { authStatus: authSummary.authStatus } : {}),
        }
      : {
          ok: false,
          latencyMs: probe.latencyMs,
          error: probe.status ? `HTTP ${probe.status}` : (probe.error ?? "Connection failed."),
          ...(authSummary ? { authStatus: authSummary.authStatus } : {}),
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
const dataDir = join(tempDir, "data");
const reposDir = join(dataDir, "repos");
const sampleReposDir = join(tempDir, "sample-repos");
const remotesDir = join(tempDir, "remotes");
await mkdir(reposDir, { recursive: true });
const sampleRepo = await createMatmulSampleBareRepo(sampleReposDir, "matmul-cpu-demo");
const remoteRepo = await createMatmulSampleBareRepo(remotesDir, "matmul-cpu-demo");
const commitRef = sampleRepo.initialCommit;
const seedWorktrees = createWorktreeManager({
  mirrorsDir: sampleReposDir,
  worktreesDir: join(tempDir, "seed-worktrees"),
});
let optCommitRef = commitRef;
let heldCommitRef = commitRef;
{
  const wt1 = await seedWorktrees.createTrialWorktree({
    repoId: "matmul-cpu-demo",
    trialId: "seed-opt",
    ref: commitRef,
  });
  try {
    await writeFile(join(wt1.worktreeDir, "src", "matmul.mjs"), MATMUL_CPU_OPTIMIZED_KERNEL);
    const c1 = await commitTrialChanges(wt1.worktreeDir, {
      editablePaths: ["src/matmul.mjs"],
      message: "Cache-line aligned panel buffer reuse",
    });
    optCommitRef = c1.commitRef;
  } finally {
    await wt1.destroy();
  }
  const wt2 = await seedWorktrees.createTrialWorktree({
    repoId: "matmul-cpu-demo",
    trialId: "seed-held",
    ref: optCommitRef,
  });
  try {
    const heldKernel = MATMUL_CPU_OPTIMIZED_KERNEL.replace(
      "export function matmul(",
      "// 4x4 cache-blocked tile with FMA accumulator unroll\nexport function matmul(",
    );
    await writeFile(join(wt2.worktreeDir, "src", "matmul.mjs"), heldKernel);
    const c2 = await commitTrialChanges(wt2.worktreeDir, {
      editablePaths: ["src/matmul.mjs"],
      message: "Cache-blocked 4x4 tile matmul kernel with FMA unroll",
    });
    heldCommitRef = c2.commitRef;
  } finally {
    await wt2.destroy();
  }
}
await cp(sampleRepo.bareRepoPath, join(reposDir, "matmul-cpu-demo.git"), { recursive: true });

const seedEndMs = Date.now();
let seeding = true;
let fakeNow = seedEndMs - 48 * 60_000;
const clockNow = () => (seeding ? fakeNow : Date.now());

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
/** @type {import("@thermite/control").ProviderAuthCoordinator | undefined} */
let providerAuthCoordRef;
/** @type {import("@thermite/core/plugin").PluginHookTimeoutRunner} */
const devWithHookTimeout = async (fn, timeoutMs) => {
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  try {
    return await Promise.race([
      fn(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new PluginHookTimeoutError(timeoutMs)), timeoutMs);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
};

const pluginHost = createPluginHost({
  thermiteVersion: "1.0.0",
  withHookTimeout: devWithHookTimeout,
  isAllowNonAirGappedWorkers: async () => {
    const webApi =
      /** @type {import("../packages/control/src/plugins/web/src/index.ts").WebProvidedApi | null} */ (
        pluginHost.getProvidedApi("web")
      );
    if (!webApi) return false;
    return Boolean(await webApi.isAllowNonAirGappedWorkers().catch(() => false));
  },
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

/** @type {import("@thermite/control").SecretsStore | undefined} */
let secretsRef;
const getDevPrincipalDirectory = async () => {
  const mRows = await sql`
    SELECT machine_id, public_key FROM thermite_machines WHERE status <> 'retired' ORDER BY machine_id
  `;
  return [
    {
      account: /** @type {"THERMITE"} */ ("THERMITE"),
      role: "control",
      nkeyPrefix: `${ctrlPubKey.slice(0, 8)}…`,
    },
    {
      account: /** @type {"SYS"} */ ("SYS"),
      role: "system",
      nkeyPrefix: `${sysPubKey.slice(0, 8)}…`,
    },
    ...mRows.map((r) => ({
      account: /** @type {"THERMITE"} */ ("THERMITE"),
      role: `runner:${String(r.machine_id)}`,
      nkeyPrefix: `${String(r.public_key).slice(0, 8)}…`,
    })),
  ];
};
const loadDevNatsPlugin = async () => {
  if (!secretsRef) throw new Error("Secrets store not ready.");
  const natsPlugin = createNatsPlugin({
    bus,
    natsUrl: "nats://127.0.0.1:4222",
    getPrincipalDirectory: getDevPrincipalDirectory,
  });
  const pluginSql = await createPluginSql(sql, natsPlugin.manifest.name);
  await pluginHost.load({
    manifest: natsPlugin.manifest,
    setup: natsPlugin.setup,
    sql: pluginSql,
    secrets: secretsRef.forPlugin(natsPlugin.manifest.name),
  });
  return {
    name: natsPlugin.manifest.name,
    version: natsPlugin.manifest.version,
    description: natsPlugin.manifest.description,
  };
};
const loadDevDashboardsPlugin = async () => {
  if (!secretsRef) throw new Error("Secrets store not ready.");
  const dashboardsPlugin = createDashboardsPlugin();
  const pluginSql = await createPluginSql(sql, dashboardsPlugin.manifest.name);
  await pluginHost.load({
    manifest: dashboardsPlugin.manifest,
    setup: dashboardsPlugin.setup,
    sql: pluginSql,
    secrets: secretsRef.forPlugin(dashboardsPlugin.manifest.name),
  });
  return {
    name: dashboardsPlugin.manifest.name,
    version: dashboardsPlugin.manifest.version,
    description: dashboardsPlugin.manifest.description,
  };
};
const loadDevNotebooksPlugin = async () => {
  if (!secretsRef) throw new Error("Secrets store not ready.");
  const notebooksPlugin = createNotebooksPlugin({
    getState: () => ctl.record.getState(),
    bus,
    getExternalMachineLeases: (machineId) => pluginHost.getExternalMachineLeases(machineId),
    getMachineNames: async () => {
      const rows = await sql`SELECT machine_id, name FROM thermite_machines`;
      /** @type {Record<string, string>} */
      const out = {};
      for (const row of rows) {
        const id = typeof row.machine_id === "string" ? row.machine_id : "";
        const name = typeof row.name === "string" ? row.name.trim() : "";
        if (id && name) out[id] = name;
      }
      return out;
    },
    getControlUrl: () => ctl.url,
    audit: async (entry) => {
      await sql`INSERT INTO thermite_audit (at,action,capability,principal_id,principal_kind,grant_id,ok,error_code,scope) VALUES (${new Date().toISOString()},${entry.action},${entry.capability},${entry.principalId},${entry.principalKind},${entry.grantId},${entry.ok},${entry.errorCode ?? null},${JSON.stringify(entry.scope ?? {})}::jsonb)`;
    },
  });
  const pluginSql = await createPluginSql(sql, notebooksPlugin.manifest.name);
  await pluginHost.load({
    manifest: notebooksPlugin.manifest,
    setup: notebooksPlugin.setup,
    sql: pluginSql,
    secrets: secretsRef.forPlugin(notebooksPlugin.manifest.name),
  });
  return {
    name: notebooksPlugin.manifest.name,
    version: notebooksPlugin.manifest.version,
    description: notebooksPlugin.manifest.description,
  };
};
const loadDevWebPlugin = async () => {
  if (!secretsRef) throw new Error("Secrets store not ready.");
  const webPlugin = createWebPlugin({ now: clockNow });
  const pluginSql = await createPluginSql(sql, webPlugin.manifest.name);
  await pluginHost.load({
    manifest: webPlugin.manifest,
    setup: webPlugin.setup,
    sql: pluginSql,
    secrets: secretsRef.forPlugin(webPlugin.manifest.name),
  });
  return {
    name: webPlugin.manifest.name,
    version: webPlugin.manifest.version,
    description: webPlugin.manifest.description,
  };
};
const thermyDisabled = isEnvTruthy(process.env.THERMITE_DISABLE_THERMY);
const loadDevThermyPlugin = async () => {
  if (!secretsRef) throw new Error("Secrets store not ready.");
  const thermyDatabaseUrl = process.env.THERMITE_THERMY_DATABASE_URL?.trim() || undefined;
  const thermyPlugin = createThermyPlugin({
    getState: () => ctl.record.getState(),
    getCampaignNames: async () => {
      const rows = await sql`SELECT campaign_id, name FROM thermite_campaigns`;
      return new Map(rows.map((r) => [String(r.campaign_id), String(r.name)]));
    },
    getDoor: () => doorRef,
    ...(providerStoreRef ? { providerStore: providerStoreRef } : {}),
    ...(providerAuthCoordRef ? { authCoordinator: providerAuthCoordRef } : {}),
    getDailySpendUsd: async (dayStartMs) => {
      const [row] = await sql`
        SELECT COALESCE(SUM(cost_usd), 0)::double precision AS total
        FROM thermite_llm_requests
        WHERE role = 'thermy' AND started_at_ms >= ${dayStartMs}
      `;
      const total = Number(row?.total ?? 0);
      return Number.isFinite(total) ? total : 0;
    },
    secrets: secretsRef,
    ...(thermyDatabaseUrl ? { thermyDatabaseUrl } : {}),
    dataDir: join(dataDir, "thermy"),
    now: clockNow,
  });
  const pluginSql = await createPluginSql(sql, thermyPlugin.manifest.name);
  await pluginHost.load({
    manifest: thermyPlugin.manifest,
    setup: thermyPlugin.setup,
    sql: pluginSql,
    secrets: secretsRef.forPlugin(thermyPlugin.manifest.name),
  });
  return {
    name: thermyPlugin.manifest.name,
    version: thermyPlugin.manifest.version,
    description: thermyPlugin.manifest.description,
  };
};

const pluginsDir = resolvePluginsDir();
const bundledPluginSlugs = new Set([
  "git-sync",
  "nats",
  "dashboards",
  "notebooks",
  ...(thermyDisabled ? [] : ["thermy"]),
  "web",
]);
const pluginMutex = createPluginSlugMutex();
/** @param {string} source */
const deriveBundledOrDiskSlug = (source) => {
  const trimmed = source.trim();
  if (trimmed.startsWith("bundled:")) {
    const sub = trimmed.slice(8).trim();
    return PLUGIN_SLUG_STRICT_RE.test(sub) ? sub : null;
  }
  return derivePluginSlugFromSource(trimmed);
};
/** @param {unknown} raw @returns {Record<string, unknown>} */
const parsePluginRowSettings = (raw) =>
  typeof raw === "string"
    ? /** @type {Record<string, unknown>} */ (JSON.parse(raw))
    : raw && typeof raw === "object" && !Array.isArray(raw)
      ? /** @type {Record<string, unknown>} */ (raw)
      : {};

const ctl = await createControlServer({
  sql,
  bus,
  pluginHost,
  host,
  port,
  now: clockNow,
  reposDir,
  dataDir,
  pluginsDir,
  pluginMutex,
  secretKeyPath: join(dataDir, "secret.key"),
  natsUrl: "nats://127.0.0.1:4222",
  natsUsersConfig: {
    configPath: join(dataDir, "nats-users.conf"),
    controlPubKey: ctrlPubKey,
    systemPubKey: sysPubKey,
  },
  noAuthLoopback: false,
  bundledPluginManifests: [
    NATS_PLUGIN_MANIFEST,
    DASHBOARDS_PLUGIN_MANIFEST,
    NOTEBOOKS_PLUGIN_MANIFEST,
    ...(thermyDisabled ? [] : [THERMY_PLUGIN_MANIFEST]),
    WEB_PLUGIN_MANIFEST,
  ],
  corePluginSlugs: ["dashboards", "notebooks", ...(thermyDisabled ? [] : ["thermy"])],
  onPluginInstall: async ({ source, settings }) => {
    const slug = deriveBundledOrDiskSlug(source);
    if (!slug) return null;
    if (slug === "nats") {
      if (pluginHost.getPlugin("nats")) await pluginHost.unload("nats");
      return loadDevNatsPlugin();
    }
    if (slug === "dashboards") {
      if (pluginHost.getPlugin("dashboards")) await pluginHost.unload("dashboards");
      return loadDevDashboardsPlugin();
    }
    if (slug === "notebooks") {
      if (pluginHost.getPlugin("notebooks")) await pluginHost.unload("notebooks");
      return loadDevNotebooksPlugin();
    }
    if (slug === "thermy" && !thermyDisabled) {
      if (pluginHost.getPlugin("thermy")) await pluginHost.unload("thermy");
      return loadDevThermyPlugin();
    }
    if (slug === "web") {
      if (pluginHost.getPlugin("web")) await pluginHost.unload("web");
      return loadDevWebPlugin();
    }
    const effective = await resolveEffectivePluginDir(slug, {
      pluginsDir,
      dataDir,
      bundledSlugs: bundledPluginSlugs,
    });
    if (!effective) return null;
    if (pluginHost.getPlugin(effective.manifest.name)) {
      await pluginHost.unload(effective.manifest.name);
    }
    if (!secretsRef) throw new Error("Secrets store not ready.");
    return loadPluginFromDisk({
      pluginsDir: effective.pluginsRoot,
      slug,
      sql,
      secrets: secretsRef,
      pluginHost,
      settings,
      onLog: (msg) => console.log(msg),
    });
  },
  onPluginUninstall: async (pluginName) => {
    if (
      pluginName === "dashboards" ||
      pluginName === "notebooks" ||
      (!thermyDisabled && pluginName === "thermy")
    ) {
      throw new ThermiteError(
        "FORBIDDEN",
        `Core plugin "${pluginName}" is required by Thermite and cannot be uninstalled.`,
      );
    }
    if (pluginHost.getPlugin(pluginName)) await pluginHost.unload(pluginName);
    await removePluginOverlay(dataDir, pluginName);
  },
  onPluginSetEnabled: async (pluginName, enabled) => {
    if (
      !enabled &&
      (pluginName === "dashboards" ||
        pluginName === "notebooks" ||
        (!thermyDisabled && pluginName === "thermy"))
    ) {
      throw new ThermiteError(
        "FORBIDDEN",
        `Core plugin "${pluginName}" is required by Thermite and cannot be disabled.`,
      );
    }
    if (!enabled) {
      if (pluginHost.getPlugin(pluginName)) await pluginHost.unload(pluginName);
      return;
    }
    if (pluginHost.getPlugin(pluginName)) return;
    if (pluginName === "nats") {
      await loadDevNatsPlugin();
      return;
    }
    if (pluginName === "dashboards") {
      await loadDevDashboardsPlugin();
      return;
    }
    if (pluginName === "notebooks") {
      await loadDevNotebooksPlugin();
      return;
    }
    if (pluginName === "thermy" && !thermyDisabled) {
      await loadDevThermyPlugin();
      return;
    }
    if (pluginName === "web") {
      await loadDevWebPlugin();
      return;
    }
    if (!secretsRef) throw new Error("Secrets store not ready.");
    const rows = await sql`
      SELECT source, version, settings FROM thermite_plugins WHERE name = ${pluginName}
    `;
    const row = rows[0];
    if (!row) return;
    const rawSettings = parsePluginRowSettings(row.settings);
    const slug = PLUGIN_SLUG_STRICT_RE.test(pluginName)
      ? pluginName
      : derivePluginSlugFromSource(String(row.source ?? ""));
    if (!slug) return;
    const effective = await resolveEffectivePluginDir(slug, {
      pluginsDir,
      dataDir,
      bundledSlugs: bundledPluginSlugs,
    });
    if (!effective) return;
    const loaded = await loadPluginFromDisk({
      pluginsDir: effective.pluginsRoot,
      slug,
      sql,
      secrets: secretsRef,
      pluginHost,
      settings: rawSettings,
      onLog: (msg) => console.log(msg),
    });
    if (loaded.version !== String(row.version)) {
      await sql`
        UPDATE thermite_plugins
        SET version = ${loaded.version}, description = ${loaded.description}
        WHERE name = ${pluginName}
      `;
    }
  },
  devDemoTokens: () => demoPayload,
  testProvider: createPlaygroundTestProvider(
    () => providerStoreRef,
    () => providerAuthCoordRef,
  ),
});
doorRef = ctl.door;
providerStoreRef = ctl.providerStore;
providerAuthCoordRef = ctl.providerAuthCoordinator;
secretsRef = ctl.secrets;

// 1. Bootstrap dev owner account
await bootstrapOwner(sql, "owner", "thermite-dev");
const authAt = (
  /** @type {{ principalId: string; grant: import("@thermite/core/policy").PolicyGrant }} */ base,
) => ({ ...base, nowMs: clockNow() });
const bootstrapBase = {
  principalId: "owner:dev",
  grant: /** @type {import("@thermite/core/policy").PolicyGrant} */ ({
    id: "session:dev-bootstrap",
    label: "dev-bootstrap",
    principalKind: "owner_session",
    capabilities: ["*"],
    grantedBy: "dev-portal",
  }),
};

// 2. Mint real PolicyGrant tokens for all 4 built-in profiles via Door
const ownerTok = await ctl.door.execute(
  "tokens.create",
  { label: "dev-owner", principalKind: "owner_session", profile: "owner" },
  authAt(bootstrapBase),
);
const delTok = await ctl.door.execute(
  "tokens.create",
  { label: "dev-delegate", principalKind: "delegated_agent", profile: "autonomous_delegate" },
  authAt(bootstrapBase),
);
const opTok = await ctl.door.execute(
  "tokens.create",
  { label: "dev-operator", principalKind: "operator_token", profile: "operator" },
  authAt(bootstrapBase),
);
const viewerTok = await ctl.door.execute(
  "tokens.create",
  { label: "dev-viewer", principalKind: "operator_token", profile: "viewer" },
  authAt(bootstrapBase),
);

/** @typedef {import("@thermite/core/policy").PolicyGrant} PolicyGrant */
const ownerBase = {
  principalId: `token:${ownerTok.grant.id}`,
  grant: /** @type {PolicyGrant} */ (/** @type {unknown} */ (ownerTok.grant)),
};
const delBase = {
  principalId: `token:${delTok.grant.id}`,
  grant: /** @type {PolicyGrant} */ (/** @type {unknown} */ (delTok.grant)),
};

// 3. Enroll real local machine with real device-cpu probe + wall-container proof
const DEV_LOCAL_RUNNER_VERSION = THERMITE_VERSION;
const DEV_GPU_RUNNER_VERSION = "0.9.9";
const cpuPlugin = createCpuDevicePlugin();
const probedDevices = await cpuPlugin.probe();
const DEV_HYBRID_CPU_TOPOLOGY = {
  physicalCores: 20,
  logicalCpus: 28,
  smtEnabled: true,
  hybrid: true,
  numaNodes: 1,
  cpusetEnforceable: true,
  cpusetMethod: /** @type {const} */ ("cgroup_cpuset"),
  groups: [
    {
      kind: /** @type {const} */ ("p_core"),
      label: "P-cores",
      physicalCores: 8,
      logicalCpus: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
      primaryLogicalCpus: [0, 2, 4, 6, 8, 10, 12, 14],
      smtSiblings: [
        [0, 1],
        [2, 3],
        [4, 5],
        [6, 7],
        [8, 9],
        [10, 11],
        [12, 13],
        [14, 15],
      ],
    },
    {
      kind: /** @type {const} */ ("e_core"),
      label: "E-cores",
      physicalCores: 12,
      logicalCpus: [16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27],
      primaryLogicalCpus: [16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27],
    },
  ],
};
const localWorkstationDevices = probedDevices.map((d) => {
  const base = {
    ...d,
    capabilities: d.capabilities ? [...d.capabilities] : undefined,
    ...(d.cpuTopology
      ? {
          cpuTopology: {
            ...d.cpuTopology,
            groups: d.cpuTopology.groups.map((g) => ({
              ...g,
              logicalCpus: [...g.logicalCpus],
              primaryLogicalCpus: [...g.primaryLogicalCpus],
              ...(g.smtSiblings ? { smtSiblings: g.smtSiblings.map((p) => [...p]) } : {}),
            })),
          },
        }
      : {}),
  };
  if (d.kind === "cpu" && !d.cpuTopology?.hybrid) {
    return {
      ...base,
      cpuCores: DEV_HYBRID_CPU_TOPOLOGY.logicalCpus,
      cpuTopology: DEV_HYBRID_CPU_TOPOLOGY,
    };
  }
  return base;
});
const jt = await ctl.door.execute(
  "machines.token_create",
  { label: "local-workstation", ttlSeconds: 3600 },
  authAt(ownerBase),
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
    runnerVersion: DEV_LOCAL_RUNNER_VERSION,
    devices: localWorkstationDevices,
  },
  authAt(ownerBase),
);
await ctl.record.dispatch({
  type: "machine.wall_checked",
  machineId: enrolled.machineId,
  passed: true,
  proofDigest: "sha256:dev-wall-container-verified",
});
await sql`UPDATE thermite_machines SET wall_passed=TRUE WHERE machine_id=${enrolled.machineId}`;
const cpuTelemetry = await cpuPlugin.telemetry();

// 3a. Enroll P2 fractional GPU node (MIG 3g.40gb + MPS soft-isolated A100)
const gpuJt = await ctl.door.execute(
  "machines.token_create",
  { label: "gpu-node-a100", ttlSeconds: 3600 },
  authAt(ownerBase),
);
const gpuRunnerPubKey = createUser().getPublicKey();
const gpuDevices = [
  {
    id: "cpu-0",
    kind: "cpu",
    name: "Host CPU (32 cores)",
    cpuCores: 32,
    memoryBytes: 128 * 1024 * 1024 * 1024,
    capabilities: ["cpu"],
    cpuTopology: {
      physicalCores: 16,
      logicalCpus: 32,
      smtEnabled: true,
      hybrid: false,
      numaNodes: 1,
      cpusetEnforceable: true,
      cpusetMethod: /** @type {const} */ ("cgroup_cpuset"),
      groups: [
        {
          kind: /** @type {const} */ ("standard"),
          label: "Cores",
          physicalCores: 16,
          logicalCpus: Array.from({ length: 32 }, (_, i) => i),
          primaryLogicalCpus: Array.from({ length: 16 }, (_, i) => i),
          smtSiblings: Array.from({ length: 16 }, (_, i) => [i, i + 16]),
        },
      ],
    },
  },
  {
    id: "cuda-0:mig-0",
    kind: "cuda",
    name: "NVIDIA A100 80GB MIG 3g.40gb",
    memoryBytes: 40 * 1024 * 1024 * 1024,
    parentDeviceId: "cuda-0",
    capabilities: ["cuda", "gpu", "mig"],
    fractionalCapabilities: {
      supported: true,
      modes: /** @type {("mig" | "exclusive")[]} */ (["mig", "exclusive"]),
      minMilliShare: 500,
      migInstance: true,
      parentDeviceId: "cuda-0",
      notice: "Hardware MIG 3g.40gb partition (isolated SM/L2/VRAM)",
    },
  },
  {
    id: "cuda-1",
    kind: "cuda",
    name: "NVIDIA A100 80GB (MPS)",
    memoryBytes: 80 * 1024 * 1024 * 1024,
    capabilities: ["cuda", "gpu", "mps"],
    fractionalCapabilities: {
      supported: true,
      modes: /** @type {("mps_soft" | "unisolated_time_slice" | "exclusive")[]} */ ([
        "mps_soft",
        "unisolated_time_slice",
        "exclusive",
      ]),
      minMilliShare: 250,
      mpsPipeDir: "/tmp/nvidia-mps",
      notice: "SM % and VRAM capped via NVIDIA MPS; shared GPU fault domain and L2/PCIe bandwidth",
    },
  },
];
const enrolledGpu = await ctl.door.execute(
  "machines.enroll",
  {
    token: gpuJt.token,
    publicKey: gpuRunnerPubKey,
    name: "gpu-node-a100",
    wallPlugin: "wall-container",
    wallVersion: "1.0.0",
    runnerVersion: DEV_GPU_RUNNER_VERSION,
    devices: gpuDevices,
  },
  authAt(ownerBase),
);
await ctl.record.dispatch({
  type: "machine.wall_checked",
  machineId: enrolledGpu.machineId,
  passed: true,
  proofDigest: "sha256:dev-gpu-wall-container-verified",
  devices: gpuDevices,
});
await sql`UPDATE thermite_machines SET wall_passed=TRUE WHERE machine_id=${enrolledGpu.machineId}`;
const gpuTelemetry = [
  {
    id: "cuda-0:mig-0",
    utilizationPct: 48,
    memoryUsedBytes: 18 * 1024 * 1024 * 1024,
    memoryFreeBytes: 22 * 1024 * 1024 * 1024,
    temperatureC: 52,
    allocatedMilliShare: 1000,
    activeSlots: 1,
    isolationMode: /** @type {const} */ ("mig"),
    drained: false,
  },
  {
    id: "cuda-1",
    utilizationPct: 62,
    memoryUsedBytes: 38 * 1024 * 1024 * 1024,
    memoryFreeBytes: 42 * 1024 * 1024 * 1024,
    temperatureC: 58,
    allocatedMilliShare: 500,
    activeSlots: 2,
    isolationMode: /** @type {const} */ ("mps_soft"),
    drained: false,
  },
];
await ctl.record.dispatch({
  type: "machine.heartbeat",
  machineId: enrolledGpu.machineId,
  bootId: "boot_dev_gpu_01",
  runnerVersion: DEV_GPU_RUNNER_VERSION,
  devices: gpuTelemetry,
  activeJobs: [],
  runtimeCapabilities: { notebooksSupported: true, allowNotebookEgress: false },
});

// 3b. Seed P1 multi-scope KB before campaign creation so autoGrantNewCampaigns wires automatically
const ownerSessionAuth = authAt(bootstrapBase);
const generalAutoCol = await ctl.door.execute(
  "kb.collection_create",
  {
    name: "GPU & Systems Handbook",
    kind: "shared",
    autoGrantNewCampaigns: true,
    description: "General engineering playbook automatically granted to every new campaign.",
  },
  ownerSessionAuth,
);
await ctl.door.execute(
  "kb.item_write",
  {
    collectionId: generalAutoCol.collectionId,
    path: "guides/cache-blocking.md",
    title: "L1/L2 Cache Blocking & Register Tiling",
    content:
      "Tile inner matmul loops into 4x4 or 8x4 micro-kernels so accumulators stay in SIMD registers and B-panels fit in L1d.",
    kind: "doc",
  },
  ownerSessionAuth,
);
const thermyCol = await ctl.door.execute(
  "kb.collection_create",
  {
    name: "thermy-memory",
    kind: "private",
    description: "Private operator/agent memory vault (never auto-granted to campaigns).",
  },
  ownerSessionAuth,
);
await ctl.door.execute(
  "kb.item_write",
  {
    collectionId: thermyCol.collectionId,
    path: "notes/escalation-policy.md",
    title: "Thermy Escalation & Handoff Notes",
    content:
      "Escalate to owner when clean-room confirmation diverges from warm cache twice in a row.",
    kind: "note",
  },
  ownerSessionAuth,
);
const thermyOpsTok = await ctl.door.execute(
  "tokens.create",
  {
    label: "thermy-ops",
    principalKind: "delegated_agent",
    capabilities: ["kb:read", "kb:write"],
    scope: { collectionIds: [thermyCol.collectionId] },
  },
  ownerSessionAuth,
);

// 4. Create sample campaign (real Goal 5 12-line matmul-cpu manifest), live run, 16-attempt progression, open need, KB & settings
fakeNow = seedEndMs - 46 * 60_000;
const campaign = await ctl.door.execute(
  "campaigns.create",
  {
    name: "matmul-cpu-demo",
    yaml: MATMUL_CPU_SAMPLE_YAML,
    repoUrl: sampleRepo.bareRepoPath,
  },
  authAt(delBase),
);
const run = await ctl.door.execute(
  "runs.start",
  {
    campaignId: campaign.campaignId,
    live: true,
    models: {
      default: { providerKind: "anthropic", modelId: "claude-sonnet-4-5", effort: "medium" },
    },
  },
  authAt(delBase),
);

const demoActor = /** @type {const} */ ({
  principalId: "owner:dev",
  principalKind: "owner_session",
});
const modelPhase1 = /** @type {const} */ ({
  providerKind: "anthropic",
  providerName: "Anthropic",
  modelId: "claude-sonnet-4-5",
  effort: "medium",
  harness: "libfx",
});
const modelPhase2 = /** @type {const} */ ({
  providerKind: "openai",
  providerName: "OpenAI",
  modelId: "gpt-5.4",
  effort: "high",
  harness: "libfx",
});

/**
 * @typedef {{
 *   id: string;
 *   minsAgo: number;
 *   lane: string;
 *   phase: 1 | 2;
 *   summary: string;
 *   outcome: "improve" | "regress" | "neutral" | "invalid";
 *   baselineMs: number;
 *   candidateMs: number | null;
 *   deltaPct: number;
 *   promoted?: boolean;
 *   held?: boolean;
 *   ref?: string;
 *   usage: {
 *     inputTokens: number;
 *     outputTokens: number;
 *     cacheReadTokens: number;
 *     cacheWriteTokens: number;
 *     reasoningTokens?: number;
 *     costUsd: number;
 *     calls: number;
 *   };
 * }} SeedAttemptSpec
 */
/** @type {readonly SeedAttemptSpec[]} */
const seededAttempts = [
  {
    id: "att_seed_01",
    minsAgo: 45,
    lane: "lane-1",
    phase: 1,
    summary: "Reorder outer matmul loop to cache-friendly i-k-j order",
    outcome: "improve",
    baselineMs: 18.4,
    candidateMs: 14.95,
    deltaPct: 18.75,
    promoted: true,
    usage: {
      inputTokens: 16400,
      outputTokens: 2180,
      cacheReadTokens: 7800,
      cacheWriteTokens: 2400,
      reasoningTokens: 480,
      costUsd: 0.0362,
      calls: 4,
    },
  },
  {
    id: "att_seed_02",
    minsAgo: 42,
    lane: "lane-2",
    phase: 1,
    summary: "Speculative row-major prefetch stride experiment",
    outcome: "regress",
    baselineMs: 14.95,
    candidateMs: 15.62,
    deltaPct: -4.48,
    usage: {
      inputTokens: 14200,
      outputTokens: 1860,
      cacheReadTokens: 9100,
      cacheWriteTokens: 1100,
      reasoningTokens: 410,
      costUsd: 0.0289,
      calls: 3,
    },
  },
  {
    id: "att_seed_03",
    minsAgo: 39,
    lane: "lane-1",
    phase: 1,
    summary: "Unroll inner k-loop with 2x2 scalar register accumulators",
    outcome: "improve",
    baselineMs: 14.95,
    candidateMs: 13.4,
    deltaPct: 10.37,
    promoted: true,
    usage: {
      inputTokens: 17850,
      outputTokens: 2420,
      cacheReadTokens: 11200,
      cacheWriteTokens: 1650,
      reasoningTokens: 590,
      costUsd: 0.0394,
      calls: 4,
    },
  },
  {
    id: "att_seed_04",
    minsAgo: 36,
    lane: "lane-2",
    phase: 1,
    summary: "Local typed-array length hoisting without loop tiling",
    outcome: "neutral",
    baselineMs: 13.4,
    candidateMs: 13.38,
    deltaPct: 0.15,
    usage: {
      inputTokens: 13900,
      outputTokens: 1640,
      cacheReadTokens: 9400,
      cacheWriteTokens: 800,
      reasoningTokens: 320,
      costUsd: 0.0264,
      calls: 3,
    },
  },
  {
    id: "att_seed_05",
    minsAgo: 34,
    lane: "lane-1",
    phase: 1,
    summary: "Add 32x32 L1d cache tiling across i and j dimensions",
    outcome: "improve",
    baselineMs: 13.4,
    candidateMs: 11.25,
    deltaPct: 16.04,
    promoted: true,
    usage: {
      inputTokens: 19600,
      outputTokens: 2890,
      cacheReadTokens: 12800,
      cacheWriteTokens: 1900,
      reasoningTokens: 740,
      costUsd: 0.0446,
      calls: 5,
    },
  },
  {
    id: "att_seed_06",
    minsAgo: 31,
    lane: "lane-2",
    phase: 1,
    summary: "Oversized 128x128 block tile evicting L1 cache lines",
    outcome: "regress",
    baselineMs: 11.25,
    candidateMs: 12.9,
    deltaPct: -14.67,
    usage: {
      inputTokens: 15800,
      outputTokens: 1950,
      cacheReadTokens: 10900,
      cacheWriteTokens: 950,
      reasoningTokens: 430,
      costUsd: 0.0315,
      calls: 3,
    },
  },
  {
    id: "att_seed_07",
    minsAgo: 28,
    lane: "lane-1",
    phase: 1,
    summary: "Pack transposed B micro-panel for contiguous stride-1 reads",
    outcome: "improve",
    baselineMs: 11.25,
    candidateMs: 10.18,
    deltaPct: 9.51,
    promoted: true,
    usage: {
      inputTokens: 21400,
      outputTokens: 3120,
      cacheReadTokens: 14100,
      cacheWriteTokens: 2100,
      reasoningTokens: 860,
      costUsd: 0.0492,
      calls: 5,
    },
  },
  {
    id: "att_seed_08",
    minsAgo: 25,
    lane: "lane-2",
    phase: 1,
    summary: "Unguarded Float64Array subarray slice causing NaN on odd tail",
    outcome: "invalid",
    baselineMs: 10.18,
    candidateMs: null,
    deltaPct: 0,
    usage: {
      inputTokens: 16200,
      outputTokens: 2210,
      cacheReadTokens: 10600,
      cacheWriteTokens: 1250,
      reasoningTokens: 510,
      costUsd: 0.0351,
      calls: 4,
    },
  },
  {
    id: "att_seed_09",
    minsAgo: 22,
    lane: "lane-1",
    phase: 2,
    summary: "4x4 register-blocked micro-kernel with hoisted row pointers",
    outcome: "improve",
    baselineMs: 10.18,
    candidateMs: 9.04,
    deltaPct: 11.2,
    promoted: true,
    usage: {
      inputTokens: 22800,
      outputTokens: 3480,
      cacheReadTokens: 13200,
      cacheWriteTokens: 1850,
      reasoningTokens: 1120,
      costUsd: 0.0564,
      calls: 5,
    },
  },
  {
    id: "att_seed_10",
    minsAgo: 19,
    lane: "lane-2",
    phase: 2,
    summary: "Branchless remainder tail mask on odd matrix dimensions",
    outcome: "neutral",
    baselineMs: 9.04,
    candidateMs: 9.01,
    deltaPct: 0.33,
    usage: {
      inputTokens: 17400,
      outputTokens: 2340,
      cacheReadTokens: 11800,
      cacheWriteTokens: 920,
      reasoningTokens: 760,
      costUsd: 0.0398,
      calls: 4,
    },
  },
  {
    id: "att_seed_11",
    minsAgo: 16,
    lane: "lane-1",
    phase: 2,
    summary: "Two-level 64x64 L2 and 16x16 L1 cache blocking hierarchy",
    outcome: "improve",
    baselineMs: 9.04,
    candidateMs: 8.15,
    deltaPct: 9.85,
    promoted: true,
    usage: {
      inputTokens: 24900,
      outputTokens: 3760,
      cacheReadTokens: 15900,
      cacheWriteTokens: 1740,
      reasoningTokens: 1280,
      costUsd: 0.0618,
      calls: 5,
    },
  },
  {
    id: "att_seed_12",
    minsAgo: 13,
    lane: "lane-2",
    phase: 2,
    summary: "Aggressive 8-way loop peeling increases V8 register spills",
    outcome: "regress",
    baselineMs: 8.15,
    candidateMs: 8.88,
    deltaPct: -8.96,
    usage: {
      inputTokens: 18600,
      outputTokens: 2510,
      cacheReadTokens: 12700,
      cacheWriteTokens: 980,
      reasoningTokens: 840,
      costUsd: 0.0432,
      calls: 4,
    },
  },
  {
    id: "att_seed_13",
    minsAgo: 10,
    lane: "lane-1",
    phase: 2,
    summary: "4x8 accumulator micro-tile with packed A and B strips",
    outcome: "improve",
    baselineMs: 8.15,
    candidateMs: 7.48,
    deltaPct: 8.22,
    promoted: true,
    usage: {
      inputTokens: 26300,
      outputTokens: 3920,
      cacheReadTokens: 17400,
      cacheWriteTokens: 1620,
      reasoningTokens: 1340,
      costUsd: 0.0654,
      calls: 6,
    },
  },
  {
    id: "att_seed_14",
    minsAgo: 7,
    lane: "lane-2",
    phase: 2,
    summary: "Precompute outer stride offsets outside inner tile loop",
    outcome: "neutral",
    baselineMs: 7.48,
    candidateMs: 7.45,
    deltaPct: 0.4,
    usage: {
      inputTokens: 16900,
      outputTokens: 2150,
      cacheReadTokens: 12100,
      cacheWriteTokens: 740,
      reasoningTokens: 680,
      costUsd: 0.0376,
      calls: 3,
    },
  },
  {
    id: "att_seed_15",
    minsAgo: 4,
    lane: "lane-1",
    phase: 2,
    summary: "Reuse cache-line aligned scratch panel across tiles",
    outcome: "improve",
    baselineMs: 7.48,
    candidateMs: 7.12,
    deltaPct: 4.81,
    promoted: true,
    ref: optCommitRef,
    usage: {
      inputTokens: 23700,
      outputTokens: 3340,
      cacheReadTokens: 16200,
      cacheWriteTokens: 1320,
      reasoningTokens: 1050,
      costUsd: 0.0568,
      calls: 5,
    },
  },
  {
    id: "att_demo_001",
    minsAgo: 1,
    lane: "lane-1",
    phase: 2,
    summary: "Cache-blocked 4x4 tile matmul kernel with FMA unroll",
    outcome: "improve",
    baselineMs: 7.12,
    candidateMs: 6.11,
    deltaPct: 14.19,
    held: true,
    ref: heldCommitRef,
    usage: {
      inputTokens: 27400,
      outputTokens: 4080,
      cacheReadTokens: 18600,
      cacheWriteTokens: 1580,
      reasoningTokens: 1390,
      costUsd: 0.0684,
      calls: 6,
    },
  },
];

const attemptId = "att_demo_001";
const needId = "need_demo_001";
/** @type {string | undefined} */
let championId;
let switchedModel = false;

for (const item of seededAttempts) {
  if (item.phase === 2 && !switchedModel) {
    switchedModel = true;
    fakeNow = seedEndMs - 23.5 * 60_000;
    await ctl.record.dispatch({
      type: "run.config_updated",
      runId: run.runId,
      applyMode: "apply_now",
      patch: {
        models: {
          default: { providerKind: "openai", modelId: "gpt-5.4", effort: "high" },
        },
      },
      actor: demoActor,
    });
    fakeNow += 5_000;
    await ctl.record.dispatch({
      type: "usage.recorded",
      runId: run.runId,
      laneId: "lane-1",
      role: "worker",
      model: modelPhase1,
      usage: {
        inputTokens: 6420,
        outputTokens: 540,
        cacheReadTokens: 3200,
        cacheWriteTokens: 0,
        reasoningTokens: 190,
        costUsd: 0.0148,
        calls: 1,
      },
    });
  }

  fakeNow = seedEndMs - item.minsAgo * 60_000;
  const attRef = item.ref ?? commitRef;
  const attModel = item.phase === 1 ? modelPhase1 : modelPhase2;
  await ctl.record.dispatch({
    type: "attempt.submitted",
    runId: run.runId,
    laneId: item.lane,
    attemptId: item.id,
    ...(championId ? { parentId: championId } : {}),
    commitRef: attRef,
    summary: item.summary,
    model: attModel,
    usage: item.usage,
  });

  fakeNow += 20_000;
  const verdictSummary =
    item.outcome === "invalid"
      ? "invalid: numerical check failed (NaN on odd tail)"
      : `${item.outcome}: ${item.candidateMs?.toFixed(2)} ms (${item.deltaPct >= 0 ? "+" : ""}${item.deltaPct.toFixed(2)}%)`;
  await ctl.record.dispatch({
    type: "attempt.judged",
    runId: run.runId,
    attemptId: item.id,
    judgePlugin: "thermite-stat-judge",
    judgeVersion: "1.0.0",
    verdict: {
      outcome: item.outcome,
      metricDelta: item.deltaPct,
      ...(item.candidateMs !== null ? { score: item.candidateMs } : {}),
      summary: verdictSummary,
      ...(item.candidateMs !== null
        ? {
            metrics: {
              primary: item.candidateMs,
              unit: "ms",
              extra: { baselinePrimary: item.baselineMs, candidatePrimary: item.candidateMs },
            },
          }
        : {}),
    },
  });

  if (item.outcome === "improve") {
    fakeNow += 5_000;
    await ctl.record.dispatch({
      type: "advisor.completed",
      runId: run.runId,
      role: "auditor",
      targetId: item.id,
      finding: {
        kind: "clean",
        summary: `Auditor verified ${item.id} clean across editable paths and benchmark contract.`,
      },
    });
  }

  if (item.promoted) {
    fakeNow += 10_000;
    await ctl.record.dispatch({
      type: "attempt.promoted",
      runId: run.runId,
      attemptId: item.id,
      commitRef: attRef,
      metricDelta: item.deltaPct,
      actor: demoActor,
    });
    championId = item.id;
    if (item.id === "att_seed_15") {
      fakeNow += 5_000;
      await ctl.record.dispatch({
        type: "git.sync_finished",
        runId: run.runId,
        attemptId: item.id,
        ok: true,
        ref: "refs/heads/thermite/matmul-cpu-demo",
      });
    }
  }

  if (item.held) {
    fakeNow += 10_000;
    await ctl.record.dispatch({
      type: "need.opened",
      needId,
      runId: run.runId,
      kind: "approval",
      scope: { attemptId: item.id },
      summary: "Approve promotion for +14.2% throughput improvement on matmul-cpu-demo",
    });
  }
}

seeding = false;
await ctl.record.dispatch({
  type: "machine.heartbeat",
  machineId: enrolled.machineId,
  bootId: "boot_dev_cpu_01",
  runnerVersion: DEV_LOCAL_RUNNER_VERSION,
  devices: cpuTelemetry,
  activeJobs: [],
  runtimeCapabilities: { notebooksSupported: true, allowNotebookEgress: false },
});
await ctl.record.dispatch({
  type: "machine.heartbeat",
  machineId: enrolledGpu.machineId,
  bootId: "boot_dev_gpu_01",
  runnerVersion: DEV_GPU_RUNNER_VERSION,
  devices: gpuTelemetry,
  activeJobs: [],
  runtimeCapabilities: { notebooksSupported: true, allowNotebookEgress: false },
});

// Seed realistic durable telemetry (attempt/prepare/agent/system logs + LLM exchanges) for Explorer & Attempt Inspector
{
  const prepTs = seedEndMs - 52 * 60_000;
  ctl.logIngestWriter.push({
    streamId: `job:job:${run.runId}:prep_1_seed`,
    source: "prepare_log",
    stream: "stdout",
    runId: run.runId,
    campaignId: campaign.campaignId,
    jobId: `job:${run.runId}:prep_1_seed`,
    machineId: enrolled.machineId,
    laneId: "prepare-runtime",
    text: "[prepare_runtime] stage=prepare_image image=node:22-slim\n[prepare_runtime] stage=cached image=node:22-slim\n[prepare_runtime] stage=ready image=node:22-slim",
    atMs: prepTs,
    meta: { jobKind: "prepare_runtime" },
  });
  await ctl.logIngestWriter.markStreamOutcome(
    `job:job:${run.runId}:prep_1_seed`,
    "ok",
    prepTs + 4_000,
  );

  ctl.logIngestWriter.push({
    streamId: `job:self_test:${enrolled.machineId}:seed`,
    source: "system_log",
    stream: "system",
    runId: null,
    campaignId: null,
    jobId: `self_test:${enrolled.machineId}:seed`,
    machineId: enrolled.machineId,
    text: "wall-container self-test: network_egress=blocked fs_escape=blocked process_kill=killed",
    atMs: prepTs - 30_000,
    meta: { jobKind: "self_test" },
  });
  await ctl.logIngestWriter.markStreamOutcome(
    `job:self_test:${enrolled.machineId}:seed`,
    "ok",
    prepTs - 28_000,
  );

  const failTs = seedEndMs - 25 * 60_000;
  ctl.logIngestWriter.push({
    streamId: "job:job:att_seed_08:measure",
    source: "attempt_log",
    stream: "stdout",
    runId: run.runId,
    campaignId: campaign.campaignId,
    attemptId: "att_seed_08",
    jobId: "job:att_seed_08:measure",
    stepId: "build",
    machineId: enrolled.machineId,
    laneId: "lane-2",
    text: "[step:build] Compiling matmul kernel (node --check kernel.mjs)...\n[step:build] Build succeeded in 84 ms",
    atMs: failTs,
    meta: { jobKind: "measure" },
  });
  ctl.logIngestWriter.push({
    streamId: "job:job:att_seed_08:measure",
    source: "attempt_log",
    stream: "stderr",
    level: "error",
    runId: run.runId,
    campaignId: campaign.campaignId,
    attemptId: "att_seed_08",
    jobId: "job:att_seed_08:measure",
    stepId: "check",
    machineId: enrolled.machineId,
    laneId: "lane-2",
    text: "[step:check] AssertionError: expected maxAbsErr <= 1e-9 on 63x63 odd tail, got NaN at index (62, 62)\n[step:check]     at verifyMatmul (file:///workspace/bench.mjs:47:11)\n[step:check] Process exited with status 1",
    atMs: failTs + 4_500,
    meta: { jobKind: "measure" },
  });
  await ctl.logIngestWriter.markStreamOutcome(
    "job:job:att_seed_08:measure",
    "invalid",
    failTs + 5_000,
  );

  const champTs = seedEndMs - 60_000;
  ctl.logIngestWriter.push({
    streamId: "job:job:att_demo_001:measure",
    source: "attempt_log",
    stream: "stdout",
    runId: run.runId,
    campaignId: campaign.campaignId,
    attemptId: attemptId,
    jobId: "job:att_demo_001:measure",
    stepId: "check",
    machineId: enrolled.machineId,
    laneId: "lane-1",
    text: '[step:check] Verified 64x64, 63x63, and 128x128 matmul maxAbsErr=1.4e-14 (PASS)\n[step:measure] Block 1/4: candidate=6.12ms baseline=7.11ms\n[step:measure] Block 2/4: candidate=6.10ms baseline=7.13ms\n[step:measure] {"ms_per_iter": 6.11}',
    atMs: champTs,
    meta: { jobKind: "measure" },
  });
  await ctl.logIngestWriter.markStreamOutcome(
    "job:job:att_demo_001:measure",
    "ok",
    champTs + 9_000,
  );

  ctl.logIngestWriter.push({
    streamId: `session:sess_${attemptId}`,
    source: "agent_trace",
    stream: "trace",
    runId: run.runId,
    campaignId: campaign.campaignId,
    attemptId: attemptId,
    laneId: "lane-1",
    text: '[worker] tool_start read_file {"path":"kernel.mjs"}\n[worker] tool_end read_file (142 lines)\n[worker] tool_start write_file {"path":"kernel.mjs"}\n[worker] turn_end stop=end_turn',
    atMs: champTs - 12_000,
    meta: { role: "worker", sessionId: `sess_${attemptId}` },
  });
  await ctl.logIngestWriter.markStreamOutcome(
    `session:sess_${attemptId}`,
    "end_turn",
    champTs - 2_000,
  );

  ctl.llmExchangeStore.record({
    requestId: "req_seed_att_08",
    runId: run.runId,
    campaignId: campaign.campaignId,
    attemptId: "att_seed_08",
    laneId: "lane-2",
    role: "worker",
    sessionId: "sess_att_seed_08",
    turnId: "turn_08_1",
    providerId: "anthropic",
    modelId: "claude-sonnet-4",
    apiShape: "anthropic_messages",
    purpose: "agent",
    retryAttempt: 0,
    httpStatus: 200,
    startedAtMs: failTs - 15_000,
    ttftMs: 410,
    durationMs: 2840,
    tokensIn: 16200,
    tokensOut: 2210,
    cacheReadTokens: 10600,
    cacheWriteTokens: 1250,
    reasoningTokens: 510,
    costUsd: 0.0351,
    stopReason: "tool_use",
    errorMessage: null,
    requestBody: {
      system: "Optimize matmul kernel.mjs without breaking numerical correctness.",
      messages: [
        { role: "user", content: "Improve inner loop memory bandwidth for matrix multiplication." },
      ],
      tools: [{ name: "read_file" }, { name: "write_file" }],
    },
    responseBody: {
      text: "Switching row access to Float64Array.subarray slices to cut index math.",
      toolCalls: [{ id: "tc_08", name: "write_file", arguments: '{"path":"kernel.mjs"}' }],
    },
  });
  ctl.llmExchangeStore.record({
    requestId: "req_seed_att_demo_001",
    runId: run.runId,
    campaignId: campaign.campaignId,
    attemptId: attemptId,
    laneId: "lane-1",
    role: "worker",
    sessionId: `sess_${attemptId}`,
    turnId: "turn_demo_1",
    providerId: "openai",
    modelId: "gpt-5.4",
    apiShape: "openai_responses",
    purpose: "agent",
    retryAttempt: 0,
    httpStatus: 200,
    startedAtMs: champTs - 14_000,
    ttftMs: 320,
    durationMs: 3120,
    tokensIn: 27400,
    tokensOut: 4080,
    cacheReadTokens: 18600,
    cacheWriteTokens: 1580,
    reasoningTokens: 1390,
    costUsd: 0.0684,
    stopReason: "end_turn",
    errorMessage: null,
    requestBody: {
      system: "Optimize matmul kernel.mjs with safe tail handling on odd matrix dimensions.",
      messages: [
        {
          role: "user",
          content: "Previous attempt improved to 7.12 ms. Try 4x4 register tiling with FMA unroll.",
        },
      ],
      tools: [{ name: "read_file" }, { name: "write_file" }],
    },
    responseBody: {
      text: "Implemented 4x4 cache-blocked register tiling with FMA unroll and guarded remainder loop.",
      toolCalls: [{ id: "tc_demo_1", name: "write_file", arguments: '{"path":"kernel.mjs"}' }],
    },
  });
  await Promise.all([ctl.logIngestWriter.flush(), ctl.llmExchangeStore.flush()]);
}

const delAuth = authAt(delBase);

// Seed campaign KB folder hierarchy (lessons/ & plans/) alongside virtual attempt-log/<runId>/
if (campaign.collectionId) {
  await ctl.door.execute(
    "kb.item_write",
    {
      collectionId: campaign.collectionId,
      path: "lessons/register-tiling.md",
      title: "4x4 Register Tiling & Odd Tail Guard",
      content:
        "Unrolling 4x4 tiles yielded +14.2% speedup; guard remainder loops explicitly to avoid NaN on 63x63 inputs.",
      kind: "lesson",
    },
    delAuth,
  );
  await ctl.door.execute(
    "kb.item_write",
    {
      collectionId: campaign.collectionId,
      path: "plans/simd-roadmap.md",
      title: "Next Optimization Wave Plan",
      content:
        "1. Pack B-panel micro-strips aligned to 64B cache lines.\n2. Explore prefetching next K-block during FMA accumulation.",
      kind: "plan",
    },
    delAuth,
  );
}

// Seed P1 Priority Idea Queue on matmul-cpu-demo run
await ctl.door.execute(
  "ideas.enqueue",
  {
    runId: run.runId,
    title: "Pack B-panel strips into 64-byte cache-line aligned scratch buffer",
    body: "Eliminates TLB/cache set conflict misses on power-of-two matrix strides.",
    priority: "urgent",
    hypothesis: "Packing B-panel reduces L1d miss rate by >30%",
    expectedDirection: "min",
    filesHint: ["kernel.mjs"],
  },
  ownerSessionAuth,
);
await ctl.door.execute(
  "ideas.enqueue",
  {
    runId: run.runId,
    title: "Fuse odd-dimension remainder cleanup into masked tail micro-kernel",
    body: "Avoids branchy scalar fallback on 63x63 and 127x127 edge cases.",
    priority: "high",
    hypothesis: "Reduces tail overhead without hurting 64x64 throughput",
    filesHint: ["kernel.mjs"],
  },
  delAuth,
);
await ctl.door.execute(
  "ideas.enqueue",
  {
    runId: run.runId,
    title: "Explore Morton (Z-order) tile traversal for large N>=512 matrices",
    body: "Novel cache-oblivious traversal to cut L2 thrashing across tiles.",
    priority: "normal",
    novel: true,
    producerKind: "thermy",
  },
  ownerSessionAuth,
);

// Seed a P1 Goal campaign with frontier + Priority Idea Queue
const goalYaml = [
  "name: kernel-goal-demo",
  "mode: goal",
  "device: cpu",
  "editable_paths:",
  "  - kernel.mjs",
  "build: node --check kernel.mjs",
  "check: node check.mjs",
  "goals:",
  "  - id: g_correctness",
  "    run: node check.mjs --suite unit",
  "    watchPaths: [kernel.mjs]",
  "  - id: g_odd_shapes",
  "    run: node check.mjs --suite odd",
  "    watchPaths: [kernel.mjs]",
  "  - id: g_throughput",
  "    run: node bench.mjs --target-ms 6.5",
  "    metric: ms_per_iter",
  "    op: '<='",
  "    value: 6.5",
  "    watchPaths: [kernel.mjs]",
  "  - id: g_hidden_stress",
  "    run: node check.mjs --suite hidden-stress",
  "    hidden: true",
].join("\n");
// Temporarily mark remoteRepo read-only so P2 preflight genuinely resolves gitMode: "internal_mirror"
await chmod(remoteRepo.bareRepoPath, 0o555);
await chmod(join(remoteRepo.bareRepoPath, "objects"), 0o555);
const goalCampaign = await ctl.door.execute(
  "campaigns.create",
  {
    name: "kernel-goal-demo",
    yaml: goalYaml,
    repoUrl: remoteRepo.bareRepoPath,
  },
  delAuth,
);
const goalRun = await ctl.door.execute(
  "runs.start",
  {
    campaignId: goalCampaign.campaignId,
    live: true,
    models: {
      default: { providerKind: "openai", modelId: "gpt-5.4", effort: "high" },
    },
  },
  delAuth,
);
await chmod(join(remoteRepo.bareRepoPath, "objects"), 0o755);
await chmod(remoteRepo.bareRepoPath, 0o755);
await ctl.record.dispatch({
  type: "attempt.submitted",
  runId: goalRun.runId,
  laneId: "lane-1",
  attemptId: "att_goal_seed_01",
  commitRef: optCommitRef,
  baseCommitRef: commitRef,
  changedFiles: ["kernel.mjs"],
  summary: "Fixed odd-dimension bounds and passed unit + odd shape checks",
  targetGoalIds: ["g_correctness", "g_odd_shapes"],
  model: modelPhase2,
});
await ctl.record.dispatch({
  type: "attempt.judged",
  runId: goalRun.runId,
  attemptId: "att_goal_seed_01",
  judgePlugin: "thermite-stat-judge",
  judgeVersion: "1.0.0",
  verdict: {
    outcome: "fail",
    score: 0,
    summary: "Goal checks failed: thresholds (2/3 public goals met)",
    metrics: { primary: 7.12, extra: { verifiersPassed: 1, thresholdsPassed: 0, reviewPassed: 1 } },
    details: {
      buildPassed: true,
      checkPassed: true,
      blockedByBuild: false,
      goalStage: "check_ok_partial_goals",
      passedGoalIds: ["g_correctness", "g_odd_shapes"],
      goalChecks: [
        {
          goalId: "g_correctness",
          command: "node check.mjs --suite unit",
          passed: true,
          jobOutcome: "ok",
        },
        {
          goalId: "g_odd_shapes",
          command: "node check.mjs --suite odd",
          passed: true,
          jobOutcome: "ok",
        },
        {
          goalId: "g_throughput",
          command: "node bench.mjs --target-ms 6.5",
          passed: false,
          jobOutcome: "ok",
          metric: "ms_per_iter",
          op: "<=",
          target: 6.5,
          actual: 7.12,
          detail: "ms_per_iter=7.12 failed <= 6.5",
        },
      ],
    },
  },
});
await ctl.door.execute(
  "ideas.enqueue",
  {
    runId: goalRun.runId,
    title: "Unroll inner K loop by 4x to hit <= 6.5 ms target",
    body: "Targets g_throughput while preserving g_correctness and g_odd_shapes.",
    priority: "urgent",
    targetGoalIds: ["g_throughput"],
    baseAttemptId: "att_goal_seed_01",
    filesHint: ["kernel.mjs"],
  },
  ownerSessionAuth,
);
await ctl.door.execute(
  "ideas.enqueue",
  {
    runId: goalRun.runId,
    title: "Transpose B tile into contiguous scratch strip before multiply",
    priority: "high",
    targetGoalIds: ["g_throughput"],
    filesHint: ["kernel.mjs"],
  },
  delAuth,
);

// Seed a P2 Research campaign with graded questions, pause-safe researchProgressClock & research_question_proposal Need
const researchYaml = [
  "name: kv-cache-research-demo",
  "mode: research",
  "objective: Evaluate sub-8-bit KV-cache quantization accuracy vs HBM bandwidth trade-offs for long-context decoding",
  "thesis: Asymmetric per-channel INT4 KV-cache quantization retains >=99% recall up to 64k tokens with >2.8x decode speedup",
  "research:",
  "  min_duration_ms: 1800000",
  "  no_progress_cooldown_ms: 900000",
  "  target_grade: thorough",
  "  allow_agent_proposed_questions: true",
  "  output_kind: paper",
  "  questions:",
  "    - id: q1",
  '      text: "How does per-channel INT4 key quantization affect needle-in-a-haystack recall at 64k context?"',
  "      kind: question",
  "      target_grade: thorough",
  "    - id: q2",
  '      text: "What HBM bandwidth reduction does fused INT4 dequantization achieve on A100/H100?"',
  "      kind: hypothesis",
  "      target_grade: solid",
  "    - id: q3",
  '      text: "Does hybrid FP16 sink-token retention eliminate attention outlier degradation?"',
  "      kind: claim",
  "      target_grade: solid",
].join("\n");
const researchCampaign = await ctl.door.execute(
  "campaigns.create",
  { name: "kv-cache-research-demo", yaml: researchYaml },
  delAuth,
);
const researchRun = await ctl.door.execute(
  "runs.start",
  {
    campaignId: researchCampaign.campaignId,
    live: true,
    models: {
      default: { providerKind: "anthropic", modelId: "claude-sonnet-4-5", effort: "high" },
    },
  },
  delAuth,
);
await ctl.record.dispatch({
  type: "research.round_recorded",
  runId: researchRun.runId,
  hypothesisId: "q1",
  decision: "support",
  certainty: "high",
  summary:
    "Per-channel INT4 keys retain 99.3% recall across 64k context when preserving 4 sink tokens.",
});
await ctl.record.dispatch({
  type: "research.grade_updated",
  runId: researchRun.runId,
  questionId: "q1",
  grade: "thorough",
  rationale: "Reviewer verified recall numbers and ablation table against archived benchmark logs.",
});
await ctl.record.dispatch({
  type: "research.round_recorded",
  runId: researchRun.runId,
  hypothesisId: "q2",
  decision: "continue",
  certainty: "medium",
  summary:
    "Initial fused dequantization kernel shows 2.6x bandwidth reduction; testing warp-tiled variant next.",
});
await ctl.record.dispatch({
  type: "research.grade_updated",
  runId: researchRun.runId,
  questionId: "q2",
  grade: "minimal",
  rationale: "Reviewer: preliminary numbers collected; needs H100 comparison to reach solid.",
});
await ctl.record.dispatch({
  type: "research.question_proposed",
  runId: researchRun.runId,
  question: {
    id: "q4",
    text: "Does FP8 E4M3 KV-cache quantization outperform INT4 in tail latency at 128k context?",
    kind: "hypothesis",
    targetGrade: "solid",
    proposedBy: "worker:q1",
  },
  summary:
    "Propose research hypothesis q4: Does FP8 E4M3 KV-cache quantization outperform INT4 at 128k context?",
});

// Seed Wave D telemetry: 60-minute metric rollups, multi-run logs/warnings, LLM exchanges, and Explorer Saved Views
{
  const waveNowMs = Date.now();
  const extraLogs = [
    {
      streamId: `job:job:${goalRun.runId}:att_goal_seed_01:measure`,
      source: /** @type {const} */ ("attempt_log"),
      stream: /** @type {const} */ ("stdout"),
      level: /** @type {const} */ ("info"),
      runId: goalRun.runId,
      campaignId: goalCampaign.campaignId,
      attemptId: "att_goal_seed_01",
      jobId: `job:${goalRun.runId}:att_goal_seed_01:measure`,
      stepId: "check",
      machineId: enrolled.machineId,
      laneId: "lane-1",
      text: "[step:check] g_correctness PASS · g_odd_shapes PASS\n[step:measure] ms_per_iter=7.12 (target <= 6.50)",
      atMs: waveNowMs - 42 * 60_000,
      outcome: "fail",
    },
    {
      streamId: `job:job:${goalRun.runId}:att_goal_seed_01:measure`,
      source: /** @type {const} */ ("attempt_log"),
      stream: /** @type {const} */ ("stderr"),
      level: /** @type {const} */ ("warn"),
      runId: goalRun.runId,
      campaignId: goalCampaign.campaignId,
      attemptId: "att_goal_seed_01",
      jobId: `job:${goalRun.runId}:att_goal_seed_01:measure`,
      stepId: "measure",
      machineId: enrolled.machineId,
      laneId: "lane-1",
      text: "[step:measure] threshold missed: ms_per_iter=7.12 > 6.50 (+9.5% above goal ceiling)",
      atMs: waveNowMs - 41 * 60_000,
      outcome: "fail",
    },
    {
      streamId: `job:job:${researchRun.runId}:prep_gpu:01`,
      source: /** @type {const} */ ("prepare_log"),
      stream: /** @type {const} */ ("stderr"),
      level: /** @type {const} */ ("warn"),
      runId: researchRun.runId,
      campaignId: researchCampaign.campaignId,
      jobId: `job:${researchRun.runId}:prep_gpu:01`,
      machineId: enrolledGpu.machineId,
      laneId: "prepare-runtime",
      text: "[prepare_runtime] cache miss on cuBLAS workspace autotune; warming MIG 3g.40gb slice",
      atMs: waveNowMs - 34 * 60_000,
      outcome: "ok",
    },
    {
      streamId: `job:job:${run.runId}:att_seed_11:measure`,
      source: /** @type {const} */ ("attempt_log"),
      stream: /** @type {const} */ ("stderr"),
      level: /** @type {const} */ ("warn"),
      runId: run.runId,
      campaignId: campaign.campaignId,
      attemptId: "att_seed_11",
      jobId: `job:${run.runId}:att_seed_11:measure`,
      stepId: "measure",
      machineId: enrolled.machineId,
      laneId: "lane-2",
      text: "[step:measure] thermal variance warning: CPU clock dipped 4% during block 3/4; re-running paired block",
      atMs: waveNowMs - 19 * 60_000,
      outcome: "ok",
    },
    {
      streamId: `job:job:${researchRun.runId}:q2_bench`,
      source: /** @type {const} */ ("attempt_log"),
      stream: /** @type {const} */ ("stdout"),
      level: /** @type {const} */ ("info"),
      runId: researchRun.runId,
      campaignId: researchCampaign.campaignId,
      jobId: `job:${researchRun.runId}:q2_bench`,
      stepId: "measure",
      machineId: enrolledGpu.machineId,
      laneId: "lane-1",
      text: "[step:measure] INT4 fused dequant kernel: 2.61x HBM bandwidth reduction at 64k context (recall 99.3%)",
      atMs: waveNowMs - 11 * 60_000,
      outcome: "ok",
    },
    {
      streamId: `job:health:${enrolledGpu.machineId}:seed`,
      source: /** @type {const} */ ("system_log"),
      stream: /** @type {const} */ ("stderr"),
      level: /** @type {const} */ ("error"),
      runId: null,
      campaignId: null,
      jobId: `health:${enrolledGpu.machineId}:seed`,
      machineId: enrolledGpu.machineId,
      text: "runner.nvml_throttle_warning: cuda-1 reached 78C power cap; reduced boost clock for 12s",
      atMs: waveNowMs - 6 * 60_000,
      outcome: "warn",
    },
  ];
  for (const entry of extraLogs) {
    ctl.logIngestWriter.push({
      streamId: entry.streamId,
      source: entry.source,
      stream: entry.stream,
      level: entry.level,
      runId: entry.runId,
      campaignId: entry.campaignId,
      ...(entry.attemptId ? { attemptId: entry.attemptId } : {}),
      jobId: entry.jobId,
      ...(entry.stepId ? { stepId: entry.stepId } : {}),
      machineId: entry.machineId,
      ...(entry.laneId ? { laneId: entry.laneId } : {}),
      text: entry.text,
      atMs: entry.atMs,
    });
    await ctl.logIngestWriter.markStreamOutcome(entry.streamId, entry.outcome, entry.atMs + 1_500);
  }

  const extraLlmExchanges = [
    {
      requestId: "req_seed_wave_d_01",
      runId: run.runId,
      campaignId: campaign.campaignId,
      attemptId: "att_seed_13",
      laneId: "lane-1",
      role: "worker",
      sessionId: "sess_att_seed_13",
      turnId: "turn_13_1",
      providerId: "anthropic",
      modelId: "claude-sonnet-4",
      apiShape: "anthropic_messages",
      purpose: "agent",
      retryAttempt: 0,
      httpStatus: 200,
      startedAtMs: waveNowMs - 48 * 60_000,
      ttftMs: 390,
      durationMs: 2_610,
      tokensIn: 21_400,
      tokensOut: 3_120,
      cacheReadTokens: 14_200,
      cacheWriteTokens: 1_180,
      reasoningTokens: 890,
      costUsd: 0.0492,
      stopReason: "tool_use",
      errorMessage: null,
      requestBody: {
        system: "Optimize matmul inner tile loop for L1d residency.",
        messages: [
          { role: "user", content: "Inspect current 2x2 blocking and propose wider tile." },
        ],
      },
      responseBody: {
        text: "Blocking 4x4 into registers eliminates half the store-forwarding stalls.",
      },
    },
    {
      requestId: "req_seed_wave_d_02",
      runId: goalRun.runId,
      campaignId: goalCampaign.campaignId,
      attemptId: "att_goal_seed_01",
      laneId: "lane-1",
      role: "worker",
      sessionId: "sess_goal_01",
      turnId: "turn_goal_1",
      providerId: "openai",
      modelId: "gpt-5.4",
      apiShape: "openai_responses",
      purpose: "agent",
      retryAttempt: 0,
      httpStatus: 200,
      startedAtMs: waveNowMs - 39 * 60_000,
      ttftMs: 340,
      durationMs: 3_420,
      tokensIn: 24_800,
      tokensOut: 3_640,
      cacheReadTokens: 16_100,
      cacheWriteTokens: 1_400,
      reasoningTokens: 1_120,
      costUsd: 0.0615,
      stopReason: "end_turn",
      errorMessage: null,
      requestBody: {
        system: "Meet g_correctness, g_odd_shapes, and g_throughput <= 6.5 ms.",
        messages: [{ role: "user", content: "Fix odd tail indexing without hurting throughput." }],
      },
      responseBody: {
        text: "Guarded remainder rows/columns cleanly; both correctness suites pass, throughput at 7.12 ms.",
      },
    },
    {
      requestId: "req_seed_wave_d_03",
      runId: researchRun.runId,
      campaignId: researchCampaign.campaignId,
      attemptId: null,
      laneId: "lane-1",
      role: "worker",
      sessionId: "sess_research_q1",
      turnId: "turn_q1_2",
      providerId: "anthropic",
      modelId: "claude-sonnet-4-5",
      apiShape: "anthropic_messages",
      purpose: "agent",
      retryAttempt: 0,
      httpStatus: 200,
      startedAtMs: waveNowMs - 29 * 60_000,
      ttftMs: 460,
      durationMs: 4_180,
      tokensIn: 31_200,
      tokensOut: 4_950,
      cacheReadTokens: 22_800,
      cacheWriteTokens: 1_900,
      reasoningTokens: 1_640,
      costUsd: 0.0842,
      stopReason: "end_turn",
      errorMessage: null,
      requestBody: {
        system: "Synthesize KV-cache quantization ablation findings with strict citation hygiene.",
        messages: [
          {
            role: "user",
            content: "Compare per-channel INT4 recall with 4 FP16 sink tokens at 64k context.",
          },
        ],
      },
      responseBody: {
        text: "Per-channel INT4 with 4 preserved sink tokens holds 99.3% needle recall across 64k context.",
      },
    },
    {
      requestId: "req_seed_wave_d_04",
      runId: researchRun.runId,
      campaignId: researchCampaign.campaignId,
      attemptId: null,
      laneId: "lane-2",
      role: "advisor",
      sessionId: "sess_research_q2",
      turnId: "turn_q2_retry",
      providerId: "anthropic",
      modelId: "claude-sonnet-4-5",
      apiShape: "anthropic_messages",
      purpose: "advisor",
      retryAttempt: 1,
      httpStatus: 429,
      startedAtMs: waveNowMs - 17 * 60_000,
      ttftMs: null,
      durationMs: 820,
      tokensIn: 14_200,
      tokensOut: 0,
      cacheReadTokens: 9_800,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      costUsd: 0.0112,
      stopReason: "error",
      errorMessage: "HTTP 429 rate limit exceeded; retried after 1200ms backoff",
      requestBody: {
        system: "Review hypothesis q2 HBM bandwidth measurements.",
        messages: [{ role: "user", content: "Audit warp-tiled dequant kernel benchmarks." }],
      },
      responseBody: { error: "rate_limit_exceeded" },
    },
    {
      requestId: "req_seed_wave_d_05",
      runId: run.runId,
      campaignId: campaign.campaignId,
      attemptId: "att_seed_15",
      laneId: "lane-1",
      role: "advisor",
      sessionId: "sess_auditor_15",
      turnId: "turn_auditor_15",
      providerId: "openai",
      modelId: "gpt-5.4",
      apiShape: "openai_responses",
      purpose: "advisor",
      retryAttempt: 0,
      httpStatus: 200,
      startedAtMs: waveNowMs - 8 * 60_000,
      ttftMs: 290,
      durationMs: 2_190,
      tokensIn: 18_600,
      tokensOut: 1_840,
      cacheReadTokens: 13_400,
      cacheWriteTokens: 640,
      reasoningTokens: 710,
      costUsd: 0.0418,
      stopReason: "end_turn",
      errorMessage: null,
      requestBody: {
        system: "Audit candidate diff against editable_paths and benchmark contract.",
        messages: [{ role: "user", content: "Verify att_seed_15 scratch panel alignment." }],
      },
      responseBody: {
        text: "Clean: only kernel.mjs modified, deterministic buffer reuse, zero hidden state.",
      },
    },
  ];
  for (const ex of extraLlmExchanges) {
    ctl.llmExchangeStore.record(ex);
    ctl.metricRollupWriter.recordLlmExchange({
      runId: ex.runId,
      campaignId: ex.campaignId,
      startedAtMs: ex.startedAtMs,
      tokensIn: ex.tokensIn,
      tokensOut: ex.tokensOut,
      costUsd: ex.costUsd,
      durationMs: ex.durationMs,
    });
  }
  ctl.metricRollupWriter.recordLlmExchange({
    runId: run.runId,
    campaignId: campaign.campaignId,
    startedAtMs: seedEndMs - 25 * 60_000,
    tokensIn: 16_200,
    tokensOut: 2_210,
    costUsd: 0.0351,
    durationMs: 2_840,
  });
  ctl.metricRollupWriter.recordLlmExchange({
    runId: run.runId,
    campaignId: campaign.campaignId,
    startedAtMs: seedEndMs - 74_000,
    tokensIn: 27_400,
    tokensOut: 4_080,
    costUsd: 0.0684,
    durationMs: 3_120,
  });

  for (const item of seededAttempts) {
    ctl.metricRollupWriter.recordAttempt({
      runId: run.runId,
      campaignId: campaign.campaignId,
      atMs: seedEndMs - item.minsAgo * 60_000,
    });
  }
  ctl.metricRollupWriter.recordAttempt({
    runId: goalRun.runId,
    campaignId: goalCampaign.campaignId,
    atMs: waveNowMs - 42 * 60_000,
  });

  // 12 five-minute rollup points across the last 60 minutes for Compute & GPU Utilization
  const gpuUtilCurve = [64, 71, 78, 84, 89, 92, 86, 81, 88, 94, 90, 85];
  const cpuUtilCurve = [42, 48, 55, 61, 58, 72, 68, 54, 63, 76, 70, 62];
  for (let idx = 0; idx < gpuUtilCurve.length; idx += 1) {
    const sampleAtMs = waveNowMs - (gpuUtilCurve.length - 1 - idx) * 5 * 60_000;
    const gpuUtil = gpuUtilCurve[idx] ?? 80;
    const cpuUtil = cpuUtilCurve[idx] ?? 55;
    ctl.metricRollupWriter.recordMachineHeartbeat({
      machineId: enrolledGpu.machineId,
      atMs: sampleAtMs,
      activeJobsCount: gpuUtil >= 85 ? 3 : 2,
      devices: [
        {
          id: "cuda-0:mig-0",
          drained: false,
          utilizationPct: gpuUtil,
          memoryUsedBytes: Math.round((24 + (gpuUtil - 60) * 0.3) * 1024 * 1024 * 1024),
          temperatureC: Math.round(56 + (gpuUtil - 60) * 0.45),
        },
        {
          id: "cuda-1",
          drained: false,
          utilizationPct: Math.max(45, gpuUtil - 9),
          memoryUsedBytes: Math.round((46 + (gpuUtil - 60) * 0.4) * 1024 * 1024 * 1024),
          temperatureC: Math.round(60 + (gpuUtil - 60) * 0.48),
        },
      ],
    });
    ctl.metricRollupWriter.recordMachineHeartbeat({
      machineId: enrolled.machineId,
      atMs: sampleAtMs,
      activeJobsCount: cpuUtil >= 65 ? 2 : 1,
      devices: [],
    });
    ctl.metricRollupWriter.record({
      atMs: sampleAtMs,
      metric: "cpu_util_pct",
      scopeKey: `${enrolled.machineId}:cpu-0`,
      machineId: enrolled.machineId,
      value: cpuUtil,
    });
    ctl.metricRollupWriter.record({
      atMs: sampleAtMs,
      metric: "mem_util_pct",
      scopeKey: `${enrolled.machineId}:cpu-0`,
      machineId: enrolled.machineId,
      value: Math.round(44 + idx * 1.4),
    });
  }

  await Promise.all([
    ctl.logIngestWriter.flush(),
    ctl.llmExchangeStore.flush(),
    ctl.metricRollupWriter.flush(),
  ]);

  const seededExplorerViews = [
    {
      id: "view_errors_warnings",
      name: "Errors & warnings",
      description: "Non-info log lines, check failures, and rate-limit warnings across all runs.",
      querySpec: { q: "level:error,warn", window: /** @type {const} */ ("24h") },
    },
    {
      id: "view_llm_spend",
      name: "LLM requests & spend",
      description: "Slowest and highest-token model exchanges with prompt & response previews.",
      querySpec: {
        sources: [/** @type {const} */ ("llm_request")],
        sort: /** @type {const} */ ("duration"),
        order: /** @type {const} */ ("desc"),
        window: /** @type {const} */ ("24h"),
      },
    },
    {
      id: "view_matmul_stderr",
      name: "matmul-cpu stderr triage",
      description: "Stderr output from the matmul-cpu-demo optimization run.",
      scopeRunIds: [run.runId],
      querySpec: {
        runId: run.runId,
        q: "stream:stderr",
        window: /** @type {const} */ ("24h"),
      },
    },
  ];
  for (const view of seededExplorerViews) {
    await ctl.door.execute("explorer.views_save", view, ownerSessionAuth);
  }
}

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
const bundlesDir = join(dataDir, "bundles");
await mkdir(bundlesDir, { recursive: true });
const gitSync = createGitSyncPlugin({
  getRun: (id) => ctl.record.getState().runs[id],
  getAttempt: (id) => ctl.record.getState().attempts[id],
  getBareRepoPath: () => join(reposDir, "matmul-cpu-demo.git"),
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

const devNats = await loadDevNatsPlugin();
await sql`INSERT INTO thermite_plugins (name,version,description,source,settings,enabled)
  VALUES (${devNats.name},${devNats.version},${devNats.description},${"bundled:nats"},'{}'::jsonb,TRUE)
  ON CONFLICT (name) DO UPDATE SET version=EXCLUDED.version,description=EXCLUDED.description,enabled=TRUE`;
const devDashboards = await loadDevDashboardsPlugin();
await sql`INSERT INTO thermite_plugins (name,version,description,source,settings,enabled)
  VALUES (${devDashboards.name},${devDashboards.version},${devDashboards.description},${"bundled:dashboards"},'{}'::jsonb,TRUE)
  ON CONFLICT (name) DO UPDATE SET version=EXCLUDED.version,description=EXCLUDED.description,enabled=TRUE`;
const devNotebooks = await loadDevNotebooksPlugin();
await sql`INSERT INTO thermite_plugins (name,version,description,source,settings,enabled)
  VALUES (${devNotebooks.name},${devNotebooks.version},${devNotebooks.description},${"bundled:notebooks"},'{}'::jsonb,TRUE)
  ON CONFLICT (name) DO UPDATE SET version=EXCLUDED.version,description=EXCLUDED.description,enabled=TRUE`;
const devWeb = await loadDevWebPlugin();
await sql`INSERT INTO thermite_plugins (name,version,description,source,settings,enabled)
  VALUES (${devWeb.name},${devWeb.version},${devWeb.description},${"bundled:web"},'{}'::jsonb,TRUE)
  ON CONFLICT (name) DO UPDATE SET version=EXCLUDED.version,description=EXCLUDED.description,enabled=TRUE`;
if (!thermyDisabled) {
  const devThermy = await loadDevThermyPlugin();
  await sql`INSERT INTO thermite_plugins (name,version,description,source,settings,enabled)
    VALUES (${devThermy.name},${devThermy.version},${devThermy.description},${"bundled:thermy"},'{}'::jsonb,TRUE)
    ON CONFLICT (name) DO UPDATE SET version=EXCLUDED.version,description=EXCLUDED.description,enabled=TRUE`;
}
const devSeededBundledSlugs = [
  "nats",
  "dashboards",
  "notebooks",
  ...(thermyDisabled ? [] : ["thermy"]),
  "web",
];
await sql`INSERT INTO thermite_settings (section, value, updated_at)
  VALUES ('plugins_bootstrap', ${JSON.stringify({ seeded: true, slugs: devSeededBundledSlugs, bundledSeededSlugs: devSeededBundledSlugs })}::jsonb, NOW())
  ON CONFLICT (section) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`;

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
  thermy_ops: thermyOpsTok.token,
};
demoPayload.seedIds = {
  campaignId: campaign.campaignId,
  runId: run.runId,
  goalCampaignId: goalCampaign.campaignId,
  goalRunId: goalRun.runId,
  researchCampaignId: researchCampaign.campaignId,
  researchRunId: researchRun.runId,
  attemptId,
  needId,
  machineId: enrolled.machineId,
  gpuMachineId: enrolledGpu.machineId,
  collectionId: col.collectionId,
  generalCollectionId: generalAutoCol.collectionId,
  privateCollectionId: thermyCol.collectionId,
  grantId: viewerTok.grant.id,
  thermyOpsGrantId: thermyOpsTok.grant.id,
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
  Bundled Plugins    : ${gitSync.manifest.name}@${gitSync.manifest.version} (${gitSyncActionNames}), ${devNats.name}@${devNats.version}, ${devDashboards.name}@${devDashboards.version} (Core), ${devNotebooks.name}@${devNotebooks.version} (Core)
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
