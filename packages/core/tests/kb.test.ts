import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";
import {
  authorityForKind,
  chunkKbDocument,
  compilePgTsQueries,
  DEFAULT_KIND_AUTHORITY,
  fuseRrfCandidates,
  type KbCompiledQuery,
  parseKbQuery,
} from "../src/kb/index.ts";

const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

test("packages/core/src/kb is pure Sans-I/O, browser-safe, and within <= 360 LOC budget", () => {
  const kbDir = new URL("../src/kb/", import.meta.url).pathname;
  const files = readdirSync(kbDir)
    .filter((f) => f.endsWith(".ts"))
    .sort();
  assert.deepEqual(files, ["chunker.ts", "index.ts", "query.ts", "rrf.ts"]);

  const forbiddenImportRe = /from\s+["'](?:node:|pg|postgres|@nats-io\/)/;
  const forbiddenRuntimeRe = /\b(?:fetch\s*\(|Date\.now|Math\.random|class\s+)\b/;
  const forbiddenAnyRe = /\bas\s+any\b|:\s*any\b/;
  const bannedTermRe = new RegExp(`\\b${"ri"}gs?\\b`, "i");

  let totalLoc = 0;
  for (const file of files) {
    const src = readFileSync(join(kbDir, file), "utf8");
    totalLoc += src.split("\n").length - (src.endsWith("\n") ? 1 : 0);
    assert.equal(forbiddenImportRe.test(src), false, `${file} must not import I/O/DB/NATS modules`);
    assert.equal(
      forbiddenRuntimeRe.test(src),
      false,
      `${file} must not use fetch/Date.now/Math.random/class`,
    );
    assert.equal(forbiddenAnyRe.test(src), false, `${file} must not use any`);
    assert.equal(bannedTermRe.test(src), false, `${file} must not contain legacy topology terms`);
  }
  assert.ok(
    totalLoc <= 360,
    `Expected <= 360 LOC across packages/core/src/kb/*.ts, got ${totalLoc}`,
  );
});

test("parseKbQuery extracts phrases, single-dash exclusions, CLI flags as terms, and filters", () => {
  const raw =
    '"flash attention" --max-reg-count=64 --ftz=true -arch=sm_90a flash_attn_bwd_fp16 0x7f4a9c00 CUDA_ERROR_ILLEGAL_ADDRESS -noise -"bad phrase" KIND:finding kind:verdict OUTCOME:improve slot:worker-1 slot:"worker 2"';
  const q = parseKbQuery(raw);

  assert.equal(q.raw, raw);
  assert.deepEqual(q.phrases, ["flash attention"]);
  assert.deepEqual(q.excluded, ["noise", "bad phrase"]);
  assert.deepEqual(q.terms, [
    "--max-reg-count=64",
    "--ftz=true",
    "-arch=sm_90a",
    "flash_attn_bwd_fp16",
    "0x7f4a9c00",
    "CUDA_ERROR_ILLEGAL_ADDRESS",
  ]);
  assert.deepEqual(q.filters, {
    kinds: ["finding", "verdict"],
    outcomes: ["improve"],
    slots: ["worker-1", "worker 2"],
  });

  // Standalone dashes / operators are not treated as exclusions or terms
  const empty = parseKbQuery("   -  --  & | ! ()   ");
  assert.deepEqual(empty.terms, []);
  assert.deepEqual(empty.phrases, []);
  assert.deepEqual(empty.excluded, []);
  assert.deepEqual(empty.filters, {});
});

test("compilePgTsQueries compiles safe PG tsqueries, code adjacency, quorum fallback, and trgm patterns", () => {
  // Code & identifier query
  const codeQ = compilePgTsQueries(
    parseKbQuery(
      "flash_attn_bwd_fp16 --max-reg-count=64 0x0040f8 CUDA_ERROR_ILLEGAL_ADDRESS -noise",
    ),
  );
  assert.equal(codeQ.hasCodeTokens, true);
  assert.equal(
    codeQ.enQuery,
    "flash & attn & bwd & fp16 & max & reg & count & 64 & 0x0040f8 & cuda & error & illegal & address & !noise",
  );
  assert.equal(
    codeQ.codeQuery,
    "(flash <-> attn <-> bwd <-> fp16) & (max <-> reg <-> count <-> 64) & 0x0040f8:* & (cuda <-> error <-> illegal <-> address) & !noise",
  );
  assert.deepEqual(codeQ.trgmPatterns, ["%flash\\_attn\\_bwd\\_fp16%", "%--max-reg-count=64%"]);
  assert.ok(codeQ.enFallbackQuery.includes(" & !noise"));

  // Phrase-focused short query gets trgmPattern from exact phrase
  const phraseQ = compilePgTsQueries(parseKbQuery('"kv cache" memory -"stale log"'));
  assert.equal(phraseQ.hasCodeTokens, false);
  assert.equal(phraseQ.enQuery, "memory & (kv <-> cache) & !(stale <-> log)");
  assert.equal(phraseQ.enFallbackQuery, "");
  assert.equal(phraseQ.codeQuery, "memory & (kv <-> cache) & !(stale <-> log)");
  assert.deepEqual(phraseQ.trgmPatterns, ["%kv cache%"]);

  // Multi-term prose query generates 2-term quorum fallback preserving exclusions
  const proseQ = compilePgTsQueries(
    parseKbQuery("tensor core occupancy ceiling 64 warps -transcript -draft"),
  );
  assert.equal(proseQ.hasCodeTokens, false);
  assert.deepEqual(proseQ.trgmPatterns, []);
  assert.ok(proseQ.enFallbackQuery.includes("(tensor & core)"));
  assert.ok(proseQ.enFallbackQuery.includes(" | "));
  assert.ok(proseQ.enFallbackQuery.endsWith(") & !transcript & !draft"));

  // ILIKE special character escaping (%, _, \)
  const escQ = compilePgTsQueries({
    raw: "a\\b%c_d",
    terms: ["a\\b%c_d"],
    phrases: [],
    excluded: [],
    filters: {},
  });
  assert.deepEqual(escQ.trgmPatterns, ["%a\\\\b\\%c\\_d%"]);
});

test("compilePgTsQueries neutralizes adversarial SQL and tsquery injection inputs", () => {
  const adversarial = [
    "' & | ! ( ) : * < > \\",
    "foo'bar & baz | !qux:(1)*<->\\end",
    "'; DROP TABLE kb_items; --",
    "(((a & ! | ))) ::: *** <<< >>> '''",
    '"" -"" -- ---',
    "CUDA_ERROR_* :* !:*",
  ];
  const forbiddenChars = /['\\;]/;

  for (const input of adversarial) {
    const compiled = compilePgTsQueries(parseKbQuery(input));
    for (const qStr of [compiled.enQuery, compiled.enFallbackQuery, compiled.codeQuery]) {
      assert.equal(forbiddenChars.test(qStr), false, `Unsafe char leaked in "${qStr}"`);
      assert.equal(qStr.includes("& &"), false, `Adjacent & operator in "${qStr}"`);
      assert.equal(qStr.includes("| |"), false, `Adjacent | operator in "${qStr}"`);
      // Verify balanced parentheses
      let depth = 0;
      for (const ch of qStr) {
        if (ch === "(") depth++;
        if (ch === ")") depth--;
        assert.ok(depth >= 0, `Unbalanced ) in "${qStr}"`);
      }
      assert.equal(depth, 0, `Unclosed ( in "${qStr}"`);
    }
  }

  // Hand-crafted dirty KbCompiledQuery bypassing parseKbQuery is also sanitized (incl. NUL bytes)
  const dirty: KbCompiledQuery = {
    raw: "dirty\0raw",
    terms: ["bad'&|!():*<>\\tok\0", "'''&&&", "flash\0_attn"],
    phrases: ["drop'; -- \0table"],
    excluded: ["!evil'()\0"],
    filters: {},
  };
  const out = compilePgTsQueries(dirty);
  assert.equal(out.enQuery, "bad & tok & flash & attn & (drop <-> table) & !evil");
  assert.equal(out.codeQuery, "(bad <-> tok) & (flash <-> attn) & (drop <-> table) & !evil");
  for (const pat of out.trgmPatterns) {
    assert.equal(pat.includes("\0"), false, `NUL byte leaked in trgmPattern "${pat}"`);
  }

  // parseKbQuery strips \0 NUL bytes from raw, terms, phrases, excluded, and filters
  const nulQ = parseKbQuery('flash\0_attn "kv\0 cache" -\0noise kind:fin\0ding');
  assert.equal(nulQ.raw.includes("\0"), false);
  assert.deepEqual(nulQ.terms, ["flash_attn"]);
  assert.deepEqual(nulQ.phrases, ["kv cache"]);
  assert.deepEqual(nulQ.excluded, ["noise"]);
  assert.deepEqual(nulQ.filters, { kinds: ["finding"] });
  const nulCompiled = compilePgTsQueries(nulQ);
  assert.deepEqual(nulCompiled.trgmPatterns, ["%flash\\_attn%"]);
});

test("chunkKbDocument tracks heading stack, keeps fences intact, and preserves exact offsets", () => {
  assert.deepEqual(chunkKbDocument(""), []);
  assert.deepEqual(chunkKbDocument("   \n\t\r\n  "), []);

  const doc = [
    "# Architecture",
    "",
    "Top-level overview of memory layout and dispatch.",
    "",
    "## KV Cache Layout ##",
    "",
    "```python",
    "# This comment must NOT alter headingPath",
    "def alloc_blocks(n):",
    "    return [0] * n",
    "```",
    "",
    "### Paged Attention",
    "",
    "~~~sh",
    "## Tilde fence comment ignored too",
    "echo ok",
    "~~~",
    "",
    "## Scheduling",
    "",
    "Back at level two after popping level three.",
  ].join("\n");

  const chunks = chunkKbDocument(doc, { maxChars: 220, overlapChars: 40 });
  assert.ok(chunks.length >= 4);
  for (let i = 0; i < chunks.length; i++) {
    const c = chunks[i];
    assert.ok(c);
    assert.equal(c.chunkNo, i);
    assert.equal(doc.slice(c.charStart, c.charEnd), c.content);
    assert.ok(c.content.length <= 220);
  }

  assert.equal(chunks[0]?.headingPath, "Architecture");
  const kvChunk = chunks.find((c) => c.content.includes("def alloc_blocks"));
  assert.ok(kvChunk);
  assert.equal(kvChunk.headingPath, "Architecture > KV Cache Layout");
  // Python fence stayed intact in one chunk
  assert.ok(kvChunk.content.includes("```python") && kvChunk.content.includes("```"));
  assert.equal(
    chunks.some((c) => c.headingPath.includes("This comment")),
    false,
  );

  const pagedChunk = chunks.find((c) => c.content.includes("echo ok"));
  assert.ok(pagedChunk);
  assert.equal(pagedChunk.headingPath, "Architecture > KV Cache Layout > Paged Attention");
  assert.ok(pagedChunk.content.includes("~~~sh") && pagedChunk.content.includes("~~~"));

  const schedChunk = chunks.find((c) => c.content.includes("Back at level two"));
  assert.ok(schedChunk);
  assert.equal(schedChunk.headingPath, "Architecture > Scheduling");
});

test("chunkKbDocument applies overlap, splits oversized fences, and never splits UTF-16 surrogates", () => {
  // Overlap across lines within one long section
  const lines = Array.from(
    { length: 12 },
    (_, i) => `Line ${String(i).padStart(2, "0")}: ${"alpha ".repeat(12).trim()}`,
  );
  const longDoc = `# Metrics\n\n${lines.join("\n")}\n`;
  const overlapped = chunkKbDocument(longDoc, { maxChars: 260, overlapChars: 80 });
  assert.ok(overlapped.length >= 3);
  for (let i = 1; i < overlapped.length; i++) {
    const prev = overlapped[i - 1];
    const cur = overlapped[i];
    assert.ok(prev && cur);
    assert.ok(cur.charStart < prev.charEnd, `Chunk ${i} should overlap chunk ${i - 1}`);
    assert.equal(longDoc.slice(cur.charStart, cur.charEnd), cur.content);
  }

  // Never slices backward into a fenced code block for overlap
  const fenceThenProse = [
    "# Code",
    "```ts",
    ...Array.from({ length: 6 }, (_, i) => `export const value_${i} = ${i * 100};`),
    "```",
    "",
    "Trailing prose paragraph explaining the kernel configuration and launch parameters in detail for verification.",
  ].join("\n");
  const fpChunks = chunkKbDocument(fenceThenProse, { maxChars: 220, overlapChars: 60 });
  const proseChunk = fpChunks.find((c) => c.content.includes("Trailing prose paragraph"));
  assert.ok(proseChunk);
  assert.equal(proseChunk.content.includes("export const value_"), false);

  // Oversized single fenced code block is split cleanly
  const bigFence = `\`\`\`cuda\n${"__device__ void k() { float x = 1.0f; }\n".repeat(25)}\`\`\``;
  const splitFence = chunkKbDocument(bigFence, { maxChars: 250, overlapChars: 40 });
  assert.ok(splitFence.length >= 4);
  for (const c of splitFence) {
    assert.equal(bigFence.slice(c.charStart, c.charEnd), c.content);
    assert.ok(c.content.length <= 250);
  }

  // Surrogate pairs (emoji / non-BMP) are NEVER split even with odd maxChars & odd overlapChars
  const emojiDoc = "🚀🧪🔥🎯".repeat(250); // 2000 UTF-16 code units, all surrogate pairs
  const emojiChunks = chunkKbDocument(emojiDoc, { maxChars: 201, overlapChars: 51 });
  assert.ok(emojiChunks.length >= 10);
  for (const c of emojiChunks) {
    assert.equal(emojiDoc.slice(c.charStart, c.charEnd), c.content);
    assert.equal(
      LONE_SURROGATE_RE.test(c.content),
      false,
      `Split surrogate pair in chunk ${c.chunkNo}`,
    );
    assert.equal(c.charStart % 2, 0);
    assert.equal(c.charEnd % 2, 0);
  }

  // Regression: snapStart must never split a surrogate pair when overlap clamps to prevS + 1 / p + 1
  const blockOverlapRepro = `${"🚀"}${"x".repeat(12)}\n${"y".repeat(186)}`;
  const blockReproChunks = chunkKbDocument(blockOverlapRepro, {
    maxChars: 200,
    overlapChars: 100,
  });
  assert.ok(blockReproChunks.length >= 2);
  for (const c of blockReproChunks) {
    assert.equal(blockOverlapRepro.slice(c.charStart, c.charEnd), c.content);
    assert.equal(
      LONE_SURROGATE_RE.test(c.content),
      false,
      `Split surrogate pair in block-overlap repro chunk ${c.chunkNo}`,
    );
  }

  // Regression: emitLarge overlap clamping to p + 1 on a leading surrogate pair (single block > maxChars)
  const emitLargeRepro = `${"🚀"}${"a".repeat(82)} ${"b".repeat(170)}`;
  const emitLargeChunks = chunkKbDocument(emitLargeRepro, { maxChars: 200, overlapChars: 100 });
  assert.ok(emitLargeChunks.length >= 2);
  for (const c of emitLargeChunks) {
    assert.equal(emitLargeRepro.slice(c.charStart, c.charEnd), c.content);
    assert.equal(
      LONE_SURROGATE_RE.test(c.content),
      false,
      `Split surrogate pair in emitLarge repro chunk ${c.chunkNo}`,
    );
  }

  // Regression: oversized fence with surrogate pairs
  const oversizedFenceRepro = `\`\`\`txt\n${"🚀"}${"a".repeat(82)}\n${"🚀"}${"b".repeat(150)}\n${"c".repeat(150)}\n\`\`\``;
  const fenceReproChunks = chunkKbDocument(oversizedFenceRepro, {
    maxChars: 200,
    overlapChars: 100,
  });
  assert.ok(fenceReproChunks.length >= 2);
  for (const c of fenceReproChunks) {
    assert.equal(oversizedFenceRepro.slice(c.charStart, c.charEnd), c.content);
    assert.equal(
      LONE_SURROGATE_RE.test(c.content),
      false,
      `Split surrogate pair in oversized-fence repro chunk ${c.chunkNo}`,
    );
  }
});

test("chunkKbDocument chunks a 5 MB Markdown document in linear time (< 2000 ms)", () => {
  const unit =
    "## Section — Telemetry\n\nHBM3 throughput, asynchronous TMA prefetch stages, register occupancy, and permutation judge blocks verified across sweeps.\n\n```cuda\n__device__ void stage(float* out) { out[0] = 1.0f; }\n```\n\n";
  const bigDoc = unit.repeat(Math.ceil(5_000_000 / unit.length)).slice(0, 5_000_000);
  assert.equal(bigDoc.length, 5_000_000);

  const t0 = performance.now();
  const chunks = chunkKbDocument(bigDoc);
  const elapsedMs = performance.now() - t0;

  assert.ok(chunks.length > 4000, `Expected >4000 chunks, got ${chunks.length}`);
  assert.ok(elapsedMs < 2000, `5 MB chunking took ${elapsedMs.toFixed(1)} ms (limit 2000 ms)`);
  // Verify exact offsets on first, middle, and last chunks
  for (const idx of [0, Math.floor(chunks.length / 2), chunks.length - 1]) {
    const c = chunks[idx];
    assert.ok(c);
    assert.equal(c.chunkNo, idx);
    assert.equal(bigDoc.slice(c.charStart, c.charEnd), c.content);
  }
});

test("authorityForKind and fuseRrfCandidates handle multi-lane fusion, dedupe, quadratic authority, and ties", () => {
  assert.equal(DEFAULT_KIND_AUTHORITY.verdict, 100);
  assert.equal(DEFAULT_KIND_AUTHORITY.finding, 100);
  assert.equal(DEFAULT_KIND_AUTHORITY.decision, 95);
  assert.equal(DEFAULT_KIND_AUTHORITY.experiment, 85);
  assert.equal(DEFAULT_KIND_AUTHORITY.attempt, 85);
  assert.equal(DEFAULT_KIND_AUTHORITY.note, 70);
  assert.equal(DEFAULT_KIND_AUTHORITY.doc, 70);
  assert.equal(DEFAULT_KIND_AUTHORITY.source, 40);
  assert.equal(DEFAULT_KIND_AUTHORITY.transcript, 15);
  assert.equal(authorityForKind("FINDING"), 100);
  assert.equal(authorityForKind("custom_kind"), 50);
  assert.equal(authorityForKind("toString"), 50);

  // Multi-lane boost + metadata preservation + backfill
  const multi = fuseRrfCandidates([
    {
      name: "fts_en",
      weight: 1.0,
      candidates: [
        { itemId: 10, chunkId: 101, score: 0.9, snippet: "en-10", headingPath: "Intro" },
        { itemId: 20, chunkId: 201, score: 0.8, snippet: "en-20", headingPath: "Results" },
      ],
    },
    {
      name: "semantic",
      weight: 1.2,
      candidates: [
        { itemId: 20, score: 0.95 }, // higher contrib but lacks snippet/chunkId -> backfills from fts_en
        { itemId: 30, chunkId: 301, score: 0.7, snippet: "sem-30" },
      ],
    },
  ]);
  assert.equal(multi[0]?.itemId, 20);
  assert.deepEqual(multi[0]?.lanes, ["fts_en", "semantic"]);
  assert.equal(multi[0]?.chunkId, 201);
  assert.equal(multi[0]?.snippet, "en-20");
  assert.equal(multi[0]?.headingPath, "Results");

  // Deduplication + quadratic authority prior: finding (auth=100) beats 52-chunk source distractor (auth=40)
  const distractorChunks = Array.from({ length: 52 }, (_, i) => ({
    itemId: 999,
    chunkId: 1000 + i,
    score: 10 - i * 0.1,
    snippet: `distractor chunk ${i}`,
  }));
  const authHits = fuseRrfCandidates(
    [
      {
        name: "fts_en",
        candidates: [
          ...distractorChunks,
          { itemId: 1, chunkId: 11, score: 0.5, snippet: "curated finding" },
        ],
      },
    ],
    {
      k: 60,
      authorityByItem: new Map([
        [999, 40],
        [1, 100],
      ]),
    },
  );
  assert.equal(authHits.length, 2);
  assert.equal(authHits[0]?.itemId, 1);
  assert.equal(authHits[1]?.itemId, 999);
  // Exact formula verification: (1 / (60 + 2)) * (0.35 + 1^2) vs (1 / (60 + 1)) * (0.35 + 0.4^2)
  assert.ok(Math.abs((authHits[0]?.score ?? 0) - (1 / 62) * 1.35) < 1e-12);
  assert.ok(Math.abs((authHits[1]?.score ?? 0) - (1 / 61) * 0.51) < 1e-12);

  // Deterministic tie-breaking (score DESC, itemId ASC) and limit truncation
  const tied = fuseRrfCandidates(
    [
      { name: "l1", candidates: [{ itemId: 50, score: 1 }] },
      { name: "l2", candidates: [{ itemId: 10, score: 1 }] },
      { name: "l3", candidates: [{ itemId: 30, score: 1 }] },
    ],
    { limit: 2 },
  );
  assert.deepEqual(
    tied.map((h) => h.itemId),
    [10, 30],
  );
  assert.deepEqual(
    fuseRrfCandidates([{ name: "l1", candidates: [{ itemId: 1, score: 1 }] }], { limit: 0 }),
    [],
  );

  // Regression: non-finite authority values (NaN / Infinity) fall back to 50 and never poison scores
  const nonFinite = fuseRrfCandidates(
    [
      {
        name: "fts_en",
        candidates: [
          { itemId: 1, score: 1 },
          { itemId: 2, score: 0.9 },
          { itemId: 3, score: 0.8 },
        ],
      },
    ],
    {
      k: 60,
      authorityByItem: new Map([
        [1, Number.NaN],
        [2, Number.POSITIVE_INFINITY],
        [3, Number.NEGATIVE_INFINITY],
      ]),
    },
  );
  assert.equal(nonFinite.length, 3);
  for (const hit of nonFinite) {
    assert.equal(Number.isFinite(hit.score), true, `Non-finite score for item ${hit.itemId}`);
  }
  assert.ok(Math.abs((nonFinite[0]?.score ?? 0) - (1 / 61) * 0.6) < 1e-12);
  assert.ok(Math.abs((nonFinite[1]?.score ?? 0) - (1 / 62) * 0.6) < 1e-12);
  assert.ok(Math.abs((nonFinite[2]?.score ?? 0) - (1 / 63) * 0.6) < 1e-12);
});
