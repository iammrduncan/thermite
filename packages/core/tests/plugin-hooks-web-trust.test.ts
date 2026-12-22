import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
  AGENT_EXTENSION_APPROVAL_TRANSPORTS,
  AGENT_EXTENSION_JUDGE_AIRGAPPED_ROLES,
  AGENT_EXTENSION_TOOL_TRANSPORTS,
  AGENT_EXTENSION_WEB_TRANSPORTS,
  type AgentExtensionApprovalRecord,
  AgentExtensionApprovalRecordSchema,
  type AgentExtensionRole,
  type AgentExtensionStage,
  type AgentExtensionTool,
  type AgentRoleExtension,
  actionToJsonSchema,
  BUNDLED_WEB_PLUGIN_NAME,
  CORE_ACTIONS,
  type CoreActionHandlers,
  cliCommandPath,
  compileMcpTools,
  createDoorExecutor,
  createGrantFromProfile,
  createPluginHookRegistry,
  createPluginHost,
  createThermiteClient,
  DEFAULT_PLUGIN_BREAKS,
  DEFAULT_PLUGIN_HOOK_PRIORITY,
  DEFAULT_PLUGIN_HOOK_TIMEOUT_MS,
  getCoreAction,
  isBundledWebBillingKeyTool,
  isCampaignWorkerCodeWebOptIn,
  isJudgeAirGappedRole,
  isPluginHookEvent,
  isRemoteExtensionTransport,
  isThermiteError,
  MAX_HOOK_EXTRA_PROMPT_BYTES,
  mcpToolName,
  PLUGIN_HOOK_EVENTS,
  type PluginApi,
  type PluginHookEvent,
  type PluginHookFailure,
  PluginHookTimeoutError,
  RESERVED_CORE_TOOL_NAMES,
  resolveAgentRoleExtensions,
  runPluginHooks,
  utf8ByteLength,
} from "../src/index.ts";
import * as pluginSubpath from "../src/plugin/index.ts";

const NOW = 1_760_000_000_000;
const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const fakeBearer = () => ["Bearer ", "tok", "Fixture", "Secret98765"].join("");
const fakeThm = () => ["thm", "fixture", "hooksecret99"].join("_");
const manifest = (name: string) => ({
  name,
  version: "1.0.0",
  description: `Plugin ${name}`,
  license: "Apache-2.0",
  extensions: { "com.usethermite": { minThermite: "1.0.0" } },
});
const makeTool = (
  name: string,
  transport: AgentExtensionTool["transport"],
  extra?: Partial<AgentExtensionTool>,
): AgentExtensionTool => ({
  name,
  description: `Tool ${name}`,
  inputSchema: { type: "object", properties: { q: { type: "string" } } },
  idempotent: true,
  writes: false,
  readOnly: true,
  destructive: false,
  transport,
  usesSecrets: true,
  execute: async (input) => ({ tool: name, input }),
  ...extra,
});
const ctx = (
  role: AgentExtensionRole,
  extra?: {
    stage?: AgentExtensionStage;
    offlineMode?: boolean;
    allowNonAirGappedWorkers?: boolean;
  },
) => ({
  runId: "r1",
  mode: "goal" as const,
  role,
  stage: extra?.stage ?? (role === "teacher" ? "advisor" : "turn"),
  offlineMode: extra?.offlineMode ?? false,
  nowMs: NOW,
  ...(extra?.allowNonAirGappedWorkers !== undefined
    ? { allowNonAirGappedWorkers: extra.allowNonAirGappedWorkers }
    : {}),
});

