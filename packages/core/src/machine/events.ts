import type { WallBoundary } from "../plugin/wall.ts";
import type { ActorRef } from "../policy/index.ts";
import type * as I from "./ideas.ts";
import type * as T from "./types.ts";

export const DOMAIN_EVENT_TYPES = [
  "run.created",
  "run.status_changed",
  "run.archived_changed",
  "run.config_updated",
  "run.campaign_updated",
  "run.epoch_baseline_recorded",
  "run.aa_calibrated",
  "run.frontier_updated",
  "run.directive_added",
  "run.handoff_recorded",
  "run.bootstrap_proposed",
  "run.bootstrap_failed",
  "run.bootstrap_confirmed",
  "run.bootstrap_retry",
  "run.startup_updated",
  "run.runtime_prepare_updated",
  "run.worker_baseline_recorded",
  "lane.goal_assigned",
  "lane.wip_updated",
  "lane.wip_shelved",
  "lane.reset",
  "machine.enrolled",
  "machine.heartbeat",
  "machine.wall_checked",
  "machine.status_changed",
  "machine.version_updated",
  "machine.deleted",
  "job.dispatched",
  "job.finished",
  "attempt.submitted",
  "attempt.judged",
  "attempt.aborted",
  "attempt.rejudge_requested",
  "attempt.promoted",
  "attempt.invalidated",
  "idea.enqueued",
  "idea.updated",
  "idea.claimed",
  "idea.renewed",
  "idea.released",
  "idea.completed",
  "idea.dismissed",
  "teacher.triggered",
  "teacher.timed_out",
  "planner.epoch_completed",
  "research.round_recorded",
  "research.question_proposed",
  "research.grade_updated",
  "research.wrap_up_requested",
  "advisor.completed",
  "advisor.failed",
  "audit.timed_out",
  "need.opened",
  "need.resolved",
  "git.sync_finished",
  "usage.recorded",
  "clock.tick",
] as const;

export type DomainEventType = (typeof DOMAIN_EVENT_TYPES)[number];
export const EPHEMERAL_EVENT_TYPES = ["machine.heartbeat", "clock.tick"] as const;
export type EphemeralEventType = (typeof EPHEMERAL_EVENT_TYPES)[number];

type R<X> = Readonly<X>;
type REv<K, P> = R<{ type: K; runId: string } & P>;
type MEv<K, P> = R<{ type: K; machineId: string } & P>;
type AEv<K, P> = R<{ type: K; runId: string; attemptId: string } & P>;
type JF1 = {
  jobId: string;
  runId?: string;
  outcome: T.JobOutcome;
  errorHash?: string;
  error?: string;
};
type JF2 = {
  metrics?: T.MetricSamples;
  artifactsDigest?: string;
  runtimeImageDigest?: string;
  runtimeCacheHit?: boolean;
  stepResults?: readonly T.JobStepResult[];
  uploadedArtifacts?: readonly T.UploadedAttemptArtifact[];
  artifactWarnings?: readonly string[];
};
type NeedOp = { needId: string; kind: T.NeedKind; scope: T.NeedScope; summary: string };
type NeedRes = { type: "need.resolved"; needId: string; runId?: string };
type NeedRes2 = {
  resolution: T.NeedResolution;
  note?: string;
  action?: "redirect";
  actor: ActorRef;
};
type Adv = { role: T.LegacyAdvisorRole; targetId?: string; finding?: T.AuditFinding };
type Plan = { epoch: number; valid: boolean; assignments?: readonly T.LaneTask[]; error?: string };
type AttSub = { laneId: string; parentId?: string; commitRef: string; summary: string } & {
  baseCommitRef?: string;
  changedFiles?: readonly string[];
  ideaId?: string;
  ideaClaimToken?: number;
  targetGoalIds?: readonly string[];
  frontierGeneration?: number;
  model?: T.AttemptModelProvenance;
  usage?: T.UsageTotals;
  campaignRevision?: number;
  judgeEpoch?: number;
};
type UsageRec = {
  attemptId?: string;
  laneId?: string;
  role?: T.ModelRole | T.AdvisorRole | "combiner" | "bootstrap" | "judge_generator";
  model?: T.AttemptModelProvenance;
  usage: T.UsageTotals;
};
type ResRound = { hypothesisId: string; settled?: boolean; ideaId?: string } & Omit<
  T.ResearchRoundEntry,
  "recordedAt"
