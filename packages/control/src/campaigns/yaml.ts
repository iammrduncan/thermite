import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { CampaignCase, CampaignManifest } from "@thermite/core/campaign";
import { ThermiteError } from "@thermite/core/errors";

export * from "@thermite/core/campaign";

type R<T> = Readonly<T>;
type S = string;

type H1 = {
  runnerRamBytes?: number;
  baselineMs?: number;
  overrides?: R<{ memoryMb?: number; timeoutMs?: number }>;
};
export type HostProportionalLimitsInput = R<H1>;
export type HostProportionalLimits = R<{ memoryMb: number; timeoutMs: number }>;
type Opt1 = { snapshotRoot: S; judgeFiles?: R<Record<S, S>>; forbiddenRoots?: readonly S[] };
export type CreateJudgeSnapshotOptions = R<Opt1>;
type J1 = { snapshotId: S; digest: S; dir: S; manifest: CampaignManifest };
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
  const j2 = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`;
  const casesObj = { all: manifest.cases ?? {}, visible: visibleCases, hidden: hiddenCases };
  const files: Record<S, S> = { "manifest.json": j2(manifest), "cases.json": j2(casesObj) };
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
  return { snapshotId, digest, dir, manifest, hiddenCases, visibleCases, cleanup };
}
