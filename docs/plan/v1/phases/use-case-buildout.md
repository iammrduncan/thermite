# Non-AI Use-Case Buildout & External Domain Showcase Portfolio

**Track:** `Phase / Architecture` *(Isolated Post-v1.0-Alpha Showcase Track — External Repos & Plugins Only)*  
**Status:** `Draft (Parked / Isolated — Core Enablers Built; Focus on v1.0.0-alpha Release First)`  
**Intake (Gate 1):** Builds on completed Core enablers in [`scoring-artifacts-hidden-inputs.md`](_completed/scoring-artifacts-hidden-inputs.md) (`REQ-116`–`REQ-120`), Git-URL plugin installation (`plugins.install`), and existing non-AI vertical specs under `docs/_site/src/content/docs/use-cases/` · Wave / Goal `Post-v1.0-alpha / External Domain Showcases`  
**UX Mockup (Gate 4):** `N/A — external plugin repositories only` *(zero core UI changes; each domain showcase mounts into Thermite's existing locked plugin slots `run.summary.main`, `run.header.action`, and `nav.item` gated strictly by `extensions.<slug>.enabled: true`)* · **LOC bound:** `0` core LOC *(all domain code lives outside `packages/*`)*

- **Clean isolation from `v1.0.0-alpha` cutover:** Isolates the completed RF phased-array anti-jamming buildout and future non-AI vertical showcases into this tracked planning phase so `v1` alpha release work stays focused on installer/release reliability, runner networking, and clean-VM verification.
- **Zero core bloat, reusable 3-repo showcase blueprint:** Keeps the five generic core enablers (`score.scale: diff`, `score.deterministic: true`, `hill_climb` hidden judge repo, bounded attempt artifacts, per-run slot matching, and `HiddenInputGenerator`) in Thermite Core while isolating all domain physics, datasets, sealed judges, and Magnesium visualizations in external repositories installable via Git URL.
- **Researched non-AI portfolio beyond AI/ML kernel climbing:** Evaluates six high-leverage non-AI verticals grounded in verified open-source simulators and real public datasets (RF phased arrays, power grids/microgrids, HVAC/greenhouse control, vehicle routing/scheduling, MD/CFD/PDE solvers, and extremal math/systems) so Thermite proves clear real-world value outside LLM training and GPU kernels.

**What prompted this:** *"We need to isolate this work to a `use-case-buildout` phase. All the RF anti-jam work. Keep the core changes we did to enable it. But I want to focus on getting a v1 alpha release out asap. Record the use case buildout and do research on some of the ideation we had done for potential non-AI use cases."*

---

## 0. Core or plugin (Gate 3)

**Placement:** **External Repositories & External Plugins (`0` Core LOC)** — aligns strictly with [`README.md`](../README.md) §1 and [`decisions.md`](../decisions.md) §1.

- **Core seams already shipped (reused as-is, zero new Core hooks required):**
  1. `score.scale: "ratio" | "diff"` + `score.deterministic: true` (`REQ-116`) — supports signed/zero-crossing objectives (dB SINR, net profit, signed tracking error) and single-pass deterministic simulator judges without redundant A/B noise repeats.
  2. `judge.hidden.repo` on `hill_climb` (`REQ-117`) — mounts a separate sealed judge repository read-only at `/judge-hidden` exclusively on Judge jobs (`403 FORBIDDEN` on `worker_preview`).
  3. Bounded judge attempt-artifact capture (`THERMITE_ATTEMPT_ARTIFACTS` + `attempts.artifacts` / `attempts.artifact_get`, `REQ-118`) — lets domain judges upload compact JSON visualizations (`<= 2 MiB`/file, `<= 4 MiB`/attempt) and optional compiled WASM solvers for interactive browser replay without exposing hidden-case payloads to workers or bloating NATS.
  4. Per-run UI slot matching (`RunDetail.extensions` + `PluginSlotSpec.matches` + `renderDefault`, `REQ-119`) — lets a domain plugin replace or augment `run.summary.main` and add a `run.header.action` Workbench launcher **only** on runs opting in via `extensions.<plugin>.enabled: true`.
  5. Dynamic per-attempt hidden-input generators (`PluginApi.registerHiddenInputGenerator` + `RunnerJobDispatch.hiddenFiles <= 256 KiB` mounted `:ro` at `/judge-hidden/dynamic`, `REQ-120`) — enables autonomous adversarial Red-Team scenario synthesis + persistent regression banks that fail breaking candidates to `regress` with category-only worker feedback (no `audit_hold`).
  6. Direct Git-URL plugin installation (`plugins.install`) + per-provider sampling/effort controls + server-measured generation speed (`tok/s`) telemetry.
- **Smallest `PluginApi` hook needed:** `None` (all required seams are already merged on `v1`).
- **Idle cost when uninstalled/disabled:** `0` processes, `0` timers, `0` DB tables, `0` UI bundle bytes, `0` Core migrations.

---

## 1. Research & prior art (Gate 2)

### 1.1 Reference Buildout #1 (Completed Externally): Wideband Quantized 64-Element Phased-Array RF Anti-Jamming (`rf-antijam`)

Our first end-to-end non-AI showcase proved the full 3-repo + external-plugin pattern on a physically un-fakeable, enterprise-relevant problem where closed-form classical math breaks down:

- **Problem & anti-toy rigor:** Evolve a zero-dependency, sub-millisecond Go `1.24` phased-array beamformer (`strategy/beamform.go` — the single editable file) for an `8×8` (`64`-element) half-wavelength Ka-band (`27.5–28.35 GHz`, `100–400 MHz` wideband) array using **2-bit or 3-bit constant-modulus discrete phase shifters** under `-14 dB` cardinal / `-22 dB` diagonal PCB mutual coupling, wideband beam squint across `11` subcarriers, moving jammers (`20–50 dB` JSR), multipath reflections, and up to `10%` failed T/R modules.
  - Naive rounding of 1969 continuous MVDR/LCMV weights onto 2-bit/3-bit discrete phase shifters collapses jammer nulls and blows out the 16-QAM constellation.
  - Academic metaheuristics (PSO/GA/SQP) take seconds to minutes; real SATCOM/radar/mmWave hardware demands `< 1 ms` per frame with zero LLM calls in flight (**two-timescale architecture:** offline evolution in Thermite → standalone static binary + browser Go-WASM in production at `$0` AI cost).
- **Exact 3-repository separation (keeps workers blind to hidden tests and keeps Thermite Core domain-agnostic):**
  1. **Campaign repository (`rf-antijam-thermite`):** Frozen `internal/rf` physics engine + `cmd/beamformer` (with `5` warmup + `50` internal monotonic reps for jitter-free `p99_solve_us`) + `cmd/beamformer-wasm` (`GOOS=js GOARCH=wasm`), editable `strategy/beamform.go`, fast `judge/public_eval.mjs` for worker previews, `scripts/prepare_datasets.py`, tracked tiny `data/smoke_synthetic_3bit.json` CI fallback, multi-stage `Dockerfile`, and `thermite.yaml`.
  2. **Sealed judge repository (`rf-antijam-judge-sealed`, mounted `:ro` at `/judge-hidden` on Judge jobs only):** Standalone zero-import `judge/rf_judge.mjs` scoring public + static hidden stress suites + `/judge-hidden/dynamic/adversarial_cases.json` under Champion-relative dominance (`cand_sinr > qmvdr_sinr` and `cand_sinr >= champ_sinr - 0.5 dB` plus all binary guards), emitting compact `rf_viz.json` (~36 KB), operator-only `rf_adv_viz.json`, and conditional Go `1.24` `champion.wasm.gz` (`~889 KiB`, well below the `2 MiB` file cap).
  3. **External Control + UI plugin (`thermite-plugin-rf-antijam`, installable via Git URL):**
     - Backend (`src/`): `plugin_rf_antijam.adversarial_bank` PostgreSQL schema (`migrations/001_init.sql`), Red-Team `HiddenInputGenerator` synthesizing 3–5 targeted counterexamples per improving candidate + replaying top-5 hardest prior breaking cases, deterministic electromagnetic **Physics Feasibility Validator** (`||u_j - u_s||_2 >= 0.14`, `<= 10` dead modules, JSR `20–50 dB`, Ideal Continuous MVDR `>= 10 dB` so impossible traps are rejected before judging), and `maxTokens: 4096` headroom for reasoning models.
     - Frontend (`ui/`, bundled to zero-bare-import `ui/client.mjs`, Magnesium Light & Dark parity): `run.summary.main` 4-panel inline hero view (2D `(u, v)` array-factor heatmap with Red-Team crosshairs, 16-QAM constellation + EVM, clickable `8×8` phase/dead-element grid, SINR climb vs. Ideal MVDR ceiling + guards strip), `run.header.action` **RF Workbench** launcher, and a 3-tab full-viewport workbench (`RF Workbench & Replay` with wideband beam-squint waterfall + 100-frame scrubber; `Red-Team Co-Evolution Log`; `Mission Views` running the actual evolved Go `champion.wasm.gz` live in the browser for an orthographic LEO Satellite Globe and interactive Vehicle Jammer Corridor).
- **Real public dataset hygiene (zero raw dataset files in git):**
  - Pure Python 3 stdlib MATLAB v5 parser (`scripts/prepare_datasets.py`) downloads and projects two real public RF datasets during the multi-stage `Dockerfile` build into `/opt/rf-data/public_suite.json` (deleting raw archives in the same layer; keeping hidden suites strictly outside the worker container image):
    - **DeepMIMO v4 New York City 28 GHz (`city_0_newyork_28.zip`, ~32 MB, Remcom Wireless InSite 3.3 via `deepmimo.net`)** — BS `t001` for public urban canyon, disjoint BS `t002`/`t003` for `--hidden`.
    - **Aalto University Urban Microcell Wideband MIMO Channel Sounding (`s08_30w5i_190404_par.mat`, ~8.4 MB, C. Icheln & K. Haneda, DOI `10.5281/zenodo.2579734`, CC-BY-NC-ND-4.0)** — measured over-the-air double-directional multipath across 4,574 street-route locations (`loc=1200` for public; held-out 5-frame route `loc=2200..2280` for `--hidden`).
- **Measured Day-0 baselines & toolchain timings (verified against Go `1.24.13` + `rf_judge.mjs`):**

| Scenario | Real Source | Ideal Continuous MVDR (Ceiling) | Day-0 Q-MVDR | 1-Opt Ref | p99 Latency |
| --- | --- | ---: | ---: | ---: | ---: |
| `urban_3bit_wb` | DeepMIMO v4 NYC 28 GHz (`t001`) | `+17.76 dB` | `-13.63 dB` | `-3.00 dB` | `81.7 µs` |
| `indoor_coupled` | Aalto MIMO Sounding (`zenodo.2579734`) | `+20.60 dB` | `-14.75 dB` | `+6.93 dB` | `78.8 µs` |
| `leo_pass_track` | 100-Frame Ka-Band LEO Pass | `+22.75 dB` | `-0.70 dB` | `+11.89 dB` | `78.1 µs` |

- **Additional verified measurements:**
  - 1-file Go `1.24` rebuild latency (`strategy/beamform.go` only, frozen `internal/rf`): `~57.5 ms` median (compared against 10 toolchains benchmarked on a 200-stop local-search loop: C `gcc -O2` `92.1 ms`, Go `154.8 ms`, Zig `225.4 ms`, Rust 0-dep `261.1 ms`, CPython `1,140 ms` run).
  - Day-0 guards pass cleanly on real DeepMIMO + Aalto suites: `valid_codes = 1`, `main_gain_loss_db = 1.182 dB <= 2.0 dB`, `p99_solve_us = 81.74 µs <= 1000 µs`, `hidden_guards_ok = 1`, `red_team_ok = 1`, compact `rf_viz.json` (`36.3 KB`), gzipped Go `1.24` WASM (`~889 KiB <= 2 MiB`).
  - **What was not run yet:** A full multi-hour live autonomous hill-climb campaign on the real DeepMIMO + Aalto suites (parked until after `v1.0.0-alpha` ships).

---

### 1.2 Research on Non-AI Use-Case Ideation (Existing Docs + Open-Source Benchmarks)

Thermite already holds **30+ documented non-AI use-case writeups** across 8 non-AI verticals in `docs/_site/src/content/docs/use-cases/` (`agriculture/`, `energy/`, `finance/`, `healthcare/`, `operations/`, `robotics/`, `science/`, `software/`), while `examples/registry.json` currently ships only 7 software/ML templates (`matmul-cpu`, `rust-json-parser`, `llvm-pass-goal`, `cuda-fp8-gemm`, `triton-flash-attn`, `kv-cache-survey`, `rag-eval-synthesis`).

Cross-referencing those 8 non-AI verticals against **verified open-source simulators, real public datasets, Core v1 enablers (`REQ-116`–`REQ-120`), and visualizability** yields a clear prioritized buildout portfolio:

| Rank | Non-AI Vertical & Showcase Concept | Verified Open-Source Simulator / Benchmark & License | Campaign Mode & Objective (`REQ-116` fit) | Anti-Overfit Hidden Suite & Red-Team (`REQ-117` / `REQ-120`) | Domain Plugin Visuals (`REQ-118` / `REQ-119`) | Est. Eval Cycle |
| --- | --- | --- | --- | --- | --- | --- |
| **1** *(Built)* | **RF & Phased-Array Anti-Jamming** (64-element 2/3-bit wideband beamformer) | Pure Go `1.24` EM physics + **DeepMIMO v4 NYC 28 GHz** + **Aalto MIMO Sounding** (`zenodo.2579734`) | `hill_climb` · `scale: diff`, `deterministic: true` · max `min_wideband_sinr_db` (`p99 <= 1 ms`, gain loss `<= 2 dB`) | Held-out BS `t002`/`t003` + held-out Aalto route + LLM Red-Team jammers/dead modules | 2D `(u,v)` heatmap, 16-QAM constellation, `8×8` board, squint waterfall, live Go-WASM LEO Globe & Corridor | **~0.2–1.5s** *(Go)* |
| **2** | **Power Grid Contingency Dispatch & Microgrid Battery Control** | **[Grid2Op](https://github.com/grid2op/Grid2Op)** (LF Energy / RTE, **MPL-2.0**, L2RPN power-flow simulator) & **[CityLearn](https://github.com/citylearn-project/CityLearn)** (**MIT**, Digital Public Good community battery/EV/heat-pump benchmark) | `hill_climb` · `scale: diff`, `deterministic: true` · max survival steps / min district cost (`peak_kw`, thermal/line overload guards) | Held-out chronics / unseen neighborhood meters + Red-Team injecting `N-1` line trips, cloud-ramp solar drops, or EV surge spikes | Single-line power-grid topology with live thermal line loading (`%`), substation bus splits, battery SoC + tariff/load curves | **~2–15s** *(Python/C++ LightSim2Grid)* |
| **3** | **Operations Research: Vehicle Routing (VRPTW) & Cluster / Flow-Shop Scheduling** | **[PyVRP](https://github.com/PyVRP/PyVRP)** (**MIT**) / **CVRPLIB** (Uchoa X-instances); **Taillard** flow-shop & **Google Borg `ClusterData2019`** trace replay | `hill_climb` · `scale: diff` or `ratio`, `deterministic: true` · min total route cost / stranded cluster capacity / makespan (`time_limit` + feasibility guards) | Hidden seeded Uchoa/Taillard instances + later cluster weeks + Red-Team injecting late rush orders, road closures, or skewed GPU/RAM pod shapes | 2D live depot/route map (optional Go/WASM solver), machine Gantt / cluster bin-packing utilization heatmap | **~0.3–3s** *(Go / C++ / Rust)* |
| **4** | **Building HVAC Sequences & Autonomous Greenhouse Climate Control** | **[BOPTEST](https://github.com/ibpsa/project1-boptest)** (IBPSA, **Modified BSD**, Modelica 5-zone VAV office) & Wageningen **GreenLight / GL-Gym** (lit tomato greenhouse) | `hill_climb` · `scale: diff`, `deterministic: true` · min `cost_per_m2` or max net margin *(note: `scale: diff` removes the old v0.2 positive-ratio hack for net profit)*; comfort `kh` / crop climate `>= 98%` guards | Unseen building model / unseen weather years + Red-Team injecting multi-day heatwaves, cold snaps, and volatile day-ahead price spikes | Multi-zone floor thermal map / greenhouse microclimate band chart (temp, humidity deficit, PAR light, tariff overlay) | **~5–30s** *(Modelica / Python)* |
| **5** | **Scientific Computing: MD, CFD & PDE Solvers** | **LAMMPS** (`bench/` Lennard-Jones, GPL-2.0), **OpenFOAM** (GPL-3.0), **PETSc** (BSD-2-Clause, manufactured solutions) | `hill_climb` (max `steps_per_s` / `ns_per_day`, statistical A/B timing + energy-drift / L2-error guards) + `goal` (CPU→CUDA flux kernel port) | Larger system sizes, finer grids, variable coefficients (`energy_drift <= 1e-5`, `Dangerous builds == 0`, convergence order within `0.1`) | Convergence-order log-log plot, NVE energy-drift trace, speedup vs. precision frontier | **~15–120s** *(C++/CUDA)* |
| **6** | **Extremal Math Constructions & Embedded Real-Time DSP / Systems** | Self-contained exact verifiers (cap sets, sphere packings, finite-field codes, real-time fixed-point FIR/IIR filters, lock-free parsers) | `hill_climb` (`scale: diff`, `deterministic: true`) or `goal` · exact structural/throughput score + bit-exact/zero-UB guards | Randomized property-based hidden inputs + Red-Team corner-case fuzzing (`NaN`, worst-case inputs, adversarial packet patterns) | Interactive packing/geometry plot or frequency-response Bode plot via compact JSON artifact | **~0.1–2s** *(Go / C / Rust)* |

**Non-AI `research` & `goal` tracks needing zero domain plugins (ready on Core v1 today):**
- **`research` mode (verified archived quotes + oscillation breaker):** FERC Order No. 2023 grid-interconnection rule surveys (`energy/interconnection.md`), SEC/FDIC public-filing corpora (`finance/filings-research.md`), ClinicalTrials.gov evidence reviews (`healthcare/evidence-reviews.md`), agronomic extension trial meta-analyses (`agriculture/trial-evidence.md`), tier-N supply-chain mapping (`operations/supply-chain-mapping.md`), and literature property extraction (`science/literature-data.md`).
- **`goal` mode (multi-gate deterministic verification):** ASHRAE Standard 140 building-simulator validation (`energy/simulation-validation.md`), ROS 1 → ROS 2 stack migration (`robotics/ros2-migration.md`), financial pricing-model no-arbitrage & convergence validation (`finance/model-validation.md`), FHIR conformance (`healthcare/fhir-conformance.md`), and paper reproduction (`science/reproduction.md`).

### 1.3 Reusable 3-Repo + External Plugin Architecture for Non-AI Showcases

```mermaid
flowchart LR
  subgraph Core["Thermite v1 Core (100% Domain-Agnostic)"]
    Door["Control Door & Scheduler<br/>scale: diff · deterministic: true<br/>attempts.artifacts · HiddenInputGenerator"]
    UI["Magnesium UI Host<br/>run.summary.main (matches/renderDefault)<br/>run.header.action · nav.item"]
  end

  subgraph External["Per-Domain Showcase (3 External Repos · 0 Core Edits)"]
    Camp["1. Campaign Repo<br/>editable solver/controller<br/>frozen simulator + public_eval<br/>Dockerfile (public datasets only)"]
    Sealed["2. Sealed Judge Repo (:ro /judge-hidden)<br/>independent verifier + hidden regimes<br/>emits domain_viz.json (+ optional WASM)"]
    Plugin["3. External Plugin (Git-URL Install)<br/>plugin_<domain> regression bank<br/>Red-Team HiddenInputGenerator + validator<br/>Magnesium inline + workbench plots"]
  end

  Camp --> Door
  Sealed --> Door
  Plugin --> Door
  Plugin --> UI
```

---

## 2. Key takeaways

1. **Sequence `v1.0.0-alpha` release ahead of domain showcases:** Thermite Core already has every generic enabler needed (`REQ-116`–`REQ-120`, Git-URL plugin install, expanded provider catalog, sampling overrides, server `tok/s`). Finishing `v1` release packaging, runner networking diagnostics, and clean-VM smoke testing unblocks real external testers first; domain showcases can resume immediately afterward with zero Core changes.
2. **Non-AI domains validate Thermite's deepest differentiator — offline evolution to zero-LLM production code:** Across RF arrays, power grids, building/greenhouse controls, routing/scheduling, and physics codes, enterprises will not put an LLM inside a `< 1 ms` control loop or safety-critical plant. Thermite's clean split (agents edit code offline; un-tamperable physics/simulators judge; winning static binary or controller rule ships with `$0` inference cost in flight) solves a real gap that prompt-time AI demos cannot.
3. **Every high-impact non-AI showcase needs three anti-cheat pillars proven by `rf-antijam`:**
   - Fast deterministic/compiled evaluation (`< 2s`/attempt where possible — Go `1.24` / C / Rust with frozen harness packages and 1-file agent edits).
   - Real public datasets baked cleanly at container build time (public split only, zero raw blobs in git) paired with a disjoint sealed hidden repo (`judge.hidden.repo`) and an adversarial Red-Team `HiddenInputGenerator` guarded by a deterministic feasibility validator.
   - Domain-native visual proof via `THERMITE_ATTEMPT_ARTIFACTS` + external Magnesium UI plugins so humans can *see* physical improvements (beam nulls, grid thermal lines, vehicle routes, thermal comfort bands) rather than trusting a single scalar line chart.
4. **Best next non-AI showcases after `rf-antijam`:** **#2 Power Grid / Microgrid Dispatch (`Grid2Op` + `CityLearn`)** and **#3 Vehicle Routing / Cluster Scheduling (`PyVRP`/`CVRPLIB` + Borg/Taillard)** offer the strongest combination of permissive open-source licenses (`MPL-2.0` / `MIT`), real public datasets, fast CPU evaluation, crisp visual interpretability, and obvious adversarial Red-Team stress modes.

---

## 3. Contract, UX & implementation

### `core/api` actions & `PolicyGrant` (Gate 3 — Surface Parity)

| `ActionDef` name | HTTP / MCP / CLI | `PolicyGrant` capability | Idempotent? |
| --- | --- | --- | --- |
| *(None added to Core)* | Reuses `attempts.artifacts`, `attempts.artifact_get`, `campaigns.*`, `runs.*`, `plugins.install` | Existing `runs:read`, `campaigns:write`, `plugins:install` | N/A |
| *(Per-plugin routes)* | Optional read-only `/v1/plugins/<slug>/runs/:runId/...` + public `/ui.js` & static runtime shims | Explicit `{ capability: "runs:read" }` / `"public"` | Yes |

- **Agent wall check:** Every external showcase plugin must annotate all routes with explicit `auth`, deny `run_worker` / `run_advisor` on any hidden/Red-Team route, keep hidden test data strictly outside the shared worker `Dockerfile` image, and emit only sanitized category strings to workers on hidden/Red-Team failures.

### Files, schema & cut line

| Location | Responsibility | Core LOC |
| --- | --- | ---: |
| `docs/plan/v1/phases/use-case-buildout.md` | Tracked phase record & non-AI portfolio research (this doc) | `0` |
| External campaign repos (`*-thermite`) | Editable solver/controller, frozen simulator, `prepare_datasets.py`, multi-stage `Dockerfile`, `thermite.yaml` | `0` |
| External sealed judge repos (`*-judge-sealed`) | Sealed evaluator + hidden regimes + compact `*_viz.json` (+ optional WASM) artifact emitter | `0` |
| External UI/Red-Team plugins (`thermite-plugin-*`) | `plugin_<name>` regression bank, feasibility-validated `HiddenInputGenerator`, Magnesium `run.summary.main` + Workbench UI | `0` |

- **Schema / migrations:** `0` core migrations. Any external plugin regression bank lives strictly in `plugin_<name>` via `PluginSql`.
- **Not in this phase:** Any new Core `ActionDef`, Core UI slot, Core DB table, or `v1.0.0-alpha` release blocker (those belong to the dedicated `v1` alpha release track).

---

## 4. Checklist (Gate 6 — Deferred Until Post-v1.0-Alpha Resume)

**M0. Isolation (Complete)**
- [x] Domain-agnostic core enablers merged on `v1` (`scoring-artifacts-hidden-inputs.md`, `REQ-116`–`REQ-120`) with zero domain leakage in public `thermite`.
- [x] Reference Showcase #1 (`rf-antijam`) isolated across its 3 external repos with real DeepMIMO v4 NYC 28 GHz + Aalto MIMO datasets, Day-0 baselines verified, and `maxTokens: 4096` reasoning headroom.
- [x] Non-AI vertical research & prioritized buildout matrix recorded in this phase doc.

**M1. Reference Showcase #1 Live Validation (Post-Alpha)**
- [ ] Run a full live autonomous `rf-antijam-wideband-64` hill-climb run on `v1` using connected workspace models (e.g., fast worker lane model + stronger teacher/Red-Team judge model) and record Gen-0 → Champion SINR, Red-Team survival log, and live Go-WASM Mission Views captures.
- [ ] Decide whether to open-source the 3 `rf-antijam` showcase repositories and publish a reference template entry in `examples/registry.json` + `plugins/registry.json`.

**M2. Next Non-AI Vertical Buildout (Post-Alpha)**
- [ ] Select Showcase #2 from the ranked matrix (`Grid2Op`/`CityLearn` power-grid dispatch, `PyVRP`/scheduling, or `BOPTEST`/greenhouse control) and author its 3-repo + external plugin bundle following Section 1.3.
- [ ] Update `docs/_site/src/content/docs/use-cases/` from legacy `v0.2` (`contract.json` / `rig` / `kit`) syntax to canonical `v1` `thermite.yaml` manifests during the `v1.0.0` docs refresh.

---

## 5. Open questions & Owner Sign-Off (Gate 5 — Hard Stop)

1. **Which non-AI vertical should be Showcase #2 after `v1.0.0-alpha` ships?** *Recommended default:* **Power Grid / Microgrid Dispatch (`Grid2Op` + `CityLearn`)** — permissive licenses (`MPL-2.0` / `MIT`), real public datasets, high visual clarity (live grid topology + battery/tariff curves), and natural Red-Team `N-1` contingency fault injection.
2. **Open-source publishing of Reference Showcase #1 (`rf-antijam`)?** *Recommended default:* Keep the 3 `rf-antijam` repositories private until after a clean live campaign run confirms end-to-end promotion + Red-Team co-evolution behavior, then optionally open-source as a community showcase plugin & template.
3. **Timing of `docs/_site/` use-case refresh (`v0.2` → `v1` manifests)?** *Recommended default:* Defer until `v1.0.0` GA cutover (keep `v1.0.0-alpha` docs centered on `README.md`, `docs/v1-quickstart.md`, and `/docs`).

- **Owner Sign-Off:** `[ ] Parked / Isolated (resume after v1.0.0-alpha)` — Owner: `Owner` · Date: `2026-12-15` · Notes: Core enablers kept on `v1`; showcase execution and Showcase #2 deferred until `v1.0.0-alpha` release ships.

---

## What the build changed

*Not started as a core build — this phase intentionally isolates external showcase work (`0` core LOC) while `v1.0.0-alpha` release readiness takes priority.*
