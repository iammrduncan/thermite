---
title: Review attempts, manage the Ideas Queue, and resolve holds
description: Inspect attempt diffs, durable logs, artifacts, and Results in the Run Workspace; queue and prioritize ideas in Inspector › Queue; resolve all 11 Need kinds and audit holds; approve promotions; and rejudge or invalidate verdicts.
diataxis: how-to
---

Inspect every proposed commit and its independent Judge evidence, queue or reprioritize work for active lanes, resolve Needs and Auditor holds, and rejudge or invalidate suspect results — without destroying run history.

**Prerequisites:** An active or completed run (`#/runs/<runId>`) and a browser session or `PolicyGrant` token. Inspecting attempts and listing Needs/Ideas require `runs:read`; managing the Ideas Queue requires `runs:write`; rejudging requires `attempts:rejudge`; approving promotions requires `promotions:approve`; resolving Needs requires `needs:resolve`; invalidating verdicts requires `attempts:invalidate`.

## Navigate the Run Workspace tabs

Every run opens at `#/runs/<runId>` with five primary tabs:

| Tab | What it shows |
| --- | --- |
| **Summary** | Baseline and active champion KPIs, progress chart, lane status, and Noise & Breakers health rail. |
| **Live trace** | Streaming per-lane **Agent** thread view and chronological **Events** tail with the bottom steering composer. |
| **Attempts** | Complete attempt ledger (`submitted`, `judged`, `held`, `promoted`, `declined`, `invalidated`, `aborted`) filterable by status and Judge epoch. |
| **Results** | Mode-specific progress curves and epoch rollups with click-through to any attempt's diff. |
| **Journal** | Authoritative campaign Knowledge Base records (`All`, `Records`, `Workers`, `Advisors`, `Research`). |

> Note: There are no separate top-level "Ideas" or "Needs" tabs. The **Priority Idea Queue** lives inside the right-hand **Inspector › Queue** drawer on every tab, and open **Needs** surface as inline **`NeedCard`** banners at the top of the Run Workspace (and on **Home** `#/home` when Thermy is disabled with `--no-thermy`), in Morning Desk Home's right-hand **Inbox** panel, and in Thermy's **Inbox** (`#/plugins/inbox`).

## 1. Inspect attempt diffs, durable logs, artifacts, and Results

1. Open the **Attempts** tab (or click any point on the **Results** chart to jump to an attempt).
2. Click an attempt row to open its details in the right-hand Inspector:
   - **Diff (`Incremental vs Parent` / `Cumulative vs Epoch Base`):** Toggle between `compareTo: "parent"` (only the changes introduced by this attempt over its parent) and `compareTo: "epoch_base"` (the cumulative diff against the current Judge epoch baseline).
   - **Logs:** Inspect durable stdout and stderr for build, check, and goal steps, or click **Open in Explorer** to pivot directly into unified telemetry with `run:<runId> attempt:<attemptId>` pre-filled.
   - **Goal checks** *(in `goal` mode)*: View per-goal pass/fail/carried-forward status, numeric threshold comparison (`actual op target`), and step output excerpts.

### Inspect from the CLI

```sh
# List attempts for a run (filter by --status held|promoted|declined|invalidated or --epoch 2)
thermite attempts list --run-id <runId> --limit 25 --json

# Inspect unified diff vs immediate parent or cumulative vs epoch_base
thermite attempts diff --run-id <runId> --attempt-id <attemptId> --compare-to parent --json
thermite attempts diff --run-id <runId> --attempt-id <attemptId> --compare-to epoch_base --json

# Read durable stdout/stderr and optional worker agent trace lines
thermite attempts logs --run-id <runId> --attempt-id <attemptId> \
  --include-agent-trace --tail-lines 200 --json

# List and download bounded judge-captured artifacts (raw bytes over REST; base64 JSON over MCP)
thermite attempts artifacts --run-id <runId> --attempt-id <attemptId> --json
thermite attempts artifact-get --run-id <runId> --attempt-id <attemptId> --name profile.json
```

## 2. Manage the Priority Idea Queue (**Inspector › Queue**)

Workers claim work atomically from the **Priority Idea Queue** (`Inspector › Queue`), which deduplicates ideas across lanes and tracks active (`queued`, `claimed`) and completed (`completed`, `dismissed`, `superseded`, `stalled`) entries.

