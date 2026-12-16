import { randomUUID } from "node:crypto";
import {
  isValidAttemptArtifactName,
  MAX_DYNAMIC_HIDDEN_FILES_BYTES,
  sanitizeHiddenFeedbackCategory,
} from "@thermite/core/api";
import { ThermiteError } from "@thermite/core/errors";
import type * as M from "@thermite/core/machine";
import type * as P from "@thermite/core/plugin";
import { createInMemoryPersistence, type LlmExchangeRecord } from "@thermite/harness-libfx";
import type { LlmExchangeStore } from "../telemetry/llm-store.ts";
import { evaluateGuards } from "./judge.ts";
import type {
  HarnessModelConfig,
  JobRunContext,
  JobRunResult,
  ModelConfigResolver,
  ResolvedAttemptModel,
} from "./scheduler.ts";

type R<T> = Readonly<T>;

const INTERNAL_METRIC_KEYS = new Set([
  "direction_max",
  "scale_diff",
  "deterministic",
  "min_effect",
  "equivalence_band",
  "looks",
  "min_blocks_to_promote",
  "max_blocks",
  "early_stopped_at_block",
  "early_stop_regress",
  "early_stop_futile",
  "heldOutOk",
]);
const BLOCK_KEY_RE = /^[bc]_\d+$/;

export type JudgeGeneratorModelCallInput = R<{
  runId: string;
  attemptId: string;
  generatorId: string;
  req: P.HiddenInputModelRequest;
  signal?: AbortSignal;
}>;

export type JudgeGeneratorModelCaller = (
  input: JudgeGeneratorModelCallInput,
) => Promise<{ text: string }>;

export function findEnabledHiddenInputGenerators(
  pluginHost: P.PluginHost,
  campaignExtensions?: P.CampaignExtensions,
): readonly P.HiddenInputGenerator[] {
  const registered = pluginHost.getHiddenInputGenerators();
  if (!registered.length || !campaignExtensions) return [];
  return registered.filter((gen) => {
    const pname = gen.pluginName?.trim();
    if (!pname) return false;
    return campaignExtensions[pname]?.enabled === true;
  });
}

export function validateAndEncodeHiddenFiles(
  files: readonly P.HiddenInputFile[],
): readonly M.JobHiddenFileSpec[] {
  const seen = new Set<string>();
  const encoded: M.JobHiddenFileSpec[] = [];
  let totalBytes = 0;
  for (const file of files) {
    if (!isValidAttemptArtifactName(file.name)) {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        `Invalid dynamic hidden file name "${file.name}".`,
      );
    }
    if (seen.has(file.name)) {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        `Duplicate dynamic hidden file name "${file.name}".`,
      );
    }
    seen.add(file.name);
    const buf =
      typeof file.content === "string"
        ? Buffer.from(file.content, "utf8")
        : Buffer.from(file.content.buffer, file.content.byteOffset, file.content.byteLength);
    totalBytes += buf.byteLength;
    if (totalBytes > MAX_DYNAMIC_HIDDEN_FILES_BYTES) {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        `Dynamic hidden files exceed ${MAX_DYNAMIC_HIDDEN_FILES_BYTES} byte limit.`,
      );
    }
    encoded.push({
      name: file.name,
      contentBase64: buf.toString("base64"),
    });
  }
  return encoded;
}

export function extractPublicMetrics(
  candidateMetrics?: R<Record<string, number>>,
): R<Record<string, number>> {
  const out: Record<string, number> = {};
  if (!candidateMetrics) return out;
  for (const [k, v] of Object.entries(candidateMetrics)) {
    if (typeof v !== "number" || !Number.isFinite(v)) continue;
    if (INTERNAL_METRIC_KEYS.has(k) || BLOCK_KEY_RE.test(k)) continue;
    out[k] = v;
  }
  return out;
}

