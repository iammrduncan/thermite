---
title: Author a Thermite plugin
description: Build and test an open-source Control, runner, campaign, or theme plugin using plugin.json, PluginApi, PluginSql, explicit auth policies, cleanup hooks, and UI slots.
diataxis: how-to
---

Extend Thermite Control, hardware runners, campaign modes, or UI appearance by authoring a plugin under `plugins/<slug>/` (or an external directory installed via `thermite plugins install`). Plugins pay zero idle cost when disabled and keep all persistent state outside core migrations.

**Prerequisites:** A local source checkout with Node.js `>= 22.19` and `npm ci` completed ([develop from source](develop-from-source.md)).

## Choose a 2-file CSS theme or a full TypeScript plugin

### Fast path: create a 2-file CSS-only theme plugin

A color theme requires zero JavaScript and zero database tables — just `plugin.json` and `theme.css`:

```json
{
  "name": "theme-my-palette",
  "version": "1.0.0",
  "description": "Custom Light and Dark token palette.",
  "license": "Apache-2.0",
  "extensions": {
    "com.usethermite": {
      "minThermite": "1.0.0",
      "category": "theme",
      "css": "./theme.css",
      "theme": {
        "label": "My Palette",
        "modes": ["light", "dark"],
        "swatches": { "bg": "#0f172a", "card": "#162033", "fg": "#f1f5f9", "accent": "#6366f1" }
      }
    }
  }
}
```

```css
/* theme.css — token-only overrides (sanitized on install/load, <= 64 KiB) */
:root,
:root.light {
  color-scheme: light;
  --background: #f8fafc;
  --card: #ffffff;
  --surface-header: #eef2f6;
  --primary: #4338ca;
  --primary-foreground: #ffffff;
}

:root.dark {
  color-scheme: dark;
  --background: #0f172a;
  --card: #162033;
  --surface-header: #1e293b;
  --primary: #818cf8;
  --primary-foreground: #090d16;
}
```

