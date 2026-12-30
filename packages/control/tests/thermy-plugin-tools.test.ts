import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path, { resolve } from "node:path";
import { describe, it } from "node:test";
import {
  type ActionDef,
  createDoorExecutor,
  defineAction,
  getCoreAction,
  type PluginActionBinding,
} from "@thermite/core/api";
import { createThermiteClient } from "@thermite/core/client";
import { isThermiteError } from "@thermite/core/errors";
import { createPluginHost, type HarnessEvent } from "@thermite/core/plugin";
import { createGrantFromProfile, type PolicyGrant } from "@thermite/core/policy";
import { z } from "zod";
import { bootControlRuntime } from "../src/index.ts";
import {
  createStubThermyBackend,
  createThermyDoorBridge,
  createThermyPlugin,
  intersectPolicyGrants,
  resolveBridgePluginDir,
  THERMY_ALWAYS_MANDATORY_HOLD_ACTIONS,
  type ThermyProvidedApi,
} from "../src/plugins/thermy/src/index.ts";
import { createPluginSql } from "../src/record/pg.ts";
import { createTestBus } from "./helpers/bus-test.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");

function makeOwnerGrant(overrides: Partial<PolicyGrant> = {}): PolicyGrant {
  return {
    id: "g-owner",
    label: "Owner",
    principalKind: "owner_session",
    capabilities: ["*"],
    grantedBy: "owner",
    ...overrides,
  };
}

function makeTestPluginBindings() {
  const acmeList = defineAction({
    name: "acme.list",
    summary: "List staged acme artifacts.",
    capability: "acme-artifacts:read",
    idempotent: true,
    http: { method: "GET", path: "/v1/plugins/acme-artifacts/items" },
    mcp: { readOnly: true },
    input: z.object({}),
    output: z.object({ items: z.array(z.string()) }),
  });
  const acmeHiddenRead = defineAction({
    name: "acme.hidden_read",
    summary: "Internal read action explicitly opted out of Thermy.",
    capability: "acme-artifacts:read",
    idempotent: true,
    http: { method: "GET", path: "/v1/plugins/acme-artifacts/internal" },
    mcp: { readOnly: true },
    thermy: { exposed: false },
    input: z.object({}),
    output: z.object({ ok: z.literal(true) }),
  });
  const acmePrewarm = defineAction({
    name: "acme.prewarm",
    summary: "Stage an artifact onto a machine.",
    capability: "acme-artifacts:manage",
    http: { method: "POST", path: "/v1/plugins/acme-artifacts/prewarm" },
    thermy: { exposed: true },
    input: z.object({ machineId: z.string().min(1), slug: z.string().min(1) }),
    output: z.object({ staged: z.literal(true), slug: z.string() }),
  });
  const acmeReset = defineAction({
    name: "acme.reset",
    summary: "Reset artifact cache with mandatory human approval.",
    capability: "acme-artifacts:manage",
    http: { method: "POST", path: "/v1/plugins/acme-artifacts/reset" },
    thermy: { exposed: true, mandatoryHold: true },
    input: z.object({ machineId: z.string().min(1) }),
    output: z.object({ reset: z.literal(true) }),
  });
  const acmeDestroy = defineAction({
    name: "acme.destroy",
    summary: "Mutating action sharing acme-artifacts:manage WITHOUT Thermy opt-in.",
    capability: "acme-artifacts:manage",
    http: { method: "POST", path: "/v1/plugins/acme-artifacts/destroy" },
    input: z.object({ machineId: z.string().min(1) }),
    output: z.object({ destroyed: z.literal(true) }),
  });

  const infraList = defineAction({
    name: "infra.list",
    summary: "List infra targets read-only.",
    capability: "infra-ssh:read",
    idempotent: true,
    http: { method: "GET", path: "/v1/plugins/infra-ssh/targets" },
    mcp: { readOnly: true },
    input: z.object({}),
    output: z.object({ targets: z.array(z.string()) }),
  });
  const infraExec = defineAction({
    name: "infra.exec",
    summary: "Mutating infra action WITHOUT Thermy opt-in.",
    capability: "infra-ssh:manage",
    http: { method: "POST", path: "/v1/plugins/infra-ssh/exec" },
    input: z.object({ host: z.string().min(1) }),
    output: z.object({ ok: z.literal(true) }),
  });

  const acmeBindings: PluginActionBinding[] = [
    { def: acmeList, handler: async () => ({ items: ["weights-v1"] }) },
    { def: acmeHiddenRead, handler: async () => ({ ok: true as const }) },
    {
      def: acmePrewarm,
      handler: async (inp) => ({ staged: true as const, slug: (inp as { slug: string }).slug }),
    },
    { def: acmeReset, handler: async () => ({ reset: true as const }) },
    { def: acmeDestroy, handler: async () => ({ destroyed: true as const }) },
  ];
  const infraBindings: PluginActionBinding[] = [
    { def: infraList, handler: async () => ({ targets: ["node-a"] }) },
    { def: infraExec, handler: async () => ({ ok: true as const }) },
  ];
  return { acmeBindings, infraBindings };
}

