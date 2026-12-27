import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { gzipSync } from "node:zlib";
import { createUser } from "@nats-io/nkeys";
import { THERMITE_VERSION } from "@thermite/core";
import { createThermiteClient } from "@thermite/core/client";
import { isThermiteError } from "@thermite/core/errors";
import { createGrantFromProfile } from "@thermite/core/policy";
import {
  compareSemver,
  type PluginsRegistryV1,
  type ReleasesRegistryV1,
  resolveSystemRegistriesSettings,
} from "@thermite/core/registries";
import {
  bootControlRuntime,
  createControlServer,
  createSystemRegistryClient,
} from "../src/index.ts";
import { BUILTIN_BUNDLED_PLUGIN_SLUGS, resolveEffectivePluginDir } from "../src/plugins/loader.ts";
import {
  extractSafeTarGz,
  MAX_TAR_ENTRIES,
  MAX_TAR_UNCOMPRESSED_BYTES,
  resolveExtractedPluginRoot,
} from "../src/plugins/tar.ts";
import { createTestBus } from "./helpers/bus-test.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

const ip4 = (a: number, b: number, c: number, d: number) => `${a}.${b}.${c}.${d}`;
const PUBLIC_IP = ip4(93, 184, 216, 34);
const RFC1918_IP = ip4(10, 0, 0, 5);
const IMDS_IP = ip4(169, 254, 169, 254);

