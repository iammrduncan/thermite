import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readdir, stat } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import type * as Api from "@thermite/core/api";
import { ThermiteError } from "@thermite/core/errors";
import type * as M from "@thermite/core/machine";
import type { PluginSql } from "@thermite/core/plugin";
import { z } from "zod";
import { parseCampaignYaml } from "../campaigns/index.ts";
import type { ControlRecord } from "../record/index.ts";
import { resolveRunBareRepoPath } from "../walls/worktree.ts";

type S = string;
type Obj = Record<S, unknown>;

const MAX_DIFF_BYTES = 256 * 1024;
const MAX_FILES_BYTES = 64 * 1024;
const SAFE_GIT_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;
const FULL_GIT_SHA_RE = /^[0-9a-f]{40}$/i;
const ATTEMPT_DIFF_LRU_MAX = 64;

type CachedDiffEntry = Readonly<{
  parentCommitRef: S | null;
  files: readonly S[];
  diffText: S;
}>;
const attemptDiffLru = new Map<S, CachedDiffEntry>();

function getCachedAttemptDiff(key: S): CachedDiffEntry | undefined {
  const hit = attemptDiffLru.get(key);
  if (!hit) return undefined;
  attemptDiffLru.delete(key);
  attemptDiffLru.set(key, hit);
  return hit;
}

function setCachedAttemptDiff(key: S, entry: CachedDiffEntry): void {
  if (attemptDiffLru.has(key)) attemptDiffLru.delete(key);
  attemptDiffLru.set(key, entry);
  while (attemptDiffLru.size > ATTEMPT_DIFF_LRU_MAX) {
    const oldest = attemptDiffLru.keys().next().value;
    if (oldest === undefined) break;
    attemptDiffLru.delete(oldest);
  }
}
const GIT_SAFE_ARGS = [
  "core.fsmonitor=false",
  "core.hooksPath=/dev/null",
  "core.sshCommand=false",
  "protocol.ext.allow=never",
].flatMap((c) => ["-c", c]);

const RUN_DIRECTIVES_SCHEMA = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("add"),
    kind: z.enum(["avoid", "focus", "constraint"]),
    instruction: z.string().trim().min(1).max(2000),
    laneId: z.string().trim().min(1).max(128).optional(),
    pathPattern: z.string().trim().min(1).max(256).optional(),
    condition: z.string().trim().min(1).max(512).optional(),
  }),
  z.object({
    action: z.literal("remove"),
    directiveId: z.string().trim().min(1).max(128),
  }),
]);

export type VisibleDirective = Readonly<{
  id: S;
  kind: S;
  instruction: S;
  laneId?: S;
  pathPattern?: S;
  condition?: S;
  sourceRole?: S;
  createdAt?: number;
}>;

export type CampaignListItem = Readonly<{
  campaignId: S;
  name: S;
  mode: S;
  repoUrl: S | null;
  yaml: S;
  createdAt: S;
}>;

export type EventListItem = Readonly<{
  seq: number;
  at: number;
  type: S;
  runId: S | null;
  machineId: S | null;
  payload: Obj;
}>;

export type AttemptDiffResult = Readonly<{
  attemptId: S;
  runId: S;
  commitRef: S;
  parentRef: S | null;
  parentCommitRef: S | null;
  files: readonly S[];
  diffText: S;
}>;

const asObj = (v: unknown): Obj =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {};

const toIso = (v: unknown): S => {
  if (v instanceof Date) return v.toISOString();
  const raw = String(v ?? "");
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? raw : d.toISOString();
};

const sanitizeRepoSlug = (raw: S): S => {
  const clean = raw.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return clean && clean !== "." && !clean.includes("..") ? clean.slice(0, 64) : "";
};

const isSafeGitRef = (ref: S): boolean =>
  SAFE_GIT_REF_RE.test(ref) &&
  !ref.includes("..") &&
  !ref.includes("@{") &&
  !ref.endsWith("/") &&
  !ref.endsWith(".lock");

