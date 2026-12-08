# CUDA & PTX Kernel Optimization Checklist

Use this checklist as static reference material when proposing or reviewing CUDA C++ and inline PTX kernel optimizations. Always verify every change against measured hardware timings and numerical equivalence guards.

## 1. Memory Coalescing & Global Bandwidth
- Align consecutive threads (`laneId = threadIdx.x & 31`) to contiguous 128-byte cache-line accesses (`float4` / `int4` vectorized loads and stores where alignment holds).
- Avoid strided global accesses across rows or channels; transpose through shared memory tiles when converting between row-major and column-major layouts.
- Prefer read-only cache loads (`__ldg` or `const __restrict__`) for broadcast weights and invariant lookup tables.
- Audit uncoalesced global stores on boundary tiles; guard tail threads with predicated bounds checks without diverging the warp unnecessarily.

## 2. Shared Memory Layout & Bank Conflicts
- Shared memory has 32 banks of 4-byte words; pad 2D tiles (for example `tile[BK][BN + 1]` or XOR swizzling) so column reads across a warp hit 32 distinct banks.
- When issuing `ldmatrix` / `cp.async`, confirm 16-byte alignment on both global source and shared destination pointers.
- Reuse shared memory buffers across pipeline stages using double- or multi-buffering (`N >= 2` stages) only when occupancy does not collapse below latency-hiding needs.

## 3. Occupancy, Registers & Warp Scheduling
- Inspect `ptxas --verbose` register counts, local memory spills (`lmem`), and shared memory usage per CTA before assuming a wider tile is faster.
- Any non-zero register spill to local memory on an inner loop is almost always a regression; reduce live accumulator footprint or tune `__launch_bounds__(maxThreadsPerBlock, minBlocksPerMultiprocessor)`.
- Keep block sizes a multiple of 32 (typically 128 or 256 threads) so warps fill SM sub-partitions evenly.

## 4. Tensor Cores, Warp Specialization & Pipelining
- Match MMA tile shapes (`mma.sync.aligned.m16n8k16` / `wgmma`) to data type precision (`fp16`, `bf16`, `fp8`, `tf32`) and accumulate in `fp32` when required by accuracy guards.
- Overlap global-to-shared async copies (`cp.async.cg.shared.global`) with register-level MMA compute; place `cp.async.wait_group` with the smallest stage dependency needed.
- On Hopper+ architectures, separate producer (TMA / `cp.async`) and consumer (MMA / epilogue) warps only when CTA count and register reallocation (`setmaxnreg`) yield measured throughput gains.

## 5. Correctness & Verification Discipline
- Never relax NaN, Inf, or relative/absolute tolerance checks (`max_abs_err`, `rel_l2`) to chase speed.
- Test edge problem sizes: non-multiples of tile dimensions, small batch sizes (`M = 1, 7, 33`), and stride/alignment boundaries.
- Report exact measured metrics (`ms`, `TFLOP/s`, `GB/s`) from the judge harness rather than theoretical roofline estimates.
