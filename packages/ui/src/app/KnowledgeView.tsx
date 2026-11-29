import * as M from "@iammrduncan/magnesium/parts";
import * as P from "@iammrduncan/magnesium/primitives";
import type { ThermiteClient } from "@thermite/core/client";
import { PlusIcon, SearchIcon } from "lucide-react";
import { type FormEvent, useCallback, useState } from "react";
import * as Api from "./api.ts";
import { FieldInput, FieldSelect, Row, Rows, useAsync, useForm } from "./ui.tsx";

const CHIP_BASE =
  "inline-flex h-8 items-center gap-2 rounded-md border px-3 text-xs font-semibold outline-none focus-visible:ring-2 focus-visible:ring-ring";

export function KnowledgeView({ client }: { client: ThermiteClient }) {
  const [selected, setSelected] = useState("");
  const [query, setQuery] = useState("");
  const [transcripts, setTranscripts] = useState(false);
  const [hits, setHits] = useState<Api.KbHit[] | null>(null);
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
        setSSt({ busy: false, err: "" });
      } catch (e) {
        setSSt({ busy: false, err: Api.errMsg(e) });
      }
    },
    [client],
  );

  const openDialog = (next: "col" | "item" | null) => {
    setDSt({ busy: false, err: "" });
    if (next === "item" && !itF.values.colId && cols[0]) itF.set({ colId: cols[0].collectionId });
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
        async () => {
          itF.set({ title: "", content: "" });
          setDlg(null);
          if (query.trim()) await search(query, selected, transcripts);
        },
        (er) => setDSt({ busy: false, err: Api.errMsg(er) }),
      )
      .finally(() => setDSt((s) => ({ ...s, busy: false })));
  };

  const colNames = new Map(cols.map((c) => [c.collectionId, c.name]));
  const colOpts = cols.map((c) => ({ value: c.collectionId, label: `${c.name} (${c.kind})` }));
  const onSearch = (e: FormEvent) => {
    e.preventDefault();
    void search(query, selected, transcripts);
  };
  const onToggleTx = (v: boolean) => {
    setTranscripts(v);
    if (query.trim()) void search(query, selected, v);
  };
  const actions = (
    <>
      <M.Act icon={PlusIcon} onClick={() => openDialog("col")}>
        New collection
      </M.Act>
      <M.Act look="main" disabled={!cols.length} onClick={() => openDialog("item")}>
        Write note
      </M.Act>
    </>
  );

  return (
    <M.Screen
      kind="explore"
      title="Knowledge"
      actions={actions}
      sentence="Search campaign findings, notes, and shared knowledge collections."
    >
      {view.loading && <M.Loading what="Loading collections" />}
      {view.error && <M.Failure said={view.error} again={() => void view.reload()} />}
      {!view.loading && !view.error && (
        <>
          <M.Section title="Collections" count={cols.length}>
            {!cols.length ? (
              <M.Nothing>No collections yet. Create one to store findings and notes.</M.Nothing>
            ) : (
              <div className="flex flex-wrap gap-2">
                {[{ collectionId: "", name: "All collections", kind: "" }, ...cols].map((c) => {
                  const tone =
                    selected === c.collectionId
                      ? "border-brand-accent bg-brand-accent-tint text-brand-accent"
                      : "border-edge bg-background text-foreground hover:bg-chosen";
                  return (
                    <button
                      key={c.collectionId || "__all"}
                      type="button"
                      onClick={() => setSelected(c.collectionId)}
                      className={`${CHIP_BASE} ${tone}`}
                    >
                      <span className="truncate">{c.name}</span>
                      {c.kind && <P.Badge variant="secondary">{c.kind}</P.Badge>}
                    </button>
                  );
                })}
              </div>
            )}
          </M.Section>
          <M.Section title="Search">
            <form onSubmit={onSearch} className="flex flex-col gap-3">
              <div className="flex flex-wrap items-center gap-2">
                <M.TextInput
                  aria-label="Search knowledge"
                  placeholder="Search findings, notes, and sources..."
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  className="min-w-0 flex-1"
                />
                <M.Act
                  look="main"
                  type="submit"
                  icon={SearchIcon}
                  disabled={sSt.busy || !query.trim()}
                >
                  {sSt.busy ? "Searching..." : "Search"}
                </M.Act>
              </div>
              <div className="flex items-center gap-2 text-sm text-soft">
                <P.Switch id="kb-tx" checked={transcripts} onCheckedChange={onToggleTx} />
                <label htmlFor="kb-tx" className="cursor-pointer select-none">
                  Include transcripts
                </label>
              </div>
            </form>
            {sSt.err && <M.Wrong said={sSt.err} />}
            {hits === null ? (
              <M.Nothing>Enter a query to search ranked knowledge items.</M.Nothing>
            ) : !hits.length ? (
              <M.Empty>
                No matches for "{query}".
                {!transcripts ? " Transcripts are excluded by default." : ""}
              </M.Empty>
            ) : (
              <Rows>
                {hits.map((h) => (
                  <Row
                    key={`${h.collectionId}-${h.itemId}`}
                    title={h.title}
                    tag={h.kind}
                    badges={
                      <span className="text-xs text-quiet">
                        {colNames.get(h.collectionId) ?? h.collectionId}
                      </span>
                    }
                    actions={
                      <span className="font-mono text-xs text-quiet tabular-nums">
                        {h.score.toFixed(3)}
                      </span>
                    }
                    extra={<p className="text-sm text-soft">{h.snippet}</p>}
                  />
                ))}
              </Rows>
            )}
          </M.Section>
        </>
      )}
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
    </M.Screen>
  );
}
