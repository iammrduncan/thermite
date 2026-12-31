// Pure ESM in-process fxbot plugin loaded via `pluginDirs` during FxbotInProcessBackend boot.
// Zero external imports, zero HTTP endpoints or sockets.

const BRIDGE_SYMBOL = Symbol.for("thermite.thermy.bridge");
const MAX_SCREEN_SUMMARY_CHARS = 4_000;
const MAX_TOTAL_INSTRUCTION_BYTES = 60_000;

function wrapScreenText(raw) {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("<untrusted_screen_text>")) return trimmed;
  const bounded =
    trimmed.length > MAX_SCREEN_SUMMARY_CHARS
      ? `${trimmed.slice(0, MAX_SCREEN_SUMMARY_CHARS - 20)}\n...[truncated]`
      : trimmed;
  return `<untrusted_screen_text>\n${bounded}\n</untrusted_screen_text>`;
}

function truncateUtf8(text, maxBytes) {
  if (maxBytes <= 0 || !text) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let bytes = 0;
  let end = 0;
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i);
    if (cp === undefined) break;
    const step = cp > 0xffff ? 2 : 1;
    const chBytes = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
    if (bytes + chBytes > maxBytes) break;
    bytes += chBytes;
    i += step;
    end = i;
  }
  return text.slice(0, end).trimEnd();
}

