import * as M from "@iammrduncan/magnesium/parts";
import * as P from "@iammrduncan/magnesium/primitives";
import type { ThermiteClient } from "@thermite/core/client";
import { parseKbQuery } from "@thermite/core/kb";
import {
  BookOpenIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  Edit3Icon,
  ExternalLinkIcon,
  FileTextIcon,
  FlagIcon,
  FolderIcon,
  FolderOpenIcon,
  FolderPlusIcon,
  LockIcon,
  PanelLeftCloseIcon,
  PanelLeftOpenIcon,
  PlusIcon,
  SearchIcon,
  Trash2Icon,
  UploadIcon,
  XIcon,
} from "lucide-react";
import {
  type ChangeEvent,
  type FormEvent,
  Fragment,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import * as Api from "./api.ts";
import { LazyMarkdown } from "./LazyMarkdown.tsx";
import { PluginErrorBoundary, usePluginSlots } from "./plugin-bridge.ts";
import { useAsync, useForm } from "./ui.tsx";

export type KbScopeSelection =
  "all" | "kind:campaign" | "kind:shared" | "kind:private" | `col:${string}`;

export type KbViewMode = "folder" | "doc";

export type KbProducerFilter =
  "all" | "owner" | "teacher" | "reviewer" | "auditor" | "worker" | "records" | "thermy";

export const KB_PRODUCER_OPTIONS: readonly { value: KbProducerFilter; label: string }[] = [
  { value: "all", label: "All producers" },
  { value: "owner", label: "Owner" },
  { value: "teacher", label: "Teacher" },
  { value: "reviewer", label: "Reviewer" },
  { value: "auditor", label: "Auditor" },
  { value: "worker", label: "Worker" },
  { value: "records", label: "Judge / Records" },
  { value: "thermy", label: "Thermy / MCP" },
];

export function matchesKbProducer(
  hit: Pick<Api.KbHit, "slot" | "virtual" | "path">,
  producer: KbProducerFilter,
): boolean {
  if (producer === "all") return true;
  const slot = (hit.slot ?? "").trim().toLowerCase();
  switch (producer) {
    case "owner":
      return !isReadOnlyKbItem(hit) && (slot === "" || slot === "owner");
    case "teacher":
      return slot === "advisor:teacher" || slot === "teacher" || slot.startsWith("teacher:");
    case "reviewer":
      return slot === "advisor:reviewer" || slot === "reviewer" || slot.startsWith("reviewer:");
    case "auditor":
      return slot === "advisor:auditor" || slot === "auditor" || slot.startsWith("auditor:");
    case "worker":
      return slot === "worker" || slot.startsWith("worker:");
    case "records":
      return Boolean(isReadOnlyKbItem(hit) || slot === "records" || slot === "judge");
    case "thermy":
      return slot.includes("thermy") || slot.includes("mcp") || slot.includes("delegated");
  }
}

export function getScopedTokensForCollection(
  grants: readonly Api.PolicyGrant[],
  collectionId: string,
): readonly Api.PolicyGrant[] {
  return grants.filter(
    (g) => !g.revoked && Boolean(g.scope?.collectionIds?.includes(collectionId)),
  );
}

export interface ReconciledKbCounts {
  readonly byCollectionId: Readonly<Record<string, number>>;
  readonly virtualByCollectionId: Readonly<Record<string, number>>;
  readonly totalDocs: number;
  readonly sharedDocs: number;
  readonly privateDocs: number;
  readonly campaignDocs: number;
}

export function reconcileKbCollectionCounts(opts: {
  collections: readonly Api.KbCollection[];
  runs?: readonly Pick<Api.RunSummary, "campaignId" | "attemptsCount">[];
  hits?: readonly Pick<Api.KbHit, "collectionId" | "itemId" | "virtual" | "path">[];
}): ReconciledKbCounts {
  const virtualByRunCampaign = new Map<string, number>();
  for (const r of opts.runs ?? []) {
    if (!r.campaignId) continue;
    const perRun = 1 + Math.max(0, r.attemptsCount ?? 0);
    virtualByRunCampaign.set(r.campaignId, (virtualByRunCampaign.get(r.campaignId) ?? 0) + perRun);
  }
  const virtualHitIdsByCol = new Map<string, Set<string>>();
  for (const h of opts.hits ?? []) {
    if (!isReadOnlyKbItem(h)) continue;
    let set = virtualHitIdsByCol.get(h.collectionId);
    if (!set) {
      set = new Set<string>();
      virtualHitIdsByCol.set(h.collectionId, set);
    }
    set.add(h.itemId);
  }

  const byCollectionId: Record<string, number> = {};
  const virtualByCollectionId: Record<string, number> = {};
  let totalDocs = 0;
  let sharedDocs = 0;
  let privateDocs = 0;
  let campaignDocs = 0;

  for (const col of opts.collections) {
    const stored = Math.max(0, col.itemCount ?? 0);
    const fromRuns =
      col.kind === "campaign" && col.campaignId
        ? (virtualByRunCampaign.get(col.campaignId) ?? 0)
        : 0;
    const fromHits = virtualHitIdsByCol.get(col.collectionId)?.size ?? 0;
    const virtualCount = Math.max(fromRuns, fromHits);
    const effective = stored + virtualCount;
    byCollectionId[col.collectionId] = effective;
    virtualByCollectionId[col.collectionId] = virtualCount;
    totalDocs += effective;
    if (col.kind === "shared") sharedDocs += effective;
    else if (col.kind === "private") privateDocs += effective;
    else campaignDocs += effective;
  }

  return {
    byCollectionId,
    virtualByCollectionId,
    totalDocs,
    sharedDocs,
    privateDocs,
    campaignDocs,
  };
}

export function formatKbHeaderMeta(opts: {
  collections: readonly Api.KbCollection[];
  scope: KbScopeSelection;
  selectedCol: Api.KbCollection | null;
  reconciled: ReconciledKbCounts;
  filteredHitsCount?: number;
  hasActiveFilter: boolean;
}): string {
  const { collections, scope, selectedCol, reconciled, filteredHitsCount, hasActiveFilter } = opts;
  if (hasActiveFilter && filteredHitsCount !== undefined) {
    const matchWord = filteredHitsCount === 1 ? "match" : "matches";
    if (selectedCol) {
      const total =
        reconciled.byCollectionId[selectedCol.collectionId] ?? selectedCol.itemCount ?? 0;
      return `${filteredHitsCount} ${matchWord} · ${total} ${total === 1 ? "doc" : "docs"}`;
    }
    return `${collections.length} ${collections.length === 1 ? "collection" : "collections"} · ${filteredHitsCount} ${matchWord}`;
  }
  if (selectedCol) {
    const count = reconciled.byCollectionId[selectedCol.collectionId] ?? selectedCol.itemCount ?? 0;
    const liveCount = reconciled.virtualByCollectionId[selectedCol.collectionId] ?? 0;
    const base = `${count} ${count === 1 ? "doc" : "docs"}`;
    return liveCount > 0 ? `${base} (${liveCount} live)` : base;
  }
  if (scope === "kind:shared") {
    const n = collections.filter((c) => c.kind === "shared").length;
    return `${n} ${n === 1 ? "collection" : "collections"} · ${reconciled.sharedDocs} ${reconciled.sharedDocs === 1 ? "doc" : "docs"}`;
  }
  if (scope === "kind:private") {
    const n = collections.filter((c) => c.kind === "private").length;
    return `${n} ${n === 1 ? "collection" : "collections"} · ${reconciled.privateDocs} ${reconciled.privateDocs === 1 ? "doc" : "docs"}`;
  }
  if (scope === "kind:campaign") {
    const n = collections.filter((c) => c.kind === "campaign").length;
    return `${n} ${n === 1 ? "collection" : "collections"} · ${reconciled.campaignDocs} ${reconciled.campaignDocs === 1 ? "doc" : "docs"}`;
  }
  return `${collections.length} ${collections.length === 1 ? "collection" : "collections"} · ${reconciled.totalDocs} ${reconciled.totalDocs === 1 ? "doc" : "docs"}`;
}

export interface KbTreeCacheEntry {
  readonly loading: boolean;
  readonly entries: readonly Api.KbTreeEntry[];
  readonly error?: string;
}

const hitKey = (h: Pick<Api.KbHit, "collectionId" | "itemId">) => `${h.collectionId}:${h.itemId}`;
const ITEM_KINDS = ["lesson", "plan", "finding", "note", "decision", "doc", "source"] as const;
type ManualItemKind = (typeof ITEM_KINDS)[number];

const COLLECTION_KINDS: readonly { value: Api.KbCollectionKind; label: string }[] = [
  { value: "shared", label: "General (No Campaign)" },
  { value: "private", label: "Private / Agent-Only" },
  { value: "campaign", label: "Campaign" },
];

export function groupKbCollections(cols: readonly Api.KbCollection[]): Readonly<{
  campaigns: readonly Api.KbCollection[];
  shared: readonly Api.KbCollection[];
  privateCols: readonly Api.KbCollection[];
}> {
  const campaigns: Api.KbCollection[] = [];
  const shared: Api.KbCollection[] = [];
  const privateCols: Api.KbCollection[] = [];
  for (const col of cols) {
    if (col.kind === "private") privateCols.push(col);
    else if (col.kind === "shared") shared.push(col);
    else campaigns.push(col);
  }
  return { campaigns, shared, privateCols };
}

export function isReadOnlyKbItem(
  item:
    | Pick<Api.KbItemDetail, "virtual" | "path">
    | Pick<Api.KbTreeEntry, "virtual" | "path">
    | null
    | undefined,
): boolean {
  if (!item) return false;
  return Boolean(item.virtual || (item.path && Api.isAttemptLogPath(item.path)));
}

export function formatKbScopeBadge(col: Pick<Api.KbCollection, "kind">): Readonly<{
  label: string;
  badgeClass: string;
  dotTone: M.Tone;
}> {
  if (col.kind === "shared") {
    return {
      label: "General",
      badgeClass: "border-good-edge bg-good-tint text-good",
      dotTone: "good",
    };
  }
  if (col.kind === "private") {
    return {
      label: "Private",
      badgeClass: "border-needs-edge bg-needs-tint text-needs",
      dotTone: "needs",
    };
  }
  return {
    label: "Campaign",
    badgeClass: "border-working-edge bg-working-tint text-working",
    dotTone: "working",
  };
}

export function buildKbSearchInput(
  opts: Readonly<{
    query: string;
    scope: KbScopeSelection;
    activeFolder: string;
    includeGranted: boolean;
    includeTranscripts: boolean;
    limit?: number;
  }>,
): Api.SearchKbInput {
  const trimmed = opts.query.trim();
  const compiled = parseKbQuery(trimmed);
  const hasInlineScope = Boolean(compiled.filters.scopes?.length);
  const hasInlineCol = Boolean(compiled.filters.collections?.length);
  const hasInlinePath = Boolean(compiled.filters.pathPrefixes?.length);

  let collectionIds: string[] | undefined;
  let collectionKind: Api.KbCollectionKind | undefined;
  let includeGranted: boolean | undefined;

  if (!hasInlineScope && !hasInlineCol) {
    if (opts.scope === "kind:campaign") collectionKind = "campaign";
    else if (opts.scope === "kind:shared") collectionKind = "shared";
    else if (opts.scope === "kind:private") collectionKind = "private";
    else if (opts.scope.startsWith("col:")) {
      collectionIds = [opts.scope.slice(4)];
      if (opts.includeGranted) includeGranted = true;
    }
  }

  const pathPrefix = !hasInlinePath && opts.activeFolder ? opts.activeFolder : undefined;

  return {
    query: trimmed,
    ...(collectionIds ? { collectionIds } : {}),
    ...(collectionKind ? { collectionKind } : {}),
    ...(includeGranted ? { includeGranted } : {}),
    ...(pathPrefix ? { pathPrefix } : {}),
    include_transcripts: opts.includeTranscripts,
    includeAttemptLog: true,
    limit: opts.limit ?? 40,
  };
}

export function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const sub = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...sub);
  }
  return btoa(binary);
}

function outcomeTone(outcome?: string | null): M.Tone {
  const v = (outcome ?? "").trim().toLowerCase();
  if (!v) return "none";
  if (
    v === "promote" ||
    v === "promoted" ||
    v === "improve" ||
    v === "pass" ||
    v === "support" ||
    v === "clean"
  ) {
    return "good";
  }
  if (
    v === "regress" ||
    v === "held" ||
    v === "hold" ||
    v === "pivot" ||
    v === "inconclusive" ||
    v === "defect"
  ) {
    return "needs";
  }
  if (v === "invalid" || v === "fail" || v === "error" || v === "refute" || v === "gaming") {
    return "wrong";
  }
  return "none";
}

function treeCacheKey(collectionId: string, prefix: string): string {
  return `${collectionId}::${prefix}`;
}

export function collectKbTreePrefixesToRefresh(
  opts: Readonly<{
    collectionId: string;
    treeCache: Readonly<Record<string, KbTreeCacheEntry>>;
    openFolders: Readonly<Record<string, boolean>>;
    paths?: readonly (string | null | undefined)[];
    activeFolder?: string;
  }>,
): readonly string[] {
  const prefixes = new Set<string>([""]);
  const colPrefix = `${opts.collectionId}::`;
  for (const key of Object.keys(opts.treeCache)) {
    if (key.startsWith(colPrefix)) {
      prefixes.add(key.slice(colPrefix.length));
    }
  }
  for (const [key, isOpen] of Object.entries(opts.openFolders)) {
    if (isOpen && key.startsWith(colPrefix)) {
      const rel = key.slice(colPrefix.length);
      prefixes.add(rel);
      if (rel) {
        for (const anc of Api.listAncestorPaths(rel)) prefixes.add(anc);
      }
    }
  }
  if (opts.activeFolder) {
    const clean = opts.activeFolder.replace(/^\/+|\/+$/g, "");
    if (clean) {
      prefixes.add(clean);
      for (const anc of Api.listAncestorPaths(clean)) prefixes.add(anc);
    }
  }
  for (const raw of opts.paths ?? []) {
    if (!raw) continue;
    const clean = raw.replace(/^\/+|\/+$/g, "");
    if (!clean) continue;
    const parent = Api.parentKbPath(clean);
    if (parent) {
      prefixes.add(parent);
      for (const anc of Api.listAncestorPaths(parent)) prefixes.add(anc);
    }
  }
  return [...prefixes].sort((a, b) => a.length - b.length || a.localeCompare(b));
}

function sortTreeEntries(entries: readonly Api.KbTreeEntry[]): Api.KbTreeEntry[] {
  return [...entries].sort((a, b) => {
    if (a.type !== b.type) return a.type === "folder" ? -1 : 1;
    if (a.type === "folder") {
      if (a.name === "attempt-log") return -1;
      if (b.name === "attempt-log") return 1;
    }
    return a.name.localeCompare(b.name);
  });
}

