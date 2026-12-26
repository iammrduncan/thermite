import { TextInput } from "@iammrduncan/magnesium/parts";
import {
  Button,
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
} from "@iammrduncan/magnesium/primitives";
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  BookOpenIcon,
  ChevronRightIcon,
  ExternalLinkIcon,
  FileTextIcon,
  SearchIcon,
  TerminalIcon,
  WrenchIcon,
} from "lucide-react";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import {
  buildDocHash,
  DEFAULT_DOC_SLUG,
  DOC_PAGES,
  DOC_SECTIONS,
  type DocPage,
  type DocSectionId,
  getDocOrDefault,
  searchPortalApiItems,
} from "./docs-catalog.ts";
import { type DocHeading, extractHeadings, MarkdownDoc } from "./MarkdownDoc.tsx";
import { apiUrl, methodToneClass, type PortalItem } from "./types.ts";

export interface DocsViewProps {
  readonly activeSlug: string;
  readonly apiItems?: readonly PortalItem[];
  readonly apiEndpointCount: number;
  readonly mcpSummaryLabel: string;
  readonly drawerOpen: boolean;
  readonly onDrawerOpenChange: (open: boolean) => void;
  readonly onSelectDoc: (slug: string, anchor?: string) => void;
  readonly onOpenApi: (target?: string) => void;
  readonly onOpenMcp: () => void;
  readonly onScrollAnchor: (anchor: string) => void;
}

interface IndexedDoc {
  readonly doc: DocPage;
  readonly headings: readonly DocHeading[];
  readonly tocHeadings: readonly DocHeading[];
  readonly searchBlob: string;
}

const INDEXED_DOCS: readonly IndexedDoc[] = DOC_PAGES.map((doc) => {
  const headings =
    doc.format === "markdown"
      ? extractHeadings(
          doc.content,
          doc.frontmatterTitle ? { fallbackTitle: doc.frontmatterTitle } : undefined,
        )
      : [];
  const tocHeadings = headings.filter((h) => h.level === 2 || h.level === 3);
  const headingText = headings.map((h) => h.text).join(" ");
  const searchBlob =
    `${doc.title}\n${doc.description ?? ""}\n${doc.section}\n${doc.repoPath}\n${headingText}\n${doc.content}`.toLowerCase();
  return { doc, headings, tocHeadings, searchBlob };
});

const INDEX_BY_SLUG = new Map<string, IndexedDoc>(
  INDEXED_DOCS.map((entry) => [entry.doc.slug, entry]),
);

