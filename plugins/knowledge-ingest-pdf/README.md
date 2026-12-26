# PDF Ingestion

Isolated child-process document extractor that lets Thermite's Knowledge Base ingest and index PDF, HTML, XHTML, and DOCX files with strict size, archive, and process-group limits.

## Install & enable

Install and enable `knowledge-ingest-pdf` in **Setup › Plugins** (`#/setup/plugins`) or via the CLI:

```sh
thermite plugins install --source knowledge-ingest-pdf --json
thermite plugins set-enabled knowledge-ingest-pdf --enabled true --json
```

**Optional system dependency:** Installing Poppler's `pdftotext` on the Control host improves text extraction on complex PDF layouts when `preferPdftotext` is `"true"`. If `pdftotext` is unavailable, exits non-zero, or times out, the worker falls back automatically to the built-in zero-dependency PDF extractor.

## Configuration & secrets

`knowledge-ingest-pdf` requires no secrets. Optional extraction ceilings can be set via `plugins.install` settings (`--settings '<json>'`):

| Setting | Secret | Default | Description |
| --- | --- | --- | --- |
| `allowedRoots` | No | *(unset)* | Optional JSON array (for example `["/var/lib/thermite/blobs"]`) or path-delimiter-separated list of directories confining file reads. |
| `maxBytes` | No | `"26214400"` | Maximum source file size in bytes (`25 MiB`) before extraction is refused. |
| `maxPages` | No | `"200"` | Maximum number of PDF pages to extract. |
| `maxChars` | No | `"500000"` | Maximum extracted output characters (hard ceiling `5000000`). |
| `timeoutMs` | No | `"15000"` | Maximum extraction worker runtime in milliseconds before process-group kill. |
| `preferPdftotext` | No | `"true"` | `"true"` or `"false"`; try `pdftotext` before falling back to the built-in PDF parser. |

## Usage

Once enabled, the Knowledge Base toolbar displays a **`PDF · HTML · DOCX ingest`** indicator and automatically extracts text from uploaded documents into Core Knowledge Base chunks (indexed by PostgreSQL full-text search and, if installed, [Semantic Knowledge](../knowledge-semantic/README.md)).

Supported formats (matched by explicit MIME type, file extension, or magic-byte sniffing):

- **PDF:** `application/pdf` (`.pdf`)
- **HTML / XHTML:** `text/html` (`.html`, `.htm`), `application/xhtml+xml` (`.xhtml`)
- **Word (DOCX):** `application/vnd.openxmlformats-officedocument.wordprocessingml.document` (`.docx`)

### Upload via Control UI or CLI

- **Control UI:** Open **Knowledge** (`#/knowledge`), choose a collection, and upload `.pdf`, `.html`, `.xhtml`, or `.docx` files directly.
- **CLI (`kb.item_upload`):**
  ```sh
  thermite kb item-upload kbc_demo \
    --filename paper.pdf \
    --mime application/pdf \
    --content-base64 "$(base64 -w0 paper.pdf)" --json
  ```

See [Use Knowledge Base and web research](../../docs/how-to/use-knowledge-and-web-research.md) for attaching knowledge collections to campaigns and `research`-mode literature runs.

## Security & isolation

- **Zero extra DB tables & zero idle cost:** Registers no Door actions, background timers, or plugin PostgreSQL tables. Extracted text flows strictly through Core's `kb_items` and `kb_chunks` tables; each extraction spawns a short-lived detached worker process that exits when complete.
- **Detached worker & `-pgid` process-group termination:** Every extraction runs in a detached Node worker with bounded stdin (`64 KiB`), stdout (`256 KiB`–`32 MiB`), and stderr (`64 KiB`). On timeout, abort, stdout overflow, or plugin unload, Thermite signals the entire process group (`-pid`) with `SIGTERM` and `SIGKILL` escalation so child `pdftotext` processes cannot survive.
- **Safe `pdftotext` & path confinement:** `pdftotext` runs with `shell: false`, receives PDF bytes over `stdin` instead of a file path, and caps stdout at `16 MiB`. When `allowedRoots` is set, symlink escapes and `..` traversal are rejected (`O_NOFOLLOW`), and an empty `allowedRoots: []` denies all file reads (`403 FORBIDDEN`).
- **Archive & parser hardening:** Rejects encrypted PDFs, bounds PDF page-tree depth (`<= 256`) and `FlateDecode` expansion (`20 MiB`, `100x` ratio), rejects DOCX ZIP bombs (`> 10000` entries, `> 100x` ratio, ZIP64, path traversal) and XML XXE (`<!DOCTYPE` / `<!ENTITY`), and strips `<script>`, `<style>`, and `<svg>` blocks from HTML/XHTML.
