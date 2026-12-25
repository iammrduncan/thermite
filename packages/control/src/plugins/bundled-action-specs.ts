import { type ActionDef, defineAction } from "@thermite/core/api";
import { z } from "zod";
import { DASHBOARDS_PLUGIN_ACTIONS } from "./dashboards/src/actions.ts";
import { NATS_PLUGIN_ACTIONS } from "./nats/actions.ts";
import { NOTEBOOKS_PLUGIN_ACTIONS } from "./notebooks/src/actions.ts";
import { THERMY_PLUGIN_ACTIONS } from "./thermy/src/actions.ts";
import { WEB_PLUGIN_ACTIONS } from "./web/src/actions.ts";

export type BundledPluginId = "thermy" | "notebooks" | "nats" | "web" | "dashboards" | "git-sync";

export type BundledPluginActionSpec = ActionDef & {
  readonly pluginId: BundledPluginId;
  readonly idempotent: boolean;
  readonly mcp: NonNullable<ActionDef["mcp"]>;
};

const runIdScope = (input: { runId: string }) => ({ runId: input.runId });

const RunGitModeOutputSchema = z
  .enum(["remote_push", "internal_mirror", "internal_managed"])
  .optional()
  .describe("Effective run Git sync mode used during champion synchronization.");

export const GIT_SYNC_PLUGIN_ACTIONS = {
  sync_now: defineAction({
    name: "git-sync.sync_now",
    summary: "Sync the champion commit of a run according to its git policy.",
    capability: "git-sync:write",
    http: { method: "POST", path: "/v1/plugins/git-sync/sync" },
    input: z.object({
      runId: z.string().min(1).describe("Run ID whose champion commit should be synchronized."),
      attemptId: z
        .string()
        .min(1)
        .optional()
        .describe("Optional specific attempt ID to sync (defaults to the run's current champion)."),
    }),
    output: z.object({
      ok: z.boolean().describe("Whether synchronization completed without error."),
      mode: RunGitModeOutputSchema,
      ref: z
        .string()
        .optional()
        .describe("Git branch or tag ref updated on Control and/or the remote."),
      prUrl: z
        .string()
        .optional()
        .describe("Pull request or merge request URL when onChampion is pr."),
      error: z.string().optional().describe("Redacted error message when ok is false."),
    }),
    extractScope: runIdScope,
  }),

  pull_bundle: defineAction({
    name: "git-sync.pull_bundle",
    summary: "Create a full or incremental git bundle for fast thermite pull.",
    capability: "git-sync:read",
    http: { method: "POST", path: "/v1/plugins/git-sync/pull" },
    input: z.object({
      runId: z.string().min(1).describe("Run ID whose bare repository commits should be bundled."),
      sinceCommit: z
        .string()
        .min(1)
        .optional()
        .describe("Optional base commit SHA to generate an incremental bundle from."),
      outputPath: z
        .string()
        .min(1)
        .describe("Relative output file path confined inside Control's configured bundlesDir."),
    }),
    output: z.object({
      bundlePath: z.string().describe("Resolved path to the generated Git bundle file."),
      commit: z.string().describe("Tip commit SHA packaged into the bundle."),
      incremental: z
        .boolean()
        .describe("True when an incremental bundle was produced relative to sinceCommit."),
      bytes: z.number().int().nonnegative().describe("Size of the generated bundle file in bytes."),
    }),
    extractScope: runIdScope,
  }),

  push_to_remote: defineAction({
    name: "git-sync.push_to_remote",
    summary: "Push a run's champion, frontier, or branch to an explicit remote repository URL.",
    capability: "git-sync:write",
    http: { method: "POST", path: "/v1/plugins/git-sync/push-to-remote" },
    input: z.object({
      runId: z.string().min(1).describe("Run ID whose latest champion or frontier commit to push."),
      targetRemoteUrl: z
        .string()
        .min(1)
        .describe("Destination Git remote URL (HTTPS, SSH, or permitted local path)."),
      branch: z
        .string()
        .min(1)
        .optional()
        .describe("Destination branch name (defaults to the run's configured Thermite branch)."),
      gitCredentialId: z
        .string()
        .min(1)
        .optional()
        .describe("Optional saved Control Git credential ID to authenticate the push."),
    }),
    output: z.object({
      ok: z.literal(true).describe("Confirmation that the remote push succeeded."),
      runId: z.string().describe("Run ID that was pushed."),
      remoteUrl: z.string().describe("Target remote repository URL pushed to."),
      ref: z.string().describe("Full destination Git ref updated (refs/heads/<branch>)."),
      branch: z.string().describe("Destination branch name updated."),
      commit: z.string().describe("Commit SHA pushed to the remote."),
    }),
    extractScope: runIdScope,
  }),
} as const;

function toSpecs(
  pluginId: BundledPluginId,
  defs: Readonly<Record<string, ActionDef>>,
): BundledPluginActionSpec[] {
  return Object.values(defs).map((def) => ({
    ...def,
    pluginId,
    idempotent: def.idempotent === true,
    mcp: def.mcp ?? {},
  }));
}

/**
 * Pure, zero-I/O declarative registry of all 56 default-on bundled Control plugin actions.
 * Imported directly by docs, OpenAPI, and Website generators without booting Postgres, NATS,
 * or reading plugin manifests/migrations from disk.
 */
export const BUNDLED_PLUGIN_ACTION_SPECS: readonly BundledPluginActionSpec[] = Object.freeze([
  ...toSpecs("thermy", THERMY_PLUGIN_ACTIONS),
  ...toSpecs("notebooks", NOTEBOOKS_PLUGIN_ACTIONS),
  ...toSpecs("nats", NATS_PLUGIN_ACTIONS),
  ...toSpecs("web", WEB_PLUGIN_ACTIONS),
  ...toSpecs("dashboards", DASHBOARDS_PLUGIN_ACTIONS),
  ...toSpecs("git-sync", GIT_SYNC_PLUGIN_ACTIONS),
]);
