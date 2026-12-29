import * as M from "@iammrduncan/magnesium/parts";
import * as P from "@iammrduncan/magnesium/primitives";
import {
  applyCampaignManifestPatch,
  type CampaignExtensions,
  CampaignExtensionsSchema,
  parseCampaignYaml,
  parseSimpleYaml,
  patchCampaignYamlTopLevel,
  yamlFlowObj,
  yamlScalar,
} from "@thermite/core/campaign";
import type { ThermiteClient } from "@thermite/core/client";
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  CheckIcon,
  ChevronDownIcon,
  ClockIcon,
  CompassIcon,
  CopyIcon,
  LayoutGridIcon,
  MessageSquareIcon,
  PlayIcon,
  PlusIcon,
  SearchIcon,
  SlidersHorizontalIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import {
  type FormEvent,
  type MouseEvent,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import * as Api from "./api.ts";
import {
  CommandsAndScoreFields,
  EditablePathsField,
  GitSyncFields,
  GoalListEditor,
  GuardMetricListEditor,
  MetricSpecListEditor,
  ReadableCollectionsPicker,
  RuntimeFields,
} from "./CampaignFields.tsx";
import {
  ANSWER_GRADE_OPTIONS,
  applyGuidedDraftPatch,
  buildStructuredYaml,
  EMPTY_KNOWLEDGE,
  explainYamlBootstrap,
  filterCampaignReadableCollections,
  GUARD_OPS,
  hasAnyModelConfig,
  INITIAL_DRAFT,
  isDefaultModel,
  type KnowledgeDraft,
  mergeRuntimeSlotIntoDraft,
  nextRowKey,
  parsePoolsAndParallelismFromYaml,
  parseYamlToStructured,
  RESEARCH_QUESTION_KINDS,
  type ResearchPacingDraft,
  type ResearchQuestionDraft,
  runtimeDraftToSlotSpec,
  STANDARD_DEVICE_POOLS,
  type StructuredDraft,
  type System1JudgeDraft,
  type System1ModeDraft,
  type System1TargetDraft,
  summarizeRuntimeDraft,
  validateSystem1Draft,
} from "./campaign-draft.ts";
import {
  buildDraftRouteHash,
  type CampaignDraftSummary,
  deleteCampaignDraft,
  formatDraftAge,
  getCampaignDraft,
  isLaunchedDraft,
  listCampaignDrafts,
  parseDraftDryRun,
  parseDraftStructuredState,
  saveCampaignDraft,
} from "./campaign-drafts.ts";
import * as MP from "./ModelPicker.tsx";
import { NewCampaignTemplateModal } from "./NewCampaignTemplateModal.tsx";
import {
  type GuidedCampaignDraftPatch,
  normalizeCampaignExtensions,
  PluginErrorBoundary,
  type PluginGuidedCampaignContext,
  PluginSlot,
  publishCampaignSetupView,
  usePluginSlots,
} from "./plugin-bridge.ts";
import {
  clampResourceAllocation,
  defaultMultiMachineAllocation,
  ResourceAllocationPicker,
} from "./ResourceAllocationPicker.tsx";
import { computeBlockedRunIds } from "./run-breakers.ts";
import {
  CLONE_DRAFT_STORAGE_KEY,
  canGrantEditRun,
  consumeCloneCampaignDraft,
  peekCloneCampaignDraft,
} from "./run-config-errors.ts";
import { notifyRunsChanged, RunList, sortRunsActiveFirst, useAsync } from "./ui.tsx";

export type GitAuthChoice = "auto" | "none" | string;

export type CampaignGitAuthState = Readonly<{
  hasRepo: boolean;
  repoUrl: string;
  urlValid: boolean;
  hasEmbeddedCredentials: boolean;
  urlError: string | null;
  parsed: Api.ParsedGitRemote | null;
  mode: "auto" | "none" | "pinned";
  pinnedCredentialId: string | null;
  matchedCredential: Api.GitCredentialSummary | null;
  matchError: string | null;
  syncWarning: string | null;
}>;

export function resolvePinnedGitCredentialId(choice: GitAuthChoice): string | undefined {
  const trimmed = choice.trim();
  if (!trimmed || trimmed === "auto" || trimmed === "none") return undefined;
  return trimmed;
}

export function extractRepoUrlFromYaml(yaml: string): string {
  const match = /^\s*repo\s*:\s*(.+)$/m.exec(yaml);
  if (!match?.[1]) return "";
  let value = match[1].trim();
  if (!value) return "";
  if (
    (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
    (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
  ) {
    value = value.slice(1, -1).trim();
  }
  return value;
}

export function extractCampaignExtensionsFromYaml(yaml: string): CampaignExtensions | undefined {
  if (!yaml.trim()) return undefined;
  const parsed = parseCampaignYaml(yaml);
  if (parsed.manifest?.extensions) {
    return normalizeCampaignExtensions(parsed.manifest.extensions);
  }
  try {
    const raw = parseSimpleYaml(yaml);
    if (raw && typeof raw === "object" && !Array.isArray(raw) && raw.extensions) {
      const checked = CampaignExtensionsSchema.safeParse(raw.extensions);
      if (checked.success) return normalizeCampaignExtensions(checked.data);
    }
  } catch {
    // Ignore incomplete raw YAML while editing.
  }
  return undefined;
}

export function applyExtensionsToCampaignYaml(
  baseYaml: string,
  rawExtensions: CampaignExtensions | null | undefined,
): string {
  const normalized = normalizeCampaignExtensions(rawExtensions);
  if (!normalized && !/^\s*extensions\s*:/m.test(baseYaml)) {
    return baseYaml;
  }
  const parsed = parseCampaignYaml(baseYaml);
  if (parsed.manifest) {
    const nextManifest = applyCampaignManifestPatch(parsed.manifest, {
      extensions: normalized ?? null,
    });
    return patchCampaignYamlTopLevel(baseYaml, ["extensions"], nextManifest).trimEnd();
  }
  const cleanedBase = baseYaml.replace(/\r\n/g, "\n").trimEnd();
  if (!normalized) return cleanedBase;
  const checked = CampaignExtensionsSchema.safeParse(normalized);
  if (!checked.success || Object.keys(checked.data).length === 0) return cleanedBase;
  const entries = Object.entries(checked.data).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const extLines = [
    "extensions:",
    ...entries.map(([slug, cfg]) => `  ${yamlScalar(slug)}: ${yamlFlowObj(cfg)}`),
  ];
  return `${cleanedBase}\n${extLines.join("\n")}`;
}

export function resolveCampaignGitAuth(
  repoUrl: string,
  credentials: readonly Api.GitCredentialSummary[],
  choice: GitAuthChoice = "auto",
  gitMode?: string,
): CampaignGitAuthState {
  const trimmed = repoUrl.trim();
  if (!trimmed) {
    return {
      hasRepo: false,
      repoUrl: "",
      urlValid: true,
      hasEmbeddedCredentials: false,
      urlError: null,
      parsed: null,
      mode: "auto",
      pinnedCredentialId: null,
      matchedCredential: null,
      matchError: null,
      syncWarning: null,
    };
  }

  const validation = Api.validateSafeRepoUrl(trimmed);
  const rawParsed = Api.parseGitRemoteUrl(trimmed);
  const mode: "auto" | "none" | "pinned" =
    choice === "none" ? "none" : choice === "auto" || !choice.trim() ? "auto" : "pinned";

  if (!validation.ok) {
    return {
      hasRepo: true,
      repoUrl: trimmed,
      urlValid: false,
      hasEmbeddedCredentials: Boolean(rawParsed?.hasEmbeddedCredentials),
      urlError: validation.error,
      parsed: rawParsed,
      mode,
      pinnedCredentialId: mode === "pinned" ? choice.trim() : null,
      matchedCredential: null,
      matchError: null,
      syncWarning: null,
    };
  }

  const parsed = validation.parsed;
  let matchedCredential: Api.GitCredentialSummary | null = null;
  let matchError: string | null = null;
  const pinnedCredentialId = mode === "pinned" ? choice.trim() : null;

  if (mode === "auto") {
    const res = Api.matchGitCredential(parsed, credentials);
    matchedCredential = res.matched;
    matchError = res.error ?? null;
  } else if (mode === "pinned" && pinnedCredentialId) {
    const res = Api.matchGitCredential(parsed, credentials, pinnedCredentialId);
    matchedCredential = res.matched;
    matchError = res.error ?? null;
  }

  let syncWarning: string | null = null;
  if (parsed.transport !== "local" && gitMode && gitMode !== "none" && !matchError) {
    if (!matchedCredential) {
      syncWarning = `Champion sync (${gitMode}) has no matching Git credential for ${parsed.host}. Add one in Setup › Git & Sync or switch sync mode to None.`;
    } else if (gitMode === "pr" && matchedCredential.kind === "ssh_key") {
      syncWarning =
        "Pull request sync requires an HTTPS PAT with forge API access; SSH deploy keys can push branches and tags only.";
    }
  }

  return {
    hasRepo: true,
    repoUrl: trimmed,
    urlValid: true,
    hasEmbeddedCredentials: false,
    urlError: null,
    parsed,
    mode,
    pinnedCredentialId,
    matchedCredential,
    matchError,
    syncWarning,
  };
}

export function CampaignGitAuthRow({
  id,
  authState,
  credentials,
  choice,
  onChangeChoice,
  onNavigate,
  disabled = false,
}: {
  id: string;
  authState: CampaignGitAuthState;
  credentials: readonly Api.GitCredentialSummary[];
  choice: GitAuthChoice;
  onChangeChoice: (next: GitAuthChoice) => void;
  onNavigate: (hash: string) => void;
  disabled?: boolean;
}) {
  if (!authState.hasRepo) return null;

  const openGitSetup = (e: MouseEvent<HTMLAnchorElement>) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    e.preventDefault();
    onNavigate("#/setup/git");
  };

  if (!authState.urlValid) {
    if (authState.hasEmbeddedCredentials) {
      return (
        <M.Callout
          tone="wrong"
          data-testid="repo-url-cred-error"
          className="px-3 py-2"
          action={
            <M.TextLink
              href="#/setup/git"
              onClick={openGitSetup}
              className="shrink-0 text-xs font-medium whitespace-nowrap"
            >
              Setup › Git &amp; Sync
            </M.TextLink>
          }
        >
          <span className="text-xs text-wrong">
            {authState.urlError ??
              "Repository URLs must not contain embedded credentials. Store your token in Setup › Git & Sync instead."}
          </span>
        </M.Callout>
      );
    }
    return (
      <div data-testid="repo-url-error">
        <M.FormError>{authState.urlError ?? "Invalid repository URL."}</M.FormError>
      </div>
    );
  }

  const matched = authState.matchedCredential;
  const matchedKindLabel = matched ? (matched.kind === "https_pat" ? "HTTPS PAT" : "SSH Key") : "";
  const matchedScope = matched
    ? matched.pathPrefix
      ? `${matched.host}/${matched.pathPrefix}`
      : matched.host
    : "";

  return (
    <div
      data-testid="campaign-git-auth-row"
      className="flex min-w-0 flex-col gap-2 rounded-md border border-border bg-sidebar/40 px-3 py-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs">
          <span className="font-semibold text-foreground">Git authentication</span>
          {authState.matchError ? (
            <M.Status tone="wrong">Mismatch</M.Status>
          ) : matched ? (
            <>
              <M.Status tone="good">
                {authState.mode === "pinned" ? "Pinned" : "Auto-matched"}: {matched.name}
              </M.Status>
              <P.Badge variant="outline" className="font-mono text-[10.5px]">
                {matchedKindLabel}
              </P.Badge>
              <span className="truncate font-mono text-[11px] text-quiet">{matchedScope}</span>
            </>
          ) : (
            <M.Status tone="none">
              {authState.parsed?.transport === "local"
                ? "Local repository"
                : "Public / no credential"}
            </M.Status>
          )}
        </div>
        <M.TextLink href="#/setup/git" onClick={openGitSetup} className="shrink-0 text-xs">
          Setup › Git &amp; Sync
        </M.TextLink>
      </div>

      {authState.parsed?.transport !== "local" && (
        <div className="flex flex-wrap items-center gap-2">
          <M.Select
            id={id}
            aria-label="Git authentication"
            data-testid="select-git-credential"
            value={choice}
            disabled={disabled}
            onChange={(e) => onChangeChoice(e.target.value)}
            className="max-w-none flex-1 [&_select]:h-8 [&_select]:text-base sm:[&_select]:text-xs"
          >
            <P.NativeSelectOption value="auto">Auto-match by host</P.NativeSelectOption>
            <P.NativeSelectOption value="none">None (public repo)</P.NativeSelectOption>
            {credentials.map((c) => {
              const scope = c.pathPrefix ? `${c.host}/${c.pathPrefix}` : c.host;
              const kind = c.kind === "https_pat" ? "HTTPS PAT" : "SSH Key";
              return (
                <P.NativeSelectOption key={c.id} value={c.id}>
                  {c.name} ({kind} · {scope})
                </P.NativeSelectOption>
              );
            })}
          </M.Select>
        </div>
      )}

      {authState.matchError && (
        <p data-testid="campaign-git-auth-error" className="text-xs text-wrong">
          {authState.matchError}
        </p>
      )}
      {!authState.matchError && authState.syncWarning && (
        <p data-testid="campaign-git-auth-warning" className="text-xs text-needs">
          {authState.syncWarning}
        </p>
      )}
    </div>
  );
}

export function DryRunGitCheckItems({ gitCheck }: { gitCheck: Api.GitCheckSummary }) {
  const rawWarnings = gitCheck.warnings ?? [];
  const summaryTrimmed = (gitCheck.summary ?? "").trim();
  const seenWarnings = new Set<string>(summaryTrimmed ? [summaryTrimmed] : []);
  const warnings: string[] = [];
  for (const w of rawWarnings) {
    const trimmed = w.trim();
    if (!trimmed || seenWarnings.has(trimmed)) continue;
    seenWarnings.add(trimmed);
    warnings.push(w);
  }
  const dotTone: M.Tone = !gitCheck.ok
    ? "wrong"
    : gitCheck.resolvedGitMode === "internal_mirror" || rawWarnings.length > 0
      ? "needs"
      : "good";
  const matched = gitCheck.matchedCredential;
  const matchedScope = matched
    ? matched.pathPrefix
      ? `${matched.host}/${matched.pathPrefix}`
      : matched.host
    : "";
  const modeLabel =
    gitCheck.resolvedGitMode === "remote_push"
      ? "Pushable"
      : gitCheck.resolvedGitMode === "internal_mirror"
        ? "Auto Internal Mirror"
        : gitCheck.resolvedGitMode === "internal_managed"
          ? "Ready · Auto Internal Repo"
          : null;

  return (
    <>
      <li data-testid="dry-run-git-check" className="flex items-start gap-2">
        <M.Dot tone={dotTone} className="mt-1 size-1.5 shrink-0" />
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <span className={gitCheck.ok ? "min-w-0 text-soft" : "min-w-0 text-wrong"}>
            {gitCheck.summary}
          </span>
          {(modeLabel || matched || gitCheck.clonePath) && (
            <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
              {modeLabel && (
                <P.Badge
                  variant="outline"
                  data-testid="dry-run-git-mode-badge"
                  className={
                    gitCheck.resolvedGitMode === "internal_mirror"
                      ? "border-needs-edge bg-needs-tint font-mono text-[10px] text-needs"
                      : "border-good-edge bg-good-tint font-mono text-[10px] text-good"
                  }
                >
                  {modeLabel}
                </P.Badge>
              )}
              {matched && (
                <>
                  <span className="font-medium text-foreground">{matched.name}</span>
                  <P.Badge variant="outline" className="font-mono text-[10px]">
                    {matched.kind === "https_pat" ? "HTTPS PAT" : "SSH Key"}
                  </P.Badge>
                  <span className="truncate font-mono text-quiet">{matchedScope}</span>
                </>
              )}
              {gitCheck.clonePath && (
                <span className="truncate font-mono text-quiet">{gitCheck.clonePath}</span>
              )}
            </div>
          )}
        </div>
      </li>
      {warnings.map((w) => (
        <li key={w} data-testid="dry-run-git-warning" className="flex items-start gap-2">
          <M.Dot tone="needs" className="mt-1 size-1.5 shrink-0" />
          <span className="min-w-0 text-needs">{w}</span>
        </li>
      ))}
    </>
  );
}

export type GitPreflightDisplayState =
  "internal_managed" | "probing" | "remote_push" | "internal_mirror" | "error" | "idle";

export function resolveGitPreflightState(
  input: Readonly<{
    repoUrl: string;
    authState: CampaignGitAuthState;
    gitCheck?: Api.GitCheckSummary | null;
    probing?: boolean;
  }>,
): GitPreflightDisplayState {
  if (!input.repoUrl.trim()) return "internal_managed";
  if (!input.authState.urlValid || input.authState.matchError) return "error";
  if (input.probing) return "probing";
  const gc = input.gitCheck;
  if (!gc) return "idle";
  if (!gc.ok) return "error";
  if (gc.resolvedGitMode === "internal_mirror" || (gc.readable === true && gc.pushable === false)) {
    return "internal_mirror";
  }
  if (gc.resolvedGitMode === "internal_managed") return "internal_managed";
  if (gc.resolvedGitMode === "remote_push" || gc.pushable === true) return "remote_push";
  return "idle";
}

export function GitPreflightStatusBanner({
  repoUrl,
  authState,
  gitCheck,
  probing = false,
  onUseInternalRepo,
  origin,
}: {
  repoUrl: string;
  authState: CampaignGitAuthState;
  gitCheck?: Api.GitCheckSummary | null;
  probing?: boolean;
  onUseInternalRepo?: () => void;
  origin?: string;
}) {
  const [copiedClone, setCopiedClone] = useState(false);
  const state = resolveGitPreflightState({ repoUrl, authState, gitCheck, probing });
  const baseOrigin =
    origin !== undefined
      ? origin.replace(/\/+$/, "")
      : typeof window !== "undefined" && window.location?.origin
        ? window.location.origin.replace(/\/+$/, "")
        : "";
  const clonePath = gitCheck?.clonePath || "/git/runs/<runId>.git";
  const cloneCmd = `git clone ${baseOrigin}${clonePath}`;

  if (state === "internal_managed") {
    return (
      <div
        data-testid="git-preflight-internal-managed"
        className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-good-edge bg-good-tint/40 px-3 py-2 text-xs"
      >
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <M.Status tone="good">Ready · Auto Internal Repo</M.Status>
          <span className="text-soft">
            Control auto-provisions a managed Git repo at{" "}
            <code className="font-mono text-[11px] text-foreground">
              /git/runs/&lt;runId&gt;.git
            </code>{" "}
            — healthy for greenfield and Research runs.
          </span>
        </div>
      </div>
    );
  }

  if (state === "probing") {
    return (
      <div
        data-testid="git-preflight-probing"
        className="flex items-center gap-2 text-xs text-quiet"
      >
        <M.Status tone="working">Checking remote access...</M.Status>
      </div>
    );
  }

  if (state === "remote_push") {
    return (
      <div
        data-testid="git-preflight-remote-push"
        className="flex flex-wrap items-center gap-2 text-xs"
      >
        <M.Status tone="good">Pushable</M.Status>
        <span className="text-quiet">
          {gitCheck?.summary || "Read and write access verified on upstream remote."}
        </span>
      </div>
    );
  }

  if (state === "internal_mirror") {
    return (
      <M.Callout tone="needs" data-testid="git-preflight-internal-mirror" className="px-3 py-2.5">
        <div className="flex min-w-0 flex-col gap-1.5 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <strong className="font-semibold text-needs">
              Read-only upstream → Auto Internal Mirror
            </strong>
            <span className="text-soft">Launch without forking</span>
          </div>
          <p className="text-soft">
            Upstream repository is readable without push access. Control mirrors commits internally;
            clone with a <span className="font-mono">runs:read</span> token or push to your fork
            later (or enable{" "}
            <span className="font-semibold text-foreground">Require remote push</span> in Advanced).
          </p>
          <div className="flex flex-wrap items-center gap-1.5">
            <code className="break-all rounded-sm border border-border bg-background px-2 py-1 font-mono text-[11px] text-foreground">
              {cloneCmd}
            </code>
            <P.Button
              type="button"
              size="xs"
              variant="outline"
              data-testid="btn-copy-mirror-clone"
              onClick={() => {
                void M.copyText(cloneCmd).then((ok) => {
                  if (ok) setCopiedClone(true);
                });
              }}
              className="h-6 gap-1 px-2 text-xs"
            >
              {copiedClone ? (
                <>
                  <CheckIcon className="size-3 text-good" aria-hidden="true" />
                  Copied
                </>
              ) : (
                <>
                  <CopyIcon className="size-3" aria-hidden="true" />
                  Copy clone cmd
                </>
              )}
            </P.Button>
          </div>
        </div>
      </M.Callout>
    );
  }

  if (state === "error" && gitCheck && !gitCheck.ok) {
    return (
      <M.Callout
        tone="wrong"
        data-testid="git-preflight-error"
        className="px-3 py-2.5"
        action={
          onUseInternalRepo ? (
            <M.Act
              type="button"
              data-testid="btn-use-internal-repo"
              onClick={onUseInternalRepo}
              className="h-7 shrink-0 px-2.5 text-xs"
            >
              Use internal repo
            </M.Act>
          ) : undefined
        }
      >
        <div className="flex flex-col gap-0.5 text-xs">
          <span className="font-semibold text-wrong">Remote preflight failed</span>
          <span className="text-soft">{gitCheck.summary}</span>
        </div>
      </M.Callout>
    );
  }

  return null;
}

const DURATION_UNIT_MS = {
  minutes: 60_000,
  hours: 3_600_000,
  days: 86_400_000,
} as const;
type DurationUnit = keyof typeof DURATION_UNIT_MS;

function splitDurationMs(ms?: number): { val: string; unit: DurationUnit } {
  if (!ms || ms <= 0) return { val: "", unit: "hours" };
  if (ms % DURATION_UNIT_MS.days === 0)
    return { val: String(ms / DURATION_UNIT_MS.days), unit: "days" };
  if (ms % DURATION_UNIT_MS.hours === 0) {
    return { val: String(ms / DURATION_UNIT_MS.hours), unit: "hours" };
  }
  return { val: String(Math.round((ms / DURATION_UNIT_MS.minutes) * 100) / 100), unit: "minutes" };
}

export function ResearchQuestionsEditor({
  items,
  onChange,
  disabled = false,
  idPrefix = "rq",
}: {
  items: readonly ResearchQuestionDraft[];
  onChange: (next: ResearchQuestionDraft[]) => void;
  disabled?: boolean;
  idPrefix?: string;
}) {
  const [newText, setNewText] = useState("");
  const update = (idx: number, patch: Partial<ResearchQuestionDraft>) =>
    onChange(items.map((item, i) => (i === idx ? { ...item, ...patch } : item)));
  const remove = (idx: number) => onChange(items.filter((_, i) => i !== idx));
  const add = () => {
    const trimmed = newText.trim();
    onChange([
      ...items,
      {
        key: nextRowKey("rq"),
        id: `q${items.length + 1}`,
        text: trimmed,
        kind: "question",
        targetGrade: "thorough",
      },
    ]);
    setNewText("");
  };

  return (
    <div data-testid={`${idPrefix}-editor`} className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <span className="text-xs font-semibold text-foreground">
            Research questions ({items.length})
          </span>
          <span className="ml-2 text-[11px] text-quiet">
            Graded by Reviewer: Unanswered → Verified
          </span>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <M.TextInput
          id={`${idPrefix}-new`}
          aria-label="New research question"
          placeholder="Add a research question or hypothesis..."
          value={newText}
          disabled={disabled}
          onChange={(e) => setNewText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && newText.trim()) {
              e.preventDefault();
              add();
            }
          }}
          className="h-8 min-w-[200px] max-w-none flex-1 text-base sm:text-xs"
        />
        <P.Button
          type="button"
          size="xs"
          variant="outline"
          disabled={disabled}
          data-testid={`${idPrefix}-add-btn`}
          onClick={add}
          className="h-8 gap-1 px-2.5 text-xs"
        >
          <PlusIcon className="size-3" aria-hidden="true" />
          Add question
        </P.Button>
      </div>
      {items.length > 0 && (
        <div className="@container flex flex-col gap-2">
          {items.map((q, idx) => (
            <div
              key={q.key}
              data-testid={`${idPrefix}-row-${idx}`}
              className="grid grid-cols-1 items-center gap-2 rounded-md border border-border bg-background p-2 @[540px]:grid-cols-[84px_minmax(0,1fr)_116px_124px_28px]"
            >
              <M.TextInput
                aria-label={`Question id ${idx + 1}`}
                placeholder={`q${idx + 1}`}
                value={q.id}
                disabled={disabled}
                onChange={(e) => update(idx, { id: e.target.value })}
                className="h-8 max-w-none font-mono text-base sm:text-xs"
              />
              <M.TextInput
                aria-label={`Question text ${idx + 1}`}
                placeholder="What evidence resolves this question?"
                value={q.text}
                disabled={disabled}
                onChange={(e) => update(idx, { text: e.target.value })}
                className="h-8 max-w-none text-base sm:text-xs"
              />
              <M.Select
                aria-label={`Question kind ${idx + 1}`}
                value={q.kind ?? "question"}
                disabled={disabled}
                onChange={(e) => update(idx, { kind: e.target.value as Api.ResearchQuestionKind })}
                className="max-w-none [&_select]:h-8 [&_select]:text-base sm:[&_select]:text-xs"
              >
                {RESEARCH_QUESTION_KINDS.map((k) => (
                  <P.NativeSelectOption key={k.value} value={k.value}>
                    {k.label}
                  </P.NativeSelectOption>
                ))}
              </M.Select>
              <M.Select
                aria-label={`Target grade ${idx + 1}`}
                value={q.targetGrade ?? ""}
                disabled={disabled}
                onChange={(e) =>
                  update(idx, {
                    targetGrade: (e.target.value || undefined) as Api.AnswerGrade | undefined,
                  })
                }
                className="max-w-none [&_select]:h-8 [&_select]:text-base sm:[&_select]:text-xs"
              >
                <P.NativeSelectOption value="">Default grade</P.NativeSelectOption>
                {ANSWER_GRADE_OPTIONS.filter((o) => o.value !== "unanswered").map((o) => (
                  <P.NativeSelectOption key={o.value} value={o.value}>
                    {o.label}
                  </P.NativeSelectOption>
                ))}
              </M.Select>
              <button
                type="button"
                disabled={disabled}
                onClick={() => remove(idx)}
                aria-label={`Remove question ${idx + 1}`}
                className="inline-flex size-7 cursor-pointer items-center justify-center rounded-sm text-quiet hover:bg-muted hover:text-wrong disabled:opacity-50"
              >
                <XIcon className="size-3.5" aria-hidden="true" />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function ResearchPacingEditor({
  value,
  onChange,
  disabled = false,
  idPrefix = "res-pacing",
}: {
  value: ResearchPacingDraft;
  onChange: (next: ResearchPacingDraft) => void;
  disabled?: boolean;
  idPrefix?: string;
}) {
  const minSplit = splitDurationMs(value.minDurationMs);
  const coolSplit = splitDurationMs(value.noProgressCooldownMs);
  const [minUnit, setMinUnit] = useState<DurationUnit>(minSplit.unit);
  const [coolUnit, setCoolUnit] = useState<DurationUnit>(coolSplit.unit);

  const setDuration = (
    field: "minDurationMs" | "noProgressCooldownMs",
    rawVal: string,
    unit: DurationUnit,
  ) => {
    const trimmed = rawVal.trim();
    if (!trimmed) {
      onChange({ ...value, [field]: undefined });
      return;
    }
    const num = Number(trimmed);
    if (!Number.isFinite(num) || num <= 0) {
      onChange({ ...value, [field]: undefined });
      return;
    }
    onChange({ ...value, [field]: Math.round(num * DURATION_UNIT_MS[unit]) });
  };

  return (
    <div data-testid={`${idPrefix}-panel`} className="@container flex flex-col gap-3">
      <div className="grid grid-cols-1 gap-3 @[540px]:grid-cols-2">
        <div className="flex flex-col gap-1.5">
          <label htmlFor={`${idPrefix}-min`} className="text-xs font-semibold text-foreground">
            Minimum runtime{" "}
            <span className="font-mono text-[11px] font-normal text-quiet">(minDurationMs)</span>
          </label>
          <div className="flex items-center gap-2">
            <M.TextInput
              id={`${idPrefix}-min`}
              type="number"
              min="0"
              step="any"
              placeholder="0 (no floor)"
              value={minSplit.val}
              disabled={disabled}
              onChange={(e) => setDuration("minDurationMs", e.target.value, minUnit)}
              className="h-8 max-w-none flex-1 font-mono text-base sm:text-xs"
            />
            <M.Select
              aria-label="Minimum runtime unit"
              value={minUnit}
              disabled={disabled}
              onChange={(e) => {
                const nextUnit = e.target.value as DurationUnit;
                setMinUnit(nextUnit);
                if (minSplit.val) setDuration("minDurationMs", minSplit.val, nextUnit);
              }}
              className="w-28 max-w-none shrink-0 [&_select]:h-8 [&_select]:text-base sm:[&_select]:text-xs"
            >
              <P.NativeSelectOption value="minutes">minutes</P.NativeSelectOption>
              <P.NativeSelectOption value="hours">hours</P.NativeSelectOption>
              <P.NativeSelectOption value="days">days</P.NativeSelectOption>
            </M.Select>
          </div>
          <span className="text-[11px] text-quiet">
            No maximum cap — pause-safe active runtime floor before wrap-up.
          </span>
        </div>
        <div className="flex flex-col gap-1.5">
          <label htmlFor={`${idPrefix}-cool`} className="text-xs font-semibold text-foreground">
            No-progress cooldown{" "}
            <span className="font-mono text-[11px] font-normal text-quiet">
              (noProgressCooldownMs)
            </span>
          </label>
          <div className="flex items-center gap-2">
            <M.TextInput
              id={`${idPrefix}-cool`}
              type="number"
              min="0"
              step="any"
              placeholder="0 (off)"
              value={coolSplit.val}
              disabled={disabled}
              onChange={(e) => setDuration("noProgressCooldownMs", e.target.value, coolUnit)}
              className="h-8 max-w-none flex-1 font-mono text-base sm:text-xs"
            />
            <M.Select
              aria-label="Cooldown unit"
              value={coolUnit}
              disabled={disabled}
              onChange={(e) => {
                const nextUnit = e.target.value as DurationUnit;
                setCoolUnit(nextUnit);
                if (coolSplit.val) setDuration("noProgressCooldownMs", coolSplit.val, nextUnit);
              }}
              className="w-28 max-w-none shrink-0 [&_select]:h-8 [&_select]:text-base sm:[&_select]:text-xs"
            >
              <P.NativeSelectOption value="minutes">minutes</P.NativeSelectOption>
              <P.NativeSelectOption value="hours">hours</P.NativeSelectOption>
              <P.NativeSelectOption value="days">days</P.NativeSelectOption>
            </M.Select>
          </div>
          <span className="text-[11px] text-quiet">
            Active idle window without grade/question progress before wrap-up.
          </span>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-3 @[540px]:grid-cols-2 @[540px]:items-end">
        <div className="flex flex-col gap-1.5">
          <label htmlFor={`${idPrefix}-grade`} className="text-xs font-semibold text-foreground">
            Default target grade{" "}
            <span className="font-mono text-[11px] font-normal text-quiet">(targetGrade)</span>
          </label>
          <M.Select
            id={`${idPrefix}-grade`}
            value={value.targetGrade ?? ""}
            disabled={disabled}
            onChange={(e) =>
              onChange({
                ...value,
                targetGrade: (e.target.value || undefined) as Api.AnswerGrade | undefined,
              })
            }
            className="max-w-none [&_select]:h-8 [&_select]:text-base sm:[&_select]:text-xs"
          >
            <P.NativeSelectOption value="">Thorough (default)</P.NativeSelectOption>
            {ANSWER_GRADE_OPTIONS.filter((o) => o.value !== "unanswered").map((o) => (
              <P.NativeSelectOption key={o.value} value={o.value}>
                {o.label}
              </P.NativeSelectOption>
            ))}
          </M.Select>
        </div>

        <div className="flex items-start gap-2 rounded-md border border-border bg-background px-3 py-2">
          <P.Checkbox
            id={`${idPrefix}-propose`}
            data-testid="checkbox-allow-agent-questions"
            checked={value.allowAgentProposedQuestions !== false}
            disabled={disabled}
            onCheckedChange={(checked) =>
              onChange({ ...value, allowAgentProposedQuestions: Boolean(checked) })
            }
            className="mt-0.5"
          />
          <label htmlFor={`${idPrefix}-propose`} className="cursor-pointer text-xs select-none">
            <span className="block font-medium text-foreground">
              Allow agent-proposed questions
            </span>
            <span className="block text-[11px] text-quiet">
              Agents can propose follow-up questions for non-blocking owner approval.
            </span>
          </label>
        </div>
      </div>
    </div>
  );
}

const SYSTEM1_MODE_OPTIONS: readonly { value: System1ModeDraft; label: string }[] = [
  { value: "off", label: "Off" },
  { value: "prejudge", label: "Prejudge" },
  { value: "replace", label: "Replace" },
];

const SYSTEM1_TARGET_OPTIONS: readonly { value: System1TargetDraft; label: string }[] = [
  { value: "reviewer", label: "Reviewer" },
  { value: "auditor", label: "Auditor" },
  { value: "both", label: "Both" },
];

export function System1JudgeEditor({
  value,
  onChange,
  disabled = false,
  idPrefix = "sys1",
}: {
  value: System1JudgeDraft;
  onChange: (next: System1JudgeDraft) => void;
  disabled?: boolean;
  idPrefix?: string;
}) {
  const err = validateSystem1Draft(value);
  return (
    <div data-testid="system1-judge-editor" className="flex flex-col gap-3">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <span className="block text-xs font-semibold text-foreground">
            System-1 Decision Judge{" "}
            <span className="font-mono text-[11px] font-normal text-quiet">(judge.system1)</span>
          </span>
          <p className="text-xs text-quiet">
            Calibrated non-text classifier: fast Prejudge cascade (&lt;500ms) or fail-closed direct
            Replace of Reviewer / Auditor / Both.
          </p>
        </div>
        <M.Segmented
          small
          label="System-1 Decision Judge mode"
          options={SYSTEM1_MODE_OPTIONS}
          chosen={value.mode}
          onChoose={(mode) => {
            if (disabled) return;
            onChange({ ...value, mode });
          }}
        />
      </div>

      {value.mode !== "off" && (
        <div
          data-testid="system1-judge-config"
          className="flex flex-col gap-3 rounded-md border border-border bg-sidebar/50 p-3"
        >
          <div className="flex flex-wrap items-end gap-3">
            <div className="flex flex-col gap-1.5">
              <span className="text-xs font-semibold text-foreground">Target role</span>
              <M.Segmented
                small
                label="System-1 target role"
                options={SYSTEM1_TARGET_OPTIONS}
                chosen={value.target}
                onChoose={(target) => {
                  if (disabled) return;
                  onChange({ ...value, target });
                }}
              />
            </div>

            <div className="flex min-w-[140px] flex-1 flex-col gap-1.5">
              <label
                htmlFor={`${idPrefix}-judge-id`}
                className="text-xs font-semibold text-foreground"
              >
                Judge plugin ID (optional)
              </label>
              <M.TextInput
                id={`${idPrefix}-judge-id`}
                data-testid="input-system1-judge-id"
                placeholder="decision-s1"
                value={value.judgeId}
                disabled={disabled}
                onChange={(e) => onChange({ ...value, judgeId: e.target.value })}
                className="h-8 max-w-none bg-background font-mono text-base sm:text-xs"
              />
            </div>

            <div className="flex w-28 flex-col gap-1.5">
              <label htmlFor={`${idPrefix}-pass`} className="text-xs font-semibold text-foreground">
                passThreshold
              </label>
              <M.TextInput
                id={`${idPrefix}-pass`}
                data-testid="input-system1-pass-threshold"
                inputMode="decimal"
                placeholder="0.9"
                value={value.passThreshold}
                disabled={disabled}
                onChange={(e) => onChange({ ...value, passThreshold: e.target.value })}
                className="h-8 max-w-none bg-background font-mono text-base sm:text-xs"
              />
            </div>

            <div className="flex w-28 flex-col gap-1.5">
              <label htmlFor={`${idPrefix}-fail`} className="text-xs font-semibold text-foreground">
                failThreshold
              </label>
              <M.TextInput
                id={`${idPrefix}-fail`}
                data-testid="input-system1-fail-threshold"
                inputMode="decimal"
                placeholder="0.1"
                value={value.failThreshold}
                disabled={disabled}
                onChange={(e) => onChange({ ...value, failThreshold: e.target.value })}
                className="h-8 max-w-none bg-background font-mono text-base sm:text-xs"
              />
            </div>
          </div>

          {err && <M.FormError>{err}</M.FormError>}

          <p className="text-[11px] text-quiet">
            {value.mode === "prejudge"
              ? "Prejudge cascade: scores >= passThreshold pass immediately, <= failThreshold fail immediately, and uncertain middle band escalates to System-2."
              : "Direct Replace: fail-closed on uncertainty or error (audit_hold on Auditor targets). Deterministic hidden checks always run first and require calibrateAA()."}
          </p>
        </div>
      )}
    </div>
  );
}

function buildDevicePoolOptions(
  machines: readonly Api.MachineSummary[],
  fallbackDevices?: readonly Api.DeviceInfo[],
) {
  const online = machines.filter((m) => m.status === "online");
  const kinds = new Map<string, string>(STANDARD_DEVICE_POOLS.map((p) => [p.id, p.label]));
  const addDeviceKind = (d: Api.DeviceInfo) => {
    const k = d.kind === "mlx" ? "metal" : d.kind;
    if (!kinds.has(k)) kinds.set(k, k);
  };
  for (const m of machines) for (const d of m.devices) addDeviceKind(d);
  for (const d of fallbackDevices ?? []) addDeviceKind(d);

  return [...kinds.entries()].map(([id, baseLabel]) => {
    const matches = online.flatMap((m) =>
      m.devices.filter((d) => Api.deviceMatchesPool(d, id)).map((d) => `${m.name} > ${d.name}`),
    );
    const label =
      matches.length > 0
        ? `${id} — ${matches.slice(0, 2).join(", ")}${matches.length > 2 ? ` +${matches.length - 2}` : ""}`
        : `${id} — ${baseLabel}`;
    return { value: id, label };
  });
}

const CAMPAIGN_INDEX_MODES = [
  { value: "all", label: "All" },
  { value: "hill_climb", label: "Hill-Climb" },
  { value: "goal", label: "Goal" },
  { value: "research", label: "Research" },
] as const;

type CampaignIndexModeFilter = (typeof CAMPAIGN_INDEX_MODES)[number]["value"];

export function filterCampaignIndexRuns(
  runs: readonly Api.RunSummary[],
  opts: Readonly<{ mode: CampaignIndexModeFilter; query: string }>,
): Api.RunSummary[] {
  const q = opts.query.trim().toLowerCase();
  return sortRunsActiveFirst(runs).filter((r) => {
    if (opts.mode !== "all" && r.mode !== opts.mode) return false;
    if (!q) return true;
    const hay = [r.campaignName ?? "", r.runId, r.mode, r.assignedMachineName ?? "", r.status]
      .join(" ")
      .toLowerCase();
    return hay.includes(q);
  });
}

function CampaignsIndexView({
  client,
  grant,
}: {
  client: ThermiteClient;
  grant?: Api.CorePolicyGrant | null;
}) {
  const [modeFilter, setModeFilter] = useState<CampaignIndexModeFilter>("all");
  const [query, setQuery] = useState("");
  const [archivingRunId, setArchivingRunId] = useState("");
  const [archiveErr, setArchiveErr] = useState("");
  const runs = useAsync(async (signal) => {
    const [runsRes, needsRes] = await Promise.all([
      Api.listRuns(client, { includeCost: false }, { signal }),
      Api.listNeeds(client, { status: "open" }, { signal }).catch(() => ({
        needs: [] as Api.NeedSummary[],
      })),
    ]);
    return { runs: runsRes.runs, needs: needsRes.needs };
  });

  useEffect(() => {
    const onChanged = () => void runs.refresh();
    window.addEventListener("thermite:runs-changed", onChanged);
    return () => window.removeEventListener("thermite:runs-changed", onChanged);
  }, [runs.refresh]);

  const handleToggleArchive = (run: Api.RunSummary) => {
    setArchivingRunId(run.runId);
    setArchiveErr("");
    void Api.setRunArchived(client, run.runId, !run.archivedAt)
      .then(() => {
        notifyRunsChanged();
      })
      .catch((err) => setArchiveErr(Api.errMsg(err)))
      .finally(() => setArchivingRunId(""));
  };

  const canArchiveRun = (run: Api.RunSummary) =>
    !grant || canGrantEditRun(grant, run.runId, run.campaignId);

  const allRuns = runs.data?.runs ?? [];
  const blockedRunIds = useMemo(
    () => computeBlockedRunIds(runs.data?.needs ?? [], allRuns),
    [runs.data?.needs, allRuns],
  );
  const filteredRuns = useMemo(
    () => filterCampaignIndexRuns(allRuns, { mode: modeFilter, query }),
    [allRuns, modeFilter, query],
  );
  const activeRuns = useMemo(
    () => filteredRuns.filter((r) => !r.archivedAt && Api.isOpenRun(r)),
    [filteredRuns],
  );
  const pastRuns = useMemo(
    () => filteredRuns.filter((r) => !r.archivedAt && !Api.isOpenRun(r)),
    [filteredRuns],
  );
  const archivedRuns = useMemo(
    () => filteredRuns.filter((r) => Boolean(r.archivedAt)),
    [filteredRuns],
  );
  const totalActiveCount = useMemo(
    () => allRuns.filter((r) => !r.archivedAt && Api.isOpenRun(r)).length,
    [allRuns],
  );
  const totalArchivedCount = useMemo(
    () => allRuns.filter((r) => Boolean(r.archivedAt)).length,
    [allRuns],
  );
  const isFiltered = modeFilter !== "all" || query.trim().length > 0;

  const barMeta = runs.data ? (
    <span className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
      <span className="whitespace-nowrap">{totalActiveCount} active</span>
      <span aria-hidden="true">·</span>
      <span className="whitespace-nowrap">
        {allRuns.length} {allRuns.length === 1 ? "run" : "runs"}
      </span>
      {totalArchivedCount > 0 && (
        <>
          <span aria-hidden="true">·</span>
          <span className="whitespace-nowrap">{totalArchivedCount} archived</span>
        </>
      )}
    </span>
  ) : (
    "Loading campaigns"
  );

  return (
    <M.Workbench>
      <M.WorkbenchBar
        title="Campaigns"
        meta={barMeta}
        actions={
          <M.Act look="main" icon={PlusIcon} href="#/campaigns/new" className="h-8 px-3 text-xs">
            New campaign
          </M.Act>
        }
      />

      <main data-testid="campaigns-index-view" className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex max-w-[1040px] flex-col gap-5 px-4 py-6 sm:px-5">
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <div className="relative min-w-[200px] flex-1">
              <SearchIcon
                className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-quiet"
                aria-hidden="true"
              />
              <M.TextInput
                aria-label="Filter campaigns"
                placeholder="Filter by campaign name, run ID, or machine..."
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                className="h-8 max-w-none pl-8 text-base sm:text-xs"
              />
            </div>
            <M.Segmented
              small
              label="Filter campaigns by mode"
              options={CAMPAIGN_INDEX_MODES}
              chosen={modeFilter}
              onChoose={setModeFilter}
            />
          </div>

          {runs.loading && <M.Loading what="Loading campaigns" />}
          {runs.error && <M.Failure said={runs.error} again={() => void runs.reload()} />}
          {archiveErr && <M.Wrong said={archiveErr} />}

          {!runs.loading &&
            !runs.error &&
            (allRuns.length === 0 ? (
              <RunList
                runs={[]}
                emptyText="No campaigns yet. Pick a starter template or start blank to launch your first run."
                emptyAction={<M.Act href="#/campaigns/new">New campaign</M.Act>}
              />
            ) : filteredRuns.length === 0 ? (
              <M.Callout
                tone="neutral"
                action={
                  <P.Button
                    type="button"
                    size="xs"
                    variant="outline"
                    onClick={() => {
                      setModeFilter("all");
                      setQuery("");
                    }}
                  >
                    Reset filters
                  </P.Button>
                }
              >
                <span className="text-xs text-soft">
                  No runs match the current filter. Clear search or switch mode to view all{" "}
                  {allRuns.length} runs.
                </span>
              </M.Callout>
            ) : isFiltered ? (
              <M.Section title="Matching runs" count={filteredRuns.length}>
                <RunList
                  runs={filteredRuns}
                  blockedRunIds={blockedRunIds}
                  emptyText="No matching runs."
                  onToggleArchive={handleToggleArchive}
                  canToggleArchive={canArchiveRun}
                  archivingRunId={archivingRunId}
                />
              </M.Section>
            ) : (
              <>
                {activeRuns.length > 0 && (
                  <M.Section title="Active runs" count={activeRuns.length}>
                    <RunList
                      runs={activeRuns}
                      blockedRunIds={blockedRunIds}
                      emptyText="No active runs."
                      onToggleArchive={handleToggleArchive}
                      canToggleArchive={canArchiveRun}
                      archivingRunId={archivingRunId}
                    />
                  </M.Section>
                )}
                {pastRuns.length > 0 && (
                  <M.Section
                    title={activeRuns.length > 0 ? "Completed & closed" : "Recent runs"}
                    count={pastRuns.length}
                  >
                    <RunList
                      runs={pastRuns}
                      blockedRunIds={blockedRunIds}
                      emptyText="No completed runs."
                      onToggleArchive={handleToggleArchive}
                      canToggleArchive={canArchiveRun}
                      archivingRunId={archivingRunId}
                    />
                  </M.Section>
                )}
                {archivedRuns.length > 0 && (
                  <M.Section title="Archived" count={archivedRuns.length}>
                    <RunList
                      runs={archivedRuns}
                      blockedRunIds={blockedRunIds}
                      emptyText="No archived runs."
                      onToggleArchive={handleToggleArchive}
                      canToggleArchive={canArchiveRun}
                      archivingRunId={archivingRunId}
                    />
                  </M.Section>
                )}
              </>
            ))}
        </div>
      </main>
    </M.Workbench>
  );
}

export function CampaignsView({
  client,
  grant,
  onNavigate,
  isNew,
  routeQuery,
  onOpenCorner,
}: {
  client: ThermiteClient;
  grant?: Api.CorePolicyGrant | null;
  onNavigate: (hash: string) => void;
  isNew?: boolean;
  routeQuery?: string;
  onOpenCorner?: () => void;
}) {
  if (!isNew) {
    return <CampaignsIndexView client={client} grant={grant} />;
  }
  return (
    <NewCampaignWorkbench
      client={client}
      onNavigate={onNavigate}
      isNew={isNew}
      routeQuery={routeQuery}
      onOpenCorner={onOpenCorner}
    />
  );
}

export function isAdvancedCampaignDeepLink(hash: string): boolean {
  const hashQuery = hash.split("?")[1] ?? "";
  return new URLSearchParams(hashQuery).get("advanced") === "1";
}

export type NewCampaignPathId = "guided" | "template-guided" | "manual";
export type NewCampaignStep = "pick" | "guided" | "manual";

export function buildTemplateLoadKey(
  path: NewCampaignPathId | null | undefined,
  templateId: string,
  repoUrl = "",
): string {
  return `${path ?? ""}:${templateId}:${repoUrl}`;
}

export interface LaunchedDraftBannerInfo {
  readonly draftId: string;
  readonly name: string;
  readonly launchedRunId: string | null;
}

export function LaunchedDraftBanner({
  info,
  onNavigate,
  onStartNew,
}: {
  info: LaunchedDraftBannerInfo;
  onNavigate: (hash: string) => void;
  onStartNew: () => void;
}) {
  const runHref = info.launchedRunId ? `#/runs/${encodeURIComponent(info.launchedRunId)}` : null;
  return (
    <M.Callout
      tone="good"
      eyebrow="Draft already launched"
      data-testid="launched-draft-banner"
      action={
        <div className="flex flex-wrap items-center gap-1.5">
          {runHref && (
            <M.Act
              look="main"
              href={runHref}
              data-testid="launched-draft-open-run-btn"
              onClick={(e: MouseEvent) => {
                e.preventDefault();
                onNavigate(runHref);
              }}
              className="h-7 px-2.5 text-xs"
            >
              Open run
            </M.Act>
          )}
          <M.Act
            type="button"
            look="plain"
            data-testid="launched-draft-new-btn"
            onClick={onStartNew}
            className="h-7 px-2.5 text-xs"
          >
            Start new campaign
          </M.Act>
        </div>
      }
    >
      <p className="text-xs leading-relaxed text-foreground">
        {info.launchedRunId ? (
          <>
            This draft was launched as Run{" "}
            <strong className="font-mono">{info.launchedRunId}</strong>
            {info.name ? ` (${info.name})` : ""}.
          </>
        ) : (
          <>This draft{info.name ? ` (${info.name})` : ""} was already launched and is read-only.</>
        )}
      </p>
    </M.Callout>
  );
}

export function parseNewCampaignQuery(query?: string): {
  path: NewCampaignPathId | null;
  modal: "template-guided" | "manual" | null;
  templateId: string;
  draftId: string;
  prompt: string;
  repoUrl: string;
  parentRunId: string;
  parentHandoffRef: string;
  focus: string;
  raw: boolean;
  advanced: boolean;
} {
  const sp = new URLSearchParams(query ?? "");
  const rawPath = sp.get("path")?.trim();
  const path: NewCampaignPathId | null =
    rawPath === "guided" || rawPath === "template-guided" || rawPath === "manual" ? rawPath : null;
  const rawModal = (sp.get("modal") ?? sp.get("select"))?.trim();
  const modal: "template-guided" | "manual" | null =
    rawModal === "template-guided" || rawModal === "manual" ? rawModal : null;
  return {
    path,
    modal,
    templateId: sp.get("template")?.trim() ?? "",
    draftId: sp.get("draft")?.trim() ?? "",
    prompt: sp.get("prompt")?.trim() ?? "",
    repoUrl: (sp.get("repo") ?? sp.get("repoUrl"))?.trim() ?? "",
    parentRunId: sp.get("parentRunId")?.trim() ?? "",
    parentHandoffRef: sp.get("parentHandoffRef")?.trim() ?? "",
    focus: sp.get("focus")?.trim() ?? "",
    raw: sp.get("raw") === "1",
    advanced: sp.get("advanced") === "1",
  };
}

export interface PersistDraftOverrides {
  readonly yaml?: string;
  readonly name?: string;
  readonly mode?: "hill_climb" | "goal" | "research";
  readonly device?: string;
  readonly repoUrl?: string;
  readonly rawYamlMode?: boolean;
  readonly allocation?: Api.ResourceAllocation;
  readonly parallelism?: Api.RunParallelismConfig;
  readonly extensions?: CampaignExtensions;
  readonly gitAuthChoice?: GitAuthChoice;
  readonly guidedSessionId?: string;
  readonly guidedScopeId?: string;
  readonly summaryNote?: string;
  readonly dryRun?: Api.DryRunOut | null;
}

export interface GuidedDraftPatchNextState {
  readonly draft: StructuredDraft;
  readonly allocation: Api.ResourceAllocation;
  readonly parallelism?: Api.RunParallelismConfig;
  readonly parallelismUpdated: boolean;
  readonly extensions?: CampaignExtensions;
  readonly rawYamlMode: boolean;
  readonly gitAuthChoice: GitAuthChoice;
  readonly gitAuthChoiceUpdated: boolean;
  readonly yaml: string;
  readonly summaryNote: string;
  readonly hasExplicitPools: boolean;
}

export function computeGuidedDraftPatchState(
  current: Readonly<{
    draft: StructuredDraft;
    allocation: Api.ResourceAllocation;
    parallelism?: Api.RunParallelismConfig;
    modelConfig: Api.RunModelConfig;
    providers: readonly Api.ProviderRecord[];
    catalog?: readonly Api.ProviderCatalogItem[];
    knowledge: KnowledgeDraft;
    gitAuthChoice: GitAuthChoice;
    machines?: readonly Api.MachineSummary[];
    runs?: readonly Api.RunSummary[];
  }>,
  patch: GuidedCampaignDraftPatch,
): GuidedDraftPatchNextState {
  const applied = applyGuidedDraftPatch(current.draft, patch);
  const parsed = applied.draft;
  const baseAlloc =
    parsed.mode === "research"
      ? {}
      : current.machines
        ? defaultMultiMachineAllocation(current.machines, parsed.device, current.runs ?? [])
        : current.allocation;
  const nextAlloc: Api.ResourceAllocation =
    parsed.mode === "research"
      ? {}
      : applied.pools
        ? { ...baseAlloc, pools: applied.pools }
        : baseAlloc;
  const nextParallelism =
    applied.parallelism !== undefined ? applied.parallelism : current.parallelism;
  const nextExtensions = extractCampaignExtensionsFromYaml(patch.yaml);
  const nextCredChoice: GitAuthChoice =
    patch.gitCredentialId !== undefined ? patch.gitCredentialId || "auto" : current.gitAuthChoice;
  const summaryNote = patch.summary?.trim() || "Draft updated";
  const yaml = applied.useRawYaml
    ? patch.yaml
    : applyExtensionsToCampaignYaml(
        buildStructuredYaml(
          parsed.repoUrl.trim() ? parsed : { ...parsed, gitMode: "none" },
          nextAlloc,
          current.modelConfig,
          current.providers,
          current.catalog,
          current.knowledge,
          nextParallelism,
        ),
        nextExtensions,
      );
  return {
    draft: parsed,
    allocation: nextAlloc,
    parallelism: nextParallelism,
    parallelismUpdated: applied.parallelism !== undefined,
    extensions: nextExtensions,
    rawYamlMode: applied.useRawYaml,
    gitAuthChoice: nextCredChoice,
    gitAuthChoiceUpdated: patch.gitCredentialId !== undefined,
    yaml,
    summaryNote,
    hasExplicitPools: Boolean(applied.pools),
  };
}

export function buildCampaignDraftSaveInput(
  state: Readonly<{
    prevDraftId?: string;
    draft: Pick<StructuredDraft, "name" | "mode" | "device">;
    effectiveRepoUrl: string;
    activeYaml: string;
    rawYamlMode: boolean;
    allocation: Api.ResourceAllocation;
    parallelism?: Api.RunParallelismConfig;
    modelConfig: Api.RunModelConfig;
    extensions?: CampaignExtensions;
    gitAuthChoice: GitAuthChoice;
    step: NewCampaignStep;
    guidedEntry: "guided" | "template_guided";
    templateId?: string | null;
    blankMode?: "hill_climb" | "goal" | "research" | null;
    guidedSessionId: string;
    guidedScopeId: string;
    parentRunId?: string;
    parentHandoffRef?: string;
    dryRun: Api.DryRunOut | null;
    lastPatchSummary: string;
  }>,
  overrides?: PersistDraftOverrides,
): Api.CampaignDraftSaveInput {
  const currentStep: "guided" | "manual" = state.step === "manual" ? "manual" : "guided";
  const effectiveMode = overrides?.mode ?? state.draft.mode;
  const effectiveDevice = overrides?.device !== undefined ? overrides.device : state.draft.device;
  const effectiveRawYamlMode =
    overrides?.rawYamlMode !== undefined ? overrides.rawYamlMode : state.rawYamlMode;
  const effectiveAllocation =
    overrides?.allocation !== undefined ? overrides.allocation : state.allocation;
  const effectiveParallelism =
    overrides && "parallelism" in overrides ? overrides.parallelism : state.parallelism;
  const effectiveExtensions =
    overrides && "extensions" in overrides ? overrides.extensions : state.extensions;
  const effectiveGitAuthChoice =
    overrides?.gitAuthChoice !== undefined ? overrides.gitAuthChoice : state.gitAuthChoice;
  const candidateRepo = (
    overrides?.repoUrl !== undefined ? overrides.repoUrl : state.effectiveRepoUrl
  ).trim();
  const safeRepoUrl =
    candidateRepo && Api.validateSafeRepoUrl(candidateRepo).ok ? candidateRepo : null;
  const effectiveDry = overrides?.dryRun !== undefined ? overrides.dryRun : state.dryRun;

  return {
    ...(state.prevDraftId ? { draftId: state.prevDraftId } : {}),
    name: (overrides?.name ?? state.draft.name).trim() || "Untitled draft",
    mode: effectiveMode,
    entry: currentStep === "manual" ? "manual" : state.guidedEntry,
    templateId: state.templateId ?? null,
    blankMode: state.blankMode ?? null,
    repoUrl: safeRepoUrl,
    device: effectiveDevice || null,
    gitCredentialId: resolvePinnedGitCredentialId(effectiveGitAuthChoice) ?? null,
    yaml: overrides?.yaml ?? state.activeYaml,
    structuredState: {
      rawYamlMode: effectiveRawYamlMode,
      device: effectiveDevice,
      allocation: effectiveAllocation,
      ...(effectiveParallelism ? { parallelism: effectiveParallelism } : {}),
      ...(hasAnyModelConfig(state.modelConfig) ? { modelConfig: state.modelConfig } : {}),
      ...(effectiveExtensions ? { extensions: effectiveExtensions } : {}),
      gitAuthChoice: effectiveGitAuthChoice,
      step: currentStep,
      ...(state.parentRunId?.trim() ? { parentRunId: state.parentRunId.trim() } : {}),
      ...(state.parentHandoffRef?.trim()
        ? { parentHandoffRef: state.parentHandoffRef.trim() }
        : {}),
    },
    guidedSessionId: overrides?.guidedSessionId ?? (state.guidedSessionId || null),
    guidedScopeId: overrides?.guidedScopeId ?? (state.guidedScopeId || null),
    ...(effectiveDry ? { lastDryRun: effectiveDry as unknown as Record<string, unknown> } : {}),
    dryRunValid: effectiveDry ? effectiveDry.valid : null,
    summaryNote: overrides?.summaryNote ?? (state.lastPatchSummary || null),
  };
}

export async function runGuardedDraftSave(opts: {
  saveGen: number;
  getSaveGen: () => number;
  isBlocked: () => boolean;
  save: () => Promise<Api.CampaignDraftDetail | null>;
  onStart: () => void;
  onSaved: (saved: Api.CampaignDraftDetail) => void;
  onFailed: () => void;
}): Promise<boolean> {
  if (opts.saveGen !== opts.getSaveGen() || opts.isBlocked()) return false;
  opts.onStart();
  const saved = await opts.save();
  if (opts.saveGen !== opts.getSaveGen()) return false;
  if (saved) {
    opts.onSaved(saved);
    return true;
  }
  opts.onFailed();
  return false;
}

export function reconcileAllocationOnComputeRefresh(input: {
  prev: Api.ResourceAllocation;
  mode: "hill_climb" | "goal" | "research";
  device: string;
  allocTouched: boolean;
  machines: readonly Api.MachineSummary[];
  fallbackDevices?: readonly Api.DeviceInfo[];
  runs: readonly Api.RunSummary[];
}): Api.ResourceAllocation {
  const { prev, mode, device, allocTouched, machines, fallbackDevices, runs } = input;
  if (mode === "research") return {};
  if (!allocTouched) {
    return defaultMultiMachineAllocation(machines, device, runs);
  }
  const attached = Api.getMachineAllocations(prev);
  const byId = new Map(machines.map((m) => [m.machineId, m]));
  const hasMatching = attached.some((s) => {
    const m = byId.get(s.machineId);
    return Boolean(m && m.status === "online" && Api.machineMatchesDevicePool(m, device));
  });
  if (!hasMatching) {
    const fallbackAlloc = defaultMultiMachineAllocation(machines, device, runs);
    return prev.pools?.length ? { ...fallbackAlloc, pools: prev.pools } : fallbackAlloc;
  }
  return clampResourceAllocation(prev, machines, fallbackDevices, runs, device);
}

export function selectCpuPoolValidationMachines(input: {
  machines: readonly Api.MachineSummary[];
  allocation: Api.ResourceAllocation;
  device: string;
}): readonly Api.MachineSummary[] {
  const { machines, allocation, device } = input;
  const targetIds = new Set<string>();
  for (const slice of Api.getMachineAllocations(allocation)) {
    if (slice.machineId) targetIds.add(slice.machineId);
  }
  for (const pool of allocation.pools ?? []) {
    if (pool.machineId) targetIds.add(pool.machineId);
  }
  if (targetIds.size > 0) {
    return machines.filter((m) => targetIds.has(m.machineId));
  }
  return machines.filter((m) => m.status === "online" && Api.machineMatchesDevicePool(m, device));
}

export function evaluateCampaignLaunchGate(
  input: Readonly<{
    activeYaml: string;
    draft: StructuredDraft;
    guidedAvailable: boolean;
    computeReady: boolean;
    repoAuthInvalid: boolean;
    busy: boolean;
    bootstrapInfo?: ReturnType<typeof explainYamlBootstrap>;
  }>,
) {
  const bootstrapInfo = input.bootstrapInfo ?? explainYamlBootstrap(input.activeYaml, input.draft);
  const legacyTeacherBootstrap = !input.guidedAvailable && bootstrapInfo.willBootstrap;
  const blockedForAssistantSetup = input.guidedAvailable && bootstrapInfo.setupIncomplete;
  const canCreate =
    !input.busy &&
    Boolean(input.draft.name.trim() && input.activeYaml.trim()) &&
    input.computeReady &&
    !input.repoAuthInvalid &&
    !blockedForAssistantSetup;
  return { bootstrapInfo, legacyTeacherBootstrap, blockedForAssistantSetup, canCreate };
}

function hasPendingCloneDraft(): boolean {
  try {
    return Boolean(
      typeof window !== "undefined" && window.sessionStorage.getItem(CLONE_DRAFT_STORAGE_KEY),
    );
  } catch {
    return false;
  }
}

function NewCampaignWorkbench({
  client,
  onNavigate,
  isNew,
  routeQuery,
  onOpenCorner,
}: {
  client: ThermiteClient;
  onNavigate: (hash: string) => void;
  isNew?: boolean;
  routeQuery?: string;
  onOpenCorner?: () => void;
}) {
  const id = useId();
  const artifactSlots = usePluginSlots("runtime.artifacts");
  const guidedSlots = usePluginSlots("campaign.guided");
  const guidedSlot = guidedSlots[0] ?? null;
  const guidedName = guidedSlot?.label?.trim() || "Assistant";
  const guidedAvailable = Boolean(guidedSlot);
  const guidedReady = guidedSlot ? guidedSlot.ready !== false : false;
  const initialQuery = useMemo(() => parseNewCampaignQuery(routeQuery), [routeQuery]);
  const initialClone = useMemo(() => (isNew === false ? null : peekCloneCampaignDraft()), [isNew]);

  const [step, setStep] = useState<NewCampaignStep>(() => {
    if (initialQuery.advanced) return "manual";
    if (initialQuery.path === "manual") return "manual";
    if (initialQuery.draftId) return guidedAvailable ? "guided" : "manual";
    if (initialQuery.path === "guided" || initialQuery.path === "template-guided") {
      return guidedAvailable ? "guided" : "manual";
    }
    if (initialClone) {
      return initialClone.preferredStep === "guided" && guidedAvailable ? "guided" : "manual";
    }
    return guidedAvailable ? "pick" : "manual";
  });
  const [savedDrafts, setSavedDrafts] = useState<readonly CampaignDraftSummary[]>([]);
  const [showAllDrafts, setShowAllDrafts] = useState(false);
  const [activeDraftId, setActiveDraftId] = useState<string>("");
  const activeDraftIdRef = useRef<string>("");
  const saveQueueRef = useRef<Promise<void>>(Promise.resolve());
  const saveGenRef = useRef<number>(0);
  const [draftSaveStatus, setDraftSaveStatus] = useState<"idle" | "saving" | "saved">("idle");
  const [draftUpdatedAt, setDraftUpdatedAt] = useState<string>("");
  const [guidedSessionId, setGuidedSessionId] = useState<string>("");
  const [guidedScopeId, setGuidedScopeId] = useState<string>("");
  const [deletingDraftId, setDeletingDraftId] = useState<string>("");
  const [launchedDraftInfo, setLaunchedDraftInfo] = useState<LaunchedDraftBannerInfo | null>(null);
  const [missingDraftId, setMissingDraftId] = useState<string>("");
  const [hydratedDraftId, setHydratedDraftId] = useState<string>("");
  const hydratedDraftIdRef = useRef<string>("");
  const hydratedDraftEntryRef = useRef<"guided" | "template_guided" | "manual" | "">("");
  const pendingDraftHydration =
    Boolean(initialQuery.draftId) && hydratedDraftId !== initialQuery.draftId;
  const pendingDraftHydrationRef = useRef<boolean>(pendingDraftHydration);
  pendingDraftHydrationRef.current = pendingDraftHydration;
  const launchedDraftInfoRef = useRef<LaunchedDraftBannerInfo | null>(launchedDraftInfo);
  launchedDraftInfoRef.current = launchedDraftInfo;
  const draftDirtyRef = useRef<boolean>(false);
  const computeSectionRef = useRef<HTMLDivElement | null>(null);
  const [guidedEntry, setGuidedEntry] = useState<"guided" | "template_guided">(() =>
    initialQuery.path === "template-guided" ? "template_guided" : "guided",
  );
  const [step1ModalTarget, setStep1ModalTarget] = useState<"template-guided" | "manual" | null>(
    () => (guidedAvailable ? initialQuery.modal : null),
  );
  const [guidedMobileTab, setGuidedMobileTab] = useState<"chat" | "draft">("chat");
  const [selectedTemplateDetail, setSelectedTemplateDetail] = useState<Api.TemplateDetail | null>(
    null,
  );
  const [failedQueryTemplateKey, setFailedQueryTemplateKey] = useState("");
  const [selectedBlankMode, setSelectedBlankMode] = useState<
    "hill_climb" | "goal" | "research" | null
  >(null);
  const [lastPatchSummary, setLastPatchSummary] = useState("");
  const [advancedOpen, setAdvancedOpen] = useState<boolean>(
    () =>
      initialQuery.advanced ||
      (typeof window !== "undefined" ? isAdvancedCampaignDeepLink(window.location.hash) : false),
  );
  const [templatePickerOpen, setTemplatePickerOpen] = useState<boolean>(
    () =>
      !guidedAvailable &&
      !initialQuery.advanced &&
      initialQuery.path === null &&
      !initialQuery.templateId &&
      !hasPendingCloneDraft(),
  );
  const prevIsNewRef = useRef<boolean>(Boolean(isNew));
  const [selectedTemplateLabel, setSelectedTemplateLabel] = useState<string>("");
  const [draft, setDraft] = useState<StructuredDraft>(() => {
    if (initialClone) {
      const parsed = parseYamlToStructured(initialClone.yaml, INITIAL_DRAFT);
      if (initialClone.name) parsed.name = initialClone.name;
      if (initialClone.repoUrl && !parsed.repoUrl) parsed.repoUrl = initialClone.repoUrl;
      return parsed;
    }
    return initialQuery.repoUrl
      ? { ...INITIAL_DRAFT, repoUrl: initialQuery.repoUrl }
      : INITIAL_DRAFT;
  });
  const [rawYamlMode, setRawYamlMode] = useState(
    () =>
      initialQuery.raw ||
      Boolean(initialClone && /^\s*(?:cases|limits)\s*:/m.test(initialClone.yaml)),
  );
  const [rawYaml, setRawYaml] = useState(() => initialClone?.yaml ?? "");
  const [clonedFromRunId, setClonedFromRunId] = useState(() => initialClone?.sourceRunId ?? "");
  const [parentRunId, setParentRunId] = useState(() => initialQuery.parentRunId);
  const [parentHandoffRef, setParentHandoffRef] = useState(() => initialQuery.parentHandoffRef);
  const [pendingGuidedPrompt, setPendingGuidedPrompt] = useState(
    () => initialClone?.initialPrompt ?? "",
  );
  const [dryRun, setDryRun] = useState<Api.DryRunOut | null>(null);
  const [formErr, setFormErr] = useState("");
  const [busy, setBusy] = useState<"dry" | "create" | null>(null);
  const [copiedYaml, setCopiedYaml] = useState(false);
  const [allocation, setAllocation] = useState<Api.ResourceAllocation>({});
  const [parallelism, setParallelism] = useState<Api.RunParallelismConfig | undefined>(undefined);
  const [modelConfig, setModelConfig] = useState<Api.RunModelConfig>({});
  const [extensions, setExtensions] = useState<CampaignExtensions | undefined>(undefined);
  const [gitAuthChoice, setGitAuthChoice] = useState<GitAuthChoice>("auto");
  const [autoGitCheck, setAutoGitCheck] = useState<Api.GitCheckSummary | null>(null);
  const [autoGitProbing, setAutoGitProbing] = useState(false);
  const [knowledge, setKnowledge] = useState<KnowledgeDraft>(EMPTY_KNOWLEDGE);
  const [kbQuery, setKbQuery] = useState("");
  const [kbHits, setKbHits] = useState<readonly Api.KbHit[]>([]);
  const [kbSearching, setKbSearching] = useState(false);
  const [kbSearchDone, setKbSearchDone] = useState(false);
  const allocTouched = useRef(false);
  const modelTouched = useRef(false);
  const copyTimer = useRef<number | null>(null);
  const appliedQueryTemplateRef = useRef("");
  const preserveDraftOnNextRouteRef = useRef(false);
  const hydratedCloneRef = useRef(false);

  useEffect(
    () => () => {
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
    },
    [],
  );

  // When no guided assistant plugin is registered, jump cleanly to manual + template modal.
  useEffect(() => {
    if (!guidedAvailable) {
      if (step === "guided") {
        setStep("manual");
      } else if (step === "pick") {
        setStep("manual");
        setTemplatePickerOpen(true);
      }
      setStep1ModalTarget(null);
    }
  }, [guidedAvailable, step]);

  // React to deep-link route query changes (e.g. bookmarkable URLs or assistant handoffs).
  useEffect(() => {
    const preserveDraft = preserveDraftOnNextRouteRef.current;
    preserveDraftOnNextRouteRef.current = false;
    const parsed = parseNewCampaignQuery(routeQuery);
    if (parsed.advanced) {
      setAdvancedOpen(true);
      setStep1ModalTarget(null);
      setTemplatePickerOpen(false);
      setStep("manual");
      return;
    }
    if (parsed.draftId) {
      setStep1ModalTarget(null);
      setTemplatePickerOpen(false);
      if (parsed.path === "manual") {
        setStep("manual");
      } else if (parsed.path === "guided" || parsed.path === "template-guided") {
        setStep(guidedAvailable ? "guided" : "manual");
      }
      return;
    }
    if (parsed.path === "guided") {
      setStep1ModalTarget(null);
      setTemplatePickerOpen(false);
      setGuidedEntry("guided");
      if (
        !preserveDraft &&
        !parsed.draftId &&
        !hasPendingCloneDraft() &&
        !hydratedCloneRef.current
      ) {
        saveGenRef.current += 1;
        activeDraftIdRef.current = "";
        hydratedDraftIdRef.current = "";
        draftDirtyRef.current = false;
        setActiveDraftId("");
        setHydratedDraftId("");
        setDraftSaveStatus("idle");
        setDraftUpdatedAt("");
        setGuidedSessionId("");
        setGuidedScopeId("");
        setLaunchedDraftInfo(null);
        setMissingDraftId("");
        setSelectedTemplateDetail(null);
        setSelectedTemplateLabel("");
        setSelectedBlankMode(null);
        setLastPatchSummary("");
        setDraft(parsed.repoUrl ? { ...INITIAL_DRAFT, repoUrl: parsed.repoUrl } : INITIAL_DRAFT);
        setRawYaml("");
        setRawYamlMode(false);
        setDryRun(null);
        setFormErr("");
      }
      setStep(guidedAvailable ? "guided" : "manual");
      return;
    }
    if (parsed.path === "template-guided") {
      setStep1ModalTarget(null);
      setTemplatePickerOpen(false);
      setGuidedEntry("template_guided");
      if (!preserveDraft && !parsed.draftId) {
        saveGenRef.current += 1;
        activeDraftIdRef.current = "";
        hydratedDraftIdRef.current = "";
        draftDirtyRef.current = false;
        setActiveDraftId("");
        setHydratedDraftId("");
        setDraftSaveStatus("idle");
        setDraftUpdatedAt("");
        setGuidedSessionId("");
        setGuidedScopeId("");
        setLaunchedDraftInfo(null);
        setMissingDraftId("");
      }
      if (!preserveDraft && parsed.repoUrl && !parsed.templateId) {
        setDraft((prev) => ({ ...prev, repoUrl: parsed.repoUrl }));
      }
      setStep(guidedAvailable ? "guided" : "manual");
      return;
    }
    if (parsed.path === "manual") {
      setStep1ModalTarget(null);
      setTemplatePickerOpen(false);
      if (!preserveDraft && !parsed.draftId) {
        saveGenRef.current += 1;
        activeDraftIdRef.current = "";
        hydratedDraftIdRef.current = "";
        draftDirtyRef.current = false;
        setActiveDraftId("");
        setHydratedDraftId("");
        setDraftSaveStatus("idle");
        setDraftUpdatedAt("");
        setGuidedSessionId("");
        setGuidedScopeId("");
        setLaunchedDraftInfo(null);
        setMissingDraftId("");
      }
      setStep("manual");
      if (parsed.raw) setRawYamlMode(true);
      return;
    }
    if (parsed.modal) {
      if (guidedAvailable) {
        setTemplatePickerOpen(false);
        setStep("pick");
        setStep1ModalTarget(parsed.modal);
      } else {
        setStep("manual");
        setTemplatePickerOpen(true);
      }
      return;
    }
    if (!routeQuery) {
      if (hasPendingCloneDraft() || hydratedCloneRef.current) return;
      saveGenRef.current += 1;
      activeDraftIdRef.current = "";
      setActiveDraftId("");
      setGuidedSessionId("");
      setGuidedScopeId("");
      setDraftSaveStatus("idle");
      setDraftUpdatedAt("");
      setLaunchedDraftInfo(null);
      setMissingDraftId("");
      hydratedDraftIdRef.current = "";
      setHydratedDraftId("");
      draftDirtyRef.current = false;
      setStep1ModalTarget(null);
      if (guidedAvailable) {
        setTemplatePickerOpen(false);
        setStep("pick");
      } else {
        setStep("manual");
        setTemplatePickerOpen(true);
      }
    }
  }, [routeQuery, guidedAvailable]);

  // Load caller-owned active drafts whenever entering Step 1 (hidden when 0 drafts).
  useEffect(() => {
    if (step !== "pick") return;
    let cancelled = false;
    void listCampaignDrafts(client).then((list) => {
      if (!cancelled) setSavedDrafts(list.filter((d) => d.status === "draft"));
    });
    return () => {
      cancelled = true;
    };
  }, [client, step]);

  useEffect(() => {
    const parsed = parseNewCampaignQuery(routeQuery);
    if (parsed.parentRunId || parsed.parentHandoffRef) {
      setParentRunId(parsed.parentRunId);
      setParentHandoffRef(parsed.parentHandoffRef);
    } else if (!parsed.draftId && !hasPendingCloneDraft()) {
      setParentRunId("");
      setParentHandoffRef("");
    }
  }, [routeQuery]);

  // Hydrate `?draft=<draftId>` into Guided or Manual studio (handling launched drafts cleanly per 2A).
  useEffect(() => {
    const parsed = parseNewCampaignQuery(routeQuery);
    if (!parsed.draftId) return;
    if (hydratedDraftIdRef.current === parsed.draftId) {
      if (
        guidedAvailable &&
        parsed.path !== "manual" &&
        (hydratedDraftEntryRef.current === "guided" ||
          hydratedDraftEntryRef.current === "template_guided")
      ) {
        setStep("guided");
      }
      return;
    }
    let cancelled = false;
    hydratedDraftEntryRef.current = "";
    setPendingGuidedPrompt("");
    saveGenRef.current += 1;
    activeDraftIdRef.current = "";
    draftDirtyRef.current = false;
    setActiveDraftId("");
    setDraftSaveStatus("idle");
    setGuidedSessionId("");
    setGuidedScopeId("");
    setLaunchedDraftInfo(null);
    setMissingDraftId("");
    void getCampaignDraft(client, parsed.draftId).then((detail) => {
      if (cancelled) return;
      if (!detail) {
        hydratedDraftIdRef.current = parsed.draftId;
        setHydratedDraftId(parsed.draftId);
        activeDraftIdRef.current = "";
        setActiveDraftId("");
        setLaunchedDraftInfo(null);
        setMissingDraftId(parsed.draftId);
        return;
      }
      hydratedDraftIdRef.current = detail.draftId;
      setHydratedDraftId(detail.draftId);
      draftDirtyRef.current = false;
      setMissingDraftId("");
      const launched = isLaunchedDraft(detail);
      if (launched) {
        activeDraftIdRef.current = "";
        setActiveDraftId("");
        setDraftSaveStatus("idle");
        setLaunchedDraftInfo({
          draftId: detail.draftId,
          name: detail.name,
          launchedRunId: detail.launchedRunId ?? null,
        });
      } else {
        activeDraftIdRef.current = detail.draftId;
        setActiveDraftId(detail.draftId);
        setDraftUpdatedAt(detail.updatedAt);
        setDraftSaveStatus("saved");
        setLaunchedDraftInfo(null);
      }
      setGuidedSessionId(detail.guidedSessionId ?? "");
      setGuidedScopeId(detail.guidedScopeId ?? "");
      const structuredState = parseDraftStructuredState(detail.structuredState);
      const structured = parseYamlToStructured(detail.yaml || "", INITIAL_DRAFT);
      if (detail.name && !structured.name) structured.name = detail.name;
      if (detail.repoUrl && !structured.repoUrl) structured.repoUrl = detail.repoUrl;
      if (detail.device) structured.device = detail.device;
      structured.mode = detail.mode;
      const poolExtras = parsePoolsAndParallelismFromYaml(detail.yaml || "");
      const savedAlloc = structuredState.allocation;
      const nextAlloc: Api.ResourceAllocation =
        savedAlloc && Object.keys(savedAlloc).length > 0
          ? savedAlloc
          : poolExtras.pools
            ? { pools: poolExtras.pools }
            : {};
      if (nextAlloc.pools?.length || nextAlloc.machines?.length) {
        allocTouched.current = true;
      }
      setAllocation(nextAlloc);
      setParallelism(structuredState.parallelism ?? poolExtras.parallelism);
      if (structuredState.modelConfig) {
        modelTouched.current = true;
        setModelConfig(structuredState.modelConfig);
      }
      if (structuredState.extensions) setExtensions(structuredState.extensions);
      if (structuredState.gitAuthChoice) {
        setGitAuthChoice(structuredState.gitAuthChoice as GitAuthChoice);
      } else if (detail.gitCredentialId) {
        setGitAuthChoice(detail.gitCredentialId);
      }
      setParentRunId(parsed.parentRunId || structuredState.parentRunId || "");
      setParentHandoffRef(parsed.parentHandoffRef || structuredState.parentHandoffRef || "");
      setDraft(structured);
      setRawYaml(detail.yaml || "");
      setRawYamlMode(Boolean(structuredState.rawYamlMode));
      setLastPatchSummary(detail.summaryNote ?? "");
      setDryRun(parseDraftDryRun(detail.lastDryRun));
      setFormErr("");
      setGuidedEntry(detail.entry === "template_guided" ? "template_guided" : "guided");
      hydratedDraftEntryRef.current = detail.entry;
      const preferManual =
        parsed.path === "manual" || detail.entry === "manual" || !guidedAvailable;
      setStep(preferManual ? "manual" : "guided");
      if (parsed.focus === "compute") {
        window.setTimeout(() => {
          computeSectionRef.current?.scrollIntoView({ behavior: "instant", block: "start" });
        }, 60);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [client, routeQuery, guidedAvailable]);

  // Hydrate pre-filled draft when navigated via "Clone as new run".
  useEffect(() => {
    const cloned = isNew === false ? null : consumeCloneCampaignDraft();
    if (cloned) {
      saveGenRef.current += 1;
      hydratedCloneRef.current = true;
      setTemplatePickerOpen(false);
      setSelectedTemplateLabel("");
      setSelectedTemplateDetail(null);
      setStep(cloned.preferredStep === "guided" && guidedAvailable ? "guided" : "manual");
      if (cloned.preferredStep === "guided") setGuidedEntry("guided");
      if (cloned.initialPrompt) setPendingGuidedPrompt(cloned.initialPrompt);
      const parsed = parseYamlToStructured(cloned.yaml, INITIAL_DRAFT);
      if (cloned.name) parsed.name = cloned.name;
      if (cloned.repoUrl && !parsed.repoUrl) parsed.repoUrl = cloned.repoUrl;
      const poolExtras = parsePoolsAndParallelismFromYaml(cloned.yaml);
      if (poolExtras.pools) {
        allocTouched.current = true;
        setAllocation((prev) => ({ ...prev, pools: poolExtras.pools }));
      }
      setParallelism(poolExtras.parallelism);
      setExtensions(extractCampaignExtensionsFromYaml(cloned.yaml));
      setDraft(parsed);
      const updatedYaml =
        cloned.name && /^name\s*:/m.test(cloned.yaml)
          ? cloned.yaml.replace(/^name\s*:.*$/m, `name: ${JSON.stringify(cloned.name)}`)
          : cloned.yaml;
      setRawYaml(updatedYaml);
      const hasComplexSections = /^\s*(?:cases|limits)\s*:/m.test(cloned.yaml);
      setRawYamlMode(hasComplexSections);
      setClonedFromRunId(cloned.sourceRunId ?? "");
      setGitAuthChoice("auto");
      setDryRun(null);
      setFormErr("");
      prevIsNewRef.current = Boolean(isNew);
      return;
    }
    prevIsNewRef.current = Boolean(isNew);
  }, [isNew, guidedAvailable]);

  const runs = useAsync(
    async (signal) =>
      (await Api.listRuns(client, { archived: false, includeCost: false }, { signal })).runs,
  );
  const compute = useAsync(async (signal) => {
    const [m, localHost, p, c, kbCols, gitCreds] = await Promise.all([
      Api.listMachines(client, {}, { signal }).catch(() => ({
        machines: [] as Api.MachineSummary[],
      })),
      Api.getLocalHost().catch(() => null),
      Api.listProviders({ signal }, client).catch(() => ({
        providers: [] as Api.ProviderRecord[],
      })),
      Api.getProviderCatalog({ signal }, client).catch(() => ({
        providers: [] as Api.ProviderCatalogItem[],
      })),
      client
        .call("kb.collections_list", {}, { signal })
        .catch(() => ({ collections: [] as Api.KbCollection[] })),
      Api.listGitCredentials({ signal }, client).catch(() => ({
        credentials: [] as Api.GitCredentialSummary[],
      })),
    ]);
    return {
      machines: m.machines,
      localHost,
      providers: p.providers,
      catalog: c.providers,
      collections: kbCols.collections,
      gitCredentials: gitCreds.credentials,
    };
  });

  useEffect(() => {
    if (!compute.data || runs.loading) return;
    const { machines, localHost, providers: ps, catalog: cat } = compute.data;
    const [fallback, currentRuns] = [localHost?.host?.devices, runs.data ?? []];
    setAllocation((prev) =>
      reconcileAllocationOnComputeRefresh({
        prev,
        mode: draft.mode,
        device: draft.device,
        allocTouched: allocTouched.current,
        machines,
        fallbackDevices: fallback,
        runs: currentRuns,
      }),
    );
    if (!modelTouched.current) setModelConfig(MP.defaultRunModelConfig(ps, cat));
  }, [compute.data, runs.data, runs.loading, draft.device, draft.mode]);

  const onAllocationChange = (next: Api.ResourceAllocation) => {
    allocTouched.current = true;
    draftDirtyRef.current = true;
    setAllocation(next);
    setDryRun(null);
  };
  const onPoolsChange = (nextPools: readonly Api.ResourcePoolEntry[] | undefined) => {
    allocTouched.current = true;
    draftDirtyRef.current = true;
    setAllocation((prev) => {
      const next: Api.ResourceAllocation = {
        ...prev,
        ...(nextPools && nextPools.length > 0 ? { pools: nextPools } : { pools: undefined }),
      };
      return next;
    });
    setDryRun(null);
  };
  const onParallelismChange = (next: Api.RunParallelismConfig | undefined) => {
    draftDirtyRef.current = true;
    setParallelism(next);
    setDryRun(null);
  };
  const onModelChange = (next: Api.RunModelConfig) => {
    modelTouched.current = true;
    draftDirtyRef.current = true;
    setModelConfig(next);
    setDryRun(null);
  };
  const onExtensionsChange = (next: CampaignExtensions | null | undefined) => {
    draftDirtyRef.current = true;
    const normalized = normalizeCampaignExtensions(next);
    if (normalized) {
      const checked = CampaignExtensionsSchema.safeParse(normalized);
      if (!checked.success) {
        setFormErr(checked.error.issues.map((i) => i.message).join("; "));
        return;
      }
      setExtensions(checked.data);
    } else {
      setExtensions(undefined);
    }
    setFormErr("");
    setDryRun(null);
  };

  const patchDraft = (patch: Partial<StructuredDraft>) => {
    draftDirtyRef.current = true;
    setDraft((p) => ({ ...p, ...patch }));
    if (
      patch.device !== undefined ||
      patch.runtime !== undefined ||
      patch.repoUrl !== undefined ||
      patch.gitMode !== undefined ||
      patch.requireRemotePush !== undefined
    ) {
      setDryRun(null);
    }
  };

  const modeReqs = useMemo(
    () =>
      dryRun?.mode === draft.mode && dryRun.modeRequirements
        ? dryRun.modeRequirements
        : Api.resolveModeRuntimeRequirements(draft.mode),
    [dryRun, draft.mode],
  );
  const needsDevice = modeReqs.devicePolicy !== "none";
  const needsWall = modeReqs.wallPolicy !== "none";
  const supportsRuntime = modeReqs.supportsRuntimeConfig;

  const [providers, catalog, allKbCollections, gitCredentials] = [
    compute.data?.providers ?? [],
    compute.data?.catalog,
    compute.data?.collections ?? [],
    compute.data?.gitCredentials ?? [],
  ];
  const kbCollections = useMemo(
    () => filterCampaignReadableCollections(allKbCollections),
    [allKbCollections],
  );
  const privateCollectionIds = useMemo(
    () => new Set(allKbCollections.filter((c) => c.kind === "private").map((c) => c.collectionId)),
    [allKbCollections],
  );

  const effectiveRepoUrl = useMemo(
    () => draft.repoUrl.trim() || (rawYamlMode ? extractRepoUrlFromYaml(rawYaml) : ""),
    [draft.repoUrl, rawYamlMode, rawYaml],
  );

  const gitAuth = useMemo(
    () => resolveCampaignGitAuth(effectiveRepoUrl, gitCredentials, gitAuthChoice, draft.gitMode),
    [effectiveRepoUrl, gitCredentials, gitAuthChoice, draft.gitMode],
  );

  const matchedMachineArtifacts = useMemo(() => {
    if (!needsDevice) return [];
    const list = compute.data?.machines ?? [];
    const matched = list.filter(
      (m) => m.status === "online" && Api.machineMatchesDevicePool(m, draft.device),
    );
    const source = matched.length > 0 ? matched : list.filter((m) => m.status === "online");
    return source.flatMap((m) => m.artifacts ?? []);
  }, [compute.data?.machines, draft.device, needsDevice]);

  const effectiveDraftForYaml = useMemo<StructuredDraft>(
    () => (draft.repoUrl.trim() ? draft : { ...draft, gitMode: "none" }),
    [draft],
  );

  const generatedYaml = useMemo(
    () =>
      applyExtensionsToCampaignYaml(
        buildStructuredYaml(
          effectiveDraftForYaml,
          allocation,
          modelConfig,
          providers,
          catalog,
          knowledge,
          parallelism,
        ),
        extensions,
      ),
    [
      effectiveDraftForYaml,
      allocation,
      modelConfig,
      providers,
      catalog,
      knowledge,
      parallelism,
      extensions,
    ],
  );
  const activeYaml = rawYamlMode ? rawYaml : generatedYaml;

  // Quietly auto-probe Git readability/pushability whenever repoUrl or credential changes.
  useEffect(() => {
    const repo = effectiveRepoUrl.trim();
    if (!repo || !gitAuth.urlValid || gitAuth.matchError) {
      setAutoGitCheck(null);
      setAutoGitProbing(false);
      return;
    }
    let cancelled = false;
    setAutoGitProbing(true);
    const pinnedCredId = resolvePinnedGitCredentialId(gitAuthChoice);
    const probeYaml = `name: ${JSON.stringify(draft.name.trim() || "preflight")}\nmode: ${draft.mode}\nrepo: ${JSON.stringify(repo)}\ngit: { onChampion: ${draft.gitMode} }\n`;
    const timer = window.setTimeout(() => {
      void client
        .call("campaigns.dry_run", {
          yaml: probeYaml,
          repoUrl: repo,
          ...(pinnedCredId ? { gitCredentialId: pinnedCredId } : {}),
        })
        .then(
          (res) => {
            if (!cancelled) setAutoGitCheck(res.gitCheck ?? null);
          },
          () => {
            if (!cancelled) setAutoGitCheck(null);
          },
        )
        .finally(() => {
          if (!cancelled) setAutoGitProbing(false);
        });
    }, 450);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    client,
    draft.gitMode,
    draft.mode,
    draft.name,
    effectiveRepoUrl,
    gitAuth.matchError,
    gitAuth.urlValid,
    gitAuthChoice,
  ]);

  const deviceOptions = useMemo(
    () =>
      buildDevicePoolOptions(compute.data?.machines ?? [], compute.data?.localHost?.host?.devices),
    [compute.data],
  );

  const machineNameById = useMemo(
    () => new Map((compute.data?.machines ?? []).map((m) => [m.machineId, m.name])),
    [compute.data],
  );

  const poolValidation = useMemo(
    () =>
      Api.validateComputePoolMatch({
        mode: draft.mode,
        device: draft.device,
        resources: allocation,
        machines: (compute.data?.machines ?? []).map((m) => ({
          machineId: m.machineId,
          name: m.name,
          status: m.status,
          wallPassed: m.wallPassed,
          devices: m.devices,
        })),
        runs: (runs.data ?? []).map((r) => ({
          runId: r.runId,
          status: r.status,
          resources: r.resources,
        })),
        requireAttachedMachine: needsDevice,
        modeRequirements: modeReqs,
      }),
    [
      draft.mode,
      draft.device,
      allocation,
      compute.data?.machines,
      runs.data,
      needsDevice,
      modeReqs,
    ],
  );

  const poolValidationError =
    needsDevice && !poolValidation.ok && !compute.loading
      ? (poolValidation.errors[0] ?? `Selected compute does not satisfy "${draft.device}" pool.`)
      : null;

  const bootstrapInfo = useMemo(() => explainYamlBootstrap(activeYaml, draft), [activeYaml, draft]);
  const legacyTeacherBootstrap = !guidedAvailable && bootstrapInfo.willBootstrap;
  const blockedForAssistantSetup = guidedAvailable && bootstrapInfo.setupIncomplete;

  const triggerGuidedFinishSetup = (switchToGuided: boolean) => {
    const namePart = draft.name.trim() ? ` for "${draft.name.trim()}"` : "";
    const reasonText =
      bootstrapInfo.setupBlockers.join("; ") ||
      (draft.mode === "goal"
        ? 'add at least one concrete goal milestone in "goals:"'
        : 'add a concrete measure/run command in "run:"');
    setPendingGuidedPrompt(
      `This draft${namePart} cannot launch yet (${reasonText}). Please help me finish concrete ${
        draft.mode === "goal" ? "goals[] and runtime" : "commands and runtime"
      } directly in thermite.yaml without runtime.bootstrap: true.`,
    );
    if (switchToGuided) {
      setGuidedEntry("guided");
      setStep("guided");
    }
  };

  const renderIncompleteSetupCallout = (
    testId: string,
    btnTestId: string,
    heading: string,
    btnLabel: string,
    switchToGuided: boolean,
  ) => (
    <M.Callout tone="needs" data-testid={testId} className="px-3 py-2.5">
      <div className="flex flex-col items-start gap-2 text-xs text-foreground">
        <span>
          <strong className="font-semibold">{heading}:</strong>{" "}
          {bootstrapInfo.setupBlockers.join("; ")}.
        </span>
        <M.Act
          type="button"
          icon={MessageSquareIcon}
          data-testid={btnTestId}
          disabled={busy !== null}
          onClick={() => triggerGuidedFinishSetup(switchToGuided)}
          className="h-7 px-2.5 text-xs"
        >
          {btnLabel}
        </M.Act>
      </div>
    </M.Callout>
  );

  const toggleRawMode = () => {
    if (!rawYamlMode) {
      setRawYaml(generatedYaml);
      setRawYamlMode(true);
    } else {
      const poolExtras = parsePoolsAndParallelismFromYaml(rawYaml);
      if (poolExtras.pools) {
        allocTouched.current = true;
        setAllocation((prev) => ({ ...prev, pools: poolExtras.pools }));
      }
      if (poolExtras.parallelism !== undefined) setParallelism(poolExtras.parallelism);
      setExtensions(extractCampaignExtensionsFromYaml(rawYaml));
      setDraft((prev) => parseYamlToStructured(rawYaml, prev));
      setRawYamlMode(false);
    }
  };

  const act = (mode: "dry" | "create", fn: () => Promise<void>) => {
    setBusy(mode);
    setFormErr("");
    void fn()
      .catch((e) => setFormErr(Api.errMsg(e)))
      .finally(() => setBusy(null));
  };

  const applyTemplateToState = (tpl: Api.TemplateDetail) => {
    const parsed = parseYamlToStructured(
      tpl.yaml,
      {
        ...INITIAL_DRAFT,
        name: tpl.id,
        live: draft.live,
      },
      { preserveLive: true },
    );
    const nextAlloc =
      parsed.mode === "research"
        ? {}
        : compute.data
          ? defaultMultiMachineAllocation(compute.data.machines, parsed.device, runs.data ?? [])
          : {};
    allocTouched.current = false;
    setAllocation(nextAlloc);
    const tplExtensions = extractCampaignExtensionsFromYaml(tpl.yaml);
    setExtensions(tplExtensions);
    setDraft(parsed);
    const parsedForYaml: StructuredDraft = parsed.repoUrl.trim()
      ? parsed
      : { ...parsed, gitMode: "none" };
    const builtYaml = applyExtensionsToCampaignYaml(
      buildStructuredYaml(
        parsedForYaml,
        nextAlloc,
        modelConfig,
        providers,
        catalog,
        knowledge,
        parallelism,
      ),
      tplExtensions,
    );
    setRawYaml(builtYaml);
    setSelectedTemplateDetail(tpl);
    setSelectedTemplateLabel(tpl.name);
    setSelectedBlankMode(null);
    setLastPatchSummary("");
    setClonedFromRunId("");
    setGitAuthChoice("auto");
    setDryRun(null);
    setFormErr("");
    setTemplatePickerOpen(false);
    return { parsed, nextAlloc, builtYaml };
  };

  const runDryRunFor = (
    yamlText: string,
    alloc: Api.ResourceAllocation,
    repoUrlText: string,
    credChoice: GitAuthChoice,
  ) => {
    const attachedIds = Api.getMachineAllocations(alloc).map((m) => m.machineId);
    const repo = repoUrlText.trim();
    const pinnedCredId = resolvePinnedGitCredentialId(credChoice);
    act("dry", async () => {
      setDryRun(
        await client.call("campaigns.dry_run", {
          yaml: yamlText,
          ...(attachedIds.length > 0 ? { machineIds: attachedIds } : {}),
          ...(repo ? { repoUrl: repo } : {}),
          ...(repo && pinnedCredId ? { gitCredentialId: pinnedCredId } : {}),
        }),
      );
    });
  };

  const resetDraftSessionState = () => {
    saveGenRef.current += 1;
    activeDraftIdRef.current = "";
    hydratedDraftIdRef.current = "";
    draftDirtyRef.current = false;
    setActiveDraftId("");
    setHydratedDraftId("");
    setDraftSaveStatus("idle");
    setDraftUpdatedAt("");
    setGuidedSessionId("");
    setGuidedScopeId("");
    setLaunchedDraftInfo(null);
    setMissingDraftId("");
    setPendingGuidedPrompt("");
    setParentRunId("");
    setParentHandoffRef("");
  };

  const onSelectTemplate = (tpl: Api.TemplateDetail, targetStep?: "guided" | "manual") => {
    hydratedCloneRef.current = false;
    resetDraftSessionState();
    const { parsed, nextAlloc, builtYaml } = applyTemplateToState(tpl);
    const resolvedStep = targetStep ?? (step === "guided" ? "guided" : "manual");
    if (resolvedStep === "guided" && guidedAvailable) {
      appliedQueryTemplateRef.current = buildTemplateLoadKey("template-guided", tpl.id);
      setGuidedEntry("template_guided");
      setStep("guided");
      setGuidedMobileTab("chat");
      onNavigate(`#/campaigns/new?path=template-guided&template=${encodeURIComponent(tpl.id)}`);
      runDryRunFor(builtYaml, nextAlloc, parsed.repoUrl, "auto");
    } else {
      appliedQueryTemplateRef.current = buildTemplateLoadKey("manual", tpl.id);
      setStep("manual");
      onNavigate(`#/campaigns/new?path=manual&template=${encodeURIComponent(tpl.id)}`);
    }
  };

  const onStartBlank = (
    mode: "goal" | "hill_climb" | "research",
    targetStep?: "guided" | "manual",
  ) => {
    hydratedCloneRef.current = false;
    resetDraftSessionState();
    const next = { ...INITIAL_DRAFT, mode, live: draft.live };
    const nextAlloc =
      mode === "research"
        ? {}
        : compute.data
          ? defaultMultiMachineAllocation(compute.data.machines, next.device, runs.data ?? [])
          : {};
    allocTouched.current = false;
    setAllocation(nextAlloc);
    setExtensions(undefined);
    setDraft(next);
    const nextForYaml: StructuredDraft = next.repoUrl.trim() ? next : { ...next, gitMode: "none" };
    setRawYaml(
      buildStructuredYaml(
        nextForYaml,
        nextAlloc,
        modelConfig,
        providers,
        catalog,
        knowledge,
        parallelism,
      ),
    );
    setSelectedTemplateDetail(null);
    setSelectedTemplateLabel("");
    setSelectedBlankMode(mode);
    setLastPatchSummary("");
    setClonedFromRunId("");
    setDryRun(null);
    setFormErr("");
    setTemplatePickerOpen(false);
    const resolvedStep = targetStep ?? (step === "guided" ? "guided" : "manual");
    if (resolvedStep === "guided" && guidedAvailable) {
      setGuidedEntry("template_guided");
      setStep("guided");
      setGuidedMobileTab("chat");
      onNavigate("#/campaigns/new?path=template-guided");
    } else {
      setStep("manual");
      onNavigate("#/campaigns/new?path=manual");
    }
  };

  const onStartRawYamlManual = () => {
    hydratedCloneRef.current = false;
    resetDraftSessionState();
    const next = { ...INITIAL_DRAFT, mode: "hill_climb" as const, live: draft.live };
    setDraft(next);
    setRawYaml(
      buildStructuredYaml(
        { ...next, gitMode: "none" },
        allocation,
        modelConfig,
        providers,
        catalog,
        knowledge,
        parallelism,
      ),
    );
    setRawYamlMode(true);
    setSelectedTemplateDetail(null);
    setSelectedTemplateLabel("");
    setSelectedBlankMode(null);
    setStep("manual");
    onNavigate("#/campaigns/new?path=manual&raw=1");
  };

  const onEnterGuided = () => {
    hydratedCloneRef.current = false;
    resetDraftSessionState();
    setGuidedEntry("guided");
    setSelectedTemplateDetail(null);
    setSelectedTemplateLabel("");
    setSelectedBlankMode(null);
    setLastPatchSummary("");
    setDraft(INITIAL_DRAFT);
    setRawYaml("");
    setRawYamlMode(false);
    setDryRun(null);
    setFormErr("");
    setStep(guidedAvailable ? "guided" : "manual");
    setGuidedMobileTab("chat");
    onNavigate("#/campaigns/new?path=guided");
  };

  const onApplyGuidedDraftPatch = (patch: GuidedCampaignDraftPatch): GuidedDraftPatchNextState => {
    const next = computeGuidedDraftPatchState(
      {
        draft,
        allocation,
        parallelism,
        modelConfig,
        providers,
        catalog,
        knowledge,
        gitAuthChoice,
        machines: compute.data?.machines,
        runs: runs.data ?? undefined,
      },
      patch,
    );
    allocTouched.current = next.hasExplicitPools;
    setAllocation(next.allocation);
    if (next.parallelismUpdated) setParallelism(next.parallelism);
    setExtensions(next.extensions);
    setDraft(next.draft);
    setRawYaml(patch.yaml);
    setRawYamlMode(next.rawYamlMode);
    if (next.gitAuthChoiceUpdated) {
      setGitAuthChoice(next.gitAuthChoice);
    }
    setLastPatchSummary(next.summaryNote);
    setFormErr("");
    runDryRunFor(next.yaml, next.allocation, next.draft.repoUrl, next.gitAuthChoice);
    return next;
  };

  const templateQueryDepsRef = useRef({
    applyTemplateToState,
    runDryRunFor,
    modelConfig,
    providers,
    catalog,
    knowledge,
    parallelism,
    selectedTemplateId: selectedTemplateDetail?.id ?? "",
  });
  templateQueryDepsRef.current = {
    applyTemplateToState,
    runDryRunFor,
    modelConfig,
    providers,
    catalog,
    knowledge,
    parallelism,
    selectedTemplateId: selectedTemplateDetail?.id ?? "",
  };

  // Auto-load `?template=<id>` when arriving on a bookmarked Step 2B/2C deep link.
  useEffect(() => {
    const parsed = parseNewCampaignQuery(routeQuery);
    if (!parsed.templateId) {
      appliedQueryTemplateRef.current = "";
      setFailedQueryTemplateKey("");
      return;
    }
    const loadKey = buildTemplateLoadKey(parsed.path, parsed.templateId, parsed.repoUrl);
    if (appliedQueryTemplateRef.current === loadKey) return;
    appliedQueryTemplateRef.current = loadKey;
    setFailedQueryTemplateKey("");
    if (templateQueryDepsRef.current.selectedTemplateId !== parsed.templateId) {
      setSelectedTemplateDetail(null);
      setSelectedTemplateLabel("");
    }
    let cancelled = false;
    void client
      .call("templates.get", { templateId: parsed.templateId })
      .then((detail) => {
        if (cancelled) return;
        const deps = templateQueryDepsRef.current;
        const { parsed: nextDraft, nextAlloc, builtYaml } = deps.applyTemplateToState(detail);
        let finalRepo = nextDraft.repoUrl;
        let finalYaml = builtYaml;
        if (parsed.repoUrl && !nextDraft.repoUrl) {
          finalRepo = parsed.repoUrl;
          const withRepo = { ...nextDraft, repoUrl: parsed.repoUrl };
          setDraft(withRepo);
          finalYaml = applyExtensionsToCampaignYaml(
            buildStructuredYaml(
              withRepo,
              nextAlloc,
              deps.modelConfig,
              deps.providers,
              deps.catalog,
              deps.knowledge,
              deps.parallelism,
            ),
            extractCampaignExtensionsFromYaml(detail.yaml),
          );
          setRawYaml(finalYaml);
        }
        if (parsed.path === "template-guided") {
          deps.runDryRunFor(finalYaml, nextAlloc, finalRepo, "auto");
        }
      })
      .catch(() => {
        if (!cancelled) setFailedQueryTemplateKey(loadKey);
      });
    return () => {
      cancelled = true;
    };
  }, [routeQuery, client]);

  const onOpenTemplatePicker = () => {
    setTemplatePickerOpen(true);
  };

  const onBackToPaths = () => {
    hydratedCloneRef.current = false;
    resetDraftSessionState();
    setStep1ModalTarget(null);
    if (guidedAvailable) {
      setStep("pick");
      onNavigate("#/campaigns/new");
    } else {
      setStep("manual");
      setTemplatePickerOpen(true);
    }
  };

  const persistActiveDraftNow = (overrides?: PersistDraftOverrides) => {
    if (launchedDraftInfoRef.current || pendingDraftHydrationRef.current) return Promise.resolve();
    const saveGen = saveGenRef.current;
    const currentStep: "guided" | "manual" = step === "manual" ? "manual" : "guided";

    const runSave = async () => {
      const prevDraftId = activeDraftIdRef.current;
      await runGuardedDraftSave({
        saveGen,
        getSaveGen: () => saveGenRef.current,
        isBlocked: () => Boolean(launchedDraftInfoRef.current || pendingDraftHydrationRef.current),
        onStart: () => setDraftSaveStatus("saving"),
        save: () =>
          saveCampaignDraft(
            client,
            buildCampaignDraftSaveInput(
              {
                prevDraftId,
                draft,
                effectiveRepoUrl,
                activeYaml,
                rawYamlMode,
                allocation,
                parallelism,
                modelConfig,
                extensions,
                gitAuthChoice,
                step,
                guidedEntry,
                templateId: selectedTemplateDetail?.id ?? null,
                blankMode: selectedBlankMode ?? null,
                guidedSessionId,
                guidedScopeId,
                parentRunId,
                parentHandoffRef,
                dryRun,
                lastPatchSummary,
              },
              overrides,
            ),
          ),
        onSaved: (saved) => {
          hydratedDraftIdRef.current = saved.draftId;
          setHydratedDraftId(saved.draftId);
          activeDraftIdRef.current = saved.draftId;
          draftDirtyRef.current = false;
          setActiveDraftId(saved.draftId);
          setDraftUpdatedAt(saved.updatedAt);
          setDraftSaveStatus("saved");
          if (!prevDraftId && typeof window !== "undefined" && window.history?.replaceState) {
            const nextHash = buildDraftRouteHash(saved.draftId, {
              path: currentStep === "manual" ? "manual" : undefined,
            });
            if (window.location.hash !== nextHash) {
              window.history.replaceState(null, "", nextHash);
            }
          }
        },
        onFailed: () => setDraftSaveStatus("idle"),
      });
    };

    const chained = saveQueueRef.current.then(runSave, runSave);
    saveQueueRef.current = chained;
    return chained;
  };

  const persistActiveDraftRef = useRef(persistActiveDraftNow);
  persistActiveDraftRef.current = persistActiveDraftNow;

  const draftAutoSaveSignature = useMemo(
    () =>
      step === "pick"
        ? ""
        : JSON.stringify([
            draft.name,
            draft.mode,
            draft.device,
            activeYaml,
            allocation,
            parallelism,
            modelConfig,
            extensions,
            gitAuthChoice,
            guidedSessionId,
            guidedScopeId,
            parentRunId,
            parentHandoffRef,
          ]),
    [
      step,
      draft.name,
      draft.mode,
      draft.device,
      activeYaml,
      allocation,
      parallelism,
      modelConfig,
      extensions,
      gitAuthChoice,
      guidedSessionId,
      guidedScopeId,
      parentRunId,
      parentHandoffRef,
    ],
  );

  // Debounced auto-save after first user edit or chat turn (zero DB writes on empty browse).
  useEffect(() => {
    if (
      pendingDraftHydration ||
      !draftAutoSaveSignature ||
      step === "pick" ||
      !draftDirtyRef.current ||
      launchedDraftInfo
    ) {
      return;
    }
    const timer = window.setTimeout(() => {
      void persistActiveDraftRef.current();
    }, 800);
    return () => window.clearTimeout(timer);
  }, [pendingDraftHydration, step, launchedDraftInfo, draftAutoSaveSignature]);

  const onResumeDraft = (summary: CampaignDraftSummary) => {
    saveGenRef.current += 1;
    hydratedDraftIdRef.current = "";
    setHydratedDraftId("");
    const targetHash = buildDraftRouteHash(summary.draftId, {
      path: summary.entry === "manual" || !guidedAvailable ? "manual" : undefined,
    });
    onNavigate(targetHash);
  };

  const onDeleteSavedDraft = async (draftId: string) => {
    setDeletingDraftId(draftId);
    const ok = await deleteCampaignDraft(client, draftId);
    setDeletingDraftId("");
    if (ok) {
      setSavedDrafts((prev) => prev.filter((d) => d.draftId !== draftId));
    }
  };

  const onSwitchToManualFromGuided = () => {
    preserveDraftOnNextRouteRef.current = true;
    if (selectedTemplateDetail) {
      appliedQueryTemplateRef.current = buildTemplateLoadKey("manual", selectedTemplateDetail.id);
    }
    setStep("manual");
    if (activeDraftIdRef.current) {
      onNavigate(buildDraftRouteHash(activeDraftIdRef.current, { path: "manual" }));
      return;
    }
    onNavigate(
      selectedTemplateDetail
        ? `#/campaigns/new?path=manual&template=${encodeURIComponent(selectedTemplateDetail.id)}`
        : "#/campaigns/new?path=manual",
    );
  };

  const onDry = () => {
    if (gitAuth.hasRepo && !gitAuth.urlValid) {
      setFormErr(gitAuth.urlError ?? "Invalid repository URL.");
      return;
    }
    act("dry", async () => {
      const attachedIds = Api.getMachineAllocations(allocation).map((m) => m.machineId);
      const repo = effectiveRepoUrl;
      const pinnedCredId = resolvePinnedGitCredentialId(gitAuthChoice);
      setDryRun(
        await client.call("campaigns.dry_run", {
          yaml: activeYaml,
          ...(attachedIds.length > 0 ? { machineIds: attachedIds } : {}),
          ...(repo ? { repoUrl: repo } : {}),
          ...(repo && pinnedCredId ? { gitCredentialId: pinnedCredId } : {}),
        }),
      );
    });
  };

  const onCopyYaml = () => {
    void M.copyText(activeYaml).then((ok) => {
      if (!ok) return;
      setCopiedYaml(true);
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => setCopiedYaml(false), 2000);
    });
  };

  const toggleReadableCollection = (collectionId: string) => {
    setKnowledge((prev) => {
      const exists = prev.readableCollectionIds.includes(collectionId);
      return {
        ...prev,
        readableCollectionIds: exists
          ? prev.readableCollectionIds.filter((c) => c !== collectionId)
          : [...prev.readableCollectionIds, collectionId],
      };
    });
  };

  const toggleBriefingItem = (itemIdNum: number) => {
    setKnowledge((prev) => {
      const exists = prev.briefingItemIds.includes(itemIdNum);
      return {
        ...prev,
        briefingItemIds: exists
          ? prev.briefingItemIds.filter((i) => i !== itemIdNum)
          : [...prev.briefingItemIds, itemIdNum],
      };
    });
  };

  const runKbSearch = () => {
    setKbSearching(true);
    const nonPrivateIds = knowledge.readableCollectionIds.filter(
      (cid) => !privateCollectionIds.has(cid),
    );
    void client
      .call("kb.search", {
        query: kbQuery.trim(),
        ...(nonPrivateIds.length > 0 ? { collectionIds: nonPrivateIds } : {}),
        limit: 20,
      })
      .then(
        (res) => {
          setKbHits(res.hits);
          setKbSearchDone(true);
        },
        () => {
          setKbHits([]);
          setKbSearchDone(true);
        },
      )
      .finally(() => setKbSearching(false));
  };

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (gitAuth.hasRepo && !gitAuth.urlValid) {
      setFormErr(gitAuth.urlError ?? "Invalid repository URL.");
      return;
    }
    if (gitAuth.matchError) {
      setFormErr(gitAuth.matchError);
      return;
    }
    if (needsDevice && !poolValidation.ok) {
      setFormErr(poolValidation.errors[0] ?? "Attach matching compute before launching.");
      return;
    }
    if (blockedForAssistantSetup) {
      setFormErr(
        bootstrapInfo.setupBlockers[0] ??
          `Finish campaign setup with ${guidedName} before launching.`,
      );
      return;
    }
    if (needsDevice && !Api.isGpuDevicePool(draft.device) && allocation.pools?.length) {
      const targetMachines = selectCpuPoolValidationMachines({
        machines: compute.data?.machines ?? [],
        allocation,
        device: draft.device,
      });
      for (const m of targetMachines) {
        const cpuCheck = Api.validateMachineCpuPools(allocation.pools, m, { mode: draft.mode });
        if (cpuCheck.errors.length > 0) {
          setFormErr(cpuCheck.errors[0] ?? "Fix CPU core pinning errors before launching.");
          return;
        }
      }
    }
    act("create", async () => {
      const name = draft.name.trim();
      const repo = effectiveRepoUrl;
      const pinnedCredId = resolvePinnedGitCredentialId(gitAuthChoice);
      const readableIds = knowledge.readableCollectionIds.filter(
        (cid) => !privateCollectionIds.has(cid),
      );
      const launchDraftId = activeDraftIdRef.current || undefined;
      const cmp = await client.call("campaigns.create", {
        name,
        yaml: activeYaml,
        ...(repo ? { repoUrl: repo } : {}),
        ...(repo && pinnedCredId ? { gitCredentialId: pinnedCredId } : {}),
        ...(readableIds.length > 0 ? { readableCollectionIds: readableIds } : {}),
        ...(launchDraftId ? { draftId: launchDraftId } : {}),
      });
      const defaultAlloc = defaultMultiMachineAllocation(
        compute.data?.machines ?? [],
        draft.device,
        runs.data ?? [],
      );
      const resources = !needsDevice
        ? {}
        : Api.getMachineAllocations(allocation).length > 0
          ? allocation
          : allocation.pools?.length
            ? { ...defaultAlloc, pools: allocation.pools }
            : defaultAlloc;
      const hasModels = hasAnyModelConfig(modelConfig);
      if (modelConfig.default?.providerId && modelConfig.default?.modelId) {
        MP.recordRecentModel(modelConfig.default.providerId, modelConfig.default.modelId);
      }
      const system1Err = validateSystem1Draft(draft.system1);
      if (!rawYamlMode && system1Err) {
        setFormErr(system1Err);
        return;
      }
      const briefText = knowledge.briefingText.trim();
      const hasParallelism = Boolean(parallelism && Object.keys(parallelism).length > 0);
      const run = await client.call("runs.start", {
        campaignId: cmp.campaignId,
        live: draft.live,
        ...(Object.keys(resources).length > 0 ? { resources } : {}),
        ...(hasParallelism && parallelism ? { parallelism } : {}),
        ...(draft.requireRemotePush ? { requireRemotePush: true } : {}),
        ...(hasModels && (!rawYamlMode || modelTouched.current) ? { models: modelConfig } : {}),
        ...(readableIds.length > 0 ? { readableCollectionIds: readableIds } : {}),
        ...(knowledge.briefingItemIds.length > 0
          ? { briefingItemIds: knowledge.briefingItemIds }
          : {}),
        ...(briefText ? { briefingText: briefText } : {}),
        ...(parentRunId ? { parentRunId } : {}),
        ...(parentHandoffRef ? { parentHandoffRef } : {}),
        ...(launchDraftId ? { draftId: launchDraftId } : {}),
      });
      saveGenRef.current += 1;
      draftDirtyRef.current = false;
      activeDraftIdRef.current = "";
      setActiveDraftId("");
      window.dispatchEvent(new CustomEvent("thermite:runs-changed"));
      onNavigate(`#/runs/${encodeURIComponent(run.runId)}`);
    });
  };

  const computeReady = !needsDevice || (!compute.loading && poolValidation.ok);
  const repoAuthInvalid = gitAuth.hasRepo && (!gitAuth.urlValid || Boolean(gitAuth.matchError));
  const { canCreate } = evaluateCampaignLaunchGate({
    activeYaml,
    draft,
    guidedAvailable,
    computeReady,
    repoAuthInvalid,
    busy: busy !== null,
    bootstrapInfo,
  });
  const dryErrors = dryRun?.errors ?? [];
  const dryGitWarnings = dryRun?.gitCheck?.warnings ?? [];
  const dryWarnings = useMemo(() => {
    if (!dryRun) return [];
    const gitWarnSet = new Set(dryRun.gitCheck?.warnings ?? []);
    const seen = new Set<string>(gitWarnSet);
    const merged: string[] = [];
    for (const w of dryRun.warnings) {
      if (!seen.has(w)) {
        seen.add(w);
        merged.push(w);
      }
    }
    for (const w of dryRun.runtimeWarnings ?? []) {
      if (!seen.has(w)) {
        seen.add(w);
        merged.push(w);
      }
    }
    return merged;
  }, [dryRun]);
  const totalDryWarnings = dryWarnings.length + dryGitWarnings.length;
  const dryReadinessIssues = dryRun?.readiness?.issues ?? [];
  const dryStatus: { tone: M.StatusTone; label: string } =
    busy === "dry"
      ? { tone: "working", label: "Checking..." }
      : !dryRun
        ? { tone: "none", label: "Not run" }
        : !dryRun.valid || dryErrors.length > 0
          ? { tone: "wrong", label: "Invalid" }
          : dryRun.modelCheck && !dryRun.modelCheck.ok
            ? { tone: "wrong", label: "Model error" }
            : dryRun.gitCheck && !dryRun.gitCheck.ok
              ? { tone: "wrong", label: "Git auth error" }
              : dryReadinessIssues.length > 0
                ? {
                    tone: "needs",
                    label: `${dryReadinessIssues.length} readiness ${dryReadinessIssues.length === 1 ? "issue" : "issues"}`,
                  }
                : totalDryWarnings === 0
                  ? { tone: "good", label: "Verified" }
                  : {
                      tone: "needs",
                      label: `${totalDryWarnings} warning${totalDryWarnings === 1 ? "" : "s"}`,
                    };

  const hasNamedYamlDraft = Boolean(draft.name.trim() && activeYaml.trim());
  const guidedDryStatus: { tone: M.StatusTone; label: string } =
    blockedForAssistantSetup &&
    hasNamedYamlDraft &&
    dryStatus.tone !== "working" &&
    dryStatus.tone !== "wrong"
      ? { tone: "needs", label: bootstrapInfo.statusLabel || "Setup incomplete" }
      : legacyTeacherBootstrap &&
          (dryStatus.tone === "good" || (dryStatus.tone === "none" && hasNamedYamlDraft))
        ? { tone: "needs", label: "Teacher bootstrap" }
        : dryStatus;

  const kbSelectedCount =
    knowledge.readableCollectionIds.length +
    knowledge.briefingItemIds.length +
    (knowledge.briefingText.trim() ? 1 : 0);

  const modeDisplayLabel =
    draft.mode === "goal" ? "Goal" : draft.mode === "research" ? "Research" : "Hill-Climb";

  const attachedMachineNames = Api.getMachineAllocations(allocation).map(
    (a) => machineNameById.get(a.machineId) ?? a.machineId,
  );
  const guidedDraftReady = Boolean(draft.name.trim() && activeYaml.trim());

  const requestedTemplateLoadKey = initialQuery.templateId
    ? buildTemplateLoadKey(initialQuery.path, initialQuery.templateId, initialQuery.repoUrl)
    : "";
  const pendingTemplateLoad = Boolean(
    initialQuery.templateId &&
      selectedTemplateDetail?.id !== initialQuery.templateId &&
      failedQueryTemplateKey !== requestedTemplateLoadKey,
  );
  const effectiveGuidedTemplate = pendingTemplateLoad ? null : selectedTemplateDetail;
  const effectiveInitialPrompt = !pendingTemplateLoad
    ? pendingGuidedPrompt || initialQuery.prompt || undefined
    : undefined;

  const guidedCampaignContext: PluginGuidedCampaignContext = {
    entry: guidedEntry,
    template: effectiveGuidedTemplate,
    blankMode: selectedBlankMode,
    ...(effectiveInitialPrompt ? { initialPrompt: effectiveInitialPrompt } : {}),
    draftId: activeDraftId || null,
    ...(guidedSessionId ? { guidedSessionId } : {}),
    ...(guidedScopeId ? { guidedScopeId } : {}),
    draftSaveStatus,
    ...(draftUpdatedAt ? { draftUpdatedAt } : {}),
    draftYaml: activeYaml,
    draftName: draft.name,
    draftMode: draft.mode,
    draftDevice: draft.device,
    draftRepoUrl: draft.repoUrl,
    draftGitCredentialChoice: gitAuthChoice,
    dryRun,
    dryRunBusy: busy === "dry",
    machines: compute.data?.machines ?? [],
    providers,
    gitCredentials,
    lastPatchSummary,
    onBindGuidedSession: ({ sessionId, scopeId }) => {
      if (launchedDraftInfoRef.current || pendingDraftHydrationRef.current) return;
      setGuidedSessionId(sessionId);
      setGuidedScopeId(scopeId);
      draftDirtyRef.current = true;
      void persistActiveDraftNow({ guidedSessionId: sessionId, guidedScopeId: scopeId });
    },
    onChangeRepoUrl: (repoUrl) => patchDraft({ repoUrl }),
    onChangeGitCredentialChoice: (choice) => {
      draftDirtyRef.current = true;
      setGitAuthChoice(choice);
      setDryRun(null);
    },
    onApplyDraftPatch: (patch) => {
      draftDirtyRef.current = true;
      const next = onApplyGuidedDraftPatch(patch);
      void persistActiveDraftNow({
        yaml: next.yaml,
        name: next.draft.name,
        mode: next.draft.mode,
        device: next.draft.device,
        repoUrl: next.draft.repoUrl,
        allocation: next.allocation,
        parallelism: next.parallelism,
        extensions: next.extensions,
        rawYamlMode: next.rawYamlMode,
        gitAuthChoice: next.gitAuthChoice,
        summaryNote: next.summaryNote,
      });
    },
    onRunDryRun: onDry,
    onOpenManual: onSwitchToManualFromGuided,
    onBackToPaths,
  };

  useEffect(() => {
    publishCampaignSetupView({
      step,
      ...(step === "guided" ? { entry: guidedEntry } : {}),
      ...(selectedTemplateDetail
        ? { templateId: selectedTemplateDetail.id, templateName: selectedTemplateDetail.name }
        : {}),
      ...(selectedBlankMode ? { blankMode: selectedBlankMode } : {}),
      ...(draft.name.trim() ? { draftName: draft.name.trim() } : {}),
      draftMode: draft.mode,
      ...(needsDevice && draft.device ? { draftDevice: draft.device } : {}),
      ...(effectiveRepoUrl ? { draftRepoUrl: effectiveRepoUrl } : {}),
      dryRunStatus: dryStatus.label,
      ...(dryRun ? { dryRunValid: dryRun.valid } : {}),
    });
  }, [
    step,
    guidedEntry,
    selectedTemplateDetail,
    selectedBlankMode,
    draft.name,
    draft.mode,
    draft.device,
    needsDevice,
    effectiveRepoUrl,
    dryStatus.label,
    dryRun,
  ]);

  useEffect(() => () => publishCampaignSetupView(undefined), []);

  // =========================================================================
  // STEP 1: Pick Your Path (Path 2 & Path 3 open the Template Picker Modal)
  // =========================================================================
  if (step === "pick" && guidedAvailable) {
    const modalForGuided = step1ModalTarget === "template-guided";
    return (
      <M.Workbench>
        <M.WorkbenchBar
          crumbs={[{ label: "Campaigns", href: "#/campaigns" }]}
          title="New campaign"
          meta="Step 1 of 2 · Choose setup path"
        />

        <NewCampaignTemplateModal
          open={step1ModalTarget !== null}
          onOpenChange={(open) => {
            if (!open) setStep1ModalTarget(null);
          }}
          client={client}
          title={
            modalForGuided
              ? `Pick a template to customize with ${guidedName}`
              : "Pick a template or start blank"
          }
          description={
            modalForGuided
              ? `Your template loads into the live draft so ${guidedName} can inspect your repo and adapt it interactively.`
              : "Opens directly in the full manual editor with honest launch defaults."
          }
          actionLabel={modalForGuided ? `Customize with ${guidedName}` : "Configure manually"}
          blankActionLabel={modalForGuided ? `Start blank with ${guidedName}` : "Start blank"}
          showRawYamlAction={!modalForGuided}
          onStartRawYaml={() => {
            setStep1ModalTarget(null);
            onStartRawYamlManual();
          }}
          onSelectTemplate={(tpl) => {
            setStep1ModalTarget(null);
            onSelectTemplate(tpl, modalForGuided ? "guided" : "manual");
          }}
          onStartBlank={(mode) => {
            setStep1ModalTarget(null);
            onStartBlank(mode, modalForGuided ? "guided" : "manual");
          }}
        />

        <main
          data-testid="new-campaign-step-1"
          data-mg-surface="pane"
          className="min-h-0 flex-1 overflow-y-auto bg-background"
        >
          <div className="mx-auto flex w-full max-w-[1060px] flex-col gap-6 px-4 py-8 sm:px-6 sm:py-10">
            {savedDrafts.length > 0 && (
              <section
                aria-label="Continue a draft"
                data-testid="new-campaign-continue-drafts"
                className="flex flex-col gap-2.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-baseline gap-2">
                    <h2 className="text-xs font-semibold uppercase tracking-wide text-soft">
                      Continue a draft
                    </h2>
                    <span className="font-mono text-[11px] text-quiet tabular-nums">
                      {savedDrafts.length} in progress
                    </span>
                  </div>
                  {savedDrafts.length > 3 && (
                    <P.Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      onClick={() => setShowAllDrafts((v) => !v)}
                      className="h-6 px-2 text-xs text-soft hover:text-foreground"
                    >
                      {showAllDrafts ? "Show recent 3" : `Show all (${savedDrafts.length})`}
                    </P.Button>
                  )}
                </div>

                <div className="flex flex-col gap-2">
                  {(showAllDrafts ? savedDrafts : savedDrafts.slice(0, 3)).map((d) => {
                    const modeLbl =
                      d.mode === "goal"
                        ? "Goal"
                        : d.mode === "research"
                          ? "Research"
                          : "Hill-Climb";
                    const isGuidedDraft = d.entry !== "manual";
                    return (
                      <div
                        key={d.draftId}
                        data-testid={`saved-draft-card-${d.draftId}`}
                        className="flex flex-col gap-2.5 rounded-md border border-border bg-card px-3.5 py-2.5 transition-colors hover:border-brand-accent/60 sm:flex-row sm:items-center sm:justify-between"
                      >
                        <div className="flex min-w-0 flex-1 items-start gap-2.5 sm:items-center">
                          <span className="inline-flex size-7 shrink-0 items-center justify-center rounded-sm border border-border bg-sidebar">
                            {isGuidedDraft ? (
                              (guidedSlot?.iconNode ?? (
                                <MessageSquareIcon
                                  className="size-3.5 text-brand-accent"
                                  aria-hidden="true"
                                />
                              ))
                            ) : (
                              <SlidersHorizontalIcon
                                className="size-3.5 text-soft"
                                aria-hidden="true"
                              />
                            )}
                          </span>
                          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="truncate font-mono text-xs font-semibold text-foreground">
                                {d.name || "Untitled draft"}
                              </span>
                              <P.Badge variant="secondary" className="text-[10px]">
                                {modeLbl}
                              </P.Badge>
                              <P.Badge
                                variant="outline"
                                className="font-mono text-[10px] text-soft"
                              >
                                {isGuidedDraft ? `${guidedName} guided` : "Manual"}
                              </P.Badge>
                              {d.device && d.mode !== "research" && (
                                <P.Badge
                                  variant="outline"
                                  className="font-mono text-[10px] text-quiet"
                                >
                                  {d.device}
                                </P.Badge>
                              )}
                            </div>
                            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-quiet">
                              <span className="inline-flex items-center gap-1 font-mono tabular-nums">
                                <ClockIcon className="size-3 shrink-0" aria-hidden="true" />
                                Saved {formatDraftAge(d.updatedAt)}
                              </span>
                              {d.summaryNote && (
                                <span className="truncate text-soft">· {d.summaryNote}</span>
                              )}
                            </div>
                          </div>
                        </div>

                        <div className="flex shrink-0 items-center justify-end gap-1.5">
                          <P.Button
                            type="button"
                            size="xs"
                            variant="outline"
                            data-testid={`resume-draft-btn-${d.draftId}`}
                            onClick={() => onResumeDraft(d)}
                            className="h-8 flex-1 gap-1.5 bg-background font-semibold text-brand-accent hover:border-brand-accent hover:text-brand-accent sm:h-7 sm:flex-initial"
                          >
                            <span>Resume</span>
                            <ArrowRightIcon className="size-3" aria-hidden="true" />
                          </P.Button>
                          <P.Button
                            type="button"
                            size="icon-xs"
                            variant="ghost"
                            disabled={deletingDraftId === d.draftId}
                            aria-label={`Delete draft ${d.name || d.draftId}`}
                            data-testid={`delete-draft-btn-${d.draftId}`}
                            onClick={() => void onDeleteSavedDraft(d.draftId)}
                            className="size-8 text-quiet hover:text-wrong sm:size-7"
                          >
                            <Trash2Icon className="size-3.5" aria-hidden="true" />
                          </P.Button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>
            )}

            <div className="flex flex-col gap-1">
              <h2 className="text-base font-semibold tracking-tight text-foreground">
                {savedDrafts.length > 0
                  ? "Or start a new campaign"
                  : "How would you like to set up this campaign?"}
              </h2>
              <p className="text-xs text-quiet">
                Pick a path below — you can switch between guided setup and the full manual editor
                at any time without losing your draft.
              </p>
            </div>

            <div className="grid grid-cols-1 gap-3.5 lg:grid-cols-3">
              {/* Path 1: Guided Setup */}
              <button
                type="button"
                data-testid="new-campaign-path-guided"
                onClick={onEnterGuided}
                className="group flex min-w-0 cursor-pointer flex-col gap-3 rounded-md border border-border bg-card p-4 text-left outline-none transition-colors hover:border-brand-accent hover:bg-muted/30 focus-visible:ring-2 focus-visible:ring-ring"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex size-8 items-center justify-center rounded-sm border border-border bg-sidebar">
                    {guidedSlot?.iconNode ?? (
                      <MessageSquareIcon className="size-4 text-brand-accent" aria-hidden="true" />
                    )}
                  </span>
                  <span className="font-mono text-[11px] text-quiet">Guided · 1 click</span>
                </div>
                <div className="flex flex-1 flex-col gap-1">
                  <span className="text-sm font-semibold text-foreground">
                    {guidedName} guided setup
                  </span>
                  <p className="text-xs leading-relaxed text-soft">
                    Describe your goal, repo, or paper. {guidedName} inspects your repository and
                    lab hardware, picks the right mode, drafts{" "}
                    <span className="font-mono text-[11px]">thermite.yaml</span>, and verifies
                    preflight.
                  </p>
                </div>
                {!guidedReady && guidedSlot?.statusNote ? (
                  <div className="flex items-center gap-1.5 border-t border-border pt-2.5 text-[11.5px] text-needs">
                    <M.Dot tone="needs" className="size-1.5" />
                    <span className="truncate">{guidedSlot.statusNote}</span>
                  </div>
                ) : (
                  <div className="flex items-center justify-between border-t border-border pt-2.5 text-xs font-semibold text-brand-accent group-hover:underline">
                    <span>Start with {guidedName}</span>
                    <span aria-hidden="true">→</span>
                  </div>
                )}
              </button>

              {/* Path 2: Template + Guided Setup */}
              <button
                type="button"
                data-testid="new-campaign-path-template-guided"
                onClick={() => setStep1ModalTarget("template-guided")}
                className="group flex min-w-0 cursor-pointer flex-col gap-3 rounded-md border border-border bg-card p-4 text-left outline-none transition-colors hover:border-brand-accent hover:bg-muted/30 focus-visible:ring-2 focus-visible:ring-ring"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5">
                    <span className="inline-flex size-8 items-center justify-center rounded-sm border border-border bg-sidebar">
                      <LayoutGridIcon className="size-4 text-soft" aria-hidden="true" />
                    </span>
                    <span className="text-xs font-medium text-quiet">+</span>
                    <span className="inline-flex size-8 items-center justify-center rounded-sm border border-border bg-sidebar">
                      {guidedSlot?.iconNode ?? (
                        <MessageSquareIcon
                          className="size-4 text-brand-accent"
                          aria-hidden="true"
                        />
                      )}
                    </span>
                  </span>
                  <span className="font-mono text-[11px] text-quiet">Template + AI</span>
                </div>
                <div className="flex flex-1 flex-col gap-1">
                  <span className="text-sm font-semibold text-foreground">
                    Template + {guidedName} setup
                  </span>
                  <p className="text-xs leading-relaxed text-soft">
                    Start from a proven starter template and let {guidedName} tailor build commands,
                    goals or metrics, container runtime, and compute allocation to your repo.
                  </p>
                </div>
                {!guidedReady && guidedSlot?.statusNote ? (
                  <div className="flex items-center gap-1.5 border-t border-border pt-2.5 text-[11.5px] text-needs">
                    <M.Dot tone="needs" className="size-1.5" />
                    <span className="truncate">{guidedSlot.statusNote}</span>
                  </div>
                ) : (
                  <div className="flex items-center justify-between border-t border-border pt-2.5 text-xs font-semibold text-soft group-hover:text-foreground">
                    <span>Choose a template</span>
                    <span aria-hidden="true">→</span>
                  </div>
                )}
              </button>

              {/* Path 3: Template / Full Manual */}
              <button
                type="button"
                data-testid="new-campaign-path-manual"
                onClick={() => setStep1ModalTarget("manual")}
                className="group flex min-w-0 cursor-pointer flex-col gap-3 rounded-md border border-border bg-card p-4 text-left outline-none transition-colors hover:border-brand-accent hover:bg-muted/30 focus-visible:ring-2 focus-visible:ring-ring"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex size-8 items-center justify-center rounded-sm border border-border bg-sidebar">
                    <SlidersHorizontalIcon className="size-4 text-soft" aria-hidden="true" />
                  </span>
                  <span className="font-mono text-[11px] text-quiet">Go it alone</span>
                </div>
                <div className="flex flex-1 flex-col gap-1">
                  <span className="text-sm font-semibold text-foreground">
                    Template · full manual setup
                  </span>
                  <p className="text-xs leading-relaxed text-soft">
                    Pick a starter template, start blank, or paste{" "}
                    <span className="font-mono text-[11px]">thermite.yaml</span> directly. Full
                    control over commands, compute pools, and models with no AI setup step.
                  </p>
                </div>
                <div className="flex items-center justify-between border-t border-border pt-2.5 text-xs font-semibold text-soft group-hover:text-foreground">
                  <span>Choose template or blank</span>
                  <span aria-hidden="true">→</span>
                </div>
              </button>
            </div>
          </div>
        </main>
      </M.Workbench>
    );
  }

  // =========================================================================
  // STEP 2A / 2B: Guided Split Studio (Left: campaign.guided · Right: Live Draft)
  // =========================================================================
  if (step === "guided" && guidedSlot) {
    return (
      <M.Workbench>
        <M.WorkbenchBar
          crumbs={[{ label: "Campaigns", href: "#/campaigns" }]}
          title="New campaign"
          meta={
            <span className="inline-flex flex-wrap items-center gap-2">
              <span>
                {guidedEntry === "template_guided" && selectedTemplateLabel
                  ? `${guidedName} · ${selectedTemplateLabel}`
                  : `Step 2 of 2 · ${guidedName} guided`}
              </span>
              {draftSaveStatus !== "idle" && (
                <span
                  data-testid="draft-save-indicator"
                  className="inline-flex items-center gap-1 font-mono text-[11px] text-quiet"
                >
                  <M.Dot
                    tone={draftSaveStatus === "saving" ? "working" : "good"}
                    className="size-1.5"
                  />
                  {draftSaveStatus === "saving"
                    ? "Saving draft…"
                    : `Saved · ${formatDraftAge(draftUpdatedAt)}`}
                </span>
              )}
            </span>
          }
          actions={
            <>
              <M.Act
                look="plain"
                icon={ArrowLeftIcon}
                disabled={busy !== null}
                data-testid="campaigns-back-to-paths-btn"
                onClick={onBackToPaths}
              >
                Change path
              </M.Act>
              {guidedEntry === "template_guided" && (
                <M.Act
                  disabled={busy !== null}
                  data-testid="campaigns-change-template-btn"
                  onClick={onOpenTemplatePicker}
                >
                  <LayoutGridIcon className="size-3.5" aria-hidden="true" />
                  <span>Template…</span>
                </M.Act>
              )}
              <M.Act
                disabled={busy !== null}
                icon={SlidersHorizontalIcon}
                data-testid="campaigns-open-manual-btn"
                onClick={onSwitchToManualFromGuided}
              >
                Edit manually
              </M.Act>
            </>
          }
        />

        <NewCampaignTemplateModal
          open={templatePickerOpen}
          onOpenChange={setTemplatePickerOpen}
          client={client}
          actionLabel={`Customize with ${guidedName}`}
          blankActionLabel={`Start with ${guidedName}`}
          onStartBlank={(mode) => onStartBlank(mode, "guided")}
          onSelectTemplate={(tpl) => onSelectTemplate(tpl, "guided")}
        />

        {launchedDraftInfo && (
          <div className="flex-none border-b border-border bg-background px-4 py-3">
            <LaunchedDraftBanner
              info={launchedDraftInfo}
              onNavigate={onNavigate}
              onStartNew={onBackToPaths}
            />
          </div>
        )}
        {missingDraftId && (
          <div className="flex-none border-b border-border bg-background px-4 py-3">
            <M.Callout
              tone="needs"
              eyebrow="Draft unavailable"
              data-testid="missing-draft-banner"
              action={
                <M.Act
                  type="button"
                  look="plain"
                  onClick={onBackToPaths}
                  className="h-7 px-2.5 text-xs"
                >
                  Start new campaign
                </M.Act>
              }
            >
              <p className="text-xs text-needs">
                Draft <span className="font-mono">{missingDraftId}</span> was not found or was
                deleted.
              </p>
            </M.Callout>
          </div>
        )}

        {/* Mobile Chat / Draft switcher */}
        <div
          data-testid="guided-mobile-switcher"
          className="flex flex-none items-center justify-between gap-2 border-b border-border bg-surface-header px-3 py-2 lg:hidden"
        >
          <M.Segmented
            small
            label="Setup view"
            chosen={guidedMobileTab}
            onChoose={(v) => setGuidedMobileTab(v as "chat" | "draft")}
            options={[
              { value: "chat", label: "Chat" },
              { value: "draft", label: "Draft" },
            ]}
          />
          {guidedMobileTab === "chat" && guidedDraftReady ? (
            <M.Act
              look="main"
              type="button"
              icon={PlayIcon}
              disabled={!canCreate}
              data-testid="guided-mobile-review-btn"
              onClick={() => {
                setGuidedMobileTab("draft");
              }}
              className="h-7 shrink-0 px-2.5 text-xs"
            >
              Review &amp; launch
            </M.Act>
          ) : (
            <span className="shrink-0">
              <M.Status tone={dryStatus.tone}>{dryStatus.label}</M.Status>
            </span>
          )}
        </div>

        <main
          data-testid="campaigns-guided-studio"
          data-mg-surface="pane"
          className="grid min-h-0 flex-1 grid-cols-1 overflow-hidden bg-background lg:grid-cols-[minmax(0,1.25fr)_minmax(0,0.95fr)]"
        >
          {/* Left Pane: campaign.guided plugin slot */}
          <div
            className={`min-h-0 min-w-0 flex-col overflow-hidden lg:flex lg:border-r lg:border-border ${
              guidedMobileTab === "chat" ? "flex" : "hidden"
            }`}
          >
            {pendingDraftHydration ? (
              <div
                data-testid="guided-draft-loading"
                className="flex flex-1 items-center justify-center p-6 text-xs text-quiet"
              >
                Loading draft…
              </div>
            ) : (
              <PluginErrorBoundary
                pluginName={guidedSlot.pluginName}
                fallback={
                  <div className="flex flex-1 flex-col items-start justify-center gap-3 p-6">
                    <p className="text-sm text-soft">
                      Guided setup is temporarily unavailable. Your draft is preserved.
                    </p>
                    <M.Act look="main" onClick={onSwitchToManualFromGuided}>
                      Continue in manual editor
                    </M.Act>
                  </div>
                }
              >
                {guidedSlot.render({
                  client,
                  pluginId: guidedSlot.id,
                  navigate: onNavigate,
                  guidedCampaignContext,
                })}
              </PluginErrorBoundary>
            )}
          </div>

          {/* Right Pane: Core-owned Live Draft, YAML, Compute/Models & Preflight */}
          <aside
            data-testid="guided-live-draft-pane"
            className={`min-h-0 min-w-0 flex-col overflow-y-auto bg-surface-header/40 lg:flex ${
              guidedMobileTab === "draft" ? "flex" : "hidden"
            }`}
          >
            <form onSubmit={onSubmit} className="flex flex-1 flex-col gap-4 p-4 sm:p-5">
              <div className="flex flex-col gap-3 rounded-md border border-border bg-card p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <strong className="text-sm font-semibold text-foreground">Live Draft</strong>
                    <P.Badge variant="secondary" className="text-[10.5px]">
                      {modeDisplayLabel}
                    </P.Badge>
                    {needsDevice && (
                      <P.Badge variant="outline" className="font-mono text-[10.5px]">
                        {draft.device}
                      </P.Badge>
                    )}
                  </div>
                  <M.Status tone={guidedDryStatus.tone}>{guidedDryStatus.label}</M.Status>
                </div>

                {lastPatchSummary && (
                  <div
                    data-testid="guided-draft-patch-note"
                    className="flex items-center gap-2 rounded-sm border border-good-edge bg-good-tint/40 px-2.5 py-1.5 text-xs text-foreground"
                  >
                    <M.Dot tone="good" className="size-1.5 shrink-0" />
                    <span className="min-w-0 truncate">
                      <strong className="font-medium">{guidedName}:</strong> {lastPatchSummary}
                    </span>
                  </div>
                )}

                {guidedDraftReady ? (
                  <div className="grid grid-cols-1 gap-2 border-t border-border pt-3 text-xs sm:grid-cols-2">
                    <div className="flex flex-col gap-0.5">
                      <span className="text-[11px] text-quiet">Campaign name</span>
                      <span className="truncate font-mono font-semibold text-foreground">
                        {draft.name}
                      </span>
                    </div>
                    <div className="flex flex-col gap-0.5">
                      <span className="text-[11px] text-quiet">Repository</span>
                      <span className="truncate font-mono text-soft">
                        {effectiveRepoUrl || "Auto Internal Repo"}
                      </span>
                    </div>
                    <div className="flex flex-col gap-0.5">
                      <span className="text-[11px] text-quiet">Compute pool</span>
                      <span className="truncate font-mono text-soft">
                        {!needsDevice
                          ? "Runs on Control"
                          : attachedMachineNames.length > 0
                            ? attachedMachineNames.join(", ")
                            : "No matching online machine"}
                      </span>
                    </div>
                    <div className="flex flex-col gap-0.5">
                      <span className="text-[11px] text-quiet">
                        {draft.mode === "goal"
                          ? "Goals"
                          : draft.mode === "research"
                            ? "Questions"
                            : "Primary metric"}
                      </span>
                      <span className="truncate font-mono text-soft">
                        {draft.mode === "goal"
                          ? `${draft.goals.length} milestone${draft.goals.length === 1 ? "" : "s"}`
                          : draft.mode === "research"
                            ? `${draft.researchQuestions.length} question${draft.researchQuestions.length === 1 ? "" : "s"}`
                            : `${draft.metric || "time_ms"} (${draft.direction})`}
                      </span>
                    </div>
                    {parentRunId && (
                      <div className="flex flex-col gap-0.5 sm:col-span-2">
                        <span className="text-[11px] text-quiet">Chained from run</span>
                        <span className="truncate font-mono text-soft">
                          {parentRunId}
                          {parentHandoffRef ? ` · ${parentHandoffRef}` : ""}
                        </span>
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="rounded-sm border border-dashed border-border bg-sidebar/40 px-3.5 py-4 text-xs text-quiet">
                    Chat with {guidedName} on the left to draft your campaign. As soon as{" "}
                    {guidedName} proposes a verified setup, your{" "}
                    <span className="font-mono text-foreground">thermite.yaml</span>, matched
                    machines, and preflight dry-run appear here live.
                  </div>
                )}

                {effectiveRepoUrl && (
                  <GitPreflightStatusBanner
                    repoUrl={effectiveRepoUrl}
                    authState={gitAuth}
                    gitCheck={dryRun?.gitCheck ?? autoGitCheck}
                    probing={autoGitProbing}
                    onUseInternalRepo={() => {
                      patchDraft({ repoUrl: "", requireRemotePush: false });
                      setAutoGitCheck(null);
                    }}
                  />
                )}
              </div>

              {guidedDraftReady && (
                <>
                  <div className="overflow-hidden rounded-md border border-border bg-card">
                    <div className="flex items-center justify-between gap-2 border-b border-border bg-surface-header px-3.5 py-2">
                      <strong className="font-mono text-xs font-semibold text-foreground">
                        thermite.yaml
                      </strong>
                      <P.Button
                        type="button"
                        size="xs"
                        variant="outline"
                        onClick={onCopyYaml}
                        className="h-6 gap-1.5 px-2 text-xs"
                      >
                        {copiedYaml ? (
                          <>
                            <CheckIcon className="size-3 text-good" aria-hidden="true" />
                            Copied
                          </>
                        ) : (
                          <>
                            <CopyIcon className="size-3" aria-hidden="true" />
                            Copy
                          </>
                        )}
                      </P.Button>
                    </div>
                    <pre className="m-0 max-h-[260px] overflow-auto bg-sidebar/40 px-3.5 py-3 font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap break-words text-foreground">
                      {activeYaml}
                    </pre>
                  </div>

                  <div className="rounded-md border border-border bg-card px-4 py-1">
                    <M.Fold
                      title={`Compute & models (${
                        !needsDevice
                          ? "Control"
                          : attachedMachineNames.length > 0
                            ? `${attachedMachineNames.length} machine${attachedMachineNames.length === 1 ? "" : "s"}`
                            : "Unmatched"
                      })`}
                    >
                      <div className="flex flex-col gap-4 pb-3">
                        <MP.ModelPicker
                          providers={providers}
                          catalog={catalog}
                          value={modelConfig}
                          onChange={onModelChange}
                          teacherIntervalMs={draft.teacherIntervalMs}
                          onTeacherIntervalMsChange={(teacherIntervalMs) =>
                            patchDraft({ teacherIntervalMs })
                          }
                          disabled={busy !== null}
                          statusLabel={
                            providers.some((p) => p.enabled)
                              ? isDefaultModel(modelConfig, providers, catalog)
                                ? "Workspace default"
                                : "Custom override"
                              : undefined
                          }
                        />
                        {needsDevice && (
                          <ResourceAllocationPicker
                            multiMachine
                            mode={draft.mode}
                            targetDevice={draft.device}
                            machines={compute.data?.machines ?? []}
                            fallbackDevices={compute.data?.localHost?.host?.devices}
                            runs={runs.data ?? []}
                            value={allocation}
                            onChange={onAllocationChange}
                            pools={allocation.pools}
                            onPoolsChange={onPoolsChange}
                            parallelism={parallelism}
                            onParallelismChange={onParallelismChange}
                            disabled={busy !== null}
                            validationError={poolValidationError}
                          />
                        )}
                      </div>
                    </M.Fold>
                  </div>
                </>
              )}

              <div className="flex flex-col gap-3 rounded-md border border-border bg-card p-4">
                <div className="flex items-center justify-between gap-2">
                  <strong className="text-xs font-semibold text-foreground">
                    Preflight Dry Run
                  </strong>
                  <M.Status tone={guidedDryStatus.tone}>{guidedDryStatus.label}</M.Status>
                </div>

                {dryRun && (
                  <ul className="flex flex-col gap-1.5 border-t border-border pt-2.5 text-xs">
                    <li className="flex items-start gap-2">
                      <M.Dot
                        tone={dryRun.valid && dryErrors.length === 0 ? "good" : "wrong"}
                        className="mt-1 size-1.5 shrink-0"
                      />
                      <span className="min-w-0 text-foreground">
                        {dryRun.valid && dryErrors.length === 0
                          ? "Manifest valid"
                          : "Manifest invalid"}{" "}
                        <span className="font-mono text-quiet">({dryRun.mode})</span>
                      </span>
                    </li>
                    <li className="flex items-start gap-2">
                      <M.Dot
                        tone={
                          (dryRun.modeRequirements?.devicePolicy ?? modeReqs.devicePolicy) ===
                          "none"
                            ? "good"
                            : dryRun.matchedMachines.length > 0
                              ? "good"
                              : "needs"
                        }
                        className="mt-1 size-1.5 shrink-0"
                      />
                      <span className="min-w-0 text-soft">
                        {(dryRun.modeRequirements?.devicePolicy ?? modeReqs.devicePolicy) ===
                        "none" ? (
                          "No runner required — executes on Control"
                        ) : dryRun.matchedMachines.length > 0 ? (
                          <>
                            Matched{" "}
                            <span className="font-mono text-foreground">
                              {dryRun.matchedMachines
                                .map((mid) => machineNameById.get(mid) ?? mid)
                                .join(", ")}
                            </span>
                          </>
                        ) : (
                          "No online machines match target device"
                        )}
                      </span>
                    </li>
                    {dryRun.gitCheck && <DryRunGitCheckItems gitCheck={dryRun.gitCheck} />}
                    {dryErrors.map((err) => (
                      <li key={err} className="flex items-start gap-2">
                        <M.Dot tone="wrong" className="mt-1 size-1.5 shrink-0" />
                        <span className="min-w-0 text-wrong">{err}</span>
                      </li>
                    ))}
                    {dryWarnings.map((w) => (
                      <li key={w} className="flex items-start gap-2">
                        <M.Dot tone="needs" className="mt-1 size-1.5 shrink-0" />
                        <span className="min-w-0 text-needs">{w}</span>
                      </li>
                    ))}
                  </ul>
                )}

                {blockedForAssistantSetup &&
                  guidedDraftReady &&
                  renderIncompleteSetupCallout(
                    "guided-setup-incomplete-notice",
                    "btn-ask-guided-finish-setup",
                    `Finish setup with ${guidedName}`,
                    `Ask ${guidedName} to finish setup`,
                    false,
                  )}

                {poolValidationError && (
                  <M.Callout tone="wrong" className="px-3 py-2">
                    <span className="text-xs text-wrong">{poolValidationError}</span>
                  </M.Callout>
                )}
                {formErr && <M.Wrong said={formErr} />}

                <div className="flex flex-wrap gap-2 pt-1">
                  <M.Act
                    type="button"
                    disabled={
                      busy !== null || !guidedDraftReady || (gitAuth.hasRepo && !gitAuth.urlValid)
                    }
                    onClick={onDry}
                    className="flex-1"
                  >
                    {busy === "dry" ? "Checking..." : "Dry-run check"}
                  </M.Act>
                  <M.Act
                    look="main"
                    type="submit"
                    icon={PlayIcon}
                    disabled={!canCreate}
                    data-testid="guided-launch-campaign-btn"
                    className="flex-1"
                  >
                    {busy === "create" ? "Launching..." : "Launch campaign"}
                  </M.Act>
                </div>
              </div>
            </form>
          </aside>
        </main>
      </M.Workbench>
    );
  }

  // =========================================================================
  // STEP 2C: Full Manual Workbench ("Go it alone")
  // =========================================================================
  return (
    <M.Workbench>
      <M.WorkbenchBar
        crumbs={[{ label: "Campaigns", href: "#/campaigns" }]}
        title="New campaign"
        meta={
          <span className="inline-flex flex-wrap items-center gap-2">
            <span>
              {selectedTemplateLabel
                ? `Manual · ${selectedTemplateLabel}`
                : `Manual · ${modeDisplayLabel}`}
            </span>
            {draftSaveStatus !== "idle" && (
              <span
                data-testid="draft-save-indicator"
                className="inline-flex items-center gap-1 font-mono text-[11px] text-quiet"
              >
                <M.Dot
                  tone={draftSaveStatus === "saving" ? "working" : "good"}
                  className="size-1.5"
                />
                {draftSaveStatus === "saving"
                  ? "Saving draft…"
                  : `Saved · ${formatDraftAge(draftUpdatedAt)}`}
              </span>
            )}
          </span>
        }
        actions={
          <>
            {guidedAvailable && (
              <M.Act
                look="plain"
                icon={ArrowLeftIcon}
                disabled={busy !== null}
                data-testid="campaigns-back-to-paths-btn"
                onClick={onBackToPaths}
              >
                Change path
              </M.Act>
            )}
            {activeDraftId && guidedAvailable && (
              <M.Act
                disabled={busy !== null}
                data-testid="campaigns-return-guided-btn"
                onClick={() => {
                  preserveDraftOnNextRouteRef.current = true;
                  setStep("guided");
                  onNavigate(buildDraftRouteHash(activeDraftId));
                }}
              >
                <span className="inline-flex size-4 items-center justify-center">
                  {guidedSlot?.iconNode ?? (
                    <MessageSquareIcon className="size-3.5" aria-hidden="true" />
                  )}
                </span>
                <span>Resume with {guidedName}</span>
              </M.Act>
            )}
            {onOpenCorner && !activeDraftId && (
              <M.Act
                disabled={busy !== null}
                data-testid="campaigns-ask-guided-btn"
                onClick={onOpenCorner}
              >
                <span className="inline-flex size-4 items-center justify-center">
                  {guidedSlot?.iconNode ?? (
                    <MessageSquareIcon className="size-3.5" aria-hidden="true" />
                  )}
                </span>
                <span>Ask {guidedName}</span>
              </M.Act>
            )}
            <M.Act
              disabled={busy !== null}
              data-testid="campaigns-change-template-btn"
              onClick={onOpenTemplatePicker}
            >
              <LayoutGridIcon className="size-3.5" aria-hidden="true" />
              <span>Template…</span>
            </M.Act>
            <M.Act look="plain" onClick={toggleRawMode}>
              {rawYamlMode ? "Form" : "Raw YAML"}
            </M.Act>
          </>
        }
      />

      <NewCampaignTemplateModal
        open={templatePickerOpen}
        onOpenChange={setTemplatePickerOpen}
        client={client}
        title="Pick a template or start blank"
        description="Opens directly in the full manual editor with honest launch defaults."
        actionLabel="Configure manually"
        blankActionLabel="Start blank"
        showRawYamlAction
        onStartRawYaml={onStartRawYamlManual}
        onStartBlank={(mode) => onStartBlank(mode, "manual")}
        onSelectTemplate={(tpl) => onSelectTemplate(tpl, "manual")}
      />

      <div data-testid="campaigns-create-view" className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex max-w-[1160px] flex-col gap-7 px-4 py-6 sm:px-5">
          {launchedDraftInfo && (
            <LaunchedDraftBanner
              info={launchedDraftInfo}
              onNavigate={onNavigate}
              onStartNew={onBackToPaths}
            />
          )}
          {missingDraftId && (
            <M.Callout
              tone="needs"
              eyebrow="Draft unavailable"
              data-testid="missing-draft-banner"
              action={
                <M.Act
                  type="button"
                  look="plain"
                  onClick={onBackToPaths}
                  className="h-7 px-2.5 text-xs"
                >
                  Start new campaign
                </M.Act>
              }
            >
              <p className="text-xs text-needs">
                Draft <span className="font-mono">{missingDraftId}</span> was not found or was
                deleted.
              </p>
            </M.Callout>
          )}
          {clonedFromRunId && (
            <M.Callout
              tone="info"
              className="px-3.5 py-2"
              action={
                <M.Act
                  type="button"
                  look="text"
                  onClick={() => setClonedFromRunId("")}
                  className="h-auto text-xs"
                >
                  Dismiss
                </M.Act>
              }
            >
              <span className="text-xs text-foreground">
                Cloned configuration from run{" "}
                <strong className="font-mono">{clonedFromRunId}</strong>. Review fields and launch
                as a new run.
              </span>
            </M.Callout>
          )}
          <form
            onSubmit={onSubmit}
            className="grid grid-cols-1 items-start gap-5 xl:grid-cols-[minmax(0,1fr)_360px]"
          >
            {/* Left main form card */}
            <div className="@container flex min-w-0 flex-col gap-5 rounded-md border bg-card p-5">
              {!rawYamlMode ? (
                <>
                  <div className={needsDevice ? "grid grid-cols-1 gap-4 @[540px]:grid-cols-2" : ""}>
                    <div className="flex flex-col gap-1.5">
                      <label
                        htmlFor={`${id}-name`}
                        className="text-xs font-semibold text-foreground"
                      >
                        Campaign name
                      </label>
                      <M.TextInput
                        id={`${id}-name`}
                        required
                        placeholder={
                          draft.mode === "goal"
                            ? "cuda-fp8-gemm"
                            : draft.mode === "research"
                              ? "kv-cache-quant-survey"
                              : "matmul-cpu"
                        }
                        value={draft.name}
                        onChange={(e) => patchDraft({ name: e.target.value })}
                        className="max-w-none text-base sm:text-sm"
                      />
                    </div>
                    {needsDevice && (
                      <div className="flex flex-col gap-1.5">
                        <label
                          htmlFor={`${id}-device`}
                          className="text-xs font-semibold text-foreground"
                        >
                          Target device pool
                        </label>
                        <M.Select
                          id={`${id}-device`}
                          data-testid="select-device-pool"
                          value={draft.device}
                          onChange={(e) => patchDraft({ device: e.target.value })}
                          className="max-w-none [&_select]:text-base sm:[&_select]:text-sm"
                        >
                          {deviceOptions.map((o) => (
                            <P.NativeSelectOption key={o.value} value={o.value}>
                              {o.label}
                            </P.NativeSelectOption>
                          ))}
                        </M.Select>
                      </div>
                    )}
                  </div>

                  <div className="flex flex-col gap-1.5">
                    <label htmlFor={`${id}-repo`} className="text-xs font-semibold text-foreground">
                      Repository URL (optional)
                    </label>
                    <M.TextInput
                      id={`${id}-repo`}
                      placeholder="https://github.com/org/repo (leave blank for managed internal repo)"
                      value={draft.repoUrl}
                      aria-invalid={gitAuth.hasRepo && !gitAuth.urlValid}
                      onChange={(e) => patchDraft({ repoUrl: e.target.value })}
                      className="max-w-none font-mono text-base sm:text-xs"
                    />
                    <CampaignGitAuthRow
                      id={`${id}-git-auth`}
                      authState={gitAuth}
                      credentials={gitCredentials}
                      choice={gitAuthChoice}
                      disabled={busy !== null}
                      onChangeChoice={(next) => {
                        setGitAuthChoice(next);
                        setDryRun(null);
                      }}
                      onNavigate={onNavigate}
                    />
                    <GitPreflightStatusBanner
                      repoUrl={effectiveRepoUrl}
                      authState={gitAuth}
                      gitCheck={dryRun?.gitCheck ?? autoGitCheck}
                      probing={autoGitProbing}
                      onUseInternalRepo={() => {
                        patchDraft({ repoUrl: "", requireRemotePush: false });
                        setAutoGitCheck(null);
                      }}
                    />
                  </div>

                  {needsWall ? (
                    <>
                      <div className="flex flex-col gap-1.5">
                        <label
                          htmlFor={`${id}-objective`}
                          className="text-xs font-semibold text-foreground"
                        >
                          Objective
                        </label>
                        <M.TextArea
                          id={`${id}-objective`}
                          rows={3}
                          placeholder={
                            draft.mode === "goal"
                              ? "Describe the target outcomes and acceptance criteria in plain English (e.g. add FP16 support so the full test suite passes and inference reaches >= 120 tok/s)."
                              : "Describe what to optimize in plain English (e.g. reduce p99 latency of the inference kernel while keeping accuracy within 0.1%)."
                          }
                          value={draft.objective}
                          onChange={(e) => patchDraft({ objective: e.target.value })}
                          className="max-w-none text-base sm:text-sm"
                        />
                      </div>

                      {draft.mode === "goal" && (
                        <>
                          <div className="grid grid-cols-1 gap-3 @[540px]:grid-cols-2">
                            <div className="flex flex-col gap-1.5">
                              <label
                                htmlFor={`${id}-goal-build`}
                                className="text-xs font-semibold text-foreground"
                              >
                                Build command (optional)
                              </label>
                              <M.TextInput
                                id={`${id}-goal-build`}
                                placeholder="cmake --build build -j"
                                value={draft.build}
                                disabled={busy !== null}
                                onChange={(e) => patchDraft({ build: e.target.value })}
                                className="max-w-none font-mono text-base sm:text-xs"
                              />
                            </div>
                            <div className="flex flex-col gap-1.5">
                              <label
                                htmlFor={`${id}-goal-check`}
                                className="text-xs font-semibold text-foreground"
                              >
                                Fast check command (optional)
                              </label>
                              <M.TextInput
                                id={`${id}-goal-check`}
                                placeholder="ctest --test-dir build --output-on-failure"
                                value={draft.check}
                                disabled={busy !== null}
                                onChange={(e) => patchDraft({ check: e.target.value })}
                                className="max-w-none font-mono text-base sm:text-xs"
                              />
                            </div>
                          </div>
                          <GoalListEditor
                            idPrefix={`${id}-goal`}
                            items={draft.goals}
                            disabled={busy !== null}
                            emptyText={
                              guidedAvailable
                                ? `No goals defined yet — add explicit verifiable goals below, or finish setup with ${guidedName}.`
                                : undefined
                            }
                            onChange={(goals) => patchDraft({ goals })}
                          />
                          {!draft.goals.some((g) => g.id.trim() && g.run.trim()) &&
                            !legacyTeacherBootstrap && (
                              <p
                                data-testid="manual-missing-commands-hint"
                                className="text-xs text-quiet"
                              >
                                Add at least one goal milestone to launch manually
                                {onOpenCorner
                                  ? `, or click Ask ${guidedName} above for help.`
                                  : guidedAvailable
                                    ? `, or finish setup with ${guidedName}.`
                                    : ", or enable runtime bootstrap in Advanced to infer goals on launch."}
                              </p>
                            )}
                        </>
                      )}

                      {draft.mode === "hill_climb" && (
                        <>
                          <div className="flex flex-col gap-3 border-t border-border pt-4">
                            <div className="grid grid-cols-1 gap-3 @[540px]:grid-cols-[minmax(0,1fr)_140px]">
                              <div className="flex flex-col gap-1.5">
                                <label
                                  htmlFor={`${id}-hc-metric`}
                                  className="text-xs font-semibold text-foreground"
                                >
                                  Primary metric
                                </label>
                                <M.TextInput
                                  id={`${id}-hc-metric`}
                                  data-testid="input-hc-primary-metric"
                                  placeholder="time_ms"
                                  value={draft.metric}
                                  disabled={busy !== null}
                                  onChange={(e) => patchDraft({ metric: e.target.value })}
                                  className="max-w-none bg-background font-mono text-base sm:text-xs"
                                />
                              </div>
                              <div className="flex flex-col gap-1.5">
                                <label
                                  htmlFor={`${id}-hc-dir`}
                                  className="text-xs font-semibold text-foreground"
                                >
                                  Direction
                                </label>
                                <M.Select
                                  id={`${id}-hc-dir`}
                                  data-testid="select-hc-direction"
                                  value={draft.direction}
                                  disabled={busy !== null}
                                  onChange={(e) =>
                                    patchDraft({
                                      direction: e.target.value as Api.MetricDirection,
                                    })
                                  }
                                  className="max-w-none [&_select]:bg-background [&_select]:text-base sm:[&_select]:text-xs"
                                >
                                  <P.NativeSelectOption value="min">Minimize</P.NativeSelectOption>
                                  <P.NativeSelectOption value="max">Maximize</P.NativeSelectOption>
                                </M.Select>
                              </div>
                            </div>

                            <div className="grid grid-cols-1 gap-3 @[540px]:grid-cols-[minmax(0,1fr)_92px_116px]">
                              <div className="flex flex-col gap-1.5">
                                <label
                                  htmlFor={`${id}-hc-run`}
                                  className="text-xs font-semibold text-foreground"
                                >
                                  Measure / run command
                                </label>
                                <M.TextInput
                                  id={`${id}-hc-run`}
                                  data-testid="input-hc-run"
                                  placeholder="python bench/run_experiment.py --out {out}/result.json"
                                  value={draft.run}
                                  disabled={busy !== null}
                                  onChange={(e) => patchDraft({ run: e.target.value })}
                                  className="max-w-none bg-background font-mono text-base sm:text-xs"
                                />
                              </div>
                              <div className="flex flex-col gap-1.5">
                                <label
                                  htmlFor={`${id}-hc-target-op`}
                                  className="text-xs font-semibold text-foreground"
                                >
                                  Target op
                                </label>
                                <M.Select
                                  id={`${id}-hc-target-op`}
                                  data-testid="select-hc-target-op"
                                  value={draft.scoreTargetOp}
                                  disabled={busy !== null}
                                  onChange={(e) =>
                                    patchDraft({
                                      scoreTargetOp: e.target.value as "" | Api.GuardOp,
                                    })
                                  }
                                  className="max-w-none [&_select]:bg-background [&_select]:font-mono [&_select]:text-base sm:[&_select]:text-xs"
                                >
                                  <P.NativeSelectOption value="">Auto</P.NativeSelectOption>
                                  {GUARD_OPS.map((op) => (
                                    <P.NativeSelectOption key={op} value={op}>
                                      {op}
                                    </P.NativeSelectOption>
                                  ))}
                                </M.Select>
                              </div>
                              <div className="flex flex-col gap-1.5">
                                <label
                                  htmlFor={`${id}-hc-target`}
                                  className="text-xs font-semibold text-foreground"
                                >
                                  Target (opt.)
                                </label>
                                <M.TextInput
                                  id={`${id}-hc-target`}
                                  data-testid="input-hc-target"
                                  inputMode="decimal"
                                  placeholder="None"
                                  value={draft.scoreTarget}
                                  disabled={busy !== null}
                                  onChange={(e) => patchDraft({ scoreTarget: e.target.value })}
                                  className="max-w-none bg-background font-mono text-base sm:text-xs"
                                />
                              </div>
                            </div>
                            {!draft.run.trim() && !legacyTeacherBootstrap && (
                              <p
                                data-testid="manual-missing-commands-hint"
                                className="text-xs text-quiet"
                              >
                                Add a measure/run command to launch manually
                                {onOpenCorner
                                  ? `, or click Ask ${guidedName} above for help.`
                                  : guidedAvailable
                                    ? `, or finish setup with ${guidedName}.`
                                    : ", or enable runtime bootstrap in Advanced to infer commands on launch."}
                              </p>
                            )}
                          </div>

                          <M.Fold title="Advanced evaluation & pacing">
                            <div data-testid="fold-hill-climb-eval" className="flex flex-col gap-4">
                              <CommandsAndScoreFields
                                idPrefix={`${id}-hc-eval`}
                                mode={draft.mode}
                                build={draft.build}
                                run={draft.run}
                                check={draft.check}
                                metric={draft.metric}
                                direction={draft.direction}
                                maxBlocks={draft.maxBlocks}
                                showRun={false}
                                showMetric={false}
                                disabled={busy !== null}
                                onChange={patchDraft}
                              />
                              <P.Separator />
                              <MetricSpecListEditor
                                title="Secondary metrics"
                                hint="Ordered tiebreakers when primary is statistically neutral"
                                items={draft.secondaryMetrics}
                                onChange={(secondaryMetrics) => patchDraft({ secondaryMetrics })}
                                disabled={busy !== null}
                                addLabel="Add secondary"
                              />
                              <GuardMetricListEditor
                                items={draft.guards}
                                onChange={(guards) => patchDraft({ guards })}
                                disabled={busy !== null}
                              />
                              <MetricSpecListEditor
                                title="Informational metrics"
                                hint="Diagnostic telemetry logged for Explorer (zero verdict impact)"
                                items={draft.tertiaryMetrics}
                                onChange={(tertiaryMetrics) => patchDraft({ tertiaryMetrics })}
                                disabled={busy !== null}
                                addLabel="Add informational"
                              />
                              <P.Separator />
                              <div className="flex flex-col gap-1.5">
                                <label
                                  htmlFor={`${id}-hc-max-failed`}
                                  className="text-xs font-semibold text-foreground"
                                >
                                  Stop after N consecutive failed attempts{" "}
                                  <span className="font-mono text-[11px] font-normal text-quiet">
                                    (limits.maxFailedAttempts)
                                  </span>
                                </label>
                                <M.TextInput
                                  id={`${id}-hc-max-failed`}
                                  data-testid="input-hc-max-failed"
                                  type="number"
                                  min="1"
                                  step="1"
                                  placeholder="Off by default"
                                  value={draft.maxFailedAttempts}
                                  disabled={busy !== null}
                                  onChange={(e) =>
                                    patchDraft({ maxFailedAttempts: e.target.value })
                                  }
                                  className="max-w-[220px] font-mono text-base sm:text-xs"
                                />
                                <p className="text-[11px] text-quiet">
                                  No hidden default cap — leaves run open unless explicitly set.
                                </p>
                              </div>
                            </div>
                          </M.Fold>
                        </>
                      )}
                    </>
                  ) : (
                    <>
                      <div className="flex flex-col gap-1.5">
                        <label
                          htmlFor={`${id}-res-objective`}
                          className="text-xs font-semibold text-foreground"
                        >
                          Objective (required)
                        </label>
                        <M.TextArea
                          id={`${id}-res-objective`}
                          data-testid="input-research-objective"
                          rows={3}
                          placeholder="Evaluate sub-quadratic attention variants for 32k+ context on 32 GiB consumer GPUs."
                          value={draft.objective || draft.topic}
                          onChange={(e) =>
                            patchDraft({ objective: e.target.value, topic: e.target.value })
                          }
                          className="max-w-none text-base sm:text-sm"
                        />
                      </div>

                      <div className="flex flex-col gap-1.5">
                        <label
                          htmlFor={`${id}-res-thesis`}
                          className="text-xs font-semibold text-foreground"
                        >
                          Thesis / Hypothesis (optional)
                        </label>
                        <M.TextInput
                          id={`${id}-res-thesis`}
                          data-testid="input-research-thesis"
                          placeholder="Online-tiled block-sparse attention with FP8 KV-cache halves VRAM with <0.5% perplexity drift."
                          value={draft.thesis}
                          onChange={(e) => patchDraft({ thesis: e.target.value })}
                          className="max-w-none text-base sm:text-sm"
                        />
                      </div>

                      <ResearchQuestionsEditor
                        idPrefix={`${id}-rq`}
                        items={draft.researchQuestions}
                        disabled={busy !== null}
                        onChange={(researchQuestions) =>
                          patchDraft({
                            researchQuestions,
                            questions: researchQuestions
                              .map((q) => q.text.trim())
                              .filter(Boolean)
                              .join("\n"),
                          })
                        }
                      />

                      <div className="flex flex-col gap-1.5">
                        <label
                          htmlFor={`${id}-seeds`}
                          className="text-xs font-semibold text-foreground"
                        >
                          Seed URLs (optional, one per line)
                        </label>
                        <M.TextArea
                          id={`${id}-seeds`}
                          rows={2}
                          placeholder="https://example.org/paper"
                          value={draft.seeds}
                          onChange={(e) => patchDraft({ seeds: e.target.value })}
                          className="max-w-none font-mono text-base sm:text-xs"
                        />
                      </div>

                      <M.Fold title="Advanced evaluation & pacing">
                        <ResearchPacingEditor
                          idPrefix={`${id}-res-pacing`}
                          value={draft.research}
                          disabled={busy !== null}
                          onChange={(research) => patchDraft({ research })}
                        />
                      </M.Fold>
                    </>
                  )}
                </>
              ) : (
                <>
                  <div className="grid grid-cols-1 gap-4 @[540px]:grid-cols-2">
                    <div className="flex flex-col gap-1.5">
                      <label
                        htmlFor={`${id}-raw-name`}
                        className="text-xs font-semibold text-foreground"
                      >
                        Campaign name
                      </label>
                      <M.TextInput
                        id={`${id}-raw-name`}
                        required
                        placeholder={
                          draft.mode === "goal"
                            ? "cuda-fp8-gemm"
                            : draft.mode === "research"
                              ? "kv-cache-quant-survey"
                              : "matmul-cpu"
                        }
                        value={draft.name}
                        onChange={(e) => patchDraft({ name: e.target.value })}
                        className="max-w-none text-base sm:text-sm"
                      />
                    </div>
                    <div className="flex flex-col gap-1.5">
                      <label
                        htmlFor={`${id}-raw-repo`}
                        className="text-xs font-semibold text-foreground"
                      >
                        Repository URL (optional)
                      </label>
                      <M.TextInput
                        id={`${id}-raw-repo`}
                        placeholder="https://github.com/org/repo"
                        value={draft.repoUrl}
                        aria-invalid={gitAuth.hasRepo && !gitAuth.urlValid}
                        onChange={(e) => patchDraft({ repoUrl: e.target.value })}
                        className="max-w-none font-mono text-base sm:text-xs"
                      />
                    </div>
                  </div>

                  <CampaignGitAuthRow
                    id={`${id}-raw-git-auth`}
                    authState={gitAuth}
                    credentials={gitCredentials}
                    choice={gitAuthChoice}
                    disabled={busy !== null}
                    onChangeChoice={(next) => {
                      setGitAuthChoice(next);
                      setDryRun(null);
                    }}
                    onNavigate={onNavigate}
                  />
                  <GitPreflightStatusBanner
                    repoUrl={effectiveRepoUrl}
                    authState={gitAuth}
                    gitCheck={dryRun?.gitCheck ?? autoGitCheck}
                    probing={autoGitProbing}
                    onUseInternalRepo={() => {
                      patchDraft({ repoUrl: "", requireRemotePush: false });
                      setAutoGitCheck(null);
                    }}
                  />

                  <div className="flex flex-col gap-1.5">
                    <label
                      htmlFor={`${id}-raw-yaml`}
                      className="text-xs font-semibold text-foreground"
                    >
                      Raw campaign YAML
                    </label>
                    <M.TextArea
                      id={`${id}-raw-yaml`}
                      required
                      rows={14}
                      value={rawYaml}
                      onChange={(e) => {
                        draftDirtyRef.current = true;
                        setRawYaml(e.target.value);
                      }}
                      placeholder="name: matmul-cpu"
                      className="max-w-none font-mono text-base leading-relaxed sm:text-xs"
                    />
                  </div>
                </>
              )}

              <MP.ModelPicker
                providers={providers}
                catalog={catalog}
                value={modelConfig}
                onChange={onModelChange}
                teacherIntervalMs={draft.teacherIntervalMs}
                onTeacherIntervalMsChange={(teacherIntervalMs) => patchDraft({ teacherIntervalMs })}
                disabled={busy !== null}
                statusLabel={
                  providers.some((p) => p.enabled)
                    ? isDefaultModel(modelConfig, providers, catalog)
                      ? "Workspace default"
                      : "Custom override"
                    : undefined
                }
              />

              {!needsDevice ? (
                <M.Callout
                  tone="neutral"
                  data-testid="mode-contract-note"
                  className="px-3.5 py-2.5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span>
                      {modeReqs.description ||
                        "This mode runs directly on Control with no attached compute devices or container runtime."}
                    </span>
                    <span className="inline-flex flex-wrap items-center gap-1.5 font-mono text-[11px] text-quiet">
                      <span className="rounded-sm border border-border px-1.5 py-0.5">
                        devicePolicy: {modeReqs.devicePolicy}
                      </span>
                      <span className="rounded-sm border border-border px-1.5 py-0.5">
                        wallPolicy: {modeReqs.wallPolicy}
                      </span>
                    </span>
                  </div>
                </M.Callout>
              ) : (
                <div ref={computeSectionRef}>
                  <ResourceAllocationPicker
                    multiMachine
                    mode={draft.mode}
                    targetDevice={draft.device}
                    machines={compute.data?.machines ?? []}
                    fallbackDevices={compute.data?.localHost?.host?.devices}
                    runs={runs.data ?? []}
                    value={allocation}
                    onChange={onAllocationChange}
                    pools={allocation.pools}
                    onPoolsChange={onPoolsChange}
                    parallelism={parallelism}
                    onParallelismChange={onParallelismChange}
                    disabled={busy !== null}
                    validationError={poolValidationError}
                  />
                </div>
              )}

              <M.Fold
                title={
                  kbSelectedCount > 0
                    ? `Knowledge & briefing (${kbSelectedCount})`
                    : "Knowledge & briefing"
                }
              >
                <div className="flex flex-col gap-4">
                  <div className="flex flex-col gap-2">
                    <span className="text-xs font-semibold text-foreground">
                      Readable collections
                    </span>
                    <p className="text-xs text-quiet">
                      Every campaign gets its own Knowledge Base collection automatically. Select
                      additional campaign or shared collections agents can search during this run
                      (private vaults are excluded).
                    </p>
                    <ReadableCollectionsPicker
                      idPrefix={id}
                      collections={kbCollections}
                      selectedIds={knowledge.readableCollectionIds}
                      disabled={busy !== null}
                      onToggle={toggleReadableCollection}
                    />
                  </div>

                  <div className="flex flex-col gap-2 border-t pt-3">
                    <span className="text-xs font-semibold text-foreground">
                      Pin briefing items (optional)
                    </span>
                    <div className="flex items-center gap-2">
                      <M.TextInput
                        aria-label="Search Knowledge Base items for briefing"
                        placeholder="Search prior findings, decisions, or docs..."
                        value={kbQuery}
                        disabled={busy !== null}
                        onChange={(e) => setKbQuery(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            runKbSearch();
                          }
                        }}
                        className="h-8 max-w-none flex-1 text-base sm:text-xs"
                      />
                      <M.Act
                        type="button"
                        icon={SearchIcon}
                        disabled={busy !== null || kbSearching}
                        onClick={runKbSearch}
                        className="h-8 px-2.5 text-xs"
                      >
                        {kbSearching ? "Searching..." : "Search KB"}
                      </M.Act>
                    </div>
                    {kbSearchDone && kbHits.length === 0 && (
                      <p className="text-xs text-quiet">No matching KB items found.</p>
                    )}
                    {kbHits.length > 0 && (
                      <div className="flex max-h-48 flex-col gap-1 overflow-y-auto rounded-md border bg-background p-1.5">
                        {kbHits.map((hit) => {
                          const numId = Number.parseInt(hit.itemId, 10);
                          if (!Number.isInteger(numId) || numId <= 0) return null;
                          const checked = knowledge.briefingItemIds.includes(numId);
                          const cbId = `${id}-kb-hit-${hit.itemId}`;
                          return (
                            <div
                              key={hit.itemId}
                              className="flex items-start gap-2 rounded-sm px-2 py-1.5 text-xs hover:bg-muted/50"
                            >
                              <P.Checkbox
                                id={cbId}
                                checked={checked}
                                disabled={busy !== null}
                                onCheckedChange={() => toggleBriefingItem(numId)}
                                className="mt-0.5"
                              />
                              <label
                                htmlFor={cbId}
                                className="min-w-0 flex-1 cursor-pointer select-none"
                              >
                                <span className="flex items-center gap-1.5">
                                  <span className="truncate font-medium text-foreground">
                                    {hit.title}
                                  </span>
                                  <P.Badge variant="outline" className="font-mono text-[10px]">
                                    {hit.kind}
                                  </P.Badge>
                                </span>
                                {hit.snippet && (
                                  <span className="block truncate text-[11px] text-quiet">
                                    {hit.snippet}
                                  </span>
                                )}
                              </label>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  <div className="flex flex-col gap-1.5 border-t pt-3">
                    <label
                      htmlFor={`${id}-briefing-note`}
                      className="text-xs font-semibold text-foreground"
                    >
                      Briefing note (optional)
                    </label>
                    <M.TextArea
                      id={`${id}-briefing-note`}
                      rows={3}
                      placeholder="Add background context, domain constraints, or known dead ends to include in the initial agent briefing..."
                      value={knowledge.briefingText}
                      disabled={busy !== null}
                      onChange={(e) =>
                        setKnowledge((prev) => ({ ...prev, briefingText: e.target.value }))
                      }
                      className="max-w-none text-base sm:text-xs"
                    />
                  </div>
                </div>
              </M.Fold>

              {!rawYamlMode && supportsRuntime && artifactSlots.length > 0 && (
                <M.Fold
                  title={
                    draft.runtime.mounts.length > 0
                      ? `${artifactSlots[0]?.label || "Artifact mounts"} (${draft.runtime.mounts.length})`
                      : `${artifactSlots[0]?.label || "Artifact mounts"} (optional)`
                  }
                >
                  <div
                    className="flex flex-col gap-3"
                    data-testid="campaign-runtime-artifacts-slot"
                  >
                    {artifactSlots.map((slot) => (
                      <PluginErrorBoundary key={slot.id} pluginName={slot.pluginName}>
                        {slot.render({
                          client,
                          pluginId: slot.id,
                          surface: "create",
                          mode: draft.mode,
                          device: draft.device,
                          machines: compute.data?.machines ?? [],
                          runtime: runtimeDraftToSlotSpec(draft.runtime),
                          onRuntimeChange: (next) =>
                            patchDraft({
                              runtime: mergeRuntimeSlotIntoDraft(draft.runtime, next),
                            }),
                          disabled: busy !== null,
                          navigate: onNavigate,
                        })}
                      </PluginErrorBoundary>
                    ))}
                  </div>
                </M.Fold>
              )}

              <div className="flex items-center justify-between gap-4 border-t pt-4">
                <div className="min-w-0">
                  <label
                    htmlFor={`${id}-live`}
                    className="block cursor-pointer text-[13px] font-semibold text-foreground"
                  >
                    Live public stream (
                    <span className="font-mono font-normal text-quiet">live</span>)
                  </label>
                  <p className="text-xs text-quiet">
                    Broadcast sanitized events on{" "}
                    <span className="font-mono">t.live.&lt;runId&gt;.&gt;</span>
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <P.Switch
                    id={`${id}-live`}
                    checked={draft.live}
                    onCheckedChange={(checked) => patchDraft({ live: checked })}
                  />
                  <span className="w-6 font-mono text-xs text-soft">
                    {draft.live ? "On" : "Off"}
                  </span>
                </div>
              </div>

              {!rawYamlMode && (
                <details
                  data-testid="fold-advanced"
                  open={advancedOpen}
                  onToggle={(e) => setAdvancedOpen(e.currentTarget.open)}
                  className="group border-y border-border"
                >
                  <summary className="flex min-h-13 cursor-pointer list-none items-center justify-between gap-2 py-2.5 text-sm font-semibold text-foreground outline-none select-none focus-visible:text-brand-accent [&::-webkit-details-marker]:hidden">
                    <span className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-0.5">
                      <span>Advanced</span>
                      <span
                        data-testid="advanced-runtime-summary"
                        className="font-mono text-[11.5px] font-normal text-quiet"
                      >
                        {supportsRuntime ? `${summarizeRuntimeDraft(draft.runtime)} · ` : ""}
                        Teacher {MP.formatTeacherInterval(draft.teacherIntervalMs)} · System-1{" "}
                        {draft.system1.mode === "off"
                          ? "off"
                          : `${draft.system1.mode} (${draft.system1.target})`}
                      </span>
                    </span>
                    <ChevronDownIcon
                      className="size-4 shrink-0 text-quiet transition-transform group-open:rotate-180"
                      aria-hidden="true"
                    />
                  </summary>
                  <div className="flex flex-col gap-4 pb-5 text-soft">
                    {supportsRuntime ? (
                      <>
                        <RuntimeFields
                          idPrefix={`${id}-rt`}
                          value={draft.runtime}
                          onChange={(runtime) => patchDraft({ runtime })}
                          disabled={busy !== null}
                          allowBootstrapToggle={
                            Boolean(modeReqs.supportsBootstrapRuntime) && !guidedAvailable
                          }
                          availableArtifacts={matchedMachineArtifacts}
                          testIdPrefix="rt"
                        />
                        <P.Separator />
                      </>
                    ) : (
                      <M.Callout tone="neutral" className="px-3 py-2">
                        <span className="text-xs">
                          Runtime configuration is disabled for this mode (
                          <span className="font-mono">supportsRuntimeConfig: false</span>).
                        </span>
                      </M.Callout>
                    )}

                    <PluginSlot
                      slot="campaign.advanced.section"
                      client={client}
                      surface="create"
                      campaignMode={draft.mode}
                      device={draft.device}
                      machines={compute.data?.machines ?? []}
                      extensions={extensions}
                      onChangeExtensions={onExtensionsChange}
                      disabled={busy !== null}
                      navigate={onNavigate}
                      testId="campaign-advanced-section-slot"
                      trailing={<P.Separator />}
                    />

                    {draft.mode === "goal" && (
                      <>
                        <GuardMetricListEditor
                          items={draft.guards}
                          onChange={(guards) => patchDraft({ guards })}
                          disabled={busy !== null}
                        />
                        <P.Separator />
                      </>
                    )}

                    <div className="flex flex-col gap-1.5 sm:flex-row sm:items-center sm:justify-between">
                      <div className="min-w-0">
                        <label
                          htmlFor={`${id}-adv-teacher-interval`}
                          className="block text-xs font-semibold text-foreground"
                        >
                          Periodic Teacher cadence{" "}
                          <span className="font-mono text-[11px] font-normal text-quiet">
                            (teacherIntervalMs)
                          </span>
                        </label>
                        <p className="text-xs text-quiet">
                          Non-overlapping periodic mentoring across bootstrap, rescue, and active
                          runs.
                        </p>
                      </div>
                      <MP.TeacherCadenceSelect
                        id={`${id}-adv-teacher-interval`}
                        testId="advanced-teacher-interval"
                        value={draft.teacherIntervalMs}
                        onChange={(teacherIntervalMs) => patchDraft({ teacherIntervalMs })}
                        disabled={busy !== null}
                        className="w-full shrink-0 sm:w-[210px] [&_select]:h-8 [&_select]:text-base sm:[&_select]:text-xs"
                      />
                    </div>

                    <P.Separator />

                    <System1JudgeEditor
                      idPrefix={`${id}-s1`}
                      value={draft.system1}
                      disabled={busy !== null}
                      onChange={(system1) => patchDraft({ system1 })}
                    />

                    <P.Separator />

                    {needsWall ? (
                      <div className="flex flex-col gap-2">
                        <GitSyncFields
                          idPrefix={id}
                          mode={effectiveRepoUrl.trim() ? draft.gitMode : "none"}
                          onModeChange={(gitMode) => patchDraft({ gitMode })}
                          branch={draft.gitBranch}
                          onBranchChange={(gitBranch) => patchDraft({ gitBranch })}
                          disabled={busy !== null || !effectiveRepoUrl.trim()}
                        />
                        {!effectiveRepoUrl.trim() && (
                          <p className="text-[11px] text-quiet">
                            Repository URL is blank — champions stay in Control&apos;s managed
                            internal repo (<span className="font-mono">onChampion: none</span>).
                          </p>
                        )}
                      </div>
                    ) : (
                      <div className="flex flex-col gap-1.5">
                        <label
                          htmlFor={`${id}-branch`}
                          className="text-xs font-semibold text-foreground"
                        >
                          Git branch (optional)
                        </label>
                        <M.TextInput
                          id={`${id}-branch`}
                          placeholder="thermite/champion"
                          value={draft.gitBranch}
                          onChange={(e) => patchDraft({ gitBranch: e.target.value })}
                          className="max-w-none font-mono text-base sm:text-xs"
                        />
                      </div>
                    )}

                    <div className="flex items-start gap-2 rounded-md border border-border bg-background px-3 py-2">
                      <P.Checkbox
                        id={`${id}-require-remote-push`}
                        data-testid="checkbox-require-remote-push"
                        checked={draft.requireRemotePush}
                        disabled={busy !== null}
                        onCheckedChange={(checked) =>
                          patchDraft({ requireRemotePush: Boolean(checked) })
                        }
                        className="mt-0.5"
                      />
                      <label
                        htmlFor={`${id}-require-remote-push`}
                        className="cursor-pointer text-xs select-none"
                      >
                        <span className="block font-semibold text-foreground">
                          Require remote push{" "}
                          <span className="font-mono text-[11px] font-normal text-quiet">
                            (requireRemotePush)
                          </span>
                        </span>
                        <span className="block text-[11px] text-quiet">
                          Fail launch if upstream is read-only instead of falling back to Auto
                          Internal Mirror.
                        </span>
                      </label>
                    </div>

                    <EditablePathsField
                      id={`${id}-editable`}
                      label="Editable paths (optional)"
                      value={draft.editablePaths}
                      onChange={(editablePaths) => patchDraft({ editablePaths })}
                      disabled={busy !== null}
                      placeholder={
                        needsWall
                          ? "Auto (blank) or e.g. src/**, zig/**"
                          : "Leave blank (**) or e.g. src/**, zig/**"
                      }
                      hint={
                        needsWall && !guidedAvailable
                          ? "Leave blank so Teacher bootstrap proposes editable paths automatically (or allows ** if non-bootstrap). Enter comma-separated globs to restrict edits."
                          : "Leave blank to allow **, or enter comma-separated globs to restrict edits."
                      }
                    />
                    <p className="text-xs text-quiet">
                      Safety circuit breakers active: 3 infra crashes or 5 identical build errors
                      auto-pause; host-proportional limits apply (75% runner RAM, 5x baseline time)
                      with zero default spend or turn caps.
                    </p>
                  </div>
                </details>
              )}
            </div>

            {/* Right sticky preview & preflight aside */}
            <aside className="flex min-w-0 flex-col gap-4 xl:sticky xl:top-4">
              <div className="overflow-hidden rounded-md border bg-card">
                <div className="flex items-center justify-between gap-2 border-b bg-surface-header px-3.5 py-2.5">
                  <strong className="font-mono text-xs font-semibold text-foreground">
                    thermite.yaml
                  </strong>
                  <P.Button
                    type="button"
                    size="xs"
                    variant="outline"
                    onClick={onCopyYaml}
                    className="h-6 gap-1.5 px-2 text-xs"
                  >
                    {copiedYaml ? (
                      <>
                        <CheckIcon className="size-3 text-good" aria-hidden="true" />
                        Copied
                      </>
                    ) : (
                      <>
                        <CopyIcon className="size-3" aria-hidden="true" />
                        Copy
                      </>
                    )}
                  </P.Button>
                </div>
                <pre className="m-0 max-h-[340px] overflow-auto bg-sidebar/40 px-3.5 py-3 font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap break-words text-foreground">
                  {activeYaml}
                </pre>
              </div>

              <div className="flex flex-col gap-3 rounded-md border bg-card p-4">
                <div className="flex items-center justify-between gap-2">
                  <strong className="text-sm font-semibold text-foreground">
                    Preflight Dry Run
                  </strong>
                  <M.Status tone={guidedDryStatus.tone}>{guidedDryStatus.label}</M.Status>
                </div>
                <p className="text-xs text-quiet">
                  Validates manifest YAML, matched online machines, and compute headroom before
                  starting agents.
                </p>

                {!dryRun && (autoGitCheck || autoGitProbing) && (
                  <ul className="flex flex-col gap-2 border-t pt-3 text-xs">
                    {autoGitCheck ? (
                      <DryRunGitCheckItems gitCheck={autoGitCheck} />
                    ) : autoGitProbing ? (
                      <li className="flex items-start gap-2">
                        <M.Dot tone="working" className="mt-1 size-1.5 shrink-0" />
                        <span className="min-w-0 text-quiet">Probing Git remote access...</span>
                      </li>
                    ) : null}
                  </ul>
                )}

                {dryRun && (
                  <ul className="flex flex-col gap-2 border-t pt-3 text-xs">
                    <li className="flex items-start gap-2">
                      <M.Dot
                        tone={dryRun.valid && dryErrors.length === 0 ? "good" : "wrong"}
                        className="mt-1 size-1.5 shrink-0"
                      />
                      <span className="min-w-0 text-foreground">
                        {dryRun.valid && dryErrors.length === 0
                          ? "Manifest valid"
                          : "Manifest invalid"}{" "}
                        <span className="font-mono text-quiet">({dryRun.mode})</span>
                      </span>
                    </li>
                    {dryRun.planSummary && (
                      <li className="flex items-start gap-2">
                        <M.Dot tone="working" className="mt-1 size-1.5 shrink-0" />
                        <span className="min-w-0 text-soft">{dryRun.planSummary}</span>
                      </li>
                    )}
                    <li className="flex items-start gap-2">
                      <M.Dot
                        tone={
                          (dryRun.modeRequirements?.devicePolicy ?? modeReqs.devicePolicy) ===
                          "none"
                            ? "good"
                            : dryRun.matchedMachines.length > 0
                              ? "good"
                              : "needs"
                        }
                        className="mt-1 size-1.5 shrink-0"
                      />
                      <span className="min-w-0 text-soft">
                        {(dryRun.modeRequirements?.devicePolicy ?? modeReqs.devicePolicy) ===
                        "none" ? (
                          "No runner required — executes on Control (wallPolicy: none)"
                        ) : dryRun.matchedMachines.length > 0 ? (
                          <>
                            Matched{" "}
                            <span className="font-mono text-foreground">
                              {dryRun.matchedMachines
                                .map((mid) => machineNameById.get(mid) ?? mid)
                                .join(", ")}
                            </span>
                          </>
                        ) : (
                          "No online machines match target device"
                        )}
                      </span>
                    </li>
                    {dryRun.readiness && (
                      <li className="flex items-start gap-2">
                        <M.Dot
                          tone={dryRun.readiness.ready ? "good" : "needs"}
                          className="mt-1 size-1.5 shrink-0"
                        />
                        <span className="min-w-0 text-soft">
                          {dryRun.readiness.ready
                            ? `Runtime & device readiness verified${
                                dryRun.readiness.requiredArtifacts?.length
                                  ? ` (${dryRun.readiness.requiredArtifacts.length} artifact${
                                      dryRun.readiness.requiredArtifacts.length === 1 ? "" : "s"
                                    })`
                                  : ""
                              }`
                            : "Runtime readiness needs attention"}
                        </span>
                      </li>
                    )}
                    {dryReadinessIssues.map((issue) => (
                      <li key={issue} className="flex items-start gap-2">
                        <M.Dot tone="needs" className="mt-1 size-1.5 shrink-0" />
                        <span className="min-w-0 text-needs">{issue}</span>
                      </li>
                    ))}
                    {dryRun.modelCheck && (
                      <li className="flex items-start gap-2">
                        <M.Dot
                          tone={dryRun.modelCheck.ok ? "good" : "wrong"}
                          className="mt-1 size-1.5 shrink-0"
                        />
                        <span
                          className={
                            dryRun.modelCheck.ok ? "min-w-0 text-soft" : "min-w-0 text-wrong"
                          }
                        >
                          {dryRun.modelCheck.summary}
                        </span>
                      </li>
                    )}
                    {dryRun.gitCheck ? (
                      <DryRunGitCheckItems gitCheck={dryRun.gitCheck} />
                    ) : !effectiveRepoUrl.trim() ? (
                      <li className="flex items-start gap-2">
                        <M.Dot tone="good" className="mt-1 size-1.5 shrink-0" />
                        <span className="min-w-0 text-soft">
                          Ready · Auto Internal Repo (managed by Control)
                        </span>
                      </li>
                    ) : null}
                    {dryRun.poolCheck && (
                      <li data-testid="dry-run-pool-check" className="flex items-start gap-2">
                        <M.Dot
                          tone={
                            !dryRun.poolCheck.ok
                              ? "wrong"
                              : (dryRun.poolCheck.warnings?.length ?? 0) > 0
                                ? "needs"
                                : "good"
                          }
                          className="mt-1 size-1.5 shrink-0"
                        />
                        <span
                          className={
                            dryRun.poolCheck.ok ? "min-w-0 text-soft" : "min-w-0 text-wrong"
                          }
                        >
                          Pools: {dryRun.poolCheck.totalWorkerSlots ?? 0} worker slots ·{" "}
                          {dryRun.poolCheck.totalJudgeSlots ?? 0} judge slots
                        </span>
                      </li>
                    )}
                    {dryErrors.map((err) => (
                      <li key={err} className="flex items-start gap-2">
                        <M.Dot tone="wrong" className="mt-1 size-1.5 shrink-0" />
                        <span className="min-w-0 text-wrong">{err}</span>
                      </li>
                    ))}
                    {dryWarnings.map((w) => (
                      <li key={w} className="flex items-start gap-2">
                        <M.Dot tone="needs" className="mt-1 size-1.5 shrink-0" />
                        <span className="min-w-0 text-needs">{w}</span>
                      </li>
                    ))}
                  </ul>
                )}

                {blockedForAssistantSetup &&
                  hasNamedYamlDraft &&
                  renderIncompleteSetupCallout(
                    "manual-setup-incomplete-notice",
                    "btn-manual-finish-with-guided",
                    "Finish setup before launching",
                    `Finish setup with ${guidedName}`,
                    true,
                  )}

                {legacyTeacherBootstrap && hasNamedYamlDraft && (
                  <M.Callout
                    tone="needs"
                    data-testid="manual-bootstrap-notice"
                    className="px-3 py-2.5"
                  >
                    <span className="text-xs text-foreground">
                      <strong className="font-semibold">Launches via Teacher Bootstrap:</strong>{" "}
                      {bootstrapInfo.reasons.join("; ")}.
                    </span>
                  </M.Callout>
                )}

                {poolValidationError && (
                  <M.Callout tone="wrong" className="px-3 py-2">
                    <span className="text-xs text-wrong">{poolValidationError}</span>
                  </M.Callout>
                )}

                {formErr && <M.Wrong said={formErr} />}

                <div className="flex flex-wrap gap-2 pt-1">
                  <M.Act
                    type="button"
                    disabled={
                      busy !== null || !activeYaml.trim() || (gitAuth.hasRepo && !gitAuth.urlValid)
                    }
                    onClick={onDry}
                    className="flex-1"
                  >
                    {busy === "dry" ? "Checking..." : "Dry-run check"}
                  </M.Act>
                  <M.Act
                    look="main"
                    type="submit"
                    icon={legacyTeacherBootstrap ? CompassIcon : PlayIcon}
                    disabled={!canCreate}
                    data-testid="manual-launch-campaign-btn"
                    className="flex-1"
                  >
                    {busy === "create"
                      ? legacyTeacherBootstrap
                        ? "Starting Teacher..."
                        : "Launching..."
                      : legacyTeacherBootstrap
                        ? "Build setup with Teacher"
                        : "Launch campaign"}
                  </M.Act>
                </div>
              </div>
            </aside>
          </form>
        </div>
      </div>
    </M.Workbench>
  );
}
