import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { crc32, deflateRawSync } from "node:zlib";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(TEST_DIR, "../../..");
const SCRIPT_PATH = join(REPO_ROOT, "scripts/build-notebooks-ui.mjs");

interface WheelExtractRule {
  readonly kind: "prefix" | "file";
  readonly from: string;
  readonly to: string;
}

interface PinnedWheelSpec {
  readonly name: string;
  readonly version: string;
  readonly license: string;
  readonly filename: string;
  readonly url: string;
  readonly sha256: string;
  readonly extractRules: readonly WheelExtractRule[];
}

interface NotebooksUiManifest {
  readonly schemaVersion: 1;
  readonly version: string;
  readonly jupyterlabVersion: string | null;
  readonly license: string;
  readonly staticPrefix: string;
  readonly themesPrefix: string;
  readonly schemasPrefix: string;
  readonly entryFiles: {
    readonly mainJs: string | null;
    readonly coreJs: string | null;
    readonly themes: {
      readonly light: string | null;
      readonly dark: string | null;
      readonly darkHighContrast: string | null;
    };
    readonly licenses: readonly string[];
  };
  readonly wheels: readonly {
    readonly name: string;
    readonly version: string;
    readonly license: string;
    readonly filename: string;
    readonly url: string;
    readonly sha256: string;
    readonly extractedFiles: number;
    readonly extractedBytes: number;
  }[];
  readonly sha256: string;
  readonly totalFiles: number;
  readonly totalBytes: number;
}

interface BuildScriptModule {
  PINNED_WHEELS: readonly PinnedWheelSpec[];
  sha256Hex: (input: Buffer | string) => string;
  computeWheelsManifestSha256: (
    wheels: readonly { name: string; version: string; sha256: string }[],
  ) => string;
  parseZipCentralDirectory: (buf: Buffer, opts?: { maxEntries?: number }) => unknown[];
  extractWheelBuffer: (
    buf: Buffer,
    spec: PinnedWheelSpec,
    outDir: string,
    opts?: {
      maxEntries?: number;
      maxEntryBytes?: number;
      maxTotalBytes?: number;
      seenDestPaths?: Set<string>;
      totalBytesSoFar?: number;
    },
  ) => {
    extractedPaths: string[];
    extractedFiles: number;
    extractedBytes: number;
    actualSha256: string;
  };
  buildNotebooksUi: (options?: {
    outDir?: string;
    wheels?: readonly PinnedWheelSpec[];
    localWheels?: ReadonlyMap<string, string>;
    fetchImpl?: typeof fetch;
    maxEntries?: number;
    maxEntryBytes?: number;
    maxTotalBytes?: number;
  }) => Promise<NotebooksUiManifest>;
  verifyNotebooksUiDist: (
    outDir?: string,
    expectedWheels?: readonly PinnedWheelSpec[],
  ) => { ok: true; manifest: NotebooksUiManifest } | { ok: false; errors: string[] };
  resolveLocalWheelMap: (
    fromWheelArgs: readonly string[],
    wheels: readonly PinnedWheelSpec[],
  ) => Map<string, string>;
}

const scriptMod = (await import(pathToFileURL(SCRIPT_PATH).href)) as BuildScriptModule;

interface SyntheticZipEntry {
  readonly name: string;
  readonly content: Buffer | string;
  readonly deflate?: boolean;
  readonly unixMode?: number;
  readonly corruptCrc?: boolean;
  readonly declaredUncompressedSize?: number;
}

/**
 * Builds a minimal, valid 32-bit ZIP archive in memory (supporting stored and deflated entries,
 * optional Unix modes for symlink tests, and intentional corruption for negative tests).
 */
