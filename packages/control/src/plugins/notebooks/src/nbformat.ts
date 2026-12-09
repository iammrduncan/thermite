import { createHash, randomBytes } from "node:crypto";
import { ThermiteError } from "@thermite/core/errors";
import { isSafeNotebookWorkspaceVolumeName } from "@thermite/core/plugin";
import { z } from "zod";

export const MAX_INLINE_DOC_BYTES = 8 * 1024 * 1024;
export const BLOB_OFFLOAD_THRESHOLD_BYTES = 64 * 1024;
export const MAX_OUTPUT_BLOB_BYTES = 16 * 1024 * 1024;
export const MAX_MARKDOWN_SNAPSHOT_CHARS = 200_000;

export const NOTEBOOK_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
export const CELL_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
export const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

const BLOB_SENTINEL_KEY = "$thermite_blob";

export const StarterTemplateSchema = z.enum(["blank", "champion_inspect", "gpu_benchmark"]);
export type StarterTemplate = z.infer<typeof StarterTemplateSchema>;

export type NbSource = string | string[];

export interface NbOutputBase {
  output_type: string;
  [key: string]: unknown;
}

export interface NbStreamOutput extends NbOutputBase {
  output_type: "stream";
  name: "stdout" | "stderr" | string;
  text: NbSource;
}

export interface NbDisplayOutput extends NbOutputBase {
  output_type: "display_data" | "execute_result" | "update_display_data";
  data: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  execution_count?: number | null;
}

export interface NbErrorOutput extends NbOutputBase {
  output_type: "error";
  ename: string;
  evalue: string;
  traceback: string[];
}

export type NbOutput = NbStreamOutput | NbDisplayOutput | NbErrorOutput | NbOutputBase;

export interface NbCell {
  id: string;
  cell_type: "code" | "markdown" | "raw";
  metadata: Record<string, unknown>;
  source: NbSource;
  execution_count?: number | null;
  outputs?: NbOutput[];
  attachments?: Record<string, Record<string, unknown>>;
}

export interface NbformatDocument {
  nbformat: 4;
  nbformat_minor: 5;
  metadata: Record<string, unknown>;
  cells: NbCell[];
}

export interface OffloadedBlob {
  readonly sha256: string;
  readonly mime: string;
  readonly byteSize: number;
  readonly data: Buffer;
}

