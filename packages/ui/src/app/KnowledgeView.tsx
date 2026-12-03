import * as M from "@iammrduncan/magnesium/parts";
import * as P from "@iammrduncan/magnesium/primitives";
import type { ThermiteClient } from "@thermite/core/client";
import {
  FileTextIcon,
  FolderIcon,
  FolderOpenIcon,
  PlusIcon,
  SearchIcon,
  XIcon,
} from "lucide-react";
import { type FormEvent, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import * as Api from "./api.ts";
import { FieldInput, FieldSelect, useAsync, useForm } from "./ui.tsx";

const hitKey = (h: Pick<Api.KbHit, "collectionId" | "itemId">) => `${h.collectionId}:${h.itemId}`;
const ITEM_KINDS = ["finding", "note", "decision", "doc", "source"] as const;
type ManualItemKind = (typeof ITEM_KINDS)[number];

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

export function KnowledgeView({ client }: { client: ThermiteClient }) {
  const id = useId();
  const [selected, setSelected] = useState("");
  const [query, setQuery] = useState("");
  const [activeQuery, setActiveQuery] = useState("");
  const [transcripts, setTranscripts] = useState(false);
  const [hits, setHits] = useState<Api.KbHit[] | null>(null);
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
  const [dlg, setDlg] = useState<"col" | "item" | null>(null);
  const [dSt, setDSt] = useState({ busy: false, err: "" });
  const searchSeqRef = useRef(0);
  const itemSeqRef = useRef(0);
  const grantsSeqRef = useRef(0);

  const colF = useForm({ name: "", kind: "shared" as "shared" | "campaign", cid: "", desc: "" });
  const itF = useForm({
    colId: "",
    kind: "finding" as ManualItemKind,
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
  const totalItems = useMemo(
    () =>
      cols.some((c) => typeof c.itemCount === "number")
        ? cols.reduce((sum, c) => sum + (c.itemCount ?? 0), 0)
        : cols.length,
    [cols],
  );

  const search = useCallback(
    async (q: string, colId: string, withTx: boolean, preferKey?: string) => {
      const seq = ++searchSeqRef.current;
      const trimmed = q.trim();
      setSSt({ busy: true, err: "" });
      setActiveQuery(trimmed);
      try {
        const res = await client.call("kb.search", {
          query: trimmed,
          ...(colId ? { collectionIds: [colId] } : {}),
          include_transcripts: withTx,
          limit: 30,
        });
        if (seq !== searchSeqRef.current) return;
        setHits(res.hits);
        setSelectedHitKey((prev) => {
          if (preferKey && res.hits.some((h) => hitKey(h) === preferKey)) return preferKey;
          return res.hits.some((h) => hitKey(h) === prev)
            ? prev
            : res.hits[0]
              ? hitKey(res.hits[0])
              : "";
        });
        setSSt({ busy: false, err: "" });
      } catch (e) {
        if (seq !== searchSeqRef.current) return;
        setSSt({ busy: false, err: Api.errMsg(e) });
      }
    },
    [client],
  );

  useEffect(() => {
    void search("", "", false);
  }, [search]);

  const activeHit = useMemo(
    () =>
      hits && hits.length > 0
        ? (hits.find((h) => hitKey(h) === selectedHitKey) ?? hits[0] ?? null)
        : null,
    [hits, selectedHitKey],
  );

  const loadItemDetail = useCallback(async (itemId: string) => {
    const seq = ++itemSeqRef.current;
    setItemSt((prev) => ({
      loading: true,
      err: "",
      item: prev.item?.itemId === itemId ? prev.item : null,
    }));
    try {
      const res = await Api.getKbItem(itemId);
      if (seq !== itemSeqRef.current) return;
      setItemSt({ loading: false, err: "", item: res.item });
    } catch (e) {
      if (seq !== itemSeqRef.current) return;
      setItemSt({ loading: false, err: Api.errMsg(e), item: null });
    }
  }, []);

  useEffect(() => {
    if (!activeHit) {
      itemSeqRef.current += 1;
      setItemSt({ loading: false, err: "", item: null });
      return;
    }
    void loadItemDetail(activeHit.itemId);
  }, [activeHit, loadItemDetail]);

  const loadGrants = useCallback(async (collectionId: string) => {
    const seq = ++grantsSeqRef.current;
    setGrantsSt((prev) => ({ ...prev, loading: true, err: "" }));
    try {
      const [readsRes, readByRes] = await Promise.all([
        Api.listKbGrants({ granteeCollection: collectionId }),
        Api.listKbGrants({ targetCollection: collectionId }),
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
  }, []);

  useEffect(() => {
    if (selectedCol?.kind !== "campaign") {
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
      (c) => c.collectionId !== selectedCol.collectionId && !grantedTargets.has(c.collectionId),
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

  const onAddGrant = async (e: FormEvent) => {
    e.preventDefault();
    if (!selectedCol || !grantTargetId) return;
    setGrantsSt((prev) => ({ ...prev, busy: true, err: "" }));
    try {
      await Api.grantKbCollection(selectedCol.collectionId, grantTargetId);
      await loadGrants(selectedCol.collectionId);
    } catch (er) {
      setGrantsSt((prev) => ({ ...prev, busy: false, err: Api.errMsg(er) }));
    }
  };

  const onRevokeGrant = (granteeCollection: string, targetCollection: string) => () => {
    if (!selectedCol) return;
    setGrantsSt((prev) => ({ ...prev, busy: true, err: "" }));
    void Api.revokeKbGrant(granteeCollection, targetCollection).then(
      () => loadGrants(selectedCol.collectionId),
      (er) => setGrantsSt((prev) => ({ ...prev, busy: false, err: Api.errMsg(er) })),
    );
  };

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
    void client
      .call("kb.item_write", {
        collectionId: v.colId,
        kind: v.kind,
        title: v.title.trim(),
        content: v.content,
      })
      .then(
        async (created) => {
          itF.set({ title: "", content: "" });
          setDlg(null);
          const createdKey = `${created.collectionId}:${created.itemId}`;
          await Promise.all([view.reload(), search(query, selected, transcripts, createdKey)]);
        },
        (er) => setDSt({ busy: false, err: Api.errMsg(er) }),
      )
      .finally(() => setDSt((s) => ({ ...s, busy: false })));
  };

  const onSelectCollection = (nextId: string) => {
    setSelected(nextId);
    void search(query, nextId, transcripts);
  };

  const onSearch = (e: FormEvent) => {
    e.preventDefault();
    void search(query, selected, transcripts);
  };

  const onClearQuery = () => {
    setQuery("");
    void search("", selected, transcripts);
  };

  const onToggleTx = (includeTx: boolean) => {
    setTranscripts(includeTx);
    void search(query, selected, includeTx);
  };

  const colOpts = cols.map((c) => ({ value: c.collectionId, label: `${c.name} (${c.kind})` }));
  const scopeLabel = selectedCol ? selectedCol.name : "All collections";
  const detail =
    itemSt.item && activeHit && itemSt.item.itemId === activeHit.itemId ? itemSt.item : null;
  const readerSlot = detail?.slot ?? activeHit?.slot;
  const readerOutcome = detail?.outcome ?? activeHit?.outcome;
  const readerRunId = detail?.runId ?? activeHit?.runId;
  const readerVersions = detail?.versions ?? [];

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
              {renderRailButton("__all", "", "All collections", undefined, totalItems, false)}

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
                          c.itemCount,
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
                          c.itemCount,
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
            <div className="flex flex-col gap-3 border-b pb-3.5">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <strong className="text-sm font-semibold text-foreground">
                      {selectedCol.name}
                    </strong>
                    <P.Badge variant="outline" className="text-[11px]">
                      {selectedCol.kind}
                    </P.Badge>
                    {selectedCol.itemCount !== undefined && (
                      <span className="font-mono text-xs text-quiet tabular-nums">
                        {selectedCol.itemCount} {selectedCol.itemCount === 1 ? "item" : "items"}
                      </span>
                    )}
                  </div>
                  {selectedCol.description && (
                    <p className="mt-0.5 text-xs text-quiet">{selectedCol.description}</p>
                  )}
                </div>
                <M.CopyId id={selectedCol.collectionId} label="collection ID" />
              </div>

              {selectedCol.kind === "campaign" && (
                <div className="flex flex-col gap-3 rounded-md border bg-sidebar/40 p-3 text-xs">
                  {grantsSt.loading ? (
                    <M.Loading what="Loading collection grants" />
                  ) : (
                    <>
                      <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
                        <div className="flex flex-col gap-1.5">
                          <div className="font-semibold text-soft">
                            Reads ({grantsSt.reads.length})
                          </div>
                          {!grantsSt.reads.length ? (
                            <p className="text-quiet">Only reads its own campaign collection.</p>
                          ) : (
                            <div className="flex flex-col gap-1">
                              {grantsSt.reads.map((g) => (
                                <div
                                  key={`${g.granteeCollection}->${g.targetCollection}`}
                                  className="flex items-center justify-between gap-2 rounded-sm border bg-card px-2.5 py-1.5"
                                >
                                  <span className="min-w-0 truncate font-medium text-foreground">
                                    {colNames.get(g.targetCollection) ?? g.targetCollection}
                                  </span>
                                  <P.Button
                                    type="button"
                                    size="xs"
                                    variant="ghost"
                                    disabled={grantsSt.busy}
                                    onClick={onRevokeGrant(g.granteeCollection, g.targetCollection)}
                                    className="text-wrong hover:bg-wrong-tint hover:text-wrong"
                                  >
                                    Revoke
                                  </P.Button>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>

                        <div className="flex flex-col gap-1.5">
                          <div className="font-semibold text-soft">
                            Read by ({grantsSt.readBy.length})
                          </div>
                          {!grantsSt.readBy.length ? (
                            <p className="text-quiet">
                              No other campaigns can read this collection.
                            </p>
                          ) : (
                            <div className="flex flex-col gap-1">
                              {grantsSt.readBy.map((g) => (
                                <div
                                  key={`${g.granteeCollection}->${g.targetCollection}`}
                                  className="flex items-center justify-between gap-2 rounded-sm border bg-card px-2.5 py-1.5"
                                >
                                  <span className="min-w-0 truncate font-medium text-foreground">
                                    {colNames.get(g.granteeCollection) ?? g.granteeCollection}
                                  </span>
                                  <P.Button
                                    type="button"
                                    size="xs"
                                    variant="ghost"
                                    disabled={grantsSt.busy}
                                    onClick={onRevokeGrant(g.granteeCollection, g.targetCollection)}
                                    className="text-wrong hover:bg-wrong-tint hover:text-wrong"
                                  >
                                    Revoke
                                  </P.Button>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      </div>

                      {grantableCols.length > 0 && (
                        <form
                          onSubmit={(e) => void onAddGrant(e)}
                          className="flex flex-wrap items-center gap-2 border-t pt-2.5"
                        >
                          <label
                            htmlFor={`${id}-grant-target`}
                            className="shrink-0 font-medium text-soft"
                          >
                            Allow reading
                          </label>
                          <M.Select
                            id={`${id}-grant-target`}
                            value={grantTargetId}
                            onChange={(e) => setGrantTargetId(e.target.value)}
                            disabled={grantsSt.busy}
                            className="min-w-[180px] flex-1"
                          >
                            {grantableCols.map((c) => (
                              <P.NativeSelectOption key={c.collectionId} value={c.collectionId}>
                                {c.name} ({c.kind})
                              </P.NativeSelectOption>
                            ))}
                          </M.Select>
                          <P.Button
                            type="submit"
                            size="xs"
                            variant="outline"
                            disabled={grantsSt.busy || !grantTargetId}
                          >
                            {grantsSt.busy ? "Granting..." : "Grant read"}
                          </P.Button>
                        </form>
                      )}

                      {grantsSt.err && <M.FormError>{grantsSt.err}</M.FormError>}
                    </>
                  )}
                </div>
              )}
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
                  placeholder="Search findings, notes, verdicts, and sources (or leave blank for recent)..."
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  className="w-full max-w-none pl-8.5"
                />
              </div>
              {query.trim() && (
                <M.Act type="button" icon={XIcon} disabled={sSt.busy} onClick={onClearQuery}>
                  Clear
                </M.Act>
              )}
              <M.Act look="main" type="submit" icon={SearchIcon} disabled={sSt.busy}>
                {sSt.busy ? "Searching..." : query.trim() ? "Search" : "Refresh"}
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
                  ? activeQuery
                    ? `${hits.length} ${hits.length === 1 ? "hit" : "hits"} · ${scopeLabel}`
                    : `${hits.length} recent ${hits.length === 1 ? "item" : "items"} · ${scopeLabel}`
                  : `PostgreSQL FTS · ${scopeLabel}`}
              </span>
            </div>
          </form>

          {sSt.err && <M.Wrong said={sSt.err} />}

          {hits === null ? (
            <M.Loading what={`Loading items in ${scopeLabel}`} />
          ) : !hits.length ? (
            <M.Empty>
              {activeQuery
                ? `No matches for "${activeQuery}" in ${scopeLabel}.`
                : `No items in ${scopeLabel} yet.`}
              {!transcripts ? " Compaction transcripts are excluded by default." : ""}
            </M.Empty>
          ) : (
            <>
              <M.HairlineList label={activeQuery ? "Search results" : "Recent knowledge items"}>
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
                          {h.slot && (
                            <P.Badge variant="outline" className="font-mono text-[11px] text-quiet">
                              {h.slot}
                            </P.Badge>
                          )}
                          {h.outcome && (
                            <M.Status tone={outcomeTone(h.outcome)}>{h.outcome}</M.Status>
                          )}
                          <span className="font-mono text-[11.5px] text-quiet">{colName}</span>
                        </div>
                        <div className="flex items-center gap-2 font-mono text-xs text-quiet tabular-nums">
                          {h.runId && <span>{h.runId}</span>}
                          {(activeQuery || h.score > 0) && <span>{h.score.toFixed(3)}</span>}
                        </div>
                      </div>
                      <p className="line-clamp-2 text-[12.5px] text-soft">{h.snippet}</p>
                    </M.HairlineRow>
                  );
                })}
              </M.HairlineList>

              {activeHit && (
                <article
                  aria-label="Selected knowledge item"
                  className="flex flex-col gap-3 rounded-md border bg-card p-4"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b pb-2.5 text-xs text-quiet">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-foreground">
                        {colNames.get(activeHit.collectionId) ?? activeHit.collectionId}
                      </span>
                      <P.Badge variant="outline" className="text-[11px]">
                        {detail?.kind ?? activeHit.kind}
                      </P.Badge>
                      {readerSlot && (
                        <P.Badge variant="outline" className="font-mono text-[11px]">
                          slot: {readerSlot}
                        </P.Badge>
                      )}
                      {readerOutcome && (
                        <M.Status tone={outcomeTone(readerOutcome)}>{readerOutcome}</M.Status>
                      )}
                      {readerRunId && (
                        <a
                          href={`#/runs/${encodeURIComponent(readerRunId)}`}
                          className="font-mono text-brand-accent underline-offset-2 hover:underline"
                        >
                          {readerRunId}
                        </a>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-2.5 font-mono tabular-nums">
                      {detail && <span>v{detail.version}</span>}
                      {detail?.updatedAt && <span>{Api.formatRelativeAge(detail.updatedAt)}</span>}
                      {(activeQuery || activeHit.score > 0) && (
                        <span>score {activeHit.score.toFixed(3)}</span>
                      )}
                      <M.CopyId id={activeHit.itemId} label="item ID" />
                    </div>
                  </div>

                  <h2 className="text-base font-semibold text-foreground">
                    {detail?.title ?? activeHit.title}
                  </h2>

                  {itemSt.loading && !detail ? (
                    <M.Loading what="Loading full item" />
                  ) : itemSt.err && !detail ? (
                    <div className="flex flex-col gap-2">
                      <M.Failure
                        said={itemSt.err}
                        again={() => void loadItemDetail(activeHit.itemId)}
                      />
                      <div className="whitespace-pre-wrap text-[13.5px] leading-relaxed text-soft">
                        {activeHit.snippet}
                      </div>
                    </div>
                  ) : (
                    <div className="whitespace-pre-wrap text-[13.5px] leading-relaxed text-foreground">
                      {detail ? detail.content : activeHit.snippet}
                    </div>
                  )}

                  {readerVersions.length > 0 && (
                    <div className="border-t pt-2">
                      <M.Fold title={`Version history (${readerVersions.length})`}>
                        <div className="flex flex-col gap-2.5">
                          {readerVersions.map((ver) => (
                            <div
                              key={ver.version}
                              className="flex flex-col gap-1.5 rounded-sm border bg-sidebar/40 p-3 text-xs"
                            >
                              <div className="flex flex-wrap items-center justify-between gap-2 text-quiet">
                                <div className="flex flex-wrap items-center gap-2">
                                  <strong className="font-mono font-semibold text-foreground">
                                    v{ver.version}
                                  </strong>
                                  <span className="font-medium text-soft">{ver.title}</span>
                                </div>
                                <div className="flex flex-wrap items-center gap-2 font-mono">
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
          <FieldInput
            f={colF.bind(
              "name",
              "Name",
              "Short name for this collection shown in the left rail and grant controls (for example, kernel-notes).",
            )}
            req
            ph="kernel-notes"
          />
          <FieldSelect
            f={colF.bind(
              "kind",
              "Kind",
              "Shared collections can be attached to any campaign; campaign collections store findings scoped to one campaign.",
            )}
            options={["shared", "campaign"]}
          />
          {colF.values.kind === "campaign" && (
            <FieldInput
              f={colF.bind(
                "cid",
                "Campaign ID",
                "Identifier of the campaign that owns this collection (for example, cmp_...).",
              )}
              req
              ph="cmp_..."
            />
          )}
          <FieldInput
            f={colF.bind(
              "desc",
              "Description (optional)",
              "Brief summary of what belongs in this collection so people and agents know when to search it.",
            )}
          />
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
          <FieldSelect
            f={itF.bind(
              "colId",
              "Collection",
              "Target knowledge collection where this item will be stored and indexed.",
            )}
            options={colOpts}
          />
          <FieldSelect
            f={itF.bind(
              "kind",
              "Kind",
              "Category used for filtering and ranking: finding, note, decision, doc, or source.",
            )}
            options={ITEM_KINDS}
          />
          <FieldInput
            f={itF.bind(
              "title",
              "Title",
              "Concise headline summarizing the finding or note for search results and run briefings.",
            )}
            req
            ph="Cache blocking improves L2 reuse"
          />
          <FieldInput
            f={itF.bind(
              "content",
              "Markdown content",
              "Full Markdown body indexed for Postgres full-text search and displayed in the item reader.",
            )}
            req
            rows={5}
          />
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
