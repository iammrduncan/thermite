# Multi-Step Hillclimb (Phased Campaign Chaining)

**Track:** `Phase / Architecture` *(Idea Stub — not yet planned; Gates 1–4 TBD)*  
**Status:** `Draft (Idea Only — Pre-Gate 1)`  
**Intake (Gate 1):** Issue `#TBD` · Requirements `REQ-TBD` ([`requirements.md`](../requirements.md)) · Wave / Goal `v1.x / TBD`  
**UX Mockup (Gate 4):** `TBD` *(docs/plan/v1/mockups/multi-step-hillclimb.html when planned)* · **LOC bound:** `TBD`

> **Idea-only stub:** This document captures the initial concept only. Full Gates 1–4 planning (prior art, Core vs. Plugin placement, `core/api` contract, UX/IA + interactive Magnesium mockup, and Gate 5 `/grill-me` sign-off) will be written before any implementation starts.

## Concept

Allow defining **2 or more ordered phases / stages** inside a single hillclimb campaign run, where reaching a **metric target / achievement** or triggering a **manual promotion** automatically advances the run from phase `N` to phase `N+1` — carrying forward the promoted champion commit/state without having to spin up and manage separate campaigns by hand.

**Example use case:** Optimizing a model or inference engine where:
1. **Phase 1 — Decode optimization:** Hillclimb on decode throughput / latency until a target metric is achieved (or the operator manually promotes).
2. **Phase 2 — Prefill optimization:** Automatically (or manually) advance on top of Phase 1's winning champion to optimize prefill throughput/latency (while optionally keeping Phase 1's decode floor as a regression guard/check), all inside one continuous campaign run.

**What prompted this:**
> "stub out an idea only phase called `multi-step-hillclimb` and simply note in it that we will plan it out but the idea is setting 2 or more campaigns where either a metric achievement or manual promption moves the campaign to the next phase. Useful when optimizing a model you can setup a decode phase 1 and then prefill phase 2. Not have to run two whole campaigns."

---

## Things to Plan Out (Gates 1–4 — TBD)

- **Core vs. Plugin placement:** Whether multi-phase sequencing belongs in Core's Sans-I/O run state machine + campaign YAML schema or as a `CampaignPlugin` mode (or both).
- **Phase definition & transition rules:**
  - Metric achievement trigger (e.g., threshold reached, consecutive passing checks, or convergence criteria) vs. explicit manual advance action (`runs.advance_phase` / `PolicyGrant` capability).
  - Carrying forward Phase `N`'s champion commit, knowledge/journal context, and optional regression constraints (e.g., Phase 1 decode metric becomes a non-regression guard during Phase 2 prefill).
  - Relationship with existing `judgeEpoch`, `campaignRevision`, and per-phase judge/eval commands & editable paths.
- **UX & IA (Gate 4):** Phase timeline/stepper in Run Workspace, manual promote/advance control, campaign creation/editing UX for multi-phase specs, and interactive Magnesium HTML mockup (`1440px` & `390px`, Light & Dark).
- **Verification & Safety:** Sans-I/O reducer transition proofs, judge immutability across phases, and agent wall enforcement (`run_worker` / `run_advisor` never trigger phase transitions).

---

## Owner Sign-Off (Gate 5 — Hard Stop)

- **Owner Sign-Off:** `[ ] Approved to build` — *Stub only; requires full Gates 1–4 plan and Gate 5 review before implementation.*
