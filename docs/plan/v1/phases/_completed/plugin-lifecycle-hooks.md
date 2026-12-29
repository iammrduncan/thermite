# Plugin Lifecycle Hooks System (Full Review & Extension Catalog)

**Track:** `Phase / Architecture`  
**Status:** `Completed / Archived (2026-12-29)` *(Initial Teacher-loop `t.registerHook` foundation shipped in [`web-plugin.md`](web-plugin.md) as `REQ-139`; future broader hook expansion archived per owner close-out)*  
**Intake (Gate 1):** Owner `/grill-me` direction (`2026-12-20`) · Future `REQ-NNN` (extends `REQ-134`/`REQ-139` from [`web-plugin.md`](web-plugin.md)) · Wave / Goal `v1.2+ / Plugin Extensibility`  
**UX Mockup (Gate 4):** `N/A — stub (assess Setup › Plugins hook inspection UI at Gate 2–4)` · **LOC bound:** `TBD`

- **Audit and unify every plugin lifecycle hook across Thermite:** Expand the initial `t.registerHook(...)` Teacher-loop seam (`run.started`, `teacher.before_round`, `teacher.after_round`, `worker.research_requested`) into a cohesive, Claude-Code-inspired hook system covering runs, worker turns, tool pre/post, previews, Judge evaluation, promotions, Knowledge Base writes, and machine/job lifecycle.
- **Keep hooks deterministic, bounded, and wall-safe:** Preserve Sans-I/O Core purity, deterministic priority ordering, per-hook timeouts, fail-open vs. explicit policy-gate (`fail-closed` only where declared) semantics, and absolute Judge/Hidden-Evidence Wall isolation so no plugin hook can let a worker touch Judge code or leak hidden tests.
- **Zero idle cost when unused:** `0` hook overhead when no plugin registers handlers for an event; unloading a plugin atomically tears down all of its registered hooks.

**What prompted this:**
> *"On teacher loop triggers, pull those into core hooks for plugins to trigger off of etc. so plugins can modify that in future if they want — just like Claude hooks. Eventually we should extend that (stub a `hooks` phase to review and double check all hook options for plugins in future)."*

---

## 0. Core or plugin (Gate 3 — Preliminary)

**Placement:** `Core` (`packages/core/src/plugin/hooks.ts` + `PluginHost` + Control runtime dispatch points) — core holds what plugins plug into ([`decisions.md`](../../decisions.md) §1).
- **Builds directly on `REQ-134` ([`web-plugin.md`](web-plugin.md)):** Reuses `t.registerHook(event, handler, opts?)` rather than introducing a second callback API alongside `t.onEvent`.
- **Clear split between `t.onEvent` and `t.registerHook`:**
  - `t.onEvent` = passive, fire-and-forget post-commit observer of persisted `DomainEvent`s (cannot modify, veto, or enrich execution).
  - `t.registerHook` = typed, priority-ordered, timeout-bounded lifecycle interception/augmentation points (`before_*` / `after_*` / `on_*`) with explicit return contracts.
- **Idle cost when unused:** `0` allocations or timers when `hooksByEvent.get(event)` is empty.

---

## 1. Candidate Hook Inventory to Review (Gate 2 Starting Checklist)

*To be audited, pruned, and locked during Gate 2–5 when this phase opens:*

### 1.1 Already Shipped by `web-plugin.md` (`REQ-134` Foundation)
- `run.started` — run entered `running` (may trigger kickoff Teacher/advisor rounds).
- `teacher.before_round` — before Teacher session starts (may `skip`, append bounded `extraPrompt`).
- `teacher.after_round` — after Teacher finishes (observe `summary`, `directives`, `usage`).
- `worker.research_requested` — air-gapped worker called `request_research` (enrich, deduplicate, suppress, or route).

