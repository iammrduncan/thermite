import { readFileSync } from "node:fs";
import path from "node:path";
import { type DoorContext, definePluginAction } from "@thermite/core/api";
import { isThermiteError, ThermiteError } from "@thermite/core/errors";
import { hostsMatchWithAliases, parseGitRemoteUrl, validateSafeRepoUrl } from "@thermite/core/git";
import type { AttemptState, DomainEvent, RunGitMode, RunState } from "@thermite/core/machine";
import type { PluginApi, PluginManifest, PluginSetup } from "@thermite/core/plugin";
import { parsePluginManifest } from "@thermite/core/plugin";
import {
  assertSafeGitRemoteHost,
  extractAuthSecrets,
  type GitAuthContext,
  type GitAuthProvider,
  type GitHttpsAuthContext,
  runGitWithAuth,
  scrubGitOutput,
} from "../../git/exec.ts";
import { assertSafeLocalGitPath } from "../../git/local-path.ts";
import type { ResolveProviderHost } from "../../providers/ssrf.ts";
import { GIT_SYNC_PLUGIN_ACTIONS } from "../bundled-action-specs.ts";
import * as GT from "./gitea.ts";
import * as G from "./github.ts";
import * as GL from "./gitlab.ts";
import * as P from "./pull.ts";

export * from "./gitea.ts";
export * from "./github.ts";
export * from "./gitlab.ts";
export * from "./pull.ts";
export { GIT_SYNC_PLUGIN_ACTIONS };

export type GitForge = "github" | "gitlab" | "gitea";

