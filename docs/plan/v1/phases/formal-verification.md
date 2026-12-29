# Formal Verification Guide, Tier-2 Judge Patterns & Optional Solver Tooling

**Track:** `Feature / Plugin` *(Docs & starter templates first; optional `plugins/formal-verify` gated on live campaign demand)*  
**Status:** `Stub (Post-v1 Follow-Up — ~90% Usable on v1 Today with Zero Core Changes)`  
**Intake (Gate 1):** Owner research & strategy direction (`2026-12-22`) · Future `REQ-NNN` · Wave / Goal `v1.2+ / Fast Formal Verification & Tier-2 Judges`  
**UX Mockup (Gate 4):** `N/A — stub (no Core UI changes in Phase 0; assess optional Run Inspector counterexample drawer only if Phase 2 plugin opens)` · **LOC bound:** `TBD`

- **Fast push-button formal verification (`<15 s`) as a Tier-2 Judge gate:** Plug sub-15s equivalence and bounded safety checkers right between unit/property tests (Tier 1) and expensive benchmarks / hidden clean-room gates (Tier 3) to block reward-hacking, silent undefined behavior, data races, and edge-case drift *before* wasting compute.
- **Baseline-as-spec for `hill_climb`:** Treat the frozen pre-optimization baseline implementation as the specification (`Alive2` on LLVM IR, `Bitwuzla`/`Z3` + `SymPy` on quantization/bit-ops, bounded `Kani`/`CBMC`, `Faial` `<1 s` CUDA data-race freedom) — eliminating manual proof-spec bottlenecks while returning concrete counterexamples Workers repair in 1–2 turns.
- **Docs & dogfooding before plugins:** Thermite `v1` already supports tiered FV inside `thermite.yaml` (`build`, `check`, `goals[]`, `cases.*.hidden`, `judge.hidden.repo`, `runtime.build_cache`) with zero core changes. Earn any optional `plugins/formal-verify` (proof cache, counterexample parser, dual-solver crosscheck) only after real campaign evidence across Thermite's own Sans-I/O `packages/core/src/machine/`, compiled/CUDA repos, and OSS verifier `hill_climb` runs.

**What prompted this:**
> *"See `vercel-labs/zerolang` and the other formal verification stuff starting up. My hypothesis is this would be helpful to validate `goal` and `hill_climb` campaigns — and the faster this stuff can run the better. Should we document a formal verification system for Thermite, dogfood it on our own code, and contribute back via hill-climbs to help optimize them?"*

---

## 0. Core or plugin (Gate 3 — Preliminary)

**Placement:** **Layered rollout — Docs/Templates first, tiny Core diagnostics polish, optional `Plugin (plugins/formal-verify)` only if Phase 1 proves demand** ([`decisions.md`](../decisions.md) §1):

1. **Phase 0 — Documentation, Starter Templates & Diagnostics (`Core` docs + ~20 LOC diagnostics):**
   - Publish `docs/guides/formal-verification.md` (covering the 4-tier Judge funnel, slow vs. fast check throughput math, baseline-as-spec equivalence, and the 3 verified `v1` campaign rules below) + 3–4 strict-validated starter templates.
   - Add FV failure-classification keywords (`COUNTEREXAMPLE`, `Transformation doesn't verify`, `VERIFICATION:- FAILED`, `DATA RACE`, `UNSAT`) to `packages/control/src/engine/diagnostics.ts` so failed Tier-2 checks surface crisp diagnostics instead of generic `check failed`.
2. **Phase 1 — Internal Dogfooding & Upstream OSS Validation (`0` Core runtime changes):**
   - Dogfood **`Quint`** (`quint-co/quint`, Rust evaluator) + **`fast-check`** on Thermite's own pure Sans-I/O `packages/core/src/machine/` (Teacher lease exclusivity, `researchRequests` handoff, `goal-frontier` / `judgeEpoch` monotonicity, `ideas` claim exclusivity, `resources` pool bounds) and **`Bitwuzla`/`Z3`** on security walls (`agent-extensions.ts`, `policy.ts`, `ssrf.ts` CIDR/IPv6 bitmasks).
   - Validate Tier-2 FV on real compiled / CUDA quantization campaigns (`Bitwuzla`/`SymPy`, `Alive2`, `Faial`, `CBMC`) and run 1–2 soundness-locked OSS `hill_climb` campaigns optimizing upstream verifiers we actively depend on (`quint-co/quint` Rust evaluator, `AliveToolkit/alive2`, `bitwuzla/bitwuzla`, `gitlab.com/umb-svl/faial`, or surgical TS hot paths in `vercel-labs/zerolang`).
3. **Phase 2 — Optional `plugins/formal-verify` (Default-OFF, Gated on Phase 1 Demand):**
   - Only build if Phase 1 campaigns hit recurring friction: content-addressed cross-attempt solver proof cache (automatically stripped on clean-room promotion), structured counterexample formatter (`Alive2`, `Kani`/`CBMC`, `Quint` ITF JSON, `Bitwuzla`), optional dual-solver crosscheck (`Z3` + `Bitwuzla`), and non-vacuity guard helpers.
- **Smallest `PluginApi` hook needed:** `None` in Phase 0–1 (Phase 2 would reuse `t.registerHook` from [`plugin-lifecycle-hooks.md`](_completed/plugin-lifecycle-hooks.md) if ever opened).
- **Idle cost when unused:** `0` processes, `0` timers, `0` DB tables, `0` bundled solver binaries.

---

