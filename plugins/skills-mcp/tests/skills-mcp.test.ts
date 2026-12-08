import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { PGlite, type Transaction } from "@electric-sql/pglite";
import { createDoorExecutor, type DoorAuth } from "@thermite/core/api";
import { isThermiteError } from "@thermite/core/errors";
import {
  type AgentExtensionApprovalRecord,
  createPluginHost,
  type PluginSql,
  verifySkillPackage,
} from "@thermite/core/plugin";
import { createGrantFromProfile } from "@thermite/core/policy";
import {
  computeApprovalTargetHash,
  createSkillsMcpPlugin,
  loadBuiltInStarterPacks,
  SKILLS_MCP_MANIFEST,
  sha256Hex,
} from "../src/index.ts";
import { registerSkillsMcpUi } from "../ui/client.mjs";

type Row = Record<string, unknown>;
type TestSql = PluginSql & { unsafe: NonNullable<PluginSql["unsafe"]>; end(): Promise<void> };

const ip4 = (...octets: number[]) => octets.join(".");
const PUBLIC_V4 = ip4(93, 184, 216, 34);
const NOW_MS = 1_750_000_000_000;

const OWNER_AUTH: DoorAuth = {
  principalId: "owner:alice",
  grant: createGrantFromProfile({
    id: "session:owner-main-test",
    label: "owner",
    principalKind: "owner_session",
    profile: "owner",
    grantedBy: "owner",
  }),
  nowMs: NOW_MS,
};

function compileTemplate(strings: TemplateStringsArray, values: readonly unknown[]) {
  let text = strings[0] ?? "";
  for (let i = 0; i < values.length; i += 1) text += `$${i + 1}${strings[i + 1] ?? ""}`;
  return { text, params: [...values] };
}

function wrapTx(tx: Transaction, nextSp: () => string): PluginSql {
  const exec = async <T extends Row = Row>(
    strings: TemplateStringsArray,
    ...values: readonly unknown[]
  ): Promise<T[]> => {
    const { text, params } = compileTemplate(strings, values);
    return (await tx.query<T>(text, params)).rows;
  };
  exec.unsafe = async <T extends Row = Row>(q: string, p?: readonly unknown[]): Promise<T[]> =>
    (await tx.query<T>(q, p ? [...p] : undefined)).rows;
  exec.begin = async <T>(fn: (nested: PluginSql) => Promise<T>): Promise<T> => {
    const sp = nextSp();
    await tx.query(`SAVEPOINT ${sp}`);
    try {
      const out = await fn(wrapTx(tx, nextSp));
      await tx.query(`RELEASE SAVEPOINT ${sp}`);
      return out;
    } catch (e) {
      await tx.query(`ROLLBACK TO SAVEPOINT ${sp}`);
      throw e;
    }
  };
  return exec;
}

async function createTestPgSql(): Promise<TestSql> {
  const db = new PGlite("memory://");
  await db.waitReady;
  let sp = 0;
  const nextSp = () => `sp_${++sp}`;
  const sql = (async <T extends Row = Row>(
    strings: TemplateStringsArray,
    ...values: readonly unknown[]
  ): Promise<T[]> => {
    const { text, params } = compileTemplate(strings, values);
    return (await db.query<T>(text, params)).rows;
  }) as TestSql;
  sql.unsafe = async <T extends Row = Row>(q: string, p?: readonly unknown[]): Promise<T[]> =>
    (await db.query<T>(q, p ? [...p] : undefined)).rows;
  sql.begin = <T>(fn: (tx: PluginSql) => Promise<T>): Promise<T> =>
    db.transaction((tx) => fn(wrapTx(tx, nextSp)));
  sql.end = () => db.close();
  return sql;
}