export function extractDynamicFeedbackCategory(res: JobRunResult): string | undefined {
  const direct = sanitizeHiddenFeedbackCategory(res.hiddenFeedbackCategory);
  if (direct) return direct;
  if (!res.output) return undefined;
  const lines = res.output.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const trimmed = lines[i]?.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
      const rec = parsed as Record<string, unknown>;
      return (
        sanitizeHiddenFeedbackCategory(rec.hidden_feedback_category) ??
        sanitizeHiddenFeedbackCategory(rec.feedback_category)
      );
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function buildGeneratorInstructions(req: P.HiddenInputModelRequest): string {
  const base = req.system.trim();
  if (!req.jsonSchema) return base;
  const schemaBlock = `Respond ONLY with valid JSON conforming to this JSON Schema:\n${JSON.stringify(req.jsonSchema)}`;
  return base ? `${base}\n\n${schemaBlock}` : schemaBlock;
}

export function createJudgeGeneratorModelCaller(opts: {
  harness: P.HarnessPlugin;
  modelConfig: HarnessModelConfig | ModelConfigResolver;
  campaignId?: string | null;
  llmExchangeStore?: LlmExchangeStore;
  now?: () => number;
}): JudgeGeneratorModelCaller {
  let seq = 0;
  const clock = opts.now ?? (() => Date.now());
  return async ({ runId, attemptId, generatorId, req, signal }) => {
    const resolved: ResolvedAttemptModel =
      typeof opts.modelConfig === "function"
        ? await opts.modelConfig({ runId, role: "judge", attemptId })
        : {
            config: opts.modelConfig,
            provenance: {
              providerId: opts.modelConfig.provider.id,
              modelId: opts.modelConfig.model.id,
              harness: opts.harness.id,
            },
          };
    const safePart = (raw: string, max: number): string =>
      raw
        .replace(/[^A-Za-z0-9._-]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, max) || "x";
    const sessionId =
      `judge-gen_${safePart(runId, 64)}_${safePart(attemptId, 64)}_${safePart(generatorId, 64)}_${++seq}`.slice(
        0,
        255,
      );
    const startedAtMs = clock();
    let capturedByStore = false;
    const unsub = opts.llmExchangeStore?.subscribe((frame) => {
      if (frame.meta?.sessionId === sessionId) capturedByStore = true;
    });
    const model =
      req.maxTokens !== undefined
        ? { ...resolved.config.model, maxOutputTokens: req.maxTokens }
        : resolved.config.model;
    const session = await opts.harness.openSession({
      sessionId,
      role: "judge_generator",
      attemptId,
      model,
      provider: resolved.config.provider,
      instructions: buildGeneratorInstructions(req),
      credentials: resolved.config.credentials,
      ...(resolved.config.onCredentials ? { onCredentials: resolved.config.onCredentials } : {}),
      ...(resolved.config.refreshLock ? { refreshLock: resolved.config.refreshLock } : {}),
      tools: [],
      persistence: createInMemoryPersistence(),
    });
    let text = "";
    let tokensIn = 0;
    let tokensOut = 0;
    let cacheReadTokens = 0;
    let cacheWriteTokens = 0;
    let reasoningTokens = 0;
    let costUsd: number | null = null;
    let stopReason: string | null = null;
    let errorMessage: string | null = null;
    let ttftMs: number | null = null;
    try {
      for await (const ev of session.runTurn(req.prompt, {
        turnId: `judge-gen-${seq}`,
        limits: {
          ...(resolved.config.limits ?? {}),
          maxTurns: 1,
          ...(req.maxTokens !== undefined ? { maxTokens: req.maxTokens } : {}),
        },
        signal,
      })) {
        if (ev.type === "text_delta") {
          if (ttftMs === null) ttftMs = Math.max(0, clock() - startedAtMs);
          text += ev.delta;
        } else if (ev.type === "model_usage") {
          tokensIn += ev.usage.tokensIn;
          tokensOut += ev.usage.tokensOut;
          cacheReadTokens += ev.usage.cachedIn ?? 0;
          cacheWriteTokens += ev.usage.cacheWriteIn ?? 0;
          reasoningTokens += ev.usage.reasoning ?? 0;
          if (typeof ev.usage.costUsd === "number" && Number.isFinite(ev.usage.costUsd)) {
            costUsd = (costUsd ?? 0) + ev.usage.costUsd;
          }
        } else if (ev.type === "turn_end") {
          stopReason = ev.stopReason;
          if (ev.error) errorMessage = ev.error;
        }
      }
      return { text };
    } catch (err) {
      errorMessage = err instanceof Error ? err.message : String(err);
      stopReason = "error";
      throw err;
    } finally {
      unsub?.();
      await session.close().catch(() => undefined);
      if (opts.llmExchangeStore) {
        if (!capturedByStore) {
          const rec: LlmExchangeRecord = {
            requestId: randomUUID(),
            runId,
            campaignId: opts.campaignId ?? null,
            attemptId,
            laneId: null,
            role: "judge_generator",
            sessionId,
            turnId: `judge-gen-${seq}`,
            providerId: resolved.config.provider.id,
            modelId: resolved.config.model.id,
            apiShape: resolved.config.provider.apiShape,
            purpose: "auxiliary",
            retryAttempt: 0,
            httpStatus: errorMessage ? 500 : 200,
            startedAtMs,
            ttftMs,
            durationMs: Math.max(0, clock() - startedAtMs),
            tokensIn,
            tokensOut,
            cacheReadTokens,
            cacheWriteTokens,
            reasoningTokens,
            costUsd,
            stopReason,
            errorMessage,
            requestBody: {
              system: req.system,
              prompt: req.prompt,
              ...(req.maxTokens !== undefined ? { maxTokens: req.maxTokens } : {}),
              ...(req.jsonSchema ? { jsonSchema: req.jsonSchema } : {}),
            },
            responseBody: errorMessage ? { error: errorMessage } : { text },
          };
          opts.llmExchangeStore.record(rec);
        }
        await opts.llmExchangeStore.flush().catch(() => undefined);
      }
    }
  };
}

export type DynamicHiddenStageInput = R<{
  runId: string;
  attemptId: string;
  laneId: string;
  commitRef: string;
  machineId: string;
  deviceIds: readonly string[];
  snapshotDir: string;
  diff: string;
  changedFiles: readonly string[];
  staticCandidateMetrics: R<Record<string, number>>;
  publicArtifacts: readonly P.HiddenInputPublicArtifact[];
  generators: readonly P.HiddenInputGenerator[];
  guards?: readonly M.GuardMetric[];
  hiddenFeedback?: "binary" | "category";
  runtime?: M.CampaignRuntimeSpec;
  timeoutMs?: number;
  resourceLease?: M.ResourceLease;
  runSignal?: AbortSignal;
  callModel: JudgeGeneratorModelCaller;
  execDynamicJob: (
    hiddenFiles: readonly M.JobHiddenFileSpec[],
    ctx: JobRunContext,
  ) => Promise<JobRunResult>;
}>;

export type DynamicHiddenStageResult =
  | R<{ ran: false }>
  | R<{
      ran: true;
      passed: boolean;
      heldOutOk: 0 | 1;
      dynamicMetrics: R<Record<string, number>>;
      mergedCandidateMetrics: R<Record<string, number>>;
      dynamicSummary?: string;
      hiddenFeedbackSummary?: string;
      hiddenFeedbackCategory?: string;
      runtimeImageDigest?: string;
      runtimeCacheHit?: boolean;
    }>;

export async function runDynamicHiddenStage(
  input: DynamicHiddenStageInput,
): Promise<DynamicHiddenStageResult> {
  const publicMetrics = extractPublicMetrics(input.staticCandidateMetrics);
  const allFiles: P.HiddenInputFile[] = [];
  const summaries: string[] = [];

  for (const gen of input.generators) {
    if (input.runSignal?.aborted) {
      throw new ThermiteError("CONFLICT", "Run aborted before dynamic hidden input generation.");
    }
    const res = await gen.generate({
      runId: input.runId,
      attemptId: input.attemptId,
      commitRef: input.commitRef,
      diff: input.diff,
      changedFiles: input.changedFiles,
      publicMetrics,
      publicArtifacts: input.publicArtifacts,
      callModel: (req) =>
        input.callModel({
          runId: input.runId,
          attemptId: input.attemptId,
          generatorId: gen.id,
          req,
          signal: input.runSignal,
        }),
    });
    if (!res) continue;
    if (res.summary?.trim()) summaries.push(res.summary.trim());
    if (res.files?.length) {
      for (const f of res.files) allFiles.push(f);
    }
  }

  if (allFiles.length === 0) {
    return { ran: false };
  }

  const hiddenFiles = validateAndEncodeHiddenFiles(allFiles);
  const dynamicSummary = summaries.length > 0 ? summaries.join("; ").slice(0, 512) : undefined;

  const dynamicRes = await input.execDynamicJob(hiddenFiles, {
    snapshotDir: input.snapshotDir,
    commitRef: input.commitRef,
    role: "held_out",
    executionRole: "judge",
    includeHidden: true,
    hiddenFiles,
    captureOutput: true,
    ...(input.runtime ? { runtime: input.runtime } : {}),
    ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    ...(input.resourceLease ? { resourceLease: input.resourceLease } : {}),
    ...(input.runSignal ? { runSignal: input.runSignal } : {}),
  });

  const dynamicMetrics: Record<string, number> = {};
  if (dynamicRes.metrics?.extra) {
    for (const [k, v] of Object.entries(dynamicRes.metrics.extra)) {
      if (typeof v !== "number" || !Number.isFinite(v)) continue;
      if (k === "primary" || INTERNAL_METRIC_KEYS.has(k) || BLOCK_KEY_RE.test(k)) continue;
      dynamicMetrics[k] = v;
    }
  }
  if (dynamicRes.metrics?.primary !== undefined && Number.isFinite(dynamicRes.metrics.primary)) {
    if (dynamicMetrics.dynamic_primary === undefined) {
      dynamicMetrics.dynamic_primary = dynamicRes.metrics.primary;
    }
  }

  const mergedCandidateMetrics: Record<string, number> = {
    ...input.staticCandidateMetrics,
    ...dynamicMetrics,
  };

  const jobOk = dynamicRes.outcome === "ok" && dynamicRes.passed !== false;
  const guardsRes = input.guards?.length
    ? evaluateGuards(input.guards, mergedCandidateMetrics)
    : { ok: true, violations: [], checked: {} };
  const passed = jobOk && guardsRes.ok;
  const heldOutOk: 0 | 1 = passed ? 1 : 0;
  mergedCandidateMetrics.heldOutOk = heldOutOk;

  let hiddenFeedbackCategory: string | undefined;
  let hiddenFeedbackSummary: string | undefined;
  if (!passed) {
    hiddenFeedbackCategory = extractDynamicFeedbackCategory(dynamicRes);
    hiddenFeedbackSummary =
      input.hiddenFeedback === "category" && hiddenFeedbackCategory
        ? hiddenFeedbackCategory
        : "Hidden verification failed.";
  }

  return {
    ran: true,
    passed,
    heldOutOk,
    dynamicMetrics,
    mergedCandidateMetrics,
    ...(dynamicSummary !== undefined ? { dynamicSummary } : {}),
    ...(hiddenFeedbackSummary !== undefined ? { hiddenFeedbackSummary } : {}),
    ...(hiddenFeedbackCategory !== undefined ? { hiddenFeedbackCategory } : {}),
    ...(dynamicRes.runtimeImageDigest !== undefined
      ? { runtimeImageDigest: dynamicRes.runtimeImageDigest }
      : {}),
    ...(dynamicRes.runtimeCacheHit !== undefined
      ? { runtimeCacheHit: dynamicRes.runtimeCacheHit }
      : {}),
  };
}