function DocsSidebar({
  activeSlug,
  apiItems,
  query,
  onQueryChange,
  collapsed,
  onToggleSection,
  apiEndpointCount,
  mcpSummaryLabel,
  onSelectDoc,
  onOpenApi,
  onOpenMcp,
}: {
  readonly activeSlug: string;
  readonly apiItems: readonly PortalItem[];
  readonly query: string;
  readonly onQueryChange: (val: string) => void;
  readonly collapsed: ReadonlySet<DocSectionId>;
  readonly onToggleSection: (section: DocSectionId) => void;
  readonly apiEndpointCount: number;
  readonly mcpSummaryLabel: string;
  readonly onSelectDoc: (slug: string) => void;
  readonly onOpenApi: (target?: string) => void;
  readonly onOpenMcp: () => void;
}) {
  const trimmed = query.trim().toLowerCase();

  const { sections, matchCount } = useMemo(() => {
    const terms = trimmed ? trimmed.split(/\s+/).filter(Boolean) : [];
    const matched =
      terms.length > 0
        ? INDEXED_DOCS.filter((entry) => terms.every((t) => entry.searchBlob.includes(t)))
        : INDEXED_DOCS;

    const grouped = DOC_SECTIONS.map((section) => ({
      section,
      items: matched.filter((entry) => entry.doc.section === section),
    })).filter((g) => g.items.length > 0);

    return { sections: grouped, matchCount: matched.length };
  }, [trimmed]);

  const apiSearchable = useMemo(
    () =>
      apiItems.map((item) => ({
        ...item,
        ...(item.kind === "action"
          ? { description: item.data.description, cliCommand: item.data.cli.command }
          : {}),
      })),
    [apiItems],
  );

  const apiMatches = useMemo(
    () => (trimmed ? searchPortalApiItems(apiSearchable, trimmed, 8) : { items: [], total: 0 }),
    [apiSearchable, trimmed],
  );

  const isSearching = trimmed.length > 0;
  const hasAnyMatches = sections.length > 0 || apiMatches.items.length > 0;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="border-b border-border p-2.5">
        <div className="relative">
          <SearchIcon
            className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-quiet"
            aria-hidden="true"
          />
          <TextInput
            type="search"
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
            placeholder="Search docs & API..."
            aria-label="Search documentation and API endpoints"
            className="h-8 max-w-none pl-8 text-xs"
          />
        </div>
        {isSearching && (
          <div className="mt-1.5 flex items-center justify-between px-0.5 text-[11px] text-quiet">
            <span>
              {matchCount} {matchCount === 1 ? "doc" : "docs"}
              {apiMatches.total > 0 ? ` · ${apiMatches.total} API` : ""}
            </span>
            <button
              type="button"
              onClick={() => onQueryChange("")}
              className="font-medium text-soft hover:text-foreground"
            >
              Clear
            </button>
          </div>
        )}
      </div>

      <nav
        aria-label="Documentation directory"
        className="min-h-0 flex-1 overflow-y-auto px-2 py-3"
      >
        {!hasAnyMatches ? (
          <div className="flex flex-col items-start gap-2 px-2 py-4">
            <p className="text-xs text-quiet">No documentation or API endpoints match "{query}".</p>
            <Button type="button" variant="outline" size="sm" onClick={() => onQueryChange("")}>
              Clear search
            </Button>
          </div>
        ) : (
          <div className="flex flex-col gap-3.5">
            {isSearching && apiMatches.items.length > 0 && (
              <div className="flex flex-col gap-0.5">
                <div className="flex items-center justify-between px-2 py-1 text-[11px] font-semibold text-quiet">
                  <span>REST API</span>
                  <span className="font-mono tabular-nums">{apiMatches.total}</span>
                </div>
                {apiMatches.items.map((item) => {
                  const shortMethod = item.method.includes("/") ? "GIT" : item.method;
                  return (
                    <button
                      key={item.key}
                      type="button"
                      title={item.summary}
                      onClick={() => onOpenApi(item.key)}
                      className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-soft transition-colors outline-none hover:bg-chosen hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <span
                        className={`w-9 shrink-0 font-mono text-[10px] font-semibold ${methodToneClass(item.method)}`}
                      >
                        {shortMethod}
                      </span>
                      <span className="min-w-0 flex-1 truncate font-mono text-[11.5px]">
                        {item.label}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
            {sections.map(({ section, items }) => {
              const isCollapsed = !isSearching && collapsed.has(section);
              return (
                <div key={section} className="flex flex-col gap-0.5">
                  <button
                    type="button"
                    aria-expanded={!isCollapsed}
                    onClick={() => onToggleSection(section)}
                    className="flex w-full items-center justify-between rounded-sm px-2 py-1 text-left text-[11px] font-semibold text-quiet transition-colors outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <span className="flex items-center gap-1">
                      <ChevronRightIcon
                        className={`size-3 transition-transform ${isCollapsed ? "" : "rotate-90"}`}
                        aria-hidden="true"
                      />
                      <span>{section}</span>
                    </span>
                    <span className="font-mono tabular-nums">{items.length}</span>
                  </button>

                  {!isCollapsed &&
                    items.map(({ doc }) => {
                      const active = doc.slug === activeSlug;
                      return (
                        <a
                          key={doc.slug}
                          href={buildDocHash(doc.slug)}
                          aria-current={active ? "page" : undefined}
                          onClick={(e) => {
                            e.preventDefault();
                            onSelectDoc(doc.slug);
                          }}
                          className={
                            active
                              ? "flex w-full items-center gap-2 rounded-md bg-brand-accent-tint px-2.5 py-1.5 text-left text-xs font-semibold text-brand-accent outline-none focus-visible:ring-2 focus-visible:ring-ring"
                              : "flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs text-soft transition-colors outline-none hover:bg-chosen hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                          }
                        >
                          {doc.format === "text" && (
                            <FileTextIcon
                              className="size-3 shrink-0 opacity-75"
                              aria-hidden="true"
                            />
                          )}
                          <span className="min-w-0 flex-1 truncate">{doc.title}</span>
                        </a>
                      );
                    })}
                </div>
              );
            })}
          </div>
        )}
      </nav>

      {/* Bottom quick-links into the interactive API & MCP tabs */}
      <div className="flex flex-col gap-1 border-t border-border p-2.5">
        <span className="px-2 pb-0.5 text-[11px] font-semibold text-quiet">Interactive tools</span>
        <button
          type="button"
          onClick={() => onOpenApi()}
          className="flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs font-medium text-soft transition-colors outline-none hover:bg-chosen hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span className="flex min-w-0 items-center gap-2">
            <TerminalIcon className="size-3.5 shrink-0 text-brand-accent" aria-hidden="true" />
            <span className="truncate">API Reference</span>
          </span>
          {apiEndpointCount > 0 && (
            <span className="font-mono text-[11px] tabular-nums text-quiet">
              {apiEndpointCount}
            </span>
          )}
        </button>
        <button
          type="button"
          onClick={onOpenMcp}
          className="flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs font-medium text-soft transition-colors outline-none hover:bg-chosen hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span className="flex min-w-0 items-center gap-2">
            <WrenchIcon className="size-3.5 shrink-0 text-brand-accent" aria-hidden="true" />
            <span className="truncate">MCP &amp; Coverage</span>
          </span>
          {mcpSummaryLabel && (
            <span className="font-mono text-[11px] tabular-nums text-quiet">{mcpSummaryLabel}</span>
          )}
        </button>
      </div>
    </div>
  );
}

export function DocsView({
  activeSlug,
  apiItems = [],
  apiEndpointCount,
  mcpSummaryLabel,
  drawerOpen,
  onDrawerOpenChange,
  onSelectDoc,
  onOpenApi,
  onOpenMcp,
  onScrollAnchor,
}: DocsViewProps) {
  const [searchQuery, setSearchQuery] = useState("");
  const [collapsedSections, setCollapsedSections] = useState<ReadonlySet<DocSectionId>>(
    () => new Set(),
  );
  const [activeHeadingId, setActiveHeadingId] = useState<string>("");

  const currentDoc = getDocOrDefault(activeSlug);
  const indexed = INDEX_BY_SLUG.get(currentDoc.slug);
  const tocHeadings = indexed?.tocHeadings ?? [];

  const currentIdx = DOC_PAGES.findIndex((d) => d.slug === currentDoc.slug);
  const prevDoc = currentIdx > 0 ? (DOC_PAGES[currentIdx - 1] ?? null) : null;
  const nextDoc =
    currentIdx >= 0 && currentIdx < DOC_PAGES.length - 1
      ? (DOC_PAGES[currentIdx + 1] ?? null)
      : null;

  // Track the active section heading for the right-hand "On this page" TOC.
  useEffect(() => {
    if (tocHeadings.length === 0) {
      setActiveHeadingId("");
      return;
    }
    setActiveHeadingId(tocHeadings[0]?.id ?? "");

    let rafId = 0;
    const updateActive = () => {
      rafId = 0;
      const offset = 112;
      let current = tocHeadings[0]?.id ?? "";
      for (const h of tocHeadings) {
        const el = document.getElementById(h.id);
        if (!el) continue;
        if (el.getBoundingClientRect().top <= offset) {
          current = h.id;
        } else {
          break;
        }
      }
      setActiveHeadingId(current);
    };

    const onScroll = () => {
      if (rafId !== 0) return;
      rafId = window.requestAnimationFrame(updateActive);
    };

    window.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      window.removeEventListener("scroll", onScroll);
      if (rafId !== 0) window.cancelAnimationFrame(rafId);
    };
  }, [tocHeadings]);

  function toggleSection(section: DocSectionId) {
    setCollapsedSections((prev) => {
      const next = new Set(prev);
      if (next.has(section)) next.delete(section);
      else next.add(section);
      return next;
    });
  }

  function handleSelectDocFromNav(slug: string, anchor?: string) {
    onSelectDoc(slug, anchor);
    onDrawerOpenChange(false);
  }

  function handleJumpToPortal(view: "api" | "mcp", target?: string) {
    onDrawerOpenChange(false);
    if (view === "api") onOpenApi(target);
    else onOpenMcp();
  }

  function handleTocClick(id: string) {
    setActiveHeadingId(id);
    onScrollAnchor(id);
  }

  let afterTitleSlot: ReactNode = null;
  if (currentDoc.slug === DEFAULT_DOC_SLUG) {
    afterTitleSlot = (
      <div className="my-5 grid grid-cols-1 gap-2.5 sm:grid-cols-3">
        <a
          href={buildDocHash("install")}
          onClick={(e) => {
            e.preventDefault();
            onSelectDoc("install");
          }}
          className="group flex flex-col gap-1 rounded-md border border-border bg-card p-3.5 text-left transition-colors outline-none hover:border-brand-accent/60 hover:bg-surface-header focus-visible:ring-2 focus-visible:ring-ring"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
              <BookOpenIcon className="size-3.5 text-brand-accent" aria-hidden="true" />
              <span>Install Thermite</span>
            </span>
            <ArrowRightIcon
              className="size-3.5 text-quiet transition-transform group-hover:translate-x-0.5 group-hover:text-brand-accent"
              aria-hidden="true"
            />
          </div>
          <p className="text-xs leading-relaxed text-quiet">
            Install Control, complete onboarding, join runners, and run matmul-cpu.
          </p>
        </a>

        <button
          type="button"
          onClick={() => onOpenApi()}
          className="group flex flex-col gap-1 rounded-md border border-border bg-card p-3.5 text-left transition-colors outline-none hover:border-brand-accent/60 hover:bg-surface-header focus-visible:ring-2 focus-visible:ring-ring"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
              <TerminalIcon className="size-3.5 text-brand-accent" aria-hidden="true" />
              <span>REST API</span>
            </span>
            <ArrowRightIcon
              className="size-3.5 text-quiet transition-transform group-hover:translate-x-0.5 group-hover:text-brand-accent"
              aria-hidden="true"
            />
          </div>
          <p className="text-xs leading-relaxed text-quiet">
            Explore {apiEndpointCount > 0 ? `${apiEndpointCount} live` : "REST"} endpoints with
            schemas, auth profiles, and Try-It runner.
          </p>
        </button>

        <button
          type="button"
          onClick={onOpenMcp}
          className="group flex flex-col gap-1 rounded-md border border-border bg-card p-3.5 text-left transition-colors outline-none hover:border-brand-accent/60 hover:bg-surface-header focus-visible:ring-2 focus-visible:ring-ring"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
              <WrenchIcon className="size-3.5 text-brand-accent" aria-hidden="true" />
              <span>MCP</span>
            </span>
            <ArrowRightIcon
              className="size-3.5 text-quiet transition-transform group-hover:translate-x-0.5 group-hover:text-brand-accent"
              aria-hidden="true"
            />
          </div>
          <p className="text-xs leading-relaxed text-quiet">
            Inspect policy coverage{mcpSummaryLabel ? ` (${mcpSummaryLabel})` : ""} and call
            JSON-RPC tools against{" "}
            <code className="font-mono text-[11px] whitespace-nowrap">POST /mcp</code>.
          </p>
        </button>
      </div>
    );
  }

  return (
    <div className="mx-auto grid w-full max-w-[1600px] min-w-0 grid-cols-1 lg:grid-cols-[248px_minmax(0,1fr)] xl:grid-cols-[248px_minmax(0,1fr)_224px] min-[1400px]:grid-cols-[260px_minmax(0,1fr)_240px]">
      {/* Left sticky desktop sidebar */}
      <aside className="portal-sticky-lg hidden border-r border-border bg-sidebar lg:flex lg:flex-col">
        <DocsSidebar
          activeSlug={currentDoc.slug}
          apiItems={apiItems}
          query={searchQuery}
          onQueryChange={setSearchQuery}
          collapsed={collapsedSections}
          onToggleSection={toggleSection}
          apiEndpointCount={apiEndpointCount}
          mcpSummaryLabel={mcpSummaryLabel}
          onSelectDoc={handleSelectDocFromNav}
          onOpenApi={(target) => handleJumpToPortal("api", target)}
          onOpenMcp={() => handleJumpToPortal("mcp")}
        />
      </aside>

      {/* Mobile docs navigation drawer */}
      <Sheet open={drawerOpen} onOpenChange={onDrawerOpenChange}>
        <SheetContent
          side="left"
          onOpenAutoFocus={(e) => e.preventDefault()}
          className="w-[300px] max-w-[85vw] gap-0 bg-sidebar p-0"
        >
          <SheetHeader className="border-b border-border px-4 py-3">
            <SheetTitle className="text-sm">Documentation</SheetTitle>
          </SheetHeader>
          <div className="min-h-0 flex-1">
            <DocsSidebar
              activeSlug={currentDoc.slug}
              apiItems={apiItems}
              query={searchQuery}
              onQueryChange={setSearchQuery}
              collapsed={collapsedSections}
              onToggleSection={toggleSection}
              apiEndpointCount={apiEndpointCount}
              mcpSummaryLabel={mcpSummaryLabel}
              onSelectDoc={handleSelectDocFromNav}
              onOpenApi={(target) => handleJumpToPortal("api", target)}
              onOpenMcp={() => handleJumpToPortal("mcp")}
            />
          </div>
          <div className="flex items-center justify-between border-t border-border px-3 py-2.5 text-xs">
            <a
              href={apiUrl("/")}
              className="inline-flex items-center gap-1 font-medium text-soft hover:text-foreground"
            >
              <ArrowLeftIcon className="size-3 text-quiet" aria-hidden="true" />
              <span>Back to app</span>
            </a>
            <a
              href={apiUrl("/v1/openapi.json")}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 font-medium text-soft hover:text-foreground"
            >
              <span>OpenAPI 3.1</span>
              <ExternalLinkIcon className="size-3 text-quiet" aria-hidden="true" />
            </a>
          </div>
        </SheetContent>
      </Sheet>

      {/* Center article column */}
      <article className="min-w-0 px-4 py-6 sm:px-8 sm:py-8">
        <div className="mx-auto w-full max-w-[760px]">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-semibold text-brand-accent">{currentDoc.section}</span>
            <span className="rounded-sm border border-border bg-sidebar px-2 py-0.5 font-mono text-[11px] text-quiet">
              {currentDoc.repoPath}
            </span>
          </div>

          {currentDoc.format === "text" && (
            <h1 className="portal-doc-heading mt-1 mb-4 text-2xl font-semibold tracking-tight text-foreground sm:text-[1.75rem]">
              {currentDoc.title}
            </h1>
          )}

          <MarkdownDoc
            content={currentDoc.content}
            format={currentDoc.format}
            repoPath={currentDoc.repoPath}
            fallbackTitle={currentDoc.frontmatterTitle}
            afterTitle={afterTitleSlot}
            onNavigateDoc={handleSelectDocFromNav}
            onNavigatePortal={handleJumpToPortal}
            onScrollAnchor={onScrollAnchor}
          />

          {/* Previous / Next navigation */}
          <nav
            aria-label="Page pagination"
            className="mt-10 grid grid-cols-1 gap-3 border-t border-border pt-6 sm:grid-cols-2"
          >
            {prevDoc ? (
              <a
                href={buildDocHash(prevDoc.slug)}
                onClick={(e) => {
                  e.preventDefault();
                  onSelectDoc(prevDoc.slug);
                }}
                className="group flex flex-col gap-0.5 rounded-md border border-border bg-card px-3.5 py-3 text-left transition-colors outline-none hover:border-brand-accent/60 hover:bg-surface-header focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span className="flex items-center gap-1 text-[11px] font-medium text-quiet">
                  <ArrowLeftIcon
                    className="size-3 transition-transform group-hover:-translate-x-0.5"
                    aria-hidden="true"
                  />
                  <span>Previous · {prevDoc.section}</span>
                </span>
                <span className="truncate text-sm font-semibold text-foreground group-hover:text-brand-accent">
                  {prevDoc.title}
                </span>
              </a>
            ) : (
              <div className="hidden sm:block" />
            )}

            {nextDoc ? (
              <a
                href={buildDocHash(nextDoc.slug)}
                onClick={(e) => {
                  e.preventDefault();
                  onSelectDoc(nextDoc.slug);
                }}
                className="group flex flex-col items-end gap-0.5 rounded-md border border-border bg-card px-3.5 py-3 text-right transition-colors outline-none hover:border-brand-accent/60 hover:bg-surface-header focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span className="flex items-center gap-1 text-[11px] font-medium text-quiet">
                  <span>{nextDoc.section} · Next</span>
                  <ArrowRightIcon
                    className="size-3 transition-transform group-hover:translate-x-0.5"
                    aria-hidden="true"
                  />
                </span>
                <span className="max-w-full truncate text-sm font-semibold text-foreground group-hover:text-brand-accent">
                  {nextDoc.title}
                </span>
              </a>
            ) : (
              <div className="hidden sm:block" />
            )}
          </nav>
        </div>
      </article>

      {/* Right sticky "On this page" TOC */}
      <aside className="portal-sticky-xl hidden overflow-y-auto border-l border-border px-4 py-6 xl:block">
        {tocHeadings.length > 0 ? (
          <nav aria-label="On this page" className="flex flex-col gap-2">
            <span className="text-[11px] font-semibold tracking-wide text-quiet uppercase">
              On this page
            </span>
            <ul className="flex flex-col gap-1 border-l border-border">
              {tocHeadings.map((heading) => {
                const active = heading.id === activeHeadingId;
                return (
                  <li key={heading.id}>
                    <a
                      href={`#${heading.id}`}
                      onClick={(e) => {
                        e.preventDefault();
                        handleTocClick(heading.id);
                      }}
                      className={
                        active
                          ? `block border-l-2 border-brand-accent -ml-px py-0.5 text-xs leading-snug font-medium text-brand-accent ${heading.level === 3 ? "pl-5" : "pl-3"}`
                          : `block border-l-2 border-transparent -ml-px py-0.5 text-xs leading-snug text-quiet transition-colors hover:border-border hover:text-foreground ${heading.level === 3 ? "pl-5" : "pl-3"}`
                      }
                    >
                      {heading.text}
                    </a>
                  </li>
                );
              })}
            </ul>
          </nav>
        ) : (
          <div className="flex flex-col gap-1 text-xs text-quiet">
            <span className="text-[11px] font-semibold tracking-wide uppercase">On this page</span>
            <p className="leading-relaxed">
              {currentDoc.format === "text"
                ? "Plain-text setup runbook ready to copy or share with a coding agent."
                : "No subsections on this page."}
            </p>
          </div>
        )}
      </aside>
    </div>
  );
}
