import type { bootRunnerDaemon, detectHostHardware, joinMachine } from "@thermite/runner";

type R<T> = Readonly<T>;
type S = string;
type Obj = Record<S, unknown>;
type Env = R<Record<S, S | undefined>>;
export type ExecCommandInput = R<{ file: S; args: readonly S[]; cwd?: S; env?: Env; input?: S }>;
export type ExecCommandResult = R<{ exitCode: number; stdout: S; stderr: S }>;
type ExecFn = (c: ExecCommandInput) => Promise<ExecCommandResult>;
type I1 = {
  stdout?: (s: S) => void;
  stderr?: (s: S) => void;
  env?: Env;
  cwd?: S;
  signal?: AbortSignal;
  isTty?: boolean;
  readStdin?: () => Promise<S>;
  prompt?: (question: S) => Promise<S>;
};
type I2 = {
  fetch?: typeof fetch;
  execCommand?: ExecFn;
  joinMachine?: typeof joinMachine;
  bootRunnerDaemon?: typeof bootRunnerDaemon;
  detectHostHardware?: typeof detectHostHardware;
};
export type CliIo = R<I1 & I2>;
type OptIoKey = "signal" | "detectHostHardware" | "isTty" | "readStdin" | "prompt";
export type ResolvedCliIo = R<Required<Omit<CliIo, OptIoKey>> & Pick<CliIo, OptIoKey>>;
type C1 = {
  baseUrl: S;
  explicitUrl: boolean;
  token?: S;
  cliTokens: readonly S[];
  cliUrls?: readonly S[];
  envToken?: S;
};
export type CliContext = R<C1 & { json: boolean; io: ResolvedCliIo }>;
export class CliUsageError extends Error {
  override readonly name = "CliUsageError";
  readonly exitCode = 2;
}
const AUTH_RE = /(authorization\s*:\s*bearer\s+)\S+/gi;
const BEARER_RE = /(\bBearer\s+)[A-Za-z0-9._~+/=-]{8,}/g;
const URL_AUTH_RE = /:\/\/[^\s/@]*:[^\s/@]*@/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: strip ANSI escape codes from text output
const ANSI_RE = /\x1b\[[0-9;]*[A-Za-z]/g;
const sep = (s: S, c: S) => s.replace(/([a-z0-9])([A-Z])/g, `$1${c}$2`).toLowerCase();
export const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);
export const toKebab = (s: S) => sep(s, "-").replaceAll("_", "-");
export const toSnake = (s: S) => sep(s, "_").replaceAll("-", "_");
export function usageErr(msg: S): never {
  throw new CliUsageError(msg);
}
export function redactAuth(text: S, tokens: readonly (S | undefined)[] = []): S {
  let out = text.replace(ANSI_RE, "").replace(AUTH_RE, "$1[redacted]");
  out = out.replace(BEARER_RE, "$1[redacted]").replace(URL_AUTH_RE, "://[redacted]@");
  for (const t of tokens) if (t && t.length >= 6) out = out.replaceAll(t, "[redacted]");
  return out;
}
export function formatCell(v: unknown, max = 64): S {
  if (v === undefined || v === null) return "-";
  const flat = Array.isArray(v) && v.every((x) => !x || typeof x !== "object");
  const raw = typeof v !== "object" ? `${v}` : flat ? v.map(String).join(", ") : JSON.stringify(v);
  const s = raw.replace(ANSI_RE, "").replace(/\s+/g, " ").trim();
  return !s ? "-" : s.length > max ? `${s.slice(0, max - 3)}...` : s;
}
export function formatTable(rows: readonly Obj[], columns?: readonly S[]): S {
  if (!rows.length) return "(none)";
  const cols = columns?.length ? [...columns] : [...new Set(rows.flatMap(Object.keys))];
  const w = cols.map((c) => c.length);
  const grid = rows.map((r) =>
    cols.map((c, i) => {
      const cell = formatCell(r[c]);
      w[i] = Math.max(w[i] ?? 0, cell.length);
      return cell;
    }),
  );
  const ln = (cs: readonly S[]) =>
    cs.map((c, i) => (i + 1 === cs.length ? c : c.padEnd(w[i] ?? 0))).join("  ");
  const rule = w.map((n) => "-".repeat(n)).join("  ");
  return [ln(cols.map((c) => c.toUpperCase())), rule, ...grid.map(ln)].join("\n");
}
export function formatKeyValue(entries: readonly (readonly [S, unknown])[]): S {
  const valid = entries.filter(([, v]) => v !== undefined);
  if (!valid.length) return "(empty)";
  const pad = Math.max(...valid.map(([k]) => k.length));
  const row = ([k, v]: readonly [S, unknown]) => {
    const lbl = `${k.padEnd(pad)}:`;
    const isTbl = Array.isArray(v) && v.length > 0 && v.every(isObj);
    if (!isTbl) return [`${lbl} ${formatCell(v, 120)}`];
    return [
      lbl,
      ...formatTable(v)
        .split("\n")
        .map((l) => `  ${l}`),
    ];
  };
  return valid.flatMap(row).join("\n");
}
function fmtArr(a: readonly unknown[], pfx = ""): S {
  if (!a.length) return `${pfx}(none)`;
  if (a.every(isObj)) return formatTable(a);
  return `${pfx}${a.map((x) => formatCell(x, 120)).join(pfx ? ", " : "\n")}`;
}
export function formatOutput(data: unknown, asJson: boolean): S {
  if (asJson) return `${JSON.stringify(data, null, 2)}\n`;
  if (data === undefined || data === null) return "";
  if (typeof data === "string") return data.endsWith("\n") ? data : `${data}\n`;
  if (Array.isArray(data)) return `${fmtArr(data)}\n`;
  if (!isObj(data)) return `${formatCell(data, 120)}\n`;
  const es = Object.entries(data);
  if (es.length === 1 && Array.isArray(es[0]?.[1])) return `${fmtArr(es[0][1], `${es[0][0]}: `)}\n`;
  return `${formatKeyValue(es)}\n`;
}
