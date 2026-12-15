import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { NatsConnection } from "@nats-io/nats-core";
import { createUser } from "@nats-io/nkeys";
import type * as M from "@thermite/core/machine";
import type * as P from "@thermite/core/plugin";
import {
  buildContainerArgs,
  buildNotebookContainerRunArgs,
  type ContainerExecRunner,
  createCpuDevicePlugin,
  createFractionalAllocationTracker,
  createHostTestWallPlugin,
  createHostWallPlugin,
  createIopubCoalescer,
  createNatsRunnerBus,
  createNotebookBridgeServer,
  createNotebookChunkReassembler,
  createNotebookSupervisor,
  createRunnerWorker,
  createRuntimeProvisioner,
  createWallContainerPlugin,
  DEFAULT_NOTEBOOK_IMAGE,
  encodeNotebookFrames,
  listWorkspaceFilesSafe,
  NOTEBOOK_MAX_NATS_FRAME_BYTES,
  NOTEBOOK_TRUNCATION_NOTICE,
  type NotebookCtrlCommand,
  type NotebookCtrlReply,
  type NotebookIoEnvelope,
  parseRunnerConfig,
  type RunnerDevicePlugin,
  type RunnerNotebookBus,
  spawnInProcessGroup,
  startNotebookEgressProxy,
  sweepOrphanNotebookContainers,
} from "../src/index.ts";

const BRIDGE_PY_PATH = fileURLToPath(new URL("../src/notebooks/bridge.py", import.meta.url));