>;
type Devs = readonly T.DeviceInfo[];
type Tels = readonly T.DeviceTelemetry[];

export type DomainEvent =
  | REv<
      "run.created",
      {
        campaignId: string;
        mode: T.RunMode;
        config: T.RunConfig;
        initialStatus?: "running" | "bootstrapping";
        bootstrap?: T.RunBootstrapState;
        campaignYaml?: string;
        yamlSha256?: string;
        judgeContractDigest?: string;
        repoId?: string;
        remoteUrl?: string;
        devicePool?: string;
        gitMode?: T.RunGitMode;
        gitPreflight?: T.GitPreflightResult;
        parentRunId?: string;
        parentHandoffRef?: string;
        workflowGroupId?: string;
        researchQuestions?: readonly T.ResearchQuestionSpec[];
        researchTargetGrade?: T.AnswerGrade;
        researchMinDurationMs?: number;
        researchNoProgressCooldownMs?: number;
        actor?: ActorRef;
      }
    >
  | REv<"run.status_changed", { status: T.RunStatus; reason: string; actor: ActorRef }>
  | REv<"run.archived_changed", { archived: boolean; actor: ActorRef }>
  | REv<
      "run.config_updated",
      { patch: T.RunConfigPatch; applyMode?: T.ModelApplyMode; actor: ActorRef }
    >
  | REv<
      "run.campaign_updated",
      {
        yaml: string;
        yamlSha256: string;
        revision?: number;
        expectedRevision?: number;
        tier: Exclude<T.CampaignRevisionTier, "initial" | "bootstrap">;
        changedFields: readonly string[];
        judgeEpoch?: number;
        epochBumped?: boolean;
        judgeContractDigest: string;
        requiresRebaseline?: boolean;
        calibrateAA?: boolean;
        pendingArtifactSync?: T.PendingArtifactSyncState;
        configPatch?: T.RunConfigPatch;
        applyMode?: T.ModelApplyMode;
        researchMinDurationMs?: number | null;
        researchNoProgressCooldownMs?: number | null;
        researchTargetGrade?: T.AnswerGrade | null;
        researchQuestions?: readonly T.ResearchQuestionSpec[];
        reason?: string;
        actor: ActorRef;
      }
    >
  | REv<
      "run.epoch_baseline_recorded",
      {
        judgeEpoch: number;
        campaignRevision: number;
        baseCommitRef: string;
        status: T.EpochBaselineStatus;
        primary?: number;
        noiseFloor?: number;
        falsePositiveRate?: number;
        judgeDigest?: string;
        metrics?: Readonly<Record<string, unknown>>;
        stage?: T.GoalFrontierStage;
        passedGoalIds?: readonly string[];
        detail?: string;
      }
    >
  | REv<
      "run.aa_calibrated",
      {
        judgeEpoch: number;
        noiseFloor?: number;
        falsePositiveRate?: number;
      }
    >
  | REv<
      "run.frontier_updated",
      {
        attemptId: string | null;
        laneId?: string;
        reason?: string;
        actor: ActorRef;
      }
    >
  | REv<
      "run.directive_added",
      {
        directive: T.ScopedDirective;
        actor: ActorRef;
      }
    >
  | REv<
      "run.handoff_recorded",
      {
        handoffRef: string;
        handoffSummary?: string;
        handoff?: T.CampaignHandoffV1;
      }
    >
  | REv<
      "run.bootstrap_proposed",
      { proposal: T.BootstrapProposal; model?: T.AttemptModelProvenance }
    >
  | REv<"run.bootstrap_failed", { error: string; model?: T.AttemptModelProvenance }>
  | REv<
      "run.bootstrap_confirmed",
      {
        yaml: string;
        config?: T.RunConfigPatch;
        actor: ActorRef;
        yamlSha256?: string;
        judgeContractDigest?: string;
      }
    >
  | REv<"run.bootstrap_retry", { feedback?: string; actor: ActorRef }>
  | REv<
      "run.startup_updated",
      {
        stage: T.RunStartupStage;
        epoch: number;
        detail?: string;
      }
    >
  | REv<
      "run.runtime_prepare_updated",
      {
        status: T.RuntimePrepareStatus;
        stage?: T.RuntimePrepareStage;
        machineId?: string;
        image?: string;
        imageDigest?: string;
        cacheHit?: boolean;
        detail?: string;
        artifacts?: readonly T.RuntimePrepareArtifactProgress[];
        storageTarget?: T.ArtifactStorageTarget;
        judgeEpoch?: number;
        mountsDigest?: string;
        clearPendingArtifactSync?: boolean;
      }
    >
  | REv<
      "run.worker_baseline_recorded",
      {
        judgeEpoch: number;
        championCommitRef: string;
        machineId: string;
        deviceIds: readonly string[];
        caseName?: string;
        primary: number;
        metrics?: Readonly<Record<string, number>>;
      }
    >
  | REv<
      "lane.goal_assigned",
      {
        laneId: string;
        goalId: string | null;
        competing?: boolean;
      }
    >
  | REv<
      "lane.wip_updated",
      {
        laneId: string;
        workingPhase?: T.LaneWorkingPhase;
        workerDeviceLabel?: string;
        judgeDeviceLabel?: string;
        wipRef?: string | null;
        wipCommitRef?: string | null;
        wipTreeHash?: string | null;
        wipBaseCommitRef?: string | null;
        wipBaseAttemptId?: string | null;
        wipSummary?: string | null;
        wipTurns?: number;
        incrementWipTurns?: boolean;
        sessionGen?: number;
        incrementSessionGen?: boolean;
        incrementNoSubmitTurns?: boolean;
        resetNoSubmitTurns?: boolean;
        noSubmitTurns?: number;
        lastPreview?: T.LaneLastPreview | null;
        previewErrorHash?: string | null;
      }
    >
  | REv<
      "lane.wip_shelved",
      {
        laneId: string;
        shelved: T.LaneShelvedWip;
        clearActiveGoal?: boolean;
        clearActiveIdea?: boolean;
      }
    >
  | REv<
      "lane.reset",
      {
        laneId: string;
        mode: T.LaneResetMode;
        sessionGen: number;
        shelved?: T.LaneShelvedWip;
        clearActiveIdea?: boolean;
        reason?: string;
        actor?: ActorRef;
      }
    >
  | MEv<
      "machine.enrolled",
      {
        devices: Devs;
        wallPlugin: string;
        wallVersion: string;
        wallBoundary?: WallBoundary;
        runnerVersion?: string;
        deviceProbes?: readonly T.MachineDeviceProbe[];
        runtimeCapabilities?: T.MachineRuntimeCapabilities;
        artifacts?: readonly T.MachineArtifactInfo[];
      }
    >
  | MEv<
      "machine.heartbeat",
      {
        devices: Tels;
        activeJobs: readonly string[];
        bootId?: string;
        runnerVersion?: string;
        runtimeCapabilities?: T.MachineRuntimeCapabilities;
        artifacts?: readonly T.MachineArtifactInfo[];
      }
    >
  | MEv<
      "machine.wall_checked",
      {
        passed: boolean;
        proofDigest: string;
        wallBoundary?: WallBoundary;
        detail?: string;
        runnerVersion?: string;
        devices?: Devs;
        deviceProbes?: readonly T.MachineDeviceProbe[];
        runtimeCapabilities?: T.MachineRuntimeCapabilities;
        artifacts?: readonly T.MachineArtifactInfo[];
      }
    >
  | MEv<"machine.status_changed", { status: T.MachineStatus }>
  | MEv<"machine.version_updated", { runnerVersion: string }>
  | MEv<"machine.deleted", { reason?: string; actor?: ActorRef }>
  | R<
      { type: "job.dispatched"; machineId: string } & Omit<
        T.JobSpec,
        "commitRef" | "reason" | "hiddenRepo" | "hiddenMounts" | "hiddenFiles"
      >
    >
  | MEv<"job.finished", JF1 & JF2>
  | AEv<"attempt.submitted", AttSub>
  | AEv<
      "attempt.judged",
      Omit<T.JudgedVerdictRecord, "judgedAt"> & {
        changedFiles?: readonly string[];
        metrics?: Readonly<Record<string, number>>;
        dynamicSummary?: string;
        heldOutOk?: number;
      }
    >
  | AEv<
      "attempt.aborted",
      {
        reason: string;
        laneId?: string;
        jobId?: string;
        outcome?: Exclude<T.JobOutcome, "ok" | "invalid">;
      }
    >
  | AEv<"attempt.rejudge_requested", { reason: string; actor: ActorRef }>
  | AEv<"attempt.promoted", { commitRef: string; metricDelta: number; actor: ActorRef }>
  | AEv<"attempt.invalidated", { reason: string; actor: ActorRef }>
  | REv<
      "idea.enqueued",
      {
        ideaId?: string;
        title: string;
        body?: string;
        priority: I.IdeaPriority;
        score?: number;
        laneId?: string;
        claimForLaneId?: string;
        claimToken?: number;
        leaseMs?: number;
        payload: I.IdeaPayload;
        provenance: I.IdeaProvenance;
        dedupeKey?: string;
      }
    >
  | REv<
      "idea.updated",
      {
        ideaId: string;
        title?: string;
        body?: string | null;
        priority?: I.IdeaPriority;
        score?: number | null;
        laneId?: string | null;
        payload?: I.IdeaPayload;
        actor?: ActorRef;
      }
    >
  | REv<
      "idea.claimed",
      {
        ideaId?: string;
        laneId: string;
        leaseMs?: number;
      }
    >
  | REv<
      "idea.renewed",
      {
        ideaId: string;
        laneId: string;
        claimToken: number;
        leaseMs?: number;
      }
    >
  | REv<
      "idea.released",
      {
        ideaId: string;
        claimToken?: number;
        reason: string;
        infra?: boolean;
      }
    >
  | REv<
      "idea.completed",
      {
        ideaId: string;
        attemptId?: string;
        claimToken?: number;
        outcome?: string;
      }
    >
  | REv<
      "idea.dismissed",
      {
        ideaId: string;
        reason: string;
        supersededByIdeaId?: string;
        actor?: ActorRef;
      }
    >
  | REv<
      "teacher.triggered",
      {
        token: string;
        leaseUntil: number;
        reason: string;
        targetId?: string;
        focusTopic?: string;
        researchRequests?: readonly T.WorkerResearchRequest[];
        queueOnly?: boolean;
      }
    >
  | REv<
      "teacher.timed_out",
      {
        token: string;
        reason?: string;
      }
    >
  | REv<"planner.epoch_completed", Plan>
  | REv<"research.round_recorded", ResRound>
  | REv<
      "research.question_proposed",
      {
        question: T.ResearchQuestionSpec;
        needId?: string;
        summary?: string;
      }
    >
  | REv<
      "research.grade_updated",
      {
        questionId: string;
        grade: T.AnswerGrade;
        rationale?: string;
        judgePlugin?: string;
      }
    >
  | REv<
      "research.wrap_up_requested",
      {
        reason: T.ResearchWrapUpReason;
        activeElapsedMs: number;
        mode?: T.ResearchWrapUpMode;
        note?: string;
        actor?: ActorRef;
      }
    >
  | REv<
      "advisor.completed",
      Adv & {
        directives?: readonly T.ScopedDirective[];
        sessionId?: string;
        sessionIds?: readonly string[];
      }
    >
  | REv<
      "advisor.failed",
      {
        role: T.AdvisorRole;
        targetId?: string;
        reason: string;
        laneId?: string;
      }
    >
  | AEv<"audit.timed_out", { role: T.AdvisorRole; action: T.AuditTimeoutAction }>
  | REv<
      "need.opened",
      NeedOp & {
        deadlineAt?: number;
        advisory?: boolean;
        questionProposal?: T.ResearchQuestionSpec;
        blocker?: T.NeedBlockerDetail;
      }
    >
  | R<NeedRes & NeedRes2>
  | REv<"git.sync_finished", Omit<T.GitSyncStatus, "syncedAt">>
  | REv<"usage.recorded", UsageRec>
  | R<{ type: "clock.tick"; now: number; skipHeartbeatExpiry?: boolean }>;

export type MachineHeartbeat = Extract<DomainEvent, { readonly type: "machine.heartbeat" }>;
export type EphemeralDomainEvent = Extract<DomainEvent, { readonly type: EphemeralEventType }>;
export type PersistedDomainEvent = Exclude<DomainEvent, EphemeralDomainEvent>;
export type StoredEvent = R<{ seq: number; at: number; event: PersistedDomainEvent }>;

export const isEphemeralEvent = (ev: DomainEvent): ev is EphemeralDomainEvent =>
  ev.type === "machine.heartbeat" || ev.type === "clock.tick";
export const isPersistedEvent = (ev: DomainEvent): ev is PersistedDomainEvent =>
  !isEphemeralEvent(ev);
