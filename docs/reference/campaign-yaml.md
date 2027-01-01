---
title: Campaign YAML reference (thermite.yaml)
description: Complete schema reference for thermite.yaml across hill_climb, goal, and research modes, including runtime, resources, parallelism, models, knowledge, git, extensions, and the 4-tier mutability rules.
diataxis: reference
---

`thermite.yaml` defines a campaign's mode, repository, evaluation commands, scoring or acceptance rules, compute resources, runtime container, models, Knowledge Base bindings, Git sync policy, and extension overrides. Every manifest is parsed by `parseCampaignYaml` in `packages/core/src/campaign/yaml.ts`.

Most fields accept both `snake_case` (recommended in YAML) and `camelCase` aliases. Unless noted otherwise, omitting optional limits imposes **no hidden default cap** on turns, attempts, duration, or spend.

## Minimal valid manifests by mode

### `hill_climb`

```yaml thermite-validate
name: matmul-cpu
mode: hill_climb
device: cpu
editable_paths:
  - src/matmul.c
build: cc -O3 -march=native src/matmul.c -o build/matmul
check: ./build/matmul --verify
run: ./build/matmul --bench
score:
  metric: time_ms
  direction: min
  min_effect: 0.02
guards:
  - metric: max_abs_err
    op: "<="
    value: 1e-5
limits:
  timeout_ms: 120000
  max_spend_usd: 10
```

### `goal`

```yaml thermite-validate
name: cuda-fp8-gemm
mode: goal
device: cuda
editable_paths:
  - kernels/**
  - include/**
build: cmake --build build -j
check: ctest --test-dir build --output-on-failure
goals:
  - id: g_compile
    run: cmake --build build --target fp8_gemm
  - id: g_accuracy
    run: ./build/tests/test_accuracy --json
    metric: max_rel_err
    op: "<="
    value: 0.001
  - id: g_throughput
    run: ./build/bench/bench_fp8 --json
    metric: tflops
    op: ">="
    value: 420
```

### `research`

```yaml thermite-validate
name: kv-cache-quant-survey
mode: research
objective: Compare sub-4-bit KV cache quantization schemes for long-context decoding latency and perplexity drift.
thesis: Group-wise asymmetric 2-bit key quantization with residual FP8 sink tokens preserves >=99% recall at 128k context.
questions:
  - id: q_sink_tokens
    text: How many FP8 attention sink tokens prevent perplexity collapse at 128k context?
    kind: question
    target_grade: thorough
```

> Objective-first Teacher bootstrap (headless CLI/MCP and `--no-thermy`): in `hill_climb` (when `objective` is set and `run` is omitted) or `goal` (when `objective` is set and `goals` is omitted), or whenever `runtime.bootstrap: true` is set, Control starts in `bootstrapping` and lets Teacher inspect the mirrored repo to propose a complete manifest for owner confirmation. When a guided assistant (`campaign.guided`, Thermy by default) is enabled in the Web UI, Campaign Studio blocks launching incomplete or `runtime.bootstrap: true` drafts and routes back to the assistant to finish concrete commands, goals, and runtime settings directly.