async function waitFor(fn: () => boolean | Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function createInMemoryRunnerNotebookBus() {
  const ctrlHandlers = new Set<(cmd: NotebookCtrlCommand) => void | Promise<void>>();
  const inHandlers = new Map<string, Set<(env: NotebookIoEnvelope) => void | Promise<void>>>();
  const ctrlReplies: NotebookCtrlReply[] = [];
  const outMessages: Array<{ sessionId: string; envelope: NotebookIoEnvelope }> = [];

  const notebookBus: RunnerNotebookBus = {
    async subscribeCtrl(fn) {
      ctrlHandlers.add(fn);
      return { unsubscribe: () => void ctrlHandlers.delete(fn) };
    },
    async publishCtrlReply(reply) {
      ctrlReplies.push(reply);
    },
    async subscribeIn(sessionId, fn) {
      let set = inHandlers.get(sessionId);
      if (!set) {
        set = new Set();
        inHandlers.set(sessionId, set);
      }
      set.add(fn);
      return { unsubscribe: () => void set.delete(fn) };
    },
    async publishOut(sessionId, envelope) {
      outMessages.push({ sessionId, envelope });
    },
  };

  return {
    notebookBus,
    ctrlReplies,
    outMessages,
    async dispatchCtrl(cmd: NotebookCtrlCommand): Promise<NotebookCtrlReply> {
      const before = ctrlReplies.length;
      for (const h of [...ctrlHandlers]) await h(cmd);
      await waitFor(() => ctrlReplies.length > before);
      const reply = ctrlReplies.find((r) => r.reqId === cmd.reqId);
      assert.ok(reply, `Expected reply for reqId=${cmd.reqId}`);
      return reply;
    },
    async sendIn(sessionId: string, envelope: NotebookIoEnvelope): Promise<void> {
      for (const h of [...(inHandlers.get(sessionId) ?? [])]) {
        await h(envelope);
      }
    },
  };
}

/**
 * Creates a real Python 3 fake `ipykernel`/`jupyter_client`/`zmq` site directory and wrapper binary
 * so tests execute the REAL production `bridge.py` over real Unix domain sockets without requiring
 * external pip packages installed in CI.
 */
async function createFakePythonKernelEnv(baseDir: string): Promise<{
  pythonBin: string;
  envLogPath: string;
  sigintLogPath: string;
}> {
  const siteDir = path.join(baseDir, "fake-site");
  const envLogPath = path.join(baseDir, "kernel-env.json");
  const sigintLogPath = path.join(baseDir, "sigint.log");
  await fs.mkdir(siteDir, { recursive: true });

  await fs.writeFile(path.join(siteDir, "ipykernel.py"), "VERSION = 'test-stub'\n", "utf8");

  await fs.writeFile(
    path.join(siteDir, "zmq.py"),
    `import select

POLLIN = 1
NOBLOCK = 1

class ZMQError(Exception):
    pass

class Poller:
    def __init__(self):
        self._socks = []
    def register(self, sock, flags=POLLIN):
        self._socks.append(sock)
    def poll(self, timeout=50):
        rlist = [s for s in self._socks if not s.closed]
        if not rlist:
            return []
        ready, _, _ = select.select(rlist, [], [], max(0.001, timeout / 1000.0))
        return [(s, POLLIN) for s in ready]
`,
    "utf8",
  );

  await fs.writeFile(
    path.join(siteDir, "jupyter_client.py"),
    `import json
import os
import queue
import signal
import socket
import threading
import time

ENV_LOG = ${JSON.stringify(envLogPath)}
SIGINT_LOG = ${JSON.stringify(sigintLogPath)}

class _FakeSocket:
    def __init__(self):
        self._r, self._w = socket.socketpair()
        self.closed = False
        self._q = queue.Queue()
    def fileno(self):
        return self._r.fileno()
    def push(self, msg):
        if self.closed:
            return
        self._q.put(msg)
        try:
            self._w.send(b"x")
        except OSError:
            pass
    def pop(self):
        try:
            self._r.recv(1)
        except OSError:
            pass
        return self._q.get_nowait()
    def close(self):
        self.closed = True
        for s in (self._r, self._w):
            try:
                s.close()
            except OSError:
                pass

class _Channel:
    def __init__(self, name):
        self.name = name
        self.socket = _FakeSocket()

class _Session:
    def __init__(self, km):
        self.key = b""
        self._km = km
    def send(self, zsock, msg_dict, buffers=None):
        self._km._handle_inbound(zsock, msg_dict, buffers or [])
    def recv(self, zsock, mode=0):
        return ([], zsock.pop())

class _Client:
    def __init__(self, km):
        self._km = km
        self.session = _Session(km)
        self.iopub_channel = _Channel("iopub")
        self.shell_channel = _Channel("shell")
        self.stdin_channel = _Channel("stdin")
        self.control_channel = _Channel("control")
    def start_channels(self):
        pass
    def stop_channels(self):
        for ch in (self.iopub_channel, self.shell_channel, self.stdin_channel, self.control_channel):
            ch.socket.close()
    def wait_for_ready(self, timeout=30):
        return True

class _FakeProc:
    def __init__(self):
        self.pid = os.getpid()

class KernelManager:
    def __init__(self, kernel_name="python3"):
        self.kernel_name = kernel_name
        self.ip = "127.0.0.1"
        self.transport = "tcp"
        self.session = _Session(self)
        self._alive = False
        self._client = None
        self.kernel = _FakeProc()
        self.exec_count = 0
        self._hung_parent = None

    def start_kernel(self, env=None):
        if os.environ.get("FAKE_KERNEL_START_FAIL"):
            raise RuntimeError(os.environ["FAKE_KERNEL_START_FAIL"])
        # Real jupyter_client/connect.py:147 calls key.decode() (UTF-8) when writing the JSON connection file.
        if isinstance(self.session.key, (bytes, bytearray)):
            decoded_key = self.session.key.decode("utf-8")
        else:
            decoded_key = str(self.session.key)
        self._alive = True
        payload = {
            "bridge_pid": os.getpid(),
            "session_key_len": len(decoded_key),
            "passed_has_token": "THERMITE_NB_BRIDGE_TOKEN" in (env or {}),
            "os_has_token": "THERMITE_NB_BRIDGE_TOKEN" in os.environ,
            "http_proxy": (env or {}).get("HTTP_PROXY", ""),
            "hf_hub_offline": (env or {}).get("HF_HUB_OFFLINE", ""),
            "cuda_visible": (env or {}).get("CUDA_VISIBLE_DEVICES", ""),
        }
        with open(ENV_LOG, "w", encoding="utf-8") as fh:
            json.dump(payload, fh)

    def client(self):
        self._client = _Client(self)
        return self._client

    def is_alive(self):
        return self._alive

    def interrupt_kernel(self):
        with open(SIGINT_LOG, "a", encoding="utf-8") as fh:
            fh.write("INTERRUPT_KERNEL\\n")
        if self._hung_parent is not None and self._client is not None:
            parent = self._hung_parent
            self._hung_parent = None
            self._emit("iopub", "status", parent, {"execution_state": "idle"})

    def restart_kernel(self, now=False):
        # Simulate real KernelManager restart window where is_alive() is briefly False (> 50ms poll interval).
        self._alive = False
        time.sleep(0.12)
        self.exec_count = 0
        self._hung_parent = None
        self._alive = True

    def shutdown_kernel(self, now=False):
        self._alive = False

    def _emit(self, channel, msg_type, parent_header, content, buffers=None):
        ch = getattr(self._client, f"{channel}_channel")
        ch.socket.push({
            "header": {"msg_id": f"m-{time.time_ns()}", "msg_type": msg_type, "version": "5.3"},
            "parent_header": parent_header,
            "metadata": {},
            "content": content,
            "buffers": buffers or [],
        })

    def _handle_inbound(self, zsock, msg_dict, buffers):
        header = msg_dict.get("header") or {}
        mtype = header.get("msg_type", "")
        content = msg_dict.get("content") or {}
        if mtype == "execute_request":
            code = content.get("code", "")
            self.exec_count += 1
            self._emit("iopub", "status", header, {"execution_state": "busy"})
            if code == "HANG":
                # Simulate a C/CUDA call ignoring control interrupt_request until SIGINT arrives.
                self._hung_parent = header
                return
            if code == "BINARY":
                self._emit("iopub", "comm_msg", header, {"comm_id": "c1", "data": {"ok": True}}, buffers=[b"\\x00\\x01\\xfe\\xff", *buffers])
            else:
                self._emit("iopub", "stream", header, {"name": "stdout", "text": f"ran:{code}:{self.exec_count}\\n"})
            self._emit("shell", "execute_reply", header, {"status": "ok", "execution_count": self.exec_count})
            self._emit("iopub", "status", header, {"execution_state": "idle"})
        elif mtype == "interrupt_request":
            self._emit("control", "interrupt_reply", header, {"status": "ok"})
`,
    "utf8",
  );

  const wrapperPath = path.join(baseDir, "fake-python3.sh");
  await fs.writeFile(
    wrapperPath,
    `#!/bin/sh\nexport PYTHONPATH=${JSON.stringify(siteDir)}\${PYTHONPATH:+:$PYTHONPATH}\nexec python3 "$@"\n`,
    { mode: 0o755 },
  );
  await fs.chmod(wrapperPath, 0o755);
  return { pythonBin: wrapperPath, envLogPath, sigintLogPath };
}

function createGpuStubDevicePlugin(deviceIds: readonly string[]): {
  plugin: RunnerDevicePlugin;
  tracker: ReturnType<typeof createFractionalAllocationTracker>;
} {
  const tracker = createFractionalAllocationTracker({
    maxMilliPerDevice: 1000,
    minMilliShare: 100,
    allowFractional: true,
  });
  const infos: M.DeviceInfo[] = deviceIds.map((id) => ({
    id,
    kind: "cuda",
    name: `Mock GPU ${id}`,
    memoryBytes: 24 * 1024 ** 3,
    fractionalCapabilities: {
      supported: true,
      modes: ["mps_soft", "unisolated_time_slice"],
      minMilliShare: 100,
    },
  }));
  const plugin: RunnerDevicePlugin = {
    id: "device-cuda-mock",
    version: "1.0.0",
    probe: async () => infos,
    async allocate(ids, jobId, opts) {
      const target = ids.length ? ids : deviceIds;
      const acq = tracker.acquire(
        target,
        jobId,
        { CUDA_VISIBLE_DEVICES: target.map((id) => id.replace(/^cuda:/, "")).join(",") },
        {
          ...(opts?.milliShare !== undefined ? { milliShare: opts.milliShare } : {}),
          ...(opts?.exclusive !== undefined ? { exclusive: opts.exclusive } : {}),
        },
      );
      return {
        deviceIds: acq.deviceIds,
        env: acq.env,
        milliShare: acq.milliShare,
        exclusive: acq.exclusive,
        release: acq.release,
      };
    },
    async checkDrained(ids) {
      return { drained: !tracker.busy(ids) };
    },
    async measure() {
      return { ok: true };
    },
    async telemetry() {
      return infos.map((d) => {
        const snap = tracker.snapshot(d.id);
        return {
          id: d.id,
          drained: snap.activeSlots === 0,
          memoryUsedBytes: snap.activeSlots > 0 ? 4 * 1024 ** 3 : 0,
          memoryFreeBytes: snap.activeSlots > 0 ? 20 * 1024 ** 3 : 24 * 1024 ** 3,
          allocatedMilliShare: snap.allocatedMilli,
          activeSlots: snap.activeSlots,
        };
      });
    },
  };
  return { plugin, tracker };
}

describe("Runner Notebooks M2 — Chunker, Bridge, Egress Proxy, Wall, Bus & Supervisor", () => {
  test("chunker: round-trips >512 KiB out-of-order, truncates >16 MiB, drops bad SHA-256, and evicts stale transfers", () => {
    // 1. Small payload stays unchunked
    const small = encodeNotebookFrames(JSON.stringify({ hello: "world" }));
    assert.equal(small.ok, true);
    assert.equal(small.chunked, false);
    assert.equal(small.frames.length, 1);

    let clock = 1_000;
    const reassembler = createNotebookChunkReassembler({
      ttlMs: 15_000,
      now: () => clock,
    });
    const smallFrame0 = small.frames[0];
    assert.ok(smallFrame0);
    const smallOut = reassembler.push(smallFrame0, "s1");
    assert.equal(smallOut.status, "complete");
    assert.equal(smallOut.chunked, false);

    // 2. Large (> 512 KiB) payload splits into <= 512 KiB frames and reassembles out of order
    const bigText = JSON.stringify({ data: "X".repeat(1_400_000) });
    const big = encodeNotebookFrames(bigText, { transferId: "tx-big-1" });
    assert.equal(big.ok, true);
    assert.equal(big.chunked, true);
    assert.ok(big.frames.length >= 3);
    for (const f of big.frames) {
      assert.ok(
        f.byteLength <= NOTEBOOK_MAX_NATS_FRAME_BYTES,
        `Chunk frame ${f.byteLength} exceeded 512 KiB`,
      );
    }

    const reversed = [...big.frames].reverse();
    let finalBytes: Uint8Array | null = null;
    for (let i = 0; i < reversed.length; i += 1) {
      const frame = reversed[i];
      assert.ok(frame);
      const res = reassembler.push(frame, "s1");
      if (i < reversed.length - 1) {
        assert.equal(res.status, "pending");
      } else {
        assert.equal(res.status, "complete");
        assert.equal(res.chunked, true);
        finalBytes = res.payload;
      }
    }
    assert.ok(finalBytes);
    assert.equal(new TextDecoder().decode(finalBytes), bigText);
    assert.equal(reassembler.stats().bufferedBytes, 0);

    // 3. > 16 MiB payload returns explicit truncation notice
    const huge = encodeNotebookFrames(new Uint8Array(16 * 1024 * 1024 + 1));
    assert.equal(huge.ok, false);
    assert.equal(huge.reason, "exceeds_max_message_bytes");
    assert.equal(huge.notice, NOTEBOOK_TRUNCATION_NOTICE);

    // 4. Bad SHA-256 drops assembled message cleanly
    const corrupt = encodeNotebookFrames("A".repeat(4_000), {
      maxFrameBytes: 1_500,
      transferId: "tx-bad-sha",
    });
    assert.equal(corrupt.ok, true);
    assert.ok(corrupt.frames.length >= 2);
    const corrupt0 = corrupt.frames[0];
    assert.ok(corrupt0);
    const parsed0 = JSON.parse(new TextDecoder().decode(corrupt0)) as {
      dataB64: string;
    };
    parsed0.dataB64 = Buffer.from("CORRUPTED!").toString("base64");
    const badFrame0 = new TextEncoder().encode(JSON.stringify(parsed0));
    const re2 = createNotebookChunkReassembler();
    assert.equal(re2.push(badFrame0, "s2").status, "pending");
    let droppedReason: string | undefined;
    for (let i = 1; i < corrupt.frames.length; i += 1) {
      const cf = corrupt.frames[i];
      assert.ok(cf);
      const r = re2.push(cf, "s2");
      if (r.status === "dropped") droppedReason = r.reason;
    }
    assert.equal(droppedReason, "sha256_mismatch");

    // 5. Stale transfer (>15s TTL) evicted and frees bufferedBytes
    const big0 = big.frames[0];
    assert.ok(big0);
    assert.equal(reassembler.push(big0, "s-stale").status, "pending");
    assert.ok(reassembler.stats().bufferedBytes > 0);
    clock += 16_000;
    assert.equal(reassembler.evictExpired(), 1);
    assert.equal(reassembler.stats().bufferedBytes, 0);
  });

  test("bridge-client: enforces 0700/0660 perms, 32-byte token auth, and \\r / clear_output / <=200 msg/s iopub coalescing", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-nb-bridge-"));
    try {
      const ipcDir = path.join(dir, "ipc");
      const sockPath = path.join(ipcDir, "bridge.sock");
      const token = randomBytes(32).toString("hex");
      const events: Array<{ type: string; msg?: unknown }> = [];

      const srv = await createNotebookBridgeServer({
        socketPath: sockPath,
        authToken: token,
        coalesceWindowMs: 25,
        onEvent: (ev) => events.push(ev),
      });

      try {
        const dirMode = (await fs.stat(ipcDir)).mode & 0o777;
        const sockMode = (await fs.stat(sockPath)).mode & 0o777;
        assert.equal(dirMode, 0o700);
        assert.equal(sockMode, 0o660);

        // Unauthorized client with bad token is rejected and disconnected immediately
        const badSock = net.createConnection(sockPath);
        let badData = "";
        const badClosed = new Promise<void>((resolve) => {
          badSock.on("data", (d) => {
            badData += d.toString("utf8");
          });
          badSock.once("close", () => resolve());
        });
        badSock.write(`${JSON.stringify({ type: "auth", token: "0".repeat(64) })}\n`);
        badSock.write(`${JSON.stringify({ type: "ready", kernel_pid: 999 })}\n`);
        await badClosed;
        assert.equal(badData, "");
        assert.equal(events.length, 0);

        // Valid 32-byte token authenticates and relays messages + binary buffers
        const goodSock = net.createConnection(sockPath);
        let ackLine = "";
        const gotAck = new Promise<void>((resolve) => {
          goodSock.on("data", (d) => {
            ackLine += d.toString("utf8");
            if (ackLine.includes("\n")) resolve();
          });
        });
        goodSock.write(`${JSON.stringify({ type: "auth", token })}\n`);
        await gotAck;
        assert.deepEqual(JSON.parse(ackLine.trim()), { type: "auth_ok" });
        assert.equal(srv.isAuthenticated(), true);

        // Second connection while already authenticated is rejected even with valid token
        const dupSock = net.createConnection(sockPath);
        let dupData = "";
        const dupClosed = new Promise<void>((resolve) => {
          dupSock.on("data", (d) => {
            dupData += d.toString("utf8");
          });
          dupSock.once("close", () => resolve());
        });
        dupSock.write(`${JSON.stringify({ type: "auth", token })}\n`);
        await dupClosed;
        assert.equal(dupData, "");

        // Send tqdm \r progress updates + clear_output + binary buffer message
        const parent = { msg_id: "exec-1" };
        const sendFrame = (obj: Record<string, unknown>) =>
          goodSock.write(`${JSON.stringify(obj)}\n`);
        sendFrame({
          type: "msg",
          channel: "iopub",
          header: { msg_type: "stream" },
          parent_header: parent,
          metadata: {},
          content: { name: "stdout", text: "10%|#   |\r" },
        });
        sendFrame({
          type: "msg",
          channel: "iopub",
          header: { msg_type: "stream" },
          parent_header: parent,
          metadata: {},
          content: { name: "stdout", text: "50%|##  |\r" },
        });
        sendFrame({
          type: "msg",
          channel: "iopub",
          header: { msg_type: "stream" },
          parent_header: parent,
          metadata: {},
          content: { name: "stdout", text: "100%|####|\n" },
        });
        await waitFor(() => events.length >= 1);
        const coalesced = events[0] as { type: "msg"; msg: { content: { text: string } } };
        assert.equal(coalesced.type, "msg");
        assert.equal(coalesced.msg.content.text, "100%|####|\n");

        // Binary buffer preservation
        const rawBin = Buffer.from([0xde, 0xad, 0xbe, 0xef]).toString("base64");
        sendFrame({
          type: "msg",
          channel: "iopub",
          header: { msg_type: "comm_msg" },
          parent_header: parent,
          metadata: {},
          content: { comm_id: "c1" },
          buffers: [rawBin],
        });
        await waitFor(() => events.length >= 2);
        const commEv = events[1] as { type: "msg"; msg: { buffers?: string[] } };
        assert.deepEqual(commEv.msg.buffers, [rawBin]);

        // Disconnect original client and verify token is single-use (replay after disconnect MUST fail!)
        goodSock.destroy();
        await waitFor(() => !srv.isAuthenticated());
        const replaySock = net.createConnection(sockPath);
        let replayData = "";
        const replayClosed = new Promise<boolean>((resolve) => {
          const timer = setTimeout(() => {
            replaySock.destroy();
            resolve(false);
          }, 500);
          timer.unref?.();
          replaySock.on("data", (d) => {
            replayData += d.toString("utf8");
          });
          replaySock.once("close", () => {
            clearTimeout(timer);
            resolve(true);
          });
        });
        replaySock.write(`${JSON.stringify({ type: "auth", token })}\n`);
        assert.equal(
          await replayClosed,
          true,
          "Server MUST close replayed single-use auth connection immediately",
        );
        assert.equal(
          replayData,
          "",
          "Single-use bridge auth token MUST reject replay after disconnect",
        );
        assert.equal(srv.isAuthenticated(), false);
      } finally {
        await srv.close();
      }

      // Direct coalescer flood & 2 MiB-style cell cap + clear_output test
      let fakeNow = 10_000;
      const emitted: Array<{ msgType: string; text?: string; wait?: boolean }> = [];
      const coalescer = createIopubCoalescer({
        windowMs: 50,
        maxMsgsPerSec: 200,
        maxStreamBytesPerExec: 1_024,
        tailBytes: 128,
        now: () => fakeNow,
        onEmit: (m) => {
          emitted.push({
            msgType: String(m.header.msg_type ?? ""),
            text: typeof m.content.text === "string" ? m.content.text : undefined,
            wait: typeof m.content.wait === "boolean" ? m.content.wait : undefined,
          });
        },
      });

      // Immediate clear_output(wait=false) discards unflushed pre-clear noise
      coalescer.push({
        channel: "iopub",
        header: { msg_type: "stream" },
        parent_header: { msg_id: "exec-clear" },
        metadata: {},
        content: { name: "stdout", text: "stale-pre-clear\n" },
      });
      coalescer.push({
        channel: "iopub",
        header: { msg_type: "clear_output" },
        parent_header: { msg_id: "exec-clear" },
        metadata: {},
        content: { wait: false },
      });
      assert.equal(emitted.length, 1);
      assert.equal(emitted[0]?.msgType, "clear_output");

      // Flood 5,000 stream lines (> 1 KiB cap) + 400 display_data messages in the same second
      emitted.length = 0;
      for (let i = 0; i < 5_000; i += 1) {
        coalescer.push({
          channel: "iopub",
          header: { msg_type: "stream" },
          parent_header: { msg_id: "exec-flood" },
          metadata: {},
          content: { name: "stdout", text: `line-${i}\n` },
        });
      }
      for (let i = 0; i < 400; i += 1) {
        coalescer.push({
          channel: "iopub",
          header: { msg_type: "display_data" },
          parent_header: { msg_id: "exec-flood" },
          metadata: {},
          content: { data: { "text/plain": `d-${i}` } },
        });
      }
      coalescer.push({
        channel: "iopub",
        header: { msg_type: "status" },
        parent_header: { msg_id: "exec-flood" },
        metadata: {},
        content: { execution_state: "idle" },
      });
      coalescer.close();

      // Non-critical flood strictly capped at <= 200 msgs/sec (+ critical tail & status: idle!)
      const displayCount = emitted.filter((e) => e.msgType === "display_data").length;
      assert.ok(displayCount <= 200, `Expected display_data <= 200, got ${displayCount}`);
      assert.ok(
        emitted.some((e) => e.text?.includes("omitted") && e.text?.includes("line-4999")),
        "Expected head + truncation marker + tail on cell idle",
      );
      assert.equal(emitted[emitted.length - 1]?.msgType, "status");
      fakeNow += 2_000;
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test("egress-proxy: blocks loopback/RFC1918/metadata/CGNAT/ULA/DNS-rebinding and tunnels allowlisted public targets", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-nb-egress-"));
    // Local echo server standing in for a vetted public upstream via injectable dialTarget
    const upstreamSrv = net.createServer((s) => {
      s.on("data", (d) => s.write(d));
    });
    await new Promise<void>((res) => upstreamSrv.listen(0, "127.0.0.1", res));
    const upstreamPort = (upstreamSrv.address() as net.AddressInfo).port;

    const ip4 = (a: number, b: number, c: number, d: number) => [a, b, c, d].join(".");
    const pubExample = ip4(93, 184, 216, 34);
    const imdsIp = ip4(169, 254, 169, 254);
    const cgnatIp = ip4(100, 64, 0, 1);
    const priv10Ip = ip4(10, 0, 0, 5);
    const priv192Ip = ip4(192, 168, 1, 10);

    const sockPath = path.join(dir, "egress", "egress.sock");
    const blockedEvents: Array<{ host: string; reason: string }> = [];
    const proxy = await startNotebookEgressProxy({
      socketPath: sockPath,
      allowedDomains: ["pypi.org", "*.pythonhosted.org"],
      resolveHost: async (host) => {
        if (host === "pypi.org" || host === "files.pythonhosted.org") {
          return [{ address: pubExample, family: 4 }];
        }
        if (host === "rebind.pythonhosted.org") {
          return [{ address: imdsIp, family: 4 }];
        }
        if (host === "cgnat.pythonhosted.org") {
          return [{ address: cgnatIp, family: 4 }];
        }
        if (host === "ula.pythonhosted.org") {
          return [{ address: "fd00::1", family: 6 }];
        }
        return [{ address: "127.0.0.1", family: 4 }];
      },
      dialTarget: ({ ip }) => {
        // Double-check proxy only ever dials vetted public IP!
        assert.equal(ip, pubExample);
        return net.connect({ host: "127.0.0.1", port: upstreamPort });
      },
      onBlocked: (info) => blockedEvents.push({ host: info.host, reason: info.reason }),
    });

    const sendRaw = async (req: string): Promise<string> =>
      new Promise((resolve, reject) => {
        const s = net.createConnection(sockPath);
        let out = "";
        s.on("error", reject);
        s.on("data", (d) => {
          out += d.toString("utf8");
        });
        s.once("end", () => resolve(out));
        s.write(req);
      });

    try {
      // Blocked SSRF & disallowed targets
      const blockedTargets = [
        "CONNECT 127.0.0.1:8800 HTTP/1.1\r\nHost: 127.0.0.1:8800\r\n\r\n",
        "CONNECT localhost:8800 HTTP/1.1\r\nHost: localhost:8800\r\n\r\n",
        `CONNECT ${priv10Ip}:443 HTTP/1.1\r\nHost: ${priv10Ip}:443\r\n\r\n`,
        `CONNECT ${priv192Ip}:443 HTTP/1.1\r\nHost: ${priv192Ip}:443\r\n\r\n`,
        `CONNECT ${imdsIp}:80 HTTP/1.1\r\nHost: ${imdsIp}:80\r\n\r\n`,
        `CONNECT ${cgnatIp}:443 HTTP/1.1\r\nHost: ${cgnatIp}:443\r\n\r\n`,
        "CONNECT [::1]:443 HTTP/1.1\r\nHost: [::1]:443\r\n\r\n",
        "CONNECT [fd00::1]:443 HTTP/1.1\r\nHost: [fd00::1]:443\r\n\r\n",
        "CONNECT rebind.pythonhosted.org:443 HTTP/1.1\r\nHost: rebind.pythonhosted.org:443\r\n\r\n",
        "CONNECT cgnat.pythonhosted.org:443 HTTP/1.1\r\nHost: cgnat.pythonhosted.org:443\r\n\r\n",
        "CONNECT ula.pythonhosted.org:443 HTTP/1.1\r\nHost: ula.pythonhosted.org:443\r\n\r\n",
        "CONNECT evil.example.com:443 HTTP/1.1\r\nHost: evil.example.com:443\r\n\r\n",
        `GET http://${imdsIp}/latest/meta-data/ HTTP/1.1\r\nHost: ${imdsIp}\r\n\r\n`,
      ];
      for (const req of blockedTargets) {
        const res = await sendRaw(req);
        assert.match(res, /^HTTP\/1\.1 403 Forbidden/, `Expected 403 for: ${req.split("\r\n")[0]}`);
      }
      assert.equal(blockedEvents.length, blockedTargets.length);

      // Allowed public domain tunnels through cleanly
      const tunneled = await new Promise<string>((resolve, reject) => {
        const s = net.createConnection(sockPath);
        let buf = "";
        let established = false;
        s.on("error", reject);
        s.on("data", (d) => {
          buf += d.toString("utf8");
          if (!established && buf.includes("\r\n\r\n")) {
            established = true;
            assert.match(buf, /^HTTP\/1\.1 200 Connection Established/);
            buf = "";
            s.write("PING_OVER_TUNNEL");
          } else if (established && buf.includes("PING_OVER_TUNNEL")) {
            s.destroy();
            resolve(buf);
          }
        });
        s.write(
          "CONNECT files.pythonhosted.org:443 HTTP/1.1\r\nHost: files.pythonhosted.org:443\r\n\r\n",
        );
      });
      assert.equal(tunneled, "PING_OVER_TUNNEL");
    } finally {
      await proxy.close();
      await new Promise<void>((res) => upstreamSrv.close(() => res()));
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test("WallContainer validates SAFE_NOTEBOOK_WORKSPACE_VOLUME_RE, confines bridge/egress symlinks inside workRoot, keeps --network=none, and sweeps orphan containers", async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-nb-wall-"));
    const workRoot = path.join(base, "work");
    const outsideDir = path.join(base, "outside");
    const ipcDir = path.join(workRoot, "nb", "s1", "ipc");
    const egressDir = path.join(workRoot, "nb", "s1", "egress");
    const scratchDir = path.join(workRoot, "nb", "s1", "scratch");
    const workspaceDir = path.join(workRoot, "nb", "s1", "workspace");
    await Promise.all([
      fs.mkdir(outsideDir, { recursive: true }),
      fs.mkdir(ipcDir, { recursive: true }),
      fs.mkdir(egressDir, { recursive: true }),
      fs.mkdir(scratchDir, { recursive: true }),
      fs.mkdir(workspaceDir, { recursive: true }),
    ]);

    const egressSockPath = path.join(egressDir, "egress.sock");
    const dummySrv = net.createServer();
    await new Promise<void>((res) => dummySrv.listen(egressSockPath, res));

    const escapeLinkDir = path.join(workRoot, "nb", "s1", "evil-ipc");
    await fs.symlink(outsideDir, escapeLinkDir);
    const plainFile = path.join(egressDir, "not-a-sock.txt");
    await fs.writeFile(plainFile, "nope", "utf8");

    try {
      const validSpec: P.ZoneSpec = {
        runId: "nb-1",
        laneId: "s1",
        workspaceDir,
        scratchDir,
        bridgeSocketMount: { hostDir: ipcDir, containerPath: "/run/thermite-nb" },
        workspaceVolume: {
          volumeName: "thermite-nbws-nb1-abcdef012345",
          containerPath: "/workspace",
        },
        egressProxySocket: {
          hostPath: egressSockPath,
          containerPath: "/run/thermite-nb/egress.sock",
        },
        limits: { memoryMb: 1024, diskMb: 1024 },
      };

      const args = buildNotebookContainerRunArgs(
        validSpec,
        ["python3", "/opt/thermite-nb/bridge.py"],
        {
          engine: "podman",
          image: "python:3.12-slim",
          containerName: "thermite-nb-test-1",
          workRoot,
          labels: {
            "thermite.managed": "true",
            "thermite.kind": "notebook_kernel",
            "thermite.boot_id": "boot-a",
          },
        },
      );

      // --network=none MUST ALWAYS be present even with egressProxySocket mounted!
      assert.ok(args.includes("--network=none"), "WallContainer MUST keep --network=none");
      assert.ok(args.includes("thermite-nbws-nb1-abcdef012345:/workspace:rw"));
      assert.equal(args.includes(`${workspaceDir}:/workspace:rw`), false);
      assert.ok(args.includes(`${await fs.realpath(ipcDir)}:/run/thermite-nb:rw`));
      assert.ok(
        args.includes(`${await fs.realpath(egressSockPath)}:/run/thermite-nb/egress.sock:rw`),
      );
      assert.ok(args.includes("thermite.kind=notebook_kernel"));

      // Invalid workspace volume names fail closed
      for (const badVol of [
        "thermite-art-model1",
        "thermite-bcache-run1",
        "thermite-nbws-../escape",
        "arbitrary-volume",
      ]) {
        assert.throws(() =>
          buildContainerArgs(
            { ...validSpec, workspaceVolume: { volumeName: badVol, containerPath: "/workspace" } },
            ["true"],
            { engine: "podman", image: "alpine", containerName: "c1", workRoot },
          ),
        );
      }

      // Non-/workspace target fails closed
      assert.throws(() =>
        buildContainerArgs(
          {
            ...validSpec,
            workspaceVolume: { volumeName: "thermite-nbws-ok1", containerPath: "/etc" },
          },
          ["true"],
          { engine: "podman", image: "alpine", containerName: "c1", workRoot },
        ),
      );

      // Bridge socket symlink escape & outside-workRoot paths fail closed
      assert.throws(() =>
        buildContainerArgs(
          {
            ...validSpec,
            bridgeSocketMount: { hostDir: escapeLinkDir, containerPath: "/run/thermite-nb" },
          },
          ["true"],
          { engine: "podman", image: "alpine", containerName: "c1", workRoot },
        ),
      );
      assert.throws(() =>
        buildContainerArgs(
          {
            ...validSpec,
            bridgeSocketMount: { hostDir: outsideDir, containerPath: "/run/thermite-nb" },
          },
          ["true"],
          { engine: "podman", image: "alpine", containerName: "c1", workRoot },
        ),
      );
      // Regular file instead of Unix socket for egressProxySocket fails closed
      assert.throws(() =>
        buildContainerArgs(
          {
            ...validSpec,
            egressProxySocket: {
              hostPath: plainFile,
              containerPath: "/run/thermite-nb/egress.sock",
            },
          },
          ["true"],
          { engine: "podman", image: "alpine", containerName: "c1", workRoot },
        ),
      );

      // WallHost selfTest remains honest (boundary: "app", unisolated_host probes)
      const hostWall = createHostWallPlugin({ workRoot });
      const hostReport = await hostWall.selfTest({
        secretFile: path.join(outsideDir, "s"),
        stateDir: outsideDir,
        siblingDir: outsideDir,
        blockedTcp: [{ host: "127.0.0.1", port: 8800 }],
      });
      assert.equal(hostReport.boundary, "app");
      assert.equal(hostReport.probes.network_egress, "unisolated_host");

      // WallHost detached.interrupt MUST refuse pid <= 1, process.pid, and process.ppid
      const pidZone = await hostWall.createZone({
        runId: "nb-pid-guard",
        laneId: "s-pid",
        workspaceDir,
        scratchDir,
        limits: { memoryMb: 256, diskMb: 256 },
      });
      try {
        assert.ok(pidZone.startDetached);
        const child = await pidZone.startDetached([
          process.execPath,
          "-e",
          "process.on('SIGINT', () => {}); setInterval(() => {}, 1000);",
        ]);
        let selfGotSigint = false;
        const onSelfSigint = () => {
          selfGotSigint = true;
        };
        process.on("SIGINT", onSelfSigint);
        try {
          await child.interrupt?.(process.pid);
          await child.interrupt?.(1);
          await child.interrupt?.(0);
          await child.interrupt?.(-1);
          await new Promise((r) => setTimeout(r, 30));
          assert.equal(
            selfGotSigint,
            false,
            "detached.interrupt MUST NOT send SIGINT to process.pid",
          );
        } finally {
          process.off("SIGINT", onSelfSigint);
          await child.stop(200);
        }
      } finally {
        await pidZone.destroy();
      }

      // Orphan notebook_kernel container sweep removes prior bootId containers WITHOUT -v (preserving volumes)
      const cmds: string[][] = [];
      const mockExec: ContainerExecRunner = async (argv) => {
        cmds.push([...argv]);
        if (argv[1] === "ps") {
          return {
            exitCode: 0,
            signal: null,
            stdout: "cid-old\ncid-current\n",
            stderr: "",
            timedOut: false,
            cancelled: false,
          };
        }
        if (argv[1] === "inspect") {
          return {
            exitCode: 0,
            signal: null,
            stdout: JSON.stringify([
              { Id: "cid-old", Config: { Labels: { "thermite.boot_id": "boot-old" } } },
              { Id: "cid-current", Config: { Labels: { "thermite.boot_id": "boot-now" } } },
            ]),
            stderr: "",
            timedOut: false,
            cancelled: false,
          };
        }
        return {
          exitCode: 0,
          signal: null,
          stdout: "",
          stderr: "",
          timedOut: false,
          cancelled: false,
        };
      };
      const swept = await sweepOrphanNotebookContainers({
        engine: "podman",
        currentBootId: "boot-now",
        execRunner: mockExec,
      });
      assert.deepEqual(swept.swept, ["cid-old"]);
      const rmCmd = cmds.find((c) => c[1] === "rm");
      assert.deepEqual(rmCmd, ["podman", "rm", "-f", "cid-old"]);
      assert.equal(rmCmd?.includes("-v"), false, "Orphan sweep MUST NOT pass -v");
    } finally {
      await new Promise<void>((res) => dummySrv.close(() => res()));
      await fs.rm(base, { recursive: true, force: true });
    }
  });

  test("parseRunnerConfig & worker heartbeat advertise notebooksSupported and allowNotebookEgress", async () => {
    const defaultCfg = parseRunnerConfig(
      JSON.stringify({
        machineId: "m_nb_1",
        controlUrl: "http://127.0.0.1:8800",
        natsUrl: "nats://127.0.0.1:4222",
      }),
      "/tmp/runner.json",
    );
    assert.equal(defaultCfg.allowNotebookEgress, false);

    const customCfg = parseRunnerConfig(
      JSON.stringify({
        machineId: "m_nb_2",
        controlUrl: "http://127.0.0.1:8800",
        natsUrl: "nats://127.0.0.1:4222",
        allowNotebookEgress: true,
        allowedNotebookEgressDomains: ["PyPI.org.", "*.pythonhosted.org"],
        defaultNotebookImage: "pytorch/pytorch:2.5-cuda12.4",
        notebookPythonBin: "/opt/venv/bin/python3",
      }),
      "/tmp/runner.json",
    );
    assert.equal(customCfg.allowNotebookEgress, true);
    assert.deepEqual(customCfg.allowedNotebookEgressDomains, ["pypi.org", "*.pythonhosted.org"]);
    assert.equal(customCfg.defaultNotebookImage, "pytorch/pytorch:2.5-cuda12.4");
    assert.equal(customCfg.notebookPythonBin, "/opt/venv/bin/python3");

    assert.throws(() =>
      parseRunnerConfig(
        JSON.stringify({
          machineId: "m_bad",
          controlUrl: "http://127.0.0.1:8800",
          natsUrl: "nats://127.0.0.1:4222",
          allowNotebookEgress: "yes",
        }),
        "/tmp/runner.json",
      ),
    );

    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-nb-worker-"));
    try {
      const heartbeats: Array<{ runtimeCapabilities?: M.MachineRuntimeCapabilities }> = [];
      const worker = createRunnerWorker({
        machineId: "m_nb_hb",
        workRoot: dir,
        wall: createHostTestWallPlugin({ workRoot: dir }),
        devicePlugins: [createCpuDevicePlugin()],
        runtimePolicy: { allowNotebookEgress: true },
        bus: {
          transport: "memory",
          pullJob: async () => null,
          publishJobResult: async () => {},
          publishLive: async () => {},
          publishHeartbeat: async (hb) => {
            heartbeats.push(hb);
          },
          subscribeCancel: async () => ({ unsubscribe: () => {} }),
          close: async () => {},
        },
      });
      const hb = await worker.emitHeartbeat();
      assert.equal(hb.runtimeCapabilities?.notebooksSupported, true);
      assert.equal(hb.runtimeCapabilities?.allowNotebookEgress, true);
      assert.equal(heartbeats.length, 1);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test("nats.ts RunnerBus.notebookBus chunks >512 KiB frames and reassembles ctrl & session IO on t.machine.<m>.nb.*", async () => {
    const subs = new Map<
      string,
      {
        push(data: Uint8Array): void;
        close(): void;
      }
    >();
    const published: Array<{ subject: string; data: Uint8Array }> = [];

    const fakeNc = {
      options: { inboxPrefix: "_INBOX.m.m_nats_nb" },
      isClosed: () => false,
      publish(subject: string, data: Uint8Array) {
        published.push({ subject, data });
      },
      subscribe(subject: string) {
        const queue: Array<{ data: Uint8Array }> = [];
        let waiter: (() => void) | null = null;
        let done = false;
        subs.set(subject, {
          push(data) {
            queue.push({ data });
            waiter?.();
            waiter = null;
          },
          close() {
            done = true;
            waiter?.();
            waiter = null;
          },
        });
        return {
          unsubscribe() {
            done = true;
            waiter?.();
            waiter = null;
          },
          async *[Symbol.asyncIterator]() {
            while (!done || queue.length > 0) {
              const nextItem = queue.shift();
              if (nextItem) {
                yield nextItem;
              } else {
                await new Promise<void>((r) => {
                  waiter = r;
                });
              }
            }
          },
        };
      },
      async drain() {},
      async close() {},
    } as unknown as NatsConnection;

    const kp = createUser();
    const seed = new TextDecoder().decode(kp.getSeed());
    const bus = await createNatsRunnerBus({
      machineId: "m_nats_nb",
      natsUrl: "nats://127.0.0.1:4222",
      seed,
      tlsConnect: async () => fakeNc,
    });
    try {
      assert.ok(bus.notebookBus, "RunnerBus must expose notebookBus");
      const gotCtrl: NotebookCtrlCommand[] = [];
      const gotIn: NotebookIoEnvelope[] = [];
      const u1 = await bus.notebookBus.subscribeCtrl((c) => void gotCtrl.push(c));
      const u2 = await bus.notebookBus.subscribeIn("sid-1", (e) => void gotIn.push(e));

      const ctrlSub = subs.get("t.machine.m_nats_nb.nb.ctrl");
      const inSub = subs.get("t.machine.m_nats_nb.nb.sid-1.in");
      assert.ok(ctrlSub && inSub);

      ctrlSub.push(
        new TextEncoder().encode(JSON.stringify({ reqId: "r1", type: "session.reconcile" })),
      );
      await waitFor(() => gotCtrl.length === 1);
      assert.equal(gotCtrl[0]?.type, "session.reconcile");

      // Chunked > 512 KiB inbound message reassembled transparently
      const bigIn: NotebookIoEnvelope = {
        v: 1,
        kind: "jupyter",
        sessionId: "sid-1",
        channel: "shell",
        header: { msg_id: "m1", msg_type: "execute_request" },
        parent_header: {},
        metadata: {},
        content: { code: `x = '${"A".repeat(700_000)}'` },
      };
      const encIn = encodeNotebookFrames(JSON.stringify(bigIn));
      assert.equal(encIn.ok, true);
      assert.ok(encIn.frames.length >= 2);
      for (const f of encIn.frames) inSub.push(f);
      await waitFor(() => gotIn.length === 1);
      assert.equal(gotIn[0]?.kind, "jupyter");

      // Chunked > 512 KiB outbound message publishes <= 512 KiB frames on .out
      await bus.notebookBus.publishOut("sid-1", bigIn);
      const outFrames = published.filter((p) => p.subject === "t.machine.m_nats_nb.nb.sid-1.out");
      assert.ok(outFrames.length >= 2);
      for (const f of outFrames) {
        assert.ok(f.data.byteLength <= NOTEBOOK_MAX_NATS_FRAME_BYTES);
      }

      // Ctrl reply publishes to t.machine.m_nats_nb.nb.ctrl.reply
      await bus.notebookBus.publishCtrlReply({ reqId: "r1", ok: true, sessions: [] });
      assert.ok(published.some((p) => p.subject === "t.machine.m_nats_nb.nb.ctrl.reply"));

      await (typeof u1 === "function" ? u1() : u1.unsubscribe());
      await (typeof u2 === "function" ? u2() : u2.unsubscribe());
    } finally {
      await bus.close();
    }
  });

  test("bridge.py compiles cleanly with Python 3 py_compile", async () => {
    const res = await spawnInProcessGroup(["python3", "-m", "py_compile", BRIDGE_PY_PATH], {
      timeoutMs: 10_000,
    });
    assert.equal(res.exitCode, 0, `py_compile failed: ${res.stderr || res.stdout}`);
    await fs.rm(path.join(path.dirname(BRIDGE_PY_PATH), "__pycache__"), {
      recursive: true,
      force: true,
    });
  });

  test("supervisor: full lifecycle with real bridge.py (preflight KERNEL_SPEC_MISSING, token scrub, execute, binary buffers, interrupt SIGINT fallback, restart, files_list symlink defense, attachRun revoke, mounts release, device leases, reconcile, idle reap, reset_workspace)", async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-nb-sup-"));
    const workRoot = path.join(base, "work");
    const outsideDir = path.join(base, "outside-secret");
    await fs.mkdir(workRoot, { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });
    await fs.writeFile(path.join(outsideDir, "secret.txt"), "DO_NOT_LEAK", "utf8");

    try {
      // 1. Preflight KERNEL_SPEC_MISSING with a python binary lacking ipykernel
      const missingPy = path.join(base, "missing-py.sh");
      await fs.writeFile(missingPy, "#!/bin/sh\necho missing:ipykernel >&2\nexit 42\n", {
        mode: 0o755,
      });
      await fs.chmod(missingPy, 0o755);

      const { plugin: gpuPlugin, tracker } = createGpuStubDevicePlugin(["cuda:0"]);
      const memBus = createInMemoryRunnerNotebookBus();
      const missingWall = createHostTestWallPlugin({ workRoot });
      const missingSup = createNotebookSupervisor({
        machineId: "m_sup_1",
        bootId: "boot-1",
        wall: missingWall,
        workRoot,
        devicePlugins: [gpuPlugin],
        provisioner: createRuntimeProvisioner({ workRoot, wallBoundary: "app" }),
        notebookBus: memBus.notebookBus,
        runtimePolicy: { notebookPythonBin: missingPy, allowNotebookEgress: false },
      });
      await missingSup.start();
      try {
        const missReply = await memBus.dispatchCtrl({
          reqId: "req-miss",
          type: "session.start",
          sessionId: "sess-miss",
          notebookId: "nb-miss",
          deviceIds: ["cuda:0"],
          milliShare: 1000,
          networkMode: "none",
          workspaceMode: "ephemeral",
          idleTimeoutSec: 1800,
        });
        assert.equal(missReply.ok, false);
        assert.equal(missReply.errorCode, "KERNEL_SPEC_MISSING");
        // Device lease MUST be released on preflight failure!
        assert.equal(tracker.busy(["cuda:0"]), false);
        assert.equal(missingSup.hasIdleWatchdogTimer(), false);

        // Egress denied when allowNotebookEgress === false
        const egressDenied = await memBus.dispatchCtrl({
          reqId: "req-egress-denied",
          type: "session.start",
          sessionId: "sess-egress",
          notebookId: "nb-egress",
          deviceIds: ["cuda:0"],
          milliShare: 1000,
          networkMode: "egress",
          workspaceMode: "ephemeral",
          idleTimeoutSec: 1800,
        });
        assert.equal(egressDenied.ok, false);
        assert.equal(egressDenied.errorCode, "EGRESS_DENIED");
      } finally {
        await missingSup.stop();
      }

      // 2. Full lifecycle with real bridge.py + fake python3 site
      const { pythonBin, envLogPath, sigintLogPath } = await createFakePythonKernelEnv(base);
      const bus2 = createInMemoryRunnerNotebookBus();
      const { plugin: gpu2, tracker: tracker2 } = createGpuStubDevicePlugin(["cuda:0"]);
      let clockMs = 1_000_000;
      const revokedTokens: string[] = [];
      let preparedReleased = 0;
      let preparedCount = 0;

      const baseProvisioner = createRuntimeProvisioner({ workRoot, wallBoundary: "app" });
      const wrappedProvisioner = {
        ...baseProvisioner,
        async prepare(input: Parameters<typeof baseProvisioner.prepare>[0]) {
          assert.ok(input.jobId.startsWith("nb:"));
          preparedCount += 1;
          return {
            cacheHit: true,
            mounts: [],
            env: { MODEL_DIR: "/models/llama" },
            tmpfsMb: 512,
            tmpfsExec: false,
            maxProcs: 1024,
            release: async () => {
              preparedReleased += 1;
            },
          };
        },
      };

      const sup = createNotebookSupervisor({
        machineId: "m_sup_2",
        bootId: "boot-2",
        wall: createHostTestWallPlugin({ workRoot }),
        workRoot,
        devicePlugins: [gpu2],
        provisioner: wrappedProvisioner,
        notebookBus: bus2.notebookBus,
        runtimePolicy: {
          notebookPythonBin: pythonBin,
          allowNotebookEgress: true,
          allowedNotebookEgressDomains: ["pypi.org"],
        },
        fetchCommit: async ({ targetDir }) => {
          await fs.mkdir(targetDir, { recursive: true });
          await fs.writeFile(path.join(targetDir, "champion.py"), "print('champ')\n", "utf8");
          return { commitSha: "a".repeat(40) };
        },
        onGitTokenRevoked: ({ jobToken }) => {
          revokedTokens.push(jobToken);
        },
        interruptFallbackMs: 80,
        idleCheckIntervalMs: 25,
        telemetryIntervalMs: 60_000,
        now: () => clockMs,
      });

      await sup.start();
      try {
        // Start session with persistent workspace, attachRun, mounts, and opt-in egress
        const startReply = await bus2.dispatchCtrl({
          reqId: "req-start-1",
          type: "session.start",
          sessionId: "sess-1",
          notebookId: "nb-alpha",
          kernelSpec: "python3",
          deviceIds: ["cuda:0"],
          milliShare: 1000,
          exclusive: true,
          networkMode: "egress",
          workspaceMode: "persistent",
          idleTimeoutSec: 60,
          attachRun: {
            runId: "run-42",
            repoId: "repo-42",
            repoUrl: "http://127.0.0.1:8800/git/run-42",
            commitRef: "a".repeat(40),
            jobToken: "thm_git_v2.secret_test_tok",
          },
          mounts: [{ artifact: "llama-8b", target: "/models/llama" }],
        });
        assert.equal(startReply.ok, true, `start failed: ${startReply.error}`);
        assert.equal(startReply.state, "idle");
        assert.equal(startReply.bootId, "boot-2");
        assert.equal(tracker2.busy(["cuda:0"]), true);
        assert.deepEqual(revokedTokens, ["thm_git_v2.secret_test_tok"]);
        assert.equal(preparedCount, 1);
        assert.equal(sup.hasIdleWatchdogTimer(), true);

        // Verify bridge.py IMMEDIATELY scrubbed THERMITE_NB_BRIDGE_TOKEN before spawning kernel,
        // and configured HTTP_PROXY for egress + HF_HUB_OFFLINE=1 + CUDA_VISIBLE_DEVICES!
        const kernelEnv = JSON.parse(await fs.readFile(envLogPath, "utf8")) as {
          bridge_pid: number;
          passed_has_token: boolean;
          os_has_token: boolean;
          http_proxy: string;
          hf_hub_offline: string;
          cuda_visible: string;
        };
        assert.equal(kernelEnv.passed_has_token, false, "THERMITE_NB_BRIDGE_TOKEN leaked in env");
        assert.equal(
          kernelEnv.os_has_token,
          false,
          "THERMITE_NB_BRIDGE_TOKEN remained in os.environ",
        );
        assert.match(kernelEnv.http_proxy, /^http:\/\/127\.0\.0\.1:\d+$/);
        assert.equal(kernelEnv.hf_hub_offline, "1");
        assert.equal(kernelEnv.cuda_visible, "0");

        // Concurrent exclusive session on same GPU returns RUNNER_BUSY
        const busyReply = await bus2.dispatchCtrl({
          reqId: "req-busy",
          type: "session.start",
          sessionId: "sess-conflict",
          notebookId: "nb-other",
          deviceIds: ["cuda:0"],
          milliShare: 1000,
          exclusive: true,
          networkMode: "none",
          workspaceMode: "ephemeral",
          idleTimeoutSec: 1800,
        });
        assert.equal(busyReply.ok, false);
        assert.equal(busyReply.errorCode, "RUNNER_BUSY");

        // Execute code cell -> receive stdout stream + execute_reply + idle status
        await bus2.sendIn("sess-1", {
          v: 1,
          kind: "jupyter",
          sessionId: "sess-1",
          channel: "shell",
          header: { msg_id: "ex-1", msg_type: "execute_request", version: "5.3" },
          parent_header: {},
          metadata: {},
          content: { code: "print(2+2)" },
        });
        await waitFor(() =>
          bus2.outMessages.some(
            (m) =>
              m.envelope.kind === "jupyter" &&
              m.envelope.channel === "shell" &&
              m.envelope.header.msg_type === "execute_reply",
          ),
        );
        const streamMsg = bus2.outMessages.find(
          (m) =>
            m.envelope.kind === "jupyter" &&
            m.envelope.channel === "iopub" &&
            m.envelope.header.msg_type === "stream",
        );
        assert.ok(streamMsg && streamMsg.envelope.kind === "jupyter");
        assert.equal(streamMsg.envelope.content.text, "ran:print(2+2):1\n");

        // Binary buffer round-trip through bridge.py -> bridge-client -> notebookBus
        const inBin = Buffer.from([1, 2, 3, 4]).toString("base64");
        await bus2.sendIn("sess-1", {
          v: 1,
          kind: "jupyter",
          sessionId: "sess-1",
          channel: "shell",
          header: { msg_id: "ex-bin", msg_type: "execute_request", version: "5.3" },
          parent_header: {},
          metadata: {},
          content: { code: "BINARY" },
          buffersB64: [inBin],
        });
        await waitFor(() =>
          bus2.outMessages.some(
            (m) => m.envelope.kind === "jupyter" && m.envelope.header.msg_type === "comm_msg",
          ),
        );
        const commOut = bus2.outMessages.find(
          (m) => m.envelope.kind === "jupyter" && m.envelope.header.msg_type === "comm_msg",
        );
        assert.ok(commOut && commOut.envelope.kind === "jupyter");
        assert.deepEqual(commOut.envelope.buffersB64, [
          Buffer.from([0x00, 0x01, 0xfe, 0xff]).toString("base64"),
          inBin,
        ]);

        // Interrupt hung execution -> control interrupt_request + OS SIGINT fallback transitions to idle
        // WITHOUT crashing bridge.py with KeyboardInterrupt!
        await bus2.sendIn("sess-1", {
          v: 1,
          kind: "jupyter",
          sessionId: "sess-1",
          channel: "shell",
          header: { msg_id: "ex-hang", msg_type: "execute_request", version: "5.3" },
          parent_header: {},
          metadata: {},
          content: { code: "HANG" },
        });
        await waitFor(() =>
          bus2.outMessages.some(
            (m) =>
              m.envelope.kind === "jupyter" &&
              m.envelope.parent_header.msg_id === "ex-hang" &&
              m.envelope.header.msg_type === "status" &&
              m.envelope.content.execution_state === "busy",
          ),
        );
        // Send real OS SIGINT directly to bridge.py (simulating --wall host -pgid SIGINT or container SIGINT)
        process.kill(kernelEnv.bridge_pid, "SIGINT");
        await waitFor(() =>
          bus2.outMessages.some(
            (m) =>
              m.envelope.kind === "jupyter" &&
              m.envelope.parent_header.msg_id === "ex-hang" &&
              m.envelope.header.msg_type === "status" &&
              m.envelope.content.execution_state === "idle",
          ),
        );
        const intReply = await bus2.dispatchCtrl({
          reqId: "req-int",
          type: "session.interrupt",
          sessionId: "sess-1",
        });
        assert.equal(intReply.ok, true);
        const sigLog = await fs.readFile(sigintLogPath, "utf8");
        assert.match(sigLog, /INTERRUPT_KERNEL/);

        // Verify bridge.py survived OS SIGINT cleanly (subsequent execute still works!)
        await bus2.sendIn("sess-1", {
          v: 1,
          kind: "jupyter",
          sessionId: "sess-1",
          channel: "shell",
          header: { msg_id: "ex-post-int", msg_type: "execute_request", version: "5.3" },
          parent_header: {},
          metadata: {},
          content: { code: "after_sigint" },
        });
        await waitFor(() =>
          bus2.outMessages.some(
            (m) =>
              m.envelope.kind === "jupyter" &&
              m.envelope.parent_header.msg_id === "ex-post-int" &&
              m.envelope.channel === "shell" &&
              m.envelope.header.msg_type === "execute_reply",
          ),
        );

        // Restart kernel in place (with >100ms is_alive()=False gap; must NOT trigger kernel_died!)
        const hostWsDir = path.join(workRoot, "nb-workspaces", "nb-alpha");
        await fs.writeFile(path.join(hostWsDir, "keep.txt"), "persist-me", "utf8");
        await fs.mkdir(path.join(hostWsDir, "a/b/c/d/e"), { recursive: true });
        await fs.writeFile(path.join(hostWsDir, "a/b/c/d/e/too-deep.txt"), "deep", "utf8");
        await fs.symlink(
          path.join(outsideDir, "secret.txt"),
          path.join(hostWsDir, "leak-link.txt"),
        );
        await fs.symlink(outsideDir, path.join(hostWsDir, "leak-dir"));

        const restartReply = await bus2.dispatchCtrl({
          reqId: "req-restart",
          type: "session.restart",
          sessionId: "sess-1",
        });
        assert.equal(restartReply.ok, true, `restart failed: ${restartReply.error}`);
        assert.equal(restartReply.state, "idle");
        assert.equal(tracker2.busy(["cuda:0"]), true);
        assert.equal(await fs.readFile(path.join(hostWsDir, "keep.txt"), "utf8"), "persist-me");
        assert.equal(
          bus2.outMessages.some((m) => m.envelope.kind === "session.stopped"),
          false,
          "restart MUST NOT emit session.stopped during brief is_alive()=False window",
        );

        // files_list handles Control's default "/workspace" and "/workspace/<subpath>", excludes symlinks,
        // respects maxDepth <= 4, and rejects "/workspace/../escape"
        const filesReply = await bus2.dispatchCtrl({
          reqId: "req-files",
          type: "session.files_list",
          sessionId: "sess-1",
          path: "/workspace",
        });
        assert.equal(filesReply.ok, true, `files_list('/workspace') failed: ${filesReply.error}`);
        const paths = (filesReply.files ?? []).map((f) => f.path);
        assert.ok(paths.includes("keep.txt"));
        assert.equal(
          paths.some((p) => p.includes("leak-link") || p.includes("leak-dir")),
          false,
        );
        assert.equal(
          paths.some((p) => p.includes("too-deep.txt")),
          false,
        );

        const subFilesReply = await bus2.dispatchCtrl({
          reqId: "req-files-sub",
          type: "session.files_list",
          sessionId: "sess-1",
          path: "/workspace/a",
        });
        assert.equal(
          subFilesReply.ok,
          true,
          `files_list('/workspace/a') failed: ${subFilesReply.error}`,
        );
        assert.ok((subFilesReply.files ?? []).some((f) => f.path === "a/b"));

        const escapeFilesReply = await bus2.dispatchCtrl({
          reqId: "req-files-escape",
          type: "session.files_list",
          sessionId: "sess-1",
          path: "/workspace/../outside-secret",
        });
        assert.equal(escapeFilesReply.ok, false);
        assert.equal(escapeFilesReply.errorCode, "INVALID_REQUEST");

        // Reconcile reports live session
        const recReply = await bus2.dispatchCtrl({
          reqId: "req-reconcile",
          type: "session.reconcile",
        });
        assert.equal(recReply.ok, true);
        assert.equal(recReply.sessions?.length, 1);
        assert.equal(recReply.sessions?.[0]?.sessionId, "sess-1");
        assert.equal(recReply.sessions?.[0]?.bootId, "boot-2");

        // Local idle watchdog reaps session automatically and releases device & prepared runtime
        clockMs += 65_000;
        await waitFor(() =>
          bus2.outMessages.some(
            (m) => m.envelope.kind === "session.stopped" && m.envelope.reason === "idle_timeout",
          ),
        );
        assert.equal(sup.activeSessionIds().length, 0);
        assert.equal(sup.hasIdleWatchdogTimer(), false);
        assert.equal(tracker2.busy(["cuda:0"]), false);
        assert.equal(preparedReleased, 1);

        // Persistent workspace survived idle stop, then reset_workspace deletes it cleanly
        assert.equal(await fs.readFile(path.join(hostWsDir, "keep.txt"), "utf8"), "persist-me");
        const resetReply = await bus2.dispatchCtrl({
          reqId: "req-reset",
          type: "session.reset_workspace",
          notebookId: "nb-alpha",
        });
        assert.equal(resetReply.ok, true);
        assert.equal(resetReply.removed, true);
        await assert.rejects(fs.lstat(hostWsDir));

        // Explicit session.stop + idempotent second stop + device lease release
        const start2 = await bus2.dispatchCtrl({
          reqId: "req-start-2",
          type: "session.start",
          sessionId: "sess-2",
          notebookId: "nb-beta",
          deviceIds: ["cuda:0"],
          milliShare: 500,
          exclusive: false,
          networkMode: "none",
          workspaceMode: "ephemeral",
          idleTimeoutSec: 0,
        });
        assert.equal(start2.ok, true);
        assert.equal(tracker2.allocatedMilli("cuda:0"), 500);
        // Second fractional 500m session shares the same GPU cleanly!
        const start3 = await bus2.dispatchCtrl({
          reqId: "req-start-3",
          type: "session.start",
          sessionId: "sess-3",
          notebookId: "nb-gamma",
          deviceIds: ["cuda:0"],
          milliShare: 500,
          exclusive: false,
          networkMode: "none",
          workspaceMode: "ephemeral",
          idleTimeoutSec: 0,
        });
        assert.equal(start3.ok, true);
        assert.equal(tracker2.allocatedMilli("cuda:0"), 1000);

        const stop2 = await bus2.dispatchCtrl({
          reqId: "req-stop-2",
          type: "session.stop",
          sessionId: "sess-2",
        });
        assert.equal(stop2.ok, true);
        assert.equal(stop2.state, "stopped");
        assert.equal(tracker2.allocatedMilli("cuda:0"), 500);
        // Idempotent second stop
        const stop2Again = await bus2.dispatchCtrl({
          reqId: "req-stop-2-again",
          type: "session.stop",
          sessionId: "sess-2",
        });
        assert.equal(stop2Again.ok, true);
        assert.equal(stop2Again.state, "stopped");

        const stop3 = await bus2.dispatchCtrl({
          reqId: "req-stop-3",
          type: "session.stop",
          sessionId: "sess-3",
        });
        assert.equal(stop3.ok, true);
        assert.equal(tracker2.busy(["cuda:0"]), false);
        assert.equal(sup.hasIdleWatchdogTimer(), false);

        // Direct listWorkspaceFilesSafe entry cap test (> 500 entries truncates at 500)
        const capDir = path.join(base, "cap-ws");
        await fs.mkdir(capDir, { recursive: true });
        await Promise.all(
          Array.from({ length: 505 }, (_, idx) =>
            fs.writeFile(path.join(capDir, `f-${String(idx).padStart(4, "0")}.txt`), "x", "utf8"),
          ),
        );
        const capped = await listWorkspaceFilesSafe(capDir);
        assert.equal(capped.files.length, 500);
        assert.equal(capped.truncated, true);
      } finally {
        await sup.stop();
      }

      // 3. Container wall persistent volume create + reset_workspace volume rm verification
      const engineCalls: string[][] = [];
      const mockContainerExec: ContainerExecRunner = async (argv) => {
        engineCalls.push([...argv]);
        return {
          exitCode: 0,
          signal: null,
          stdout: argv[1] === "--version" ? "podman version 5.0.0\n" : "",
          stderr: "",
          timedOut: false,
          cancelled: false,
        };
      };
      const containerWall = createWallContainerPlugin({
        engine: "podman",
        execRunner: mockContainerExec,
        workRoot,
      });
      const z = await containerWall.createZone({
        runId: "nb-vol-test",
        laneId: "s-vol",
        workspaceDir: path.join(workRoot, "nb", "s-vol", "workspace"),
        scratchDir: path.join(workRoot, "nb", "s-vol", "scratch"),
        workspaceVolume: {
          volumeName: "thermite-nbws-nbvol-1234567890ab",
          containerPath: "/workspace",
        },
        limits: { memoryMb: 512, diskMb: 512 },
      });
      await z.destroy();
      assert.ok(
        engineCalls.some(
          (c) =>
            c[0] === "podman" &&
            c[1] === "volume" &&
            c[2] === "create" &&
            c.includes("thermite-nbws-nbvol-1234567890ab"),
        ),
        "WallContainer.createZone must ensure thermite-nbws-* volume exists",
      );

      const containerBus = createInMemoryRunnerNotebookBus();
      const containerSup = createNotebookSupervisor({
        machineId: "m_sup_container",
        bootId: "boot-c",
        wall: containerWall,
        workRoot,
        devicePlugins: [createCpuDevicePlugin()],
        provisioner: createRuntimeProvisioner({
          workRoot,
          wallBoundary: "container",
          engine: "podman",
          execRunner: mockContainerExec,
        }),
        notebookBus: containerBus.notebookBus,
        execRunner: mockContainerExec,
      });
      await containerSup.start();
      try {
        const rmReply = await containerBus.dispatchCtrl({
          reqId: "req-rm-vol",
          type: "session.reset_workspace",
          notebookId: "nb-vol",
          workspaceVolume: "thermite-nbws-nbvol-1234567890ab",
        });
        assert.equal(rmReply.ok, true);
        assert.equal(rmReply.removed, true);
        assert.ok(
          engineCalls.some(
            (c) =>
              c[0] === "podman" &&
              c[1] === "volume" &&
              c[2] === "rm" &&
              c[3] === "thermite-nbws-nbvol-1234567890ab",
          ),
          "session.reset_workspace must remove persistent thermite-nbws-* volume",
        );
      } finally {
        await containerSup.stop();
      }
    } finally {
      await fs.rm(base, { recursive: true, force: true });
    }
  });

  test("container-wall session.start defaults to DEFAULT_NOTEBOOK_IMAGE, keeps sessionDir 0700 while opening ipcDir/sock for non-root UIDs, injects /tmp Jupyter dirs, and supports multi-GPU deviceIds", async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-nb-container-defaults-"));
    try {
      const workRoot = path.join(base, "work");
      await fs.mkdir(workRoot, { recursive: true });
      const seenImages: string[] = [];
      let seenZoneSpec: P.ZoneSpec | null = null;
      let seenPreflightEnv: Readonly<Record<string, string>> | undefined;
      let observedModes: { sessionDir: number; ipcDir: number; sock: number } | null = null;

      const dualGpuPlugin: RunnerDevicePlugin = {
        id: "device-cuda-mock",
        version: "1.0.0",
        probe: async () => [
          { id: "cuda-0", kind: "cuda", name: "Tesla V100", memoryBytes: 32 * 1024 ** 3 },
          { id: "cuda-1", kind: "cuda", name: "Tesla V100", memoryBytes: 32 * 1024 ** 3 },
        ],
        allocate: async (deviceIds) => ({
          deviceIds: [...deviceIds],
          env: { CUDA_VISIBLE_DEVICES: deviceIds.map((d) => d.replace("cuda-", "")).join(",") },
          containerDevices: deviceIds.map((d) => `nvidia.com/gpu=${d.replace("cuda-", "")}`),
          release: async () => {},
        }),
        measure: async () => ({ ok: true }),
        checkDrained: async () => ({ drained: true }),
      };

      const fakeContainerWall: P.WallPlugin & { defaultImage: string } = {
        id: "wall-container",
        version: "1.0.0",
        defaultImage: "docker.io/library/alpine:3.20",
        capabilities: {
          boundary: "container",
          localShell: true,
          externalCli: true,
          networkProxy: true,
        },
        probeAvailable: async () => ({ ok: true }),
        selfTest: async () => ({
          ok: true,
          wallId: "wall-container",
          boundary: "container",
          probes: {},
          skipped: [],
        }),
        createZone: async (spec) => {
          seenZoneSpec = spec;
          return {
            spec,
            exec: async (
              _argv: readonly string[],
              o?: { env?: Readonly<Record<string, string>> },
            ) => {
              seenPreflightEnv = o?.env;
              return { exitCode: 0, signal: null, stdout: "", stderr: "", timedOut: false };
            },
            startDetached: async () => {
              const ipcHost = spec.bridgeSocketMount?.hostDir ?? "";
              const sessHost = path.dirname(ipcHost);
              const sockPath = path.join(ipcHost, "bridge.sock");
              const [sSt, iSt, sockSt] = await Promise.all([
                fs.stat(sessHost),
                fs.stat(ipcHost),
                fs.stat(sockPath),
              ]);
              observedModes = {
                sessionDir: sSt.mode & 0o777,
                ipcDir: iSt.mode & 0o777,
                sock: sockSt.mode & 0o777,
              };
              throw new Error("stop-after-mode-check");
            },
            destroy: async () => {},
          } as unknown as P.Zone;
        },
      };

      const fakeProvisioner = {
        prepare: async (req: { runtime?: { image?: string } }) => {
          if (req.runtime?.image) seenImages.push(req.runtime.image);
          return {
            image: req.runtime?.image ?? DEFAULT_NOTEBOOK_IMAGE,
            mounts: [],
            env: {},
            release: async () => {},
          };
        },
      } as unknown as ReturnType<typeof createRuntimeProvisioner>;

      const bus = createInMemoryRunnerNotebookBus();
      const sup = createNotebookSupervisor({
        machineId: "m_dual_v100",
        bootId: "boot-dual",
        wall: fakeContainerWall,
        workRoot,
        devicePlugins: [dualGpuPlugin],
        provisioner: fakeProvisioner,
        notebookBus: bus.notebookBus,
      });
      await sup.start();
      try {
        const reply = await bus.dispatchCtrl({
          reqId: "req-default-img",
          type: "session.start",
          sessionId: "s-dual-1",
          notebookId: "nb-dual-1",
          deviceIds: ["cuda-0", "cuda-1"],
          milliShare: 2000,
          networkMode: "none",
          workspaceMode: "persistent",
          idleTimeoutSec: 1800,
        });
        assert.equal(reply.ok, false);
        assert.deepEqual(
          seenImages,
          [DEFAULT_NOTEBOOK_IMAGE],
          "container wall must default omitted notebook image to DEFAULT_NOTEBOOK_IMAGE, never alpine:3.20",
        );
        const zoneSpec = seenZoneSpec as P.ZoneSpec | null;
        assert.ok(zoneSpec);
        assert.deepEqual(zoneSpec.devices, ["nvidia.com/gpu=0", "nvidia.com/gpu=1"]);
        assert.equal(seenPreflightEnv?.JUPYTER_RUNTIME_DIR, "/tmp/jupyter-runtime");
        assert.equal(seenPreflightEnv?.IPYTHONDIR, "/tmp/ipython");
        assert.equal(seenPreflightEnv?.CUDA_VISIBLE_DEVICES, "0,1");
        const modes = observedModes as { sessionDir: number; ipcDir: number; sock: number } | null;
        assert.ok(modes, "expected startDetached to observe socket modes");
        assert.equal(modes.sessionDir, 0o700, "parent sessionDir must remain 0700 host-private");
        assert.equal(modes.ipcDir, 0o755, "container-mounted ipcDir must allow non-root UID");
        assert.equal(modes.sock, 0o666, "container-mounted bridge.sock must allow non-root UID");

        // Single non-zero GPU (cuda-1) inside CDI container must remap CUDA_VISIBLE_DEVICES to "0"
        seenZoneSpec = null;
        seenPreflightEnv = undefined;
        const replySingle = await bus.dispatchCtrl({
          reqId: "req-single-cuda1",
          type: "session.start",
          sessionId: "s-cuda1-only",
          notebookId: "nb-cuda1",
          deviceIds: ["cuda-1"],
          milliShare: 1000,
          networkMode: "none",
          workspaceMode: "persistent",
          idleTimeoutSec: 1800,
        });
        assert.equal(replySingle.ok, false);
        const singleZoneSpec = seenZoneSpec as P.ZoneSpec | null;
        assert.ok(singleZoneSpec);
        assert.deepEqual(singleZoneSpec.devices, ["nvidia.com/gpu=1"]);
        const singlePreflightEnv = seenPreflightEnv as Readonly<Record<string, string>> | undefined;
        assert.equal(
          singlePreflightEnv?.CUDA_VISIBLE_DEVICES,
          "0",
          "single cuda-1 notebook inside CDI container must see CUDA_VISIBLE_DEVICES=0",
        );
      } finally {
        await sup.stop();
      }
    } finally {
      await fs.rm(base, { recursive: true, force: true });
    }
  });

  test("bridge.py surfaces start_kernel exceptions cleanly and detached container early disconnect captures podman logs before rollback", async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-nb-bridge-err-"));
    try {
      const workRoot = path.join(base, "work");
      await fs.mkdir(workRoot, { recursive: true });
      const fakePy = await createFakePythonKernelEnv(base);
      const bus = createInMemoryRunnerNotebookBus();
      const sup = createNotebookSupervisor({
        machineId: "m-err-host",
        bootId: "boot-err",
        wall: createHostTestWallPlugin(),
        workRoot,
        devicePlugins: [createCpuDevicePlugin()],
        provisioner: createRuntimeProvisioner({
          workRoot,
          execRunner: async () => ({
            exitCode: 0,
            signal: null,
            stdout: "",
            stderr: "",
            timedOut: false,
            cancelled: false,
          }),
        }),
        notebookBus: bus.notebookBus,
        runtimePolicy: { notebookPythonBin: fakePy.pythonBin },
        bridgeScriptPath: BRIDGE_PY_PATH,
      });
      await sup.start();
      try {
        const failReply = await bus.dispatchCtrl({
          reqId: "req-start-kernel-boom",
          type: "session.start",
          sessionId: "s-boom-1",
          notebookId: "nb-boom-1",
          deviceIds: ["cpu-0"],
          milliShare: 0,
          networkMode: "none",
          workspaceMode: "ephemeral",
          idleTimeoutSec: 1800,
          env: { FAKE_KERNEL_START_FAIL: "simulated_kernel_launch_error" },
        });
        assert.equal(failReply.ok, false);
        assert.ok(
          failReply.error?.includes("simulated_kernel_launch_error"),
          `expected structured start_kernel error instead of opaque disconnect, got: ${String(failReply.error)}`,
        );
      } finally {
        await sup.stop();
      }

      // Detached container early disconnect must read container logs BEFORE rollback removes the container.
      const calls: string[][] = [];
      let authTokenObserved = "";
      let ipcHostDir = "";
      const fakeContainerWall: P.WallPlugin & { defaultImage: string } = {
        id: "wall-container",
        version: "1.0.0",
        defaultImage: "docker.io/library/alpine:3.20",
        capabilities: {
          boundary: "container",
          localShell: true,
          externalCli: true,
          networkProxy: true,
        },
        probeAvailable: async () => ({ ok: true }),
        selfTest: async () => ({
          ok: true,
          wallId: "wall-container",
          boundary: "container",
          probes: {},
          skipped: [],
        }),
        createZone: async (spec) => {
          ipcHostDir = spec.bridgeSocketMount?.hostDir ?? "";
          return {
            spec,
            exec: async () => ({
              exitCode: 0,
              signal: null,
              stdout: "",
              stderr: "",
              timedOut: false,
            }),
            startDetached: async (
              _argv: readonly string[],
              o?: { env?: Readonly<Record<string, string>> },
            ) => {
              authTokenObserved = o?.env?.THERMITE_NB_BRIDGE_TOKEN ?? "";
              // Authenticate on bridge.sock then immediately disconnect without sending ready,
              // simulating a fatal crash inside the container.
              const sockPath = path.join(ipcHostDir, "bridge.sock");
              const client = net.createConnection(sockPath, () => {
                client.write(
                  `${JSON.stringify({ type: "auth", token: authTokenObserved, pid: 1234 })}\n`,
                );
              });
              client.on("data", () => {
                client.destroy();
              });
              return {
                containerName: "thermite-nb-crash-test",
                isRunning: async () => false,
                logs: async () => {
                  calls.push(["logs"]);
                  return `Traceback (most recent call last):\nRuntimeError: container_boom token=${authTokenObserved}`;
                },
                stop: async () => {
                  calls.push(["stop"]);
                },
              };
            },
            destroy: async () => {},
          } as unknown as P.Zone;
        },
      };
      const fakeProvisioner = {
        prepare: async () => ({
          image: DEFAULT_NOTEBOOK_IMAGE,
          mounts: [],
          env: {},
          release: async () => {},
        }),
      } as unknown as ReturnType<typeof createRuntimeProvisioner>;
      const bus2 = createInMemoryRunnerNotebookBus();
      const sup2 = createNotebookSupervisor({
        machineId: "m-err-ctr",
        bootId: "boot-err-ctr",
        wall: fakeContainerWall,
        workRoot,
        devicePlugins: [createCpuDevicePlugin()],
        provisioner: fakeProvisioner,
        notebookBus: bus2.notebookBus,
      });
      await sup2.start();
      try {
        const ctrReply = await bus2.dispatchCtrl({
          reqId: "req-ctr-crash",
          type: "session.start",
          sessionId: "s-ctr-crash",
          notebookId: "nb-ctr-crash",
          deviceIds: ["cpu-0"],
          milliShare: 0,
          networkMode: "none",
          workspaceMode: "ephemeral",
          idleTimeoutSec: 1800,
        });
        assert.equal(ctrReply.ok, false);
        assert.ok(
          ctrReply.error?.includes("container_boom"),
          `expected detached container logs in failure message, got: ${String(ctrReply.error)}`,
        );
        assert.ok(
          !ctrReply.error?.includes(authTokenObserved),
          "captured container logs must scrub bridge auth token",
        );
        const logsIdx = calls.findIndex((c) => c[0] === "logs");
        const stopIdx = calls.findIndex((c) => c[0] === "stop");
        assert.ok(
          logsIdx >= 0 && (stopIdx === -1 || logsIdx < stopIdx),
          "container logs must be fetched before rollback stops/removes the container",
        );
      } finally {
        await sup2.stop();
      }
    } finally {
      await fs.rm(base, { recursive: true, force: true });
    }
  });
});
