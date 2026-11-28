import { Chip, Select } from "@iammrduncan/magnesium/parts";
import { Button, Input, Textarea } from "@iammrduncan/magnesium/primitives";
import { PlayIcon, RotateCcwIcon, SearchIcon } from "lucide-react";
import { useMemo, useState } from "react";
import {
  type ApiCatalog,
  type AuthMode,
  authCallerLabel,
  COVERAGE_KEYS,
  isCoverageKey,
  methodToneClass,
  type PolicyProfileKey,
} from "./types.ts";

export interface McpListResult {
  readonly status: number;
  readonly ms: number;
  readonly ok: boolean;
  readonly method: "tools/list" | "initialize";
  readonly toolNames: readonly string[];
  readonly errorCode?: number;
  readonly outputText: string;
}

export interface McpCallResult {
  readonly status: number;
  readonly ms: number;
  readonly ok: boolean;
  readonly toolName: string;
  readonly errorCode?: number;
  readonly outputText: string;
}

export interface McpMatrixProps {
  readonly catalog: ApiCatalog;
  readonly hasDevTokens: boolean;
  readonly authMode: AuthMode;
  readonly activeToken: string;
  readonly selectedTool: string;
  readonly callArgsText: string;
  readonly listBusy: boolean;
  readonly callBusy: boolean;
  readonly listResult: McpListResult | null;
  readonly callResult: McpCallResult | null;
  readonly onSelectTool: (toolName: string) => void;
  readonly onChangeCallArgs: (text: string) => void;
  readonly onResetCallArgs: () => void;
  readonly onRunList: (method: "tools/list" | "initialize") => void;
  readonly onRunCall: () => void;
  readonly onSwitchProfileAndList: (profile: PolicyProfileKey) => void;
  readonly onJumpToApiAction: (actionName: string) => void;
  readonly onJumpToSpecialRoute: (specialId: string) => void;
}