## 1. Recommended Tier-1 Push-Button Stack (`<15 s` Tier-2 Gate)

*Distilled from the 2026 fast-FV landscape audit (heavy interactive theorem provers like `Lean 4` or full-codebase `Verus` remain `30 s–min+` and are reserved for dedicated proof `goal` campaigns or offline gates, never tight `hill_climb` inner loops):*

| Campaign Domain | Tier-1 Push-Button Stack | Typical Latency | Primary Mode Fit | Why It Earns Tier-1 Placement |
| --- | --- | --- | --- | --- |
| **C / C++ / Rust / Zig LLVM IR** | **`Alive2`** (`alive-tv`) + **`CBMC`** / **`ESBMC`** | `50 ms – 2 s` (scalar) | `hill_climb` #1 | Zero-spec baseline-vs-candidate IR refinement; catches UB, `poison`/`undef`, and overflow with concrete inputs |
| **Quantization / Math / Bit-Ops (Any)** | **`Bitwuzla`** / **`Z3`** + **`SymPy`** harnesses | `50 ms – 3 s` | `hill_climb` & `goal` | 30–80 LOC Python scripts prove bit-exact unpacking & FP16/FP32 error bounds (`NaN`, subnormals, odd tiles) |
| **Rust Systems & `unsafe`** | **`Kani`** + **`Bolero`** + **`Miri`** *(watch: `Flux`)* | `0.2 – 15 s` | `goal` & `hill_climb` | One `Bolero` harness drives PBT, fuzzing, Miri UB checks, and bounded `Kani` (`CaDiCaL`/`Kissat`) proofs |
| **TypeScript / Protocols / State Machines** | **`Quint`** (`quint-co/quint`, Rust default) + **`fast-check`** *(hidden: `Apalache`)* | `50 ms – 3 s` | `goal` #1 | TS-like syntax with fast Rust simulation + ITF JSON counterexamples; natural fit for Thermite `machine/` |
| **CUDA Kernels** | **`Faial`** (`gitlab.com/umb-svl/faial`) | `< 1 s` | `goal` & `hill_climb` | Static CUDA shared-memory data-race freedom without needing a GPU; runs inside Tier 2 before GPU benches |
| **Raw Hex Microkernels (Niche)** | **`ZeroLang`** (`vercel-labs/zerolang` `v0.14+`) | `0.24 – 2.3 ms` static | Niche SIMD / CT-crypto | Raw x86-64/AArch64/Wasm32 hex verifier; borrow its Judge patterns (`vc_non_vacuity`, dual-solver crosscheck, proof cache, hash-pinned exceptions) |

### Verified Thermite `v1` Rules for Running Fast FV Today

1. **Inner solver timeout strictly `<` step `timeout_ms`:** Wrap every solver call (`timeout 12s ...` inside a `30s` step) so a stuck SMT query returns a normal failing check (`exit 1`) rather than triggering `attempt.aborted` as an infrastructure timeout.
2. **Run Tier 2 once per attempt in `hill_climb`:** Keep bounded FV out of repeated AB/BA benchmark measurement blocks, and keep solver stdout away from `parseLastLineMetrics` (always emit structured final-line metrics cleanly).
3. **Keep counterexamples inside the final `4 KiB` tail:** Print the concise failing witness (`x = ...`, offending line, or trace tail) at the end of stdout/stderr so Workers and Teachers receive the exact witness without truncation.

---

## 2. Key Design Questions to Resolve When Opening This Phase

1. **Pre-baked FV base images vs. user-supplied `runtime.dockerfile_inline`:** Should Thermite document lightweight reproducible `dockerfile_inline` snippets (pinning `alive-tv`, `bitwuzla`, `kani`, `quint`, `faial`) or maintain optional public community images?
2. **Timeout verdict semantics:** Should an SMT solver hitting its inner timeout (`exit 124`) always reject the candidate (`fail-closed`, safest for `hill_climb`), or support an explicit `"inconclusive -> escalate to Tier 3 / Teacher"` policy on `goal` runs?
3. **Counterexample size & formatting contract:** Should we standardize a small shared wrapper helper (`run_fv_bounded.sh` or built-in convention) that normalizes solver output into a compact `<= 4 KiB` witness tail?
4. **Proof caching & clean-room invariants:** If Phase 2 adds a cross-attempt solver cache, how is it isolated per `(baselineSha, candidateAstHash, solverVersion)` and guaranteed stripped during clean-room promotion?
5. **Non-vacuity & soundness checks for FV-tool hill-climbs:** When running Thermite `hill_climb` on a verifier itself, should templates require an explicit expected-fail corpus (verifying known-buggy inputs still fail) and independent proof checking (`lrat-check` / `drat-trim` / differential parity)?

---

## 3. Next Steps (Deferred Until Post-v1)

- [ ] Execute Phase 1A dogfooding: model `packages/core/src/machine/` in `Quint` + `fast-check`, and check security walls (`agent-extensions.ts`, `ssrf.ts`) with `Bitwuzla`/`Z3`.
- [ ] Execute Phase 1B validation: run a real Tier-2 FV gate (`Bitwuzla` + `Faial` / `Alive2`) on a live `goal` or `hill_climb` campaign, plus 1 surgical soundness-locked OSS verifier hill-climb (`quint-co/quint` or `AliveToolkit/alive2`).
- [ ] Run Gate 2–5 review (`docs/guides/formal-verification.md`, starter templates, diagnostics keywords, and go/no-go decision on optional `plugins/formal-verify`) before writing production code.