## Top-level fields

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `name` | `string` (required) | — | Campaign display name. |
| `mode` | `"hill_climb" \| "goal" \| "research"` | `"hill_climb"` | Evaluation and completion rule. See [Campaign modes](../explanation/campaign-modes.md). |
| `repo` | `string` | *(optional)* | Git repository URL (`https://`, `ssh://`, or local path / `file://` with empty or `localhost` host). Local paths resolving inside Control `dataDir`, `/var/lib/thermite`, `/etc/thermite`, `/proc`, `/sys`, or `/dev` are rejected (`FORBIDDEN`). |
| `base_ref` (`baseRef`) | `string` (1–256 chars) | *(upstream `HEAD`)* | Git commit SHA, tag, or branch pinned as the starting commit for run worktrees, read-only Judge snapshots, baselines, and Teacher bootstrap. Fails closed at launch if the ref cannot be resolved in the mirrored repository. |
| `device` (`target`) | `string` | `"cpu"` | Target runner hardware pool (e.g. `cpu`, `cuda`, `metal`, `rocm`, `vulkan-gpu`). Unused in `research` mode. |
| `objective` | `string` | *(optional)* | Plain-English campaign objective (required for `research` if `topic` is omitted; triggers Teacher bootstrap in headless CLI/MCP and `--no-thermy` code runs when `run`/`goals` are omitted). |
| `editable_paths` | `string[]` | `["**"]` | Repo-relative paths or globs workers may modify. Rejects `/`, `..`, `.git`, `.thermite`, and `runtime.dockerfile`. |
| `build` | `string` | *(optional)* | Shell command to build candidate commits. |
| `check` | `string` | *(optional)* | Correctness command run before measurement or goal checks. |
| `run` | `string` | *(optional)* | Primary measurement command (`hill_climb`). Supports `{out}` and case placeholders (e.g. `{size}`). |
| `build_watch_paths` | `string[]` (max `64`) | *(optional)* | Repo-relative paths triggering conditional rebuilds. |
| `check_watch_paths` | `string[]` (max `64`) | *(optional)* | Repo-relative paths triggering conditional `check` runs. |
| `live` | `boolean` | `false` | Enables public live trace streaming for the run. |
| `teacher_interval_ms` | `integer >= 0` (max `7d`) | *(unset)* | Periodic Teacher cadence in milliseconds. |
| `require_remote_push` | `boolean` | *(unset)* | Requires remote Git push verification before launch. |

## Metric-reporting contract (`build`, `run`, `check`, and `goals[].run`)

Runners execute commands via `sh -c` and extract metrics without requiring any language SDK (`packages/control/src/runtime.ts`, `packages/runner/src/devices/device-cpu.ts`):

| Contract aspect | Behavior |
| --- | --- |
| **Execution order (`hill_climb`)** | Chained in one shell under `set -e`: `OUT=$(mktemp -d) && build && run && check` (with `trap 'rm -rf "$OUT"' EXIT`). Any non-zero exit code aborts and marks the run/check failed. |
| **Execution order (`goal`)** | `build`, `check`, and each entry in `goals[]` execute as individual `JobStepSpec` steps, each checked for its own exit code and last-line stdout JSON metrics. |
| **Placeholders** | `{out}` expands to `"$OUT"`, a per-job temporary directory cleaned automatically on exit (use `{out}/res.json` to pass data from `run` to `check` without writing to the worktree). `{<key>}` (e.g. `{size}`) expands to the shell-quoted value from the active `cases.<name>` object. |
| **Stdout JSON parsing** | On exit code `0`, `parseLastLineMetrics` reads the **last non-empty line of `stdout`**, parses it as a flat JSON object (`{ ... }`), and retains every finite numeric value (`typeof v === "number" && Number.isFinite(v)`). `NaN`, `Infinity`, booleans, and strings are ignored as numeric metrics. |
| **`check` stdout interaction (`hill_climb`)** | Because `check` runs after `run` in the same chained script, `check` must either emit nothing to `stdout` or re-emit the metric JSON object (primary score + guard + secondary metrics) as its final `stdout` line. Trailing non-JSON text on `stdout` hides `run`'s metrics. |
| **Metric lookup** | Control selects `extra[score.metric]` (or `extra[goal.metric]`), falling back to `extra.primary` or the first numeric key. Every `guards[]`, `secondary_metrics[]`, and `informational_metrics[]` key is read from the same JSON object. |
| **Hidden feedback category** | For hidden cases/goals with `judge.hidden.hidden_feedback: "category"`, the runner also reads `hidden_feedback_category` or `feedback_category` (string) from the last-line JSON object. |
| **Injected environment** | `THERMITE_JOB_ROLE`, `THERMITE_CASE` (when cases exist), `THERMITE_DEVICE_IDS`, `CUDA_VISIBLE_DEVICES` (CUDA), `THERMITE_CPU_CORES`, `THERMITE_CPUSET_CPUS` & `THERMITE_CPU_PINNED=1` (when CPU core pinning is active), `OMP_NUM_THREADS`, `OPENBLAS_NUM_THREADS`, `MKL_NUM_THREADS`, `NUMEXPR_NUM_THREADS`, `RAYON_NUM_THREADS`, `THERMITE_MEMORY_LIMIT_MB`, `THERMITE_MEMORY_LIMIT_BYTES`, `THERMITE_GPU_COUNT`, `THERMITE_GPU_MEMORY_LIMIT_MB`. |

