import * as M from "@iammrduncan/magnesium/parts";
import * as P from "@iammrduncan/magnesium/primitives";
import type { ThermiteClient } from "@thermite/core/client";
import {
  BookOpenIcon,
  FileCode2Icon,
  SearchIcon,
  TargetIcon,
  TrendingUpIcon,
  XIcon,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import * as Api from "./api.ts";

export type TemplateMode = "goal" | "hill_climb" | "research";

export const TEMPLATE_CATEGORIES = [
  { id: "all", label: "All templates" },
  { id: "gpu-kernels", label: "GPU & Kernels" },
  { id: "cpu-systems", label: "CPU & Systems" },
  { id: "ml-research", label: "ML & Research" },
  { id: "compilers", label: "Compilers" },
] as const;

export const TEMPLATE_MODES = [
  { id: "all", label: "All modes" },
  { id: "hill_climb", label: "Hill-Climb" },
  { id: "goal", label: "Goal" },
  { id: "research", label: "Research" },
] as const;

export const BLANK_STARTERS = [
  {
    mode: "hill_climb" as const,
    title: "Hill-Climb",
    desc: "Optimize a single scalar metric against deterministic guards.",
  },
  {
    mode: "goal" as const,
    title: "Goal",
    desc: "Define verifiable pass/fail milestones and metric targets.",
  },
  {
    mode: "research" as const,
    title: "Research",
    desc: "Explore a thesis and evidence-graded research questions.",
  },
] as const;

export function templateModeLabel(mode: TemplateMode): string {
  if (mode === "hill_climb") return "Hill-Climb";
  if (mode === "goal") return "Goal";
  return "Research";
}

function formatDynamicCategoryLabel(id: string): string {
  return id
    .split("-")
    .filter(Boolean)
    .map((part) => (part[0] ? part[0].toUpperCase() + part.slice(1) : part))
    .join(" ");
}

export interface TemplateSourceStatus {
  readonly pill: "Remote" | "Cache" | "Bundled" | "Offline";
  readonly sectionHint: string;
}

export function formatTemplateSourceStatus(
  source: Api.TemplateSource | undefined,
  offlineMode: boolean,
  stale?: boolean,
): TemplateSourceStatus {
  if (offlineMode) {
    return { pill: "Offline", sectionHint: "Offline · bundled starters only" };
  }
  if (source === "remote") {
    return { pill: "Remote", sectionHint: "Curated registry" };
  }
  if (source === "cache") {
    return {
      pill: "Cache",
      sectionHint: stale ? "Cached registry (stale)" : "Cached registry",
    };
  }
  return { pill: "Bundled", sectionHint: "Bundled starters" };
}

export function templateMatchesSearch(tpl: Api.TemplateSummary, normalizedQuery: string): boolean {
  if (!normalizedQuery) return true;
  const hay = [
    tpl.name,
    tpl.summary,
    tpl.device ?? "",
    tpl.id,
    ...tpl.categories,
    ...tpl.tags,
    templateModeLabel(tpl.mode),
  ]
    .join(" ")
    .toLowerCase();
  return hay.includes(normalizedQuery);
}

export function filterCuratedTemplates(
  templates: readonly Api.TemplateSummary[],
  opts: Readonly<{ category: string; mode: string; query: string }>,
): Api.TemplateSummary[] {
  const q = opts.query.trim().toLowerCase();
  return templates.filter((t) => {
    if (opts.category !== "all" && !t.categories.includes(opts.category)) return false;
    if (opts.mode !== "all" && t.mode !== opts.mode) return false;
    return templateMatchesSearch(t, q);
  });
}

export function filterBlankStarters(opts: Readonly<{ mode: string; query: string }>) {
  const q = opts.query.trim().toLowerCase();
  return BLANK_STARTERS.filter((b) => {
    if (opts.mode !== "all" && b.mode !== opts.mode) return false;
    if (q && !`${b.title} ${b.desc} blank scratch`.toLowerCase().includes(q)) return false;
    return true;
  });
}

export function CampaignTemplateGallery({
  client,
  active = true,
  heading,
  subheading,
  actionLabel = "Use template",
  blankActionLabel = "Start blank",
  showRawYamlAction = false,
  onStartRawYaml,
  onStartBlank,
  onSelectTemplate,
  layout = "inline",
}: {
  client: ThermiteClient;
  active?: boolean;
  heading?: string;
  subheading?: string;
  actionLabel?: string;
  blankActionLabel?: string;
  showRawYamlAction?: boolean;
  onStartRawYaml?: () => void;
  onStartBlank: (mode: TemplateMode) => void;
  onSelectTemplate: (tpl: Api.TemplateDetail) => void;
  layout?: "inline" | "dialog";
}) {
  const [category, setCategory] = useState<string>("all");
  const [mode, setMode] = useState<string>("all");
  const [query, setQuery] = useState("");
  const [catalog, setCatalog] = useState<Api.ListTemplatesResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadErr, setLoadErr] = useState("");
  const [selectingId, setSelectingId] = useState<string | null>(null);
  const [selectErr, setSelectErr] = useState("");

  const fetchTemplates = useCallback(
    async (refresh?: boolean) => {
      setLoading(true);
      setLoadErr("");
      try {
        const res = await client.call("templates.list", refresh !== undefined ? { refresh } : {});
        setCatalog(res);
      } catch (err) {
        setLoadErr(Api.errMsg(err));
      } finally {
        setLoading(false);
      }
    },
    [client],
  );

  useEffect(() => {
    if (!active) return;
    setSelectErr("");
    let cancelled = false;
    setLoading(true);
    setLoadErr("");
    void client
      .call("templates.list", {})
      .then(
        (res) => {
          if (!cancelled) setCatalog(res);
        },
        (err) => {
          if (!cancelled) setLoadErr(Api.errMsg(err));
        },
      )
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [active, client]);

  const templates = catalog?.templates ?? [];
  const offlineMode = Boolean(catalog?.offlineMode);
  const sourceStatus = formatTemplateSourceStatus(catalog?.source, offlineMode, catalog?.stale);

  const categoryItems = useMemo(() => {
    const known = new Set<string>(TEMPLATE_CATEGORIES.map((c) => c.id));
    const extras: { id: string; label: string }[] = [];
    for (const catId of catalog?.categories ?? []) {
      if (!known.has(catId)) {
        known.add(catId);
        extras.push({ id: catId, label: formatDynamicCategoryLabel(catId) });
      }
    }
    return [...TEMPLATE_CATEGORIES, ...extras];
  }, [catalog?.categories]);

  const q = query.trim().toLowerCase();

  const countForCat = (catId: string) =>
    templates.filter((t) => {
      if (catId !== "all" && !t.categories.includes(catId)) return false;
      if (mode !== "all" && t.mode !== mode) return false;
      return templateMatchesSearch(t, q);
    }).length;

  const countForMode = (modeId: string) =>
    templates.filter((t) => {
      if (category !== "all" && !t.categories.includes(category)) return false;
      if (modeId !== "all" && t.mode !== modeId) return false;
      return templateMatchesSearch(t, q);
    }).length;

  const filtered = useMemo(
    () => filterCuratedTemplates(templates, { category, mode, query }),
    [category, mode, query, templates],
  );

  const filteredBlanks = useMemo(() => filterBlankStarters({ mode, query }), [mode, query]);

  const showBlanks = category === "all" && filteredBlanks.length > 0;
  const activeCatLabel =
    categoryItems.find((c) => c.id === category)?.label ?? "Standard templates";
  const countLabel = showBlanks
    ? `${filtered.length} templates · ${filteredBlanks.length} blank`
    : `${filtered.length} template${filtered.length === 1 ? "" : "s"}`;

  const resetFilters = () => {
    setCategory("all");
    setMode("all");
    setQuery("");
  };

  const handleSelectTemplate = async (tpl: Api.TemplateSummary) => {
    setSelectingId(tpl.id);
    setSelectErr("");
    try {
      const detail = await client.call("templates.get", { templateId: tpl.id });
      onSelectTemplate(detail);
    } catch (err) {
      setSelectErr(Api.errMsg(err));
    } finally {
      setSelectingId(null);
    }
  };

  const isInline = layout === "inline";

  return (
    <section
      data-testid="campaign-template-gallery"
      className={
        isInline
          ? "flex min-w-0 flex-col overflow-hidden rounded-md border border-border bg-card"
          : "grid min-h-0 flex-1 grid-cols-1 overflow-hidden md:grid-cols-[212px_minmax(0,1fr)]"
      }
    >
      {isInline && (heading || subheading) && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-surface-header px-4 py-3 sm:px-5">
          <div className="min-w-0">
            {heading && <h2 className="text-sm font-semibold text-foreground">{heading}</h2>}
            {subheading && <p className="text-xs text-quiet">{subheading}</p>}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {showRawYamlAction && onStartRawYaml && (
              <P.Button
                type="button"
                size="xs"
                variant="outline"
                data-testid="start-raw-yaml-btn"
                onClick={onStartRawYaml}
                className="h-7 gap-1.5 px-2.5 text-xs"
              >
                <FileCode2Icon className="size-3.5 text-quiet" aria-hidden="true" />
                <span>Paste raw YAML</span>
              </P.Button>
            )}
            {catalog && (
              <P.Badge
                variant="outline"
                data-testid="template-source-pill"
                className="shrink-0 font-mono text-[10.5px] text-muted-foreground"
              >
                {sourceStatus.pill}
              </P.Badge>
            )}
          </div>
        </div>
      )}

      <div
        className={
          isInline ? "grid min-w-0 grid-cols-1 md:grid-cols-[204px_minmax(0,1fr)]" : "contents"
        }
      >
        {/* Left Rail: Categories + Campaign Type */}
        <aside
          aria-label="Template categories and campaign types"
          className="flex flex-row gap-2 overflow-x-auto border-b border-border bg-sidebar/70 p-2.5 md:flex-col md:gap-4 md:overflow-y-auto md:border-r md:border-b-0 md:px-2 md:py-3"
        >
          <div className="flex shrink-0 flex-row gap-1 md:flex-col md:gap-0.5">
            <div className="hidden px-2 pb-1 font-mono text-[10px] font-semibold tracking-wider text-muted-foreground uppercase md:block">
              Categories
            </div>
            {categoryItems.map((cat) => {
              const selected = category === cat.id;
              return (
                <button
                  key={cat.id}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => setCategory(cat.id)}
                  className={`flex shrink-0 cursor-pointer items-center justify-between gap-2 rounded-sm px-2.5 py-1.5 text-left text-xs whitespace-nowrap outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring md:w-full ${
                    selected
                      ? "bg-chosen font-semibold text-foreground md:shadow-[inset_2px_0_0_var(--brand-accent)]"
                      : "text-soft hover:bg-chosen/60 hover:text-foreground"
                  }`}
                >
                  <span className="truncate">{cat.label}</span>
                  <span className="font-mono text-[10.5px] text-muted-foreground tabular-nums">
                    {countForCat(cat.id)}
                  </span>
                </button>
              );
            })}
          </div>

          <div className="hidden flex-col gap-0.5 md:flex" data-testid="tpl-rail-modes">
            <div className="px-2 pb-1 font-mono text-[10px] font-semibold tracking-wider text-muted-foreground uppercase">
              Campaign type
            </div>
            {TEMPLATE_MODES.map((m) => {
              const selected = mode === m.id;
              return (
                <button
                  key={m.id}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => setMode(m.id)}
                  className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-sm px-2.5 py-1.5 text-left text-xs whitespace-nowrap outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring ${
                    selected
                      ? "bg-chosen font-semibold text-foreground shadow-[inset_2px_0_0_var(--brand-accent)]"
                      : "text-soft hover:bg-chosen/60 hover:text-foreground"
                  }`}
                >
                  <span>{m.label}</span>
                  <span className="font-mono text-[10.5px] text-muted-foreground tabular-nums">
                    {countForMode(m.id)}
                  </span>
                </button>
              );
            })}
          </div>
        </aside>

        {/* Right Pane: Search Bar + Curated Templates + Blank Starters */}
        <div
          className={
            isInline
              ? "flex min-w-0 flex-col bg-background"
              : "flex min-h-0 min-w-0 flex-col overflow-hidden bg-popover"
          }
        >
          <div className="flex flex-none flex-wrap items-center gap-2 border-b border-border px-4 py-2.5">
            <div className="relative min-w-[200px] flex-1">
              <SearchIcon
                className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
                aria-hidden="true"
              />
              <P.Input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search templates (e.g. CUDA, matmul, research, LLVM)…"
                aria-label="Search curated templates"
                className="h-8 pr-7 pl-8 text-base sm:text-xs"
              />
              {query ? (
                <button
                  type="button"
                  aria-label="Clear search"
                  onClick={() => setQuery("")}
                  className="absolute top-1/2 right-2 -translate-y-1/2 rounded-sm p-0.5 text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <XIcon className="size-3" aria-hidden="true" />
                </button>
              ) : null}
            </div>

            {/* Mobile-only mode filter */}
            <div className="md:hidden">
              <M.Segmented
                small
                label="Filter template mode"
                chosen={mode}
                onChoose={setMode}
                options={[
                  { value: "all", label: "All" },
                  { value: "hill_climb", label: "Hill-Climb" },
                  { value: "goal", label: "Goal" },
                  { value: "research", label: "Research" },
                ]}
              />
            </div>

            <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
              {countLabel}
            </span>
            {!isInline && catalog && (
              <P.Badge
                variant="outline"
                data-testid="template-source-pill"
                className="shrink-0 font-mono text-[10.5px] text-muted-foreground"
              >
                {sourceStatus.pill}
              </P.Badge>
            )}
          </div>

          <div
            className={
              isInline
                ? "flex flex-col gap-5 px-4 py-4"
                : "flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-4 py-3.5"
            }
          >
            {selectErr ? <M.Wrong said={selectErr} /> : null}

            {showBlanks ? (
              <div>
                <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
                  <h3 className="text-xs font-semibold text-foreground">Start blank</h3>
                  <span className="font-mono text-[11px] text-muted-foreground">
                    Pick a campaign type from scratch
                  </span>
                </div>
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                  {filteredBlanks.map((b) => {
                    const ModeIcon =
                      b.mode === "hill_climb"
                        ? TrendingUpIcon
                        : b.mode === "goal"
                          ? TargetIcon
                          : BookOpenIcon;
                    return (
                      <button
                        key={b.mode}
                        type="button"
                        disabled={selectingId !== null}
                        data-testid={`start-blank-${b.mode}`}
                        onClick={() => onStartBlank(b.mode)}
                        className="group flex min-w-0 cursor-pointer flex-col gap-1.5 rounded-md border border-dashed border-input bg-sidebar/60 p-3 text-left outline-none transition-colors hover:border-solid hover:border-brand-accent hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
                      >
                        <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                          <ModeIcon className="size-3.5 shrink-0 text-soft" aria-hidden="true" />
                          <span>{b.title}</span>
                        </div>
                        <p className="flex-1 text-[11.5px] leading-relaxed text-muted-foreground">
                          {b.desc}
                        </p>
                        <span className="pt-1 text-[11px] font-semibold text-brand-accent group-hover:underline">
                          {blankActionLabel}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : null}

            <div>
              <div className="mb-2.5 flex flex-wrap items-baseline justify-between gap-2">
                <h3 className="text-xs font-semibold text-foreground">
                  {category === "all" ? "Starter templates" : activeCatLabel}
                </h3>
                <span className="font-mono text-[11px] text-muted-foreground">
                  {sourceStatus.sectionHint}
                </span>
              </div>

              {loading && templates.length === 0 ? (
                <M.Loading what="Loading starter templates" />
              ) : loadErr && templates.length === 0 ? (
                <M.Callout
                  tone="needs"
                  action={
                    <P.Button
                      type="button"
                      size="xs"
                      variant="outline"
                      onClick={() => void fetchTemplates(true)}
                    >
                      Retry
                    </P.Button>
                  }
                >
                  <div className="text-xs">
                    <strong className="text-foreground">Could not load starter templates</strong>
                    <p className="mt-0.5 text-muted-foreground">{loadErr}</p>
                  </div>
                </M.Callout>
              ) : filtered.length === 0 ? (
                <M.Callout
                  tone="info"
                  action={
                    <P.Button type="button" size="xs" variant="outline" onClick={resetFilters}>
                      Reset filters
                    </P.Button>
                  }
                >
                  <div className="text-xs">
                    <strong className="text-foreground">
                      {query.trim()
                        ? `No templates match "${query.trim()}"`
                        : "No templates match the current filters"}
                    </strong>
                    <p className="mt-0.5 text-muted-foreground">
                      Try clearing your search, switching categories, or starting from a blank
                      campaign.
                    </p>
                  </div>
                </M.Callout>
              ) : (
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  {filtered.map((tpl) => {
                    const tags = tpl.tags.length > 0 ? tpl.tags : tpl.device ? [tpl.device] : [];
                    const isSelecting = selectingId === tpl.id;
                    return (
                      <div
                        key={tpl.id}
                        data-testid={`template-card-${tpl.id}`}
                        className="flex min-w-0 flex-col gap-2 rounded-md border border-border bg-card p-3.5 transition-colors hover:border-edge hover:bg-muted/30"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <strong className="text-[13px] leading-snug font-semibold text-foreground">
                            {tpl.name}
                          </strong>
                          <P.Badge variant="secondary" className="shrink-0 text-[10.5px]">
                            {templateModeLabel(tpl.mode)}
                          </P.Badge>
                        </div>
                        <p className="flex-1 text-xs leading-relaxed text-muted-foreground">
                          {tpl.summary}
                        </p>
                        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-2.5">
                          <div className="flex flex-wrap items-center gap-1">
                            {tags.map((tg) => (
                              <P.Badge
                                key={tg}
                                variant="outline"
                                className="px-1.5 py-0 font-mono text-[10px] text-muted-foreground"
                              >
                                {tg}
                              </P.Badge>
                            ))}
                          </div>
                          <P.Button
                            type="button"
                            size="xs"
                            variant="outline"
                            disabled={selectingId !== null}
                            data-testid={`use-template-${tpl.id}`}
                            onClick={() => void handleSelectTemplate(tpl)}
                          >
                            {isSelecting ? "Loading…" : actionLabel}
                          </P.Button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}

export function NewCampaignTemplateModal({
  open,
  onOpenChange,
  client,
  title = "Switch template or campaign type",
  description = "Choose a starter template or blank campaign mode.",
  actionLabel = "Use template",
  blankActionLabel = "Start blank",
  showRawYamlAction = false,
  onStartRawYaml,
  onStartBlank,
  onSelectTemplate,
}: {
  open: boolean;
  onOpenChange: (next: boolean) => void;
  client: ThermiteClient;
  title?: string;
  description?: string;
  actionLabel?: string;
  blankActionLabel?: string;
  showRawYamlAction?: boolean;
  onStartRawYaml?: () => void;
  onStartBlank: (mode: TemplateMode) => void;
  onSelectTemplate: (tpl: Api.TemplateDetail) => void;
}) {
  return (
    <P.Dialog open={open} onOpenChange={onOpenChange}>
      <P.DialogContent
        data-testid="new-campaign-template-modal"
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          (e.currentTarget as HTMLElement).focus({ preventScroll: true });
        }}
        className="flex h-[min(86dvh,720px)] w-[min(94vw,60rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-[960px]"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-surface-header px-5 py-3.5 pr-12">
          <div>
            <P.DialogTitle className="text-sm font-semibold text-foreground">{title}</P.DialogTitle>
            <P.DialogDescription className="text-xs text-muted-foreground">
              {description}
            </P.DialogDescription>
          </div>
        </div>

        <CampaignTemplateGallery
          client={client}
          active={open}
          layout="dialog"
          actionLabel={actionLabel}
          blankActionLabel={blankActionLabel}
          onStartBlank={onStartBlank}
          onSelectTemplate={onSelectTemplate}
        />

        <div className="flex flex-none flex-wrap items-center justify-between gap-2 border-t border-border bg-surface-header px-4 py-2.5">
          <div>
            {showRawYamlAction && onStartRawYaml && (
              <P.Button
                type="button"
                size="sm"
                variant="outline"
                data-testid="start-raw-yaml-btn"
                onClick={() => {
                  onOpenChange(false);
                  onStartRawYaml();
                }}
                className="gap-1.5"
              >
                <FileCode2Icon className="size-3.5 text-quiet" aria-hidden="true" />
                <span>Paste raw YAML</span>
              </P.Button>
            )}
          </div>
          <P.Button type="button" size="sm" variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </P.Button>
        </div>
      </P.DialogContent>
    </P.Dialog>
  );
}
