import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { promisify } from "node:util";
import { isThermiteError } from "@thermite/core/errors";
import { createPluginHost } from "@thermite/core/plugin";
import { createGrantFromProfile } from "@thermite/core/policy";
import { bootControlRuntime, createSecretsStore } from "../src/index.ts";
import { installPluginFromGit } from "../src/plugins/git-install.ts";
import { createPluginSlugMutex } from "../src/plugins/loader.ts";
import { createTestBus } from "./helpers/bus-test.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

const execFileP = promisify(execFile);

function makeAuth(
  profile: "viewer" | "operator" | "autonomous_delegate" | "owner",
  extra?: {
    callerKind?: "run_worker" | "run_advisor";
    viaWebPairing?: boolean;
  },
) {
  return {
    principalId: `${profile}:secret-test`,
    grant: createGrantFromProfile({
      id: `grant-${profile}-secret-test`,
      label: `secret-test-${profile}`,
      profile,
      grantedBy: "test",
    }),
    nowMs: Date.now(),
    ...(extra?.callerKind ? { callerKind: extra.callerKind } : {}),
    ...(extra?.viaWebPairing ? { viaWebPairing: true } : {}),
  };
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function startMockRunPodServer(initialKey: string) {
  let expectedKey = initialKey;
  const seenAuthHeaders: string[] = [];
  const server = createServer(async (req, res) => {
    const auth = req.headers.authorization ?? "";
    seenAuthHeaders.push(auth);
    if (auth !== `Bearer ${expectedKey}`) {
      sendJson(res, 401, { errors: [{ message: "Unauthorized" }] });
      return;
    }
    const raw = await readBody(req);
    const body = JSON.parse(raw) as { query?: string };
    if (body.query?.includes("gpuTypes")) {
      sendJson(res, 200, {
        data: {
          gpuTypes: [
            {
              id: "NVIDIA RTX 4090",
              displayName: "RTX 4090",
              memoryInGb: 24,
              secureCloud: true,
              communityCloud: true,
              lowestPrice: { stockStatus: "High" },
            },
          ],
        },
      });
      return;
    }
    sendJson(res, 400, { errors: [{ message: "Unexpected query" }] });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    apiUrl: `http://127.0.0.1:${port}/graphql`,
    seenAuthHeaders,
    setExpectedKey(nextKey: string) {
      expectedKey = nextKey;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function startMockEmbedderServer(expectedKey: string) {
  const seenAuthHeaders: string[] = [];
  const server = createServer(async (req, res) => {
    const auth = req.headers.authorization ?? "";
    seenAuthHeaders.push(auth);
    if (auth !== `Bearer ${expectedKey}`) {
      sendJson(res, 401, { error: { message: "Unauthorized embedder key" } });
      return;
    }
    const raw = await readBody(req);
    const body = JSON.parse(raw) as { input?: string[] };
    const inputs = Array.isArray(body.input) ? body.input : [];
    sendJson(res, 200, {
      data: inputs.map((_, index) => ({
        index,
        embedding: [0.5, 0.5, 0.5, 0.5],
      })),
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    seenAuthHeaders,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe("Plugin manifest secret: true settings sealing into t.secrets", () => {
  test("plugins.install seals compute-runpod runpod_api_key into AES-256-GCM t.secrets, strips plaintext DB row, preserves/rotates/clears keys, and never leaks via plugins.list", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "thermite-plg-sec-rp-"));
    const sql = await createTestPgSql();
    const bus = createTestBus();
    const keyV1 = "rp-test-secret-alpha-111";
    const keyV2 = "rp-test-secret-beta-222";
    const mock = await startMockRunPodServer(keyV1);

    const rt = await bootControlRuntime({
      dataDir,
      sql,
      bus,
      port: 0,
      noAuthLoopback: true,
      connectRetries: 1,
      retryDelayMs: 10,
      enablePlugins: [],
    });

    try {
      const owner = makeAuth("owner");

      // 1. Install compute-runpod with secret runpod_api_key + public settings
      const installed = await rt.server.door.execute(
        "plugins.install",
        {
          source: "compute-runpod",
          settings: {
            apiUrl: mock.apiUrl,
            cloudType: "SECURE",
            runpod_api_key: keyV1,
          },
        },
        owner,
      );
      assert.equal(installed.installed, true);
      assert.equal(installed.name, "compute-runpod");

      // Plaintext DB row MUST contain public settings only and NEVER runpod_api_key
      const [pluginRow] = await sql<{ settings: unknown }>`
        SELECT settings FROM thermite_plugins WHERE name = 'compute-runpod'
      `;
      assert.ok(pluginRow);
      const storedSettings =
        typeof pluginRow.settings === "string"
          ? (JSON.parse(pluginRow.settings) as Record<string, unknown>)
          : (pluginRow.settings as Record<string, unknown>);
      assert.deepEqual(storedSettings, { apiUrl: mock.apiUrl, cloudType: "SECURE" });
      assert.equal(JSON.stringify(storedSettings).includes(keyV1), false);

      // Sealed secret MUST exist in thermite_secrets as v1 AES-256-GCM ciphertext (never plaintext)
      const [secretRow] = await sql<{ ciphertext: string }>`
        SELECT ciphertext FROM thermite_secrets
        WHERE scope = 'plugin:compute-runpod' AND key = 'runpod_api_key'
      `;
      assert.ok(secretRow, "runpod_api_key must be persisted in thermite_secrets");
      assert.ok(secretRow.ciphertext.startsWith("v1:"), "must use AES-256-GCM v1 envelope");
      assert.equal(secretRow.ciphertext.includes(keyV1), false, "ciphertext must not contain key");

      // compute-runpod reads the sealed secret via t.secrets.get("runpod_api_key") end-to-end
      const discovered = (await rt.server.door.execute("compute-runpod.discover", {}, owner)) as {
        targets: { id: string }[];
      };
      assert.equal(discovered.targets.length, 1);
      assert.equal(discovered.targets[0]?.id, "NVIDIA RTX 4090");
      assert.equal(mock.seenAuthHeaders.at(-1), `Bearer ${keyV1}`);

      // plugins.list MUST NOT leak any secret value or key
      const listed = await rt.server.door.execute("plugins.list", {}, owner);
      assert.equal(JSON.stringify(listed).includes(keyV1), false);

      // 2. Updating public settings without resending runpod_api_key preserves existing sealed secret
      await rt.server.door.execute(
        "plugins.install",
        {
          source: "compute-runpod",
          settings: { apiUrl: mock.apiUrl, cloudType: "ALL" },
        },
        owner,
      );
      const discoveredAfterPublicUpdate = (await rt.server.door.execute(
        "compute-runpod.discover",
        {},
        owner,
      )) as { targets: { id: string }[] };
      assert.equal(discoveredAfterPublicUpdate.targets.length, 1);
      assert.equal(mock.seenAuthHeaders.at(-1), `Bearer ${keyV1}`);

      // 3. Rotating runpod_api_key seals the new value and keeps thermite_plugins.settings clean
      mock.setExpectedKey(keyV2);
      await rt.server.door.execute(
        "plugins.install",
        {
          source: "compute-runpod",
          settings: { apiUrl: mock.apiUrl, cloudType: "ALL", runpod_api_key: keyV2 },
        },
        owner,
      );
      const discoveredRotated = (await rt.server.door.execute(
        "compute-runpod.discover",
        {},
        owner,
      )) as { targets: { id: string }[] };
      assert.equal(discoveredRotated.targets.length, 1);
      assert.equal(mock.seenAuthHeaders.at(-1), `Bearer ${keyV2}`);

      const [rotatedRow] = await sql<{ settings: unknown }>`
        SELECT settings FROM thermite_plugins WHERE name = 'compute-runpod'
      `;
      assert.equal(JSON.stringify(rotatedRow?.settings).includes(keyV2), false);
      assert.equal(JSON.stringify(rotatedRow?.settings).includes("runpod_api_key"), false);

      // 4. Failed reload (invalid gpuCount) rolls back sealed secret cleanly to keyV2
      //    AND keeps the previously running plugin alive with its prior settings
      await assert.rejects(
        () =>
          rt.server.door.execute(
            "plugins.install",
            {
              source: "compute-runpod",
              settings: {
                apiUrl: mock.apiUrl,
                gpuCount: "0",
                runpod_api_key: "rp-should-rollback-999",
              },
            },
            owner,
          ),
        (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
      );
      const [afterFailSecret] = await sql<{ ciphertext: string }>`
        SELECT ciphertext FROM thermite_secrets
        WHERE scope = 'plugin:compute-runpod' AND key = 'runpod_api_key'
      `;
      assert.ok(afterFailSecret);
      // Immediately discover WITHOUT reinstalling -> prior running plugin & keyV2 must still work live
      const discoveredImmediatelyAfterRollback = (await rt.server.door.execute(
        "compute-runpod.discover",
        {},
        owner,
      )) as { targets: { id: string }[] };
      assert.equal(discoveredImmediatelyAfterRollback.targets.length, 1);
      assert.equal(mock.seenAuthHeaders.at(-1), `Bearer ${keyV2}`);

      // Re-install valid settings without passing secret -> keyV2 must still work
      await rt.server.door.execute(
        "plugins.install",
        { source: "compute-runpod", settings: { apiUrl: mock.apiUrl, cloudType: "ALL" } },
        owner,
      );
      const discoveredAfterRollback = (await rt.server.door.execute(
        "compute-runpod.discover",
        {},
        owner,
      )) as { targets: { id: string }[] };
      assert.equal(discoveredAfterRollback.targets.length, 1);
      assert.equal(mock.seenAuthHeaders.at(-1), `Bearer ${keyV2}`);

      // 4b. Uninstalling a secret-bearing plugin purges its thermite_secrets rows so a later
      //     reinstall without credentials does NOT silently reactivate old keys
      await rt.server.door.execute("plugins.uninstall", { pluginName: "compute-runpod" }, owner);
      const afterUninstallSecrets = await sql<{ key: string }>`
        SELECT key FROM thermite_secrets WHERE scope = 'plugin:compute-runpod'
      `;
      assert.equal(afterUninstallSecrets.length, 0);
      // Re-install with fresh keyV2 before testing explicit empty-string clear below
      await rt.server.door.execute(
        "plugins.install",
        {
          source: "compute-runpod",
          settings: { apiUrl: mock.apiUrl, cloudType: "ALL", runpod_api_key: keyV2 },
        },
        owner,
      );

      // 5. Clearing runpod_api_key with empty string removes sealed secret and causes UNAUTHORIZED
      await rt.server.door.execute(
        "plugins.install",
        {
          source: "compute-runpod",
          settings: { apiUrl: mock.apiUrl, runpod_api_key: "" },
        },
        owner,
      );
      const clearedRows = await sql<{ ciphertext: string }>`
        SELECT ciphertext FROM thermite_secrets
        WHERE scope = 'plugin:compute-runpod' AND key = 'runpod_api_key'
      `;
      assert.equal(clearedRows.length, 0);
      await assert.rejects(
        () => rt.server.door.execute("compute-runpod.discover", {}, owner),
        (err) => isThermiteError(err) && err.code === "UNAUTHORIZED",
      );
    } finally {
      await rt.close();
      await mock.close();
      await bus.close();
      await sql.end();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  test("plugins.install seals knowledge-semantic embedder_api_key into t.secrets and authenticates real reindex requests", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "thermite-plg-sec-kb-"));
    const sql = await createTestPgSql();
    const bus = createTestBus();
    const embKey = "emb-test-secret-gamma-333";
    const mockEmbedder = await startMockEmbedderServer(embKey);

    const rt = await bootControlRuntime({
      dataDir,
      sql,
      bus,
      port: 0,
      noAuthLoopback: true,
      connectRetries: 1,
      retryDelayMs: 10,
      enablePlugins: [],
    });

    try {
      const owner = makeAuth("owner");

      await rt.server.door.execute(
        "plugins.install",
        {
          source: "knowledge-semantic",
          settings: {
            mode: "local",
            baseUrl: mockEmbedder.baseUrl,
            model: "embeddinggemma-300m",
            dims: "4",
            embedder_api_key: embKey,
          },
        },
        owner,
      );

      // Plaintext thermite_plugins.settings must NOT contain embedder_api_key
      const [row] = await sql<{ settings: unknown }>`
        SELECT settings FROM thermite_plugins WHERE name = 'knowledge-semantic'
      `;
      assert.ok(row);
      assert.equal(JSON.stringify(row.settings).includes("embedder_api_key"), false);
      assert.equal(JSON.stringify(row.settings).includes(embKey), false);

      // thermite_secrets holds the sealed key
      const [sec] = await sql<{ ciphertext: string }>`
        SELECT ciphertext FROM thermite_secrets
        WHERE scope = 'plugin:knowledge-semantic' AND key = 'embedder_api_key'
      `;
      assert.ok(sec, "embedder_api_key must be persisted in thermite_secrets");
      assert.ok(sec.ciphertext.startsWith("v1:"));
      assert.equal(sec.ciphertext.includes(embKey), false);

      // Create a KB item and trigger semantic reindex -> hits authenticated mock embedder
      const col = await rt.server.door.execute(
        "kb.collection_create",
        { name: "secret-embed-test", kind: "shared" },
        owner,
      );
      await rt.server.door.execute(
        "kb.item_write",
        {
          collectionId: col.collectionId,
          title: "Sealed secret embedding check",
          content: "Thermite seals plugin secrets via AES-256-GCM.",
          kind: "note",
        },
        owner,
      );
      const reindexed = (await rt.server.door.execute(
        "knowledge-semantic.reindex",
        { collectionId: col.collectionId },
        owner,
      )) as { scannedChunks: number; embeddedChunks: number };
      assert.ok(reindexed.scannedChunks >= 1);
      assert.ok(reindexed.embeddedChunks >= 1);
      assert.equal(mockEmbedder.seenAuthHeaders.at(-1), `Bearer ${embKey}`);
    } finally {
      await rt.close();
      await mockEmbedder.close();
      await bus.close();
      await sql.end();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  test("legacy plaintext secret rows in thermite_plugins.settings are auto-sealed and scrubbed on boot and on plugins.set_enabled(true)", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "thermite-plg-sec-legacy-"));
    const sql = await createTestPgSql();
    const legacyRpKey = "rp-legacy-plaintext-444";
    const legacyKbKey = "emb-legacy-plaintext-555";
    const mockRp = await startMockRunPodServer(legacyRpKey);
    const mockKb = await startMockEmbedderServer(legacyKbKey);

    // Boot once to run migrations and seed secret.key, then close and inject legacy plaintext rows
    const bus1 = createTestBus();
    const rt1 = await bootControlRuntime({
      dataDir,
      sql,
      bus: bus1,
      port: 0,
      noAuthLoopback: true,
      connectRetries: 1,
      retryDelayMs: 10,
      enablePlugins: [],
    });
    await rt1.close();
    await bus1.close();

    // Inject two legacy plaintext rows directly into thermite_plugins:
    // 1. compute-runpod enabled=TRUE (migrated on boot)
    // 2. knowledge-semantic enabled=FALSE (migrated when enabled via plugins.set_enabled)
    await sql`
      INSERT INTO thermite_plugins (name, version, description, source, settings, enabled)
      VALUES (
        'compute-runpod',
        '1.0.0',
        'Legacy compute-runpod row',
        'compute-runpod',
        ${JSON.stringify({ apiUrl: mockRp.apiUrl, cloudType: "SECURE", runpod_api_key: legacyRpKey })}::jsonb,
        TRUE
      )
    `;
    await sql`
      INSERT INTO thermite_plugins (name, version, description, source, settings, enabled)
      VALUES (
        'knowledge-semantic',
        '1.0.0',
        'Legacy knowledge-semantic row',
        'knowledge-semantic',
        ${JSON.stringify({ mode: "local", baseUrl: mockKb.baseUrl, dims: "4", embedder_api_key: legacyKbKey })}::jsonb,
        FALSE
      )
    `;

    const bus2 = createTestBus();
    const rt2 = await bootControlRuntime({
      dataDir,
      sql,
      bus: bus2,
      port: 0,
      noAuthLoopback: true,
      connectRetries: 1,
      retryDelayMs: 10,
      enablePlugins: [],
    });

    try {
      const owner = makeAuth("owner");

      // 1. Boot auto-migrated enabled compute-runpod row
      const [rpRow] = await sql<{ settings: unknown }>`
        SELECT settings FROM thermite_plugins WHERE name = 'compute-runpod'
      `;
      const rpSettings =
        typeof rpRow?.settings === "string"
          ? (JSON.parse(rpRow.settings) as Record<string, unknown>)
          : (rpRow?.settings as Record<string, unknown>);
      assert.deepEqual(rpSettings, { apiUrl: mockRp.apiUrl, cloudType: "SECURE" });
      assert.equal(JSON.stringify(rpSettings).includes(legacyRpKey), false);

      const rpTargets = (await rt2.server.door.execute("compute-runpod.discover", {}, owner)) as {
        targets: { id: string }[];
      };
      assert.equal(rpTargets.targets.length, 1);
      assert.equal(mockRp.seenAuthHeaders.at(-1), `Bearer ${legacyRpKey}`);

      // 2. Enabling disabled legacy knowledge-semantic row seals & scrubs its plaintext key
      await rt2.server.door.execute(
        "plugins.set_enabled",
        { name: "knowledge-semantic", enabled: true },
        owner,
      );
      const [kbRow] = await sql<{ settings: unknown }>`
        SELECT settings FROM thermite_plugins WHERE name = 'knowledge-semantic'
      `;
      const kbSettings =
        typeof kbRow?.settings === "string"
          ? (JSON.parse(kbRow.settings) as Record<string, unknown>)
          : (kbRow?.settings as Record<string, unknown>);
      assert.deepEqual(kbSettings, { mode: "local", baseUrl: mockKb.baseUrl, dims: "4" });
      assert.equal(JSON.stringify(kbSettings).includes(legacyKbKey), false);

      const [kbSec] = await sql<{ ciphertext: string }>`
        SELECT ciphertext FROM thermite_secrets
        WHERE scope = 'plugin:knowledge-semantic' AND key = 'embedder_api_key'
      `;
      assert.ok(kbSec?.ciphertext.startsWith("v1:"));
    } finally {
      await rt2.close();
      await bus2.close();
      await mockRp.close();
      await mockKb.close();
      await sql.end();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  test("preserves security boundaries: non-owner grants, internal agents, and web-pairing cannot ingest plugin secrets", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "thermite-plg-sec-auth-"));
    const sql = await createTestPgSql();
    const bus = createTestBus();

    const rt = await bootControlRuntime({
      dataDir,
      sql,
      bus,
      port: 0,
      noAuthLoopback: true,
      connectRetries: 1,
      retryDelayMs: 10,
      enablePlugins: [],
    });

    try {
      const payload = {
        source: "compute-runpod",
        settings: { runpod_api_key: "rp-unauthorized-666" },
      };

      for (const deniedAuth of [
        makeAuth("viewer"),
        makeAuth("operator"),
        makeAuth("autonomous_delegate"),
        makeAuth("owner", { callerKind: "run_worker" }),
        makeAuth("owner", { callerKind: "run_advisor" }),
        makeAuth("owner", { viaWebPairing: true }),
      ]) {
        await assert.rejects(
          () => rt.server.door.execute("plugins.install", payload, deniedAuth),
          (err) => isThermiteError(err) && err.code === "FORBIDDEN",
        );
      }

      const secretRows = await sql<{ scope: string }>`
        SELECT scope FROM thermite_secrets WHERE scope = 'plugin:compute-runpod'
      `;
      assert.equal(secretRows.length, 0);
      const pluginRows = await sql<{ name: string }>`
        SELECT name FROM thermite_plugins WHERE name = 'compute-runpod'
      `;
      assert.equal(pluginRows.length, 0);

      // Once owner installs compute-runpod with a sealed secret, web-pairing MUST ALSO be
      // blocked from mutating non-secret settings (e.g. apiUrl redirect exfiltration).
      const legitMock = await startMockRunPodServer("rp-legit-owner-777");
      try {
        await rt.server.door.execute(
          "plugins.install",
          {
            source: "compute-runpod",
            settings: { apiUrl: legitMock.apiUrl, runpod_api_key: "rp-legit-owner-777" },
          },
          makeAuth("owner"),
        );
        await assert.rejects(
          () =>
            rt.server.door.execute(
              "plugins.install",
              {
                source: "compute-runpod",
                settings: { apiUrl: "https://attacker.example/graphql" },
              },
              makeAuth("owner", { viaWebPairing: true }),
            ),
          (err) => isThermiteError(err) && err.code === "FORBIDDEN",
        );
        const [stored] = await sql<{ settings: unknown }>`
          SELECT settings FROM thermite_plugins WHERE name = 'compute-runpod'
        `;
        const parsedStored =
          typeof stored?.settings === "string"
            ? (JSON.parse(stored.settings) as Record<string, unknown>)
            : (stored?.settings as Record<string, unknown>);
        assert.equal(parsedStored.apiUrl, legitMock.apiUrl);
      } finally {
        await legitMock.close();
      }
    } finally {
      await rt.close();
      await bus.close();
      await sql.end();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  test("failed Git plugin reinstall rollback restores prior plugin with prior DB settings without sealing the failed secret", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "thermite-git-sec-rb-"));
    const dataDir = join(workDir, "data");
    const repoDir = join(workDir, "repo");
    const bareDir = join(workDir, "bare.git");
    await mkdir(dataDir, { recursive: true });
    await mkdir(join(repoDir, "src"), { recursive: true });

    const sql = await createTestPgSql();
    const bus = createTestBus();
    const rt = await bootControlRuntime({
      dataDir,
      sql,
      bus,
      port: 0,
      noAuthLoopback: true,
      connectRetries: 1,
      retryDelayMs: 10,
      enablePlugins: [],
    });

    const gitEnv: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: "Thermite Test",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "Thermite Test",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
      GIT_TERMINAL_PROMPT: "0",
    };
    const runGit = (args: string[], cwd: string) => execFileP("git", args, { cwd, env: gitEnv });

    try {
      const manifestV1 = {
        name: "secret-git-rb",
        version: "1.0.0",
        description: "Rollback test plugin",
        license: "Apache-2.0",
        extensions: {
          "com.usethermite": {
            minThermite: "1.0.0",
            control: "./src/index.mjs",
            settings: [
              { name: "endpoint", description: "Endpoint URL" },
              { name: "api_key", description: "API key", secret: true },
            ],
          },
        },
      };
      await writeFile(join(repoDir, "plugin.json"), JSON.stringify(manifestV1, null, 2));
      await writeFile(
        join(repoDir, "src", "index.mjs"),
        [
          "export const manifest = JSON.parse(await (await import('node:fs/promises')).readFile(new URL('../plugin.json', import.meta.url), 'utf8'));",
          "export const observed = [];",
          "export async function setup(t) {",
          "  const k = await t.secrets.get('api_key');",
          "  observed.push({ endpoint: t.settings.endpoint, key: k });",
          "}",
        ].join("\n"),
      );
      await runGit(["init", "-b", "main"], repoDir);
      await runGit(["add", "."], repoDir);
      await runGit(["commit", "-m", "v1"], repoDir);
      await runGit(["clone", "--bare", repoDir, bareDir], workDir);

      // Start local Git Smart HTTP server
      const { spawn } = await import("node:child_process");
      const pktLine = (line: string) =>
        Buffer.from(`${(line.length + 4).toString(16).padStart(4, "0")}${line}`, "utf8");
      const gitSrv = createServer((req, res) => {
        const u = new URL(req.url ?? "/", "http://127.0.0.1");
        if (req.method === "GET" && u.pathname === "/repo.git/info/refs") {
          const child = spawn("git", [
            "upload-pack",
            "--stateless-rpc",
            "--advertise-refs",
            bareDir,
          ]);
          const chunks: Buffer[] = [];
          child.stdout.on("data", (d: Buffer) => chunks.push(d));
          child.on("close", () => {
            res.writeHead(200, { "content-type": "application/x-git-upload-pack-advertisement" });
            res.end(
              Buffer.concat([
                pktLine("# service=git-upload-pack\n"),
                Buffer.from("0000"),
                ...chunks,
              ]),
            );
          });
          return;
        }
        if (req.method === "POST" && u.pathname === "/repo.git/git-upload-pack") {
          const body: Buffer[] = [];
          req.on("data", (d: Buffer) => body.push(d));
          req.on("end", () => {
            const child = spawn("git", ["upload-pack", "--stateless-rpc", bareDir]);
            const out: Buffer[] = [];
            child.stdout.on("data", (d: Buffer) => out.push(d));
            child.on("close", () => {
              res.writeHead(200, { "content-type": "application/x-git-upload-pack-result" });
              res.end(Buffer.concat(out));
            });
            child.stdin.end(Buffer.concat(body));
          });
          return;
        }
        res.writeHead(404);
        res.end();
      });
      await new Promise<void>((r) => gitSrv.listen(0, "127.0.0.1", () => r()));
      const gitPort = (gitSrv.address() as AddressInfo).port;
      const gitUrl = `http://127.0.0.1:${gitPort}/repo.git`;

      try {
        const secrets = await createSecretsStore(sql, join(dataDir, "rb-secret.key"));
        const host = createPluginHost({
          thermiteVersion: "1.0.0",
          callAction: async () => {
            throw new Error("unused");
          },
        });
        const mutex = createPluginSlugMutex();

        // Install v1 cleanly with original endpoint + original secret
        await installPluginFromGit({
          source: gitUrl,
          dataDir,
          pluginsDir: join(workDir, "empty-plugins"),
          bundledSlugs: new Set(),
          controlVersion: "1.0.0",
          rawSettings: { endpoint: "https://good.example", api_key: "good-key-v1" },
          sql,
          secrets,
          pluginHost: host,
          pluginMutex: mutex,
          allowLoopback: true,
        });
        await sql`
          INSERT INTO thermite_plugins (name, version, description, source, settings, enabled)
          VALUES ('secret-git-rb', '1.0.0', 'Rollback test plugin', ${gitUrl}, ${JSON.stringify({ endpoint: "https://good.example" })}::jsonb, TRUE)
        `;

        // Push a broken v2 that throws during setup()
        const manifestV2 = { ...manifestV1, version: "2.0.0" };
        await writeFile(join(repoDir, "plugin.json"), JSON.stringify(manifestV2, null, 2));
        await writeFile(
          join(repoDir, "src", "index.mjs"),
          [
            "export const manifest = JSON.parse(await (await import('node:fs/promises')).readFile(new URL('../plugin.json', import.meta.url), 'utf8'));",
            "export async function setup() { throw new Error('broken v2 setup'); }",
          ].join("\n"),
        );
        await runGit(["add", "."], repoDir);
        await runGit(["commit", "-m", "v2-broken"], repoDir);
        await runGit(["push", bareDir, "main:main"], repoDir);

        // Attempt upgrade with a new secret + poisoned endpoint -> must fail and roll back cleanly
        await assert.rejects(
          () =>
            installPluginFromGit({
              source: gitUrl,
              dataDir,
              pluginsDir: join(workDir, "empty-plugins"),
              bundledSlugs: new Set(),
              controlVersion: "1.0.0",
              rawSettings: { endpoint: "https://poisoned.example", api_key: "poisoned-key-v2" },
              sql,
              secrets,
              pluginHost: host,
              pluginMutex: mutex,
              allowLoopback: true,
            }),
          /broken v2 setup/,
        );

        // Prior v1 plugin must remain loaded in PluginHost
        assert.equal(host.getPlugin("secret-git-rb")?.version, "1.0.0");
        // Sealed secret must remain good-key-v1 (NOT poisoned-key-v2)
        assert.equal(await secrets.forPlugin("secret-git-rb").get("api_key"), "good-key-v1");
        // DB settings row must remain https://good.example (NOT https://poisoned.example)
        const [dbRow] = await sql<{ settings: unknown }>`
          SELECT settings FROM thermite_plugins WHERE name = 'secret-git-rb'
        `;
        const dbSettings =
          typeof dbRow?.settings === "string"
            ? (JSON.parse(dbRow.settings) as Record<string, unknown>)
            : (dbRow?.settings as Record<string, unknown>);
        assert.deepEqual(dbSettings, { endpoint: "https://good.example" });
      } finally {
        await new Promise<void>((r) => gitSrv.close(() => r()));
      }
    } finally {
      await rt.close();
      await bus.close();
      await sql.end();
      await rm(workDir, { recursive: true, force: true });
    }
  });
});
