import { createHash } from "node:crypto";
import type * as M from "@thermite/core/machine";
import {
  AGENT_EXTENSION_APPROVALS_SETTING_KEY,
  type AgentExtensionApprovalRecord,
  type AgentExtensionRole,
  type AgentExtensionStage,
  type CampaignExtensions,
  type PluginHost,
  type PluginSql,
  parseAgentExtensionApprovals,
  type ResolveAgentExtensionsOptions,
  type ResolvedAgentExtensions,
  resolveAgentRoleExtensions,
} from "@thermite/core/plugin";
import { resolveSystemRegistriesSettings } from "@thermite/core/registries";
import { parseCampaignYaml } from "../campaigns/index.ts";

type R<T> = Readonly<T>;

export type GetAgentExtensionApprovalsFn = () =>
  | Promise<readonly AgentExtensionApprovalRecord[]>
  | readonly AgentExtensionApprovalRecord[];

export type IsOfflineModeFn = () => Promise<boolean> | boolean;

export type GetCampaignExtensionsFn = (
  run: M.RunState,
) => Promise<CampaignExtensions | undefined> | CampaignExtensions | undefined;

function sha256Utf8Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function parseJsonSetting(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

/** Reads live `settings.registries.offlineMode` directly from `thermite_settings`. */
export async function loadOfflineMode(sql: PluginSql): Promise<boolean> {
  const [row] = await sql<{ value: unknown }>`
    SELECT value FROM thermite_settings WHERE section = 'registries'
  `.catch(() => []);
  const raw = row !== undefined ? parseJsonSetting(row.value) : undefined;
  return resolveSystemRegistriesSettings(raw).offlineMode;
}

/** Reads and strictly validates Core-owned `thermite_settings.agent_extension_approvals`. */
export async function loadAgentExtensionApprovals(
  sql: PluginSql,
): Promise<readonly AgentExtensionApprovalRecord[]> {
  const [row] = await sql<{ value: unknown }>`
    SELECT value FROM thermite_settings WHERE section = ${AGENT_EXTENSION_APPROVALS_SETTING_KEY}
  `.catch(() => []);
  const raw = row !== undefined ? parseJsonSetting(row.value) : undefined;
  return parseAgentExtensionApprovals(raw);
}

export type SafeManifestExtensionMeta = R<{
  device?: string;
  repoUrl?: string;
  objective?: string;
  extensions?: CampaignExtensions;
}>;

/**
 * Extracts strictly non-secret metadata + Tier 2 `extensions` overrides from a run's `campaignYaml`.
 * Never extracts hidden tests, hidden repos, cases, or secrets.
 */
export function extractSafeManifestMeta(
  campaignYaml: string | undefined,
): SafeManifestExtensionMeta {
  if (!campaignYaml) return {};
  try {
    const parsed = parseCampaignYaml(campaignYaml);
    const m = parsed.manifest;
    if (!m) return {};
    return {
      ...(m.device ? { device: m.device } : {}),
      ...(m.repo ? { repoUrl: m.repo } : {}),
      ...(m.objective ? { objective: m.objective } : {}),
      ...(m.extensions ? { extensions: m.extensions } : {}),
    };
  } catch {
    return {};
  }
}

export function extractCampaignExtensions(
  campaignYaml: string | undefined,
): CampaignExtensions | undefined {
  return extractSafeManifestMeta(campaignYaml).extensions;
}

export function emptyResolvedAgentExtensions(role: AgentExtensionRole): ResolvedAgentExtensions {
  return {
    role,
    skills: [],
    promptSections: [],
    tools: [],
    readSkillFileTool: null,
    allSessionTools: [],
    promptMarkdown: "",
    skillsPromptBytes: 0,
    promptSectionsBytes: 0,
    rejectedSkills: [],
    rejectedTools: [],
    warnings: [],
  };
}

export function appendExtensionPrompt(base: string, promptMarkdown: string): string {
  const trimmed = promptMarkdown.trim();
  if (!trimmed) return base;
  return base.trim() ? `${base.trimEnd()}\n\n${trimmed}` : trimmed;
}

export type ResolveSessionAgentExtensionsParams = R<{
  pluginHost?: PluginHost;
  runId: string;
  campaignId?: string;
  mode: M.RunMode;
  role: AgentExtensionRole;
  stage: AgentExtensionStage;
  nowMs: number;
  offlineMode?: boolean;
  laneId?: string;
  attemptId?: string;
  device?: string;
  repoUrl?: string;
  objective?: string;
  machines?: readonly R<Record<string, unknown>>[];
  campaignExtensions?: CampaignExtensions;
  getAgentExtensionApprovals?: GetAgentExtensionApprovalsFn;
  isOfflineMode?: IsOfflineModeFn;
  additionalReservedToolNames?: Iterable<string>;
}>;

/**
 * Resolves `AgentRoleExtension`s (and legacy `BootstrapExtension`s at `teacher/bootstrap`) through
 * Core's structural Trust-Wall using Control's `node:crypto` SHA-256 verifier, live `offlineMode`,
 * Core-owned `agent_extension_approvals`, and Tier 2 `manifest.extensions`.
 *
 * Guarantees zero callbacks and zero extensions for internal `combiner`, zero I/O overhead when
 * no extensions are registered, and zero leakage of hidden tests, hidden results, or secrets.
 */
export async function resolveSessionAgentExtensions(
  params: ResolveSessionAgentExtensionsParams,
): Promise<ResolvedAgentExtensions> {
  const { pluginHost, role, stage } = params;
  if (!pluginHost || role === "combiner") {
    return emptyResolvedAgentExtensions(role);
  }

  // Zero idle I/O cost when no extensions are loaded (Tenet #3).
  if (typeof pluginHost.getAgentExtensions === "function") {
    const hasAgentExts = pluginHost.getAgentExtensions().length > 0;
    const hasBootExts =
      role === "teacher" &&
      stage === "bootstrap" &&
      (pluginHost.getBootstrapExtensions?.().length ?? 0) > 0;
    if (!hasAgentExts && !hasBootExts) {
      return emptyResolvedAgentExtensions(role);
    }
  }

  const ownerApprovals =
    role === "teacher" && params.getAgentExtensionApprovals
      ? await params.getAgentExtensionApprovals()
      : [];

  const resolvedOfflineMode =
    params.offlineMode !== undefined
      ? params.offlineMode
      : params.isOfflineMode !== undefined
        ? Boolean(await params.isOfflineMode())
        : undefined;

  const ctx = {
    runId: params.runId,
    ...(params.campaignId !== undefined ? { campaignId: params.campaignId } : {}),
    mode: params.mode,
    role,
    stage,
    nowMs: params.nowMs,
    ...(resolvedOfflineMode !== undefined ? { offlineMode: resolvedOfflineMode } : {}),
    ...(params.laneId !== undefined ? { laneId: params.laneId } : {}),
    ...(params.attemptId !== undefined ? { attemptId: params.attemptId } : {}),
    ...(params.device !== undefined ? { device: params.device } : {}),
    ...(params.repoUrl !== undefined ? { repoUrl: params.repoUrl } : {}),
    ...(params.objective !== undefined ? { objective: params.objective } : {}),
    ...(params.machines !== undefined ? { machines: params.machines } : {}),
  };

  const resolveOpts: ResolveAgentExtensionsOptions = {
    sha256: sha256Utf8Hex,
    ownerApprovals,
    ...(params.campaignExtensions ? { campaignExtensions: params.campaignExtensions } : {}),
    ...(params.additionalReservedToolNames
      ? { additionalReservedToolNames: params.additionalReservedToolNames }
      : {}),
  };

  if (typeof pluginHost.resolveAgentExtensions === "function") {
    return await pluginHost.resolveAgentExtensions(ctx, resolveOpts);
  }

  const fallbackOffline =
    resolvedOfflineMode !== undefined
      ? resolvedOfflineMode
      : Boolean(await pluginHost.isOfflineMode?.());
  return await resolveAgentRoleExtensions(
    pluginHost.getAgentExtensions?.() ?? [],
    { ...ctx, offlineMode: fallbackOffline },
    {
      ...resolveOpts,
      bootstrapExtensions: pluginHost.getBootstrapExtensions?.() ?? [],
    },
  );
}