interface BlobSentinel {
  readonly [BLOB_SENTINEL_KEY]: string;
  readonly mime: string;
  readonly byte_size: number;
  readonly encoding: "base64" | "utf8" | "json";
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isBlobSentinel(v: unknown): v is BlobSentinel {
  return (
    isPlainObject(v) &&
    typeof v[BLOB_SENTINEL_KEY] === "string" &&
    SHA256_HEX_RE.test(v[BLOB_SENTINEL_KEY]) &&
    typeof v.mime === "string" &&
    typeof v.byte_size === "number" &&
    (v.encoding === "base64" || v.encoding === "utf8" || v.encoding === "json")
  );
}

function isBinaryMime(mime: string): boolean {
  const lower = mime.toLowerCase().split(";")[0]?.trim() ?? "";
  if (lower === "image/svg+xml") return false;
  if (lower.startsWith("image/") || lower.startsWith("audio/") || lower.startsWith("video/")) {
    return true;
  }
  return lower === "application/pdf" || lower === "application/octet-stream";
}

function randomCellId(): string {
  return randomBytes(6).toString("hex");
}

export function generateNotebookId(): string {
  return `nb_${randomBytes(8).toString("hex")}`;
}

export function workspaceVolumeForNotebook(notebookId: string): string {
  const cleaned = notebookId
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .slice(0, 96);
  const suffix = cleaned || createHash("sha256").update(notebookId).digest("hex").slice(0, 16);
  const candidate = `thermite-nbws-${suffix}`;
  if (!isSafeNotebookWorkspaceVolumeName(candidate)) {
    const hash = createHash("sha256").update(notebookId).digest("hex").slice(0, 24);
    return `thermite-nbws-${hash}`;
  }
  return candidate;
}

export function sourceToString(src: NbSource | unknown): string {
  if (typeof src === "string") return src;
  if (Array.isArray(src)) {
    return src.filter((s): s is string => typeof s === "string").join("");
  }
  return "";
}

function normalizeSource(raw: unknown): NbSource {
  if (typeof raw === "string") return raw;
  if (Array.isArray(raw)) {
    const lines: string[] = [];
    for (const part of raw) {
      if (typeof part !== "string") {
        throw new ThermiteError("VALIDATION_ERROR", "Cell source array must contain strings.");
      }
      lines.push(part);
    }
    return lines;
  }
  if (raw === undefined || raw === null) return "";
  throw new ThermiteError("VALIDATION_ERROR", "Invalid nbformat cell source.");
}

function normalizeMetadata(raw: unknown, stripTrust: boolean): Record<string, unknown> {
  if (raw === undefined || raw === null) return {};
  if (!isPlainObject(raw)) {
    throw new ThermiteError("VALIDATION_ERROR", "nbformat metadata must be a JSON object.");
  }
  const out: Record<string, unknown> = { ...raw };
  if (stripTrust) {
    delete out.trusted;
  }
  return out;
}

function normalizeOutputs(raw: unknown): NbOutput[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new ThermiteError("VALIDATION_ERROR", "Code cell outputs must be an array.");
  }
  const out: NbOutput[] = [];
  for (const item of raw) {
    if (!isPlainObject(item) || typeof item.output_type !== "string") {
      throw new ThermiteError("VALIDATION_ERROR", "Invalid cell output entry.");
    }
    const ot = item.output_type;
    if (ot === "stream") {
      out.push({
        ...item,
        output_type: "stream",
        name: typeof item.name === "string" ? item.name : "stdout",
        text: normalizeSource(item.text),
      });
    } else if (ot === "error") {
      out.push({
        ...item,
        output_type: "error",
        ename: typeof item.ename === "string" ? item.ename : "Error",
        evalue: typeof item.evalue === "string" ? item.evalue : "",
        traceback: Array.isArray(item.traceback) ? item.traceback.map((line) => String(line)) : [],
      });
    } else if (ot === "display_data" || ot === "execute_result" || ot === "update_display_data") {
      const data = isPlainObject(item.data) ? { ...item.data } : {};
      const metadata = isPlainObject(item.metadata) ? { ...item.metadata } : {};
      const entry: NbDisplayOutput = {
        ...item,
        output_type: ot,
        data,
        metadata,
      };
      if (ot === "execute_result") {
        entry.execution_count =
          typeof item.execution_count === "number" && Number.isInteger(item.execution_count)
            ? item.execution_count
            : null;
      }
      out.push(entry);
    } else {
      out.push({ ...item, output_type: ot });
    }
  }
  return out;
}