1. Open the right-hand Inspector drawer from any Run Workspace tab and select **Queue**.
2. Filter active items by priority (`All | Urgent | High | Normal | Low`).
3. Click **Enqueue idea**, enter a concise title, optional implementation notes, priority (`urgent`, `high`, `normal`, or `low`), and (in `goal` mode) target goal IDs, then submit.
4. Use the row controls on any queued item to step its priority up or down or dismiss obsolete ideas.

From the CLI (including lane pinning, custom tie-break scores `0..1000`, and branching from a specific `baseAttemptId`):

```sh
# Enqueue a high-priority idea pinned to lane-1
thermite ideas enqueue --run-id <runId> \
  --title "Unroll inner k-loop by 4 with scalar accumulators" \
  --body "Keep accumulator precision in float64 to satisfy max_err <= 1e-9." \
  --priority high --score 850 --lane-id lane-1 --json

# Reprioritize or unpin a queued idea
thermite ideas update --run-id <runId> --idea-id <ideaId> --priority urgent --json

# Dismiss or supersede an obsolete idea
thermite ideas dismiss --run-id <runId> --idea-id <ideaId> \
  --reason "Superseded by vector micro-kernel" --json
```

## 3. Resolve Needs, Audit Holds, and Promotion Approvals

When a safety breaker pauses a lane or run, an independent Auditor flags a promotion candidate, a worker escalates an external blocker, or a research worker proposes a new question, Control opens a durable **Need**.

- **In the Run Workspace or Home:** Each open Need renders as an inline **`NeedCard`** banner on the Run Workspace showing its kind, scope, evidence (including `category` and `0 Judge jobs wasted` for `worker_blocked`), an optional decision note field, and context-specific resolution buttons. On Morning Desk **Home** (`#/home`), the right-hand **Inbox** panel shows plain-English briefing headlines (or inline **Explaining…**) and jumps directly to `#/plugins/inbox?item=<id>`.
- **In Inbox (`#/plugins/inbox`):** Triage open Needs across all runs in one queue. When Thermy is enabled with a configured model provider and **Auto-explain Inbox items** is on, new Needs receive an autonomous plain-English ASD-STE100 briefing explaining what happened and what each button does, while keeping all resolution buttons immediately clickable and preserving the verbatim raw alert under **Original technical alert** (and Turn-1 read-only tool calls under **Investigation steps**). Click **Explain**, **Re-explain**, or **Retry briefing** to refresh a briefing on demand, reply inline to continue the linked investigation thread, or inspect the same structured briefing over REST/MCP/CLI via `thermy.inbox_get`.
- **From the CLI:**
  ```sh
  # List open Needs for one run (omit --run-id for workspace-wide open Needs)
  thermite needs list --run-id <runId> --status open --json

  # Resolve a Need (approve | decline | override | resume | dismiss)
  thermite needs resolve <needId> --run-id <runId> \
    --resolution approve --note "Verified diff and hidden-case metrics" --json
  ```

### Complete reference of all 11 Need kinds

Every `NeedKind` defined in `packages/core/src/machine/types.ts` has explicit pause semantics and resolution buttons:

| Need kind | When Control opens it | Pause scope | `NeedCard` UI actions (`needs.resolve` value) |
| --- | --- | --- | --- |
| **`infra_paused`** | Runner hits `infraCrashLimit` (default `3`) consecutive `crash_infra` failures; marks machine degraded. | Whole run + advisors | **Resume run** (`resume`), **Dismiss** (`dismiss`) |
| **`build_loop`** | Optional runtime `RunConfig` override (`identicalBuildLimit`, passed via `runs.update_config` — not a `thermite.yaml` field) reached on repeated identical build/check `invalid` hashes. *(Unset by default; autonomous mode triggers non-blocking Teacher rescue every 5 identical Judge failures.)* | Affected lane only | **Resume lane** (`resume`), **Override** (`override`) |
| **`planner_failed`** | Blocking advisor/planner coordination failure pausing the run. | Whole run | **Dismiss** (`dismiss`) — unpauses run if no other blocking Need remains |
| **`research_oscillation`** | Research hypothesis oscillates across decisions without raising Judge grade. With explicit `oscillationRounds`, stalls the affected hypothesis; under default config, backs off Teacher rescues (`3 → 6 → 12 → 24` rounds) and opens a **non-blocking advisory** Need after `3` unproductive Teacher cycles while keeping the hypothesis active. | Affected hypothesis *(stalled only with explicit `oscillationRounds`; non-blocking advisory by default)* | **Keep researching** (`resume`), **Accept grade & settle** (`dismiss`), **Wrap up & synthesize** (`runs.wrap_up`, in Run Workspace) |
| **`goal_stalled`** | Optional runtime `RunConfig` override (`goalStallLimit`, passed via `runs.update_config` — not a `thermite.yaml` field) reached on consecutive Goal attempts with no frontier progress. *(Unset by default; autonomous mode triggers Teacher rescue on rollback.)* | Affected lane only | **Resume lane** (`resume`), **Override** (`override`) |
| **`worker_blocked`** | Worker calls `escalate_blocker` or an explicit lane stagnation limit (`goalStallLimit` / `identicalBuildLimit`) trips; under default autonomous mode, prolonged stagnation across `3` Teacher cycles (`12` non-submitting turns or `9` identical preview failures) or a Teacher-confirmed `advisoryBlocker` opens a **non-blocking advisory** Need (`advisory: true`) while keeping the lane active. | Affected lane only when blocking *(non-blocking advisory by default)* | Blocking: **Resolve & resume lane** (`resume`), **Redirect lane to other goal** (`override`, Goal mode with `goalId`), **Dismiss** (`dismiss`); Advisory: **Acknowledge** (`dismiss`), **Redirect lane to other goal** (`override`, Goal mode with `goalId`) |
| **`audit_hold`** | Independent Auditor flags `gaming` or a `defect` with severity `medium`, `high`, `critical`, or omitted on a promotion-eligible (`improve` or `pass`) attempt; attempt moves to `held` (and in `goal` mode, sibling lanes park cleanly at `0` LLM calls while a passing attempt awaits review). Low-severity `defect` (`severity: "low"`) and `note` findings log as advisory without holding promotion. On campaigns with hidden evaluation sources (or an unparseable manifest), worker feedback redacts the summary to `"Auditor flagged <kind>; see owner review"` unless you supply a `--note` when resolving, and Teacher/Reviewer open-hold context redacts it to `"Auditor flagged <kind>; awaiting owner review"`. | Affected lane + held attempt *(plus parked sibling Goal lanes on passing holds)* | **Override hold & allow attempt** (`approve`), **Decline attempt & continue** (`decline`) |
| **`audit_timeout`** | Pending Auditor review exceeds `auditTimeoutMs` (`600s` default) **when `onAuditTimeout` is set to `"need_owner"`**; attempt moves to `held` (and in `goal` mode, sibling lanes park cleanly at `0` LLM calls while a passing attempt awaits review). | Affected lane + held attempt *(plus parked sibling Goal lanes on passing holds)* | **Allow attempt (skip audit)** (`approve`), **Decline attempt & continue** (`decline`) |
| **`approval`** | Explicit manual promotion or operator approval gate holding a candidate attempt before promotion. | Held attempt | **Approve attempt** (`approve`), **Decline attempt** (`decline`) |
| **`research_question_proposal`** | Research worker proposes a follow-up `question`, `hypothesis`, or `claim` (`allow_agent_proposed_questions`). | Non-blocking | **Add to research** (`approve`), **Dismiss** (`dismiss`) |
| **`custom`** | Operator/Thermy escalation or recoverable provider/runtime error (such as `model_not_found` or `provider_auth`). | Run (if blocking) or informational | **Dismiss** (`dismiss`) |

### Auditor severity parity and sibling Goal lane parking

- **Blocking vs. advisory severity (aligned with Reviewer):** Auditor uses the canonical severity scale `low | medium | high | critical`. Findings with `kind: "gaming"` or `kind: "defect"` at `medium`, `high`, `critical`, or omitted severity fail closed into `audit_hold`. `kind: "note"` and `kind: "defect"` with `severity: "low"` (for example hypothetical edge-case hardening nits or style preferences) record as advisory without holding promotion or stalling frontier advancement.
- **Sibling Goal lane parking on held passes:** In `goal` mode, when a current-epoch passing attempt (`verdict.outcome === "pass"`) is in `status: "held"` awaiting `audit_hold` or `audit_timeout` review, Control automatically parks sibling worker lanes at `0` LLM calls so they do not duplicate completed work against the unpromoted epoch base:
  - Resolving the hold with **`decline`** wakes sibling lanes immediately (within `200ms`) with the decline feedback.
  - Resolving the hold with **`approve`** keeps sibling lanes parked while manual promotion is still pending, until `promotions.approve` promotes or completes the run.
- **Paused-lanes readout (`allLanesPaused`):** When a `running` Goal or Hill-Climb run has zero active worker lanes (all lanes paused or parked on audit review), `runs.get` and `runs.list` set `allLanesPaused: true`, expose per-lane `pauseReason` and `sessionGen`, and append `"all lanes paused (audit review)"` (or `manual` / `breaker`) to `progressSummary`.