For how Control applies A/A noise calibration and interleaved A/B + B/A timing blocks to reported metrics, see [Judging and statistics](../explanation/judging-and-statistics.md).

## `hill_climb` scoring, cases, and guards

Rejected in `goal` mode: `cases`, `score` (explicit), `secondary_metrics`, and `informational_metrics`/`tertiary_metrics` produce hard validation errors in `goal` mode.

### `score`

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `metric` | `string` | `"time_s"` | Primary metric key emitted by `run`. |
| `direction` | `"min" \| "max"` | `"min"` | Optimization direction. |
| `scale` (`score_scale`) | `"ratio" \| "diff"` | `"ratio"` | Paired comparison scale: log-ratio (`"ratio"`, requires positive finite values) or arithmetic difference (`"diff"`). |
| `deterministic` (`is_deterministic`) | `boolean` | `false` | Single-pass deterministic comparison instead of multi-block t-interval testing. |
| `min_effect` | `number >= 0` | `0.03` | Minimum mean effect hurdle required for an `improve` verdict. |
| `equivalence_band` | `number >= 0` | `0.01` *(stat)* / `0` *(det)* | Neutral equivalence band half-width. |
| `max_blocks` | `4 \| 6 \| 8` | `4` | Maximum interleaved A/B + B/A blocks. |
| `target` | `number` | *(unset)* | Optional metric completion target; requires `target_op` if an explicit operator is desired. |
| `target_op` | `"<" \| "<=" \| ">" \| ">=" \| "=="` | *(unset)* | Comparator for `score.target` (requires `score.target`). |

### `cases`, `guards`, and extra metrics

- **`cases`:** Map of `<caseName>: { hidden?: boolean, ...params }`. Entries with `hidden: true` are withheld from workers and advisors and evaluated only by the Judge.
- **`guards` (`guard_metrics`):** Array of `{ metric, op, value, label? }` (`op` in `<`, `<=`, `>`, `>=`, `==`). Violating any guard forces a `regress` verdict even if the primary score improves.
- **`secondary_metrics`:** Array of `{ metric, direction?: "min" | "max", unit?, label? }` (or shorthand metric-name strings). Used as ordered tiebreakers when the primary score is statistically neutral.
- **`informational_metrics` (`tertiary_metrics`):** Array of `{ metric, direction?, unit?, label? }` recorded for observation without affecting verdicts.

## `goal` mode fields

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `goals` | `Goal[]` | *(required; optional only during headless CLI/MCP or `--no-thermy` Teacher bootstrap)* | Ordered acceptance criteria evaluated inside a shared attempt workspace. |
| `goal_validation` | `"affected" \| "all"` | *(unset)* | Whether to re-verify only watch-path-affected goals or all goals. |
| `global_trigger_paths` | `string[]` (max `64`) | *(unset)* | Paths that trigger re-validation of every goal when modified. |
| `review_panel` | `boolean` | *(unset)* | Enables Judge-side review panel gating. |

Each item in `goals[]`:

| Field | Type | Description |
| --- | --- | --- |
| `id` | `string` (required) | Unique goal identifier. |
| `run` | `string` (required) | Verification command. |
| `metric`, `op`, `value` | `string`, comparator, `number` | Optional numeric threshold (must supply all three or none). |
| `review` | `boolean` | Require scoped review panel pass for this goal. Deterministic+review goals may appear anywhere in `depends_on`; once all public deterministic checks pass, Reviewer runs before uncached Clean-Room (blocking only on `gaming` or `medium`/`high`/`critical` in-scope `defect`; `low`-severity `defect` and `note` stay advisory). |
| `watch_paths` | `string[]` (max `64`) | Paths that invalidate this goal when edited. |
| `depends_on` | `string[]` (max `64`) | Prerequisite goal IDs (DAG-validated; rejects cycles, self-deps, unknown IDs, and public goals depending on `hidden: true` goals). |
| `kind` | `"deterministic" \| "llm" \| "hybrid"` | Goal evaluation kind. |
| `rubric` | `string` (max `8,000` chars) | Rubric for `llm` or `hybrid` goals. |
| `judge_id` | `string` | Custom registered `JudgePlugin` ID. |
| `hidden` | `boolean` | Withhold goal details from workers; evaluated only by Judge. |
| `timeout_ms` | `number > 0` | Per-goal command timeout. |
| `continue_on_fail` | `boolean` | Continue running subsequent independent goals if this goal fails. |

