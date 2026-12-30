# <Phase or Feature Title>

**Track:** `Feature / Plugin` | `Phase / Architecture`  
**Status:** `Draft` | `In Review (Gate 5)` | `Approved` | `Building` | `Built (YYYY-MM-DD)`  
**Intake (Gate 1):** Issue `#NNN` · Requirements `REQ-NNN` ([`requirements.md`](../requirements.md)) · Wave / Goal `v1.x / Goal N`  
**UX Mockup (Gate 4):** `docs/plan/v1/mockups/<slug>/` (`mockup.json` + commit-pinned inline `ui.patch` + optional `mock.tsx`, via `npm run ui:mockup` — archived to `docs/plan/v1/mockups/_completed/<slug>/` at Gate 6 close-out; never fake vanilla HTML or fake modals for inline UI; standalone `docs/plan/v1/mockups/<slug>.html` strictly for external non-app surfaces; or `N/A — non-visual`) · **LOC bound:** `<= NNN`

- **<Headline outcome 1>:** one concrete sentence on what the user can do.
- **<Headline outcome 2>:** one concrete sentence on behavior or safety boundary.
- **<Headline outcome 3>:** one concrete sentence on idle cost / rollback / defaults.

**What prompted this:** Quote the GitHub issue, user friction, or owner ask verbatim (public-safe only).

---

## 0. Core or plugin (Gate 3)

**Placement:** `Plugin (<name>)` *(default)* | `Core` — explain why in 2–4 lines against [`README.md`](../README.md) §1 & [`decisions.md`](../decisions.md) §1.
- **Smallest `PluginApi` hook needed:** `None` *(or exact signature + `minThermite` / `plugin-breaks.json` note)*.
- **Idle cost when disabled/uninstalled:** `0` processes, `0` timers, `0` tables, `0` UI bytes *(state exact overhead if core)*.

## 1. Research & prior art (Gate 2)

- **Thermite today:** exact files, schemas, or contracts inspected (`packages/...`).
- **Prior art:** relevant patterns from `fxbot`, `libfx`, Pi, opencode, or specs (credit in `CREDITS.md` if adopted).
- **Spikes / measurements:** exact latency, memory, or recall numbers measured (and plainly state what was *not* tested).

## 2. Key takeaways

1. **<Decision 1>:** concrete takeaway tied directly to Section 1 evidence.
2. **<Decision 2>:** concrete takeaway tied directly to Section 1 evidence.
3. **<Decision 3>:** concrete takeaway tied directly to Section 1 evidence.

## 3. Contract, UX & implementation

### `core/api` actions & `PolicyGrant` (Gate 3 — Surface Parity)

| `ActionDef` name | HTTP / MCP / CLI | `PolicyGrant` capability | Idempotent? |
| --- | --- | --- | --- |
| `<domain>.<verb>` | `POST /v1/...` · `<domain>_<verb>` · `thermite ...` | `<core or plugin>:<verb>` | Yes / No |

- **Agent wall check:** confirm internal `run_worker` / `run_advisor` agents cannot invoke Door actions or mutate Judge code.

### UX & IA check (Gate 4 — delete subsection only if non-visual)

- **Nav / plugin slot:** one of the 5 core nav slots (`Home`, `Compute`, `Knowledge`, `Campaigns`, `Setup`) or one of the 14 named plugin slots (`home.main`, `nav.item`, `shell.corner`, `run.header.action`, `run.inspector.tab`, `run.summary.main`, `runtime.artifacts`, `knowledge.toolbar`, `setup.section`, `compute.add_machine`, `compute.machine.summary`, `compute.machine.detail`, `campaign.advanced.section`, `campaign.guided`).
- **Clutter & subtraction:** what this adds to existing screens, and what gets removed, merged, or collapsed.
- **One home, one word:** single primary home for new facts/actions; terminology matches [`design-plan.md`](../design-plan.md).
- **Real-app mockup verification:** verified via `npm run ui:mockup` (real `<App />` + `@iammrduncan/magnesium`) in Light & Dark at `1440px` and `390px`, covering `fresh-install`, `active-lab`, and `attention-needed` states.

### Files, schema & cut line

