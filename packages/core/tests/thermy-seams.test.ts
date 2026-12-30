import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { z } from "zod";
import { CORE_BUNDLED_PLUGIN_PREFIXES, createDoorExecutor } from "../src/api/door.ts";
import { isThermiteError } from "../src/errors.ts";
import {
  DEFAULT_PLUGIN_BREAKS,
  PLUGIN_UI_SLOTS,
  parsePluginManifest,
} from "../src/plugin/index.ts";
import {
  type Capability,
  capabilityMatches,
  createGrantFromProfile,
  evaluatePolicy,
  POLICY_PROFILES,
  type PolicyGrant,
} from "../src/policy/index.ts";

const NOW = Date.parse("2026-12-22T12:00:00Z");

describe("Thermy Core UI slot & manifest seam", () => {
  it("expands PLUGIN_UI_SLOTS to 14 including home.main and campaign.guided with 0 plugin breaks", () => {
    assert.equal(PLUGIN_UI_SLOTS.length, 14);
    assert.equal(PLUGIN_UI_SLOTS.includes("campaign.guided"), true);
    assert.equal(PLUGIN_UI_SLOTS.includes("home.main"), true);
    assert.equal(PLUGIN_UI_SLOTS.includes("shell.corner"), true);
    assert.equal(PLUGIN_UI_SLOTS.includes("nav.item"), true);
    assert.equal(PLUGIN_UI_SLOTS.includes("setup.section"), true);
    assert.deepEqual(DEFAULT_PLUGIN_BREAKS, []);

    const parsed = parsePluginManifest({
      name: "thermy",
      version: "1.0.0",
      description: "Core Thermy copilot plugin.",
      license: "Apache-2.0",
      extensions: {
        "com.usethermite": {
          minThermite: "1.0.0-alpha.0",
          core: true,
          defaultEnabled: true,
          ui: {
            entry: "/v1/plugins/thermy/ui.js",
            slots: ["home.main", "nav.item", "shell.corner", "setup.section"],
          },
        },
      },
    });
    const ui = parsed.extensions["com.usethermite"].ui;
    assert.equal(typeof ui, "object");
    if (typeof ui === "object" && ui !== null) {
      assert.deepEqual(ui.slots, ["home.main", "nav.item", "shell.corner", "setup.section"]);
    }
  });
});