## `research` mode fields

| Field | Type | Description |
| --- | --- | --- |
| `topic` | `string` | Research topic (auto-populates `objective` in `research` mode if `objective` is omitted). |
| `thesis` | `string` | Central hypothesis or claim under investigation. |
| `questions` | `(string \| ResearchQuestion)[]` (max `64`) | Plain strings or `{ id, text, kind?: "question" \| "hypothesis" \| "claim", target_grade?: AnswerGrade, proposed_by? }`. Grades: `"unanswered"`, `"minimal"`, `"solid"`, `"thorough"`, `"verified"`. |
| `seeds` | `string[]` | Starting `http://` or `https://` primary-source URLs. |
| `max_rounds` | `integer > 0` | Optional explicit round budget. |
| `research` | `object` | Structured research controls: `min_duration_ms`, `no_progress_cooldown_ms`, `target_grade`, `allow_agent_proposed_questions`, `output_kind` (`"paper" \| "report" \| "brief" \| "notes"`), and `questions`. Editing `min_duration_ms`, `no_progress_cooldown_ms`, `target_grade`, or `questions` mid-run via `runs.update_campaign` syncs immediately onto the live Research progress clock and question set without erasing earned Judge grades. |

## `judge` (hidden suites and System-1)

| Field | Type | Description |
| --- | --- | --- |
| `judge.hidden.repo` | `{ url, ref?, credential_id?, mount_at? }` | Separate private repository mounted read-only strictly during Judge runs (`mount_at` must be an absolute path outside `/workspace` and system roots). |
| `judge.hidden.mounts` | `RuntimeMount[]` (max `16`) | Logical read-only artifacts (`{ artifact, target, env?, optional?, provider?, source?, revision?, files?, digest? }`, `target` under `/artifacts/`, `/data/`, or `/models/`, non-colliding with `runtime.mounts`) resolved via `RuntimeProvisioner` and staged strictly on-demand inside `judge` / `clean_room` jobs (never attached to upfront `prepare`; raw host bind paths rejected). Refused on `wall-host` unless runner-local `runtimePolicy.allowHostHiddenInputs: true` is configured. |
| `judge.hidden.hidden_feedback` | `"binary" \| "category"` | Controls how much failure signal from hidden checks is surfaced back to workers. |
| `judge.system1` | `{ mode: "prejudge" \| "replace", target: "reviewer" \| "auditor" \| "both", judge_id?, pass_threshold?, fail_threshold? }` | Configures a fast System-1 Judge plugin (`0 <= fail_threshold <= pass_threshold <= 1`). |

## `runtime` (container environment, mounts, and build cache)

Supported only in code execution modes (`hill_climb` and `goal`; rejected in `research`). `image`, `dockerfile`, and `dockerfile_inline` are mutually exclusive.

