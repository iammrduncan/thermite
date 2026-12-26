import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createDoorExecutor, type DoorAuth } from "@thermite/core/api";
import { isThermiteError } from "@thermite/core/errors";
import { createPluginHost, parsePluginManifest } from "@thermite/core/plugin";
import { createGrantFromProfile } from "@thermite/core/policy";
import type { Dashboard } from "@thermite/core/telemetry";
import {
  BUILTIN_STARTER_DASHBOARDS,
  createDashboardsPlugin,
} from "../src/plugins/dashboards/src/index.ts";
import { createPluginSql } from "../src/record/pg.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

const UI_CLIENT_URL = new URL("../src/plugins/dashboards/ui/client.mjs", import.meta.url);

function makeAuth(profile: "owner" | "operator" | "viewer"): DoorAuth {
  const grant = createGrantFromProfile({
    id: `grant-${profile}-${Math.random().toString(36).slice(2, 6)}`,
    label: `test-${profile}`,
    profile,
    grantedBy: "test",
  });
  return {
    principalId: `${profile}:test`,
    grant,
    nowMs: Date.now(),
  };
}

async function createReadOnlyHarness() {
  const baseSql = await createTestPgSql();
  const pluginSql = await createPluginSql(baseSql, "dashboards");
  const door = createDoorExecutor({
    handlers: {},
    installedPluginPrefixes: ["dashboards"],
  });
  const host = createPluginHost({
    thermiteVersion: "1.0.0",
    callAction: (name, input, grant) =>
      door.execute(name, input, { principalId: "plugin:dashboards", grant, nowMs: Date.now() }),
    registerPluginActions: (p, b) => door.registerPluginActions(p, b),
    unregisterPluginActions: (p) => door.unregisterPluginActions(p),
  });
  const def = createDashboardsPlugin();
  await host.load({
    manifest: def.manifest,
    setup: def.setup,
    sql: pluginSql,
  });
  return { baseSql, door, host };
}

type VNode = {
  type: unknown;
  props: Record<string, unknown>;
  children: unknown[];
};

function createTestReactHarness() {
  const states: unknown[] = [];
  const refs: Array<{ current: unknown }> = [];
  const memos: Array<{ deps: readonly unknown[] | undefined; value: unknown }> = [];
  const effects: Array<{ deps: readonly unknown[] | undefined; fn: () => unknown }> = [];
  const pendingEffects: Array<() => unknown> = [];
  let stateIdx = 0;
  let refIdx = 0;
  let memoIdx = 0;
  let effectIdx = 0;

  const Fragment = Symbol("Fragment");

  const depsChanged = (
    prev: readonly unknown[] | undefined,
    next: readonly unknown[] | undefined,
  ): boolean => {
    if (!prev || !next || prev.length !== next.length) return true;
    for (let i = 0; i < next.length; i += 1) {
      if (!Object.is(prev[i], next[i])) return true;
    }
    return false;
  };

  const React = {
    Fragment,
    createElement(
      type: unknown,
      props: Record<string, unknown> | null,
      ...children: unknown[]
    ): VNode {
      return { type, props: props ?? {}, children: children.flat() };
    },
    useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
      const idx = stateIdx++;
      if (!(idx in states)) {
        states[idx] = typeof initial === "function" ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        states[idx] =
          typeof next === "function" ? (next as (prev: T) => T)(states[idx] as T) : next;
      };
      return [states[idx] as T, setState];
    },
    useRef<T>(initial: T): { current: T } {
      const idx = refIdx++;
      if (!refs[idx]) refs[idx] = { current: initial };
      return refs[idx] as { current: T };
    },
    useMemo<T>(factory: () => T, deps?: readonly unknown[]): T {
      const idx = memoIdx++;
      const prev = memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        const value = factory();
        memos[idx] = { deps, value };
        return value;
      }
      return prev.value as T;
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: readonly unknown[]): T {
      return React.useMemo(() => fn, deps);
    },
    useEffect(fn: () => unknown, deps?: readonly unknown[]) {
      const idx = effectIdx++;
      const prev = effects[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        effects[idx] = { deps, fn };
        pendingEffects.push(fn);
      }
    },
  };

  function renderTree(node: unknown): unknown {
    if (node === null || node === undefined || typeof node !== "object") return node;
    if (Array.isArray(node)) return node.map(renderTree);
    const vnode = node as VNode;
    if (typeof vnode.type === "function") {
      const out = (vnode.type as (p: Record<string, unknown>) => unknown)({
        ...vnode.props,
        children: vnode.children,
      });
      return renderTree(out);
    }
    return {
      ...vnode,
      props: {
        ...vnode.props,
        ...(vnode.props.actions ? { actions: renderTree(vnode.props.actions) } : {}),
      },
      children: vnode.children.map(renderTree),
    };
  }

  function renderRoot(
    fn: (props: Record<string, unknown>) => unknown,
    props: Record<string, unknown>,
  ) {
    stateIdx = 0;
    refIdx = 0;
    memoIdx = 0;
    effectIdx = 0;
    pendingEffects.length = 0;
    const root = fn(props);
    const tree = renderTree(root);
    const toRun = pendingEffects.splice(0, pendingEffects.length);
    for (const eff of toRun) eff();
    return tree;
  }

  return { React, renderRoot };
}

