import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { THERMITE_VERSION } from "@thermite/core";
import { createThermiteClient } from "@thermite/core/client";
import { isThermiteError } from "@thermite/core/errors";
import { createGrantFromProfile } from "@thermite/core/policy";
import {
  DEFAULT_REGISTRY_CACHE_TTL_MS,
  DEFAULT_SYSTEM_REGISTRIES,
  type PluginsRegistryV1,
  type ReleasesRegistryV1,
  resolveSystemRegistriesSettings,
  type SystemRegistriesSettings,
  type TemplatesRegistryV1,
} from "@thermite/core/registries";
import { createControlServer } from "../src/index.ts";
import {
  assertSafeRegistryUrl,
  createSystemRegistryClient,
  isLoopbackRegistryHost,
} from "../src/registries.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

const SHA256_A = "a".repeat(64);
const SHA256_B = "b".repeat(64);
const ip4 = (a: number, b: number, c: number, d: number) => `${a}.${b}.${c}.${d}`;
const IMDS_IP = ip4(169, 254, 169, 254);
const ALT_LOOPBACK_IP = ip4(127, 10, 20, 30);
const PUBLIC_IP = ip4(93, 184, 216, 34);

const BUNDLED_TEMPLATES: TemplatesRegistryV1 = {
  schemaVersion: 1,
  generatedAt: "2026-12-07T00:00:00.000Z",
  templates: [
    {
      id: "matmul-cpu",
      name: "Matmul CPU Starter",
      mode: "hill_climb",
      categories: ["CPU & Systems"],
      tags: ["cpu", "c"],
      summary: "Bundled starter template.",
      yamlUrl: "https://usethermite.com/examples/cpu-systems/matmul-cpu/thermite.yaml",
      sha256: SHA256_A,
    },
  ],
};

const REMOTE_TEMPLATES_V1: TemplatesRegistryV1 = {
  schemaVersion: 1,
  generatedAt: "2026-12-07T01:00:00.000Z",
  templates: [
    ...BUNDLED_TEMPLATES.templates,
    {
      id: "remote-goal-starter",
      name: "Remote Goal Starter",
      mode: "goal",
      categories: ["Verification"],
      tags: ["goal"],
      summary: "Fetched from remote registry v1.",
      yamlUrl: "https://usethermite.com/examples/verification/remote-goal-starter/thermite.yaml",
      sha256: SHA256_B,
    },
  ],
};

const REMOTE_TEMPLATES_V2: TemplatesRegistryV1 = {
  schemaVersion: 1,
  generatedAt: "2026-12-07T02:00:00.000Z",
  templates: [
    {
      id: "remote-v2-only",
      name: "Remote V2 Template",
      mode: "research",
      categories: ["Research"],
      tags: ["research"],
      summary: "Fetched from remote registry v2.",
      yamlUrl: "https://usethermite.com/examples/research/remote-v2-only/thermite.yaml",
      sha256: SHA256_B,
    },
  ],
};

const BUNDLED_PLUGINS: PluginsRegistryV1 = {
  schemaVersion: 1,
  generatedAt: "2026-12-07T00:00:00.000Z",
  plugins: [
    {
      name: "git-sync",
      version: "1.0.0-alpha.0",
      description: "Bundled Git sync plugin.",
      license: "Apache-2.0",
      bundled: true,
      category: "git",
      provides: ["git-sync"],
      needs: [],
      minThermite: "1.0.0-alpha.0",
      defaultEnabled: true,
      uiSlots: ["run.header.action"],
      repoPath: "packages/control/src/plugins/git-sync",
    },
  ],
};

const REMOTE_RELEASES: ReleasesRegistryV1 = {
  schemaVersion: 1,
  generatedAt: "2026-12-07T01:00:00.000Z",
  latest: "1.0.0",
  channels: { stable: "1.0.0", prerelease: "1.0.0-alpha.0" },
  releases: [
    {
      version: "1.0.0",
      tag: "v1.0.0",
      publishedAt: "2026-12-07T00:00:00.000Z",
      image: "ghcr.io/thermite-ai/thermite:1.0.0",
      minRunnerVersion: "1.0.0",
      notesUrl: "https://usethermite.com/changelog/v1.0.0",
    },
  ],
};

async function postJson(url: string, body: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  return {
    status: res.status,
    headers: res.headers,
    body: (await res.json()) as Record<string, unknown>,
  };
}