export function normalizeNbformatDocument(
  raw: unknown,
  opts?: Readonly<{ stripTrust?: boolean; enforceInlineCap?: boolean }>,
): NbformatDocument {
  if (!isPlainObject(raw)) {
    throw new ThermiteError("VALIDATION_ERROR", "Notebook document must be a JSON object.");
  }
  const stripTrust = opts?.stripTrust ?? false;
  const nbformat = raw.nbformat;
  if (nbformat !== undefined && nbformat !== 4) {
    throw new ThermiteError(
      "VALIDATION_ERROR",
      `Unsupported nbformat major version "${String(nbformat)}"; expected 4.`,
    );
  }
  if (
    raw.nbformat_minor !== undefined &&
    (typeof raw.nbformat_minor !== "number" ||
      !Number.isInteger(raw.nbformat_minor) ||
      raw.nbformat_minor < 0 ||
      raw.nbformat_minor > 9)
  ) {
    throw new ThermiteError("VALIDATION_ERROR", "Invalid nbformat_minor version.");
  }
  if (!Array.isArray(raw.cells)) {
    throw new ThermiteError("VALIDATION_ERROR", "Notebook document must contain a cells array.");
  }

  const metadata = normalizeMetadata(raw.metadata, stripTrust);
  if (!isPlainObject(metadata.kernelspec)) {
    metadata.kernelspec = {
      display_name: "Python 3 (ipykernel)",
      language: "python",
      name: "python3",
    };
  }
  if (!isPlainObject(metadata.language_info)) {
    metadata.language_info = { name: "python" };
  }

  const usedIds = new Set<string>();
  const cells: NbCell[] = [];
  for (const rawCell of raw.cells) {
    if (!isPlainObject(rawCell)) {
      throw new ThermiteError("VALIDATION_ERROR", "Each notebook cell must be a JSON object.");
    }
    const cellType = rawCell.cell_type;
    if (cellType !== "code" && cellType !== "markdown" && cellType !== "raw") {
      throw new ThermiteError("VALIDATION_ERROR", `Unsupported cell_type "${String(cellType)}".`);
    }
    let id =
      typeof rawCell.id === "string" && CELL_ID_RE.test(rawCell.id) ? rawCell.id : randomCellId();
    while (usedIds.has(id)) {
      id = randomCellId();
    }
    usedIds.add(id);

    const cellMeta = normalizeMetadata(rawCell.metadata, stripTrust);
    const source = normalizeSource(rawCell.source);
    const cell: NbCell = {
      id,
      cell_type: cellType,
      metadata: cellMeta,
      source,
    };
    if (isPlainObject(rawCell.attachments)) {
      cell.attachments = rawCell.attachments as Record<string, Record<string, unknown>>;
    }
    if (cellType === "code") {
      cell.execution_count =
        typeof rawCell.execution_count === "number" && Number.isInteger(rawCell.execution_count)
          ? rawCell.execution_count
          : null;
      cell.outputs = normalizeOutputs(rawCell.outputs);
    }
    cells.push(cell);
  }

  const normalized: NbformatDocument = {
    nbformat: 4,
    nbformat_minor: 5,
    metadata,
    cells,
  };

  if (opts?.enforceInlineCap) {
    const bytes = Buffer.byteLength(JSON.stringify(normalized), "utf8");
    if (bytes > MAX_INLINE_DOC_BYTES) {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        `Notebook inline size (${bytes} bytes) exceeds 8 MiB limit.`,
      );
    }
  }
  return normalized;
}

export function extractOutputBlobs(doc: NbformatDocument): Readonly<{
  storedDoc: NbformatDocument;
  blobs: readonly OffloadedBlob[];
}> {
  const blobsByHash = new Map<string, OffloadedBlob>();
  const storedCells: NbCell[] = doc.cells.map((cell) => {
    if (cell.cell_type !== "code" || !cell.outputs?.length) return cell;
    const storedOutputs = cell.outputs.map((output) => {
      if (
        (output.output_type !== "display_data" &&
          output.output_type !== "execute_result" &&
          output.output_type !== "update_display_data") ||
        !isPlainObject(output.data)
      ) {
        return output;
      }
      const nextData: Record<string, unknown> = {};
      for (const [mime, rawVal] of Object.entries(output.data)) {
        if (isBlobSentinel(rawVal)) {
          nextData[mime] = rawVal;
          continue;
        }
        let rawBytes: Buffer;
        let encoding: "base64" | "utf8" | "json";
        if (isBinaryMime(mime)) {
          const b64 = typeof rawVal === "string" ? rawVal : sourceToString(rawVal);
          rawBytes = Buffer.from(b64.replace(/\s+/g, ""), "base64");
          encoding = "base64";
        } else if (typeof rawVal === "string") {
          rawBytes = Buffer.from(rawVal, "utf8");
          encoding = "utf8";
        } else if (Array.isArray(rawVal) && rawVal.every((x) => typeof x === "string")) {
          rawBytes = Buffer.from(rawVal.join(""), "utf8");
          encoding = "utf8";
        } else {
          rawBytes = Buffer.from(JSON.stringify(rawVal), "utf8");
          encoding = "json";
        }

        if (rawBytes.byteLength > MAX_OUTPUT_BLOB_BYTES) {
          throw new ThermiteError(
            "VALIDATION_ERROR",
            `Output payload for "${mime}" (${rawBytes.byteLength} bytes) exceeds 16 MiB cap.`,
          );
        }

        if (rawBytes.byteLength > BLOB_OFFLOAD_THRESHOLD_BYTES) {
          const sha256 = createHash("sha256").update(rawBytes).digest("hex");
          if (!blobsByHash.has(sha256)) {
            blobsByHash.set(sha256, {
              sha256,
              mime,
              byteSize: rawBytes.byteLength,
              data: rawBytes,
            });
          }
          const sentinel: BlobSentinel = {
            [BLOB_SENTINEL_KEY]: sha256,
            mime,
            byte_size: rawBytes.byteLength,
            encoding,
          };
          nextData[mime] = sentinel;
        } else {
          nextData[mime] = rawVal;
        }
      }
      return { ...output, data: nextData };
    });
    return { ...cell, outputs: storedOutputs };
  });

  const storedDoc: NbformatDocument = {
    nbformat: 4,
    nbformat_minor: 5,
    metadata: doc.metadata,
    cells: storedCells,
  };

  const inlineBytes = Buffer.byteLength(JSON.stringify(storedDoc), "utf8");
  if (inlineBytes > MAX_INLINE_DOC_BYTES) {
    throw new ThermiteError(
      "VALIDATION_ERROR",
      `Notebook inline document size (${inlineBytes} bytes) exceeds 8 MiB cap even after blob offloading.`,
    );
  }

  return { storedDoc, blobs: [...blobsByHash.values()] };
}