function findNode(tree: unknown, predicate: (n: VNode) => boolean): VNode | null {
  if (!tree || typeof tree !== "object") return null;
  if (Array.isArray(tree)) {
    for (const item of tree) {
      const hit = findNode(item, predicate);
      if (hit) return hit;
    }
    return null;
  }
  const vnode = tree as VNode;
  if (predicate(vnode)) return vnode;
  if (vnode.props?.actions) {
    const hit = findNode(vnode.props.actions, predicate);
    if (hit) return hit;
  }
  for (const child of vnode.children ?? []) {
    const hit = findNode(child, predicate);
    if (hit) return hit;
  }
  return null;
}

function collectText(tree: unknown): string {
  if (tree === null || tree === undefined || typeof tree === "boolean") return "";
  if (typeof tree === "string" || typeof tree === "number") return String(tree);
  if (Array.isArray(tree)) return tree.map(collectText).join(" ");
  if (typeof tree === "object") {
    const vnode = tree as VNode;
    const parts: string[] = [];
    if (typeof vnode.props?.title === "string") parts.push(vnode.props.title);
    if (typeof vnode.props?.description === "string") parts.push(vnode.props.description);
    for (const child of vnode.children ?? []) parts.push(collectText(child));
    return parts.filter(Boolean).join(" ");
  }
  return "";
}

