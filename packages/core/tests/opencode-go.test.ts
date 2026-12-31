import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { THERMITE_VERSION } from "../src/index.ts";
import {
  formatOpenCodeGoUserAgent,
  formatOpenCodeSessionId,
  isOpenCodeGoProvider,
  isOpenCodeGoUrl,
  MAX_OPENCODE_SESSION_ID_LENGTH,
  OPENCODE_GO_DEFAULT_BASE_URL,
  OPENCODE_GO_MODELS_URL,
  OPENCODE_GO_PROVIDER_KIND,
  resolveOpenCodeGoModelsUrl,
} from "../src/providers/opencode-go.ts";

describe("OpenCode Go pure provider helpers", () => {
  it("matches only strict HTTPS opencode.ai /inference/go URLs", () => {
    for (const valid of [
      OPENCODE_GO_DEFAULT_BASE_URL,
      OPENCODE_GO_MODELS_URL,
      "https://opencode.ai/inference/go",
      "https://opencode.ai/inference/go/",
      "https://opencode.ai/inference/go/anthropic",
      "https://opencode.ai/inference/go/openai/v1/chat/completions",
      "https://OPENCODE.AI/INFERENCE/GO/openai/v1",
      "https://opencode.ai:443/inference/go/openai/v1",
      "  https://opencode.ai/inference/go/openai/v1  ",
    ]) {
      assert.equal(isOpenCodeGoUrl(valid), true, `expected valid OpenCode Go URL: ${valid}`);
      assert.equal(resolveOpenCodeGoModelsUrl(valid), OPENCODE_GO_MODELS_URL);
    }

    for (const invalid of [
      "http://opencode.ai/inference/go/openai/v1",
      "https://opencode.ai.evil.example/inference/go/openai/v1",
      "https://sub.opencode.ai/inference/go/openai/v1",
      "https://evil.example/https://opencode.ai/inference/go/openai/v1",
      "https://evil.example/?target=https://opencode.ai/inference/go/openai/v1",
      "https://opencode.ai/inference/gold/v1",
      "https://opencode.ai/inference/openai/v1",
      "https://opencode.ai/v1",
      "https://user:pass@opencode.ai/inference/go/openai/v1",
      "https://opencode.ai:8443/inference/go/openai/v1",
      "not-a-url",
      "",
      "   ",
      null,
      undefined,
    ]) {
      assert.equal(isOpenCodeGoUrl(invalid), false, `expected rejected URL: ${String(invalid)}`);
      assert.equal(resolveOpenCodeGoModelsUrl(invalid), undefined);
    }
  });

  it("identifies OpenCode Go providers strictly by catalog kind (never URL-sniffing local-openai)", () => {
    assert.equal(isOpenCodeGoProvider({ kind: OPENCODE_GO_PROVIDER_KIND }), true);
    assert.equal(isOpenCodeGoProvider({ kind: "OPENCODE-GO" }), true);
    assert.equal(isOpenCodeGoProvider({ kind: "  opencode-go  " }), true);
    assert.equal(isOpenCodeGoProvider({ kind: "local-openai" }), false);
    assert.equal(
      isOpenCodeGoProvider({
        kind: "local-openai",
        baseUrl: OPENCODE_GO_DEFAULT_BASE_URL,
      } as { kind?: string | null }),
      false,
    );
    assert.equal(isOpenCodeGoProvider({ kind: "openai" }), false);
    assert.equal(isOpenCodeGoProvider({}), false);
    // Custom proxy/mirror endpoints on opencode-go do not redirect /models back to opencode.ai.
    assert.equal(resolveOpenCodeGoModelsUrl("https://proxy.example.com/v1"), undefined);
  });

  it("formats deterministic, ASCII-safe, bounded ses_ session headers", () => {
    assert.equal(formatOpenCodeSessionId("ses_existing-123"), "ses_existing-123");
    assert.equal(formatOpenCodeSessionId("run_1-lane_0-e2"), "ses_run_1-lane_0-e2");
    assert.equal(formatOpenCodeSessionId("run_1-lane_0-e2"), "ses_run_1-lane_0-e2");
    assert.equal(
      formatOpenCodeSessionId("run 1 / turn:2\r\nX-Injected: bad"),
      "ses_run-1-turn-2-X-Injected-bad",
    );
    assert.equal(formatOpenCodeSessionId(""), "ses_default");
    assert.equal(formatOpenCodeSessionId("   "), "ses_default");
    assert.equal(formatOpenCodeSessionId("ses_"), "ses_default");

    const longPrefix = "a".repeat(180);
    const s1 = formatOpenCodeSessionId(`${longPrefix}-1`);
    const s2 = formatOpenCodeSessionId(`${longPrefix}-2`);
    assert.ok(s1.startsWith("ses_"));
    assert.ok(s2.startsWith("ses_"));
    assert.ok(s1.length <= MAX_OPENCODE_SESSION_ID_LENGTH);
    assert.ok(s2.length <= MAX_OPENCODE_SESSION_ID_LENGTH);
    assert.notEqual(s1, s2);
    assert.equal(s1, formatOpenCodeSessionId(`${longPrefix}-1`));

    const nonAscii1 = formatOpenCodeSessionId("会话一");
    const nonAscii2 = formatOpenCodeSessionId("会话二");
    assert.match(nonAscii1, /^ses_[A-Za-z0-9_-]+$/);
    assert.match(nonAscii2, /^ses_[A-Za-z0-9_-]+$/);
    assert.notEqual(nonAscii1, nonAscii2);
  });

  it("uses an honest thermite/<version> User-Agent", () => {
    assert.equal(formatOpenCodeGoUserAgent(THERMITE_VERSION), `thermite/${THERMITE_VERSION}`);
    assert.equal(formatOpenCodeGoUserAgent("1.2.3"), "thermite/1.2.3");
    assert.equal(formatOpenCodeGoUserAgent(" 1.2.3\r\n "), "thermite/1.2.3");
    assert.equal(formatOpenCodeGoUserAgent("   "), "thermite");
  });
});
