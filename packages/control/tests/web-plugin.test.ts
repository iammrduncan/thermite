import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { createDoorExecutor, type DoorAuth } from "@thermite/core/api";
import { isThermiteError } from "@thermite/core/errors";
import {
  CampaignExtensionOverrideSchema,
  createPluginHost,
  MAX_EXTENSION_TOOL_OUTPUT_BYTES,
  parsePluginManifest,
} from "@thermite/core/plugin";
import { createGrantFromProfile, type PolicyGrant } from "@thermite/core/policy";
import { utf8ByteLength } from "@thermite/core/telemetry";
import { bootstrapOwner, createGrantToken, loginOwner } from "../src/auth/index.ts";
import { createRestHandler } from "../src/door/rest.ts";
import {
  createWebPlugin,
  htmlToMarkdown,
  redactWebSecrets,
  WEB_DATA_NOTICE,
  WEB_PLUGIN_DEFAULTS,
  WEB_PLUGIN_MANIFEST,
  WEB_PROVIDER_CATALOG,
  WEB_PROVIDER_IDS,
  type WebProviderId,
} from "../src/plugins/web/src/index.ts";
import { registerWebUi } from "../src/plugins/web/ui/client.mjs";
import { createPluginSql, migrateControlDb } from "../src/record/index.ts";
import { createSecretsStore } from "../src/secrets.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

const ip4 = (...octets: number[]) => octets.join(".");
const PUBLIC_V4 = ip4(93, 184, 216, 34);
const PRIVATE_10 = ip4(10, 0, 0, 5);
const PRIVATE_172 = ip4(172, 16, 4, 2);
const PRIVATE_192 = ip4(192, 168, 1, 20);
const METADATA_V4 = ip4(169, 254, 169, 254);
const NOW_MS = 1_750_000_000_000;

function makeAuth(
  profile: "owner" | "autonomous_delegate" | "operator" | "viewer",
  opts?: { viaWebPairing?: boolean; callerKind?: "run_worker" | "run_advisor" },
): DoorAuth {
  const grant: PolicyGrant = createGrantFromProfile({
    id: `session:${profile}-web-test`,
    label: profile,
    principalKind: profile === "owner" ? "owner_session" : "delegated_agent",
    profile,
    grantedBy: "owner",
  });
  return {
    principalId: `${profile}:alice`,
    grant,
    nowMs: NOW_MS,
    ...(opts?.viaWebPairing ? { viaWebPairing: true } : {}),
    ...(opts?.callerKind ? { callerKind: opts.callerKind } : {}),
  };
}

const OWNER_AUTH = makeAuth("owner");

type RecordedReq = Readonly<{
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
}>;

