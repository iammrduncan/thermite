import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  type CampaignCase,
  type CampaignManifest,
  CampaignManifestSchema as CoreCampaignManifestSchema,
  parseCampaignYaml as coreParseCampaignYaml,
  type ParsedCampaignResult,
} from "@thermite/core/campaign";
import { ThermiteError } from "@thermite/core/errors";
import { validateSafeRepoUrl } from "@thermite/core/git";

export * from "@thermite/core/campaign";

export const CampaignManifestSchema = CoreCampaignManifestSchema.superRefine((m, ctx) => {
  if (m.repo) {
    const check = validateSafeRepoUrl(m.repo);
    if (!check.ok) {
      ctx.addIssue({ code: "custom", path: ["repo"], message: check.error });
    }
  }
  const hiddenRepoUrl = m.judge?.hidden?.repo?.url;
  if (hiddenRepoUrl) {
    const check = validateSafeRepoUrl(hiddenRepoUrl);
    if (!check.ok) {
      ctx.addIssue({
        code: "custom",
        path: ["judge", "hidden", "repo", "url"],
        message: check.error,
      });
    }
  }
});

export function parseCampaignYaml(
  yaml: string,
  opts?: Readonly<{ strict?: boolean }>,
): ParsedCampaignResult {
  const parsed = coreParseCampaignYaml(yaml, opts);
  const errors = [...parsed.errors];
  const repo = parsed.manifest?.repo;
  if (repo) {
    const check = validateSafeRepoUrl(repo);
    if (!check.ok) errors.unshift(check.error);
  }
  const hiddenRepoUrl = parsed.manifest?.judge?.hidden?.repo?.url;
  if (hiddenRepoUrl) {
    const check = validateSafeRepoUrl(hiddenRepoUrl);
    if (!check.ok) errors.unshift(`judge.hidden.repo.url: ${check.error}`);
  }
  if (errors.length > parsed.errors.length) {
    return {
      valid: false,
      mode: parsed.mode,
      errors,
      warnings: [],
    };
  }
  return parsed;
}

const execFileP = promisify(execFile);
export const MAX_SNAPSHOT_DOCKERFILE_BYTES = 64 * 1024;
const GIT_SAFE_ARGS = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.sshCommand=false",
  "-c",
  "protocol.ext.allow=never",
] as const;

type R<T> = Readonly<T>;
type S = string;

type H1 = {
  runnerRamBytes?: number;
  baselineMs?: number;
  overrides?: R<{ memoryMb?: number; timeoutMs?: number }>;
};
export type HostProportionalLimitsInput = R<H1>;
export type HostProportionalLimits = R<{ memoryMb: number; timeoutMs: number }>;
type Opt1 = {
  snapshotRoot: S;
  judgeFiles?: R<Record<S, S>>;
  forbiddenRoots?: readonly S[];
  dockerfileBytes?: S;
  repoBarePath?: S;
  repoRef?: S;
  readRepoFile?: (relPath: S) => Promise<S | null>;
};
export type CreateJudgeSnapshotOptions = R<Opt1>;
type J1 = {
  snapshotId: S;
  digest: S;
  dir: S;
  manifest: CampaignManifest;
  dockerfileBytes?: S;
};
type J2 = { hiddenCases: R<Record<S, CampaignCase>>; visibleCases: R<Record<S, CampaignCase>> };
export type JudgeSnapshot = R<J1 & J2 & { cleanup: () => Promise<void> }>;

export function computeHostProportionalLimits(i: HostProportionalLimitsInput = {}) {
  const ram = Math.max(256, Math.floor(((i.runnerRamBytes ?? os.totalmem()) * 0.75) / 1048576));
  const bm = i.baselineMs;
  const tm = bm !== undefined ? Math.min(3_600_000, Math.max(10_000, Math.round(bm * 5))) : 600_000;
  const [mo, to] = [i.overrides?.memoryMb, i.overrides?.timeoutMs];
  const memoryMb = mo !== undefined ? Math.round(mo) : ram;
  const timeoutMs = to !== undefined ? Math.round(to) : tm;
  return { memoryMb, timeoutMs } satisfies HostProportionalLimits;
}

const isIn = (r: S, t: S) => {
  const rel = path.relative(r, t);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};
async function realOrVirt(p: S): Promise<S> {
  const [abs, tail] = [path.resolve(p), [] as S[]];
  for (let cur = abs; ; cur = path.dirname(cur)) {
    const real = await fs.realpath(cur).catch(() => "");
    if (real) return tail.length ? path.join(real, ...tail.reverse()) : real;
    if (path.dirname(cur) === cur) return abs;
    tail.push(path.basename(cur));
  }
}
async function unlock(dir: S): Promise<void> {
  await fs.chmod(dir, 0o700).catch(() => undefined);
  for (const e of await fs.readdir(dir, { withFileTypes: true }).catch(() => []))
    await (e.isDirectory()
      ? unlock(path.join(dir, e.name))
      : fs.chmod(path.join(dir, e.name), 0o600).catch(() => undefined));
}
async function readFileFromBareRepo(barePath: S, ref: S, relPath: S): Promise<S | null> {
  const cleanRef = ref.trim() || "HEAD";
  const cleanRel = relPath.replaceAll("\\", "/").replace(/^(?:\.\/)+/, "");
  if (
    !cleanRef ||
    cleanRef.startsWith("-") ||
    cleanRef.includes("\0") ||
    !cleanRel ||
    cleanRel.startsWith("/") ||
    cleanRel.includes("\0") ||
    cleanRel.split("/").includes("..")
  ) {
    throw new ThermiteError(
      "VALIDATION_ERROR",
      `Invalid repo ref or Dockerfile path: "${cleanRef}:${relPath}".`,
    );
  }
  try {
    const res = await execFileP(
      "git",
      [...GIT_SAFE_ARGS, "--git-dir", barePath, "show", `${cleanRef}:${cleanRel}`],
      {
        timeout: 15_000,
        maxBuffer: MAX_SNAPSHOT_DOCKERFILE_BYTES + 4096,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      },
    );
    return res.stdout;
  } catch {
    return null;
  }
}

