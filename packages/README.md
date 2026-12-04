# Packages

Thermite is organized as an npm workspaces monorepo (`Node.js >= 22.19`, ESM TypeScript executed with `--experimental-strip-types`) containing `7` packages under `packages/`. Optional extensions live separately under [`plugins/`](../plugins/README.md).

## Package index

| Directory | Package | Role |
| --- | --- | --- |
| [`core`](./core/README.md) | `@thermite/core` | Sans-I/O state machine and reliability breakers, NATS JetStream subject/NKey contract, `57`-action `core/api` registry, browser-safe `ThermiteClient`, `PolicyGrant` evaluator, pure campaign YAML/diff/patch helpers, pure KB helpers, Git remote parser, and `PluginHost`. |
| [`control`](./control/README.md) | `@thermite/control` | Central `thermite-control` service: Door (REST `/v1/*`, MCP `/mcp`, SSE, static UI/portal), Record (single-writer PostgreSQL 18 + NATS), WSS `/nats` proxy, read-only Git Smart HTTP mirror, sealed secrets, control walls, campaign modes and statistical judge, PG 18 FTS KB, and bundled `git-sync`. |
| [`runner`](./runner/README.md) | `@thermite/runner` | Hardware-only `thermite-runner` daemon: machine enrollment (`joinMachine`), Ed25519 NKey auth, device probes (`cpu`, `cuda`, `metal`), container/host execution walls with fail-closed `selfTest()`, `-pgid` process-group timeouts, and `systemd` / `launchd` units. |
| [`harness-libfx`](./harness-libfx/README.md) | `@thermite/harness-libfx` | Built-in agent execution loop wrapping `libfx` behind the `HarnessPlugin` boundary: fenced PostgreSQL checkpoints, LAN loopback routing, Anthropic Messages caching shim, SSE usage telemetry, stall/budget guards, and 60 KiB UTF-8 tool output caps. |
| [`cli`](./cli/README.md) | `@thermite/cli` | Unified `thermite` CLI auto-generated from `CORE_ACTIONS` plus dynamic plugin action dispatch (`thermite plugin`) and `19` ergonomic campaign, run edit, runner join/pair, and Compose lifecycle commands (`--json` everywhere). |
| [`ui`](./ui/README.md) | `@thermite/ui` | Thin React 19 / Vite 8 / Tailwind 4 web UI (`/`) and interactive API & MCP Portal (`/docs`) on `@iammrduncan/magnesium`, plus the frozen `window.__THERMITE_PLUGIN_RUNTIME__` plugin UI bridge. |
| [`design-system`](./design-system/README.md) | `@iammrduncan/magnesium` | Shared design system with semantic CSS tokens, `thermite.css` and `fxbot.css` brand presets, `radix-nova` primitives, composed UI parts, provider catalog/logos, and optional chat and editor entries. |

## Dependency boundaries

```text
@thermite/core             (zod only; zero node:*, DB, NATS, or clock imports)
  ├── @thermite/harness-libfx   (+ libfx)
  │     └── @thermite/control   (+ postgres, @nats-io/*, ws, zod)
  ├── @thermite/runner          (+ @nats-io/*, ws; zero Postgres, UI, or model keys)
  │     └── @thermite/cli       (bin: thermite)
  └── @thermite/ui              (+ @iammrduncan/magnesium, react, vite, tailwindcss)

@iammrduncan/magnesium     (zero @thermite/* imports; enforced by check:design)
```

- `@thermite/core/client` is browser-safe so `@thermite/ui` shares the exact action types and client contract used by `@thermite/cli` without importing server or Node.js modules.
- `@iammrduncan/magnesium` stays product-agnostic: Thermite brand marks (`Mark`, `Thermy`) live in `packages/ui/src/brand/`, and `npm run check:design` blocks imports from any `@thermite/*` package.

## Binaries and key subpaths

| Entry | Package | Source |
| --- | --- | --- |
| `thermite-control` | `@thermite/control` | `packages/control/src/bin.ts` |
| `thermite-runner` | `@thermite/runner` | `packages/runner/src/bin.ts` |
| `thermite` | `@thermite/cli` | `packages/cli/src/bin.ts` |
| `@thermite/core/{api,bus,campaign,client,errors,git,kb,machine,plugin,policy}` | `@thermite/core` | `packages/core/src/*` |
| `@iammrduncan/magnesium/{primitives,parts,providers,provider-logos,chat,editor,theme/*}` | `@iammrduncan/magnesium` | `packages/design-system/src/*` |

## Workspace commands

Run from the repository root:

```sh
npm ci                    # install workspace dependencies (Node.js >= 22.19)
npm run check             # fast local check: typecheck, lint, public, design, boundaries, docs:check, tests (+ build:ui if touched)
npm run check -- --all    # full check including build:ui unconditionally
npm run typecheck         # typecheck all workspaces and plugins
npm run lint              # Biome lint and format check
npm test                  # run all packages/*/tests and plugins/*/tests suites
npm run check:public      # scan for private hosts, non-RFC5737 IPs, and secret patterns
npm run check:design      # verify design-system boundaries and light/dark CSS token parity
npm run check:boundaries  # verify Sans-I/O core, package/plugin deps, REST allowlist, plugin auth, and UI Magnesium rules
npm run docs:generate     # regenerate docs/reference/api-mcp-cli.md (-- --check to verify freshness)
```

Run a single package's test suite or launch local dev services:

```sh
node scripts/test.mjs packages/cli/tests/*.test.ts
npm run build:ui          # build packages/ui/dist/{index.html,docs.html}
npm run ui:dev            # Vite dev server for @thermite/ui (:5173)
npm run design:dev        # Magnesium design-system gallery (:5174)
npm run dev:portal        # zero-container PGlite + JetStream playground (:8800)
npm run control           # start @thermite/control from source
npm run runner            # start @thermite/runner from source
```
