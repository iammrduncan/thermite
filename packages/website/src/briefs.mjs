import { readFileSync } from "node:fs";

const read = (path) => readFileSync(`../../${path}`, "utf8");
const examples = JSON.parse(read("examples/registry.json")).templates.map((item) => {
  const path = new URL(item.yamlUrl).pathname.slice(1);
  const yaml = read(path);
  return {
    ...item,
    yaml,
    base: path.slice(0, path.lastIndexOf("/")),
    device: yaml.match(/^device: (.+)$/m)?.[1] ?? "auto",
  };
});
const modes = { hill_climb: "Hill climb", goal: "Goal", research: "Research" };
// Editorial sketches. These are different from registry templates and measured studies.
const projectNotes = {
  spark: {
    need: "Use a staging cluster with an immutable copy of one complete batch, a trusted output and a record of billed resource time. Supply a replay script that captures the effective Spark configuration and a separate cost calculation.",
    steps: [
      "Run the original job more than once. Measure elapsed time from allocation to completion. Record the driver and worker charges and verify that the same rows appear each time, including duplicates.",
      "Try one configuration change first, such as the number of shuffle partitions. Replay the same data and compare the output before calculating the score. Treat a change in cluster size as a separate comparison.",
    ],
    worked:
      "At $36 per hour, 20 minutes costs $12. A 15-minute run at $54 per hour costs $13.50. For the same 600 GB, the faster job processes 44.4 GB per dollar compared with 50 for the original.",
  },
  ablation: {
    need: "Prepare a training script with one switch for the augmentation, an unchanged evaluation program and a dataset with a reserved test split. Fix the model revision, hardware class and compute budget for both variants.",
    steps: [
      "For each seed, start the two runs from the same initialization. Use identical preprocessing apart from the chosen augmentation. Alternate which variant runs first to reduce scheduling bias.",
      "Save one row per pair with both accuracies and GPU times. Calculate differences within pairs before estimating the interval. Record failed runs and apply a rule chosen in advance for incomplete pairs.",
    ],
    worked:
      "Suppose the required gain is 0.5 percentage points. An average gain of 0.8 with a lower bound of 0.2 still leaves too much uncertainty. Report the estimate and the interval.",
  },
  replicate: {
    need: "Choose a specific table row from the paper. Obtain the model weights or training recipe, the exact evaluation data, the scoring script and a way to record billed GPU time. List unavailable dependencies before estimating cost.",
    steps: [
      "Run a small slice to verify preprocessing, scoring units and expected output shape. Trace one example from input to score. Keep this diagnostic separate from the reported full evaluation.",
      "Reserve the remaining budget for the declared evaluation and any planned repeats. Log the actual hardware, library versions and deviations from the paper before comparing scores.",
    ],
    worked:
      "A reproduction falls inside the requested tolerance only after dropping long inputs that exceed memory. Report the reduced workload as a separate result and keep the original comparison open.",
  },
  local: {
    need: "Bring one GPU, fixed model weights and a local inference server with a repeatable request driver. Prepare short chat prompts and longer document prompts with fixed output lengths. Record the current context limit and available device memory.",
    steps: [
      "Warm the server, then replay the same request sequence. Record completed tokens, wall time, time to first token and peak memory for each prompt group. Save the baseline responses for quality checks.",
      "Change one setting at a time, starting with batch size. Restart the server between configurations if a cache survives requests. Repeat the mix at the same concurrency and include slow requests.",
    ],
    worked:
      "Doubling the batch raises throughput, but a long document now exceeds the memory ceiling. Keep the smaller batch for this workload and record the larger one as a candidate for a separate short-prompt test.",
  },
  leakage: {
    need: "Choose one model release and the exact score jump to investigate. Gather the old and new benchmark versions, training dataset manifests and release notes. Decide what would count as a duplicate, including near-identical rewordings.",
    steps: [
      "Build a timeline of dataset releases, collection dates and evaluation changes. For each reported score, identify the test split and scoring code actually used.",
      "For each suspected overlap, cite the source describing sample identity or collection. If record-level comparisons are unavailable, list the evidence that would resolve the uncertainty.",
    ],
    worked:
      "A dataset card says the new training set includes the benchmark’s source website. That establishes a shared source. You still need matching records or equivalent evidence to establish test-set leakage.",
  },
  proof: {
    need: "Prepare a small project in the chosen proof assistant. Pin the toolchain and dependencies. Write a statement saying that for every input list, the output contains the same number of occurrences of each value.",
    steps: [
      "Verify a known proof in the same environment, then check that the verifier rejects an unfinished proof. Record the exact theorem name and type to prevent a weaker claim from passing.",
      "Give the agent an editable proof file and access to approved lemmas. Rebuild the candidate in a clean environment and inspect the assumptions used by the resulting theorem.",
    ],
    worked:
      "For the input [3, 1, 3], an output of [1, 3] has the right distinct values but loses one occurrence. This counterexample explains why the theorem should count duplicates. A complete proof must cover every list.",
  },
  thesis: {
    need: "Start with a review question narrow enough to screen consistently. For example, compare daytime air temperatures on tree-lined and exposed streets in the same city during summer. Gather primary studies, their methods sections and any supplementary tables.",
    steps: [
      "Write a short screening rubric. Try it on a study with paired street sensors and one using satellite imagery. Record the reason for each inclusion or exclusion before expanding the search.",
      "Create one row per comparison with city, season, instrument height, local time, canopy measure and reported uncertainty. Attach the supporting quotation and page number. Look for studies that found little or no cooling.",
    ],
    worked:
      "A paper reports a cooler pavement surface under trees but never measures air temperature. Keep it in the background section. It cannot answer the street-level air temperature question directly.",
  },
  failure: {
    need: "Pick one disputed result and collect the original evaluation, the attempted replication and their dated configurations. Pin the benchmark revision and identify the exact score, unit and evaluation split on both sides.",
    steps: [
      "Make a side-by-side record of preprocessing, prompts, sampling, scoring and exclusions. Link each entry to its source. Distinguish a documented default from a setting explicitly recorded for the run.",
      "Find the first point at which the two protocols diverge. Rank the differences by how directly they could affect the metric and specify a one-variable comparison for each.",
    ],
    worked:
      "One evaluation removes empty answers before scoring and the other counts them as errors. Rescoring the same saved predictions both ways would isolate this difference without retraining a model.",
  },
  query: {
    need: "Bring a disposable database copy, a representative query trace and a driver that submits requests at a fixed rate. Preserve the starting schema, indexes and expected result sets. Choose a timeout policy and storage budget before measurement.",
    steps: [
      "Create the same starting snapshot for every trial. Apply proposed indexes during setup, then warm the database consistently. Check result contents and ordering wherever the application depends on order.",
      "Replay the original request timings. Record completions, timeouts and errors by query family, plus disk space used by each new index. Repeat with the original plan between candidate trials.",
    ],
    worked:
      "The p99 falls from 240 to 170 ms only because the replay driver discards timed-out requests. Restore the missing requests to the accounting and repeat the comparison before accepting the plan.",
  },
};
// Each template keeps the registry ID, name, mode and YAML. The examples below illustrate decisions.
const templateNotes = {
  "matmul-cpu": {
    audience: "Engineers",
    lead: "Can you multiply two matrices faster on one CPU without losing precision?",
    need: "Bring a C project with ¶src/matmul.c¶, a C compiler and a CPU runner. Your program needs a verification mode and a timed benchmark. The bundled onboarding sample uses JavaScript and has its own setup.",
    steps: [
      "Pick a fixed set of matrix sizes. Include one size that does not divide evenly into a typical block. Save reference products outside the editable file.",
      "Create the ¶build/¶ directory before compiling. Check that ¶./build/matmul --verify¶ catches a deliberately wrong product and that ¶--bench¶ reports ¶time_ms¶ and ¶max_abs_err¶.",
      "Record the original times on one machine. Allow changes to ¶src/matmul.c¶ only. Try a different loop order first, keeping the input generator and timing method fixed.",
    ],
    measure:
      "Minimize ¶time_ms¶ across repeated comparisons on the same CPU. The template sets ¶min_effect¶ to ¶0.02¶ and requires ¶max_abs_err¶ at or below ¶1e-5¶.",
    guard:
      "Check every output element against an independent reference. The source file is editable, so keep a separate correctness check outside it.",
    worked:
      "A candidate drops from 8.0 to 7.0 ms but reports a maximum error of 0.00003. That exceeds 0.00001. Reject it even though it finished a millisecond sooner.",
    output:
      "Keep the patch, compiler flags, CPU model, timings by matrix size and worst observed error.",
  },
  "rust-json-parser": {
    audience: "Engineers",
    lead: "Can a Rust parser process more JSON per second while preserving the behavior callers rely on?",
    need: "Bring a Cargo project with ¶src/parser.rs¶, a ¶bench_json¶ binary and release tests. Stage the dependencies on the CPU runner. Include escaped strings, nested arrays, malformed input and representative production sizes in the test corpus.",
    steps: [
      "Fix the input files and their order. Record the total bytes and expected parse results. Reserve a few difficult documents for independent validation.",
      "Run ¶cargo build --release¶ and ¶cargo test --release¶. Confirm the binary lands in the release directory under the configured ¶CARGO_TARGET_DIR¶. Update the cache location if necessary.",
      "Check that ¶bench_json --json¶ emits ¶throughput_mbs¶ for the full corpus. Keep the counter and fixtures outside ¶src/parser.rs¶. Let agents change how strings are borrowed or decoded.",
    ],
    measure:
      "Maximize parsed megabytes per second on the same CPU. Hold the byte count, build profile and input distribution constant between candidates.",
    guard:
      "Put correctness requirements in the test suite. The YAML names a throughput score but supplies no conformance corpus or separate memory limit.",
    worked:
      "A new parser accepts a malformed escape sequence that the reference rejects. Add that case to the release tests before crediting any speed gain.",
    output:
      "Save the parser change, corpus description, failing fixtures and throughput split by document size.",
  },
  "postgres-query-opt": {
    audience: "Backend engineers",
    lead: "Can a reporting query and its indexes cut p99 latency on PostgreSQL without changing a single output row?",
    need: "Bring a PostgreSQL snapshot database, editable ¶sql/report_query.sql¶ and ¶sql/indexes.sql¶ files, a Python benchmark driver ¶bench/run_bench.py¶, and an untouched exact-parity checker ¶bench/check_parity.py¶ on a CPU runner.",
    steps: [
      "Restore the same database snapshot for every trial and pin visible scales (¶10000¶ and ¶100000¶) plus a hidden validation scale (¶50000¶) outside agent-editable files.",
      "Verify that ¶bench/run_bench.py¶ warms the database consistently and writes latency, ¶shared_blks_read¶, and row hashes to ¶{out}/res.json¶, and that ¶bench/check_parity.py¶ fails nonzero whenever ¶row_mismatch_count¶ is nonzero.",
      "Save an HTTPS PAT in Setup › Git & Sync if you keep ¶git.on_champion: pr¶, then run ¶thermite run thermite.yaml --dry-run¶ before launching with the explicit ¶limits.max_spend_usd: 15¶ cap.",
    ],
    measure:
      "Minimize ¶p99_ms¶ (with ¶min_effect: 0.03¶) and track ¶shared_blks_read¶ across interleaved A/B + B/A timing blocks on the same CPU runner.",
    guard:
      "Require ¶row_mismatch_count == 0¶ across both visible and hidden scales. Keep the benchmark driver, reference row digests, and parity checker outside ¶editable_paths¶.",
    worked:
      "A rewritten JOIN drops ¶p99_ms¶ from 184 ms to 41 ms but drops NULL-group rows on the hidden scale (¶row_mismatch_count: 12¶). The guard rejects it immediately and never opens a PR.",
    output:
      "Keep the SQL and index diff, per-scale ¶p99_ms¶ and ¶shared_blks_read¶ measurements, parity check logs, and the verified Pull Request on ¶thermite/postgres-query-opt¶.",
  },
  "cuda-fp8-gemm": {
    audience: "AI labs",
    lead: "Can an FP8 matrix multiplication kernel meet a throughput target and still match a higher-precision reference?",
    need: "Use a CUDA runner with a GPU suited to the intended FP8 workload. Supply a configured CMake project, the ¶fp8_gemm¶ target, CTest cases and the smoke, accuracy and throughput programs named below.",
    steps: [
      "Fix the matrix shapes, layouts, scaling convention and reference precision. Benchmark the original kernel to check whether the 420 TFLOP/s target makes sense for this GPU.",
      "Prepare ¶build/¶ and confirm the cache paths are writable. Run the build and CTest, then check the smoke binary with the template’s 128 × 128 × 128 shape.",
      "Verify that the two JSON programs report ¶max_rel_err¶ and ¶tflops¶. Limit edits to ¶kernels/**¶ and ¶include/**¶. Keep the test inputs and reference implementation separate.",
    ],
    measure:
      "Require a successful compile and smoke test, maximum relative error of at most 0.001 and throughput of at least 420 TFLOP/s. Both numerical limits apply to the same candidate.",
    guard:
      "Check that the timing covers completed GPU work. Reject a result if the precision, shape or operation count changed during tuning.",
    worked:
      "A kernel at 430 TFLOP/s with relative error 0.0013 misses the accuracy goal. A 410 TFLOP/s kernel with error 0.0008 misses throughput. Neither clears both checks.",
    output:
      "Keep the build record, per-shape error and speed results, GPU model and the status of each goal.",
  },
  "llvm-pass-goal": {
    audience: "Compiler engineers",
    lead: "Can a change to LLVM’s loop vectorizer speed up a fixed set of programs without breaking compiler regression tests?",
    need: "Supply an LLVM source checkout, a configured Ninja build, ¶llvm-lit¶ and a CPU runner. Your repository must include ¶scripts/bench_ir.py¶, representative intermediate representation (IR) fixtures and a known-good compiler for comparison.",
    steps: [
      "Pin the LLVM revision, target CPU and compiler flags. Save the original ¶opt¶ binary separately so rebuilding the candidate cannot overwrite the baseline.",
      "Check ¶ninja -C build opt¶ and run the LoopVectorize tests against the original build. Verify that the test location in the template matches your checkout.",
      "Make the benchmark check program outputs and report ¶geomean_speedup¶ as a ratio. Keep the driver and fixtures fixed. Only files under ¶lib/Transforms/Vectorize/**¶ are editable.",
    ],
    measure:
      "The candidate must compile, pass the specified test suite and achieve a geometric mean speedup of at least 1.15× across the agreed fixtures.",
    guard:
      "Inspect individual slowdowns even when the aggregate passes. Add a separate limit for a critical workload if a regression there would block adoption.",
    worked:
      "A 1.17× aggregate clears the performance goal, but one failed vectorization test leaves the campaign goal unmet. Keep that test’s IR alongside the diff.",
    output:
      "Report the compiler revision, flags, test log, per-fixture ratios and aggregate speedup.",
  },
  "triton-flash-attn": {
    audience: "AI labs",
    lead: "Can a Triton attention kernel reduce the time for a forward and backward pass while preserving outputs and gradients?",
    need: "Use a CUDA runner and a Python environment with the project’s pinned Triton dependencies and pytest. Supply ¶kernels/flash_attn.py¶, a trusted attention implementation, tests and a timing script.",
    steps: [
      "Choose a fixed mix of sequence lengths, head sizes, masks and data types. Include a sequence length that leaves a partial block.",
      "Run ¶pytest tests/test_flash_attn.py -q¶. Cover both forward outputs and gradients using tolerances fixed before the run. Confirm the tests fail if a mask is ignored.",
      "Have ¶python bench/bench_flash.py --json¶ warm up the kernels, wait for GPU completion and emit ¶latency_ms¶ for both passes together. Restrict edits to the kernel file.",
    ],
    measure:
      "Minimize latency over repeated runs of the same workload. Use the same GPU and the same mix of shapes for the original and candidate kernels.",
    guard:
      "Numerical agreement depends on your tests. The YAML invokes pytest and specifies no separate tolerance. Inspect long and short sequences independently.",
    worked:
      "A larger tile lowers latency on long sequences but changes a gradient at the end of a partial block. The correctness test should prevent that candidate from winning.",
    output:
      "Return the kernel diff, environment versions, per-shape latency and maximum output and gradient differences.",
  },
  "kv-cache-survey": {
    audience: "AI researchers",
    lead: "Does keeping a few attention tokens at higher precision protect recall when most of the key cache uses two bits?",
    need: "Collect primary papers, evaluation tables and implementation notes for long-context key and value (KV) cache quantization. Look for comparisons at 128k tokens that identify the model, task and full-precision baseline.",
    steps: [
      "State exactly what “99% recall” means for the review. Specify whether the number is an absolute score or a fraction of the original model’s score.",
      "Add starting sources to the campaign briefing. Record the key and value bit widths, grouping, residual precision and number of higher-precision sink tokens for each method.",
      "Group comparable runs by model, context length and evaluation task. Extract recall, perplexity drift and decoding latency separately, with a quotation and table location for each value.",
    ],
    measure:
      "The template asks how many FP8 sink tokens prevent a collapse in perplexity. Look for controlled comparisons that vary the token count. Evaluate the recall thesis separately.",
    guard:
      "Do not infer 128k performance from a shorter evaluation or treat a perplexity result as a recall measurement. Leave unsupported cells empty.",
    worked:
      "A study reports stable perplexity at 128k but measures recall only at 32k. Use it for the perplexity discussion and leave the 128k recall claim unresolved.",
    output:
      "Return a cited comparison table, the best-supported range of sink-token counts and the controlled experiment needed to close any gap.",
  },
  "rag-eval-synthesis": {
    audience: "Data scientists",
    lead: "When does combining keyword and dense retrieval improve search quality enough to justify an extra reranking pass?",
    need: "Gather primary evaluations on technical documentation with relevance judgments, retrieval settings and latency measurements. The template proposes combining BM25 and dense results through reciprocal rank fusion (RRF), then reranking the top 20.",
    steps: [
      "Define the dense baseline, the corpus version and the p95 latency budget. Decide in advance whether the proposed 4% change in ¶nDCG@10¶ is relative or measured in points.",
      "Attach the evaluation sources. Record the fusion parameter ¶k¶, candidate pool size, reranker size, hardware and query mix for each comparison. Keep ¶k¶ separate from the number of documents reranked.",
      "Compare rows that vary one choice at a time. Extract recall, ranking quality and end-to-end p95 latency with citations. Mark missing latency measurements explicitly.",
    ],
    measure:
      "Assess how recall changes with the fusion parameter. Evaluate the separate thesis about top-ten ranking quality only where the dense baseline and evaluation conditions match.",
    guard:
      "An improvement in recall alone cannot establish a gain in ¶nDCG@10¶. A paper timing only the reranker cannot establish the full search latency.",
    worked:
      "If ranking quality improves but the study omits retrieval time, the quality result can enter the table. Whether the method fits the p95 budget remains open.",
    output:
      "Produce a cited trade-off table and a shortlist of configurations for a local replay on the target corpus.",
  },
};
const projects = [
  [
    "spark",
    "hill_climb",
    "Enterprises",
    "More Apache Spark work per dollar",
    "Can a different shuffle strategy process more of the nightly batch per compute dollar?",
    "Replay a fixed 600 GB input on a test cluster. Let agents change the partition count and adaptive execution settings. Keep the input, job logic and billing record outside their control.",
    "Maximize validated input GB divided by total compute dollars. Include driver and worker time, startup and retries. Compare repeated, interleaved runs under the same pricing schedule.",
    "Reject a changed output or a runtime over 25 minutes. Count the original input once, even when a retry reads it again.",
    "Show the winning configuration, output check, runtime and cost per job. The team supplies the replay and billing adapters.",
  ],
  [
    "ablation",
    "goal",
    "AI labs",
    "Test a training hypothesis",
    "Does removing one augmentation improve held-out accuracy on a fixed training budget?",
    "Freeze the dataset split, training steps and five paired seeds. Declare the effect size and uncertainty rule before running either variant. Keep test labels with the evaluator.",
    "Compare the two variants on the same seeds. Require the lower confidence bound on the accuracy difference to exceed the predeclared margin and check GPU time.",
    "If uncertainty spans the margin, report an inconclusive test. A win on a single seed cannot satisfy this goal.",
    "Return the paired measurements, training cost and evaluation script. A pass supports this hypothesis under these conditions.",
  ],
  [
    "replicate",
    "goal",
    "Neo labs",
    "Reproduce a published result",
    "Can a small lab reproduce a paper’s result within a fixed GPU budget?",
    "Pin the paper version, model, evaluation set and environment. Provide a permitted implementation and choose a tolerance for the reported metric before starting.",
    "Run the reproduction on the declared hardware. Check the evaluation split, metric tolerance and total GPU hours separately.",
    "Record which check failed if a substituted model changes the comparison or the budget runs out.",
    "Package the environment, raw scores and unresolved differences for another lab to rerun.",
  ],
  [
    "local",
    "hill_climb",
    "Local AI",
    "Speed up a model on one GPU",
    "Which batch size and cache settings give the most tokens per second on the card you own?",
    "Fix the model weights, hardware and prompt distribution. Allow changes to inference settings. Measure after the same warm-up each time.",
    "Maximize decoded tokens per second across repeated requests with a held-out set of short and long prompts.",
    "Require the quality check, first-token latency limit and memory ceiling to pass. A shorter generated answer earns no credit.",
    "Keep the configuration, device details and measurements by prompt length.",
  ],
  [
    "leakage",
    "research",
    "Data scientists",
    "Investigate a suspicious accuracy gain",
    "Could overlap between training and test data explain a reported improvement?",
    "Collect versioned dataset cards, split definitions and the original evaluations. Write down alternative explanations before comparing sources.",
    "Trace each split to its source. Separate direct evidence of overlap from missing documentation and from changes to the metric.",
    "A citation about a different dataset version cannot establish leakage here. Mark unresolved comparisons explicitly.",
    "Return a source table and a proposed rerun with deduplicated splits. The rerun needs a separate experiment.",
  ],
  [
    "proof",
    "goal",
    "Engineers",
    "Prove a sorting property",
    "Can a proof checker verify that a sorting function preserves every input element, including duplicates?",
    "Supply a pinned proof checker and a fixed theorem about the input and output multisets. Only the proof body can change.",
    "Run the independent verifier, check the exact theorem signature and inspect its assumptions against the approved list.",
    "Reject proof holes, new axioms, edited statements and unchecked dependencies. Passing example tests alone cannot establish the theorem.",
    "Keep the proof file and verifier output for review. This property alone says nothing about sorted order.",
  ],
  [
    "thesis",
    "research",
    "Graduate researchers",
    "Build a thesis literature review",
    "When do published results support the claim that urban tree cover reduces daytime heat?",
    "Define the cities, time period, inclusion rules and primary studies. Separate satellite surface readings from air temperatures measured at street level.",
    "Trace each claim to an archived quotation. Record the measurement, study design and confounders. Seek contradictory results and null findings.",
    "Flag incompatible measurements and missing controls. Keep observational associations separate from causal conclusions.",
    "Give the author a cited evidence table, disagreements and questions for a follow-up study. The author evaluates the argument.",
  ],
  [
    "failure",
    "research",
    "AI labs",
    "Investigate a failed replication",
    "Which differences between two evaluation protocols could explain a gap in reported scores?",
    "Collect original papers, appendix revisions and implementation notes for both protocols.",
    "Trace each claim about preprocessing, sampling and scoring to primary evidence. Note conflicting versions and missing detail.",
    "Keep plausible explanations separate from observed differences. A proposed cause still needs a controlled test.",
    "Prepare a cited comparison and a short list of variables for the next ablation.",
  ],
  [
    "query",
    "hill_climb",
    "Engineers",
    "Reduce tail latency",
    "Can a different query plan bring down the slowest requests without changing their results?",
    "Replay a fixed request distribution against a read-only snapshot. Expose query text and index choices to agents. Keep the validation queries hidden.",
    "Minimize p99 latency at a fixed arrival rate across paired replays. Include timeouts in the result.",
    "Check full outputs, error rate and storage use. A plan that drops work or exceeds the index budget fails.",
    "Record the query plan, timing distribution and storage delta for review.",
  ],
].map(([id, mode, audience, title, lead, setup, measure, guard, output]) => {
  const { need, steps, worked } = projectNotes[id];
  return {
    id,
    mode,
    audience,
    title,
    lead,
    need,
    steps: [setup, ...steps],
    measure,
    guard,
    worked,
    output,
  };
});
const templates = examples.map((item) => ({
  id: item.id,
  mode: item.mode,
  title: item.name,
  item,
  ...templateNotes[item.id],
}));
const briefs = [...projects, ...templates].map((p) => {
  const research = p.mode === "research";
  const sections = [
    ["What you need", p.need],
    [
      research ? "Set up the review" : "Set up the experiment",
      p.steps.map((s, i) => `${i + 1}. ${s}`).join("\n"),
    ],
    [research ? "Evaluate the evidence" : "How to judge the result", p.measure, p.guard],
    ["Illustrative example", p.worked],
    ["What to keep", p.output],
  ];
  if (p.item) {
    const context = research
      ? "Adapt the question and supply your starting sources."
      : "Adapt the paths and commands to your repository and runner.";
    sections.push([
      "Campaign YAML",
      context +
        " Save the file as ¶thermite.yaml¶. With the CLI connected to Control, run ¶thermite run thermite.yaml --dry-run¶ to check the configuration before starting a run.",
      `~yaml\n${p.item.yaml}`,
    ]);
  }
  return {
    ...p,
    sections,
    key: `examples/${p.id}`,
    path: `/examples/${p.id}/`,
    group: "Examples",
    keywords: [
      p.id,
      p.audience,
      modes[p.mode],
      p.item?.tags.join(" "),
      p.item ? "YAML template" : "brief only",
      ...sections.flat(),
    ].join(" "),
  };
});

export const filename = (p) => `${p.path.slice(0, -1)}.md`;
export function markdown(p) {
  return `${[
    `# ${p.title}`,
    p.lead,
    ...p.sections.flatMap(([heading, ...blocks]) => [
      `## ${heading}`,
      ...blocks.map((b) =>
        b.startsWith("~") ? `\`\`\`${b.slice(1).trimEnd()}\n\`\`\`` : b.replaceAll("¶", "`"),
      ),
    ]),
  ].join("\n\n")}\n`;
}
export { briefs, examples, modes, projects };