function buildSyntheticZip(entries: readonly SyntheticZipEntry[]): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const rawBuf = Buffer.isBuffer(entry.content)
      ? entry.content
      : Buffer.from(entry.content, "utf8");
    const useDeflate = entry.deflate === true;
    const payload = useDeflate ? deflateRawSync(rawBuf) : rawBuf;
    const method = useDeflate ? 8 : 0;
    const entryCrc = (crc32(rawBuf) >>> 0) ^ (entry.corruptCrc ? 0x00ff00ff : 0);
    const uncompressedSize = entry.declaredUncompressedSize ?? rawBuf.length;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0); // Local File Header signature
    lfh.writeUInt16LE(20, 4); // version needed
    lfh.writeUInt16LE(0, 6); // flags
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(0, 10); // mod time
    lfh.writeUInt16LE(0, 12); // mod date
    lfh.writeUInt32LE(entryCrc >>> 0, 14);
    lfh.writeUInt32LE(payload.length, 18);
    lfh.writeUInt32LE(uncompressedSize, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28); // extra len

    localParts.push(lfh, nameBuf, payload);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0); // Central Directory signature
    cd.writeUInt16LE(0x031e, 4); // version made by: Unix
    cd.writeUInt16LE(20, 6); // version needed
    cd.writeUInt16LE(0, 8); // flags
    cd.writeUInt16LE(method, 10);
    cd.writeUInt16LE(0, 12);
    cd.writeUInt16LE(0, 14);
    cd.writeUInt32LE(entryCrc >>> 0, 16);
    cd.writeUInt32LE(payload.length, 20);
    cd.writeUInt32LE(uncompressedSize, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30); // extra len
    cd.writeUInt16LE(0, 32); // comment len
    cd.writeUInt16LE(0, 34); // disk start
    cd.writeUInt16LE(0, 36); // internal attrs
    const unixMode = entry.unixMode ?? 0o100644;
    cd.writeUInt32LE((unixMode << 16) >>> 0, 38);
    cd.writeUInt32LE(offset, 42);

    cdParts.push(cd, nameBuf);
    offset += lfh.length + nameBuf.length + payload.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

