import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { PLUGIN_SLUG_RE } from "@thermite/core/api";
import { ThermiteError } from "@thermite/core/errors";
import type { PluginApi, PluginSql } from "@thermite/core/plugin";

const HEX64 = /^[0-9a-fA-F]{64}$/;
const B64 = /^[A-Za-z0-9+/]*={0,2}$/;
const fail = (m: string) => new ThermiteError("INTERNAL", m);
export type SecretsStore = {
  get(scope: string, key: string): Promise<string | null>;
  set(scope: string, key: string, value: string | null): Promise<void>;
  forPlugin(pluginName: string): PluginApi["secrets"];
  deriveSubkey?(info: string): Buffer;
};
const parseKey = (raw: Buffer): Buffer => {
  if (raw.length === 32) return raw;
  const hex = raw.toString("utf8").trim();
  if (HEX64.test(hex)) return Buffer.from(hex, "hex");
  throw fail("Invalid secret.key: expected 32 bytes or 64 hex chars.");
};
export async function loadOrCreateSecretKey(keyPath: string): Promise<Buffer> {
  await mkdir(dirname(keyPath), { recursive: true });
  try {
    return parseKey(await readFile(keyPath));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  const key = randomBytes(32);
  try {
    await writeFile(keyPath, key, { flag: "wx", mode: 0o600 });
    await chmod(keyPath, 0o600);
    return key;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return parseKey(await readFile(keyPath));
    throw e;
  }
}
export function sealSecretValue(key: Buffer, scope: string, name: string, value: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv).setAAD(Buffer.from(`${scope}:${name}`));
  const ct = Buffer.concat([c.update(value, "utf8"), c.final()]);
  return `v1:${[iv, c.getAuthTag(), ct].map((x) => x.toString("base64")).join(":")}`;
}
export function openSecretValue(key: Buffer, scope: string, name: string, sealed: string): string {
  const p = sealed.split(":");
  if (p.length !== 4 || p[0] !== "v1" || !p.slice(1).every((x) => B64.test(x)))
    throw fail(`Corrupt secret "${scope}:${name}".`);
  const [iv, tag, ct] = p.slice(1).map((x) => Buffer.from(x, "base64")) as [Buffer, Buffer, Buffer];
  if (iv.length !== 12 || tag.length !== 16) throw fail(`Corrupt secret "${scope}:${name}".`);
  try {
    const d = createDecipheriv("aes-256-gcm", key, iv).setAAD(Buffer.from(`${scope}:${name}`));
    d.setAuthTag(tag);
    return Buffer.concat([d.update(ct), d.final()]).toString("utf8");
  } catch {
    throw fail(`Failed to decrypt secret "${scope}:${name}".`);
  }
}
export async function createSecretsStore(sql: PluginSql, keyPath: string): Promise<SecretsStore> {
  const mk = await loadOrCreateSecretKey(keyPath);
  const get = async (s: string, k: string) => {
    const [r] = await sql`SELECT ciphertext FROM thermite_secrets WHERE scope=${s} AND key=${k}`;
    return r ? openSecretValue(mk, s, k, String(r.ciphertext)) : null;
  };
  const set = async (s: string, k: string, v: string | null) => {
    if (!s || !k) throw new ThermiteError("VALIDATION_ERROR", "Secret scope/key required.");
    if (v === null) {
      await sql`DELETE FROM thermite_secrets WHERE scope=${s} AND key=${k}`;
      return;
    }
    const ct = sealSecretValue(mk, s, k, v);
    await sql`INSERT INTO thermite_secrets (scope,key,ciphertext,updated_at) VALUES (${s},${k},${ct},NOW()) ON CONFLICT (scope,key) DO UPDATE SET ciphertext=EXCLUDED.ciphertext,updated_at=NOW()`;
  };
  const forPlugin = (n: string): PluginApi["secrets"] => {
    if (!PLUGIN_SLUG_RE.test(n)) throw new ThermiteError("VALIDATION_ERROR", `Bad plugin "${n}".`);
    return { get: (k) => get(`plugin:${n}`, k), set: (k, v) => set(`plugin:${n}`, k, v) };
  };
  const deriveSubkey = (info: string): Buffer =>
    Buffer.from(hkdfSync("sha256", mk, "thermite-v1", info, 32));
  return { get, set, forPlugin, deriveSubkey };
}