### 1.2 Candidate Lifecycle Domains to Audit Next
| Domain | Candidate Hook Events | Potential Plugin Actions (To Validate) | Hard Wall / Non-Negotiable Boundary |
| --- | --- | --- | --- |
| **Run lifecycle** | `run.before_start`, `run.paused`, `run.resumed`, `run.before_close`, `run.completed` | Pre-flight validation, external webhook/Slack/Discord notifications, automated post-run distillation/export | Hooks cannot bypass `PolicyGrant` or owner credential routes |
| **Worker turn loop** | `worker.before_turn`, `worker.after_turn`, `worker.before_context_rollover`, `worker.stalled` | Inject bounded domain context (`<= 4 KiB`), customize rollover handoff, notify or trigger custom recovery | Never expose hidden Judge cases, secrets, or Door access to workers |
| **Tool calls (Claude-Code style)** | `tool.before_call`, `tool.after_call` | Custom lint/policy checks on `write_file`/`edit_file`/`run_probe`, telemetry tagging, secret/PII extra scrubbing, rate-limit accounting | Must preserve `editable_paths` wall, `60 KiB` cap, and `writes: false` on read-only roles |
| **Preview & Submission** | `attempt.before_submit`, `attempt.after_preview`, `attempt.after_judged`, `attempt.before_promote`, `attempt.after_promote` | Custom pre-submit static analyzers, auto-tagging, PR/issue notifications, downstream CI webhooks, post-promotion dataset archival | Judge measurement, statistical verdicts, and hidden evidence remain strictly outside worker influence |
| **Advisors (General)** | `advisor.before_round`, `advisor.after_round` *(generalizing `teacher.*` to `reviewer`/`auditor`)* | Custom domain rubrics, external escalation alerts | `auditor` must never leak hidden evidence to worker-readable KB; `combiner` remains isolated |
| **Knowledge Base** | `kb.before_write`, `kb.after_write`, `kb.before_brief` | Custom chunking/tagging, citation verification, external sync (Obsidian/Notion/Git), custom brief ranking | Preserve `kb_grants`, `ownRunOnly`, and untrusted-data framing |
| **Compute & Machines** | `machine.enrolled`, `machine.offline`, `job.before_dispatch`, `job.after_complete` | Auto-provisioning hooks, spot-instance preemption handlers, custom GPU telemetry alerts | Never bypass `WallPlugin.selfTest()` proofs or runner NKey isolation |

---

## 2. Key Design Questions to Resolve When Opening This Phase

1. **Failure policy (`fail_open` vs. opt-in `fail_closed`):** Which hooks (e.g., `tool.before_call` policy guard, `attempt.before_promote` compliance gate) may legitimately block an action (`decision: "deny"`), vs. hooks that must always remain fail-open (`run.started`, `*.after_*`)?
2. **Chaining & mutation budgets:** When multiple plugins register `before_*` hooks on the same event, how are `priority`, cumulative `extraPrompt` byte caps, and wall-clock timeout budgets bounded so N plugins cannot stall a worker turn or blow token budgets?
3. **Observability & debugging:** Should hook invocations emit structured telemetry entries (plugin name, event, durationMs, outcome `ok | modified | skipped | denied | timeout | error`) inspectable in Explorer and **Setup › Plugins**?
4. **Declarative shell/HTTP hooks vs. TypeScript `PluginApi` hooks:** Should Thermite also support lightweight user-authored declarative hooks (in `thermite.yaml` or workspace settings, strictly gated by owner approval & wall isolation like Claude Code's `settings.json` hooks), or keep hooks strictly inside installed plugins?
5. **Security audit & manifest declaration:** Should `plugin.json` declare `"hooks": ["teacher.before_round", ...]` in `extensions["com.usethermite"]` so owners see every lifecycle hook a plugin intercepts before installing/enabling it?

---

## 3. Archive Note (`2026-12-29`)

- Initial 4-event `t.registerHook` Teacher-loop pipeline (`run.started`, `teacher.before_round`, `teacher.after_round`, `worker.research_requested`) shipped in [`web-plugin.md`](web-plugin.md) (`REQ-139`).
- Archived to `docs/plan/v1/phases/_completed/plugin-lifecycle-hooks.md` on `2026-12-29` per owner close-out; reopen as a fresh phase doc if concrete plugin demand calls for expanding hooks beyond the Teacher loop.
