import type { ZoneExecResult } from "@thermite/core/plugin";
import { compileSafeRegex, type JailedFs } from "./jail.ts";

type R<T> = Readonly<T>;
type Env = R<Record<string, string>>;
type WritePathGuard = (relPath: string) => Promise<void>;
type Ctx = R<{
  fs: JailedFs;
  env: Env;
  maxSteps: number;
  maxOutputBytes: number;
  assertWritePath?: WritePathGuard;
}>;
type Opt = {
  env?: Env;
  maxSteps?: number;
  maxOutputBytes?: number;
  adapter?: VirtualBashAdapter;
  assertWritePath?: WritePathGuard;
};
export type VirtualBashAdapter = (script: string, ctx: Ctx) => Promise<ZoneExecResult>;
export type VirtualBashOptions = R<Opt>;
type Part = [string, boolean];
type Cmd = { a: Part[][]; r?: [">" | ">>", Part[]] };
type Pipe = { c: Cmd[]; op?: "&&" | "||" | ";" };
type Res = { code: number; out: string; err: string };
type PA = { a: string[]; fl: Set<string>; vl: Record<string, string>; pos: string[] };
type Fn = (
  p: PA,
  sin: string,
  fs: JailedFs,
  cmd: string,
  assertWritePath?: WritePathGuard,
) => Promise<string | Res> | string | Res;
const MAX_SCAN_FILES = 2_000;
const MAX_SCAN_TOTAL_BYTES = 16 * 1024 * 1024;
const MAX_FIND_ENTRIES = 10_000;
function matchGlob(text: string, rawPattern: string): boolean {
  const pat = rawPattern.replace(/\*+/g, "*");
  let [ti, pi, starPi, starTi] = [0, 0, -1, 0];
  while (ti < text.length) {
    if (pi < pat.length && (pat[pi] === "?" || pat[pi] === text[ti])) [ti, pi] = [ti + 1, pi + 1];
    else if (pi < pat.length && pat[pi] === "*") [starPi, starTi] = [pi++, ti];
    else if (starPi >= 0) [pi, ti] = [starPi + 1, ++starTi];
    else return false;
  }
  while (pi < pat.length && pat[pi] === "*") pi += 1;
  return pi === pat.length;
}
const errS = (e: unknown) => (e instanceof Error ? e.message : String(e));
const toL = (s: string) => (s ? (s.endsWith("\n") ? s.slice(0, -1) : s).split("\n") : []);
const fmL = (ls: readonly string[]) => (ls.length ? `${ls.join("\n")}\n` : "");
const fail = (err: string, code = 1): Res => ({ code, out: "", err: `${err}\n` });
const unesc = (s: string) =>
  s.replace(/\\([nt\\])/g, (_, c) => (c === "n" ? "\n" : c === "t" ? "\t" : "\\"));
const VRE = /\$(?:\{([A-Za-z_]\w*|\?)\}|([A-Za-z_]\w*|\?))/g;
const evW = (ps: readonly Part[], e: Record<string, string>, c: number) => {
  const f = (_: string, a = "", b = "") => ((a || b) === "?" ? `${c}` : (e[a || b] ?? ""));
  return ps.map(([t, x]) => (x ? t.replace(VRE, f).replaceAll("\0", "$") : t)).join("");
};
const rdIn = async (fs: JailedFs, a: string[], s: string) =>
  a.length ? (await Promise.all(a.map((f) => (f === "-" ? s : fs.readFile(f))))).join("") : s;
const rdL = async (fs: JailedFs, files: string[], sin: string) => toL(await rdIn(fs, files, sin));
const TOK =
  /[ \t\r]+|#[^\n]*|\n|&&|\|\||>>|[|;>]|(?:'[^']*'|"(?:\\.|[^"\\])*"|\\.|[^\s'"\\|;>&]+|&(?!&))+/g;