async function createBundledFixtureDir(): Promise<{
  dir: string;
  templatesPath: string;
  pluginsPath: string;
}> {
  const dir = await mkdtemp(join(tmpdir(), "thermite-reg-test-"));
  const templatesPath = join(dir, "templates-registry.json");
  const pluginsPath = join(dir, "plugins-registry.json");
  await writeFile(templatesPath, JSON.stringify(BUNDLED_TEMPLATES, null, 2), "utf8");
  await writeFile(pluginsPath, JSON.stringify(BUNDLED_PLUGINS, null, 2), "utf8");
  return { dir, templatesPath, pluginsPath };
}

test("settings.{get,update}: resolves default registries, persists merged updates, writes thermite_audit, rejects invalid URLs (400), and guards viaWebPairing custom URL overrides (403)", async () => {
  const sql = await createTestPgSql();
  const baseNow = 1_770_100_000_000;
  const ctl = await createControlServer({
    sql,
    port: 0,
    noAuthLoopback: false,
    now: () => baseNow,
  });

  try {
    const boot = await postJson(`${ctl.url}/v1/auth/bootstrap`, {
      username: "owner",
      password: "super-strong-registries-password",
    });
    assert.equal(boot.status, 201);
    const ownerCookie = (boot.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const ownerClient = createThermiteClient({
      baseUrl: ctl.url,
      headers: { cookie: ownerCookie },
    });

    // 1. Fresh DB: settings.get returns resolved 3 defaults cleanly (both unfiltered and section="registries")
    const allInitial = await ownerClient.call("settings.get", {});
    assert.deepEqual(allInitial.settings.registries, {
      offlineMode: false,
      templates: { enabled: true, url: DEFAULT_SYSTEM_REGISTRIES.templates },
      plugins: { enabled: true, url: DEFAULT_SYSTEM_REGISTRIES.plugins },
      updates: { enabled: true, url: DEFAULT_SYSTEM_REGISTRIES.updates },
    });

    const regOnly = await ownerClient.call("settings.get", { section: "registries" });
    assert.deepEqual(regOnly.settings.registries, allInitial.settings.registries);

    const otherOnly = await ownerClient.call("settings.get", { section: "theme" });
    assert.equal(Object.hasOwn(otherOnly.settings, "registries"), false);

    // 2. Reject invalid URLs (embedded credentials, non-http(s), whitespace) with 400 VALIDATION_ERROR
    const badUrls = [
      "https://user:pass@mirror.example.com/examples/registry.json",
      "https://token@mirror.example.com/examples/registry.json",
      "ftp://mirror.example.com/examples/registry.json",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "https://mirror.example.com/has space.json",
    ];
    for (const badUrl of badUrls) {
      const restRes = await fetch(`${ctl.url}/v1/settings`, {
        method: "PATCH",
        headers: { "content-type": "application/json", cookie: ownerCookie },
        body: JSON.stringify({ patch: { registries: { templates: { url: badUrl } } } }),
      });
      assert.equal(restRes.status, 400, `Expected HTTP 400 for invalid URL: ${badUrl}`);
      await assert.rejects(
        () =>
          ownerClient.call("settings.update", {
            patch: { registries: { templates: { url: badUrl } } },
          }),
        (err: unknown) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
        `Expected VALIDATION_ERROR for invalid URL: ${badUrl}`,
      );
    }

    // 3. viaWebPairing rejects overriding any custom non-default registry URL (403 FORBIDDEN)
    const ownerGrant = createGrantFromProfile({
      id: "grant:owner-reg",
      label: "owner",
      profile: "owner",
      principalKind: "owner_session",
      grantedBy: "owner",
    });
    const webPairAuth = {
      principalId: "owner:webpair",
      grant: ownerGrant,
      nowMs: baseNow,
      viaWebPairing: true,
    };

    for (const key of ["templates", "plugins", "updates"] as const) {
      await assert.rejects(
        () =>
          ctl.door.execute(
            "settings.update",
            {
              patch: {
                registries: {
                  [key]: { url: `https://custom-mirror.example.com/${key}.json` },
                },
              },
            },
            webPairAuth,
          ),
        (err: unknown) => isThermiteError(err) && err.code === "FORBIDDEN",
        `viaWebPairing must block custom URL override for registries.${key}`,
      );
    }

    // viaWebPairing CAN toggle offlineMode and per-registry enabled without overriding URLs
    const pairedToggle = await ctl.door.execute(
      "settings.update",
      { patch: { registries: { offlineMode: true, updates: { enabled: false } } } },
      webPairAuth,
    );
    assert.deepEqual(pairedToggle.settings.registries, {
      offlineMode: true,
      templates: { enabled: true, url: DEFAULT_SYSTEM_REGISTRIES.templates },
      plugins: { enabled: true, url: DEFAULT_SYSTEM_REGISTRIES.plugins },
      updates: { enabled: false, url: DEFAULT_SYSTEM_REGISTRIES.updates },
    });

    // 4. Interactive owner session persists partial merged updates & custom URLs cleanly
    const customTemplatesUrl = "https://mirror.example.com/examples/registry.json";
    const updated = await ownerClient.call("settings.update", {
      patch: {
        registries: {
          offlineMode: false,
          templates: { url: customTemplatesUrl },
          plugins: { enabled: false },
        },
      },
    });
    assert.deepEqual(updated.settings.registries, {
      offlineMode: false,
      templates: { enabled: true, url: customTemplatesUrl },
      plugins: { enabled: false, url: DEFAULT_SYSTEM_REGISTRIES.plugins },
      updates: { enabled: false, url: DEFAULT_SYSTEM_REGISTRIES.updates },
    });

    // Reload via settings.get to verify durable persistence
    const reloaded = await ownerClient.call("settings.get", { section: "registries" });
    assert.deepEqual(reloaded.settings.registries, updated.settings.registries);

    // viaWebPairing CAN reset a custom URL back to the built-in default (not a custom override)
    const pairedReset = await ctl.door.execute(
      "settings.update",
      {
        patch: {
          registries: {
            templates: { url: DEFAULT_SYSTEM_REGISTRIES.templates },
          },
        },
      },
      webPairAuth,
    );
    assert.equal(
      (pairedReset.settings.registries as SystemRegistriesSettings).templates.url,
      DEFAULT_SYSTEM_REGISTRIES.templates,
    );

    // 5. Verify thermite_audit rows emitted with action = "settings.registries_updated"
    const audits = await sql<{
      action: string;
      capability: string;
      ok: boolean;
      scope: Record<string, unknown>;
    }>`
      SELECT action, capability, ok, scope
      FROM thermite_audit
      WHERE action = 'settings.registries_updated'
      ORDER BY id ASC
    `;
    assert.equal(audits.length, 3, "Expected 3 settings.registries_updated audit rows");
    for (const row of audits) {
      assert.equal(row.action, "settings.registries_updated");
      assert.equal(row.capability, "settings:write");
      assert.equal(row.ok, true);
      const scope = typeof row.scope === "string" ? JSON.parse(row.scope) : row.scope;
      assert.equal(scope.section, "registries");
      assert.ok(scope.previous && scope.next);
    }
  } finally {
    await ctl.close();
    await sql.end();
  }
});

test("createSystemRegistryClient: offlineMode and per-registry disable execute 0 fetches and return bundled fallbacks", async () => {
  const fx = await createBundledFixtureDir();
  try {
    let fetchCalls = 0;
    const mockFetch: typeof fetch = async () => {
      fetchCalls += 1;
      throw new Error("fetch must not be called when offline or disabled");
    };

    // 1. offlineMode === true -> 0 fetches across all 3 registries
    const offlineSettings = resolveSystemRegistriesSettings({ offlineMode: true });
    const offlineClient = createSystemRegistryClient({
      settings: offlineSettings,
      fetch: mockFetch,
      resolveHost: async () => [PUBLIC_IP],
      bundledPaths: { templates: fx.templatesPath, plugins: fx.pluginsPath, updates: null },
    });

    const tmplRes = await offlineClient.getTemplates();
    assert.equal(tmplRes.source, "offline");
    assert.deepEqual(tmplRes.data, BUNDLED_TEMPLATES);
    assert.equal(tmplRes.localVersion, THERMITE_VERSION);

    const plugRes = await offlineClient.getPlugins();
    assert.equal(plugRes.source, "offline");
    assert.deepEqual(plugRes.data, BUNDLED_PLUGINS);

    const updRes = await offlineClient.getUpdates();
    assert.equal(updRes.source, "offline");
    assert.equal(updRes.data, null);
    assert.equal(updRes.localVersion, THERMITE_VERSION);

    assert.equal(fetchCalls, 0, "offlineMode must execute ZERO outbound network fetches");

    // 2. Per-registry disable (offlineMode: false, plugins.enabled: false) -> 0 fetches for plugins
    const partialSettings = resolveSystemRegistriesSettings({
      offlineMode: false,
      plugins: { enabled: false },
      updates: { enabled: false },
    });
    const partialClient = createSystemRegistryClient({
      settings: partialSettings,
      fetch: mockFetch,
      resolveHost: async () => [PUBLIC_IP],
      bundledPaths: { templates: fx.templatesPath, plugins: fx.pluginsPath, updates: null },
    });

    const disabledPlug = await partialClient.getPlugins();
    assert.equal(disabledPlug.source, "bundled");
    assert.deepEqual(disabledPlug.data, BUNDLED_PLUGINS);

    const disabledUpd = await partialClient.getUpdates();
    assert.equal(disabledUpd.source, "bundled");
    assert.equal(disabledUpd.data, null);

    assert.equal(fetchCalls, 0, "Disabled registries must execute ZERO outbound network fetches");

    // 3. Default repo bundled paths load real generated examples/registry.json & plugins/registry.json offline
    const repoOfflineClient = createSystemRegistryClient({
      settings: offlineSettings,
      fetch: mockFetch,
    });
    const repoTemplates = await repoOfflineClient.getTemplates();
    assert.equal(repoTemplates.source, "offline");
    assert.ok(repoTemplates.data && repoTemplates.data.templates.length >= 1);
    assert.ok(repoTemplates.data.templates.some((t) => t.id === "matmul-cpu"));
    const repoPlugins = await repoOfflineClient.getPlugins();
    assert.equal(repoPlugins.source, "offline");
    assert.ok(repoPlugins.data && repoPlugins.data.plugins.length >= 15);
    assert.equal(fetchCalls, 0);
  } finally {
    await rm(fx.dir, { recursive: true, force: true });
  }
});

test("createSystemRegistryClient: 15m in-memory cache with HTTP If-None-Match ETag 304 revalidation (real loopback server)", async () => {
  const fx = await createBundledFixtureDir();
  let mode: "v1" | "v2" = "v1";
  const requests: Array<{ url: string; ifNoneMatch: string | undefined }> = [];

  const srv = createServer((req, res) => {
    const ifNoneMatch = req.headers["if-none-match"];
    requests.push({
      url: req.url ?? "",
      ifNoneMatch: typeof ifNoneMatch === "string" ? ifNoneMatch : undefined,
    });

    if (req.url === "/examples/registry.json") {
      const etag = mode === "v1" ? '"tmpl-v1"' : '"tmpl-v2"';
      if (ifNoneMatch === etag) {
        res.writeHead(304, { etag });
        res.end();
        return;
      }
      const body = JSON.stringify(mode === "v1" ? REMOTE_TEMPLATES_V1 : REMOTE_TEMPLATES_V2);
      res.writeHead(200, { "content-type": "application/json; charset=utf-8", etag });
      res.end(body);
      return;
    }

    if (req.url === "/releases.json") {
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        etag: '"rel-v1"',
      });
      res.end(JSON.stringify(REMOTE_RELEASES));
      return;
    }

    res.writeHead(404);
    res.end("not found");
  });

  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const { port } = srv.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    let clockMs = 1_770_200_000_000;
    const settings = resolveSystemRegistriesSettings({
      offlineMode: false,
      templates: { enabled: true, url: `${baseUrl}/examples/registry.json` },
      updates: { enabled: true, url: `${baseUrl}/releases.json` },
    });

    const client = createSystemRegistryClient({
      settings,
      allowLoopback: true,
      now: () => clockMs,
      bundledPaths: { templates: fx.templatesPath, plugins: fx.pluginsPath, updates: null },
    });

    // 1. Initial fetch -> 200 OK with ETag
    const r1 = await client.getTemplates();
    assert.equal(r1.source, "remote");
    assert.equal(r1.cached, false);
    assert.equal(r1.revalidated, false);
    assert.equal(r1.etag, '"tmpl-v1"');
    assert.deepEqual(r1.data, REMOTE_TEMPLATES_V1);
    assert.equal(requests.length, 1);
    assert.equal(requests[0]?.ifNoneMatch, undefined);

    // 2. Within 15m TTL (14m 59s later) -> served from cache with 0 network calls
    clockMs += DEFAULT_REGISTRY_CACHE_TTL_MS - 1_000;
    const r2 = await client.getTemplates();
    assert.equal(r2.source, "remote");
    assert.equal(r2.cached, true);
    assert.equal(r2.revalidated, false);
    assert.deepEqual(r2.data, REMOTE_TEMPLATES_V1);
    assert.equal(requests.length, 1, "Cache hit inside 15m TTL must make 0 fetches");

    // 3. After 15m TTL expires -> sends If-None-Match, gets 304 Not Modified, refreshes TTL
    clockMs += 1_000;
    const r3 = await client.getTemplates();
    assert.equal(r3.source, "remote");
    assert.equal(r3.cached, true);
    assert.equal(r3.revalidated, true);
    assert.equal(r3.etag, '"tmpl-v1"');
    assert.deepEqual(r3.data, REMOTE_TEMPLATES_V1);
    assert.equal(requests.length, 2);
    assert.equal(requests[1]?.ifNoneMatch, '"tmpl-v1"');

    // 4. 10m after 304 refresh -> still fresh from refreshed TTL (0 fetches)
    clockMs += 10 * 60 * 1000;
    const r4 = await client.getTemplates();
    assert.equal(r4.cached, true);
    assert.equal(r4.revalidated, false);
    assert.equal(requests.length, 2, "Refreshed 304 TTL must avoid fetches for another 15m");

    // 5. After refreshed TTL expires & server advances to v2 -> 200 OK updates cache
    mode = "v2";
    clockMs += 5 * 60 * 1000;
    const r5 = await client.getTemplates();
    assert.equal(r5.source, "remote");
    assert.equal(r5.cached, false);
    assert.equal(r5.revalidated, false);
    assert.equal(r5.etag, '"tmpl-v2"');
    assert.deepEqual(r5.data, REMOTE_TEMPLATES_V2);
    assert.equal(requests.length, 3);
    assert.equal(requests[2]?.ifNoneMatch, '"tmpl-v1"');

    // 6. Updates registry fetches valid ReleasesRegistryV1
    const rel = await client.getUpdates();
    assert.equal(rel.source, "remote");
    assert.deepEqual(rel.data, REMOTE_RELEASES);
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    await rm(fx.dir, { recursive: true, force: true });
  }
});