type TarFixtureEntry = Readonly<{
  name: string;
  prefix?: string;
  typeflag?: string;
  linkname?: string;
  content?: Buffer | string;
  declaredSize?: number;
  rawNameBytes?: Buffer;
  corruptChecksum?: boolean;
}>;

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function buildUstarTar(entries: readonly TarFixtureEntry[], opts?: { truncate?: boolean }): Buffer {
  const chunks: Buffer[] = [];
  for (const entry of entries) {
    const header = Buffer.alloc(512, 0);
    if (entry.rawNameBytes) {
      entry.rawNameBytes.copy(header, 0, 0, Math.min(100, entry.rawNameBytes.byteLength));
    } else {
      Buffer.from(entry.name, "utf8").copy(header, 0, 0, 100);
    }
    const content =
      entry.content === undefined
        ? Buffer.alloc(0)
        : Buffer.isBuffer(entry.content)
          ? entry.content
          : Buffer.from(entry.content, "utf8");
    const size = entry.declaredSize ?? content.byteLength;
    const typeflag = entry.typeflag ?? "0";
    const mode = typeflag === "5" ? "0000755\0" : "0000644\0";
    header.write(mode, 100, 8, "ascii");
    header.write("0000000\0", 108, 8, "ascii");
    header.write("0000000\0", 116, 8, "ascii");
    header.write(`${size.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
    header.write("00000000000\0", 136, 12, "ascii");
    header.fill(0x20, 148, 156);
    header[156] = typeflag.charCodeAt(0);
    if (entry.linkname) {
      Buffer.from(entry.linkname, "utf8").copy(header, 157, 0, 100);
    }
    header.write("ustar\0", 257, 6, "ascii");
    header.write("00", 263, 2, "ascii");
    if (entry.prefix) {
      Buffer.from(entry.prefix, "utf8").copy(header, 345, 0, 155);
    }
    let sum = 0;
    for (let i = 0; i < 512; i += 1) sum += header[i] ?? 0;
    if (entry.corruptChecksum) sum += 13;
    header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
    chunks.push(header);
    if (content.byteLength > 0) {
      chunks.push(content);
      const pad = (512 - (content.byteLength % 512)) % 512;
      if (pad > 0) chunks.push(Buffer.alloc(pad, 0));
    }
  }
  if (!opts?.truncate) {
    chunks.push(Buffer.alloc(1024, 0));
  }
  const combined = Buffer.concat(chunks);
  return opts?.truncate ? combined.subarray(0, Math.max(1, combined.byteLength - 17)) : combined;
}

function buildUstarTarGz(
  entries: readonly TarFixtureEntry[],
  opts?: { truncate?: boolean },
): Buffer {
  return gzipSync(buildUstarTar(entries, opts));
}

function makeSimplePluginEntries(opts: {
  name: string;
  version: string;
  description?: string;
  minThermite?: string;
  topDir?: string;
  multiFile?: boolean;
  throwOnSetup?: boolean;
  cssOnly?: boolean;
  cssAccent?: string;
  uiEntry?: boolean;
}): TarFixtureEntry[] {
  const pfx = opts.topDir ? `${opts.topDir}/` : "";
  const ext: Record<string, unknown> = {
    minThermite: opts.minThermite ?? "1.0.0",
  };
  if (opts.cssOnly) {
    ext.css = "./theme.css";
    ext.theme = {
      label: `${opts.name} ${opts.version}`,
      modes: ["light", "dark"],
      swatches: { bg: "#111111", fg: "#eeeeee", accent: opts.cssAccent ?? "#ff5500" },
    };
  } else {
    ext.control = "./src/index.ts";
    if (opts.uiEntry) {
      ext.uiEntry = `/v1/plugins/${opts.name}/ui.js`;
      ext.uiSlots = ["setup.section"];
    }
  }
  const manifestJson = JSON.stringify(
    {
      name: opts.name,
      version: opts.version,
      description: opts.description ?? `Synthetic plugin ${opts.name} v${opts.version}`,
      license: "Apache-2.0",
      extensions: { "com.usethermite": ext },
    },
    null,
    2,
  );
  const out: TarFixtureEntry[] = [];
  if (opts.topDir) out.push({ name: `${opts.topDir}/`, typeflag: "5" });
  out.push({ name: `${pfx}plugin.json`, content: manifestJson });
  if (opts.cssOnly) {
    const accent = opts.cssAccent ?? "#ff5500";
    const css = [
      `:root.light { --brand-accent: ${accent}; }`,
      `@media (prefers-color-scheme: dark) { :root { --brand-accent: ${accent}; } }`,
      `:root.dark { --brand-accent: ${accent}; }`,
    ].join("\n");
    out.push({ name: `${pfx}theme.css`, content: css });
    return out;
  }

  out.push({ name: `${pfx}src/`, typeflag: "5" });
  if (opts.multiFile) {
    out.push({
      name: `${pfx}src/helper.ts`,
      content: `export const HELPER_VERSION = ${JSON.stringify(opts.version)};\n`,
    });
    out.push({
      name: `${pfx}src/index.ts`,
      content: [
        `import { HELPER_VERSION } from "./helper.ts";`,
        `export default function createPlugin() {`,
        `  return {`,
        `    setup: async (t) => {`,
        `      t.route("GET", "/info", () => ({ status: 200, body: { version: ${JSON.stringify(opts.version)}, helper: HELPER_VERSION, greeting: t.settings.greeting ?? "none" } }), { auth: "public" });`,
        `    },`,
        `  };`,
        `}`,
      ].join("\n"),
    });
    return out;
  }

  if (opts.throwOnSetup) {
    out.push({
      name: `${pfx}src/index.ts`,
      content: [
        `export default function createBrokenPlugin() {`,
        `  return {`,
        `    setup: async () => {`,
        `      throw new Error("boom during plugin setup ${opts.version}");`,
        `    },`,
        `  };`,
        `}`,
      ].join("\n"),
    });
    return out;
  }

  const uiBody = JSON.stringify(`export const ver = ${JSON.stringify(opts.version)};`);
  const uiRoute = opts.uiEntry
    ? `      t.route("GET", "/ui.js", () => ({ status: 200, headers: { "content-type": "application/javascript" }, body: ${uiBody} }), { auth: "public" });`
    : "";
  out.push({
    name: `${pfx}src/index.ts`,
    content: [
      `export default function createPlugin() {`,
      `  return {`,
      `    setup: async (t) => {`,
      `      t.route("GET", "/info", () => ({ status: 200, body: { version: ${JSON.stringify(opts.version)}, greeting: t.settings.greeting ?? "none" } }), { auth: "public" });`,
      uiRoute,
      `    },`,
      `  };`,
      `}`,
    ].join("\n"),
  });
  return out;
}

async function writePluginDir(
  parentDir: string,
  slug: string,
  entries: readonly TarFixtureEntry[],
): Promise<string> {
  const dir = join(parentDir, slug);
  await mkdir(dir, { recursive: true });
  for (const e of entries) {
    if (e.typeflag === "5") {
      await mkdir(join(dir, e.name), { recursive: true });
    } else {
      const target = join(dir, e.name);
      await mkdir(join(target, ".."), { recursive: true });
      await writeFile(target, e.content ?? "");
    }
  }
  return dir;
}

async function postJson(url: string, body: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  return {
    status: res.status,
    headers: res.headers,
    body: (await res.json()) as Record<string, unknown>,
  };
}

async function bootstrapOwner(baseUrl: string) {
  const boot = await postJson(`${baseUrl}/v1/auth/bootstrap`, {
    username: "owner",
    password: "super-strong-updates-password",
  });
  assert.equal(boot.status, 201);
  const cookie = (boot.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  const client = createThermiteClient({ baseUrl, headers: { cookie } });
  return { cookie, client };
}

describe("Wave B: Safe streaming tar/gzip extractor (packages/control/src/plugins/tar.ts)", () => {
  test("extracts flat and single-top-dir USTAR archives, supports leading ./ and USTAR prefix", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "thermite-tar-ok-"));
    try {
      const flatDest = join(tmp, "flat");
      await mkdir(flatDest);
      const flatGz = buildUstarTarGz([
        { name: "./", typeflag: "5" },
        { name: "./plugin.json", typeflag: "\0", content: '{"name":"ok"}' },
        { name: "index.ts", prefix: "src", typeflag: "0", content: "export const ok = 1;\n" },
      ]);
      const flatRes = await extractSafeTarGz(flatGz, flatDest);
      assert.equal(flatRes.fileCount, 2);
      assert.equal(await resolveExtractedPluginRoot(flatDest), flatDest);
      assert.equal(await readFile(join(flatDest, "plugin.json"), "utf8"), '{"name":"ok"}');
      assert.equal(
        await readFile(join(flatDest, "src", "index.ts"), "utf8"),
        "export const ok = 1;\n",
      );

      const nestedDest = join(tmp, "nested");
      await mkdir(nestedDest);
      const nestedGz = buildUstarTarGz(
        makeSimplePluginEntries({
          name: "alpha-plug",
          version: "1.1.0",
          topDir: "alpha-plug-1.1.0",
        }),
      );
      await extractSafeTarGz(nestedGz, nestedDest);
      const root = await resolveExtractedPluginRoot(nestedDest);
      assert.equal(root, join(nestedDest, "alpha-plug-1.1.0"));
      assert.ok(existsSync(join(root, "plugin.json")));
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  test("rejects decompression bombs (> maxUncompressedBytes), disallowed typeflags, path traversal/NUL/drive, >500 entries, and symlink staging traps", async () => {
    assert.equal(MAX_TAR_UNCOMPRESSED_BYTES, 50 * 1024 * 1024);
    assert.equal(MAX_TAR_ENTRIES, 500);

    const tmp = await mkdtemp(join(tmpdir(), "thermite-tar-adv-"));
    try {
      const freshDest = async (label: string) => {
        const d = join(tmp, label);
        await mkdir(d, { recursive: true });
        return d;
      };

      // 1. Streaming decompression bomb (highly compressible 2 MiB zeros vs 64 KiB cap)
      const bombTar = buildUstarTarGz([
        { name: "big.bin", content: Buffer.alloc(2 * 1024 * 1024, 0) },
      ]);
      assert.ok(bombTar.byteLength < 10_000, "fixture must be a small compressed bomb");
      await assert.rejects(
        () => extractSafeTarGz(bombTar, tmp, { maxUncompressedBytes: 64 * 1024 }),
        (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
      );

      // 2. Strict typeflag allowlist: reject PAX (x, g), GNU longname/longlink (L, K), symlink (2), hardlink (1), devices/FIFO (3, 4, 6, 7)
      for (const badType of ["x", "g", "L", "K", "2", "1", "3", "4", "6", "7"] as const) {
        const dest = await freshDest(`type-${badType.charCodeAt(0)}`);
        const tarGz = buildUstarTarGz([
          {
            name: "evil.txt",
            typeflag: badType,
            linkname: badType === "1" || badType === "2" ? "/etc/passwd" : undefined,
            content: badType === "x" || badType === "g" || badType === "L" ? "path=evil" : "",
          },
        ]);
        await assert.rejects(
          () => extractSafeTarGz(tarGz, dest),
          (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
          `Expected typeflag "${badType}" to be rejected`,
        );
      }

      // 3. Path traversal, absolute paths, backslashes, Windows drive prefixes, embedded NULs
      const rawNulName = Buffer.alloc(100, 0);
      Buffer.from("plugin.json\0evil", "ascii").copy(rawNulName, 0);
      const badPathFixtures: Array<{ label: string; entry: TarFixtureEntry }> = [
        { label: "traversal-1", entry: { name: "../escape.txt", content: "x" } },
        { label: "traversal-2", entry: { name: "a/../../escape.txt", content: "x" } },
        { label: "abs", entry: { name: "/etc/passwd", content: "x" } },
        { label: "backslash", entry: { name: "src\\index.ts", content: "x" } },
        { label: "drive-root", entry: { name: "C:plugin.json", content: "x" } },
        { label: "drive-seg", entry: { name: "src/D:index.ts", content: "x" } },
        {
          label: "embedded-nul",
          entry: { name: "ignored", rawNameBytes: rawNulName, content: "x" },
        },
        {
          label: "bad-checksum",
          entry: { name: "plugin.json", content: "x", corruptChecksum: true },
        },
        {
          label: "linkname-on-file",
          entry: { name: "plugin.json", linkname: "other", content: "x" },
        },
        {
          label: "dir-nonzero",
          entry: { name: "src/", typeflag: "5", declaredSize: 10, content: "0123456789" },
        },
      ];
      for (const fx of badPathFixtures) {
        const dest = await freshDest(`path-${fx.label}`);
        await assert.rejects(
          () => extractSafeTarGz(buildUstarTarGz([fx.entry]), dest),
          (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
          `Expected "${fx.label}" to fail`,
        );
      }

      // 4. Truncated archive & invalid gzip header
      const truncDest = await freshDest("truncated");
      await assert.rejects(
        () =>
          extractSafeTarGz(
            buildUstarTarGz([{ name: "plugin.json", content: "hello world" }], { truncate: true }),
            truncDest,
          ),
        (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
      );
      const badGzDest = await freshDest("bad-gz");
      await assert.rejects(
        () => extractSafeTarGz(Buffer.from("not-a-gzip"), badGzDest),
        (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
      );

      // 5. > 500 entries rejected
      const tooManyEntries: TarFixtureEntry[] = Array.from({ length: 501 }, (_, i) => ({
        name: `f${i}.txt`,
        content: "x",
      }));
      const tooManyDest = await freshDest("too-many");
      await assert.rejects(
        () => extractSafeTarGz(buildUstarTarGz(tooManyEntries), tooManyDest),
        (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
      );

      // 6. lstat no-symlink check rejects pre-existing symlink inside staging dir
      const symStage = await freshDest("sym-stage");
      const outside = await freshDest("outside");
      await symlink(outside, join(symStage, "sub"));
      await assert.rejects(
        () =>
          extractSafeTarGz(buildUstarTarGz([{ name: "sub/pwn.txt", content: "pwn" }]), symStage),
        (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
      );
      assert.equal(existsSync(join(outside, "pwn.txt")), false);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

describe("Wave B: Writable plugin overlay, plugins.list, plugins.update, and rollback", () => {
  test("resolveEffectivePluginDir never overlays bundled plugins and enforces overlay >= bundled precedence", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "thermite-ovl-"));
    const pluginsDir = join(tmp, "plugins");
    const dataDir = join(tmp, "data");
    const overlayRoot = join(dataDir, "plugins");
    await mkdir(pluginsDir, { recursive: true });
    await mkdir(overlayRoot, { recursive: true });

    try {
      // Bundled plugins are NEVER overlaid even if attacker drops a 9.9.9 dir into dataDir/plugins/
      for (const bundledSlug of ["git-sync", "nats", "dashboards", "notebooks", "web"] as const) {
        assert.ok(BUILTIN_BUNDLED_PLUGIN_SLUGS.has(bundledSlug));
        await writePluginDir(
          overlayRoot,
          bundledSlug,
          makeSimplePluginEntries({ name: bundledSlug, version: "9.9.9" }),
        );
        const resolved = await resolveEffectivePluginDir(bundledSlug, { pluginsDir, dataDir });
        assert.equal(resolved, null, `${bundledSlug} must never resolve to overlay`);
      }

      // External plugin: overlay 1.1.0 >= bundled 1.0.0 -> overlay wins
      await writePluginDir(
        pluginsDir,
        "ext-demo",
        makeSimplePluginEntries({ name: "ext-demo", version: "1.0.0" }),
      );
      await writePluginDir(
        overlayRoot,
        "ext-demo",
        makeSimplePluginEntries({ name: "ext-demo", version: "1.1.0" }),
      );
      const resOverlay = await resolveEffectivePluginDir("ext-demo", { pluginsDir, dataDir });
      assert.equal(resOverlay?.source, "overlay");
      assert.equal(resOverlay?.manifest.version, "1.1.0");
      assert.equal(resOverlay?.bundledManifest?.version, "1.0.0");
      assert.equal(resOverlay?.overlayManifest?.version, "1.1.0");

      // Container image upgrade: bundled 1.2.0 > old overlay 1.1.0 -> bundled wins
      await writePluginDir(
        pluginsDir,
        "ext-demo",
        makeSimplePluginEntries({ name: "ext-demo", version: "1.2.0" }),
      );
      const resBundled = await resolveEffectivePluginDir("ext-demo", { pluginsDir, dataDir });
      assert.equal(resBundled?.source, "bundled");
      assert.equal(resBundled?.manifest.version, "1.2.0");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  test("plugins.list enrichment, plugins.update security/409/SSRF/SHA-256/rollback/disabled/multi-file/mutex/audit, read-only pluginsDir overlay & uninstall cleanup", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "thermite-upd-e2e-"));
    const pluginsDir = join(tmp, "ro-plugins");
    const dataDir = join(tmp, "data");
    await mkdir(pluginsDir, { recursive: true });
    await mkdir(dataDir, { recursive: true });

    // Seed 4 plugins in read-only pluginsDir:
    // 1. single-plug (v1.0.0, single-file + uiEntry)
    // 2. multi-plug (v1.0.0, multi-file ESM importing ./helper.ts)
    // 3. theme-custom (v1.0.0, CSS-only theme)
    // 4. broken-plug (v1.0.0, single-file; remote v1.1.0 throws in setup -> rollback test)
    await writePluginDir(
      pluginsDir,
      "single-plug",
      makeSimplePluginEntries({ name: "single-plug", version: "1.0.0", uiEntry: true }),
    );
    await writePluginDir(
      pluginsDir,
      "multi-plug",
      makeSimplePluginEntries({ name: "multi-plug", version: "1.0.0", multiFile: true }),
    );
    await writePluginDir(
      pluginsDir,
      "theme-custom",
      makeSimplePluginEntries({
        name: "theme-custom",
        version: "1.0.0",
        cssOnly: true,
        cssAccent: "#11aa22",
      }),
    );
    await writePluginDir(
      pluginsDir,
      "broken-plug",
      makeSimplePluginEntries({ name: "broken-plug", version: "1.0.0" }),
    );
    // Lock pluginsDir read-only (simulating root-owned /app/plugins in container)
    await chmod(pluginsDir, 0o555);

    // Prepare v1.1.0 remote tarballs
    const singleV110 = buildUstarTarGz(
      makeSimplePluginEntries({
        name: "single-plug",
        version: "1.1.0",
        uiEntry: true,
        topDir: "single-plug-1.1.0",
      }),
    );
    const singleV120 = buildUstarTarGz(
      makeSimplePluginEntries({ name: "single-plug", version: "1.2.0", uiEntry: true }),
    );
    const multiV110 = buildUstarTarGz(
      makeSimplePluginEntries({ name: "multi-plug", version: "1.1.0", multiFile: true }),
    );
    const themeV110 = buildUstarTarGz(
      makeSimplePluginEntries({
        name: "theme-custom",
        version: "1.1.0",
        cssOnly: true,
        cssAccent: "#cc22ee",
      }),
    );
    const brokenV110 = buildUstarTarGz(
      makeSimplePluginEntries({ name: "broken-plug", version: "1.1.0", throwOnSetup: true }),
    );

    let registryFetchCount = 0;
    let tarballDelayMs = 0;
    let currentRegistry!: PluginsRegistryV1;
    let registryBaseUrl = "";

    const regServer = createServer(async (req, res) => {
      const path = req.url ?? "/";
      if (path === "/plugins/registry.json") {
        registryFetchCount += 1;
        res.writeHead(200, {
          "content-type": "application/json",
          etag: `"v${registryFetchCount}"`,
        });
        res.end(JSON.stringify(currentRegistry));
        return;
      }
      if (tarballDelayMs > 0) {
        await new Promise((r) => setTimeout(r, tarballDelayMs));
      }
      const tarMap: Record<string, Buffer> = {
        "/tar/single-1.1.0.tgz": singleV110,
        "/tar/single-1.2.0.tgz": singleV120,
        "/tar/multi-1.1.0.tgz": multiV110,
        "/tar/theme-1.1.0.tgz": themeV110,
        "/tar/broken-1.1.0.tgz": brokenV110,
        "/tar/corrupt.tgz": Buffer.from("corrupted-not-matching-sha256"),
      };
      const payload = tarMap[path];
      if (payload) {
        res.writeHead(200, { "content-type": "application/gzip" });
        res.end(payload);
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });

    await new Promise<void>((resolveListen) => regServer.listen(0, "127.0.0.1", resolveListen));
    const regPort = (regServer.address() as AddressInfo).port;
    registryBaseUrl = `http://127.0.0.1:${regPort}`;

    const makeRegistry = (overrides?: Partial<PluginsRegistryV1>): PluginsRegistryV1 => ({
      schemaVersion: 1,
      generatedAt: "2026-12-08T00:00:00Z",
      plugins: [
        {
          name: "single-plug",
          version: "1.1.0",
          description: "Single plugin updated",
          bundled: false,
          category: "networking",
          provides: [],
          needs: [],
          minThermite: "1.0.0",
          uiSlots: ["setup.section"],
          repoPath: "plugins/single-plug",
          tarballUrl: `${registryBaseUrl}/tar/single-1.1.0.tgz`,
          sha256: sha256Hex(singleV110),
          updateSummary: "Faster single-file reload & UI polish",
          changelogUrl: "https://usethermite.com/changelog/single-plug-1.1.0",
        },
        {
          name: "multi-plug",
          version: "1.1.0",
          description: "Multi-file plugin updated",
          bundled: false,
          provides: [],
          needs: [],
          minThermite: "1.0.0",
          uiSlots: [],
          repoPath: "plugins/multi-plug",
          tarballUrl: `${registryBaseUrl}/tar/multi-1.1.0.tgz`,
          sha256: sha256Hex(multiV110),
          updateSummary: "Submodule update requiring restart",
        },
        {
          name: "theme-custom",
          version: "1.1.0",
          description: "Theme plugin updated",
          bundled: false,
          category: "theme",
          provides: [],
          needs: [],
          minThermite: "1.0.0",
          uiSlots: [],
          repoPath: "plugins/theme-custom",
          tarballUrl: `${registryBaseUrl}/tar/theme-1.1.0.tgz`,
          sha256: sha256Hex(themeV110),
          updateSummary: "Refreshed accent palette",
        },
        {
          name: "broken-plug",
          version: "1.1.0",
          description: "Broken plugin update for rollback test",
          bundled: false,
          provides: [],
          needs: [],
          minThermite: "1.0.0",
          uiSlots: [],
          repoPath: "plugins/broken-plug",
          tarballUrl: `${registryBaseUrl}/tar/broken-1.1.0.tgz`,
          sha256: sha256Hex(brokenV110),
        },
      ],
      ...overrides,
    });
    currentRegistry = makeRegistry();

    const sql = await createTestPgSql();
    const bus = createTestBus();

    const rt = await bootControlRuntime({
      dataDir,
      pluginsDir,
      sql,
      bus,
      port: 0,
      noAuthLoopback: false,
      connectRetries: 1,
      retryDelayMs: 10,
      enablePlugins: [],
      allowLoopbackRegistryForTests: true,
    });

    try {
      const { cookie, client: ownerClient } = await bootstrapOwner(rt.url);

      // Point plugins registry to our loopback test server via owner session
      await ownerClient.call("settings.update", {
        patch: {
          registries: {
            offlineMode: false,
            plugins: { enabled: true, url: `${registryBaseUrl}/plugins/registry.json` },
            updates: { enabled: false },
          },
        },
      });

      // Install all 4 test plugins (single-plug gets custom setting to verify preservation!)
      await ownerClient.call("plugins.install", {
        source: "single-plug",
        settings: { greeting: "hello-v1" },
      });
      await ownerClient.call("plugins.install", {
        source: "multi-plug",
        settings: { greeting: "multi-setting" },
      });
      await ownerClient.call("plugins.install", { source: "theme-custom" });
      await ownerClient.call("plugins.install", { source: "broken-plug" });

      // 1. Enriched plugins.list shows updates, updateSummary, changelogUrl, ?v= strictly on uiEntry (not cssEntry)
      const listed1 = await ownerClient.call("plugins.list", {});
      assert.equal(listed1.offlineMode, false);
      assert.equal(listed1.registrySource, "remote");
      assert.ok(listed1.checkedAt);
      const byName1 = new Map(listed1.plugins.map((p) => [p.name, p]));
      const single1 = byName1.get("single-plug");
      assert.equal(single1?.version, "1.0.0");
      assert.equal(single1?.bundledVersion, "1.0.0");
      assert.equal(single1?.overlayVersion, undefined);
      assert.equal(single1?.latestVersion, "1.1.0");
      assert.equal(single1?.updateAvailable, true);
      assert.equal(single1?.updateSource, "remote");
      assert.equal(single1?.updateSummary, "Faster single-file reload & UI polish");
      assert.equal(single1?.changelogUrl, "https://usethermite.com/changelog/single-plug-1.1.0");
      assert.equal(single1?.compatible, true);
      assert.equal(single1?.uiEntry, "/v1/plugins/single-plug/ui.js?v=1.0.0");

      const theme1 = byName1.get("theme-custom");
      assert.ok(theme1?.cssEntry?.startsWith("/v1/plugins/theme-custom/theme.css?v="));
      assert.equal(
        theme1?.cssEntry?.includes("1.0.0"),
        false,
        "cssEntry must preserve content hash, not append version",
      );
      const oldCssEntry = theme1?.cssEntry;

      // Second call uses cache (no extra fetch); refresh: true re-fetches
      const beforeCached = registryFetchCount;
      const listedCached = await ownerClient.call("plugins.list", {});
      assert.equal(listedCached.registrySource, "cache");
      assert.equal(registryFetchCount, beforeCached);
      const listedRefreshed = await ownerClient.call("plugins.list", { refresh: true });
      assert.equal(listedRefreshed.registrySource, "remote");
      assert.equal(registryFetchCount, beforeCached + 1);

      // 2. Auth guards: Bearer tokens (owner, autonomous_delegate, operator, viewer), viaWebPairing, internal callers -> 403
      const ownerTok = await ownerClient.call("tokens.create", {
        label: "owner-bearer",
        principalKind: "operator_token",
        profile: "owner",
      });
      const delTok = await ownerClient.call("tokens.create", {
        label: "del-bearer",
        principalKind: "delegated_agent",
        profile: "autonomous_delegate",
      });
      for (const tok of [ownerTok.token, delTok.token]) {
        const res = await postJson(
          `${rt.url}/v1/plugins/single-plug/update`,
          {},
          { authorization: `Bearer ${tok}` },
        );
        assert.equal(res.status, 403, "Bearer tokens must be rejected on plugins.update");
      }
      // viaWebPairing owner session -> 403
      const ownerSessionGrant = createGrantFromProfile({
        id: "session:web-paired-owner",
        label: "web-paired",
        profile: "owner",
        grantedBy: "test",
      });
      await assert.rejects(
        () =>
          rt.server.door.execute(
            "plugins.update",
            { name: "single-plug" },
            {
              principalId: "owner:u1",
              grant: ownerSessionGrant,
              nowMs: Date.now(),
              viaWebPairing: true,
            },
          ),
        (err) => isThermiteError(err) && err.code === "FORBIDDEN",
      );
      // Internal run_worker / run_advisor -> 403
      for (const role of ["run_worker", "run_advisor"] as const) {
        const res = await postJson(
          `${rt.url}/v1/plugins/single-plug/update`,
          {},
          { cookie, "x-thermite-internal-role": role },
        );
        assert.equal(res.status, 403);
      }

      // 3. Bundled/core plugins (nats, git-sync, dashboards) -> 409 CONFLICT with 0 fetches
      const fetchesBeforeBundled = registryFetchCount;
      for (const bundledSlug of ["nats", "git-sync", "dashboards"] as const) {
        const res = await postJson(`${rt.url}/v1/plugins/${bundledSlug}/update`, {}, { cookie });
        assert.equal(res.status, 409, `${bundledSlug} must return 409 CONFLICT`);
      }
      assert.equal(registryFetchCount, fetchesBeforeBundled);

      // 4. Offline mode & disabled plugins feed -> 0 outbound fetches + 409 CONFLICT on remote update
      await ownerClient.call("settings.update", { patch: { registries: { offlineMode: true } } });
      const fetchesOfflineStart = registryFetchCount;
      const offlineList = await ownerClient.call("plugins.list", { refresh: true });
      assert.equal(offlineList.offlineMode, true);
      assert.equal(offlineList.registrySource, "offline");
      assert.equal(registryFetchCount, fetchesOfflineStart, "0 fetches in offlineMode");
      const offlineUpdRes = await postJson(
        `${rt.url}/v1/plugins/single-plug/update`,
        {},
        { cookie },
      );
      assert.equal(offlineUpdRes.status, 409);
      assert.equal(registryFetchCount, fetchesOfflineStart, "0 fetches on offline plugins.update");

      // Offline local disk upgrade STILL succeeds with 0 outbound fetches!
      await chmod(pluginsDir, 0o755);
      await writePluginDir(
        pluginsDir,
        "local-disk-plug",
        makeSimplePluginEntries({ name: "local-disk-plug", version: "1.0.0" }),
      );
      await ownerClient.call("plugins.install", { source: "local-disk-plug" });
      await writePluginDir(
        pluginsDir,
        "local-disk-plug",
        makeSimplePluginEntries({ name: "local-disk-plug", version: "1.0.1" }),
      );
      await chmod(pluginsDir, 0o555);
      const offlineLocalUpd = await ownerClient.call("plugins.update", {
        name: "local-disk-plug",
      });
      assert.equal(offlineLocalUpd.updated, true);
      assert.equal(offlineLocalUpd.version, "1.0.1");
      assert.equal(offlineLocalUpd.source, "bundled");
      assert.equal(offlineLocalUpd.reloadedLive, true);
      assert.equal(
        registryFetchCount,
        fetchesOfflineStart,
        "0 fetches on offline local disk update",
      );
      await ownerClient.call("plugins.uninstall", { pluginName: "local-disk-plug" });

      await ownerClient.call("settings.update", {
        patch: { registries: { offlineMode: false, plugins: { enabled: false } } },
      });
      const disabledFeedRes = await postJson(
        `${rt.url}/v1/plugins/single-plug/update`,
        {},
        { cookie },
      );
      assert.equal(disabledFeedRes.status, 409);
      assert.equal(registryFetchCount, fetchesOfflineStart, "0 fetches when plugins feed disabled");

      // Re-enable plugins feed
      await ownerClient.call("settings.update", {
        patch: {
          registries: {
            offlineMode: false,
            plugins: { enabled: true, url: `${registryBaseUrl}/plugins/registry.json` },
          },
        },
      });

      // 5. Mandatory SHA-256 verification BEFORE decompression (mismatch -> 400 VALIDATION_ERROR)
      const baseSingle = makeRegistry().plugins[0];
      assert.ok(baseSingle);
      currentRegistry = makeRegistry({
        plugins: [
          {
            ...baseSingle,
            tarballUrl: `${registryBaseUrl}/tar/corrupt.tgz`,
            sha256: sha256Hex(singleV110), // mismatch against corrupt.tgz
          },
        ],
      });
      await ownerClient.call("plugins.list", { refresh: true });
      const badShaRes = await postJson(`${rt.url}/v1/plugins/single-plug/update`, {}, { cookie });
      assert.equal(badShaRes.status, 400);

      // 6. SSRF rejection (private RFC 1918 / IMDS tarballUrl -> 400 VALIDATION_ERROR)
      for (const badIp of [RFC1918_IP, IMDS_IP]) {
        currentRegistry = makeRegistry({
          plugins: [
            {
              ...baseSingle,
              tarballUrl: `https://${badIp}/evil.tgz`,
            },
          ],
        });
        await ownerClient.call("plugins.list", { refresh: true });
        const ssrfRes = await postJson(`${rt.url}/v1/plugins/single-plug/update`, {}, { cookie });
        assert.equal(ssrfRes.status, 400, `SSRF IP ${badIp} must be blocked`);
      }

      // 7. Incompatible minThermite ("2.0.0") -> compatible: false in plugins.list and 400 on update
      currentRegistry = makeRegistry({
        plugins: [{ ...baseSingle, minThermite: "2.0.0" }],
      });
      const incompatList = await ownerClient.call("plugins.list", { refresh: true });
      const incompatItem = incompatList.plugins.find((p) => p.name === "single-plug");
      assert.equal(incompatItem?.compatible, false);
      assert.equal(incompatItem?.minThermite, "2.0.0");
      const incompatRes = await postJson(`${rt.url}/v1/plugins/single-plug/update`, {}, { cookie });
      assert.equal(incompatRes.status, 400);

      // Restore valid registry
      currentRegistry = makeRegistry();
      await ownerClient.call("plugins.list", { refresh: true });

      // 8. Atomic rollback on bad reload (broken-plug 1.1.0 throws in setup -> rolls back overlay + restores 1.0.0 live!)
      const beforeBroken = (await (
        await fetch(`${rt.url}/v1/plugins/broken-plug/info`)
      ).json()) as {
        version: string;
      };
      assert.equal(beforeBroken.version, "1.0.0");
      const brokenRes = await postJson(`${rt.url}/v1/plugins/broken-plug/update`, {}, { cookie });
      assert.ok(brokenRes.status >= 400, "broken plugin reload must fail");
      // Prior 1.0.0 must still be live and overlay cleaned/rolled back!
      const afterBroken = (await (await fetch(`${rt.url}/v1/plugins/broken-plug/info`)).json()) as {
        version: string;
      };
      assert.equal(afterBroken.version, "1.0.0");
      assert.equal(existsSync(join(dataDir, "plugins", "broken-plug")), false);

      // 9. Single-file live update + concurrent per-slug mutex test + preserved settings + ?v=1.1.0 uiEntry + thermite_audit!
      tarballDelayMs = 80;
      const [updA, updB] = await Promise.all([
        ownerClient.call("plugins.update", { name: "single-plug" }),
        ownerClient.call("plugins.update", { name: "single-plug" }),
      ]);
      tarballDelayMs = 0;
      const outcomes = [updA, updB];
      assert.equal(
        outcomes.filter((o) => o.updated).length,
        1,
        "per-slug mutex must serialize concurrent updates",
      );
      assert.equal(outcomes.filter((o) => !o.updated).length, 1);
      const winner = outcomes.find((o) => o.updated);
      assert.ok(winner);
      assert.equal(winner.previousVersion, "1.0.0");
      assert.equal(winner.version, "1.1.0");
      assert.equal(winner.source, "remote");
      assert.equal(winner.reloadedLive, true);
      assert.equal(winner.restartRecommended, false);
      assert.equal(winner.uiEntry, "/v1/plugins/single-plug/ui.js?v=1.1.0");
      assert.equal(winner.sha256, sha256Hex(singleV110));

      // Live route now serves 1.1.0 AND preserved setting greeting="hello-v1"
      const liveSingle = (await (await fetch(`${rt.url}/v1/plugins/single-plug/info`)).json()) as {
        version: string;
        greeting: string;
      };
      assert.equal(liveSingle.version, "1.1.0");
      assert.equal(liveSingle.greeting, "hello-v1");
      assert.ok(existsSync(join(dataDir, "plugins", "single-plug", "plugin.json")));

      // Verify thermite_audit recorded plugin.updated for both local-disk-plug and single-plug
      const auditRows = await sql<{ action: string; scope: unknown }>`
        SELECT action, scope FROM thermite_audit WHERE action = 'plugin.updated' ORDER BY id ASC
      `;
      assert.equal(auditRows.length, 2);
      const singleAuditScope =
        typeof auditRows[1]?.scope === "string"
          ? (JSON.parse(auditRows[1].scope) as Record<string, unknown>)
          : (auditRows[1]?.scope as Record<string, unknown>);
      assert.equal(singleAuditScope?.pluginName, "single-plug");
      assert.equal(singleAuditScope?.previousVersion, "1.0.0");
      assert.equal(singleAuditScope?.version, "1.1.0");
      assert.equal(singleAuditScope?.sha256, sha256Hex(singleV110));

      // 10. CSS-only theme plugin live update: reloadedLive: true, restartRecommended: false, content-hashed cssEntry changed
      const themeUpd = await ownerClient.call("plugins.update", { name: "theme-custom" });
      assert.equal(themeUpd.updated, true);
      assert.equal(themeUpd.reloadedLive, true);
      assert.equal(themeUpd.restartRecommended, false);
      assert.ok(themeUpd.cssEntry && themeUpd.cssEntry !== oldCssEntry);
      assert.equal(themeUpd.cssEntry?.includes("1.1.0"), false);

      // 11. Multi-file ESM plugin update: honest restartRecommended: true + note + surfaced in plugins.list
      const multiUpd = await ownerClient.call("plugins.update", { name: "multi-plug" });
      assert.equal(multiUpd.updated, true);
      assert.equal(multiUpd.reloadedLive, true);
      assert.equal(multiUpd.restartRecommended, true);
      assert.ok(multiUpd.note && multiUpd.note.length > 10);
      const listAfterMulti = await ownerClient.call("plugins.list", {});
      assert.equal(
        listAfterMulti.plugins.find((p) => p.name === "multi-plug")?.restartRecommended,
        true,
      );

      // 12. Disabled plugin update preserves enabled=FALSE & settings, and does NOT load into pluginHost!
      await ownerClient.call("plugins.set_enabled", { name: "single-plug", enabled: false });
      assert.equal(rt.pluginHost.getPlugin("single-plug"), null);
      currentRegistry = makeRegistry({
        plugins: [
          {
            ...baseSingle,
            version: "1.2.0",
            tarballUrl: `${registryBaseUrl}/tar/single-1.2.0.tgz`,
            sha256: sha256Hex(singleV120),
          },
        ],
      });
      await ownerClient.call("plugins.list", { refresh: true });
      const disabledUpd = await ownerClient.call("plugins.update", { name: "single-plug" });
      assert.equal(disabledUpd.updated, true);
      assert.equal(disabledUpd.version, "1.2.0");
      assert.equal(disabledUpd.reloadedLive, false);
      assert.equal(disabledUpd.restartRecommended, false);
      assert.equal(
        rt.pluginHost.getPlugin("single-plug"),
        null,
        "disabled plugin must stay unloaded",
      );
      const [dbRow] = await sql<{ version: string; enabled: boolean }>`
        SELECT version, enabled FROM thermite_plugins WHERE name = 'single-plug'
      `;
      assert.equal(dbRow?.version, "1.2.0");
      assert.equal(dbRow?.enabled, false);

      // Re-enabling loads 1.2.0 from overlay with preserved settings!
      await ownerClient.call("plugins.set_enabled", { name: "single-plug", enabled: true });
      const liveV120 = (await (await fetch(`${rt.url}/v1/plugins/single-plug/info`)).json()) as {
        version: string;
        greeting: string;
      };
      assert.equal(liveV120.version, "1.2.0");
      assert.equal(liveV120.greeting, "hello-v1");

      // 13. Reboot boots 1.2.0 from overlay even with read-only pluginsDir; uninstall cleans overlay!
      await rt.close();

      const bus2 = createTestBus();
      const rt2 = await bootControlRuntime({
        dataDir,
        pluginsDir,
        sql,
        bus: bus2,
        port: 0,
        noAuthLoopback: true,
        connectRetries: 1,
        retryDelayMs: 10,
        enablePlugins: [],
        allowLoopbackRegistryForTests: true,
      });
      try {
        const afterReboot = (await (
          await fetch(`${rt2.url}/v1/plugins/single-plug/info`)
        ).json()) as {
          version: string;
          greeting: string;
        };
        assert.equal(afterReboot.version, "1.2.0");
        assert.equal(afterReboot.greeting, "hello-v1");

        const loopClient = createThermiteClient({ baseUrl: rt2.url });
        await loopClient.call("plugins.uninstall", { pluginName: "single-plug" });
        assert.equal(
          existsSync(join(dataDir, "plugins", "single-plug")),
          false,
          "onPluginUninstall must remove overlay directory",
        );

        // Reinstalling after uninstall loads clean 1.0.0 from pluginsDir (no stale overlay!)
        const reinstalled = await loopClient.call("plugins.install", { source: "single-plug" });
        assert.equal(reinstalled.version, "1.0.0");
      } finally {
        await rt2.close();
      }
    } finally {
      await rt.close().catch(() => {});
      await sql.end();
      regServer.close();
      await chmod(pluginsDir, 0o755).catch(() => {});
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

describe("Wave B: Replay-safe runnerVersion plumbing & system.updates", () => {
  test("runnerVersion persists via enrolled, wall_checked, and change-only machine.version_updated across Control restarts; system.updates verifies prerelease/stable channels and 0-fetch offline drift", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "thermite-sys-upd-"));
    const dataDir = join(tmp, "data");
    await mkdir(dataDir, { recursive: true });
    await writeFile(
      join(dataDir, "local-host.json"),
      JSON.stringify({
        hostname: "runner-alpha",
        platform: "linux",
        arch: "x64",
        wallMode: "host",
        devices: [{ id: "cpu-0", kind: "cpu", name: "Host CPU", cpuCores: 8 }],
      }),
      "utf8",
    );

    const currentAlpha = THERMITE_VERSION;
    const bundledReleases = JSON.parse(
      await readFile(new URL("../../../releases.json", import.meta.url), "utf8"),
    ) as ReleasesRegistryV1;
    const expectedBundledMinRunnerVersion =
      bundledReleases.releases.find((r) => r.version === currentAlpha)?.minRunnerVersion ??
      currentAlpha;
    const incompatibleRunnerVersion =
      compareSemver("0.9.5", expectedBundledMinRunnerVersion) < 0 ? "0.9.5" : "0.0.1";
    const releasesFixture: ReleasesRegistryV1 = {
      schemaVersion: 1,
      generatedAt: "2026-12-08T00:00:00Z",
      latest: "1.1.0-beta.1",
      channels: {
        stable: "1.0.0",
        prerelease: "1.1.0-beta.1",
      },
      releases: [
        {
          version: currentAlpha,
          tag: `v${currentAlpha}`,
          publishedAt: "2026-12-01T00:00:00Z",
          image: `ghcr.io/thermite-ai/thermite:v${currentAlpha}`,
          minRunnerVersion: expectedBundledMinRunnerVersion,
          notesUrl: `https://github.com/thermite-ai/thermite/releases/tag/v${currentAlpha}`,
        },
        {
          version: "1.0.0",
          tag: "v1.0.0",
          publishedAt: "2026-12-05T00:00:00Z",
          image: "ghcr.io/thermite-ai/thermite:v1.0.0",
          minRunnerVersion: "1.0.0",
          notesUrl: "https://github.com/thermite-ai/thermite/releases/tag/v1.0.0",
        },
        {
          version: "1.1.0-beta.1",
          tag: "v1.1.0-beta.1",
          publishedAt: "2026-12-08T00:00:00Z",
          image: "ghcr.io/thermite-ai/thermite:v1.1.0-beta.1",
          minRunnerVersion: "1.0.0",
          notesUrl: "https://github.com/thermite-ai/thermite/releases/tag/v1.1.0-beta.1",
        },
      ],
    };

    let fetchCalls = 0;
    const mockFetch: typeof fetch = async (input) => {
      fetchCalls += 1;
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("releases.json")) {
        return new Response(JSON.stringify(releasesFixture), {
          status: 200,
          headers: { "content-type": "application/json", etag: '"rel-1"' },
        });
      }
      return new Response(
        JSON.stringify({ schemaVersion: 1, generatedAt: "2026-12-08T00:00:00Z", plugins: [] }),
        { status: 200, headers: { "content-type": "application/json", etag: '"plg-1"' } },
      );
    };

    const sql = await createTestPgSql();
    const bus = createTestBus();

    const ctl1 = await createControlServer({
      sql,
      bus,
      dataDir,
      port: 0,
      noAuthLoopback: false,
      controlVersion: currentAlpha,
      registryFetch: mockFetch,
      resolveRegistryHost: async () => [PUBLIC_IP],
    });

    let mAlphaId = "";
    let mBetaId = "";
    let mLegacyId = "";

    try {
      const { cookie, client: ownerClient } = await bootstrapOwner(ctl1.url);
      const viewerTok = await ownerClient.call("tokens.create", {
        label: "scoped-viewer-sys",
        principalKind: "operator_token",
        profile: "viewer",
        scope: { runIds: ["run_scoped_1"] },
      });
      const viewerClient = createThermiteClient({
        baseUrl: ctl1.url,
        headers: { authorization: `Bearer ${viewerTok.token}` },
      });

      const enrollRunner = async (name: string, runnerVersion?: string) => {
        const jt = await ownerClient.call("machines.token_create", {
          label: name,
          ttlSeconds: 300,
        });
        const pubKey = createUser().getPublicKey();
        const unauth = createThermiteClient({ baseUrl: ctl1.url });
        return unauth.call("machines.enroll", {
          token: jt.token,
          publicKey: pubKey,
          name,
          wallPlugin: "wall-host",
          wallVersion: "1.0.0",
          ...(runnerVersion ? { runnerVersion } : {}),
          devices: [{ id: "cpu-0", kind: "cpu", name: "CPU 0", capabilities: ["cpu"] }],
        });
      };

      mAlphaId = (await enrollRunner("runner-alpha", currentAlpha)).machineId;
      mBetaId = (await enrollRunner("runner-beta", "0.9.0")).machineId;
      mLegacyId = (await enrollRunner("runner-legacy")).machineId;

      // Verify machines.list, machines.get, and machines.local_host_get surface runnerVersion
      const mList = await ownerClient.call("machines.list", {});
      assert.equal(
        mList.machines.find((m) => m.machineId === mAlphaId)?.runnerVersion,
        currentAlpha,
      );
      assert.equal(mList.machines.find((m) => m.machineId === mBetaId)?.runnerVersion, "0.9.0");
      assert.equal(mList.machines.find((m) => m.machineId === mLegacyId)?.runnerVersion, undefined);

      const mGet = await ownerClient.call("machines.get", { machineId: mBetaId });
      assert.equal(mGet.runnerVersion, "0.9.0");

      const lh = await ownerClient.call("machines.local_host_get", {});
      assert.equal(lh.machine?.runnerVersion, currentAlpha);

      // Send heartbeat upgrading runner-beta from 0.9.0 -> currentAlpha (dispatches persisted machine.version_updated!)
      const betaPort = bus.createRunnerPort(mBetaId);
      await betaPort.publishHeartbeat({
        runnerVersion: currentAlpha,
        devices: [{ id: "cpu-0", drained: false }],
        activeJobs: [],
      });
      // Second heartbeat with SAME version must NOT emit duplicate machine.version_updated
      await betaPort.publishHeartbeat({
        runnerVersion: currentAlpha,
        devices: [{ id: "cpu-0", drained: false }],
        activeJobs: [],
      });
      const verEvents = await sql<{ machine_id: string; type: string }>`
        SELECT machine_id, type FROM thermite_events WHERE type = 'machine.version_updated'
      `;
      assert.equal(verEvents.length, 1);
      assert.equal(verEvents[0]?.machine_id, mBetaId);

      // Update runner-alpha to an incompatible version strictly below expectedBundledMinRunnerVersion via persisted machine.wall_checked
      await ctl1.record.dispatch({
        type: "machine.wall_checked",
        machineId: mAlphaId,
        passed: true,
        proofDigest: "a".repeat(64),
        detail: "verified",
        runnerVersion: incompatibleRunnerVersion,
      });

      // Prerelease channel: currentAlpha compares against releases.latest ("1.1.0-beta.1") -> updateAvailable: true
      const sysPrerelease = await viewerClient.call("system.updates", {});
      assert.equal(sysPrerelease.offlineMode, false);
      assert.equal(sysPrerelease.control.current, currentAlpha);
      assert.equal(sysPrerelease.control.channel, "prerelease");
      assert.equal(sysPrerelease.control.latest, "1.1.0-beta.1");
      assert.equal(sysPrerelease.control.updateAvailable, true);
      assert.equal(sysPrerelease.control.registrySource, "remote");
      assert.equal(
        sysPrerelease.upgradeCommand,
        `curl -fsSL https://usethermite.com/join.sh | sh -s -- --upgrade --version v${currentAlpha}`,
      );
      assert.equal(sysPrerelease.controlUpgradeCommand, "thermite update");

      const rById = new Map(sysPrerelease.runners.map((r) => [r.machineId, r]));
      assert.equal(rById.get(mAlphaId)?.runnerVersion, incompatibleRunnerVersion);
      assert.equal(rById.get(mAlphaId)?.status, "incompatible"); // below minRunnerVersion
      assert.equal(rById.get(mBetaId)?.runnerVersion, currentAlpha);
      assert.equal(rById.get(mBetaId)?.status, "current");
      assert.equal(rById.get(mLegacyId)?.runnerVersion, null);
      assert.equal(rById.get(mLegacyId)?.status, "unknown");

      // Verify MCP system_updates parity for scoped viewer token
      const mcpSysRes = await postJson(
        `${ctl1.url}/mcp`,
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "system_updates", arguments: {} },
        },
        { authorization: `Bearer ${viewerTok.token}` },
      );
      assert.equal(mcpSysRes.status, 200);
      const mcpResult = mcpSysRes.body.result as {
        isError?: boolean;
        content: Array<{ text: string }>;
      };
      assert.equal(mcpResult.isError, undefined);
      const mcpPayload = JSON.parse(mcpResult.content[0]?.text ?? "{}") as {
        control: { current: string; latest: string | null; channel: string };
        runners: Array<{ machineId: string; runnerVersion: string | null }>;
      };
      assert.equal(mcpPayload.control.current, currentAlpha);
      assert.equal(mcpPayload.control.latest, "1.1.0-beta.1");
      assert.equal(mcpPayload.control.channel, "prerelease");
      assert.equal(mcpPayload.runners.length, 3);

      // Internal run_worker / run_advisor -> 403 on GET /v1/system/updates
      for (const role of ["run_worker", "run_advisor"] as const) {
        const res = await fetch(`${ctl1.url}/v1/system/updates`, {
          headers: { cookie, "x-thermite-internal-role": role },
        });
        assert.equal(res.status, 403);
      }

      // Offline mode -> 0 outbound fetches, control.updateAvailable=false, registrySource="offline", local runner drift STILL computes!
      await ownerClient.call("settings.update", { patch: { registries: { offlineMode: true } } });
      const fetchesBeforeOffline = fetchCalls;
      const sysOffline = await viewerClient.call("system.updates", { refresh: true });
      assert.equal(fetchCalls, fetchesBeforeOffline, "0 outbound fetches in offlineMode");
      assert.equal(sysOffline.offlineMode, true);
      assert.equal(sysOffline.control.updateAvailable, false);
      assert.equal(sysOffline.control.latest, null);
      assert.equal(sysOffline.control.registrySource, "offline");
      assert.equal(sysOffline.control.minRunnerVersion, expectedBundledMinRunnerVersion);
      assert.equal(sysOffline.runners.length, 3);
      assert.equal(
        sysOffline.runners.find((r) => r.machineId === mAlphaId)?.status,
        "incompatible",
      );
      assert.equal(
        sysOffline.runners.find((r) => r.machineId === mBetaId)?.runnerVersion,
        currentAlpha,
      );

      // registries.updates.enabled === false (with offlineMode: false) -> 0 outbound fetches for updates feed, local drift still works!
      await ownerClient.call("settings.update", {
        patch: {
          registries: {
            offlineMode: false,
            updates: { enabled: false },
            plugins: { enabled: false },
          },
        },
      });
      const fetchesBeforeDisabled = fetchCalls;
      const sysDisabled = await viewerClient.call("system.updates", { refresh: true });
      assert.equal(
        fetchCalls,
        fetchesBeforeDisabled,
        "0 outbound fetches when updates/plugins feeds disabled",
      );
      assert.equal(sysDisabled.offlineMode, false);
      assert.equal(sysDisabled.control.updateAvailable, false);
      assert.equal(sysDisabled.control.registrySource, "offline");
      assert.equal(sysDisabled.runners.length, 3);

      // Re-enable online mode for stable channel + restart replay test
      await ownerClient.call("settings.update", {
        patch: {
          registries: {
            offlineMode: false,
            updates: { enabled: true },
            plugins: { enabled: true },
          },
        },
      });
    } finally {
      await ctl1.close();
    }

    // Restart Control against the SAME SQL database (zero new heartbeats!) running STABLE 1.0.0
    const ctl2 = await createControlServer({
      sql,
      dataDir,
      port: 0,
      noAuthLoopback: true,
      controlVersion: "1.0.0",
      registryFetch: mockFetch,
      resolveRegistryHost: async () => [PUBLIC_IP],
    });
    try {
      const client2 = createThermiteClient({ baseUrl: ctl2.url });
      // Verify replayed runnerVersion survived Control restart cleanly!
      const replayedList = await client2.call("machines.list", {});
      assert.equal(
        replayedList.machines.find((m) => m.machineId === mAlphaId)?.runnerVersion,
        incompatibleRunnerVersion,
      );
      assert.equal(
        replayedList.machines.find((m) => m.machineId === mBetaId)?.runnerVersion,
        currentAlpha,
      );

      // Stable Control 1.0.0 compares strictly against channels.stable ("1.0.0"), ignoring latest "1.1.0-beta.1"
      const sysStable = await client2.call("system.updates", { refresh: true });
      assert.equal(sysStable.control.current, "1.0.0");
      assert.equal(sysStable.control.channel, "stable");
      assert.equal(sysStable.control.latest, "1.0.0");
      assert.equal(sysStable.control.updateAvailable, false);
      assert.equal(
        sysStable.upgradeCommand,
        "curl -fsSL https://usethermite.com/join.sh | sh -s -- --upgrade --version v1.0.0",
      );
      // With Control 1.0.0 (minRunnerVersion "1.0.0"): currentAlpha < 1.0.0 -> incompatible
      const replayedBeta = sysStable.runners.find((r) => r.machineId === mBetaId);
      assert.equal(replayedBeta?.runnerVersion, currentAlpha);
      assert.equal(replayedBeta?.status, "incompatible");
    } finally {
      await ctl2.close();
      await sql.end();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  test("system.updates honors custom THERMITE_INSTALL_URL / installUrl mirrors, appends --version v<controlVersion>, and resolves bundled root releases.json offline", async () => {
    // 1. Direct registry client offline/fallback loads bundled root releases.json with 0 fetches
    let directFetches = 0;
    const regClient = createSystemRegistryClient({
      settings: resolveSystemRegistriesSettings({ offlineMode: true }),
      fetch: async () => {
        directFetches += 1;
        throw new Error("network must not be called in offlineMode");
      },
    });
    const offlineRel = await regClient.getUpdates();
    assert.equal(directFetches, 0);
    assert.equal(offlineRel.source, "offline");
    assert.ok(offlineRel.data, "bundled root releases.json must load offline");
    assert.equal(offlineRel.data.latest, THERMITE_VERSION);
    assert.ok(
      offlineRel.data.releases.some(
        (r) => r.version === THERMITE_VERSION && Boolean(r.minRunnerVersion),
      ),
    );

    const fallbackClient = createSystemRegistryClient({
      settings: resolveSystemRegistriesSettings({ offlineMode: false }),
      resolveHost: async () => [PUBLIC_IP],
      fetch: async () => {
        throw new Error("simulated network unreachable");
      },
    });
    const bundledRel = await fallbackClient.getUpdates();
    assert.equal(bundledRel.source, "bundled");
    assert.ok(bundledRel.data, "failed remote fetch must fall back to bundled root releases.json");
    assert.equal(bundledRel.data.latest, THERMITE_VERSION);
    assert.match(bundledRel.error ?? "", /simulated network unreachable/);

    // 2. Custom mirror via Control options (installUrl + appTarballUrl)
    const tmp = await mkdtemp(join(tmpdir(), "thermite-mirror-upd-"));
    const sql = await createTestPgSql();
    const prevInstallEnv = process.env.THERMITE_INSTALL_URL;
    const prevTarEnv = process.env.THERMITE_APP_TARBALL_URL;
    const ctlMirror = await createControlServer({
      sql,
      dataDir: join(tmp, "data"),
      port: 0,
      noAuthLoopback: true,
      controlVersion: "1.2.3",
      installUrl: "https://mirror.example.test/thermite/join.sh",
      appTarballUrl: "https://mirror.example.test/thermite/app-v1.2.3.tar.gz",
      registryFetch: async () => {
        throw new Error("air-gapped");
      },
      resolveRegistryHost: async () => [PUBLIC_IP],
    });
    try {
      const client = createThermiteClient({ baseUrl: ctlMirror.url });
      const res = await client.call("system.updates", {});
      assert.equal(
        res.upgradeCommand,
        "curl -fsSL https://mirror.example.test/thermite/join.sh | THERMITE_APP_TARBALL_URL=https://mirror.example.test/thermite/app-v1.2.3.tar.gz sh -s -- --upgrade --version v1.2.3",
      );
      assert.equal(res.control.registrySource, "bundled");
    } finally {
      await ctlMirror.close();
    }

    // 3. Custom mirror via THERMITE_INSTALL_URL environment variable when deps.installUrl is unset
    process.env.THERMITE_INSTALL_URL = "https://env-mirror.example.test/install";
    delete process.env.THERMITE_APP_TARBALL_URL;
    const ctlEnv = await createControlServer({
      sql,
      dataDir: join(tmp, "data-env"),
      port: 0,
      noAuthLoopback: true,
      controlVersion: "1.4.0",
      registryFetch: async () => {
        throw new Error("air-gapped");
      },
      resolveRegistryHost: async () => [PUBLIC_IP],
    });
    try {
      const envClient = createThermiteClient({ baseUrl: ctlEnv.url });
      const envRes = await envClient.call("system.updates", {});
      assert.equal(
        envRes.upgradeCommand,
        "curl -fsSL https://env-mirror.example.test/install/join.sh | sh -s -- --upgrade --version v1.4.0",
      );
    } finally {
      if (prevInstallEnv === undefined) delete process.env.THERMITE_INSTALL_URL;
      else process.env.THERMITE_INSTALL_URL = prevInstallEnv;
      if (prevTarEnv === undefined) delete process.env.THERMITE_APP_TARBALL_URL;
      else process.env.THERMITE_APP_TARBALL_URL = prevTarEnv;
      await ctlEnv.close();
      await sql.end();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  test("bootControlRuntime forwards self_test RunnerJobResult runnerVersion into persisted machine.wall_checked", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "thermite-selftest-rv-"));
    const dataDir = join(tmp, "data");
    const sql = await createTestPgSql();
    const bus = createTestBus();
    const rt = await bootControlRuntime({
      dataDir,
      sql,
      bus,
      port: 0,
      noAuthLoopback: true,
      connectRetries: 1,
      retryDelayMs: 10,
      enablePlugins: [],
    });

    try {
      const client = createThermiteClient({ baseUrl: rt.url });
      const jt = await client.call("machines.token_create", {
        label: "st-runner",
        ttlSeconds: 300,
      });
      const pubKey = createUser().getPublicKey();
      const enrolled = await client.call("machines.enroll", {
        token: jt.token,
        publicKey: pubKey,
        name: "st-runner",
        wallPlugin: "wall-host",
        wallVersion: "1.0.0",
        runnerVersion: "1.0.0-alpha.0",
        devices: [{ id: "cpu-0", kind: "cpu", name: "CPU 0", capabilities: ["cpu"] }],
      });

      await client.call("machines.reverify", { machineId: enrolled.machineId });
      const port = bus.createRunnerPort(enrolled.machineId);
      const pulled = (await port.pullCtrlJob(100)) ?? (await port.pullJob(1000));
      assert.ok(pulled, "expected self_test control job");
      assert.equal(pulled.job.kind, "self_test");
      await pulled.ack();

      await port.publishJobResult({
        jobId: pulled.job.jobId,
        runId: pulled.job.runId,
        machineId: enrolled.machineId,
        outcome: "ok",
        artifactsDigest: "b".repeat(64),
        selfTestNonce: pulled.job.selfTestNonce,
        runnerVersion: "1.0.1",
      });

      // Wait briefly for handleJobResult dispatch to commit
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        const m = await client.call("machines.get", { machineId: enrolled.machineId });
        if (m.runnerVersion === "1.0.1") break;
        await new Promise((r) => setTimeout(r, 20));
      }

      const after = await client.call("machines.get", { machineId: enrolled.machineId });
      assert.equal(after.runnerVersion, "1.0.1");
      assert.equal(after.wallPassed, true);

      const wallEvs = await sql<{ payload: unknown }>`
        SELECT payload FROM thermite_events
        WHERE machine_id = ${enrolled.machineId} AND type = 'machine.wall_checked'
        ORDER BY seq DESC LIMIT 1
      `;
      assert.equal(wallEvs.length, 1);
      const payload =
        typeof wallEvs[0]?.payload === "string"
          ? (JSON.parse(wallEvs[0].payload) as Record<string, unknown>)
          : (wallEvs[0]?.payload as Record<string, unknown>);
      assert.equal(payload?.runnerVersion, "1.0.1");
    } finally {
      await rt.close();
      await sql.end();
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
