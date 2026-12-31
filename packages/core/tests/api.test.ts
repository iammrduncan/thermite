import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { z } from "zod";
import {
  API_RESOURCE_GROUP_IDS,
  API_RESOURCE_GROUP_MAP,
  API_RESOURCE_GROUPS,
  actionToJsonSchema,
  assertPluginCapability,
  buildInboxItemHash,
  CampaignDraftSaveInputSchema,
  CORE_ACTIONS,
  CORE_READ_ACTION_NAMES,
  type CoreActionHandlers,
  type CoreActionName,
  cliCommandPath,
  compileMcpTools,
  createDoorExecutor,
  type DoorAuditEntry,
  defineAction,
  definePluginAction,
  getCoreAction,
  isCoreApiResourceGroup,
  isCoreReadActionName,
  MAX_CAMPAIGN_DRAFT_YAML_BYTES,
  mcpToolName,
  normalizeInboxItemRef,
  PLUGIN_SLUG_RE,
  resolveInstallUrls,
  UsageTotalsSchema,
} from "../src/api/index.ts";
import { createThermiteClient } from "../src/client.ts";
import { isThermiteError, ThermiteError } from "../src/errors.ts";
import {
  isReactorReadActionName,
  REACTOR_READ_ACTION_NAMES,
  REACTOR_READ_CAPABILITY_SET,
} from "../src/plugin/index.ts";
import {
  CORE_CAPABILITIES,
  createGrantFromProfile,
  type PolicyGrant,
} from "../src/policy/index.ts";

const NOW = Date.parse("2026-11-28T12:00:00Z");

const ownerGrant = createGrantFromProfile({
  id: "g-owner",
  label: "Owner",
  profile: "owner",
  grantedBy: "owner-1",
});

const delegateGrant = createGrantFromProfile({
  id: "g-delegate",
  label: "Delegate",
  profile: "autonomous_delegate",
  grantedBy: "owner-1",
});

const operatorGrant = createGrantFromProfile({
  id: "g-operator",
  label: "Operator",
  profile: "operator",
  grantedBy: "owner-1",
});

const viewerGrant = createGrantFromProfile({
  id: "g-viewer",
  label: "Viewer",
  profile: "viewer",
  grantedBy: "owner-1",
});