export function collectReferencedBlobHashes(rawDoc: unknown): Set<string> {
  const hashes = new Set<string>();
  if (!isPlainObject(rawDoc) || !Array.isArray(rawDoc.cells)) return hashes;
  for (const cell of rawDoc.cells) {
    if (!isPlainObject(cell) || !Array.isArray(cell.outputs)) continue;
    for (const output of cell.outputs) {
      if (!isPlainObject(output) || !isPlainObject(output.data)) continue;
      for (const val of Object.values(output.data)) {
        if (isBlobSentinel(val)) {
          hashes.add(val[BLOB_SENTINEL_KEY]);
        }
      }
    }
  }
  return hashes;
}

export async function hydrateOutputBlobs(
  storedDoc: NbformatDocument,
  loadBlobs: (hashes: readonly string[]) => Promise<ReadonlyMap<string, Buffer>>,
): Promise<NbformatDocument> {
  const needed = collectReferencedBlobHashes(storedDoc);
  if (needed.size === 0) return storedDoc;
  const loaded = await loadBlobs([...needed]);
  const cells: NbCell[] = storedDoc.cells.map((cell) => {
    if (cell.cell_type !== "code" || !cell.outputs?.length) return cell;
    const outputs = cell.outputs.map((output) => {
      if (!isPlainObject(output.data)) return output;
      let changed = false;
      const nextData: Record<string, unknown> = { ...output.data };
      for (const [mime, val] of Object.entries(output.data)) {
        if (!isBlobSentinel(val)) continue;
        const buf = loaded.get(val[BLOB_SENTINEL_KEY]);
        if (!buf) continue;
        changed = true;
        if (val.encoding === "base64") {
          nextData[mime] = buf.toString("base64");
        } else if (val.encoding === "json") {
          try {
            nextData[mime] = JSON.parse(buf.toString("utf8"));
          } catch {
            nextData[mime] = buf.toString("utf8");
          }
        } else {
          nextData[mime] = buf.toString("utf8");
        }
      }
      return changed ? { ...output, data: nextData } : output;
    });
    return { ...cell, outputs };
  });
  return {
    nbformat: 4,
    nbformat_minor: 5,
    metadata: storedDoc.metadata,
    cells,
  };
}

