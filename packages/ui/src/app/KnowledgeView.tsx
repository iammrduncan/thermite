import * as M from "@iammrduncan/magnesium/parts";
import * as P from "@iammrduncan/magnesium/primitives";
import type { ThermiteClient } from "@thermite/core/client";
import { FileTextIcon, FolderIcon, FolderOpenIcon, PlusIcon, SearchIcon } from "lucide-react";
import { type FormEvent, useCallback, useId, useMemo, useState } from "react";
import * as Api from "./api.ts";
import { FieldInput, FieldSelect, useAsync, useForm } from "./ui.tsx";

const hitKey = (h: Pick<Api.KbHit, "collectionId" | "itemId">) => `${h.collectionId}:${h.itemId}`;

export function KnowledgeView({ client }: { client: ThermiteClient }) {
  const id = useId();
  const [selected, setSelected] = useState("");
  const [query, setQuery] = useState("");
  const [transcripts, setTranscripts] = useState(false);
  const [hits, setHits] = useState<Api.KbHit[] | null>(null);
  const [selectedHitKey, setSelectedHitKey] = useState("");
  const [writtenBodies, setWrittenBodies] = useState<Record<string, string>>({});
  const [sSt, setSSt] = useState({ busy: false, err: "" });
  const [dlg, setDlg] = useState<"col" | "item" | null>(null);
  const [dSt, setDSt] = useState({ busy: false, err: "" });
  const colF = useForm({ name: "", kind: "shared" as "shared" | "campaign", cid: "", desc: "" });
  const itF = useForm({
    colId: "",
    kind: "finding" as "note" | "finding" | "source",
    title: "",
    content: "",
  });

  const view = useAsync(async () => (await client.call("kb.collections_list", {})).collections);
  const cols = view.data ?? [];

  const campaignCols = useMemo(() => cols.filter((c) => c.kind === "campaign"), [cols]);
  const sharedCols = useMemo(() => cols.filter((c) => c.kind === "shared"), [cols]);
  const colNames = useMemo(() => new Map(cols.map((c) => [c.collectionId, c.name])), [cols]);
  const selectedCol = useMemo(
    () => cols.find((c) => c.collectionId === selected) ?? null,
    [cols, selected],
  );

  const search = useCallback(
    async (q: string, colId: string, withTx: boolean) => {
      if (!q.trim()) return;
      setSSt({ busy: true, err: "" });
      try {
        const res = await client.call("kb.search", {
          query: q.trim(),
          ...(colId ? { collectionIds: [colId] } : {}),
          include_transcripts: withTx,
          limit: 20,
        });
        setHits(res.hits);
        setSelectedHitKey((prev) =>
          res.hits.some((h) => hitKey(h) === prev) ? prev : res.hits[0] ? hitKey(res.hits[0]) : "",
        );
        setSSt({ busy: false, err: "" });
      } catch (e) {
        setSSt({ busy: false, err: Api.errMsg(e) });
      }
    },
    [client],
  );

  const openDialog = (next: "col" | "item" | null) => {
    setDSt({ busy: false, err: "" });
    if (next === "item") {
      const targetColId = selected || itF.values.colId || cols[0]?.collectionId || "";
      if (targetColId) itF.set({ colId: targetColId });
    }
    setDlg(next);
  };

  const onCreateCol = (e: FormEvent) => {
    e.preventDefault();
    setDSt({ busy: true, err: "" });
    const v = colF.values;
    const body = {
      name: v.name.trim(),
      kind: v.kind,
      ...(v.kind === "campaign" && v.cid.trim() ? { campaignId: v.cid.trim() } : {}),
      ...(v.desc.trim() ? { description: v.desc.trim() } : {}),
    };
    void client
      .call("kb.collection_create", body)
      .then(
        async (c) => {
          colF.reset();
          itF.set({ colId: c.collectionId });
          setDlg(null);
          await view.reload();
        },
        (er) => setDSt({ busy: false, err: Api.errMsg(er) }),
      )
      .finally(() => setDSt((s) => ({ ...s, busy: false })));
  };

  const onWriteItem = (e: FormEvent) => {
    e.preventDefault();
    setDSt({ busy: true, err: "" });
    const v = itF.values;
    const savedContent = v.content;
    void client
      .call("kb.item_write", {
        collectionId: v.colId,
        kind: v.kind,
        title: v.title.trim(),
        content: savedContent,
      })
      .then(
        async (created) => {
          setWrittenBodies((prev) => ({
            ...prev,
            [`${created.collectionId}:${created.itemId}`]: savedContent,
          }));
          itF.set({ title: "", content: "" });
          setDlg(null);
          if (query.trim()) await search(query, selected, transcripts);
        },
        (er) => setDSt({ busy: false, err: Api.errMsg(er) }),
      )
      .finally(() => setDSt((s) => ({ ...s, busy: false })));
  };

  const onSelectCollection = (nextId: string) => {
    setSelected(nextId);
    if (query.trim()) void search(query, nextId, transcripts);
  };

  const onSearch = (e: FormEvent) => {
    e.preventDefault();
    void search(query, selected, transcripts);
  };

  const onToggleTx = (includeTx: boolean) => {
    setTranscripts(includeTx);
    if (query.trim()) void search(query, selected, includeTx);
  };

  const colOpts = cols.map((c) => ({ value: c.collectionId, label: `${c.name} (${c.kind})` }));
  const activeHit =
    hits && hits.length > 0
      ? (hits.find((h) => hitKey(h) === selectedHitKey) ?? hits[0] ?? null)
      : null;
  const scopeLabel = selectedCol ? selectedCol.name : "All collections";

  const renderRailButton = (
    key: string,
    colId: string,
    name: string,
    description?: string,
    count?: number,
    indent = false,
  ) => {
    const active = selected === colId;
    const Icon = active ? FolderOpenIcon : FolderIcon;
    return (
      <button
        key={key}
        type="button"
        aria-current={active ? "true" : undefined}
        onClick={() => onSelectCollection(colId)}
        className={
          active
            ? `flex w-full flex-col gap-0.5 rounded-sm bg-brand-accent-tint py-1.5 pr-2.5 text-left text-brand-accent outline-none focus-visible:ring-2 focus-visible:ring-ring ${indent ? "pl-5" : "pl-2.5"}`
            : `flex w-full flex-col gap-0.5 rounded-sm py-1.5 pr-2.5 text-left text-soft outline-none transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring ${indent ? "pl-5" : "pl-2.5"}`
        }
      >
        <span className="flex w-full items-center gap-2 text-[13px]">
          <Icon
            className={`size-3.5 shrink-0 ${active ? "text-brand-accent" : "text-quiet"}`}
            aria-hidden="true"
          />
          <span className={`min-w-0 flex-1 truncate ${active ? "font-semibold" : "font-medium"}`}>
            {name}
          </span>
          {count !== undefined && (
            <span className="font-mono text-[11.5px] font-normal text-quiet tabular-nums">
              {count}
            </span>
          )}
        </span>
        {description && (
          <span className="truncate pl-5.5 text-[11.5px] font-normal text-quiet">
            {description}
          </span>
        )}
      </button>
    );
  };

  return (
    <M.Workbench>
      <M.WorkbenchBar
        title="Knowledge"
        meta={`${cols.length} ${cols.length === 1 ? "collection" : "collections"}`}
        actions={
          <>
            <M.Act icon={PlusIcon} onClick={() => openDialog("col")}>
              New collection
            </M.Act>
            <M.Act look="main" disabled={!cols.length} onClick={() => openDialog("item")}>
              Write note
            </M.Act>
          </>
        }
      />

      <div className="flex min-h-0 flex-1 flex-col overflow-hidden md:flex-row">
        {/* Left hierarchical collections rail */}
        <aside
          aria-label="Knowledge collections"
          className="flex-none overflow-y-auto border-b bg-sidebar/40 p-3 md:w-64 md:border-r md:border-b-0"
        >
          {view.loading ? (
            <M.Loading what="Loading collections" />
          ) : view.error ? (
            <M.Failure said={view.error} again={() => void view.reload()} />
          ) : (
            <div className="flex flex-col gap-1">
              <div className="px-2.5 py-1 text-[11.5px] font-semibold text-quiet">Collections</div>
              {renderRailButton("__all", "", "All collections", undefined, cols.length, false)}

              {!cols.length ? (
                <p className="px-2.5 py-2 text-xs text-quiet">
                  No collections yet. Create one to store findings and notes.
                </p>
              ) : (
                <>
                  {campaignCols.length > 0 && (
                    <div className="mt-2 flex flex-col gap-0.5">
                      <div className="px-2.5 py-1 text-[11.5px] font-semibold text-quiet">
                        Campaign collections
                      </div>
                      {campaignCols.map((c) =>
                        renderRailButton(
                          c.collectionId,
                          c.collectionId,
                          c.name,
                          c.description,
                          undefined,
                          true,
                        ),
                      )}
                    </div>
                  )}

                  {sharedCols.length > 0 && (
                    <div className="mt-2 flex flex-col gap-0.5 border-t pt-2">
                      <div className="px-2.5 py-1 text-[11.5px] font-semibold text-quiet">
                        Shared collections
                      </div>
                      {sharedCols.map((c) =>
                        renderRailButton(
                          c.collectionId,
                          c.collectionId,
                          c.name,
                          c.description,
                          undefined,
                          true,
                        ),
                      )}
                    </div>
                  )}
                </>
              )}
            </div>
          )}
        </aside>

        {/* Right search + hairline results + reader pane */}
        <div className="flex min-w-0 flex-1 flex-col gap-5 overflow-y-auto p-5">
          {selectedCol && (
            <div className="flex flex-wrap items-baseline justify-between gap-2 border-b pb-3">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <strong className="text-sm font-semibold text-foreground">
                    {selectedCol.name}
                  </strong>
                  <P.Badge variant="outline" className="text-[11px]">
                    {selectedCol.kind}
                  </P.Badge>
                </div>
                {selectedCol.description && (
                  <p className="mt-0.5 text-xs text-quiet">{selectedCol.description}</p>
                )}
              </div>
              <M.CopyId id={selectedCol.collectionId} label="collection ID" />
            </div>
          )}

          <form onSubmit={onSearch} className="flex flex-col gap-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative min-w-0 flex-1">
                <SearchIcon
                  className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-quiet"
                  aria-hidden="true"
                />
                <M.TextInput
                  aria-label="Search knowledge"
                  placeholder="Search findings, notes, and sources..."
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  className="w-full max-w-none pl-8.5"
                />
              </div>
              <M.Act
                look="main"
                type="submit"
                icon={SearchIcon}
                disabled={sSt.busy || !query.trim()}
              >
                {sSt.busy ? "Searching..." : "Search"}
              </M.Act>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-quiet">
              <div className="inline-flex items-center gap-2">
                <P.Checkbox
                  id={`${id}-exclude-tx`}
                  checked={!transcripts}
                  onCheckedChange={(v) => onToggleTx(v !== true)}
                />
                <label
                  htmlFor={`${id}-exclude-tx`}
                  className="cursor-pointer select-none text-soft"
                >
                  Exclude compaction transcripts (default)
                </label>
              </div>
              <span className="font-mono tabular-nums">
                {hits !== null
                  ? `${hits.length} ${hits.length === 1 ? "hit" : "hits"} · ${scopeLabel}`
                  : `PostgreSQL FTS · ${scopeLabel}`}
              </span>
            </div>
          </form>

          {sSt.err && <M.Wrong said={sSt.err} />}

          {hits === null ? (
            <M.Nothing>
              Enter a query to search ranked findings, notes, and sources across {scopeLabel}.
            </M.Nothing>
          ) : !hits.length ? (
            <M.Empty>
              No matches for "{query}" in {scopeLabel}.
              {!transcripts ? " Compaction transcripts are excluded by default." : ""}
            </M.Empty>
          ) : (
            <>
              <M.HairlineList label="Search results">
                {hits.map((h) => {
                  const key = hitKey(h);
                  const isSelected = activeHit ? hitKey(activeHit) === key : false;
                  const colName = colNames.get(h.collectionId) ?? h.collectionId;
                  return (
                    <M.HairlineRow
                      key={key}
                      selected={isSelected}
                      onClick={() => setSelectedHitKey(key)}
                      className="flex-col items-stretch gap-1 px-3.5 py-3"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex min-w-0 flex-wrap items-center gap-2">
                          <FileTextIcon
                            className="size-3.5 shrink-0 text-quiet"
                            aria-hidden="true"
                          />
                          <strong className="truncate text-[13.5px] font-semibold text-foreground">
                            {h.title}
                          </strong>
                          <P.Badge variant="outline" className="text-[11px]">
                            {h.kind}
                          </P.Badge>
                          <span className="font-mono text-[11.5px] text-quiet">{colName}</span>
                        </div>
                        <span className="font-mono text-xs text-quiet tabular-nums">
                          {h.score.toFixed(3)}
                        </span>
                      </div>
                      <p className="line-clamp-2 text-[12.5px] text-soft">{h.snippet}</p>
                    </M.HairlineRow>
                  );
                })}
              </M.HairlineList>

              {activeHit && (
                <article
                  aria-label="Selected finding"
                  className="flex flex-col gap-3 rounded-md border bg-card p-4"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b pb-2.5 text-xs text-quiet">
                    <div className="flex flex-wrap items-center gap-2">
                      <strong className="font-semibold text-soft">Selected finding</strong>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono text-foreground">
                        {colNames.get(activeHit.collectionId) ?? activeHit.collectionId}
                      </span>
                      <P.Badge variant="outline" className="text-[11px]">
                        {activeHit.kind}
                      </P.Badge>
                    </div>
                    <div className="flex items-center gap-2.5 font-mono tabular-nums">
                      <span>score {activeHit.score.toFixed(3)}</span>
                      <M.CopyId id={activeHit.itemId} label="item ID" />
                    </div>
                  </div>
                  <h2 className="text-base font-semibold text-foreground">{activeHit.title}</h2>
                  <div className="whitespace-pre-wrap text-[13.5px] leading-relaxed text-foreground">
                    {writtenBodies[hitKey(activeHit)] ?? activeHit.snippet}
                  </div>
                </article>
              )}
            </>
          )}
        </div>
      </div>

      <M.ResponsiveDialog
        open={dlg === "col"}
        onOpenChange={(o) => !o && openDialog(null)}
        title="New knowledge collection"
        description="Group campaign notes, findings, and sources."
      >
        <M.Form onSubmit={onCreateCol}>
          <FieldInput f={colF.bind("name", "Name")} req ph="kernel-notes" />
          <FieldSelect f={colF.bind("kind", "Kind")} options={["shared", "campaign"]} />
          {colF.values.kind === "campaign" && (
            <FieldInput f={colF.bind("cid", "Campaign ID")} req ph="cmp_..." />
          )}
          <FieldInput f={colF.bind("desc", "Description (optional)")} />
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

      <M.ResponsiveDialog
        open={dlg === "item"}
        onOpenChange={(o) => !o && openDialog(null)}
        title="Write note or finding"
        description="Indexed immediately for Postgres full-text search."
      >
        <M.Form onSubmit={onWriteItem}>
          <FieldSelect f={itF.bind("colId", "Collection")} options={colOpts} />
          <FieldSelect f={itF.bind("kind", "Kind")} options={["finding", "note", "source"]} />
          <FieldInput f={itF.bind("title", "Title")} req ph="Cache blocking improves L2 reuse" />
          <FieldInput f={itF.bind("content", "Markdown content")} req rows={5} />
          {dSt.err && <M.FormError>{dSt.err}</M.FormError>}
          <M.Acts>
            <M.Act type="button" onClick={() => openDialog(null)}>
              Cancel
            </M.Act>
            <M.Act look="main" type="submit" disabled={dSt.busy}>
              {dSt.busy ? "Saving..." : "Save item"}
            </M.Act>
          </M.Acts>
        </M.Form>
      </M.ResponsiveDialog>
    </M.Workbench>
  );
}
