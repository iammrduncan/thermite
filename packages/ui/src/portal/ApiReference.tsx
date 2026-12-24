import { CopyId, copyText, Empty, TextInput } from "@iammrduncan/magnesium/parts";
import {
  Button,
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
} from "@iammrduncan/magnesium/primitives";
import {
  CheckIcon,
  ChevronRightIcon,
  CopyIcon,
  ExternalLinkIcon,
  PlayIcon,
  SearchIcon,
} from "lucide-react";
import { useMemo, useState } from "react";
import { TryItPanel } from "./TryItPanel.tsx";
import {
  type AuthMode,
  apiUrl,
  type CatalogGroupEntry,
  COVERAGE_KEYS,
  COVERAGE_SHORT_LABELS,
  type InternalRoleKey,
  isCoverageKey,
  type JsonSchema,
  mcpTraitsLabel,
  methodToneClass,
  type PortalItem,
  resolvePortalGroupMeta,
  type TryResponse,
} from "./types.ts";

export interface ApiReferenceProps {
  readonly items: readonly PortalItem[];
  readonly groups?: readonly CatalogGroupEntry[];
  readonly selectedItem: PortalItem | null;
  readonly authMode: AuthMode;
  readonly activeToken: string;
  readonly internalRole: "" | InternalRoleKey;
  readonly paramVals: Record<string, string>;
  readonly queryVals: Record<string, string>;
  readonly bodyText: string;
  readonly sending: boolean;
  readonly response: TryResponse | null;
  readonly drawerOpen: boolean;
  readonly onDrawerOpenChange: (open: boolean) => void;
  readonly onSelectItem: (key: string) => void;
  readonly onOpenInMcp: (toolName: string) => void;
  readonly onChangeParam: (key: string, value: string) => void;
  readonly onChangeQuery: (key: string, value: string) => void;
  readonly onChangeBody: (value: string) => void;
  readonly onResetInputs: () => void;
  readonly onChangeInternalRole: (role: "" | InternalRoleKey) => void;
  readonly onSend: () => void;
}

function CopyPathButton({ path }: { readonly path: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      title="Copy endpoint path"
      aria-label={`Copy path ${path}`}
      className="text-quiet hover:text-foreground"
      onClick={() => {
        void copyText(path).then((ok) => {
          if (!ok) return;
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1800);
        });
      }}
    >
      {copied ? (
        <CheckIcon className="size-3.5 text-good" aria-hidden="true" />
      ) : (
        <CopyIcon className="size-3.5" aria-hidden="true" />
      )}
    </Button>
  );
}

function renderPathSegments(path: string) {
  const parts = path.split(/(:[A-Za-z_][A-Za-z0-9_]*)/g);
  let offset = 0;
  return parts.map((segment) => {
    const start = offset;
    offset += segment.length;
    const key = `${path}:${start}:${segment}`;
    return segment.startsWith(":") ? (
      <span key={key} className="font-semibold text-brand-accent">
        {segment}
      </span>
    ) : (
      <span key={key}>{segment}</span>
    );
  });
}

