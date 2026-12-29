import { capabilityMatches, type PolicyGrant } from "@thermite/core/policy";

function grantInScope(grant: PolicyGrant, runId?: string, campaignId?: string): boolean {
  const { runIds, campaignIds } = grant.scope ?? {};
  const hasRun = runIds !== undefined && runId !== undefined && runIds.includes(runId);
  if (campaignIds && campaignId !== undefined && !campaignIds.includes(campaignId)) return false;
  if (runIds && (runId === undefined || !hasRun)) return false;
  return true;
}

export function canGrantEditRun(
  grant: PolicyGrant | null | undefined,
  runId?: string,
  campaignId?: string,
): boolean {
  if (!grant || grant.revoked) return false;
  if (!grantInScope(grant, runId, campaignId)) return false;
  return grant.capabilities.some((c) => capabilityMatches(c, "runs:write"));
}

export function canGrantEditJudge(
  grant: PolicyGrant | null | undefined,
  runId?: string,
  campaignId?: string,
): boolean {
  if (!grant || grant.revoked) return false;
  if (!grantInScope(grant, runId, campaignId)) return false;
  return grant.capabilities.some((c) => capabilityMatches(c, "runs:edit_judge"));
}
