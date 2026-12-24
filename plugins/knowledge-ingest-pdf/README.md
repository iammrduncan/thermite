# `knowledge-ingest-pdf`

Isolated PDF, HTML, XHTML, and DOCX document extractor for the Thermite Knowledge Base (`@thermite/plugin-knowledge-ingest-pdf`).

## What it provides

- **Manifest ([`plugin.json`](./plugin.json)):** `name: "knowledge-ingest-pdf"`, `version: "1.0.0"`, `minThermite: "1.0.0"`, Control entry `./src/index.ts`, UI page `./ui/client.mjs`, `uiEntry: "/v1/plugins/knowledge-ingest-pdf/ui.js"`, UI slot `knowledge.toolbar`.
- **UI slot (`knowledge.toolbar`):** Serves `/v1/plugins/knowledge-ingest-pdf/ui.js` (`registerKnowledgeIngestPdfUi`), displaying an active `PDF · HTML · DOCX ingest` status indicator in the Knowledge Base toolbar.
- **Knowledge Base hook (`KbPluginHooks`):** Registers one `KbExtractor` via `t.kb.registerExtractor(extractor)` and exposes `{ extractor }` via `t.provide({ extractor })`.
- **Supported MIME types (`SUPPORTED_INGEST_MIMES`):**
  - `application/pdf` (`.pdf`)
  - `text/html` (`.html`, `.htm`)
  - `application/xhtml+xml` (`.xhtml`)
  - `application/vnd.openxmlformats-officedocument.wordprocessingml.document` (`.docx`)
- **MIME resolution:** Uses the explicit MIME when provided, falls back to file extension (`inferMimeFromPath`), and finally sniffs magic bytes (`sniffMimeFromBuffer`) so extensionless content-addressed blobs extract cleanly.
- **No actions or Postgres schema:** Extracted text flows directly into Core `kb_items` and `kb_chunks` tables; no plugin tables or Door actions are created.
- **Zero idle cost when disabled:** Adds no background timers or long-lived daemons. Each `extract()` call spawns a short-lived worker process and exits when done.

## Requirements

- Node.js `>= 22.19` (spawns `src/worker.ts` with `--experimental-strip-types`).
- Zero third-party parser packages beyond `@thermite/core` and Node built-ins (`node:zlib`, `node:child_process`, `node:fs`).
- Optional: `pdftotext` (Poppler) on `PATH` for complex PDFs when `preferPdftotext` is `"true"`. If `pdftotext` is unavailable, exits non-zero, or times out, the worker falls back to the built-in `extractPdfBuiltin` parser.

## Configuration & usage

### Plugin settings (`plugin.json`)

| Setting | Default | Description |
| --- | --- | --- |
| `allowedRoots` | *(unset)* | Optional JSON string array (e.g. `["/var/lib/thermite/blobs"]`) or path-delimiter-separated directory list confining file reads. |
| `maxBytes` | `26214400` | Maximum source file size in bytes (`25 MiB`) refused before reading. |
| `maxPages` | `200` | Maximum PDF pages to extract. |
| `maxChars` | `500000` | Maximum extracted output characters (hard ceiling `5000000` when `opts.maxChars` is unset). |
| `timeoutMs` | `15000` | Maximum worker runtime in milliseconds before process-group termination. |
| `preferPdftotext` | `"true"` | `"true"` or `"false"`; prefer external `pdftotext` before the built-in PDF parser. |

Explicit `IngestExtractorOptions` override `t.settings`, and per-call `KbExtractLimits` are clamped to configured ceilings.

### Exports & programmatic setup (`src/index.ts`)

- `createKnowledgeIngestPdfPlugin(opts?: IngestExtractorOptions)` — returns `{ manifest: KNOWLEDGE_INGEST_PDF_MANIFEST, setup }`.
- `createIngestExtractor(opts?: IngestExtractorOptions)` — standalone `KbExtractor` factory (`killGraceMs` defaults to `250`, `workerPath` defaults to `./src/worker.ts`).
- Pure helpers: `extractPdfBuiltin`, `extractHtmlToMarkdown`, `extractDocxToMarkdown`, `decodeXmlEntities`, `truncateChars`, `SUPPORTED_INGEST_MIMES`.

```ts
import { createKnowledgeIngestPdfPlugin } from "./plugins/knowledge-ingest-pdf/src/index.ts";

const plugin = createKnowledgeIngestPdfPlugin({ preferPdftotext: true });
await pluginHost.load({
  ...plugin,
  settings: {
    allowedRoots: JSON.stringify(["/var/lib/thermite/blobs"]),
    maxBytes: "26214400",
    timeoutMs: "15000",
  },
});
```

## Security & operational notes

- **Detached worker & `-pgid` process-group kill:** Each extraction runs in a detached Node child process (`detached: true` on POSIX) communicating over bounded stdin (`64 KiB`), stdout (`256 KiB`–`32 MiB`, scaled to `maxChars`), and stderr (`64 KiB`). On `timeoutMs`, `AbortSignal`, stdout overflow, or `host.unload()`, Thermite signals the entire process group (`process.kill(-pid, "SIGTERM")`, escalating to `SIGKILL` after `killGraceMs`) and waits for process-group drain so spawned grandchildren (such as `pdftotext`) never survive.
- **External `pdftotext` isolation:** Executed with `shell: false` (`pdftotext -enc UTF-8 -l <maxPages> - -`), receiving PDF bytes over `stdin` rather than a file path, with bounded stdout (`<= 16 MiB`) and a `SIGKILL` timeout.
- **Path confinement:** When `allowedRoots` is set, `resolveSafeFilePath` rejects `..` traversal, walks every segment via `lstatSync`/`readlinkSync` (max `40` symlink hops), rejects symlink escapes (including dangling symlinks), opens with `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`, and re-checks regular-file status and `maxBytes` during chunked reads. An empty `allowedRoots: []` denies all paths (`FORBIDDEN`).
- **Archive & parser limits:**
  - **DOCX/ZIP:** Rejects ZIP64, `> 10000` entries, unsafe entry paths (`..`, `\`, leading `/`, drive prefixes), LFH/CD mismatches, duplicate `word/document.xml`, compression ratios `> 100x` (above `16 KiB`), uncompressed payloads over `20 MiB`, NUL bytes, and `<!DOCTYPE`/`<!ENTITY` declarations (XXE).
  - **PDF:** Rejects encrypted PDFs (catalog or trailer `/Encrypt`), bounds page-tree depth (`<= 256`), node count (`<= 10000`), `/Contents` references (`<= 4096`), and `FlateDecode` expansion (`20 MiB`, `100x` ratio).
  - **HTML/XHTML:** Strips `script`, `style`, `noscript`, `svg`, comments, processing instructions, and doctypes in linear `O(N)` passes; rejects NUL bytes; decodes XML entities once (no double-decode); truncates on UTF-16 surrogate boundaries.

## Testing

```sh
node scripts/test.mjs plugins/knowledge-ingest-pdf/tests/knowledge-ingest-pdf.test.ts
npx tsc --noEmit -p plugins/knowledge-ingest-pdf/tsconfig.json
```