interface MockFxTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  idempotent: boolean;
  safe: boolean;
  offered?: () => boolean;
  execute: (input: unknown, call: Record<string, unknown>) => Promise<unknown>;
}

describe("Thermy W3: Generic optional plugin tool exposure, grant intersection & mandatory hold", () => {
  it("contains zero hardcoded optional plugin names across Thermy source, skill, and bridge", () => {
    const files = [
      "packages/control/src/plugins/thermy/src/door-bridge.ts",
      "packages/control/src/plugins/thermy/src/index.ts",
      "packages/control/src/plugins/thermy/src/soul.ts",
      "packages/control/src/plugins/thermy/skills/campaign-setup/SKILL.md",
      "packages/control/src/plugins/thermy/fxbot-bridge/server.js",
    ];
    const forbidden = [
      "machinelearning-models",
      "compute-ssh",
      "compute-runpod",
      "net-wireguard",
      "p2p-webrtc",
      "knowledge-semantic",
    ];
    for (const rel of files) {
      const content = readFileSync(resolve(REPO_ROOT, rel), "utf8");
      for (const slug of forbidden) {
        assert.equal(
          content.includes(slug),
          false,
          `${rel} must not hardcode optional plugin name "${slug}"`,
        );
      }
    }
  });

  it("auto-exposes read-only optional plugin actions, default-denies non-opted-in mutations, honors thermy.exposed, and blocks structural bypasses", () => {
    const { acmeBindings, infraBindings } = makeTestPluginBindings();
    const coreActions: ActionDef[] = [
      defineAction({
        name: "runs.list",
        summary: "List runs.",
        capability: "runs:read",
        idempotent: true,
        http: { method: "GET", path: "/v1/runs" },
        mcp: { readOnly: true },
        input: z.object({}),
        output: z.object({ runs: z.array(z.string()) }),
      }),
      defineAction({
        name: "settings.secret_write",
        summary: "Attempt to opt-in a blocked settings:write capability.",
        capability: "settings:write",
        http: { method: "POST", path: "/v1/settings/secret" },
        thermy: { exposed: true },
        input: z.object({}),
        output: z.object({ ok: z.literal(true) }),
      }),
      defineAction({
        name: "tokens.mint",
        summary: "Attempt to opt-in tokens:manage.",
        capability: "tokens:manage",
        http: { method: "POST", path: "/v1/tokens/mint" },
        thermy: { exposed: true },
        input: z.object({}),
        output: z.object({ ok: z.literal(true) }),
      }),
      defineAction({
        name: "dashboards.save",
        summary: "Bundled core plugin write must stay blocked from optional shortcut.",
        capability: "dashboards:write",
        http: { method: "POST", path: "/v1/plugins/dashboards/save" },
        thermy: { exposed: true },
        input: z.object({}),
        output: z.object({ ok: z.literal(true) }),
      }),
      defineAction({
        name: "thermy.self_approve",
        summary: "Self-approval attempt.",
        capability: "thermy:approve",
        http: { method: "POST", path: "/v1/plugins/thermy/self-approve" },
        thermy: { exposed: true },
        input: z.object({}),
        output: z.object({ ok: z.literal(true) }),
      }),
    ];

    const door = createDoorExecutor({
      actions: coreActions,
      handlers: { "runs.list": async () => ({ runs: [] }) },
      installedPluginPrefixes: ["acme-artifacts", "infra-ssh"],
    });
    door.registerPluginActions("acme-artifacts", acmeBindings);
    door.registerPluginActions("infra-ssh", infraBindings);

    let installed = ["acme-artifacts", "infra-ssh", "dashboards", "thermy"];
    const bridge = createThermyDoorBridge({
      door,
      resolveInstalledPluginPrefixes: () => installed,
    });

    const tools = bridge.buildTools();
    const byAction = new Map(tools.map((t) => [t.actionName, t]));

    // Optional read-only auto-exposed
    assert.equal(byAction.get("acme.list")?.safe, true);
    assert.equal(byAction.get("infra.list")?.safe, true);
    // Explicit opt-in mutating plugin actions exposed (not safe)
    assert.equal(byAction.get("acme.prewarm")?.safe, false);
    assert.equal(byAction.get("acme.reset")?.safe, false);
    // Default-denied mutations & explicit exposed: false hidden
    assert.equal(byAction.has("acme.destroy"), false);
    assert.equal(byAction.has("acme.hidden_read"), false);
    assert.equal(byAction.has("infra.exec"), false);
    // Structural blocks never bypassed even with thermy: { exposed: true }
    assert.equal(byAction.has("settings.secret_write"), false);
    assert.equal(byAction.has("tokens.mint"), false);
    assert.equal(byAction.has("dashboards.save"), false);
    assert.equal(byAction.has("thermy.self_approve"), false);

    // Without installedPluginPrefixes, optional plugin actions are not exposed
    installed = [];
    const afterEmpty = new Set(bridge.buildTools().map((t) => t.actionName));
    assert.equal(afterEmpty.has("acme.list"), false);
    assert.equal(afterEmpty.has("acme.prewarm"), false);
    assert.equal(afterEmpty.has("runs.list"), true);
  });

  it("enforces callerGrant ∩ thermyGrant for owner, autonomous_delegate, viewer, operator, explicit grants, exclusions, and internal principals", async () => {
    const { acmeBindings, infraBindings } = makeTestPluginBindings();
    const runsList = defineAction({
      name: "test.runs_list",
      summary: "List runs.",
      capability: "runs:read",
      idempotent: true,
      http: { method: "GET", path: "/v1/test/runs" },
      mcp: { readOnly: true },
      input: z.object({}),
      output: z.object({ runs: z.array(z.string()) }),
    });
    const door = createDoorExecutor({
      actions: [runsList],
      handlers: { "test.runs_list": async () => ({ runs: ["run_1"] }) },
      installedPluginPrefixes: ["acme-artifacts", "infra-ssh"],
    });
    door.registerPluginActions("acme-artifacts", acmeBindings);
    door.registerPluginActions("infra-ssh", infraBindings);

    const bridge = createThermyDoorBridge({
      door,
      resolveInstalledPluginPrefixes: () => ["acme-artifacts", "infra-ssh"],
    });

    const ownerGrant = makeOwnerGrant();
    const delegateGrant = createGrantFromProfile({
      id: "g-delegate",
      label: "Autonomous Delegate",
      profile: "autonomous_delegate",
      grantedBy: "owner",
    });
    const operatorGrant = createGrantFromProfile({
      id: "g-operator",
      label: "Operator",
      profile: "operator",
      grantedBy: "owner",
    });
    const viewerGrant = createGrantFromProfile({
      id: "g-viewer",
      label: "Viewer",
      profile: "viewer",
      grantedBy: "owner",
    });
    const operatorWithRead = createGrantFromProfile({
      id: "g-op-read",
      label: "Operator + acme read",
      profile: "operator",
      extraCapabilities: ["acme-artifacts:read"],
      grantedBy: "owner",
    });
    const delegateExcludingManage: PolicyGrant = {
      ...delegateGrant,
      id: "g-del-no-manage",
      excludedCapabilities: ["acme-artifacts:manage"],
    };
    const internalWorkerGrant = {
      ...ownerGrant,
      id: "g-worker",
      principalKind: "run_worker" as unknown as PolicyGrant["principalKind"],
    };
    const internalAdvisorGrant = {
      ...ownerGrant,
      id: "g-advisor",
      principalKind: "run_advisor" as unknown as PolicyGrant["principalKind"],
    };

    // Effective grants never contain wildcards
    for (const g of [ownerGrant, delegateGrant]) {
      const eff = bridge.getEffectiveGrant(g);
      assert.ok(eff.capabilities.includes("acme-artifacts:read"));
      assert.ok(eff.capabilities.includes("acme-artifacts:manage"));
      assert.ok(eff.capabilities.includes("infra-ssh:read"));
      assert.ok(!eff.capabilities.includes("infra-ssh:manage"));
      assert.ok(!eff.capabilities.includes("*"));
      assert.ok(!eff.capabilities.includes("plugin:*"));
      assert.ok(!eff.capabilities.some((c) => c.endsWith(":*")));
    }

    // Owner and autonomous_delegate succeed on exposed read & opted-in write
    for (const g of [ownerGrant, delegateGrant]) {
      const listed = await bridge.executeAction("acme.list", {}, g);
      assert.deepEqual(listed, { items: ["weights-v1"] });
      const staged = await bridge.executeAction(
        "acme.prewarm",
        { machineId: "m1", slug: "qwen-7b" },
        g,
      );
      assert.deepEqual(staged, { staged: true, slug: "qwen-7b" });
      assert.doesNotThrow(() => bridge.assertCanApproveTool("thermite_acme_prewarm", g));

      // Non-opted-in mutation sharing acme-artifacts:manage STILL fails closed (403 FORBIDDEN)!
      await assert.rejects(
        () => bridge.executeAction("acme.destroy", { machineId: "m1" }, g),
        (err) => isThermiteError(err) && err.code === "FORBIDDEN",
      );
      await assert.rejects(
        () => bridge.executeAction("infra.exec", { host: "h1" }, g),
        (err) => isThermiteError(err) && err.code === "FORBIDDEN",
      );
      assert.throws(
        () => bridge.assertCanApproveTool("thermite_acme_destroy", g),
        (err) => isThermiteError(err) && err.code === "FORBIDDEN",
      );
    }

    // Viewer and operator lacking plugin capabilities fail closed (403 FORBIDDEN)
    for (const g of [viewerGrant, operatorGrant]) {
      const eff = bridge.getEffectiveGrant(g);
      assert.equal(eff.capabilities.includes("acme-artifacts:read"), false);
      assert.equal(eff.capabilities.includes("acme-artifacts:manage"), false);
      assert.equal(eff.capabilities.includes("infra-ssh:read"), false);

      bridge.bindTurnGrant({ messageId: `msg_${g.id}` }, g);
      const preList = await bridge.preflightTool(
        "thermite_acme_list",
        {},
        { messageId: `msg_${g.id}` },
      );
      assert.equal(preList.ok, false);
      const preWrite = await bridge.preflightTool(
        "thermite_acme_prewarm",
        { machineId: "m1", slug: "w" },
        { messageId: `msg_${g.id}` },
      );
      assert.equal(preWrite.ok, false);
      await assert.rejects(
        () => bridge.executeAction("acme.list", {}, g),
        (err) => isThermiteError(err) && err.code === "FORBIDDEN",
      );
      await assert.rejects(
        () => bridge.executeAction("acme.prewarm", { machineId: "m1", slug: "w" }, g),
        (err) => isThermiteError(err) && err.code === "FORBIDDEN",
      );
      assert.throws(
        () => bridge.assertCanApproveTool("thermite_acme_list", g),
        (err) => isThermiteError(err) && err.code === "FORBIDDEN",
      );
      // Core reads still work
      assert.deepEqual(await bridge.executeAction("test.runs_list", {}, g), { runs: ["run_1"] });
    }

    // Operator with explicit acme-artifacts:read can read, cannot prewarm
    assert.deepEqual(await bridge.executeAction("acme.list", {}, operatorWithRead), {
      items: ["weights-v1"],
    });
    await assert.rejects(
      () => bridge.executeAction("acme.prewarm", { machineId: "m1", slug: "w" }, operatorWithRead),
      (err) => isThermiteError(err) && err.code === "FORBIDDEN",
    );

    // Excluded capability on autonomous_delegate stays excluded
    assert.deepEqual(await bridge.executeAction("acme.list", {}, delegateExcludingManage), {
      items: ["weights-v1"],
    });
    await assert.rejects(
      () =>
        bridge.executeAction(
          "acme.prewarm",
          { machineId: "m1", slug: "w" },
          delegateExcludingManage,
        ),
      (err) => isThermiteError(err) && err.code === "FORBIDDEN",
    );

    // Internal principals (run_worker / run_advisor) are structurally denied everywhere
    for (const internalGrant of [internalWorkerGrant, internalAdvisorGrant]) {
      const eff = intersectPolicyGrants(
        internalGrant,
        undefined,
        ["acme-artifacts"],
        ["acme-artifacts:read"],
      );
      assert.equal(eff.capabilities.length, 0);
      assert.equal(eff.revoked, true);

      bridge.bindTurnGrant({ messageId: `msg_${internalGrant.id}` }, internalGrant);
      const pre = await bridge.preflightTool(
        "thermite_acme_list",
        {},
        { messageId: `msg_${internalGrant.id}` },
      );
      assert.equal(pre.ok, false);
      await assert.rejects(
        () => bridge.executeAction("acme.list", {}, internalGrant),
        (err) => isThermiteError(err) && err.code === "FORBIDDEN",
      );
      assert.throws(
        () => bridge.assertCanApproveTool("thermite_acme_list", internalGrant),
        (err) => isThermiteError(err) && err.code === "FORBIDDEN",
      );
    }
  });

  it("enforces mandatory per-call hold on machines.set_artifact_plugins and ActionDef.thermy.mandatoryHold, and keeps autonomous briefings strictly read-only", async () => {
    const { acmeBindings } = makeTestPluginBindings();
    const setArtifactPlugins = getCoreAction("machines.set_artifact_plugins");
    const webSearch = defineAction({
      name: "web.search",
      summary: "Web search.",
      capability: "web:search",
      idempotent: true,
      http: { method: "POST", path: "/v1/plugins/web/search" },
      mcp: { readOnly: true },
      input: z.object({ query: z.string().min(1) }),
      output: z.object({ hits: z.array(z.string()) }),
    });

    const door = createDoorExecutor({
      actions: [setArtifactPlugins, webSearch],
      handlers: {
        "machines.set_artifact_plugins": async () => ({
          machineId: "m_1",
          artifactPlugins: ["acme-artifacts"],
          updatedAt: "2026-12-30T00:00:00.000Z",
        }),
        "web.search": async () => ({ hits: [] }),
      },
      installedPluginPrefixes: ["acme-artifacts", "web"],
    });
    door.registerPluginActions("acme-artifacts", acmeBindings);

    assert.equal(THERMY_ALWAYS_MANDATORY_HOLD_ACTIONS.has("machines.set_artifact_plugins"), true);

    const bridge = createThermyDoorBridge({
      door,
      resolveInstalledPluginPrefixes: () => ["acme-artifacts", "web"],
    });

    const ownerGrant = makeOwnerGrant();
    const operatorGrant = createGrantFromProfile({
      id: "g-op",
      label: "Operator",
      profile: "operator",
      grantedBy: "owner",
    });
    const viewerGrant = createGrantFromProfile({
      id: "g-view",
      label: "Viewer",
      profile: "viewer",
      grantedBy: "owner",
    });

    // 1. machines.set_artifact_plugins requires mandatory hold for owner & operator, blocked for viewer
    bridge.bindTurnGrant({ messageId: "m_owner", sessionId: "s_1" }, ownerGrant);
    const setHoldOwner = await bridge.preflightTool(
      "thermite_machines_set_artifact_plugins",
      { machineId: "m_1", artifactPlugins: ["acme-artifacts"] },
      { messageId: "m_owner", callId: "c_1", sessionId: "s_1" },
    );
    assert.equal(setHoldOwner.ok, true);
    if (setHoldOwner.ok) {
      assert.equal(setHoldOwner.mandatoryHold, true);
      assert.equal(setHoldOwner.requiredCapability, "compute:manage");
      assert.match(setHoldOwner.mandatoryHoldReason ?? "", /artifact plugins/i);
    }

    bridge.bindTurnGrant({ messageId: "m_op" }, operatorGrant);
    const setHoldOp = await bridge.preflightTool(
      "thermite_machines_set_artifact_plugins",
      { machineId: "m_1", artifactPlugins: [] },
      { messageId: "m_op", callId: "c_2" },
    );
    assert.equal(setHoldOp.ok, true);
    if (setHoldOp.ok) {
      assert.equal(setHoldOp.mandatoryHold, true);
    }

    bridge.bindTurnGrant({ messageId: "m_view" }, viewerGrant);
    const setViewerBlocked = await bridge.preflightTool(
      "thermite_machines_set_artifact_plugins",
      { machineId: "m_1", artifactPlugins: [] },
      { messageId: "m_view", callId: "c_3" },
    );
    assert.equal(setViewerBlocked.ok, false);

    // Restart-safe resolveAskApprovalPolicy for machines.set_artifact_plugins
    const setPolicy = await bridge.resolveAskApprovalPolicy({
      tool: "thermite_machines_set_artifact_plugins",
      input: { machineId: "m_1", artifactPlugins: ["acme-artifacts"] },
    });
    assert.equal(setPolicy.mandatoryHold, true);
    assert.equal(setPolicy.requiredCapability, "compute:manage");

    // 2. Plugin ActionDef with thermy: { exposed: true, mandatoryHold: true } triggers mandatory hold
    const resetHold = await bridge.preflightTool(
      "thermite_acme_reset",
      { machineId: "m_1" },
      { messageId: "m_owner", callId: "c_4", sessionId: "s_1" },
    );
    assert.equal(resetHold.ok, true);
    if (resetHold.ok) {
      assert.equal(resetHold.mandatoryHold, true);
      assert.equal(resetHold.requiredCapability, "acme-artifacts:manage");
    }
    const meta = bridge.findMandatoryHoldMeta({
      messageId: "m_owner",
      callId: "c_4",
      tool: "thermite_acme_reset",
    });
    assert.ok(meta, "mandatoryHold metadata should be recorded for plugin mandatoryHold action");
    assert.equal(meta.requiredCapability, "acme-artifacts:manage");

    // Non-mandatoryHold opted-in plugin action (acme.prewarm) passes without mandatoryHold
    const prewarmCheck = await bridge.preflightTool(
      "thermite_acme_prewarm",
      { machineId: "m_1", slug: "w1" },
      { messageId: "m_owner", callId: "c_5", sessionId: "s_1" },
    );
    assert.equal(prewarmCheck.ok, true);
    if (prewarmCheck.ok) {
      assert.equal(prewarmCheck.mandatoryHold, undefined);
    }

    // Restart-safe resolveAskApprovalPolicy for plugin thermy.mandatoryHold
    const resetPolicy = await bridge.resolveAskApprovalPolicy({
      tool: "thermite_acme_reset",
      input: { machineId: "m_1" },
    });
    assert.equal(resetPolicy.mandatoryHold, true);
    assert.equal(resetPolicy.requiredCapability, "acme-artifacts:manage");

    // 3. Autonomous background briefing wall: 0 mutating plugin tools EVER allowed
    assert.equal(bridge.isToolAllowedForAutonomousTurn("thermite_acme_list").allowed, true);
    for (const blocked of [
      "thermite_acme_prewarm",
      "thermite_acme_reset",
      "thermite_acme_destroy",
      "thermite_machines_set_artifact_plugins",
      "thermite_web_search",
      "thermite_thermy_status",
    ]) {
      assert.equal(
        bridge.isToolAllowedForAutonomousTurn(blocked).allowed,
        false,
        `autonomous turn must strictly block ${blocked}`,
      );
    }

    // Even if bound with an owner grant on an autonomous turn, mutating plugin tools are blocked
    bridge.bindAutonomousTurnGrant("msg_auto_1", ownerGrant);
    const autoPrewarm = await bridge.preflightTool(
      "thermite_acme_prewarm",
      { machineId: "m_1", slug: "w1" },
      { messageId: "msg_auto_1", callId: "c_auto_1" },
    );
    assert.equal(autoPrewarm.ok, false);
    const autoSet = await bridge.preflightTool(
      "thermite_machines_set_artifact_plugins",
      { machineId: "m_1", artifactPlugins: [] },
      { messageId: "msg_auto_1", callId: "c_auto_2" },
    );
    assert.equal(autoSet.ok, false);

    // Core-only background briefing grant denies even read-only optional plugin tools via callerGrant
    bridge.bindAutonomousTurnGrant("msg_auto_core", viewerGrant);
    const autoReadDenied = await bridge.preflightTool(
      "thermite_acme_list",
      {},
      { messageId: "msg_auto_core", callId: "c_auto_3" },
    );
    assert.equal(autoReadDenied.ok, false);
  });

  it("hot-syncs newly loaded plugin tools into fxbot-bridge/server.js, hides them via offered() on unload, and stays idempotent on reload", async () => {
    const baseSql = await createTestPgSql();
    const pluginSql = await createPluginSql(baseSql, "thermy");
    const door = createDoorExecutor({
      actions: [
        defineAction({
          name: "runs.list",
          summary: "List runs.",
          capability: "runs:read",
          idempotent: true,
          http: { method: "GET", path: "/v1/runs" },
          mcp: { readOnly: true },
          input: z.object({}),
          output: z.object({ runs: z.array(z.string()) }),
        }),
      ],
      handlers: { "runs.list": async () => ({ runs: [] }) },
    });

    const installed = new Set<string>(["thermy"]);
    const changeListeners = new Set<() => void>();
    const emitActionsChanged = () => {
      for (const fn of [...changeListeners]) fn();
    };

    const host = createPluginHost({
      thermiteVersion: "1.0.0",
      callAction: (name, input, grant) =>
        door.execute(name, input, { principalId: "plugin:thermy", grant, nowMs: Date.now() }),
      registerPluginActions: (p, b) => {
        door.registerPluginActions(p, b);
        installed.add(p);
        emitActionsChanged();
      },
      unregisterPluginActions: (p) => {
        door.unregisterPluginActions(p);
        installed.delete(p);
        emitActionsChanged();
      },
    });

    const def = createThermyPlugin({
      getDoor: () => door,
      resolveInstalledPluginPrefixes: () => [...installed],
      subscribePluginActionsChanged: (listener) => {
        changeListeners.add(listener);
        return () => changeListeners.delete(listener);
      },
      backend: createStubThermyBackend(),
    });
    await host.load({ manifest: def.manifest, setup: def.setup, sql: pluginSql });

    const provided = host.getProvidedApi("thermy") as ThermyProvidedApi | undefined;
    assert.ok(provided?.doorBridge, "thermy plugin must provide doorBridge");
    assert.equal(typeof provided.syncDoorTools, "function");
    assert.equal(changeListeners.size, 1);

    const registeredTools = new Map<string, MockFxTool>();
    let toolRegisterCalls = 0;
    const hooks = new Map<string, (ev: unknown) => Promise<unknown>>();
    const heldCalls: Array<{ tool: string; reason: string }> = [];
    const attachedRef: { current: { syncDoorTools?: () => number } | null } = { current: null };

    const bridgeDir = resolveBridgePluginDir();
    const serverMod = (await import(`file://${bridgeDir}/server.js`)) as {
      default: (fx: unknown) => Promise<() => void>;
    };
    const BRIDGE_SYMBOL = Symbol.for("thermite.thermy.bridge");
    const g = globalThis as Record<PropertyKey, unknown>;
    const ac = new AbortController();

    g[BRIDGE_SYMBOL] = {
      doorBridge: provided.doorBridge,
      isOfflineMode: () => false,
      onAttached: (h: { syncDoorTools?: () => number }) => {
        attachedRef.current = h;
      },
    };
    try {
      await serverMod.default({
        tool: (t: MockFxTool) => {
          // Mirror real fxbot-sdk duplicate guard: throwing proves syncDoorTools is strictly idempotent.
          if (registeredTools.has(t.name)) {
            throw new Error(`thermite_${t.name} is added already.`);
          }
          toolRegisterCalls += 1;
          registeredTools.set(t.name, t);
        },
        on: (ev: string, fn: (e: unknown) => Promise<unknown>) => hooks.set(ev, fn),
        need: (name: string) =>
          name === "permissions"
            ? {
                on: () => () => undefined,
                hold: async (ev: { tool: string }, reason: string) => {
                  heldCalls.push({ tool: ev.tool, reason });
                  return { answer: "once" };
                },
              }
            : null,
        signal: ac.signal,
      });
    } finally {
      delete g[BRIDGE_SYMBOL];
    }

    try {
      assert.equal(typeof attachedRef.current?.syncDoorTools, "function");
      assert.equal(registeredTools.has("runs_list"), true);
      assert.equal(registeredTools.has("acme_list"), false);
      assert.equal(registeredTools.has("acme_prewarm"), false);

      // 1. Dynamically load acme-artifacts -> subscribePluginActionsChanged auto-syncs tools live!
      const { acmeBindings } = makeTestPluginBindings();
      door.registerPluginActions("acme-artifacts", acmeBindings);
      installed.add("acme-artifacts");
      emitActionsChanged();

      const acmeListTool = registeredTools.get("acme_list");
      const acmePrewarmTool = registeredTools.get("acme_prewarm");
      const acmeResetTool = registeredTools.get("acme_reset");
      assert.ok(acmeListTool, "acme_list must be registered live without restart");
      assert.ok(acmePrewarmTool, "acme_prewarm must be registered live without restart");
      assert.ok(acmeResetTool, "acme_reset must be registered live without restart");
      assert.equal(registeredTools.has("acme_destroy"), false, "non-opted-in write stays hidden");
      assert.equal(acmeListTool.safe, true);
      assert.equal(acmePrewarmTool.safe, false);
      assert.equal(acmeListTool.offered?.(), true);
      assert.equal(acmePrewarmTool.offered?.(), true);

      // Verify mandatory hold flows through real fx.on("tool.before") -> perms.hold()
      const toolBefore = hooks.get("tool.before");
      assert.ok(toolBefore);
      provided.doorBridge.bindTurnGrant(
        { messageId: "m_live", sessionId: "s_live" },
        makeOwnerGrant(),
      );
      const beforeRes = (await toolBefore({
        tool: "thermite_acme_reset",
        input: { machineId: "m_1" },
        messageId: "m_live",
        callId: "c_live",
        session: "s_live",
      })) as { wait?: () => Promise<unknown> };
      assert.equal(typeof beforeRes?.wait, "function");
      await beforeRes.wait?.();
      assert.equal(heldCalls.length, 1);
      assert.equal(heldCalls[0]?.tool, "thermite_acme_reset");

      // 2. Idempotent re-sync adds 0 duplicate tools
      const countBefore = toolRegisterCalls;
      assert.equal(attachedRef.current?.syncDoorTools?.(), 0);
      provided.syncDoorTools();
      assert.equal(toolRegisterCalls, countBefore);

      // 3. Unload acme-artifacts -> offered() immediately returns false & execution fails closed
      door.unregisterPluginActions("acme-artifacts");
      installed.delete("acme-artifacts");
      emitActionsChanged();
      assert.equal(acmeListTool.offered?.(), false);
      assert.equal(acmePrewarmTool.offered?.(), false);
      assert.equal(registeredTools.get("runs_list")?.offered?.(), true);

      // 4. Re-load acme-artifacts -> 0 duplicate fx.tool calls, offered() flips back to true!
      door.registerPluginActions("acme-artifacts", acmeBindings);
      installed.add("acme-artifacts");
      emitActionsChanged();
      assert.equal(toolRegisterCalls, countBefore);
      assert.equal(acmeListTool.offered?.(), true);
      assert.equal(acmePrewarmTool.offered?.(), true);
    } finally {
      ac.abort();
      await host.unload("thermy");
      assert.equal(
        changeListeners.size,
        0,
        "thermy unload must unsubscribe plugin action listener",
      );
      await baseSql.end();
    }
  });

  it("wires bootControlRuntime + real thermy + real machinelearning-models for live tool hot-sync and machines.set_artifact_plugins mandatory hold", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-thermy-ml-e2e-"));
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
      harness: {
        id: "thermy-ml-e2e-harness",
        name: "Thermy ML E2E Harness",
        version: "1.0.0",
        capabilities: {
          tools: "host_fn",
          steering: "none",
          durableResume: false,
          interactiveTerminal: false,
          compactionControl: "native_only",
          supportsResearch: false,
        },
        supportsAuth: () => true,
        async openSession(spec) {
          return {
            sessionId: spec.sessionId,
            async *runTurn(): AsyncIterable<HarnessEvent> {
              yield { type: "turn_end", stopReason: "end_turn" };
            },
            async steer(_t, id) {
              return { id: id ?? "s1", mode: "queued" };
            },
            async cancel() {},
            async close() {},
          };
        },
      },
    });

    const ac = new AbortController();
    try {
      const client = createThermiteClient({ baseUrl: rt.server.url });
      const provided = rt.pluginHost.getProvidedApi<ThermyProvidedApi>("thermy");
      assert.ok(provided?.doorBridge, "bootControlRuntime must expose thermy doorBridge");
      const doorBridge = provided.doorBridge;

      // Attach real fxbot-bridge/server.js against the live Control runtime's doorBridge.
      const registeredTools = new Map<string, MockFxTool>();
      const hooks = new Map<string, (ev: unknown) => Promise<unknown>>();
      const heldCalls: Array<{ tool: string; reason: string }> = [];
      let registerCalls = 0;

      const bridgeDir = resolveBridgePluginDir();
      const serverMod = (await import(`file://${bridgeDir}/server.js`)) as {
        default: (fx: unknown) => Promise<() => void>;
      };
      const BRIDGE_SYMBOL = Symbol.for("thermite.thermy.bridge");
      const g = globalThis as Record<PropertyKey, unknown>;
      g[BRIDGE_SYMBOL] = {
        doorBridge,
        isOfflineMode: () => false,
      };
      try {
        await serverMod.default({
          tool: (t: MockFxTool) => {
            if (registeredTools.has(t.name)) {
              throw new Error(`Duplicate tool registration: ${t.name}`);
            }
            registerCalls += 1;
            registeredTools.set(t.name, t);
          },
          on: (ev: string, fn: (e: unknown) => Promise<unknown>) => hooks.set(ev, fn),
          need: (name: string) =>
            name === "permissions"
              ? {
                  on: () => () => undefined,
                  hold: async (ev: { tool: string }, reason: string) => {
                    heldCalls.push({ tool: ev.tool, reason });
                    return { answer: "once" };
                  },
                }
              : null,
          signal: ac.signal,
        });
      } finally {
        delete g[BRIDGE_SYMBOL];
      }

      // 1. Fresh boot: machinelearning-models is default-OFF (0 ml_models_* tools)
      assert.equal(
        [...registeredTools.keys()].some((k) => k.startsWith("ml_models_")),
        false,
        "ml_models_* tools must not exist before plugin install",
      );

      // 2. machines.set_artifact_plugins is exposed AND enforces mandatory per-call hold even for owner
      const setArtifactPluginsTool = registeredTools.get("machines_set_artifact_plugins");
      assert.ok(setArtifactPluginsTool, "machines_set_artifact_plugins must be exposed to Thermy");
      assert.equal(setArtifactPluginsTool.safe, false);
      const toolBefore = hooks.get("tool.before");
      assert.ok(toolBefore);
      doorBridge.bindTurnGrant({ messageId: "m_hold", sessionId: "s_hold" }, makeOwnerGrant());
      const holdRes = (await toolBefore({
        tool: "thermite_machines_set_artifact_plugins",
        input: { machineId: "m_1", artifactPlugins: ["machinelearning-models"] },
        messageId: "m_hold",
        callId: "c_hold",
        session: "s_hold",
      })) as { wait?: () => Promise<unknown> };
      assert.equal(typeof holdRes?.wait, "function", "machines.set_artifact_plugins must hold");
      await holdRes.wait?.();
      assert.equal(heldCalls.length, 1);
      assert.equal(heldCalls[0]?.tool, "thermite_machines_set_artifact_plugins");

      // 3. Install real machinelearning-models via Door -> live hot-sync registers all 9 tools with 0 restart!
      await client.call("plugins.install", { source: "machinelearning-models" });
      const expectedReadOnly = ["ml_models_list", "ml_models_get", "ml_models_resolve"];
      const expectedOptInMutating = [
        "ml_models_pin",
        "ml_models_unpin",
        "ml_models_prewarm",
        "ml_models_verify",
        "ml_models_prune",
        "ml_models_scan",
      ];
      for (const name of expectedReadOnly) {
        const tool = registeredTools.get(name);
        assert.ok(tool, `${name} must be live-registered on plugins.install`);
        assert.equal(tool.safe, true, `${name} must be safe (read-only)`);
        assert.equal(tool.offered?.(), true, `${name} must be offered when enabled`);
      }
      for (const name of expectedOptInMutating) {
        const tool = registeredTools.get(name);
        assert.ok(tool, `${name} must be live-registered on plugins.install`);
        assert.equal(tool.safe, false, `${name} must not be marked safe (mutating)`);
        assert.equal(tool.offered?.(), true, `${name} must be offered when enabled`);
      }

      // Execute real ml.models.list through Thermy's doorBridge with owner grant
      doorBridge.bindTurnGrant({ messageId: "m_ml", sessionId: "s_ml" }, makeOwnerGrant());
      const listTool = registeredTools.get("ml_models_list");
      assert.ok(listTool);
      const listOut = (await listTool.execute(
        {},
        {
          bot: "thermy",
          session: "s_ml",
          label: null,
          messageId: "m_ml",
          signal: ac.signal,
        },
      )) as { items?: unknown[]; cacheSummary?: { totalModels: number } };
      assert.deepEqual(listOut.items, []);
      assert.equal(listOut.cacheSummary?.totalModels, 0);

      // 4. Disable machinelearning-models -> offered() immediately flips false with 0 restart
      const countAfterInstall = registerCalls;
      await client.call("plugins.set_enabled", { name: "machinelearning-models", enabled: false });
      for (const name of [...expectedReadOnly, ...expectedOptInMutating]) {
        assert.equal(
          registeredTools.get(name)?.offered?.(),
          false,
          `${name} must stop being offered immediately on disable`,
        );
      }

      // 5. Re-enable machinelearning-models -> offered() flips true with 0 duplicate fx.tool calls
      await client.call("plugins.set_enabled", { name: "machinelearning-models", enabled: true });
      assert.equal(registerCalls, countAfterInstall, "re-enabling must add 0 duplicate tools");
      for (const name of [...expectedReadOnly, ...expectedOptInMutating]) {
        assert.equal(
          registeredTools.get(name)?.offered?.(),
          true,
          `${name} must be re-offered immediately on re-enable`,
        );
      }
    } finally {
      ac.abort();
      await rt.close();
      await sql.end();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });
});