| Field | Type | Default | Limits / rules |
| --- | --- | --- | --- |
| `image` | `string` (OCI ref) | *(runner default)* | Max `256` chars. Unpinned images (missing `@sha256:...`) emit a warning. |
| `dockerfile` | `string` | *(unset)* | Repo-relative path (auto-excluded from `editable_paths`, verified with `fs.realpath` inside the workspace, and built strictly from immutable `(epochBaseCommitRef, snapshot.dockerfileBytes)` — never rebuilt from candidate edits). |
| `dockerfile_inline` | `string` | *(unset)* | Max `16,384` UTF-8 bytes; must contain `FROM` (built strictly from immutable epoch base commit). |
| `context` | `string` | `"."` | Repo-relative build context verified with `fs.realpath` inside the workspace (valid only with `dockerfile` or `dockerfile_inline`). |
| `build_args` | `Record<string, string>` | *(unset)* | Max `32` entries; secret-shaped key names rejected. |
| `bootstrap` | `boolean` | `false` | Headless CLI/MCP and `--no-thermy` Teacher bootstrap toggle: let Teacher propose the runtime during bootstrap confirmation (hidden and rejected in Guided Campaign Studio when a guided assistant is enabled). |
| `guidance` | `string` | *(unset)* | Max `2,000` chars; requires `runtime.bootstrap: true`. |
| `tmpfs_mb` | `integer` | `512` | Range `64..16384`. |
| `tmpfs_exec` | `boolean` | `false` | Marks `/tmp` executable inside the container wall (emits warning). |
| `max_procs` | `integer` | `1024` | Range `64..8192`. |
| `prepare_timeout_ms` | `integer` | `600000` | Range `10000..3600000`. |
| `env` | `Record<string, string>` | *(unset)* | Max `32` uppercase ASCII keys; rejects `LD_*`, `DYLD_*`, `NODE_OPTIONS`, `BASH_ENV`, and secret-shaped keys. |
| `host_env_allowlist` | `string[]` | *(unset)* | Max `16` keys; honored only under `--wall host` intersected with runner `allowedHostEnv`. |
| `mounts` | `RuntimeMount[]` | *(unset)* | Max `16` `:ro` mounts `{ artifact, target, env?, optional?, provider?, source?, revision?, files?, digest? }`. `target` must stay under `/artifacts/`, `/data/`, or `/models/` with unique targets; `digest` must match `sha256:<64-hex>`. |
| `build_cache` | `{ enabled?, paths?, env?, max_gb? }` | *(unset; on by default in `goal`)* | Persistent `:rw` cache paths outside `/workspace`, `/judge-hidden`, and system dirs (max `16` paths, `max_gb <= 1024`). Partitioned into separate `w` (`worker_preview`) and `j` (`judge`/`baseline`) volumes; forbidden on `prepare`, and both cache mounts and `buildCache.env` are stripped automatically on `clean_room` and hidden-input jobs. |

## `resources`, `parallelism`, and `limits`

### `resources`

| Field | Type | Description |
| --- | --- | --- |
| `cpu_cores`, `memory_mb`, `gpu_count`, `gpu_memory_mb` | numbers | Top-level single-machine resource slice (`cpu_cores <= 1024`, `gpu_count <= 64`). |
| `machine_id` | `string` | Pin run to a single enrolled machine. |
| `machines` | `MachineAlloc[]` (max `64`) | Multi-machine allocation: `{ machine_id, cpu_cores?, memory_mb?, gpu_count?, gpu_memory_mb?, device_ids? }`. Unique `machine_id`s. |
| `pools` | `ResourcePool[]` (max `64`) | Fine-grained role pools: `{ pool_id, role: "judge" \| "worker" \| "shared" \| { lane_id }, machine_id?, cpu_cores?, cpu_set?, cpu_core_class?, cpu_smt_policy?, memory_mb?, disk_mb?, gpu_share?, gpu_memory_mb?, device_ids?, devices?, attached_devices?, isolation_preference? }`. `cpu_set`: Linux cpuset list/range (`0..4095`, max `256` chars); `cpu_core_class`: `"any" \| "p_core" \| "e_core"`; `cpu_smt_policy`: `"allow_smt" \| "one_thread_per_core"`; `isolation_preference`: `"auto" \| "exclusive" \| "mig" \| "mps" \| "time_slice"`. |

### `parallelism`

