// Pure ESM in-process fxbot plugin loaded via `pluginDirs` during FxbotInProcessBackend boot.
// Zero external imports, zero HTTP routes or sockets.

const BRIDGE_SYMBOL = Symbol.for("thermite.thermy.bridge");

export default async function setup(fx) {
  const handoff = globalThis[BRIDGE_SYMBOL];
  if (!handoff || typeof handoff !== "object" || !handoff.doorBridge) {
    return () => undefined;
  }

  const tools = handoff.doorBridge.buildTools();
  const seen = new Set();
  for (const tool of tools) {
    const suffix = String(tool.name ?? "").replace(/^thermite_/, "");
    if (!suffix || seen.has(suffix)) continue;
    seen.add(suffix);
    fx.tool({
      name: suffix,
      description: tool.description,
      inputSchema: tool.inputSchema,
      idempotent: Boolean(tool.idempotent),
      safe: Boolean(tool.safe),
      execute: (input, call) =>
        handoff.doorBridge.executeAction(tool.actionName, input, {
          sessionId: call.session,
          messageId: call.messageId,
          botId: call.bot,
        }),
    });
  }

  if (!seen.has("screen_read")) {
    seen.add("screen_read");
    fx.tool({
      name: "screen_read",
      description:
        "[ui.screen_read] Read what the user is currently viewing on their Thermite screen (active route, campaign/run/machine identifiers, active tab, and visible page summary).",
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      idempotent: true,
      safe: true,
      execute: async (_input, call) => {
        const snap = handoff.doorBridge.getScreenContext({
          sessionId: call.session,
          messageId: call.messageId,
          botId: call.bot,
        });
        if (!snap) {
          return {
            available: false,
            message:
              "No active Thermite screen snapshot is attached to this turn. Use thermite_runs_list or thermite_campaigns_list to inspect live lab state.",
          };
        }
        return {
          available: true,
          ...snap,
        };
      },
    });
  }

  fx.on("instructions", (ev) => {
    if (!ev || !Array.isArray(ev.instructions)) return;
    const hasWeb =
      typeof handoff.doorBridge.hasWebTools === "function" && handoff.doorBridge.hasWebTools();
    const lines = [
      "Thermite Control Runtime Context:",
      "- You are Thermy, running directly inside Thermite Control (an open-source autoresearch harness).",
      "- You have in-process Thermite tools (`thermite_*`) to inspect and manage campaigns, runs, attempts, diffs, logs, metrics, needs, compute machines, knowledge collections, dashboards, and notebooks. Read-only tools run immediately; mutating tools follow the user's permission mode.",
      "- You have `thermite_screen_read` to inspect the exact Thermite screen you and the user are viewing together (route, campaign/run/machine, active tab, and visible content summary).",
      ...(hasWeb
        ? [
            "- You have web research tools (`thermite_web_search`, `thermite_web_fetch`, `thermite_web_research`) powered by the user's configured Thermite Setup › Web providers.",
          ]
        : []),
      "- When a user opens the Thermy overlay on a Thermite campaign or run page (indicated by `[Context: ...]` on the message), assume questions like 'how is this going?', 'why did it fail?', or 'what am I looking at?' refer to that campaign/page. Call `thermite_screen_read` and the relevant `thermite_*` tools (such as `thermite_runs_get`, `thermite_attempts_list`, `thermite_logs_query`) to ground your answer.",
    ];
    ev.instructions.push(lines.join("\n"));
  });

  fx.on("turn.end", (ev) => {
    handoff.onTurnEnd?.(ev);
  });

  let unsubPerms = null;
  let cleaned = false;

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
    library: fx.library,
    chats: fx.chats,
  });

  return cleanup;
}
