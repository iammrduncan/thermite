import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { HarnessSessionSpec } from "@thermite/core/plugin";
import type { FxEngine } from "libfx";
import {
  createLibfxHarnessPlugin,
  type FxEngineRuntimeOptions,
  resolveLibfxRuntimePaths,
} from "../src/index.ts";

const makeFakeEngine = (sessionId: string) =>
  ({
    sessionId,
    prompt() {
      throw new Error("unused");
    },
    resume: () => null,
    async close() {},
  }) as unknown as FxEngine;

const baseSpec = (overrides?: Partial<HarnessSessionSpec>): HarnessSessionSpec => ({
  sessionId: "sess-1",
  role: "worker",
  model: { id: "gpt-4.1-mini" },
  provider: { id: "openai", authKind: "api_key", apiShape: "openai_chat" },
  instructions: "Be concise.",
  credentials: async () => ({ apiKey: "test-key" }),
  tools: [],
  ...overrides,
});

describe("harness-libfx runtime isolation options (B12 / REQ-199)", () => {
  it("resolveLibfxRuntimePaths scrubs home and falls back workspaceRoot to home when workspaceDir is undefined", () => {
    const tmpScratch = path.join(os.tmpdir(), "thermite-harness-scratch");
    const tmpWs = path.join(os.tmpdir(), "thermite-harness-ws");
    const w = resolveLibfxRuntimePaths({ workspaceDir: tmpWs }, { scratchDir: tmpScratch });
    assert.deepEqual(w, { home: path.resolve(tmpScratch), workspaceRoot: path.resolve(tmpWs) });
    assert.notEqual(w.home, os.homedir());

    const adv = resolveLibfxRuntimePaths({ workspaceDir: undefined }, { scratchDir: tmpScratch });
    assert.deepEqual(adv, {
      home: path.resolve(tmpScratch),
      workspaceRoot: path.resolve(tmpScratch),
    });

    const blank = resolveLibfxRuntimePaths({ workspaceDir: "   " }, {});
    const defaultHome = path.join(os.tmpdir(), "thermite-libfx-home");
    assert.deepEqual(blank, { home: defaultHome, workspaceRoot: defaultHome });
  });

  it("forwards scrubbed home and isolated workspaceRoot into createFxEngine for worker, advisor, and gateway turns", async () => {
    const captured: FxEngineRuntimeOptions[] = [];
    const scratchDir = path.join(os.tmpdir(), "thermite-harness-home-test");
    const workspaceDir = path.join(os.tmpdir(), "thermite-harness-worktree-test");
    const plugin = createLibfxHarnessPlugin({
      scratchDir,
      createEngine: async (opts) => {
        captured.push(opts);
        return makeFakeEngine(opts.sessionId ?? "sess-test");
      },
    });

    await (
      await plugin.openSession(baseSpec({ sessionId: "s-w", role: "worker", workspaceDir }))
    ).close();
    await (
      await plugin.openSession(
        baseSpec({ sessionId: "s-a", role: "auditor", workspaceDir: undefined }),
      )
    ).close();
    await (
      await plugin.openSession(
        baseSpec({
          sessionId: "s-g",
          role: "teacher",
          workspaceDir: undefined,
          provider: { id: "gateway", authKind: "gateway", apiShape: "gateway" },
        }),
      )
    ).close();

    assert.equal(captured.length, 3);
    assert.equal(captured[0]?.home, path.resolve(scratchDir));
    assert.equal(captured[0]?.workspaceRoot, path.resolve(workspaceDir));
    assert.equal(captured[1]?.home, path.resolve(scratchDir));
    assert.equal(captured[1]?.workspaceRoot, path.resolve(scratchDir));
    assert.equal(captured[2]?.home, path.resolve(scratchDir));
    assert.equal(captured[2]?.workspaceRoot, path.resolve(scratchDir));
  });

  it("real Fx.createFxEngine accepts scrubbed home and optional workspaceRoot for worker and advisor turns", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-libfx-real-"));
    const [scratchDir, workspaceDir] = [path.join(tmp, "scratch"), path.join(tmp, "ws")];
    await Promise.all([
      fs.mkdir(scratchDir, { recursive: true }),
      fs.mkdir(workspaceDir, { recursive: true }),
    ]);
    const mockFetch = async () =>
      new Response(
        'data: {"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    try {
      const plugin = createLibfxHarnessPlugin({ scratchDir, fetch: mockFetch });
      for (const spec of [
        baseSpec({ sessionId: "real-w", role: "worker", workspaceDir }),
        baseSpec({ sessionId: "real-a", role: "auditor", workspaceDir: undefined }),
      ]) {
        const s = await plugin.openSession(spec);
        try {
          let endReason = "";
          for await (const ev of s.runTurn("hi"))
            if (ev.type === "turn_end") endReason = ev.stopReason;
          assert.equal(endReason, "end_turn");
        } finally {
          await s.close();
        }
      }
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
