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