### Watch the 600-second `onAuditTimeout` default

> **Important:** By default (`DEFAULT_BREAKER_CONFIG` in `packages/core/src/machine/types.ts`), `auditTimeoutMs` is `600000` (**600 seconds / 10 minutes**) and **`onAuditTimeout` is `"proceed"`**. If the Auditor model fails to respond within 10 minutes, Control logs an `audit.timed_out` event and **allows promotion to proceed without opening an `audit_timeout` hold**.

For high-assurance campaigns where an unanswered Auditor must **fail closed** and wait for human approval, set `onAuditTimeout: "need_owner"` when starting or updating the run:

```sh
# Require owner approval if an Auditor review times out (fail closed)
thermite runs update-config <runId> \
  --patch '{"onAuditTimeout":"need_owner","auditTimeoutMs":600000}' --json
```

*(You can also pass the same keys inside `configOverrides` on `runs.start`.)*

## 4. Approve promotions, rejudge, or invalidate verdicts

Thermite never deletes or overwrites historical verdicts — every correction appends a new auditable record:

- **Clear a hold and approve promotion (two-step `PolicyGrant` boundary):** Holding Needs (`audit_hold`, `audit_timeout`, `approval`) keep the attempt in `status: "held"` until resolved:
  1. **Clear the hold (`held` → `judged`, requires `needs:resolve`):** Click **Override hold & allow attempt** (`audit_hold`), **Allow attempt (skip audit)** (`audit_timeout`), or **Approve attempt** (`approval`) on the `NeedCard` or Inbox item, or run:
     ```sh
     thermite needs resolve <needId> --run-id <runId> \
       --resolution approve --note "Verified diff and hidden-case metrics" --json
     ```
     *(Both `approve` and `override` clear the hold to `judged`; `decline` and `dismiss` uphold the hold and move the attempt to `declined`.)*
  2. **Promote the judged attempt (`judged` → `promoted`, requires `promotions:approve`):** Once the hold is cleared (or for any unheld `judged` candidate), run:
     ```sh
     thermite promotions approve --run-id <runId> --attempt-id <attemptId> \
       --note "Confirmed diff and independent validation" --json
     ```
     *(Requires `promotions:approve` — granted to `owner` and `autonomous_delegate`, not default `operator`.)*
- **Rejudge an attempt (`attempts.rejudge`):** When you suspect thermal throttling, host noise, or a transient glitch, dispatch a fresh independent Judge measurement without mutating the original verdict record (`rejudgeOf` links the new verdict to the original):
  - **Web UI:** Select the attempt on **Attempts**, enter an optional reason in the Inspector, and click **Rejudge**.
  - **CLI:**
    ```sh
    thermite attempts rejudge --run-id <runId> --attempt-id <attemptId> \
      --reason "Re-measure after thermal throttling cleared" --json
    ```
- **Invalidate bad evidence (`attempts.invalidate`):** If a faulty benchmark, corrupted cache, or misconfigured environment produced a bogus score or champion, mark the attempt `invalidated` so Control propagates invalidation downstream and excludes it from champion comparisons (and permits safe `--force-with-lease` updates on Thermite-owned `git-sync` branches):
  ```sh
  thermite attempts invalidate --run-id <runId> --attempt-id <attemptId> \
    --reason "Stale benchmark fixture on runner during measurement" --json
  ```

## Verify it worked

- `thermite needs list --run-id <runId> --status open --json` returns an empty list once holds and blockers are resolved.
- Cleared and approved candidates move from `held` → `judged` → `promoted` on **Attempts** and update the active champion on **Summary** and **Results**.
- Rejudged or invalidated attempts retain their full prior verdict history alongside the new `rejudgeOf` or `invalidated` record.

## Next steps

- [Steer and edit a run](steer-and-edit-a-run.md) — send live steers, save persistent directives, or widen `editable_paths` in place.
- [Explore logs and dashboards](explore-logs-and-dashboards.md) — pivot from an attempt into full unified logs and LLM exchanges.
- [Judging and statistics](../explanation/judging-and-statistics.md) — understand statistical verdicts, guards, held-out suites, and Judge epochs.
- [API, MCP, and CLI reference](../reference/api-mcp-cli.md#attempts) — complete `attempts.*`, `ideas.*`, `needs.*`, and `promotions.*` schemas.
