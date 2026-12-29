import type { ThermiteClient } from "@thermite/core/client";
import type * as Api from "./api.ts";
import type { CampaignExtensions } from "./plugin-bridge.ts";

export type CampaignDraftEntry = Api.CampaignDraftEntry;
export type CampaignDraftStatus = Api.CampaignDraftStatus;
export type CampaignDraftSummary = Api.CampaignDraftSummary;
export type CampaignDraftDetail = Api.CampaignDraftDetail;
export type CampaignDraftSaveInput = Api.CampaignDraftSaveInput;

export interface CampaignDraftStructuredState {
  readonly rawYamlMode?: boolean;
  readonly device?: string;
  readonly allocation?: Api.ResourceAllocation;
  readonly parallelism?: Api.RunParallelismConfig;
  readonly modelConfig?: Api.RunModelConfig;
  readonly extensions?: CampaignExtensions;
  readonly gitAuthChoice?: string;
  readonly step?: "guided" | "manual";
  readonly parentRunId?: string;
  readonly parentHandoffRef?: string;
}

export function parseDraftStructuredState(
  raw: Record<string, unknown> | null | undefined,
): CampaignDraftStructuredState {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: {
    rawYamlMode?: boolean;
    device?: string;
    allocation?: Api.ResourceAllocation;
    parallelism?: Api.RunParallelismConfig;
    modelConfig?: Api.RunModelConfig;
    extensions?: CampaignExtensions;
    gitAuthChoice?: string;
    step?: "guided" | "manual";
    parentRunId?: string;
    parentHandoffRef?: string;
  } = {};
  if (typeof raw.rawYamlMode === "boolean") out.rawYamlMode = raw.rawYamlMode;
  if (typeof raw.device === "string" && raw.device.trim()) out.device = raw.device.trim();
  if (raw.allocation && typeof raw.allocation === "object" && !Array.isArray(raw.allocation)) {
    out.allocation = raw.allocation as Api.ResourceAllocation;
  }
  if (raw.parallelism && typeof raw.parallelism === "object" && !Array.isArray(raw.parallelism)) {
    out.parallelism = raw.parallelism as Api.RunParallelismConfig;
  }
  if (raw.modelConfig && typeof raw.modelConfig === "object" && !Array.isArray(raw.modelConfig)) {
    out.modelConfig = raw.modelConfig as Api.RunModelConfig;
  }
  if (raw.extensions && typeof raw.extensions === "object" && !Array.isArray(raw.extensions)) {
    out.extensions = raw.extensions as CampaignExtensions;
  }
  if (typeof raw.gitAuthChoice === "string" && raw.gitAuthChoice.trim()) {
    out.gitAuthChoice = raw.gitAuthChoice.trim();
  }
  if (raw.step === "guided" || raw.step === "manual") out.step = raw.step;
  if (typeof raw.parentRunId === "string" && raw.parentRunId.trim()) {
    out.parentRunId = raw.parentRunId.trim();
  }
  if (typeof raw.parentHandoffRef === "string" && raw.parentHandoffRef.trim()) {
    out.parentHandoffRef = raw.parentHandoffRef.trim();
  }
  return out;
}

export function parseDraftDryRun(
  raw: Record<string, unknown> | null | undefined,
): Api.DryRunOut | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (typeof raw.valid !== "boolean" || typeof raw.mode !== "string") return null;
  return raw as unknown as Api.DryRunOut;
}

export function isLaunchedDraft(
  draft: Pick<CampaignDraftSummary, "status" | "launchedRunId"> | null | undefined,
): boolean {
  return draft?.status === "launched";
}

export function buildDraftRouteHash(
  draftId: string,
  opts?: Readonly<{ path?: "guided" | "manual"; focus?: string }>,
): string {
  const sp = new URLSearchParams();
  sp.set("draft", draftId);
  if (opts?.path === "manual") sp.set("path", "manual");
  if (opts?.focus) sp.set("focus", opts.focus);
  return `#/campaigns/new?${sp.toString()}`;
}

export async function listCampaignDrafts(
  client: ThermiteClient,
  opts?: Readonly<{ limit?: number; includeLaunched?: boolean }>,
): Promise<readonly CampaignDraftSummary[]> {
  try {
    const res = await client.call("campaigns.drafts_list", {
      ...(opts?.limit !== undefined ? { limit: opts.limit } : {}),
      ...(opts?.includeLaunched !== undefined ? { includeLaunched: opts.includeLaunched } : {}),
    });
    return Array.isArray(res.drafts) ? res.drafts : [];
  } catch {
    return [];
  }
}

export async function getCampaignDraft(
  client: ThermiteClient,
  draftId: string,
): Promise<CampaignDraftDetail | null> {
  try {
    const res = await client.call("campaigns.drafts_get", { draftId });
    return res.draft ?? null;
  } catch {
    return null;
  }
}

export async function saveCampaignDraft(
  client: ThermiteClient,
  input: CampaignDraftSaveInput,
): Promise<CampaignDraftDetail | null> {
  try {
    const res = await client.call("campaigns.drafts_save", input);
    return res.draft ?? null;
  } catch {
    return null;
  }
}

export async function deleteCampaignDraft(
  client: ThermiteClient,
  draftId: string,
): Promise<boolean> {
  try {
    const res = await client.call("campaigns.drafts_delete", { draftId });
    return Boolean(res.deleted);
  } catch {
    return false;
  }
}

export function formatDraftAge(iso: string | undefined, nowMs = Date.now()): string {
  if (!iso) return "just now";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "just now";
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 45) return "just now";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  return `${days}d ago`;
}
