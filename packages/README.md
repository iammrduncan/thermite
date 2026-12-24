# Packages

Thermite is organized as an npm workspaces monorepo (`Node.js >= 22.19`, ESM TypeScript executed with `--experimental-strip-types`) under `packages/`. Optional external extensions live separately under [`plugins/`](../plugins/README.md).

## Package index

| Directory | Package | Role |
| --- | --- | --- |
| [`core`](./core/README.md) | `@thermite/core` | Pure Sans-I/O state machine and reliability breakers, NATS JetStream subject/NKey contract, `CORE_ACTIONS` registry, `PolicyGrant` evaluator, browser-safe `ThermiteClient`, campaign YAML/diff/patch helpers, provider/telemetry/KB/Git/SSRF/registry/docs-manifest primitives, and `PluginHost`. |
| [`control`](./control/README.md) | `@thermite/control` | Central `thermite-control` service: Door (REST `/v1/*`, MCP `/mcp`, SSE, Web UI & `/docs` Portal), single-writer PostgreSQL 18 Record, WSS `/nats` proxy, read-only Git Smart HTTP mirror, sealed secrets, control walls, campaign modes and statistical judge, telemetry/Explorer store, offline bundled registries, and bundled Control plugins (`dashboards`, `git-sync`, `nats`, `notebooks`, `thermy`, `web`). |
| [`runner`](./runner/README.md) | `@thermite/runner` | Hardware-only `thermite-runner` daemon: machine enrollment (`joinMachine`), Ed25519 NKey auth, device probes (`cpu`, `cuda` with CDI, `metal`), two-phase `prepare_runtime` + offline container/host walls with honest `selfTest()`, named `:ro` artifact mounts, notebook kernel supervisor, `-pgid` process-group kills, and `systemd` / `launchd` units. |
| [`harness-libfx`](./harness-libfx/README.md) | `@thermite/harness-libfx` | Built-in agent execution loop wrapping `libfx@0.0.18` behind `HarnessPlugin`: fenced PostgreSQL checkpoints, isolated in-memory advisor sessions, reasoning `effort` routing, LAN HTTP routing, Anthropic prompt-caching shim, SSE usage & LLM exchange capture, stall/retry/budget guards, and 60 KiB UTF-8 tool caps. |
| [`cli`](./cli/README.md) | `@thermite/cli` | Unified `thermite` CLI auto-generated from `CORE_ACTIONS`, dynamic `/v1/catalog.json` plugin action dispatch (`thermite plugin`), and ergonomic campaign, telemetry, runner, and Compose workflows (`--json` everywhere). |
| [`ui`](./ui/README.md) | `@thermite/ui` | Thin React 19 / Vite 8 / Tailwind 4 web UI (`/`) and manifest-driven interactive API & MCP Portal (`/docs`) on `@iammrduncan/magnesium`, plus the frozen `window.__THERMITE_PLUGIN_RUNTIME__` plugin UI and view-navigation bridge. |
| [`design-system`](./design-system/README.md) | `@iammrduncan/magnesium` | Product-agnostic design system with semantic CSS tokens, `Cozy` / `Glass` / `Crisp` surface materialities, `thermite.css` and `fxbot.css` brand presets, stock `radix-nova` primitives, composed operator parts, pure-SVG avatars, lazy charts, provider catalog/logos, and optional chat/editor entries. |
| [`website`](./website/README.md) | `@thermite/website` | Public site ([usethermite.com](https://usethermite.com)) built with Astro Starlight from canonical `docs/` + `docs/manifest.json`, live `CORE_ACTIONS` + `@thermite/cli` docs, and root registries into `out/`. |

See the auto-generated [API, MCP & CLI Reference](../docs/reference/api-mcp-cli.md) for the live count and specification of every Core action, special endpoint, policy profile, and CLI command.

## Bundled Control plugins (`packages/control/src/plugins/`)

Control ships default-on bundled plugins implemented on `PluginApi` inside `@thermite/control`:

- [`dashboards`](./control/src/plugins/dashboards/README.md) — Core telemetry dashboards with protected starters, lazy Chart.js charts, Explorer drill-down, and read-only OSS vs. Pro `dashboards.editable` seam.
- [`git-sync`](./control/src/plugins/git-sync/README.md) — Git champion sync (`push`, `tag`, GitHub/GitLab/Gitea `pr`) and incremental pull bundles.
- [`nats`](./control/src/plugins/nats/README.md) — On-demand NATS/JetStream telemetry and restart-persistent stream retention tuning.
- [`notebooks`](./control/src/plugins/notebooks/README.md) — Remote Jupyter kernels over NATS with Jupyter Server API, embedded Notebook 7 UI, and VS Code remote kernel support.
- [`thermy`](./control/src/plugins/thermy/README.md) — In-process `@iammrduncan/fxbot-sdk` AI research copilot, Morning Desk Home, Gmail-style Inbox, Workbench, `⌘J` overlay, Thermy Pages, `$skill` playbooks, and manifest-backed offline docs search.
- [`web`](./control/src/plugins/web/README.md) — Privacy-strict web search, SSRF-safe Markdown fetch, optional external `firecrawl-local` sidecar, and Teacher research loop integration.

## Dependency boundaries

```text
@thermite/core             (zod only; zero node:*, DB, NATS, or clock imports)
  ├── @thermite/harness-libfx   (+ libfx)
  │     └── @thermite/control   (+ @iammrduncan/fxbot-sdk, postgres, @nats-io/*, ws, zod)
  ├── @thermite/runner          (+ @nats-io/*, ws; zero Postgres, UI, or model keys)
  │     └── @thermite/cli       (bin: thermite)
  └── @thermite/ui              (+ @iammrduncan/magnesium, react, vite, tailwindcss)

@iammrduncan/magnesium     (zero @thermite/* imports; enforced by check:design)
  └── @thermite/website    (+ astro, @astrojs/starlight, react; staged by scripts/build-website.mjs)
```

- `@thermite/core/client` is browser-safe so `@thermite/ui` shares the exact action types and client contract used by `@thermite/cli` without importing server or Node.js modules.
- `@iammrduncan/magnesium` stays product-agnostic: Thermite brand marks (`Mark`, `Thermy`) live in `packages/ui/src/brand/`, and `npm run check:design` blocks imports from any `@thermite/*` package.

## Binaries and key subpaths

| Entry | Package | Source |
| --- | --- | --- |
| `thermite-control` | `@thermite/control` | `packages/control/src/bin.ts` |
| `thermite-runner` | `@thermite/runner` | `packages/runner/src/bin.ts` |
| `thermite` | `@thermite/cli` | `packages/cli/src/bin.ts` |
| `@thermite/core/{api,bus,campaign,client,errors,git,kb,machine,net,plugin,policy,providers,registries,telemetry}` | `@thermite/core` | `packages/core/src/*` |
| `@iammrduncan/magnesium/{primitives,parts,avatars,charts,chat,providers,provider-logos,editor,lib/*,hooks/*,vite/lucide-icons,theme/*}` | `@iammrduncan/magnesium` | `packages/design-system/src/*` |

## Workspace commands

Run from the repository root (see [Develop from source](../docs/how-to/develop-from-source.md) for full contributor workflows):

```sh
npm ci                    # install workspace dependencies (Node.js >= 22.19)
npm run check             # fast local pipeline: typecheck, lint, public, design, boundaries, docs/registries checks, tests (+ build:ui / build:website if touched)
npm run check -- --all    # full check including build:ui and build:website unconditionally
npm run typecheck         # typecheck all workspaces and plugins
npm run lint              # Biome lint and format check
npm test                  # run all packages/*/tests and plugins/*/tests suites
npm run check:public      # scan for private hosts, non-RFC5737 IPs, and secret patterns
npm run check:design      # verify design-system boundaries and light/dark CSS token parity
npm run check:boundaries  # verify Sans-I/O core, package/plugin deps, REST allowlist, plugin auth, and UI Magnesium rules
npm run check:docs        # verify manifest integrity, relative links, README coverage, YAML examples, and screenshot budgets
npm run docs:generate     # regenerate docs/reference/api-mcp-cli.md (-- --check to verify freshness)
npm run registries:generate # regenerate examples/registry.json, plugins/registry.json, and releases.json (-- --check to verify)
```

Run a single package's test suite or launch local dev services:

```sh
node scripts/test.mjs packages/cli/tests/*.test.ts
npm run build:ui          # build packages/ui/dist/{index.html,docs.html}
npm run build:notebooks-ui # extract pinned Notebook 7 static frontend assets for bundled notebooks plugin
npm run build:website     # stage canonical docs + API reference and build public site into out/
npm run ui:dev            # Vite dev server for @thermite/ui (:5173)
npm run ui:mockup         # commit-pinned real-app patch mockup preview server (:5175)
npm run design:dev        # Magnesium design-system gallery (:5174)
npm run dev:portal        # zero-container PGlite + JetStream playground (:8800)
npm run control           # start @thermite/control from source
npm run runner            # start @thermite/runner from source
```