test("createSystemRegistryClient: enforces SSRF checks (metadata, loopback, DNS rebinding, redirects) with 0 fetches and graceful bundled fallback", async () => {
  const fx = await createBundledFixtureDir();
  try {
    // Unit checks on loopback classifier & assertSafeRegistryUrl
    assert.equal(isLoopbackRegistryHost("127.0.0.1"), true);
    assert.equal(isLoopbackRegistryHost(ALT_LOOPBACK_IP), true);
    assert.equal(isLoopbackRegistryHost("localhost"), true);
    assert.equal(isLoopbackRegistryHost("sub.localhost"), true);
    assert.equal(isLoopbackRegistryHost("::1"), true);
    assert.equal(isLoopbackRegistryHost("[::1]"), true);
    assert.equal(isLoopbackRegistryHost("::ffff:127.0.0.1"), true);
    assert.equal(isLoopbackRegistryHost(PUBLIC_IP), false);

    const blockedUrls = [
      `http://${IMDS_IP}/latest/meta-data/`,
      `https://${IMDS_IP}/registry.json`,
      "https://metadata.google.internal/computeMetadata/v1/",
      "https://[fd00:ec2::254]/registry.json",
      "https://0.0.0.0/registry.json",
      "http://127.0.0.1:8800/registry.json",
      "https://localhost/registry.json",
      "https://[::1]/registry.json",
      "https://[::ffff:127.0.0.1]/registry.json",
      "http://mirror.example.com/registry.json",
    ];
    for (const url of blockedUrls) {
      await assert.rejects(
        () => assertSafeRegistryUrl(url, { resolveHost: async () => [PUBLIC_IP] }),
        (err: unknown) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
        `Expected SSRF rejection for ${url}`,
      );
    }

    // DNS rebinding to metadata or loopback IP is blocked
    await assert.rejects(
      () =>
        assertSafeRegistryUrl("https://rebind.example.com/registry.json", {
          resolveHost: async () => [IMDS_IP],
        }),
      (err: unknown) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
    );
    await assert.rejects(
      () =>
        assertSafeRegistryUrl("https://rebind-loop.example.com/registry.json", {
          resolveHost: async () => ["127.0.0.1"],
        }),
      (err: unknown) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
    );

    // Client blocks SSRF before fetch() is ever invoked and falls back to bundled JSON cleanly
    let fetchCalls = 0;
    const client = createSystemRegistryClient({
      fetch: async () => {
        fetchCalls += 1;
        return new Response("should not execute", { status: 200 });
      },
      resolveHost: async (host) => (host === "rebind.example.com" ? [IMDS_IP] : [PUBLIC_IP]),
      bundledPaths: { templates: fx.templatesPath, plugins: fx.pluginsPath, updates: null },
    });

    const ssrfMeta = await client.getTemplates({
      settings: resolveSystemRegistriesSettings({
        templates: { enabled: true, url: `https://${IMDS_IP}/examples/registry.json` },
      }),
    });
    assert.equal(ssrfMeta.source, "bundled");
    assert.deepEqual(ssrfMeta.data, BUNDLED_TEMPLATES);
    assert.match(ssrfMeta.error ?? "", /Blocked metadata\/reserved/i);

    const ssrfLoopback = await client.getTemplates({
      settings: resolveSystemRegistriesSettings({
        templates: { enabled: true, url: "http://127.0.0.1:9999/examples/registry.json" },
      }),
    });
    assert.equal(ssrfLoopback.source, "bundled");
    assert.deepEqual(ssrfLoopback.data, BUNDLED_TEMPLATES);
    assert.match(ssrfLoopback.error ?? "", /Blocked loopback/i);

    const ssrfRebind = await client.getPlugins({
      settings: resolveSystemRegistriesSettings({
        plugins: { enabled: true, url: "https://rebind.example.com/plugins/registry.json" },
      }),
    });
    assert.equal(ssrfRebind.source, "bundled");
    assert.deepEqual(ssrfRebind.data, BUNDLED_PLUGINS);
    assert.match(ssrfRebind.error ?? "", /Blocked metadata\/reserved/i);

    assert.equal(fetchCalls, 0, "SSRF-blocked URLs must execute ZERO fetch() calls");
  } finally {
    await rm(fx.dir, { recursive: true, force: true });
  }
});