export function getDismissedDirectiveIds(run: M.RunState): ReadonlySet<S> {
  const raw = (run.config as Obj).dismissedDirectiveIds;
  if (!Array.isArray(raw)) return new Set();
  return new Set(raw.filter((x): x is S => typeof x === "string" && x.length > 0));
}

export function listVisibleDirectives(run: M.RunState, nowMs = Date.now()): VisibleDirective[] {
  const dismissed = getDismissedDirectiveIds(run);
  return run.activeDirectives
    .filter((d) => !dismissed.has(d.id) && (!d.expiresAt || d.expiresAt > nowMs))
    .map((d) => ({
      id: d.id,
      kind: d.kind,
      instruction: d.instruction,
      ...(d.laneId !== undefined ? { laneId: d.laneId } : {}),
      ...(d.pathPattern !== undefined ? { pathPattern: d.pathPattern } : {}),
      ...(d.condition !== undefined ? { condition: d.condition } : {}),
      ...(d.sourceRole !== undefined ? { sourceRole: d.sourceRole } : {}),
      ...(d.createdAt !== undefined ? { createdAt: Math.max(0, Math.trunc(d.createdAt)) } : {}),
    }));
}

export async function listCampaigns(
  sql: PluginSql,
  allowedCampaignIds?: readonly S[],
  opts?: Readonly<{ includeYaml?: boolean }>,
): Promise<{ campaigns: CampaignListItem[] }> {
  const includeYaml = opts?.includeYaml !== false;
  const rows = includeYaml
    ? await sql<{
        campaign_id: S;
        name: S;
        mode: S;
        yaml: S;
        repo_url: S | null;
        created_at: unknown;
      }>`SELECT campaign_id, name, mode, yaml, repo_url, created_at FROM thermite_campaigns ORDER BY created_at DESC`
    : await sql<{
        campaign_id: S;
        name: S;
        mode: S;
        repo_url: S | null;
        created_at: unknown;
      }>`SELECT campaign_id, name, mode, repo_url, created_at FROM thermite_campaigns ORDER BY created_at DESC`;
  const allowed = allowedCampaignIds ? new Set(allowedCampaignIds) : null;
  const filtered = allowed ? rows.filter((r) => allowed.has(String(r.campaign_id))) : rows;
  return {
    campaigns: filtered.map((r) => ({
      campaignId: String(r.campaign_id),
      name: String(r.name),
      mode: String(r.mode),
      repoUrl: r.repo_url == null ? null : String(r.repo_url),
      yaml: includeYaml && "yaml" in r ? String(r.yaml) : "",
      createdAt: toIso(r.created_at),
    })),
  };
}

export type ListEventsQuery = Readonly<{
  runId?: S;
  type?: S;
  sinceSeq?: S;
  limit?: S;
  allowedRunIds?: readonly S[];
  allowedCampaignIds?: readonly S[];
  runsById?: Readonly<Record<S, M.RunState>>;
}>;

type EventDbRow = {
  seq: S | number;
  at: S | number;
  type: S;
  run_id: S | null;
  machine_id: S | null;
  payload: unknown;
};

function parseEventRow(r: EventDbRow): EventListItem {
  let payload: Obj = {};
  if (typeof r.payload === "string") {
    try {
      payload = asObj(JSON.parse(r.payload));
    } catch {
      payload = {};
    }
  } else {
    payload = asObj(r.payload);
  }
  return {
    seq: Number(r.seq),
    at: Number(r.at),
    type: String(r.type),
    runId: r.run_id == null ? null : String(r.run_id),
    machineId: r.machine_id == null ? null : String(r.machine_id),
    payload,
  };
}