function buildAllCoreHandlers(): CoreActionHandlers {
  const sampleRun = {
    runId: "run-1",
    campaignId: "camp-1",
    mode: "hill_climb" as const,
    status: "running" as const,
    live: false,
    createdAt: "2026-11-28T00:00:00Z",
  };
  const sampleMachine = {
    machineId: "m-1",
    name: "workstation-1",
    status: "online" as const,
    wallPlugin: "wall-tools",
    wallVersion: "1.0.0",
    wallPassed: true,
    runnerVersion: "1.0.0-alpha.0",
    devices: [{ id: "cpu-0", kind: "cpu", name: "Host CPU", capabilities: ["avx2"] }],
  };
  const sampleCollection = {
    collectionId: "col-1",
    name: "Shared notes",
    kind: "shared" as const,
    description: "Cross-campaign notes",
  };
  const sampleGrantSummary = {
    id: "g-1",
    label: "CI",
    principalKind: "ci_token" as const,
    capabilities: ["runs:read"],
    grantedBy: "owner-1",
  };

  return {
    "campaigns.list": () => ({
      campaigns: [
        {
          campaignId: "camp-1",
          name: "matmul",
          mode: "hill_climb",
          repoUrl: null,
          yaml: "name: matmul\nmode: hill_climb\n",
          createdAt: "2026-11-28T00:00:00Z",
        },
      ],
    }),
    "campaigns.validate": () => ({ valid: true, errors: [], warnings: [] }),
    "campaigns.dry_run": () => ({
      valid: true,
      mode: "hill_climb",
      planSummary: "1 lane on cpu-0",
      matchedMachines: ["m-1"],
      warnings: [],
    }),
    "campaigns.inspect_repo": () => ({
      ok: true,
      resolvedBranch: "main",
      commitSha: "abc1234",
      totalFiles: 2,
      treeTruncated: false,
      files: ["README.md", "kernel.c"],
      snippets: [
        { path: "README.md", content: "# Demo\n", truncated: false, binary: false, sizeBytes: 7 },
      ],
      warnings: [],
    }),
    "campaigns.create": (i) => ({
      campaignId: "camp-1",
      name: i.name,
      mode: "hill_climb",
      createdAt: "2026-11-28T00:00:00Z",
    }),
    "campaigns.drafts_list": () => ({
      drafts: [
        {
          draftId: "draft_1",
          name: "matmul-draft",
          mode: "hill_climb",
          entry: "manual",
          status: "draft",
          createdAt: "2026-11-28T00:00:00Z",
          updatedAt: "2026-11-28T00:00:00Z",
        },
      ],
    }),
    "campaigns.drafts_get": (i) => ({
      draft: {
        draftId: i.draftId,
        name: "matmul-draft",
        mode: "hill_climb",
        entry: "manual",
        yaml: "name: matmul-draft\nmode: hill_climb\n",
        status: "draft",
        createdAt: "2026-11-28T00:00:00Z",
        updatedAt: "2026-11-28T00:00:00Z",
      },
    }),
    "campaigns.drafts_save": (i) => ({
      draft: {
        draftId: i.draftId ?? "draft_1",
        name: i.name ?? "",
        mode: i.mode ?? "hill_climb",
        entry: i.entry ?? "manual",
        yaml: i.yaml ?? "",
        status: "draft",
        createdAt: "2026-11-28T00:00:00Z",
        updatedAt: "2026-11-28T00:00:00Z",
      },
    }),
    "campaigns.drafts_delete": (i) => ({
      deleted: true as const,
      draftId: i.draftId,
    }),
    "events.list": () => ({
      events: [
        {
          seq: 1,
          at: NOW,
          type: "run.created",
          runId: "run-1",
          machineId: null,
          payload: {},
        },
      ],
    }),
    "logs.query": () => ({
      entries: [
        {
          id: "chunk:1:0",
          atMs: NOW,
          seq: 1,
          source: "attempt_log",
          stream: "stderr",
          level: "error",
          runId: "run-1",
          campaignId: "camp-1",
          attemptId: "att-1",
          jobId: "job:run-1:1",
          stepId: "goal_2",
          machineId: "m-1",
          laneId: "lane-1",
          modelId: null,
          providerId: null,
          requestId: null,
          outcome: "invalid",
          message: "CUDA error: illegal memory access",
        },
      ],
      nextCursor: null,
      retentionDays: 14,
      maxJobLogBytes: 2_097_152,
      backend: "pg",
    }),
    "logs.facets": () => ({
      totalMatched: 1,
      facets: {
        source: [{ value: "attempt_log", count: 1 }],
        stream: [{ value: "stderr", count: 1 }],
        level: [{ value: "error", count: 1 }],
        runId: [{ value: "run-1", count: 1 }],
        attemptId: [{ value: "att-1", count: 1 }],
        modelId: [],
        providerId: [],
        stepId: [{ value: "goal_2", count: 1 }],
        machineId: [{ value: "m-1", count: 1 }],
        outcome: [{ value: "invalid", count: 1 }],
      },
      histogram: [{ startMs: NOW - 60_000, endMs: NOW, total: 1, normal: 0, warn: 0, error: 1 }],
    }),
    "logs.context": (i) => ({
      targetId: i.entryId,
      streamId: "job:job:run-1:1",
      truncated: false,
      droppedBytes: 0,
      retainedUntilMs: NOW + 14 * 86_400_000,
      lines: [
        {
          id: i.entryId,
          atMs: NOW,
          seq: 1,
          source: "attempt_log",
          stream: "stderr",
          level: "error",
          runId: "run-1",
          campaignId: "camp-1",
          attemptId: "att-1",
          jobId: "job:run-1:1",
          stepId: "goal_2",
          machineId: "m-1",
          laneId: "lane-1",
          modelId: null,
          providerId: null,
          requestId: null,
          outcome: "invalid",
          message: "CUDA error: illegal memory access",
          isTarget: true,
        },
      ],
    }),
    "llm_requests.list": () => ({
      requests: [
        {
          requestId: "req-1",
          runId: "run-1",
          campaignId: "camp-1",
          attemptId: "att-1",
          laneId: "lane-1",
          role: "worker",
          sessionId: "sess-1",
          turnId: "turn-1",
          providerId: "anthropic",
          modelId: "claude-sonnet-4-5",
          apiShape: "anthropic_messages",
          purpose: "agent",
          retryAttempt: 0,
          httpStatus: 200,
          startedAtMs: NOW,
          ttftMs: 420,
          durationMs: 1850,
          tokensIn: 1200,
          tokensOut: 340,
          totalTokens: 1540,
          cacheReadTokens: 800,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          costUsd: 0.012,
          stopReason: "end_turn",
          errorMessage: null,
          payloadMode: "truncated",
          requestBytes: 4096,
          responseBytes: 1024,
          requestTruncated: false,
          responseTruncated: false,
        },
      ],
      nextCursor: null,
      captureLlmPayloads: "truncated",
      maxLlmPayloadBytes: 65_536,
    }),
    "llm_requests.get": (i) => ({
      requestId: i.requestId,
      runId: "run-1",
      campaignId: "camp-1",
      attemptId: "att-1",
      laneId: "lane-1",
      role: "worker",
      sessionId: "sess-1",
      turnId: "turn-1",
      providerId: "anthropic",
      modelId: "claude-sonnet-4-5",
      apiShape: "anthropic_messages",
      purpose: "agent",
      retryAttempt: 0,
      httpStatus: 200,
      startedAtMs: NOW,
      ttftMs: 420,
      durationMs: 1850,
      tokensIn: 1200,
      tokensOut: 340,
      totalTokens: 1540,
      cacheReadTokens: 800,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      costUsd: 0.012,
      stopReason: "end_turn",
      errorMessage: null,
      payloadMode: "truncated",
      requestBytes: 4096,
      responseBytes: 1024,
      requestTruncated: false,
      responseTruncated: false,
      requestBody: { system: "Optimize kernel", messages: [] },
      responseBody: { text: "Proposed change" },
      retainedUntilMs: NOW + 14 * 86_400_000,
    }),
    "runs.list": () => ({ runs: [sampleRun] }),
    "runs.get": (i) => ({ ...sampleRun, runId: i.runId, config: { live: false } }),
    "runs.start": (i) => ({ runId: "run-1", campaignId: i.campaignId, status: "running" }),
    "runs.pause": (i) => ({ runId: i.runId, status: "paused" }),
    "runs.resume": (i) => ({ runId: i.runId, status: "running" }),
    "runs.wrap_up": (i) => ({
      runId: i.runId,
      status: "running",
      wrapUpRequestedAt: NOW,
      wrapUpReason: "operator_requested" as const,
      mode: i.mode ?? ("drain" as const),
      alreadyRequested: false,
      resumedFromPause: false,
    }),
    "runs.close": (i) => ({ runId: i.runId, status: "closed" }),
    "runs.archive": (i) => ({
      runId: i.runId,
      archived: true,
      archivedAt: "2026-12-09T00:00:00.000Z",
    }),
    "runs.unarchive": (i) => ({ runId: i.runId, archived: false, archivedAt: null }),
    "runs.update_config": (i) => ({ runId: i.runId, config: i.patch }),
    "runs.get_campaign": (i) => ({
      runId: i.runId,
      campaignId: "camp-1",
      campaignName: "matmul",
      mode: "hill_climb",
      status: "running",
      repoUrl: null,
      revision: 0,
      judgeEpoch: 1,
      judgeContractDigest: "sha256:judge0",
      source: "run_snapshot",
      yaml: "name: matmul\nmode: hill_climb\nrun: ./bench\n",
      yamlSha256: "sha256:yaml0",
      manifest: { name: "matmul", mode: "hill_climb", run: "./bench" },
      mutability: {
        canEdit: true,
        canEditScope: true,
        canEditJudge: true,
        hasCurrentEpochAttempts: false,
        requiresJudgeConfirmation: false,
        runtimeFields: ["live"],
        scopeFields: ["editable_paths"],
        judgeFields: ["run"],
        immutableFields: ["mode"],
      },
      revisions: [],
    }),
    "runs.update_campaign": (i) => ({
      runId: i.runId,
      dryRun: Boolean(i.dryRun),
      changed: true,
      revision: 1,
      previousRevision: 0,
      judgeEpoch: 1,
      previousJudgeEpoch: 1,
      epochBumped: false,
      requiresRebaseline: false,
      appliedTier: "scope",
      changedFields: ["editable_paths"],
      diff: [{ field: "editable_paths", tier: "scope", reason: "Updated editable paths." }],
      unifiedDiff: "--- a/campaign.yaml\n+++ b/campaign.yaml\n",
      yaml: i.yaml ?? 'name: matmul\nmode: hill_climb\neditable_paths: ["src/**"]\n',
      yamlSha256: "sha256:yaml1",
      judgeContractDigest: "sha256:judge0",
      status: "running",
      resumed: false,
      resolvedNeedIds: [],
      warnings: [],
    }),
    "runs.confirm_bootstrap": (i) => ({
      runId: i.runId,
      status: "running",
      ...(i.yaml ? { yaml: i.yaml } : {}),
    }),
    "runs.retry_bootstrap": (i) => ({ runId: i.runId, status: "bootstrapping", attempt: 2 }),
    "runs.directives_mutate": (i) => ({
      runId: i.runId,
      directives: [
        {
          id: "dir_1",
          kind: i.kind ?? "focus",
          instruction: i.instruction ?? "Keep changes focused",
        },
      ],
    }),
    "runs.bootstrap_log": (i) => ({ runId: i.runId, entries: [] }),
    "runs.set_frontier": (i) => ({
      runId: i.runId,
      pinnedBaseAttemptId: i.attemptId,
      frontierAttemptId: i.attemptId,
      frontierGeneration: 1,
      ...(i.laneId ? { laneId: i.laneId } : {}),
    }),
    "runs.trigger_teacher": (i) => ({
      triggered: true,
      runId: i.runId,
      token: "teacher-tok-1",
    }),
    "runs.reset_lane": (i) => ({
      runId: i.runId,
      mode: i.mode ?? "fresh_session",
      lanes: [
        {
          laneId: i.laneId === "all" ? "lane-1" : i.laneId,
          status: i.mode === "pause" ? "paused" : "active",
          pauseReason: i.mode === "pause" ? "manual" : null,
          previousSessionGen: 1,
          sessionGen: i.mode === "pause" ? 1 : 2,
          abortedInFlightTurn: false,
          discardedWip: i.mode === "discard_wip",
          queuedNote: Boolean(i.note),
          skippedReason: null,
        },
      ],
    }),
    "ideas.list": (i) => ({
      runId: i.runId,
      ideas: [
        {
          ideaId: "idea:run-1:1",
          runId: i.runId,
          title: "Unroll GEMM inner loop",
          priority: "high",
          status: "queued",
          payload: { mode: "hill_climb", hypothesis: "Reduce branch overhead" },
          provenance: { producerKind: "owner", producerId: "owner-1" },
          dedupeKey: "hill_climb|unroll gemm inner loop",
          endorsements: 1,
          endorsedBy: ["owner:owner-1"],
          enqueuedAt: NOW,
          updatedAt: NOW,
          releaseRetries: 0,
        },
      ],
      total: 1,
    }),
    "ideas.enqueue": (i) => ({
      idea: {
        ideaId: i.ideaId ?? "idea:run-1:2",
        runId: i.runId,
        title: i.title,
        ...(i.body !== undefined ? { body: i.body } : {}),
        priority: i.priority,
        status: "queued",
        payload: i.payload ?? { mode: "goal" },
        provenance: { producerKind: i.producerKind ?? "owner", producerId: "owner-1" },
        dedupeKey: `goal|${i.title.toLowerCase()}`,
        endorsements: 1,
        endorsedBy: ["owner:owner-1"],
        enqueuedAt: NOW,
        updatedAt: NOW,
        releaseRetries: 0,
      },
      deduplicated: false,
    }),
    "ideas.update": (i) => ({
      idea: {
        ideaId: i.ideaId,
        runId: i.runId,
        title: i.title ?? "Unroll GEMM inner loop",
        priority: i.priority ?? "high",
        status: "queued",
        payload: i.payload ?? { mode: "goal" },
        provenance: { producerKind: "owner", producerId: "owner-1" },
        dedupeKey: "goal|unroll gemm inner loop",
        endorsements: 1,
        endorsedBy: ["owner:owner-1"],
        enqueuedAt: NOW,
        updatedAt: NOW,
        releaseRetries: 0,
      },
    }),
    "ideas.dismiss": (i) => ({
      idea: {
        ideaId: i.ideaId,
        runId: i.runId,
        title: "Unroll GEMM inner loop",
        priority: "normal",
        status: i.supersededByIdeaId ? "superseded" : "dismissed",
        payload: { mode: "goal" },
        provenance: { producerKind: "owner", producerId: "owner-1" },
        dedupeKey: "goal|unroll gemm inner loop",
        endorsements: 1,
        endorsedBy: ["owner:owner-1"],
        enqueuedAt: NOW,
        updatedAt: NOW,
        releaseRetries: 0,
        dismissedReason: i.reason,
        ...(i.supersededByIdeaId ? { supersededByIdeaId: i.supersededByIdeaId } : {}),
        dismissedAt: NOW,
      },
    }),
    "attempts.list": (i) => ({
      attempts: [
        {
          attemptId: "att-1",
          runId: i.runId,
          laneId: "lane-1",
          commitRef: "abc1234",
          summary: "vectorize inner loop",
          status: "judged",
          promoted: false,
        },
      ],
    }),
    "attempts.diff": (i) => ({
      attemptId: i.attemptId,
      runId: i.runId,
      commitRef: "abc1234",
      parentRef: null,
      files: ["kernel.c"],
      diffText: "diff --git a/kernel.c b/kernel.c\n",
    }),
    "attempts.logs": (i) => ({
      runId: i.runId,
      attemptId: i.attemptId,
      streams: [
        {
          streamId: "job:job:run-1:1",
          jobId: "job:run-1:1",
          source: "attempt_log",
          machineId: "m-1",
          outcome: "invalid",
          lineCount: 1,
          totalBytes: 34,
          keptBytes: 34,
          droppedBytes: 0,
          truncated: false,
          retainedUntilMs: NOW + 14 * 86_400_000,
        },
      ],
      entries: [],
      nextCursor: null,
      retentionDays: 14,
      maxJobLogBytes: 2_097_152,
    }),
    "attempts.rejudge": (i) => ({ runId: i.runId, attemptId: i.attemptId, jobId: "job-9" }),
    "attempts.invalidate": (i) => ({ runId: i.runId, attemptId: i.attemptId, invalidated: true }),
    "attempts.artifacts": () => ({
      artifacts: [
        {
          name: "report.json",
          sha256: "a".repeat(64),
          bytes: 18,
          mime: "application/json",
          createdAt: "2026-12-10T00:00:00Z",
        },
      ],
    }),
    "attempts.artifact_get": (i) => ({
      runId: i.runId,
      attemptId: i.attemptId,
      name: i.name,
      sha256: "a".repeat(64),
      bytes: 18,
      mime: "application/json",
      encoding: "base64" as const,
      contentBase64: "eyJvayI6dHJ1ZX0=",
      createdAt: "2026-12-10T00:00:00Z",
    }),
    "promotions.approve": (i) => ({ runId: i.runId, attemptId: i.attemptId, promoted: true }),
    "needs.list": () => ({
      needs: [
        {
          needId: "need-1",
          runId: "run-1",
          kind: "build_loop",
          summary: "5 identical build failures",
          status: "open",
        },
      ],
    }),
    "needs.resolve": (i) => ({
      needId: i.needId,
      resolution: i.resolution,
      resolvedAt: "2026-11-28T12:00:00Z",
    }),
    "machines.list": () => ({ machines: [sampleMachine] }),
    "machines.local_host_get": () => ({
      available: true,
      canConfigure: true,
      host: {
        hostname: "workstation-1",
        platform: "linux",
        arch: "x64",
        wallMode: "host",
        devices: sampleMachine.devices,
      },
      machine: sampleMachine,
      allowedDevices: null,
    }),
    "machines.local_host_configure": (i) => ({
      queued: true,
      requestId: "local-runner-1",
      devices: i.devices ?? null,
    }),
    "machines.get": (i) => ({ ...sampleMachine, machineId: i.machineId }),
    "machines.token_create": () => ({
      tokenId: "mtok-1",
      token: "join-token-value",
      expiresAt: "2026-11-28T13:00:00Z",
    }),
    "machines.enroll": () => ({
      machineId: "m-2",
      natsUrl: "tls://control.example:4222",
      status: "online",
      wsFallbackUrl: "wss://control.example/nats",
      busCaPem: "-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----\n",
    }),
    "machines.reverify": (i) => ({ queued: true, machineId: i.machineId }),
    "machines.prune_runtime_cache": (i) => ({
      queued: true,
      machineId: i.machineId,
      jobId: "prune-1",
    }),
    "machines.set_artifact_storage": (i) => ({
      machineId: i.machineId,
      artifactStorage: i.artifactStorage,
      previousStorage: "container_volume",
      updatedAt: "2026-12-05T05:00:00Z",
    }),
    "machines.set_artifact_plugins": (i) => ({
      machineId: i.machineId,
      artifactPlugins: [...i.artifactPlugins],
      previousArtifactPlugins: [],
      availableArtifactProviders: [...i.artifactPlugins],
      updatedAt: "2026-12-05T05:00:00Z",
    }),
    "machines.drain": (i) => ({ machineId: i.machineId, status: "draining" }),
    "machines.undrain": (i) => ({ machineId: i.machineId, status: "online" }),
    "machines.retire": (i) => ({ machineId: i.machineId, status: "retired" }),
    "machines.delete": (i) => ({
      machineId: i.machineId,
      deleted: true as const,
      deletedAt: "2026-12-31T00:00:00Z",
    }),
    "kb.collections_list": () => ({ collections: [sampleCollection] }),
    "kb.collection_create": (i) => ({
      collectionId: "col-2",
      name: i.name,
      kind: i.kind,
      ...(i.campaignId ? { campaignId: i.campaignId } : {}),
      ...(i.description ? { description: i.description } : {}),
      ...(i.autoGrantNewCampaigns !== undefined
        ? { autoGrantNewCampaigns: i.autoGrantNewCampaigns }
        : {}),
    }),
    "kb.collection_update": (i) => ({
      collectionId: i.collectionId,
      name: i.name ?? "Bench notes",
      kind: "shared",
      ...(i.description ? { description: i.description } : {}),
      ...(i.autoGrantNewCampaigns !== undefined
        ? { autoGrantNewCampaigns: i.autoGrantNewCampaigns }
        : {}),
    }),
    "kb.tree": (i) => ({
      collectionId: i.collectionId,
      prefix: i.prefix ?? "",
      entries: [
        {
          path: "lessons",
          name: "lessons",
          type: "folder",
          childCount: 2,
        },
        {
          path: "lessons/cache.md",
          name: "cache.md",
          type: "file",
          itemId: "item-1",
          kind: "lesson",
          title: "Cache blocking",
          updatedAt: "2026-11-28T00:00:00Z",
        },
      ],
    }),
    "kb.search": (i) => ({
      hits: [
        {
          itemId: "item-1",
          collectionId: "col-1",
          title: i.include_transcripts ? "With transcripts" : "Default search",
          snippet: i.query,
          score: 0.95,
          kind: "finding",
        },
      ],
    }),
    "kb.item_write": (i) => ({
      itemId: "item-1",
      versionId: "ver-1",
      collectionId: i.collectionId,
      ...(i.path ? { path: i.path } : {}),
      version: 1,
    }),
    "kb.item_get": (i) => ({
      item: {
        itemId: i.itemId,
        collectionId: "col-1",
        slot: "notes",
        kind: "note",
        version: 1,
        title: "Note",
        content: "Full details",
        authority: 70,
        updatedAt: "2026-11-28T00:00:00Z",
      },
    }),
    "kb.item_update": (i) => ({
      item: {
        itemId: i.itemId,
        collectionId: "col-1",
        slot: "notes",
        kind: i.kind ?? "lesson",
        version: 2,
        title: i.title ?? "Updated Note",
        content: i.content ?? "Updated details",
        authority: 90,
        updatedAt: "2026-11-28T12:00:00Z",
      },
    }),
    "kb.item_delete": (i) => ({
      itemId: i.itemId,
      collectionId: "col-1",
      deleted: true,
    }),
    "kb.item_upload": (i) => ({
      itemId: "item-up-1",
      versionId: "ver-1",
      collectionId: i.collectionId,
      path: i.path ?? `uploads/${i.filename}`,
      filename: i.filename,
      mime: i.mime ?? "text/markdown",
      rawSha256: "a".repeat(64),
      sizeBytes: 128,
      extractedChars: 128,
    }),
    "kb.grants_list": () => ({
      grants: [
        {
          granteeCollection: "col-camp",
          targetCollection: "col-shared",
          grantedBy: "owner-1",
          grantedAt: "2026-11-28T00:00:00Z",
        },
      ],
    }),
    "kb.grant_create": (i) => ({
      grant: {
        granteeCollection: i.granteeCollection,
        targetCollection: i.targetCollection,
        grantedBy: "owner-1",
        grantedAt: "2026-11-28T00:00:00Z",
      },
    }),
    "kb.grant_revoke": (i) => ({
      granteeCollection: i.granteeCollection,
      targetCollection: i.targetCollection,
      revoked: true,
    }),
    "settings.get": () => ({ settings: { theme: "thermite" } }),
    "settings.update": (i) => ({ settings: i.patch }),
    "providers.list": () => ({
      providers: [
        {
          id: "prv_1",
          kind: "anthropic",
          name: "Anthropic",
          authKind: "api_key",
          apiShape: "anthropic_messages",
          baseUrl: "https://api.anthropic.com/v1",
          enabled: true,
          hasSecret: true,
          isDefault: true,
          defaultModel: "claude-sonnet-4-5",
          defaultEffort: "high",
          createdAt: "2026-11-28T00:00:00Z",
          updatedAt: "2026-11-28T00:00:00Z",
        },
      ],
    }),
    "providers.catalog": () => ({
      providers: [
        {
          id: "anthropic",
          name: "Anthropic",
          about: "Claude models",
          group: "key",
          connect: "key",
          authKind: "api_key",
          apiShape: "anthropic_messages",
          models: "list",
        },
      ],
    }),
    "providers.models": (i) => ({
      providerId: i.providerId,
      models: [
        {
          id: "claude-sonnet-4-5",
          name: "Claude Sonnet 4.5",
          contextWindow: 200_000,
          supportsToolUse: true,
          supportsReasoning: true,
          supportedEfforts: ["low", "medium", "high"],
        },
      ],
      source: i.refresh ? "live" : "cache",
      cachedAt: "2026-11-28T12:00:00Z",
    }),
    "providers.update": (i) => ({
      provider: {
        id: i.providerId,
        kind: "anthropic",
        name: i.name ?? "Anthropic",
        authKind: "api_key",
        apiShape: "anthropic_messages",
        baseUrl: "https://api.anthropic.com/v1",
        enabled: i.enabled ?? true,
        hasSecret: true,
        isDefault: i.setAsWorkspaceDefault ?? true,
        ...(i.defaultModel ? { defaultModel: i.defaultModel } : {}),
        ...(i.defaultEffort ? { defaultEffort: i.defaultEffort } : {}),
        ...(i.modelIds ? { modelIds: i.modelIds } : {}),
        ...(i.contextWindow ? { contextWindow: i.contextWindow } : {}),
        createdAt: "2026-11-28T00:00:00Z",
        updatedAt: "2026-11-28T12:00:00Z",
      },
    }),
    "tokens.list": () => ({ grants: [sampleGrantSummary] }),
    "tokens.create": (i) => ({
      grant: { ...sampleGrantSummary, label: i.label, principalKind: i.principalKind },
      token: "tok-secret-placeholder",
    }),
    "tokens.revoke": (i) => ({ grantId: i.grantId, revoked: true }),
    "plugins.list": () => ({
      plugins: [
        {
          name: "git-sync",
          version: "1.0.0",
          description: "Git sync",
          enabled: true,
          bundled: true,
          updateAvailable: false,
        },
      ],
    }),
    "plugins.install": () => ({ name: "live-publish", version: "1.0.0", installed: true }),
    "plugins.set_enabled": (i) => ({ name: i.name, enabled: i.enabled }),
    "plugins.update": (i) => ({
      name: i.name,
      previousVersion: "1.0.0",
      version: i.version ?? "1.1.0",
      updated: true,
      source: "remote",
      reloadedLive: true,
      restartRecommended: false,
    }),
    "plugins.uninstall": (i) => ({ name: i.pluginName, uninstalled: true }),
    "terminal.input": (i) => ({ runId: i.runId, accepted: true }),
    "samples.matmul_cpu": () => ({
      name: "matmul-cpu",
      yaml: "name: matmul-cpu\nmode: hill_climb\n",
    }),
    "templates.list": () => ({
      templates: [
        {
          id: "matmul-cpu",
          name: "Matrix Multiply (CPU)",
          mode: "hill_climb",
          categories: ["cpu-systems"],
          tags: ["cpu", "c", "simd"],
          summary: "Optimize C GEMM inner loop for lower time_ms.",
          yamlUrl: "https://usethermite.com/examples/cpu-systems/matmul-cpu/thermite.yaml",
          sha256: "a".repeat(64),
          device: "cpu",
        },
      ],
      categories: ["cpu-systems"],
      source: "bundled",
      offlineMode: false,
    }),
    "templates.get": (i) => ({
      id: i.templateId,
      name: "Matrix Multiply (CPU)",
      mode: "hill_climb",
      categories: ["cpu-systems"],
      tags: ["cpu", "c", "simd"],
      summary: "Optimize C GEMM inner loop for lower time_ms.",
      yamlUrl: `https://usethermite.com/examples/cpu-systems/${i.templateId}/thermite.yaml`,
      sha256: "a".repeat(64),
      device: "cpu",
      yaml: `name: ${i.templateId}\nmode: hill_climb\n`,
      source: "bundled",
      offlineMode: false,
    }),
    "system.updates": () => ({
      offlineMode: false,
      control: {
        current: "1.0.0-alpha.0",
        latest: "1.0.0-alpha.1",
        updateAvailable: true,
        channel: "prerelease",
        registrySource: "remote",
      },
      runners: [
        {
          machineId: "m-1",
          name: "workstation-1",
          runnerVersion: "1.0.0-alpha.0",
          status: "current",
        },
      ],
      plugins: {
        "p2p-webrtc": {
          version: "1.0.0",
          latestVersion: "1.1.0",
          updateAvailable: true,
          updateSource: "remote",
        },
      },
      upgradeCommand: "curl -fsSL https://usethermite.com/join.sh | sh -s -- --upgrade",
      checkedAt: "2026-12-08T00:00:00Z",
    }),
    "explorer.views_list": () => ({
      views: [
        {
          id: "view-errors-24h",
          name: "Errors & warnings",
          description: "Recent warnings and errors.",
          scopeRunIds: null,
          scopeCampaignIds: null,
          querySpec: { q: "level:error,warn", window: "24h" },
          createdBy: "owner-1",
          createdAt: "2026-12-08T00:00:00Z",
          updatedAt: "2026-12-08T00:00:00Z",
        },
      ],
    }),
    "explorer.views_save": (i) => ({
      view: {
        id: i.id ?? "view-custom-1",
        name: i.name,
        description: i.description,
        scopeRunIds: i.scopeRunIds ?? null,
        scopeCampaignIds: i.scopeCampaignIds ?? null,
        querySpec: i.querySpec,
        createdBy: "owner-1",
        createdAt: "2026-12-08T00:00:00Z",
        updatedAt: "2026-12-08T00:00:00Z",
      },
    }),
    "explorer.views_delete": (i) => ({
      viewId: i.viewId,
      deleted: true as const,
    }),
    "analytics.query": (i) => ({
      dataset: i.dataset,
      effectiveBucketSec: i.timeBucketSec ?? null,
      fromMs: i.fromMs ?? NOW - 86_400_000,
      toMs: i.toMs ?? NOW,
      rows: [{ model: "claude-sonnet-4-5", tokens: 12_400 }],
      truncated: false,
    }),
  };
}

