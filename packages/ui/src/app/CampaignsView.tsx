import * as M from "@iammrduncan/magnesium/parts";
import * as P from "@iammrduncan/magnesium/primitives";
import type { ThermiteClient } from "@thermite/core/client";
import {
  CheckIcon,
  ChevronDownIcon,
  CopyIcon,
  PlayIcon,
  SearchIcon,
  SparklesIcon,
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
  buildStructuredYaml,
  EMPTY_KNOWLEDGE,
  filterCampaignReadableCollections,
  hasAnyModelConfig,
  INITIAL_DRAFT,
  isDefaultModel,
  type KnowledgeDraft,
  MODE_OPTIONS,
  mergeRuntimeSlotIntoDraft,
  parseYamlToStructured,
  runtimeDraftToSlotSpec,
  STANDARD_DEVICE_POOLS,
  type StructuredDraft,
  summarizeRuntimeDraft,
  willDraftBootstrap,
} from "./campaign-draft.ts";
import * as MP from "./ModelPicker.tsx";
import { PluginErrorBoundary, usePluginSlots } from "./plugin-bridge.ts";
import {
  clampResourceAllocation,
  defaultMultiMachineAllocation,
  ResourceAllocationPicker,
} from "./ResourceAllocationPicker.tsx";
import { consumeCloneCampaignDraft } from "./run-config-errors.ts";
import { RunList, useAsync } from "./ui.tsx";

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

