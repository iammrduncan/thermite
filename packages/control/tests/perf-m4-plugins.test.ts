import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { createDoorExecutor, type DoorAuth } from "@thermite/core/api";
import { createPluginHost, type PluginSql } from "@thermite/core/plugin";
import { createGrantFromProfile, type PolicyGrant } from "@thermite/core/policy";
import type { ControlBus } from "../src/bus/control-bus.ts";
import {
  createStatQueryBatcher,
  loadDashboardLabelMaps,
} from "../src/plugins/dashboards/ui/client.mjs";
import { syncGiteaPullRequest } from "../src/plugins/git-sync/gitea.ts";
import { syncGitHubPullRequest } from "../src/plugins/git-sync/github.ts";
import { syncGitLabMergeRequest } from "../src/plugins/git-sync/gitlab.ts";
import { createNatsMonitor } from "../src/plugins/nats/monitor.ts";
import { createNotebooksStore } from "../src/plugins/notebooks/src/store.ts";
import { createStubThermyBackend } from "../src/plugins/thermy/src/backend.ts";
import { createThermyPlugin } from "../src/plugins/thermy/src/index.ts";
import {
  computeIsNoModel,
  createThermyStore,
  registerThermyUi,
} from "../src/plugins/thermy/ui/client.mjs";
import { createPluginSql } from "../src/record/pg.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

const NOTEBOOKS_001_SQL = readFileSync(
  new URL("../src/plugins/notebooks/migrations/001_init.sql", import.meta.url),
  "utf8",
);

function makeAuth(
  principalId = "owner:alice",
  profile: "owner" | "operator" = "owner",
): DoorAuth & { grant: PolicyGrant } {
  return {
    principalId,
    grant: createGrantFromProfile({
      id: `grant-${principalId}`,
      label: principalId,
      profile,
      grantedBy: "test",
    }),
    nowMs: Date.now(),
  };
}

function wrapPluginSqlSpy(pluginSql: PluginSql, recorded: string[]): PluginSql {
  const fn = ((strings: TemplateStringsArray, ...values: unknown[]) => {
    recorded.push(strings.join("?"));
    return pluginSql(strings, ...values);
  }) as PluginSql;
  if (pluginSql.unsafe) {
    const rawUnsafe = pluginSql.unsafe;
    fn.unsafe = <T extends Record<string, unknown>>(query: string, params?: readonly unknown[]) => {
      recorded.push(query);
      return rawUnsafe<T>(query, params);
    };
  }
  if (pluginSql.begin) {
    const rawBegin = pluginSql.begin;
    fn.begin = <T>(cb: (tx: PluginSql) => Promise<T>) => rawBegin(cb);
  }
  return fn;
}

