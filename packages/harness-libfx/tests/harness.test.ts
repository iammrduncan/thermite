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

function makeFakeEngine(sessionId: string): FxEngine {
  return {
    sessionId,
    prompt() {
      throw new Error("not used in option-forwarding test");
    },
    resume() {
      return null;
    },
    async close() {},
  } as unknown as FxEngine;
}

function baseSpec(overrides?: Partial<HarnessSessionSpec>): HarnessSessionSpec {
  return {
    sessionId: "sess-1",
    role: "worker",
    model: { id: "gpt-4.1-mini" },
    provider: { id: "openai", authKind: "api_key", apiShape: "openai_chat" },
    instructions: "Be concise.",
    credentials: async () => ({ apiKey: "test-key" }),
    tools: [],
    ...overrides,
  };
}

describe("harness-libfx runtime isolation options (B12 / REQ-199)", () => {
  it("resolveLibfxRuntimePaths uses scrubbed scratchDir/tmpdir home and omits workspaceRoot when workspaceDir is undefined", () => {
    const tmpScratch = path.join(os.tmpdir(), "thermite-harness-scratch");
    const tmpWs = path.join(os.tmpdir(), "thermite-harness-ws");

    const workerPaths = resolveLibfxRuntimePaths(
      { workspaceDir: tmpWs },
      { scratchDir: tmpScratch },
    );
    assert.equal(workerPaths.home, path.resolve(tmpScratch));
    assert.equal(workerPaths.workspaceRoot, path.resolve(tmpWs));
    assert.notEqual(workerPaths.home, os.homedir());

    const advisorPaths = resolveLibfxRuntimePaths(
      { workspaceDir: undefined },
      { scratchDir: tmpScratch },
    );
    assert.equal(advisorPaths.home, path.resolve(tmpScratch));
    assert.equal("workspaceRoot" in advisorPaths, false);

    const blankWsPaths = resolveLibfxRuntimePaths({ workspaceDir: "   " }, {});
    assert.equal(blankWsPaths.home, path.join(os.tmpdir(), "thermite-libfx-home"));
    assert.notEqual(blankWsPaths.home, os.homedir());
    assert.equal("workspaceRoot" in blankWsPaths, false);
  });

  it("forwards scrubbed home and optional workspaceRoot into createFxEngine for worker and advisor turns", async () => {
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

    // Worker session with explicit workspaceDir forwards both home and workspaceRoot
    const workerSession = await plugin.openSession(
      baseSpec({ sessionId: "sess-worker", role: "worker", workspaceDir }),
    );
    await workerSession.close();

    // Advisor session with workspaceDir omitted passes scrubbed home and omits workspaceRoot key cleanly
    const advisorSession = await plugin.openSession(
      baseSpec({ sessionId: "sess-advisor", role: "auditor", workspaceDir: undefined }),
    );
    await advisorSession.close();

    // Gateway / Codex / Grok provider branches also forward runtime paths
    const gwSession = await plugin.openSession(
      baseSpec({
        sessionId: "sess-gw",
        role: "teacher",
        workspaceDir: undefined,
        provider: { id: "gateway", authKind: "gateway", apiShape: "gateway" },
      }),
    );
    await gwSession.close();

    assert.equal(captured.length, 3);
    assert.equal(captured[0]?.home, path.resolve(scratchDir));
    assert.equal(captured[0]?.workspaceRoot, path.resolve(workspaceDir));
    assert.equal(captured[1]?.home, path.resolve(scratchDir));
    assert.equal("workspaceRoot" in (captured[1] ?? {}), false);
    assert.equal(captured[2]?.home, path.resolve(scratchDir));
    assert.equal("workspaceRoot" in (captured[2] ?? {}), false);
  });

  it("real Fx.createFxEngine accepts scrubbed home and optional workspaceRoot for worker and advisor turns", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-libfx-real-"));
    const scratchDir = path.join(tmp, "scratch");
    const workspaceDir = path.join(tmp, "ws");
    await fs.mkdir(scratchDir, { recursive: true });
    await fs.mkdir(workspaceDir, { recursive: true });
    const mockFetch = async () =>
      new Response(
        'data: {"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );

    try {
      const plugin = createLibfxHarnessPlugin({ scratchDir, fetch: mockFetch });
      const worker = await plugin.openSession(
        baseSpec({ sessionId: "real-worker", role: "worker", workspaceDir }),
      );
      try {
        let endReason = "";
        for await (const ev of worker.runTurn("hi")) {
          if (ev.type === "turn_end") endReason = ev.stopReason;
        }
        assert.equal(endReason, "end_turn");
      } finally {
        await worker.close();
      }

      const advisor = await plugin.openSession(
        baseSpec({ sessionId: "real-advisor", role: "auditor", workspaceDir: undefined }),
      );
      try {
        let endReason = "";
        for await (const ev of advisor.runTurn("hi")) {
          if (ev.type === "turn_end") endReason = ev.stopReason;
        }
        assert.equal(endReason, "end_turn");
      } finally {
        await advisor.close();
      }
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
