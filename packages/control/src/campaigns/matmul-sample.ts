import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { ThermiteError } from "@thermite/core/errors";

const execFileP = promisify(execFile);
const ID_RE = /^[a-zA-Z0-9._-]+$/;
const G1 = ["core.fsmonitor=false", "core.hooksPath=/dev/null", "core.sshCommand=false"];
const GSAFE = [...G1, "protocol.ext.allow=never"].flatMap((c) => ["-c", c]);

export const MATMUL_CPU_SAMPLE_YAML = `name: matmul-cpu
mode: hill_climb
device: cpu
editable_paths: ["src/matmul.mjs"]
run: node bench.mjs --size {size} --out {out}/res.json
check: node check.mjs {out}/res.json
cases:
  small: { size: 32 }
  large: { size: 64 }
  held: { size: 48, hidden: true }
score: { metric: time_ms, direction: min }
git: { onChampion: push, branch: thermite/matmul-cpu }
live: false`;

const BASELINE_KERNEL = `// Naive i-j-k square matrix multiplication baseline (worker-editable).
export function matmul(a, b, n) {
  const c = new Float64Array(n * n);
  for (let i = 0; i < n; i += 1) for (let j = 0; j < n; j += 1) for (let k = 0; k < n; k += 1) c[i * n + j] += a[i * n + k] * b[k * n + j];
  return c;
}
`;

export const MATMUL_CPU_OPTIMIZED_KERNEL = `// Cache-friendly i-k-j flat-row square matrix multiplication kernel.
export function matmul(a, b, n) {
  const c = new Float64Array(n * n);
  for (let i = 0; i < n; i += 1) {
    const r = i * n;
    for (let k = 0; k < n; k += 1) {
      const aik = a[r + k]; if (aik === 0) continue;
      const br = k * n; let j = 0;
      for (; j + 3 < n; j += 4) { c[r + j] += aik * b[br + j]; c[r + j + 1] += aik * b[br + j + 1]; c[r + j + 2] += aik * b[br + j + 2]; c[r + j + 3] += aik * b[br + j + 3]; }
      for (; j < n; j += 1) c[r + j] += aik * b[br + j];
    }
  }
  return c;
}
`;

const BENCH_SCRIPT = `import fs from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
const args = process.argv.slice(2);
const arg = (k, d) => { const i = args.indexOf(k); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const [n, out] = [Number(arg("--size", "64")), arg("--out", "")];
const wd = arg("--workdir", process.env.THERMITE_WORKDIR || process.cwd());
const kp = path.resolve(arg("--kernel", process.env.THERMITE_KERNEL || path.join(wd, "src/matmul.mjs")));
const iters = Number(arg("--iters", n <= 32 ? "64" : n <= 48 ? "24" : "16"));
const makeM = (sz, seed) => { const m = new Float64Array(sz * sz); for (let i = 0, s = seed >>> 0; i < m.length; i += 1) { s = (Math.imul(1664525, s) + 1013904223) >>> 0; m[i] = (s / 0xffffffff) * 2 - 1; } return m; };
const ref = (a, b, sz) => { const c = new Float64Array(sz * sz); for (let i = 0; i < sz; i += 1) for (let k = 0; k < sz; k += 1) for (let j = 0; j < sz; j += 1) c[i * sz + j] += a[i * sz + k] * b[k * sz + j]; return c; };
const { matmul } = await import(\`\${pathToFileURL(kp).href}?t=\${Date.now()}\`);
const [a, b] = [makeM(n, 0x12345678 ^ n), makeM(n, 0x87654321 ^ (n * 31))];
const [exp, got] = [ref(a, b, n), matmul(a, b, n)];
let [maxErr, ok] = [0, Boolean(got && got.length === exp.length)];
for (let i = 0; ok && i < exp.length; i += 1) { const d = Math.abs(got[i] - exp[i]); if (!Number.isFinite(d)) { ok = false; maxErr = Infinity; } else if (d > maxErr) maxErr = d; }
if (maxErr > 1e-9) ok = false;
const save = async (o) => { if (!out) return; await fs.mkdir(path.dirname(out), { recursive: true }); await fs.writeFile(out, JSON.stringify(o, null, 2), "utf8"); };
if (!ok) { await save({ time_ms: 0, gflops: 0, correct: false, max_err: maxErr, size: n }); console.log(JSON.stringify({ time_ms: 0, gflops: 0, correct: false })); process.exit(1); }
for (let w = 0; w < 4; w += 1) matmul(a, b, n);
const t0 = performance.now(); for (let r = 0; r < iters; r += 1) matmul(a, b, n);
const time_ms = Number((Math.max(performance.now() - t0, 1e-3) / iters).toFixed(4));
const gflops = Number(((2 * n * n * n) / (time_ms * 1e6)).toFixed(4));
await save({ time_ms, gflops, correct: true, max_err: maxErr, size: n, iters });
console.log(JSON.stringify({ time_ms, gflops, correct: true }));
`;
const CHECK_SCRIPT = `import fs from "node:fs/promises";
const f = process.argv[2]; if (!f) process.exit(1);
const d = JSON.parse(await fs.readFile(f, "utf8"));
const ok = Boolean(d?.correct === true && Number.isFinite(d.time_ms) && d.time_ms > 0 && Number.isFinite(d.gflops) && d.gflops > 0 && (d.max_err === undefined || d.max_err <= 1e-9));
console.log(JSON.stringify({ time_ms: d?.time_ms ?? 0, gflops: d?.gflops ?? 0, correct: ok }));
if (!ok) process.exit(1);
`;
export const MATMUL_CPU_JUDGE_FILES: Readonly<Record<string, string>> = Object.freeze({
  "bench.mjs": BENCH_SCRIPT,
  "check.mjs": CHECK_SCRIPT,
});
export const MATMUL_CPU_FILES: Readonly<Record<string, string>> = Object.freeze({
  "src/matmul.mjs": BASELINE_KERNEL,
  ...MATMUL_CPU_JUDGE_FILES,
});
const README =
  "# matmul-cpu\n\nPre-bundled Thermite hill-climb sample. Optimize `src/matmul.mjs` to minimize `time_ms`.\n";
