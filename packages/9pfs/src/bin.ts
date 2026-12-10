#!/usr/bin/env node
// thermite-9pfs: the devices of this machine as a 9P file system.
//
//   thermite-9pfs --stdio                     one session on stdin/stdout, for virgil
//   thermite-9pfs --tcp 564 [--host A]        serve a listener on TCP
//   thermite-9pfs --ws 5640 [--token TOKEN]   also serve WebSockets on that port
//   with no transport flag, one session runs on stdin/stdout
//   --demo                                    add the labelled demo device
//   --devices cpu-0,cuda-1                      serve only these device ids

import process from "node:process";
import { buildDeviceTree } from "./device.ts";
import { MemFs } from "./fs.ts";
import { serveStdio } from "./stdio.ts";
import { serveTcp } from "./tcp.ts";
import { serveWs } from "./ws.ts";

const usage = (): never => {
  process.stderr.write(
    `usage: thermite-9pfs [--stdio] [--tcp PORT] [--host ADDR] [--ws PORT] [--token TOKEN] [--demo] [--devices ID,ID]\n`,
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
  // With no transport flag, one session runs on stdin/stdout.
  const stdio = flags.stdio || (flags.tcp === undefined && flags.ws === undefined);
  const host = flags.host ?? "127.0.0.1";
  const devices = await buildDeviceTree({
    demo: flags.demo,
    ...(flags.devices !== undefined ? { deviceIds: flags.devices } : {}),
  });
  // The device tree is built once and grafted into a fresh backing store
  // per connection: /devices is this machine as every session sees it,
  // /scratch is a namespace of the session's own.
  const connectionStore = (): MemFs => {
    const store = new MemFs();
    store.graft("devices", devices);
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