| Field | Type | Limits / values |
| --- | --- | --- |
| `worker_lanes` | `integer` | `1..64`. Concurrent worker lanes. |
| `judge_concurrency` | `integer` | `1..32`. Concurrent Judge jobs. |
| `experiment_demand`, `worker_demand`, `judge_demand` | `DemandSpec` | `{ cpu_cores?, memory_mb?, disk_mb?, gpu_share?, gpu_memory_mb?, attached_devices?, exclusive_device? }`. |
| `lane_submit_policy` | enum | `"await_verdict"` or `"async_continue"`. |
| `allow_shared_judge_timing` | `boolean` | Opt in to shared-GPU timing during Hill-Climb judging (Tier 3 contract field). |
| `submission_gate` | enum | `"verified_preview"` or `"explicit_only"`. |
| `worker_max_regression_pct` | `number` | `0..1`. Max allowed preview regression before submission (default `0.05` on comparable exclusive pools; bypassed on non-comparable asymmetric/shared pools unless set explicitly, and workers can pass `refreshBaseline: true` to `run_experiment`). |
| `worker_probe` | `boolean` | Enable worker preview probes before Judge submission. |

### `limits` (all optional — zero default research caps)

| Field | Type | Description |
| --- | --- | --- |
| `timeout_ms` | `number > 0` | Per-job execution timeout (starts once a Judge/Clean-Room job acquires its compute slot and dispatches; healthy queued jobs do not abort while waiting behind active work). |
| `memory_mb` | `number > 0` | Per-job memory limit. |
| `max_turns` | `integer > 0` | Explicit worker turn budget. |
| `max_attempts` | `integer > 0` | Explicit attempt budget. |
| `max_duration_ms` | `number > 0` | Explicit wall-clock duration budget. |
| `max_spend_usd` | `number > 0` | Explicit USD spend cap. |
| `max_failed_attempts` | `integer > 0` | Explicit consecutive failed-attempt stop limit. |

## `model` and `models`

Key portable manifests by `provider_kind` (for example `anthropic`, `openai`, `openrouter`), not machine-local `prv_*` IDs (using `provider_id` triggers a portability warning).

```yaml
models:
  default: { provider_kind: anthropic, model: claude-sonnet-4-5, effort: medium }
  fallback: { provider_kind: openai, model: gpt-5.4, effort: low }
  roles:
    worker: { provider_kind: anthropic, model: claude-sonnet-4-5, effort: medium }
    advisor: { provider_kind: anthropic, model: claude-opus-4-1, effort: high }
  advisors:
    teachers:
      - { provider_kind: anthropic, model: claude-opus-4-1, effort: high }
      - { provider_kind: openai, model: gpt-5.4, effort: high }
    combiner: { provider_kind: anthropic, model: claude-sonnet-4-5 } # or false to disable
    auditor: { provider_kind: openai, model: gpt-5.4 }
    reviewer: { provider_kind: openai, model: gpt-5.4 }
```

- **Model spec fields:** `provider_kind`, `provider_id`, `model` (`model_id`), `effort` (`"default" | "off" | "low" | "medium" | "high" | "xhigh" | "max"`), `temperature` (`0..2`), `topP` (`(0, 1]`).
- **`models.roles`:** Valid role keys are `worker`, `advisor`, `research`, `judge`. Deprecated `models.roles.planner` and `models.advisors.strategist` are stripped with a warning.
- **`models.lanes`:** Map of `<laneId>: ModelSpec` for per-lane model overrides.
- **`models.advisors.teachers`:** Up to `5` Teacher models fanned out in parallel; `combiner`, `auditor`, and `reviewer` inherit from Teacher 1 unless overridden.

## `knowledge`, `git`, and `extensions`

### `knowledge` (`kb`)

| Field | Type | Description |
| --- | --- | --- |
| `collection_id` | `string` | Primary campaign collection ID (auto-created if omitted; immutable after run creation). |
| `readable_collections` | `string[]` | Additional KB collection IDs granted read access. |
| `own_run_only` | `boolean` | Restrict KB retrieval to items produced by this run. |
| `briefing_items` (`briefing_item_ids`) | `integer[]` | Existing KB item IDs pinned into the run briefing. |
| `briefing` (`briefing_text`) | `string \| BriefingEntry[]` | Inline briefing note or structured `{ title, content, item_id?, collection_id?, kind?, version? }[]`. |

### `git`

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `on_champion` (`onChampion`) | `"push" \| "pr" \| "tag" \| "none"` | `"none"` | Action executed by `git-sync` on confirmed champion promotion. |
| `branch` | `string` | *(unset)* | Target branch name for champion sync. |
| `base` | `string` | *(unset)* | Base branch when `on_champion: pr`. |