const SAMPLE_INPUTS: Record<CoreActionName, unknown> = {
  "campaigns.list": {},
  "campaigns.validate": { yaml: "name: matmul\nmode: hill_climb\n" },
  "campaigns.dry_run": { yaml: "name: matmul\nmode: hill_climb\n", machineIds: ["m-1"] },
  "campaigns.inspect_repo": { repoUrl: "https://example.test/matmul.git", paths: ["README.md"] },
  "campaigns.create": { name: "matmul", yaml: "name: matmul\nmode: hill_climb\n" },
  "campaigns.drafts_list": { limit: 20, includeLaunched: false },
  "campaigns.drafts_get": { draftId: "draft_1" },
  "campaigns.drafts_save": {
    draftId: "draft_1",
    name: "matmul-draft",
    mode: "hill_climb",
    entry: "manual",
    yaml: "name: matmul-draft\nmode: hill_climb\n",
  },
  "campaigns.drafts_delete": { draftId: "draft_1" },
  "events.list": { runId: "run-1", sinceSeq: 0, limit: 10 },
  "logs.query": { runId: "run-1", sources: ["attempt_log"], limit: 50 },
  "logs.facets": { runId: "run-1", buckets: 24 },
  "logs.context": { entryId: "chunk:1:0", before: 20, after: 20 },
  "llm_requests.list": { runId: "run-1", limit: 25 },
  "llm_requests.get": { requestId: "req-1" },
  "runs.list": { campaignId: "camp-1", status: "running", limit: 10 },
  "runs.get": { runId: "run-1" },
  "runs.start": { campaignId: "camp-1", live: true },
  "runs.pause": { runId: "run-1", reason: "maintenance" },
  "runs.resume": { runId: "run-1" },
  "runs.wrap_up": { runId: "run-1", mode: "drain", reason: "solid findings gathered" },
  "runs.close": { runId: "run-1", reason: "target reached" },
  "runs.update_config": { runId: "run-1", patch: { live: true } },
  "runs.get_campaign": { runId: "run-1", includeHistory: true },
  "runs.update_campaign": { runId: "run-1", patch: { editable_paths: ["src/**"] } },
  "runs.archive": { runId: "run-1" },
  "runs.unarchive": { runId: "run-1" },
  "runs.directives_mutate": {
    runId: "run-1",
    action: "add",
    kind: "focus",
    instruction: "Unroll inner loop",
  },
  "runs.confirm_bootstrap": { runId: "run-1", yaml: "name: matmul\nmode: hill_climb\n" },
  "runs.retry_bootstrap": { runId: "run-1", feedback: "use cmake --build" },
  "runs.bootstrap_log": { runId: "run-1" },
  "runs.set_frontier": { runId: "run-1", attemptId: "att-1", reason: "pin best base" },
  "runs.trigger_teacher": {
    runId: "run-1",
    topic: "Inspect quantization block scaling",
    laneId: "lane-1",
  },
  "runs.reset_lane": {
    runId: "run-1",
    laneId: "lane-1",
    mode: "fresh_session",
    note: "Retry with simpler kernel",
    reason: "Compaction thrash recovery",
  },
  "ideas.list": { runId: "run-1", status: "queued", limit: 20 },
  "ideas.enqueue": {
    runId: "run-1",
    title: "Tile inner matmul loop",
    priority: "high",
    payload: { mode: "hill_climb", hypothesis: "Improve L1 cache reuse" },
  },
  "ideas.update": { runId: "run-1", ideaId: "idea:run-1:1", priority: "urgent" },
  "ideas.dismiss": { runId: "run-1", ideaId: "idea:run-1:1", reason: "already covered" },
  "attempts.list": { runId: "run-1", limit: 20 },
  "attempts.diff": { runId: "run-1", attemptId: "att-1" },
  "attempts.logs": { runId: "run-1", attemptId: "att-1", limit: 100 },
  "attempts.rejudge": { runId: "run-1", attemptId: "att-1", reason: "verify thermal drift" },
  "attempts.invalidate": { runId: "run-1", attemptId: "att-1", reason: "stale harness" },
  "attempts.artifacts": { runId: "run-1", attemptId: "att-1" },
  "attempts.artifact_get": { runId: "run-1", attemptId: "att-1", name: "report.json" },
  "promotions.approve": { runId: "run-1", attemptId: "att-1", note: "verified" },
  "needs.list": { runId: "run-1", status: "open" },
  "needs.resolve": { needId: "need-1", runId: "run-1", resolution: "approve" },
  "machines.list": { status: "online" },
  "machines.local_host_get": {},
  "machines.local_host_configure": { devices: ["cpu-0"], wall: "host" },
  "machines.get": { machineId: "m-1" },
  "machines.token_create": { label: "gpu-box", ttlSeconds: 600 },
  "machines.enroll": {
    token: "join-token-value",
    publicKey: "UDUMMYPUBLICKEY",
    name: "gpu-box",
    wallPlugin: "wall-container",
    wallVersion: "1.0.0",
    runnerVersion: "1.0.0-alpha.0",
    devices: [{ id: "gpu-0", kind: "cuda", name: "GPU 0", capabilities: ["fp16"] }],
  },
  "machines.reverify": { machineId: "m-1" },
  "machines.prune_runtime_cache": { machineId: "m-1", maxCacheGb: 20, scope: "all" },
  "machines.set_artifact_storage": { machineId: "m-1", artifactStorage: "runner_host" },
  "machines.set_artifact_plugins": {
    machineId: "m-1",
    artifactPlugins: ["artifact-demo"],
  },
  "machines.drain": { machineId: "m-1", reason: "reboot" },
  "machines.undrain": { machineId: "m-1", reason: "maintenance complete" },
  "machines.retire": { machineId: "m-1", reason: "retired" },
  "machines.delete": { machineId: "m-1", reason: "decommissioned" },
  "kb.collections_list": { kind: "shared" },
  "kb.collection_create": { name: "Bench notes", kind: "campaign", campaignId: "camp-1" },
  "kb.collection_update": { collectionId: "col-1", autoGrantNewCampaigns: true },
  "kb.tree": { collectionId: "col-1", prefix: "lessons" },
  "kb.search": { query: "cache blocking" },
  "kb.item_write": { collectionId: "col-1", title: "Note", content: "Details", path: "notes/a.md" },
  "kb.item_get": { itemId: "item-1" },
  "kb.item_update": { itemId: "item-1", title: "Updated Note", kind: "lesson" },
  "kb.item_delete": { itemId: "item-1" },
  "kb.item_upload": {
    collectionId: "col-1",
    filename: "paper.md",
    mime: "text/markdown",
    contentBase64: "IyBUaXRsZQo=",
  },
  "kb.grants_list": { granteeCollection: "col-camp" },
  "kb.grant_create": { granteeCollection: "col-camp", targetCollection: "col-shared" },
  "kb.grant_revoke": { granteeCollection: "col-camp", targetCollection: "col-shared" },
  "settings.get": { section: "providers" },
  "settings.update": { patch: { defaultWall: "wall-tools" } },
  "providers.list": {},
  "providers.catalog": {},
  "providers.models": { providerId: "prv_1", refresh: true },
  "providers.update": {
    providerId: "prv_1",
    defaultModel: "claude-sonnet-4-5",
    defaultEffort: "high",
    setAsWorkspaceDefault: true,
  },
  "tokens.list": { includeRevoked: false },
  "tokens.create": {
    label: "Agent",
    principalKind: "delegated_agent",
    profile: "autonomous_delegate",
  },
  "tokens.revoke": { grantId: "g-1" },
  "plugins.list": { refresh: false },
  "plugins.install": { source: "@thermite/plugin-live-publish" },
  "plugins.set_enabled": { name: "git-sync", enabled: false },
  "plugins.update": { name: "p2p-webrtc" },
  "plugins.uninstall": { pluginName: "live-publish" },
  "terminal.input": { runId: "run-1", laneId: "lane-1", data: "status\n" },
  "samples.matmul_cpu": {},
  "templates.list": { category: "cpu-systems", mode: "hill_climb", q: "matmul", refresh: false },
  "templates.get": { templateId: "matmul-cpu", refresh: false },
  "system.updates": { refresh: false },
  "explorer.views_list": { runId: "run-1" },
  "explorer.views_save": {
    id: "view-errors",
    name: "Errors & warnings",
    description: "Recent warnings and errors",
    querySpec: { q: "level:error,warn", window: "24h" },
  },
  "explorer.views_delete": { viewId: "view-errors" },
  "analytics.query": {
    dataset: "llm_requests",
    measures: [{ agg: "sum", field: "total_tokens", alias: "tokens" }],
    groupBy: ["model"],
    orderBy: [{ field: "tokens", dir: "desc" }],
    limit: 50,
  },
};

