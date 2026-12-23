---
name: inspect-run
description: Produce a fast, grounded health and status briefing on an active, paused, or completed run, including from the overlay.
---

# Inspect Run Playbook

## 1. Turn-1 parallel read batch
Read `runId`, `campaignId`, `tab`, `selectedAttemptId`, and `inspectorTab` from `[Context: ...]`, then call read-only tools in parallel:
- `thermite_runs_get` (`runId`) — status, mode, `judgeEpoch`, frontier/champion, lanes, budgets, breakers.
- `thermite_runs_get_campaign` (`runId`, `includeHistory: false`) — active YAML, `editable_paths`, score/goals, guards.
- `thermite_attempts_list` (`runId`, `order: "desc"`, `limit: 25`) — recent outcomes, verdicts, and epochs.
- `thermite_needs_list` (`runId`, `status: "open"`) — approvals, audit holds, or breaker alerts.
- `thermite_ideas_list` (`runId`) — queued vs exhausted backlog.
- Call `thermite_screen_read` only if you need visible screen detail beyond `[Context: ...]`.

## 2. Targeted diagnostics on anomalies
- `thermite_logs_query` (`level:error,warn`) when attempts crash, time out, or stall.
- `thermite_llm_requests_list` to catch provider `400`/`401`/`404`/`429` errors, `model_not_found`, or token/cost spikes.

## 3. Failure modes to catch
1. **Lifecycle vs. verdict:** separate `crash_infra`, timeouts, and lost leases from research losses.
2. **Cross-epoch scores:** check `judgeEpoch` before comparing metrics—older epochs are not directly comparable after a Tier 3 judge edit.
3. **Open holds first:** lead with open `needs` (`approval`, `audit_hold`, `worker_blocked`, `build_loop`, `goal_stalled`, `infra_paused`).
4. **Silent stagnation:** flag consecutive identical failures, non-improving streaks, or empty `ideas` even while status says `running`.
5. **LLM / provider errors:** surface auth/rate-limit/model faults and sudden spend spikes.

## 4. Concise output structure
Keep observed facts separate from hypotheses:
- **Status & Epoch** · **Frontier & Progress** · **Open Needs** · **Infra / LLM Health** · **1–3 Concrete Next Steps** (e.g., `$goal-diagnosis` or `$experiment-review`).
