import { spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";

type F1 = { repoUrl: string; commitRef: string; jobToken: string; targetDir: string };
export type FetchCommitOptions = Readonly<F1 & { signal?: AbortSignal }>;
export type FetchCommitResult = Readonly<{ commitSha: string }>;

const SHA_RE = /^[0-9a-f]{40}$/i;
const clean = (s: string, t: string) => (t ? s.replaceAll(t, "[redacted]") : s);

function git(args: readonly string[], cwd: string, tok: string, sig?: AbortSignal) {
  return new Promise<string>((resolve, reject) => {
    if (sig?.aborted) return reject(new Error("git fetch aborted"));
    const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1" };
    const child = spawn("git", [...args], { cwd, stdio: ["ignore", "pipe", "pipe"], env });
    const [out, err]: [Buffer[], Buffer[]] = [[], []];
    child.stdout.on("data", (d: Buffer) => out.push(d));
    child.stderr.on("data", (d: Buffer) => err.push(d));
    const abort = () => child.kill("SIGTERM");
    sig?.addEventListener("abort", abort, { once: true });
    const off = () => sig?.removeEventListener("abort", abort);
    child.on("error", (e) => {
      off();
      reject(new Error(`git failed: ${clean(e.message, tok)}`));
    });
    child.on("close", (code, s) => {
      off();
      if (sig?.aborted) return reject(new Error("git fetch aborted"));
      if (code !== 0) {
        const msg = clean(Buffer.concat(err).toString("utf8").trim(), tok);
        return reject(new Error(`git exited ${code ?? s ?? "unknown"}: ${msg || "failed"}`));
      }
      resolve(Buffer.concat(out).toString("utf8"));
    });
  });
}

export async function fetchCommitFromControl(opts: FetchCommitOptions): Promise<FetchCommitResult> {
  const { repoUrl: url, commitRef: ref, jobToken: tok, targetDir: dir, signal: sig } = opts;
  if (!url || url.startsWith("-")) throw new Error("Invalid repoUrl for commit fetch");
  if (!ref || ref.startsWith("-")) throw new Error("Invalid commitRef");
  if (!tok) throw new Error("Missing jobToken for commit fetch");
  await mkdir(dir, { recursive: true });
  await git(["init", "-q"], dir, tok, sig);
  const hdr = `http.extraHeader=Authorization: Bearer ${tok}`;
  await git(["-c", hdr, "fetch", "--depth=1", "--no-tags", url, ref], dir, tok, sig);
  await git(["checkout", "-q", "--detach", "FETCH_HEAD"], dir, tok, sig);
  const commitSha = (await git(["rev-parse", "HEAD"], dir, tok, sig)).trim();
  if (SHA_RE.test(ref) && commitSha.toLowerCase() !== ref.toLowerCase()) {
    throw new Error(`Fetched commit ${commitSha} does not match expected ${ref}`);
  }
  return { commitSha };
}