const ID_A = { GIT_AUTHOR_NAME: "Thermite", GIT_AUTHOR_EMAIL: "thermite@local" };
const ID_ENV = { ...ID_A, GIT_COMMITTER_NAME: "Thermite", GIT_COMMITTER_EMAIL: "thermite@local" };
const git = async (
  args: readonly string[],
  cwd?: string,
  env?: Readonly<Record<string, string>>,
) => {
  const opts = { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...env }, timeout: 30_000 };
  return (await execFileP("git", [...GSAFE, ...args], opts)).stdout.trim();
};
export async function createMatmulSampleBareRepo(reposDir: string, repoId = "matmul-cpu") {
  if (!ID_RE.test(repoId) || repoId.includes("..") || repoId === ".")
    throw new ThermiteError("VALIDATION_ERROR", `Invalid sample repoId: "${repoId}".`);
  const [baseDir, bareRepoPath] = [path.resolve(reposDir), path.resolve(reposDir, `${repoId}.git`)];
  const rel = path.relative(baseDir, bareRepoPath);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel))
    throw new ThermiteError("VALIDATION_ERROR", "Sample repo escapes reposDir.");
  await fs.mkdir(baseDir, { recursive: true });
  await fs.rm(bareRepoPath, { recursive: true, force: true });
  await git(["init", "--bare", "--initial-branch=main", bareRepoPath]);
  const stage = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-matmul-seed-"));
  try {
    await git(["init", "--initial-branch=main"], stage);
    await fs.mkdir(path.join(stage, "src"), { recursive: true });
    await fs.writeFile(path.join(stage, "README.md"), README, "utf8");
    await fs.writeFile(path.join(stage, "src/matmul.mjs"), BASELINE_KERNEL, "utf8");
    await fs.writeFile(path.join(stage, "thermite.yaml"), `${MATMUL_CPU_SAMPLE_YAML}\n`, "utf8");
    await git(["add", "README.md", "src/matmul.mjs", "thermite.yaml"], stage);
    await git(["commit", "-m", "Initial matmul-cpu baseline"], stage, ID_ENV);
    await git(["push", bareRepoPath, "HEAD:refs/heads/main"], stage);
    const initialCommit = await git(["--git-dir", bareRepoPath, "rev-parse", "refs/heads/main"]);
    return { repoId, bareRepoPath, initialCommit };
  } finally {
    await fs.rm(stage, { recursive: true, force: true });
  }
}
