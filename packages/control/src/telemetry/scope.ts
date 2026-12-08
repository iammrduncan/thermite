import { ThermiteError } from "@thermite/core/errors";
import {
  checkPolicyAccess,
  type InternalPrincipalKind,
  type PolicyGrant,
  type PrincipalKind,
} from "@thermite/core/policy";

export type TelemetryRunRef = Readonly<{
  runId: string;
  campaignId: string;
}>;

export type TelemetryScopeContext =
  | Readonly<{
      unrestricted: true;
      allowAudit: boolean;
      viaWebPairing?: boolean;
    }>
  | Readonly<{
      unrestricted: false;
      allowedRunIds: readonly string[];
      allowedCampaignIds: readonly string[];
      allowAudit: false;
      viaWebPairing?: boolean;
    }>;

/**
 * Resolves a caller's `PolicyGrant` into a canonical SQL telemetry scope context shared across
 * `logs.*`, `llm_requests.*`, `analytics.query`, `explorer.views_*`, and `POST /v1/explorer/export`.
 */
export function buildTelemetryScopeContext(
  grant: PolicyGrant,
  runsById: Readonly<Record<string, TelemetryRunRef>>,
  nowMs: number,
  callerKind?: PrincipalKind | InternalPrincipalKind,
  viaWebPairing?: boolean,
): TelemetryScopeContext {
  const gRuns = grant.scope?.runIds;
  const gCamps = grant.scope?.campaignIds;
  const gCols = grant.scope?.collectionIds;
  const pairingFlag = viaWebPairing === true ? { viaWebPairing: true as const } : {};

  // Collection-only grants cannot access non-KB telemetry resources.
  if (gCols !== undefined && gRuns === undefined && gCamps === undefined) {
    return {
      unrestricted: false,
      allowedRunIds: [],
      allowedCampaignIds: [],
      allowAudit: false,
      ...pairingFlag,
    };
  }

  if (gRuns !== undefined || gCamps !== undefined) {
    if (gRuns !== undefined && gCamps !== undefined) {
      const campSet = new Set(gCamps);
      const intersectedRuns = gRuns.filter((rid) => {
        const run = runsById[rid];
        return run !== undefined && campSet.has(run.campaignId);
      });
      return {
        unrestricted: false,
        allowedRunIds: intersectedRuns,
        allowedCampaignIds: [],
        allowAudit: false,
        ...pairingFlag,
      };
    }
    if (gRuns !== undefined) {
      return {
        unrestricted: false,
        allowedRunIds: [...gRuns],
        allowedCampaignIds: [],
        allowAudit: false,
        ...pairingFlag,
      };
    }
    const campSet = new Set(gCamps ?? []);
    const campRuns = Object.values(runsById)
      .filter((r) => campSet.has(r.campaignId))
      .map((r) => r.runId);
    return {
      unrestricted: false,
      allowedRunIds: campRuns,
      allowedCampaignIds: [...(gCamps ?? [])],
      allowAudit: false,
      ...pairingFlag,
    };
  }

  const allowAudit = checkPolicyAccess(grant, "settings:read", nowMs, {
    ...(callerKind ? { callerKind } : {}),
  }).ok;
  return { unrestricted: true, allowAudit, ...pairingFlag };
}

export function isEmptyScope(scopeCtx: TelemetryScopeContext): boolean {
  return (
    !scopeCtx.unrestricted &&
    scopeCtx.allowedRunIds.length === 0 &&
    scopeCtx.allowedCampaignIds.length === 0
  );
}

export function isRunIdAllowedInScope(
  scopeCtx: TelemetryScopeContext,
  runId: string,
  runsById?: Readonly<Record<string, TelemetryRunRef>>,
): boolean {
  if (scopeCtx.unrestricted) return true;
  if (scopeCtx.allowedRunIds.includes(runId)) return true;
  const run = runsById?.[runId];
  if (run && scopeCtx.allowedCampaignIds.includes(run.campaignId)) return true;
  return false;
}

export function isCampaignIdAllowedInScope(
  scopeCtx: TelemetryScopeContext,
  campaignId: string,
): boolean {
  if (scopeCtx.unrestricted) return true;
  return scopeCtx.allowedCampaignIds.includes(campaignId);
}

/**
 * Checks whether a single telemetry row is readable under `scopeCtx`.
 * Scoped grants never see `system_log` or rows with `runId === null`.
 */