const WPT = /'([^']*)'|"((?:\\.|[^"\\])*)"|\\(.)|([^\s'"\\]+)/g;
const dq = (s: string) => s.replace(/\\([\\"$])/g, (_, c) => (c === "$" ? "\0" : c));
const toP = (w: RegExpMatchArray): Part =>
  w[2] === undefined ? [w[1] ?? w[3] ?? w[4] ?? "", !!w[4]] : [dq(w[2]), true];
function parseScript(s: string): Pipe[] | string {
  const [list, cmds]: [Pipe[], Cmd[]] = [[], []];
  let [cur, redir]: [Cmd, ">" | ">>" | undefined] = [{ a: [] }, undefined];
  for (const [m] of `${s}\n`.matchAll(TOK)) {
    if (" \t\r#".includes(m[0] ?? "")) continue;
    if (/^(?:&&|\|\||>>|[|;>\n])$/.test(m)) {
      if (redir) return `Missing redirect target after ${redir}`;
      if (m === ">" || m === ">>") redir = m;
      else {
        if (cur.a.length || cur.r) cmds.push(cur);
        cur = { a: [] };
        const op = (m === "\n" ? ";" : m) as Pipe["op"] | "|";
        if (op !== "|" && cmds.length) list.push({ c: cmds.splice(0), op });
      }
      continue;
    }
    const ps = [...m.matchAll(WPT)].map(toP);
    if (redir) [cur.r, redir] = [[redir, ps], undefined];
    else cur.a.push(ps);
  }
  return list;
}
const expRange = (spec: string) =>
  unesc(spec).replace(/(.)-(.)/g, (_, a: string, b: string) => {
    let r = "";
    for (let c = a.charCodeAt(0); c <= b.charCodeAt(0); c += 1) r += String.fromCharCode(c);
    return r;
  });
const jqStep = (acc: unknown[], p: string) =>
  acc.flatMap((a) => {
    const o = a && typeof a === "object" ? (a as Record<string, unknown>) : null;
    if (p.endsWith("[]")) return Array.isArray(a) ? a : o ? Object.values(o) : [];
    if (p.includes("[")) return [Array.isArray(a) ? (a[+p.replace(/\D/g, "")] ?? null) : null];
    return [o?.[p.slice(1)] ?? null];
  });
const jqOne = (it: unknown, st: string): unknown[] => {
  const o = it !== null && typeof it === "object";
  if (st === "keys" && o) return [Array.isArray(it) ? [...it.keys()] : Object.keys(it).sort()];
  if (st === "length") return [typeof it === "string" || o ? Object.keys(it).length : 0];
  return (st.match(/\.?\[\]|\.?\[\d+\]|\.[A-Za-z0-9_-]+/g) ?? []).reduce(jqStep, [it]);
};
function pFlags(a: string[], vf = ""): PA {
  const [fl, vl, pos] = [new Set<string>(), {} as Record<string, string>, [] as string[]];
  let end = false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i] ?? "";
    if (end || !x.startsWith("-") || x === "-") pos.push(x);
    else if (x === "--") end = true;
    else if (vf.includes(x[1] ?? "")) vl[x.slice(0, 2)] = x.slice(2) || (a[++i] ?? "");
    else if (/^-\d+$/.test(x)) vl["-n"] = x.slice(1);
    else for (const c of x.slice(1)) fl.add(c);
  }
  return { a, fl, vl, pos };
}
const cmp = (o: string, a: string, b: string): boolean => {
  if (o === "=" || o === "==" || o === "!=") return (a === b) === (o !== "!=");
  const d = +a - +b;
  if (o === "-eq" || o === "-ne") return (d === 0) === (o === "-eq");
  return o === "-lt" ? d < 0 : o === "-le" ? d <= 0 : o === "-gt" ? d > 0 : o === "-ge" && d >= 0;
};
const fmtMode = (kind: "file" | "dir", mode: number) => {
  const b = (m: number) => `${m & 4 ? "r" : "-"}${m & 2 ? "w" : "-"}${m & 1 ? "x" : "-"}`;
  return `${kind === "dir" ? "d" : "-"}${b((mode >> 6) & 7)}${b((mode >> 3) & 7)}${b(mode & 7)}`;
};
function applyChmodSpec(spec: string, cur: number): number | null {
  if (/^[0-7]{3,4}$/.test(spec)) {
    if (spec.length === 4 && spec[0] !== "0") return null;
    return Number.parseInt(spec, 8) & 0o777;
  }
  let mode = cur & 0o777;
  const clauses = spec.split(",");
  if (!clauses.length) return null;
  for (const raw of clauses) {
    const m = /^([ugoa]*)([+-=])([rwxX]+)$/.exec(raw);
    if (!m) return null;
    const who = m[1] || "a";
    const op = m[2];
    const perms = m[3] ?? "";
    let whoMask = 0;
    if (who.includes("a")) whoMask = 0o777;
    else {
      if (who.includes("u")) whoMask |= 0o700;
      if (who.includes("g")) whoMask |= 0o070;
      if (who.includes("o")) whoMask |= 0o007;
    }
    let permMask = 0;
    for (const c of perms) {
      if (c === "r") permMask |= 0o444;
      else if (c === "w") permMask |= 0o222;
      else if (c === "x") permMask |= 0o111;
      else if (c === "X" && (mode & 0o111) !== 0) permMask |= 0o111;
    }
    const bits = whoMask & permMask;
    if (op === "+") mode |= bits;
    else if (op === "-") mode &= ~bits;
    else mode = (mode & ~whoMask) | bits;
  }
  return mode & 0o777;
}
const VF: Record<string, string> = { head: "n", tail: "n", sed: "e", awk: "F", cut: "df" };
const BUILTINS: Record<string, Fn> = {
  true: () => "",
  false: () => ({ code: 1, out: "", err: "" }),
  pwd: () => "/workspace\n",
  echo: ({ a }) => (a[0] === "-n" ? a.slice(1).join(" ") : `${a.join(" ")}\n`),
  cat: ({ a }, sin, fs) => rdIn(fs, a, sin),
  basename: ({ a: [p = "", s] }) => {
    const b = p.replace(/\/+$/, "").split("/").pop() ?? "";
    return `${s && b.endsWith(s) ? b.slice(0, -s.length) : b}\n`;
  },
  dirname: ({ a: [p = ""] }) => {
    const i = p.replace(/\/+$/, "").lastIndexOf("/");
    return `${i < 0 ? "." : p.slice(0, i) || "/"}\n`;
  },
  printf: ({ a: [f = "", ...r] }) => {
    let i = 0;
    return unesc(f).replace(/%([sdf%])/g, (_, t: string) => {
      if (t === "%") return "%";
      const v = r[i++] ?? "";
      return t === "d" ? `${Number.parseInt(v, 10) || 0}` : t === "f" ? `${+v || 0}` : v;
    });
  },
  chmod: async ({ a }, _, fs, _cmd, assertWritePath) => {
    let i = 0;
    while (i < a.length) {
      const arg = a[i] ?? "";
      if (arg === "--") {
        i += 1;
        break;
      }
      if (arg === "-f" || arg === "-v" || arg === "-c") {
        i += 1;
        continue;
      }
      break;
    }
    const spec = a[i];
    const files = a.slice(i + 1);
    if (!spec || !files.length) return fail("chmod: missing operand", 1);
    if (assertWritePath) {
      for (const file of files) await assertWritePath(file);
    }
    for (const file of files) {
      const st = await fs.stat(file);
      if (!st) return fail(`chmod: cannot access '${file}': No such file or directory`, 1);
      if (st.kind !== "file") {
        return fail(`chmod: cannot change mode of non-regular file '${file}'`, 1);
      }
      const next = applyChmodSpec(spec, st.mode);
      if (next === null) return fail(`chmod: invalid mode: '${spec}'`, 1);
      await fs.chmod(file, next);
    }
    return "";
  },
  ls: async ({ fl, pos }, _, fs) => {
    const targets = pos.length ? pos : ["."];
    const fmt = (kind: "file" | "dir", mode: number, size: number, name: string) =>
      fl.has("l") ? `${fmtMode(kind, mode)} ${`${size}`.padStart(8)} ${name}` : name;
    const out: string[] = [];
    for (const [idx, target] of targets.entries()) {
      const st = await fs.stat(target);
      if (!st) return fail(`ls: cannot access '${target}': No such file or directory`, 2);
      if (st.kind === "file") {
        out.push(fmt("file", st.mode, st.size, target));
        continue;
      }
      if (targets.length > 1) {
        if (idx > 0) out.push("");
        out.push(`${target}:`);
      }
      const es = (await fs.listDir(target)).filter((e) => fl.has("a") || e.name[0] !== ".");
      for (const e of es) out.push(fmt(e.kind, e.mode, e.size, e.name));
    }
    return fmL(out);
  },
  find: async ({ a }, _, fs) => {
    const opt = (k: string) => (a.includes(k) ? (a[a.indexOf(k) + 1] ?? "") : "");
    const [pat, tf, maxD] = [opt("-name"), opt("-type"), Number(opt("-maxdepth") || 64)];
    if (pat.length > 512) return fail("find: -name pattern exceeds 512 characters", 2);
    const out: string[] = [];
    let visited = 0;
    const walk = async (rel: string, d: number): Promise<void> => {
      for (const e of d < maxD ? await fs.listDir(rel) : []) {
        if (++visited > MAX_FIND_ENTRIES) return;
        const ch = rel === "." ? e.name : `${rel.replace(/\/+$/, "")}/${e.name}`;
        if ((!tf || e.kind[0] === tf) && (!pat || matchGlob(e.name, pat))) out.push(ch);
        if (e.kind === "dir" && d + 1 < maxD) await walk(ch, d + 1);
      }
    };
    await walk(a[0] && !a[0].startsWith("-") ? a[0] : ".", 0);
    return fmL(out.sort());
  },
  head: async ({ vl, pos }, sin, fs, cmd) => {
    const [n, ls] = [Math.max(0, +(vl["-n"] ?? 10)), await rdL(fs, pos, sin)];
    return fmL(cmd === "head" ? ls.slice(0, n) : n ? ls.slice(-n) : []);
  },
  wc: async ({ fl, pos }, sin, fs) => {
    const t = await rdIn(fs, pos, sin);
    const vs = [toL(t).length, t.trim() ? t.trim().split(/\s+/).length : 0, Buffer.byteLength(t)];
    const sel = ["l", "w", "c"].flatMap((k, i) => (fl.has(k) ? [vs[i]] : []));
    return `${(fl.size ? sel : vs).join(" ")}\n`;
  },
  grep: async ({ fl, pos: [pat, ...tgts] }, sin, fs, cmd) => {
    if (pat === undefined) return fail(`${cmd}: missing pattern`, 2);
    const [re, rec] = [compileSafeRegex(pat, fl.has("i") ? "i" : ""), cmd === "rg" || fl.has("r")];
    const files: string[] = !tgts.length && rec ? await fs.listFiles(".") : [];
    for (const t of tgts)
      files.push(...(rec && (await fs.stat(t))?.kind === "dir" ? await fs.listFiles(t) : [t]));
    const lbl = rec || files.length > 1 || fl.has("l");
    const srcs: Array<readonly [string, string]> = [];
    if (files.length) {
      let totalBytes = 0;
      for (const f of files.slice(0, MAX_SCAN_FILES)) {
        const txt = await fs.readFile(f);
        totalBytes += Buffer.byteLength(txt, "utf8");
        srcs.push([lbl ? f : "", txt]);
        if (totalBytes >= MAX_SCAN_TOTAL_BYTES) break;
      }
    } else {
      srcs.push(["", sin]);
    }
    const [out, inv, num] = [[] as string[], fl.has("v"), fl.has("n")];
    let hit = false;
    for (const [l, t] of srcs) {
      const p = l ? `${l}:` : "";
      const fmt = (x: string, i: number) => `${p}${num ? `${i + 1}:` : ""}${x}`;
      const h = toL(t).flatMap((x, i) => (re.test(x) === inv ? [] : [fmt(x, i)]));
      hit ||= h.length > 0;
      if (fl.has("c")) out.push(`${p}${h.length}`);
      else if (fl.has("l") && h.length && l) out.push(l);
      else if (!fl.has("l")) out.push(...h);
    }
    return { code: hit ? 0 : 1, out: fmL(out), err: "" };
  },
  sed: async ({ fl, vl, pos }, sin, fs) => {
    const expr = vl["-e"] ?? pos.shift();
    if (!expr) return fail("sed: missing expression", 2);
    const ls = await rdL(fs, pos, sin);
    const rng = /^(\d+)(?:,(\d+))?p$/.exec(expr);
    if (rng) return fmL(ls.slice(+(rng[1] ?? 1) - 1, +(rng[2] ?? rng[1] ?? 1)));
    if (!expr.startsWith("s") || expr.length < 4) return fail(`sed: bad expr: ${expr}`, 2);
    const [pat = "", rep = "", m = ""] = expr.slice(2).split(expr[1] ?? "/");
    const re = compileSafeRegex(pat, (m.includes("g") ? "g" : "") + (m.includes("i") ? "i" : ""));
    return fmL(ls.flatMap((l) => [l.replace(re, rep)].filter((n) => !fl.has("n") || n !== l)));
  },
  awk: async ({ vl, pos: [prog, ...files] }, sin, fs) => {
    const m = /^\s*(?:\/([^/]*)\/)?\s*\{\s*print(?:\s+([^}]*))?\s*\}\s*$/.exec(prog ?? "");
    if (!m) return fail(`awk: unsupported program: ${prog ?? ""}`, 2);
    const re = m[1] !== undefined ? compileSafeRegex(m[1]) : null;
    const exs = m[2]?.trim() ? m[2].trim().split(/\s*,\s*/) : ["$0"];
    const rows = (await rdL(fs, files, sin)).flatMap((ln, i) => {
      if (re && !re.test(ln)) return [];
      const f = vl["-F"] ? ln.split(vl["-F"]) : ln.trim().split(/\s+/).filter(Boolean);
      const col = (e: string) => {
        if (e === "$0") return ln;
        if (e === "NR" || e === "NF") return `${e === "NR" ? i + 1 : f.length}`;
        return /^\$\d+$/.test(e) ? (f[+e.slice(1) - 1] ?? "") : e.replace(/^(['"])(.*)\1$/, "$2");
      };
      return [exs.map(col).join(" ")];
    });
    return fmL(rows);
  },
  sort: async ({ fl, pos }, sin, fs) => {
    const ls = await rdL(fs, pos, sin);
    ls.sort((x, y) => (fl.has("r") ? -1 : 1) * (fl.has("n") ? +x - +y : x.localeCompare(y)));
    return fmL(fl.has("u") ? [...new Set(ls)] : ls);
  },
  uniq: async ({ fl, pos }, sin, fs) => {
    const out: [string, number][] = [];
    for (const l of await rdL(fs, pos, sin)) {
      const last = out.at(-1);
      if (last?.[0] === l) last[1] += 1;
      else out.push([l, 1]);
    }
    return fmL(out.map(([l, c]) => (fl.has("c") ? `${c} ${l}` : l)));
  },
  cut: async ({ vl, pos }, sin, fs) => {
    const [d, idxs] = [vl["-d"] ?? "\t", [] as number[]];
    for (const p of (vl["-f"] ?? "1").split(",")) {
      const [a = 0, b = a] = p.split("-").map(Number);
      for (let k = a; k <= b; k += 1) if (k > 0) idxs.push(k - 1);
    }
    const ls = await rdL(fs, pos, sin);
    return fmL(ls.map((l) => idxs.map((i) => l.split(d)[i] ?? "").join(d)));
  },
  tr: ({ fl, pos }, sin) => {
    const [s1, s2] = [expRange(pos[0] ?? ""), expRange(pos[1] ?? "")];
    if (fl.has("d")) return [...sin].filter((c) => !s1.includes(c)).join("");
    const m = new Map([...s1].map((c, i) => [c, s2[Math.min(i, s2.length - 1)] ?? ""]));
    return [...sin].map((c) => m.get(c) ?? c).join("");
  },
  jq: async ({ fl, pos: [expr = ".", ...files] }, sin, fs) => {
    let cur: unknown[] = [JSON.parse(await rdIn(fs, files, sin))];
    for (const s of expr.split("|").map((x) => x.trim()))
      if (s && s !== ".") cur = cur.flatMap((it) => jqOne(it, s));
    return fmL(cur.map((v) => (fl.has("r") && typeof v === "string" ? v : JSON.stringify(v))));
  },
  test: async ({ a: raw }, _, fs, cmd) => {
    const t = cmd === "[" && raw.at(-1) === "]" ? raw.slice(0, -1) : raw;
    const [neg, a] = [t[0] === "!", t[0] === "!" ? t.slice(1) : t];
    let hit = a.length === 1 && Boolean(a[0]);
    if (a.length === 2) {
      const [op, v = ""] = a;
      const needStat =
        op === "-e" || op === "-f" || op === "-d" || op === "-r" || op === "-w" || op === "-x";
      const st = needStat ? await fs.stat(v) : null;
      if (op === "-z" || op === "-n") hit = op === "-z" ? !v : Boolean(v);
      else if (op === "-e") hit = Boolean(st);
      else if (op === "-f" || op === "-d") hit = st?.kind === (op === "-f" ? "file" : "dir");
      else if (op === "-x") hit = Boolean(st && (st.mode & 0o111) !== 0);
      else if (op === "-r") hit = Boolean(st && (st.mode & 0o444) !== 0);
      else if (op === "-w") hit = Boolean(st && (st.mode & 0o222) !== 0);
    } else if (a.length === 3) hit = cmp(a[1] ?? "", a[0] ?? "", a[2] ?? "");
    return { code: (neg ? !hit : hit) ? 0 : 1, out: "", err: "" };
  },
};
const ALIAS: Record<string, string> = { tail: "head", rg: "grep", "[": "test" };
const trimB = (s: string, max: number) => Buffer.from(s, "utf8").subarray(0, max).toString("utf8");
const S0 = { signal: null } as const;
const lim = (exitCode: number, stdout: string, stderr: string, killedFor: "timeout" | "memory") =>
  ({ ...S0, exitCode, stdout, stderr, killedFor }) as const;
export async function runVirtualBash(script: string, fs: JailedFs, opts?: VirtualBashOptions) {
  const [maxSteps, maxBytes] = [opts?.maxSteps ?? 256, opts?.maxOutputBytes ?? 256 * 1024];
  const env: Record<string, string> = Object.assign(Object.create(null), opts?.env ?? {});
  if (opts?.adapter) {
    const r = await opts.adapter(script, {
      fs,
      env,
      maxSteps,
      maxOutputBytes: maxBytes,
      ...(opts.assertWritePath ? { assertWritePath: opts.assertWritePath } : {}),
    });
    if (Buffer.byteLength(r.stdout, "utf8") <= maxBytes) return r;
    return { ...r, stdout: trimB(r.stdout, maxBytes), killedFor: "memory" as const };
  }
  const ps = parseScript(script);
  if (typeof ps === "string") return { ...S0, exitCode: 2, stdout: "", stderr: `${ps}\n` };
  let [steps, code, stdout, stderr, prevOp] = [0, 0, "", "", undefined as Pipe["op"]];
  for (const pipe of ps) {
    const skip = (prevOp === "&&" && code !== 0) || (prevOp === "||" && code === 0);
    prevOp = pipe.op;
    if (skip) continue;
    let pipeIn = "";
    for (const node of pipe.c) {
      if (++steps > maxSteps)
        return lim(124, stdout, `${stderr}step limit (${maxSteps})\n`, "timeout");
      const argv = node.a.map((w) => evW(w, env, code));
      const idx = argv.findIndex((x) => !/^[A-Za-z_]\w*=/.test(x));
      if (idx < 0) {
        for (const p of argv) env[p.slice(0, p.indexOf("="))] = p.slice(p.indexOf("=") + 1);
        [code, pipeIn] = [0, ""];
        continue;
      }
      const [cmd = "", ...cArgs] = argv.slice(idx);
      const fn = BUILTINS[ALIAS[cmd] ?? cmd];
      const raw = fn
        ? await Promise.resolve(
            fn(pFlags(cArgs, VF[cmd] ?? ""), pipeIn, fs, cmd, opts?.assertWritePath),
          ).catch((e) => fail(`${cmd}: ${errS(e)}`))
        : fail(`${cmd}: command not found in virtual bash`, 127);
      const r = typeof raw === "string" ? { code: 0, out: raw, err: "" } : raw;
      [code, stderr] = [r.code, stderr + r.err];
      if (node.r) {
        try {
          const tgt = evW(node.r[1], env, code);
          if (opts?.assertWritePath) await opts.assertWritePath(tgt);
          if (node.r[0] === ">>") await fs.appendFile(tgt, r.out);
          else await fs.writeFile(tgt, r.out);
        } catch (e) {
          [code, stderr] = [1, `${stderr}redirect: ${errS(e)}\n`];
        }
        pipeIn = "";
      } else pipeIn = r.out;
      if (Buffer.byteLength(stdout + pipeIn, "utf8") > maxBytes) {
        const out = trimB(stdout + pipeIn, maxBytes);
        return lim(125, out, `${stderr}output limit (${maxBytes})\n`, "memory");
      }
    }
    stdout += pipeIn;
  }
  return { ...S0, exitCode: code, stdout, stderr };
}
