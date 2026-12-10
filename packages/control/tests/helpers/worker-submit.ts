import type { HarnessTool } from "@thermite/core/plugin";

export type WorkerSubmitOptions = Readonly<{
  goalId?: string;
  ideaId?: string;
  summary?: string;
  prompt?: string;
  instructions?: string;
  runPreview?: boolean;
  check?: boolean;
  build?: boolean;
  allowRegressionOverride?: boolean;
  overrideReason?: string;
  callIdPrefix?: string;
}>;

export type WorkerSubmitResult = Readonly<{
  mode: "goal" | "hill_climb";
  goalId?: string;
  ideaId?: string;
  preview?: unknown;
  submit?: unknown;
}>;

function extractGoalIdFromText(text: string): string | undefined {
  return (
    /Spotlight Focus Goal \(([^)]+)\)/.exec(text)?.[1] ??
    /run_experiment\(\{\s*goalId:\s*"([^"]+)"/.exec(text)?.[1] ??
    /submit_attempt\(\{\s*goalId:\s*"([^"]+)"/.exec(text)?.[1]
  );
}

function extractIdeaIdFromText(text: string): string | undefined {
  const fromPrompt =
    /Assigned Idea \[([^\]]+)\]/.exec(text)?.[1] ??
    /run_experiment\(\{\s*ideaId:\s*"([^"]+)"/.exec(text)?.[1] ??
    /submit_attempt\(\{\s*ideaId:\s*"([^"]+)"/.exec(text)?.[1];
  return fromPrompt && !fromPrompt.startsWith("<") ? fromPrompt : undefined;
}

/**
 * Invokes the real worker-verified submission tools (`propose_idea`, `run_experiment`,
 * `submit_attempt`) from a scripted mock harness turn without bypassing any Control gate.
 */
export async function submitWorkerTools(
  tools: readonly HarnessTool[],
  opts: WorkerSubmitOptions = {},
): Promise<WorkerSubmitResult> {
  const submitTool = tools.find((t) => t.name === "submit_attempt");
  if (!submitTool) {
    throw new Error("submit_attempt tool not found on worker toolset");
  }
  const props = (submitTool.inputSchema as { properties?: Record<string, unknown> })?.properties;
  const mode: "goal" | "hill_climb" = props && "goalId" in props ? "goal" : "hill_climb";
  const prefix = opts.callIdPrefix ?? "ws";
  const mkCtx = (suffix: string) => ({
    callId: `${prefix}-${suffix}`,
    signal: new AbortController().signal,
  });
  const summary = opts.summary ?? "Apply verified changes";
  const combinedText = `${opts.instructions ?? ""}\n${opts.prompt ?? ""}`;
  const previewTool = tools.find((t) => t.name === "run_experiment");

  if (mode === "goal") {
    const goalId = opts.goalId ?? extractGoalIdFromText(combinedText) ?? "g1";
    let preview: unknown;
    if (previewTool && opts.runPreview !== false) {
      preview = await previewTool.execute(
        {
          goalId,
          ...(opts.build !== undefined ? { build: opts.build } : {}),
          check: opts.check ?? true,
        },
        mkCtx("preview"),
      );
    }
    const submit = await submitTool.execute({ goalId, summary }, mkCtx("submit"));
    return { mode, goalId, ...(preview !== undefined ? { preview } : {}), submit };
  }

  let ideaId = opts.ideaId ?? extractIdeaIdFromText(combinedText);
  if (!ideaId) {
    const proposeTool = tools.find((t) => t.name === "propose_idea");
    if (proposeTool) {
      const created = (await proposeTool.execute(
        {
          title: summary.slice(0, 80),
          hypothesis: summary,
          claimForSelf: true,
        },
        mkCtx("propose"),
      )) as { ideaId?: string };
      if (typeof created?.ideaId === "string" && created.ideaId) {
        ideaId = created.ideaId;
      }
    }
  }
  if (!ideaId) {
    throw new Error("Unable to resolve or self-claim a Hill-Climb ideaId for submit_attempt");
  }
  let preview: unknown;
  if (previewTool && opts.runPreview !== false) {
    preview = await previewTool.execute({ ideaId }, mkCtx("preview"));
  }
  const submit = await submitTool.execute(
    {
      ideaId,
      summary,
      ...(opts.allowRegressionOverride ? { allowRegressionOverride: true } : {}),
      ...(opts.overrideReason ? { overrideReason: opts.overrideReason } : {}),
    },
    mkCtx("submit"),
  );
  return { mode, ideaId, ...(preview !== undefined ? { preview } : {}), submit };
}