function SchemaSection({
  title,
  schema,
  pathParams = [],
  method = "POST",
  showLocation = true,
}: {
  readonly title: string;
  readonly schema: JsonSchema;
  readonly pathParams?: readonly string[];
  readonly method?: string;
  readonly showLocation?: boolean;
}) {
  const [showRawSchema, setShowRawSchema] = useState(false);
  const properties = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
  const entries = Object.entries(properties);
  const requiredSet = new Set(Array.isArray(schema.required) ? schema.required.map(String) : []);
  const pathSet = new Set(pathParams);
  const isQuery = method === "GET" || method === "DELETE";

  return (
    <section className="flex flex-col gap-3 border-t border-border pt-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-foreground">{title}</h2>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-expanded={showRawSchema}
          onClick={() => setShowRawSchema((open) => !open)}
          className="text-quiet hover:text-foreground"
        >
          <ChevronRightIcon
            className={`size-3.5 transition-transform ${showRawSchema ? "rotate-90" : ""}`}
            aria-hidden="true"
          />
          <span>Raw JSON Schema</span>
        </Button>
      </div>

      {entries.length === 0 ? (
        <p className="text-xs text-quiet">No fields defined for this payload.</p>
      ) : (
        <div className="relative overflow-x-auto rounded-md border border-border">
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-border bg-surface-header text-quiet">
                <th className="px-2.5 py-2 font-semibold sm:px-3">Field</th>
                {showLocation && (
                  <th className="hidden px-3 py-2 font-semibold sm:table-cell">In</th>
                )}
                <th className="px-2.5 py-2 font-semibold sm:px-3">Type</th>
                <th className="hidden px-3 py-2 font-semibold sm:table-cell">Required</th>
                <th className="px-2.5 py-2 font-semibold sm:px-3">Constraints</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {entries.map(([key, prop]) => {
                const location = pathSet.has(key) ? "path" : isQuery ? "query" : "body";
                const isReq = requiredSet.has(key);
                const itemsObj =
                  prop.items && typeof prop.items === "object"
                    ? (prop.items as Record<string, unknown>)
                    : null;
                let typeLabel =
                  typeof prop.type === "string"
                    ? prop.type
                    : prop.const !== undefined
                      ? JSON.stringify(prop.const)
                      : "any";
                if (typeLabel === "array" && typeof itemsObj?.type === "string") {
                  typeLabel = `${itemsObj.type}[]`;
                }

                const notes: string[] = [];
                if (Array.isArray(prop.enum)) {
                  notes.push(`enum: ${prop.enum.map(String).join(", ")}`);
                }
                if (prop.default !== undefined) {
                  notes.push(`default: ${JSON.stringify(prop.default)}`);
                }
                if (prop.minimum !== undefined || prop.maximum !== undefined) {
                  notes.push(`range: ${String(prop.minimum ?? "")}..${String(prop.maximum ?? "")}`);
                }
                if (prop.minLength !== undefined) {
                  notes.push(`minLength: ${String(prop.minLength)}`);
                }
                if (typeof prop.description === "string" && prop.description) {
                  notes.push(prop.description);
                }

                return (
                  <tr key={key} className="align-top">
                    <td className="px-2.5 py-2 font-mono font-medium whitespace-nowrap text-foreground sm:px-3">
                      <span>{key}</span>
                      {isReq && (
                        <span className="ml-1 font-sans text-[11px] font-semibold text-needs sm:hidden">
                          req
                        </span>
                      )}
                    </td>
                    {showLocation && (
                      <td className="hidden px-3 py-2 font-mono text-quiet sm:table-cell">
                        {location}
                      </td>
                    )}
                    <td className="px-2.5 py-2 font-mono text-soft sm:px-3">
                      <span>{typeLabel}</span>
                      {showLocation && (
                        <span className="block text-[11px] text-quiet sm:hidden">{location}</span>
                      )}
                    </td>
                    <td className="hidden px-3 py-2 sm:table-cell">
                      {isReq ? (
                        <span className="font-semibold text-needs">required</span>
                      ) : (
                        <span className="text-quiet">optional</span>
                      )}
                    </td>
                    <td className="px-2.5 py-2 break-words text-soft sm:px-3">
                      {notes.join(" · ") || "—"}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {showRawSchema && (
        <pre className="max-h-72 overflow-auto rounded-md border border-border bg-sidebar p-3 font-mono text-xs leading-relaxed text-foreground">
          {JSON.stringify(schema, null, 2)}
        </pre>
      )}
    </section>
  );
}

function SidebarList({
  items,
  groups,
  selectedKey,
  authMode,
  query,
  onQueryChange,
  onSelect,
}: {
  readonly items: readonly PortalItem[];
  readonly groups?: readonly CatalogGroupEntry[];
  readonly selectedKey: string | null;
  readonly authMode: AuthMode;
  readonly query: string;
  readonly onQueryChange: (val: string) => void;
  readonly onSelect: (key: string) => void;
}) {
  const sections = useMemo(() => {
    const q = query.trim().toLowerCase();
    const matched = q
      ? items.filter((item) =>
          `${item.label} ${item.path} ${item.summary} ${item.mcpTool ?? ""} ${item.capability}`
            .toLowerCase()
            .includes(q),
        )
      : items;

    const specialItems = matched.filter((item) => item.kind === "special");
    const actionGroups = [
      ...new Set(matched.filter((item) => item.kind === "action").map((item) => item.group)),
    ];
    const resolvedGroups = resolvePortalGroupMeta(groups, actionGroups);

    return [
      ...(specialItems.length > 0
        ? [{ id: "auth_system", label: "Auth & Special Routes", items: specialItems }]
        : []),
      ...resolvedGroups.map((gm) => ({
        id: gm.core ? gm.id : `plugin-${gm.id}`,
        label: gm.displayLabel,
        items: matched.filter((item) => item.kind === "action" && item.group === gm.id),
      })),
    ].filter((s) => s.items.length > 0);
  }, [items, groups, query]);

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
            placeholder="Filter endpoints..."
            aria-label="Filter endpoints"
            className="h-8 max-w-none pl-8 text-xs"
          />
        </div>
      </div>

      <nav aria-label="Endpoint directory" className="min-h-0 flex-1 overflow-y-auto px-2 py-3">
        {sections.length === 0 ? (
          <div className="flex flex-col items-start gap-2 px-2 py-4">
            <p className="text-xs text-quiet">No endpoints match "{query}".</p>
            <Button type="button" variant="outline" size="sm" onClick={() => onQueryChange("")}>
              Clear filter
            </Button>
          </div>
        ) : (
          <div className="flex flex-col gap-4">
            {sections.map((section) => (
              <div key={section.id} className="flex flex-col gap-0.5">
                <div className="flex items-center justify-between px-2 pb-1 text-[11px] font-semibold text-quiet">
                  <span>{section.label}</span>
                  <span className="font-mono tabular-nums">{section.items.length}</span>
                </div>
                {section.items.map((item) => {
                  const active = item.key === selectedKey;
                  const denied =
                    item.kind === "action" &&
                    isCoverageKey(authMode) &&
                    !item.data.policyCoverage[authMode];
                  const shortMethod = item.method.includes("/") ? "GIT" : item.method;
                  return (
                    <button
                      key={item.key}
                      type="button"
                      title={denied ? `${item.summary} (denied for ${authMode})` : item.summary}
                      aria-current={active ? "page" : undefined}
                      onClick={() => onSelect(item.key)}
                      className={
                        active
                          ? "flex w-full items-center gap-2 rounded-md bg-brand-accent-tint px-2 py-1.5 text-left text-xs font-semibold text-brand-accent outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          : `flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-soft transition-colors outline-none hover:bg-chosen hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring ${denied ? "opacity-50" : ""}`
                      }
                    >
                      <span
                        className={`w-10 shrink-0 font-mono text-[10px] font-semibold ${methodToneClass(item.method)}`}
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
            ))}
          </div>
        )}
      </nav>
    </div>
  );
}

export function ApiReference({
  items,
  groups,
  selectedItem,
  authMode,
  activeToken,
  internalRole,
  paramVals,
  queryVals,
  bodyText,
  sending,
  response,
  drawerOpen,
  onDrawerOpenChange,
  onSelectItem,
  onOpenInMcp,
  onChangeParam,
  onChangeQuery,
  onChangeBody,
  onResetInputs,
  onChangeInternalRole,
  onSend,
}: ApiReferenceProps) {
  const [sidebarQuery, setSidebarQuery] = useState("");

  const handleSelect = (key: string) => {
    onSelectItem(key);
    onDrawerOpenChange(false);
  };

  function scrollToTryIt() {
    document.getElementById("portal-try-it")?.scrollIntoView({ behavior: "smooth" });
  }

  return (
    <div className="mx-auto grid w-full max-w-[1600px] min-w-0 grid-cols-1 lg:grid-cols-[232px_minmax(0,1fr)] xl:grid-cols-[232px_minmax(0,1fr)_384px] min-[1400px]:grid-cols-[252px_minmax(0,1fr)_424px]">
      {/* Desktop sidebar */}
      <aside className="portal-sticky-lg hidden border-r border-border bg-sidebar lg:flex lg:flex-col">
        <SidebarList
          items={items}
          groups={groups}
          selectedKey={selectedItem?.key ?? null}
          authMode={authMode}
          query={sidebarQuery}
          onQueryChange={setSidebarQuery}
          onSelect={handleSelect}
        />
      </aside>

      {/* Mobile drawer */}
      <Sheet open={drawerOpen} onOpenChange={onDrawerOpenChange}>
        <SheetContent
          side="left"
          onOpenAutoFocus={(e) => e.preventDefault()}
          className="w-[300px] max-w-[85vw] gap-0 bg-sidebar p-0"
        >
          <SheetHeader className="border-b border-border px-4 py-3">
            <SheetTitle className="text-sm">Endpoints</SheetTitle>
          </SheetHeader>
          <div className="min-h-0 flex-1">
            <SidebarList
              items={items}
              groups={groups}
              selectedKey={selectedItem?.key ?? null}
              authMode={authMode}
              query={sidebarQuery}
              onQueryChange={setSidebarQuery}
              onSelect={handleSelect}
            />
          </div>
          <div className="flex items-center justify-between border-t border-border px-3 py-2.5 text-xs">
            <a
              href={apiUrl("/v1/openapi.json")}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 font-medium text-soft hover:text-foreground"
            >
              OpenAPI 3.1
              <ExternalLinkIcon className="size-3 text-quiet" aria-hidden="true" />
            </a>
            <a
              href={apiUrl("/v1/catalog.json")}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 font-medium text-soft hover:text-foreground"
            >
              Catalog JSON
              <ExternalLinkIcon className="size-3 text-quiet" aria-hidden="true" />
            </a>
          </div>
        </SheetContent>
      </Sheet>

      {/* Center documentation spec */}
      <article className="min-w-0 px-4 py-5 sm:px-6 sm:py-6 min-[1400px]:px-8">
        {!selectedItem ? (
          <Empty>No endpoints available in the Control catalog.</Empty>
        ) : selectedItem.kind === "special" ? (
          <div className="flex flex-col gap-6">
            <header className="flex flex-col gap-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 flex-wrap items-center gap-2 font-mono text-xs">
                  <span className={`font-semibold ${methodToneClass(selectedItem.data.method)}`}>
                    {selectedItem.data.method}
                  </span>
                  <span className="break-all text-foreground">
                    {renderPathSegments(selectedItem.data.path)}
                  </span>
                  <CopyPathButton path={selectedItem.data.path} />
                </div>

                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="shrink-0 xl:hidden"
                  onClick={scrollToTryIt}
                >
                  <PlayIcon className="size-3.5" aria-hidden="true" />
                  <span>{selectedItem.data.tryable ? "Try It" : "Code examples"}</span>
                </Button>
              </div>

              <h1 className="text-xl font-semibold tracking-tight text-foreground">
                {selectedItem.data.id}
              </h1>
              <p className="text-sm leading-relaxed text-soft">{selectedItem.data.summary}</p>

              <dl className="flex flex-wrap gap-x-5 gap-y-1.5 text-xs text-quiet">
                <div className="flex items-center gap-1.5">
                  <dt>Auth:</dt>
                  <dd className="font-mono text-foreground">{selectedItem.data.auth}</dd>
                </div>
                <div className="flex items-center gap-1.5">
                  <dt>Group:</dt>
                  <dd className="text-soft">{selectedItem.data.group}</dd>
                </div>
                <div className="flex items-center gap-1.5">
                  <dt>MCP:</dt>
                  <dd className="text-needs">Not exposed (transport / auth route)</dd>
                </div>
              </dl>
            </header>

            <section className="flex flex-col gap-2 border-t border-border pt-6">
              <h2 className="text-sm font-semibold text-foreground">Why this stays outside MCP</h2>
              <p className="text-sm leading-relaxed text-soft">{selectedItem.data.reason}</p>
            </section>

            {selectedItem.data.inputSchema && (
              <SchemaSection
                title="Request schema"
                schema={selectedItem.data.inputSchema}
                method={selectedItem.data.method}
              />
            )}
            {selectedItem.data.outputSchema && (
              <SchemaSection
                title="Response schema (200 OK)"
                schema={selectedItem.data.outputSchema}
                showLocation={false}
              />
            )}
          </div>
        ) : (
          <div className="flex flex-col gap-6">
            <header className="flex flex-col gap-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 flex-wrap items-center gap-2 font-mono text-xs">
                  <span
                    className={`font-semibold ${methodToneClass(selectedItem.data.http.method)}`}
                  >
                    {selectedItem.data.http.method}
                  </span>
                  <span className="break-all text-foreground">
                    {renderPathSegments(selectedItem.data.http.path)}
                  </span>
                  <CopyPathButton path={selectedItem.data.http.path} />
                </div>

                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="shrink-0 xl:hidden"
                  onClick={scrollToTryIt}
                >
                  <PlayIcon className="size-3.5" aria-hidden="true" />
                  <span>Try It</span>
                </Button>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <h1 className="text-xl font-semibold tracking-tight text-foreground">
                  {selectedItem.data.name}
                </h1>
                <CopyId id={selectedItem.data.mcp.tool} label="MCP tool name" />
              </div>
              <p className="text-sm leading-relaxed text-soft">{selectedItem.data.summary}</p>

              <dl className="flex flex-wrap items-center gap-x-5 gap-y-1.5 text-xs text-quiet">
                <div className="flex items-center gap-1.5">
                  <dt>Capability:</dt>
                  <dd className="font-mono text-foreground">{selectedItem.data.capability}</dd>
                </div>
                <div className="flex items-center gap-1.5">
                  <dt>CLI:</dt>
                  <dd className="font-mono text-foreground">{selectedItem.data.cli.command}</dd>
                </div>
                <div className="flex items-center gap-1.5">
                  <dt>Traits:</dt>
                  <dd className="text-soft">
                    {mcpTraitsLabel(selectedItem.data.mcp, selectedItem.data.idempotent)}
                  </dd>
                </div>
              </dl>
            </header>

            {/* Flat hairline Policy access strip (no inner cards, no capsule soup) */}
            <section className="flex flex-col gap-2.5 border-t border-border pt-5">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <h2 className="text-sm font-semibold text-foreground">Policy access</h2>
                <span className="text-xs text-quiet">
                  Evaluated via <code className="font-mono">evaluatePolicy()</code>
                </span>
              </div>
              <div className="grid grid-cols-3 divide-x divide-y divide-border overflow-hidden rounded-md border border-border text-xs sm:grid-cols-6 sm:divide-y-0">
                {COVERAGE_KEYS.map((role) => {
                  const allowed = selectedItem.data.policyCoverage[role];
                  const isActiveCaller = authMode === role;
                  const isInternal = role === "run_worker" || role === "run_advisor";
                  return (
                    <div
                      key={role}
                      className={
                        isActiveCaller
                          ? "flex flex-col gap-0.5 bg-chosen px-2.5 py-2"
                          : "flex flex-col gap-0.5 bg-background px-2.5 py-2"
                      }
                    >
                      <span
                        className={
                          isActiveCaller
                            ? "truncate font-semibold text-foreground"
                            : "truncate text-quiet"
                        }
                        title={role}
                      >
                        {COVERAGE_SHORT_LABELS[role]}
                      </span>
                      {allowed ? (
                        <span className="inline-flex items-center gap-1 font-mono text-[11px] font-semibold text-good">
                          <span aria-hidden="true">✓</span>
                          <span>Allowed</span>
                        </span>
                      ) : isInternal ? (
                        <span className="font-mono text-[11px] font-medium text-wrong">
                          Blocked
                        </span>
                      ) : (
                        <span className="font-mono text-[11px] text-quiet">— Denied</span>
                      )}
                    </div>
                  );
                })}
              </div>
            </section>

            {/* Related MCP tool — kept single-row on desktop with clean human traits */}
            <section className="flex items-center justify-between gap-4 border-t border-border pt-5">
              <div className="flex min-w-0 flex-col gap-0.5">
                <span className="text-xs font-semibold text-quiet">Related MCP tool</span>
                <span className="truncate font-mono text-sm font-semibold text-foreground">
                  {selectedItem.data.mcp.tool}
                </span>
                <span className="truncate text-xs text-quiet">
                  POST /mcp · {mcpTraitsLabel(selectedItem.data.mcp, selectedItem.data.idempotent)}
                </span>
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="shrink-0"
                onClick={() => onOpenInMcp(selectedItem.data.mcp.tool)}
              >
                Open in MCP
              </Button>
            </section>

            <SchemaSection
              title="Input schema"
              schema={selectedItem.data.inputSchema}
              pathParams={selectedItem.data.http.pathParams}
              method={selectedItem.data.http.method}
            />

            <SchemaSection
              title="Output schema (200 OK)"
              schema={selectedItem.data.outputSchema}
              showLocation={false}
            />
          </div>
        )}
      </article>

      {/* Right Try-It & code examples column */}
      <TryItPanel
        item={selectedItem}
        authMode={authMode}
        activeToken={activeToken}
        internalRole={internalRole}
        paramVals={paramVals}
        queryVals={queryVals}
        bodyText={bodyText}
        sending={sending}
        response={response}
        onChangeParam={onChangeParam}
        onChangeQuery={onChangeQuery}
        onChangeBody={onChangeBody}
        onResetInputs={onResetInputs}
        onChangeInternalRole={onChangeInternalRole}
        onSend={onSend}
      />
    </div>
  );
}