export function DryRunGitCheckItems({ gitCheck }: { gitCheck: Api.GitCheckResult }) {
  const warnings = gitCheck.warnings ?? [];
  const dotTone: M.Tone = !gitCheck.ok ? "wrong" : warnings.length > 0 ? "needs" : "good";
  const matched = gitCheck.matchedCredential;
  const matchedScope = matched
    ? matched.pathPrefix
      ? `${matched.host}/${matched.pathPrefix}`
      : matched.host
    : "";

  return (
    <>
      <li data-testid="dry-run-git-check" className="flex items-start gap-2">
        <M.Dot tone={dotTone} className="mt-1 size-1.5 shrink-0" />
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <span className={gitCheck.ok ? "min-w-0 text-soft" : "min-w-0 text-wrong"}>
            {gitCheck.summary}
          </span>
          {matched && (
            <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
              <span className="font-medium text-foreground">{matched.name}</span>
              <P.Badge variant="outline" className="font-mono text-[10px]">
                {matched.kind === "https_pat" ? "HTTPS PAT" : "SSH Key"}
              </P.Badge>
              <span className="truncate font-mono text-quiet">{matchedScope}</span>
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

function buildDevicePoolOptions(
  machines: readonly Api.MachineSummary[],
  fallbackDevices?: readonly Api.DeviceInfo[],
) {
  const online = machines.filter((m) => m.status === "online");
  const kinds = new Map<string, string>(STANDARD_DEVICE_POOLS.map((p) => [p.id, p.label]));
  const addDeviceKind = (d: Api.DeviceInfo) => {
    const k = d.kind === "mps" || d.kind === "mlx" ? "metal" : d.kind;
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

export function CampaignsView({
  client,
  onNavigate,
  isNew,
}: {
  client: ThermiteClient;
  onNavigate: (hash: string) => void;
  isNew?: boolean;
}) {
  const id = useId();
  const artifactSlots = usePluginSlots("runtime.artifacts");
  const [draft, setDraft] = useState<StructuredDraft>(INITIAL_DRAFT);
  const [rawYamlMode, setRawYamlMode] = useState(false);
  const [rawYaml, setRawYaml] = useState("");
  const [clonedFromRunId, setClonedFromRunId] = useState("");
  const [dryRun, setDryRun] = useState<Api.DryRunOut | null>(null);
  const [formErr, setFormErr] = useState("");
  const [busy, setBusy] = useState<"sample" | "dry" | "create" | null>(null);
  const [copiedYaml, setCopiedYaml] = useState(false);
  const [allocation, setAllocation] = useState<Api.ResourceAllocation>({});
  const [modelConfig, setModelConfig] = useState<Api.RunModelConfig>({});
  const [gitAuthChoice, setGitAuthChoice] = useState<GitAuthChoice>("auto");
  const [knowledge, setKnowledge] = useState<KnowledgeDraft>(EMPTY_KNOWLEDGE);
  const [kbQuery, setKbQuery] = useState("");
  const [kbHits, setKbHits] = useState<readonly Api.KbHit[]>([]);
  const [kbSearching, setKbSearching] = useState(false);
  const [kbSearchDone, setKbSearchDone] = useState(false);
  const allocTouched = useRef(false);
  const modelTouched = useRef(false);
  const copyTimer = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
    },
    [],
  );

  // Hydrate pre-filled draft when navigated via "Clone as new run"
  useEffect(() => {
    const cloned = isNew === false ? null : consumeCloneCampaignDraft();
    if (!cloned) return;
    const parsed = parseYamlToStructured(cloned.yaml, INITIAL_DRAFT);
    if (cloned.name) parsed.name = cloned.name;
    if (cloned.repoUrl && !parsed.repoUrl) parsed.repoUrl = cloned.repoUrl;
    setDraft(parsed);
    const updatedYaml =
      cloned.name && /^name\s*:/m.test(cloned.yaml)
        ? cloned.yaml.replace(/^name\s*:.*$/m, `name: ${JSON.stringify(cloned.name)}`)
        : cloned.yaml;
    setRawYaml(updatedYaml);
    // Preserve complex manifests (cases:, limits:, multi-goals) directly in Raw YAML mode
    const hasComplexSections = /^\s*(?:cases|limits)\s*:/m.test(cloned.yaml);
    setRawYamlMode(hasComplexSections);
    setClonedFromRunId(cloned.sourceRunId ?? "");
    setGitAuthChoice("auto");
    setDryRun(null);
    setFormErr("");
  }, [isNew]);

  const runs = useAsync(async () => (await client.call("runs.list", {})).runs);
  const compute = useAsync(async () => {
    const [m, localHost, p, c, kbCols, gitCreds] = await Promise.all([
      client.call("machines.list", {}).catch(() => ({ machines: [] })),
      Api.getLocalHost().catch(() => null),
      Api.listProviders().catch(() => ({ providers: [] as Api.ProviderRecord[] })),
      Api.getProviderCatalog().catch(() => ({ providers: [] as Api.ProviderCatalogItem[] })),
      client
        .call("kb.collections_list", {})
        .catch(() => ({ collections: [] as Api.KbCollection[] })),
      Api.listGitCredentials().catch(() => ({ credentials: [] as Api.GitCredentialSummary[] })),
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
      allocTouched.current
        ? clampResourceAllocation(prev, machines, fallback, currentRuns, draft.device)
        : defaultMultiMachineAllocation(machines, draft.device, currentRuns),
    );
    if (!modelTouched.current) setModelConfig(MP.defaultRunModelConfig(ps, cat));
  }, [compute.data, runs.data, runs.loading, draft.device]);

  const onAllocationChange = (next: Api.ResourceAllocation) => {
    allocTouched.current = true;
    setAllocation(next);
    setDryRun(null);
  };
  const onModelChange = (next: Api.RunModelConfig) => {
    modelTouched.current = true;
    setModelConfig(next);
    setDryRun(null);
  };

  const patchDraft = (patch: Partial<StructuredDraft>) => {
    setDraft((p) => ({ ...p, ...patch }));
    if (
      patch.device !== undefined ||
      patch.runtime !== undefined ||
      patch.repoUrl !== undefined ||
      patch.gitMode !== undefined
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

  const generatedYaml = useMemo(
    () => buildStructuredYaml(draft, allocation, modelConfig, providers, catalog, knowledge),
    [draft, allocation, modelConfig, providers, catalog, knowledge],
  );
  const activeYaml = rawYamlMode ? rawYaml : generatedYaml;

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

  const isTeacherBootstrap = !rawYamlMode && willDraftBootstrap(draft);

  const toggleRawMode = () => {
    if (!rawYamlMode) {
      setRawYaml(generatedYaml);
      setRawYamlMode(true);
    } else {
      setDraft((prev) => parseYamlToStructured(rawYaml, prev));
      setRawYamlMode(false);
    }
  };

  const act = (mode: "sample" | "dry" | "create", fn: () => Promise<void>) => {
    setBusy(mode);
    setFormErr("");
    void fn()
      .catch((e) => setFormErr(Api.errMsg(e)))
      .finally(() => setBusy(null));
  };

  const onSample = () =>
    act("sample", async () => {
      const s = await Api.getMatmulSample();
      const parsed = parseYamlToStructured(
        s.yaml,
        { ...INITIAL_DRAFT, name: s.name, live: draft.live },
        { preserveLive: true },
      );
      parsed.name = parsed.name || s.name;
      setDraft(parsed);
      setRawYaml(
        buildStructuredYaml(parsed, allocation, modelConfig, providers, catalog, knowledge),
      );
      setGitAuthChoice("auto");
      setDryRun(null);
    });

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
    act("create", async () => {
      const name = draft.name.trim();
      const repo = effectiveRepoUrl;
      const pinnedCredId = resolvePinnedGitCredentialId(gitAuthChoice);
      const readableIds = knowledge.readableCollectionIds.filter(
        (cid) => !privateCollectionIds.has(cid),
      );
      const cmp = await client.call("campaigns.create", {
        name,
        yaml: activeYaml,
        ...(repo ? { repoUrl: repo } : {}),
        ...(repo && pinnedCredId ? { gitCredentialId: pinnedCredId } : {}),
        ...(readableIds.length > 0 ? { readableCollectionIds: readableIds } : {}),
      });
      const resources = !needsDevice
        ? {}
        : Api.getMachineAllocations(allocation).length > 0
          ? allocation
          : defaultMultiMachineAllocation(
              compute.data?.machines ?? [],
              draft.device,
              runs.data ?? [],
            );
      const hasModels = hasAnyModelConfig(modelConfig);
      if (modelConfig.default?.providerId && modelConfig.default?.modelId) {
        MP.recordRecentModel(modelConfig.default.providerId, modelConfig.default.modelId);
      }
      const briefText = knowledge.briefingText.trim();
      const run = await client.call("runs.start", {
        campaignId: cmp.campaignId,
        live: draft.live,
        ...(Object.keys(resources).length > 0 ? { resources } : {}),
        ...(hasModels && (!rawYamlMode || modelTouched.current) ? { models: modelConfig } : {}),
        ...(readableIds.length > 0 ? { readableCollectionIds: readableIds } : {}),
        ...(knowledge.briefingItemIds.length > 0
          ? { briefingItemIds: knowledge.briefingItemIds }
          : {}),
        ...(briefText ? { briefingText: briefText } : {}),
      });
      window.dispatchEvent(new CustomEvent("thermite:runs-changed"));
      onNavigate(`#/runs/${encodeURIComponent(run.runId)}`);
    });
  };

  const computeReady = !needsDevice || (!compute.loading && poolValidation.ok);
  const repoAuthInvalid = gitAuth.hasRepo && (!gitAuth.urlValid || Boolean(gitAuth.matchError));
  const canCreate =
    busy === null &&
    Boolean(draft.name.trim() && activeYaml.trim()) &&
    computeReady &&
    !repoAuthInvalid;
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

  const kbSelectedCount =
    knowledge.readableCollectionIds.length +
    knowledge.briefingItemIds.length +
    (knowledge.briefingText.trim() ? 1 : 0);

  return (
    <M.Workbench>
      <M.WorkbenchBar
        title="New campaign"
        meta="Configure objective, models, compute share, and knowledge"
        actions={
          <>
            <M.Act disabled={busy !== null} onClick={onSample}>
              {busy === "sample" ? "Loading sample..." : "Load matmul-cpu sample"}
            </M.Act>
            <M.Act look="plain" onClick={toggleRawMode}>
              {rawYamlMode ? "Structured form" : "Edit raw YAML"}
            </M.Act>
          </>
        }
      />

      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex max-w-[1160px] flex-col gap-7 px-5 py-6">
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
            className="grid grid-cols-1 items-start gap-5 lg:grid-cols-[minmax(0,1fr)_360px]"
          >
            {/* Left main form card */}
            <div className="flex min-w-0 flex-col gap-5 rounded-md border bg-card p-5">
              <div className="flex flex-col gap-2">
                <span className="text-xs font-semibold text-foreground">Campaign mode</span>
                <M.Segmented
                  label="Campaign mode"
                  options={MODE_OPTIONS}
                  chosen={draft.mode}
                  onChoose={(mode) => {
                    patchDraft({ mode });
                    setDryRun(null);
                  }}
                />
              </div>

              {!rawYamlMode ? (
                <>
                  <div className={needsDevice ? "grid grid-cols-1 gap-4 sm:grid-cols-2" : ""}>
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
                        placeholder="matmul-cpu"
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

                  {needsDevice && (
                    <div className="flex flex-col gap-1.5">
                      <label
                        htmlFor={`${id}-repo`}
                        className="text-xs font-semibold text-foreground"
                      >
                        Repository URL (optional)
                      </label>
                      <M.TextInput
                        id={`${id}-repo`}
                        placeholder="https://github.com/org/repo"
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
                      <p className="text-xs text-quiet">
                        Leave empty to run against the bundled{" "}
                        <span className="font-mono">matmul-cpu</span> repository. Control snapshots
                        judge scripts outside worker workspaces.
                      </p>
                    </div>
                  )}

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
                          rows={4}
                          placeholder={
                            draft.mode === "goal"
                              ? "Describe the target outcomes and acceptance criteria in plain English (e.g. add FP16 support so the full test suite passes and inference reaches >= 120 tok/s). Leave Goals empty for Teacher bootstrap to inspect the repository and propose verifiable goals, or define goals directly below."
                              : "Describe what to optimize in plain English (e.g. reduce p99 latency of the inference kernel while keeping accuracy within 0.1%). If Measure / run is left blank, Teacher will inspect the repository and propose the build, benchmark, and check commands for your approval."
                          }
                          value={draft.objective}
                          onChange={(e) => patchDraft({ objective: e.target.value })}
                          className="max-w-none text-base sm:text-sm"
                        />
                      </div>

                      {draft.mode === "goal" && (
                        <GoalListEditor
                          idPrefix={`${id}-goal`}
                          items={draft.goals}
                          disabled={busy !== null}
                          onChange={(goals) => patchDraft({ goals })}
                        />
                      )}
                    </>
                  ) : (
                    <>
                      <div className="flex flex-col gap-1.5">
                        <label
                          htmlFor={`${id}-topic`}
                          className="text-xs font-semibold text-foreground"
                        >
                          Research topic
                        </label>
                        <M.TextArea
                          id={`${id}-topic`}
                          rows={3}
                          placeholder="Investigate cache-oblivious matrix tiling strategies for modern CPUs"
                          value={draft.topic}
                          onChange={(e) => patchDraft({ topic: e.target.value })}
                          className="max-w-none text-base sm:text-sm"
                        />
                      </div>

                      <div className="flex flex-col gap-1.5">
                        <label
                          htmlFor={`${id}-questions`}
                          className="text-xs font-semibold text-foreground"
                        >
                          Questions (one per line)
                        </label>
                        <M.TextArea
                          id={`${id}-questions`}
                          rows={3}
                          placeholder="Which micro-kernel shapes minimize L1/L2 cache misses?"
                          value={draft.questions}
                          onChange={(e) => patchDraft({ questions: e.target.value })}
                          className="max-w-none text-base sm:text-sm"
                        />
                      </div>

                      <div className="flex flex-col gap-1.5">
                        <label
                          htmlFor={`${id}-seeds`}
                          className="text-xs font-semibold text-foreground"
                        >
                          Seed URLs (one per line)
                        </label>
                        <M.TextArea
                          id={`${id}-seeds`}
                          rows={3}
                          placeholder="https://example.org/paper"
                          value={draft.seeds}
                          onChange={(e) => patchDraft({ seeds: e.target.value })}
                          className="max-w-none font-mono text-base sm:text-xs"
                        />
                      </div>
                    </>
                  )}
                </>
              ) : (
                <>
                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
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
                        placeholder="matmul-cpu"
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
                      onChange={(e) => setRawYaml(e.target.value)}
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
                <ResourceAllocationPicker
                  multiMachine
                  targetDevice={draft.device}
                  machines={compute.data?.machines ?? []}
                  fallbackDevices={compute.data?.localHost?.host?.devices}
                  runs={runs.data ?? []}
                  value={allocation}
                  onChange={onAllocationChange}
                  disabled={busy !== null}
                  validationError={poolValidationError}
                />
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

              {!rawYamlMode && needsWall && (
                <details data-testid="fold-advanced" className="group border-y border-border">
                  <summary className="flex min-h-13 cursor-pointer list-none items-center justify-between gap-2 py-2.5 text-sm font-semibold text-foreground outline-none select-none focus-visible:text-brand-accent [&::-webkit-details-marker]:hidden">
                    <span className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-0.5">
                      <span>
                        {draft.mode === "goal"
                          ? "Advanced (build, runtime, guards & Teacher)"
                          : "Advanced (build, metrics, runtime, guards & Teacher)"}
                      </span>
                      {supportsRuntime && (
                        <span
                          data-testid="advanced-runtime-summary"
                          className="font-mono text-[11.5px] font-normal text-quiet"
                        >
                          {summarizeRuntimeDraft(draft.runtime)} · Teacher{" "}
                          {MP.formatTeacherInterval(draft.teacherIntervalMs)}
                        </span>
                      )}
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
                          allowBootstrapToggle={Boolean(modeReqs.supportsBootstrapRuntime)}
                          availableArtifacts={matchedMachineArtifacts}
                          testIdPrefix="rt"
                        />
                        <P.Separator />
                      </>
                    ) : (
                      <M.Callout tone="neutral" className="px-3 py-2">
                        <span className="text-xs">
                          {modeReqs.description ||
                            "This campaign mode does not use container runtime configuration."}
                        </span>
                      </M.Callout>
                    )}
                    <CommandsAndScoreFields
                      idPrefix={id}
                      mode={draft.mode}
                      build={draft.build}
                      run={draft.run}
                      check={draft.check}
                      metric={draft.metric}
                      direction={draft.direction}
                      maxBlocks={draft.maxBlocks}
                      showRun={draft.mode === "hill_climb"}
                      showMetric={draft.mode === "hill_climb"}
                      disabled={busy !== null}
                      onChange={patchDraft}
                    />
                    <P.Separator />
                    {draft.mode === "hill_climb" && (
                      <>
                        <MetricSpecListEditor
                          title="Secondary metrics"
                          hint="Tiebreakers tracked alongside primary metric"
                          items={draft.secondaryMetrics}
                          onChange={(secondaryMetrics) => patchDraft({ secondaryMetrics })}
                          disabled={busy !== null}
                          addLabel="Add secondary"
                        />
                        <MetricSpecListEditor
                          title="Informational metrics"
                          hint="Additional diagnostic metrics"
                          items={draft.tertiaryMetrics}
                          onChange={(tertiaryMetrics) => patchDraft({ tertiaryMetrics })}
                          disabled={busy !== null}
                          addLabel="Add informational"
                        />
                      </>
                    )}
                    <GuardMetricListEditor
                      items={draft.guards}
                      onChange={(guards) => patchDraft({ guards })}
                      disabled={busy !== null}
                    />
                    <P.Separator />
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
                    <GitSyncFields
                      idPrefix={id}
                      mode={draft.gitMode}
                      onModeChange={(gitMode) => patchDraft({ gitMode })}
                      branch={draft.gitBranch}
                      onBranchChange={(gitBranch) => patchDraft({ gitBranch })}
                      disabled={busy !== null}
                    />
                    <EditablePathsField
                      id={`${id}-editable`}
                      label="Editable paths (optional)"
                      value={draft.editablePaths}
                      onChange={(editablePaths) => patchDraft({ editablePaths })}
                      disabled={busy !== null}
                      placeholder="Auto (blank) or e.g. src/**, zig/**"
                      hint="Leave blank so Teacher bootstrap proposes editable paths automatically (or allows ** if non-bootstrap). Enter comma-separated globs to restrict edits."
                    />
                    <p className="text-xs text-quiet">
                      Safety circuit breakers active: 3 infra crashes or 5 identical build errors
                      auto-pause; host-proportional limits apply (75% runner RAM, 5x baseline time)
                      with zero default spend or turn caps.
                    </p>
                  </div>
                </details>
              )}

              {!rawYamlMode && !needsWall && (
                <M.Fold title="Advanced defaults">
                  <div className="flex flex-col gap-4">
                    <M.Callout tone="neutral" className="px-3 py-2">
                      <span className="text-xs">
                        Runtime configuration is disabled for this mode (
                        <span className="font-mono">supportsRuntimeConfig: false</span>).
                      </span>
                    </M.Callout>
                    <div className="flex flex-col gap-1.5 sm:flex-row sm:items-center sm:justify-between">
                      <div className="min-w-0">
                        <label
                          htmlFor={`${id}-res-teacher-interval`}
                          className="block text-xs font-semibold text-foreground"
                        >
                          Periodic Teacher cadence{" "}
                          <span className="font-mono text-[11px] font-normal text-quiet">
                            (teacherIntervalMs)
                          </span>
                        </label>
                        <p className="text-xs text-quiet">
                          Non-overlapping periodic mentoring, KB distillation, and idea queue
                          curation.
                        </p>
                      </div>
                      <MP.TeacherCadenceSelect
                        id={`${id}-res-teacher-interval`}
                        testId="research-teacher-interval"
                        value={draft.teacherIntervalMs}
                        onChange={(teacherIntervalMs) => patchDraft({ teacherIntervalMs })}
                        disabled={busy !== null}
                        className="w-full shrink-0 sm:w-[210px] [&_select]:h-8 [&_select]:text-base sm:[&_select]:text-xs"
                      />
                    </div>
                    <EditablePathsField
                      id={`${id}-editable`}
                      label="Editable paths (optional)"
                      value={draft.editablePaths}
                      onChange={(editablePaths) => patchDraft({ editablePaths })}
                      disabled={busy !== null}
                      placeholder="Leave blank (**) or e.g. src/**, zig/**"
                      hint="Leave blank to allow **, or enter comma-separated globs to restrict edits."
                    />
                    <div className="flex flex-col gap-1.5">
                      <label
                        htmlFor={`${id}-branch`}
                        className="text-xs font-semibold text-foreground"
                      >
                        Git branch
                      </label>
                      <M.TextInput
                        id={`${id}-branch`}
                        placeholder="thermite/champion"
                        value={draft.gitBranch}
                        onChange={(e) => patchDraft({ gitBranch: e.target.value })}
                        className="max-w-none font-mono text-base sm:text-xs"
                      />
                    </div>
                    <p className="text-xs text-quiet">
                      Safety circuit breakers active: 3 infra crashes or 5 identical build errors
                      auto-pause; host-proportional limits apply (75% runner RAM, 5x baseline time)
                      with zero default spend or turn caps.
                    </p>
                  </div>
                </M.Fold>
              )}
            </div>

            {/* Right sticky preview & preflight aside */}
            <aside className="flex min-w-0 flex-col gap-4 lg:sticky lg:top-4">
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
                  <M.Status tone={dryStatus.tone}>{dryStatus.label}</M.Status>
                </div>
                <p className="text-xs text-quiet">
                  Validates manifest YAML, matched online machines, and compute headroom before
                  starting agents.
                </p>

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
                    icon={isTeacherBootstrap ? SparklesIcon : PlayIcon}
                    disabled={!canCreate}
                    className="flex-1"
                  >
                    {busy === "create"
                      ? isTeacherBootstrap
                        ? "Starting Teacher..."
                        : "Launching..."
                      : isTeacherBootstrap
                        ? "Build setup with Teacher"
                        : "Launch campaign"}
                  </M.Act>
                </div>
              </div>
            </aside>
          </form>

          <M.Section title="Recent runs" count={runs.data?.length ?? 0}>
            {runs.loading && <M.Loading what="Loading runs" />}
            {runs.error && <M.Failure said={runs.error} again={() => void runs.reload()} />}
            {!runs.loading && !runs.error && (
              <RunList
                runs={runs.data ?? []}
                emptyText="No runs yet. Load the matmul-cpu sample above to launch your first run."
              />
            )}
          </M.Section>
        </div>
      </div>
    </M.Workbench>
  );
}
