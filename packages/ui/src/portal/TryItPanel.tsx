import { formatModShortcut } from "@iammrduncan/magnesium";
import {
  Act,
  copyText,
  Select,
  type Tab,
  Tabs,
  TextArea,
  TextInput,
} from "@iammrduncan/magnesium/parts";
import { Button } from "@iammrduncan/magnesium/primitives";
import { CheckIcon, ChevronRightIcon, CopyIcon, PlayIcon, RotateCcwIcon } from "lucide-react";
import { useMemo, useState } from "react";
import { buildCodeSnippet } from "./snippets.ts";
import {
  type AuthMode,
  authCallerLabel,
  buildRequestSpec,
  type CodeTab,
  type InternalRoleKey,
  methodToneClass,
  type PortalItem,
  type TryResponse,
} from "./types.ts";

export interface TryItPanelProps {
  readonly item: PortalItem | null;
  readonly authMode: AuthMode;
  readonly activeToken: string;
  readonly internalRole: "" | InternalRoleKey;
  readonly paramVals: Record<string, string>;
  readonly queryVals: Record<string, string>;
  readonly bodyText: string;
  readonly sending: boolean;
  readonly response: TryResponse | null;
  readonly onChangeParam: (key: string, value: string) => void;
  readonly onChangeQuery: (key: string, value: string) => void;
  readonly onChangeBody: (value: string) => void;
  readonly onResetInputs: () => void;
  readonly onChangeInternalRole: (role: "" | InternalRoleKey) => void;
  readonly onSend: () => void;
}

type PanelMode = "try" | "code";

const PANEL_TABS: readonly Tab[] = [
  { id: "try", label: "Try It" },
  { id: "code", label: "Code examples" },
];

const CODE_TABS: readonly Tab[] = [
  { id: "curl", label: "curl" },
  { id: "sdk", label: "ThermiteClient" },
  { id: "fetch", label: "fetch" },
  { id: "mcp", label: "MCP JSON-RPC" },
];

