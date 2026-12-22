import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createThermiteClient } from "@thermite/core/client";
import { isThermiteError } from "@thermite/core/errors";
import { createControlServer } from "../src/index.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

test("plugins.list exposes Pro and Enterprise catalog placeholders as non-installable and plugins.install rejects direct OSS slug installs", async () => {
  const sql = await createTestPgSql();
  const dir = await mkdtemp(join(tmpdir(), "thermite-commercial-plugins-"));
  const srv = await createControlServer({
    sql,
    host: "127.0.0.1",
    port: 0,
    dataDir: dir,
    noAuthLoopback: true,
  });

  try {
    const client = createThermiteClient({ baseUrl: srv.url });

    // Force offline mode so tests never touch external network and use bundled plugins/registry.json.
    await client.call("settings.update", {
      patch: { registries: { offlineMode: true } },
    });

    const listed = await client.call("plugins.list", {});
    const avail = listed.available ?? [];

    const proItems = avail.filter((a) => a.tier === "pro");
    const entItems = avail.filter((a) => a.tier === "enterprise");

    assert.deepEqual(
      proItems.map((a) => a.name),
      ["auth-users", "dashboards-pro", "distill-sft"],
    );
    assert.deepEqual(
      entItems.map((a) => a.name),
      ["audit-siem", "auth-sso", "compute-k8s"],
    );

    for (const item of [...proItems, ...entItems]) {
      assert.equal(item.installable, false, `${item.name} must not be installable in OSS`);
      assert.equal(item.installed, false);
      assert.equal(item.bundled, false);
      assert.equal(item.core, false);
      assert.ok(item.description.length > 10);
    }

    // Verify ordering: OSS installable entries come first, then Pro, then Enterprise.
    const tierRanks = avail.map((a) => (a.tier === "enterprise" ? 2 : a.tier === "pro" ? 1 : 0));
    for (let i = 1; i < tierRanks.length; i += 1) {
      assert.ok(
        (tierRanks[i] ?? 0) >= (tierRanks[i - 1] ?? 0),
        "available plugins must sort OSS -> Pro -> Enterprise",
      );
    }

    // Attempting to install a Pro or Enterprise placeholder slug directly fails cleanly with 403 FORBIDDEN.
    await assert.rejects(
      () => client.call("plugins.install", { source: "distill-sft" }),
      (err) =>
        isThermiteError(err) &&
        err.code === "FORBIDDEN" &&
        /Thermite Pro plugin/i.test(err.message),
    );
    await assert.rejects(
      () => client.call("plugins.install", { source: "compute-k8s" }),
      (err) =>
        isThermiteError(err) &&
        err.code === "FORBIDDEN" &&
        /Thermite Enterprise plugin/i.test(err.message),
    );
  } finally {
    await srv.close();
    await sql.end();
    await rm(dir, { recursive: true, force: true });
  }
});
