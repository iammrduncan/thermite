import { readFileSync } from "node:fs";
import { definePluginAction } from "@thermite/core/api";
import { ThermiteError } from "@thermite/core/errors";
import type { AttemptState, DomainEvent, RunState } from "@thermite/core/machine";
import type { PluginApi, PluginManifest, PluginSetup } from "@thermite/core/plugin";
import { parsePluginManifest } from "@thermite/core/plugin";
import { z } from "zod";
import * as G from "./github.ts";
import * as P from "./pull.ts";

export * from "./github.ts";
export * from "./pull.ts";

type R<T> = Readonly<T>;
type D1 = {
  getRun(id: string): RunState | undefined;
  getAttempt?(id: string): AttemptState | undefined;
};
type D2 = {
  getBareRepoPath(run: RunState): string | null;
  getRemoteUrl?(run: RunState): string | null;
};
type D3 = {
  dispatchEvent(ev: DomainEvent): Promise<unknown>;
  bundlesDir?: string;
  fetch?: typeof fetch;
};
export const GIT_SYNC_MANIFEST: PluginManifest = parsePluginManifest(
  JSON.parse(readFileSync(new URL("./plugin.json", import.meta.url), "utf8")),
);
export type GitSyncPluginDeps = R<D1 & D2 & D3>;
export type SyncChampionInput = R<{
  runId: string;
  attemptId?: string;
  commitRef?: string;
  metricDelta?: number;
}>;
export type SyncChampionResult = R<{ ok: boolean; ref?: string; prUrl?: string; error?: string }>;
export type PullRunInput = R<{ runId: string; sinceCommit?: string; outputPath: string }>;
export type GitSyncProvidedApi = R<{
  syncChampion(input: SyncChampionInput): Promise<SyncChampionResult>;
  pullRun(input: PullRunInput): Promise<P.IncrementalBundleResult>;
}>;

const TAG_ENV = {
  GIT_AUTHOR_NAME: "Thermite",
  GIT_AUTHOR_EMAIL: "thermite@local",
  GIT_COMMITTER_NAME: "Thermite",
  GIT_COMMITTER_EMAIL: "thermite@local",
};
const isLocal = (v: string) => !/^(?:https?:\/\/|ssh:\/\/|git@|git:\/\/)/i.test(v);
const valE = (m: string) => new ThermiteError("VALIDATION_ERROR", m);
const nfE = (m: string) => new ThermiteError("NOT_FOUND", m);
const forbE = (m: string) => new ThermiteError("FORBIDDEN", m);
const assertSafeRemote = (v: string) => {
  if (!v || /^-|[\0\r\n]/.test(v)) throw valE("Invalid git remote");
  return v;
};
const runBranch = (r: RunState) =>
  P.normalizeBranchRef(r.config.gitPolicy.branch || `thermite/${r.campaignId}/${r.runId}`);

async function resolveRemotes(bare: string, setting: string, depUrl: string | null) {
  const getU = (...a: string[]) =>
    P.gitDir(bare, ["remote", "get-url", ...a]).then(
      (s) => s.trim() || null,
      () => null,
    );
  const [cfg, cfgPush] = [await getU("--", setting), await getU("--push", "--", setting)];
  const local =
    G.parseGitHubRepoSlug(depUrl ?? "") !== null &&
    ((cfg !== null && isLocal(cfg)) || (setting !== "origin" && isLocal(setting)));
  const pushTarget = depUrl && cfg !== depUrl && !local ? depUrl : setting;
  const effectivePushUrl = pushTarget === setting ? (cfgPush ?? cfg ?? pushTarget) : pushTarget;
  return { pushTarget, effectivePushUrl, prRemoteUrl: depUrl ?? cfg ?? setting };
}

async function nextChampionTag(bare: string, campaignId: string): Promise<string> {
  const pfx = `thermite/${campaignId}/champ-`;
  const args = ["for-each-ref", "--format=%(refname:short)", `refs/tags/${pfx}*`];
  const out = await P.gitDir(bare, args).catch(() => "");
  const nums = out.split("\n").map((l) => Number(/champ-(\d+)$/.exec(l.trim())?.[1] ?? 0));
  return P.assertSafeRefName(`${pfx}${Math.max(0, ...nums) + 1}`, "tag");
}

