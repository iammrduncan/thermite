import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { isThermiteError } from "@thermite/core/errors";
import { assertSafeLocalGitPath, BLOCKED_LOCAL_GIT_SYSTEM_ROOTS } from "../src/git/local-path.ts";

describe("Wave 0: assertSafeLocalGitPath confinement (B3 / REQ-198)", () => {
  let [tmpRoot, dataDir, safeRepoDir, siblingDir] = ["", "", "", ""];

  before(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-local-git-path-"));
    dataDir = path.join(tmpRoot, "control-data");
    safeRepoDir = path.join(tmpRoot, "user-repo.git");
    siblingDir = path.join(tmpRoot, "control-data-sibling");
    await Promise.all([
      fs.mkdir(path.join(dataDir, "repos"), { recursive: true }),
      fs.mkdir(safeRepoDir, { recursive: true }),
      fs.mkdir(siblingDir, { recursive: true }),
    ]);
  });

  after(async () => {
    if (tmpRoot) await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  const expectCode = async (
    fn: () => Promise<unknown>,
    code: "FORBIDDEN" | "VALIDATION_ERROR",
    label: string,
  ) => {
    let caught: unknown;
    try {
      await fn();
    } catch (e) {
      caught = e;
    }
    assert.ok(
      isThermiteError(caught) && caught.code === code,
      `${label}: expected ${code}, got ${String(caught)}`,
    );
  };

  it("allows benign local paths, non-existent destinations via ancestor walk, file:// localhost, and sibling prefixes", async () => {
    const realSafe = await fs.realpath(safeRepoDir);
    assert.equal(await assertSafeLocalGitPath(safeRepoDir, { dataDir }), realSafe);
    assert.equal(await assertSafeLocalGitPath(`file://${safeRepoDir}`, { dataDir }), realSafe);
    assert.equal(
      await assertSafeLocalGitPath(`file://localhost${safeRepoDir}`, { dataDir }),
      realSafe,
    );
    assert.equal(
      await assertSafeLocalGitPath(path.join(safeRepoDir, "nested", "new.git"), { dataDir }),
      path.join(realSafe, "nested", "new.git"),
    );
    const realSibling = await fs.realpath(siblingDir);
    assert.equal(
      await assertSafeLocalGitPath(path.join(siblingDir, "r.git"), { dataDir }),
      path.join(realSibling, "r.git"),
    );
  });

  it("unconditionally rejects dataDir, restricted system roots, symlinks, dangling symlinks, loops, and allowLocal=false", async () => {
    for (const p of [
      dataDir,
      path.join(dataDir, "repos"),
      path.join(dataDir, "repos", "new.git"),
      `file://${path.join(dataDir, "repos", "r1.git")}`,
      ...BLOCKED_LOCAL_GIT_SYSTEM_ROOTS.flatMap((r) => [r, `${r}/sub/r.git`, `file://${r}/s.git`]),
    ]) {
      await expectCode(() => assertSafeLocalGitPath(p, { dataDir }), "FORBIDDEN", p);
    }

    const liveLink = path.join(tmpRoot, "link-data");
    const danglingData = path.join(tmpRoot, "dangling-data");
    const danglingEtc = path.join(tmpRoot, "dangling-etc");
    const [loopA, loopB] = [path.join(tmpRoot, "loop-a"), path.join(tmpRoot, "loop-b")];
    await Promise.all([
      fs.symlink(path.join(dataDir, "repos"), liveLink),
      fs.symlink(path.join(dataDir, "missing"), danglingData),
      fs.symlink("/etc/thermite/missing.git", danglingEtc),
      fs.symlink(loopB, loopA),
      fs.symlink(loopA, loopB),
    ]);
    for (const p of [
      liveLink,
      path.join(liveLink, "new.git"),
      danglingData,
      path.join(danglingData, "sub.git"),
      danglingEtc,
      loopA,
    ]) {
      await expectCode(() => assertSafeLocalGitPath(p, { dataDir }), "FORBIDDEN", p);
    }

    // Relative dangling symlink inside symlinked parent dir & `..` traversal through symlinked dir
    const realBase = path.join(tmpRoot, "real");
    const nestedData = path.join(realBase, "control-data");
    const realX = path.join(realBase, "x");
    await Promise.all([
      fs.mkdir(nestedData, { recursive: true }),
      fs.mkdir(realX, { recursive: true }),
    ]);
    await fs.symlink("../control-data/missing", path.join(realX, "b"));
    await fs.symlink(realX, path.join(tmpRoot, "a"));
    await expectCode(
      () => assertSafeLocalGitPath(path.join(tmpRoot, "a", "b"), { dataDir: nestedData }),
      "FORBIDDEN",
      "relative dangling symlink inside symlinked parent dir",
    );
    await expectCode(
      () =>
        assertSafeLocalGitPath(`${path.join(tmpRoot, "a")}/../control-data/missing`, {
          dataDir: nestedData,
        }),
      "FORBIDDEN",
      "dot-dot traversal across symlinked dir into nested dataDir",
    );
    // file:// URLs with symlink-then-.. or %2e%2e must NOT be lexically collapsed before symlink resolution
    await expectCode(
      () =>
        assertSafeLocalGitPath(`file://${path.join(tmpRoot, "a")}/../control-data/missing`, {
          dataDir: nestedData,
        }),
      "FORBIDDEN",
      "file:// symlink traversal with ..",
    );
    await expectCode(
      () =>
        assertSafeLocalGitPath(`file://${path.join(tmpRoot, "a")}/%2e%2e/control-data/missing`, {
          dataDir: nestedData,
        }),
      "FORBIDDEN",
      "file:// symlink traversal with %2e%2e",
    );
    await expectCode(
      () => assertSafeLocalGitPath(`file://${liveLink}/../secret`, { dataDir }),
      "FORBIDDEN",
      "file:// symlink to dataDir/repos with ../secret",
    );

    await expectCode(
      () => assertSafeLocalGitPath(safeRepoDir, { dataDir, allowLocal: false }),
      "FORBIDDEN",
      "allowLocal=false",
    );
    await expectCode(
      () => assertSafeLocalGitPath(`file://${safeRepoDir}`, { dataDir, allowLocal: false }),
      "FORBIDDEN",
      "allowLocal=false file",
    );
  });

  it("rejects malformed paths, remote URLs, backslashes, and invalid file:// authorities with VALIDATION_ERROR", async () => {
    for (const bad of [
      "",
      "  ",
      "--upload-pack=evil",
      "/tmp/a\0b",
      "/tmp/a\nb",
      "file://evil.example/r.git",
      "file://127.0.0.1/r.git",
      "file://user@localhost/tmp/safe",
      "file://localhost:80/tmp/safe",
      "file:///etc/thermite\\..\\..\\tmp\\safe",
      "file:///etc/thermite%5c..%5c..%5ctmp%5csafe",
      "file:///tmp/safe#/../secret.git",
      "file:///tmp/safe?../secret.git",
      "file:///%76ar/lib/thermite/data/repos/%ZZ/..",
      "https://github.com/o/r.git",
      "ssh://git@github.com/o/r.git",
    ]) {
      await expectCode(() => assertSafeLocalGitPath(bad, { dataDir }), "VALIDATION_ERROR", bad);
    }
  });
});