export async function listEvents(
  sql: PluginSql,
  opts: ListEventsQuery,
): Promise<{ events: EventListItem[] }> {
  const runId = opts.runId?.trim() || undefined;
  const eventType = opts.type?.trim() || undefined;
  let sinceSeq: number | undefined;
  if (opts.sinceSeq !== undefined && opts.sinceSeq.trim() !== "") {
    const parsed = Number(opts.sinceSeq.trim());
    if (!Number.isInteger(parsed) || parsed < 0) {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        'Query parameter "sinceSeq" must be a non-negative integer.',
      );
    }
    sinceSeq = parsed;
  }
  let limit = 200;
  if (opts.limit !== undefined && opts.limit.trim() !== "") {
    const parsed = Number(opts.limit.trim());
    if (!Number.isFinite(parsed)) {
      throw new ThermiteError("VALIDATION_ERROR", 'Query parameter "limit" must be a number.');
    }
    limit = Math.min(500, Math.max(1, Math.trunc(parsed)));
  }

  let scopedRunIds: readonly S[] | undefined;
  if (opts.allowedRunIds || opts.allowedCampaignIds) {
    const allowedCamps = opts.allowedCampaignIds ? new Set(opts.allowedCampaignIds) : null;
    const runsById = opts.runsById ?? {};
    if (runId) {
      if (opts.allowedRunIds && !opts.allowedRunIds.includes(runId)) return { events: [] };
      const run = runsById[runId];
      if (allowedCamps && (!run || !allowedCamps.has(run.campaignId))) return { events: [] };
    } else if (opts.allowedRunIds) {
      scopedRunIds = opts.allowedRunIds.filter((rid) => {
        if (!allowedCamps) return true;
        const run = runsById[rid];
        return Boolean(run && allowedCamps.has(run.campaignId));
      });
      if (!scopedRunIds.length) return { events: [] };
    } else if (allowedCamps) {
      scopedRunIds = Object.values(runsById)
        .filter((r) => allowedCamps.has(r.campaignId))
        .map((r) => r.runId);
      if (!scopedRunIds.length) return { events: [] };
    }
  }

  let rows: EventDbRow[];
  if (sql.unsafe) {
    const clauses: S[] = [];
    const params: unknown[] = [];
    if (scopedRunIds) {
      const pRuns = params.push([...scopedRunIds]);
      clauses.push(`run_id = ANY($${pRuns}::text[])`);
    } else if (runId) {
      const pRun = params.push(runId);
      clauses.push(`run_id = $${pRun}`);
    }
    if (eventType) {
      const pType = params.push(eventType);
      clauses.push(`type = $${pType}`);
    }
    if (sinceSeq !== undefined) {
      const pSeq = params.push(sinceSeq);
      clauses.push(`seq > $${pSeq}::bigint`);
    }
    const pLim = params.push(limit);
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const order = sinceSeq !== undefined ? "ASC" : "DESC";
    const query = `SELECT seq, at, type, run_id, machine_id, payload FROM thermite_events ${whereSql} ORDER BY seq ${order} LIMIT $${pLim}::int`;
    rows = await sql.unsafe<EventDbRow>(query, params);
  } else {
    rows =
      sinceSeq !== undefined
        ? await sql<EventDbRow>`
            SELECT seq, at, type, run_id, machine_id, payload
            FROM thermite_events
            WHERE (${runId ?? null}::text IS NULL OR run_id = ${runId ?? null})
              AND (${eventType ?? null}::text IS NULL OR type = ${eventType ?? null})
              AND seq > ${sinceSeq}
            ORDER BY seq ASC
            LIMIT ${limit}
          `
        : await sql<EventDbRow>`
            SELECT seq, at, type, run_id, machine_id, payload
            FROM thermite_events
            WHERE (${runId ?? null}::text IS NULL OR run_id = ${runId ?? null})
              AND (${eventType ?? null}::text IS NULL OR type = ${eventType ?? null})
            ORDER BY seq DESC
            LIMIT ${limit}
          `;
    if (scopedRunIds) {
      const allow = new Set(scopedRunIds);
      rows = rows.filter((r) => r.run_id != null && allow.has(String(r.run_id)));
    }
  }

  return { events: rows.map(parseEventRow) };
}

function decodeUtf8Bounded(buf: Buffer, maxBytes: number): S {
  if (buf.byteLength <= maxBytes) return buf.toString("utf8");
  let end = maxBytes;
  while (end > 0 && ((buf[end] ?? 0) & 0xc0) === 0x80) end -= 1;
  return buf.subarray(0, end).toString("utf8");
}

