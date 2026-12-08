# Statistical Benchmark Rigor

Use this reference guide when designing, analyzing, or auditing performance experiments and numerical evaluations. Measurements belong exclusively to the judge harness; never substitute estimates or unverified single-shot runs for paired observations.

## 1. Baseline A/A Noise Calibration
- Before evaluating small candidate improvements, measure the baseline against itself (A/A) across repeated blocks to characterize run-to-run variance, clock boost drift, and background jitter.
- Treat any observed delta smaller than the empirical A/A noise floor or configured `min_effect` as indistinguishable from noise.
- Record hardware state alongside timings: GPU/CPU clocks, thermal throttling, active power cap, and memory pressure.

## 2. Interleaved Paired A/B and B/A Design
- Run warmup iterations outside the timed window to populate instruction caches, JIT/CUDA module caches, and allocator pools.
- Interleave baseline (`A`) and candidate (`B`) measurements in paired blocks (`A, B, B, A`) rather than running all `A` trials followed by all `B` trials; interleaving cancels monotonic thermal or background load drift.
- Keep input tensors, random seeds, thread pinning, and problem sizes identical within every paired block.

## 3. Robust Estimators & Confidence Intervals
- Summarize paired ratios or paired differences with median/trimmed mean plus bootstrap or Wilcoxon confidence intervals rather than relying solely on a single minimum or raw arithmetic mean.
- Never discard slow outliers blindly; inspect whether outliers correlate with garbage collection, allocator growth, frequency throttling, or tail-latency regressions.
- Reject sentinel values (`0`, `-1`, `NaN`, `Infinity`) immediately as invalid measurements rather than numeric scores.

## 4. Guard Separation & Overfitting Prevention
- Keep primary objective metrics (latency, throughput, loss) strictly separate from hard correctness and quality guards (unit tests, numerical error tolerances, memory limits).
- A faster candidate that violates any correctness guard is a failed candidate, never a promotion.
- Re-measure apparent champions on fresh trials before finalizing promotion, and never tune specifically to leaked held-out verification cases.

## 5. Reproducible Reporting
- Cite exact commit SHAs, compiler flags, input shapes, sample counts (`n`), point estimate, confidence interval, and p-value or effect ratio for every claim.
- Distinguish clearly between infrastructure failures (timeouts, OOM, lost runner leases) and genuine algorithmic regressions.
