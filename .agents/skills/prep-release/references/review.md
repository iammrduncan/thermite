# Review: gaps, risks, and issues

Ask one question of every change since the last `v*` tag. What happens that nobody meant:

- to an operator who updates an existing Control stack and runners to this release?
- to a runner still on the previous release before `join.sh --upgrade` runs?
- to an operator running `--no-thermy`, offline/air-gapped mode, or `wall-host`?
- to an external CLI/MCP client or plugin author building against `CORE_ACTIONS` or `PluginApi`?

This pass reports and fixes nothing. The owner decides what to fix and when.

## Lenses

### 1. Upgrade, data & migrations

- **Core SQL migrations (`packages/control/src/record/migrations.ts`):** Every new migration must be
  idempotent (`IF NOT EXISTS`), safe on existing rows/NULLs/large tables, and leave existing
  installs with sensible defaults rather than a broken state.
- **Shipped migrations never change:** Any modification or removal of a core migration or plugin
  migration (`packages/control/src/plugins/*/migrations/`, `plugins/*/migrations/`) that shipped in
  the previous tag is a **blocker**. Add a new numbered migration instead.
- **`libfx` and `@iammrduncan/fxbot-sdk` bumps:** Check saved agent checkpoints
  (`thermite_harness_journal`, `thermite_harness_checkpoints`), provider adapters, and Thermy's
  separate `thermy_fxbot` database migrations and dual-DB backup/restore (`deploy/thermite`).
- **State outside PostgreSQL, `THERMITE_DATA_DIR`, and `/etc/thermite/secret.key`:** `thermite
  backup` and `thermite update` only protect those locations.
- **Defaults and settings** that silently alter existing installs without operator consent.

### 2. Runner compatibility, walls & packaging

- **Control ↔ Runner wire compatibility:** Can runners still on the previous tag keep heartbeating
  and executing jobs against the new Control until operators run `join.sh --upgrade`? Does
  `releases.json` `minRunnerVersion` reflect reality (too low = runtime crash; unnecessarily high =
  false `incompatible` banner in Compute)?