function sha256(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function createSyntheticFixtureWheels(dir: string): {
  wheels: readonly PinnedWheelSpec[];
  localWheels: Map<string, string>;
  notebookWheelPath: string;
  jupyterlabWheelPath: string;
} {
  const notebookZip = buildSyntheticZip([
    {
      name: "notebook/static/main.abc12345.js",
      content: "console.log('notebook-7-main');\n",
      deflate: true,
    },
    {
      name: "notebook/static/notebook_core.def67890.js",
      content: "window.__NB_CORE__ = true;\n",
      deflate: false,
    },
    {
      name: "notebook/static/font.woff2",
      content: Buffer.from([0x77, 0x4f, 0x46, 0x32, 0x00, 0x01]),
      deflate: false,
    },
    {
      name: "notebook-7.6.6.data/data/share/jupyter/lab/schemas/@jupyter-notebook/app/menus.json",
      content: '{"title":"Menus","type":"object"}\n',
      deflate: true,
    },
    {
      name: "notebook-7.6.6.dist-info/licenses/LICENSE",
      content: "BSD 3-Clause License (Notebook)\n",
      deflate: true,
    },
    // Non-static Python & HTML files MUST NOT be extracted:
    {
      name: "notebook/app.py",
      content: "print('must not be extracted')\n",
      deflate: true,
    },
    {
      name: "notebook/templates/notebooks.html",
      content: "<html>template</html>\n",
      deflate: true,
    },
  ]);

  const jupyterlabZip = buildSyntheticZip([
    {
      name: "jupyterlab/themes/@jupyterlab/theme-light-extension/index.css",
      content: ":root { --jp-layout-color0: #ffffff; }\n",
      deflate: true,
    },
    {
      name: "jupyterlab/themes/@jupyterlab/theme-dark-extension/index.css",
      content: ":root { --jp-layout-color0: #111111; }\n",
      deflate: true,
    },
    {
      name: "jupyterlab/themes/@jupyterlab/theme-dark-high-contrast-extension/index.css",
      content: ":root { --jp-layout-color0: #000000; }\n",
      deflate: true,
    },
    {
      name: "jupyterlab/schemas/@jupyterlab/apputils-extension/themes.json",
      content: '{"title":"Theme","type":"object"}\n',
      deflate: true,
    },
    {
      name: "jupyterlab-4.6.7.dist-info/licenses/LICENSE",
      content: "BSD 3-Clause License (JupyterLab)\n",
      deflate: true,
    },
    // Redundant jupyterlab static bundle & Python code MUST NOT be extracted:
    {
      name: "jupyterlab/static/main.redundant.js",
      content: "console.log('do not extract');\n",
      deflate: true,
    },
    {
      name: "jupyterlab/labapp.py",
      content: "raise RuntimeError('must not extract')\n",
      deflate: true,
    },
  ]);

  const notebookWheelPath = join(dir, "notebook-7.6.6-py3-none-any.whl");
  const jupyterlabWheelPath = join(dir, "jupyterlab-4.6.7-py3-none-any.whl");
  writeFileSync(notebookWheelPath, notebookZip);
  writeFileSync(jupyterlabWheelPath, jupyterlabZip);

  const wheels: PinnedWheelSpec[] = [
    {
      name: "notebook",
      version: "7.6.6",
      license: "BSD-3-Clause",
      filename: "notebook-7.6.6-py3-none-any.whl",
      url: "https://files.pythonhosted.org/packages/example/notebook-7.6.6-py3-none-any.whl",
      sha256: sha256(notebookZip),
      extractRules: [
        { kind: "prefix", from: "notebook/static/", to: "static/" },
        {
          kind: "prefix",
          from: "notebook-7.6.6.data/data/share/jupyter/lab/schemas/",
          to: "schemas/",
        },
        {
          kind: "file",
          from: "notebook-7.6.6.dist-info/licenses/LICENSE",
          to: "LICENSE-notebook",
        },
      ],
    },
    {
      name: "jupyterlab",
      version: "4.6.7",
      license: "BSD-3-Clause",
      filename: "jupyterlab-4.6.7-py3-none-any.whl",
      url: "https://files.pythonhosted.org/packages/example/jupyterlab-4.6.7-py3-none-any.whl",
      sha256: sha256(jupyterlabZip),
      extractRules: [
        { kind: "prefix", from: "jupyterlab/themes/", to: "themes/" },
        { kind: "prefix", from: "jupyterlab/schemas/", to: "schemas/" },
        {
          kind: "file",
          from: "jupyterlab-4.6.7.dist-info/licenses/LICENSE",
          to: "LICENSE-jupyterlab",
        },
      ],
    },
  ];

  const localWheels = scriptMod.resolveLocalWheelMap(
    [notebookWheelPath, jupyterlabWheelPath],
    wheels,
  );
  return { wheels, localWheels, notebookWheelPath, jupyterlabWheelPath };
}

describe("scripts/build-notebooks-ui.mjs", () => {
  const tempDirs: string[] = [];
  const trackTemp = (prefix: string) => {
    const d = makeTempDir(prefix);
    tempDirs.push(d);
    return d;
  };

  afterEach(() => {
    while (tempDirs.length > 0) {
      const d = tempDirs.pop();
      if (d) rmSync(d, { recursive: true, force: true });
    }
  });

  it("pins BSD-3-Clause notebook 7.x and matching jupyterlab 4.x wheels with HTTPS URLs and SHA-256 digests", () => {
    assert.equal(scriptMod.PINNED_WHEELS.length, 2);
    const byName = new Map(scriptMod.PINNED_WHEELS.map((w) => [w.name, w]));
    const notebook = byName.get("notebook");
    const jupyterlab = byName.get("jupyterlab");
    assert.ok(notebook, "notebook wheel must be pinned");
    assert.ok(jupyterlab, "jupyterlab wheel must be pinned for Notebook 7 themes & schemas");

    for (const wheel of scriptMod.PINNED_WHEELS) {
      assert.equal(wheel.license, "BSD-3-Clause");
      assert.match(wheel.sha256, /^[0-9a-f]{64}$/);
      assert.ok(wheel.url.startsWith("https://files.pythonhosted.org/"));
      assert.ok(wheel.filename.endsWith("-py3-none-any.whl"));
    }
    assert.match(notebook.version, /^7\./);
    assert.match(jupyterlab.version, /^4\./);
  });

  it("extracts strictly static assets from verified synthetic wheels with zero network calls and passes --check", async () => {
    const workDir = trackTemp("nb-ui-extract-");
    const outDir = join(workDir, "dist");
    const { wheels, localWheels } = createSyntheticFixtureWheels(workDir);

    const noNetworkFetch = (() => {
      throw new Error("Network fetch must never be called when localWheels are provided");
    }) as unknown as typeof fetch;

    const manifest = await scriptMod.buildNotebooksUi({
      outDir,
      wheels,
      localWheels,
      fetchImpl: noNetworkFetch,
    });

    assert.equal(manifest.version, "7.6.6");
    assert.equal(manifest.jupyterlabVersion, "4.6.7");
    assert.equal(manifest.license, "BSD-3-Clause");
    assert.equal(manifest.staticPrefix, "static");
    assert.equal(manifest.entryFiles.mainJs, "static/main.abc12345.js");
    assert.equal(manifest.entryFiles.coreJs, "static/notebook_core.def67890.js");
    assert.equal(
      manifest.entryFiles.themes.light,
      "themes/@jupyterlab/theme-light-extension/index.css",
    );
    assert.equal(
      manifest.entryFiles.themes.dark,
      "themes/@jupyterlab/theme-dark-extension/index.css",
    );
    assert.deepEqual(manifest.entryFiles.licenses, ["LICENSE-jupyterlab", "LICENSE-notebook"]);
    assert.equal(manifest.totalFiles, 10);
    assert.equal(manifest.sha256, scriptMod.computeWheelsManifestSha256(wheels));

    // Verify expected static assets were extracted with exact bytes
    assert.equal(
      readFileSync(join(outDir, "static/main.abc12345.js"), "utf8"),
      "console.log('notebook-7-main');\n",
    );
    assert.equal(
      readFileSync(join(outDir, "themes/@jupyterlab/theme-dark-extension/index.css"), "utf8"),
      ":root { --jp-layout-color0: #111111; }\n",
    );
    assert.ok(
      existsSync(join(outDir, "schemas/@jupyter-notebook/app/menus.json")),
      "notebook schema must be extracted",
    );
    assert.ok(
      existsSync(join(outDir, "schemas/@jupyterlab/apputils-extension/themes.json")),
      "jupyterlab schema must be extracted",
    );

    // Verify Python files, templates, and redundant jupyterlab static files were NOT extracted
    assert.equal(existsSync(join(outDir, "app.py")), false);
    assert.equal(existsSync(join(outDir, "notebook/app.py")), false);
    assert.equal(existsSync(join(outDir, "templates/notebooks.html")), false);
    assert.equal(existsSync(join(outDir, "static/main.redundant.js")), false);
    assert.equal(existsSync(join(outDir, "labapp.py")), false);

    // Offline verification succeeds
    const checkOk = scriptMod.verifyNotebooksUiDist(outDir, wheels);
    assert.equal(checkOk.ok, true);

    // Deleting a declared entry file causes verification to fail
    unlinkSync(join(outDir, "static/main.abc12345.js"));
    const checkMissingFile = scriptMod.verifyNotebooksUiDist(outDir, wheels);
    assert.equal(checkMissingFile.ok, false);
    if (!checkMissingFile.ok) {
      assert.match(checkMissingFile.errors.join("\n"), /Missing extracted asset.*main\.abc12345/);
    }
  });

  it("rejects SHA-256 mismatch before unzipping and preserves existing valid dist", async () => {
    const workDir = trackTemp("nb-ui-sha-");
    const outDir = join(workDir, "dist");
    const { wheels, localWheels, notebookWheelPath } = createSyntheticFixtureWheels(workDir);

    await scriptMod.buildNotebooksUi({ outDir, wheels, localWheels });
    assert.equal(scriptMod.verifyNotebooksUiDist(outDir, wheels).ok, true);

    // Tamper the local wheel bytes on disk without updating the pinned digest
    const tampered = Buffer.concat([readFileSync(notebookWheelPath), Buffer.from("X")]);
    writeFileSync(notebookWheelPath, tampered);

    await assert.rejects(
      () => scriptMod.buildNotebooksUi({ outDir, wheels, localWheels }),
      /SHA-256 mismatch for notebook-7\.6\.6-py3-none-any\.whl/,
    );

    // Atomic staging must leave previous valid dist intact
    assert.equal(scriptMod.verifyNotebooksUiDist(outDir, wheels).ok, true);
  });

  it("rejects zip-slip traversal, absolute paths, backslashes, symlinks, bad CRC, disallowed extensions, and size bombs", () => {
    const outDir = trackTemp("nb-ui-security-");

    const makeSpec = (zipBuf: Buffer): PinnedWheelSpec => ({
      name: "notebook",
      version: "7.6.6",
      license: "BSD-3-Clause",
      filename: "notebook-7.6.6-py3-none-any.whl",
      url: "https://files.pythonhosted.org/packages/example/notebook-7.6.6-py3-none-any.whl",
      sha256: sha256(zipBuf),
      extractRules: [{ kind: "prefix", from: "notebook/static/", to: "static/" }],
    });

    // 1. Parent traversal (`..`)
    const parentZip = buildSyntheticZip([
      { name: "notebook/static/../../pwned.js", content: "evil()" },
    ]);
    assert.throws(
      () => scriptMod.extractWheelBuffer(parentZip, makeSpec(parentZip), outDir),
      /zip-slip rejected/,
    );

    // 2. Leading slash absolute path
    const absZip = buildSyntheticZip([{ name: "/etc/passwd", content: "root:x:0:0" }]);
    assert.throws(
      () => scriptMod.extractWheelBuffer(absZip, makeSpec(absZip), outDir),
      /absolute path.*zip-slip rejected/,
    );

    // 3. Windows drive prefix & backslash separator
    const driveZip = buildSyntheticZip([{ name: "C:/Windows/evil.js", content: "evil()" }]);
    assert.throws(
      () => scriptMod.extractWheelBuffer(driveZip, makeSpec(driveZip), outDir),
      /absolute path.*zip-slip rejected/,
    );
    const backslashZip = buildSyntheticZip([
      { name: "notebook\\static\\evil.js", content: "evil()" },
    ]);
    assert.throws(
      () => scriptMod.extractWheelBuffer(backslashZip, makeSpec(backslashZip), outDir),
      /backslash path separator/,
    );

    // 4. Symlink entry (`S_IFLNK = 0o120000`)
    const symlinkZip = buildSyntheticZip([
      {
        name: "notebook/static/link.js",
        content: "/etc/shadow",
        unixMode: 0o120777,
      },
    ]);
    assert.throws(
      () => scriptMod.extractWheelBuffer(symlinkZip, makeSpec(symlinkZip), outDir),
      /Symlink ZIP entries are forbidden/,
    );

    // 5. Corrupted CRC-32
    const badCrcZip = buildSyntheticZip([
      {
        name: "notebook/static/main.abc.js",
        content: "console.log('ok');",
        corruptCrc: true,
      },
    ]);
    assert.throws(
      () => scriptMod.extractWheelBuffer(badCrcZip, makeSpec(badCrcZip), outDir),
      /CRC-32 mismatch/,
    );

    // 6. Disallowed executable extension (`.py`) inside static prefix
    const pyInStaticZip = buildSyntheticZip([
      {
        name: "notebook/static/inject.py",
        content: "import os\n",
      },
    ]);
    assert.throws(
      () => scriptMod.extractWheelBuffer(pyInStaticZip, makeSpec(pyInStaticZip), outDir),
      /Disallowed file extension "\.py"/,
    );

    // 7. Entry exceeding per-entry size cap & zip bomb inflating past declared limit
    const bigZip = buildSyntheticZip([
      {
        name: "notebook/static/big.js",
        content: "A".repeat(4096),
        deflate: true,
      },
    ]);
    assert.throws(
      () =>
        scriptMod.extractWheelBuffer(bigZip, makeSpec(bigZip), outDir, {
          maxEntryBytes: 512,
        }),
      /exceeds limit/,
    );

    // Forged small uncompressedSize header that inflates past maxEntryBytes
    const bombZip = buildSyntheticZip([
      {
        name: "notebook/static/bomb.js",
        content: "B".repeat(4096),
        deflate: true,
        declaredUncompressedSize: 64,
      },
    ]);
    assert.throws(
      () =>
        scriptMod.extractWheelBuffer(bombZip, makeSpec(bombZip), outDir, {
          maxEntryBytes: 512,
        }),
      /Failed to inflate|size mismatch/,
    );

    // Total extracted size cap across multiple entries
    const multiZip = buildSyntheticZip([
      { name: "notebook/static/a.js", content: "x".repeat(400) },
      { name: "notebook/static/b.js", content: "y".repeat(400) },
    ]);
    assert.throws(
      () =>
        scriptMod.extractWheelBuffer(multiZip, makeSpec(multiZip), outDir, {
          maxTotalBytes: 600,
        }),
      /Total extracted size.*exceeds limit/,
    );
  });

  it("CLI --check and --from-wheel enforce SHA-256 strictly with zero network calls", () => {
    const workDir = trackTemp("nb-ui-cli-");
    const emptyOut = join(workDir, "missing-dist");

    // 1. `--check` fails cleanly when dist/manifest.json is absent
    const missingRes = spawnSync(process.execPath, [SCRIPT_PATH, "--check", "--out", emptyOut], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    assert.equal(missingRes.status, 1);
    assert.match(missingRes.stderr, /Missing manifest\.json/);

    // 2. `--from-wheel` with a mismatched local wheel fails on SHA-256 without touching the network
    const bogusWheel = join(workDir, "notebook-7.6.6-py3-none-any.whl");
    writeFileSync(bogusWheel, buildSyntheticZip([{ name: "notebook/static/a.js", content: "1" }]));
    const mismatchRes = spawnSync(
      process.execPath,
      [
        SCRIPT_PATH,
        "--out",
        join(workDir, "out"),
        "--from-wheel",
        `notebook=${bogusWheel}`,
        "--from-wheel",
        `jupyterlab=${bogusWheel}`,
      ],
      { cwd: REPO_ROOT, encoding: "utf8" },
    );
    assert.equal(mismatchRes.status, 1);
    assert.match(mismatchRes.stderr, /SHA-256 mismatch for notebook-7\.6\.6-py3-none-any\.whl/);
  });
});