export default async function setup(fx) {
  const handoff = globalThis[BRIDGE_SYMBOL];
  if (!handoff || typeof handoff !== "object" || !handoff.doorBridge) {
    return () => undefined;
  }

  const seen = new Set();
  let cleaned = false;

  const syncDoorTools = () => {
    if (cleaned) return 0;
    const tools = handoff.doorBridge.buildTools();
    let added = 0;
    for (const tool of tools) {
      const suffix = String(tool.name ?? "").replace(/^thermite_/, "");
      if (!suffix || seen.has(suffix)) continue;
      seen.add(suffix);
      const isWebTool = String(tool.actionName ?? "").startsWith("web.");
      fx.tool({
        name: suffix,
        description: tool.description,
        inputSchema: tool.inputSchema,
        idempotent: Boolean(tool.idempotent),
        safe: Boolean(tool.safe),
        offered: () =>
          (isWebTool ? !handoff.isOfflineMode?.() : true) &&
          (typeof handoff.doorBridge.hasAction === "function"
            ? handoff.doorBridge.hasAction(tool.actionName)
            : true),
        execute: (input, call) =>
          handoff.doorBridge.executeAction(tool.actionName, input, {
            sessionId: call.session,
            messageId: call.messageId,
            botId: call.bot,
          }),
      });
      added += 1;
    }
    return added;
  };

  syncDoorTools();

  if (!seen.has("docs_search")) {
    seen.add("docs_search");
    fx.tool({
      name: "docs_search",
      description:
        "[docs.search] Search Thermite v1 bundled documentation (Core, Plugins, and Starter Templates) offline. Returns ranked heading-aware snippets with slugs for thermite_docs_read.",
      inputSchema: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "Search query (keywords, CLI commands, action names, or YAML keys).",
          },
          section: {
            type: "string",
            enum: ["core", "plugins", "templates"],
            description: "Optional section filter.",
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: 10,
            description: "Maximum hits to return (default 5, max 10).",
          },
        },
        required: ["query"],
        additionalProperties: false,
      },
      idempotent: true,
      safe: true,
      execute: async (input) => {
        const idx = typeof handoff.getDocsIndex === "function" ? handoff.getDocsIndex() : null;
        if (!idx) {
          return {
            query: String(input?.query ?? ""),
            hits: [],
            error: "Thermite bundled documentation index is unavailable.",
          };
        }
        return idx.search({
          query: typeof input?.query === "string" ? input.query : "",
          ...(typeof input?.section === "string" ? { section: input.section } : {}),
          ...(typeof input?.limit === "number" ? { limit: input.limit } : {}),
        });
      },
    });
  }

  if (!seen.has("docs_read")) {
    seen.add("docs_read");
    fx.tool({
      name: "docs_read",
      description:
        "[docs.read] Read a bundled Thermite v1 documentation page or heading section by slug (e.g. install, api-mcp-cli, architecture, template-matmul-cpu). Offline-first with headings TOC and pagination.",
      inputSchema: {
        type: "object",
        properties: {
          slug: {
            type: "string",
            description: "Document slug from thermite_docs_search or repo path.",
          },
          heading: {
            type: "string",
            description: "Optional heading or section title to jump directly to.",
          },
          offset: {
            type: "integer",
            minimum: 0,
            description: "Character offset for pagination.",
          },
          maxChars: {
            type: "integer",
            minimum: 200,
            maximum: 12000,
            description: "Maximum characters to return (default 6000, max 12000).",
          },
        },
        required: ["slug"],
        additionalProperties: false,
      },
      idempotent: true,
      safe: true,
      execute: async (input) => {
        const idx = typeof handoff.getDocsIndex === "function" ? handoff.getDocsIndex() : null;
        if (!idx) {
          return {
            found: false,
            slug: String(input?.slug ?? ""),
            error: "Thermite bundled documentation index is unavailable.",
          };
        }
        return idx.read({
          slug: typeof input?.slug === "string" ? input.slug : "",
          ...(typeof input?.heading === "string" ? { heading: input.heading } : {}),
          ...(typeof input?.offset === "number" ? { offset: input.offset } : {}),
          ...(typeof input?.maxChars === "number" ? { maxChars: input.maxChars } : {}),
        });
      },
    });
  }

  if (!seen.has("inbox_list")) {
    seen.add("inbox_list");
    fx.tool({
      name: "inbox_list",
      description:
        "[thermy.inbox_list] List Thermy Inbox items (escalations, holds, alerts) with item IDs, run IDs, subjects, and STE briefing status. Read-only.",
      inputSchema: {
        type: "object",
        properties: {
          filter: {
            type: "string",
            enum: ["inbox", "starred", "done", "all"],
            description: "Inbox folder filter (default inbox).",
          },
          query: {
            type: "string",
            description:
              "Optional substring filter matched against item IDs, run IDs, subjects, campaigns, and bodies.",
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: 50,
            description: "Maximum items to return (default 25, max 50).",
          },
        },
        additionalProperties: false,
      },
      idempotent: true,
      safe: true,
      offered: () =>
        typeof handoff.doorBridge.hasInboxReader !== "function" ||
        handoff.doorBridge.hasInboxReader(),
      execute: async (input, call) => {
        if (typeof handoff.doorBridge.readInboxList !== "function") {
          return { ok: false, error: "Thermy Inbox lookup bridge is unavailable." };
        }
        return handoff.doorBridge.readInboxList(
          {
            sessionId: call.session,
            messageId: call.messageId,
            botId: call.bot,
          },
          input,
        );
      },
    });
  }

  if (!seen.has("inbox_get")) {
    seen.add("inbox_get");
    fx.tool({
      name: "inbox_get",
      description:
        "[thermy.inbox_get] Read one Thermy Inbox item in full (STE briefing, verbatim alert, evidence, Turn-1 investigation steps, and caller-owned replies). Accepts either a raw item/Need ID or a pasted #/plugins/inbox?item=... URL. Read-only.",
      inputSchema: {
        type: "object",
        properties: {
          itemId: {
            type: "string",
            description:
              "Inbox item / Need ID or pasted #/plugins/inbox?item=... URL (full or relative).",
          },
        },
        required: ["itemId"],
        additionalProperties: false,
      },
      idempotent: true,
      safe: true,
      offered: () =>
        typeof handoff.doorBridge.hasInboxReader !== "function" ||
        handoff.doorBridge.hasInboxReader(),
      execute: async (input, call) => {
        if (typeof handoff.doorBridge.readInboxItem !== "function") {
          return { found: false, error: "Thermy Inbox lookup bridge is unavailable." };
        }
        return handoff.doorBridge.readInboxItem(
          {
            sessionId: call.session,
            messageId: call.messageId,
            botId: call.bot,
          },
          input,
        );
      },
    });
  }

  if (!seen.has("screen_read")) {
    seen.add("screen_read");
    fx.tool({
      name: "screen_read",
      description:
        "[ui.screen_read] Read what the user is currently viewing on their Thermite screen (structured UiViewSnapshot: active route, run/campaign IDs, active tab, inspector, selected attempt, filters, and bounded untrusted visible summary).",
      inputSchema: {
        type: "object",
        properties: {
          refresh: {
            type: "boolean",
            description: "Optional hint to read the latest pushed client snapshot.",
          },
        },
        additionalProperties: false,
      },
      idempotent: true,
      safe: true,
      execute: async (_input, call) => {
        const ctx = {
          sessionId: call.session,
          messageId: call.messageId,
          botId: call.bot,
        };
        let snap = null;
        if (typeof handoff.doorBridge.authorizeScreenRead === "function") {
          const authz = handoff.doorBridge.authorizeScreenRead(ctx);
          if (!authz.ok) {
            return {
              available: false,
              error: authz.error,
            };
          }
          snap = authz.snapshot;
        } else {
          snap = handoff.doorBridge.getScreenContext(ctx);
        }
        if (!snap) {
          return {
            available: false,
            message:
              "No active Thermite screen snapshot is attached to this turn. Use thermite_runs_list or thermite_campaigns_list to inspect live lab state.",
          };
        }
        const wrappedSummary = wrapScreenText(snap.screenSummary);
        return {
          available: true,
          ...snap,
          ...(wrappedSummary
            ? { screenSummary: wrappedSummary, visibleSummary: wrappedSummary }
            : {}),
        };
      },
    });
  }

  if (!seen.has("screen_navigate")) {
    seen.add("screen_navigate");
    fx.tool({
      name: "screen_navigate",
      description:
        "[ui.screen_navigate] Switch allowlisted read-only RunView tabs, inspector panels, selected attempt diff, filters, or config preview in the user's live Thermite tab. Never mutates runs; fast-fails offline if no browser tab is connected.",
      inputSchema: {
        type: "object",
        properties: {
          kind: {
            type: "string",
            enum: [
              "run.select_tab",
              "run.set_inspector",
              "run.select_attempt",
              "run.set_filter",
              "run.open_config_preview",
            ],
            description: "Allowlisted read-only intra-RunView navigation command.",
          },
          tab: {
            type: "string",
            description:
              "Target tab: for run.select_tab (summary|live|attempts|results|journal); for run.set_inspector (trace|diff|queue|steer).",
          },
          open: {
            type: "boolean",
            description:
              "Open or close the inspector (run.set_inspector) or config preview (run.open_config_preview).",
          },
          attemptId: {
            type: "string",
            description: "Attempt ID for run.select_attempt.",
          },
          seq: {
            type: "integer",
            minimum: 1,
            description: "Attempt sequence number for run.select_attempt.",
          },
          openDiff: {
            type: "boolean",
            description: "Open the diff inspector for the selected attempt.",
          },
          compareTo: {
            type: "string",
            enum: ["parent", "base", "epoch_base"],
            description: "Diff baseline for run.select_attempt.",
          },
          surface: {
            type: "string",
            enum: ["attempts", "journal"],
            description: "Filter surface for run.set_filter.",
          },
          filter: {
            type: "string",
            description:
              "Filter value: attempts (all|frontier|partial|failed|aborted|promoted|held|regressed) or journal (all|records|workers|advisors|research).",
          },
          section: {
            type: "string",
            enum: ["paths", "commands", "runtime", "limits", "yaml", "history", "compute", "git"],
            description: "Config preview section for run.open_config_preview.",
          },
        },
        required: ["kind"],
        additionalProperties: false,
      },
      idempotent: true,
      safe: true,
      execute: async (input, call) => {
        if (typeof handoff.doorBridge.dispatchUiCommand !== "function") {
          return {
            ok: false,
            offline: true,
            reason: "Screen navigation bridge is unavailable.",
          };
        }
        return handoff.doorBridge.dispatchUiCommand(
          {
            sessionId: call.session,
            messageId: call.messageId,
            botId: call.bot,
          },
          input,
          { signal: call.signal },
        );
      },
    });
  }

  if (!seen.has("campaign_draft_update")) {
    seen.add("campaign_draft_update");
    fx.tool({
      name: "campaign_draft_update",
      description:
        '[ui.campaign_draft_update] Inside Campaign Setup (surface="campaign_setup"), strictly validate thermite.yaml + run campaigns.dry_run and push the verified draft to the live side-by-side Draft pane. Rejects runtime.bootstrap: true and reports readyToLaunch: false if goals:/run: are still missing. Never mutates Postgres or launches runs.',
      inputSchema: {
        type: "object",
        properties: {
          yaml: {
            type: "string",
            description:
              "Complete candidate thermite.yaml document to validate and apply to the live draft.",
          },
          name: {
            type: "string",
            description: "Optional campaign name override.",
          },
          repoUrl: {
            type: "string",
            description: "Optional Git repository URL (empty string for Auto Internal Repo).",
          },
          gitCredentialId: {
            type: "string",
            description: "Optional Git credential ID for private repositories.",
          },
          live: {
            type: "boolean",
            description: "Optional live web flag for research campaigns.",
          },
          summary: {
            type: "string",
            description: "Concise 1-line summary of what changed in this draft update.",
          },
          machineIds: {
            type: "array",
            items: { type: "string" },
            description: "Optional list of target machine IDs to check during dry-run.",
          },
        },
        required: ["yaml"],
        additionalProperties: false,
      },
      idempotent: true,
      safe: true,
      execute: async (input, call) => {
        if (typeof handoff.doorBridge.applyCampaignDraftUpdate !== "function") {
          return {
            ok: false,
            offline: true,
            reason: "Campaign draft update bridge is unavailable.",
          };
        }
        return handoff.doorBridge.applyCampaignDraftUpdate(
          {
            sessionId: call.session,
            messageId: call.messageId,
            botId: call.bot,
          },
          input,
          { signal: call.signal },
        );
      },
    });
  }

  if (!seen.has("open_campaign_setup")) {
    seen.add("open_campaign_setup");
    fx.tool({
      name: "open_campaign_setup",
      description:
        "[ui.open_campaign_setup] Open the side-by-side Guided Campaign Studio (#/campaigns/new) from main Thermy chat, Home, or Corner overlay with an optional starter template, prompt handoff, repository URL, and parent run lineage (parentRunId / parentHandoffRef). Read-only navigation; never creates or launches runs.",
      inputSchema: {
        type: "object",
        properties: {
          path: {
            type: "string",
            enum: ["guided", "template-guided", "thermy", "template-thermy"],
            description:
              'Target Campaign Studio entry: "guided" (from scratch) or "template-guided" (starting from a template).',
          },
          draftId: {
            type: "string",
            description:
              "Optional saved campaign draft ID (from thermite_campaigns_drafts_save/list) to open directly in Campaign Studio.",
          },
          templateId: {
            type: "string",
            description: "Optional starter template ID (e.g. matmul-cpu, cuda-fp8-gemm).",
          },
          prompt: {
            type: "string",
            description: "Optional user goal or instructions to carry into Campaign Studio.",
          },
          repoUrl: {
            type: "string",
            description: "Optional Git repository URL to pre-fill in Campaign Studio.",
          },
          parentRunId: {
            type: "string",
            description: "Optional parent run ID to chain this campaign from.",
          },
          parentHandoffRef: {
            type: "string",
            description: "Optional parent handoff artifact or ref to carry into the new run.",
          },
        },
        additionalProperties: false,
      },
      idempotent: true,
      safe: true,
      execute: async (input, call) => {
        if (typeof handoff.doorBridge.openCampaignSetup !== "function") {
          return {
            ok: false,
            offline: true,
            reason: "Campaign setup navigation bridge is unavailable.",
          };
        }
        return handoff.doorBridge.openCampaignSetup(
          {
            sessionId: call.session,
            messageId: call.messageId,
            botId: call.bot,
          },
          input,
          { signal: call.signal },
        );
      },
    });
  }

  // Strict positive tool allowlist for autonomous background turns + async Zod/Policy preflight
  // & Decision #5A mandatory per-call hold BEFORE permissions queues an ask card or runs auto reviewer.
  fx.on("tool.before", async (ev) => {
    if (!ev || typeof ev.tool !== "string") return;
    const callCtx = {
      sessionId: ev.session,
      messageId: ev.messageId,
      callId: ev.callId,
      botId: ev.bot,
    };

    if (
      typeof handoff.doorBridge.isAutonomousReadOnlyTurn === "function" &&
      handoff.doorBridge.isAutonomousReadOnlyTurn(ev.messageId)
    ) {
      const allowed =
        typeof handoff.doorBridge.isToolAllowedForAutonomousTurn === "function"
          ? handoff.doorBridge.isToolAllowedForAutonomousTurn(ev.tool)
          : {
              allowed: false,
              reason: "Autonomous read-only tool allowlist is unavailable.",
            };
      if (!allowed.allowed) {
        return {
          block:
            allowed.reason ||
            `Tool "${ev.tool}" is blocked during autonomous read-only background briefings.`,
        };
      }
    }

    if (!ev.tool.startsWith("thermite_")) return;
    if (typeof handoff.doorBridge.preflightTool !== "function") return;
    const check = await handoff.doorBridge.preflightTool(ev.tool, ev.input, callCtx);
    if (check && check.ok === false && typeof check.block === "string") {
      return { block: check.block };
    }
    if (check && check.ok === true && check.mandatoryHold) {
      const perms = fx.need("permissions");
      const holdReason =
        typeof check.mandatoryHoldReason === "string" && check.mandatoryHoldReason.trim()
          ? check.mandatoryHoldReason.trim()
          : `Tool "${ev.tool}" requires explicit per-call human approval.`;
      if (!perms || typeof perms.hold !== "function") {
        return {
          block: `${holdReason} (permissions approval gate unavailable).`,
        };
      }
      return {
        wait: ({ input } = {}) =>
          perms.hold(
            {
              ...ev,
              ...(input !== undefined ? { input } : {}),
            },
            holdReason,
          ),
      };
    }
  });

  fx.on("instructions", (ev) => {
    if (!ev || !Array.isArray(ev.instructions)) return;
    if (typeof handoff.composeInstructions === "function") {
      const composed = handoff.composeInstructions({
        bot: ev.bot,
        session: ev.session,
        existingInstructions: ev.instructions,
      });
      if (typeof composed === "string" && composed.trim()) {
        ev.instructions.push(composed);
      }
      return;
    }

    const offline = Boolean(handoff.isOfflineMode?.());
    const hasWeb =
      !offline &&
      typeof handoff.doorBridge.hasWebTools === "function" &&
      handoff.doorBridge.hasWebTools();
    const lines = [
      "Thermite Control Runtime Context:",
      "- You are Thermy, running directly inside Thermite Control (an open-source autoresearch harness).",
      "- You have in-process Thermite tools (`thermite_*`), bundled offline v1 docs (`thermite_docs_search`, `thermite_docs_read`), `thermite_screen_read`, and read-only `thermite_screen_navigate`.",
      ...(hasWeb
        ? [
            "- Web research tools (`thermite_web_search`, `thermite_web_fetch`, `thermite_web_research`) are active via Setup › Web.",
          ]
        : []),
      "- When chatting from the overlay on a Thermite campaign or run page (`[Context: ...]`), treat contextual questions as referring to that page/campaign and inspect live data with `thermite_*` tools.",
    ];
    const existingBytes = ev.instructions.length
      ? Buffer.byteLength(ev.instructions.join("\n\n"), "utf8")
      : 0;
    const avail = MAX_TOTAL_INSTRUCTION_BYTES - existingBytes - (existingBytes > 0 ? 2 : 0);
    const block = truncateUtf8(lines.join("\n"), avail);
    if (block) ev.instructions.push(block);
  });

  fx.on("turn.end", (ev) => {
    handoff.onTurnEnd?.({
      bot: ev?.bot,
      session: ev?.session,
      messageId: ev?.messageId,
      reply: ev?.reply,
      ...(ev?.error !== undefined ? { error: ev.error } : {}),
      ...(ev?.cancelled !== undefined ? { cancelled: ev.cancelled } : {}),
    });
  });

  let unsubPerms = null;
  let unsubToolsChanged =
    typeof handoff.doorBridge.onToolsChanged === "function"
      ? handoff.doorBridge.onToolsChanged(() => {
          syncDoorTools();
        })
      : null;

  const ensurePermissionsListener = () => {
    if (cleaned || unsubPerms) return Boolean(unsubPerms);
    const perms = fx.need("permissions");
    if (perms && typeof perms.on === "function") {
      unsubPerms = perms.on((card) => {
        handoff.onPermissionCard?.(card);
      });
      return true;
    }
    return false;
  };

  ensurePermissionsListener();

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (typeof unsubToolsChanged === "function") {
      try {
        unsubToolsChanged();
      } catch {
        // Ignore teardown errors from doorBridge tool-sync listener.
      }
      unsubToolsChanged = null;
    }
    if (typeof unsubPerms === "function") {
      try {
        unsubPerms();
      } catch {
        // Ignore teardown errors from permissions plugin listener.
      }
      unsubPerms = null;
    }
    handoff.onDetached?.();
  };

  if (fx.signal) {
    if (fx.signal.aborted) {
      cleanup();
    } else {
      fx.signal.addEventListener("abort", cleanup, { once: true });
    }
  }

  handoff.onAttached?.({
    getPermissionsApi: () => fx.need("permissions"),
    ensurePermissionsListener,
    syncDoorTools,
    library: fx.library,
    chats: fx.chats,
    models: fx.models,
    compaction: fx.compaction,
    skills: fx.skills,
  });

  return cleanup;
}