function runGitCapped(
  mirrorPath: S,
  args: readonly S[],
  maxBytes: number,
  timeoutMs = 10_000,
): Promise<{ ok: boolean; stdout: S; truncated: boolean }> {
  return new Promise((res) => {
    const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
    const child = spawn("git", [...GIT_SAFE_ARGS, "--git-dir", mirrorPath, ...args], {
      env,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const chunks: Buffer[] = [];
    let total = 0;
    let truncated = false;
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stdout = ok ? decodeUtf8Bounded(Buffer.concat(chunks), maxBytes) : "";
      res({ ok, stdout, truncated });
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(false);
    }, timeoutMs);
    timer.unref();

    child.stdout.on("data", (chunk: Buffer) => {
      if (settled || truncated) return;
      const rem = maxBytes - total;
      if (chunk.byteLength >= rem) {
        if (rem > 0) chunks.push(chunk.subarray(0, rem));
        total = maxBytes;
        truncated = true;
        child.kill("SIGKILL");
        finish(true);
        return;
      }
      chunks.push(chunk);
      total += chunk.byteLength;
    });
    child.on("error", () => finish(false));
    child.on("close", (code) => finish(truncated || code === 0));
  });
}

async function isBareMirror(dirPath: S): Promise<boolean> {
  return stat(join(dirPath, "HEAD")).then(
    (s) => s.isFile(),
    () => false,
  );
}

async function locateMirrorForCommit(
  sql: PluginSql,
  reposDir: S,
  campaignId: S | undefined,
  commitRef: S,
  pinnedRepoId?: S,
  runId?: S,
): Promise<S | null> {
  const root = resolve(reposDir);
  const candidates: S[] = [];
  const seen = new Set<S>();
  const addPath = (full: S) => {
    const resolved = resolve(full);
    if (!resolved.startsWith(`${root}${sep}`) || seen.has(resolved)) return;
    seen.add(resolved);
    candidates.push(resolved);
  };
  const addName = (dirName: S) => {
    if (!dirName || dirName.includes("/") || dirName.includes("\\") || dirName.includes(".."))
      return;
    addPath(resolve(root, dirName));
  };

  if (runId) {
    try {
      addPath(resolveRunBareRepoPath(root, runId));
    } catch {
      // Ignore invalid runId segment
    }
  }
  if (pinnedRepoId) {
    const pinnedSlug = sanitizeRepoSlug(pinnedRepoId);
    if (pinnedSlug) addName(`${pinnedSlug}.git`);
  }
  if (campaignId) {
    const [row] = await sql<{ name: S; yaml: S }>`
      SELECT name, yaml FROM thermite_campaigns WHERE campaign_id = ${campaignId}
    `.catch(() => []);
    if (row) {
      const slug1 = sanitizeRepoSlug(String(row.name ?? ""));
      if (slug1) addName(`${slug1}.git`);
      const parsed = parseCampaignYaml(String(row.yaml ?? ""));
      const slug2 = parsed.manifest?.name ? sanitizeRepoSlug(parsed.manifest.name) : "";
      if (slug2) addName(`${slug2}.git`);
    }
  }
  addName("matmul-cpu.git");

  const entries = await readdir(root).catch(() => [] as S[]);
  for (const name of entries.filter((e) => e.endsWith(".git")).sort()) {
    addName(name);
  }

  for (const mirror of candidates) {
    if (!(await isBareMirror(mirror))) continue;
    const check = await runGitCapped(
      mirror,
      ["cat-file", "-e", `${commitRef}^{commit}`],
      1024,
      5_000,
    );
    if (check.ok) return mirror;
  }
  return null;
}