type R<T> = Readonly<T>;
type D1 = {
  getRun(id: string): RunState | undefined;
  getAttempt?(id: string): AttemptState | undefined;
  hasInvalidatedAttempt?(runId: string): boolean;
};
export type LiveGitSettings = R<{
  mode?: "push" | "pr" | "tag" | "none";
  remote?: string;
}>;
type D2 = {
  getBareRepoPath(run: RunState): string | null;
  getRemoteUrl?(run: RunState): string | null;
  getGitCredentialId?(
    run: RunState,
  ): Promise<string | null | undefined> | string | null | undefined;
  resolveAuth?: GitAuthProvider;
  getGitSettings?: () => Promise<LiveGitSettings | null> | LiveGitSettings | null;
  allowLoopback?: boolean;
  resolveHost?: ResolveProviderHost;
  dataDir?: string;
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
  gitCredentialId?: string;
}>;
export type SyncChampionResult = R<{
  ok: boolean;
  mode?: RunGitMode;
  ref?: string;
  prUrl?: string;
  error?: string;
}>;
export type PullRunInput = R<{ runId: string; sinceCommit?: string; outputPath: string }>;
export type PushToRemoteInput = R<{
  runId: string;
  targetRemoteUrl: string;
  branch?: string;
  gitCredentialId?: string;
}>;
export type PushToRemoteResult = R<{
  ok: true;
  runId: string;
  remoteUrl: string;
  ref: string;
  branch: string;
  commit: string;
}>;
export type GitSyncProvidedApi = R<{
  syncChampion(input: SyncChampionInput): Promise<SyncChampionResult>;
  pullRun(input: PullRunInput): Promise<P.IncrementalBundleResult>;
  pushToRemote(input: PushToRemoteInput, ctx?: DoorContext): Promise<PushToRemoteResult>;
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

async function resolvePrApiAuth(
  resolveAuth: GitAuthProvider,
  remoteUrl: string,
  explicitCredId: string | null,
): Promise<GitHttpsAuthContext | null> {
  const parsed = parseGitRemoteUrl(remoteUrl);
  if (!parsed || parsed.transport === "local") return null;

  if (parsed.transport === "https") {
    try {
      const auth = await resolveAuth(remoteUrl, explicitCredId);
      return auth?.kind === "https_pat" ? auth : null;
    } catch (err) {
      if (explicitCredId && isThermiteError(err) && err.code === "VALIDATION_ERROR") {
        // Explicit credential may be an SSH key; try host-matched HTTPS PAT for forge API calls.
        const fallback = await resolveAuth(remoteUrl, null).catch(() => null);
        return fallback?.kind === "https_pat" ? fallback : null;
      }
      throw err;
    }
  }

  // SSH remote: look up any HTTPS PAT credential matching the same host/repoPath for PR/MR APIs.
  const httpsEquiv = `https://${parsed.host}/${parsed.repoPath}.git`;
  const auth = await resolveAuth(httpsEquiv, null).catch(() => null);
  return auth?.kind === "https_pat" ? auth : null;
}

function mergeCredentialSettings(
  base: Readonly<Record<string, string>>,
  prRemoteUrl: string,
  auth: GitAuthContext | null,
): Record<string, string> {
  const merged: Record<string, string> = { ...base };
  if (!auth) return merged;
  if (!merged.forge && auth.forge && auth.forge !== "generic") {
    merged.forge = auth.forge;
  }
  const existingHosts = parseAllowedHosts(merged.allowedHosts);
  if (auth.host && !existingHosts.includes(auth.host.toLowerCase())) {
    if (existingHosts.length > 0) {
      merged.allowedHosts = [...existingHosts, auth.host.toLowerCase()].join(",");
    } else {
      const defaults = new Set<string>(["github.com", "gitlab.com", "codeberg.org"]);
      defaults.add(auth.host.toLowerCase());
      merged.allowedHosts = [...defaults].join(",");
    }
  }
  if (auth.apiBase) {
    const forge = detectForgeHint(prRemoteUrl, merged, false);
    if (forge === "github" && !merged.githubApiBase) merged.githubApiBase = auth.apiBase;
    else if (forge === "gitlab" && !merged.gitlabApiBase) merged.gitlabApiBase = auth.apiBase;
    else if (forge === "gitea" && !merged.giteaApiBase) merged.giteaApiBase = auth.apiBase;
  }
  return merged;
}

export function createGitSyncPlugin(deps: GitSyncPluginDeps): {
  manifest: PluginManifest;
  setup: PluginSetup;
} {
  const setup: PluginSetup = (t: PluginApi) => {
    const finish = async (runId: string, attemptId: string, res: SyncChampionResult) => {
      await deps.dispatchEvent({
        type: "git.sync_finished",
        runId,
        attemptId,
        ok: res.ok,
        ...(res.ref !== undefined ? { ref: res.ref } : {}),
        ...(res.prUrl !== undefined ? { prUrl: res.prUrl } : {}),
        ...(res.error !== undefined ? { error: res.error } : {}),
      });
      return res;
    };
    const bareOf = (run: RunState) => {
      const p = deps.getBareRepoPath(run);
      if (!p) {
        throw nfE(`No bare repo${run.repoId ? ` (${run.repoId}.git)` : ""} for run "${run.runId}"`);
      }
      return P.assertSafePath(p, "bareRepoPath");
    };
    const isLocalPushAllowed = () => t.settings.allowLocalPush?.trim() === "true";
    const assertAllowedLocalPushTarget = async (target: string, bare?: string): Promise<string> => {
      const allowLocal = isLocalPushAllowed();
      const blockedRoots = new Set<string>([deps.dataDir ?? process.env.THERMITE_DATA_DIR ?? ""]);
      if (deps.bundlesDir?.trim()) blockedRoots.add(deps.bundlesDir.trim());
      if (t.settings.bundlesDir?.trim()) blockedRoots.add(t.settings.bundlesDir.trim());
      if (bare) {
        blockedRoots.add(bare);
        const parent = path.dirname(bare);
        if (path.basename(parent) === "repos") {
          blockedRoots.add(parent);
        } else if (
          path.basename(parent) === "runs" &&
          path.basename(path.dirname(parent)) === "repos"
        ) {
          blockedRoots.add(path.dirname(parent));
        }
      }
      let canonical = "";
      for (const dataDir of blockedRoots) {
        canonical = await assertSafeLocalGitPath(target, { dataDir, allowLocal });
      }
      return canonical;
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
        if (run.gitMode === "internal_mirror" || run.gitMode === "internal_managed") {
          await P.gitDir(bare, ["update-ref", headRef, sha]);
          return finish(run.runId, attemptId, { ok: true, mode: run.gitMode, ref: headRef });
        }
        const liveSettings = deps.getGitSettings ? await deps.getGitSettings() : null;
        const policyMode = run.config.gitPolicy.onChampion;
        const liveMode = liveSettings?.mode;
        const mode =
          policyMode !== "none"
            ? policyMode
            : liveMode === "push" || liveMode === "tag" || liveMode === "pr"
              ? liveMode
              : "none";
        const modeField = run.gitMode ? { mode: run.gitMode } : {};
        if (mode === "none") {
          await P.gitDir(bare, ["update-ref", headRef, sha]);
          return finish(run.runId, attemptId, { ok: true, ...modeField, ref: headRef });
        }
        const pluginRemote = t.settings.remote?.trim() || "";
        const liveRemote = liveSettings?.remote?.trim() || "";
        const rawRemote =
          pluginRemote && pluginRemote !== "origin"
            ? pluginRemote
            : liveRemote || pluginRemote || "origin";
        const setting = assertSafeRemote(rawRemote);
        const rawDep = deps.getRemoteUrl?.(run)?.trim() || null;
        const depUrl = rawDep ? assertSafeRemote(rawDep) : null;
        const explicitCredId =
          input.gitCredentialId ??
          (deps.getGitCredentialId ? await deps.getGitCredentialId(run) : null) ??
          null;

        // Pre-read remote URL to resolve matched credentials before forge/host resolution.
        const cfgUrl = await P.gitDir(bare, ["remote", "get-url", "--", setting]).then(
          (s) => s.trim() || null,
          () => null,
        );
        const prePrRemoteUrl = depUrl ?? cfgUrl ?? setting;
        let apiAuth: GitHttpsAuthContext | null =
          mode === "pr" && deps.resolveAuth
            ? await resolvePrApiAuth(deps.resolveAuth, prePrRemoteUrl, explicitCredId)
            : null;
        if (apiAuth) redact.push(...extractAuthSecrets(apiAuth));

        const effectiveSettings = mergeCredentialSettings(t.settings, prePrRemoteUrl, apiAuth);
        const rem = await resolveRemotes(bare, setting, depUrl, mode === "pr", effectiveSettings);
        assertSafeRemote(rem.pushTarget);

        const parsedEffectivePush = parseGitRemoteUrl(rem.effectivePushUrl);
        const isLocalPushTarget = parsedEffectivePush
          ? parsedEffectivePush.transport === "local"
          : isLocal(rem.effectivePushUrl);
        let pushTargetArg = rem.pushTarget;
        let effectivePushUrl = rem.effectivePushUrl;
        if (isLocalPushTarget) {
          const canonicalLocal = await assertAllowedLocalPushTarget(rem.effectivePushUrl, bare);
          effectivePushUrl = canonicalLocal;
          pushTargetArg = canonicalLocal;
        }

        let pushAuth: GitAuthContext | null = null;
        if (deps.resolveAuth && !isLocalPushTarget) {
          pushAuth = await deps.resolveAuth(effectivePushUrl, explicitCredId);
          if (pushAuth) {
            redact.push(...extractAuthSecrets(pushAuth));
            if (!apiAuth && pushAuth.kind === "https_pat") apiAuth = pushAuth;
          }
        }

        let forgeTok: string | null = null;
        if (mode === "pr") {
          const forge = rem.forge ?? resolveForge(rem.prRemoteUrl, effectiveSettings);
          const meta = FORGE_META[forge];
          if (!isForgeRemoteValid(forge, rem.prRemoteUrl, rem.allowedHosts)) {
            throw valE(`Remote URL host is not allowed or not a ${meta.repoLabel} repository`);
          }
          forgeTok = apiAuth?.token || (await t.secrets.get(meta.secretKey))?.trim() || null;
          if (!forgeTok) {
            if (pushAuth?.kind === "ssh_key") {
              throw valE(
                `PR/MR sync requires an HTTPS PAT credential for "${pushAuth.host}" (or plugin secret "${meta.secretKey}"); SSH keys can push branches but cannot call the ${meta.label} API`,
              );
            }
            throw valE(`Missing required secret "${meta.secretKey}" for ${meta.label} sync`);
          }
          redact.push(forgeTok);
        }
        const pOpts: P.GitExecOptions = pushAuth
          ? {
              auth: pushAuth,
              remoteUrl: effectivePushUrl,
              allowLoopback: deps.allowLoopback,
              resolveHost: deps.resolveHost,
              redact,
            }
          : {
              remoteUrl: effectivePushUrl,
              env: await httpsAuthEnv(t, effectivePushUrl, rem.forge, forgeTok, redact),
              redact,
            };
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
            pushTargetArg,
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
              ["ls-remote", "--heads", "--", pushTargetArg, headRef],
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
              pushTargetArg,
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
          return finish(run.runId, attemptId, { ok: true, ...modeField, ref: tagRef });
        }

        await pushRefs([`${sha}:${headRef}`], false);
        await P.gitDir(bare, ["update-ref", headRef, sha]);
        if (mode === "push")
          return finish(run.runId, attemptId, { ok: true, ...modeField, ref: headRef });
        const base = P.normalizeBranchRef(run.config.gitPolicy.base || "main", "base");
        const { title, body } = buildPr(run, attemptId, sha, att, input.metricDelta);
        const forge = rem.forge ?? resolveForge(rem.prRemoteUrl, effectiveSettings);
        const prUrl = await syncForgePr(forge, {
          remoteUrl: rem.prRemoteUrl,
          head: branch,
          base,
          title,
          body,
          token: forgeTok ?? "",
          allowedHosts: rem.allowedHosts,
          settings: effectiveSettings,
          fetch: deps.fetch,
        });
        return finish(run.runId, attemptId, { ok: true, ...modeField, ref: headRef, prUrl });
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
        const error = scrubGitOutput(raw, [...redact, ...extra]);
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

    async function pushToRemote(
      input: PushToRemoteInput,
      ctx?: DoorContext,
    ): Promise<PushToRemoteResult> {
      if (ctx?.viaWebPairing || ctx?.auth?.viaWebPairing) {
        throw forbE("git-sync.push_to_remote is forbidden over web-pairing sessions.");
      }

      const targetUrl = assertSafeRemote(input.targetRemoteUrl.trim());
      const validated = validateSafeRepoUrl(targetUrl);
      if (!validated.ok) throw valE(validated.error);
      const parsed = validated.parsed;

      const configuredHosts = parseAllowedHosts(t.settings.allowedHosts);
      if (parsed.transport === "local") {
        if (configuredHosts.length > 0) {
          throw forbE(
            "Local filesystem push targets are not permitted when git-sync allowedHosts is configured.",
          );
        }
        await assertAllowedLocalPushTarget(targetUrl);
      } else {
        await assertSafeGitRemoteHost(targetUrl, {
          allowLoopback: deps.allowLoopback,
          resolveHost: deps.resolveHost,
        });
        if (configuredHosts.length > 0) {
          const allowed = configuredHosts.some((h) =>
            hostsMatchWithAliases(h, parsed.host, parsed.port),
          );
          if (!allowed) {
            throw forbE(
              `Target remote host "${parsed.host}" is not permitted by git-sync allowedHosts.`,
            );
          }
        }
      }

      const explicitCredId = input.gitCredentialId?.trim() || null;
      let pushAuth: GitAuthContext | null = null;
      if (parsed.transport === "local") {
        if (explicitCredId) {
          throw valE("Git credentials cannot be used with a local repository.");
        }
      } else if (deps.resolveAuth) {
        pushAuth = await deps.resolveAuth(targetUrl, explicitCredId);
      } else if (explicitCredId) {
        throw valE("Git credential store is not configured; cannot resolve gitCredentialId.");
      }

      if (
        pushAuth &&
        parsed.transport !== "local" &&
        pushAuth.host &&
        !hostsMatchWithAliases(pushAuth.host, parsed.host, parsed.port)
      ) {
        throw valE(
          `Git credential is scoped to host "${pushAuth.host}" and does not match target remote host "${parsed.host}".`,
        );
      }

      const run = deps.getRun(input.runId);
      if (!run) throw nfE(`Run "${input.runId}" not found`);
      const bare = bareOf(run);
      let canonicalLocalTarget: string | undefined;
      if (parsed.transport === "local") {
        canonicalLocalTarget = await assertAllowedLocalPushTarget(targetUrl, bare);
      }
      const effectiveTargetUrl = canonicalLocalTarget ?? targetUrl;
      const defaultBranch = runBranch(run);
      const branch = input.branch ? P.normalizeBranchRef(input.branch, "branch") : defaultBranch;
      const headRef = `refs/heads/${branch}`;

      const champRef = run.championAttemptId
        ? deps.getAttempt?.(run.championAttemptId)?.commitRef
        : undefined;
      const frontierId = run.frontierAttemptId ?? run.bestFrontierAttemptId;
      const frontierRef = frontierId ? deps.getAttempt?.(frontierId)?.commitRef : undefined;
      const epochAttRef = run.epochBaseAttemptId
        ? deps.getAttempt?.(run.epochBaseAttemptId)?.commitRef
        : undefined;
      const epochCommitRef =
        run.epochBaseCommitRef && run.epochBaseCommitRef !== "HEAD"
          ? run.epochBaseCommitRef
          : undefined;
      const candidates = [
        champRef,
        frontierRef,
        `refs/heads/${defaultBranch}`,
        epochAttRef,
        epochCommitRef,
        "HEAD",
      ].filter((c): c is string => typeof c === "string" && c.trim().length > 0);

      let sha: string | null = null;
      for (const cand of candidates) {
        sha = await P.revCommit(bare, cand).catch(() => null);
        if (sha) break;
      }
      if (!sha) {
        throw valE(`No commit available to push for run "${run.runId}"`);
      }

      const redact = extractAuthSecrets(pushAuth);
      try {
        await runGitWithAuth(
          ["--git-dir", bare, "push", "--", effectiveTargetUrl, `${sha}:${headRef}`],
          {
            remoteUrl: effectiveTargetUrl,
            auth: pushAuth,
            allowLoopback: deps.allowLoopback,
            resolveHost: deps.resolveHost,
            redact,
            dataDir: deps.dataDir,
            allowLocal: isLocalPushAllowed(),
          },
        );
      } catch (err) {
        if (isThermiteError(err)) throw err;
        const raw = err instanceof Error ? err.message : String(err);
        throw new ThermiteError("INTERNAL", scrubGitOutput(raw, redact));
      }

      await P.gitDir(bare, ["update-ref", headRef, sha]);
      return {
        ok: true,
        runId: run.runId,
        remoteUrl: targetUrl,
        ref: headRef,
        branch,
        commit: sha,
      };
    }

    t.registerActions([
      definePluginAction(GIT_SYNC_PLUGIN_ACTIONS.sync_now, syncChampion),
      definePluginAction(GIT_SYNC_PLUGIN_ACTIONS.pull_bundle, pullRun),
      definePluginAction(GIT_SYNC_PLUGIN_ACTIONS.push_to_remote, pushToRemote),
    ]);
    const provided: GitSyncProvidedApi = { syncChampion, pullRun, pushToRemote };
    t.provide(provided);
    deps.onReady?.(provided);
  };
  return { manifest: GIT_SYNC_MANIFEST, setup };
}