describe("M4 Bundled Plugins Performance & Hydration", () => {
  describe("Notebooks: 002_cell_count.sql migration & TOAST-free notebooks.list", () => {
    test("backfills legacy rows via 002_cell_count.sql, maintains cell_count on writes, and skips doc_json in notebooks.list", async () => {
      const baseSql = await createTestPgSql();
      try {
        const pluginSql = await createPluginSql(baseSql, "notebooks");

        // 1. Simulate pre-M4 v1.0.0-alpha.3 schema (001_init.sql only) with a legacy notebook row.
        for (const stmt of NOTEBOOKS_001_SQL.split(";")
          .map((s) => s.trim())
          .filter(Boolean)) {
          await pluginSql.unsafe?.(stmt);
        }
        const legacyDoc = {
          nbformat: 4,
          nbformat_minor: 5,
          metadata: {},
          cells: [
            {
              id: "c1",
              cell_type: "code",
              metadata: {},
              source: "1+1",
              execution_count: null,
              outputs: [],
            },
            { id: "c2", cell_type: "markdown", metadata: {}, source: "# hi" },
            {
              id: "c3",
              cell_type: "code",
              metadata: {},
              source: "2+2",
              execution_count: null,
              outputs: [],
            },
          ],
        };
        await pluginSql.unsafe?.(
          `INSERT INTO notebooks (
            id, title, description, scope, scope_id, default_target_json, doc_json, revision, html_trusted, workspace_volume
          ) VALUES ($1, $2, '', 'workspace', NULL, '{}'::jsonb, $3::jsonb, 1, FALSE, 'nbvol-legacy')`,
          ["nb-legacy", "Legacy Notebook", JSON.stringify(legacyDoc)],
        );
        // Simulate real PostgreSQL 18 + postgres.js double-encoded JSONB string row (jsonb_typeof = 'string')
        // and a defensive non-JSON string row that must be ignored without error.
        await pluginSql.unsafe?.(
          `INSERT INTO notebooks (
            id, title, description, scope, scope_id, default_target_json, doc_json, revision, html_trusted, workspace_volume
          ) VALUES ($1, $2, '', 'workspace', NULL, '{}'::jsonb, to_jsonb($3::text), 1, FALSE, 'nbvol-double')`,
          ["nb-double-encoded", "Double-Encoded PG18 Notebook", JSON.stringify(legacyDoc)],
        );
        await pluginSql.unsafe?.(
          `INSERT INTO notebooks (
            id, title, description, scope, scope_id, default_target_json, doc_json, revision, html_trusted, workspace_volume
          ) VALUES ($1, $2, '', 'workspace', NULL, '{}'::jsonb, to_jsonb($3::text), 1, FALSE, 'nbvol-plain')`,
          ["nb-plain-string", "Non-JSON String Row", "not-a-json-object"],
        );

        // 2. Wrap pluginSql to record every SQL query string.
        const executedQueries: string[] = [];
        const spySql = wrapPluginSqlSpy(pluginSql, executedQueries);

        const store = createNotebooksStore(spySql);
        await store.init();
        // Verify idempotent re-run of init (001 + 002) succeeds cleanly.
        await store.init();

        const grant = makeAuth().grant;

        // 3. Create + Save + Import notebooks and verify write-maintained cell_count.
        const created = await store.create(grant, "owner", {
          id: "nb-created",
          title: "Created NB",
          doc: {
            nbformat: 4,
            nbformat_minor: 5,
            metadata: {},
            cells: [
              {
                id: "a1",
                cell_type: "code",
                metadata: {},
                source: "x = 1",
                execution_count: null,
                outputs: [],
              },
              {
                id: "a2",
                cell_type: "code",
                metadata: {},
                source: "x + 1",
                execution_count: null,
                outputs: [],
              },
            ],
          },
        });
        assert.equal(created.cellCount, 2);

        const saved = await store.save(grant, "owner", {
          notebookId: "nb-created",
          expectedRevision: 1,
          doc: {
            nbformat: 4,
            nbformat_minor: 5,
            metadata: {},
            cells: [
              {
                id: "a1",
                cell_type: "code",
                metadata: {},
                source: "x = 1",
                execution_count: null,
                outputs: [],
              },
              {
                id: "a2",
                cell_type: "code",
                metadata: {},
                source: "x + 1",
                execution_count: null,
                outputs: [],
              },
              {
                id: "a3",
                cell_type: "code",
                metadata: {},
                source: "x + 2",
                execution_count: null,
                outputs: [],
              },
              { id: "a4", cell_type: "markdown", metadata: {}, source: "done" },
            ],
          },
        });
        assert.equal(saved.cellCount, 4);

        const imported = await store.importNotebook(grant, "owner", {
          id: "nb-imported",
          title: "Imported NB",
          ipynb: {
            nbformat: 4,
            nbformat_minor: 5,
            metadata: {},
            cells: [{ id: "i1", cell_type: "markdown", metadata: {}, source: "imported" }],
          },
        });
        assert.equal(imported.cellCount, 1);

        // 4. Verify notebooks.list returns exact cellCount WITHOUT selecting doc_json!
        executedQueries.length = 0;
        const listed = await store.list(grant);
        assert.equal(executedQueries.length, 1);
        assert.doesNotMatch(
          executedQueries[0] ?? "",
          /\bdoc_json\b/i,
          "notebooks.list SQL must NEVER select TOASTed doc_json",
        );
        assert.match(executedQueries[0] ?? "", /\bcell_count\b/i);

        const byId = new Map(listed.map((n) => [n.id, n]));
        assert.equal(
          byId.get("nb-legacy")?.cellCount,
          3,
          "002_cell_count.sql must backfill legacy row",
        );
        assert.equal(
          byId.get("nb-double-encoded")?.cellCount,
          3,
          "002_cell_count.sql must unwrap and backfill double-encoded JSONB string rows on real PG 18",
        );
        assert.equal(
          byId.get("nb-plain-string")?.cellCount,
          0,
          "002_cell_count.sql must safely leave non-object JSONB string rows at 0",
        );
        assert.equal(byId.get("nb-created")?.cellCount, 4, "save must update cell_count");
        assert.equal(byId.get("nb-imported")?.cellCount, 1, "import must set cell_count");

        // 5. Verify limit / offset pagination on store.list.
        const page1 = await store.list(grant, { limit: 2, offset: 0 });
        const page2 = await store.list(grant, { limit: 2, offset: 2 });
        assert.equal(page1.length, 2);
        assert.equal(page2.length, 2);
        assert.notEqual(page1[0]?.id, page2[0]?.id);
      } finally {
        await baseSql.end();
      }
    });
  });

  describe("Thermy: pagination, session_owners filter, keepalive, campaign-names cache & lazy UI boot", () => {
    test("thermy.session_get paginates with limit/beforeTurnId/hasMore, sessions_list filters session_owners by principal, getCampaignNames memoizes, and /stream sends keepalive", async () => {
      const baseSql = await createTestPgSql();
      let nowMs = Date.parse("2026-12-29T00:00:00.000Z");
      let campaignNameFetches = 0;
      const recordedSql: string[] = [];

      try {
        const rawPluginSql = await createPluginSql(baseSql, "thermy");
        const spySql = wrapPluginSqlSpy(rawPluginSql, recordedSql);

        const door = createDoorExecutor({
          handlers: {},
          installedPluginPrefixes: ["thermy"],
        });
        const host = createPluginHost({
          thermiteVersion: "1.0.0",
          callAction: (name, input, grant) =>
            door.execute(name, input, { principalId: "plugin:thermy", grant, nowMs }),
          registerPluginActions: (p, b) => door.registerPluginActions(p, b),
          unregisterPluginActions: (p) => door.unregisterPluginActions(p),
        });

        const stubBackend = createStubThermyBackend({ now: () => nowMs });
        const def = createThermyPlugin({
          backend: stubBackend,
          now: () => nowMs,
          streamKeepaliveMs: 25,
          getCampaignNames: async () => {
            campaignNameFetches += 1;
            return new Map([["camp_1", "Alpha Campaign"]]);
          },
        });
        await host.load({ manifest: def.manifest, setup: def.setup, sql: spySql });

        const alice = makeAuth("owner:alice", "owner");
        const bob = makeAuth("token:bob", "operator");

        // 1. Send 5 turns in Alice's session and 1 turn in Bob's session.
        let aliceSessionId = "";
        for (let i = 1; i <= 5; i += 1) {
          nowMs += 1000;
          const sent = (await door.execute(
            "thermy.send",
            { text: `Turn ${i}`, ...(aliceSessionId ? { sessionId: aliceSessionId } : {}) },
            alice,
          )) as { sessionId: string };
          aliceSessionId = sent.sessionId;
        }
        await door.execute("thermy.send", { text: "Bob private turn" }, bob);

        // 2. Verify thermy.session_get pagination (limit + beforeTurnId + hasMore).
        const full = (await door.execute(
          "thermy.session_get",
          { sessionId: aliceSessionId },
          alice,
        )) as { session: { turns: Array<{ id: string; userText?: string }>; hasMore?: boolean } };
        assert.equal(full.session.turns.length, 5);
        assert.equal(full.session.hasMore, undefined);

        const p1 = (await door.execute(
          "thermy.session_get",
          { sessionId: aliceSessionId, limit: 2 },
          alice,
        )) as { session: { turns: Array<{ id: string; userText?: string }>; hasMore?: boolean } };
        assert.deepEqual(
          p1.session.turns.map((t) => t.userText),
          ["Turn 4", "Turn 5"],
        );
        assert.equal(p1.session.hasMore, true);

        const p1FirstId = p1.session.turns[0]?.id;
        assert.ok(p1FirstId);
        const p2 = (await door.execute(
          "thermy.session_get",
          { sessionId: aliceSessionId, limit: 2, beforeTurnId: p1FirstId },
          alice,
        )) as { session: { turns: Array<{ id: string; userText?: string }>; hasMore?: boolean } };
        assert.deepEqual(
          p2.session.turns.map((t) => t.userText),
          ["Turn 2", "Turn 3"],
        );
        assert.equal(p2.session.hasMore, true);

        const p2FirstId = p2.session.turns[0]?.id;
        assert.ok(p2FirstId);
        const p3 = (await door.execute(
          "thermy.session_get",
          { sessionId: aliceSessionId, limit: 2, beforeTurnId: p2FirstId },
          alice,
        )) as { session: { turns: Array<{ id: string; userText?: string }>; hasMore?: boolean } };
        assert.deepEqual(
          p3.session.turns.map((t) => t.userText),
          ["Turn 1"],
        );
        assert.equal(p3.session.hasMore, false);

        // 3. Verify sessions_list filters session_owners by WHERE owner_principal_id = ...
        recordedSql.length = 0;
        const listed = (await door.execute("thermy.sessions_list", {}, alice)) as {
          sessions: Array<{ id: string; title: string }>;
        };
        assert.equal(listed.sessions.length, 1);
        assert.equal(listed.sessions[0]?.id, aliceSessionId);
        const ownerQueries = recordedSql.filter((q) => /FROM\s+session_owners/i.test(q));
        assert.ok(ownerQueries.length >= 1, "expected session_owners query");
        for (const q of ownerQueries) {
          assert.match(
            q,
            /WHERE\s+owner_principal_id\s*=/i,
            `session_owners query must filter by owner_principal_id, got: ${q}`,
          );
        }

        // 4. Verify getCampaignNames 5s TTL memoization.
        campaignNameFetches = 0;
        nowMs += 10_000;
        await door.execute("thermy.briefing_get", {}, alice);
        await door.execute("thermy.inbox_list", {}, alice);
        await door.execute("thermy.sessions_list", {}, alice);
        assert.equal(campaignNameFetches, 1, "getCampaignNames must be memoized within 5s TTL");
        nowMs += 6_000;
        await door.execute("thermy.briefing_get", {}, alice);
        assert.equal(campaignNameFetches, 2, "getCampaignNames must refresh after 5s TTL");

        // 5. Verify /stream emits `: ping\n\n` keepalive and cleans up cleanly on abort.
        const streamEp = host.routes.get("GET /v1/plugins/thermy/stream");
        assert.ok(streamEp, "expected /stream route registered");
        const streamAc = new AbortController();
        const streamRes = await streamEp.handler({
          method: "GET",
          path: "/v1/plugins/thermy/stream",
          headers: {},
          query: {},
          auth: { principalId: alice.principalId },
          grant: alice.grant,
          signal: streamAc.signal,
        });
        assert.equal(streamRes.status, 200);
        const reader = (streamRes.body as ReadableStream<Uint8Array>).getReader();
        const decoder = new TextDecoder();
        let received = "";
        try {
          const first = await reader.read();
          received += decoder.decode(first.value);
          assert.match(received, /event:\s*ready/);
          const second = await reader.read();
          received += decoder.decode(second.value);
          assert.match(received, /: ping\n\n/, "expected ': ping\\n\\n' SSE keepalive frame");
        } finally {
          streamAc.abort();
          await reader.cancel().catch(() => undefined);
          reader.releaseLock();
        }

        await host.unload("thermy");
      } finally {
        await baseSql.end();
      }
    });

    test("Decision 3A lazy UI boot calls <= 1 thermy.status + 0 SSE, computeIsNoModel respects providersError, Morning Desk renders Skeleton, and rAF coalesces deltas", async () => {
      const pluginCalls: Array<{ method: string; path: string }> = [];
      const coreCalls: Array<{ action: string; input: unknown }> = [];
      const openedEventSources: string[] = [];
      const sseListeners = new Map<string, Array<(ev: { data: string }) => void>>();

      const origEventSource = (globalThis as Record<string, unknown>).EventSource;
      const origRaf = (globalThis as Record<string, unknown>).requestAnimationFrame;
      const origCancelRaf = (globalThis as Record<string, unknown>).cancelAnimationFrame;

      class FakeEventSource {
        url: string;
        constructor(url: string) {
          this.url = url;
          openedEventSources.push(url);
        }
        addEventListener(type: string, fn: (ev: { data: string }) => void) {
          const arr = sseListeners.get(type) ?? [];
          arr.push(fn);
          sseListeners.set(type, arr);
        }
        close() {}
      }

      const rafQueue: Array<() => void> = [];
      (globalThis as Record<string, unknown>).EventSource = FakeEventSource;
      (globalThis as Record<string, unknown>).requestAnimationFrame = (cb: () => void) => {
        rafQueue.push(cb);
        return rafQueue.length;
      };
      (globalThis as Record<string, unknown>).cancelAnimationFrame = () => {};

      const tabs = new Map<string, Record<string, unknown>>();
      const slots = new Map<string, Record<string, unknown>>();
      const createVNode = (
        type: unknown,
        props: Record<string, unknown> | null,
        ...children: unknown[]
      ) => ({ type, props: props ?? {}, children: children.flat() });
      const passthrough =
        (tag: string) =>
        ({ children, ...props }: Record<string, unknown>) =>
          createVNode(tag, props, ...(Array.isArray(children) ? children : [children]));

      const rt = {
        React: {
          Fragment: Symbol("Fragment"),
          createElement: createVNode,
          memo: <T>(c: T) => c,
          useCallback: <T>(fn: T) => fn,
          useMemo: <T>(fn: () => T) => fn(),
          useState: (init: unknown) => [
            typeof init === "function" ? (init as () => unknown)() : init,
            () => {},
          ],
          useEffect: () => {},
          useLayoutEffect: () => {},
          useRef: (v: unknown) => ({ current: v }),
          useSyncExternalStore: (_s: unknown, g: () => unknown) => g(),
        },
        magnesium: {
          parts: new Proxy(
            {
              Workbench: passthrough("mg-workbench"),
              WorkbenchBar: passthrough("mg-workbench-bar"),
              Act: passthrough("mg-act"),
              Count: passthrough("mg-count"),
              Dot: passthrough("mg-dot"),
              HairlineList: passthrough("mg-list"),
              HairlineRow: passthrough("mg-row"),
              TextLink: passthrough("mg-link"),
              Wrong: passthrough("mg-wrong"),
            },
            { get: (t, p: string) => (t as Record<string, unknown>)[p] ?? passthrough(p) },
          ),
          primitives: new Proxy(
            {
              Button: passthrough("mg-button"),
              Skeleton: passthrough("mg-skeleton"),
              MessageScrollerItem: passthrough("mg-scroller-item"),
            },
            { get: (t, p: string) => (t as Record<string, unknown>)[p] ?? passthrough(p) },
          ),
          loadChat: async () => ({}),
        },
        brand: {},
        navigate: () => {},
        registerTab: (spec: Record<string, unknown>) => {
          tabs.set(String(spec.id), spec);
          return () => tabs.delete(String(spec.id));
        },
        registerSlot: (spec: Record<string, unknown>) => {
          slots.set(String(spec.id), spec);
          return () => slots.delete(String(spec.id));
        },
        client: {
          call: async (action: string, input: unknown) => {
            coreCalls.push({ action, input });
            return { providers: [], models: [] };
          },
          callPlugin: async (method: string, path: string) => {
            pluginCalls.push({ method, path });
            if (path === "/v1/plugins/thermy/status") {
              return {
                enabled: true,
                backend: "stub",
                ready: true,
                model: "claude-sonnet-4-6",
                unreadInboxCount: 3,
                permissionMode: "ask",
                pendingAsksCount: 0,
              };
            }
            return { ok: true, sessions: [], items: [], asks: [], rules: [], plugins: [] };
          },
        },
      };

      const renderVTree = (node: unknown): unknown => {
        if (!node || typeof node !== "object") return node;
        if (Array.isArray(node)) return node.map(renderVTree);
        const vn = node as { type: unknown; props: Record<string, unknown>; children: unknown[] };
        if (typeof vn.type === "function") {
          return renderVTree(
            (vn.type as (p: Record<string, unknown>) => unknown)({
              ...vn.props,
              children: vn.children,
            }),
          );
        }
        return { ...vn, children: vn.children.map(renderVTree) };
      };
      const collectNodes = (
        node: unknown,
        out: Array<{ type: unknown; props: Record<string, unknown>; children: unknown[] }> = [],
      ) => {
        if (!node || typeof node !== "object") return out;
        if (Array.isArray(node)) {
          for (const item of node) collectNodes(item, out);
          return out;
        }
        const vn = node as { type: unknown; props: Record<string, unknown>; children: unknown[] };
        out.push(vn);
        for (const c of vn.children ?? []) collectNodes(c, out);
        return out;
      };

      try {
        // 1. registerThermyUi on non-Thermy tab: <= 1 lightweight thermy.status + 0 SSE!
        const dispose = registerThermyUi(rt);
        try {
          await new Promise((r) => setTimeout(r, 25));
          assert.deepEqual(pluginCalls, [{ method: "GET", path: "/v1/plugins/thermy/status" }]);
          assert.equal(coreCalls.length, 0, "non-Thermy boot must not call providers.list/models");
          assert.equal(openedEventSources.length, 0, "non-Thermy boot must open 0 SSE sockets");

          // InboxUnreadBadge renders unread count 3 immediately from status!
          const inboxTab = tabs.get("inbox") as { endComponent: () => unknown };
          const badgeTree = renderVTree(inboxTab.endComponent());
          const badgeNodes = collectNodes(badgeTree);
          assert.ok(
            badgeNodes.some((n) => n.type === "mg-count" && n.children.includes(3)),
            "InboxUnreadBadge must render unread count from lightweight thermy.status",
          );

          // campaign.guided readiness resolved from fast thermy.status without bot-plugins!
          const guidedSlot = slots.get("thermy-campaign-guided") as { ready?: boolean };
          assert.equal(guidedSlot.ready, true);

          // Morning Desk renders Magnesium <Skeleton> while briefing has not settled yet (no contradictory fallback copy).
          const homeSlot = slots.get("thermy-home") as {
            render: (ctx: Record<string, unknown>) => unknown;
          };
          const homeTree = renderVTree(
            homeSlot.render({
              navigate: () => {},
              homeContext: {
                loading: false,
                error: "",
                providersError: true,
                enabledProviders: 0,
                activeRuns: [],
                shownRuns: [],
                runs: [],
                needs: [],
                onlineCount: 1,
                drainingCount: 0,
                offlineCount: 0,
                runningCount: 0,
                pausedCount: 0,
                readinessMissing: [],
                readinessDismissed: false,
                blockedRunIds: new Set(),
              },
            }),
          );
          const homeNodes = collectNodes(homeTree);
          assert.ok(
            homeNodes.some((n) => n.props["data-testid"] === "thermy-briefing-headline-skeleton"),
            "Morning Desk headline must render Skeleton while briefing loads",
          );
          assert.ok(
            homeNodes.some((n) => n.props["data-testid"] === "thermy-briefing-skeleton"),
            "Morning Desk summary must render 2-line Skeleton while briefing loads",
          );
        } finally {
          dispose();
        }

        // 2. computeIsNoModel respects providersError (no false 'Thermy has no provider' flash).
        assert.equal(
          computeIsNoModel(
            { ready: true, model: "claude-sonnet-4-6" },
            { enabledProviders: 0, providersError: true },
          ),
          false,
        );
        assert.equal(
          computeIsNoModel(
            { ready: true, model: "claude-sonnet-4-6" },
            { enabledProviders: 0, providersError: false },
          ),
          true,
        );

        // 3. rAF coalesces rapid SSE delta frames into 1 store notification per animation frame.
        sseListeners.clear();
        openedEventSources.length = 0;
        const store = createThermyStore(rt);
        try {
          await store.ensureActive({ sessionId: "sess_raf" });
          assert.equal(openedEventSources.length, 1, "ensureActive must lazily open 1 SSE socket");
          store.update({
            activeSessionId: "sess_raf",
            sessionDetails: {
              sess_raf: {
                id: "sess_raf",
                title: "Stream",
                current: true,
                turns: [{ id: "t1", userText: "Hi", reply: "", done: false }],
              },
            },
          });
          let notifications = 0;
          const unsub = store.subscribe(() => {
            notifications += 1;
          });
          const emitDelta = (chunk: string) => {
            for (const fn of sseListeners.get("delta") ?? []) {
              fn({ data: JSON.stringify({ sessionId: "sess_raf", turnId: "t1", delta: chunk }) });
            }
          };
          emitDelta("Hel");
          emitDelta("lo ");
          emitDelta("wor");
          emitDelta("ld!");
          assert.equal(notifications, 0, "deltas must coalesce until rAF flush");
          assert.equal(rafQueue.length, 1, "multiple deltas in one frame must schedule only 1 rAF");
          const cb = rafQueue.shift();
          cb?.();
          assert.equal(notifications, 1, "rAF flush must emit exactly 1 store notification");
          const details = store.getState().sessionDetails as Record<
            string,
            { turns: Array<{ reply: string }> }
          >;
          assert.equal(details.sess_raf?.turns[0]?.reply, "Hello world!");
          unsub();
        } finally {
          store.dispose();
        }
      } finally {
        if (origEventSource === undefined) {
          delete (globalThis as Record<string, unknown>).EventSource;
        } else {
          (globalThis as Record<string, unknown>).EventSource = origEventSource;
        }
        if (origRaf === undefined) {
          delete (globalThis as Record<string, unknown>).requestAnimationFrame;
        } else {
          (globalThis as Record<string, unknown>).requestAnimationFrame = origRaf;
        }
        if (origCancelRaf === undefined) {
          delete (globalThis as Record<string, unknown>).cancelAnimationFrame;
        } else {
          (globalThis as Record<string, unknown>).cancelAnimationFrame = origCancelRaf;
        }
      }
    });
  });

  describe("Dashboards: includeCost: false label lookup cache & stat-tile coalescing", () => {
    test("loadDashboardLabelMaps requests runs.list({ limit: 200, includeCost: false }) and caches within TTL", async () => {
      const calls: Array<{ action: string; input: unknown }> = [];
      const client = {
        call: async (action: string, input: unknown) => {
          calls.push({ action, input });
          if (action === "runs.list") {
            return { runs: [{ runId: "run_1", campaignName: "Fast Run" }] };
          }
          if (action === "campaigns.list") {
            return { campaigns: [{ campaignId: "camp_1", name: "Fast Campaign" }] };
          }
          if (action === "machines.list") {
            return { machines: [{ machineId: "mach_1", name: "GPU-1" }] };
          }
          if (action === "providers.list") {
            return { providers: [{ id: "prv_1", name: "OpenAI" }] };
          }
          return {};
        },
      };

      const first = await loadDashboardLabelMaps(client, { nowMs: 1_000 });
      assert.equal(first.runNameById.run_1, "Fast Run");
      assert.equal(first.campaignNameById.camp_1, "Fast Campaign");
      assert.equal(first.machineNameById.mach_1, "GPU-1");
      assert.equal(first.providerNameById.prv_1, "OpenAI");

      const runsCall = calls.find((c) => c.action === "runs.list");
      assert.deepEqual(runsCall?.input, { limit: 200, includeCost: false });
      const campCall = calls.find((c) => c.action === "campaigns.list");
      assert.deepEqual(campCall?.input, { includeYaml: false });

      // Second call within TTL uses session cache (0 extra RPCs).
      const beforeCount = calls.length;
      const second = await loadDashboardLabelMaps(client, { nowMs: 10_000 });
      assert.equal(calls.length, beforeCount, "session cache must avoid duplicate label lookups");
      assert.equal(second.runNameById.run_1, "Fast Run");
    });

    test("createStatQueryBatcher coalesces identical-dataset groupBy: [] stat tiles into 1 analytics.query and supports abort", async () => {
      const queries: Array<{ spec: Record<string, unknown>; signal?: AbortSignal }> = [];
      const client = {
        call: async (action: string, input: unknown, opts?: { signal?: AbortSignal }) => {
          assert.equal(action, "analytics.query");
          const spec = input as Record<string, unknown>;
          queries.push({ spec, signal: opts?.signal });
          return {
            rows: [
              {
                cost_usd: 12.5,
                requests: 42,
                total_tokens: 9000,
                cache_read_tokens: 3000,
                p95_ms: 850,
                p50_ms: 210,
              },
            ],
          };
        },
      };

      const batcher = createStatQueryBatcher(client);
      const [r1, r2, r3] = (await Promise.all([
        batcher.query({
          dataset: "llm_requests",
          measures: [
            { agg: "sum", field: "cost_usd", alias: "cost_usd" },
            { agg: "count", alias: "requests" },
          ],
          groupBy: [],
          filters: [],
          orderBy: [],
          timeRange: "24h",
        }),
        batcher.query({
          dataset: "llm_requests",
          measures: [
            { agg: "sum", field: "total_tokens", alias: "total_tokens" },
            { agg: "sum", field: "cache_read_tokens", alias: "cache_read_tokens" },
          ],
          groupBy: [],
          filters: [],
          orderBy: [],
          timeRange: "24h",
        }),
        batcher.query({
          dataset: "llm_requests",
          measures: [
            { agg: "p95", field: "duration_ms", alias: "p95_ms" },
            { agg: "p50", field: "duration_ms", alias: "p50_ms" },
          ],
          groupBy: [],
          filters: [],
          orderBy: [],
          timeRange: "24h",
        }),
      ])) as Array<{ rows: Array<Record<string, number>> }>;

      assert.equal(queries.length, 1, "3 identical-dataset stat tiles must coalesce into 1 query");
      assert.equal((queries[0]?.spec.measures as unknown[] | undefined)?.length, 6);
      assert.deepEqual(r1?.rows[0], { cost_usd: 12.5, requests: 42 });
      assert.deepEqual(r2?.rows[0], { total_tokens: 9000, cache_read_tokens: 3000 });
      assert.deepEqual(r3?.rows[0], { p95_ms: 850, p50_ms: 210 });

      // Aborting before flush rejects caller and never issues analytics.query.
      const prevLen = queries.length;
      const ac = new AbortController();
      const pAborted = batcher.query(
        {
          dataset: "attempts",
          measures: [{ agg: "count", alias: "attempts" }],
          groupBy: [],
          filters: [],
          orderBy: [],
          timeRange: "24h",
        },
        { signal: ac.signal },
      );
      ac.abort();
      await assert.rejects(pAborted, { name: "AbortError" });
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(queries.length, prevLen);
    });
  });

  describe("NATS monitor cache & Git-Sync outbound timeout signals", () => {
    test("nats monitor.ts parallelizes stream fetches and caches getStreams for 2s TTL", async () => {
      let nowMs = 10_000;
      let streamInfoCalls = 0;
      let activeConcurrent = 0;
      let maxConcurrent = 0;
      const ac = new AbortController();

      const fakeBus = {
        natsAdmin: {
          servers: ["nats://127.0.0.1:4222"],
          getStreamInfo: async (name: string) => {
            streamInfoCalls += 1;
            activeConcurrent += 1;
            maxConcurrent = Math.max(maxConcurrent, activeConcurrent);
            await new Promise((r) => setTimeout(r, 10));
            activeConcurrent -= 1;
            return {
              config: {
                name,
                subjects: [`t.${name.toLowerCase()}.>`],
                retention: "limits",
                storage: "file",
                discard: "old",
                discard_new_per_subject: false,
                compression: "none",
                max_age: 0,
                max_bytes: -1,
                max_msgs_per_subject: -1,
                max_msg_size: -1,
                duplicate_window: 0,
              },
              state: {
                messages: 10,
                bytes: 1024,
                first_seq: 1,
                last_seq: 10,
                consumer_count: 1,
                num_subjects: 2,
              },
            };
          },
          listStreamConsumers: async () => [],
          getStreamSubjectsBounded: async () => ({ subjects: {}, total: 0, truncated: false }),
          sysRequest: async () => {
            throw new Error("unused");
          },
          getAccountInfo: async () => {
            throw new Error("unused");
          },
        },
      } as unknown as ControlBus;

      const monitor = createNatsMonitor({
        bus: fakeBus,
        now: () => nowMs,
        signal: ac.signal,
      });

      try {
        const params = {
          includeSubjects: false,
          maxSubjects: 50,
          overridesByStream: new Map(),
        };
        const first = await monitor.getStreams(params);
        assert.equal(first.streams.length, 3);
        assert.equal(streamInfoCalls, 3);
        assert.ok(
          maxConcurrent >= 2,
          `expected parallel stream queries, saw maxConcurrent=${maxConcurrent}`,
        );

        // Second call within 2s TTL hits cache (0 extra getStreamInfo calls).
        nowMs += 1_500;
        const second = await monitor.getStreams(params);
        assert.equal(streamInfoCalls, 3, "getStreams within 2s TTL must hit cache");
        assert.equal(second.streams.length, 3);

        // Advancing past 2s TTL refreshes.
        nowMs += 1_000;
        await monitor.getStreams(params);
        assert.equal(streamInfoCalls, 6, "getStreams after 2s TTL must refresh");

        // Explicit invalidation clears cache immediately.
        monitor.invalidateStreamsCache();
        await monitor.getStreams(params);
        assert.equal(streamInfoCalls, 9, "invalidateStreamsCache must force refresh");
      } finally {
        monitor.dispose();
        ac.abort();
      }
    });

    test("git-sync github/gitlab/gitea pass AbortSignal.timeout(15_000) and compose caller signal", async () => {
      const seenSignals: Array<AbortSignal | undefined> = [];
      const mockFetch: typeof fetch = async (input, init) => {
        seenSignals.push(init?.signal ?? undefined);
        const url = String(input);
        const method = init?.method ?? "GET";
        if (method === "GET") {
          return new Response(JSON.stringify([]), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.includes("/merge_requests")) {
          return new Response(
            JSON.stringify({
              iid: 7,
              web_url: "https://gitlab.example/org/repo/-/merge_requests/7",
              source_branch: "feat/opt",
              target_branch: "main",
            }),
            { status: 201, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({ number: 5, html_url: "https://github.com/org/repo/pull/5" }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      };

      const callerAc = new AbortController();
      await syncGitHubPullRequest({
        remoteUrl: "https://github.com/org/repo.git",
        head: "feat/opt",
        base: "main",
        title: "Opt",
        body: "Body",
        token: "ghp_test",
        fetch: mockFetch,
        signal: callerAc.signal,
      });
      await syncGitLabMergeRequest({
        remoteUrl: "https://gitlab.example/org/repo.git",
        head: "feat/opt",
        base: "main",
        title: "Opt",
        body: "Body",
        token: "glpat_test",
        fetch: mockFetch,
        signal: callerAc.signal,
      });
      await syncGiteaPullRequest({
        remoteUrl: "https://codeberg.org/org/repo.git",
        head: "feat/opt",
        base: "main",
        title: "Opt",
        body: "Body",
        token: "gt_test",
        fetch: mockFetch,
        signal: callerAc.signal,
      });

      assert.equal(seenSignals.length, 6, "2 requests (GET + POST) per forge");
      for (const sig of seenSignals) {
        assert.ok(sig instanceof AbortSignal, "every forge fetch must receive an AbortSignal");
        assert.equal(sig.aborted, false);
      }

      // Aborting caller signal propagates into the composed signal.
      callerAc.abort();
      for (const sig of seenSignals) {
        assert.equal(sig?.aborted, true, "caller abort must propagate through AbortSignal.any");
      }
    });
  });
});
