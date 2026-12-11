#!/usr/bin/env node
// thermite-9pfs: the devices of this machine as a 9P file system.
//
//   thermite-9pfs --stdio                     one session on stdin/stdout, for virgil
//   thermite-9pfs --tcp 564 [--host A]        serve a listener on TCP
//   thermite-9pfs --ws 5640 [--token TOKEN]   also serve WebSockets on that port
//   with no transport flag, one session runs on stdin/stdout
//   --demo                                    add the labelled demo device
//   --devices cpu-0,cuda-1                      serve only these device ids
//   --nats URL                                 also serve the bus as files at /nats
//   --nats-nkey SEED                           authenticate to the bus with an NKey
//   --nats-timeout MS                          a request's timeout (default 5000)

import process from "node:process";
import { buildDeviceTree } from "./device.ts";
import { MemFs, type Node } from "./fs.ts";
import { buildNatsTree, type NatsClient } from "./nats.ts";
import { serveStdio } from "./stdio.ts";
import { serveTcp } from "./tcp.ts";
import { serveWs } from "./ws.ts";

const usage = (): never => {
  process.stderr.write(
    `usage: thermite-9pfs [--stdio] [--tcp PORT] [--host ADDR] [--ws PORT] [--token TOKEN] [--demo] [--devices ID,ID] [--nats URL] [--nats-nkey SEED] [--nats-timeout MS]\n`,
  );
  process.exit(2);
};

type Flags = {
  stdio: boolean;
  tcp?: number;
  ws?: number;
  host?: string;
  demo: boolean;
  devices?: string[];
  token?: string;
  nats?: string;
  natsNkey?: string;
  natsTimeout?: number;
};

const parseArgs = (argv: readonly string[]): Flags => {
  const flags: Flags = { stdio: false, demo: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const nextNumber = (): number => {
      const v = argv[++i];
      if (v === undefined || !/^\d+$/.test(v)) throw new Error(`${a} expects a port number`);
      return Number(v);
    };
    const nextValue = (): string => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${a} expects a value`);
      return v;
    };
    switch (a) {
      case "--stdio":
        flags.stdio = true;
        break;
      case "--demo":
        flags.demo = true;
        break;
      case "--host":
        flags.host = nextValue();
        break;
      case "--tcp":
      case "-p":
        flags.tcp = nextNumber();
        break;
      case "--ws":
        flags.ws = nextNumber();
        break;
      case "--token":
        flags.token = nextValue();
        break;
      case "--nats":
        flags.nats = nextValue();
        break;
      case "--nats-nkey":
        flags.natsNkey = nextValue();
        break;
      case "--nats-timeout":
        flags.natsTimeout = nextNumber();
        break;
      case "--devices":
        flags.devices = nextValue()
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        break;
      case "--help":
      case "-h":
        usage();
        break;
      default:
        process.stderr.write(`thermite-9pfs: unknown flag ${a}\n`);
        usage();
    }
  }
  return flags;
};

const main = async (): Promise<void> => {
  const flags = parseArgs(process.argv.slice(2));
  const fail = (msg: string): never => {
    process.stderr.write(`thermite-9pfs: ${msg}\n`);
    return usage();
  };
  if (flags.stdio && (flags.tcp !== undefined || flags.ws !== undefined))
    fail("--stdio cannot be combined with --tcp or --ws");
  if (flags.token !== undefined && flags.ws === undefined) fail("--token requires --ws");
  if (flags.host !== undefined && flags.tcp === undefined && flags.ws === undefined)
    fail("--host requires --tcp or --ws");
  if (flags.natsNkey !== undefined && flags.nats === undefined) fail("--nats-nkey requires --nats");
  if (flags.natsTimeout !== undefined && flags.nats === undefined)
    fail("--nats-timeout requires --nats");
  // With no transport flag, one session runs on stdin/stdout.
  const stdio = flags.stdio || (flags.tcp === undefined && flags.ws === undefined);
  const host = flags.host ?? "127.0.0.1";
  const devices = await buildDeviceTree({
    demo: flags.demo,
    ...(flags.devices !== undefined ? { deviceIds: flags.devices } : {}),
  });
  // The bus as files at /nats, connected once and shared by every session:
  // subscriptions live per open, so the tree itself holds no per-session
  // state beyond what each open file does.
  let nats: Node | undefined;
  if (flags.nats !== undefined) {
    const { connectNats } = await import("./nats-connect.ts");
    const { client } = await connectNats({
      url: flags.nats,
      ...(flags.natsNkey !== undefined ? { nkey: flags.natsNkey } : {}),
    });
    const natsClient: NatsClient = client;
    nats = buildNatsTree(natsClient, { requestTimeoutMs: flags.natsTimeout });
  }
  // The device tree is built once and grafted into a fresh backing store
  // per connection: /devices is this machine as every session sees it,
  // /scratch is a namespace of the session's own.
  const connectionStore = (): MemFs => {
    const store = new MemFs();
    store.graft("devices", devices);
    if (nats !== undefined) store.graft("nats", nats);
    return store;
  };

  if (stdio) {
    const store = connectionStore();
    serveStdio(store.root, { store });
    return;
  }

  if (flags.tcp !== undefined) {
    const listening = await serveTcp({
      host,
      port: flags.tcp,
      root: () => {
        const store = connectionStore();
        return { root: store.root, store };
      },
    });
    process.stderr.write(`thermite-9pfs: listening on tcp://${flags.host}:${listening.port}\n`);
  }
  if (flags.ws !== undefined) {
    const listening = await serveWs({
      host,
      port: flags.ws,
      token: flags.token,
      root: () => {
        const store = connectionStore();
        return { root: store.root, store };
      },
    });
    process.stderr.write(`thermite-9pfs: listening on ws://${flags.host}:${listening.port}/9p\n`);
  }
};

await main();