async function createWebHarness(opts?: {
  fetch?: typeof fetch;
  resolveHost?: (host: string) => Promise<readonly string[]>;
  isOfflineMode?: () => boolean;
}) {
  const dir = await mkdtemp(join(tmpdir(), "thermite-web-plugin-"));
  const baseSql = await createTestPgSql();
  await migrateControlDb(baseSql);
  const pluginSql = await createPluginSql(baseSql, "web");
  const secrets = await createSecretsStore(baseSql, join(dir, "secret.key"));

  const door = createDoorExecutor({
    handlers: {},
    installedPluginPrefixes: ["web"],
  });
  const host = createPluginHost({
    thermiteVersion: "1.0.0",
    isOfflineMode: opts?.isOfflineMode ?? (() => false),
    callAction: (name, input, grant) =>
      door.execute(name, input, { principalId: "plugin:web", grant, nowMs: NOW_MS }),
    registerPluginActions: (p, b) => door.registerPluginActions(p, b),
    unregisterPluginActions: (p) => door.unregisterPluginActions(p),
  });

  const plugin = createWebPlugin({
    fetch: opts?.fetch,
    resolveHost: opts?.resolveHost ?? (async () => [PUBLIC_V4]),
    now: () => NOW_MS,
  });

  await host.load({
    manifest: plugin.manifest,
    setup: plugin.setup,
    sql: pluginSql,
    secrets: secrets.forPlugin("web"),
  });

  return {
    baseSql,
    pluginSql,
    secrets,
    door,
    host,
    plugin,
    cleanup: async () => {
      await host.unload("web").catch(() => undefined);
      await baseSql.end();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

async function configureProvider(
  host: ReturnType<typeof createPluginHost>,
  providerId: WebProviderId,
  body: Record<string, unknown>,
) {
  const route = host.routes.get("POST /v1/plugins/web/providers/:providerId/configure");
  assert.ok(route, "configure route must be registered");
  const res = await route.handler({
    method: "POST",
    path: `/v1/plugins/web/providers/${providerId}/configure`,
    params: { providerId },
    headers: {},
    query: {},
    signal: new AbortController().signal,
    auth: { principalId: "owner:alice", authMethod: "owner_session", viaWebPairing: false },
    body,
  });
  assert.equal(res.status, 200);
  return res.body as Record<string, unknown>;
}

describe("Bundled web plugin: manifest, schema isolation & privacy-strict defaults", () => {
  test("manifest declares bundled default-on disableable metadata and creates tables strictly in plugin_web schema", async () => {
    const ext = WEB_PLUGIN_MANIFEST.extensions["com.usethermite"];
    assert.equal(WEB_PLUGIN_MANIFEST.name, "web");
    assert.equal(WEB_PLUGIN_MANIFEST.version, "1.0.0");
    assert.equal(WEB_PLUGIN_DEFAULTS.bundled, true);
    assert.equal(WEB_PLUGIN_DEFAULTS.defaultEnabled, true);
    assert.equal(WEB_PLUGIN_DEFAULTS.core, false);
    assert.equal(ext.defaultEnabled, true);
    assert.equal(ext.core, false);
    assert.equal(ext.uiEntry, "/v1/plugins/web/ui.js");
    assert.deepEqual(ext.uiSlots, ["setup.section", "campaign.advanced.section"]);
    assert.ok(parsePluginManifest(WEB_PLUGIN_MANIFEST));
    assert.equal(WEB_PROVIDER_CATALOG.length, 18);
    assert.equal(WEB_PROVIDER_IDS.length, 18);

    const h = await createWebHarness();
    try {
      // Tables live strictly inside plugin_web schema (0 core tables added)
      const schemaRows = await h.baseSql<{ table_schema: string; table_name: string }>`
        SELECT table_schema, table_name
          FROM information_schema.tables
         WHERE table_name IN ('web_providers', 'web_settings')
         ORDER BY table_name
      `;
      assert.deepEqual(schemaRows, [
        { table_schema: "plugin_web", table_name: "web_providers" },
        { table_schema: "plugin_web", table_name: "web_settings" },
      ]);

      // Privacy-strict zero-key defaults: Direct Fetch ON, Parallel Free OFF, break-glass OFF
      const status = (await h.door.execute("web.status", {}, OWNER_AUTH)) as Record<
        string,
        unknown
      >;
      assert.equal(status.enabled, true);
      assert.equal(status.offlineMode, false);
      assert.equal(status.parallelFreeEnabled, false);
      assert.equal(status.allowNonAirGappedWorkers, false);
      assert.equal(status.maxCallsPerTurn, 20);
      assert.equal(status.providerCount, 18);
      assert.deepEqual(status.activeSearchProviders, []);
      assert.deepEqual(status.activeFetchProviders, ["direct"]);

      // Unload cleanly removes all actions, routes, and agent extensions
      await h.host.unload("web");
      assert.equal(h.host.actions.size, 0);
      assert.equal(h.host.routes.size, 0);
      assert.equal(h.host.agentExtensions.size, 0);

      // Re-load is strictly idempotent and preserves persisted state
      await h.host.load({
        manifest: h.plugin.manifest,
        setup: h.plugin.setup,
        sql: h.pluginSql,
        secrets: h.secrets.forPlugin("web"),
      });
      const listed = (await h.door.execute("web.providers_list", {}, OWNER_AUTH)) as {
        providers: Array<{ id: string; enabled: boolean }>;
      };
      assert.equal(listed.providers.length, 18);
      assert.equal(listed.providers.find((p) => p.id === "direct")?.enabled, true);
      assert.equal(listed.providers.find((p) => p.id === "parallel-free")?.enabled, false);
    } finally {
      await h.cleanup();
    }
  });
});

describe("All 18 provider adapters: verified endpoints, auth headers & secret redaction", () => {
  test("dispatches exact verified endpoints and auth headers across all 18 backends and redacts SerpApi query param", async () => {
    const recorded: RecordedReq[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers: Record<string, string> = {};
      if (init?.headers) {
        for (const [k, v] of new Headers(init.headers).entries()) {
          headers[k.toLowerCase()] = v;
        }
      }
      const body = typeof init?.body === "string" ? init.body : "";
      recorded.push({ url, method: init?.method ?? "GET", headers, body });

      // Firecrawl Local health
      if (url.endsWith("/health")) {
        return new Response(JSON.stringify({ status: "ok" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      // Parallel Free Streamable HTTP MCP (test SSE text/event-stream framing!)
      if (url === "https://mcp.parallel.ai/mcp") {
        const rpc = JSON.parse(body) as { params?: { name?: string } };
        const payload =
          rpc.params?.name === "web_fetch"
            ? {
                jsonrpc: "2.0",
                id: 1,
                result: {
                  structuredContent: {
                    results: [
                      {
                        url: "https://docs.example.org/p",
                        title: "Parallel Doc",
                        full_content: "# Parallel MD",
                      },
                    ],
                  },
                },
              }
            : {
                jsonrpc: "2.0",
                id: 1,
                result: {
                  structuredContent: {
                    results: [
                      {
                        title: "Parallel Hit",
                        url: "https://docs.example.org/p",
                        excerpts: ["fast snippet"],
                      },
                    ],
                  },
                },
              };
        return new Response(`event: message\ndata: ${JSON.stringify(payload)}\n\n`, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      // Direct fetch HTML target
      if (url === "https://docs.example.org/direct-page") {
        return new Response(
          `<!doctype html><html><head><title>CUDA &amp; PTX Guide</title></head><body><nav>Menu</nav><main><h1>Tensor Cores</h1><pre><code class="language-cuda">mma.sync.aligned.m16n8k16();</code></pre><table><tr><th>Op</th><th>Cycles</th></tr><tr><td>wgmma</td><td>16</td></tr></table><p>See <a href="/ref">reference</a>.</p></main><footer>Footer</footer></body></html>`,
          { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
        );
      }
      // Firecrawl Cloud + Local /v2/scrape & /v2/search
      if (url.includes("firecrawl.dev") || url.startsWith("http://127.0.0.1:3002")) {
        if (url.includes("/v2/scrape")) {
          return new Response(
            JSON.stringify({
              success: true,
              data: {
                markdown: "# Firecrawl MD",
                metadata: { title: "FC Page", sourceURL: "https://docs.example.org/fc" },
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/v2/search")) {
          return new Response(
            JSON.stringify({
              success: true,
              data: [
                { title: "FC Hit", url: "https://docs.example.org/fc", description: "fc desc" },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
      }
      // Keiro search / extract / deep
      if (url.includes("keirolabs.cloud")) {
        if (url.endsWith("/api/v2/deep")) {
          return new Response(
            JSON.stringify({
              report: "Keiro deep synthesis on Hopper FP8.",
              sources: [
                {
                  title: "Hopper Paper",
                  url: "https://docs.example.org/hopper",
                  snippet: "E4M3 scaling",
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.endsWith("/api/v2/extract")) {
          return new Response(
            JSON.stringify({
              results: [
                { title: "Keiro Doc", url: "https://docs.example.org/k", markdown: "# Keiro MD" },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            results: [
              { title: "Keiro Hit", url: "https://docs.example.org/k", snippet: "keiro snip" },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      // Exa
      if (url.includes("api.exa.ai")) {
        if (url.endsWith("/contents")) {
          return new Response(
            JSON.stringify({
              results: [
                { title: "Exa Doc", url: "https://docs.example.org/exa", text: "# Exa Text" },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            results: [
              {
                title: "Exa Hit",
                url: "https://docs.example.org/exa",
                highlights: ["exa highlight"],
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      // Brave
      if (url.includes("api.search.brave.com")) {
        return new Response(
          JSON.stringify({
            web: {
              results: [
                {
                  title: "Brave Hit",
                  url: "https://docs.example.org/b",
                  description: "brave desc",
                },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      // Jina search & reader
      if (url.startsWith("https://s.jina.ai/")) {
        return new Response(
          JSON.stringify({
            data: [
              { title: "Jina Hit", url: "https://docs.example.org/j", description: "jina desc" },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.startsWith("https://r.jina.ai/")) {
        return new Response(
          JSON.stringify({
            data: { title: "Jina Doc", url: "https://docs.example.org/j", content: "# Jina MD" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      // Serper
      if (url.includes("google.serper.dev")) {
        return new Response(
          JSON.stringify({
            organic: [
              { title: "Serper Hit", link: "https://docs.example.org/sp", snippet: "serper snip" },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      // SerpApi
      if (url.includes("serpapi.com")) {
        return new Response(
          JSON.stringify({
            organic_results: [
              {
                title: "SerpApi Hit",
                link: "https://docs.example.org/sa",
                snippet: "serpapi snip",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      // You.com
      if (url.includes("api.ydc-index.io")) {
        return new Response(
          JSON.stringify({
            hits: [{ title: "You Hit", url: "https://docs.example.org/y", snippets: ["you snip"] }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      // Kagi
      if (url.includes("kagi.com")) {
        return new Response(
          JSON.stringify({
            data: [
              { t: 0, title: "Kagi Hit", url: "https://docs.example.org/kg", snippet: "kagi snip" },
              { t: 1, list: ["related"] },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      // Linkup fetch
      if (url.includes("api.linkup.so/v1/fetch")) {
        return new Response(
          JSON.stringify({
            title: "Linkup Doc",
            url: "https://docs.example.org/lu",
            markdown: "# Linkup MD",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      // Default JSON envelope for Tavily, Perplexity, Parallel API, Linkup search, Valyu, SearXNG
      return new Response(
        JSON.stringify({
          results: [
            {
              title: "Generic Hit",
              url: "https://docs.example.org/g",
              content: "# Generic Content",
              raw_content: "# Generic Raw",
              full_content: "# Generic Full",
              snippet: "generic snip",
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const h = await createWebHarness({ fetch: mockFetch });
    try {
      // 1. Direct Fetch (HTML -> Markdown preserving headings, fenced code, table, links, stripping nav/footer)
      const directOut = (await h.door.execute(
        "web.fetch",
        { url: "https://docs.example.org/direct-page", provider: "direct" },
        OWNER_AUTH,
      )) as { providerUsed: string; title: string; markdown: string; notice: string };
      assert.equal(directOut.providerUsed, "direct");
      assert.equal(directOut.title, "CUDA & PTX Guide");
      assert.equal(directOut.notice, WEB_DATA_NOTICE);
      assert.ok(directOut.markdown.includes("# Tensor Cores"));
      assert.ok(directOut.markdown.includes("```cuda\nmma.sync.aligned.m16n8k16();\n```"));
      assert.ok(directOut.markdown.includes("| Op | Cycles |"));
      assert.ok(directOut.markdown.includes("[reference](https://docs.example.org/ref)"));
      assert.ok(!directOut.markdown.includes("Menu"));
      assert.ok(!directOut.markdown.includes("Footer"));

      // 2. Parallel Free MCP (1-click opt-in)
      await configureProvider(h.host, "parallel-free", { enabled: true });
      recorded.length = 0;
      const pfSearch = (await h.door.execute(
        "web.search",
        { query: "hopper fp8", provider: "parallel-free" },
        OWNER_AUTH,
      )) as { providerUsed: string; results: Array<{ title: string }> };
      assert.equal(pfSearch.providerUsed, "parallel-free");
      assert.equal(pfSearch.results[0]?.title, "Parallel Hit");
      assert.equal(recorded[0]?.url, "https://mcp.parallel.ai/mcp");
      assert.equal(recorded[0]?.headers.authorization, undefined);

      // 3. Configure and verify every remaining API-key and self-hosted provider (all 16 others!)
      const searchChecks: ReadonlyArray<{
        id: WebProviderId;
        secret?: string;
        baseUrl?: string;
        options?: Record<string, unknown>;
        expectUrlIncludes: string;
        expectHeader?: readonly [string, string];
        expectQueryIncludes?: string;
      }> = [
        {
          id: "keiro",
          secret: "keiro_test_token_1111",
          expectUrlIncludes: "https://api.keirolabs.cloud/api/v2/search/lite",
          expectHeader: ["authorization", "Bearer keiro_test_token_1111"],
        },
        {
          id: "exa",
          secret: "exa_test_key_2222",
          expectUrlIncludes: "https://api.exa.ai/search",
          expectHeader: ["x-api-key", "exa_test_key_2222"],
        },
        {
          id: "firecrawl",
          secret: "fc_test_key_3333",
          expectUrlIncludes: "https://api.firecrawl.dev/v2/search",
          expectHeader: ["authorization", "Bearer fc_test_key_3333"],
        },
        {
          id: "firecrawl-local",
          secret: "local_fc_bearer_4444",
          baseUrl: "http://127.0.0.1:3002",
          options: { enableSearch: true },
          expectUrlIncludes: "http://127.0.0.1:3002/v2/search",
          expectHeader: ["authorization", "Bearer local_fc_bearer_4444"],
        },
        {
          id: "tavily",
          secret: "tvly_test_key_5555",
          expectUrlIncludes: "https://api.tavily.com/search",
          expectHeader: ["authorization", "Bearer tvly_test_key_5555"],
        },
        {
          id: "brave",
          secret: "brv_test_key_6666",
          expectUrlIncludes: "https://api.search.brave.com/res/v1/web/search",
          expectHeader: ["x-subscription-token", "brv_test_key_6666"],
        },
        {
          id: "perplexity",
          secret: "pplx_test_key_7777",
          expectUrlIncludes: "https://api.perplexity.ai/search",
          expectHeader: ["authorization", "Bearer pplx_test_key_7777"],
        },
        {
          id: "parallel",
          secret: "pak_test_key_8888",
          expectUrlIncludes: "https://api.parallel.ai/v1/search",
          expectHeader: ["x-api-key", "pak_test_key_8888"],
        },
        {
          id: "jina",
          secret: "jina_test_key_9999",
          expectUrlIncludes: "https://s.jina.ai/test%20query",
          expectHeader: ["authorization", "Bearer jina_test_key_9999"],
        },
        {
          id: "linkup",
          secret: "lnk_test_key_1010",
          expectUrlIncludes: "https://api.linkup.so/v1/search",
          expectHeader: ["authorization", "Bearer lnk_test_key_1010"],
        },
        {
          id: "serper",
          secret: "srp_test_key_1212",
          expectUrlIncludes: "https://google.serper.dev/search",
          expectHeader: ["x-api-key", "srp_test_key_1212"],
        },
        {
          id: "serpapi",
          secret: "serpapi_secret_1313",
          expectUrlIncludes: "https://serpapi.com/search.json",
          expectQueryIncludes: "api_key=serpapi_secret_1313",
        },
        {
          id: "you",
          secret: "you_test_key_1414",
          expectUrlIncludes: "https://api.ydc-index.io/search",
          expectHeader: ["x-api-key", "you_test_key_1414"],
        },
        {
          id: "kagi",
          secret: "kagi_test_key_1515",
          expectUrlIncludes: "https://kagi.com/api/v0/search",
          expectHeader: ["authorization", "Bot kagi_test_key_1515"],
        },
        {
          id: "valyu",
          secret: "val_test_key_1616",
          expectUrlIncludes: "https://api.valyu.ai/v1/search",
          expectHeader: ["x-api-key", "val_test_key_1616"],
        },
        {
          id: "searxng",
          secret: "sxng_bearer_1717",
          baseUrl: "http://127.0.0.1:8888",
          expectUrlIncludes: "http://127.0.0.1:8888/search",
          expectHeader: ["authorization", "Bearer sxng_bearer_1717"],
          expectQueryIncludes: "format=json",
        },
      ];

      for (const spec of searchChecks) {
        await configureProvider(h.host, spec.id, {
          enabled: true,
          ...(spec.secret ? { apiKey: spec.secret } : {}),
          ...(spec.baseUrl ? { baseUrl: spec.baseUrl } : {}),
          ...(spec.options ? { options: spec.options } : {}),
        });
        recorded.length = 0;
        const out = (await h.door.execute(
          "web.search",
          { query: "test query", count: 2, provider: spec.id },
          OWNER_AUTH,
        )) as { providerUsed: string; results: Array<{ title: string }> };
        assert.equal(out.providerUsed, spec.id, `Expected providerUsed=${spec.id}`);
        assert.ok(out.results.length >= 1, `Expected >= 1 hit from ${spec.id}`);
        const req: RecordedReq | undefined = recorded[0];
        assert.ok(req, `Expected HTTP request for ${spec.id}`);
        assert.ok(
          req.url.includes(spec.expectUrlIncludes),
          `${spec.id}: expected URL "${req.url}" to include "${spec.expectUrlIncludes}"`,
        );
        if (spec.expectHeader) {
          assert.equal(
            req.headers[spec.expectHeader[0]],
            spec.expectHeader[1],
            `${spec.id}: header ${spec.expectHeader[0]} mismatch`,
          );
        }
        if (spec.expectQueryIncludes) {
          assert.ok(
            req.url.includes(spec.expectQueryIncludes),
            `${spec.id}: expected query "${spec.expectQueryIncludes}" in "${req.url}"`,
          );
        }
      }

      // Verify fetch adapters on extract-capable providers
      for (const fetchId of [
        "firecrawl-local",
        "firecrawl",
        "keiro",
        "exa",
        "tavily",
        "parallel",
        "parallel-free",
        "jina",
        "linkup",
        "valyu",
      ] as const) {
        const res = (await h.door.execute(
          "web.fetch",
          { url: "https://docs.example.org/spec", provider: fetchId },
          OWNER_AUTH,
        )) as { providerUsed: string; markdown: string };
        assert.equal(res.providerUsed, fetchId);
        assert.ok(res.markdown.length > 0);
      }

      // Verify Firecrawl Local /health probe via owner /test route
      recorded.length = 0;
      const testRoute = h.host.routes.get("POST /v1/plugins/web/providers/:providerId/test");
      assert.ok(testRoute);
      const localTest = await testRoute.handler({
        method: "POST",
        path: "/v1/plugins/web/providers/firecrawl-local/test",
        params: { providerId: "firecrawl-local" },
        headers: {},
        query: {},
        signal: new AbortController().signal,
        auth: { principalId: "owner:alice", authMethod: "owner_session", viaWebPairing: false },
        body: {},
      });
      assert.equal(localTest.status, 200);
      assert.equal((localTest.body as { ok: boolean }).ok, true);
      assert.equal(recorded[0]?.url, "http://127.0.0.1:3002/health");
      assert.equal(recorded[0]?.headers.authorization, "Bearer local_fc_bearer_4444");

      // Verify NO raw secrets appear in web.providers_list!
      const listJson = JSON.stringify(await h.door.execute("web.providers_list", {}, OWNER_AUTH));
      for (const spec of searchChecks) {
        if (spec.secret) {
          assert.ok(!listJson.includes(spec.secret), `Raw secret for ${spec.id} leaked in list!`);
        }
      }

      // Verify baseUrl exfiltration guard when testing with stored credentials
      await assert.rejects(
        async () =>
          testRoute.handler({
            method: "POST",
            path: "/v1/plugins/web/providers/exa/test",
            params: { providerId: "exa" },
            headers: {},
            query: {},
            signal: new AbortController().signal,
            auth: { principalId: "owner:alice", authMethod: "owner_session", viaWebPairing: false },
            body: { baseUrl: "https://evil.example.org" },
          }),
        (err: unknown) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
      );

      // Verify Keiro native deep research path
      const deep = (await h.door.execute(
        "web.research",
        { question: "How does Hopper FP8 scaling work?" },
        OWNER_AUTH,
      )) as { modeUsed: string; providerUsed: string; synthesis?: string; sources: unknown[] };
      assert.equal(deep.modeUsed, "native_deep");
      assert.equal(deep.providerUsed, "keiro");
      assert.ok(deep.synthesis?.includes("Keiro deep synthesis"));
      assert.equal(deep.sources.length, 1);
    } finally {
      await h.cleanup();
    }
  });

  test("redacts SerpApi api_key query param and arbitrary keys from errors and fallbackAttempts", async () => {
    const serpSecret = "serpapi_raw_hex_998877665544";
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("serpapi.com")) {
        throw new Error(`Fetch failed for ${url}`);
      }
      return new Response(
        JSON.stringify({
          results: [{ title: "Fallback Hit", url: "https://docs.example.org/fb", snippet: "ok" }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const h = await createWebHarness({ fetch: mockFetch });
    try {
      await configureProvider(h.host, "serpapi", { enabled: true, apiKey: serpSecret });
      await configureProvider(h.host, "exa", { enabled: true, apiKey: "exa_fallback_key_1234" });

      const out = (await h.door.execute("web.search", { query: "redaction test" }, OWNER_AUTH)) as {
        providerUsed: string;
        fallbackAttempts: Array<{ providerId: string; error: string }>;
      };
      assert.equal(out.providerUsed, "exa");
      assert.equal(out.fallbackAttempts.length, 1);
      assert.equal(out.fallbackAttempts[0]?.providerId, "serpapi");
      assert.ok(!out.fallbackAttempts[0]?.error.includes(serpSecret));
      assert.ok(out.fallbackAttempts[0]?.error.includes("api_key=[REDACTED]"));

      // Direct helper check too
      const red = redactWebSecrets(
        `GET https://serpapi.com/search.json?q=test&api_key=${serpSecret} Authorization: Bot kagi_raw_secret_xyz`,
        [serpSecret],
      );
      assert.ok(!red.includes(serpSecret));
      assert.ok(!red.includes("kagi_raw_secret_xyz"));
      assert.ok(red.includes("api_key=[REDACTED]"));
      assert.ok(red.includes("Bot [REDACTED]"));
    } finally {
      await h.cleanup();
    }
  });
});

describe("Failover chains, Firecrawl Local priority/fallback, and web_research fan-out", () => {
  test("Search fails over on 429/503; Fetch prioritizes healthy firecrawl-local ahead of direct and falls back cleanly when unreachable", async () => {
    let firecrawlLocalDown = false;
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("api.exa.ai/search")) {
        return new Response("rate limited", { status: 429 });
      }
      if (url.includes("api.tavily.com/search")) {
        return new Response("bad gateway", { status: 503 });
      }
      if (url.includes("api.search.brave.com")) {
        return new Response(
          JSON.stringify({
            web: {
              results: [
                { title: "Paper 1", url: "https://arxiv.org/abs/2407.08608", description: "FA3" },
                {
                  title: "Duplicate Paper 1",
                  url: "https://arxiv.org/abs/2407.08608#top",
                  description: "dup",
                },
                {
                  title: "Loopback Trap",
                  url: "http://127.0.0.1:8800/v1/health",
                  description: "ssrf",
                },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.startsWith("http://127.0.0.1:3002/v2/scrape")) {
        if (firecrawlLocalDown) {
          throw new Error("connect ECONNREFUSED 127.0.0.1:3002");
        }
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              markdown: "# Rendered by Firecrawl Local",
              metadata: { title: "Local FC Title" },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.startsWith("https://arxiv.org/")) {
        return new Response(
          "<html><head><title>FA3 Direct</title></head><body><main><h1>FlashAttention-3</h1><p>Direct fallback content.</p></main></body></html>",
          {
            status: 200,
            headers: { "content-type": "text/html" },
          },
        );
      }
      return new Response("not found", { status: 404 });
    };

    const h = await createWebHarness({ fetch: mockFetch });
    try {
      await configureProvider(h.host, "exa", { enabled: true, apiKey: "exa_key_1" });
      await configureProvider(h.host, "tavily", { enabled: true, apiKey: "tavily_key_2" });
      await configureProvider(h.host, "brave", { enabled: true, apiKey: "brave_key_3" });
      await configureProvider(h.host, "firecrawl-local", {
        enabled: true,
        baseUrl: "http://127.0.0.1:3002",
      });

      // 1. Search chain: exa (429) -> tavily (503) -> brave (200)
      const searchOut = (await h.door.execute(
        "web.search",
        { query: "flashattention 3" },
        OWNER_AUTH,
      )) as {
        providerUsed: string;
        fallbackAttempts: Array<{ providerId: string; status?: number }>;
      };
      assert.equal(searchOut.providerUsed, "brave");
      assert.equal(searchOut.fallbackAttempts.length, 2);
      assert.equal(searchOut.fallbackAttempts[0]?.providerId, "exa");
      assert.equal(searchOut.fallbackAttempts[0]?.status, 429);
      assert.equal(searchOut.fallbackAttempts[1]?.providerId, "tavily");
      assert.equal(searchOut.fallbackAttempts[1]?.status, 503);

      // 2. Fetch chain: firecrawl-local is prioritized ahead of direct when healthy
      const fetchLocal = (await h.door.execute(
        "web.fetch",
        { url: "https://arxiv.org/abs/2407.08608" },
        OWNER_AUTH,
      )) as { providerUsed: string; markdown: string };
      assert.equal(fetchLocal.providerUsed, "firecrawl-local");
      assert.ok(fetchLocal.markdown.includes("Rendered by Firecrawl Local"));

      // 3. When firecrawl-local becomes unreachable -> automatic fallback to built-in direct!
      firecrawlLocalDown = true;
      const fetchFallback = (await h.door.execute(
        "web.fetch",
        { url: "https://arxiv.org/abs/2407.08608" },
        OWNER_AUTH,
      )) as {
        providerUsed: string;
        markdown: string;
        fallbackAttempts: Array<{ providerId: string; error: string }>;
      };
      assert.equal(fetchFallback.providerUsed, "direct");
      assert.ok(fetchFallback.markdown.includes("FlashAttention-3"));
      assert.equal(fetchFallback.fallbackAttempts.length, 1);
      assert.equal(fetchFallback.fallbackAttempts[0]?.providerId, "firecrawl-local");

      // 4. web_research provider-agnostic fan-out dedupes canonical URLs and filters out SSRF trap!
      const researchOut = (await h.door.execute(
        "web.research",
        {
          question: "FlashAttention-3 warp specialization",
          queries: ["fa3 warp", "fa3 fp8"],
          mode: "local_orchestration",
        },
        OWNER_AUTH,
      )) as {
        modeUsed: string;
        sources: Array<{ url: string }>;
        dossier: string;
      };
      assert.equal(researchOut.modeUsed, "local_orchestration");
      assert.equal(researchOut.sources.length, 1);
      assert.equal(researchOut.sources[0]?.url, "https://arxiv.org/abs/2407.08608");
      assert.ok(researchOut.dossier.includes(WEB_DATA_NOTICE));
      assert.ok(researchOut.dossier.includes("FlashAttention-3"));
    } finally {
      await h.cleanup();
    }
  });
});

describe("Adversarial security walls: SSRF pre-flight, offlineMode, owner-only routes & audit", () => {
  test("SSRF guard blocks loopback, RFC1918, metadata, IPv6 ULA/NAT64, credentials & DNS-rebinding redirects BEFORE firecrawl-local and Direct Fetch", async () => {
    let outboundCalls = 0;
    const mockFetch: typeof fetch = async (input) => {
      outboundCalls += 1;
      const url = String(input);
      if (url === "https://redir.example.org/start") {
        return new Response(null, {
          status: 302,
          headers: { location: `http://${METADATA_V4}/latest/meta-data/` },
        });
      }
      return new Response("unexpected", { status: 200 });
    };

    const resolveHost = async (host: string): Promise<readonly string[]> => {
      if (host === "rebind-private.example.org") return [PRIVATE_10];
      if (host === "rebind-meta.example.org") return [METADATA_V4];
      if (host === "rebind-v6-ula.example.org") return ["fc00::1"];
      if (host === "rebind-nat64.example.org") return ["64:ff9b::127.0.0.1"];
      return [PUBLIC_V4];
    };

    const h = await createWebHarness({ fetch: mockFetch, resolveHost });
    try {
      // Enable firecrawl-local ahead of direct — SSRF guard MUST block BEFORE forwarding to firecrawl-local!
      await configureProvider(h.host, "firecrawl-local", {
        enabled: true,
        baseUrl: "http://127.0.0.1:3002",
      });

      const blockedUrls = [
        "http://127.0.0.1:8800/v1/health",
        "http://localhost:4222/varz",
        "http://sub.localhost/secret",
        "http://[::1]:8800/",
        `http://${PRIVATE_10}/admin`,
        `http://${PRIVATE_172}/internal`,
        `http://${PRIVATE_192}/router`,
        `http://${METADATA_V4}/latest/meta-data/`,
        "http://[fc00::1]/ula",
        "http://[64:ff9b::127.0.0.1]/nat64",
        "https://rebind-private.example.org/x",
        "https://rebind-meta.example.org/x",
        "https://rebind-v6-ula.example.org/x",
        "https://rebind-nat64.example.org/x",
        "file:///etc/passwd",
        "ftp://example.org/file",
        "https://user:pass@docs.example.org/auth",
      ];

      outboundCalls = 0;
      for (const badUrl of blockedUrls) {
        await assert.rejects(
          () => h.door.execute("web.fetch", { url: badUrl }, OWNER_AUTH),
          (err) =>
            isThermiteError(err) && (err.code === "FORBIDDEN" || err.code === "VALIDATION_ERROR"),
          `Expected SSRF rejection for "${badUrl}"`,
        );
      }
      assert.equal(
        outboundCalls,
        0,
        "Pre-flight assertPublicUrl must reject all private/metadata/loopback targets with 0 outbound calls to firecrawl-local or Direct Fetch",
      );

      // Direct Fetch redirect hop pointing to cloud metadata is blocked on hop 1!
      await assert.rejects(
        () =>
          h.door.execute(
            "web.fetch",
            { url: "https://redir.example.org/start", provider: "direct" },
            OWNER_AUTH,
          ),
        (err) => isThermiteError(err) && err.code === "FORBIDDEN",
      );
      assert.equal(
        outboundCalls,
        1,
        "Only the initial public hop should run before blocking metadata redirect",
      );
    } finally {
      await h.cleanup();
    }
  });

  test("post-redirect SSRF blocks unsafe extractor finalUrl (metadata/loopback/file) fail-fast without fallback", async () => {
    let directCalled = false;
    let fakeFinalUrl = `http://${METADATA_V4}/latest/meta-data/`;
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.startsWith("http://127.0.0.1:3002/v2/scrape")) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              markdown: "SENSITIVE_INTERNAL_SECRET_BODY",
              metadata: { title: "Leaked", sourceURL: fakeFinalUrl },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      directCalled = true;
      return new Response("<html><body>fallback</body></html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    };

    const h = await createWebHarness({ fetch: mockFetch });
    try {
      await configureProvider(h.host, "firecrawl-local", {
        enabled: true,
        baseUrl: "http://127.0.0.1:3002",
      });

      for (const unsafeFinal of [
        `http://${METADATA_V4}/latest/meta-data/`,
        "http://127.0.0.1:8800/v1/health",
        `http://${PRIVATE_10}/admin`,
        "file:///etc/passwd",
      ]) {
        fakeFinalUrl = unsafeFinal;
        directCalled = false;
        await assert.rejects(
          () =>
            h.door.execute(
              "web.fetch",
              { url: "https://public.example.org/redirect-me" },
              OWNER_AUTH,
            ),
          (err) => isThermiteError(err) && err.code === "FORBIDDEN",
          `Expected FORBIDDEN when extractor reports unsafe finalUrl "${unsafeFinal}"`,
        );
        assert.equal(
          directCalled,
          false,
          `Extractor unsafe finalUrl "${unsafeFinal}" must fail fast without falling back to direct`,
        );
      }
    } finally {
      await h.cleanup();
    }
  });

  test("configure rejects loopback/private/internal HTTPS baseUrl & fetchBaseUrl for cloud providers and invalid authHeaderName", async () => {
    const h = await createWebHarness();
    try {
      const configureRoute = h.host.routes.get(
        "POST /v1/plugins/web/providers/:providerId/configure",
      );
      assert.ok(configureRoute);
      const callCfg = async (providerId: WebProviderId, body: Record<string, unknown>) =>
        await configureRoute.handler({
          method: "POST",
          path: `/v1/plugins/web/providers/${providerId}/configure`,
          params: { providerId },
          headers: {},
          query: {},
          signal: new AbortController().signal,
          auth: { principalId: "owner:alice", authMethod: "owner_session", viaWebPairing: false },
          body,
        });

      for (const badBaseUrl of [
        "https://127.0.0.1:8800",
        `https://${PRIVATE_10}`,
        "https://localhost:8443",
        "https://postgres:5432",
        "http://api.exa.ai",
      ]) {
        await assert.rejects(
          () => callCfg("exa", { enabled: true, apiKey: "exa_k_1", baseUrl: badBaseUrl }),
          (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
          `Expected VALIDATION_ERROR for cloud baseUrl "${badBaseUrl}"`,
        );
      }

      // Invalid options.authHeaderName
      for (const badHeader of ["Host", "Content-Length", "X-Bad\r\nInject", "bad header", "123"]) {
        await assert.rejects(
          () =>
            callCfg("exa", {
              enabled: true,
              apiKey: "exa_k_1",
              options: { authHeaderName: badHeader },
            }),
          (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
          `Expected VALIDATION_ERROR for authHeaderName "${badHeader}"`,
        );
      }

      // Invalid cloud options.fetchBaseUrl
      await assert.rejects(
        () =>
          callCfg("jina", {
            enabled: true,
            apiKey: "jina_k_1",
            options: { fetchBaseUrl: "https://127.0.0.1:9000" },
          }),
        (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
      );

      // Valid options succeed cleanly
      const okRes = await callCfg("jina", {
        enabled: true,
        apiKey: "jina_k_1",
        options: { authHeaderName: "X-Custom-Auth", fetchBaseUrl: "https://r.jina.ai" },
      });
      assert.equal(okRes.status, 200);
    } finally {
      await h.cleanup();
    }
  });

  test("domain allowlists intersect independently across workspace, campaign, and caller tiers (agent cannot widen policy)", async () => {
    const upstreamBodies: Array<{ url: string; body: Record<string, unknown> }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const parsedBody =
        typeof init?.body === "string" && init.body
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : {};
      upstreamBodies.push({ url, body: parsedBody });

      if (url.includes("api.exa.ai/search")) {
        return new Response(
          JSON.stringify({
            results: [
              { title: "CUDA Docs", url: "https://cuda.docs.nvidia.com/guide", highlights: ["ok"] },
              { title: "NV Blog", url: "https://blog.nvidia.com/post", highlights: ["blog"] },
              { title: "Evil Site", url: "https://evil.example.org/pwn", highlights: ["evil"] },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("keirolabs.cloud/api/v2/deep")) {
        return new Response(
          JSON.stringify({
            report: "Deep summary",
            sources: [
              { title: "Allowed", url: "https://docs.nvidia.com/fp8", snippet: "ok" },
              { title: "Blocked Sub", url: "https://blocked.nvidia.com/bad", snippet: "bad" },
              { title: "Disallowed", url: "https://evil.example.org/bad", snippet: "evil" },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("<html><body>ok</body></html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    };

    const h = await createWebHarness({ fetch: mockFetch });
    try {
      await configureProvider(h.host, "exa", { enabled: true, apiKey: "exa_dom_1" });
      await configureProvider(h.host, "keiro", { enabled: true, apiKey: "keiro_dom_1" });
      const patchRoute = h.host.routes.get("PATCH /v1/plugins/web/settings");
      assert.ok(patchRoute);
      await patchRoute.handler({
        method: "PATCH",
        path: "/v1/plugins/web/settings",
        headers: {},
        query: {},
        signal: new AbortController().signal,
        auth: { principalId: "owner:alice", viaWebPairing: false },
        body: {
          searchOrder: ["exa"],
          allowDomains: ["nvidia.com"],
          blockDomains: ["blocked.nvidia.com"],
        },
      });

      // 1. Disjoint caller domains -> FORBIDDEN with 0 upstream calls (never forwards evil.example.org!)
      upstreamBodies.length = 0;
      await assert.rejects(
        () =>
          h.door.execute(
            "web.search",
            { query: "cuda", domains: ["evil.example.org"], provider: "exa" },
            OWNER_AUTH,
          ),
        (err) => isThermiteError(err) && err.code === "FORBIDDEN",
      );
      assert.equal(upstreamBodies.length, 0, "Disjoint caller domains must make 0 upstream calls");

      // 2. Mixed caller domains -> ONLY allowed intersection forwarded upstream & results filtered!
      upstreamBodies.length = 0;
      const narrowed = (await h.door.execute(
        "web.search",
        {
          query: "cuda",
          domains: ["evil.example.org", "docs.nvidia.com"],
          recency: "week",
          provider: "exa",
        },
        OWNER_AUTH,
      )) as { results: Array<{ url: string }> };
      assert.equal(upstreamBodies.length, 1);
      assert.deepEqual(upstreamBodies[0]?.body.includeDomains, ["docs.nvidia.com"]);
      assert.equal(
        upstreamBodies[0]?.body.startPublishedDate,
        new Date(NOW_MS - 7 * 86_400_000).toISOString(),
        "exa.search must use injected now() clock for recency",
      );
      assert.deepEqual(
        narrowed.results.map((r) => r.url),
        ["https://cuda.docs.nvidia.com/guide"],
      );

      // 3. Campaign allow:docs.nvidia.com cannot be widened by agent passing domains: ["nvidia.com"]
      const teacherExt = await h.host.resolveAgentExtensions({
        runId: "r-dom",
        mode: "research",
        role: "teacher",
        nowMs: NOW_MS,
        campaignConfig: {
          enabled: true,
          enabledIds: ["provider:exa", "allow:docs.nvidia.com"],
        },
      });
      const searchTool = teacherExt.tools.find((t) => t.name === "web_search");
      assert.ok(searchTool);
      upstreamBodies.length = 0;
      const toolOut = JSON.parse(
        String(
          await searchTool.execute(
            { query: "cuda", domains: ["nvidia.com"] },
            { signal: new AbortController().signal, callId: "d1" },
          ),
        ),
      ) as { results: Array<{ url: string }> };
      assert.deepEqual(upstreamBodies[0]?.body.includeDomains, ["docs.nvidia.com"]);
      assert.deepEqual(
        toolOut.results.map((r) => r.url),
        ["https://cuda.docs.nvidia.com/guide"],
      );

      // 4. native_deep research applies workspace allowDomains & blockDomains to returned sources
      const deep = (await h.door.execute(
        "web.research",
        { question: "FP8 scaling", mode: "native_deep" },
        OWNER_AUTH,
      )) as { modeUsed: string; sources: Array<{ url: string }> };
      assert.equal(deep.modeUsed, "native_deep");
      assert.deepEqual(
        deep.sources.map((s) => s.url),
        ["https://docs.nvidia.com/fp8"],
      );
    } finally {
      await h.cleanup();
    }
  });

  test("testProvider probe does not silently overwrite stored baseUrl", async () => {
    const h = await createWebHarness({
      fetch: async () =>
        new Response(JSON.stringify({ status: "ok" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });
    try {
      await configureProvider(h.host, "firecrawl-local", {
        enabled: true,
        baseUrl: "http://127.0.0.1:3002",
      });
      const testRoute = h.host.routes.get("POST /v1/plugins/web/providers/:providerId/test");
      assert.ok(testRoute);
      const res = await testRoute.handler({
        method: "POST",
        path: "/v1/plugins/web/providers/firecrawl-local/test",
        params: { providerId: "firecrawl-local" },
        headers: {},
        query: {},
        signal: new AbortController().signal,
        auth: { principalId: "owner:alice", authMethod: "owner_session", viaWebPairing: false },
        body: { baseUrl: "http://127.0.0.1:4999" },
      });
      assert.equal(res.status, 200);
      const list = (await h.door.execute("web.providers_list", {}, OWNER_AUTH)) as {
        providers: Array<{ id: string; baseUrl: string; health: string }>;
      };
      const local = list.providers.find((p) => p.id === "firecrawl-local");
      assert.equal(local?.baseUrl, "http://127.0.0.1:3002");
      assert.equal(local?.health, "ready");
    } finally {
      await h.cleanup();
    }
  });

  test("offlineMode returns OFFLINE_MODE with strictly 0 outbound fetches across actions, test route, and agent tools", async () => {
    let offline = false;
    let fetchCalls = 0;
    const spyFetch: typeof fetch = async () => {
      fetchCalls += 1;
      return new Response(
        JSON.stringify({
          results: [{ title: "Online", url: "https://docs.example.org/ok", snippet: "ok" }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const h = await createWebHarness({ fetch: spyFetch, isOfflineMode: () => offline });
    try {
      await configureProvider(h.host, "exa", { enabled: true, apiKey: "exa_offline_key_1" });

      // Acquire agent tools while online
      const onlineExt = await h.host.resolveAgentExtensions({
        runId: "r-off",
        mode: "research",
        role: "teacher",
        nowMs: NOW_MS,
      });
      const searchTool = onlineExt.tools.find((t) => t.name === "web_search");
      const fetchTool = onlineExt.tools.find((t) => t.name === "web_fetch");
      assert.ok(searchTool && fetchTool);

      // Flip offlineMode = true
      offline = true;
      fetchCalls = 0;

      // 1. web.status reports offlineMode: true and 0 active providers
      const st = (await h.door.execute("web.status", {}, OWNER_AUTH)) as {
        offlineMode: boolean;
        activeSearchProviders: string[];
        activeFetchProviders: string[];
      };
      assert.equal(st.offlineMode, true);
      assert.deepEqual(st.activeSearchProviders, []);
      assert.deepEqual(st.activeFetchProviders, []);

      // 2. Actions fail closed with OFFLINE_MODE
      for (const [act, inp] of [
        ["web.search", { query: "test" }],
        ["web.fetch", { url: "https://docs.example.org/a" }],
        ["web.research", { question: "test" }],
      ] as const) {
        await assert.rejects(
          () => h.door.execute(act, inp, OWNER_AUTH),
          (err) =>
            isThermiteError(err) &&
            err.code === "FORBIDDEN" &&
            err.message.includes("OFFLINE_MODE"),
        );
      }

      // 3. Test route fails closed with OFFLINE_MODE
      const testRoute = h.host.routes.get("POST /v1/plugins/web/providers/:providerId/test");
      assert.ok(testRoute);
      await assert.rejects(
        async () =>
          testRoute.handler({
            method: "POST",
            path: "/v1/plugins/web/providers/exa/test",
            params: { providerId: "exa" },
            headers: {},
            query: {},
            signal: new AbortController().signal,
            auth: { principalId: "owner:alice" },
            body: {},
          }),
        (err: unknown) => isThermiteError(err) && err.message.includes("OFFLINE_MODE"),
      );

      // 4. resolveAgentExtensions returns 0 tools AND already-acquired tool handles fail closed
      const offlineExt = await h.host.resolveAgentExtensions({
        runId: "r-off",
        mode: "research",
        role: "teacher",
        nowMs: NOW_MS,
      });
      assert.equal(offlineExt.tools.length, 0);
      await assert.rejects(
        () =>
          searchTool.execute(
            { query: "x" },
            { signal: new AbortController().signal, callId: "c1" },
          ),
        (err) =>
          isThermiteError(err) && err.code === "FORBIDDEN" && err.message.includes("OFFLINE_MODE"),
      );
      await assert.rejects(
        () =>
          fetchTool.execute(
            { url: "https://docs.example.org/x" },
            { signal: new AbortController().signal, callId: "c2" },
          ),
        (err) =>
          isThermiteError(err) && err.code === "FORBIDDEN" && err.message.includes("OFFLINE_MODE"),
      );

      assert.equal(fetchCalls, 0, "Expected strictly 0 outbound fetches while offlineMode is true");
    } finally {
      await h.cleanup();
    }
  });

  test("HTTP REST owner-only routes block Bearer tokens, viaWebPairing & internal agents (403) and emit thermite_audit rows", async () => {
    const h = await createWebHarness({
      fetch: async () =>
        new Response(
          JSON.stringify({
            results: [{ title: "Ok", url: "https://docs.example.org/ok", snippet: "ok" }],
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        ),
    });

    const owner = await bootstrapOwner(h.baseSql, "alice", "correct-horse-battery");
    assert.equal(owner.username, "alice");
    const sess = await loginOwner(h.baseSql, "alice", "correct-horse-battery");
    const delegate = await createGrantToken(
      h.baseSql,
      {
        label: "delegate-token",
        principalKind: "delegated_agent",
        profile: "autonomous_delegate",
      },
      "owner:alice",
    );

    const rest = createRestHandler({
      door: h.door,
      sql: h.baseSql,
      pluginHost: h.host,
      natsUrl: "nats://127.0.0.1:4222",
      wsFallbackUrl: "ws://127.0.0.1:8800/nats",
    });

    const srv = createServer((req, res) => {
      void rest(req, res).then((handled) => {
        if (!handled && !res.writableEnded) {
          res.writeHead(404).end();
        }
      });
    });

    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
    const addr = srv.address();
    assert.ok(addr && typeof addr === "object");
    const base = `http://127.0.0.1:${addr.port}`;

    try {
      const ownerRoutes: ReadonlyArray<readonly [string, string, Record<string, unknown>]> = [
        [
          "POST",
          "/v1/plugins/web/providers/exa/configure",
          { enabled: true, apiKey: "exa_http_secret_12345" },
        ],
        ["POST", "/v1/plugins/web/providers/exa/test", {}],
        ["PATCH", "/v1/plugins/web/settings", { allowNonAirGappedWorkers: true }],
        ["DELETE", "/v1/plugins/web/providers/exa/credentials", {}],
      ];

      for (const [method, path, body] of ownerRoutes) {
        // 1. Delegate Bearer token -> 403 FORBIDDEN
        const rDel = await fetch(`${base}${path}`, {
          method,
          headers: {
            authorization: `Bearer ${delegate.token}`,
            "content-type": "application/json",
          },
          ...(method !== "DELETE" ? { body: JSON.stringify(body) } : {}),
        });
        assert.equal(rDel.status, 403, `Delegate Bearer must get 403 on ${method} ${path}`);

        // 2. Internal run_worker / run_advisor -> 403 FORBIDDEN even with owner cookie
        for (const role of ["run_worker", "run_advisor"]) {
          const rInt = await fetch(`${base}${path}`, {
            method,
            headers: {
              cookie: `thermite_session=${sess.token}`,
              "x-thermite-internal-role": role,
              "content-type": "application/json",
            },
            ...(method !== "DELETE" ? { body: JSON.stringify(body) } : {}),
          });
          assert.equal(rInt.status, 403, `Internal ${role} must get 403 on ${method} ${path}`);
        }

        // 3. Direct interactive owner session -> 200 OK
        const rOwner = await fetch(`${base}${path}`, {
          method,
          headers: {
            cookie: `thermite_session=${sess.token}`,
            "content-type": "application/json",
          },
          ...(method !== "DELETE" ? { body: JSON.stringify(body) } : {}),
        });
        assert.equal(rOwner.status, 200, `Owner session must succeed on ${method} ${path}`);

        // Verify sealed AES-256-GCM ciphertext in thermite_secrets right after configure!
        if (path.endsWith("/configure")) {
          const secRows = await h.baseSql<{ ciphertext: string }>`
            SELECT ciphertext FROM thermite_secrets WHERE scope = 'plugin:web' AND key = 'provider:exa'
          `;
          assert.equal(secRows.length, 1);
          assert.ok(secRows[0]?.ciphertext.startsWith("v1:"));
          assert.ok(!secRows[0]?.ciphertext.includes("exa_http_secret_12345"));
        }
      }

      // 4. Verify viaWebPairing defense-in-depth rejection on owner route handlers
      const patchRoute = h.host.routes.get("PATCH /v1/plugins/web/settings");
      assert.ok(patchRoute);
      await assert.rejects(
        async () =>
          patchRoute.handler({
            method: "PATCH",
            path: "/v1/plugins/web/settings",
            headers: {},
            query: {},
            signal: new AbortController().signal,
            auth: { principalId: "owner:alice", viaWebPairing: true },
            body: { allowNonAirGappedWorkers: false },
          }),
        (err: unknown) => isThermiteError(err) && err.code === "FORBIDDEN",
      );

      // 5. Verify thermite_audit rows emitted for all 4 owner mutations!
      const audits = await h.baseSql<{ action: string; capability: string; ok: boolean }>`
        SELECT action, capability, ok FROM thermite_audit WHERE action = 'plugin.route.web' ORDER BY id ASC
      `;
      assert.equal(audits.length, 4);
      assert.ok(audits.every((a) => a.capability === "owner" && a.ok === true));

      // 6. Verify public /v1/plugins/web/ui.js serves ESM cleanly without auth
      const uiRes = await fetch(`${base}/v1/plugins/web/ui.js`);
      assert.equal(uiRes.status, 200);
      assert.ok(uiRes.headers.get("content-type")?.includes("text/javascript"));
      const uiBody = await uiRes.text();
      assert.ok(uiBody.includes("NON-AIR-GAPPED CODE WORKERS"));
    } finally {
      srv.close();
      await h.cleanup();
    }
  });
});

describe("AgentRoleExtension caps, scrubbing, two-key break-glass & UI slot registration", () => {
  test("enforces 60 KiB scrubbed tool cap, per-turn call budget, role walls, and two-key worker_code break-glass", async () => {
    const hugeBody = `<html><head><title>Big Page</title></head><body><main><p>${"A".repeat(120_000)}</p></main></body></html>`;
    const h = await createWebHarness({
      fetch: async () =>
        new Response(hugeBody, { status: 200, headers: { "content-type": "text/html" } }),
    });

    try {
      // 1. Fresh install: teacher & worker_research get web_fetch (0 search providers yet)
      for (const role of ["teacher", "worker_research"] as const) {
        const res = await h.host.resolveAgentExtensions({
          runId: "r1",
          mode: "research",
          role,
          nowMs: NOW_MS,
        });
        assert.deepEqual(
          res.tools.map((t) => t.name),
          ["web_fetch"],
        );
      }

      // Enable parallel-free -> teacher & worker_research now get all 3 tools
      await configureProvider(h.host, "parallel-free", { enabled: true });
      const teacherRes = await h.host.resolveAgentExtensions({
        runId: "r1",
        mode: "research",
        role: "teacher",
        nowMs: NOW_MS,
      });
      assert.deepEqual(teacherRes.tools.map((t) => t.name).sort(), [
        "web_fetch",
        "web_research",
        "web_search",
      ]);

      // 2. Output strictly <= 60 KiB UTF-8 and wrapped with WEB_DATA_NOTICE
      const fetchTool = teacherRes.tools.find((t) => t.name === "web_fetch");
      assert.ok(fetchTool);
      const outStr = String(
        await fetchTool.execute(
          { url: "https://docs.example.org/huge", maxChars: 55_000 },
          { signal: new AbortController().signal, callId: "big-1" },
        ),
      );
      assert.ok(
        utf8ByteLength(outStr) <= MAX_EXTENSION_TOOL_OUTPUT_BYTES,
        `Output bytes ${utf8ByteLength(outStr)} must stay <= ${MAX_EXTENSION_TOOL_OUTPUT_BYTES}`,
      );
      assert.ok(outStr.includes(WEB_DATA_NOTICE));

      // 3. Per-turn call budget enforced cleanly (set maxCallsPerTurn = 2)
      const patchRoute = h.host.routes.get("PATCH /v1/plugins/web/settings");
      assert.ok(patchRoute);
      await patchRoute.handler({
        method: "PATCH",
        path: "/v1/plugins/web/settings",
        headers: {},
        query: {},
        signal: new AbortController().signal,
        auth: { principalId: "owner:alice" },
        body: { maxCallsPerTurn: 2 },
      });
      const budgeted = await h.host.resolveAgentExtensions({
        runId: "r1",
        mode: "research",
        role: "teacher",
        nowMs: NOW_MS,
      });
      const bFetch = budgeted.tools.find((t) => t.name === "web_fetch");
      assert.ok(bFetch);
      await bFetch.execute(
        { url: "https://docs.example.org/1" },
        { signal: new AbortController().signal, callId: "b1" },
      );
      await bFetch.execute(
        { url: "https://docs.example.org/2" },
        { signal: new AbortController().signal, callId: "b2" },
      );
      await assert.rejects(
        () =>
          bFetch.execute(
            { url: "https://docs.example.org/3" },
            { signal: new AbortController().signal, callId: "b3" },
          ),
        (err) => isThermiteError(err) && err.code === "FORBIDDEN" && /budget/i.test(err.message),
      );

      // 4. Judge-side reviewer, auditor, combiner ALWAYS receive 0 web tools (even when workspace break-glass is ON!)
      await patchRoute.handler({
        method: "PATCH",
        path: "/v1/plugins/web/settings",
        headers: {},
        query: {},
        signal: new AbortController().signal,
        auth: { principalId: "owner:alice" },
        body: { allowNonAirGappedWorkers: true },
      });
      const webExt = h.host.agentExtensions.get("web");
      const getTools = webExt?.getTools;
      assert.ok(getTools);
      for (const judgeRole of ["reviewer", "auditor", "combiner"] as const) {
        const directTools: readonly unknown[] = await getTools({
          runId: "r1",
          mode: "goal",
          role: judgeRole,
          offlineMode: false,
          nowMs: NOW_MS,
          campaignConfig: { enabled: true, roleOverrides: { [judgeRole]: { web: true } } },
        });
        assert.equal(directTools.length, 0, `Judge role "${judgeRole}" must receive 0 web tools`);
      }

      // 5. Two-key break-glass for worker_code at plugin extension layer:
      //    Key 1 only (workspace ON, campaign OFF) -> 0 tools!
      const key1Only = await getTools({
        runId: "r1",
        mode: "goal",
        role: "worker_code",
        offlineMode: false,
        nowMs: NOW_MS,
      });
      assert.equal(key1Only.length, 0);

      //    Both keys ON -> receives opted-in web tools (exact tool override takes precedence!)
      const bothKeys = await getTools({
        runId: "r1",
        mode: "goal",
        role: "worker_code",
        offlineMode: false,
        nowMs: NOW_MS,
        campaignConfig: {
          enabled: true,
          roleOverrides: { worker_code: { web_search: true, web_fetch: true } },
        },
      });
      assert.deepEqual(bothKeys.map((t) => t.name).sort(), [
        "web_fetch",
        "web_research",
        "web_search",
      ]);

      const exactDenyResearch = await getTools({
        runId: "r1",
        mode: "goal",
        role: "worker_code",
        offlineMode: false,
        nowMs: NOW_MS,
        campaignConfig: {
          enabled: true,
          roleOverrides: {
            worker_code: { web_search: true, web_fetch: true, web_research: false },
          },
        },
      });
      assert.deepEqual(exactDenyResearch.map((t) => t.name).sort(), ["web_fetch", "web_search"]);

      //    Wildcard "all" matches Core Trust-Wall's ["web", "enabled", "all"]
      const wildcardAll = await getTools({
        runId: "r1",
        mode: "goal",
        role: "worker_code",
        offlineMode: false,
        nowMs: NOW_MS,
        campaignConfig: {
          enabled: true,
          roleOverrides: { worker_code: { all: true } },
        },
      });
      assert.deepEqual(wildcardAll.map((t) => t.name).sort(), [
        "web_fetch",
        "web_research",
        "web_search",
      ]);

      //    Key 2 only (workspace OFF, campaign ON) -> 0 tools!
      await patchRoute.handler({
        method: "PATCH",
        path: "/v1/plugins/web/settings",
        headers: {},
        query: {},
        signal: new AbortController().signal,
        auth: { principalId: "owner:alice" },
        body: { allowNonAirGappedWorkers: false },
      });
      const key2Only = await getTools({
        runId: "r1",
        mode: "goal",
        role: "worker_code",
        offlineMode: false,
        nowMs: NOW_MS,
        campaignConfig: {
          enabled: true,
          roleOverrides: { worker_code: { web_search: true, web_fetch: true } },
        },
      });
      assert.equal(key2Only.length, 0);
    } finally {
      await h.cleanup();
    }
  });

  test("htmlToMarkdown converts structured HTML cleanly and strips script/style/javascript hrefs", () => {
    const out = htmlToMarkdown(
      `<html><head><title>Spec &lt;v2&gt;</title></head><body>
        <script>alert("xss")</script>
        <main>
          <h2>Overview</h2>
          <p>Read <a href="javascript:alert(1)">bad</a> and <a href="https://docs.example.org/ok">good</a>.</p>
          <ul><li>Item <code>one</code></li><li><strong>Bold</strong> item</li></ul>
          <blockquote>Quoted line</blockquote>
        </main>
      </body></html>`,
      "https://docs.example.org/base",
    );
    assert.equal(out.title, "Spec <v2>");
    assert.ok(!out.markdown.includes("alert("));
    assert.ok(!out.markdown.includes("javascript:"));
    assert.ok(out.markdown.includes("## Overview"));
    assert.ok(out.markdown.includes("[good](https://docs.example.org/ok)"));
    assert.ok(out.markdown.includes("- Item `one`"));
    assert.ok(out.markdown.includes("- **Bold** item"));
    assert.ok(out.markdown.includes("> Quoted line"));
  });

  test("Direct Fetch enforces <= 2 MiB bounded streaming read and cancels oversized response bodies", async () => {
    let chunksEmitted = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksEmitted += 1;
        controller.enqueue(new Uint8Array(256 * 1024).fill(0x41)); // 256 KiB of 'A'
        if (chunksEmitted >= 20) controller.close(); // 5 MiB total if uncapped
      },
      cancel() {
        cancelled = true;
      },
    });
    const h = await createWebHarness({
      fetch: async () =>
        new Response(stream, { status: 200, headers: { "content-type": "text/plain" } }),
    });
    try {
      const out = (await h.door.execute(
        "web.fetch",
        { url: "https://docs.example.org/stream", provider: "direct" },
        OWNER_AUTH,
      )) as { providerUsed: string; truncated: boolean; markdown: string };
      assert.equal(out.providerUsed, "direct");
      assert.equal(out.truncated, true);
      assert.equal(cancelled, true, "Expected oversized > 2 MiB stream to be cancelled cleanly");
      assert.ok(
        chunksEmitted <= 10,
        `Expected bounded read <= 2 MiB (plus highWaterMark pull), emitted ${chunksEmitted}/20 chunks`,
      );
    } finally {
      await h.cleanup();
    }
  });

  test("UI bundle registers setup.section and campaign.advanced.section slots with Magnesium compliance", async () => {
    const h = await createWebHarness();
    try {
      const uiRoute = h.host.routes.get("GET /v1/plugins/web/ui.js");
      assert.ok(uiRoute);
      assert.equal(uiRoute.auth, "public");
      const res = await uiRoute.handler({
        method: "GET",
        path: "/v1/plugins/web/ui.js",
        headers: {},
        query: {},
        signal: new AbortController().signal,
      });
      assert.equal(res.status, 200);
      const src = String(res.body);

      // Zero bare imports, zero raw Tailwind palette colors, zero colored left borders
      assert.ok(!/^\s*import\s+/m.test(src), "ui.js must have zero bare imports");
      assert.ok(
        !/\b(?:bg|text|border)-(?:red|amber|yellow|green|blue|slate|gray|zinc)-\d{2,3}\b/.test(src),
        "ui.js must not use raw Tailwind palette colors",
      );
      assert.ok(
        !/\bborder-[ls]-(?:needs|wrong|good|working|destructive|primary|brand-accent)\b/.test(src),
        "ui.js must not use colored left borders",
      );
      assert.ok(src.includes("NON-AIR-GAPPED CODE WORKERS"));

      const slots = new Map<
        string,
        {
          id: string;
          slot: string;
          label?: string;
          pluginName: string;
          render: (ctx?: unknown) => unknown;
        }
      >();
      const patchCalls: Array<{ method: string; path: string; body: unknown }> = [];
      let stateCursor = 0;
      const stateOverrides = new Map<number, unknown>();
      const fakeRuntime = {
        React: {
          createElement: (type: unknown, props: unknown, ...children: unknown[]) => {
            if (typeof type === "function") {
              return (type as (p: unknown) => unknown)({
                ...(props && typeof props === "object" ? props : {}),
                children,
              });
            }
            return { type, props: props ?? {}, children };
          },
          useState: (v: unknown) => {
            const idx = stateCursor;
            stateCursor += 1;
            const val = stateOverrides.has(idx)
              ? stateOverrides.get(idx)
              : typeof v === "function"
                ? (v as () => unknown)()
                : v;
            return [val, () => {}];
          },
          useEffect: () => {},
          useCallback: (fn: unknown) => fn,
        },
        magnesium: {
          parts: new Proxy({}, { get: (_t, k) => String(k) }),
          primitives: new Proxy({}, { get: (_t, k) => String(k) }),
        },
        client: {
          callPlugin: async (method: string, path: string, body?: unknown) => {
            patchCalls.push({ method, path, body });
            return { providers: [], offlineMode: false };
          },
        },
        navigate: () => {},
        registerSlot: (spec: {
          id: string;
          slot: string;
          label?: string;
          pluginName: string;
          render: (ctx?: unknown) => unknown;
        }) => {
          slots.set(spec.id, spec);
          return () => {
            slots.delete(spec.id);
          };
        },
      };

      const findNode = (
        node: unknown,
        pred: (el: { type: unknown; props: Record<string, unknown> }) => boolean,
      ): { type: unknown; props: Record<string, unknown> } | null => {
        if (!node || typeof node !== "object") return null;
        if (Array.isArray(node)) {
          for (const item of node) {
            const hit = findNode(item, pred);
            if (hit) return hit;
          }
          return null;
        }
        const el = node as {
          type?: unknown;
          props?: Record<string, unknown>;
          children?: unknown[];
        };
        if (el.props && pred({ type: el.type, props: el.props })) {
          return { type: el.type, props: el.props };
        }
        for (const ch of el.children ?? []) {
          const hit = findNode(ch, pred);
          if (hit) return hit;
        }
        return null;
      };

      const dispose = registerWebUi(fakeRuntime);
      assert.equal(slots.size, 2);
      assert.equal(slots.get("web")?.slot, "setup.section");
      assert.equal(slots.get("web")?.label, "Web");
      assert.equal(slots.get("web-campaign-advanced")?.slot, "campaign.advanced.section");

      // Verify splitDomains strips leading "*." so emitted allow: IDs pass ExtensionEntryIdSchema
      stateCursor = 0;
      stateOverrides.clear();
      let emittedExt: Record<string, unknown> | undefined;
      const campaignTree = slots.get("web-campaign-advanced")?.render({
        extensions: {},
        onChangeExtensions: (next: Record<string, unknown> | undefined) => {
          emittedExt = next;
        },
      });
      const allowInput = findNode(
        campaignTree,
        (el) => el.props.id === "campaign-web-allow-domains",
      );
      assert.ok(allowInput && typeof allowInput.props.onChange === "function");
      (allowInput.props.onChange as (e: { target: { value: string } }) => void)({
        target: { value: "*.nvidia.com, arxiv.org" },
      });
      const webOverride = emittedExt?.web as Record<string, unknown> | undefined;
      assert.ok(webOverride);
      assert.deepEqual(webOverride.enabledIds, ["allow:nvidia.com", "allow:arxiv.org"]);
      assert.ok(CampaignExtensionOverrideSchema.parse(webOverride));

      // Verify PriorityChainList Move Down reorders over activeIds (skipping disabled parallel-free!)
      stateCursor = 0;
      stateOverrides.clear();
      stateOverrides.set(0, {
        offlineMode: false,
        parallelFreeEnabled: false,
        allowNonAirGappedWorkers: false,
        searchOrder: ["exa", "parallel-free", "tavily"],
        fetchOrder: ["direct"],
        providers: [
          {
            id: "direct",
            name: "Direct Fetch",
            enabled: true,
            configured: true,
            capabilities: ["fetch"],
          },
          {
            id: "parallel-free",
            name: "Parallel Free MCP",
            enabled: false,
            configured: true,
            capabilities: ["search", "fetch"],
          },
          {
            id: "exa",
            name: "Exa",
            enabled: true,
            configured: true,
            capabilities: ["search", "fetch"],
          },
          {
            id: "tavily",
            name: "Tavily",
            enabled: true,
            configured: true,
            capabilities: ["search", "fetch"],
          },
        ],
      });
      stateOverrides.set(1, false); // loading = false
      const setupTree = slots.get("web")?.render({});
      const moveExaDown = findNode(setupTree, (el) => el.props["aria-label"] === "Move Exa down");
      assert.ok(moveExaDown && typeof moveExaDown.props.onClick === "function");
      patchCalls.length = 0;
      (moveExaDown.props.onClick as () => void)();
      assert.equal(patchCalls[0]?.method, "PATCH");
      assert.equal(patchCalls[0]?.path, "/v1/plugins/web/settings");
      assert.deepEqual(patchCalls[0]?.body, {
        searchOrder: ["tavily", "exa", "parallel-free"],
      });

      dispose();
      assert.equal(slots.size, 0);
    } finally {
      await h.cleanup();
    }
  });
});
