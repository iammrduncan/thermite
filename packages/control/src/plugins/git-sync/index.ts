import { readFileSync } from "node:fs";
import { definePluginAction } from "@thermite/core/api";
import { ThermiteError } from "@thermite/core/errors";
import type { AttemptState, DomainEvent, RunState } from "@thermite/core/machine";
import type { PluginApi, PluginManifest, PluginSetup } from "@thermite/core/plugin";
import { parsePluginManifest } from "@thermite/core/plugin";
import { z } from "zod";
import * as GT from "./gitea.ts";
import * as G from "./github.ts";
import * as GL from "./gitlab.ts";
import * as P from "./pull.ts";

export * from "./gitea.ts";
export * from "./github.ts";
export * from "./gitlab.ts";
export * from "./pull.ts";

export type GitForge = "github" | "gitlab" | "gitea";

type R<T> = Readonly<T>;
type D1 = {
  getRun(id: string): RunState | undefined;
  getAttempt?(id: string): AttemptState | undefined;
  hasInvalidatedAttempt?(runId: string): boolean;
};
type D2 = {
  getBareRepoPath(run: RunState): string | null;
  getRemoteUrl?(run: RunState): string | null;
};
type D3 = {
  dispatchEvent(ev: DomainEvent): Promise<unknown>;
  bundlesDir?: string;
  fetch?: typeof fetch;
  onReady?: (api: GitSyncProvidedApi) => void;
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

const FORGE_SECRET_KEYS = ["git_token", "github_token", "gitlab_token", "gitea_token"] as const;
const PRIVATE_HDR_RE = /PRIVATE-TOKEN:\s*\S+/gi;
const FORGE_META: Readonly<
  Record<
    GitForge,
    {
      secretKey: "github_token" | "gitlab_token" | "gitea_token";
      httpsUser: string;
      label: string;
      repoLabel: string;
    }
  >
> = {
  github: {
    secretKey: "github_token",
    httpsUser: "x-access-token",
    label: "GitHub PR",
    repoLabel: "GitHub",
  },
  gitlab: {
    secretKey: "gitlab_token",
    httpsUser: "oauth2",
    label: "GitLab MR",
    repoLabel: "valid GitLab",
  },
  gitea: {
    secretKey: "gitea_token",
    httpsUser: "x-access-token",
    label: "Gitea PR",
    repoLabel: "valid Gitea/Forgejo",
  },
};

const isLoopbackHost = (h: string) =>
  h === "127.0.0.1" || h === "localhost" || h === "[::1]" || h === "::1";

function tryUrl(raw?: string): URL | null {
  const s = raw?.trim();
  if (!s) return null;
  try {
    return new URL(s);
  } catch {
    return null;
  }
}

function tryUrlHost(raw?: string): string | null {
  const u = tryUrl(raw);
  if (!u || !/^https?:$/.test(u.protocol) || !u.hostname) return null;
  return u.hostname.toLowerCase();
}

export function parseAllowedHosts(raw?: string | readonly string[]): string[] {
  const items = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(/[,\s]+/) : [];
  return [...new Set(items.map((h) => h.trim().toLowerCase()).filter(Boolean))];
}

function allowedHostsForForge(
  forge: GitForge,
  settings: Readonly<Record<string, string>>,
): string[] {
  const explicit = parseAllowedHosts(settings.allowedHosts);
  if (explicit.length > 0) return explicit;
  if (forge === "github") return ["github.com"];
  const apiHost = tryUrlHost(forge === "gitlab" ? settings.gitlabApiBase : settings.giteaApiBase);
  const wellKnown = forge === "gitlab" ? "gitlab.com" : "codeberg.org";
  if (apiHost) return isLoopbackHost(apiHost) ? [wellKnown] : [apiHost];
  return [wellKnown];
}

function allowedPushHosts(settings: Readonly<Record<string, string>>): string[] {
  const explicit = parseAllowedHosts(settings.allowedHosts);
  if (explicit.length > 0) return explicit;
  const hosts = new Set<string>();
  for (const forge of ["github", "gitlab", "gitea"] as const) {
    for (const h of allowedHostsForForge(forge, settings)) {
      if (!isLoopbackHost(h)) hosts.add(h);
    }
  }
  return [...hosts];
}

function detectForgeHint(
  remoteUrl: string,
  settings: Readonly<Record<string, string>>,
  strictExplicit = false,
): GitForge | null {
  const explicit = settings.forge?.trim().toLowerCase();
  if (explicit) {
    if (explicit === "github" || explicit === "gitlab" || explicit === "gitea") return explicit;
    if (strictExplicit) {
      throw valE(`Unsupported git forge "${settings.forge}" (expected github, gitlab, or gitea)`);
    }
    return null;
  }
  if (G.parseGitHubRepoSlug(remoteUrl) !== null) return "github";
  const host = GL.parseGitLabRepoPath(remoteUrl)?.host ?? "";
  if (!host) return null;
  const glApiHost = tryUrlHost(settings.gitlabApiBase);
  const gtApiHost = tryUrlHost(settings.giteaApiBase);
  if (glApiHost && !isLoopbackHost(glApiHost) && host === glApiHost) return "gitlab";
  if (gtApiHost && !isLoopbackHost(gtApiHost) && host === gtApiHost) return "gitea";
  if (host === "gitlab.com") return "gitlab";
  if (host === "codeberg.org") return "gitea";
  const hostAllowed = parseAllowedHosts(settings.allowedHosts).includes(host);
  const hasGl = Boolean(settings.gitlabApiBase?.trim());
  const hasGt = Boolean(settings.giteaApiBase?.trim());
  if (hostAllowed) {
    if (hasGl && !hasGt) return "gitlab";
    if (hasGt && !hasGl) return "gitea";
  }
  return null;
}

function resolveForge(remoteUrl: string, settings: Readonly<Record<string, string>>): GitForge {
  const forge = detectForgeHint(remoteUrl, settings, true);
  if (!forge) {
    throw valE(
      "Unable to determine git forge from remote URL; set forge to github, gitlab, or gitea",
    );
  }
  return forge;
}

function isForgeRemoteValid(
  forge: GitForge,
  remoteUrl: string,
  allowedHosts: readonly string[],
): boolean {
  if (forge === "github") {
    return G.parseGitHubRepoSlug(remoteUrl) !== null && allowedHosts.includes("github.com");
  }
  if (forge === "gitlab") return GL.parseGitLabRepoPath(remoteUrl, allowedHosts) !== null;
  return GT.parseGiteaRepoSlug(remoteUrl, allowedHosts) !== null;
}

async function resolveRemotes(
  bare: string,
  setting: string,
  depUrl: string | null,
  prMode: boolean,
  settings: Readonly<Record<string, string>>,
) {
  const getU = (...a: string[]) =>
    P.gitDir(bare, ["remote", "get-url", ...a]).then(
      (s) => s.trim() || null,
      () => null,
    );
  const [cfg, cfgPush] = [await getU("--", setting), await getU("--push", "--", setting)];
  const prRemoteUrl = depUrl ?? cfg ?? setting;
  const forge = prMode ? resolveForge(prRemoteUrl, settings) : null;
  const allowedHosts = forge ? allowedHostsForForge(forge, settings) : [];
  const isForgeDep =
    depUrl !== null &&
    (G.parseGitHubRepoSlug(depUrl) !== null ||
      (forge !== null && isForgeRemoteValid(forge, depUrl, allowedHosts)));
  const local =
    isForgeDep && ((cfg !== null && isLocal(cfg)) || (setting !== "origin" && isLocal(setting)));
  const pushTarget = depUrl && cfg !== depUrl && !local ? depUrl : setting;
  const effectivePushUrl = pushTarget === setting ? (cfgPush ?? cfg ?? pushTarget) : pushTarget;
  return { pushTarget, effectivePushUrl, prRemoteUrl, forge, allowedHosts };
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
  username = "x-access-token",
): Record<string, string> {
  if (!token) return {};
  let parsed: URL;
  try {
    parsed = new URL(pushUrl);
  } catch {
    return {};
  }
  if (parsed.protocol !== "https:") return {};
  const b64 = Buffer.from(`${username}:${token}`, "utf8").toString("base64");
  redact?.push(token, b64);
  return {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `http.${parsed.origin}.extraHeader`,
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${b64}`,
  };
}

export function buildAllowedHttpsAuthEnv(opts: {
  pushUrl: string;
  settings: Readonly<Record<string, string>>;
  forge?: GitForge | null;
  forgeToken?: string | null;
  gitToken?: string | null;
  redact?: string[];
}): Record<string, string> {
  const parsed = tryUrl(opts.pushUrl);
  if (parsed?.protocol !== "https:") return {};
  const pushHost = parsed.hostname.toLowerCase();
  const resolvedForge = opts.forge ?? detectForgeHint(opts.pushUrl, opts.settings, false);
  const gitTok = opts.gitToken?.trim() || "";
  if (gitTok) {
    if (!allowedPushHosts(opts.settings).includes(pushHost)) return {};
    return buildHttpsAuthEnv(
      opts.pushUrl,
      gitTok,
      opts.redact,
      resolvedForge === "gitlab" ? "oauth2" : "x-access-token",
    );
  }
  const meta = resolvedForge ? FORGE_META[resolvedForge] : null;
  const fTok = opts.forgeToken?.trim() || "";
  if (resolvedForge && meta && fTok) {
    if (!allowedHostsForForge(resolvedForge, opts.settings).includes(pushHost)) return {};
    return buildHttpsAuthEnv(opts.pushUrl, fTok, opts.redact, meta.httpsUser);
  }
  return {};
}

async function httpsAuthEnv(
  t: PluginApi,
  pushUrl: string,
  forge: GitForge | null,
  forgeTok: string | null,
  redact: string[],
) {
  if (tryUrl(pushUrl)?.protocol !== "https:") return {};
  const resolvedForge = forge ?? detectForgeHint(pushUrl, t.settings, false);
  const meta = resolvedForge ? FORGE_META[resolvedForge] : null;
  const gitTok = (await t.secrets.get("git_token"))?.trim() || "";
  const resolvedForgeTok =
    !gitTok && meta ? forgeTok || (await t.secrets.get(meta.secretKey))?.trim() || "" : "";
  return buildAllowedHttpsAuthEnv({
    pushUrl,
    settings: t.settings,
    forge: resolvedForge,
    forgeToken: resolvedForgeTok,
    gitToken: gitTok,
    redact,
  });
}

async function syncForgePr(
  forge: GitForge,
  opts: {
    remoteUrl: string;
    head: string;
    base: string;
    title: string;
    body: string;
    token: string;
    allowedHosts: readonly string[];
    settings: Readonly<Record<string, string>>;
    fetch?: typeof fetch;
  },
): Promise<string> {
  if (forge === "github") {
    const pr = await G.syncGitHubPullRequest({
      remoteUrl: opts.remoteUrl,
      head: opts.head,
      base: opts.base,
      title: opts.title,
      body: opts.body,
      token: opts.token,
      apiBase: opts.settings.githubApiBase,
      fetch: opts.fetch,
    });
    return pr.prUrl;
  }
  if (forge === "gitlab") {
    const mr = await GL.syncGitLabMergeRequest({
      remoteUrl: opts.remoteUrl,
      head: opts.head,
      base: opts.base,
      title: opts.title,
      body: opts.body,
      token: opts.token,
      apiBase: opts.settings.gitlabApiBase,
      allowedHosts: opts.allowedHosts,
      fetch: opts.fetch,
    });
    return mr.prUrl;
  }
  const pr = await GT.syncGiteaPullRequest({
    remoteUrl: opts.remoteUrl,
    head: opts.head,
    base: opts.base,
    title: opts.title,
    body: opts.body,
    token: opts.token,
    apiBase: opts.settings.giteaApiBase,
    allowedHosts: opts.allowedHosts,
    fetch: opts.fetch,
  });
  return pr.prUrl;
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
      if (!p) {
        throw nfE(`No bare repo${run.repoId ? ` (${run.repoId}.git)` : ""} for run "${run.runId}"`);
      }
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
        const rem = await resolveRemotes(bare, setting, depUrl, mode === "pr", t.settings);
        assertSafeRemote(rem.pushTarget);
        let forgeTok: string | null = null;
        if (mode === "pr") {
          const forge = rem.forge ?? resolveForge(rem.prRemoteUrl, t.settings);
          const meta = FORGE_META[forge];
          if (!isForgeRemoteValid(forge, rem.prRemoteUrl, rem.allowedHosts)) {
            throw valE(`Remote URL host is not allowed or not a ${meta.repoLabel} repository`);
          }
          forgeTok = (await t.secrets.get(meta.secretKey))?.trim() || null;
          if (!forgeTok) {
            throw valE(`Missing required secret "${meta.secretKey}" for ${meta.label} sync`);
          }
          redact.push(forgeTok);
        }
        const env = await httpsAuthEnv(t, rem.effectivePushUrl, rem.forge, forgeTok, redact);
        const pOpts = { env, redact };
        const defaultBranch = P.normalizeBranchRef(`thermite/${run.campaignId}/${run.runId}`);
        const isThermiteOwnedBranch = !run.config.gitPolicy.branch && branch === defaultBranch;
        const canForceLease =
          isThermiteOwnedBranch &&
          (run.hasInvalidatedAttempt === true || deps.hasInvalidatedAttempt?.(run.runId) === true);

        const pushRefs = async (refspecs: readonly string[], atomic: boolean) => {
          const baseArgs = [
            "push",
            ...(atomic ? ["--atomic"] : []),
            "--",
            rem.pushTarget,
            ...refspecs,
          ];
          try {
            await P.gitDir(bare, baseArgs, pOpts);
          } catch (pushErr) {
            const msg = pushErr instanceof Error ? pushErr.message : String(pushErr);
            const isNonFf = /non-fast-forward|fetch first|\[rejected\]/i.test(msg);
            if (!isNonFf) throw pushErr;
            if (!canForceLease) {
              throw new ThermiteError(
                "CONFLICT",
                `non_fast_forward: Refusing to force-push branch "${branch}" (${isThermiteOwnedBranch ? "no prior attempt invalidation" : "custom user branch"}).`,
              );
            }
            const lsOut = await P.gitDir(
              bare,
              ["ls-remote", "--heads", "--", rem.pushTarget, headRef],
              pOpts,
            ).catch(() => "");
            const oldSha = /^([0-9a-f]{40})\s+/i.exec(lsOut.trim())?.[1];
            const leaseArg = oldSha
              ? `--force-with-lease=${headRef}:${oldSha}`
              : `--force-with-lease=${headRef}`;
            const retryArgs = [
              "push",
              ...(atomic ? ["--atomic"] : []),
              leaseArg,
              "--",
              rem.pushTarget,
              ...refspecs,
            ];
            await P.gitDir(bare, retryArgs, pOpts);
          }
        };

        if (mode === "tag") {
          const tag = await nextChampionTag(bare, run.campaignId);
          const tagRef = `refs/tags/${tag}`;
          const msg = `Thermite champion ${attemptId} (${run.runId})`;
          await P.gitDir(bare, ["tag", "-a", "-m", msg, "--", tag, sha], { env: TAG_ENV });
          try {
            await pushRefs([`${sha}:${headRef}`, `${tagRef}:${tagRef}`], true);
          } catch (tagPushErr) {
            await P.gitDir(bare, ["tag", "-d", "--", tag]).catch(() => undefined);
            throw tagPushErr;
          }
          await P.gitDir(bare, ["update-ref", headRef, sha]);
          return finish(run.runId, attemptId, { ok: true, ref: tagRef });
        }

        await pushRefs([`${sha}:${headRef}`], false);
        await P.gitDir(bare, ["update-ref", headRef, sha]);
        if (mode === "push") return finish(run.runId, attemptId, { ok: true, ref: headRef });
        const base = P.normalizeBranchRef(run.config.gitPolicy.base || "main", "base");
        const { title, body } = buildPr(run, attemptId, sha, att, input.metricDelta);
        const forge = rem.forge ?? resolveForge(rem.prRemoteUrl, t.settings);
        const prUrl = await syncForgePr(forge, {
          remoteUrl: rem.prRemoteUrl,
          head: branch,
          base,
          title,
          body,
          token: forgeTok ?? "",
          allowedHosts: rem.allowedHosts,
          settings: t.settings,
          fetch: deps.fetch,
        });
        return finish(run.runId, attemptId, { ok: true, ref: headRef, prUrl });
      } catch (err) {
        const extra = await Promise.all(
          FORGE_SECRET_KEYS.map((k) =>
            t.secrets.get(k).then(
              (v) => v?.trim() || "",
              () => "",
            ),
          ),
        );
        const raw = (err instanceof Error ? err.message : String(err)).replace(
          PRIVATE_HDR_RE,
          "PRIVATE-TOKEN: [redacted]",
        );
        const error = P.scrubStrings(raw, [...redact, ...extra]);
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
      const champId = run.championAttemptId ?? run.epochBaseAttemptId;
      const champ = champId ? deps.getAttempt?.(champId)?.commitRef : undefined;
      const fallbackEpochRef =
        run.epochBaseCommitRef && run.epochBaseCommitRef !== "HEAD"
          ? run.epochBaseCommitRef
          : undefined;
      const targetCommit =
        champ ??
        fallbackEpochRef ??
        (await P.revCommit(bareRepoPath, `refs/heads/${refName}`).catch(() => "HEAD"));
      const { sinceCommit } = input;
      return P.createIncrementalBundle({
        bareRepoPath,
        targetCommit,
        refName,
        sinceCommit,
        outputPath,
      });
    }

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
    const provided: GitSyncProvidedApi = { syncChampion, pullRun };
    t.provide(provided);
    deps.onReady?.(provided);
  };
  return { manifest: GIT_SYNC_MANIFEST, setup };
}
