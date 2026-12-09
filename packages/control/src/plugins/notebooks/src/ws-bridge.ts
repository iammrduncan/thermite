import { ThermiteError } from "@thermite/core/errors";
import type { PluginApi, Sock, SockReq } from "@thermite/core/plugin";
import { checkPolicyAccess } from "@thermite/core/policy";
import type { NotebookIoEnvelope, NotebookJupyterChannel } from "../../../bus/control-bus.ts";
import {
  decodeJupyterWsFrame,
  encodeJupyterWsFrame,
  JUPYTER_WS_V1_SUBPROTOCOL,
  type JupyterWireMessage,
} from "./jupyter-ws-v1.ts";
import type { NotebookSessionManager } from "./session-manager.ts";

export const JUPYTER_CHANNELS_WS_PATH = "/jupyter-api/api/kernels/:kernelId/channels" as const;
export const JUPYTER_WS_MAX_PAYLOAD_BYTES = 2 * 1024 * 1024;

const READONLY_ALLOWED_MSG_TYPES = new Set([
  "kernel_info_request",
  "comm_info_request",
  "history_request",
]);

function isAllowedChannel(ch: string): ch is NotebookJupyterChannel {
  return ch === "shell" || ch === "iopub" || ch === "stdin" || ch === "control" || ch === "hb";
}

function canExecuteOnSocket(req: SockReq): boolean {
  if (typeof req.hasCapability === "function") {
    return req.hasCapability("notebooks:execute");
  }
  if (!req.grant) return false;
  return checkPolicyAccess(req.grant, "notebooks:execute", Date.now(), {
    installedPluginPrefixes: ["notebooks"],
  }).ok;
}

function sendPermissionDeniedReply(
  ws: Sock,
  incoming: JupyterWireMessage,
  subprotocol?: string,
): void {
  const reqType = String(incoming.header?.msg_type ?? "execute_request");
  const replyType = reqType.endsWith("_request") ? reqType.replace(/_request$/, "_reply") : "error";
  const reply: JupyterWireMessage = {
    channel: incoming.channel === "control" ? "control" : "shell",
    header: {
      msg_id: `deny_${Date.now().toString(36)}`,
      msg_type: replyType,
      username: "thermite",
      session: String(incoming.header?.session ?? ""),
      date: new Date().toISOString(),
      version: "5.3",
    },
    parent_header: incoming.header ?? {},
    metadata: {},
    content: {
      status: "error",
      ename: "PermissionError",
      evalue: 'Grant lacks "notebooks:execute" capability (read-only kernel observer).',
      traceback: ['PermissionError: Grant lacks "notebooks:execute" capability.'],
    },
  };
  ws.send(encodeJupyterWsFrame(reply, subprotocol));
}

function envToWireMessage(env: NotebookIoEnvelope): JupyterWireMessage | null {
  if (env.kind === "jupyter") {
    const buffers = env.buffersB64?.map((b64) => new Uint8Array(Buffer.from(b64, "base64")));
    return {
      channel: env.channel,
      header: env.header as JupyterWireMessage["header"],
      parent_header: { ...env.parent_header },
      metadata: { ...env.metadata },
      content: { ...env.content },
      ...(buffers && buffers.length > 0 ? { buffers } : {}),
    };
  }
  if (env.kind === "session.stopped") {
    return {
      channel: "iopub",
      header: {
        msg_id: `stopped_${env.at}`,
        msg_type: "status",
        username: "thermite",
        session: env.sessionId,
        date: new Date(env.at).toISOString(),
        version: "5.3",
      },
      parent_header: {},
      metadata: {},
      content: {
        execution_state: "dead",
        reason: env.reason,
        ...(env.detail ? { detail: env.detail } : {}),
      },
    };
  }
  return null;
}

