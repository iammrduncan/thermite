import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { isThermiteError } from "@thermite/core/errors";
import { createPluginHost } from "@thermite/core/plugin";
import { createGrantFromProfile } from "@thermite/core/policy";
import { bootControlRuntime, createSecretsStore, migrateControlDb } from "../src/index.ts";
import {
  derivePluginSlugFromSource,
  loadPluginFromDisk,
  parseEnablePluginsEnv,
  resolvePluginsDir,
} from "../src/plugins/loader.ts";
import { createTestBus } from "./helpers/bus-test.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

function ownerAuth() {
  return {
    principalId: "owner:test",
    grant: createGrantFromProfile({
      id: "grant-owner-plg",
      label: "plugin-loader-test-owner",
      profile: "owner",
      grantedBy: "test",
    }),
    nowMs: Date.now(),
  };
}

describe("Generic disk plugin loader (packages/control/src/plugins/loader.ts)", () => {
  test("parseEnablePluginsEnv, derivePluginSlugFromSource, resolvePluginsDir, and generic factory loading", async () => {
    assert.deepEqual(
      parseEnablePluginsEnv(
        " alpha-one, beta-2 , alpha-one, ../escape, bad/slash, UPPER, 1digit, ",
      ),
      ["alpha-one", "beta-2"],
    );
    assert.deepEqual(parseEnablePluginsEnv(undefined), []);
    assert.deepEqual(parseEnablePluginsEnv(""), []);
    assert.deepEqual(
      parseEnablePluginsEnv(`${"$"}{THERMITE_ENABLE_PLUGINS:-p2p-webrtc,net-wireguard}`),
      ["p2p-webrtc", "net-wireguard"],
    );

    assert.equal(derivePluginSlugFromSource("p2p-webrtc"), "p2p-webrtc");
    assert.equal(derivePluginSlugFromSource("@thermite/plugin-p2p-webrtc"), "p2p-webrtc");
    assert.equal(derivePluginSlugFromSource("  @thermite/plugin-net-wireguard  "), "net-wireguard");
    assert.equal(derivePluginSlugFromSource("../p2p-webrtc"), null);
    assert.equal(derivePluginSlugFromSource("demo/git-sync"), null);
    assert.equal(derivePluginSlugFromSource("@thermite/plugin-../evil"), null);

    // resolvePluginsDir precedence: explicit -> env.THERMITE_PLUGINS_DIR -> repo plugins/
    const repoDefault = resolvePluginsDir(undefined, {});
    assert.ok(repoDefault?.endsWith("/plugins"));

    const tmpRoot = await mkdtemp(join(tmpdir(), "thermite-plg-loader-"));
    const customDir = join(tmpRoot, "custom-plugins");
    await mkdir(customDir, { recursive: true });
    try {
      assert.equal(resolvePluginsDir(customDir, {}), customDir);
      assert.equal(resolvePluginsDir(undefined, { THERMITE_PLUGINS_DIR: customDir }), customDir);
      assert.equal(resolvePluginsDir(join(tmpRoot, "missing"), {}), null);
      assert.equal(
        resolvePluginsDir(undefined, { THERMITE_PLUGINS_DIR: join(tmpRoot, "missing") }),
        null,
      );

      // Build a synthetic disk plugin using `export default` and isolated schema SQL
      const synthDir = join(customDir, "synth-demo");
      await mkdir(join(synthDir, "src"), { recursive: true });
      await writeFile(
        join(synthDir, "plugin.json"),
        JSON.stringify({
          name: "synth-demo",
          version: "0.2.0",
          description: "Synthetic default-export disk plugin.",
          license: "Apache-2.0",
          extensions: {
            "com.usethermite": {
              minThermite: "1.0.0",
              control: "./src/index.ts",
            },
          },
        }),
        "utf8",
      );
      await writeFile(
        join(synthDir, "src", "index.ts"),
        `export default function createCustom() {
  return {
    setup: async (t) => {
      await t.sql.unsafe("CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
      await t.sql.unsafe("INSERT INTO kv (k, v) VALUES ($1, $2) ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v", ["hello", t.settings.greeting ?? "world"]);
      await t.secrets.set("tok", "sealed-ok");
      t.route("GET", "/hello", async () => {
        const rows = await t.sql.unsafe("SELECT v FROM kv WHERE k = $1", ["hello"]);
        const sec = await t.secrets.get("tok");
        return { status: 200, body: { greeting: rows[0]?.v, secretOk: sec === "sealed-ok" } };
      }, { auth: "public" });
    },
  };
}
`,
        "utf8",
      );

      const sql = await createTestPgSql();
      try {
        await migrateControlDb(sql);
        const secrets = await createSecretsStore(sql, join(tmpRoot, "secret.key"));
        const host = createPluginHost({
          thermiteVersion: "1.0.0",
          callAction: async () => {
            throw new Error("unused");
          },
        });

        // Rejects path traversal and invalid slugs strictly
        for (const badSlug of ["../p2p-webrtc", "a/b", "UPPER", "1leading", ""]) {
          await assert.rejects(
            () =>
              loadPluginFromDisk({
                pluginsDir: customDir,
                slug: badSlug,
                sql,
                secrets,
                pluginHost: host,
              }),
            (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
          );
        }

        const loaded = await loadPluginFromDisk({
          pluginsDir: customDir,
          slug: "synth-demo",
          sql,
          secrets,
          pluginHost: host,
          settings: { greeting: "thermite" },
        });
        assert.deepEqual(loaded, {
          name: "synth-demo",
          version: "0.2.0",
          description: "Synthetic default-export disk plugin.",
        });
        assert.ok(host.getPlugin("synth-demo"));

        // Verify schema isolation in Postgres (table lives in plugin_synth_demo, not public)
        const tables = await sql<{ schemaname: string; tablename: string }>`
          SELECT schemaname, tablename FROM pg_tables WHERE schemaname = 'plugin_synth_demo'
        `;
        assert.deepEqual(tables, [{ schemaname: "plugin_synth_demo", tablename: "kv" }]);

        const route = host.routes.get("GET /v1/plugins/synth-demo/hello");
        assert.ok(route);
        const ac = new AbortController();
        const res = await route.handler({
          method: "GET",
          path: "/v1/plugins/synth-demo/hello",
          headers: {},
          query: {},
          signal: ac.signal,
        });
        assert.deepEqual(res.body, { greeting: "thermite", secretOk: true });
        await host.unload("synth-demo");
      } finally {
        await sql.end();
      }
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  test("a plugin with database: false gets no schema and no way to run SQL", async () => {
    const pluginsDir = await mkdtemp(join(tmpdir(), "thermite-plg-nodb-"));
    const sql = await createTestPgSql();
    try {
      await migrateControlDb(sql);
      const dir = join(pluginsDir, "no-db");
      await mkdir(dir);
      await writeFile(
        join(dir, "plugin.json"),
        JSON.stringify({
          name: "no-db",
          version: "1.0.0",
          description: "Stores nothing.",
          extensions: {
            "com.usethermite": { minThermite: "1.0.0", control: "./index.js", database: false },
          },
        }),
      );
      await writeFile(
        join(dir, "index.js"),
        `export function setup(t) {
          t.route("GET", "/peek", async () => {
            const rows = await t.sql\`SELECT name FROM thermite_plugins\`;
            return { status: 200, body: JSON.stringify(rows) };
          }, { auth: "public" });
        }`,
      );
      const pluginHost = createPluginHost({
        thermiteVersion: "1.0.0",
        callAction: async (name) => assert.fail(`unexpected ${name}`),
      });
      await loadPluginFromDisk({
        pluginsDir,
        slug: "no-db",
        sql,
        secrets: await createSecretsStore(sql, join(pluginsDir, "secret.key")),
        pluginHost,
      });

      const schemas = await sql`SELECT nspname FROM pg_namespace WHERE nspname = 'plugin_no_db'`;
      assert.equal(schemas.length, 0);
      const route = pluginHost.routes.get("GET /v1/plugins/no-db/peek");
      assert.ok(route);
      const req = { query: {}, headers: {} } as Parameters<typeof route.handler>[0];
      await assert.rejects(async () => route.handler(req), /No SQL configured/);
    } finally {
      await sql.end();
      await rm(pluginsDir, { recursive: true, force: true });
    }
  });

  test("bootControlRuntime seeds & loads enablePlugins (p2p-webrtc, net-wireguard), serves UI/actions, and cleanly unloads on close()", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "thermite-plg-boot-"));
    const sql = await createTestPgSql();
    const bus = createTestBus();
    const logs: string[] = [];

    const rt = await bootControlRuntime({
      dataDir,
      sql,
      bus,
      port: 0,
      noAuthLoopback: true,
      connectRetries: 1,
      retryDelayMs: 10,
      enablePlugins: ["p2p-webrtc", "net-wireguard"],
      onLog: (m) => logs.push(m),
    });

    try {
      const auth = ownerAuth();
      assert.ok(rt.pluginHost.getPlugin("p2p-webrtc"), "p2p-webrtc should load on boot");
      assert.ok(rt.pluginHost.getPlugin("net-wireguard"), "net-wireguard should load on boot");

      // plugins.list returns both with real metadata and uiEntry
      const listed = await rt.server.door.execute("plugins.list", {}, auth);
      const byName = new Map(listed.plugins.map((p) => [p.name, p]));
      assert.equal(byName.get("p2p-webrtc")?.enabled, true);
      assert.equal(byName.get("p2p-webrtc")?.version, "1.0.0");
      assert.equal(byName.get("p2p-webrtc")?.uiEntry, "/v1/plugins/p2p-webrtc/ui.js?v=1.0.0");
      assert.equal(byName.get("net-wireguard")?.enabled, true);
      assert.equal(byName.get("net-wireguard")?.version, "1.0.0");
      assert.equal(byName.get("net-wireguard")?.uiEntry, "/v1/plugins/net-wireguard/ui.js?v=1.0.0");

      // Execute p2p.status via Door AND REST
      const p2pStatusDoor = (await rt.server.door.execute("p2p.status", {}, auth)) as {
        controlId: string;
        fingerprint: string;
        roomId: string;
        signalingUrl: string;
      };
      assert.ok(p2pStatusDoor.controlId.startsWith("ctrl_"));
      assert.ok(p2pStatusDoor.fingerprint.length > 0);
      assert.ok(p2pStatusDoor.roomId.length > 0);

      const p2pStatusRest = await fetch(`${rt.url}/v1/p2p/status`);
      assert.equal(p2pStatusRest.status, 200);
      const p2pStatusJson = (await p2pStatusRest.json()) as { controlId: string };
      assert.equal(p2pStatusJson.controlId, p2pStatusDoor.controlId);

      // Verify delegated caller grant works for p2p.create_pair_token (using local loopback signaling override so no external network)
      await rt.server.door.execute(
        "p2p.configure_network",
        { signalingUrl: "ws://127.0.0.1:1" },
        auth,
      );
      const pairRes = (await rt.server.door.execute(
        "p2p.create_pair_token",
        { label: "test-runner", ttlSeconds: 120 },
        auth,
      )) as { pairToken: string; tokenId: string };
      assert.ok(pairRes.pairToken.length > 10);
      assert.ok(pairRes.tokenId.startsWith("jt_"));

      // Execute net.tailscale_probe via Door AND REST
      const tsDoor = (await rt.server.door.execute("net.tailscale_probe", {}, auth)) as {
        installed: boolean;
        backendState: string;
        peers: unknown[];
      };
      assert.equal(typeof tsDoor.installed, "boolean");
      assert.equal(typeof tsDoor.backendState, "string");
      assert.ok(Array.isArray(tsDoor.peers));

      const tsRest = await fetch(`${rt.url}/v1/net/tailscale/probe`);
      assert.equal(tsRest.status, 200);
      const tsJson = (await tsRest.json()) as { backendState: string };
      assert.equal(tsJson.backendState, tsDoor.backendState);

      // UI module routes return 200 (including with cache-busting query string)
      for (const uiPath of [
        "/v1/plugins/p2p-webrtc/ui.js",
        "/v1/plugins/p2p-webrtc/ui.js?reload=1",
        "/v1/plugins/net-wireguard/ui.js",
      ]) {
        const res = await fetch(`${rt.url}${uiPath}`);
        assert.equal(res.status, 200, `Expected 200 for ${uiPath}`);
        assert.match(res.headers.get("content-type") ?? "", /javascript/i);
        assert.ok((await res.text()).includes("__THERMITE_PLUGIN_RUNTIME__"));
      }

      // Close cleanly unloads ALL plugins in pluginHost
      await rt.close();
      assert.equal(rt.pluginHost.getPlugin("p2p-webrtc"), null);
      assert.equal(rt.pluginHost.getPlugin("net-wireguard"), null);
      assert.equal(rt.pluginHost.getPlugin("git-sync"), null);
    } finally {
      await rt.close();
      await bus.close();
      await sql.end();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  test("loadPluginFromDisk generically loads knowledge-semantic and compute-ssh with isolated schemas", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "thermite-plg-multi-"));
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
      enablePlugins: ["knowledge-semantic", "compute-ssh"],
    });

    try {
      const auth = ownerAuth();
      assert.ok(rt.pluginHost.getPlugin("knowledge-semantic"));
      assert.ok(rt.pluginHost.getPlugin("compute-ssh"));

      const semStatus = (await rt.server.door.execute("knowledge-semantic.status", {}, auth)) as {
        mode: string;
        healthy: boolean;
      };
      assert.equal(semStatus.mode, "off");
      assert.equal(semStatus.healthy, true);

      const sshTargets = (await rt.server.door.execute("compute-ssh.discover", {}, auth)) as {
        targets: unknown[];
      };
      assert.deepEqual(sshTargets, { targets: [] });

      // Semantic embeddings table lives in isolated schema plugin_knowledge_semantic
      const semTables = await sql<{ schemaname: string; tablename: string }>`
        SELECT schemaname, tablename FROM pg_tables
        WHERE schemaname = 'plugin_knowledge_semantic' AND tablename = 'chunk_embeddings'
      `;
      assert.equal(semTables.length, 1);

      await rt.close();
      assert.equal(rt.pluginHost.getPlugin("knowledge-semantic"), null);
      assert.equal(rt.pluginHost.getPlugin("compute-ssh"), null);
    } finally {
      await rt.close();
      await bus.close();
      await sql.end();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  test("live plugins.install / plugins.uninstall without restart, fallback mock install, broken-row resilience, and plugins_bootstrap persistence across reboot", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "thermite-plg-live-"));
    const sql = await createTestPgSql();
    const bus1 = createTestBus();

    try {
      const auth = ownerAuth();

      // 1. Boot with NO enablePlugins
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

      try {
        assert.equal(rt1.pluginHost.getPlugin("p2p-webrtc"), null);
        assert.equal(rt1.server.door.getAction("p2p.status"), undefined);
        assert.deepEqual(
          (await rt1.server.door.execute("plugins.list", {}, auth)).plugins.filter(
            (p) =>
              p.name !== "git-sync" &&
              p.name !== "nats" &&
              p.name !== "dashboards" &&
              p.name !== "notebooks" &&
              p.name !== "thermy" &&
              p.name !== "web",
          ),
          [],
        );

        // 2. Live install by bare slug ("p2p-webrtc") -> works immediately without restart!
        const inst1 = await rt1.server.door.execute(
          "plugins.install",
          { source: "p2p-webrtc" },
          auth,
        );
        assert.deepEqual(inst1, { name: "p2p-webrtc", version: "1.0.0", installed: true });
        assert.ok(rt1.pluginHost.getPlugin("p2p-webrtc"));

        const statusLive = (await rt1.server.door.execute("p2p.status", {}, auth)) as {
          controlId: string;
        };
        assert.ok(statusLive.controlId.startsWith("ctrl_"));
        assert.equal((await fetch(`${rt1.url}/v1/plugins/p2p-webrtc/ui.js`)).status, 200);

        // 3. Re-install via @thermite/plugin- prefix also works cleanly live
        const inst2 = await rt1.server.door.execute(
          "plugins.install",
          { source: "@thermite/plugin-p2p-webrtc" },
          auth,
        );
        assert.deepEqual(inst2, { name: "p2p-webrtc", version: "1.0.0", installed: true });
        assert.ok(rt1.pluginHost.getPlugin("p2p-webrtc"));

        // 4. Unknown non-disk plugin source is rejected cleanly instead of inserting a fake row
        await assert.rejects(
          () =>
            rt1.server.door.execute(
              "plugins.install",
              { source: "@thermite/plugin-example" },
              auth,
            ),
          (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
        );

        // 5. Uninstall p2p-webrtc live -> action gone, UI route 404, pluginHost.getPlugin is null
        const uninst = await rt1.server.door.execute(
          "plugins.uninstall",
          { pluginName: "p2p-webrtc" },
          auth,
        );
        assert.deepEqual(uninst, { name: "p2p-webrtc", uninstalled: true });
        assert.equal(rt1.pluginHost.getPlugin("p2p-webrtc"), null);
        assert.equal(rt1.server.door.getAction("p2p.status"), undefined);
        await assert.rejects(
          () => rt1.server.door.execute("p2p.status", {}, auth),
          (err) => isThermiteError(err) && err.code === "NOT_FOUND",
        );
        assert.equal((await fetch(`${rt1.url}/v1/plugins/p2p-webrtc/ui.js`)).status, 404);
      } finally {
        await rt1.close();
      }

      // 6. Insert a broken/missing enabled plugin row to confirm boot logs error without crashing
      await sql`
        INSERT INTO thermite_plugins (name, version, description, source, settings, enabled)
        VALUES ('missing-broken-plugin', '1.0.0', 'Missing on disk', 'missing-broken-plugin', '{}'::jsonb, TRUE)
      `;

      // 7. Reboot on the SAME DB with enablePlugins: ["p2p-webrtc"] -> MUST stay uninstalled!
      const bus2 = createTestBus();
      const rebootLogs: string[] = [];
      const rt2 = await bootControlRuntime({
        dataDir,
        sql,
        bus: bus2,
        port: 0,
        noAuthLoopback: true,
        connectRetries: 1,
        retryDelayMs: 10,
        enablePlugins: ["p2p-webrtc"],
        onLog: (m) => rebootLogs.push(m),
      });

      try {
        assert.equal(rt2.pluginHost.getPlugin("p2p-webrtc"), null);
        assert.equal(rt2.server.door.getAction("p2p.status"), undefined);
        const listed2 = await rt2.server.door.execute("plugins.list", {}, auth);
        assert.equal(
          listed2.plugins.some((p) => p.name === "p2p-webrtc"),
          false,
          "uninstalled plugin must not be re-seeded after plugins_bootstrap is marked seeded",
        );
        assert.ok(
          rebootLogs.some((l) => l.includes("missing-broken-plugin")),
          "broken/missing plugin must be logged without preventing boot",
        );
      } finally {
        await rt2.close();
        await bus2.close();
      }

      // 8. Legacy broken podman-compose state (seeded=true without slugs + 0 rows) self-heals on boot!
      await sql`DELETE FROM thermite_plugins`;
      await sql`
        UPDATE thermite_settings SET value = '{"seeded":true}'::jsonb
        WHERE section = 'plugins_bootstrap'
      `;
      const bus3 = createTestBus();
      const rt3 = await bootControlRuntime({
        dataDir,
        sql,
        bus: bus3,
        port: 0,
        noAuthLoopback: true,
        connectRetries: 1,
        retryDelayMs: 10,
        enablePlugins: ["p2p-webrtc"],
      });
      try {
        assert.ok(rt3.pluginHost.getPlugin("p2p-webrtc"), "broken podman bootstrap must self-heal");
        assert.ok(rt3.server.door.getAction("p2p.create_pair_token"));
      } finally {
        await rt3.close();
        await bus3.close();
      }
    } finally {
      await bus1.close();
      await sql.end();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  test("overlay plugin in THERMITE_DATA_DIR/plugins outside repo resolves @thermite/core/* and zod on live install", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "thermite-plg-overlay-resolve-"));
    const pluginDir = join(dataDir, "plugins", "overlay-core-import");
    await mkdir(join(pluginDir, "src"), { recursive: true });
    await writeFile(
      join(pluginDir, "plugin.json"),
      JSON.stringify(
        {
          name: "overlay-core-import",
          version: "1.0.0",
          description: "Overlay plugin importing @thermite/core and zod outside node_modules.",
          extensions: {
            "com.usethermite": {
              minThermite: "1.0.0",
              category: "observability",
              control: "./src/index.ts",
              provides: ["dashboards.editable"],
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );
    await writeFile(
      join(pluginDir, "src", "index.ts"),
      [
        'import { definePluginAction } from "@thermite/core/api";',
        'import type { PluginApi } from "@thermite/core/plugin";',
        'import { z } from "zod";',
        "export function setup(t: PluginApi) {",
        '  t.provide({ capabilities: ["dashboards.editable"], editable: true });',
        "  t.registerActions([",
        "    definePluginAction(",
        "      {",
        '        name: "overlay-core-import.ping",',
        '        summary: "Overlay ping",',
        '        capability: "overlay-core-import:read",',
        "        idempotent: true,",
        "        mcp: { readOnly: true },",
        '        http: { method: "GET", path: "/v1/plugins/overlay-core-import/ping" },',
        "        input: z.object({}),",
        "        output: z.object({ ok: z.literal(true) }),",
        "      },",
        "      async () => ({ ok: true as const }),",
        "    ),",
        "  ]);",
        "}",
      ].join("\n"),
      "utf8",
    );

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
      const auth = ownerAuth();
      const listed = await rt.server.door.execute("plugins.list", {}, auth);
      assert.ok(
        listed.available?.some((a) => a.name === "overlay-core-import"),
        "overlay plugin must appear in plugins.list available",
      );

      const installed = await rt.server.door.execute(
        "plugins.install",
        { source: "overlay-core-import" },
        auth,
      );
      assert.equal(installed.installed, true);
      assert.equal(installed.name, "overlay-core-import");
      assert.equal(rt.pluginHost.hasProvidedCapability("dashboards.editable"), true);

      const ping = (await rt.server.door.execute("overlay-core-import.ping", {}, auth)) as {
        ok: boolean;
      };
      assert.deepEqual(ping, { ok: true });
    } finally {
      await rt.close();
      await bus.close();
      await sql.end();
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});