describe("Pure Sans-I/O Plugin Lifecycle Hooks (REQ-134)", () => {
  it("exports hook contracts identically from @thermite/core and @thermite/core/plugin with 0 breaks", () => {
    assert.deepEqual(PLUGIN_HOOK_EVENTS, [
      "run.started",
      "teacher.before_round",
      "teacher.after_round",
      "worker.research_requested",
    ]);
    assert.equal(DEFAULT_PLUGIN_HOOK_PRIORITY, 100);
    assert.equal(DEFAULT_PLUGIN_HOOK_TIMEOUT_MS, 5_000);
    assert.equal(MAX_HOOK_EXTRA_PROMPT_BYTES, 4_096);
    assert.equal(pluginSubpath.runPluginHooks, runPluginHooks);
    assert.equal(pluginSubpath.createPluginHookRegistry, createPluginHookRegistry);
    assert.equal(isPluginHookEvent("teacher.before_round"), true);
    assert.equal(isPluginHookEvent("unknown.event"), false);
    assert.deepEqual(DEFAULT_PLUGIN_BREAKS, []);
    const breaks = JSON.parse(
      readFileSync(new URL("../src/plugin/plugin-breaks.json", import.meta.url), "utf8"),
    ) as { version: string; breaks: unknown[] };
    assert.deepEqual(breaks, { version: "1.0.0", breaks: [] });
  });

  it("orders hooks by priority ASC then registration order, handles injected timeouts & fail-open errors", async () => {
    const reg = createPluginHookRegistry();
    const order: string[] = [];
    const timeouts: number[] = [];
    const seenErrs: PluginHookFailure[] = [];

    reg.register(
      "a",
      "teacher.before_round",
      () => {
        order.push("a:100-1");
        return { extraPrompt: "p-a" };
      },
      // default priority 100, timeout 5_000
    );
    reg.register(
      "b",
      "teacher.before_round",
      () => {
        order.push("b:10-1");
        return {
          skip: true,
          skipReason: `Hold (${fakeBearer()})`,
          extraPrompt: `Key ${fakeThm()}`,
        };
      },
      { priority: 10, timeoutMs: 1_500 },
    );
    reg.register(
      "c",
      "teacher.before_round",
      () => {
        order.push("c:100-2");
        return { skip: false, skipReason: "must not override" };
      },
      { priority: 100, timeoutMs: 999_999 }, // clamped to 60_000
    );
    reg.register(
      "d",
      "teacher.before_round",
      () => {
        order.push("d:10-2");
        throw new Error(`sync boom ${fakeBearer()}`);
      },
      { priority: 10 },
    );
    reg.register(
      "e",
      "teacher.before_round",
      async () => {
        order.push("e:-5");
        throw new Error(`async boom ${fakeThm()}`);
      },
      { priority: -5 },
    );
    reg.register(
      "t1",
      "teacher.before_round",
      async () => {
        order.push("t1:never");
      },
      { priority: -20, timeoutMs: 250 },
    );
    reg.register(
      "t2",
      "teacher.before_round",
      async () => {
        order.push("t2:never");
      },
      { priority: -10, timeoutMs: 300 },
    );
    reg.register("other", "run.started", () => {
      order.push("other:run.started");
    });

    const res = await reg.run(
      "teacher.before_round",
      { runId: "r1", mode: "goal", reason: "periodic", pendingRequests: [] },
      {
        withTimeout: async (fn, ms) => {
          timeouts.push(ms);
          if (ms === 250) throw new PluginHookTimeoutError(ms);
          if (ms === 300) throw new DOMException("AbortSignal timeout", "TimeoutError");
          return await fn();
        },
        onError: (f) => {
          seenErrs.push(f);
          if (f.pluginName === "d") throw new Error("observer crash");
        },
      },
    );

    assert.deepEqual(timeouts, [250, 300, 5_000, 1_500, 5_000, 5_000, 60_000]);
    assert.deepEqual(order, ["e:-5", "b:10-1", "d:10-2", "a:100-1", "c:100-2"]);
    assert.equal(res.executedCount, 7);
    assert.equal(res.errors.length, 4);
    assert.equal(seenErrs.length, 4);
    assert.deepEqual(
      res.errors.map((e) => [e.pluginName, e.timedOut]),
      [
        ["t1", true],
        ["t2", true],
        ["e", false],
        ["d", false],
      ],
    );
    assert.equal(res.errors[2]?.error.includes("hooksecret99"), false);
    assert.equal(res.errors[3]?.error.includes("Secret98765"), false);
    assert.equal(res.skip, true);
    assert.ok(res.skipReason?.includes("[REDACTED]"));
    assert.equal(res.skipReason?.includes("Secret98765"), false);
    assert.equal(res.extraPrompt?.includes("hooksecret99"), false);
    assert.ok(res.extraPrompt?.includes("p-a"));

    // Regression: a non-skipping hook's skipReason must NOT be adopted when a prior hook skipped without a reason
    const skipReg = createPluginHookRegistry();
    skipReg.register("h1", "teacher.before_round", () => ({ skip: true }), { priority: 10 });
    skipReg.register(
      "h2",
      "teacher.before_round",
      () => ({ skip: false, skipReason: "not skipping" }),
      { priority: 20 },
    );
    skipReg.register("h3", "teacher.before_round", () => ({ skipReason: "omitted skip" }), {
      priority: 30,
    });
    const noReasonRes = await skipReg.run("teacher.before_round", {
      runId: "r-skip",
      mode: "goal",
      reason: "periodic",
      pendingRequests: [],
    });
    assert.equal(noReasonRes.skip, true);
    assert.equal(noReasonRes.skipReason, undefined);

    // A subsequent hook that ALSO sets skip: true with a reason still supplies skipReason cleanly
    skipReg.register(
      "h4",
      "teacher.before_round",
      () => ({ skip: true, skipReason: "quota pause" }),
      { priority: 40 },
    );
    const withReasonRes = await skipReg.run("teacher.before_round", {
      runId: "r-skip",
      mode: "goal",
      reason: "periodic",
      pendingRequests: [],
    });
    assert.equal(withReasonRes.skip, true);
    assert.equal(withReasonRes.skipReason, "quota pause");
  });

  it("caps multi-byte UTF-8 extraPrompt <= 4 KiB and aggregates all 4 lifecycle events cleanly", async () => {
    const reg = createPluginHookRegistry();
    reg.register("p1", "teacher.before_round", () => ({
      extraPrompt: `${"€".repeat(1_000)} ${fakeBearer()}`,
    }));
    reg.register("p2", "teacher.before_round", () => ({ extraPrompt: "🚀".repeat(800) }));
    reg.register("p3", "teacher.before_round", () => ({ extraPrompt: "tail overflow" }));

    const capped = await reg.run("teacher.before_round", {
      runId: "r-utf8",
      mode: "research",
      reason: "periodic",
      pendingRequests: [],
    });
    assert.ok(capped.extraPrompt);
    assert.equal(capped.extraPromptTruncated, true);
    assert.equal(capped.extraPromptBytes, utf8ByteLength(capped.extraPrompt));
    assert.equal(capped.extraPromptBytes <= MAX_HOOK_EXTRA_PROMPT_BYTES, true);
    assert.equal(capped.extraPrompt.includes("Secret98765"), false);

    // run.started: priority-10 kickoff enriched by priority-20 topic
    reg.register("core", "run.started", () => ({ triggerTeacher: { reason: "kickoff" } }), {
      priority: 10,
    });
    reg.register(
      "web",
      "run.started",
      () => ({ triggerTeacher: { reason: "ignored", topic: "FP8 scaling" } }),
      { priority: 20 },
    );
    const started = await reg.run("run.started", {
      runId: "r1",
      campaignId: "c1",
      mode: "goal",
      hasActiveWebTools: true,
    });
    assert.deepEqual(started.triggerTeacher, { reason: "kickoff", topic: "FP8 scaling" });

    // worker.research_requested
    reg.register(
      "p-res",
      "worker.research_requested",
      () => ({ suppressTrigger: true, topicOverride: "PTX wgmma", extraPrompt: "Check sm_90a." }),
      { priority: 10 },
    );
    reg.register(
      "p-res2",
      "worker.research_requested",
      () => ({ suppressTrigger: false, topicOverride: "ignored", extraPrompt: "Cite URLs." }),
      { priority: 20 },
    );
    const reqRes = await reg.run("worker.research_requested", {
      runId: "r1",
      laneId: "lane-1",
      request: { requestId: "rq1", laneId: "lane-1", question: "Row scales?", urgency: "high" },
    });
    assert.equal(reqRes.suppressTrigger, true);
    assert.equal(reqRes.topicOverride, "PTX wgmma");
    assert.equal(reqRes.extraPrompt, "Check sm_90a.\n\nCite URLs.");

    // teacher.after_round is observational only
    let seenSess: string | undefined;
    reg.register("obs", "teacher.after_round", ((i: { sessionId?: string }) => {
      seenSess = i.sessionId;
      return { skip: true, extraPrompt: "ignored", suppressTrigger: true };
    }) as unknown as () => void);
    const after = await reg.run("teacher.after_round", {
      runId: "r1",
      mode: "goal",
      reason: "kickoff",
      sessionId: "sess-1",
      directiveCount: 1,
    });
    assert.equal(seenSess, "sess-1");
    assert.equal(after.skip, false);
    assert.equal(after.extraPrompt, undefined);
  });

  it("wires PluginApi.registerHook into PluginHost with unload cleanup, rollback & validation", async () => {
    let wrapperCalls = 0;
    const host = createPluginHost({
      thermiteVersion: "1.0.0",
      callAction: async () => ({}) as never,
      withHookTimeout: async (fn) => {
        wrapperCalls += 1;
        return await fn();
      },
    });
    assert.equal(host.hasHooks("run.started"), false);
    assert.equal(
      (
        await host.runHooks("run.started", {
          runId: "r0",
          campaignId: "c0",
          mode: "hill_climb",
          hasActiveWebTools: false,
        })
      ).executedCount,
      0,
    );
    assert.equal(wrapperCalls, 0);

    const unregCore = host.registerCoreHook(
      "run.started",
      () => ({ triggerTeacher: { reason: "kickoff" } }),
      { priority: 100 },
    );
    const cap: { api: PluginApi | null; unreg: (() => void) | null } = { api: null, unreg: null };
    await host.load({
      manifest: manifest("hook-alpha"),
      setup: (t) => {
        cap.api = t;
        t.registerHook(
          "run.started",
          () => ({ triggerTeacher: { reason: "alpha", topic: "custom" } }),
          { priority: 50 },
        );
        cap.unreg = t.registerHook("teacher.before_round", () => ({ extraPrompt: "manual" }), {
          priority: 10,
        });
        t.registerHook("teacher.before_round", () => ({ extraPrompt: "auto" }), { priority: 20 });
      },
    });

    const r1 = await host.runHooks("run.started", {
      runId: "r1",
      campaignId: "c1",
      mode: "goal",
      hasActiveWebTools: true,
    });
    assert.deepEqual(r1.triggerTeacher, { reason: "alpha", topic: "custom" });
    assert.equal(wrapperCalls, 2);

    assert.ok(cap.unreg);
    cap.unreg();
    cap.unreg();
    assert.equal(host.getHooks("teacher.before_round").length, 1);

    // Failed setup rolls back hooks; invalid event/timeout rejected
    await assert.rejects(
      () =>
        host.load({
          manifest: manifest("broken"),
          setup: (t) => {
            t.registerHook("teacher.before_round", () => ({ extraPrompt: "rollback" }));
            throw new Error("boom");
          },
        }),
      /boom/,
    );
    assert.equal(host.getHooks("teacher.before_round").length, 1);
    for (const bad of [
      (t: PluginApi) => t.registerHook("bad.ev" as PluginHookEvent, () => {}),
      (t: PluginApi) => t.registerHook("run.started", () => {}, { timeoutMs: 0 }),
    ]) {
      await assert.rejects(
        () => host.load({ manifest: manifest("bad-hook"), setup: bad }),
        (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
      );
    }

    // Unload removes plugin hooks while preserving core hook; post-unload registerHook fails closed
    await host.unload("hook-alpha");
    assert.equal(host.hasHooks("teacher.before_round"), false);
    assert.equal(host.getHooks("run.started").length, 1);
    assert.throws(
      () => cap.api?.registerHook("run.started", () => {}),
      (err) => isThermiteError(err) && err.code === "FORBIDDEN",
    );
    const r2 = await host.runHooks("run.started", {
      runId: "r2",
      campaignId: "c1",
      mode: "goal",
      hasActiveWebTools: false,
    });
    assert.deepEqual(r2.triggerTeacher, { reason: "kickoff" });
    unregCore();
    assert.equal(host.hasHooks("run.started"), false);
  });
});

describe("Core Trust-Wall: web_fetch, offlineMode, bundled web keys, worker_code break-glass & Judge air-gap (REQ-129, REQ-132)", () => {
  it("registers web_fetch, request_research reserved tool, and blocks web_search + web_fetch in offlineMode", async () => {
    assert.equal(AGENT_EXTENSION_TOOL_TRANSPORTS.includes("web_fetch"), true);
    assert.equal(AGENT_EXTENSION_APPROVAL_TRANSPORTS.includes("web_fetch"), true);
    assert.deepEqual(AGENT_EXTENSION_WEB_TRANSPORTS, ["web_search", "web_fetch"]);
    assert.deepEqual(AGENT_EXTENSION_JUDGE_AIRGAPPED_ROLES, ["reviewer", "auditor", "combiner"]);
    assert.equal(BUNDLED_WEB_PLUGIN_NAME, "web");
    assert.equal(RESERVED_CORE_TOOL_NAMES.has("request_research"), true);
    assert.equal(isRemoteExtensionTransport("web_fetch"), true);
    assert.equal(isRemoteExtensionTransport("web_search"), true);
    assert.equal(isRemoteExtensionTransport("stdio_mcp"), false);
    assert.equal(isJudgeAirGappedRole("auditor"), true);
    assert.equal(isJudgeAirGappedRole("worker_code"), false);
    assert.equal(isBundledWebBillingKeyTool("web", { transport: "web_fetch" }), true);
    assert.equal(isBundledWebBillingKeyTool("skills-mcp", { transport: "web_fetch" }), false);

    let executed = 0;
    const webExt: AgentRoleExtension = {
      id: "web-ext",
      pluginName: "web",
      roles: ["teacher", "worker_research", "worker_code"],
      getTools: () => [
        makeTool("web_search", "web_search", { execute: async () => ++executed }),
        makeTool("web_fetch", "web_fetch", { usesSecrets: false, execute: async () => ++executed }),
      ],
    };
    for (const role of ["teacher", "worker_research", "worker_code"] as const) {
      const res = await resolveAgentRoleExtensions([webExt], ctx(role, { offlineMode: true }), {
        allowNonAirGappedWorkers: true,
        campaignExtensions: {
          web: {
            enabled: true,
            roleOverrides: { worker_code: { web_search: true, web_fetch: true } },
          },
        },
      });
      assert.equal(res.tools.length, 0);
      assert.equal(
        res.rejectedTools.some((r) => r.toolName === "web_search"),
        true,
      );
      assert.equal(
        res.rejectedTools.some((r) => r.toolName === "web_fetch"),
        true,
      );
    }
    assert.equal(executed, 0);
  });

  it("allows bundled web keys on teacher & worker_research while keeping skills-mcp secret/stdio strictly teacher+approval gated", async () => {
    const hHttp = sha256("https://mcp.private.example/v1:secret");
    const hStdio = sha256("stdio:npx @org/local-mcp");
    const approvals: AgentExtensionApprovalRecord[] = [
      AgentExtensionApprovalRecordSchema.parse({
        pluginName: "skills-mcp",
        entryId: "mcp-http",
        transport: "http_mcp",
        targetHash: hHttp,
        approvedBy: "owner",
        approvedAt: "2026-12-22T00:00:00Z",
      }),
      AgentExtensionApprovalRecordSchema.parse({
        pluginName: "skills-mcp",
        entryId: "mcp-stdio",
        transport: "stdio_mcp",
        targetHash: hStdio,
        approvedBy: "owner",
        approvedAt: "2026-12-22T00:00:00Z",
      }),
    ];
    const webExt: AgentRoleExtension = {
      id: "web-ext",
      pluginName: "web",
      roles: ["teacher", "worker_research", "worker_code"],
      getTools: () => [
        makeTool("web_search", "web_search"),
        makeTool("web_fetch", "web_fetch"),
        makeTool("web_research", "web_search"),
        makeTool("web_stdio", "stdio_mcp", { usesSecrets: false }),
        makeTool("web_http_secret", "http_mcp", { endpointUrl: "https://api.example.com/mcp" }),
        makeTool("request_research", "web_search"),
      ],
    };
    const skillsExt: AgentRoleExtension = {
      id: "skills-mcp-ext",
      pluginName: "skills-mcp",
      getTools: () => [
        makeTool("mcp_http", "http_mcp", {
          endpointUrl: "https://mcp.private.example/v1",
          approvalEntryId: "mcp-http",
          approvalTargetHash: hHttp,
        }),
        makeTool("mcp_stdio", "stdio_mcp", {
          usesSecrets: false,
          approvalEntryId: "mcp-stdio",
          approvalTargetHash: hStdio,
        }),
        makeTool("third_party_web", "web_search"),
      ],
    };

    for (const stage of ["advisor", "bootstrap"] as const) {
      const res = await resolveAgentRoleExtensions([webExt, skillsExt], ctx("teacher", { stage }));
      assert.deepEqual(
        res.tools.map((t) => t.name),
        ["web_search", "web_fetch", "web_research"],
      );
      for (const bad of [
        "web_stdio",
        "web_http_secret",
        "request_research",
        "mcp_http",
        "mcp_stdio",
        "third_party_web",
      ]) {
        assert.equal(
          res.rejectedTools.some((r) => r.toolName === bad),
          true,
        );
      }
    }
    const teacherApproved = await resolveAgentRoleExtensions([webExt, skillsExt], ctx("teacher"), {
      ownerApprovals: approvals,
    });
    assert.deepEqual(
      teacherApproved.tools.map((t) => t.name),
      ["web_search", "web_fetch", "web_research", "mcp_http", "mcp_stdio"],
    );
    const research = await resolveAgentRoleExtensions([webExt, skillsExt], ctx("worker_research"), {
      ownerApprovals: approvals,
    });
    assert.deepEqual(
      research.tools.map((t) => t.name),
      ["web_search", "web_fetch", "web_research"],
    );
  });

  it("enforces worker_code two-key break-glass (both keys required) and Judge-side structural air-gap", async () => {
    const toolCalls: string[] = [];
    const promptCalls: string[] = [];
    let ctxKeys: string[] = [];
    const webExt: AgentRoleExtension = {
      id: "web-ext",
      pluginName: "web",
      roles: ["teacher", "worker_research", "worker_code", "reviewer", "auditor", "combiner"],
      getPromptSection: (c) => {
        promptCalls.push(c.role);
        return "Dynamic";
      },
      getTools: (c) => {
        toolCalls.push(c.role);
        ctxKeys = Object.keys(c);
        return [
          makeTool("web_search", "web_search"),
          makeTool("web_fetch", "web_fetch", { usesSecrets: false }),
          makeTool("web_research", "web_search"),
          makeTool("web_mcp", "http_mcp", {
            usesSecrets: false,
            endpointUrl: "https://mcp.example.com",
          }),
        ];
      },
    };
    const skillsExt: AgentRoleExtension = {
      id: "skills-mcp-ext",
      pluginName: "skills-mcp",
      getTools: (c) => {
        toolCalls.push(`skills:${c.role}`);
        return [makeTool("skills_web", "web_search", { usesSecrets: false })];
      },
    };
    const campaignOptIn = {
      web: {
        enabled: true,
        roleOverrides: {
          worker_code: { web_search: true, web_fetch: true, web_research: false },
          reviewer: { web: true },
          auditor: { web: true },
        },
      },
      "skills-mcp": {
        enabled: true,
        roleOverrides: { worker_code: { skills_web: true, web: true } },
      },
    };

    assert.equal(isCampaignWorkerCodeWebOptIn(undefined), false);
    assert.equal(
      isCampaignWorkerCodeWebOptIn({
        enabled: false,
        roleOverrides: { worker_code: { web: true } },
      }),
      false,
    );
    assert.equal(
      isCampaignWorkerCodeWebOptIn(
        { enabled: true, roleOverrides: { web: { worker_code: true } } },
        { name: "web_fetch", transport: "web_fetch" },
      ),
      true,
    );

    // Default, Key 1 only, Key 2 only, or campaign enabled: false -> 0 tools, 0 getTools calls
    for (const opts of [
      {},
      { allowNonAirGappedWorkers: true, campaignExtensions: { web: { enabled: true } } },
      { allowNonAirGappedWorkers: false, campaignExtensions: campaignOptIn },
      {
        allowNonAirGappedWorkers: true,
        campaignExtensions: {
          web: { enabled: false, roleOverrides: { worker_code: { web: true } } },
        },
      },
    ]) {
      const res = await resolveAgentRoleExtensions([webExt, skillsExt], ctx("worker_code"), opts);
      assert.equal(res.tools.length, 0);
    }
    assert.deepEqual(toolCalls, []);

    // BOTH keys set (role-first): admits ONLY opted-in web_search + web_fetch; strips allowNonAirGappedWorkers; 0 promptSection; 0 skills-mcp
    const both = await resolveAgentRoleExtensions(
      [webExt, skillsExt],
      ctx("worker_code", { allowNonAirGappedWorkers: true }),
      { campaignExtensions: campaignOptIn },
    );
    assert.deepEqual(
      both.tools.map((t) => t.name),
      ["web_search", "web_fetch"],
    );
    assert.equal(both.promptSections.length, 0);
    assert.deepEqual(promptCalls, []);
    assert.equal(ctxKeys.includes("allowNonAirGappedWorkers"), false);
    assert.equal(
      both.rejectedTools.some((r) => r.toolName === "web_research"),
      true,
    );
    assert.equal(
      both.rejectedTools.some((r) => r.toolName === "web_mcp"),
      true,
    );

    // Entry-first layout unlocks ONLY web_fetch
    const entryFirst = await resolveAgentRoleExtensions([webExt], ctx("worker_code"), {
      allowNonAirGappedWorkers: true,
      campaignExtensions: {
        web: { enabled: true, roleOverrides: { web_fetch: { worker_code: true } } },
      },
    });
    assert.deepEqual(
      entryFirst.tools.map((t) => t.name),
      ["web_fetch"],
    );

    // Judge-side reviewer, auditor, combiner stay structurally air-gapped regardless of workspace/campaign config
    toolCalls.length = 0;
    for (const judgeRole of AGENT_EXTENSION_JUDGE_AIRGAPPED_ROLES) {
      const j = await resolveAgentRoleExtensions(
        [webExt, skillsExt],
        ctx(judgeRole, { stage: "advisor", allowNonAirGappedWorkers: true }),
        { allowNonAirGappedWorkers: true, campaignExtensions: campaignOptIn },
      );
      assert.equal(j.tools.length, 0);
      assert.equal(j.promptSections.length, 0);
    }
    assert.deepEqual(toolCalls, []);

    // PluginHost.isAllowNonAirGappedWorkers probed strictly for worker_code & overridden by offlineMode
    let probes = 0;
    let unlocked = false;
    const host = createPluginHost({
      thermiteVersion: "1.0.0",
      callAction: async () => ({}) as never,
      isAllowNonAirGappedWorkers: () => {
        probes += 1;
        return unlocked;
      },
    });
    await host.load({
      manifest: manifest("web"),
      setup: (t) =>
        t.registerAgentExtension({
          id: "web-ext",
          roles: ["teacher", "worker_research", "worker_code"],
          getTools: () => [makeTool("web_fetch", "web_fetch", { usesSecrets: false })],
        }),
    });
    const wOpt = { web: { enabled: true, roleOverrides: { worker_code: { web_fetch: true } } } };
    assert.equal(
      (await host.resolveAgentExtensions(ctx("teacher"), { campaignExtensions: wOpt })).tools
        .length,
      1,
    );
    assert.equal(probes, 0);
    assert.equal(
      (await host.resolveAgentExtensions(ctx("worker_code"), { campaignExtensions: wOpt })).tools
        .length,
      0,
    );
    assert.equal(probes, 1);
    unlocked = true;
    assert.equal(
      (await host.resolveAgentExtensions(ctx("worker_code"), { campaignExtensions: wOpt })).tools
        .length,
      1,
    );
    assert.equal(
      (
        await host.resolveAgentExtensions(ctx("worker_code", { offlineMode: true }), {
          campaignExtensions: wOpt,
        })
      ).tools.length,
      0,
    );
  });
});

describe("Core Action runs.trigger_teacher schema, scope, PolicyGrant & ThermiteClient parity (REQ-133)", () => {
  it("validates schema, scope, MCP/CLI/PolicyGrant enforcement, internal-agent denial & ThermiteClient", async () => {
    const def = getCoreAction("runs.trigger_teacher");
    assert.equal(CORE_ACTIONS.includes(def), true);
    assert.equal(def.http.method, "POST");
    assert.equal(def.http.path, "/v1/runs/:runId/trigger-teacher");
    assert.equal(def.capability, "runs:write");
    assert.equal(def.idempotent, true);
    assert.equal(mcpToolName(def), "runs_trigger_teacher");
    assert.equal(cliCommandPath(def), "thermite runs trigger-teacher");
    assert.equal(actionToJsonSchema(def).type, "object");

    assert.deepEqual(def.input.parse({ runId: "r1", topic: "  FP8  ", laneId: " l1 " }), {
      runId: "r1",
      topic: "FP8",
      laneId: "l1",
    });
    assert.equal(def.input.safeParse({ runId: "" }).success, false);
    assert.equal(def.input.safeParse({ runId: "r1", topic: "   " }).success, false);
    assert.equal(def.input.safeParse({ runId: "r1", topic: "x".repeat(2_001) }).success, false);
    assert.deepEqual(def.extractScope?.({ runId: "run-42", topic: "focus" }), { runId: "run-42" });

    let leased = false;
    const handlers: CoreActionHandlers = {
      "runs.trigger_teacher": (i) => {
        if (leased) return { triggered: false, runId: i.runId, reason: "already_running" };
        leased = true;
        return { triggered: true, runId: i.runId, token: "tok-42" };
      },
    };
    const door = createDoorExecutor({
      handlers: handlers as Partial<CoreActionHandlers> & Record<string, never>,
    });
    const viewer = createGrantFromProfile({
      profile: "viewer",
      id: "gv",
      label: "v",
      grantedBy: "o",
    });
    const op = createGrantFromProfile({
      profile: "operator",
      id: "go",
      label: "o",
      grantedBy: "o",
      scope: { runIds: ["run-1"] },
    });
    const delegate = createGrantFromProfile({
      profile: "autonomous_delegate",
      id: "gd",
      label: "d",
      grantedBy: "o",
    });
    const owner = createGrantFromProfile({
      profile: "owner",
      id: "gn",
      label: "n",
      grantedBy: "o",
    });

    assert.equal(
      compileMcpTools(CORE_ACTIONS, viewer, NOW).some((t) => t.name === "runs_trigger_teacher"),
      false,
    );
    assert.equal(
      compileMcpTools(CORE_ACTIONS, op, NOW).some(
        (t) => t.name === "runs_trigger_teacher" && t.annotations.idempotentHint === true,
      ),
      true,
    );
    assert.equal(
      compileMcpTools(CORE_ACTIONS, delegate, NOW).some((t) => t.name === "runs_trigger_teacher"),
      true,
    );
    assert.deepEqual(compileMcpTools(CORE_ACTIONS, owner, NOW, { callerKind: "run_worker" }), []);
    assert.deepEqual(compileMcpTools(CORE_ACTIONS, owner, NOW, { callerKind: "run_advisor" }), []);

    for (const [grant, runId, callerKind] of [
      [viewer, "run-1", undefined],
      [op, "run-2", undefined],
      [owner, "run-1", "run_worker"],
      [owner, "run-1", "run_advisor"],
    ] as const) {
      await assert.rejects(
        () =>
          door.execute(
            "runs.trigger_teacher",
            { runId },
            { principalId: "p1", grant, nowMs: NOW, ...(callerKind ? { callerKind } : {}) },
          ),
        (err) => isThermiteError(err) && err.code === "FORBIDDEN",
      );
    }

    assert.deepEqual(
      await door.execute(
        "runs.trigger_teacher",
        { runId: "run-1", topic: "Hopper MMA", laneId: "lane-1" },
        { principalId: "op1", grant: op, nowMs: NOW },
      ),
      { triggered: true, runId: "run-1", token: "tok-42" },
    );
    assert.deepEqual(
      await door.execute(
        "runs.trigger_teacher",
        { runId: "run-1" },
        { principalId: "op1", grant: op, nowMs: NOW },
      ),
      { triggered: false, runId: "run-1", reason: "already_running" },
    );

    let req: { url: string; method: string; body: string } = { url: "", method: "", body: "" };
    const client = createThermiteClient({
      baseUrl: "http://127.0.0.1:8800",
      fetch: async (url, init) => {
        req = { url: String(url), method: init?.method ?? "", body: String(init?.body ?? "") };
        return new Response(JSON.stringify({ triggered: true, runId: "run-9", token: "tok-c" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    assert.deepEqual(
      await client.call("runs.trigger_teacher", {
        runId: "run-9",
        topic: "Cache",
        laneId: "lane-2",
      }),
      { triggered: true, runId: "run-9", token: "tok-c" },
    );
    assert.equal(req.method, "POST");
    assert.equal(req.url, "http://127.0.0.1:8800/v1/runs/run-9/trigger-teacher");
    assert.deepEqual(JSON.parse(req.body), { topic: "Cache", laneId: "lane-2" });
  });
});