export function isRowAuthorized(
  scopeCtx: TelemetryScopeContext,
  row: { runId: string | null; campaignId: string | null; source?: string },
): boolean {
  if (scopeCtx.unrestricted) return true;
  if (row.source === "system_log") return false;
  if (!row.runId) return false;
  if (scopeCtx.allowedRunIds.includes(row.runId)) return true;
  if (row.campaignId && scopeCtx.allowedCampaignIds.includes(row.campaignId)) return true;
  return false;
}

/**
 * Appends mandatory parameterized `PolicyGrant` SQL scoping predicates to `where`/`params`.
 * Returns `false` when the scope is empty (caller must return empty results without querying).
 */
export function pushScopeClause(
  where: string[],
  params: unknown[],
  scopeCtx: TelemetryScopeContext,
  runExpr: string,
  campaignExpr: string,
  requireNonNullRun = true,
): boolean {
  if (scopeCtx.unrestricted) return true;
  if (isEmptyScope(scopeCtx)) return false;
  const orParts: string[] = [];
  if (scopeCtx.allowedRunIds.length > 0) {
    const p = params.push([...scopeCtx.allowedRunIds]);
    orParts.push(`${runExpr} = ANY($${p}::text[])`);
  }
  if (scopeCtx.allowedCampaignIds.length > 0) {
    const p = params.push([...scopeCtx.allowedCampaignIds]);
    orParts.push(`${campaignExpr} = ANY($${p}::text[])`);
  }
  const nullGuard = requireNonNullRun ? `${runExpr} IS NOT NULL AND ` : "";
  where.push(`${nullGuard}(${orParts.join(" OR ")})`);
  return true;
}

/**
 * Checks strict scope containment of a saved view's `(scopeRunIds, scopeCampaignIds)` within
 * the caller's grant scope. Workspace-wide views (`null`, `null`) are NEVER contained in a
 * scoped grant.
 */
export function isScopeArraysContained(
  scopeCtx: TelemetryScopeContext,
  scopeRunIds: readonly string[] | null,
  scopeCampaignIds: readonly string[] | null,
  runsById?: Readonly<Record<string, TelemetryRunRef>>,
): boolean {
  if (scopeCtx.unrestricted) return true;
  if (isEmptyScope(scopeCtx)) return false;
  const hasRuns = scopeRunIds !== null && scopeRunIds.length > 0;
  const hasCamps = scopeCampaignIds !== null && scopeCampaignIds.length > 0;
  if (!hasRuns && !hasCamps) return false;
  if (scopeRunIds !== null) {
    for (const rid of scopeRunIds) {
      if (!isRunIdAllowedInScope(scopeCtx, rid, runsById)) return false;
    }
  }
  if (scopeCampaignIds !== null) {
    for (const cid of scopeCampaignIds) {
      if (!isCampaignIdAllowedInScope(scopeCtx, cid)) return false;
    }
  }
  return true;
}

/**
 * Pre-flight scope check throwing `403 FORBIDDEN` when any explicitly requested `runId` or
 * `campaignId` (from parameters or parsed `q` chips) falls outside a scoped grant.
 */
export function assertRequestedScopeAllowed(
  scopeCtx: TelemetryScopeContext,
  requested: Readonly<{
    runIds?: Iterable<string>;
    campaignIds?: Iterable<string>;
  }>,
  runsById?: Readonly<Record<string, TelemetryRunRef>>,
): void {
  if (scopeCtx.unrestricted) return;
  if (requested.runIds) {
    for (const rid of requested.runIds) {
      if (!isRunIdAllowedInScope(scopeCtx, rid, runsById)) {
        throw new ThermiteError("FORBIDDEN", `Run "${rid}" is outside grant scope.`);
      }
    }
  }
  if (requested.campaignIds) {
    for (const cid of requested.campaignIds) {
      if (scopeCtx.allowedCampaignIds.length > 0) {
        if (!scopeCtx.allowedCampaignIds.includes(cid)) {
          throw new ThermiteError("FORBIDDEN", `Campaign "${cid}" is outside grant scope.`);
        }
      } else {
        // Run-only scoped grant: allow filtering by a campaign only if at least one allowed run
        // belongs to that campaign (SQL still restricts strictly to `allowedRunIds`).
        const belongsToAllowedRun = scopeCtx.allowedRunIds.some(
          (rid) => runsById?.[rid]?.campaignId === cid,
        );
        if (!belongsToAllowedRun) {
          throw new ThermiteError("FORBIDDEN", `Campaign "${cid}" is outside grant scope.`);
        }
      }
    }
  }
}
