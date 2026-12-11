import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

// The 9P2000 conformance corpus, run for real against the server binary.
// virgil is a stop-and-teach tester: it stops at the first failure and prints
// what to fix. It is not a dependency of this repository, so the test skips
// when it is not installed; set VIRGIL to its path to pin a build.

const VIRGIL = process.env.VIRGIL ?? "virgil";
// Resolved from this file, so the test does not depend on the caller's cwd.
const SERVER = fileURLToPath(new URL("../src/bin.ts", import.meta.url));

test("the server passes the 9P2000 conformance corpus", { timeout: 180_000 }, () => {
  const found = spawnSync(VIRGIL, ["--version"], { encoding: "utf8" });
  const missing = (found.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
  if (missing) {
    test.skip(`${VIRGIL} is not installed; set VIRGIL to run the conformance corpus`);
    return;
  }
  assert.equal(found.status, 0, found.stderr);

  // The server runs from source, as the repository's own scripts run it.
  const uri = `stdio://${process.execPath}?args=${encodeURIComponent(`${SERVER} --stdio`)}`;
  const run = spawnSync(VIRGIL, [uri], { encoding: "utf8", timeout: 170_000 });
  const out = `${run.stdout}${run.stderr}`;
  assert.equal(run.status, 0, `virgil exited ${run.status}:\n${out.slice(-4_000)}`);
  assert.match(out, /All \d+ tests passed/);
});