export function TryItPanel({
  item,
  authMode,
  activeToken,
  internalRole,
  paramVals,
  queryVals,
  bodyText,
  sending,
  response,
  onChangeParam,
  onChangeQuery,
  onChangeBody,
  onResetInputs,
  onChangeInternalRole,
  onSend,
}: TryItPanelProps) {
  const [panelMode, setPanelMode] = useState<PanelMode>("try");
  const [codeTab, setCodeTab] = useState<CodeTab>("curl");
  const [copiedKey, setCopiedKey] = useState<"" | "clean" | "raw" | "resp">("");
  const [showHeaders, setShowHeaders] = useState(false);

  const spec = useMemo(
    () => (item ? buildRequestSpec(item, paramVals, queryVals, bodyText) : null),
    [item, paramVals, queryVals, bodyText],
  );

  // STRICT SECRET MASKING: visible code snippets NEVER include raw tokens!
  const visibleSnippet = useMemo(() => {
    if (!item || !spec) return "";
    return buildCodeSnippet({
      item,
      tab: codeTab,
      spec,
      paramVals,
      queryVals,
      authMode,
      activeToken,
      internalRole,
      includeRawToken: false,
    });
  }, [item, codeTab, spec, paramVals, queryVals, authMode, activeToken, internalRole]);

  if (!item || !spec) return null;

  const tryable = item.kind === "action" || item.data.tryable;
  const activePanel: PanelMode = tryable ? panelMode : "code";
  const usesBearer = Boolean(activeToken) && authMode !== "cookie" && authMode !== "unauth";

  const flashCopied = (key: "clean" | "raw" | "resp") => {
    setCopiedKey(key);
    window.setTimeout(() => {
      setCopiedKey((prev) => (prev === key ? "" : prev));
    }, 1800);
  };

  async function handleCopyClean() {
    if (await copyText(visibleSnippet)) flashCopied("clean");
  }

  async function handleCopyWithToken() {
    if (!item || !spec || !usesBearer) return;
    const runnable = buildCodeSnippet({
      item,
      tab: codeTab,
      spec,
      paramVals,
      queryVals,
      authMode,
      activeToken,
      internalRole,
      includeRawToken: true,
    });
    if (await copyText(runnable)) flashCopied("raw");
  }

  function handleFormatBody() {
    try {
      const formatted = JSON.stringify(JSON.parse(bodyText || "{}"), null, 2);
      onChangeBody(formatted);
    } catch {
      // Invalid JSON already surfaced below the editor.
    }
  }

  const inputProps =
    item.kind === "action"
      ? ((item.data.inputSchema.properties ?? {}) as Record<string, Record<string, unknown>>)
      : {};
  const requiredSet = new Set(
    item.kind === "action" && Array.isArray(item.data.inputSchema.required)
      ? item.data.inputSchema.required.map(String)
      : [],
  );
  const pathParams = item.kind === "action" ? item.data.http.pathParams : [];
  const pathSet = new Set(pathParams);
  const queryFields =
    item.kind === "action" && spec.isQuery
      ? Object.keys(inputProps).filter((k) => !pathSet.has(k))
      : [];

  const statusTone =
    response && response.status >= 200 && response.status < 300
      ? { dot: "bg-good", text: "text-good" }
      : response && response.status >= 400
        ? { dot: "bg-wrong", text: "text-wrong" }
        : response
          ? { dot: "bg-needs", text: "text-needs" }
          : { dot: "bg-idle-dot", text: "text-quiet" };

  return (
    <aside
      id="portal-try-it"
      aria-label="Live request console and code examples"
      className="portal-sticky-xl scroll-mt-24 flex min-w-0 flex-col border-t border-border bg-sidebar/50 xl:overflow-y-auto xl:border-t-0 xl:border-l"
    >
      {/* Pane header: clean /v1/... URL + Magnesium mode Tabs */}
      <div className="flex flex-col gap-3 border-b border-border bg-surface-header px-4 pt-3.5 pb-0 sm:px-5">
        <div className="flex items-center justify-between gap-2 text-xs">
          <span className="font-semibold text-foreground">Live Console</span>
          <span className="truncate text-quiet">{authCallerLabel(authMode, activeToken)}</span>
        </div>

        <div className="rounded-md border border-border bg-background px-3 py-2 font-mono text-xs break-all">
          <span className={`mr-2 font-semibold ${methodToneClass(spec.method)}`}>
            {spec.method}
          </span>
          <span className="text-foreground">{spec.fullRelPath}</span>
        </div>

        {tryable ? (
          <div className="portal-sub-tabs [&_div[role=tablist]]:border-b-0">
            <Tabs
              label="Console mode"
              tabs={PANEL_TABS}
              chosen={activePanel}
              onChoose={(id) => setPanelMode(id as PanelMode)}
            />
          </div>
        ) : (
          <p className="pb-3 text-xs leading-relaxed text-quiet">
            Wire-level Git Smart HTTP or WebSocket route — inspect invocation snippets below.
          </p>
        )}
      </div>

      {activePanel === "try" ? (
        <div className="flex flex-col gap-4 p-4 sm:p-5">
          {(pathParams.length > 0 || queryFields.length > 0) && (
            <div className="flex flex-col gap-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-quiet">
                  {pathParams.length > 0 && queryFields.length > 0
                    ? "Path & query parameters"
                    : pathParams.length > 0
                      ? "Path parameters"
                      : "Query parameters"}
                </span>
                <Button type="button" variant="ghost" size="sm" onClick={onResetInputs}>
                  <RotateCcwIcon className="size-3.5" aria-hidden="true" />
                  <span>Reset</span>
                </Button>
              </div>

              {pathParams.map((param) => (
                <div
                  key={param}
                  className="grid grid-cols-1 gap-1 sm:grid-cols-[104px_minmax(0,1fr)] sm:items-center"
                >
                  <label htmlFor={`pp-${param}`} className="truncate font-mono text-xs text-soft">
                    :{param}
                    <span className="ml-0.5 text-wrong">*</span>
                  </label>
                  <TextInput
                    id={`pp-${param}`}
                    value={paramVals[param] ?? ""}
                    onChange={(e) => onChangeParam(param, e.target.value)}
                    onKeyDown={(e) => {
                      if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                        e.preventDefault();
                        onSend();
                      }
                    }}
                    className="h-8 max-w-none font-mono text-xs"
                  />
                </div>
              ))}

              {queryFields.map((field) => {
                const schema = inputProps[field] ?? {};
                const val = queryVals[field] ?? "";
                const req = requiredSet.has(field);
                return (
                  <div
                    key={field}
                    className="grid grid-cols-1 gap-1 sm:grid-cols-[104px_minmax(0,1fr)] sm:items-center"
                  >
                    <label htmlFor={`qp-${field}`} className="truncate font-mono text-xs text-soft">
                      {field}
                      {req && <span className="ml-0.5 text-wrong">*</span>}
                    </label>
                    {Array.isArray(schema.enum) ? (
                      <Select
                        id={`qp-${field}`}
                        value={val}
                        onChange={(e) => onChangeQuery(field, e.target.value)}
                        className="max-w-none [&_select]:h-8 [&_select]:text-xs"
                      >
                        <option value="">(any)</option>
                        {schema.enum.map((opt) => (
                          <option key={String(opt)} value={String(opt)}>
                            {String(opt)}
                          </option>
                        ))}
                      </Select>
                    ) : schema.type === "boolean" ? (
                      <Select
                        id={`qp-${field}`}
                        value={val}
                        onChange={(e) => onChangeQuery(field, e.target.value)}
                        className="max-w-none [&_select]:h-8 [&_select]:text-xs"
                      >
                        <option value="">(default)</option>
                        <option value="true">true</option>
                        <option value="false">false</option>
                      </Select>
                    ) : (
                      <TextInput
                        id={`qp-${field}`}
                        value={val}
                        placeholder={String(schema.type ?? "string")}
                        onChange={(e) => onChangeQuery(field, e.target.value)}
                        onKeyDown={(e) => {
                          if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                            e.preventDefault();
                            onSend();
                          }
                        }}
                        className="h-8 max-w-none font-mono text-xs"
                      />
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {!spec.isQuery && (
            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between gap-2">
                <label htmlFor="portal-try-body" className="text-xs font-semibold text-quiet">
                  Request body (JSON)
                </label>
                <div className="flex items-center gap-1">
                  <Button type="button" variant="ghost" size="sm" onClick={handleFormatBody}>
                    Format
                  </Button>
                  <Button type="button" variant="ghost" size="sm" onClick={onResetInputs}>
                    <RotateCcwIcon className="size-3.5" aria-hidden="true" />
                    <span>Reset</span>
                  </Button>
                </div>
              </div>
              <TextArea
                id="portal-try-body"
                value={bodyText}
                onChange={(e) => onChangeBody(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !spec.jsonError) {
                    e.preventDefault();
                    onSend();
                  }
                }}
                spellCheck={false}
                rows={5}
                className="min-h-24 max-w-none font-mono text-xs leading-relaxed"
              />
              {spec.jsonError ? (
                <p className="text-xs text-wrong">{spec.jsonError}</p>
              ) : (
                <p className="text-[11px] text-quiet">
                  {`Press ${formatModShortcut("Enter")} to send.`}
                </p>
              )}
            </div>
          )}

          <div className="grid grid-cols-1 gap-1 sm:grid-cols-[104px_minmax(0,1fr)] sm:items-center">
            <label htmlFor="portal-internal-role" className="text-xs text-quiet">
              Internal role
            </label>
            <Select
              id="portal-internal-role"
              value={internalRole}
              onChange={(e) => onChangeInternalRole(e.target.value as "" | InternalRoleKey)}
              className="max-w-none [&_select]:h-8 [&_select]:text-xs"
            >
              <option value="">None (normal caller)</option>
              <option value="run_worker">run_worker (prove 403 block)</option>
              <option value="run_advisor">run_advisor (prove 403 block)</option>
            </Select>
          </div>

          <Act
            look="main"
            icon={PlayIcon}
            disabled={sending || Boolean(spec.jsonError)}
            onClick={onSend}
            className="w-full"
          >
            {sending ? "Sending request..." : "Send request"}
          </Act>

          {/* Live response */}
          <div className="border-t border-border pt-4">
            {!response ? (
              <p className="text-xs text-quiet">
                Send a request to inspect the live response from Control.
              </p>
            ) : (
              <div className="flex flex-col gap-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2.5">
                    <span
                      className={`inline-flex items-center gap-1.5 rounded-sm font-mono text-xs font-semibold tabular-nums ${statusTone.text}`}
                    >
                      <span
                        className={`size-1.5 shrink-0 rounded-full ${statusTone.dot}`}
                        aria-hidden="true"
                      />
                      <span>
                        {response.status} {response.statusText}
                      </span>
                    </span>
                    <span className="font-mono text-xs text-quiet tabular-nums">
                      {response.ms} ms
                    </span>
                  </div>
                  <div className="flex items-center gap-1">
                    {response.headersText && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        aria-expanded={showHeaders}
                        onClick={() => setShowHeaders((open) => !open)}
                      >
                        <ChevronRightIcon
                          className={`size-3.5 transition-transform ${showHeaders ? "rotate-90" : ""}`}
                          aria-hidden="true"
                        />
                        <span>Headers</span>
                      </Button>
                    )}
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={async () => {
                        if (await copyText(response.bodyText)) flashCopied("resp");
                      }}
                    >
                      {copiedKey === "resp" ? (
                        <>
                          <CheckIcon className="size-3.5 text-good" aria-hidden="true" />
                          <span>Copied</span>
                        </>
                      ) : (
                        <>
                          <CopyIcon className="size-3.5" aria-hidden="true" />
                          <span>Copy</span>
                        </>
                      )}
                    </Button>
                  </div>
                </div>

                {showHeaders && response.headersText && (
                  <pre className="max-h-32 overflow-auto rounded-md border border-border bg-background p-2.5 font-mono text-[11px] leading-relaxed text-soft">
                    {response.headersText}
                  </pre>
                )}

                <pre className="max-h-64 overflow-auto rounded-md border border-border bg-background p-3 font-mono text-xs leading-relaxed text-foreground">
                  {response.bodyText}
                </pre>
              </div>
            )}
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-3 p-4 sm:p-5">
          <div className="portal-sub-tabs">
            <Tabs
              label="Code language"
              tabs={CODE_TABS}
              chosen={codeTab}
              onChoose={(id) => setCodeTab(id as CodeTab)}
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs text-quiet">
              {authMode === "unauth"
                ? "Unauthenticated snippet"
                : authMode === "cookie"
                  ? "Session cookie snippet"
                  : "Masked token snippet"}
            </span>
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void handleCopyClean()}
              >
                {copiedKey === "clean" ? (
                  <>
                    <CheckIcon className="size-3.5 text-good" aria-hidden="true" />
                    <span>Copied</span>
                  </>
                ) : (
                  <>
                    <CopyIcon className="size-3.5" aria-hidden="true" />
                    <span>Copy</span>
                  </>
                )}
              </Button>
              {usesBearer && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void handleCopyWithToken()}
                >
                  {copiedKey === "raw" ? (
                    <>
                      <CheckIcon className="size-3.5 text-good" aria-hidden="true" />
                      <span>Copied with token</span>
                    </>
                  ) : (
                    <span>Copy with active token</span>
                  )}
                </Button>
              )}
            </div>
          </div>

          <pre className="max-h-[calc(100dvh-20rem)] min-h-40 overflow-auto rounded-md border border-border bg-background p-3 font-mono text-xs leading-relaxed text-foreground">
            {visibleSnippet}
          </pre>

          {usesBearer && (
            <p className="text-[11px] leading-relaxed text-quiet">
              Displayed examples keep <code className="font-mono">$THERMITE_TOKEN</code> masked. Use{" "}
              <strong className="font-semibold text-soft">Copy with active token</strong> to copy a
              runnable command directly to your clipboard.
            </p>
          )}
        </div>
      )}
    </aside>
  );
}