export async function getAttemptDiff(opts: {
  sql: PluginSql;
  record?: ControlRecord;
  reposDir?: S;
  runId: S;
  attemptId: S;
  compareTo?: "parent" | "epoch_base";
}): Promise<AttemptDiffResult> {
  const state = opts.record?.getState();
  const att = state?.attempts[opts.attemptId];
  if (!att || att.runId !== opts.runId) {
    throw new ThermiteError("NOT_FOUND", `Attempt "${opts.attemptId}" not found.`);
  }
  const fallbackParentCommit =
    att.baseCommitRef ??
    (att.parentId ? state.attempts[att.parentId]?.commitRef : undefined) ??
    null;
  const empty: AttemptDiffResult = {
    attemptId: att.attemptId,
    runId: att.runId,
    commitRef: att.commitRef,
    parentRef: att.parentId ?? null,
    parentCommitRef: fallbackParentCommit,
    files: [],
    diffText: "",
  };
  if (!opts.reposDir || !att.commitRef || !isSafeGitRef(att.commitRef)) {
    return empty;
  }
  const run = state.runs[opts.runId];
  const mirror = await locateMirrorForCommit(
    opts.sql,
    opts.reposDir,
    run?.campaignId,
    att.commitRef,
    run?.repoId,
    opts.runId,
  );
  if (!mirror) return empty;

  const isHeadFullSha = FULL_GIT_SHA_RE.test(att.commitRef);
  let headSha = isHeadFullSha ? att.commitRef.toLowerCase() : "";
  if (!headSha) {
    const headRes = await runGitCapped(
      mirror,
      ["rev-parse", "--verify", `${att.commitRef}^{commit}`],
      256,
      5_000,
    );
    headSha = headRes.ok ? headRes.stdout.trim().toLowerCase() : "";
  }

  // Fast-path LRU hit for immutable parent diffs keyed by `(mirror, parent, headSha)`
  if (opts.compareTo !== "epoch_base" && FULL_GIT_SHA_RE.test(headSha)) {
    const parentCacheKey = `${mirror}\0__parent__\0${headSha}`;
    const cachedParent = getCachedAttemptDiff(parentCacheKey);
    if (cachedParent) {
      return {
        attemptId: att.attemptId,
        runId: att.runId,
        commitRef: att.commitRef,
        parentRef: att.parentId ?? null,
        parentCommitRef: cachedParent.parentCommitRef ?? fallbackParentCommit,
        files: [...cachedParent.files],
        diffText: cachedParent.diffText,
      };
    }
  }

  const parentShaRes = await runGitCapped(
    mirror,
    ["rev-parse", "--verify", `${att.commitRef}^`],
    256,
    5_000,
  );
  const resolvedParentCommit =
    parentShaRes.ok && parentShaRes.stdout.trim()
      ? parentShaRes.stdout.trim()
      : fallbackParentCommit;

  let compareBaseRef: S | null = null;
  if (opts.compareTo === "epoch_base") {
    let candidateBase = run?.epochBaseCommitRef ?? run?.epochBaseline?.baseCommitRef ?? null;
    if (!candidateBase) {
      // Walk parentId lineage to find the root ancestor's base commit.
      const seen = new Set<S>([att.attemptId]);
      let root = att;
      while (root.parentId && !seen.has(root.parentId)) {
        const next = state.attempts[root.parentId];
        if (!next || next.runId !== opts.runId) break;
        seen.add(next.attemptId);
        root = next;
      }
      if (root.baseCommitRef && isSafeGitRef(root.baseCommitRef)) {
        candidateBase = root.baseCommitRef;
      } else if (root.commitRef && isSafeGitRef(root.commitRef)) {
        const rootPar = await runGitCapped(
          mirror,
          ["rev-parse", "--verify", `${root.commitRef}^`],
          256,
          5_000,
        );
        candidateBase = rootPar.ok && rootPar.stdout.trim() ? rootPar.stdout.trim() : null;
      }
    }
    if (candidateBase && isSafeGitRef(candidateBase)) {
      const baseRes = await runGitCapped(
        mirror,
        ["rev-parse", "--verify", `${candidateBase}^{commit}`],
        256,
        5_000,
      );
      if (baseRes.ok && baseRes.stdout.trim()) {
        compareBaseRef = baseRes.stdout.trim();
      }
    }
  }

  const diffBase = compareBaseRef !== null && isSafeGitRef(compareBaseRef) ? compareBaseRef : null;
  const cacheKey =
    FULL_GIT_SHA_RE.test(headSha) && (diffBase === null || FULL_GIT_SHA_RE.test(diffBase))
      ? `${mirror}\0${diffBase ? diffBase.toLowerCase() : "__parent__"}\0${headSha}`
      : null;
  if (cacheKey) {
    const cached = getCachedAttemptDiff(cacheKey);
    if (cached) {
      return {
        attemptId: att.attemptId,
        runId: att.runId,
        commitRef: att.commitRef,
        parentRef: att.parentId ?? null,
        parentCommitRef: cached.parentCommitRef ?? resolvedParentCommit,
        files: [...cached.files],
        diffText: cached.diffText,
      };
    }
  }

  const [filesRes, diffRes] = diffBase
    ? await Promise.all([
        runGitCapped(
          mirror,
          [
            "diff",
            "--name-only",
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
            diffBase,
            att.commitRef,
          ],
          MAX_FILES_BYTES,
        ),
        runGitCapped(
          mirror,
          [
            "diff",
            "--unified=3",
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
            diffBase,
            att.commitRef,
          ],
          MAX_DIFF_BYTES,
        ),
      ])
    : await Promise.all([
        runGitCapped(
          mirror,
          ["show", "--name-only", "--no-color", "--format=", att.commitRef],
          MAX_FILES_BYTES,
        ),
        runGitCapped(
          mirror,
          [
            "show",
            "--unified=3",
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
            "--format=",
            att.commitRef,
          ],
          MAX_DIFF_BYTES,
        ),
      ]);
  if (!diffRes.ok) {
    return { ...empty, parentCommitRef: resolvedParentCommit };
  }
  const files = filesRes.ok
    ? filesRes.stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
    : [];
  if (cacheKey) {
    setCachedAttemptDiff(cacheKey, {
      parentCommitRef: resolvedParentCommit,
      files,
      diffText: diffRes.stdout,
    });
  }
  return {
    attemptId: att.attemptId,
    runId: att.runId,
    commitRef: att.commitRef,
    parentRef: att.parentId ?? null,
    parentCommitRef: resolvedParentCommit,
    files,
    diffText: diffRes.stdout,
  };
}

