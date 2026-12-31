---
name: goal-diagnosis
description: Diagnose and recover stalled, build-looping, or non-converging goal runs using the right Tier 2 vs Tier 3 edit or steering action.
---

# Goal Diagnosis Playbook

## 1. Gather evidence in parallel
- `thermite_runs_get` and `thermite_runs_get_campaign` (`includeHistory: false`) — goals, `dependsOn`, `editable_paths`, `limits.timeoutMs`, `runtime`, `judgeEpoch`.
- `thermite_attempts_list` (`order: "desc"`, `limit: 25`), `thermite_needs_list`, `thermite_ideas_list`, `thermite_logs_query`.
- Inspect the latest 1–3 failing attempts with `thermite_attempts_logs` (add `includeAgentTrace: true` only when needed) and `thermite_attempts_diff`.
- Call `thermite_machines_get` when runner env, GPU, or artifact mounts look suspect.

## 2. Classify root cause & recovery tier
1. **`Disallowed editable path(s)`:** worker needs a sibling file/header outside `editable_paths`. Fix is a **Tier 2** edit via `thermite_runs_update_campaign` (pass `resume: true, resolveBlockingNeeds: true`—preserves `judgeEpoch` and leaves `audit_hold`/`approval` untouched).
2. **Missing `dependsOn` DAG:** downstream goals run before compile/smoke prerequisites pass → **Tier 3** edit adding `dependsOn`.
3. **Cold rebuilds breaching `timeoutMs`:** raising `limits.timeoutMs` is **Tier 2**; adding `runtime.build_cache` or changing `build`/`runtime.*` is **Tier 3**.
4. **`worker_blocked` missing env/toolchain/artifact:** check `runtime.mounts`, `runtime.env`, `runtime.dockerfile` (`dockerfile_inline`), and `thermite_machines_get` artifacts (**Tier 3** if runtime changes).
5. **`review: true` gates:** confirm whether the run is waiting on a Reviewer/human `need` rather than failing.
6. **Regressed frontier or loop:** revert via `thermite_runs_set_frontier` or steer via `thermite_runs_directives_mutate` / `thermite_runs_trigger_teacher`.
7. **Wedged, compacted, or paused lane (`allLanesPaused`):** check lane `pauseReason`/`sessionGen`; recover with `thermite_runs_reset_lane` (`fresh_session`/`discard_wip`/`pause`/`resume`) instead of swapping models (open blocking Needs still require `thermite_needs_resolve`).

## 3. Tier discipline & ask-gated mutations
- Never trigger a **Tier 3** comparability break (`confirmComparabilityBreak: true`, bumps `judgeEpoch` + re-baselines) when a **Tier 2** edit or directive works.
- Preview edits first with `thermite_runs_update_campaign` (`dryRun: true`) before calling ask-gated `thermite_runs_update_campaign`, `thermite_runs_set_frontier`, `thermite_runs_directives_mutate`, `thermite_runs_trigger_teacher`, `thermite_runs_reset_lane`, or `thermite_needs_resolve`.
