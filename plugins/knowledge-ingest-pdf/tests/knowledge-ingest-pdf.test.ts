import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { deflateRawSync, deflateSync } from "node:zlib";
import { PGlite, type Transaction } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { createKnowledgeStore, migrateControlDb } from "@thermite/control";
import { isThermiteError } from "@thermite/core/errors";
import { createPluginHost, type PluginSql } from "@thermite/core/plugin";
import {
  createIngestExtractor,
  createKnowledgeIngestPdfPlugin,
  decodeXmlEntities,
  extractDocxToMarkdown,
  extractHtmlToMarkdown,
  extractPdfBuiltin,
  KNOWLEDGE_INGEST_PDF_MANIFEST,
  SUPPORTED_INGEST_MIMES,
  truncateChars,
} from "../src/index.ts";

type Row = Record<string, unknown>;
const WORKER_TS = fileURLToPath(new URL("../src/worker.ts", import.meta.url));
const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const byte of buf) {
    c ^= byte;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

type ZipEntrySpec = {
  name: string;
  data: Buffer;
  method?: 0 | 8;
  fakeUncompSize?: number;
};

function buildZip(entries: readonly ZipEntrySpec[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, "utf8");
    const method = e.method ?? 8;
    const comp = method === 8 ? deflateRawSync(e.data) : e.data;
    const crc = crc32(e.data);
    const uncompSize = e.fakeUncompSize ?? e.data.length;
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(comp.length, 18);
    lfh.writeUInt32LE(uncompSize, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    locals.push(lfh, nameBuf, comp);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(comp.length, 20);
    cd.writeUInt32LE(uncompSize, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(offset, 42);
    centrals.push(cd, nameBuf);

    offset += lfh.length + nameBuf.length + comp.length;
  }
  const cdBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cdBuf, eocd]);
}

function buildPdf(pages: readonly { content: string; compress?: boolean }[]): Buffer {
  const objs: Buffer[] = [];
  const pageIds: number[] = [];
  for (let i = 0; i < pages.length; i++) pageIds.push(3 + i * 2);
  objs.push(Buffer.from("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n", "latin1"));
  const kids = pageIds.map((id) => `${id} 0 R`).join(" ");
  objs.push(
    Buffer.from(`2 0 obj\n<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>\nendobj\n`),
  );
  for (let i = 0; i < pages.length; i++) {
    const p = pages[i];
    if (!p) continue;
    const pid = 3 + i * 2;
    const cid = pid + 1;
    objs.push(
      Buffer.from(`${pid} 0 obj\n<< /Type /Page /Parent 2 0 R /Contents ${cid} 0 R >>\nendobj\n`),
    );
    const raw = Buffer.from(p.content, "latin1");
    const body = p.compress ? deflateSync(raw) : raw;
    const filter = p.compress ? " /Filter /FlateDecode" : "";
    objs.push(
      Buffer.concat([
        Buffer.from(`${cid} 0 obj\n<< /Length ${body.length}${filter} >>\nstream\n`, "latin1"),
        body,
        Buffer.from("\nendstream\nendobj\n", "latin1"),
      ]),
    );
  }
  return Buffer.concat([Buffer.from("%PDF-1.4\n", "latin1"), ...objs, Buffer.from("%%EOF\n")]);
}

function buildSampleDocx(documentXml: string): Buffer {
  const ct =
    '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>';
  return buildZip([
    { name: "[Content_Types].xml", data: Buffer.from(ct, "utf8") },
    { name: "word/document.xml", data: Buffer.from(documentXml, "utf8") },
  ]);
}

async function makePgSql(): Promise<PluginSql & { end(): Promise<void> }> {
  const db = new PGlite("memory://", { extensions: { pg_trgm } });
  await db.waitReady;
  const compile = (strings: TemplateStringsArray, values: readonly unknown[]) => {
    let text = strings[0] ?? "";
    for (let i = 0; i < values.length; i++) text += `$${i + 1}${strings[i + 1] ?? ""}`;
    return { text, params: [...values] };
  };
  const wrap = (t: Pick<PGlite, "query"> | Pick<Transaction, "query">): PluginSql => {
    const fn = (async <T extends Row = Row>(s: TemplateStringsArray, ...v: readonly unknown[]) => {
      const { text, params } = compile(s, v);
      return (await t.query<T>(text, params)).rows;
    }) as PluginSql;
    fn.unsafe = async <T extends Row = Row>(q: string, p?: readonly unknown[]) =>
      (await t.query<T>(q, p ? [...p] : undefined)).rows;
    return fn;
  };
  const sql = wrap(db) as PluginSql & { end(): Promise<void> };
  sql.begin = <T>(fn: (tx: PluginSql) => Promise<T>) => db.transaction((tx) => fn(wrap(tx)));
  sql.end = () => db.close();
  return sql;
}

async function assertPidDead(pid: number): Promise<void> {
  try {
    process.kill(pid, 0);
  } catch (err) {
    assert.ok(err instanceof Error && "code" in err && err.code === "ESRCH");
    return;
  }
  if (process.platform === "linux") {
    try {
      const stat = await fs.readFile(`/proc/${pid}/stat`, "utf8");
      const state = stat.slice(stat.lastIndexOf(")") + 2).split(" ", 1)[0];
      assert.equal(state, "Z", `Expected PID ${pid} to be dead or zombie, got state "${state}"`);
      return;
    } catch (err) {
      if (err instanceof Error && "code" in err && err.code === "ENOENT") return;
      throw err;
    }
  }
  assert.fail(`Process ${pid} is still alive`);
}