export function McpMatrix({
  catalog,
  hasDevTokens,
  authMode,
  activeToken,
  selectedTool,
  callArgsText,
  listBusy,
  callBusy,
  listResult,
  callResult,
  onSelectTool,
  onChangeCallArgs,
  onResetCallArgs,
  onRunList,
  onRunCall,
  onSwitchProfileAndList,
  onJumpToApiAction,
  onJumpToSpecialRoute,
}: McpMatrixProps) {
  const [search, setSearch] = useState("");
  const [groupFilter, setGroupFilter] = useState("all");
  const [modeFilter, setModeFilter] = useState("all");

  const { summary, actions, specialEndpoints } = catalog;
  const groups = useMemo(() => [...new Set(actions.map((a) => a.group))], [actions]);
  const liveToolSet = useMemo(
    () =>
      listResult?.method === "tools/list" && listResult.ok ? new Set(listResult.toolNames) : null,
    [listResult],
  );

  const filteredActions = useMemo(() => {
    const q = search.trim().toLowerCase();
    return actions.filter((action) => {
      if (groupFilter !== "all" && action.group !== groupFilter) return false;
      if (
        q &&
        !`${action.name} ${action.mcp.tool} ${action.capability} ${action.summary}`
          .toLowerCase()
          .includes(q)
      ) {
        return false;
      }
      if (modeFilter === "readonly" && !action.mcp.readOnly) return false;
      if (modeFilter === "destructive" && !action.mcp.destructive) return false;
      if (modeFilter === "allowed" && isCoverageKey(authMode) && !action.policyCoverage[authMode]) {
        return false;
      }
      if (modeFilter === "blocked" && isCoverageKey(authMode) && action.policyCoverage[authMode]) {
        return false;
      }
      return true;
    });
  }, [actions, search, groupFilter, modeFilter, authMode]);

  const profileCounts: readonly { readonly key: PolicyProfileKey; readonly label: string }[] = [
    { key: "owner", label: "Owner" },
    { key: "autonomous_delegate", label: "Autonomous Delegate" },
    { key: "operator", label: "Operator" },
    { key: "viewer", label: "Viewer" },
  ];

  function handleFormatArgs() {
    try {
      onChangeCallArgs(JSON.stringify(JSON.parse(callArgsText || "{}"), null, 2));
    } catch {
      // Leave user input intact when JSON is incomplete.
    }
  }

  return (
    <div className="mx-auto flex w-full max-w-[1440px] flex-col gap-8 px-4 py-6 sm:px-6">
      {/* Editorial summary strip */}
      <section aria-label="MCP coverage summary" className="flex flex-col gap-4">
        <div className="grid grid-cols-2 divide-y divide-border border-y border-border sm:grid-cols-4 sm:divide-x sm:divide-y-0">
          <div className="flex flex-col gap-0.5 px-3 py-3 sm:px-4">
            <span className="text-xs text-quiet">Actions exposed as MCP</span>
            <span className="font-mono text-lg font-semibold text-good tabular-nums">
              {summary.mcpExposedCount}/{summary.totalActions}
            </span>
            <span className="text-xs text-quiet">Single Door registry on POST /mcp</span>
          </div>

          <div className="flex flex-col gap-0.5 px-3 py-3 sm:px-4">
            <span className="text-xs text-quiet">HTTP / WS-only routes</span>
            <span className="font-mono text-lg font-semibold text-foreground tabular-nums">
              {summary.nonMcpEndpoints}
            </span>
            <span className="text-xs text-quiet">Auth cookies, health, git, WS</span>
          </div>

          <div className="flex flex-col gap-0.5 px-3 py-3 sm:px-4">
            <span className="text-xs text-quiet">run_worker / run_advisor</span>
            <span className="font-mono text-lg font-semibold text-wrong tabular-nums">
              {summary.byProfile.run_worker}
            </span>
            <span className="text-xs text-quiet">Structurally blocked from MCP</span>
          </div>

          <div className="flex flex-col gap-0.5 px-3 py-3 sm:px-4">
            <span className="text-xs text-quiet">Active caller</span>
            <span className="truncate text-sm font-semibold text-foreground">
              {authCallerLabel(authMode, activeToken)}
            </span>
            <span className="text-xs text-quiet">
              {liveToolSet
                ? `${liveToolSet.size} live tools returned`
                : "Run tools/list to inspect"}
            </span>
          </div>
        </div>

        {/* Per-profile counts */}
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="font-semibold text-quiet">Tools by profile:</span>
          {profileCounts.map((profile) => {
            const active = authMode === profile.key;
            const count = summary.byProfile[profile.key];
            return (
              <button
                key={profile.key}
                type="button"
                disabled={!hasDevTokens}
                onClick={() => onSwitchProfileAndList(profile.key)}
                title={
                  hasDevTokens
                    ? `Switch caller to ${profile.label} and run live tools/list`
                    : `${profile.label}: ${count} tools`
                }
                className={
                  active
                    ? "inline-flex items-center gap-1.5 rounded-md border border-brand-accent bg-brand-accent-tint px-2.5 py-1 font-medium text-brand-accent outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default"
                    : "inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-2.5 py-1 text-soft transition-colors outline-none hover:bg-chosen hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default disabled:hover:bg-background"
                }
              >
                <span>{profile.label}</span>
                <span className="font-mono font-semibold tabular-nums">{count}</span>
              </button>
            );
          })}
          <span className="inline-flex items-center gap-1.5 rounded-md border border-border bg-sidebar px-2.5 py-1 text-quiet">
            <span>run_worker</span>
            <span className="font-mono font-semibold text-wrong tabular-nums">
              {summary.byProfile.run_worker}
            </span>
          </span>
        </div>
      </section>

      {/* Live POST /mcp Testers */}
      <section className="grid grid-cols-1 gap-8 border-t border-border pt-6 lg:grid-cols-2">
        {/* tools/list */}
        <div className="flex min-w-0 flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-foreground">Live POST /mcp — tools/list</h2>
              <p className="text-xs text-quiet">
                Lists policy-filtered MCP tools for the selected caller and highlights active rows.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={listBusy}
                onClick={() => onRunList("initialize")}
              >
                initialize
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={listBusy}
                onClick={() => onRunList("tools/list")}
              >
                <PlayIcon className="size-3.5" aria-hidden="true" />
                {listBusy ? "Running..." : "Run tools/list"}
              </Button>
            </div>
          </div>

          {listResult && (
            <div className="flex flex-wrap items-center gap-2">
              <Chip tone={listResult.ok ? "good" : "wrong"}>
                <span className="tabular-nums">
                  {listResult.method === "tools/list" && listResult.ok
                    ? `HTTP ${listResult.status} · ${listResult.toolNames.length} tools`
                    : `HTTP ${listResult.status}${listResult.errorCode ? ` · RPC ${listResult.errorCode}` : ""}`}
                </span>
              </Chip>
              <span className="font-mono text-xs text-quiet tabular-nums">{listResult.ms} ms</span>
            </div>
          )}

          {liveToolSet && (
            <div className="flex max-h-36 flex-wrap gap-1.5 overflow-y-auto rounded-md border border-border bg-sidebar p-2.5">
              {listResult?.toolNames.length ? (
                listResult.toolNames.map((name) => (
                  <button
                    key={name}
                    type="button"
                    onClick={() => onSelectTool(name)}
                    className={
                      name === selectedTool
                        ? "rounded border border-brand-accent bg-brand-accent-tint px-2 py-0.5 font-mono text-[11px] font-semibold text-brand-accent"
                        : "rounded border border-border bg-background px-2 py-0.5 font-mono text-[11px] text-soft transition-colors hover:border-brand-accent hover:text-foreground"
                    }
                  >
                    {name}
                  </button>
                ))
              ) : (
                <span className="text-xs text-quiet">0 tools exposed for this caller.</span>
              )}
            </div>
          )}

          <pre className="max-h-64 overflow-auto rounded-md border border-border bg-sidebar p-3 font-mono text-xs leading-relaxed text-foreground">
            {listResult?.outputText ??
              'Click "Run tools/list" to inspect policy-filtered tools for the active caller.'}
          </pre>
        </div>

        {/* tools/call */}
        <div className="flex min-w-0 flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-foreground">Live POST /mcp — tools/call</h2>
              <p className="text-xs text-quiet">
                Invoke any MCP tool directly through Control's single Door executor.
              </p>
            </div>
            <Button type="button" size="sm" disabled={callBusy} onClick={onRunCall}>
              <PlayIcon className="size-3.5" aria-hidden="true" />
              {callBusy ? "Calling..." : "Run tools/call"}
            </Button>
          </div>

          <div className="flex flex-col gap-1.5">
            <label htmlFor="mcp-tool-select" className="text-xs font-semibold text-quiet">
              MCP tool
            </label>
            <Select
              id="mcp-tool-select"
              value={selectedTool}
              onChange={(e) => onSelectTool(e.target.value)}
              className="max-w-none [&_select]:h-8 [&_select]:font-mono [&_select]:text-xs"
            >
              {actions.map((action) => (
                <option key={action.mcp.tool} value={action.mcp.tool}>
                  {action.mcp.tool} — {action.summary}
                </option>
              ))}
            </Select>
          </div>

          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2">
              <label htmlFor="mcp-call-args" className="text-xs font-semibold text-quiet">
                Arguments (JSON)
              </label>
              <div className="flex items-center gap-1">
                <Button type="button" variant="ghost" size="xs" onClick={handleFormatArgs}>
                  Format
                </Button>
                <Button type="button" variant="ghost" size="xs" onClick={onResetCallArgs}>
                  <RotateCcwIcon className="size-3" aria-hidden="true" />
                  Reset
                </Button>
              </div>
            </div>
            <Textarea
              id="mcp-call-args"
              value={callArgsText}
              onChange={(e) => onChangeCallArgs(e.target.value)}
              spellCheck={false}
              rows={5}
              className="min-h-24 bg-background font-mono text-xs leading-relaxed"
            />
          </div>

          {callResult && (
            <div className="flex flex-wrap items-center gap-2">
              <Chip tone={callResult.ok ? "good" : "wrong"}>
                <span className="tabular-nums">
                  HTTP {callResult.status}
                  {callResult.errorCode ? ` · RPC ${callResult.errorCode}` : " · OK"}
                </span>
              </Chip>
              <span className="font-mono text-xs text-quiet tabular-nums">{callResult.ms} ms</span>
              <span className="font-mono text-xs text-soft">{callResult.toolName}</span>
            </div>
          )}

          <pre className="max-h-64 overflow-auto rounded-md border border-border bg-sidebar p-3 font-mono text-xs leading-relaxed text-foreground">
            {callResult?.outputText ?? "Pick any MCP tool and click Run tools/call."}
          </pre>
        </div>
      </section>

      {/* Policy Profile Coverage Matrix */}
      <section className="flex flex-col gap-4 border-t border-border pt-6">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold text-foreground">
              Policy Profile Coverage Matrix
            </h2>
            <p className="text-xs text-quiet">
              {liveToolSet
                ? `Showing ${filteredActions.length} of ${actions.length} actions · ${liveToolSet.size} live for ${authCallerLabel(authMode, activeToken)}`
                : `Showing ${filteredActions.length} of ${actions.length} Door actions (all exposed as MCP tools)`}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative w-full sm:w-64">
            <SearchIcon
              className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-quiet"
              aria-hidden="true"
            />
            <Input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Filter action, tool, capability..."
              aria-label="Filter policy coverage matrix"
              className="h-8 pl-8 text-xs"
            />
          </div>

          <Select
            aria-label="Filter by group"
            value={groupFilter}
            onChange={(e) => setGroupFilter(e.target.value)}
            className="w-auto [&_select]:h-8 [&_select]:text-xs"
          >
            <option value="all">All groups</option>
            {groups.map((g) => (
              <option key={g} value={g}>
                {g}
              </option>
            ))}
          </Select>

          <Select
            aria-label="Filter by policy access"
            value={modeFilter}
            onChange={(e) => setModeFilter(e.target.value)}
            className="w-auto [&_select]:h-8 [&_select]:text-xs"
          >
            <option value="all">All actions</option>
            <option value="allowed">Allowed for active profile</option>
            <option value="blocked">Blocked for active profile</option>
            <option value="readonly">Read-only tools</option>
            <option value="destructive">Destructive tools</option>
          </Select>
        </div>

        <div className="overflow-x-auto rounded-md border border-border">
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-border bg-sidebar text-quiet">
                <th className="px-3 py-2 font-semibold">Action</th>
                <th className="px-3 py-2 font-semibold">MCP Tool</th>
                <th className="px-3 py-2 font-semibold">Capability</th>
                <th className="px-3 py-2 font-semibold">Viewer</th>
                <th className="px-3 py-2 font-semibold">Operator</th>
                <th className="px-3 py-2 font-semibold">Delegate</th>
                <th className="px-3 py-2 font-semibold">Owner</th>
                <th className="px-3 py-2 font-semibold">Worker</th>
                <th className="px-3 py-2 font-semibold">Advisor</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {filteredActions.map((action) => {
                const isLive = liveToolSet?.has(action.mcp.tool) ?? false;
                return (
                  <tr key={action.name} className={isLive ? "bg-good-tint/30" : undefined}>
                    <td className="px-3 py-2 whitespace-nowrap">
                      <button
                        type="button"
                        onClick={() => onJumpToApiAction(action.name)}
                        className="font-mono font-medium text-brand-accent hover:underline"
                      >
                        {action.name}
                      </button>
                    </td>
                    <td className="px-3 py-2 whitespace-nowrap">
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => onSelectTool(action.mcp.tool)}
                          className="font-mono text-foreground hover:text-brand-accent hover:underline"
                        >
                          {action.mcp.tool}
                        </button>
                        {isLive && (
                          <span className="font-mono text-[10px] font-semibold text-good">
                            live
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="px-3 py-2 font-mono whitespace-nowrap text-soft">
                      {action.capability}
                    </td>
                    {COVERAGE_KEYS.map((role) => (
                      <td key={role} className="px-3 py-2 whitespace-nowrap">
                        <Chip tone={action.policyCoverage[role] ? "good" : "wrong"}>
                          {action.policyCoverage[role] ? "Covered" : "Blocked"}
                        </Chip>
                      </td>
                    ))}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      {/* Non-MCP HTTP/WS Routes */}
      <section className="flex flex-col gap-3 border-t border-border pt-6">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="text-sm font-semibold text-foreground">HTTP / WS Endpoints (Not MCP)</h2>
          <span className="font-mono text-xs text-quiet tabular-nums">
            {specialEndpoints.length} routes
          </span>
        </div>
        <p className="max-w-3xl text-xs leading-relaxed text-soft">
          Every Door action is exposed as a policy-filtered MCP tool. The routes below remain
          outside MCP by design because they handle unauthenticated probes, browser cookies, runner
          join preflight, binary Git Smart HTTP fetches, or WebSocket framing.
        </p>

        <div className="overflow-x-auto rounded-md border border-border">
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-border bg-sidebar text-quiet">
                <th className="px-3 py-2 font-semibold">Method</th>
                <th className="px-3 py-2 font-semibold">Path</th>
                <th className="px-3 py-2 font-semibold">Auth</th>
                <th className="px-3 py-2 font-semibold">Why not MCP</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {specialEndpoints.map((ep) => (
                <tr key={ep.id}>
                  <td
                    className={`px-3 py-2 font-mono font-semibold whitespace-nowrap ${methodToneClass(ep.method)}`}
                  >
                    {ep.method}
                  </td>
                  <td className="px-3 py-2 font-mono whitespace-nowrap">
                    <button
                      type="button"
                      onClick={() => onJumpToSpecialRoute(ep.id)}
                      className="text-brand-accent hover:underline"
                    >
                      {ep.path}
                    </button>
                  </td>
                  <td className="px-3 py-2 font-mono whitespace-nowrap text-soft">{ep.auth}</td>
                  <td className="px-3 py-2 text-soft">{ep.reason}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