describe("CORE_ACTIONS registry & JSON Schema compilation", () => {
  it("every core action has unique name, route, MCP tool, valid capability, and valid JSON Schema", () => {
    assert.equal(CORE_ACTIONS.length, 98);

    const names = new Set<string>();
    const routes = new Set<string>();
    const mcpNames = new Set<string>();
    const cliPaths = new Set<string>();
    const validCaps = new Set<string>(CORE_CAPABILITIES.filter((c) => c !== "*"));

    for (const def of CORE_ACTIONS) {
      assert.equal(names.has(def.name), false, `duplicate action name: ${def.name}`);
      names.add(def.name);

      const route = `${def.http.method} ${def.http.path}`;
      assert.equal(routes.has(route), false, `duplicate route: ${route}`);
      routes.add(route);

      const mcp = mcpToolName(def);
      assert.equal(mcpNames.has(mcp), false, `duplicate mcp tool: ${mcp}`);
      mcpNames.add(mcp);

      const cli = cliCommandPath(def);
      assert.equal(cliPaths.has(cli), false, `duplicate cli path: ${cli}`);
      assert.equal(cli.includes("_"), false, `cli path must use hyphens, not underscores: ${cli}`);
      cliPaths.add(cli);

      assert.equal(validCaps.has(def.capability), true, `invalid capability on ${def.name}`);

      const schema = actionToJsonSchema(def);
      assert.equal(schema.type, "object", `schema for ${def.name} must be an object`);
      assert.ok(JSON.stringify(schema).length > 2);

      const props = (schema.properties ?? {}) as Record<string, unknown>;
      const required = Array.isArray(schema.required) ? (schema.required as string[]) : [];
      for (const reqKey of required) {
        const propSchema = props[reqKey] as Record<string, unknown> | undefined;
        assert.equal(
          propSchema !== undefined && "default" in propSchema,
          false,
          `${def.name} defaulted input field "${reqKey}" must not be marked required in JSON Schema`,
        );
      }
      for (const match of def.http.path.matchAll(/:([A-Za-z_][A-Za-z0-9_]*)/g)) {
        const param = match[1];
        assert.ok(
          param && Object.hasOwn(props, param),
          `${def.name} path param :${param} missing from input schema`,
        );
      }
    }

    const attemptsLogsSchema = actionToJsonSchema(getCoreAction("attempts.logs"));
    assert.deepEqual(attemptsLogsSchema.required, ["runId", "attemptId"]);
    const logsQuerySchema = actionToJsonSchema(getCoreAction("logs.query"));
    assert.equal(logsQuerySchema.required, undefined);
    const llmListSchema = actionToJsonSchema(getCoreAction("llm_requests.list"));
    assert.equal(llmListSchema.required, undefined);

    // CoreReadActionName parity: exact match with mcp.readOnly === true excluding tokens:manage
    const expectedReadNames = CORE_ACTIONS.filter(
      (def) => def.mcp?.readOnly === true && def.capability !== "tokens:manage",
    ).map((def) => def.name);
    assert.deepEqual([...CORE_READ_ACTION_NAMES], expectedReadNames);
    assert.equal(isCoreReadActionName("tokens.list"), false);
    assert.equal(isCoreReadActionName("runs.close"), false);
    assert.equal(isCoreReadActionName("machines.list"), true);
    assert.equal(isCoreReadActionName("machines.get"), true);

    // ReactorReadActionName parity: exact match with mcp.readOnly === true && REACTOR_READ_CAPABILITIES
    const expectedReactorReadNames = CORE_ACTIONS.filter(
      (def) => def.mcp?.readOnly === true && REACTOR_READ_CAPABILITY_SET.has(def.capability),
    ).map((def) => def.name);
    assert.deepEqual([...REACTOR_READ_ACTION_NAMES], expectedReactorReadNames);
    assert.equal(isReactorReadActionName("settings.get"), false);
    assert.equal(isReactorReadActionName("providers.list"), false);
    assert.equal(isReactorReadActionName("plugins.list"), false);
    assert.equal(isReactorReadActionName("system.updates"), false);
    assert.equal(isReactorReadActionName("runs.get"), true);
    assert.equal(isReactorReadActionName("machines.get"), true);

    // machines.list and machines.get defer scope evaluation to handler (roScoped)
    const machinesListDef = getCoreAction("machines.list");
    const machinesGetDef = getCoreAction("machines.get");
    assert.equal(machinesListDef.deferScopeToHandler, true);
    assert.equal(machinesListDef.mcp?.readOnly, true);
    assert.equal(machinesGetDef.deferScopeToHandler, true);
    assert.equal(machinesGetDef.mcp?.readOnly, true);
  });

  it("allows partial campaigns.drafts_save updates without injecting default mode/entry/yaml and keeps YAML byte-size validation", () => {
    const partial = CampaignDraftSaveInputSchema.parse({
      draftId: "draft_partial_1",
      name: "Renamed Draft",
    });
    assert.equal(partial.draftId, "draft_partial_1");
    assert.equal(partial.name, "Renamed Draft");
    assert.equal(partial.mode, undefined);
    assert.equal(partial.entry, undefined);
    assert.equal(partial.yaml, undefined);

    const validYaml = CampaignDraftSaveInputSchema.safeParse({
      draftId: "draft_partial_1",
      yaml: "name: ok\nmode: hill_climb\n",
    });
    assert.equal(validYaml.success, true);

    // Multi-byte UTF-8 YAML exceeding MAX_CAMPAIGN_DRAFT_YAML_BYTES must still be rejected
    const oversizedUtf8 = "é".repeat(Math.floor(MAX_CAMPAIGN_DRAFT_YAML_BYTES / 2) + 1);
    assert.ok(oversizedUtf8.length <= MAX_CAMPAIGN_DRAFT_YAML_BYTES);
    assert.equal(
      CampaignDraftSaveInputSchema.safeParse({
        draftId: "draft_partial_1",
        yaml: oversizedUtf8,
      }).success,
      false,
    );

    const saveSchema = actionToJsonSchema(getCoreAction("campaigns.drafts_save"));
    const props = (saveSchema.properties ?? {}) as Record<string, Record<string, unknown>>;
    assert.equal(saveSchema.required, undefined);
    for (const key of ["mode", "entry", "yaml"] as const) {
      assert.equal(typeof props[key]?.description, "string");
      assert.ok(String(props[key]?.description).length > 0);
      assert.equal("default" in (props[key] ?? {}), false);
    }
  });

  it("enforces Decision #13 & P1 REQ-096 KB defaults (include_transcripts=false, campaign|shared|private kinds)", () => {
    const searchDef = CORE_ACTIONS.find((a) => a.name === "kb.search");
    assert.ok(searchDef);
    const parsed = searchDef.input.parse({ query: "matmul" }) as {
      query: string;
      include_transcripts: boolean;
      limit: number;
    };
    assert.equal(parsed.include_transcripts, false);
    assert.equal(parsed.limit, 10);

    const createDef = CORE_ACTIONS.find((a) => a.name === "kb.collection_create");
    assert.ok(createDef);
    assert.equal(createDef.input.safeParse({ name: "A", kind: "campaign" }).success, true);
    assert.equal(createDef.input.safeParse({ name: "B", kind: "shared" }).success, true);
    assert.equal(createDef.input.safeParse({ name: "C", kind: "private" }).success, true);
    assert.equal(createDef.input.safeParse({ name: "D", kind: "global" }).success, false);
  });

  it("validates promoted action contracts (directives_mutate superRefine, machines.enroll wsFallbackUrl/busCaPem, 202 status)", async () => {
    const dirDef = CORE_ACTIONS.find((a) => a.name === "runs.directives_mutate");
    assert.ok(dirDef);
    assert.equal(cliCommandPath(dirDef), "thermite runs directives-mutate");
    const dirSchema = actionToJsonSchema(dirDef);
    assert.equal(dirSchema.type, "object");
    assert.ok(Object.hasOwn((dirSchema.properties ?? {}) as Record<string, unknown>, "action"));
    assert.equal(dirDef.input.safeParse({ runId: "run-1", action: "add" }).success, false);
    assert.equal(dirDef.input.safeParse({ runId: "run-1", action: "remove" }).success, false);
    assert.equal(
      dirDef.input.safeParse({
        runId: "run-1",
        action: "add",
        kind: "focus",
        instruction: "Tile loops",
      }).success,
      true,
    );
    assert.equal(
      dirDef.input.safeParse({ runId: "run-1", action: "remove", directiveId: "dir_1" }).success,
      true,
    );

    const revDef = CORE_ACTIONS.find((a) => a.name === "machines.reverify");
    const cfgDef = CORE_ACTIONS.find((a) => a.name === "machines.local_host_configure");
    assert.equal(revDef?.http.status, 202);
    assert.equal(cfgDef?.http.status, 202);

    const client = createThermiteClient({
      baseUrl: "https://control.example",
      fetch: async () =>
        new Response(
          JSON.stringify({
            machineId: "m-9",
            natsUrl: "tls://control.example:4222",
            wsFallbackUrl: "wss://control.example/nats",
            busCaPem: "-----BEGIN CERTIFICATE-----\nDEMO\n-----END CERTIFICATE-----\n",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });
    const enrolled = await client.call("machines.enroll", {
      token: "thm_join_1",
      publicKey: "UDUMMY",
      name: "box-1",
      wallPlugin: "wall-container",
      wallVersion: "1.0.0",
      runnerVersion: "1.0.0-alpha.0",
      devices: [],
    });
    assert.equal(enrolled.machineId, "m-9");
    assert.equal(enrolled.status, "online");
    assert.equal(enrolled.wsFallbackUrl, "wss://control.example/nats");
    assert.match(enrolled.busCaPem ?? "", /BEGIN CERTIFICATE/);

    const enrollDef = getCoreAction("machines.enroll");
    assert.equal(
      enrollDef.input.safeParse({
        token: "thm_join_1",
        publicKey: "UDUMMY",
        name: "box-1",
        wallPlugin: "wall-container",
        wallVersion: "1.0.0",
        devices: [],
      }).success,
      true,
    );
    assert.equal(
      enrollDef.input.safeParse({
        token: "thm_join_1",
        publicKey: "UDUMMY",
        name: "box-1",
        wallPlugin: "wall-container",
        wallVersion: "1.0.0",
        runnerVersion: "",
        devices: [],
      }).success,
      false,
    );
    assert.equal(
      enrollDef.input.safeParse({
        token: "thm_join_1",
        publicKey: "UDUMMY",
        name: "box-1",
        wallPlugin: "wall-container",
        wallVersion: "1.0.0",
        runnerVersion: "1".repeat(65),
        devices: [],
      }).success,
      false,
    );
  });
});

describe("compileMcpTools policy filtering", () => {
  const pluginAction = defineAction({
    name: "live.toggle",
    summary: "Toggle public live streaming.",
    capability: "live-publish:toggle",
    http: { method: "POST", path: "/v1/plugins/live-publish/toggle" },
    input: z.object({ runId: z.string().min(1), enabled: z.boolean() }),
    output: z.object({ runId: z.string(), enabled: z.boolean() }),
  });
  const allActions = [...CORE_ACTIONS, pluginAction];

  it("filters MCP tools strictly to permitted capabilities per profile", () => {
    const ownerTools = compileMcpTools(allActions, ownerGrant, NOW);
    assert.equal(ownerTools.length, allActions.length);

    const delegateTools = compileMcpTools(allActions, delegateGrant, NOW);
    const delegateNames = new Set(delegateTools.map((t) => t.name));
    assert.equal(delegateNames.has("live_toggle"), true);
    assert.equal(delegateNames.has("promotions_approve"), true);
    assert.equal(delegateNames.has("runs_close"), true);
    assert.equal(delegateNames.has("terminal_input"), true);
    assert.equal(delegateNames.has("plugins_list"), true);
    assert.equal(delegateNames.has("system_updates"), true);
    assert.equal(delegateNames.has("providers_list"), true);
    assert.equal(delegateNames.has("providers_models"), true);
    assert.equal(delegateNames.has("providers_update"), true);
    // Excluded by default from autonomous_delegate:
    for (const excluded of [
      "tokens_list",
      "tokens_create",
      "tokens_revoke",
      "plugins_install",
      "plugins_update",
      "plugins_uninstall",
    ]) {
      assert.equal(delegateNames.has(excluded), false, `delegate must not see ${excluded}`);
    }

    const viewerTools = compileMcpTools(allActions, viewerGrant, NOW);
    const viewerNames = new Set(viewerTools.map((t) => t.name));
    assert.equal(viewerNames.has("runs_list"), true);
    assert.equal(viewerNames.has("kb_search"), true);
    assert.equal(viewerNames.has("machines_list"), true);
    assert.equal(viewerNames.has("system_updates"), true);
    assert.equal(viewerNames.has("plugins_update"), false);
    assert.equal(viewerNames.has("providers_list"), true);
    assert.equal(viewerNames.has("providers_models"), true);
    assert.equal(viewerNames.has("providers_update"), false);
    assert.equal(viewerNames.has("runs_start"), false);
    assert.equal(viewerNames.has("attempts_rejudge"), false);
    assert.equal(viewerNames.has("live_toggle"), false);

    const operatorTools = compileMcpTools(allActions, operatorGrant, NOW);
    const opNames = new Set(operatorTools.map((t) => t.name));
    assert.equal(opNames.has("runs_start"), true);
    assert.equal(opNames.has("attempts_rejudge"), true);
    assert.equal(opNames.has("providers_list"), true);
    assert.equal(opNames.has("providers_models"), true);
    assert.equal(opNames.has("providers_update"), false);
    assert.equal(opNames.has("promotions_approve"), false);
    assert.equal(opNames.has("runs_close"), false);

    // Internal principals, forged internal grants, and null/revoked grants get zero tools
    assert.deepEqual(compileMcpTools(allActions, null, NOW), []);
    assert.deepEqual(
      compileMcpTools(allActions, ownerGrant, NOW, { callerKind: "run_worker" }),
      [],
    );
    const forgedGrant = { ...ownerGrant, principalKind: "run_advisor" } as unknown as PolicyGrant;
    assert.deepEqual(compileMcpTools(allActions, forgedGrant, NOW), []);

    // Shared plugin capability validator exported for plugin host reuse
    assert.equal(PLUGIN_SLUG_RE.test("live-publish"), true);
    assert.doesNotThrow(() => assertPluginCapability("live-publish", "live-publish:toggle"));
    assert.throws(() => assertPluginCapability("live-publish", "plugins:manage"));
  });
});

describe("createDoorExecutor", () => {
  it("round-trips every core action with audit emission", async () => {
    const audits: DoorAuditEntry[] = [];
    const door = createDoorExecutor({
      handlers: buildAllCoreHandlers(),
      onAudit: (entry) => {
        audits.push(entry);
      },
    });

    for (const def of CORE_ACTIONS) {
      const output = await door.execute(def.name, SAMPLE_INPUTS[def.name], {
        principalId: "owner-1",
        grant: ownerGrant,
        nowMs: NOW,
      });
      assert.ok(output !== undefined, `output missing for ${def.name}`);
    }

    assert.equal(audits.length, CORE_ACTIONS.length);
    assert.deepEqual(audits[0], {
      principalId: "owner-1",
      principalKind: "owner_session",
      grantId: "g-owner",
      capability: "runs:read",
      action: "campaigns.list",
      at: NOW,
    });

    // Verify kb.search default include_transcripts=false flowed into handler
    const searchResult = await door.execute(
      "kb.search",
      { query: "vectorize" },
      { principalId: "owner-1", grant: ownerGrant, nowMs: NOW },
    );
    assert.equal(searchResult.hits[0]?.title, "Default search");
  });

  it("supports plugin action registration with strict namespace & collision enforcement", async () => {
    const door = createDoorExecutor({ handlers: buildAllCoreHandlers() });

    const liveToggleDef = defineAction({
      name: "live.toggle",
      summary: "Toggle live streaming on a run.",
      capability: "live-publish:toggle",
      http: { method: "POST", path: "/v1/plugins/live-publish/runs/:runId/toggle" },
      input: z.object({ runId: z.string().min(1), enabled: z.boolean() }),
      output: z.object({ runId: z.string(), enabled: z.boolean() }),
      extractScope: (i) => ({ runId: i.runId }),
    });

    door.registerPluginActions("live-publish", [
      definePluginAction(liveToggleDef, (i) => ({ runId: i.runId, enabled: i.enabled })),
    ]);

    const res = await door.execute(
      "live.toggle",
      { runId: "run-1", enabled: true },
      { principalId: "agent-1", grant: delegateGrant, nowMs: NOW },
    );
    assert.deepEqual(res, { runId: "run-1", enabled: true });

    await assert.rejects(
      () =>
        door.execute(
          "live.toggle",
          { runId: "run-1", enabled: true },
          { principalId: "viewer-1", grant: viewerGrant, nowMs: NOW },
        ),
      (err) => isThermiteError(err) && err.code === "FORBIDDEN",
    );

    // Reject core capability spoofing
    assert.throws(
      () =>
        door.registerPluginActions("bad-plugin", [
          definePluginAction(
            defineAction({
              name: "bad.op",
              summary: "Bad",
              capability: "plugins:manage",
              http: { method: "POST", path: "/v1/plugins/bad/op" },
              input: z.object({}),
              output: z.object({}),
            }),
            () => ({}),
          ),
        ]),
      (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
    );

    // Reject cross-plugin namespace spoofing
    assert.throws(
      () =>
        door.registerPluginActions("bad-plugin", [
          definePluginAction(
            defineAction({
              name: "bad.cross",
              summary: "Cross",
              capability: "live-publish:toggle",
              http: { method: "POST", path: "/v1/plugins/bad/cross" },
              input: z.object({}),
              output: z.object({}),
            }),
            () => ({}),
          ),
        ]),
      (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
    );

    // Reject core action name collision
    assert.throws(
      () =>
        door.registerPluginActions("collider", [
          definePluginAction(
            defineAction({
              name: "runs.get",
              summary: "Collide",
              capability: "collider:get",
              http: { method: "GET", path: "/v1/plugins/collider/runs" },
              input: z.object({}),
              output: z.object({}),
            }),
            () => ({}),
          ),
        ]),
      (err) => isThermiteError(err) && err.code === "CONFLICT",
    );

    // Unregister removes plugin cleanly
    door.unregisterPluginActions("live-publish");
    assert.equal(door.getAction("live.toggle"), undefined);
  });

  it("enforces auth, internal-principal isolation, scope, and input/output validation", async () => {
    const handlers = buildAllCoreHandlers();
    const door = createDoorExecutor({
      handlers: {
        ...handlers,
        "settings.get": () => ({ settings: "not-an-object" }) as never,
      },
    });

    await assert.rejects(
      () => door.execute("no.such.action", {}, { principalId: "o", grant: ownerGrant, nowMs: NOW }),
      (err) => isThermiteError(err) && err.code === "NOT_FOUND",
    );

    await assert.rejects(
      () =>
        door.execute("runs.get", { runId: "r1" }, { principalId: "anon", grant: null, nowMs: NOW }),
      (err) => isThermiteError(err) && err.code === "UNAUTHORIZED",
    );

    await assert.rejects(
      () =>
        door.execute(
          "runs.close",
          {},
          {
            principalId: "worker-1",
            grant: ownerGrant,
            callerKind: "run_worker",
            nowMs: NOW,
          },
        ),
      (err) => isThermiteError(err) && err.code === "FORBIDDEN",
    );

    await assert.rejects(
      () =>
        door.execute(
          "runs.get",
          { runId: "" },
          {
            principalId: "owner-1",
            grant: ownerGrant,
            nowMs: NOW,
          },
        ),
      (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
    );

    const scopedGrant = createGrantFromProfile({
      id: "g-scoped",
      label: "Run 1 only",
      profile: "autonomous_delegate",
      grantedBy: "owner-1",
      scope: { runIds: ["run-1"] },
    });
    await assert.rejects(
      () =>
        door.execute(
          "runs.close",
          { runId: "run-2" },
          {
            principalId: "agent-1",
            grant: scopedGrant,
            nowMs: NOW,
          },
        ),
      (err) => isThermiteError(err) && err.code === "FORBIDDEN",
    );

    // Output schema validation catches malformed handler output
    await assert.rejects(
      () =>
        door.execute(
          "settings.get",
          {},
          {
            principalId: "owner-1",
            grant: ownerGrant,
            nowMs: NOW,
          },
        ),
      (err) => isThermiteError(err) && err.code === "INTERNAL",
    );
  });

  it("CRIT-02: needs.resolve never trusts caller input.runId as PolicyGrant scope and defers entity scope to handler", async () => {
    const audits: Array<{ action: string; scope?: Record<string, string | undefined> }> = [];
    const seenGrants: string[] = [];
    const handlers: CoreActionHandlers = {
      ...buildAllCoreHandlers(),
      "needs.resolve": (i, ctx) => {
        seenGrants.push(ctx.grant.id);
        return {
          needId: i.needId,
          resolution: i.resolution,
          resolvedAt: "2026-11-28T12:00:00Z",
        };
      },
    };
    const door = createDoorExecutor({
      handlers,
      onAudit: (entry) => {
        audits.push({ action: entry.action, scope: entry.scope });
      },
    });

    const needsResolveDef = CORE_ACTIONS.find((a) => a.name === "needs.resolve");
    assert.ok(needsResolveDef);
    assert.deepEqual(
      needsResolveDef.extractScope?.({
        needId: "need-B",
        runId: "run-A",
        resolution: "approve",
      }),
      {},
      "needs.resolve extractScope must never extract caller-supplied runId",
    );

    const runScopedGrant = createGrantFromProfile({
      id: "g-runA",
      label: "Run A delegate",
      profile: "autonomous_delegate",
      grantedBy: "owner-1",
      scope: { runIds: ["run-A"] },
    });
    const campScopedGrant = createGrantFromProfile({
      id: "g-campA",
      label: "Campaign A delegate",
      profile: "autonomous_delegate",
      grantedBy: "owner-1",
      scope: { campaignIds: ["camp-A"] },
    });

    // Run-scoped and campaign-scoped grants calling needs.resolve without runId/campaignId reach handler
    // with full untouched grant so handler can enforce persisted need.runId / run.campaignId!
    await door.execute(
      "needs.resolve",
      { needId: "need-A", resolution: "approve" },
      { principalId: "del-1", grant: runScopedGrant, nowMs: NOW },
    );
    await door.execute(
      "needs.resolve",
      { needId: "need-A", resolution: "approve" },
      { principalId: "del-2", grant: campScopedGrant, nowMs: NOW },
    );
    assert.deepEqual(seenGrants, ["g-runA", "g-campA"]);
    assert.equal(
      audits.at(-1)?.scope,
      undefined,
      "Door audit must not record forged caller-supplied scope for needs.resolve",
    );

    // Internal principals and grants lacking needs:resolve are still structurally denied at Door.
    await assert.rejects(
      () =>
        door.execute(
          "needs.resolve",
          { needId: "need-A", resolution: "approve" },
          {
            principalId: "worker-1",
            grant: runScopedGrant,
            callerKind: "run_worker",
            nowMs: NOW,
          },
        ),
      (err) => isThermiteError(err) && err.code === "FORBIDDEN",
    );

    // needs.list defers unscoped query `{}` to handler for scoped grants, but still rejects explicit out-of-scope runId!
    await door.execute(
      "needs.list",
      {},
      { principalId: "del-1", grant: runScopedGrant, nowMs: NOW },
    );
    await door.execute(
      "needs.list",
      {},
      { principalId: "del-2", grant: campScopedGrant, nowMs: NOW },
    );
    await assert.rejects(
      () =>
        door.execute(
          "needs.list",
          { runId: "run-B" },
          { principalId: "del-1", grant: runScopedGrant, nowMs: NOW },
        ),
      (err) => isThermiteError(err) && err.code === "FORBIDDEN",
    );
  });
});

describe("createThermiteClient", () => {
  it("round-trips GET, POST, PATCH, DELETE with :param interpolation and query/body encoding", async () => {
    const calls: { url: string; init: RequestInit }[] = [];

    const mockFetch: typeof globalThis.fetch = async (input, init = {}) => {
      const url = String(input);
      calls.push({ url, init });

      if (init.method === "GET" && url.includes("/v1/runs?")) {
        return new Response(JSON.stringify({ runs: [] }), { status: 200 });
      }
      if (init.method === "GET" && url.includes("/v1/runs/")) {
        return new Response(
          JSON.stringify({
            runId: "run/a b",
            campaignId: "camp-1",
            mode: "goal",
            status: "running",
            live: false,
            createdAt: "2026-11-28T00:00:00Z",
            config: {},
          }),
          { status: 200 },
        );
      }
      if (init.method === "POST" && url.endsWith("/rejudge")) {
        return new Response(JSON.stringify({ runId: "r1", attemptId: "a/2", jobId: "job-7" }), {
          status: 200,
        });
      }
      if (init.method === "PATCH" && url.endsWith("/config")) {
        return new Response(JSON.stringify({ runId: "r1", config: { live: true } }), {
          status: 200,
        });
      }
      if (init.method === "POST" && url.endsWith("/retire")) {
        return new Response(JSON.stringify({ machineId: "m-1", status: "retired" }), {
          status: 200,
        });
      }
      if (init.method === "DELETE" && url.includes("/v1/machines/")) {
        return new Response(
          JSON.stringify({
            machineId: "m-1",
            deleted: true,
            deletedAt: "2026-12-31T00:00:00Z",
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const client = createThermiteClient({
      baseUrl: "https://control.example/",
      token: "tok-123",
      fetch: mockFetch,
    });

    // GET with query params
    const list = await client.call("runs.list", {
      campaignId: "camp-1",
      status: "running",
      limit: 25,
    });
    assert.deepEqual(list, { runs: [] });
    assert.equal(
      calls[0]?.url,
      "https://control.example/v1/runs?campaignId=camp-1&status=running&limit=25",
    );
    assert.equal(calls[0]?.init.body, undefined);
    const firstHeaders = (calls[0]?.init.headers ?? {}) as Record<string, string>;
    assert.equal(firstHeaders.authorization, "Bearer tok-123");

    // GET with URL-encoded :param and AbortSignal passthrough
    const ac = new AbortController();
    const run = await client.call("runs.get", { runId: "run/a b" }, { signal: ac.signal });
    assert.equal(run.runId, "run/a b");
    assert.equal(calls[1]?.url, "https://control.example/v1/runs/run%2Fa%20b");
    assert.equal(calls[1]?.init.signal, ac.signal);

    // POST with :param interpolation and remaining JSON body
    const rejudge = await client.call("attempts.rejudge", {
      runId: "r1",
      attemptId: "a/2",
      reason: "check variance",
    });
    assert.equal(rejudge.jobId, "job-7");
    assert.equal(calls[2]?.url, "https://control.example/v1/runs/r1/attempts/a%2F2/rejudge");
    assert.deepEqual(JSON.parse(String(calls[2]?.init.body)), { reason: "check variance" });

    // PATCH with :param and JSON body
    const patched = await client.call("runs.update_config", {
      runId: "r1",
      patch: { live: true },
    });
    assert.deepEqual(patched, { runId: "r1", config: { live: true } });
    assert.equal(calls[3]?.init.method, "PATCH");
    assert.equal(calls[3]?.url, "https://control.example/v1/runs/r1/config");
    assert.deepEqual(JSON.parse(String(calls[3]?.init.body)), { patch: { live: true } });

    // POST with :param for machines.retire (Decision 3a)
    const retired = await client.call("machines.retire", {
      machineId: "m-1",
      reason: "retired",
    });
    assert.deepEqual(retired, { machineId: "m-1", status: "retired" });
    assert.equal(calls[4]?.init.method, "POST");
    assert.equal(calls[4]?.url, "https://control.example/v1/machines/m-1/retire");
    assert.deepEqual(JSON.parse(String(calls[4]?.init.body)), { reason: "retired" });

    // DELETE with :param and query string for machines.delete (Decision 3a)
    const deleted = await client.call("machines.delete", {
      machineId: "m-1",
      reason: "decommissioned",
    });
    assert.deepEqual(deleted, {
      machineId: "m-1",
      deleted: true,
      deletedAt: "2026-12-31T00:00:00Z",
    });
    assert.equal(calls[5]?.init.method, "DELETE");
    assert.equal(calls[5]?.url, "https://control.example/v1/machines/m-1?reason=decommissioned");
    assert.equal(calls[5]?.init.body, undefined);

    // Custom plugin action via callAction
    const pluginDef = defineAction({
      name: "distill.preview",
      summary: "Preview distillation.",
      capability: "distill:preview",
      http: { method: "POST", path: "/v1/plugins/distill/preview" },
      input: z.object({ runId: z.string().min(1) }),
      output: z.object({ ok: z.boolean() }),
    });
    const pluginRes = await client.callAction(pluginDef, { runId: "r1" });
    assert.deepEqual(pluginRes, { ok: true });
  });

  it("maps HTTP error payloads into ThermiteError and validates inputs/outputs", async () => {
    let responseQueue: Response[] = [
      new Response(
        JSON.stringify(new ThermiteError("FORBIDDEN", "denied", { cap: "runs:close" }).toJSON()),
        { status: 403 },
      ),
      new Response(JSON.stringify({ error: { code: "CONFLICT", message: "already closed" } }), {
        status: 409,
      }),
      new Response("too many requests", { status: 429 }),
      new Response(JSON.stringify({ bad: "shape" }), { status: 200 }),
    ];

    let fetchCount = 0;
    const client = createThermiteClient({
      baseUrl: "https://control.example",
      fetch: async () => {
        fetchCount += 1;
        const next = responseQueue.shift();
        assert.ok(next);
        return next;
      },
    });

    await assert.rejects(
      () => client.call("runs.close", { runId: "r1" }),
      (err) =>
        isThermiteError(err) &&
        err.code === "FORBIDDEN" &&
        err.status === 403 &&
        err.message === "denied" &&
        (err.details as { cap?: string })?.cap === "runs:close",
    );

    await assert.rejects(
      () => client.call("runs.close", { runId: "r1" }),
      (err) => isThermiteError(err) && err.code === "CONFLICT" && err.message === "already closed",
    );

    await assert.rejects(
      () => client.call("runs.close", { runId: "r1" }),
      (err) => isThermiteError(err) && err.code === "RATE_LIMITED" && err.status === 429,
    );

    await assert.rejects(
      () => client.call("runs.close", { runId: "r1" }),
      (err) => isThermiteError(err) && err.code === "INTERNAL",
    );

    const beforeInvalid = fetchCount;
    await assert.rejects(
      () => client.call("runs.close", { runId: "" }),
      (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
    );
    assert.equal(fetchCount, beforeInvalid, "invalid input must fail before fetch");
    responseQueue = [];
  });

  it("callPlugin enforces /v1/plugins/ prefix, encodes query/body, handles credentials, and maps 503", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const mockFetch: typeof globalThis.fetch = async (input, init = {}) => {
      const url = String(input);
      calls.push({ url, init });
      if (url.includes("/unavailable"))
        return new Response(
          JSON.stringify({
            error: { code: "SERVICE_UNAVAILABLE", message: "NATS in-memory bus." },
          }),
          { status: 503 },
        );
      if (url.includes("/raw-503")) return new Response("down", { status: 503 });
      if (url.includes("/forbidden"))
        return new Response(JSON.stringify({ error: { code: "FORBIDDEN", message: "no grant" } }), {
          status: 403,
        });
      return new Response(JSON.stringify({ ok: true, method: init.method }), { status: 200 });
    };
    const cookieClient = createThermiteClient({
      baseUrl: "https://control.example/",
      fetch: mockFetch,
    });
    const bearerClient = createThermiteClient({
      baseUrl: "https://control.example",
      token: "tok-p",
      fetch: mockFetch,
    });

    for (const bad of [
      "/v1/runs",
      "/v1/plugins",
      "https://evil.example/v1/plugins/nats/overview",
      "/v1/plugins/../runs",
      "/v1/plugins/%2e%2e/runs",
      "/v1/plugins/nats\\..\\runs",
      "",
    ]) {
      await assert.rejects(
        () => cookieClient.callPlugin("GET", bad),
        (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR" && e.status === 400,
      );
    }
    assert.equal(calls.length, 0, "invalid paths must fail before fetch");

    const ac = new AbortController();
    assert.deepEqual(
      await cookieClient.callPlugin(
        "GET",
        "/v1/plugins/nats/streams",
        { stream: "LIVE", omitted: undefined },
        { signal: ac.signal },
      ),
      { ok: true, method: "GET" },
    );
    assert.equal(calls[0]?.url, "https://control.example/v1/plugins/nats/streams?stream=LIVE");
    assert.equal(calls[0]?.init.credentials, "same-origin");
    assert.equal(calls[0]?.init.body, undefined);
    assert.equal(calls[0]?.init.signal, ac.signal);

    await bearerClient.callPlugin("PATCH", "/v1/plugins/nats/streams/LIVE/config", {
      patch: { maxAgeSec: 7200 },
      dryRun: true,
    });
    assert.equal(calls[1]?.init.credentials, undefined);
    assert.equal(
      ((calls[1]?.init.headers ?? {}) as Record<string, string>).authorization,
      "Bearer tok-p",
    );
    assert.deepEqual(JSON.parse(String(calls[1]?.init.body)), {
      patch: { maxAgeSec: 7200 },
      dryRun: true,
    });

    await cookieClient.callPlugin("POST", "/v1/plugins/nats/streams/LIVE/reset", { dryRun: true });
    assert.equal(calls[2]?.init.method, "POST");
    await cookieClient.callPlugin("DELETE", "/v1/plugins/demo/item?force=1", { reason: "cleanup" });
    assert.equal(
      calls[3]?.url,
      "https://control.example/v1/plugins/demo/item?force=1&reason=cleanup",
    );

    await assert.rejects(
      () => cookieClient.callPlugin("POST", "/v1/plugins/nats/unavailable", {}),
      (e) =>
        isThermiteError(e) &&
        e.code === "SERVICE_UNAVAILABLE" &&
        e.status === 503 &&
        e.message === "NATS in-memory bus.",
    );
    await assert.rejects(
      () => cookieClient.callPlugin("POST", "/v1/plugins/nats/raw-503", {}),
      (e) => isThermiteError(e) && e.code === "SERVICE_UNAVAILABLE" && e.status === 503,
    );
    await assert.rejects(
      () => cookieClient.callPlugin("GET", "/v1/plugins/nats/forbidden"),
      (e) => isThermiteError(e) && e.code === "FORBIDDEN" && e.status === 403,
    );
  });
});

describe("providers & run model selection actions", () => {
  it("providers.update rejects baseUrl, credential keys, and invalid model/effort values via strict schema", async () => {
    const door = createDoorExecutor({ handlers: buildAllCoreHandlers() });
    const ownerAuth = { principalId: "owner-1", grant: ownerGrant, nowMs: NOW };

    // Valid non-secret update and explicit null clears
    const updated = await door.execute(
      "providers.update",
      {
        providerId: "prv_1",
        name: "Anthropic Primary",
        enabled: true,
        defaultModel: "claude-sonnet-4-5",
        defaultEffort: "high",
        modelIds: ["claude-sonnet-4-5", "claude-opus-4-1"],
        contextWindow: 200_000,
        setAsWorkspaceDefault: true,
      },
      ownerAuth,
    );
    assert.equal(updated.provider.defaultModel, "claude-sonnet-4-5");
    assert.equal(updated.provider.defaultEffort, "high");

    const cleared = await door.execute(
      "providers.update",
      { providerId: "prv_1", defaultModel: null, defaultEffort: null, contextWindow: null },
      ownerAuth,
    );
    assert.equal(cleared.provider.defaultModel, undefined);

    // Strictly reject baseUrl, credentials, headers, and unknown keys
    for (const forbidden of [
      { providerId: "prv_1", baseUrl: "https://evil.example/v1" },
      { providerId: "prv_1", apiKey: "sk-secret" },
      { providerId: "prv_1", accessToken: "tok-secret" },
      { providerId: "prv_1", refreshToken: "ref-secret" },
      { providerId: "prv_1", headers: { authorization: "Bearer x" } },
      { providerId: "prv_1", secret: "s" },
      { providerId: "prv_1", kind: "openai" },
      { providerId: "prv_1", defaultModel: "   " },
      { providerId: "prv_1", defaultModel: "bad\nid" },
      { providerId: "prv_1", defaultModel: "é".repeat(513) },
      { providerId: "prv_1", defaultEffort: "high; rm -rf /" },
    ]) {
      await assert.rejects(
        () => door.execute("providers.update", forbidden, ownerAuth),
        (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
        `expected VALIDATION_ERROR for ${JSON.stringify(forbidden)}`,
      );
    }

    // Internal principals are unconditionally denied providers.* and runs.update_config
    for (const callerKind of ["run_worker", "run_advisor"] as const) {
      for (const action of [
        ["providers.list", {}],
        ["providers.models", { providerId: "prv_1" }],
        ["providers.update", { providerId: "prv_1", enabled: false }],
        [
          "runs.update_config",
          { runId: "run-1", patch: { models: { default: { modelId: "m1" } } } },
        ],
      ] as const) {
        await assert.rejects(
          () =>
            door.execute(action[0], action[1], {
              principalId: "internal-1",
              grant: ownerGrant,
              callerKind,
              nowMs: NOW,
            }),
          (err) => isThermiteError(err) && err.code === "FORBIDDEN",
        );
      }
    }
  });

  it("validates models on runs.start & runs.update_config, enforces run-scoped grants, and exposes provenance", async () => {
    const baseHandlers = buildAllCoreHandlers();
    const prov = {
      providerId: "prv_1",
      providerKind: "anthropic",
      providerName: "Anthropic",
      modelId: "claude-sonnet-4-5",
      effort: "high",
      harness: "libfx",
    };
    const customHandlers: CoreActionHandlers = {
      ...baseHandlers,
      "runs.list": () => ({
        runs: [
          {
            runId: "run-1",
            campaignId: "camp-1",
            mode: "hill_climb",
            status: "running",
            live: false,
            createdAt: "2026-11-28T00:00:00Z",
            models: {
              default: { providerId: "prv_1", modelId: "claude-opus-4-1", effort: "xhigh" },
            },
            activeModel: prov,
          },
        ],
      }),
      "attempts.list": (i) => ({
        attempts: [
          {
            attemptId: "att-1",
            runId: i.runId,
            laneId: "lane-1",
            commitRef: "abc1234",
            summary: "vectorize loop",
            status: "judged",
            promoted: false,
            model: prov,
          },
        ],
      }),
      "campaigns.dry_run": () => ({
        valid: true,
        mode: "hill_climb",
        planSummary: "1 lane",
        matchedMachines: ["m-1"],
        warnings: [],
        modelCheck: {
          ok: true,
          source: "workspace_default",
          providerId: "prv_1",
          providerKind: "anthropic",
          modelId: "claude-sonnet-4-5",
          effort: "high",
          summary: "Anthropic / claude-sonnet-4-5 (high)",
        },
      }),
    };
    const door = createDoorExecutor({ handlers: customHandlers });
    const ownerAuth = { principalId: "owner-1", grant: ownerGrant, nowMs: NOW };

    // Valid runs.start with nested models + runs.update_config with null clears and applyMode
    await door.execute(
      "runs.start",
      {
        campaignId: "camp-1",
        models: {
          default: { providerId: "prv_1", modelId: "claude-sonnet-4-5", effort: "high" },
          fallback: { modelId: "claude-haiku-4-5" },
          roles: { advisor: { effort: "xhigh" } },
          lanes: { "lane-1": { modelId: "claude-opus-4-1" } },
        },
      },
      ownerAuth,
    );

    const upd = await door.execute(
      "runs.update_config",
      {
        runId: "run-1",
        patch: {
          live: true,
          models: {
            default: { effort: "xhigh" },
            fallback: null,
            roles: { advisor: null },
            lanes: { "lane-1": null },
          },
        },
        applyMode: "apply_now",
      },
      ownerAuth,
    );
    assert.equal(upd.runId, "run-1");

    // Reject secret keys, bad effort, bad applyMode, legacy planner/strategist keys, or >1024B modelId
    for (const bad of [
      { runId: "run-1", patch: { models: { default: { apiKey: "sk-1" } } } },
      { runId: "run-1", patch: { models: { default: { baseUrl: "http://evil" } } } },
      { runId: "run-1", patch: { models: { default: { effort: "ultra" } } } },
      { runId: "run-1", patch: { models: { default: { modelId: "x".repeat(1025) } } } },
      { runId: "run-1", patch: { models: { roles: { planner: { effort: "high" } } } } },
      { runId: "run-1", patch: { models: { advisors: { strategist: { effort: "high" } } } } },
      { runId: "run-1", patch: {}, applyMode: "immediate" },
    ]) {
      await assert.rejects(
        () => door.execute("runs.update_config", bad, ownerAuth),
        (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
      );
    }

    // Run-scoped grant can update run-1 only, and cannot update run-2 or global providers
    const scopedOp = createGrantFromProfile({
      id: "g-run1",
      label: "Run 1 operator",
      profile: "operator",
      grantedBy: "owner-1",
      scope: { runIds: ["run-1"] },
    });
    const scopedAuth = { principalId: "op-1", grant: scopedOp, nowMs: NOW };
    await door.execute(
      "runs.update_config",
      { runId: "run-1", patch: { models: { default: { modelId: "claude-opus-4-1" } } } },
      scopedAuth,
    );
    await assert.rejects(
      () =>
        door.execute(
          "runs.update_config",
          { runId: "run-2", patch: { models: { default: { modelId: "claude-opus-4-1" } } } },
          scopedAuth,
        ),
      (err) => isThermiteError(err) && err.code === "FORBIDDEN",
    );
    await assert.rejects(
      () => door.execute("providers.update", { providerId: "prv_1", enabled: false }, scopedAuth),
      (err) => isThermiteError(err) && err.code === "FORBIDDEN",
    );

    // Provenance fields round-trip on runs.list, attempts.list, and campaigns.dry_run
    const rl = await door.execute("runs.list", {}, ownerAuth);
    assert.equal(rl.runs[0]?.activeModel?.modelId, "claude-sonnet-4-5");
    assert.equal(rl.runs[0]?.models?.default?.modelId, "claude-opus-4-1");
    const al = await door.execute("attempts.list", { runId: "run-1" }, ownerAuth);
    assert.equal(al.attempts[0]?.model?.providerId, "prv_1");
    const dr = await door.execute("campaigns.dry_run", { yaml: "name: x\n" }, ownerAuth);
    assert.equal(dr.modelCheck?.source, "workspace_default");
  });

  it("ThermiteClient round-trips providers.list, providers.models?refresh=true, and PATCH providers.update", async () => {
    const calls: { url: string; method?: string; body?: string }[] = [];
    const sampleProv = {
      id: "prv_1",
      kind: "openai",
      name: "OpenAI",
      authKind: "api_key",
      apiShape: "openai_chat",
      baseUrl: "https://api.openai.com/v1",
      enabled: true,
      hasSecret: true,
      isDefault: true,
      defaultModel: "gpt-5.4",
      createdAt: "2026-11-28T00:00:00Z",
      updatedAt: "2026-11-28T00:00:00Z",
    };
    const client = createThermiteClient({
      baseUrl: "https://control.example",
      fetch: async (input, init = {}) => {
        const url = String(input);
        calls.push({ url, method: init.method, body: init.body ? String(init.body) : undefined });
        if (url.endsWith("/v1/providers"))
          return new Response(JSON.stringify({ providers: [sampleProv] }), { status: 200 });
        if (url.includes("/models"))
          return new Response(
            JSON.stringify({ providerId: "prv_1", models: [{ id: "gpt-5.4" }], source: "live" }),
            { status: 200 },
          );
        return new Response(JSON.stringify({ provider: sampleProv }), { status: 200 });
      },
    });
    const list = await client.call("providers.list", {});
    assert.equal(list.providers[0]?.isDefault, true);
    const models = await client.call("providers.models", { providerId: "prv_1", refresh: true });
    assert.equal(models.source, "live");
    assert.equal(calls[1]?.url, "https://control.example/v1/providers/prv_1/models?refresh=true");
    const upd = await client.call("providers.update", {
      providerId: "prv_1",
      defaultModel: "gpt-5.4",
      setAsWorkspaceDefault: true,
    });
    assert.equal(upd.provider.defaultModel, "gpt-5.4");
    assert.equal(calls[2]?.method, "PATCH");
    assert.equal(calls[2]?.url, "https://control.example/v1/providers/prv_1");
  });

  it("validates UsageTotalsSchema and round-trips optional usage on runs.list, runs.get, and attempts.list", async () => {
    const metered = {
      inputTokens: 12_000,
      outputTokens: 1_800,
      cacheReadTokens: 6_400,
      cacheWriteTokens: 500,
      reasoningTokens: 320,
      costUsd: 0.0425,
      calls: 4,
    };
    const unmetered = {
      inputTokens: 4_000,
      outputTokens: 600,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: null,
      calls: 1,
    };
    assert.deepEqual(UsageTotalsSchema.parse(metered), metered);
    assert.deepEqual(UsageTotalsSchema.parse(unmetered), unmetered);
    assert.equal(UsageTotalsSchema.safeParse({ ...metered, costUsd: -0.01 }).success, false);
    assert.equal(UsageTotalsSchema.safeParse({ ...metered, inputTokens: -1 }).success, false);
    assert.equal(UsageTotalsSchema.safeParse({ ...metered, calls: 1.5 }).success, false);

    const handlers: CoreActionHandlers = {
      ...buildAllCoreHandlers(),
      "runs.list": () => ({
        runs: [
          {
            runId: "run-1",
            campaignId: "camp-1",
            mode: "hill_climb" as const,
            status: "running" as const,
            live: false,
            createdAt: "2026-11-28T00:00:00Z",
            usage: metered,
          },
        ],
      }),
      "runs.get": (i) => ({
        runId: i.runId,
        campaignId: "camp-1",
        mode: "hill_climb" as const,
        status: "running" as const,
        live: false,
        createdAt: "2026-11-28T00:00:00Z",
        config: { live: false },
        usage: metered,
      }),
      "attempts.list": (i) => ({
        attempts: [
          {
            attemptId: "att-1",
            runId: i.runId,
            laneId: "lane-1",
            commitRef: "abc1234",
            summary: "metered attempt",
            status: "judged",
            promoted: false,
            usage: unmetered,
          },
        ],
      }),
    };
    const door = createDoorExecutor({ handlers });
    const auth = { principalId: "owner-1", grant: ownerGrant, nowMs: NOW };
    const rl = await door.execute("runs.list", {}, auth);
    assert.deepEqual(rl.runs[0]?.usage, metered);
    const rg = await door.execute("runs.get", { runId: "run-1" }, auth);
    assert.deepEqual(rg.usage, metered);
    const al = await door.execute("attempts.list", { runId: "run-1" }, auth);
    assert.deepEqual(al.attempts[0]?.usage, unmetered);
  });

  it("round-trips optional activeCampaignRevision on runs.get and rejects invalid values", async () => {
    const auth = { principalId: "owner-1", grant: ownerGrant, nowMs: NOW };
    const handlers: CoreActionHandlers = {
      ...buildAllCoreHandlers(),
      "runs.get": (i) => ({
        runId: i.runId,
        campaignId: "camp-1",
        mode: "hill_climb" as const,
        status: "running" as const,
        live: false,
        createdAt: "2026-11-28T00:00:00Z",
        config: { live: false },
        campaignRevision: 2,
        activeCampaignRevision: 1,
      }),
    };
    const door = createDoorExecutor({ handlers });
    const rg = await door.execute("runs.get", { runId: "run-1" }, auth);
    assert.equal(rg.campaignRevision, 2);
    assert.equal(rg.activeCampaignRevision, 1);

    const schema = getCoreAction("runs.get").output;
    assert.equal(
      schema.safeParse({
        runId: "run-1",
        campaignId: "camp-1",
        mode: "hill_climb",
        status: "running",
        live: false,
        createdAt: "2026-11-28T00:00:00Z",
        config: {},
        activeCampaignRevision: -1,
      }).success,
      false,
    );
    assert.equal(
      schema.safeParse({
        runId: "run-1",
        campaignId: "camp-1",
        mode: "hill_climb",
        status: "running",
        live: false,
        createdAt: "2026-11-28T00:00:00Z",
        config: {},
        activeCampaignRevision: 1.5,
      }).success,
      false,
    );
  });

  it("resolveInstallUrls defaults to usethermite.com and validates dev overrides safely", () => {
    assert.deepEqual(resolveInstallUrls(), {
      installBaseUrl: "https://usethermite.com",
      setupScriptUrl: "https://usethermite.com/setup.sh",
      joinScriptUrl: "https://usethermite.com/join.sh",
    });

    assert.deepEqual(
      resolveInstallUrls({
        installUrl: "https://raw.githubusercontent.com/iammrduncan/thermite/v1/",
        appTarballUrl: "https://github.com/iammrduncan/thermite/archive/refs/heads/v1.tar.gz",
      }),
      {
        installBaseUrl: "https://raw.githubusercontent.com/iammrduncan/thermite/v1",
        setupScriptUrl: "https://raw.githubusercontent.com/iammrduncan/thermite/v1/setup.sh",
        joinScriptUrl: "https://raw.githubusercontent.com/iammrduncan/thermite/v1/join.sh",
        appTarballUrl: "https://github.com/iammrduncan/thermite/archive/refs/heads/v1.tar.gz",
      },
    );

    assert.equal(
      resolveInstallUrls({
        installUrl: "https://raw.githubusercontent.com/iammrduncan/thermite/v1/join.sh",
      }).joinScriptUrl,
      "https://raw.githubusercontent.com/iammrduncan/thermite/v1/join.sh",
    );

    assert.deepEqual(
      resolveInstallUrls({
        installUrl: "https://example.com;rm -rf /",
        appTarballUrl: "javascript:alert(1)",
      }),
      {
        installBaseUrl: "https://usethermite.com",
        setupScriptUrl: "https://usethermite.com/setup.sh",
        joinScriptUrl: "https://usethermite.com/join.sh",
      },
    );
  });

  it("API_RESOURCE_GROUPS defines canonical order and labels for all 21 CORE_ACTIONS namespaces", () => {
    const expectedIds = [
      "campaigns",
      "runs",
      "ideas",
      "attempts",
      "promotions",
      "events",
      "logs",
      "llm_requests",
      "explorer",
      "analytics",
      "needs",
      "machines",
      "kb",
      "settings",
      "providers",
      "tokens",
      "plugins",
      "terminal",
      "samples",
      "templates",
      "system",
    ];
    assert.equal(API_RESOURCE_GROUPS.length, 21);
    assert.deepEqual(API_RESOURCE_GROUP_IDS, expectedIds);

    const actionNamespaces = new Set(CORE_ACTIONS.map((a) => a.name.split(".")[0]));
    assert.deepEqual(new Set(API_RESOURCE_GROUP_IDS), actionNamespaces);

    for (const group of API_RESOURCE_GROUPS) {
      assert.ok(group.label.trim().length > 0, `Expected non-empty label for ${group.id}`);
      assert.equal(API_RESOURCE_GROUP_MAP.get(group.id)?.label, group.label);
      assert.equal(isCoreApiResourceGroup(group.id), true);
    }
    assert.equal(isCoreApiResourceGroup("thermy"), false);
    assert.equal(isCoreApiResourceGroup("unknown"), false);
  });

  it("aligns machines.retire (POST .../retire) & machines.delete (DELETE /v1/machines/:machineId) and validates LocalHostInfo containerEngine/machineId", () => {
    const retireDef = getCoreAction("machines.retire");
    assert.equal(retireDef.http.method, "POST");
    assert.equal(retireDef.http.path, "/v1/machines/:machineId/retire");
    assert.equal(retireDef.capability, "compute:manage");
    assert.equal(retireDef.idempotent, true);
    assert.equal(retireDef.mcp?.destructive, true);

    const deleteDef = getCoreAction("machines.delete");
    assert.equal(deleteDef.http.method, "DELETE");
    assert.equal(deleteDef.http.path, "/v1/machines/:machineId");
    assert.equal(deleteDef.capability, "compute:manage");
    assert.notEqual(deleteDef.idempotent, true);
    assert.equal(deleteDef.mcp?.destructive, true);
    assert.deepEqual(deleteDef.extractScope?.({ machineId: "m-42" }), { machineId: "m-42" });

    const lhGetDef = getCoreAction("machines.local_host_get");
    const parsedDocker = lhGetDef.output.parse({
      available: true,
      canConfigure: true,
      host: {
        hostname: "dev-box",
        platform: "linux",
        arch: "x64",
        wallMode: "container",
        containerEngine: "docker",
        machineId: "m_local_1",
        devices: [],
      },
      machine: null,
      allowedDevices: null,
    });
    assert.equal(parsedDocker.host?.containerEngine, "docker");
    assert.equal(parsedDocker.host?.machineId, "m_local_1");

    const parsedNullEngine = lhGetDef.output.parse({
      available: true,
      canConfigure: false,
      host: {
        hostname: "mac-box",
        platform: "darwin",
        arch: "arm64",
        wallMode: "host",
        containerEngine: null,
        devices: [],
      },
      machine: null,
      allowedDevices: null,
    });
    assert.equal(parsedNullEngine.host?.containerEngine, null);
    assert.equal(parsedNullEngine.host?.machineId, undefined);
  });

  it("normalizes raw Inbox/Need IDs and pasted #/plugins/inbox?item=... URLs and accepts needId on needs.list", () => {
    assert.equal(normalizeInboxItemRef("need_abc123"), "need_abc123");
    assert.equal(
      normalizeInboxItemRef("  need:run_1:audit_hold:att_9  "),
      "need:run_1:audit_hold:att_9",
    );
    assert.equal(normalizeInboxItemRef("#/plugins/inbox?item=need_abc123"), "need_abc123");
    assert.equal(
      normalizeInboxItemRef("#/plugins/inbox?item=need%3Arun_1%3Aaudit_hold%3Aatt_9"),
      "need:run_1:audit_hold:att_9",
    );
    assert.equal(
      normalizeInboxItemRef("https://thermite.example.com/#/plugins/inbox?item=need_abc123"),
      "need_abc123",
    );
    assert.equal(
      normalizeInboxItemRef(
        "https://thermite.example.com/?tab=1#/plugins/inbox?foo=bar&item=need%3A1#tail",
      ),
      "need:1",
    );
    assert.equal(normalizeInboxItemRef("https://thermite.example.com/#/plugins/inbox?item="), "");
    assert.equal(normalizeInboxItemRef("   "), "");

    assert.equal(buildInboxItemHash("need_abc123"), "#/plugins/inbox?item=need_abc123");
    assert.equal(
      buildInboxItemHash("need:run_1:hold:att_9"),
      "#/plugins/inbox?item=need%3Arun_1%3Ahold%3Aatt_9",
    );
    assert.equal(buildInboxItemHash("  "), "#/plugins/inbox");

    const needsListDef = getCoreAction("needs.list");
    const parsed = needsListDef.input.parse({
      needId: "https://thermite.example.com/#/plugins/inbox?item=need_abc123",
    });
    assert.equal(parsed.needId, "https://thermite.example.com/#/plugins/inbox?item=need_abc123");
  });
});