export async function mutateRunDirectives(opts: {
  record?: ControlRecord;
  door: Api.DoorExecutor;
  auth: Api.DoorAuth;
  runId: S;
  body: unknown;
  nowMs: number;
}): Promise<{ runId: S; directives: VisibleDirective[] }> {
  if (!opts.record) {
    throw new ThermiteError("INTERNAL", "Control record is not configured.");
  }
  const run = opts.record.getState().runs[opts.runId];
  if (!run) {
    throw new ThermiteError("NOT_FOUND", `Run "${opts.runId}" not found.`);
  }
  const parsed = RUN_DIRECTIVES_SCHEMA.safeParse(opts.body);
  if (!parsed.success) {
    throw new ThermiteError("VALIDATION_ERROR", "Invalid directive payload.", {
      issues: parsed.error.issues,
    });
  }
  if (parsed.data.action === "add") {
    const dir: M.ScopedDirective = {
      id: `dir_${randomBytes(6).toString("hex")}`,
      kind: parsed.data.kind,
      instruction: parsed.data.instruction,
      sourceRole: "owner",
      ...(parsed.data.laneId ? { laneId: parsed.data.laneId } : {}),
      ...(parsed.data.pathPattern ? { pathPattern: parsed.data.pathPattern } : {}),
      ...(parsed.data.condition ? { condition: parsed.data.condition } : {}),
    };
    const actor = {
      principalId: opts.auth.principalId,
      principalKind: opts.auth.grant?.principalKind ?? ("owner_session" as const),
      ...(opts.auth.grant?.id ? { grantId: opts.auth.grant.id } : {}),
    };
    await opts.record.dispatch({
      type: "run.directive_added",
      runId: opts.runId,
      directive: dir,
      actor,
    });
  } else {
    const dismissed = new Set(getDismissedDirectiveIds(run));
    dismissed.add(parsed.data.directiveId);
    await opts.door.execute(
      "runs.update_config",
      { runId: opts.runId, patch: { dismissedDirectiveIds: [...dismissed] } },
      opts.auth,
    );
  }
  const updated = opts.record.getState().runs[opts.runId];
  return {
    runId: opts.runId,
    directives: updated ? listVisibleDirectives(updated, opts.nowMs) : [],
  };
}