describe("OSS read-only dashboards & dashboards.editable extension hook", () => {
  test("OSS default allows dashboards.list with editable: false and blocks save/delete with 403", async () => {
    const { baseSql, door, host } = await createReadOnlyHarness();
    try {
      const owner = makeAuth("owner");
      const operator = makeAuth("operator");

      const listed = (await door.execute("dashboards.list", {}, owner)) as {
        dashboards: Dashboard[];
        editable: boolean;
      };
      assert.equal(listed.editable, false);
      assert.equal(listed.dashboards.length, BUILTIN_STARTER_DASHBOARDS.length);

      for (const auth of [owner, operator]) {
        await assert.rejects(
          () =>
            door.execute(
              "dashboards.save",
              {
                name: "Blocked Custom",
                scope: "workspace",
                defaultWindow: "24h",
                widgets: [],
              },
              auth,
            ),
          (err) =>
            isThermiteError(err) &&
            err.code === "FORBIDDEN" &&
            err.message === "Custom dashboard editing requires Thermite Pro or Enterprise.",
        );

        await assert.rejects(
          () => door.execute("dashboards.delete", { dashboardId: "dash_custom_1" }, auth),
          (err) =>
            isThermiteError(err) &&
            err.code === "FORBIDDEN" &&
            err.message === "Custom dashboard editing requires Thermite Pro or Enterprise.",
        );
      }
    } finally {
      await host.unload("dashboards");
      await baseSql.end();
    }
  });

  test("enabling a plugin providing dashboards.editable unlocks save/delete and unloading re-locks them", async () => {
    const { baseSql, door, host } = await createReadOnlyHarness();
    try {
      const owner = makeAuth("owner");

      const extManifest = parsePluginManifest({
        name: "synthetic-dashboards-editor",
        version: "1.0.0",
        description: "Synthetic test plugin providing dashboards.editable.",
        license: "Apache-2.0",
        extensions: {
          "com.usethermite": {
            minThermite: "1.0.0",
            needs: { dashboards: ">=1.0.0" },
            provides: ["dashboards.editable"],
          },
        },
      });

      await host.load({
        manifest: extManifest,
        setup: (t) => {
          t.provide({
            capabilities: ["dashboards.editable"],
            editable: true,
          });
        },
      });

      const listedEditable = (await door.execute("dashboards.list", {}, owner)) as {
        dashboards: Dashboard[];
        editable: boolean;
      };
      assert.equal(listedEditable.editable, true);

      const saved = (await door.execute(
        "dashboards.save",
        {
          name: "Custom Editable Board",
          description: "Created while editable plugin is loaded",
          scope: "workspace",
          defaultWindow: "24h",
          widgets: [],
        },
        owner,
      )) as { dashboard: Dashboard };
      assert.equal(saved.dashboard.name, "Custom Editable Board");
      assert.equal(saved.dashboard.builtin, false);

      const deleted = (await door.execute(
        "dashboards.delete",
        { dashboardId: saved.dashboard.id },
        owner,
      )) as { deleted: true; dashboardId: string };
      assert.deepEqual(deleted, { deleted: true, dashboardId: saved.dashboard.id });

      // Unloading the extension plugin immediately reverts dashboards to read-only.
      await host.unload("synthetic-dashboards-editor");

      const listedAfterUnload = (await door.execute("dashboards.list", {}, owner)) as {
        dashboards: Dashboard[];
        editable: boolean;
      };
      assert.equal(listedAfterUnload.editable, false);

      await assert.rejects(
        () =>
          door.execute(
            "dashboards.save",
            {
              name: "Should Fail After Unload",
              scope: "workspace",
              defaultWindow: "24h",
              widgets: [],
            },
            owner,
          ),
        (err) =>
          isThermiteError(err) &&
          err.code === "FORBIDDEN" &&
          err.message === "Custom dashboard editing requires Thermite Pro or Enterprise.",
      );
    } finally {
      await host.unload("dashboards");
      await baseSql.end();
    }
  });

  test("UI client renders blurred upgrade modal when clicking Edit or New dashboard with editable === false", async () => {
    const uiMod = (await import(UI_CLIENT_URL.href)) as {
      registerDashboardsUi: (rt: unknown) => () => void;
    };

    const { React, renderRoot } = createTestReactHarness();
    const passthrough =
      (tag: string) =>
      ({ children, ...props }: Record<string, unknown>) =>
        React.createElement(tag, props, ...(Array.isArray(children) ? children : [children]));

    const ResponsiveDialog = ({
      open,
      title,
      description,
      children,
      ...rest
    }: Record<string, unknown>) =>
      open
        ? React.createElement(
            "dialog",
            { ...rest, title, description, open: true },
            ...(Array.isArray(children) ? children : [children]),
          )
        : null;

    const primitives = new Proxy(
      {
        Button: passthrough("button"),
        Input: passthrough("input"),
        Textarea: passthrough("textarea"),
        NativeSelect: passthrough("select"),
        NativeSelectOption: passthrough("option"),
        NativeSelectOptGroup: passthrough("optgroup"),
        Badge: passthrough("span"),
      },
      {
        get(target, prop: string) {
          return (target as Record<string, unknown>)[prop] ?? passthrough(prop.toLowerCase());
        },
      },
    );

    const parts = new Proxy(
      {
        Workbench: passthrough("section"),
        WorkbenchBar: passthrough("header"),
        ResponsiveDialog,
        Confirm: ResponsiveDialog,
        Loading: passthrough("div"),
        Wrong: passthrough("div"),
        Empty: passthrough("div"),
        Callout: passthrough("div"),
        Status: passthrough("span"),
        Menu: passthrough("div"),
      },
      {
        get(target, prop: string) {
          return (target as Record<string, unknown>)[prop] ?? passthrough(prop.toLowerCase());
        },
      },
    );

    const sampleDashboards = BUILTIN_STARTER_DASHBOARDS.map((d) => ({
      ...d,
      version: 1,
      createdBy: null,
      createdAt: "2026-12-22T00:00:00.000Z",
      updatedAt: "2026-12-22T00:00:00.000Z",
    }));

    let postCalls = 0;
    const client = {
      callPlugin: async (method: string, path: string) => {
        if (method === "GET" && path === "/v1/plugins/dashboards/items") {
          return { dashboards: sampleDashboards, editable: false };
        }
        if (method === "POST") {
          postCalls += 1;
          throw new Error("POST should not be called when editable === false");
        }
        return {};
      },
      call: async () => ({ views: [] }),
    };

    const registeredTabs: Array<{ render: (ctx: Record<string, unknown>) => VNode }> = [];
    const dispose = uiMod.registerDashboardsUi({
      React,
      magnesium: { primitives, parts, loadCharts: async () => ({}) },
      client,
      navigate: () => {},
      registerTab: (spec: { render: (ctx: Record<string, unknown>) => VNode }) => {
        registeredTabs.push(spec);
        return () => {};
      },
    });

    try {
      assert.equal(registeredTabs.length, 1);
      const tab = registeredTabs[0];
      assert.ok(tab);

      const renderWorkbench = () => {
        const elem = tab.render({ client, query: "" });
        return renderRoot(elem.type as (p: Record<string, unknown>) => unknown, elem.props);
      };

      // Initial render triggers fetchDashboards effect.
      renderWorkbench();
      await new Promise((r) => setTimeout(r, 10));

      // Re-render after fetchDashboards resolves with editable: false.
      let tree = renderWorkbench();

      const editBtn = findNode(tree, (n) => n.props?.["data-testid"] === "dashboard-edit-btn");
      const newBtn = findNode(tree, (n) => n.props?.["data-testid"] === "dashboard-new-btn");
      assert.ok(editBtn, "Edit dashboard button must remain visible when editable === false");
      assert.ok(newBtn, "New dashboard button must remain visible when editable === false");
      assert.notEqual(editBtn.props.disabled, true, "Edit button must be clickable");
      assert.notEqual(newBtn.props.disabled, true, "New dashboard button must be clickable");
      assert.equal(
        findNode(tree, (n) => n.props?.["data-testid"] === "dashboards-upgrade-modal"),
        null,
        "Upgrade modal should start closed",
      );

      // Clicking Edit dashboard opens the blurred upgrade modal without calling POST.
      (editBtn.props.onClick as () => void)();
      tree = renderWorkbench();
      const modalAfterEdit = findNode(
        tree,
        (n) => n.props?.["data-testid"] === "dashboards-upgrade-modal",
      );
      assert.ok(modalAfterEdit, "Clicking Edit dashboard must open upgrade modal");
      const previewAfterEdit = findNode(
        modalAfterEdit,
        (n) => n.props?.["data-testid"] === "dashboards-upgrade-blurred-preview",
      );
      assert.ok(previewAfterEdit, "Upgrade modal must render blurred editor preview");
      const modalText = collectText(modalAfterEdit);
      assert.match(modalText, /Thermite Pro/);
      assert.match(modalText, /< \$10M/);
      assert.match(modalText, /Enterprise/);
      assert.equal(postCalls, 0);

      // Clicking Close dismisses the upgrade modal.
      const closeBtn = findNode(
        modalAfterEdit,
        (n) => n.props?.["data-testid"] === "dashboards-upgrade-close-btn",
      );
      assert.ok(closeBtn, "Upgrade modal must render a Close button");
      (closeBtn.props.onClick as () => void)();
      tree = renderWorkbench();
      assert.equal(
        findNode(tree, (n) => n.props?.["data-testid"] === "dashboards-upgrade-modal"),
        null,
        "Clicking Close must dismiss upgrade modal",
      );

      // Clicking New dashboard also opens the blurred upgrade modal.
      const newBtn2 = findNode(tree, (n) => n.props?.["data-testid"] === "dashboard-new-btn");
      assert.ok(newBtn2);
      (newBtn2.props.onClick as () => void)();
      tree = renderWorkbench();
      assert.ok(
        findNode(tree, (n) => n.props?.["data-testid"] === "dashboards-upgrade-modal"),
        "Clicking New dashboard must open upgrade modal",
      );
      assert.equal(postCalls, 0);
    } finally {
      dispose();
    }
  });
});