| Package / path | Change | Est. LOC |
| --- | --- | ---: |
| `packages/...` or `plugins/<name>/...` | <single-job responsibility> | `~NN` |

- **Schema / migrations:** `plugin_<name>` migration file(s) *(or core migration + upgrade note)*.
- **Not in this phase:** explicit out-of-scope list. **Cut order if LOC bound is pressured:** drop `<X>` first; keep `<Y>`.

### Docs, Screenshots & Registries Impact

| Surface | Impact (`None` if N/A) |
| --- | --- |
| **Canonical Guides (`docs/`)** | <Primary + secondary Diátaxis pages (`tutorials/`, `how-to/`, `reference/`, `explanation/`) that mention changed concepts, flags, or UI copy — or `None`> |
| **Package & Plugin `README.md`s** | <Affected `packages/*/README.md`, `plugins/*/README.md`, or bundled plugin `README.md`s, or `None`> |
| **Portal & Thermy Manifest (`docs/manifest.json`)** | <New/updated manifest entries, aliases, or `deploy/Dockerfile` copies, or `None`> |
| **Screenshots (`docs/assets/screenshots/`)** | <`npm run docs:screenshots -- --filter <target-id>` targets if documented screens change, or `None`> |
| **Registries & API Docs** | <`npm run docs:generate`, `npm run registries:generate`, or `packages/website/public/_headers` updates, or `None`> |

## 4. Checklist (Gate 6)

**M1. Core logic / contract**
- [ ] Pure Sans-I/O reducer / schema / policy tests pass in `< 1s` (proving happy path, refusal, and failure recovery).
- [ ] Unified `core/api` parity verified across REST, policy-filtered MCP, typed client, and CLI.

**M2. Integration, UI & docs**
- [ ] Conformance / proof gates pass (`wall.selfTest()`, judge A/A, or `HarnessPlugin` suite where applicable).
- [ ] *(If visual)* Real browser check at `1440px` & `390px` in light/dark: zero console errors, zero overflow, empty/error states verified.
- [ ] `< 2 min` checks pass: `npm run typecheck`, `npm run lint`, `npm run check:design`, `npm run check:boundaries`, `npm test`, `npm run build:ui` (if UI), `node scripts/checks/public.mjs --untracked` (`0` hits).
- [ ] Generated API, MCP & CLI reference is up to date (`npm run docs:generate -- --check`).
- [ ] Public JSON registries and Cloudflare `_headers` are up to date (`npm run registries:generate -- --check`).
- [ ] Structural docs check passes (`npm run check:docs`).
- [ ] Website build and link/registry checks pass (`npm run build:website`).
- [ ] *(If visual and documented screens changed)* Affected screenshots regenerated (`npm run docs:screenshots -- --filter <target-id>`).
- [ ] Canonical `docs/`, `docs/manifest.json`, and affected package/plugin `README.md` files updated in the same commit.
- [ ] Fresh subagent docs review completed against the phase diff (auditing canonical `docs/`, `docs/manifest.json`, and `README.md`s for stale claims, changed UI labels/flags, and missed secondary pages) with findings resolved.
- [ ] Every studied paper, system, library, or asset credited in `CREDITS.md` in the same commit.
- [ ] Linked `REQ-NNN` status updated in [`requirements.md`](../requirements.md).

**Human checks (owner runs before moving to `phases/_completed/`)**
- [ ] <Concrete real-world flow, hardware, or UX judgment check not covered by automated tests.>

## 5. Open questions & Owner Sign-Off (Gate 5 — Hard Stop)

1. **<Open question 1>?** *Recommended default:* <option> — <1-line rationale>.
2. **<Open question 2>?** *Recommended default:* <option> — <1-line rationale>.

- **Owner Sign-Off:** `[ ] Approved to build` — Owner: `<name>` · Date: `YYYY-MM-DD` · Decisions locked: `<notes or link to decisions.md>`.

---

## What the build changed

*Fill during Gate 6 close-out before `git mv` to `docs/plan/v1/phases/_completed/<slug>.md`.*
- **Plan vs. built deltas:** <what changed during implementation and why>.
- **Actual LOC vs. bound:** `<actual> / <bound> LOC`.
- **Not tested / follow-ups:** <anything left to human checks or deferred to `#NNN`>.