export function buildStarterNotebook(
  template: StarterTemplate,
  opts?: Readonly<{
    title?: string;
    runId?: string;
    commitRef?: string;
    machineId?: string;
    deviceLabel?: string;
  }>,
): NbformatDocument {
  const title = opts?.title?.trim() || "Untitled Notebook";
  if (template === "champion_inspect") {
    const runLine = opts?.runId
      ? `Attached run: \`${opts.runId}\`${opts.commitRef ? ` (\`${opts.commitRef}\`)` : ""} mounted read-only at \`/workspace/repo\`.`
      : "Attach a run champion to inspect its read-only checkout at `/workspace/repo`.";
    return normalizeNbformatDocument({
      nbformat: 4,
      nbformat_minor: 5,
      metadata: {
        kernelspec: { display_name: "Python 3 (ipykernel)", language: "python", name: "python3" },
        language_info: { name: "python" },
      },
      cells: [
        {
          id: "intro-md",
          cell_type: "markdown",
          metadata: {},
          source: `# ${title}\n\n${runLine}\n`,
        },
        {
          id: "inspect-repo",
          cell_type: "code",
          metadata: {},
          execution_count: null,
          outputs: [],
          source: [
            "import os, pathlib, subprocess\n",
            "repo = pathlib.Path('/workspace/repo')\n",
            "print('Workspace:', pathlib.Path('/workspace').resolve())\n",
            "if repo.exists():\n",
            "    print('Repo entries:', sorted(p.name for p in repo.iterdir())[:20])\n",
            "else:\n",
            "    print('No /workspace/repo checkout attached yet.')\n",
          ].join(""),
        },
        {
          id: "profile-scratch",
          cell_type: "code",
          metadata: {},
          execution_count: null,
          outputs: [],
          source: "# Scratch analysis / profiling cell\n",
        },
      ],
    });
  }

  if (template === "gpu_benchmark") {
    const targetDesc = opts?.machineId
      ? `Target machine: \`${opts.machineId}\`${opts.deviceLabel ? ` (${opts.deviceLabel})` : ""}.`
      : "Hardware & kernel throughput sanity benchmark.";
    return normalizeNbformatDocument({
      nbformat: 4,
      nbformat_minor: 5,
      metadata: {
        kernelspec: { display_name: "Python 3 (ipykernel)", language: "python", name: "python3" },
        language_info: { name: "python" },
      },
      cells: [
        {
          id: "bench-md",
          cell_type: "markdown",
          metadata: {},
          source: `# ${title}\n\n${targetDesc}\n`,
        },
        {
          id: "hw-probe",
          cell_type: "code",
          metadata: {},
          execution_count: null,
          outputs: [],
          source: [
            "import platform, time\n",
            "print('Python:', platform.python_version(), '| Platform:', platform.platform())\n",
            "try:\n",
            "    import torch\n",
            "    if torch.cuda.is_available():\n",
            "        print('CUDA device:', torch.cuda.get_device_name(0))\n",
            "    elif getattr(torch.backends, 'mps', None) and torch.backends.mps.is_available():\n",
            "        print('PyTorch MPS available')\n",
            "    else:\n",
            "        print('PyTorch CPU mode')\n",
            "except ImportError:\n",
            "    print('torch not installed in this kernel environment')\n",
          ].join(""),
        },
        {
          id: "matmul-bench",
          cell_type: "code",
          metadata: {},
          execution_count: null,
          outputs: [],
          source: [
            "import time\n",
            "try:\n",
            "    import torch\n",
            "    dev = 'cuda' if torch.cuda.is_available() else 'cpu'\n",
            "    n = 2048 if dev == 'cuda' else 512\n",
            "    a = torch.randn((n, n), device=dev, dtype=torch.float16 if dev == 'cuda' else torch.float32)\n",
            "    b = torch.randn((n, n), device=dev, dtype=a.dtype)\n",
            "    if dev == 'cuda': torch.cuda.synchronize()\n",
            "    t0 = time.perf_counter()\n",
            "    for _ in range(10):\n",
            "        c = a @ b\n",
            "    if dev == 'cuda': torch.cuda.synchronize()\n",
            "    dt = (time.perf_counter() - t0) / 10\n",
            "    tflops = (2 * (n ** 3)) / dt / 1e12\n",
            "    print(f'{dev} {n}x{n} matmul: {dt*1e3:.2f} ms ({tflops:.2f} TFLOP/s)')\n",
            "except ImportError:\n",
            "    print('Install torch or mlx to run the GPU benchmark cell.')\n",
          ].join(""),
        },
      ],
    });
  }

  return normalizeNbformatDocument({
    nbformat: 4,
    nbformat_minor: 5,
    metadata: {
      kernelspec: { display_name: "Python 3 (ipykernel)", language: "python", name: "python3" },
      language_info: { name: "python" },
    },
    cells: [
      {
        id: "cell-1",
        cell_type: "code",
        metadata: {},
        execution_count: null,
        outputs: [],
        source: "",
      },
    ],
  });
}

