import { Chip, copyText, Select } from "@iammrduncan/magnesium/parts";
import { Button, Input, Textarea } from "@iammrduncan/magnesium/primitives";
import { CheckIcon, ChevronRightIcon, CopyIcon, PlayIcon, RotateCcwIcon } from "lucide-react";
import { useMemo, useState } from "react";
import { buildCodeSnippet } from "./snippets.ts";
import {
  type AuthMode,
  apiUrl,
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

const CODE_TABS: readonly { readonly id: CodeTab; readonly label: string }[] = [
  { id: "curl", label: "curl" },
  { id: "sdk", label: "ThermiteClient (TS)" },
  { id: "fetch", label: "fetch (JS)" },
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
      ? "good"
      : response && response.status >= 400
        ? "wrong"
        : response
          ? "needs"
          : "none";

  return (
    <aside
      aria-label="Live request console and code examples"
      className="flex min-w-0 flex-col divide-y divide-border border-t border-border bg-sidebar/50 xl:sticky xl:top-14 xl:max-h-[calc(100dvh-3.5rem)] xl:overflow-y-auto xl:border-t-0 xl:border-l"
    >
      {/* Try It section */}
      <div className="flex flex-col gap-4 p-5">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-foreground">Try It</h2>
          <span className="text-xs text-quiet">{authCallerLabel(authMode, activeToken)}</span>
        </div>

        <div className="rounded-md border border-border bg-background px-3 py-2 font-mono text-xs break-all">
          <span className={`mr-2 font-semibold ${methodToneClass(spec.method)}`}>
            {spec.method}
          </span>
          <span className="text-soft">{apiUrl(spec.fullRelPath)}</span>
        </div>

        {!tryable ? (
          <p className="text-xs leading-relaxed text-soft">
            <code className="font-mono text-foreground">
              {item.method} {item.path}
            </code>{" "}
            uses wire-level Git Smart HTTP or WebSocket framing rather than JSON REST.
          </p>
        ) : (
          <>
            {pathParams.length > 0 && (
              <div className="flex flex-col gap-2">
                <span className="text-xs font-semibold text-quiet">Path parameters</span>
                <div className="flex flex-col gap-2">
                  {pathParams.map((param) => (
                    <div
                      key={param}
                      className="grid grid-cols-1 gap-1 sm:grid-cols-[112px_minmax(0,1fr)] sm:items-center"
                    >
                      <label
                        htmlFor={`pp-${param}`}
                        className="truncate font-mono text-xs text-soft"
                      >
                        :{param}
                        <span className="ml-0.5 text-wrong">*</span>
                      </label>
                      <Input
                        id={`pp-${param}`}
                        value={paramVals[param] ?? ""}
                        onChange={(e) => onChangeParam(param, e.target.value)}
                        className="h-8 bg-background font-mono text-xs"
                      />
                    </div>
                  ))}
                </div>
              </div>
            )}

            {queryFields.length > 0 && (
              <div className="flex flex-col gap-2">
                <span className="text-xs font-semibold text-quiet">Query parameters</span>
                <div className="flex flex-col gap-2">
                  {queryFields.map((field) => {
                    const schema = inputProps[field] ?? {};
                    const val = queryVals[field] ?? "";
                    const req = requiredSet.has(field);
                    return (
                      <div
                        key={field}
                        className="grid grid-cols-1 gap-1 sm:grid-cols-[112px_minmax(0,1fr)] sm:items-center"
                      >
                        <label
                          htmlFor={`qp-${field}`}
                          className="truncate font-mono text-xs text-soft"
                        >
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
                          <Input
                            id={`qp-${field}`}
                            value={val}
                            placeholder={String(schema.type ?? "string")}
                            onChange={(e) => onChangeQuery(field, e.target.value)}
                            className="h-8 bg-background font-mono text-xs"
                          />
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {!spec.isQuery && (
              <div className="flex flex-col gap-1.5">
                <div className="flex items-center justify-between gap-2">
                  <label htmlFor="portal-try-body" className="text-xs font-semibold text-quiet">
                    Request body (JSON)
                  </label>
                  <div className="flex items-center gap-1">
                    <Button type="button" variant="ghost" size="xs" onClick={handleFormatBody}>
                      Format
                    </Button>
                    <Button type="button" variant="ghost" size="xs" onClick={onResetInputs}>
                      <RotateCcwIcon className="size-3" aria-hidden="true" />
                      Reset
                    </Button>
                  </div>
                </div>
                <Textarea
                  id="portal-try-body"
                  value={bodyText}
                  onChange={(e) => onChangeBody(e.target.value)}
                  spellCheck={false}
                  rows={6}
                  className="min-h-28 bg-background font-mono text-xs leading-relaxed"
                />
                {spec.jsonError && <p className="text-xs text-wrong">{spec.jsonError}</p>}
              </div>
            )}

            <div className="grid grid-cols-1 gap-1 sm:grid-cols-[112px_minmax(0,1fr)] sm:items-center">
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

            <Button
              type="button"
              disabled={sending || Boolean(spec.jsonError)}
              onClick={onSend}
              className="w-full"
            >
              <PlayIcon className="size-3.5" aria-hidden="true" />
              {sending ? "Sending request..." : "Send request"}
            </Button>

            {/* Live response */}
            <div className="border-t border-border pt-4">
              {!response ? (
                <p className="text-xs text-quiet">
                  Send a request to inspect the live response from Control.
                </p>
              ) : (
                <div className="flex flex-col gap-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <Chip tone={statusTone}>
                        <span className="tabular-nums">
                          {response.status} {response.statusText}
                        </span>
                      </Chip>
                      <span className="font-mono text-xs text-quiet tabular-nums">
                        {response.ms} ms
                      </span>
                    </div>
                    <div className="flex items-center gap-1">
                      {response.headersText && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          aria-expanded={showHeaders}
                          onClick={() => setShowHeaders((open) => !open)}
                        >
                          <ChevronRightIcon
                            className={`size-3 transition-transform ${showHeaders ? "rotate-90" : ""}`}
                            aria-hidden="true"
                          />
                          Headers
                        </Button>
                      )}
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        onClick={async () => {
                          if (await copyText(response.bodyText)) flashCopied("resp");
                        }}
                      >
                        {copiedKey === "resp" ? (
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
                      </Button>
                    </div>
                  </div>

                  {showHeaders && response.headersText && (
                    <pre className="max-h-36 overflow-auto rounded-md border border-border bg-background p-2.5 font-mono text-[11px] leading-relaxed text-soft">
                      {response.headersText}
                    </pre>
                  )}

                  <pre className="max-h-80 overflow-auto rounded-md border border-border bg-background p-3 font-mono text-xs leading-relaxed text-foreground">
                    {response.bodyText}
                  </pre>
                </div>
              )}
            </div>
          </>
        )}
      </div>

      {/* Code Examples section */}
      <div className="flex flex-col gap-3 p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-foreground">Code examples</h2>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={() => void handleCopyClean()}
            >
              {copiedKey === "clean" ? (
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
            </Button>
            {usesBearer && (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => void handleCopyWithToken()}
              >
                {copiedKey === "raw" ? (
                  <>
                    <CheckIcon className="size-3 text-good" aria-hidden="true" />
                    Copied with token
                  </>
                ) : (
                  "Copy with active token"
                )}
              </Button>
            )}
          </div>
        </div>

        <div
          role="tablist"
          aria-label="Code language"
          className="flex items-center gap-3 overflow-x-auto border-b border-border"
        >
          {CODE_TABS.map((tab) => {
            const active = tab.id === codeTab;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setCodeTab(tab.id)}
                className={
                  active
                    ? "inline-flex h-8 shrink-0 items-center border-b-2 border-brand-accent text-xs font-semibold whitespace-nowrap text-foreground outline-none focus-visible:text-brand-accent"
                    : "inline-flex h-8 shrink-0 items-center border-b-2 border-transparent text-xs whitespace-nowrap text-quiet transition-colors outline-none hover:text-foreground focus-visible:text-brand-accent"
                }
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        <pre className="max-h-72 overflow-auto rounded-md border border-border bg-background p-3 font-mono text-xs leading-relaxed text-foreground">
          {visibleSnippet}
        </pre>

        {usesBearer && (
          <p className="text-[11px] text-quiet">
            Displayed examples keep <code className="font-mono">$THERMITE_TOKEN</code> masked. Use{" "}
            <strong className="font-semibold text-soft">Copy with active token</strong> to copy a
            runnable command directly to your clipboard.
          </p>
        )}
      </div>
    </aside>
  );
}