describe("Thermy policy profiles, plugin:* exclusion, and self-approval defense", () => {
  it("includes thermy in CORE_BUNDLED_PLUGIN_PREFIXES and excludes all core bundled prefixes from plugin:*", () => {
    assert.equal((CORE_BUNDLED_PLUGIN_PREFIXES as readonly string[]).includes("dashboards"), true);
    assert.equal((CORE_BUNDLED_PLUGIN_PREFIXES as readonly string[]).includes("notebooks"), true);
    assert.equal((CORE_BUNDLED_PLUGIN_PREFIXES as readonly string[]).includes("thermy"), true);

    // plugin:* MUST NEVER match core bundled plugin prefixes (closes self-approval loophole)
    for (const cap of [
      "thermy:read",
      "thermy:chat",
      "thermy:approve",
      "thermy:manage",
      "dashboards:read",
      "dashboards:write",
      "notebooks:read",
      "notebooks:execute",
    ] as const) {
      assert.equal(
        capabilityMatches("plugin:*", cap),
        false,
        `plugin:* must not match bundled core plugin capability ${cap}`,
      );
      assert.equal(
        capabilityMatches("plugin:*", cap, {
          installedPluginPrefixes: ["thermy", "dashboards", "notebooks", "live"],
        }),
        false,
        `plugin:* must not match ${cap} even when listed in installedPluginPrefixes`,
      );
    }

    // Non-core plugins still match plugin:*
    assert.equal(capabilityMatches("plugin:*", "live:toggle"), true);
    assert.equal(
      capabilityMatches("plugin:*", "live:toggle", { installedPluginPrefixes: ["live"] }),
      true,
    );
  });

  it("assigns expected default thermy:* capabilities across POLICY_PROFILES", () => {
    assert.equal(POLICY_PROFILES.viewer.includes("thermy:read"), true);
    assert.equal(POLICY_PROFILES.viewer.includes("thermy:chat"), false);
    assert.equal(POLICY_PROFILES.viewer.includes("thermy:approve"), false);
    assert.equal(POLICY_PROFILES.viewer.includes("thermy:manage"), false);

    assert.equal(POLICY_PROFILES.operator.includes("thermy:read"), true);
    assert.equal(POLICY_PROFILES.operator.includes("thermy:chat"), true);
    assert.equal(POLICY_PROFILES.operator.includes("thermy:approve"), true);
    assert.equal(POLICY_PROFILES.operator.includes("thermy:manage"), false);

    const viewer = createGrantFromProfile({
      id: "g-viewer",
      label: "Viewer",
      profile: "viewer",
      grantedBy: "owner-1",
    });
    const operator = createGrantFromProfile({
      id: "g-operator",
      label: "Operator",
      profile: "operator",
      grantedBy: "owner-1",
    });
    const delegate = createGrantFromProfile({
      id: "g-delegate",
      label: "Delegate",
      profile: "autonomous_delegate",
      grantedBy: "owner-1",
    });
    const owner = createGrantFromProfile({
      id: "g-owner",
      label: "Owner",
      profile: "owner",
      grantedBy: "owner-1",
    });

    const evalCap = (grant: PolicyGrant, capability: Capability) =>
      evaluatePolicy(grant, { capability, principalId: "user-1" }, NOW);

    // Viewer: read only
    assert.equal(evalCap(viewer, "thermy:read").ok, true);
    for (const cap of ["thermy:chat", "thermy:approve", "thermy:manage"] as const) {
      const res = evalCap(viewer, cap);
      assert.equal(res.ok, false);
      if (!res.ok) assert.equal(res.code, "FORBIDDEN");
    }

    // Operator: read, chat, approve; NOT manage
    for (const cap of ["thermy:read", "thermy:chat", "thermy:approve"] as const) {
      assert.equal(evalCap(operator, cap).ok, true);
    }
    const opManage = evalCap(operator, "thermy:manage");
    assert.equal(opManage.ok, false);
    if (!opManage.ok) assert.equal(opManage.code, "FORBIDDEN");

    // autonomous_delegate: receives explicit thermy:read for API/MCP read parity while NEVER
    // receiving thermy:{chat,approve,manage} (and plugin:* still excludes thermy)
    assert.equal(POLICY_PROFILES.autonomous_delegate.includes("thermy:read"), true);
    assert.equal(evalCap(delegate, "thermy:read").ok, true);
    for (const cap of ["thermy:chat", "thermy:approve", "thermy:manage"] as const) {
      const res = evalCap(delegate, cap);
      assert.equal(res.ok, false, `autonomous_delegate must NOT receive ${cap}`);
      if (!res.ok) assert.equal(res.code, "FORBIDDEN");
    }
    assert.equal(evalCap(delegate, "dashboards:write").ok, true);
    assert.equal(evalCap(delegate, "notebooks:execute").ok, true);

    // Owner: full access
    for (const cap of ["thermy:read", "thermy:chat", "thermy:approve", "thermy:manage"] as const) {
      assert.equal(evalCap(owner, cap).ok, true);
    }
  });

  it("enforces excludedCapabilities on PolicyGrant so Thermy delegated grants cannot self-approve even on Door", async () => {
    const thermyDelegatedGrant: PolicyGrant = {
      id: "g-thermy-bridge",
      label: "Thermy delegated bridge grant",
      principalKind: "delegated_agent",
      capabilities: ["*"],
      excludedCapabilities: ["thermy:*"],
      grantedBy: "owner-1",
    };

    for (const cap of ["thermy:read", "thermy:chat", "thermy:approve", "thermy:manage"] as const) {
      const res = evaluatePolicy(
        thermyDelegatedGrant,
        { capability: cap, principalId: "agent:thermy" },
        NOW,
      );
      assert.equal(res.ok, false, `excludedCapabilities must block ${cap}`);
      if (!res.ok) assert.equal(res.code, "FORBIDDEN");
    }
    assert.equal(
      evaluatePolicy(
        thermyDelegatedGrant,
        { capability: "runs:read", principalId: "agent:thermy" },
        NOW,
      ).ok,
      true,
    );

    // End-to-end Door executor check
    const door = createDoorExecutor({
      actions: [],
      handlers: {},
      installedPluginPrefixes: [],
    });
    door.registerPluginActions("thermy", [
      {
        def: {
          name: "thermy.permissions_resolve",
          summary: "Resolve a pending permission ask",
          capability: "thermy:approve",
          http: { method: "POST", path: "/v1/plugins/thermy/actions/permissions_resolve" },
          input: z.object({ askId: z.string() }),
          output: z.object({ ok: z.boolean() }),
        },
        handler: async () => ({ ok: true }),
      },
    ]);

    const delegate = createGrantFromProfile({
      id: "g-del",
      label: "Autonomous Delegate",
      profile: "autonomous_delegate",
      grantedBy: "owner-1",
    });

    // Neither autonomous_delegate nor excludedCapabilities grant can invoke thermy.permissions_resolve
    await assert.rejects(
      () =>
        door.execute(
          "thermy.permissions_resolve",
          { askId: "ask_1" },
          { principalId: "agent:ext", grant: delegate, nowMs: NOW },
        ),
      (err) => isThermiteError(err) && err.code === "FORBIDDEN",
    );
    await assert.rejects(
      () =>
        door.execute(
          "thermy.permissions_resolve",
          { askId: "ask_1" },
          { principalId: "agent:thermy", grant: thermyDelegatedGrant, nowMs: NOW },
        ),
      (err) => isThermiteError(err) && err.code === "FORBIDDEN",
    );

    // Operator CAN invoke thermy.permissions_resolve
    const operator = createGrantFromProfile({
      id: "g-op",
      label: "Operator",
      profile: "operator",
      grantedBy: "owner-1",
    });
    const out = await door.execute(
      "thermy.permissions_resolve",
      { askId: "ask_1" },
      { principalId: "user:op", grant: operator, nowMs: NOW },
    );
    assert.deepEqual(out, { ok: true });
  });
});