export function renderNotebookToMarkdown(
  title: string,
  doc: NbformatDocument,
  opts?: Readonly<{
    notebookId?: string;
    revision?: number;
    description?: string;
    includeOutputs?: boolean;
  }>,
): string {
  const includeOutputs = opts?.includeOutputs ?? true;
  const parts: string[] = [];
  parts.push(`# ${title}`);
  const metaBits: string[] = [];
  if (opts?.notebookId) metaBits.push(`Notebook: \`${opts.notebookId}\``);
  if (opts?.revision !== undefined) metaBits.push(`Revision: \`r${opts.revision}\``);
  if (metaBits.length > 0) parts.push(`_${metaBits.join(" · ")}_`);
  if (opts?.description?.trim()) parts.push(opts.description.trim());

  const lang =
    isPlainObject(doc.metadata.language_info) && typeof doc.metadata.language_info.name === "string"
      ? doc.metadata.language_info.name
      : "python";

  for (const [idx, cell] of doc.cells.entries()) {
    const src = sourceToString(cell.source).trimEnd();
    if (cell.cell_type === "markdown") {
      if (src) parts.push(src);
      continue;
    }
    if (cell.cell_type === "raw") {
      if (src) parts.push(`\`\`\`text\n${src}\n\`\`\``);
      continue;
    }
    const execLabel =
      cell.execution_count !== null && cell.execution_count !== undefined
        ? `In [${cell.execution_count}]`
        : `Cell ${idx + 1}`;
    parts.push(`### ${execLabel}\n\n\`\`\`${lang}\n${src}\n\`\`\``);

    if (includeOutputs && cell.outputs?.length) {
      const outLines: string[] = [];
      for (const out of cell.outputs) {
        if (out.output_type === "stream") {
          const text = sourceToString(out.text).trimEnd();
          if (text) outLines.push(`\`\`\`text\n${text.slice(0, 8000)}\n\`\`\``);
        } else if (out.output_type === "error") {
          const ename = typeof out.ename === "string" ? out.ename : "Error";
          const evalue = typeof out.evalue === "string" ? out.evalue : "";
          outLines.push(`> **${ename}**: ${evalue}`);
        } else if (
          (out.output_type === "execute_result" || out.output_type === "display_data") &&
          isPlainObject(out.data)
        ) {
          if (out.data["text/markdown"] !== undefined) {
            outLines.push(sourceToString(out.data["text/markdown"]).trimEnd().slice(0, 8000));
          } else if (out.data["text/plain"] !== undefined) {
            outLines.push(
              `\`\`\`text\n${sourceToString(out.data["text/plain"]).trimEnd().slice(0, 8000)}\n\`\`\``,
            );
          } else {
            const mimes = Object.keys(out.data).join(", ");
            outLines.push(`_[Rich output: ${mimes || "binary"}]_`);
          }
        }
      }
      if (outLines.length > 0) {
        parts.push(outLines.join("\n\n"));
      }
    }
  }

  const joined = parts.join("\n\n").trim();
  if (joined.length <= MAX_MARKDOWN_SNAPSHOT_CHARS) return joined;
  return `${joined.slice(0, MAX_MARKDOWN_SNAPSHOT_CHARS)}\n\n_(Snapshot truncated at ${MAX_MARKDOWN_SNAPSHOT_CHARS} chars.)_`;
}