export function registerNotebookWsBridge(t: PluginApi, sessions: NotebookSessionManager): void {
  t.socket(
    JUPYTER_CHANNELS_WS_PATH,
    async (ws: Sock, req: SockReq) => {
      const kernelId = req.params?.kernelId?.trim();
      if (!kernelId) {
        ws.close(1008, "Missing kernelId.");
        return;
      }
      const grant = req.grant;
      if (!grant) {
        ws.close(1008, "Authentication required.");
        return;
      }

      const subprotocol = req.subprotocol;
      const mayExecute = canExecuteOnSocket(req);
      let closed = false;
      let ready = false;
      let unsub: (() => void) | null = null;
      const pendingInbound: Array<string | Uint8Array> = [];

      const cleanup = () => {
        if (closed) return;
        closed = true;
        pendingInbound.length = 0;
        try {
          unsub?.();
        } catch {
          // Ignore unsubscribe failure.
        }
        unsub = null;
      };

      const handleInbound = (raw: string | Uint8Array) => {
        if (closed) return;
        let msg: JupyterWireMessage;
        try {
          msg = decodeJupyterWsFrame(raw, subprotocol);
        } catch {
          ws.close(1003, "Malformed Jupyter WebSocket frame.");
          return;
        }
        const msgType = String(msg.header?.msg_type ?? "");
        const channel = isAllowedChannel(msg.channel) ? msg.channel : "shell";

        // Per-frame capability gate: viewers observe iopub read-only & metadata queries only.
        if (!mayExecute && !READONLY_ALLOWED_MSG_TYPES.has(msgType)) {
          sendPermissionDeniedReply(ws, msg, subprotocol);
          return;
        }

        const buffersB64 = msg.buffers?.map((b) =>
          Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString("base64"),
        );

        void sessions
          .sendJupyterFrame(grant, kernelId, {
            channel,
            header: msg.header,
            parent_header: msg.parent_header,
            metadata: msg.metadata,
            content: msg.content,
            ...(buffersB64 && buffersB64.length > 0 ? { buffersB64 } : {}),
          })
          .catch(() => {
            if (!closed) {
              ws.close(1011, "Failed to relay frame to kernel.");
            }
          });
      };

      // Attach listeners synchronously before any await so immediate frames on WS open are never lost.
      ws.onClose(cleanup);
      req.signal.addEventListener("abort", cleanup, { once: true });
      ws.onMessage((raw) => {
        if (closed) return;
        if (!ready) {
          if (pendingInbound.length < 64) pendingInbound.push(raw);
          return;
        }
        handleInbound(raw);
      });

      let sessionView: Awaited<ReturnType<NotebookSessionManager["assertSessionReadable"]>>;
      try {
        sessionView = await sessions.assertSessionReadable(grant, kernelId);
      } catch (err) {
        const msg = err instanceof ThermiteError ? err.message : "Kernel unavailable.";
        ws.close(1008, msg.slice(0, 120));
        return;
      }
      if (closed) return;

      try {
        unsub = await sessions.subscribeSessionOutput(grant, kernelId, (env) => {
          if (closed) return;
          const wire = envToWireMessage(env);
          if (!wire) return;
          try {
            ws.send(encodeJupyterWsFrame(wire, subprotocol));
          } catch {
            // Socket already closing.
          }
          if (env.kind === "session.stopped") {
            ws.close(1000, `Kernel stopped (${env.reason}).`);
          }
        });
      } catch (err) {
        const msg = err instanceof ThermiteError ? err.message : "Kernel not active.";
        ws.close(1011, msg.slice(0, 120));
        return;
      }
      if (closed) {
        cleanup();
        return;
      }

      // Immediately announce current kernel state so Notebook 7 / VS Code transitions out of "connecting".
      const initialState =
        sessionView.state === "busy" || sessionView.state === "starting"
          ? sessionView.state
          : "idle";
      try {
        ws.send(
          encodeJupyterWsFrame(
            {
              channel: "iopub",
              header: {
                msg_id: `status_init_${Date.now().toString(36)}`,
                msg_type: "status",
                username: "thermite",
                session: kernelId,
                date: new Date().toISOString(),
                version: "5.3",
              },
              parent_header: {},
              metadata: {},
              content: { execution_state: initialState },
            },
            subprotocol,
          ),
        );
      } catch {
        // Ignore if closed immediately.
      }

      ready = true;
      for (const queued of pendingInbound.splice(0)) {
        if (closed) break;
        handleInbound(queued);
      }
    },
    {
      auth: { capability: "notebooks:read" },
      acceptJupyterToken: true,
      deferScopeToHandler: true,
      subprotocols: [JUPYTER_WS_V1_SUBPROTOCOL],
      maxPayloadBytes: JUPYTER_WS_MAX_PAYLOAD_BYTES,
    },
  );

  // Lightweight JupyterLab 4 / Notebook 7 event-bus WebSocket preventing WS 404 console noise.
  t.socket(
    "/jupyter-api/api/events/subscribe",
    (ws: Sock, req: SockReq) => {
      if (!req.grant) {
        ws.close(1008, "Authentication required.");
        return;
      }
      const onAbort = () => {
        try {
          ws.close(1000, "closed");
        } catch {
          // Ignore close error on already-closed socket.
        }
      };
      req.signal.addEventListener("abort", onAbort, { once: true });
      ws.onClose(() => {
        req.signal.removeEventListener("abort", onAbort);
      });
    },
    {
      auth: { capability: "notebooks:read" },
      acceptJupyterToken: true,
      deferScopeToHandler: true,
    },
  );
}