### `extensions`

Map of `<pluginSlug>` (max `32` plugins) → `{ enabled?, inherit_workspace_defaults?, enabled_ids?, disabled_ids?, role_overrides? }`. Permits only clean allowlisted entry IDs and booleans (no URLs, shell commands, or inline Markdown). Role `"combiner"` is structurally denied and rejected.

## Validation and dry-run advisories

`campaigns.validate` and `campaigns.dry_run` emit non-blocking advisories in `warnings` / `runtimeWarnings` without preventing launch:

| Advisory | Trigger | Endpoints |
| --- | --- | --- |
| **Editable judge-script overlap** | `build`, `run`, `check`, or `goals[*].run` invokes a repo-relative script matched by `editable_paths` when `judge.hidden.*` is unset and neither `review: true` nor `review_panel: true` covers the step. | `campaigns.validate`, `campaigns.dry_run` |
| **Dockerfile `COPY`/`ADD` overlap** | `runtime.dockerfile` (for accessible local repos in `dry_run`) or `runtime.dockerfile_inline` contains a `COPY`/`ADD` source overlapping `editable_paths` (epoch images build once from immutable `epochBaseCommitRef`, not candidate edits). | `campaigns.validate`, `campaigns.dry_run` |
| **`wall-host`-only match** | Every matched online machine for the campaign's `device` pool runs `wall-host` (`boundary: "app"`), where hidden judge inputs are refused unless runner-local `allowHostHiddenInputs: true` is set. | `campaigns.dry_run` |

## 4-tier in-place mutability contract

Every running campaign snapshots its own manifest inside `thermite_events`. Edits via **`⋯ → Config`**, `thermite edit`, or `runs.update_campaign` are classified by `classifyCampaignDiff` (`packages/core/src/campaign/diff.ts`):

| Tier | Classification | Fields | Runtime effect |
| --- | --- | --- | --- |
| **Tier 1** | `runtime` | `models`, `resources`, `parallelism`, `limits.{maxTurns, maxAttempts, maxDurationMs, maxSpendUsd, maxFailedAttempts}`, `live`, `teacherIntervalMs`, `git.{onChampion, branch, base}` | Preserves score comparability; applies on `next_attempt` (default) or `apply_now` (cancels only active worker turns, never Judge jobs). |
| **Tier 2** | `scope` | `editable_paths`, `name`, `objective` *(non-research)*, `thesis` *(non-research)*, `limits.{timeoutMs, memoryMb}`, `score.{minEffect, equivalenceBand, maxBlocks}`, `secondaryMetrics` *(non-hill_climb)*, `informationalMetrics`, `knowledge.{readableCollections, ownRunOnly, briefing, briefingItemIds}`, `extensions`, `requireRemotePush`, `maxRounds`, `research.{minDurationMs, noProgressCooldownMs, allowAgentProposedQuestions, outputKind}`, `device` *(research)* | Preserves score comparability; saves in one step without bumping `judgeEpoch`. |
| **Tier 3** | `judge` | `build`, `run`, `check`, `buildWatchPaths`, `checkWatchPaths`, `score.{metric, direction, scale, deterministic, target, targetOp}`, `secondaryMetrics` *(hill_climb)*, `goals`, `goalValidation`, `globalTriggerPaths`, `judge.{hidden, system1}`, `guards`, `cases`, `reviewPanel`, `device` *(code modes)*, `runtime`, `hillClimbJudgeTiming`, `topic`, `objective` *(research)*, `thesis` *(research)*, `questions`, `research.{targetGrade, questions}`, `seeds`, `base_ref` *(before attempts)* | Requires `runs:edit_judge` capability and `confirmComparabilityBreak: true` once attempts or a champion exist. Bumps `judgeEpoch`, refreshes the read-only Judge snapshot, and re-baselines cleanly. |
| **Tier 4** | `immutable` | `mode`, `repo`, `campaignId`, `repoId`, `knowledge.collectionId`, `base_ref` *(once attempts exist)* | Rejected in place; use **Clone as new run** to launch a new run with modified identity fields. |