function buildPr(run: RunState, id: string, sha: string, att?: AttemptState, dIn?: number) {
  const summary = att?.summary?.trim() || `Champion ${id}`;
  const raw = `[thermite] ${run.campaignId}: ${summary}`;
  const title = raw.length > 120 ? `${raw.slice(0, 117)}...` : raw;
  const delta = dIn ?? att?.metricDelta ?? att?.verdict?.metricDelta;
  const dCell = delta !== undefined ? `${delta >= 0 ? "+" : ""}${delta}` : "n/a";
  const v = att?.verdict;
  const vCell = v ? `${v.outcome}${v.score !== undefined ? ` (${v.score})` : ""}` : "promoted";
  const body = `Automated champion promotion from Thermite run \`${run.runId}\`.\n\n| Field | Value |\n| --- | --- |\n| Campaign | \`${run.campaignId}\` |\n| Run | \`${run.runId}\` |\n| Attempt | \`${id}\` |\n| Commit | \`${sha.slice(0, 12)}\` |\n| Metric delta | \`${dCell}\` |\n| Verdict | \`${vCell}\` |\n\n### Summary\n\n${summary}`;
  return { title, body };
}

export function buildHttpsAuthEnv(
  pushUrl: string,
  token: string,
  redact?: string[],
): Record<string, string> {
  if (!token) return {};
  let parsed: URL;
  try {
    parsed = new URL(pushUrl);
  } catch {
    return {};
  }
  if (parsed.protocol !== "https:") return {};
  const b64 = Buffer.from(`x-access-token:${token}`, "utf8").toString("base64");
  redact?.push(token, b64);
  return {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `http.${parsed.origin}.extraHeader`,
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${b64}`,
  };
}

async function httpsAuthEnv(t: PluginApi, pushUrl: string, ghTok: string | null, redact: string[]) {
  if (!pushUrl.startsWith("https://")) return {};
  const tok =
    (await t.secrets.get("git_token"))?.trim() ||
    ghTok ||
    (await t.secrets.get("github_token"))?.trim() ||
    "";
  return buildHttpsAuthEnv(pushUrl, tok, redact);
}

export function createGitSyncPlugin(deps: GitSyncPluginDeps): {
  manifest: PluginManifest;
  setup: PluginSetup;
} {
  const setup: PluginSetup = (t: PluginApi) => {
    const finish = async (runId: string, attemptId: string, res: SyncChampionResult) => {
      await deps.dispatchEvent({ type: "git.sync_finished", runId, attemptId, ...res });
      return res;
    };
    const bareOf = (run: RunState) => {
      const p = deps.getBareRepoPath(run);
      if (!p) throw nfE(`No bare repo for run "${run.runId}"`);
      return P.assertSafePath(p, "bareRepoPath");
    };

    async function syncChampion(input: SyncChampionInput): Promise<SyncChampionResult> {
      const run = deps.getRun(input.runId);
      if (!run) return { ok: false, error: `Run "${input.runId}" not found` };
      const attemptId = input.attemptId ?? run.championAttemptId;
      if (!attemptId) return { ok: false, error: `No champion attempt for run "${run.runId}"` };
      const redact: string[] = [];
      try {
        const bare = bareOf(run);
        const att = deps.getAttempt?.(attemptId);
        const rawCommit = input.commitRef ?? att?.commitRef;
        if (!rawCommit) throw valE(`Missing commitRef for "${attemptId}"`);
        const sha = await P.revCommit(bare, rawCommit);
        const branch = runBranch(run);
        const headRef = `refs/heads/${branch}`;
        const mode = run.config.gitPolicy.onChampion;
        if (mode === "none") {
          await P.gitDir(bare, ["update-ref", headRef, sha]);
          return finish(run.runId, attemptId, { ok: true, ref: headRef });
        }
        const setting = assertSafeRemote((t.settings.remote || "origin").trim());
        const rawDep = deps.getRemoteUrl?.(run)?.trim() || null;
        const depUrl = rawDep ? assertSafeRemote(rawDep) : null;
        const rem = await resolveRemotes(bare, setting, depUrl);
        assertSafeRemote(rem.pushTarget);
        let ghTok: string | null = null;
        if (mode === "pr") {
          ghTok = (await t.secrets.get("github_token"))?.trim() || null;
          if (!ghTok) throw valE('Missing required secret "github_token" for GitHub PR sync');
          redact.push(ghTok);
          if (!G.parseGitHubRepoSlug(rem.prRemoteUrl))
            throw valE("Remote URL is not a GitHub repository");
        }
        const env = await httpsAuthEnv(t, rem.effectivePushUrl, ghTok, redact);
        const pOpts = { env, redact };
        await P.gitDir(bare, ["push", "--", rem.pushTarget, `${sha}:${headRef}`], pOpts);
        await P.gitDir(bare, ["update-ref", headRef, sha]);
        if (mode === "push") return finish(run.runId, attemptId, { ok: true, ref: headRef });
        if (mode === "tag") {
          const tag = await nextChampionTag(bare, run.campaignId);
          const tagRef = `refs/tags/${tag}`;
          const msg = `Thermite champion ${attemptId} (${run.runId})`;
          await P.gitDir(bare, ["tag", "-a", "-m", msg, "--", tag, sha], { env: TAG_ENV });
          await P.gitDir(bare, ["push", "--", rem.pushTarget, `${tagRef}:${tagRef}`], pOpts);
          return finish(run.runId, attemptId, { ok: true, ref: tagRef });
        }
        const base = P.normalizeBranchRef(run.config.gitPolicy.base || "main", "base");
        const { title, body } = buildPr(run, attemptId, sha, att, input.metricDelta);
        const pr = await G.syncGitHubPullRequest({
          remoteUrl: rem.prRemoteUrl,
          head: branch,
          base,
          title,
          body,
          token: ghTok ?? "",
          apiBase: t.settings.githubApiBase,
          fetch: deps.fetch,
        });
        return finish(run.runId, attemptId, { ok: true, ref: headRef, prUrl: pr.prUrl });
      } catch (err) {
        const error = P.scrubStrings(err instanceof Error ? err.message : String(err), redact);
        return finish(run.runId, attemptId, { ok: false, error });
      }
    }

    async function pullRun(input: PullRunInput): Promise<P.IncrementalBundleResult> {
      const bundlesDir = (deps.bundlesDir ?? t.settings.bundlesDir ?? "").trim();
      if (!bundlesDir) throw forbE("git-sync.pull_bundle requires bundlesDir to be configured");
      const outputPath = await P.confineOutputPath(bundlesDir, input.outputPath);
      const run = deps.getRun(input.runId);
      if (!run) throw nfE(`Run "${input.runId}" not found`);
      const bareRepoPath = bareOf(run);
      const refName = runBranch(run);
      const champ = run.championAttemptId
        ? deps.getAttempt?.(run.championAttemptId)?.commitRef
        : undefined;
      const targetCommit =
        champ ?? (await P.revCommit(bareRepoPath, `refs/heads/${refName}`).catch(() => "HEAD"));
      const { sinceCommit } = input;
      return P.createIncrementalBundle({
        bareRepoPath,
        targetCommit,
        refName,
        sinceCommit,
        outputPath,
      });
    }

    t.onEvent("attempt.promoted", async ({ runId, attemptId, commitRef, metricDelta }) => {
      if (!t.signal.aborted) await syncChampion({ runId, attemptId, commitRef, metricDelta });
    });
    const [s1, str, opt, n0] = [
      z.string().min(1),
      z.string(),
      z.string().optional(),
      z.number().int().nonnegative(),
    ];
    const scope = (i: { runId: string }) => ({ runId: i.runId });
    t.registerActions([
      definePluginAction(
        {
          name: "git-sync.sync_now",
          summary: "Sync the champion commit of a run according to its git policy.",
          capability: "git-sync:write",
          http: { method: "POST", path: "/v1/plugins/git-sync/sync" },
          input: z.object({ runId: s1, attemptId: s1.optional() }),
          output: z.object({ ok: z.boolean(), ref: opt, prUrl: opt, error: opt }),
          extractScope: scope,
        },
        syncChampion,
      ),
      definePluginAction(
        {
          name: "git-sync.pull_bundle",
          summary: "Create a full or incremental git bundle for fast thermite pull.",
          capability: "git-sync:read",
          http: { method: "POST", path: "/v1/plugins/git-sync/pull" },
          input: z.object({ runId: s1, sinceCommit: s1.optional(), outputPath: s1 }),
          output: z.object({ bundlePath: str, commit: str, incremental: z.boolean(), bytes: n0 }),
          extractScope: scope,
        },
        pullRun,
      ),
    ]);
    t.provide({ syncChampion, pullRun } satisfies GitSyncProvidedApi);
  };
  return { manifest: GIT_SYNC_MANIFEST, setup };
}