test("createSystemRegistryClient: falls back gracefully to bundled JSON on HTTP 500, network error, redirect, invalid JSON, and schema mismatch", async () => {
  const fx = await createBundledFixtureDir();
  try {
    let behavior: "http500" | "network" | "redirect" | "badJson" | "badSchema" = "http500";

    const client = createSystemRegistryClient({
      resolveHost: async () => [PUBLIC_IP],
      bundledPaths: { templates: fx.templatesPath, plugins: fx.pluginsPath, updates: null },
      fetch: async () => {
        if (behavior === "http500") {
          return new Response("upstream failure", { status: 500 });
        }
        if (behavior === "network") {
          throw new Error("ECONNREFUSED");
        }
        if (behavior === "redirect") {
          return new Response(null, {
            status: 302,
            headers: { location: `https://${IMDS_IP}/latest/meta-data` },
          });
        }
        if (behavior === "badJson") {
          return new Response("{not valid json", {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({ schemaVersion: 99, generatedAt: "2026-12-07T00:00:00Z", templates: [] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    behavior = "http500";
    const r500 = await client.getTemplates();
    assert.equal(r500.source, "bundled");
    assert.deepEqual(r500.data, BUNDLED_TEMPLATES);
    assert.match(r500.error ?? "", /HTTP 500/);

    behavior = "network";
    const rNet = await client.getPlugins();
    assert.equal(rNet.source, "bundled");
    assert.deepEqual(rNet.data, BUNDLED_PLUGINS);
    assert.match(rNet.error ?? "", /ECONNREFUSED/);

    const rUpd = await client.getUpdates();
    assert.equal(rUpd.source, "bundled");
    assert.equal(rUpd.data, null);
    assert.equal(rUpd.localVersion, THERMITE_VERSION);
    assert.match(rUpd.error ?? "", /ECONNREFUSED/);

    behavior = "redirect";
    const rRedir = await client.getTemplates();
    assert.equal(rRedir.source, "bundled");
    assert.deepEqual(rRedir.data, BUNDLED_TEMPLATES);
    assert.match(rRedir.error ?? "", /Blocked redirect/i);

    behavior = "badJson";
    const rJson = await client.getTemplates();
    assert.equal(rJson.source, "bundled");
    assert.deepEqual(rJson.data, BUNDLED_TEMPLATES);
    assert.ok(rJson.error);

    behavior = "badSchema";
    const rSchema = await client.getTemplates();
    assert.equal(rSchema.source, "bundled");
    assert.deepEqual(rSchema.data, BUNDLED_TEMPLATES);
    assert.match(rSchema.error ?? "", /schema validation/i);
  } finally {
    await rm(fx.dir, { recursive: true, force: true });
  }
});