- **Honest execution walls (`AGENTS.md` Tenet #5):** `WallPlugin.selfTest()` must probe real host
  capabilities honestly — never claim `boundary: "os"`, `network_egress: "blocked"`, or enforced
  `cpuset` on an unsupported host, and fail closed when explicit isolation/pinning cannot be
  enforced.
- **Container & Compose hygiene (`deploy/Dockerfile`, `deploy/compose.yaml`, `setup.sh`, `join.sh`):**
  Non-root `thermite` user, zero host Docker/Podman socket mounts in Compose, pinned SHA-256 digests
  for PostgreSQL 18 and NATS, zero leaked `.git`, `.internal`, `packages/website`, or `out/` inside
  the image, and multi-arch (`linux/amd64`, `linux/arm64`) lockfile integrity.

### 3. Single Action Surface, plugins & Plugin API

- **`CORE_ACTIONS` parity (`AGENTS.md` Tenet #1):** Every operational read/write lives in
  `packages/core/src/api/actions.ts` (or `PluginApi.registerActions`) with depth-3 `.describe()`
  annotations and `PolicyGrant` capabilities. Check `REST_NON_ACTION_ALLOWLIST` for unauthorized
  growth.
- **Breaking vs additive `PluginApi` changes:** Anything removed, renamed, or tightened under
  `packages/core/src/plugin/` needs a rule in `packages/core/src/plugin/plugin-breaks.json` and a
  changelog note. Any plugin that starts calling a new hook needs `minThermite` updated or a runtime
  fallback.
- **Plugin manifests, idle cost & registries:** `plugin.json` version matches `package.json` and
  `plugins/registry.json`. Unused/disabled plugins and `--no-thermy` keep zero processes, zero
  timers, zero DB tables, and zero UI bundle bytes.
- **Sans-I/O Core purity (`packages/core/src/`):** Zero `node:*`, wall-clock, randomness, or
  `process.env` leaks.

### 4. What operators will notice

- **Unasked-for behavior:** New automatic LLM calls, steering/reviewer rules, judge timing or
  verdict behavior, hidden turn/trial/time/spend caps (`AGENTS.md` Tenet #7 forbids default caps),
  or outbound network calls when `offlineMode: true`.
- **UI & Magnesium design system:** Removed/moved controls that break docs or muscle memory,
  desktop (`1440px`) and mobile (`390px`) overflow or clipping, Light/Dark and Cozy/Glass/Crisp
  parity, static colored left borders (selected-only rule), and UI bundle size jumps in
  `packages/ui/dist/`.
- **Hot-path latency:** Home load, Run Workspace SSE, Explorer queries, and Thermy streaming.

### 5. Security, isolation & public hygiene

Report security findings **in the chat report only** — never in public docs, changelog entries, or
release notes. Keep each item to one or two sentences.

- **Agents never judge:** Workers and advisors cannot read or modify judge snapshots/hidden cases
  and receive unconditional `403 FORBIDDEN` across Door, REST, MCP, and plugin endpoints.
- **Auth & credential boundaries:** Composable `PolicyGrant` checks (no new hardcoded owner-only
  campaign walls); credential/secret routes remain behind `isOwnerSessionAuth` and emit
  `thermite_audit`; every plugin `t.route()` and `t.socket()` declares explicit `auth` + same-origin
  WebSocket `Origin` checks.
- **Secrets & untrusted input:** No sealed keys/tokens/credentials reaching the browser,
  `ThermiteClient`, campaign drafts, logs, or audit rows. Check command/path/URL/cpuset validation
  at Door and Runner boundaries and SSRF guards on outbound fetches.
- **Public repo & commit hygiene:** No private hostnames, machine names, internal IPs, home paths,
  personal emails, lab campaign names, or secrets in tracked files or commit messages.

### 6. Unfinished work & governance

- **Touched phase docs (`docs/plan/v1/phases/`):** Unchecked Gate 6 boxes, open questions, notes
  saying "not verified" or "Awaiting Owner Human Checks", and active mockups in
  `docs/plan/v1/mockups/` that should be archived after owner verification.
- **Traceability:** `docs/plan/v1/requirements.md` (`REQ-NNN` statuses) and `CREDITS.md` (every new
  studied paper, library, bundled program, or asset credited).
- **Loose ends:** Added `TODO`/`FIXME`s, placeholder bodies, dead code, or features that silently
  fail when Thermy or an optional plugin is disabled.

### 7. Release mechanics

- Version strings still hold the previous release during prep (expected until the cut commit).
- Generated files are current: `docs/reference/api-mcp-cli.md`, `examples/registry.json`,
  `plugins/registry.json`, `releases.json`, `packages/website/public/_headers`.
- `docs/changelog.md` and `docs/releases/<version>.md` exist or will be drafted in Pass 2.

## Severity

- **Blocker:** An operator who upgrades would lose data, fail to start, break isolation/wall
  honesty, hit a security boundary flaw, or `.github/workflows/ci.yml` / `release.yml` would refuse
  the release.
- **Should fix:** Works, but wrong, misleading, or brittle for operators, runners, or plugin
  authors, with a small concrete fix.
- **Worth knowing:** Trade-offs, follow-ups, or deliberate choices the owner may want to confirm.
- **Not verified:** What could not be tested locally and how to check it.

## Report template

Put the verdict first. Number every finding so the owner can answer `"fix 2 and 5"`.

```markdown
## Before <version>: gaps, risks, and issues

<N> blockers, <N> to fix, <N> worth knowing. <One sentence: ready apart from these, or not.>

### Blockers
1. **<What goes wrong, in plain words.>** <Who it hits, and when.> `path/file.ts:123`. Fix: <smallest concrete fix>.

### Should fix
2. ...

### Worth knowing
3. ...

### Not verified
- <What nobody checked.> To check: <how>.
```

Omit empty sections. If the release is clean, say so in one line — never pad with weak findings.
