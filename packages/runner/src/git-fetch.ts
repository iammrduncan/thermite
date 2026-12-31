import { spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";

type F1 = { repoUrl: string; commitRef: string; jobToken: string; targetDir: string };
export type FetchCommitOptions = Readonly<F1 & { signal?: AbortSignal }>;
export type FetchCommitResult = Readonly<{ commitSha: string }>;

export const GIT_SAFE_ARGS = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.sshCommand=false",
  "-c",
  "protocol.ext.allow=never",
  "-c",
  "filter.lfs.smudge=",
  "-c",
  "filter.lfs.process=",
  "-c",
  "core.autocrlf=false",
] as const;

const SHA_RE = /^[0-9a-f]{40}$/i;
const AUTH_HEADER_RE = /Authorization:\s*Bearer\s+\S+/gi;
const clean = (s: string, t: string) => {
  const scrubbed = s.replace(AUTH_HEADER_RE, "Authorization: Bearer [redacted]");
  return t ? scrubbed.replaceAll(t, "[redacted]") : scrubbed;
};

export function buildGitFetchEnv(
  jobToken?: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (
      k === "GIT_CONFIG" ||
      k === "GIT_CONFIG_PARAMETERS" ||
      k === "GIT_CONFIG_COUNT" ||
      k.startsWith("GIT_CONFIG_KEY_") ||
      k.startsWith("GIT_CONFIG_VALUE_")
    ) {
      continue;
    }
    if (v !== undefined) env[k] = v;
  }
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_CONFIG_GLOBAL = "/dev/null";
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_ATTR_NOSYSTEM = "1";
  env.GCM_INTERACTIVE = "never";
  if (jobToken) {
    env.GIT_CONFIG_COUNT = "1";
    env.GIT_CONFIG_KEY_0 = "http.extraHeader";
    env.GIT_CONFIG_VALUE_0 = `Authorization: Bearer ${jobToken}`;
  }
  return env;
}

function git(
  args: readonly string[],
  cwd: string,
  tok: string,
  sig?: AbortSignal,
  withAuth = false,
) {
  return new Promise<string>((resolve, reject) => {
    if (sig?.aborted) return reject(new Error("git fetch aborted"));
    const env = buildGitFetchEnv(withAuth ? tok : undefined);
    const child = spawn("git", [...GIT_SAFE_ARGS, ...args], {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      env,
    });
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
  if (/[\r\n]/.test(tok)) throw new Error("Invalid jobToken for commit fetch");
  await mkdir(dir, { recursive: true });
  await git(["init", "-q"], dir, tok, sig, false);
  await git(["fetch", "--depth=1", "--no-tags", url, ref], dir, tok, sig, true);
  await git(["checkout", "-q", "--detach", "FETCH_HEAD"], dir, tok, sig, false);
  const commitSha = (await git(["rev-parse", "HEAD"], dir, tok, sig, false)).trim();
  if (SHA_RE.test(ref) && commitSha.toLowerCase() !== ref.toLowerCase()) {
    throw new Error(`Fetched commit ${commitSha} does not match expected ${ref}`);
  }
  return { commitSha };
}