function extractDirectChildren(
  entries: readonly Api.KbTreeEntry[],
  prefix: string,
): Api.KbTreeEntry[] {
  const norm = prefix.replace(/^\/+|\/+$/g, "");
  const out: Api.KbTreeEntry[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const cleanPath = entry.path.replace(/^\/+|\/+$/g, "");
    if (!cleanPath) continue;
    let rel = cleanPath;
    if (norm) {
      if (cleanPath === norm || !cleanPath.startsWith(`${norm}/`)) continue;
      rel = cleanPath.slice(norm.length + 1);
    }
    if (!rel || rel.includes("/")) continue;
    const key = `${entry.type}:${cleanPath}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ ...entry, path: cleanPath });
  }
  return sortTreeEntries(out);
}

function renderScopeIcon(kind: Api.KbCollectionKind) {
  if (kind === "private") {
    return <LockIcon className="size-3.5 shrink-0 text-needs" aria-hidden="true" />;
  }
  if (kind === "shared") {
    return <BookOpenIcon className="size-3.5 shrink-0 text-good" aria-hidden="true" />;
  }
  return <FlagIcon className="size-3.5 shrink-0 text-working" aria-hidden="true" />;
}

export interface KbTreeRailProps {
  collections: readonly Api.KbCollection[];
  countsByCollectionId?: Readonly<Record<string, number>>;
  scope: KbScopeSelection;
  viewMode: KbViewMode;
  activeFolder: string;
  selectedItemId: string;
  openCols: Readonly<Record<string, boolean>>;
  openFolders: Readonly<Record<string, boolean>>;
  treeCache: Readonly<Record<string, KbTreeCacheEntry>>;
  loading?: boolean;
  error?: string;
  onRetry?: () => void;
  onSelectQuickScope: (next: "all" | "kind:shared" | "kind:private") => void;
  onToggleCol: (collectionId: string) => void;
  onSelectCol: (collectionId: string) => void;
  onToggleFolder: (collectionId: string, folderPath: string) => void;
  onSelectFolder: (collectionId: string, folderPath: string) => void;
  onSelectFile: (collectionId: string, entry: Api.KbTreeEntry) => void;
}

export function KbTreeRail({
  collections,
  countsByCollectionId,
  scope,
  viewMode,
  activeFolder,
  selectedItemId,
  openCols,
  openFolders,
  treeCache,
  loading = false,
  error = "",
  onRetry,
  onSelectQuickScope,
  onToggleCol,
  onSelectCol,
  onToggleFolder,
  onSelectFolder,
  onSelectFile,
}: KbTreeRailProps) {
  const { campaigns, shared, privateCols } = useMemo(
    () => groupKbCollections(collections),
    [collections],
  );
  const countOf = useCallback(
    (c: Api.KbCollection) => countsByCollectionId?.[c.collectionId] ?? c.itemCount ?? 0,
    [countsByCollectionId],
  );
  const totalDocs = useMemo(
    () => collections.reduce((acc, c) => acc + countOf(c), 0),
    [collections, countOf],
  );
  const sharedDocs = useMemo(
    () => shared.reduce((acc, c) => acc + countOf(c), 0),
    [countOf, shared],
  );
  const privateDocs = useMemo(
    () => privateCols.reduce((acc, c) => acc + countOf(c), 0),
    [countOf, privateCols],
  );

  const renderFolderChildren = (colId: string, prefix: string, depth: number) => {
    const cache = treeCache[treeCacheKey(colId, prefix)];
    if (cache?.loading && !cache.entries.length) {
      return <div className="py-1 pl-5 font-mono text-[11px] text-quiet">Loading…</div>;
    }
    if (cache?.error) {
      return <div className="py-1 pl-5 text-[11px] text-wrong">{cache.error}</div>;
    }
    const items = extractDirectChildren(cache?.entries ?? [], prefix);
    if (!items.length) {
      return <div className="py-1 pl-5 font-mono text-[11px] text-quiet">Empty</div>;
    }
    return (
      <div className="flex flex-col gap-0.5 pl-3">
        {items.map((entry) => {
          if (entry.type === "folder") {
            const fKey = treeCacheKey(colId, entry.path);
            const isOpen = Boolean(openFolders[fKey]);
            const isSel =
              scope === `col:${colId}` && viewMode === "folder" && activeFolder === entry.path;
            const isLive = Boolean(entry.virtual || Api.isAttemptLogPath(entry.path));
            const FolderGly = isOpen ? FolderOpenIcon : FolderIcon;
            return (
              <div key={fKey} className="flex flex-col">
                <div className="flex items-center gap-0.5">
                  <button
                    type="button"
                    aria-expanded={isOpen}
                    aria-label={`Toggle folder ${entry.name}`}
                    onClick={() => onToggleFolder(colId, entry.path)}
                    className="inline-flex size-6 flex-none cursor-pointer items-center justify-center rounded-xs text-quiet outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {isOpen ? (
                      <ChevronDownIcon className="size-3" aria-hidden="true" />
                    ) : (
                      <ChevronRightIcon className="size-3" aria-hidden="true" />
                    )}
                  </button>
                  <button
                    type="button"
                    data-testid={`kb-tree-folder-${colId}-${entry.path}`}
                    aria-current={isSel ? "true" : undefined}
                    onClick={() => onSelectFolder(colId, entry.path)}
                    className={`flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-xs px-1.5 py-1 text-left text-xs outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring ${
                      isSel
                        ? "bg-muted/70 font-semibold text-foreground shadow-[inset_2px_0_0_var(--brand-accent)]"
                        : "text-soft hover:bg-muted/60 hover:text-foreground"
                    }`}
                  >
                    <FolderGly
                      className={`size-3.5 shrink-0 ${isLive ? "text-brand-accent" : "text-quiet"}`}
                      aria-hidden="true"
                    />
                    <span className="min-w-0 flex-1 truncate font-mono text-[11.5px]">
                      {entry.name}/
                    </span>
                    {entry.path === Api.ATTEMPT_LOG_PREFIX && (
                      <P.Badge
                        variant="outline"
                        className="h-4 border-border bg-brand-accent-tint px-1 font-mono text-[9.5px] text-brand-accent"
                      >
                        live
                      </P.Badge>
                    )}
                    {entry.childCount !== undefined && (
                      <span className="font-mono text-[10px] text-quiet tabular-nums">
                        {entry.childCount}
                      </span>
                    )}
                  </button>
                </div>
                {isOpen && depth < 12 && renderFolderChildren(colId, entry.path, depth + 1)}
              </div>
            );
          }

          const isFileSel =
            scope === `col:${colId}` &&
            viewMode === "doc" &&
            Boolean(entry.itemId && selectedItemId === entry.itemId);
          const isLiveFile = Boolean(entry.virtual || Api.isAttemptLogPath(entry.path));
          return (
            <button
              key={entry.itemId ?? entry.path}
              type="button"
              data-testid={`kb-tree-file-${entry.itemId ?? entry.path}`}
              aria-current={isFileSel ? "true" : undefined}
              onClick={() => onSelectFile(colId, entry)}
              title={entry.title ? `${entry.path} — ${entry.title}` : entry.path}
              className={`ml-5 flex min-w-0 cursor-pointer items-center gap-1.5 rounded-xs px-1.5 py-1 text-left text-xs outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring ${
                isFileSel
                  ? "bg-muted/70 font-semibold text-foreground shadow-[inset_2px_0_0_var(--brand-accent)]"
                  : "text-soft hover:bg-muted/60 hover:text-foreground"
              }`}
            >
              <FileTextIcon
                className={`size-3 shrink-0 ${isLiveFile ? "text-brand-accent" : "text-quiet"}`}
                aria-hidden="true"
              />
              <span className="min-w-0 flex-1 truncate font-mono text-[11.5px]">{entry.name}</span>
            </button>
          );
        })}
      </div>
    );
  };

  const renderGroup = (
    groupTestId: string,
    title: string,
    list: readonly Api.KbCollection[],
    emptyHint: string,
  ) => (
    <div data-testid={groupTestId} className="flex flex-col gap-0.5 border-t pt-2.5">
      <div className="flex items-center justify-between px-2 py-0.5 text-[11px] font-semibold text-quiet">
        <span>{title}</span>
        <span className="font-mono tabular-nums">{list.length}</span>
      </div>
      {list.length === 0 ? (
        <div className="px-2 py-1 text-[11.5px] text-quiet">{emptyHint}</div>
      ) : (
        list.map((col) => {
          const isOpen = Boolean(openCols[col.collectionId]);
          const isSelCol =
            scope === `col:${col.collectionId}` && viewMode === "folder" && !activeFolder;
          return (
            <div key={col.collectionId} className="flex flex-col">
              <div className="flex items-center gap-0.5">
                <button
                  type="button"
                  aria-expanded={isOpen}
                  aria-label={`Toggle collection ${col.name}`}
                  onClick={() => onToggleCol(col.collectionId)}
                  className="inline-flex size-6 flex-none cursor-pointer items-center justify-center rounded-xs text-quiet outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {isOpen ? (
                    <ChevronDownIcon className="size-3" aria-hidden="true" />
                  ) : (
                    <ChevronRightIcon className="size-3" aria-hidden="true" />
                  )}
                </button>
                <button
                  type="button"
                  data-testid={`kb-tree-col-${col.collectionId}`}
                  aria-current={isSelCol ? "true" : undefined}
                  onClick={() => onSelectCol(col.collectionId)}
                  title={col.description || col.name}
                  className={`flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-xs px-1.5 py-1 text-left text-[12.5px] outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring ${
                    isSelCol
                      ? "bg-muted/70 font-semibold text-foreground shadow-[inset_2px_0_0_var(--brand-accent)]"
                      : "text-soft hover:bg-muted/60 hover:text-foreground"
                  }`}
                >
                  {renderScopeIcon(col.kind)}
                  <span className="min-w-0 flex-1 truncate">{col.name}</span>
                  {col.autoGrantNewCampaigns && (
                    <span
                      title="Auto-granted to new campaigns"
                      className="font-mono text-[9.5px] font-semibold text-good"
                    >
                      auto
                    </span>
                  )}
                  {(countsByCollectionId?.[col.collectionId] !== undefined ||
                    col.itemCount !== undefined) && (
                    <span
                      data-testid={`kb-tree-col-count-${col.collectionId}`}
                      className="font-mono text-[10.5px] text-quiet tabular-nums"
                    >
                      {countOf(col)}
                    </span>
                  )}
                </button>
              </div>
              {isOpen && renderFolderChildren(col.collectionId, "", 1)}
            </div>
          );
        })
      )}
    </div>
  );

  if (loading) return <M.Loading what="Loading knowledge tree" />;
  if (error) return <M.Failure said={error} again={onRetry} />;

  return (
    <nav
      aria-label="Knowledge collections and folders"
      data-testid="kb-tree-rail"
      className="flex flex-col gap-2"
    >
      <div className="flex flex-col gap-0.5">
        <button
          type="button"
          data-testid="kb-quick-scope-all"
          aria-current={scope === "all" ? "true" : undefined}
          onClick={() => onSelectQuickScope("all")}
          className={`flex w-full cursor-pointer items-center gap-2 rounded-xs px-2 py-1.5 text-left text-[12.5px] outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring ${
            scope === "all"
              ? "bg-muted/70 font-semibold text-foreground shadow-[inset_2px_0_0_var(--brand-accent)]"
              : "text-soft hover:bg-muted/60 hover:text-foreground"
          }`}
        >
          <SearchIcon className="size-3.5 shrink-0 text-quiet" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate">All accessible KB</span>
          <span
            data-testid="kb-quick-scope-all-count"
            className="font-mono text-[10.5px] text-quiet tabular-nums"
          >
            {totalDocs}
          </span>
        </button>
        <button
          type="button"
          data-testid="kb-quick-scope-shared"
          aria-current={scope === "kind:shared" ? "true" : undefined}
          onClick={() => onSelectQuickScope("kind:shared")}
          className={`flex w-full cursor-pointer items-center gap-2 rounded-xs px-2 py-1.5 text-left text-[12.5px] outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring ${
            scope === "kind:shared"
              ? "bg-muted/70 font-semibold text-foreground shadow-[inset_2px_0_0_var(--brand-accent)]"
              : "text-soft hover:bg-muted/60 hover:text-foreground"
          }`}
        >
          <M.Dot tone="good" className="size-1.5" />
          <span className="min-w-0 flex-1 truncate">General (no campaign)</span>
          <span
            data-testid="kb-quick-scope-shared-count"
            className="font-mono text-[10.5px] text-quiet tabular-nums"
          >
            {sharedDocs}
          </span>
        </button>
        <button
          type="button"
          data-testid="kb-quick-scope-private"
          aria-current={scope === "kind:private" ? "true" : undefined}
          onClick={() => onSelectQuickScope("kind:private")}
          className={`flex w-full cursor-pointer items-center gap-2 rounded-xs px-2 py-1.5 text-left text-[12.5px] outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring ${
            scope === "kind:private"
              ? "bg-muted/70 font-semibold text-foreground shadow-[inset_2px_0_0_var(--brand-accent)]"
              : "text-soft hover:bg-muted/60 hover:text-foreground"
          }`}
        >
          <M.Dot tone="needs" className="size-1.5" />
          <span className="min-w-0 flex-1 truncate">Private / Agents</span>
          <span
            data-testid="kb-quick-scope-private-count"
            className="font-mono text-[10.5px] text-quiet tabular-nums"
          >
            {privateDocs}
          </span>
        </button>
      </div>

      {renderGroup("kb-group-campaigns", "Campaigns", campaigns, "No campaign collections yet.")}
      {renderGroup(
        "kb-group-shared",
        "General (No Campaign)",
        shared,
        "No general collections yet.",
      )}
      {renderGroup("kb-group-private", "Private / Agents", privateCols, "No private vaults yet.")}
    </nav>
  );
}

export interface KbAccessBarProps {
  collection: Api.KbCollection;
  allCollections: readonly Api.KbCollection[];
  reads: readonly Api.KbGrant[];
  readBy: readonly Api.KbGrant[];
  scopedTokens?: readonly Api.PolicyGrant[];
  open: boolean;
  loading?: boolean;
  busy?: boolean;
  error?: string;
  grantTargetId: string;
  onToggleOpen: () => void;
  onChangeGrantTarget: (id: string) => void;
  onAddGrant: (e: FormEvent) => void;
  onRevokeGrant: (granteeCollection: string, targetCollection: string) => void;
  onToggleAutoGrant: (next: boolean) => void;
  onNavigate?: (hash: string) => void;
}

export function KbAccessBar({
  collection,
  allCollections,
  reads,
  readBy,
  scopedTokens = [],
  open,
  loading = false,
  busy = false,
  error = "",
  grantTargetId,
  onToggleOpen,
  onChangeGrantTarget,
  onAddGrant,
  onRevokeGrant,
  onToggleAutoGrant,
}: KbAccessBarProps) {
  const selectId = useId();
  const colNames = useMemo(
    () => new Map(allCollections.map((c) => [c.collectionId, c.name])),
    [allCollections],
  );
  const grantableCols = useMemo(() => {
    if (collection.kind !== "campaign") return [];
    const grantedTargets = new Set(reads.map((g) => g.targetCollection));
    return allCollections.filter(
      (c) =>
        c.collectionId !== collection.collectionId &&
        c.kind !== "private" &&
        !grantedTargets.has(c.collectionId),
    );
  }, [allCollections, collection, reads]);

  if (collection.kind === "private") {
    return (
      <div
        data-testid="kb-access-bar"
        className="overflow-hidden rounded-md border border-needs-edge bg-needs-card text-xs"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <M.Dot tone="needs" className="size-1.5" />
            <strong className="font-semibold text-needs">
              Private · Owner &amp; scoped tokens
            </strong>
            <span className="font-mono text-[11px] text-soft">Isolated from all campaigns</span>
            {scopedTokens.length > 0 && (
              <span
                data-testid="kb-private-scoped-summary"
                className="inline-flex flex-wrap items-center gap-1"
              >
                {scopedTokens.map((tok) => (
                  <P.Badge
                    key={tok.id}
                    variant="outline"
                    data-testid={`kb-private-token-chip-${tok.id}`}
                    className="h-4.5 border-needs-edge bg-background/80 px-1.5 font-mono text-[10px] text-needs"
                  >
                    {tok.label}
                  </P.Badge>
                ))}
              </span>
            )}
          </div>
          <P.Button
            type="button"
            variant="ghost"
            size="xs"
            data-testid="kb-access-toggle"
            aria-expanded={open}
            onClick={onToggleOpen}
          >
            {open ? "Hide" : "Access"}
          </P.Button>
        </div>
        {open && (
          <div
            data-testid="kb-access-panel"
            className="flex flex-wrap items-center justify-between gap-2.5 border-t border-needs-edge bg-background/70 px-3 py-2.5"
          >
            <div className="flex min-w-0 flex-1 flex-col gap-2 text-soft">
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                <span className="font-semibold text-foreground">Authorized principals:</span>
                <P.Badge variant="outline" className="font-mono text-[10.5px]">
                  Owner session
                </P.Badge>
                {scopedTokens.length > 0 ? (
                  scopedTokens.map((tok) => (
                    <P.Badge
                      key={tok.id}
                      variant="outline"
                      data-testid={`kb-private-token-${tok.id}`}
                      className="border-needs-edge bg-needs-tint font-mono text-[10.5px] text-needs"
                    >
                      {tok.label} ({tok.principalKind})
                    </P.Badge>
                  ))
                ) : (
                  <span className="font-mono text-[11px] text-quiet">
                    No minted tokens scoped to this vault yet
                  </span>
                )}
              </div>
              <span>
                Campaign Workers, Teachers, Reviewers, and Auditors cannot read or write private
                vaults. Mint immutable <code className="font-mono">PolicyScope.collectionIds</code>{" "}
                tokens in Setup.
              </span>
            </div>
            <P.Button asChild variant="outline" size="xs" className="shrink-0">
              <a data-testid="kb-link-policy-grants" href="#/setup/tokens">
                <ExternalLinkIcon className="size-3" aria-hidden="true" />
                Setup › Policy &amp; Grants
              </a>
            </P.Button>
          </div>
        )}
      </div>
    );
  }

  if (collection.kind === "shared") {
    const autoOn = Boolean(collection.autoGrantNewCampaigns);
    return (
      <div
        data-testid="kb-access-bar"
        className="overflow-hidden rounded-md border bg-card text-xs"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 bg-surface-header/60 px-3 py-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <M.Dot tone="good" className="size-1.5" />
            <strong className="font-semibold text-foreground">
              Access ({readBy.length} granted)
            </strong>
            <span className="font-mono text-[11px] text-quiet">
              General KB · Auto-grant {autoOn ? "ON" : "OFF"}
            </span>
          </div>
          <P.Button
            type="button"
            variant="ghost"
            size="xs"
            data-testid="kb-access-toggle"
            aria-expanded={open}
            onClick={onToggleOpen}
          >
            {open ? "Hide" : "Manage"}
          </P.Button>
        </div>
        {open && (
          <div data-testid="kb-access-panel" className="flex flex-col gap-2.5 border-t px-3 py-2.5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-soft">
                <span className="font-semibold text-foreground">Read by campaigns:</span>
                {readBy.length === 0 ? (
                  <span className="text-quiet">None (manual opt-in)</span>
                ) : (
                  readBy.map((g) => (
                    <span
                      key={`${g.granteeCollection}->${g.targetCollection}`}
                      className="inline-flex items-center gap-1 rounded-sm border bg-sidebar px-2 py-0.5 font-mono text-[11px] text-foreground"
                    >
                      <span>{colNames.get(g.granteeCollection) ?? g.granteeCollection}</span>
                      <button
                        type="button"
                        disabled={busy}
                        aria-label={`Revoke read grant for ${colNames.get(g.granteeCollection) ?? g.granteeCollection}`}
                        onClick={() => onRevokeGrant(g.granteeCollection, g.targetCollection)}
                        className="cursor-pointer text-quiet hover:text-wrong disabled:opacity-40"
                      >
                        <XIcon className="size-3" aria-hidden="true" />
                      </button>
                    </span>
                  ))
                )}
              </div>
              <div className="flex items-center gap-2">
                <label
                  htmlFor={`${selectId}-autogrant`}
                  className="cursor-pointer text-xs font-medium text-foreground select-none"
                >
                  Auto-grant to new campaigns
                </label>
                <P.Switch
                  id={`${selectId}-autogrant`}
                  data-testid="kb-autogrant-switch"
                  checked={autoOn}
                  disabled={busy}
                  onCheckedChange={(checked) => onToggleAutoGrant(Boolean(checked))}
                />
              </div>
            </div>
            {error && <M.FormError>{error}</M.FormError>}
          </div>
        )}
      </div>
    );
  }

  return (
    <div data-testid="kb-access-bar" className="overflow-hidden rounded-md border bg-card text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2 bg-surface-header/60 px-3 py-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <M.Dot tone="working" className="size-1.5" />
          <strong className="font-semibold text-foreground">Access ({reads.length} granted)</strong>
          {reads.length > 0 && (
            <span className="truncate font-mono text-[11px] text-quiet">
              {reads.map((g) => colNames.get(g.targetCollection) ?? g.targetCollection).join(", ")}
            </span>
          )}
        </div>
        <P.Button
          type="button"
          variant="ghost"
          size="xs"
          data-testid="kb-access-toggle"
          aria-expanded={open}
          onClick={onToggleOpen}
        >
          {open ? "Hide grants" : "Manage grants"}
        </P.Button>
      </div>
      {open && (
        <div data-testid="kb-access-panel" className="flex flex-col gap-2.5 border-t px-3 py-2.5">
          {loading ? (
            <M.Loading what="Loading collection grants" />
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-1.5 sm:shrink-0">
                <span className="font-semibold text-foreground">Reads via kb_grants:</span>
                <P.Badge variant="outline" className="font-mono text-[10.5px]">
                  Own ({collection.name})
                </P.Badge>
                {reads.map((g) => (
                  <span
                    key={`${g.granteeCollection}->${g.targetCollection}`}
                    className="inline-flex items-center gap-1 rounded-sm border bg-sidebar px-2 py-0.5 font-mono text-[11px] text-foreground"
                  >
                    <span>{colNames.get(g.targetCollection) ?? g.targetCollection}</span>
                    <button
                      type="button"
                      disabled={busy}
                      aria-label={`Revoke read grant for ${colNames.get(g.targetCollection) ?? g.targetCollection}`}
                      onClick={() => onRevokeGrant(g.granteeCollection, g.targetCollection)}
                      className="cursor-pointer text-quiet hover:text-wrong disabled:opacity-40"
                    >
                      <XIcon className="size-3" aria-hidden="true" />
                    </button>
                  </span>
                ))}
                {readBy.length > 0 && (
                  <span className="ml-1 font-mono text-[11px] text-quiet">
                    Read by:{" "}
                    {readBy
                      .map((g) => colNames.get(g.granteeCollection) ?? g.granteeCollection)
                      .join(", ")}
                  </span>
                )}
              </div>

              {grantableCols.length > 0 ? (
                <form
                  onSubmit={onAddGrant}
                  className="flex flex-wrap items-center gap-2 border-t pt-2"
                >
                  <label htmlFor={selectId} className="shrink-0 font-medium text-soft">
                    Grant read access
                  </label>
                  <M.Select
                    id={selectId}
                    value={grantTargetId}
                    disabled={busy}
                    onChange={(e) => onChangeGrantTarget(e.target.value)}
                    className="min-w-[180px] flex-1 [&_select]:h-8 [&_select]:text-base sm:[&_select]:text-xs"
                  >
                    {grantableCols.map((c) => (
                      <P.NativeSelectOption key={c.collectionId} value={c.collectionId}>
                        {c.name} ({c.kind === "shared" ? "General" : "Campaign"})
                      </P.NativeSelectOption>
                    ))}
                  </M.Select>
                  <P.Button
                    type="submit"
                    size="xs"
                    variant="outline"
                    disabled={busy || !grantTargetId}
                  >
                    {busy ? "Granting..." : "+ Grant read"}
                  </P.Button>
                </form>
              ) : (
                <div className="font-mono text-[11px] text-quiet">
                  Private vaults are structurally blocked from campaign grants.
                </div>
              )}
              {error && <M.FormError>{error}</M.FormError>}
            </>
          )}
        </div>
      )}
    </div>
  );
}

export interface KbDocumentPaneProps {
  collection: Api.KbCollection | null;
  detail: Api.KbItemDetail | null;
  fallbackHit: Api.KbHit | null;
  loading: boolean;
  error: string;
  editing: boolean;
  saving: boolean;
  deleting: boolean;
  confirmDelete: boolean;
  editError: string;
  editDraft: Readonly<{
    title: string;
    path: string;
    kind: ManualItemKind;
    content: string;
  }>;
  copiedUri: boolean;
  onRetry: () => void;
  onNavigateFolder: (collectionId: string, folderPath: string) => void;
  onCopyUri: (uri: string) => void;
  onStartEdit: () => void;
  onCancelEdit: () => void;
  onChangeDraft: (
    patch: Partial<{ title: string; path: string; kind: ManualItemKind; content: string }>,
  ) => void;
  onSaveEdit: (e: FormEvent) => void;
  onRequestDelete: (next: boolean) => void;
  onConfirmDelete: () => void;
}

export function KbDocumentPane({
  collection,
  detail,
  fallbackHit,
  loading,
  error,
  editing,
  saving,
  deleting,
  confirmDelete,
  editError,
  editDraft,
  copiedUri,
  onRetry,
  onNavigateFolder,
  onCopyUri,
  onStartEdit,
  onCancelEdit,
  onChangeDraft,
  onSaveEdit,
  onRequestDelete,
  onConfirmDelete,
}: KbDocumentPaneProps) {
  const editId = useId();
  const itemId = detail?.itemId ?? fallbackHit?.itemId ?? "";
  const colId = detail?.collectionId ?? fallbackHit?.collectionId ?? collection?.collectionId ?? "";
  const colName = collection?.name ?? colId;
  const rawPath = detail?.path ?? fallbackHit?.path ?? "";
  const isVirtual = isReadOnlyKbItem(detail ?? fallbackHit);
  const pathSegs = rawPath ? rawPath.split("/").filter(Boolean) : [];
  const dirSegs = pathSegs.length > 1 ? pathSegs.slice(0, -1) : [];
  const fileName = pathSegs.at(-1) ?? detail?.title ?? fallbackHit?.title ?? itemId;
  const mcpUri = rawPath ? `kb://${colName}/${rawPath}` : `kb://${colName}/${itemId}`;
  const slot = detail?.slot ?? fallbackHit?.slot;
  const outcome = detail?.outcome ?? fallbackHit?.outcome;
  const runId = detail?.runId ?? fallbackHit?.runId;
  const versions = detail?.versions ?? [];

  if (!itemId) {
    return (
      <M.Nothing>
        Select a folder or document from the tree, or search across collections above.
      </M.Nothing>
    );
  }

  return (
    <article
      aria-label="Knowledge document reader"
      data-testid="kb-document-pane"
      className="flex min-w-0 flex-col gap-3.5 rounded-md border bg-card p-4"
    >
      <div className="flex flex-col gap-2 border-b pb-3 sm:flex-row sm:items-start sm:justify-between sm:gap-2.5">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <nav
            aria-label="Document path breadcrumbs"
            data-testid="kb-breadcrumbs"
            className="flex min-w-0 flex-wrap items-center gap-1 break-words font-mono text-xs text-quiet"
          >
            <button
              type="button"
              onClick={() => colId && onNavigateFolder(colId, "")}
              className="cursor-pointer rounded-xs text-soft hover:text-brand-accent hover:underline"
            >
              {colName}
            </button>
            {dirSegs.map((seg, i) => {
              const prefix = dirSegs.slice(0, i + 1).join("/");
              return (
                <Fragment key={prefix}>
                  <span aria-hidden="true">/</span>
                  <button
                    type="button"
                    onClick={() => colId && onNavigateFolder(colId, prefix)}
                    className="cursor-pointer rounded-xs text-soft hover:text-brand-accent hover:underline"
                  >
                    {seg}
                  </button>
                </Fragment>
              );
            })}
            <span aria-hidden="true">/</span>
            <span className="font-semibold text-foreground">{fileName}</span>
          </nav>

          <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] text-quiet">
            <span>{detail?.kind ?? fallbackHit?.kind ?? "note"}</span>
            {slot && (
              <>
                <span>·</span>
                <span>{slot}</span>
              </>
            )}
            {detail && (
              <>
                <span>·</span>
                <span>v{detail.version}</span>
              </>
            )}
            {detail?.updatedAt && (
              <>
                <span>·</span>
                <span>{Api.formatRelativeAge(detail.updatedAt)}</span>
              </>
            )}
            {detail?.filename && (
              <>
                <span>·</span>
                <span>{detail.filename}</span>
              </>
            )}
            {outcome && (
              <>
                <span>·</span>
                <M.Status tone={outcomeTone(outcome)}>{outcome}</M.Status>
              </>
            )}
            {runId && (
              <>
                <span>·</span>
                <a
                  href={`#/runs/${encodeURIComponent(runId)}`}
                  className="text-brand-accent underline-offset-2 hover:underline"
                >
                  {runId}
                </a>
              </>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 sm:shrink-0">
          {isVirtual && (
            <P.Badge
              variant="outline"
              data-testid="kb-readonly-badge"
              className="border-border bg-brand-accent-tint font-mono text-[10.5px] text-brand-accent"
            >
              Live view · Read-only
            </P.Badge>
          )}
          <P.Button type="button" variant="outline" size="xs" onClick={() => onCopyUri(mcpUri)}>
            {copiedUri ? (
              <>
                <CheckIcon className="size-3 text-good" aria-hidden="true" />
                Copied URI
              </>
            ) : (
              <>
                <CopyIcon className="size-3" aria-hidden="true" />
                Copy URI
              </>
            )}
          </P.Button>
          {!isVirtual && detail && !editing && (
            <>
              <P.Button
                type="button"
                variant="outline"
                size="xs"
                data-testid="kb-btn-edit"
                onClick={onStartEdit}
              >
                <Edit3Icon className="size-3" aria-hidden="true" />
                Edit / Move
              </P.Button>
              {!confirmDelete ? (
                <P.Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  data-testid="kb-btn-delete"
                  disabled={deleting}
                  onClick={() => onRequestDelete(true)}
                  className="text-wrong hover:bg-wrong-tint hover:text-wrong"
                >
                  <Trash2Icon className="size-3" aria-hidden="true" />
                  Delete
                </P.Button>
              ) : (
                <div className="inline-flex items-center gap-1">
                  <P.Button
                    type="button"
                    variant="outline"
                    size="xs"
                    disabled={deleting}
                    onClick={() => onRequestDelete(false)}
                  >
                    Cancel
                  </P.Button>
                  <M.Act
                    type="button"
                    look="red"
                    data-testid="kb-btn-confirm-delete"
                    disabled={deleting}
                    onClick={onConfirmDelete}
                    className="h-6.5 px-2 text-xs"
                  >
                    {deleting ? "Deleting..." : "Confirm delete"}
                  </M.Act>
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {editing && !isVirtual && detail ? (
        <form data-testid="kb-inline-editor" onSubmit={onSaveEdit} className="flex flex-col gap-3">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <M.Field
              label="Title"
              help="Document title shown in the tree and search results."
              htmlFor={`${editId}-title`}
            >
              <M.TextInput
                id={`${editId}-title`}
                required
                value={editDraft.title}
                onChange={(e) => onChangeDraft({ title: e.target.value })}
                className="h-9 max-w-none text-base sm:h-8 sm:text-xs"
              />
            </M.Field>
            <M.Field
              label="Nested path (move / rename)"
              htmlFor={`${editId}-path`}
              help="POSIX relative path, e.g. lessons/cuda/warp-mask.md (attempt-log/ is reserved)."
            >
              <M.TextInput
                id={`${editId}-path`}
                value={editDraft.path}
                onChange={(e) => onChangeDraft({ path: e.target.value })}
                placeholder="lessons/topic.md"
                className="h-9 max-w-none font-mono text-base sm:h-8 sm:text-xs"
              />
            </M.Field>
          </div>
          <M.Field
            label="Kind"
            help="Category used for filtering and ranking."
            htmlFor={`${editId}-kind`}
          >
            <M.Select
              id={`${editId}-kind`}
              value={editDraft.kind}
              onChange={(e) => onChangeDraft({ kind: e.target.value as ManualItemKind })}
              className="max-w-[220px] [&_select]:h-8 [&_select]:text-base sm:[&_select]:text-xs"
            >
              {ITEM_KINDS.map((k) => (
                <P.NativeSelectOption key={k} value={k}>
                  {k}
                </P.NativeSelectOption>
              ))}
            </M.Select>
          </M.Field>
          <M.Field
            label="Markdown content"
            help="Indexed immediately for full-text search."
            htmlFor={`${editId}-content`}
          >
            <M.TextArea
              id={`${editId}-content`}
              rows={10}
              value={editDraft.content}
              onChange={(e) => onChangeDraft({ content: e.target.value })}
              className="max-w-none font-mono text-base sm:text-xs"
            />
          </M.Field>
          {editError && <M.FormError>{editError}</M.FormError>}
          <div className="flex flex-wrap items-center justify-end gap-2">
            <M.Act
              type="button"
              disabled={saving}
              onClick={onCancelEdit}
              className="h-8 px-3 text-xs"
            >
              Cancel
            </M.Act>
            <M.Act
              type="submit"
              look="main"
              data-testid="kb-btn-save-edit"
              disabled={saving || !editDraft.title.trim()}
              className="h-8 px-3 text-xs"
            >
              {saving ? "Saving..." : `Save v${detail.version + 1}`}
            </M.Act>
          </div>
        </form>
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-base font-semibold text-foreground">
              {detail?.title ?? fallbackHit?.title}
            </h2>
            <M.CopyId id={itemId} label="item ID" />
          </div>

          {loading && !detail ? (
            <M.Loading what="Loading full document" />
          ) : error && !detail ? (
            <div className="flex flex-col gap-2">
              <M.Failure said={error} again={onRetry} />
              {fallbackHit?.snippet && (
                <div className="whitespace-pre-wrap text-[13px] leading-relaxed text-soft">
                  {fallbackHit.snippet}
                </div>
              )}
            </div>
          ) : detail?.mime === "application/json" || rawPath.endsWith(".json") ? (
            <pre className="m-0 overflow-x-auto rounded-md border bg-sidebar/50 p-3.5 font-mono text-xs leading-relaxed text-foreground">
              {detail?.content ?? fallbackHit?.snippet ?? ""}
            </pre>
          ) : (
            <div className="min-w-0 overflow-x-auto text-[13.5px] leading-relaxed text-foreground">
              <LazyMarkdown mode="static" parseIncompleteMarkdown={false}>
                {detail ? detail.content || "(empty)" : (fallbackHit?.snippet ?? "")}
              </LazyMarkdown>
            </div>
          )}

          {versions.length > 0 && (
            <div className="border-t pt-2.5">
              <M.Fold title={`Version history (${versions.length})`}>
                <div className="flex flex-col gap-2">
                  {versions.map((ver) => (
                    <div
                      key={ver.version}
                      className="flex flex-col gap-1 rounded-sm border bg-sidebar/40 p-2.5 text-xs"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2 text-quiet">
                        <div className="flex flex-wrap items-center gap-2">
                          <strong className="font-mono font-semibold text-foreground">
                            v{ver.version}
                          </strong>
                          <span className="font-medium text-soft">{ver.title}</span>
                          {ver.path && (
                            <code className="font-mono text-[11px] text-quiet">{ver.path}</code>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5 font-mono text-[11px]">
                          <span>{ver.by}</span>
                          <span>·</span>
                          <span>{Api.formatRelativeAge(ver.at)}</span>
                        </div>
                      </div>
                      <div className="whitespace-pre-wrap text-xs leading-relaxed text-soft">
                        {ver.body}
                      </div>
                    </div>
                  ))}
                </div>
              </M.Fold>
            </div>
          )}
        </>
      )}
    </article>
  );
}

export function KbSearchResultsSection({
  hits,
  colById,
  activeQuery,
  producer,
  scopeChipLabel,
  includeTranscripts,
  viewMode,
  effectiveItemId,
  onSelectHit,
}: {
  hits: readonly Api.KbHit[] | null;
  colById: ReadonlyMap<string, Api.KbCollection>;
  activeQuery: string;
  producer: KbProducerFilter;
  scopeChipLabel: string;
  includeTranscripts: boolean;
  viewMode: KbViewMode;
  effectiveItemId: string;
  onSelectHit: (hit: Api.KbHit) => void;
}) {
  const hasActiveFilter = Boolean(activeQuery || producer !== "all");
  const producerLabel =
    KB_PRODUCER_OPTIONS.find((opt) => opt.value === producer)?.label ?? producer;

  const listBody =
    hits === null ? (
      <div className="p-4">
        <M.Loading what="Searching knowledge base" />
      </div>
    ) : hits.length === 0 ? (
      <div className="p-4 text-xs text-quiet">
        {activeQuery
          ? `No matches for "${activeQuery}"${producer !== "all" ? ` from ${producerLabel}` : ""}.`
          : producer !== "all"
            ? `No documents produced by ${producerLabel} in this scope.`
            : "No documents in this scope yet."}
      </div>
    ) : (
      <div className="divide-y">
        {hits.map((h) => {
          const k = hitKey(h);
          const isSel = viewMode === "doc" && effectiveItemId === h.itemId;
          const hitCol = colById.get(h.collectionId);
          const badge = hitCol ? formatKbScopeBadge(hitCol) : null;
          return (
            <button
              key={k}
              type="button"
              aria-current={isSel ? "true" : undefined}
              onClick={() => onSelectHit(h)}
              className={`flex w-full cursor-pointer flex-col gap-1 px-3.5 py-2.5 text-left text-xs outline-none transition-colors hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring ${
                isSel ? "bg-muted/60" : "bg-background"
              }`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                  {badge && (
                    <P.Badge
                      variant="outline"
                      className={`h-4.5 px-1.5 font-mono text-[10px] ${badge.badgeClass}`}
                    >
                      {badge.label}
                    </P.Badge>
                  )}
                  <strong className="break-words text-[13px] font-semibold text-foreground">
                    {h.title}
                  </strong>
                  {h.path && (
                    <span className="break-all font-mono text-[11px] text-quiet sm:break-words">
                      {hitCol ? `${hitCol.name}/` : ""}
                      {h.path}
                    </span>
                  )}
                  {isReadOnlyKbItem(h) && (
                    <P.Badge
                      variant="outline"
                      className="h-4.5 border-border bg-brand-accent-tint px-1.5 font-mono text-[9.5px] text-brand-accent"
                    >
                      live
                    </P.Badge>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-2 font-mono text-[11px] text-quiet tabular-nums">
                  {h.slot && <span>{h.slot}</span>}
                  {(activeQuery || h.score > 0) && <span>{h.score.toFixed(3)}</span>}
                </div>
              </div>
              {h.snippet && <p className="m-0 line-clamp-2 text-[12px] text-soft">{h.snippet}</p>}
            </button>
          );
        })}
      </div>
    );

  if (!hasActiveFilter) {
    const countLabel = hits === null ? "…" : String(hits.length);
    const scopeSuffix = scopeChipLabel ? ` · ${scopeChipLabel}` : "";
    return (
      <section
        aria-label="Recent documents"
        data-testid="kb-search-results"
        data-recent-fold="true"
        className="min-w-0"
      >
        <M.Fold title={`Recent documents (${countLabel})${scopeSuffix}`}>
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-quiet">
            <span className="font-mono text-[11px]">
              {scopeChipLabel || "All accessible KB"}
              {!includeTranscripts ? " · transcripts excluded" : ""}
            </span>
          </div>
          <div className="overflow-hidden rounded-md border bg-card">{listBody}</div>
        </M.Fold>
      </section>
    );
  }

  const heading =
    activeQuery && producer !== "all"
      ? `Search results for "${activeQuery}" · ${producerLabel}`
      : activeQuery
        ? `Search results for "${activeQuery}"`
        : `Documents by ${producerLabel}`;

  return (
    <section
      aria-label="Search results"
      data-testid="kb-search-results"
      className="overflow-hidden rounded-md border bg-card"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-surface-header px-3.5 py-2 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <strong className="font-semibold text-foreground">{heading}</strong>
          <P.Badge variant="outline" className="font-mono text-[10.5px] tabular-nums">
            {hits ? `${hits.length} ${hits.length === 1 ? "hit" : "hits"}` : "…"}
          </P.Badge>
        </div>
        <span className="font-mono text-[11px] text-quiet">
          {scopeChipLabel || "All accessible KB"}
          {!includeTranscripts ? " · transcripts excluded" : ""}
        </span>
      </div>
      {listBody}
    </section>
  );
}

export function KnowledgeView({
  client,
  onNavigate,
}: {
  client: ThermiteClient;
  onNavigate?: (hash: string) => void;
}) {
  const id = useId();
  const toolbarSlots = usePluginSlots("knowledge.toolbar");

  const [scope, setScope] = useState<KbScopeSelection>("all");
  const [viewMode, setViewMode] = useState<KbViewMode>("doc");
  const [activeFolder, setActiveFolder] = useState("");
  const [includeGranted, setIncludeGranted] = useState(false);
  const [query, setQuery] = useState("");
  const [activeQuery, setActiveQuery] = useState("");
  const [producer, setProducer] = useState<KbProducerFilter>("all");
  const [includeTranscripts, setIncludeTranscripts] = useState(false);

  const [treeCollapsed, setTreeCollapsed] = useState(false);
  const [mobileTreeOpen, setMobileTreeOpen] = useState(false);
  const [openCols, setOpenCols] = useState<Record<string, boolean>>({});
  const [openFolders, setOpenFolders] = useState<Record<string, boolean>>({});
  const [treeCache, setTreeCache] = useState<Record<string, KbTreeCacheEntry>>({});
  const [accessOpen, setAccessOpen] = useState(false);

  const [hits, setHits] = useState<Api.KbHit[] | null>(null);
  const [unscopedHits, setUnscopedHits] = useState<Api.KbHit[] | null>(null);
  const [selectedItemId, setSelectedItemId] = useState("");
  const [selectedHitKey, setSelectedHitKey] = useState("");
  const [sSt, setSSt] = useState({ busy: false, err: "" });
  const [itemSt, setItemSt] = useState<{
    loading: boolean;
    err: string;
    item: Api.KbItemDetail | null;
  }>({ loading: false, err: "", item: null });
  const [grantsSt, setGrantsSt] = useState<{
    loading: boolean;
    busy: boolean;
    err: string;
    reads: Api.KbGrant[];
    readBy: Api.KbGrant[];
  }>({ loading: false, busy: false, err: "", reads: [], readBy: [] });
  const [grantTargetId, setGrantTargetId] = useState("");

  // Inline editor & delete state
  const [editing, setEditing] = useState(false);
  const [savingEdit, setSavingEdit] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [editError, setEditError] = useState("");
  const [copiedUri, setCopiedUri] = useState(false);
  const [editDraft, setEditDraft] = useState<{
    title: string;
    path: string;
    kind: ManualItemKind;
    content: string;
  }>({ title: "", path: "", kind: "note", content: "" });

  // Modals: new collection, new folder, & new doc / upload
  const [dlg, setDlg] = useState<"col" | "item" | "folder" | null>(null);
  const [itemModalTab, setItemModalTab] = useState<"write" | "upload">("write");
  const [dSt, setDSt] = useState({ busy: false, err: "" });
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [uploadPath, setUploadPath] = useState("");
  const [uploadTitle, setUploadTitle] = useState("");
  const [folderColId, setFolderColId] = useState("");
  const [folderPathInput, setFolderPathInput] = useState("");

  const [colAutoGrant, setColAutoGrant] = useState(false);

  const searchSeqRef = useRef(0);
  const itemSeqRef = useRef(0);
  const grantsSeqRef = useRef(0);
  const treeCacheRef = useRef(treeCache);
  treeCacheRef.current = treeCache;
  const openFoldersRef = useRef(openFolders);
  openFoldersRef.current = openFolders;

  const colF = useForm({
    name: "",
    kind: "shared" as Api.KbCollectionKind,
    cid: "",
    desc: "",
  });
  const itF = useForm({
    colId: "",
    kind: "lesson" as ManualItemKind,
    path: "",
    title: "",
    content: "",
  });

  const view = useAsync(async () => {
    const colsRes = await Api.listKbCollections({}, client);
    return { collections: colsRes.collections };
  });
  const auxView = useAsync(async (signal) => {
    const [runsRes, tokensRes] = await Promise.all([
      Api.listRuns(client, { archived: false, includeCost: false }, { signal }).catch(() => ({
        runs: [] as Api.RunSummary[],
      })),
      Api.listTokens({ includeRevoked: false }, client).catch(() => ({
        grants: [] as Api.PolicyGrant[],
      })),
    ]);
    return { runs: runsRes.runs, grants: tokensRes.grants };
  }, "knowledge-aux");
  const cols = view.data?.collections ?? [];
  const runs = auxView.data?.runs ?? [];
  const policyGrants = auxView.data?.grants ?? [];
  const colById = useMemo(() => new Map(cols.map((c) => [c.collectionId, c])), [cols]);

  const selectedCol = useMemo(
    () => (scope.startsWith("col:") ? (colById.get(scope.slice(4)) ?? null) : null),
    [colById, scope],
  );

  const loadTree = useCallback(
    async (collectionId: string, prefix = "", force = false) => {
      const k = treeCacheKey(collectionId, prefix);
      const existing = treeCacheRef.current[k];
      if (!force && existing && !existing.error && !existing.loading) return;
      setTreeCache((prev) => ({
        ...prev,
        [k]: { loading: true, entries: prev[k]?.entries ?? [] },
      }));
      try {
        const res = await Api.getKbTree(
          {
            collectionId,
            ...(prefix ? { prefix } : {}),
            depth: 2,
          },
          client,
        );
        setTreeCache((prev) => ({
          ...prev,
          [k]: { loading: false, entries: res.entries },
        }));
      } catch (e) {
        setTreeCache((prev) => ({
          ...prev,
          [k]: { loading: false, entries: [], error: Api.errMsg(e) },
        }));
      }
    },
    [client],
  );

  const runSearch = useCallback(
    async (opts: {
      q: string;
      nextScope: KbScopeSelection;
      nextFolder: string;
      nextGranted: boolean;
      nextTx: boolean;
      preferItemId?: string;
    }) => {
      const seq = ++searchSeqRef.current;
      const trimmed = opts.q.trim();
      setSSt({ busy: true, err: "" });
      setActiveQuery(trimmed);
      try {
        const res = await Api.searchKb(
          buildKbSearchInput({
            query: trimmed,
            scope: opts.nextScope,
            activeFolder: opts.nextFolder,
            includeGranted: opts.nextGranted,
            includeTranscripts: opts.nextTx,
            limit: 100,
          }),
          client,
        );
        if (seq !== searchSeqRef.current) return;
        setHits(res.hits);
        if (opts.nextScope === "all" && !trimmed && !opts.nextFolder) {
          setUnscopedHits(res.hits);
        }
        if (opts.preferItemId) {
          const hit = res.hits.find((h) => h.itemId === opts.preferItemId);
          setSelectedItemId(opts.preferItemId);
          if (hit) setSelectedHitKey(hitKey(hit));
        } else {
          setSelectedHitKey((prev) => {
            if (prev && res.hits.some((h) => hitKey(h) === prev)) return prev;
            return res.hits[0] ? hitKey(res.hits[0]) : "";
          });
          setSelectedItemId((prev) => {
            if (prev && res.hits.some((h) => h.itemId === prev)) return prev;
            return res.hits[0]?.itemId ?? "";
          });
        }
        setSSt({ busy: false, err: "" });
      } catch (e) {
        if (seq !== searchSeqRef.current) return;
        setSSt({ busy: false, err: Api.errMsg(e) });
      }
    },
    [client],
  );

  useEffect(() => {
    void runSearch({
      q: "",
      nextScope: "all",
      nextFolder: "",
      nextGranted: false,
      nextTx: false,
    });
  }, [runSearch]);

  const visibleHits = useMemo(() => {
    if (hits === null) return null;
    if (producer === "all") return hits;
    return hits.filter((h) => matchesKbProducer(h, producer));
  }, [hits, producer]);

  const activeHit = useMemo(() => {
    const pool = visibleHits && visibleHits.length > 0 ? visibleHits : hits;
    if (!pool || pool.length === 0) return null;
    if (selectedItemId) {
      const byId =
        pool.find((h) => h.itemId === selectedItemId) ??
        hits?.find((h) => h.itemId === selectedItemId);
      if (byId) return byId;
    }
    if (selectedHitKey) {
      const byKey =
        pool.find((h) => hitKey(h) === selectedHitKey) ??
        hits?.find((h) => hitKey(h) === selectedHitKey);
      if (byKey) return byKey;
    }
    return pool[0] ?? null;
  }, [hits, selectedHitKey, selectedItemId, visibleHits]);

  const loadItemDetail = useCallback(
    async (itemId: string) => {
      const seq = ++itemSeqRef.current;
      setItemSt((prev) => ({
        loading: true,
        err: "",
        item: prev.item?.itemId === itemId ? prev.item : null,
      }));
      try {
        const res = await Api.getKbItem(itemId, client);
        if (seq !== itemSeqRef.current) return;
        setItemSt({ loading: false, err: "", item: res.item });
      } catch (e) {
        if (seq !== itemSeqRef.current) return;
        setItemSt({ loading: false, err: Api.errMsg(e), item: null });
      }
    },
    [client],
  );

  const effectiveItemId = viewMode === "doc" ? selectedItemId || activeHit?.itemId || "" : "";

  useEffect(() => {
    setEditing(false);
    setConfirmDelete(false);
    setEditError("");
    if (!effectiveItemId) {
      itemSeqRef.current += 1;
      setItemSt({ loading: false, err: "", item: null });
      return;
    }
    void loadItemDetail(effectiveItemId);
  }, [effectiveItemId, loadItemDetail]);

  const loadGrants = useCallback(
    async (collectionId: string) => {
      const seq = ++grantsSeqRef.current;
      setGrantsSt((prev) => ({ ...prev, loading: true, err: "" }));
      try {
        const [readsRes, readByRes] = await Promise.all([
          Api.listKbGrants({ granteeCollection: collectionId }, client),
          Api.listKbGrants({ targetCollection: collectionId }, client),
        ]);
        if (seq !== grantsSeqRef.current) return;
        setGrantsSt({
          loading: false,
          busy: false,
          err: "",
          reads: readsRes.grants,
          readBy: readByRes.grants,
        });
      } catch (e) {
        if (seq !== grantsSeqRef.current) return;
        setGrantsSt((prev) => ({ ...prev, loading: false, busy: false, err: Api.errMsg(e) }));
      }
    },
    [client],
  );

  useEffect(() => {
    if (!selectedCol || selectedCol.kind === "private") {
      grantsSeqRef.current += 1;
      setGrantsSt({ loading: false, busy: false, err: "", reads: [], readBy: [] });
      setGrantTargetId("");
      return;
    }
    void loadGrants(selectedCol.collectionId);
  }, [selectedCol, loadGrants]);

  const grantableCols = useMemo(() => {
    if (selectedCol?.kind !== "campaign") return [];
    const grantedTargets = new Set(grantsSt.reads.map((g) => g.targetCollection));
    return cols.filter(
      (c) =>
        c.collectionId !== selectedCol.collectionId &&
        c.kind !== "private" &&
        !grantedTargets.has(c.collectionId),
    );
  }, [cols, grantsSt.reads, selectedCol]);

  useEffect(() => {
    if (!grantableCols.length) {
      if (grantTargetId) setGrantTargetId("");
      return;
    }
    if (!grantableCols.some((c) => c.collectionId === grantTargetId)) {
      setGrantTargetId(grantableCols[0]?.collectionId ?? "");
    }
  }, [grantableCols, grantTargetId]);

  const refreshCollectionTrees = useCallback(
    async (
      collectionId: string,
      paths: readonly (string | null | undefined)[] = [],
      folderHint?: string,
    ) => {
      const prefixes = collectKbTreePrefixesToRefresh({
        collectionId,
        treeCache: treeCacheRef.current,
        openFolders: openFoldersRef.current,
        paths,
        activeFolder: folderHint,
      });
      await Promise.all(prefixes.map((prefix) => loadTree(collectionId, prefix, true)));
    },
    [loadTree],
  );

  const expandAncestorsForPath = useCallback((collectionId: string, rawPath?: string | null) => {
    if (!rawPath) return;
    const clean = rawPath.replace(/^\/+|\/+$/g, "");
    const parent = clean ? Api.parentKbPath(clean) : "";
    if (!parent) return;
    const toOpen = [parent, ...Api.listAncestorPaths(parent)];
    setOpenFolders((prev) => {
      const next = { ...prev };
      for (const folder of toOpen) next[treeCacheKey(collectionId, folder)] = true;
      return next;
    });
  }, []);

  const refreshActiveScope = useCallback(
    async (preferItemId?: string) => {
      await view.reload();
      if (selectedCol) {
        await refreshCollectionTrees(selectedCol.collectionId, [], activeFolder);
      }
      await runSearch({
        q: query,
        nextScope: scope,
        nextFolder: activeFolder,
        nextGranted: includeGranted,
        nextTx: includeTranscripts,
        ...(preferItemId ? { preferItemId } : {}),
      });
    },
    [
      activeFolder,
      includeGranted,
      includeTranscripts,
      query,
      refreshCollectionTrees,
      runSearch,
      scope,
      selectedCol,
      view,
    ],
  );

  const onSelectQuickScope = (next: "all" | "kind:shared" | "kind:private") => {
    setScope(next);
    setActiveFolder("");
    setIncludeGranted(false);
    setAccessOpen(false);
    setViewMode("doc");
    setMobileTreeOpen(false);
    void runSearch({
      q: query,
      nextScope: next,
      nextFolder: "",
      nextGranted: false,
      nextTx: includeTranscripts,
    });
  };

  const onToggleCol = (colId: string) => {
    const nextOpen = !openCols[colId];
    setOpenCols((prev) => ({ ...prev, [colId]: nextOpen }));
    if (nextOpen) void loadTree(colId, "");
  };

  const onSelectCol = (colId: string) => {
    const nextScope: KbScopeSelection = `col:${colId}`;
    setScope(nextScope);
    setActiveFolder("");
    setIncludeGranted(false);
    setAccessOpen(false);
    setViewMode("folder");
    setOpenCols((prev) => ({ ...prev, [colId]: true }));
    setMobileTreeOpen(false);
    void loadTree(colId, "");
    void runSearch({
      q: query,
      nextScope,
      nextFolder: "",
      nextGranted: false,
      nextTx: includeTranscripts,
    });
  };

  const onToggleFolder = (colId: string, folderPath: string) => {
    const k = treeCacheKey(colId, folderPath);
    const nextOpen = !openFolders[k];
    setOpenFolders((prev) => ({ ...prev, [k]: nextOpen }));
    if (nextOpen) void loadTree(colId, folderPath);
  };

  const onSelectFolder = (colId: string, folderPath: string) => {
    const nextScope: KbScopeSelection = `col:${colId}`;
    setScope(nextScope);
    setActiveFolder(folderPath);
    setViewMode("folder");
    setOpenCols((prev) => ({ ...prev, [colId]: true }));
    if (folderPath) {
      const ancestors = Api.listAncestorPaths(folderPath);
      setOpenFolders((prev) => {
        const next = { ...prev, [treeCacheKey(colId, folderPath)]: true };
        for (const anc of ancestors) next[treeCacheKey(colId, anc)] = true;
        return next;
      });
    }
    setMobileTreeOpen(false);
    void loadTree(colId, folderPath);
    void runSearch({
      q: query,
      nextScope,
      nextFolder: folderPath,
      nextGranted: includeGranted,
      nextTx: includeTranscripts,
    });
  };

  const onSelectFile = (colId: string, entry: Api.KbTreeEntry) => {
    if (!entry.itemId) return;
    const nextScope: KbScopeSelection = `col:${colId}`;
    setScope(nextScope);
    setViewMode("doc");
    setSelectedItemId(entry.itemId);
    setSelectedHitKey(`${colId}:${entry.itemId}`);
    setOpenCols((prev) => ({ ...prev, [colId]: true }));
    setMobileTreeOpen(false);
  };

  const onSearchSubmit = (e: FormEvent) => {
    e.preventDefault();
    void runSearch({
      q: query,
      nextScope: scope,
      nextFolder: activeFolder,
      nextGranted: includeGranted,
      nextTx: includeTranscripts,
    });
  };

  const onClearQuery = () => {
    setQuery("");
    void runSearch({
      q: "",
      nextScope: scope,
      nextFolder: activeFolder,
      nextGranted: includeGranted,
      nextTx: includeTranscripts,
    });
  };

  const onToggleTranscripts = (exclude: boolean) => {
    const nextTx = !exclude;
    setIncludeTranscripts(nextTx);
    void runSearch({
      q: query,
      nextScope: scope,
      nextFolder: activeFolder,
      nextGranted: includeGranted,
      nextTx,
    });
  };

  const onToggleIncludeGranted = () => {
    const next = !includeGranted;
    setIncludeGranted(next);
    void runSearch({
      q: query,
      nextScope: scope,
      nextFolder: activeFolder,
      nextGranted: next,
      nextTx: includeTranscripts,
    });
  };

  const onClearScopeChip = () => {
    if (activeFolder && selectedCol) {
      setActiveFolder("");
      void runSearch({
        q: query,
        nextScope: scope,
        nextFolder: "",
        nextGranted: includeGranted,
        nextTx: includeTranscripts,
      });
      return;
    }
    setScope("all");
    setActiveFolder("");
    setIncludeGranted(false);
    setAccessOpen(false);
    setViewMode("doc");
    void runSearch({
      q: query,
      nextScope: "all",
      nextFolder: "",
      nextGranted: false,
      nextTx: includeTranscripts,
    });
  };

  const onAddGrant = async (e: FormEvent) => {
    e.preventDefault();
    if (!selectedCol || !grantTargetId) return;
    setGrantsSt((prev) => ({ ...prev, busy: true, err: "" }));
    try {
      await Api.grantKbCollection(selectedCol.collectionId, grantTargetId, client);
      await loadGrants(selectedCol.collectionId);
    } catch (er) {
      setGrantsSt((prev) => ({ ...prev, busy: false, err: Api.errMsg(er) }));
    }
  };

  const onRevokeGrant = (granteeCollection: string, targetCollection: string) => {
    if (!selectedCol) return;
    setGrantsSt((prev) => ({ ...prev, busy: true, err: "" }));
    void Api.revokeKbGrant(granteeCollection, targetCollection, client).then(
      () => loadGrants(selectedCol.collectionId),
      (er) => setGrantsSt((prev) => ({ ...prev, busy: false, err: Api.errMsg(er) })),
    );
  };

  const onToggleAutoGrant = (next: boolean) => {
    if (selectedCol?.kind !== "shared") return;
    setGrantsSt((prev) => ({ ...prev, busy: true, err: "" }));
    void Api.updateKbCollection(
      { collectionId: selectedCol.collectionId, autoGrantNewCampaigns: next },
      client,
    )
      .then(
        () => view.reload(),
        (er) => setGrantsSt((prev) => ({ ...prev, err: Api.errMsg(er) })),
      )
      .finally(() => setGrantsSt((prev) => ({ ...prev, busy: false })));
  };

  const openDialog = (next: "col" | "item" | "folder" | null, defaultPath?: string) => {
    setDSt({ busy: false, err: "" });
    setUploadFile(null);
    setUploadTitle("");
    setUploadPath(defaultPath ?? "");
    if (next === "col") {
      setColAutoGrant(false);
    }
    if (next === "folder") {
      const targetColId =
        selectedCol?.collectionId || folderColId || itF.values.colId || cols[0]?.collectionId || "";
      const basePrefix =
        defaultPath !== undefined
          ? defaultPath
          : activeFolder && !Api.isAttemptLogPath(activeFolder)
            ? `${activeFolder}/`
            : "";
      setFolderColId(targetColId);
      setFolderPathInput(basePrefix);
    }
    if (next === "item") {
      const targetColId =
        selectedCol?.collectionId || itF.values.colId || cols[0]?.collectionId || "";
      const safeFolder =
        defaultPath ??
        (activeFolder && !Api.isAttemptLogPath(activeFolder) ? `${activeFolder}/` : "");
      itF.set({
        ...(targetColId ? { colId: targetColId } : {}),
        path: safeFolder,
      });
      setItemModalTab("write");
    }
    setDlg(next);
  };

  const onCreateFolder = async (e: FormEvent) => {
    e.preventDefault();
    const targetColId = folderColId || selectedCol?.collectionId || cols[0]?.collectionId || "";
    const cleanFolder = folderPathInput.trim().replace(/^\/+|\/+$/g, "");
    if (!targetColId) {
      setDSt({ busy: false, err: "Select a collection for this folder." });
      return;
    }
    if (!cleanFolder) {
      setDSt({ busy: false, err: "Enter a folder path (for example, lessons/cuda)." });
      return;
    }
    const readmePath = `${cleanFolder}/README.md`;
    const check = Api.validateKbPath(readmePath);
    if (!check.ok) {
      setDSt({ busy: false, err: check.error });
      return;
    }
    if (Api.isAttemptLogPath(cleanFolder) || Api.isAttemptLogPath(check.path)) {
      setDSt({
        busy: false,
        err: "attempt-log/ is a live read-only view and cannot accept new folders.",
      });
      return;
    }
    const folderName = cleanFolder.split("/").at(-1) ?? cleanFolder;
    setDSt({ busy: true, err: "" });
    try {
      const created = await Api.writeKbItem(
        {
          collectionId: targetColId,
          kind: "note",
          title: `${folderName} index`,
          path: check.path,
          content: `# ${folderName}\n\nFolder created for organizing notes and findings.\n`,
        },
        client,
      );
      setDlg(null);
      setFolderPathInput("");
      expandAncestorsForPath(targetColId, created.path);
      await Promise.all([
        view.reload(),
        refreshCollectionTrees(targetColId, [created.path], cleanFolder),
      ]);
      onSelectFolder(targetColId, cleanFolder);
    } catch (er) {
      setDSt({ busy: false, err: Api.errMsg(er) });
    } finally {
      setDSt((s) => ({ ...s, busy: false }));
    }
  };

  const onCreateCol = (e: FormEvent) => {
    e.preventDefault();
    setDSt({ busy: true, err: "" });
    const v = colF.values;
    const body: Api.CreateKbCollectionInput = {
      name: v.name.trim(),
      kind: v.kind,
      ...(v.kind === "campaign" && v.cid.trim() ? { campaignId: v.cid.trim() } : {}),
      ...(v.desc.trim() ? { description: v.desc.trim() } : {}),
      ...(v.kind === "shared" ? { autoGrantNewCampaigns: colAutoGrant } : {}),
    };
    void Api.createKbCollection(body, client)
      .then(
        async (created) => {
          colF.reset();
          setColAutoGrant(false);
          itF.set({ colId: created.collectionId });
          setDlg(null);
          await view.reload();
          onSelectCol(created.collectionId);
        },
        (er) => setDSt({ busy: false, err: Api.errMsg(er) }),
      )
      .finally(() => setDSt((s) => ({ ...s, busy: false })));
  };

  const onWriteItem = (e: FormEvent) => {
    e.preventDefault();
    const v = itF.values;
    const rawPath = v.path.trim().replace(/\/+$/, "");
    if (rawPath) {
      const check = Api.validateKbPath(rawPath);
      if (!check.ok) {
        setDSt({ busy: false, err: check.error });
        return;
      }
      if (Api.isAttemptLogPath(check.path)) {
        setDSt({
          busy: false,
          err: "attempt-log/ is a live read-only view and cannot be written.",
        });
        return;
      }
    }
    setDSt({ busy: true, err: "" });
    void Api.writeKbItem(
      {
        collectionId: v.colId,
        kind: v.kind,
        title: v.title.trim(),
        content: v.content,
        ...(rawPath ? { path: rawPath } : {}),
      },
      client,
    )
      .then(
        async (created) => {
          itF.set({ title: "", content: "", path: "" });
          setDlg(null);
          setScope(`col:${created.collectionId}`);
          setViewMode("doc");
          setSelectedItemId(created.itemId);
          setOpenCols((prev) => ({ ...prev, [created.collectionId]: true }));
          expandAncestorsForPath(created.collectionId, created.path);
          await Promise.all([
            view.reload(),
            refreshCollectionTrees(created.collectionId, [created.path], activeFolder),
            runSearch({
              q: query,
              nextScope: `col:${created.collectionId}`,
              nextFolder: "",
              nextGranted: false,
              nextTx: includeTranscripts,
              preferItemId: created.itemId,
            }),
          ]);
        },
        (er) => setDSt({ busy: false, err: Api.errMsg(er) }),
      )
      .finally(() => setDSt((s) => ({ ...s, busy: false })));
  };

  const onFilePick = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0] ?? null;
    if (!file) {
      setUploadFile(null);
      return;
    }
    if (file.size > Api.MAX_KB_UPLOAD_DECODED_BYTES) {
      setDSt({
        busy: false,
        err: `File exceeds the ${Math.round(Api.MAX_KB_UPLOAD_DECODED_BYTES / (1024 * 1024))} MiB upload limit.`,
      });
      setUploadFile(null);
      return;
    }
    setDSt({ busy: false, err: "" });
    setUploadFile(file);
    if (!uploadTitle.trim()) setUploadTitle(file.name);
    if (!uploadPath.trim()) {
      const folder = activeFolder && !Api.isAttemptLogPath(activeFolder) ? activeFolder : "uploads";
      setUploadPath(`${folder}/${file.name}`);
    }
  };

  const onUploadItem = async (e: FormEvent) => {
    e.preventDefault();
    if (!uploadFile) {
      setDSt({ busy: false, err: "Select a file to upload." });
      return;
    }
    if (uploadFile.size > Api.MAX_KB_UPLOAD_DECODED_BYTES) {
      setDSt({
        busy: false,
        err: `File exceeds the ${Math.round(Api.MAX_KB_UPLOAD_DECODED_BYTES / (1024 * 1024))} MiB upload limit.`,
      });
      return;
    }
    const cleanPath = uploadPath.trim().replace(/\/+$/, "");
    if (cleanPath) {
      const check = Api.validateKbPath(cleanPath);
      if (!check.ok) {
        setDSt({ busy: false, err: check.error });
        return;
      }
      if (Api.isAttemptLogPath(check.path)) {
        setDSt({ busy: false, err: "attempt-log/ is read-only and cannot accept uploads." });
        return;
      }
    }
    setDSt({ busy: true, err: "" });
    try {
      const buf = await uploadFile.arrayBuffer();
      const contentBase64 = bytesToBase64(new Uint8Array(buf));
      const uploaded = await Api.uploadKbItem(
        {
          collectionId: itF.values.colId,
          filename: uploadFile.name,
          ...(uploadFile.type ? { mime: uploadFile.type } : {}),
          contentBase64,
          ...(cleanPath ? { path: cleanPath } : {}),
          ...(uploadTitle.trim() ? { title: uploadTitle.trim() } : {}),
          kind: itF.values.kind,
        },
        client,
      );
      setDlg(null);
      setUploadFile(null);
      setScope(`col:${uploaded.collectionId}`);
      setViewMode("doc");
      setSelectedItemId(uploaded.itemId);
      setOpenCols((prev) => ({ ...prev, [uploaded.collectionId]: true }));
      expandAncestorsForPath(uploaded.collectionId, uploaded.path);
      await Promise.all([
        view.reload(),
        refreshCollectionTrees(uploaded.collectionId, [uploaded.path], activeFolder),
        runSearch({
          q: query,
          nextScope: `col:${uploaded.collectionId}`,
          nextFolder: "",
          nextGranted: false,
          nextTx: includeTranscripts,
          preferItemId: uploaded.itemId,
        }),
      ]);
    } catch (er) {
      setDSt({ busy: false, err: Api.errMsg(er) });
    } finally {
      setDSt((s) => ({ ...s, busy: false }));
    }
  };

  const detail =
    itemSt.item && effectiveItemId && itemSt.item.itemId === effectiveItemId ? itemSt.item : null;

  const onStartEdit = () => {
    if (!detail || isReadOnlyKbItem(detail)) return;
    const knownKind = ITEM_KINDS.includes(detail.kind as ManualItemKind)
      ? (detail.kind as ManualItemKind)
      : "note";
    setEditDraft({
      title: detail.title,
      path: detail.path ?? "",
      kind: knownKind,
      content: detail.content,
    });
    setEditError("");
    setConfirmDelete(false);
    setEditing(true);
  };

  const onSaveEdit = async (e: FormEvent) => {
    e.preventDefault();
    if (!detail) return;
    const cleanPath = editDraft.path.trim().replace(/\/+$/, "");
    if (cleanPath) {
      const check = Api.validateKbPath(cleanPath);
      if (!check.ok) {
        setEditError(check.error);
        return;
      }
      if (Api.isAttemptLogPath(check.path)) {
        setEditError("attempt-log/ is a live read-only path.");
        return;
      }
    }
    setSavingEdit(true);
    setEditError("");
    try {
      const previousPath = detail.path;
      const res = await Api.updateKbItem(
        {
          itemId: detail.itemId,
          title: editDraft.title.trim(),
          content: editDraft.content,
          path: cleanPath || null,
          kind: editDraft.kind,
          expectedVersion: detail.version,
        },
        client,
      );
      setItemSt({ loading: false, err: "", item: res.item });
      setEditing(false);
      expandAncestorsForPath(res.item.collectionId, res.item.path);
      await Promise.all([
        refreshCollectionTrees(res.item.collectionId, [previousPath, res.item.path], activeFolder),
        runSearch({
          q: query,
          nextScope: scope,
          nextFolder: activeFolder,
          nextGranted: includeGranted,
          nextTx: includeTranscripts,
          preferItemId: res.item.itemId,
        }),
      ]);
    } catch (er) {
      setEditError(Api.errMsg(er));
    } finally {
      setSavingEdit(false);
    }
  };

  const onConfirmDelete = async () => {
    if (!detail) return;
    setDeleting(true);
    setEditError("");
    try {
      const deletedColId = detail.collectionId;
      const deletedPath = detail.path;
      await Api.deleteKbItem(detail.itemId, client);
      setConfirmDelete(false);
      setEditing(false);
      setSelectedItemId("");
      setItemSt({ loading: false, err: "", item: null });
      setViewMode("folder");
      await Promise.all([
        view.reload(),
        refreshCollectionTrees(deletedColId, [deletedPath], activeFolder),
        runSearch({
          q: query,
          nextScope: scope,
          nextFolder: activeFolder,
          nextGranted: includeGranted,
          nextTx: includeTranscripts,
        }),
      ]);
    } catch (er) {
      setEditError(Api.errMsg(er));
    } finally {
      setDeleting(false);
    }
  };

  const onCopyUri = (uri: string) => {
    void M.copyText(uri).then((ok) => {
      if (!ok) return;
      setCopiedUri(true);
      window.setTimeout(() => setCopiedUri(false), 2000);
    });
  };

  const docCol = useMemo(() => {
    const cid = detail?.collectionId ?? activeHit?.collectionId;
    if (cid) return colById.get(cid) ?? selectedCol;
    return selectedCol;
  }, [activeHit?.collectionId, colById, detail?.collectionId, selectedCol]);

  const scopeChipLabel = useMemo(() => {
    if (selectedCol && activeFolder) return `${selectedCol.name}/${activeFolder}/`;
    if (selectedCol) return `${selectedCol.name}/`;
    if (scope === "kind:shared") return "General/";
    if (scope === "kind:private") return "Private/";
    if (scope === "kind:campaign") return "Campaigns/";
    return "";
  }, [activeFolder, scope, selectedCol]);

  const reconciledCounts = useMemo(
    () =>
      reconcileKbCollectionCounts({
        collections: cols,
        runs,
        hits: unscopedHits ?? hits ?? undefined,
      }),
    [cols, hits, runs, unscopedHits],
  );

  const selectedColScopedTokens = useMemo(
    () =>
      selectedCol?.kind === "private"
        ? getScopedTokensForCollection(policyGrants, selectedCol.collectionId)
        : [],
    [policyGrants, selectedCol],
  );

  const hasActiveFilter = Boolean(activeQuery || producer !== "all");

  const headerTitle = selectedCol
    ? selectedCol.name
    : scope === "kind:shared"
      ? "General KB"
      : scope === "kind:private"
        ? "Private / Agents"
        : scope === "kind:campaign"
          ? "Campaign KBs"
          : "Knowledge";
  const headerMeta = useMemo(
    () =>
      formatKbHeaderMeta({
        collections: cols,
        scope,
        selectedCol,
        reconciled: reconciledCounts,
        filteredHitsCount: visibleHits?.length,
        hasActiveFilter,
      }),
    [cols, hasActiveFilter, reconciledCounts, scope, selectedCol, visibleHits?.length],
  );

  const showSearchResultsList = Boolean(hasActiveFilter || !selectedCol || includeGranted);
  const currentFolderCache = selectedCol
    ? treeCache[treeCacheKey(selectedCol.collectionId, activeFolder)]
    : undefined;
  const folderChildren = useMemo(
    () => extractDirectChildren(currentFolderCache?.entries ?? [], activeFolder),
    [activeFolder, currentFolderCache?.entries],
  );
  const isLiveFolder = Boolean(activeFolder && Api.isAttemptLogPath(activeFolder));
  const folderBreadcrumbs = activeFolder ? activeFolder.split("/").filter(Boolean) : [];
  const colOpts = cols.map((c) => ({
    value: c.collectionId,
    label: `${c.name} (${c.kind === "shared" ? "General" : c.kind})`,
  }));

  const treeRailNode = (
    <KbTreeRail
      collections={cols}
      countsByCollectionId={reconciledCounts.byCollectionId}
      scope={scope}
      viewMode={viewMode}
      activeFolder={activeFolder}
      selectedItemId={effectiveItemId}
      openCols={openCols}
      openFolders={openFolders}
      treeCache={treeCache}
      loading={view.loading}
      error={view.error ?? ""}
      onRetry={() => void view.reload()}
      onSelectQuickScope={onSelectQuickScope}
      onToggleCol={onToggleCol}
      onSelectCol={onSelectCol}
      onToggleFolder={onToggleFolder}
      onSelectFolder={onSelectFolder}
      onSelectFile={onSelectFile}
    />
  );

  return (
    <M.Workbench>
      <M.WorkbenchBar
        title={headerTitle}
        meta={headerMeta}
        actions={
          <>
            <P.Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="kb-mobile-tree-btn"
              onClick={() => setMobileTreeOpen(true)}
              className="lg:hidden"
            >
              <PanelLeftOpenIcon className="size-3.5" aria-hidden="true" />
              Tree
            </P.Button>
            <P.Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={treeCollapsed ? "Expand knowledge tree" : "Collapse knowledge tree"}
              title={treeCollapsed ? "Show tree" : "Hide tree"}
              onClick={() => setTreeCollapsed((v) => !v)}
              className="hidden lg:inline-flex"
            >
              {treeCollapsed ? (
                <PanelLeftOpenIcon className="size-4" aria-hidden="true" />
              ) : (
                <PanelLeftCloseIcon className="size-4" aria-hidden="true" />
              )}
            </P.Button>
            <M.Act icon={PlusIcon} onClick={() => openDialog("col")} className="h-8 px-2.5 text-xs">
              New collection
            </M.Act>
            <M.Act
              icon={FolderPlusIcon}
              disabled={!cols.length}
              data-testid="kb-new-folder-btn"
              onClick={() => openDialog("folder")}
              className="h-8 px-2.5 text-xs"
            >
              New folder
            </M.Act>
            <M.Act
              look={editing ? "plain" : "main"}
              icon={UploadIcon}
              disabled={!cols.length}
              data-testid="kb-new-doc-btn"
              onClick={() => openDialog("item")}
              className="h-8 px-3 text-xs"
            >
              New doc / Upload
            </M.Act>
          </>
        }
      />

      {/* Unified Scoped Search & Plugin Toolbar */}
      <form
        onSubmit={onSearchSubmit}
        data-testid="kb-toolbar"
        className="flex flex-none flex-wrap items-center gap-2 border-b bg-sidebar/40 px-4 py-2"
      >
        {scopeChipLabel && (
          <span
            data-testid="kb-scope-chip"
            className="inline-flex h-7 items-center gap-1 rounded-sm border border-border bg-background px-2 font-mono text-[11.5px] text-foreground"
          >
            <span className="text-quiet">in:</span>
            <span className="max-w-[200px] truncate">{scopeChipLabel}</span>
            <button
              type="button"
              aria-label="Clear scope filter"
              onClick={onClearScopeChip}
              className="inline-flex size-6 cursor-pointer items-center justify-center rounded-xs text-quiet hover:bg-muted hover:text-foreground"
            >
              <XIcon className="size-3" aria-hidden="true" />
            </button>
          </span>
        )}

        {selectedCol?.kind === "campaign" && (
          <button
            type="button"
            data-testid="kb-include-granted"
            aria-pressed={includeGranted}
            onClick={onToggleIncludeGranted}
            title="Include collections granted to this campaign via kb_grants"
            className={`inline-flex h-7 cursor-pointer items-center rounded-sm border px-2 font-mono text-[11.5px] outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring ${
              includeGranted
                ? "border-brand-accent bg-brand-accent-tint font-semibold text-brand-accent"
                : "border-border bg-background text-soft hover:bg-muted hover:text-foreground"
            }`}
          >
            Include granted ({grantsSt.reads.length})
          </button>
        )}

        <div className="relative min-w-[180px] flex-1">
          <SearchIcon
            className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-quiet"
            aria-hidden="true"
          />
          <M.TextInput
            aria-label="Search knowledge"
            data-testid="kb-search-input"
            placeholder="Search docs or tokens (path:lessons/ scope:general collection:...)..."
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            className="h-8 w-full max-w-none bg-background pl-8 text-base sm:text-xs"
          />
        </div>

        <P.NativeSelect
          aria-label="Filter by producer"
          data-testid="kb-producer-filter"
          value={producer}
          onChange={(e) => setProducer(e.target.value as KbProducerFilter)}
          className="w-auto min-w-[138px] [&_select]:h-8 [&_select]:text-base sm:[&_select]:text-xs"
        >
          {KB_PRODUCER_OPTIONS.map((opt) => (
            <P.NativeSelectOption key={opt.value} value={opt.value}>
              {opt.label}
            </P.NativeSelectOption>
          ))}
        </P.NativeSelect>

        {(query.trim() || producer !== "all") && (
          <P.Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={sSt.busy}
            onClick={() => {
              setProducer("all");
              onClearQuery();
            }}
          >
            <XIcon className="size-3" aria-hidden="true" />
            Clear
          </P.Button>
        )}

        <P.Button type="submit" variant="outline" size="xs" disabled={sSt.busy}>
          <SearchIcon className="size-3" aria-hidden="true" />
          {sSt.busy ? "Searching..." : "Search"}
        </P.Button>

        <div className="inline-flex items-center gap-1.5 text-xs text-soft">
          <P.Checkbox
            id={`${id}-exclude-tx`}
            data-testid="kb-exclude-transcripts"
            checked={!includeTranscripts}
            onCheckedChange={(v) => onToggleTranscripts(v === true)}
          />
          <label
            htmlFor={`${id}-exclude-tx`}
            className="cursor-pointer select-none whitespace-nowrap"
          >
            Exclude compaction transcripts
          </label>
        </div>

        {toolbarSlots.length > 0 && (
          <div
            data-testid="kb-plugin-toolbar-slot"
            className="ml-auto flex flex-wrap items-center gap-2"
          >
            {toolbarSlots.map((slot) => (
              <PluginErrorBoundary key={slot.id} pluginName={slot.pluginName}>
                {slot.render({
                  client,
                  pluginId: slot.pluginName,
                  navigate: onNavigate,
                  onRefresh: () => void refreshActiveScope(),
                })}
              </PluginErrorBoundary>
            ))}
          </div>
        )}
      </form>

      {/* Mobile Tree Drawer (< lg) */}
      <P.Sheet open={mobileTreeOpen} onOpenChange={setMobileTreeOpen}>
        <P.SheetContent side="left" className="w-[290px] max-w-[85vw] gap-0 p-0">
          <P.SheetHeader className="border-b px-3.5 py-3">
            <P.SheetTitle className="text-sm font-semibold">Knowledge tree</P.SheetTitle>
            <P.SheetDescription className="text-xs">
              Browse Campaign, General, and Private collections.
            </P.SheetDescription>
          </P.SheetHeader>
          <div className="min-h-0 flex-1 overflow-y-auto p-3">{treeRailNode}</div>
        </P.SheetContent>
      </P.Sheet>

      {/* Main Split: Collapsible 280px Multi-Scope Tree + Viewer/Editor */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {!treeCollapsed && (
          <aside
            aria-label="Knowledge Base collections and folder tree"
            data-testid="kb-tree-pane"
            className="hidden w-[280px] flex-none overflow-y-auto border-r bg-sidebar/40 p-3 lg:block"
          >
            {treeRailNode}
          </aside>
        )}

        <main className="flex min-w-0 flex-1 flex-col gap-3.5 overflow-y-auto p-4 md:p-5">
          {selectedCol && (
            <KbAccessBar
              collection={selectedCol}
              allCollections={cols}
              reads={grantsSt.reads}
              readBy={grantsSt.readBy}
              scopedTokens={selectedColScopedTokens}
              open={accessOpen}
              loading={grantsSt.loading}
              busy={grantsSt.busy}
              error={grantsSt.err}
              grantTargetId={grantTargetId}
              onToggleOpen={() => setAccessOpen((v) => !v)}
              onChangeGrantTarget={setGrantTargetId}
              onAddGrant={(e) => void onAddGrant(e)}
              onRevokeGrant={onRevokeGrant}
              onToggleAutoGrant={onToggleAutoGrant}
              onNavigate={onNavigate}
            />
          )}

          {sSt.err && <M.Wrong said={sSt.err} />}

          {/* Recent documents (collapsed by default) or expanded Search / Producer filter results */}
          {showSearchResultsList && (
            <KbSearchResultsSection
              hits={visibleHits}
              colById={colById}
              activeQuery={activeQuery}
              producer={producer}
              scopeChipLabel={scopeChipLabel}
              includeTranscripts={includeTranscripts}
              viewMode={viewMode}
              effectiveItemId={effectiveItemId}
              onSelectHit={(h) => {
                setSelectedItemId(h.itemId);
                setSelectedHitKey(hitKey(h));
                setViewMode("doc");
              }}
            />
          )}

          {/* Folder Index View OR Direct Document Reader / Inline Editor */}
          {selectedCol && viewMode === "folder" && !hasActiveFilter ? (
            <section
              aria-label="Folder contents"
              data-testid="kb-folder-view"
              className="overflow-hidden rounded-md border bg-card"
            >
              <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-surface-header px-3.5 py-2.5 text-xs">
                <nav
                  aria-label="Folder breadcrumbs"
                  data-testid="kb-breadcrumbs"
                  className="flex min-w-0 flex-wrap items-center gap-1 font-mono text-xs text-quiet"
                >
                  <button
                    type="button"
                    onClick={() => onSelectFolder(selectedCol.collectionId, "")}
                    className={`cursor-pointer rounded-xs ${
                      folderBreadcrumbs.length === 0
                        ? "font-semibold text-foreground"
                        : "text-soft hover:text-brand-accent hover:underline"
                    }`}
                  >
                    {selectedCol.name}
                  </button>
                  {folderBreadcrumbs.map((seg, i) => {
                    const p = folderBreadcrumbs.slice(0, i + 1).join("/");
                    const isLast = i === folderBreadcrumbs.length - 1;
                    return (
                      <Fragment key={p}>
                        <span aria-hidden="true">/</span>
                        <button
                          type="button"
                          onClick={() => onSelectFolder(selectedCol.collectionId, p)}
                          className={`cursor-pointer rounded-xs ${
                            isLast
                              ? "font-semibold text-foreground"
                              : "text-soft hover:text-brand-accent hover:underline"
                          }`}
                        >
                          {seg}
                        </button>
                      </Fragment>
                    );
                  })}
                </nav>

                {isLiveFolder ? (
                  <P.Badge
                    variant="outline"
                    data-testid="kb-readonly-badge"
                    className="border-border bg-brand-accent-tint font-mono text-[10.5px] text-brand-accent"
                  >
                    Live view · Read-only
                  </P.Badge>
                ) : (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <P.Button
                      type="button"
                      variant="outline"
                      size="xs"
                      onClick={() => openDialog("folder", activeFolder ? `${activeFolder}/` : "")}
                    >
                      <FolderPlusIcon className="size-3" aria-hidden="true" />
                      Folder
                    </P.Button>
                    <P.Button
                      type="button"
                      variant="outline"
                      size="xs"
                      onClick={() => openDialog("item", activeFolder ? `${activeFolder}/` : "")}
                    >
                      <PlusIcon className="size-3" aria-hidden="true" />
                      Doc here
                    </P.Button>
                  </div>
                )}
              </div>

              {currentFolderCache?.loading && folderChildren.length === 0 ? (
                <div className="p-4">
                  <M.Loading what="Loading folder entries" />
                </div>
              ) : currentFolderCache?.error ? (
                <div className="p-4">
                  <M.Failure
                    said={currentFolderCache.error}
                    again={() => void loadTree(selectedCol.collectionId, activeFolder, true)}
                  />
                </div>
              ) : folderChildren.length === 0 ? (
                <div className="p-5 text-xs text-quiet">
                  {isLiveFolder
                    ? "No live attempt-log entries projected for this path yet."
                    : "Empty folder. Create a document or upload a file to populate this folder."}
                </div>
              ) : (
                <div className="divide-y">
                  {folderChildren.map((entry) => {
                    const isLive = Boolean(entry.virtual || Api.isAttemptLogPath(entry.path));
                    if (entry.type === "folder") {
                      return (
                        <button
                          key={`dir:${entry.path}`}
                          type="button"
                          onClick={() => onSelectFolder(selectedCol.collectionId, entry.path)}
                          style={{ contentVisibility: "auto", containIntrinsicSize: "auto 40px" }}
                          className="flex w-full cursor-pointer items-center justify-between gap-2 px-3.5 py-2.5 text-left text-xs outline-none transition-colors hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            <FolderIcon
                              className={`size-3.5 shrink-0 ${isLive ? "text-brand-accent" : "text-quiet"}`}
                              aria-hidden="true"
                            />
                            <strong className="truncate font-mono text-foreground">
                              {entry.name}/
                            </strong>
                            {isLive && (
                              <P.Badge
                                variant="outline"
                                className="h-4.5 border-border bg-brand-accent-tint px-1.5 font-mono text-[10px] text-brand-accent"
                              >
                                live view
                              </P.Badge>
                            )}
                          </span>
                          <span className="font-mono text-[11px] text-quiet tabular-nums">
                            {entry.childCount !== undefined
                              ? `${entry.childCount} ${entry.childCount === 1 ? "item" : "items"}`
                              : "Folder"}
                          </span>
                        </button>
                      );
                    }
                    return (
                      <button
                        key={`file:${entry.itemId ?? entry.path}`}
                        type="button"
                        onClick={() => onSelectFile(selectedCol.collectionId, entry)}
                        style={{ contentVisibility: "auto", containIntrinsicSize: "auto 40px" }}
                        className="flex w-full cursor-pointer items-center justify-between gap-2 px-3.5 py-2.5 text-left text-xs outline-none transition-colors hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <FileTextIcon
                            className={`size-3.5 shrink-0 ${isLive ? "text-brand-accent" : "text-soft"}`}
                            aria-hidden="true"
                          />
                          <span className="truncate font-mono text-foreground">{entry.name}</span>
                          {entry.title && entry.title !== entry.name && (
                            <span className="hidden truncate text-quiet sm:inline">
                              {entry.title}
                            </span>
                          )}
                        </span>
                        <span className="flex shrink-0 items-center gap-2 font-mono text-[11px] text-quiet tabular-nums">
                          {entry.kind && <span>{entry.kind}</span>}
                          {entry.updatedAt && <span>{Api.formatRelativeAge(entry.updatedAt)}</span>}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </section>
          ) : (
            <KbDocumentPane
              collection={docCol}
              detail={detail}
              fallbackHit={activeHit}
              loading={itemSt.loading}
              error={itemSt.err}
              editing={editing}
              saving={savingEdit}
              deleting={deleting}
              confirmDelete={confirmDelete}
              editError={editError}
              editDraft={editDraft}
              copiedUri={copiedUri}
              onRetry={() => effectiveItemId && void loadItemDetail(effectiveItemId)}
              onNavigateFolder={onSelectFolder}
              onCopyUri={onCopyUri}
              onStartEdit={onStartEdit}
              onCancelEdit={() => {
                setEditing(false);
                setEditError("");
              }}
              onChangeDraft={(patch) => setEditDraft((prev) => ({ ...prev, ...patch }))}
              onSaveEdit={(e) => void onSaveEdit(e)}
              onRequestDelete={setConfirmDelete}
              onConfirmDelete={() => void onConfirmDelete()}
            />
          )}
        </main>
      </div>

      {/* + New Collection Modal */}
      <M.ResponsiveDialog
        open={dlg === "col"}
        onOpenChange={(o) => !o && openDialog(null)}
        title="New knowledge collection"
        description="Create a General reference vault, Private agent-only vault, or Campaign collection."
      >
        <M.Form onSubmit={onCreateCol}>
          <M.Field
            label="Name"
            help="Short collection name shown in the tree rail (for example, cuda-handbook or thermy-memory)."
            htmlFor={`${id}-col-name`}
          >
            <M.TextInput
              id={`${id}-col-name`}
              required
              placeholder="cuda-handbook"
              value={colF.values.name}
              onChange={(e) => colF.set({ name: e.target.value })}
              className="max-w-none text-base sm:text-sm"
            />
          </M.Field>
          <M.Field
            label="Scope"
            help="General vaults can be granted to campaigns; Private vaults stay structurally isolated from all campaigns."
            htmlFor={`${id}-col-kind`}
          >
            <M.Select
              id={`${id}-col-kind`}
              value={colF.values.kind}
              onChange={(e) => colF.set({ kind: e.target.value as Api.KbCollectionKind })}
              className="max-w-none [&_select]:text-base sm:[&_select]:text-sm"
            >
              {COLLECTION_KINDS.map((o) => (
                <P.NativeSelectOption key={o.value} value={o.value}>
                  {o.label}
                </P.NativeSelectOption>
              ))}
            </M.Select>
          </M.Field>
          {colF.values.kind === "campaign" && (
            <M.Field
              label="Campaign ID"
              help="Identifier of the campaign that owns this collection (for example, cmp_...)."
              htmlFor={`${id}-col-cid`}
            >
              <M.TextInput
                id={`${id}-col-cid`}
                required
                placeholder="cmp_..."
                value={colF.values.cid}
                onChange={(e) => colF.set({ cid: e.target.value })}
                className="max-w-none font-mono text-base sm:text-sm"
              />
            </M.Field>
          )}
          {colF.values.kind === "shared" && (
            <div className="flex items-center justify-between gap-3 rounded-md border bg-sidebar/40 px-3 py-2.5 text-xs">
              <div className="min-w-0">
                <label htmlFor={`${id}-col-autogrant`} className="font-semibold text-foreground">
                  Auto-grant to new campaigns
                </label>
                <p className="mt-0.5 text-quiet">
                  Automatically attach read access when new campaigns are created.
                </p>
              </div>
              <P.Switch
                id={`${id}-col-autogrant`}
                checked={colAutoGrant}
                onCheckedChange={(checked) => setColAutoGrant(Boolean(checked))}
              />
            </div>
          )}
          {colF.values.kind === "private" && (
            <M.Callout tone="needs" className="px-3 py-2 text-xs">
              Private vaults are accessible only to Owner sessions and immutable{" "}
              <code className="font-mono">PolicyScope.collectionIds</code> tokens minted in{" "}
              <strong>Setup › Policy &amp; Grants</strong>.
            </M.Callout>
          )}
          <M.Field
            label="Description (optional)"
            help="Brief summary of what belongs in this collection."
            htmlFor={`${id}-col-desc`}
          >
            <M.TextInput
              id={`${id}-col-desc`}
              value={colF.values.desc}
              onChange={(e) => colF.set({ desc: e.target.value })}
              className="max-w-none text-base sm:text-sm"
            />
          </M.Field>
          {dSt.err && <M.FormError>{dSt.err}</M.FormError>}
          <M.Acts>
            <M.Act type="button" onClick={() => openDialog(null)}>
              Cancel
            </M.Act>
            <M.Act look="main" type="submit" disabled={dSt.busy}>
              {dSt.busy ? "Creating..." : "Create collection"}
            </M.Act>
          </M.Acts>
        </M.Form>
      </M.ResponsiveDialog>

      {/* + New Folder Modal */}
      <M.ResponsiveDialog
        open={dlg === "folder"}
        onOpenChange={(o) => !o && openDialog(null)}
        title="New knowledge folder"
        description="Creates a folder path with a starter README.md index document."
      >
        <M.Form onSubmit={(e) => void onCreateFolder(e)}>
          <M.Field
            label="Collection"
            help="Collection where this folder will be created."
            htmlFor={`${id}-folder-col`}
          >
            <M.Select
              id={`${id}-folder-col`}
              value={folderColId}
              onChange={(e) => setFolderColId(e.target.value)}
              className="max-w-none [&_select]:text-base sm:[&_select]:text-sm"
            >
              {colOpts.map((o) => (
                <P.NativeSelectOption key={o.value} value={o.value}>
                  {o.label}
                </P.NativeSelectOption>
              ))}
            </M.Select>
          </M.Field>
          <M.Field
            label="Folder path"
            help="Relative POSIX path such as lessons/cuda or references/papers (attempt-log/ is reserved)."
            htmlFor={`${id}-folder-path`}
          >
            <M.TextInput
              id={`${id}-folder-path`}
              data-testid="kb-new-folder-input"
              required
              placeholder="lessons/cuda"
              value={folderPathInput}
              onChange={(e) => setFolderPathInput(e.target.value)}
              className="max-w-none font-mono text-base sm:text-xs"
            />
          </M.Field>
          {dSt.err && <M.FormError>{dSt.err}</M.FormError>}
          <M.Acts>
            <M.Act type="button" onClick={() => openDialog(null)}>
              Cancel
            </M.Act>
            <M.Act look="main" type="submit" disabled={dSt.busy}>
              {dSt.busy ? "Creating..." : "Create folder"}
            </M.Act>
          </M.Acts>
        </M.Form>
      </M.ResponsiveDialog>

      {/* + New Doc / Upload Modal */}
      <M.ResponsiveDialog
        open={dlg === "item"}
        onOpenChange={(o) => !o && openDialog(null)}
        title="New knowledge document"
        description="Write Markdown or upload a file (up to 10 MiB). Provenance is stamped as Owner by Control."
      >
        <div className="flex flex-col gap-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <M.Segmented
              small
              label="Document creation mode"
              chosen={itemModalTab}
              onChoose={(v) => {
                setItemModalTab(v as "write" | "upload");
                setDSt({ busy: false, err: "" });
              }}
              options={[
                { value: "write", label: "Write Markdown" },
                { value: "upload", label: "Upload file" },
              ]}
            />
            <span className="font-mono text-[11px] text-quiet">
              Provenance: Owner (server-stamped)
            </span>
          </div>

          {itemModalTab === "write" ? (
            <M.Form onSubmit={onWriteItem}>
              <M.Field
                label="Collection"
                help="Target collection where this document lives."
                htmlFor={`${id}-doc-col`}
              >
                <M.Select
                  id={`${id}-doc-col`}
                  value={itF.values.colId}
                  onChange={(e) => itF.set({ colId: e.target.value })}
                  className="max-w-none [&_select]:text-base sm:[&_select]:text-sm"
                >
                  {colOpts.map((o) => (
                    <P.NativeSelectOption key={o.value} value={o.value}>
                      {o.label}
                    </P.NativeSelectOption>
                  ))}
                </M.Select>
              </M.Field>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <M.Field
                  label="Folder / file path (optional)"
                  help="POSIX path such as lessons/cuda/sm70.md."
                  htmlFor={`${id}-doc-path`}
                >
                  <M.TextInput
                    id={`${id}-doc-path`}
                    placeholder="lessons/cuda-note.md"
                    value={itF.values.path}
                    onChange={(e) => itF.set({ path: e.target.value })}
                    className="max-w-none font-mono text-base sm:text-xs"
                  />
                </M.Field>
                <M.Field
                  label="Kind"
                  help="Category used for filtering and ranking."
                  htmlFor={`${id}-doc-kind`}
                >
                  <M.Select
                    id={`${id}-doc-kind`}
                    value={itF.values.kind}
                    onChange={(e) => itF.set({ kind: e.target.value as ManualItemKind })}
                    className="max-w-none [&_select]:text-base sm:[&_select]:text-sm"
                  >
                    {ITEM_KINDS.map((k) => (
                      <P.NativeSelectOption key={k} value={k}>
                        {k}
                      </P.NativeSelectOption>
                    ))}
                  </M.Select>
                </M.Field>
              </div>
              <M.Field
                label="Title"
                help="Concise headline shown in tree and search results."
                htmlFor={`${id}-doc-title`}
              >
                <M.TextInput
                  id={`${id}-doc-title`}
                  required
                  placeholder="Cache blocking improves L2 reuse"
                  value={itF.values.title}
                  onChange={(e) => itF.set({ title: e.target.value })}
                  className="max-w-none text-base sm:text-sm"
                />
              </M.Field>
              <M.Field
                label="Markdown content"
                help="Indexed immediately for PostgreSQL full-text search."
                htmlFor={`${id}-doc-content`}
              >
                <M.TextArea
                  id={`${id}-doc-content`}
                  required
                  rows={6}
                  value={itF.values.content}
                  onChange={(e) => itF.set({ content: e.target.value })}
                  className="max-w-none font-mono text-base sm:text-xs"
                />
              </M.Field>
              {dSt.err && <M.FormError>{dSt.err}</M.FormError>}
              <M.Acts>
                <M.Act type="button" onClick={() => openDialog(null)}>
                  Cancel
                </M.Act>
                <M.Act look="main" type="submit" disabled={dSt.busy}>
                  {dSt.busy ? "Saving..." : "Save document"}
                </M.Act>
              </M.Acts>
            </M.Form>
          ) : (
            <M.Form onSubmit={(e) => void onUploadItem(e)}>
              <M.Field
                label="Collection"
                help="Target collection for the uploaded file."
                htmlFor={`${id}-upload-col`}
              >
                <M.Select
                  id={`${id}-upload-col`}
                  value={itF.values.colId}
                  onChange={(e) => itF.set({ colId: e.target.value })}
                  className="max-w-none [&_select]:text-base sm:[&_select]:text-sm"
                >
                  {colOpts.map((o) => (
                    <P.NativeSelectOption key={o.value} value={o.value}>
                      {o.label}
                    </P.NativeSelectOption>
                  ))}
                </M.Select>
              </M.Field>
              <M.Field
                label="File (max 10 MiB)"
                htmlFor={`${id}-upload-file`}
                help="Text, Markdown, JSON, CSV, or PDF (extracted when knowledge-ingest-pdf is enabled)."
              >
                <input
                  id={`${id}-upload-file`}
                  data-testid="kb-upload-file-input"
                  type="file"
                  onChange={onFilePick}
                  className="block w-full cursor-pointer rounded-md border border-input bg-background px-3 py-2 text-base text-foreground file:mr-3 file:rounded-sm file:border-0 file:bg-muted file:px-2.5 file:py-1 file:text-xs file:font-semibold file:text-foreground sm:text-xs"
                />
                {uploadFile && (
                  <div className="mt-1 font-mono text-[11px] text-quiet">
                    {uploadFile.name} · {Api.formatBytes(uploadFile.size) || `${uploadFile.size} B`}
                    {uploadFile.type ? ` · ${uploadFile.type}` : ""}
                  </div>
                )}
              </M.Field>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <M.Field
                  label="Target path (optional)"
                  help="POSIX relative path where the uploaded document will appear."
                  htmlFor={`${id}-upload-path`}
                >
                  <M.TextInput
                    id={`${id}-upload-path`}
                    value={uploadPath}
                    onChange={(e) => setUploadPath(e.target.value)}
                    placeholder="uploads/document.pdf"
                    className="h-9 max-w-none font-mono text-base sm:h-8 sm:text-xs"
                  />
                </M.Field>
                <M.Field
                  label="Kind"
                  help="Category assigned to extracted content."
                  htmlFor={`${id}-upload-kind`}
                >
                  <M.Select
                    id={`${id}-upload-kind`}
                    value={itF.values.kind}
                    onChange={(e) => itF.set({ kind: e.target.value as ManualItemKind })}
                    className="max-w-none [&_select]:text-base sm:[&_select]:text-sm"
                  >
                    {ITEM_KINDS.map((k) => (
                      <P.NativeSelectOption key={k} value={k}>
                        {k}
                      </P.NativeSelectOption>
                    ))}
                  </M.Select>
                </M.Field>
              </div>
              <M.Field
                label="Title (optional)"
                help="Leave blank to use the uploaded filename."
                htmlFor={`${id}-upload-title`}
              >
                <M.TextInput
                  id={`${id}-upload-title`}
                  value={uploadTitle}
                  onChange={(e) => setUploadTitle(e.target.value)}
                  placeholder="Defaults to filename"
                  className="h-9 max-w-none text-base sm:h-8 sm:text-xs"
                />
              </M.Field>
              {dSt.err && <M.FormError>{dSt.err}</M.FormError>}
              <M.Acts>
                <M.Act type="button" onClick={() => openDialog(null)}>
                  Cancel
                </M.Act>
                <M.Act look="main" type="submit" disabled={dSt.busy || !uploadFile}>
                  {dSt.busy ? "Uploading..." : "Upload file"}
                </M.Act>
              </M.Acts>
            </M.Form>
          )}
        </div>
      </M.ResponsiveDialog>
    </M.Workbench>
  );
}
