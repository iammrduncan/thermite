// The real client behind the tree's narrow surface (nats.ts's NatsClient):
// @nats-io's node client, as the control plane uses, with NKey
// authentication when a seed is given, no-responders asked of the server so
// a request fails fast rather than timing out against silence, and errors a
// read can show as their message.

import { type NatsConnection, nkeyAuthenticator } from "@nats-io/nats-core";
import { connect, type NodeConnectionOptions } from "@nats-io/transport-node";
import type { NatsClient } from "./nats.ts";

export type NatsConnectOptions = {
  // The bus's URL, as nats://host:port.
  readonly url: string;
  // An NKey seed, when the bus authenticates by one.
  readonly nkey?: string;
};

const errText = (e: unknown): string => {
  const code = (e as { code?: string } | null)?.code;
  if (typeof code === "string" && /no.?responders|503/i.test(code)) return "no responders";
  if (typeof code === "string" && /timeout/i.test(code)) return "request timed out";
  return e instanceof Error ? e.message : String(e);
};

export const connectNats = async (
  opts: NatsConnectOptions,
): Promise<{ client: NatsClient; nc: NatsConnection }> => {
  const nc = await connect({
    servers: opts.url,
    ...(opts.nkey !== undefined
      ? { authenticator: nkeyAuthenticator(new TextEncoder().encode(opts.nkey)) }
      : {}),
    // The server's 503 no-responders signal needs headers on the wire.
    headers: true,
    noResponders: true,
  } as NodeConnectionOptions);
  return {
    nc,
    client: {
      publish: (subject, data) => void nc.publish(subject, data),
      subscribe(subject, o) {
        const sub = nc.subscribe(subject, {
          ...(o.queue !== undefined ? { queue: o.queue } : {}),
          callback: (_err, msg) => o.onMessage(msg.data),
        });
        return { unsubscribe: () => void sub.unsubscribe() };
      },
      async request(subject, data, timeoutMs) {
        try {
          return (await nc.request(subject, data, { timeout: timeoutMs })).data;
        } catch (e) {
          throw new Error(errText(e));
        }
      },
    },
  };
};