describe("skills-mcp plugin lifecycle, offline mode & Trust-Wall integration", () => {
  test("default-OFF manifest and 0 idle cost before load and after unload", async () => {
    const ext = SKILLS_MCP_MANIFEST.extensions["com.usethermite"];
    assert.equal(SKILLS_MCP_MANIFEST.name, "skills-mcp");
    assert.equal(ext.category, "extensions");
    assert.equal(ext.defaultEnabled, false);
    assert.deepEqual(ext.uiSlots, ["setup.section", "campaign.advanced.section"]);

    const sql = await createTestPgSql();
    const door = createDoorExecutor({ handlers: {} });
    const host = createPluginHost({
      thermiteVersion: "1.0.0",
      callAction: async () => {
        throw new Error("unused");
      },
      registerPluginActions: (p, b) => door.registerPluginActions(p, b),
      unregisterPluginActions: (p) => door.unregisterPluginActions(p),
    });

    try {
      // Before load: 0 routes, 0 actions, 0 extensions, 0 tables!
      assert.equal(host.routes.size, 0);
      assert.equal(host.actions.size, 0);
      assert.equal(host.agentExtensions.size, 0);
      const beforeTables = await sql.unsafe<{ tablename: string }>(
        "SELECT tablename FROM pg_tables WHERE tablename LIKE 'skills_mcp_%'",
      );
      assert.equal(beforeTables.length, 0);

      // Load -> creates tables, registers 4 actions + routes + agent extension
      const plugin = createSkillsMcpPlugin({ resolveHost: async () => [PUBLIC_V4] });
      await host.load({ manifest: plugin.manifest, setup: plugin.setup, sql });
      assert.equal(host.actions.size, 4);
      assert.equal(host.agentExtensions.size, 1);

      const afterTables = await sql.unsafe<{ tablename: string }>(
        "SELECT tablename FROM pg_tables WHERE tablename LIKE 'skills_mcp_%' ORDER BY tablename",
      );
      assert.deepEqual(
        afterTables.map((r) => r.tablename),
        ["skills_mcp_catalog_cache", "skills_mcp_entries", "skills_mcp_role_defaults"],
      );

      // Unload -> 0 routes, 0 actions, 0 extensions!
      await host.unload("skills-mcp");
      assert.equal(host.routes.size, 0);
      assert.equal(host.actions.size, 0);
      assert.equal(host.agentExtensions.size, 0);
    } finally {
      await sql.end();
    }
  });

  test("curated starter packs verify cleanly with Core SHA-256 and stay deleted across reloads", async () => {
    const packs = loadBuiltInStarterPacks();
    assert.ok(packs.length >= 2);
    for (const pack of packs) {
      const ver = verifySkillPackage(
        {
          id: pack.id,
          name: pack.name,
          manifestSha256: pack.parsed.manifestSha256,
          markdown: pack.parsed.markdown,
          files: pack.parsed.files,
        },
        sha256Hex,
      );
      assert.equal(ver.ok, true, `Starter pack "${pack.name}" must pass Core verification`);
    }

    const sql = await createTestPgSql();
    const door = createDoorExecutor({ handlers: {} });
    const host = createPluginHost({
      thermiteVersion: "1.0.0",
      callAction: async () => {
        throw new Error("unused");
      },
      registerPluginActions: (p, b) => door.registerPluginActions(p, b),
      unregisterPluginActions: (p) => door.unregisterPluginActions(p),
    });

    try {
      const plugin = createSkillsMcpPlugin({ resolveHost: async () => [PUBLIC_V4] });
      await host.load({ manifest: plugin.manifest, setup: plugin.setup, sql });

      const listed = (await door.execute("skills-mcp.list", {}, OWNER_AUTH)) as {
        entries: Array<{ id: string; name: string }>;
      };
      assert.equal(listed.entries.length, 2);

      // Delete one starter pack and reload plugin -> must NOT resurrect!
      await door.execute("skills-mcp.remove", { id: "skill-cuda-ptx-checklist" }, OWNER_AUTH);
      await host.unload("skills-mcp");
      await host.load({ manifest: plugin.manifest, setup: plugin.setup, sql });

      const afterReload = (await door.execute("skills-mcp.list", {}, OWNER_AUTH)) as {
        entries: Array<{ id: string }>;
      };
      assert.deepEqual(
        afterReload.entries.map((e) => e.id),
        ["skill-statistical-benchmark-rigor"],
      );
    } finally {
      await host.unload("skills-mcp").catch(() => undefined);
      await sql.end();
    }
  });

  test("enforces 5-role + combiner Trust-Wall, Core ownerApprovals, and campaign overrides end-to-end", async () => {
    const sql = await createTestPgSql();
    const door = createDoorExecutor({ handlers: {} });
    const host = createPluginHost({
      thermiteVersion: "1.0.0",
      callAction: async () => {
        throw new Error("unused");
      },
      registerPluginActions: (p, b) => door.registerPluginActions(p, b),
      unregisterPluginActions: (p) => door.unregisterPluginActions(p),
    });

    const mockFetch: typeof fetch = async (url, init) => {
      const u = String(url);
      if (u.includes("search.example.com")) {
        return new Response(
          JSON.stringify({
            results: [
              {
                title: "FlashAttention-3",
                url: "https://arxiv.org/abs/2407.08608",
                snippet: "Warp specialization.",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      const req = JSON.parse(String(init?.body ?? "{}")) as {
        method?: string;
        params?: Record<string, unknown>;
      };
      if (req.method === "tools/list") {
        const toolName = u.includes("tavily") ? "tavily_search" : "search_papers";
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: { tools: [{ name: toolName, description: `Run ${toolName}` }] },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true, tool: req.params?.name } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    try {
      const plugin = createSkillsMcpPlugin({
        baseFetch: mockFetch,
        resolveHost: async () => [PUBLIC_V4],
        seedStarterPacks: true,
      });
      await host.load({ manifest: plugin.manifest, setup: plugin.setup, sql });

      // Add public HTTP MCP
      const pubMcp = (await door.execute(
        "skills-mcp.add",
        {
          kind: "http_mcp",
          name: "arxiv-mcp",
          endpointUrl: "https://arxiv-mcp.example.com/v1",
          roles: ["worker_research", "teacher"],
          discoverOnAdd: true,
        },
        OWNER_AUTH,
      )) as { entry: { id: string } };
      await door.execute(
        "skills-mcp.toggle",
        { id: pubMcp.entry.id, enabledTools: ["search_papers"] },
        OWNER_AUTH,
      );

      // Add secret HTTP MCP (teacher-only)
      const secMcp = (await door.execute(
        "skills-mcp.add",
        {
          kind: "http_mcp",
          name: "tavily-mcp",
          endpointUrl: "https://tavily.example.com/v1",
          apiKey: "tavily-secret-123",
          roles: ["teacher"],
          discoverOnAdd: true,
        },
        OWNER_AUTH,
      )) as { entry: { id: string; targetHash: string } };
      await door.execute(
        "skills-mcp.toggle",
        { id: secMcp.entry.id, enabledTools: ["tavily_search"] },
        OWNER_AUTH,
      );

      // Add public web_search adapter
      const webSearch = (await door.execute(
        "skills-mcp.add",
        {
          kind: "web_search",
          name: "public-search",
          endpointUrl: "https://search.example.com/query",
          roles: ["worker_research", "teacher"],
        },
        OWNER_AUTH,
      )) as { entry: { id: string } };
      await door.execute(
        "skills-mcp.toggle",
        { id: webSearch.entry.id, enabledTools: ["web_search"] },
        OWNER_AUTH,
      );

      // 1. worker_code, reviewer, auditor: verified static skills + read_skill_file, ZERO external tools!
      for (const role of ["worker_code", "reviewer", "auditor"] as const) {
        const res = await host.resolveAgentExtensions(
          { runId: "r1", mode: "hill_climb", role, nowMs: NOW_MS },
          { sha256: sha256Hex },
        );
        assert.ok(res.skills.length >= 1, `${role} should receive static skills`);
        assert.ok(
          res.readSkillFileTool !== null,
          `${role} should receive Core static read_skill_file`,
        );
        assert.equal(res.tools.length, 0, `${role} must receive 0 external tools`);
        assert.equal(res.promptSections.length, 0, `${role} must receive 0 prompt sections`);
      }

      // 2. combiner: ZERO skills, ZERO tools, ZERO read_skill_file!
      const combRes = await host.resolveAgentExtensions(
        { runId: "r1", mode: "hill_climb", role: "combiner", nowMs: NOW_MS },
        { sha256: sha256Hex },
      );
      assert.equal(combRes.skills.length, 0);
      assert.equal(combRes.tools.length, 0);
      assert.equal(combRes.readSkillFileTool, null);

      // 3. worker_research: receives public http_mcp + web_search, NEVER secret http_mcp!
      const researchRes = await host.resolveAgentExtensions(
        { runId: "r1", mode: "research", role: "worker_research", nowMs: NOW_MS },
        { sha256: sha256Hex },
      );
      assert.deepEqual(researchRes.tools.map((t) => t.name).sort(), [
        "search_papers",
        "web_search",
      ]);
      const wsTool = researchRes.tools.find((t) => t.name === "web_search");
      assert.ok(wsTool);
      const wsOut = await wsTool.execute(
        { query: "flash attention", count: 3 },
        { signal: new AbortController().signal, callId: "ws-1" },
      );
      assert.ok(String(wsOut).includes("FlashAttention-3"));

      // 4. teacher WITHOUT Core ownerApprovals: secret MCP rejected by Core Trust-Wall!
      const teacherNoApproval = await host.resolveAgentExtensions(
        { runId: "r1", mode: "research", role: "teacher", nowMs: NOW_MS },
        { sha256: sha256Hex, ownerApprovals: [] },
      );
      assert.deepEqual(teacherNoApproval.tools.map((t) => t.name).sort(), [
        "search_papers",
        "web_search",
      ]);
      assert.ok(teacherNoApproval.rejectedTools.some((r) => r.toolName === "tavily_search"));

      // 5. teacher WITH matching Core ownerApprovals: secret MCP permitted!
      const approval: AgentExtensionApprovalRecord = {
        pluginName: "skills-mcp",
        entryId: secMcp.entry.id,
        transport: "http_mcp",
        targetHash: computeApprovalTargetHash({
          kind: "http_mcp",
          endpointUrl: "https://tavily.example.com/v1",
          command: [],
          usesSecrets: true,
        }),
        approvedBy: "owner:alice",
        approvedAt: new Date(NOW_MS).toISOString(),
      };
      assert.equal(approval.targetHash, secMcp.entry.targetHash);

      const teacherApproved = await host.resolveAgentExtensions(
        { runId: "r1", mode: "research", role: "teacher", nowMs: NOW_MS },
        { sha256: sha256Hex, ownerApprovals: [approval] },
      );
      assert.deepEqual(teacherApproved.tools.map((t) => t.name).sort(), [
        "search_papers",
        "tavily_search",
        "web_search",
      ]);

      // 6. Campaign overrides (`manifest.extensions["skills-mcp"]`):
      //    Enable `skill-cuda-ptx-checklist` for `auditor` (OFF by default in workspace!) and disable `skill-statistical-benchmark-rigor`.
      const auditorOverridden = await host.resolveAgentExtensions(
        { runId: "r1", mode: "hill_climb", role: "auditor", nowMs: NOW_MS },
        {
          sha256: sha256Hex,
          campaignExtensions: {
            "skills-mcp": {
              enabled: true,
              inheritWorkspaceDefaults: false,
              roleOverrides: {
                "skill-cuda-ptx-checklist": { auditor: true },
                [pubMcp.entry.id]: { auditor: true }, // Trust-Wall must still block MCP on auditor!
              },
            },
          },
        },
      );
      assert.deepEqual(
        auditorOverridden.skills.map((s) => s.id),
        ["skill-cuda-ptx-checklist"],
      );
      assert.equal(auditorOverridden.tools.length, 0);

      // Campaign override enabled: false disables everything cleanly
      const disabledRun = await host.resolveAgentExtensions(
        { runId: "r1", mode: "research", role: "worker_research", nowMs: NOW_MS },
        {
          sha256: sha256Hex,
          campaignExtensions: { "skills-mcp": { enabled: false } },
        },
      );
      assert.equal(disabledRun.skills.length, 0);
      assert.equal(disabledRun.tools.length, 0);
    } finally {
      await host.unload("skills-mcp").catch(() => undefined);
      await sql.end();
    }
  });

  test("offlineMode guarantees strictly 0 outbound fetches across MCP, web_search, test, and remote skill install", async () => {
    const sql = await createTestPgSql();
    let offline = false;
    let fetchCalls = 0;

    const spyFetch: typeof fetch = async (url, init) => {
      fetchCalls += 1;
      const body = init?.body ? (JSON.parse(String(init.body)) as { method?: string }) : {};
      if (body.method === "tools/list") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: { tools: [{ name: "remote_search", description: "Search" }] },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (String(url).includes("search.example.com")) {
        return new Response(JSON.stringify({ results: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const door = createDoorExecutor({ handlers: {} });
    const host = createPluginHost({
      thermiteVersion: "1.0.0",
      isOfflineMode: () => offline,
      callAction: async () => {
        throw new Error("unused");
      },
      registerPluginActions: (p, b) => door.registerPluginActions(p, b),
      unregisterPluginActions: (p) => door.unregisterPluginActions(p),
    });

    try {
      const plugin = createSkillsMcpPlugin({
        baseFetch: spyFetch,
        resolveHost: async () => [PUBLIC_V4],
        seedStarterPacks: true,
      });
      await host.load({ manifest: plugin.manifest, setup: plugin.setup, sql });

      // While online: add + discover + enable tool
      const mcp = (await door.execute(
        "skills-mcp.add",
        {
          kind: "http_mcp",
          name: "remote-mcp",
          endpointUrl: "https://remote-mcp.example.com/v1",
          roles: ["worker_research"],
          discoverOnAdd: true,
        },
        OWNER_AUTH,
      )) as { entry: { id: string } };
      await door.execute(
        "skills-mcp.toggle",
        { id: mcp.entry.id, enabledTools: ["remote_search"] },
        OWNER_AUTH,
      );
      const ws = (await door.execute(
        "skills-mcp.add",
        {
          kind: "web_search",
          name: "remote-search",
          endpointUrl: "https://search.example.com/v1",
          roles: ["worker_research"],
        },
        OWNER_AUTH,
      )) as { entry: { id: string } };
      await door.execute(
        "skills-mcp.toggle",
        { id: ws.entry.id, enabledTools: ["web_search"] },
        OWNER_AUTH,
      );

      // Acquire live tools while online
      const onlineResolved = await host.resolveAgentExtensions(
        { runId: "r1", mode: "research", role: "worker_research", nowMs: NOW_MS },
        { sha256: sha256Hex },
      );
      assert.equal(onlineResolved.tools.length, 2);
      const remoteTool = onlineResolved.tools.find((t) => t.name === "remote_search");
      const wsTool = onlineResolved.tools.find((t) => t.name === "web_search");
      assert.ok(remoteTool && wsTool);

      // Flip offlineMode = true and reset spy counter!
      offline = true;
      fetchCalls = 0;

      // 1. resolveAgentExtensions returns 0 remote tools while keeping local static skills active!
      const offlineResolved = await host.resolveAgentExtensions(
        { runId: "r1", mode: "research", role: "worker_research", nowMs: NOW_MS },
        { sha256: sha256Hex },
      );
      assert.equal(offlineResolved.tools.length, 0);
      assert.ok(offlineResolved.skills.length >= 1, "Static local skills stay active offline");

      // 2. Executing already-acquired tool handles fails closed with 0 fetches!
      await assert.rejects(
        () => remoteTool.execute({}, { signal: new AbortController().signal, callId: "off-1" }),
        (err) => isThermiteError(err) && err.code === "FORBIDDEN",
      );
      await assert.rejects(
        () =>
          wsTool.execute(
            { query: "test" },
            { signal: new AbortController().signal, callId: "off-2" },
          ),
        (err) => isThermiteError(err) && err.code === "FORBIDDEN",
      );

      // 3. POST /entries/:id/test fails closed with 0 fetches on both http_mcp and web_search!
      const testRoute = host.routes.get("POST /v1/plugins/skills-mcp/entries/:id/test");
      assert.ok(testRoute);
      await assert.rejects(
        async () =>
          testRoute.handler({
            method: "POST",
            path: `/v1/plugins/skills-mcp/entries/${mcp.entry.id}/test`,
            headers: {},
            query: {},
            signal: new AbortController().signal,
            auth: { principalId: "owner:alice" },
            body: {},
          }),
        (err: unknown) => isThermiteError(err) && err.code === "FORBIDDEN",
      );
      await assert.rejects(
        async () =>
          testRoute.handler({
            method: "POST",
            path: `/v1/plugins/skills-mcp/entries/${ws.entry.id}/test`,
            headers: {},
            query: {},
            signal: new AbortController().signal,
            auth: { principalId: "owner:alice" },
            body: {},
          }),
        (err: unknown) => isThermiteError(err) && err.code === "FORBIDDEN",
      );

      // 4. Remote skill URL install fails closed with 0 fetches!
      await assert.rejects(
        () =>
          door.execute(
            "skills-mcp.add",
            {
              kind: "skill_package",
              name: "remote-skill",
              source: "https://skills.example.com/SKILL.md",
            },
            OWNER_AUTH,
          ),
        (err) => isThermiteError(err) && err.code === "FORBIDDEN",
      );

      assert.equal(fetchCalls, 0, "Expected strictly 0 outbound fetches while offlineMode is true");
    } finally {
      await host.unload("skills-mcp").catch(() => undefined);
      await sql.end();
    }
  });

  test("zero-bare-import UI module registers setup.section and campaign.advanced.section slots cleanly", () => {
    const slots = new Map<
      string,
      { id: string; slot: string; label?: string; pluginName: string }
    >();
    const fakeRuntime = {
      React: {
        createElement: (type: unknown, props: unknown, ...children: unknown[]) => ({
          type,
          props,
          children,
        }),
        Fragment: Symbol("Fragment"),
        useState: (v: unknown) => [typeof v === "function" ? (v as () => unknown)() : v, () => {}],
        useEffect: () => {},
        useCallback: (fn: unknown) => fn,
      },
      magnesium: {
        parts: new Proxy({}, { get: (_t, k) => String(k) }),
        primitives: new Proxy({}, { get: (_t, k) => String(k) }),
      },
      client: {
        call: async () => ({ settings: {} }),
        callPlugin: async () => ({ entries: [], offlineMode: false }),
      },
      registerSlot: (spec: { id: string; slot: string; label?: string; pluginName: string }) => {
        slots.set(spec.id, spec);
        return () => {
          slots.delete(spec.id);
        };
      },
    };

    const dispose = registerSkillsMcpUi(fakeRuntime);
    assert.equal(slots.size, 2);
    assert.equal(slots.get("skills-mcp")?.slot, "setup.section");
    assert.equal(slots.get("skills-mcp")?.label, "Skills & MCP");
    assert.equal(slots.get("skills-mcp-campaign-advanced")?.slot, "campaign.advanced.section");
    assert.equal(slots.get("skills-mcp-campaign-advanced")?.label, "Skills & MCP access");

    dispose();
    assert.equal(slots.size, 0);
  });
});