async function waitForFileLines(
  filePath: string,
  count: number,
  timeoutMs = 4_000,
): Promise<string[]> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      const lines = (await fs.readFile(filePath, "utf8")).trim().split(/\r?\n/).filter(Boolean);
      if (lines.length >= count) return lines;
    } catch {
      // Wait for worker to create PID file.
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for ${count} lines in ${filePath}`);
}

test("pure helpers: decodeXmlEntities (no double-decode), truncateChars (surrogate-safe), HTML, DOCX, PDF", () => {
  assert.equal(
    decodeXmlEntities("&amp;lt;script&amp;gt; &quot;hi&quot; &#65;&#x42;&#0; &unknown;"),
    '&lt;script&gt; "hi" AB &unknown;',
  );
  assert.equal(truncateChars("hello world", 5), "hello");
  assert.equal(truncateChars("a\u{1F680}b", 2), "a");
  assert.equal(truncateChars("a\u{1F680}b", 3), "a\u{1F680}");

  const html = `<!doctype html>
  <html>
    <head>
      <style>.hidden { color: red; }</style>
      <script>const secret = "NEVER_SHOW";</script>
    </head>
    <body>
      <!-- hidden html comment -->
      <h1>Roofline &amp; Memory &amp;lt;v1&amp;gt;</h1>
      <h2>Details</h2>
      <p>Achieved <b>3.1 TB/s</b>.<br/>Second line.</p>
      <ul><li>First item</li><li>Second item</li></ul>
      <svg><svg><text>SVG_SECRET</text></svg>SVG_OUTER</svg>
      <noscript>NOSCRIPT_SECRET</noscript>
      <script>UNCLOSED_SCRIPT_SECRET`;
  const hOut = extractHtmlToMarkdown(html);
  assert.match(hOut.text, /^# Roofline & Memory &lt;v1&gt;/m);
  assert.match(hOut.text, /^## Details$/m);
  assert.match(hOut.text, /Achieved 3\.1 TB\/s\.\nSecond line\./);
  assert.match(hOut.text, /- First item\n- Second item/);
  for (const leak of [
    "NEVER_SHOW",
    "hidden html comment",
    "SVG_SECRET",
    "SVG_OUTER",
    "NOSCRIPT_SECRET",
    "UNCLOSED_SCRIPT_SECRET",
    "color: red",
  ]) {
    assert.ok(!hOut.text.includes(leak), `HTML leaked stripped content: ${leak}`);
  }
  const hTrunc = extractHtmlToMarkdown(html, { maxChars: 24 });
  assert.equal(hTrunc.text.length, 24);
  assert.match(hTrunc.note ?? "", /truncated to 24 chars/);

  // PDF: plain + FlateDecode + escapes + hex + UTF-16BE + TJ kerning + maxPages cap
  const pdfBuf = buildPdf([
    {
      content:
        "BT /F1 12 Tf 72 720 Td (Intro \\(Page 1\\) \\050ok\\051) Tj 0 -14 Td [(Roof) -10 (line) -260 (Bandwidth)] TJ ET",
      compress: false,
    },
    {
      content: "BT /F1 12 Tf <54656E736F72> Tj 0 -14 Td <FEFF004700500055> Tj ET",
      compress: true,
    },
    { content: "BT (Page Three Omitted) Tj ET", compress: true },
    { content: "BT (Page Four Omitted) Tj ET", compress: false },
  ]);
  const fullPdf = extractPdfBuiltin(pdfBuf, { maxChars: 10_000, maxPages: 10 });
  assert.equal(fullPdf.pages, 4);
  assert.ok(fullPdf.text.includes("Intro (Page 1) (ok)"));
  assert.ok(fullPdf.text.includes("Roofline Bandwidth"));
  assert.ok(fullPdf.text.includes("Tensor"));
  assert.ok(fullPdf.text.includes("GPU"));
  assert.ok(fullPdf.text.includes("Page Four Omitted"));

  const cappedPdf = extractPdfBuiltin(pdfBuf, { maxChars: 10_000, maxPages: 2 });
  assert.equal(cappedPdf.pages, 2);
  assert.match(cappedPdf.note ?? "", /truncated to 2 pages/);
  assert.ok(cappedPdf.text.includes("Roofline Bandwidth"));
  assert.ok(cappedPdf.text.includes("Tensor"));
  assert.ok(!cappedPdf.text.includes("Page Three Omitted"));

  // Cyclic PDF /Pages /Kids tree must terminate cleanly without hanging
  const cyclicPdf = Buffer.from(
    "%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [2 0 R] >> endobj\n%%EOF\n",
  );
  const cycRes = extractPdfBuiltin(cyclicPdf);
  assert.equal(cycRes.text, "");

  // Encrypted PDF rejected cleanly
  const encPdf = Buffer.from(
    "%PDF-1.4\n1 0 obj << /Type /Catalog /Encrypt 2 0 R >> endobj\n2 0 obj << /Filter /Standard >> endobj\n%%EOF\n",
  );
  assert.throws(
    () => extractPdfBuiltin(encPdf),
    (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR",
  );

  // DOCX: Heading1/Heading2 + paragraphs + tabs/breaks + XML entities (clean OOXML without DTD)
  const docxXml = `<?xml version="1.0" encoding="UTF-8"?>
  <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
    <w:body>
      <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Warp Occupancy &amp; Latency</w:t></w:r></w:p>
      <w:p w:rsidR="001"/>
      <w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>Kernel Summary</w:t></w:r></w:p>
      <w:p><w:r><w:t>ColA</w:t><w:tab/><w:t>ColB</w:t><w:br/><w:t>Escaped &amp;lt;tag&amp;gt;</w:t></w:r></w:p>
    </w:body>
  </w:document>`;
  const docxOut = extractDocxToMarkdown(buildSampleDocx(docxXml));
  assert.match(docxOut.text, /^# Warp Occupancy & Latency$/m);
  assert.match(docxOut.text, /^## Kernel Summary$/m);
  assert.ok(docxOut.text.includes("ColA ColB"));
  assert.ok(docxOut.text.includes("Escaped &lt;tag&gt;"));

  // MEDIUM #8: DOCX DTD / ENTITY declarations (including quoted "]>") MUST be rejected per ECMA-376
  const xxeDocx = `<?xml version="1.0"?><!DOCTYPE doc [ <!ENTITY xxe SYSTEM "file:///etc/passwd"> ]><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>&xxe;</w:t></w:r></w:p></w:body></w:document>`;
  assert.throws(
    () => extractDocxToMarkdown(buildSampleDocx(xxeDocx)),
    (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR",
  );
  const quotedBypassDocx = `<?xml version="1.0"?><!DOCTYPE doc [ <!ENTITY x "]>"> <w:p><w:r><w:t>LEAKED</w:t></w:r></w:p> ]><w:document><w:body/></w:document>`;
  assert.throws(
    () => extractDocxToMarkdown(buildSampleDocx(quotedBypassDocx)),
    (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR",
  );

  // Crafted DOCX ZIP bombs (both honest-header and lying-header) rejected cleanly!
  const bombPayload = Buffer.alloc(2 * 1024 * 1024, 0x41);
  const honestBomb = buildZip([{ name: "word/document.xml", data: bombPayload }]);
  assert.throws(
    () => extractDocxToMarkdown(honestBomb, { maxUncompressedBytes: 512 * 1024 }),
    (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR",
  );
  const lyingBomb = buildZip([
    { name: "word/document.xml", data: bombPayload, fakeUncompSize: 64 },
  ]);
  assert.throws(
    () => extractDocxToMarkdown(lyingBomb),
    (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR",
  );

  // Crafted PDF FlateDecode bomb rejected cleanly!
  const pdfBomb = buildPdf([{ content: "A".repeat(2 * 1024 * 1024), compress: true }]);
  assert.throws(
    () => extractPdfBuiltin(pdfBomb),
    (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR",
  );

  // DOCX stored entry (method 0), missing word/document.xml, and multi-entry cumulative size bomb
  const storedDocx = buildZip([
    {
      name: "word/document.xml",
      data: Buffer.from(
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Stored XML</w:t></w:r></w:p></w:body></w:document>',
      ),
      method: 0,
    },
  ]);
  assert.equal(extractDocxToMarkdown(storedDocx).text, "Stored XML");
  const noDocXml = buildZip([{ name: "other.txt", data: Buffer.from("hello") }]);
  assert.throws(
    () => extractDocxToMarkdown(noDocXml),
    (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR",
  );
  const cumBomb = buildZip([
    { name: "pad1.bin", data: Buffer.alloc(400_000, 0x42), method: 0 },
    { name: "pad2.bin", data: Buffer.alloc(400_000, 0x43), method: 0 },
    {
      name: "word/document.xml",
      data: Buffer.from("<w:document><w:body/></w:document>"),
      method: 0,
    },
  ]);
  assert.throws(
    () => extractDocxToMarkdown(cumBomb, { maxUncompressedBytes: 500_000 }),
    (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR",
  );

  // Multi-stream PDF page (/Contents [4 0 R 5 0 R]) + XHTML table
  const multiStreamPdf = Buffer.from(
    "%PDF-1.4\n" +
      "1 0 obj << /Pages 2 0 R /Type /Catalog >> endobj\n" +
      "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n" +
      "3 0 obj << /Type /Page /Parent 2 0 R /Contents [4 0 R 5 0 R] >> endobj\n" +
      "4 0 obj << /Length 19 >>\nstream\nBT (First Half) Tj ET\nendstream\nendobj\n" +
      "5 0 obj << /Length 20 >>\nstream\nBT (Second Half) Tj ET\nendstream\nendobj\n%%EOF\n",
  );
  const msOut = extractPdfBuiltin(multiStreamPdf);
  assert.equal(msOut.pages, 1);
  assert.ok(msOut.text.includes("First Half") && msOut.text.includes("Second Half"));

  const xhtml = `<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><body><table><tr><th>Metric</th><th>Score</th></tr><tr><td>Throughput</td><td>99.1</td></tr></table></body></html>`;
  const xOut = extractHtmlToMarkdown(xhtml);
  assert.ok(xOut.text.includes("Metric | Score"));
  assert.ok(xOut.text.includes("Throughput | 99.1"));
});

test("PluginHost + createKnowledgeStore end-to-end: PDF, HTML, DOCX & extensionless blob indexed & searchable", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kb-ingest-e2e-"));
  const sql = await makePgSql();
  const host = createPluginHost({
    thermiteVersion: "1.0.0",
    callAction: async () => {
      throw new Error("unused");
    },
  });
  try {
    await migrateControlDb(sql);
    const plugin = createKnowledgeIngestPdfPlugin({ preferPdftotext: false });
    const manifest = await host.load({
      ...plugin,
      settings: { allowedRoots: JSON.stringify([dir]) },
    });
    assert.equal(manifest.name, "knowledge-ingest-pdf");
    assert.equal(manifest.version, "1.0.0");
    assert.equal(KNOWLEDGE_INGEST_PDF_MANIFEST.license, "Apache-2.0");
    assert.equal(host.kb.extractors.length, 1);
    assert.deepEqual(host.kb.extractors[0]?.mimeTypes, SUPPORTED_INGEST_MIMES);

    const kb = createKnowledgeStore({ sql, pluginHost: host, queryTimeoutMs: 10_000 });
    const col = await kb.createCollection({ name: "papers", kind: "shared" });

    const pdfPath = path.join(dir, "roofline.pdf");
    const htmlPath = path.join(dir, "notes.html");
    const docxPath = path.join(dir, "report.docx");
    const rawBlobPath = path.join(dir, "sha256_deadbeef");

    await fs.writeFile(
      pdfPath,
      buildPdf([
        { content: "BT (Roofline peak achieved 3840 GBps on tiled matmul) Tj ET", compress: true },
        { content: "BT (Page two tensor pipeline notes) Tj ET", compress: false },
      ]),
    );
    await fs.writeFile(
      htmlPath,
      "<html><head><script>alert(1)</script></head><body><h1>FlashKV Guide</h1><p>Swizzled bank layout eliminates shared memory conflicts.</p></body></html>",
    );
    await fs.writeFile(
      docxPath,
      buildSampleDocx(
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
          '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Quantization Findings</w:t></w:r></w:p>' +
          "<w:p><w:r><w:t>Subchannel fp8 scaling preserves perplexity within 0.02 points.</w:t></w:r></w:p>" +
          "</w:body></w:document>",
      ),
    );
    await fs.writeFile(
      rawBlobPath,
      buildPdf([
        {
          content: "BT (Extensionless magic sniffed magnetohydrodynamics kernel) Tj ET",
          compress: true,
        },
      ]),
    );

    const pdfItem = await kb.writeItem({
      collectionId: col.collectionId,
      kind: "source",
      title: "Roofline Paper",
      content: "",
      mime: "application/pdf",
      blobPath: pdfPath,
      syncIndex: true,
    });
    const htmlItem = await kb.writeItem({
      collectionId: col.collectionId,
      kind: "doc",
      title: "FlashKV HTML",
      content: "",
      mime: "text/html",
      blobPath: htmlPath,
      syncIndex: true,
    });
    const docxItem = await kb.writeItem({
      collectionId: col.collectionId,
      kind: "source",
      title: "Quantization DOCX",
      content: "",
      mime: DOCX_MIME,
      blobPath: docxPath,
      syncIndex: true,
    });
    const rawItem = await kb.writeItem({
      collectionId: col.collectionId,
      kind: "source",
      title: "Sniffed Blob",
      content: "",
      mime: "application/pdf",
      blobPath: rawBlobPath,
      syncIndex: true,
    });

    assert.ok(
      pdfItem.blobSha256 && htmlItem.blobSha256 && docxItem.blobSha256 && rawItem.blobSha256,
    );

    const r1 = await kb.search({
      query: "tiled matmul 3840",
      scope: { collectionIds: [col.collectionId] },
    });
    assert.equal(r1.hits[0]?.itemId, pdfItem.itemId);

    const r2 = await kb.search({
      query: "swizzled bank layout",
      scope: { collectionIds: [col.collectionId] },
    });
    assert.equal(r2.hits[0]?.itemId, htmlItem.itemId);
    assert.ok(r2.hits[0]?.headingPath?.includes("FlashKV Guide"));

    const r3 = await kb.search({
      query: "subchannel fp8 scaling",
      scope: { collectionIds: [col.collectionId] },
    });
    assert.equal(r3.hits[0]?.itemId, docxItem.itemId);
    assert.ok(r3.hits[0]?.headingPath?.includes("Quantization Findings"));

    const r4 = await kb.search({
      query: "magnetohydrodynamics",
      scope: { collectionIds: [col.collectionId] },
    });
    assert.equal(r4.hits[0]?.itemId, rawItem.itemId);

    const storedHtml = await kb.getItem(htmlItem.itemId);
    assert.ok(storedHtml && !storedHtml.content.includes("alert(1)"));
  } finally {
    await sql.end();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("security & resilience: maxBytes, allowedRoots traversal/symlink, corrupt binaries, worker stdin/stdout", async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "kb-ingest-sec-"));
  const safeDir = path.join(base, "allowed");
  const siblingDir = path.join(base, "allowed-evil");
  const outsideDir = path.join(base, "outside");
  try {
    await Promise.all([fs.mkdir(safeDir), fs.mkdir(siblingDir), fs.mkdir(outsideDir)]);
    const goodHtml = path.join(safeDir, "ok.html");
    const bigHtml = path.join(safeDir, "big.html");
    const outsideHtml = path.join(outsideDir, "secret.html");
    const siblingHtml = path.join(siblingDir, "peer.html");
    const escapeLink = path.join(safeDir, "escape.html");
    const danglingLink = path.join(safeDir, "dangling.html");

    await fs.writeFile(goodHtml, "<h1>Safe</h1><p>Allowed body</p>");
    await fs.writeFile(bigHtml, `<p>${"X".repeat(4096)}</p>`);
    await fs.writeFile(outsideHtml, "<h1>Secret</h1>");
    await fs.writeFile(siblingHtml, "<h1>Sibling</h1>");
    await fs.symlink(outsideHtml, escapeLink);
    await fs.symlink(path.join(outsideDir, "missing.html"), danglingLink);

    const ext = createIngestExtractor({ allowedRoots: [safeDir], preferPdftotext: false });
    const sig = AbortSignal.timeout(10_000);

    const ok = await ext.extract(goodHtml, { maxChars: 1000 }, sig);
    assert.equal(ok.text, "# Safe\n\nAllowed body");

    // maxBytes refusal BEFORE reading
    await assert.rejects(
      () => ext.extract(bigHtml, { maxChars: 10_000, maxBytes: 1024 }, sig),
      (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR" && /maxBytes/.test(e.message),
    );

    // allowedRoots: .. traversal, sibling prefix collision, symlink escape, dangling escape
    await assert.rejects(
      () =>
        ext.extract(path.join(safeDir, "..", "outside", "secret.html"), { maxChars: 1000 }, sig),
      (e) => isThermiteError(e) && e.code === "FORBIDDEN",
    );
    await assert.rejects(
      () => ext.extract(siblingHtml, { maxChars: 1000 }, sig),
      (e) => isThermiteError(e) && e.code === "FORBIDDEN",
    );
    await assert.rejects(
      () => ext.extract(escapeLink, { maxChars: 1000 }, sig),
      (e) => isThermiteError(e) && e.code === "FORBIDDEN",
    );
    await assert.rejects(
      () => ext.extract(danglingLink, { maxChars: 1000 }, sig),
      (e) => isThermiteError(e) && e.code === "FORBIDDEN",
    );

    // Non-regular file (directory) and missing file
    await assert.rejects(
      () => ext.extract(safeDir, { maxChars: 1000 }, sig),
      (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR",
    );
    await assert.rejects(
      () => ext.extract(path.join(safeDir, "nope.pdf"), { maxChars: 1000 }, sig),
      (e) => isThermiteError(e) && e.code === "NOT_FOUND",
    );

    // Corrupt binary files across all formats fail cleanly with ThermiteError
    const garbage = Buffer.from([0x00, 0xff, 0xde, 0xad, 0xbe, 0xef, 0x13, 0x37, 0x00, 0x42]);
    for (const name of ["corrupt.pdf", "corrupt.docx", "corrupt.html", "corrupt.bin"]) {
      const p = path.join(safeDir, name);
      await fs.writeFile(p, garbage);
      await assert.rejects(
        () => ext.extract(p, { maxChars: 1000 }, sig),
        (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR",
      );
    }

    // Direct worker.ts stdin/stdout contract check
    const pdfPath = path.join(safeDir, "direct.pdf");
    await fs.writeFile(
      pdfPath,
      buildPdf([{ content: "BT (Direct Worker JSON) Tj ET", compress: true }]),
    );
    const directOut = await new Promise<string>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", WORKER_TS],
        { stdio: ["pipe", "pipe", "pipe"] },
      );
      let [stdout, stderr] = ["", ""];
      child.stdout.on("data", (d) => {
        stdout += String(d);
      });
      child.stderr.on("data", (d) => {
        stderr += String(d);
      });
      child.on("close", (code) => {
        if (code !== 0) reject(new Error(`worker exit ${code}: ${stderr}`));
        else resolve(stdout);
      });
      child.stdin.end(
        JSON.stringify({
          path: pdfPath,
          mime: "application/pdf",
          limits: { maxChars: 1000, maxPages: 5 },
          preferPdftotext: false,
        }),
      );
    });
    const parsed = JSON.parse(directOut) as { text: string; pages?: number };
    assert.equal(parsed.text, "Direct Worker JSON");
    assert.equal(parsed.pages, 1);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test("process isolation: timeoutMs, AbortSignal, and plugin unload kill entire -pgid group (including grandchild)", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kb-ingest-pgid-"));
  try {
    const sample = path.join(dir, "sample.html");
    const pidFile = path.join(dir, "pids.txt");
    const hangWorker = path.join(dir, "hang-worker.ts");
    await fs.writeFile(sample, "<p>placeholder</p>");
    await fs.writeFile(
      hangWorker,
      `import { spawn } from "node:child_process";
import fs from "node:fs";
process.on("SIGTERM", () => {});
const gc = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"], {
  stdio: "ignore",
});
fs.writeFileSync(${JSON.stringify(pidFile)}, process.pid + "\\n" + gc.pid + "\\n");
setInterval(() => {}, 1000);
`,
    );

    const ext = createIngestExtractor({ workerPath: hangWorker, killGraceMs: 120 });

    // 1. Timeout kills both SIGTERM-ignoring worker and its grandchild via -pgid SIGKILL
    await assert.rejects(
      () => ext.extract(sample, { maxChars: 1000, timeoutMs: 700 }, new AbortController().signal),
      (e) => isThermiteError(e) && e.code === "INTERNAL" && /timed out/.test(e.message),
    );
    const timeoutPids = (await waitForFileLines(pidFile, 2)).map(Number);
    for (const pid of timeoutPids) await assertPidDead(pid);

    // 2. AbortSignal kills both worker and grandchild via -pgid
    await fs.rm(pidFile, { force: true });
    const ac = new AbortController();
    const abortPromise = ext.extract(sample, { maxChars: 1000, timeoutMs: 15_000 }, ac.signal);
    const abortPids = (await waitForFileLines(pidFile, 2)).map(Number);
    ac.abort("cancelled");
    await assert.rejects(
      () => abortPromise,
      (e) => isThermiteError(e) && e.code === "INTERNAL" && /aborted/.test(e.message),
    );
    for (const pid of abortPids) await assertPidDead(pid);

    // 3. Pre-aborted signal fails immediately without spawning
    const preAborted = new AbortController();
    preAborted.abort();
    await assert.rejects(
      () => ext.extract(sample, { maxChars: 1000, timeoutMs: 5_000 }, preAborted.signal),
      (e) => isThermiteError(e) && e.code === "INTERNAL" && /aborted/.test(e.message),
    );

    // 4. PluginHost.unload aborts & kills in-flight worker process group
    await fs.rm(pidFile, { force: true });
    const host = createPluginHost({
      thermiteVersion: "1.0.0",
      callAction: async () => {
        throw new Error("unused");
      },
    });
    await host.load(createKnowledgeIngestPdfPlugin({ workerPath: hangWorker, killGraceMs: 120 }));
    const registered = host.kb.extractors[0];
    assert.ok(registered);
    const unloadPromise = registered.extract(
      sample,
      { maxChars: 1000, timeoutMs: 15_000 },
      new AbortController().signal,
    );
    const unloadPids = (await waitForFileLines(pidFile, 2)).map(Number);
    await host.unload("knowledge-ingest-pdf");
    // MEDIUM #13: unload() MUST have already awaited full -pgid drain before resolving!
    for (const pid of unloadPids) await assertPidDead(pid);
    await assert.rejects(
      () => unloadPromise,
      (e) => isThermiteError(e) && e.code === "INTERNAL" && /aborted/.test(e.message),
    );

    // 5. Worker stdout overflow triggers -pgid kill and VALIDATION_ERROR
    const floodWorker = path.join(dir, "flood-worker.ts");
    await fs.writeFile(
      floodWorker,
      `const chunk = Buffer.alloc(65536, 0x41); for (let i = 0; i < 32; i++) process.stdout.write(chunk);\n`,
    );
    const floodExt = createIngestExtractor({ workerPath: floodWorker, killGraceMs: 100 });
    await assert.rejects(
      () =>
        floodExt.extract(sample, { maxChars: 100, timeoutMs: 5_000 }, new AbortController().signal),
      (e) =>
        isThermiteError(e) && e.code === "VALIDATION_ERROR" && /output exceeded/.test(e.message),
    );

    // 6. Invalid plugin settings fail at load time & empty allowedRoots denies by default
    await assert.rejects(
      () =>
        host.load({
          ...createKnowledgeIngestPdfPlugin(),
          settings: { preferPdftotext: "maybe" },
        }),
      (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR",
    );
    await assert.rejects(
      () =>
        host.load({
          ...createKnowledgeIngestPdfPlugin(),
          settings: { allowedRoots: "[bad-json" },
        }),
      (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR",
    );
    const denyAll = createIngestExtractor({ allowedRoots: [] });
    await assert.rejects(
      () => denyAll.extract(sample, { maxChars: 100 }, new AbortController().signal),
      (e) => isThermiteError(e) && e.code === "FORBIDDEN",
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("audit regressions: O(N) HTML/DOCX, unclosed comments/scripts, PDF amp/trailer/depth, ZIP hygiene, oracle-free confinement, ceiling clamping, pdftotext stdin", async () => {
  // HIGH #2: Linear O(N) HTML & DOCX parsing on pathological unclosed tags/comments
  const t0 = performance.now();
  assert.equal(extractHtmlToMarkdown("<!--".repeat(40_000)).text, "");
  assert.equal(extractHtmlToMarkdown("<h1>".repeat(40_000)).text, "");
  assert.equal(extractHtmlToMarkdown("<p ".repeat(40_000)).text, "");
  const hugeDocxP = buildZip([
    {
      name: "word/document.xml",
      data: Buffer.from(`<w:document><w:body>${"<w:p>".repeat(20_000)}</w:body></w:document>`),
      method: 0,
    },
  ]);
  const hugeDocxT = buildZip([
    {
      name: "word/document.xml",
      data: Buffer.from(
        `<w:document><w:body><w:p>${"<w:t>".repeat(20_000)}</w:p></w:body></w:document>`,
      ),
      method: 0,
    },
  ]);
  assert.equal(extractDocxToMarkdown(hugeDocxP).text, "");
  assert.equal(extractDocxToMarkdown(hugeDocxT).text, "");
  assert.ok(
    performance.now() - t0 < 2_000,
    "Pathological HTML/DOCX inputs must parse in linear time",
  );

  // HIGH #4 & LOW #20: Unclosed HTML <!-- comment and unclosed <script ... (no '>') stripped to EOF
  assert.equal(extractHtmlToMarkdown("<p>Visible</p><!-- SECRET_UNCLOSED").text, "Visible");
  assert.equal(extractHtmlToMarkdown("<p>Visible</p><!-- foo > SECRET_AFTER_GT").text, "Visible");
  assert.equal(
    extractHtmlToMarkdown('<p>Visible</p><script src="x" onload=alert(1)').text,
    "Visible",
  );

  // HIGH #3: Uncompressed PDF /Contents reference amplification bomb rejected cleanly
  const bigStream = `BT (${"A".repeat(100_000)}) Tj ET`;
  const refs500 = Array.from({ length: 500 }, () => "4 0 R").join(" ");
  const ampPdf = Buffer.from(
    `%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n` +
      `2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n` +
      `3 0 obj << /Type /Page /Parent 2 0 R /Contents [${refs500}] >> endobj\n` +
      `4 0 obj << /Length ${bigStream.length} >>\nstream\n${bigStream}\nendstream\nendobj\n%%EOF\n`,
  );
  assert.throws(
    () => extractPdfBuiltin(ampPdf, { maxChars: 500_000, maxUncompressedBytes: 2 * 1024 * 1024 }),
    (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR",
  );

  // MEDIUM #9: Standard PDF trailer << ... /Encrypt N 0 R >> rejected, while stream text ignored
  const trailerEncPdf = Buffer.from(
    "%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n" +
      "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n" +
      "3 0 obj << /Type /Page /Parent 2 0 R /Contents 4 0 R >> endobj\n" +
      "4 0 obj << /Length 12 >>\nstream\nBT (abc) Tj ET\nendstream\nendobj\n" +
      "trailer << /Size 6 /Root 1 0 R /Encrypt 5 0 R >>\n%%EOF\n",
  );
  assert.throws(
    () => extractPdfBuiltin(trailerEncPdf),
    (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR",
  );
  const literalTrailerPdf = buildPdf([
    { content: "BT (trailer << /Encrypt 5 0 R >> literal text) Tj ET", compress: false },
  ]);
  assert.ok(extractPdfBuiltin(literalTrailerPdf).text.includes("literal text"));

  // MEDIUM #10: 15,000-deep non-cyclic /Pages /Kids chain fails cleanly without stack overflow
  const deepParts = ["%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n"];
  for (let i = 2; i <= 15_001; i++) {
    deepParts.push(`${i} 0 obj << /Type /Pages /Kids [${i + 1} 0 R] /Count 1 >> endobj\n`);
  }
  deepParts.push("15002 0 obj << /Type /Page /Parent 15001 0 R >> endobj\n%%EOF\n");
  assert.throws(
    () => extractPdfBuiltin(Buffer.from(deepParts.join(""))),
    (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR",
  );

  // LOW #19: ZIP differential hygiene (traversal entry, duplicate document.xml, LFH/CD mismatch)
  const validXml = Buffer.from(
    "<w:document><w:body><w:p><w:r><w:t>ok</w:t></w:r></w:p></w:body></w:document>",
  );
  const travZip = buildZip([
    { name: "../../../etc/passwd", data: Buffer.from("x") },
    { name: "word/document.xml", data: validXml },
  ]);
  assert.throws(
    () => extractDocxToMarkdown(travZip),
    (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR",
  );
  const dupZip = buildZip([
    { name: "word/document.xml", data: validXml },
    { name: "word/document.xml", data: validXml },
  ]);
  assert.throws(
    () => extractDocxToMarkdown(dupZip),
    (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR",
  );
  // Spoof LFH filename / method mismatch relative to Central Directory
  const spoofZip = Buffer.from(
    buildZip([{ name: "word/document.xml", data: validXml, method: 8 }]),
  );
  spoofZip.write("evil/spoofed.txt!", 30, "utf8");
  assert.throws(
    () => extractDocxToMarkdown(spoofZip),
    (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR",
  );

  // MEDIUM #11 (oracle-free allowedRoots), MEDIUM #7 (ceiling clamping), LOW #20 (<!-- sniffing), HIGH #5 (pdftotext stdin)
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "kb-ingest-reg-"));
  const safeDir = path.join(base, "safe");
  const outDir = path.join(base, "outside");
  const binDir = path.join(base, "bin");
  try {
    await Promise.all([
      fs.mkdir(path.join(safeDir, "sub"), { recursive: true }),
      fs.mkdir(outDir, { recursive: true }),
      fs.mkdir(binDir, { recursive: true }),
    ]);
    await fs.writeFile(path.join(outDir, "exists.html"), "<p>outside</p>");
    await fs.writeFile(path.join(safeDir, "ok.html"), "<p>inside</p>");
    await fs.symlink(outDir, path.join(safeDir, "dirlink"));
    await fs.symlink(path.join(outDir, "missing.html"), path.join(safeDir, "link2"));
    await fs.symlink(path.join(safeDir, "link2"), path.join(safeDir, "link1"));
    await fs.symlink(path.join(safeDir, "loopB"), path.join(safeDir, "loopA"));
    await fs.symlink(path.join(safeDir, "loopA"), path.join(safeDir, "loopB"));
    await fs.symlink("../ok.html", path.join(safeDir, "sub", "rel-inside.html"));

    const ext = createIngestExtractor({ allowedRoots: [safeDir], preferPdftotext: false });
    const sig = AbortSignal.timeout(10_000);
    // Both existing and missing paths through dirlink AND chained dangling symlinks MUST return FORBIDDEN
    for (const p of [
      path.join(safeDir, "dirlink", "exists.html"),
      path.join(safeDir, "dirlink", "missing.html"),
      path.join(safeDir, "link1"),
      path.join(safeDir, "loopA"),
    ]) {
      await assert.rejects(
        () => ext.extract(p, { maxChars: 1000 }, sig),
        (e) => isThermiteError(e) && e.code === "FORBIDDEN",
      );
    }
    // Valid internal relative symlink succeeds!
    assert.equal(
      (await ext.extract(path.join(safeDir, "sub", "rel-inside.html"), { maxChars: 1000 }, sig))
        .text,
      "inside",
    );

    // LOW #20: Extensionless HTML starting with <!-- sniffed cleanly
    const commentBlob = path.join(safeDir, "blob_comment_html");
    await fs.writeFile(commentBlob, "<!-- header --><h1>Sniffed Comment HTML</h1>");
    assert.equal(
      (await ext.extract(commentBlob, { maxChars: 1000 }, sig)).text,
      "# Sniffed Comment HTML",
    );

    // MEDIUM #7: Operator plugin ceilings clamp caller-provided limits (maxBytes, maxPages, timeoutMs)
    const tightExt = createIngestExtractor({
      allowedRoots: [safeDir],
      maxBytes: 600,
      maxPages: 1,
      preferPdftotext: false,
    });
    const largeFile = path.join(safeDir, "large.html");
    await fs.writeFile(largeFile, `<p>${"Z".repeat(1200)}</p>`);
    await assert.rejects(
      () => tightExt.extract(largeFile, { maxChars: 10_000, maxBytes: 10_000 }, sig),
      (e) => isThermiteError(e) && e.code === "VALIDATION_ERROR" && /maxBytes/.test(e.message),
    );
    const twoPagePdf = path.join(safeDir, "two.pdf");
    await fs.writeFile(
      twoPagePdf,
      buildPdf([
        { content: "BT (Page One Kept) Tj ET" },
        { content: "BT (Page Two Clamped) Tj ET" },
      ]),
    );
    const clampedPdf = await tightExt.extract(twoPagePdf, { maxChars: 10_000, maxPages: 10 }, sig);
    assert.equal(clampedPdf.pages, 1);
    assert.ok(
      clampedPdf.text.includes("Page One Kept") && !clampedPdf.text.includes("Page Two Clamped"),
    );
    const slowWorker = path.join(base, "slow-worker.ts");
    await fs.writeFile(slowWorker, "setInterval(() => {}, 1000);\n");
    const tightTimeout = createIngestExtractor({
      allowedRoots: [safeDir],
      timeoutMs: 300,
      killGraceMs: 80,
      workerPath: slowWorker,
    });
    const tTimeout = performance.now();
    await assert.rejects(
      () =>
        tightTimeout.extract(
          path.join(safeDir, "ok.html"),
          { maxChars: 1000, timeoutMs: 15_000 },
          new AbortController().signal,
        ),
      (e) => isThermiteError(e) && e.code === "INTERNAL" && /timed out after 300ms/.test(e.message),
    );
    assert.ok(performance.now() - tTimeout < 3_000);

    // HIGH #5: Verify pdftotext receives bounded PDF bytes on stdin ('- -'), never a filesystem path
    const fakePdfToText = path.join(binDir, "pdftotext");
    await fs.writeFile(
      fakePdfToText,
      `#!${process.execPath}\nconst fs = require("node:fs");\nconst args = process.argv.slice(2);\nif (args[args.length - 2] !== "-" || args[args.length - 1] !== "-") process.exit(2);\nconst buf = fs.readFileSync(0);\nif (!buf.subarray(0, 5).equals(Buffer.from("%PDF-"))) process.exit(3);\nprocess.stdout.write("STDIN_PDFTOTEXT_OK\\f");\n`,
      { mode: 0o755 },
    );
    const workerOut = await new Promise<string>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", WORKER_TS],
        {
          env: { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}` },
          stdio: ["pipe", "pipe", "pipe"],
        },
      );
      let [stdout, stderr] = ["", ""];
      child.stdout.on("data", (d) => {
        stdout += String(d);
      });
      child.stderr.on("data", (d) => {
        stderr += String(d);
      });
      child.on("close", (code) => {
        if (code !== 0) reject(new Error(`worker exit ${code}: ${stderr}`));
        else resolve(stdout);
      });
      child.stdin.end(
        JSON.stringify({
          path: twoPagePdf,
          mime: "application/pdf",
          limits: { maxChars: 1000, maxPages: 2 },
          preferPdftotext: true,
        }),
      );
    });
    const parsedPdfToText = JSON.parse(workerOut) as { text: string; pages?: number };
    assert.equal(parsedPdfToText.text, "STDIN_PDFTOTEXT_OK");
    assert.equal(parsedPdfToText.pages, 1);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test("P1 uploadBlobItem + meta?: KbExtractMeta on extensionless blobs & knowledge.toolbar UI slot", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kb-ingest-p1-"));
  const sql = await makePgSql();
  const host = createPluginHost({
    thermiteVersion: "1.0.0",
    callAction: async () => {
      throw new Error("unused");
    },
  });
  try {
    await migrateControlDb(sql);
    const blobsDir = path.join(dir, "kb-blobs");
    await fs.mkdir(blobsDir, { recursive: true });
    const plugin = createKnowledgeIngestPdfPlugin({
      preferPdftotext: false,
      allowedRoots: [blobsDir],
    });
    await host.load(plugin);

    // 1. Manifest declares knowledge.toolbar slot + uiEntry and registers public /ui.js route.
    const ext = KNOWLEDGE_INGEST_PDF_MANIFEST.extensions["com.usethermite"];
    assert.deepEqual(ext.uiSlots, ["knowledge.toolbar"]);
    assert.equal(ext.uiEntry, "/v1/plugins/knowledge-ingest-pdf/ui.js");
    assert.equal(host.routes.get("GET /v1/plugins/knowledge-ingest-pdf/ui.js")?.auth, "public");

    // 2. End-to-end kb.uploadBlobItem stores extensionless <dataDir>/kb-blobs/<raw_sha256> and passes meta { mime, filename }!
    const kb = createKnowledgeStore({ sql, pluginHost: host, dataDir: dir });
    const col = await kb.createCollection({ name: "p1-uploads", kind: "shared" });
    const pdfBuf = buildPdf([
      { content: "BT (Meta guided extraction verified 99.4 percent) Tj ET", compress: true },
    ]);
    const uploaded = await kb.uploadBlobItem({
      collectionId: col.collectionId,
      filename: "benchmark-report.pdf",
      mime: "application/pdf",
      contentBase64: pdfBuf.toString("base64"),
      by: "owner",
    });
    assert.equal(uploaded.path, "uploads/benchmark-report.pdf");
    assert.equal(uploaded.pages, 1);
    assert.ok(uploaded.extractedChars > 10);

    const search = await kb.search({
      query: "Meta guided extraction 99.4",
      scope: { collectionIds: [col.collectionId] },
      pathPrefix: "uploads/",
    });
    assert.equal(search.hits[0]?.itemId, uploaded.itemId);

    // 3. Direct extract(..., meta) infers DOCX from meta.filename on extensionless file!
    const extBlob = path.join(blobsDir, "extensionless_docx_blob");
    await fs.writeFile(
      extBlob,
      buildSampleDocx(
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
          "<w:p><w:r><w:t>Docx metadata filename inference works</w:t></w:r></w:p>" +
          "</w:body></w:document>",
      ),
    );
    const directExt = createIngestExtractor({ allowedRoots: [blobsDir], preferPdftotext: false });
    const extracted = await directExt.extract(
      extBlob,
      { maxChars: 10_000 },
      AbortSignal.timeout(10_000),
      { mime: "application/octet-stream", filename: "notes.docx" },
    );
    assert.equal(extracted.text, "Docx metadata filename inference works");

    // 4. Verify knowledge.toolbar UI slot registration.
    const uiMod = (await import("../ui/client.mjs")) as {
      registerKnowledgeIngestPdfUi: (rt: unknown) => () => void;
    };
    const registered: Array<{ id: string; slot: string }> = [];
    const unreg = uiMod.registerKnowledgeIngestPdfUi({
      React: { createElement: () => null },
      magnesium: { parts: { Dot: "span" } },
      registerSlot: (spec: { id: string; slot: string }) => {
        registered.push({ id: spec.id, slot: spec.slot });
        return () => {};
      },
    });
    assert.deepEqual(registered, [
      { id: "knowledge-ingest-pdf-toolbar", slot: "knowledge.toolbar" },
    ]);
    unreg();
  } finally {
    await host.unload("knowledge-ingest-pdf").catch(() => {});
    await sql.end();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