Validate your CSS against the sanitizer rules in [Plugin API and UI slots](../reference/plugin-api-and-slots.md#theme-css-sanitizer-rules), then install via **Setup › Appearance** or `thermite plugins install --source ./plugins/theme-my-palette`.

## Scaffold a Control plugin (`plugin.json` + `package.json`)

For a code plugin, create `plugins/<name>/` with `package.json`, `tsconfig.json`, `plugin.json`, `src/index.ts`, `tests/<name>.test.ts`, and `README.md`.

1. **Declare every dependency in `plugins/<name>/package.json`:** `npm run check:boundaries` requires every bare import in `plugins/*/src/**` to appear in that plugin's own `package.json`, and forbids relative imports escaping the plugin directory.
2. **Declare the manifest in `plugins/<name>/plugin.json`:**

```json
{
  "name": "my-extension",
  "version": "1.0.0",
  "description": "Example Control plugin exposing a read action, an isolated table, and a setup tab.",
  "license": "Apache-2.0",
  "extensions": {
    "com.usethermite": {
      "minThermite": "1.0.0",
      "category": "extensions",
      "control": "./src/index.ts",
      "uiEntry": "/v1/plugins/my-extension/ui.js",
      "uiSlots": ["setup.section"],
      "provides": ["my-extension:read"]
    }
  }
}
```

## Implement `setup(t: PluginApi)`

Export a factory returning `{ manifest, setup }`. Inside `setup(t)`, wire isolated SQL, unified Door actions, explicitly authenticated routes/sockets, lifecycle hooks, or custom campaign modes:

```ts
import { readFileSync } from "node:fs";
import { defineAction, definePluginAction } from "@thermite/core/api";
import {
  EventReactorSkipError,
  type PluginApi,
  type PluginSetup,
  parsePluginManifest,
} from "@thermite/core/plugin";
import { z } from "zod";

const manifest = parsePluginManifest(
  JSON.parse(readFileSync(new URL("../plugin.json", import.meta.url), "utf8")),
);

const statusAction = defineAction({
  name: "my-extension.status",
  summary: "Return item count from isolated plugin schema.",
  capability: "my-extension:read",
  idempotent: true,
  http: { method: "GET", path: "/v1/plugins/my-extension/status", cacheControl: "no-store" },
  mcp: { readOnly: true },
  cli: { path: "thermite plugin my-extension status" },
  input: z.object({}),
  output: z.object({ count: z.number().int().nonnegative() }),
});

export function createMyExtensionPlugin(): { manifest: typeof manifest; setup: PluginSetup } {
  const setup: PluginSetup = async (t: PluginApi) => {
    // 1. Isolated PostgreSQL schema (`plugin_my_extension`) via t.sql
    await t.sql`
      CREATE TABLE IF NOT EXISTS notes (
        id TEXT PRIMARY KEY,
        body TEXT NOT NULL
      )
    `;

    // 2. Unified action (REST + policy-filtered MCP + /v1/catalog.json + CLI)
    t.registerActions([
      definePluginAction(statusAction, async () => {
        const [row] = await t.sql<{ count: string }>`SELECT COUNT(*)::text AS count FROM notes`;
        return { count: Number(row?.count ?? 0) };
      }),
    ]);

    // 3. Raw route with mandatory explicit auth policy (unannotated routes fail closed 403)
    t.route(
      "GET",
      "/ui.js",
      async () => ({
        status: 200,
        headers: {
          "content-type": "text/javascript; charset=utf-8",
          "x-content-type-options": "nosniff",
        },
        body: `/* browser ESM bundle registering into window.__THERMITE_PLUGIN_RUNTIME__ */`,
      }),
      { auth: "public" },
    );

    // 4. Optional lifecycle hook (fail-open, priority ASC, 5s default timeout)
    const disposeHook = t.registerHook(
      "teacher.before_round",
      async (input) => {
        if (input.pendingRequests.length === 0) return undefined;
        return { extraPrompt: "Check my-extension notes before proposing changes." };
      },
      { priority: 100, timeoutMs: 5_000 },
    );

    // 5. Optional durable async event reactor (post-commit, restart-safe cursor, read-only Door)
    await t.sql`
      CREATE TABLE IF NOT EXISTS event_cursors (
        reactor_id TEXT PRIMARY KEY,
        last_seq BIGINT NOT NULL
      )
    `;
    const reactor = t.registerEventReactor({
      id: "need-watcher",
      events: ["need.opened"],
      key: (stored) => (stored.event.type === "need.opened" ? `need:${stored.event.needId}` : `ev:${stored.seq}`),
      cancelKeys: (stored) =>
        stored.event.type === "need.opened"
          ? [`need:${stored.event.needId}`, `run:${stored.event.runId}`]
          : [`ev:${stored.seq}`],
      cancelOn: {
        events: ["need.resolved"],
        keys: (stored) => (stored.event.type === "need.resolved" ? [`need:${stored.event.needId}`] : []),
      },
      cursor: {
        initialPosition: "latest",
        load: async () => {
          const [row] = await t.sql<{ last_seq: string }>`
            SELECT last_seq::text FROM event_cursors WHERE reactor_id = 'need-watcher'
          `;
          return row ? Number(row.last_seq) : null;
        },
        save: async (seq) => {
          await t.sql`
            INSERT INTO event_cursors (reactor_id, last_seq) VALUES ('need-watcher', ${seq})
            ON CONFLICT (reactor_id) DO UPDATE SET last_seq = EXCLUDED.last_seq
          `;
        },
      },
      handle: async (stored, ctx) => {
        if (stored.event.type !== "need.opened") throw new EventReactorSkipError("irrelevant");
        if (await ctx.isOfflineMode()) throw new EventReactorSkipError("offline_mode");
        // Strictly read-only, event-runId-scoped, audited in thermite_audit
        const run = await ctx.callReadAction("runs.get", { runId: stored.event.runId });
        t.log(`Observed ${stored.event.kind} on run ${run.runId}`);
      },
    });

    // Return cleanup callback executed on plugin unload (Control drains reactors before cleanup)
    return () => {
      reactor.dispose();
      disposeHook();
    };
  };

  return { manifest, setup };
}
```

### Key rules enforced at load time and by CI

- **Isolated SQL (`PluginSql`):** `t.sql` confines `search_path` to `plugin_<name>` (hyphens replaced with underscores, e.g., `plugin_my_extension`). Never touch core tables directly or add core migrations.
- **Mandatory `auth` on `t.route()` and `t.socket()`:** Every raw route and WebSocket must pass `{ auth: "public" | "authenticated" | "owner" | { capability: "..." } }`. Unannotated endpoints fail closed with `403`, and non-public WebSockets enforce same-origin `Origin` checks. Internal `run_worker` and `run_advisor` principals are always denied (`403`).
- **Durable async event reactors (`t.registerEventReactor`):** Choose the right observation seam for your plugin: use `t.onEvent` for volatile fire-and-forget live notifications, `t.registerHook` for inline synchronous lifecycle interception, and `t.registerEventReactor(spec)` for durable post-commit async background reactions with paginated `thermite_events` cursor catch-up, multi-key `cancelOn`, retry and circuit-breaker backoff, causal loop protection, and read-only event-`runId`-scoped `ctx.callReadAction(...)`. External plugins calling `t.registerEventReactor` should declare `"minThermite": "1.0.0-alpha.4"` in `plugin.json`.
- **Custom campaign modes (`t.registerCampaign`):** Register a `CampaignPlugin` with a unique `mode` (`CAMPAIGN_MODE_RE`) and a read-only `summarizeRun(ctx)` returning `{ summary, metrics?, items? }`. Control clamps sizes and fault-isolates render errors; zero-JS campaign plugins automatically render via `<GenericRunSummaryFallback>`.
- **Thermy tool opt-in & runner artifact providers:** Optional plugin actions with `mcp: { readOnly: true }` auto-expose in interactive Thermy sessions (unless `thermy: { exposed: false }`), while mutating actions stay hidden by default unless explicitly opted in via `ActionDef.thermy: { exposed: true, mandatoryHold?: boolean }` (hot-synced live on enable/disable; see [Action metadata for Thermy](../reference/plugin-api-and-slots.md#action-metadata-for-thermy-actiondefthermy)). Runner-capable artifact providers must declare a non-empty `extensions["com.usethermite"].runner` entry alongside either `provides: ["artifact_provider"]` or `category: "artifacts"` so Control enrollment (`recommendedArtifactPlugins`) and runner boot discovery detect them automatically.
- **No database needed:** A plugin with a `control` entry gets a `plugin_<name>` schema when it is enabled. If yours stores nothing, declare `"database": false` (cannot be combined with `migrations`): Control creates no schema and `t.sql` rejects.
- **Browser cleanup:** If your browser module adds observers, listeners, timers, styles, or canvases outside a slot, pass their teardown to `window.__THERMITE_PLUGIN_RUNTIME__.registerCleanup("<name>", dispose)`. It runs once when the plugin is disabled, updated, uninstalled, fails to load, or when the user signs out, without a page reload. External plugins that call `registerCleanup()` unconditionally should declare `"minThermite": "1.0.0-alpha.6"` (or check `typeof rt.registerCleanup === "function"`). A theme that draws this way must also declare `"gpuEffect": true` in its `theme` metadata, so **Setup › Appearance** marks it **Canvas / GPU effect**.
- **Browser UI slots:** Serve a zero-bare-import browser ESM module at `/v1/plugins/<name>/ui.js` and mount into declared `uiSlots` via `window.__THERMITE_PLUGIN_RUNTIME__`. Each slot renders inside `PluginErrorBoundary`.

## Test and verify the plugin

Write unit tests under `plugins/<name>/tests/` covering schema initialization (using in-process PGlite), action execution, `PolicyGrant` enforcement, internal-principal `403` denial, and clean unload behavior.

```sh
# Run your plugin's tests
node scripts/test.mjs plugins/<name>/tests/*.test.ts

# Verify TypeScript, Biome formatting, and boundary/auth/package.json rules
npm run typecheck
npm run lint
npm run check:boundaries
```

If you are adding an in-tree plugin under `plugins/`, also regenerate the plugin registry and verify doc parity:

```sh
npm run registries:generate
npm run check:docs
```

## Verify it worked

- `node scripts/test.mjs plugins/<name>/tests/*.test.ts` passes with zero network dependencies.
- `npm run check:boundaries` passes (confirming `package.json` imports, zero cross-package escapes, and explicit `auth` on every route/socket).
- After enabling the plugin in Control, `thermite plugin list` displays your registered actions and `GET /v1/catalog.json` includes them.

For the full `plugin.json` schema, every `PLUGIN_UI_SLOTS` identifier, every `PluginApi` hook, and theme CSS sanitizer rules, see [Plugin API and UI slots](../reference/plugin-api-and-slots.md).