async function resolveSnapshotDockerfileBytes(
  manifest: CampaignManifest,
  opts: CreateJudgeSnapshotOptions,
): Promise<S | undefined> {
  const rt = manifest.runtime;
  if (!rt) return undefined;
  let bytes: S | undefined;
  if (rt.dockerfileInline !== undefined) {
    bytes = rt.dockerfileInline;
  } else if (rt.dockerfile) {
    if (opts.dockerfileBytes !== undefined) {
      bytes = opts.dockerfileBytes;
    } else if (opts.readRepoFile) {
      const loaded = await opts.readRepoFile(rt.dockerfile);
      if (loaded === null) {
        throw new ThermiteError(
          "VALIDATION_ERROR",
          `runtime.dockerfile "${rt.dockerfile}" was not found in the repository.`,
        );
      }
      bytes = loaded;
    } else if (opts.repoBarePath) {
      const loaded = await readFileFromBareRepo(
        opts.repoBarePath,
        opts.repoRef ?? "HEAD",
        rt.dockerfile,
      );
      if (loaded === null) {
        throw new ThermiteError(
          "VALIDATION_ERROR",
          `runtime.dockerfile "${rt.dockerfile}" was not found in repository commit "${opts.repoRef ?? "HEAD"}".`,
        );
      }
      bytes = loaded;
    }
  }
  if (bytes !== undefined) {
    const byteLen = Buffer.byteLength(bytes, "utf8");
    if (byteLen === 0) {
      throw new ThermiteError("VALIDATION_ERROR", "Snapshotted runtime Dockerfile is empty.");
    }
    if (byteLen >= MAX_SNAPSHOT_DOCKERFILE_BYTES) {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        `Snapshotted runtime Dockerfile (${byteLen} bytes) must be smaller than ${MAX_SNAPSHOT_DOCKERFILE_BYTES} bytes.`,
      );
    }
  }
  return bytes;
}

export async function createJudgeSnapshot(
  manifest: CampaignManifest,
  opts: CreateJudgeSnapshotOptions,
): Promise<JudgeSnapshot> {
  const snapRoot = await realOrVirt(opts.snapshotRoot);
  for (const f of opts.forbiddenRoots ?? []) {
    const forb = await realOrVirt(f);
    if (isIn(forb, snapRoot) || isIn(snapRoot, forb))
      throw new ThermiteError("FORBIDDEN", `Judge snapshot root overlaps forbidden root "${f}".`);
  }
  const [hiddenCases, visibleCases]: [Record<S, CampaignCase>, Record<S, CampaignCase>] = [{}, {}];
  for (const [k, c] of Object.entries(manifest.cases ?? {}))
    (c.hidden ? hiddenCases : visibleCases)[k] = c;
  const dockerfileBytes = await resolveSnapshotDockerfileBytes(manifest, opts);
  const j2 = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`;
  const casesObj = { all: manifest.cases ?? {}, visible: visibleCases, hidden: hiddenCases };
  const files: Record<S, S> = { "manifest.json": j2(manifest), "cases.json": j2(casesObj) };
  if (dockerfileBytes !== undefined) {
    files["runtime.Dockerfile"] = dockerfileBytes;
  }
  for (const [rel, body] of Object.entries(opts.judgeFiles ?? {})) {
    const k = rel.replaceAll("\\", "/").replace(/^\.\//, "");
    if (!k || k.includes("\0") || path.isAbsolute(k) || k.split("/").includes(".."))
      throw new ThermiteError("VALIDATION_ERROR", `Invalid judge file path: "${rel}".`);
    files[k] = body;
  }
  const [hash, names] = [createHash("sha256"), Object.keys(files).sort()];
  for (const k of names) hash.update(`${k}\0${files[k] ?? ""}\0`);
  const digest = `sha256:${hash.digest("hex")}`;
  const snapshotId = `snap_${digest.slice(7, 19)}_${randomBytes(4).toString("hex")}`;
  const dir = path.join(snapRoot, snapshotId);
  await fs.mkdir(dir, { recursive: true });
  const subs = new Set<S>();
  for (const k of names) {
    const tgt = path.resolve(dir, k);
    if (!isIn(dir, tgt)) throw new ThermiteError("VALIDATION_ERROR", `Judge escapes root: "${k}".`);
    for (let c = path.dirname(tgt); c !== dir && isIn(dir, c); c = path.dirname(c)) subs.add(c);
    await fs.mkdir(path.dirname(tgt), { recursive: true });
    await fs.writeFile(tgt, files[k] ?? "", "utf8");
    await fs.chmod(tgt, 0o444);
  }
  for (const d of [...subs].sort((a, b) => b.length - a.length)) await fs.chmod(d, 0o555);
  await fs.chmod(dir, 0o555);
  const cleanup = () => unlock(dir).then(() => fs.rm(dir, { recursive: true, force: true }));
  return {
    snapshotId,
    digest,
    dir,
    manifest,
    ...(dockerfileBytes !== undefined ? { dockerfileBytes } : {}),
    hiddenCases,
    visibleCases,
    cleanup,
  };
}
