import { inflateRawSync, inflateSync } from "node:zlib";
import { ThermiteError } from "@thermite/core/errors";

export const SUPPORTED_INGEST_MIMES = [
  "application/pdf",
  "text/html",
  "application/xhtml+xml",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
] as const;

export type IngestMime = (typeof SUPPORTED_INGEST_MIMES)[number];
export type ParsedDocument = Readonly<{ text: string; pages?: number; note?: string }>;
type Lim = { maxChars: number; maxPages?: number; maxUncompressedBytes?: number };
export type ParseLimits = Readonly<Lim>;

export const [DEFAULT_MAX_BYTES, DEFAULT_MAX_PAGES] = [25 * 1024 * 1024, 200];
export const [DEFAULT_MAX_CHARS, DEFAULT_TIMEOUT_MS] = [500_000, 15_000];
export const MAX_UNCOMPRESSED_BYTES = 20 * 1024 * 1024;

const [MAX_ZIP_ENTRIES, MAX_RATIO, RATIO_FLOOR] = [10_000, 100, 16 * 1024];
const [MAX_PDF_CONTENT_REFS, MAX_PDF_TREE_NODES, MAX_PDF_TREE_DEPTH] = [4_096, 10_000, 256];
const DOCX_MIME = SUPPORTED_INGEST_MIMES[3];
const MIME_SET = new Set<string>(SUPPORTED_INGEST_MIMES);
const valErr = (m: string) => new ThermiteError("VALIDATION_ERROR", m);
const ENT_S =
  "amp=&|lt=<|gt=>|quot=\"|apos='|nbsp= |ndash=\u2013|mdash=\u2014|hellip=\u2026|lsquo=\u2018|" +
  "rsquo=\u2019|ldquo=\u201c|rdquo=\u201d|bull=\u2022|middot=\u00b7|copy=\u00a9|reg=\u00ae|" +
  "trade=\u2122|times=\u00d7|divide=\u00f7|plusmn=\u00b1|le=\u2264|ge=\u2265|ne=\u2260|" +
  "rarr=\u2192|larr=\u2190|laquo=\u00ab|raquo=\u00bb";
const ENT_MAP: Readonly<Record<string, string>> = Object.fromEntries(
  ENT_S.split("|").map((p) => [p.slice(0, p.indexOf("=")), p.slice(p.indexOf("=") + 1)]),
);
const HTML_BLK_SET = new Set(
  "p|div|section|article|main|header|footer|aside|nav|blockquote|ul|ol|dl|dt|dd|table|thead|tbody|tfoot|pre|figure|figcaption|title".split(
    "|",
  ),
);
const PDF_ESC: Readonly<Record<string, string>> = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f" };
const PDF_DELIM = /[\s()<>[\]{}/%]/;

export function normalizeMime(raw?: string): IngestMime | undefined {
  const base = raw?.split(";", 1)[0]?.trim().toLowerCase();
  if (!base) return undefined;
  if (MIME_SET.has(base)) return base as IngestMime;
  throw valErr(`Unsupported MIME type: ${raw}`);
}

export function inferMimeFromPath(filePath: string): IngestMime | undefined {
  const lo = filePath.toLowerCase();
  if (lo.endsWith(".pdf")) return "application/pdf";
  if (lo.endsWith(".html") || lo.endsWith(".htm")) return "text/html";
  if (lo.endsWith(".xhtml")) return "application/xhtml+xml";
  return lo.endsWith(".docx") ? DOCX_MIME : undefined;
}

export function sniffMimeFromBuffer(buf: Buffer): IngestMime | undefined {
  if (buf.subarray(0, 1024).indexOf("%PDF-") >= 0) return "application/pdf";
  if (buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && (buf[2] === 3 || buf[2] === 5))
    return DOCX_MIME;
  if (buf.includes(0)) return undefined;
  const h = buf
    .subarray(0, 2048)
    .toString("utf8")
    .replace(/^\uFEFF/, "")
    .trimStart();
  if (!/^(?:<!doctype\s+html|<!--|<html\b|<\?xml\b|<head\b|<body\b|<h[1-6]\b|<p\b|<div\b)/i.test(h))
    return undefined;
  return h.startsWith("<?xml") ? "application/xhtml+xml" : "text/html";
}

export function truncateChars(text: string, maxChars: number): string {
  const lim = Number.isFinite(maxChars) ? Math.max(0, Math.floor(maxChars)) : DEFAULT_MAX_CHARS;
  if (text.length <= lim) return text;
  if (lim === 0) return "";
  const hi = text.charCodeAt(lim - 1);
  return hi >= 0xd800 && hi <= 0xdbff ? text.slice(0, lim - 1) : text.slice(0, lim);
}

export function decodeXmlEntities(input: string): string {
  const re = /&(?:#(\d{1,7})|#x([0-9a-fA-F]{1,6})|([A-Za-z][A-Za-z0-9]{1,15}));/g;
  return input.replace(re, (m, dec?: string, hex?: string, name?: string) => {
    if (dec === undefined && hex === undefined)
      return name ? (ENT_MAP[name.toLowerCase()] ?? m) : m;
    const cp = dec !== undefined ? Number.parseInt(dec, 10) : Number.parseInt(hex ?? "", 16);
    const ok = cp > 0 && cp <= 0x10ffff && (cp < 0xd800 || cp > 0xdfff);
    return ok ? String.fromCodePoint(cp) : "";
  });
}

function finishDoc(raw: string, maxChars: number, pages?: number, extra?: string): ParsedDocument {
  const norm = raw
    .replaceAll("\0", "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.replace(/[ \t\f\v]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  const text = truncateChars(norm, maxChars);
  const note = [extra, text.length < norm.length ? `truncated to ${maxChars} chars` : undefined]
    .filter(Boolean)
    .join("; ");
  return { text, ...(pages !== undefined ? { pages } : {}), ...(note ? { note } : {}) };
}

function stripDelimited(s: string, open: string, close: string): string {
  let [out, pos] = ["", 0];
  while (pos < s.length) {
    const start = s.indexOf(open, pos);
    if (start < 0) return out + s.slice(pos);
    out += `${s.slice(pos, start)} `;
    const end = s.indexOf(close, start + open.length);
    if (end < 0) return out;
    pos = end + close.length;
  }
  return out;
}

function stripHtmlDoctype(s: string): string {
  const re = /<!doctype\b/gi;
  let [out, pos] = ["", 0];
  for (let m = re.exec(s); m; m = re.exec(s)) {
    out += `${s.slice(pos, m.index)} `;
    const gt = s.indexOf(">", m.index + m[0].length);
    if (gt < 0) return out;
    pos = gt + 1;
    re.lastIndex = pos;
  }
  return out + s.slice(pos);
}

function stripHtmlNoise(s: string): string {
  const re = /<(\/?)(script|style|noscript|svg)(?=[\s/>]|$)/gi;
  let [out, pos, depth] = ["", 0, 0];
  let active: string | null = null;
  for (let m = re.exec(s); m; m = re.exec(s)) {
    const [closing, tag, idx] = [Boolean(m[1]), (m[2] ?? "").toLowerCase(), m.index];
    const gt = s.indexOf(">", idx + m[0].length);
    if (gt < 0) return active ? out : out + (closing ? s.slice(pos) : s.slice(pos, idx));
    const selfClose = s[gt - 1] === "/";
    re.lastIndex = gt + 1;
    if (!active) {
      if (!closing && !selfClose) {
        out += `${s.slice(pos, idx)} `;
        [active, depth] = [tag, 1];
      }
    } else if (tag === active) {
      if (closing) {
        if (--depth <= 0) [active, pos] = [null, gt + 1];
      } else if ((tag === "svg" || tag === "noscript") && !selfClose) {
        depth++;
      }
    }
  }
  return active ? out : out + s.slice(pos);
}

function convertHtmlHeadings(s: string): string {
  const re = /<(\/?)h([1-6])(?=[\s/>]|$)/gi;
  let [out, pos, openLvl, innerStart] = ["", 0, 0, 0];
  for (let m = re.exec(s); m; m = re.exec(s)) {
    const [closing, lvl, idx] = [Boolean(m[1]), Number(m[2]), m.index];
    const gt = s.indexOf(">", idx + m[0].length);
    if (gt < 0) break;
    re.lastIndex = gt + 1;
    if (!closing && s[gt - 1] !== "/") {
      out += openLvl ? s.slice(innerStart, idx) : s.slice(pos, idx);
      [openLvl, innerStart, pos] = [lvl, gt + 1, gt + 1];
    } else if (closing && lvl === openLvl) {
      const clean = stripTagsLinear(s.slice(innerStart, idx)).replace(/\s+/g, " ").trim();
      out += clean ? `\n\n${"#".repeat(lvl)} ${clean}\n\n` : "\n\n";
      [openLvl, pos] = [0, gt + 1];
    }
  }
  return out + s.slice(openLvl ? innerStart : pos);
}

function stripTagsLinear(s: string): string {
  let [out, pos] = ["", 0];
  while (pos < s.length) {
    const lt = s.indexOf("<", pos);
    if (lt < 0) return out + s.slice(pos);
    const gt = s.indexOf(">", lt + 1);
    if (gt < 0) return out + s.slice(pos, lt);
    out += s.slice(pos, lt);
    pos = gt + 1;
  }
  return out;
}

function renderHtmlTags(s: string): string {
  let [out, pos] = ["", 0];
  while (pos < s.length) {
    const lt = s.indexOf("<", pos);
    if (lt < 0) return out + s.slice(pos);
    const gt = s.indexOf(">", lt + 1);
    if (gt < 0) return out + s.slice(pos, lt);
    out += s.slice(pos, lt);
    const raw = s.slice(lt + 1, gt).trim();
    const closing = raw.startsWith("/");
    const name =
      (closing ? raw.slice(1).trimStart() : raw).split(/[\s/]/, 1)[0]?.toLowerCase() ?? "";
    if (name === "hr") out += "\n\n---\n\n";
    else if (name === "br") out += "\n";
    else if (name === "li") {
      if (!closing) out += "\n- ";
    } else if (name === "tr") out += closing ? "\n\n" : "\n";
    else if (name === "td" || name === "th") {
      if (closing) {
        let k = gt + 1;
        while (k < s.length && /\s/.test(s[k] ?? "")) k++;
        out += /^<t[dh](?=[\s/>])/i.test(s.slice(k, k + 4)) ? " | " : " ";
      }
    } else if (HTML_BLK_SET.has(name)) out += "\n\n";
    pos = gt + 1;
  }
  return out;
}

export function extractHtmlToMarkdown(
  input: string | Buffer,
  limits?: Partial<ParseLimits>,
): ParsedDocument {
  if (Buffer.isBuffer(input) && input.includes(0)) throw valErr("HTML contains binary NUL bytes");
  let s = (Buffer.isBuffer(input) ? input.toString("utf8") : input).replace(/^\uFEFF/, "");
  if (s.includes("\0")) throw valErr("HTML contains binary NUL bytes");
  s = stripHtmlNoise(
    stripHtmlDoctype(stripDelimited(stripDelimited(s, "<!--", "-->"), "<?", "?>")),
  );
  return finishDoc(
    decodeXmlEntities(renderHtmlTags(convertHtmlHeadings(s))),
    limits?.maxChars ?? DEFAULT_MAX_CHARS,
  );
}

function checkBudget(comp: number, uncomp: number, cap: number, lbl: string): void {
  if (uncomp > cap) throw valErr(`${lbl} exceeds uncompressed limit (${uncomp} > ${cap})`);
  if (uncomp > RATIO_FLOOR && uncomp > Math.max(1, comp) * MAX_RATIO)
    throw valErr(`${lbl} rejected due to excessive compression ratio`);
}

function assertSafeZipName(name: string): void {
  if (
    !name ||
    name.includes("\0") ||
    name.includes("\\") ||
    name.startsWith("/") ||
    /^[A-Za-z]:/.test(name) ||
    /(?:^|\/)\.\.(?:\/|$)/.test(name)
  ) {
    throw valErr(`Invalid DOCX archive: unsafe ZIP entry path "${name}"`);
  }
}

function extractZipEntry(buf: Buffer, target: string, cap: number): Buffer {
  const [u16, u32] = [(o: number) => buf.readUInt16LE(o), (o: number) => buf.readUInt32LE(o)];
  let eocd = -1;
  for (let i = buf.length - 22, lo = Math.max(0, buf.length - 65_557); i >= lo && eocd < 0; i--)
    if (u32(i) === 0x06054b50 && i + 22 + u16(i + 20) <= buf.length) eocd = i;
  if (eocd < 0) throw valErr("Invalid DOCX archive: missing ZIP EOCD");
  const [count, cdSize, cdOff] = [u16(eocd + 10), u32(eocd + 12), u32(eocd + 16)];
  if (count === 0xffff || cdSize === 0xffffffff || cdOff === 0xffffffff)
    throw valErr("ZIP64 unsupported");
  if (count > MAX_ZIP_ENTRIES || cdOff + cdSize > eocd) throw valErr("Invalid DOCX directory");
  let [pos, totalDecl] = [cdOff, 0];
  let hit: { method: number; comp: number; lOff: number } | undefined;
  const targetLo = target.toLowerCase();
  for (let i = 0; i < count; i++) {
    if (pos + 46 > cdOff + cdSize || u32(pos) !== 0x02014b50)
      throw valErr("Corrupt DOCX central directory");
    const [method, comp, uncomp] = [u16(pos + 10), u32(pos + 20), u32(pos + 24)];
    const [nLen, lOff] = [u16(pos + 28), u32(pos + 42)];
    const next = pos + 46 + nLen + u16(pos + 30) + u16(pos + 32);
    if (next > cdOff + cdSize) throw valErr("Truncated DOCX entry header");
    const name = buf.subarray(pos + 46, pos + 46 + nLen).toString("utf8");
    assertSafeZipName(name);
    totalDecl += uncomp;
    checkBudget(comp, uncomp, cap, "DOCX entry");
    if (totalDecl > cap) throw valErr("DOCX archive exceeds total uncompressed limit");
    if (name.toLowerCase() === targetLo) {
      if (hit) throw valErr(`Invalid DOCX archive: duplicate ${target} entry`);
      if (name === target) hit = { method, comp, lOff };
    }
    pos = next;
  }
  if (!hit) throw valErr(`Invalid DOCX archive: missing ${target}`);
  if (hit.lOff + 30 > cdOff || u32(hit.lOff) !== 0x04034b50) throw valErr("Corrupt DOCX LFH");
  const [lFlags, lMethod, lComp, lNameLen, lExtraLen] = [
    u16(hit.lOff + 6),
    u16(hit.lOff + 8),
    u32(hit.lOff + 18),
    u16(hit.lOff + 26),
    u16(hit.lOff + 28),
  ];
  const start = hit.lOff + 30 + lNameLen + lExtraLen;
  if (start + hit.comp > cdOff) throw valErr("Invalid DOCX payload bounds");
  const lName = buf.subarray(hit.lOff + 30, hit.lOff + 30 + lNameLen).toString("utf8");
  if (lName !== target) throw valErr("DOCX LFH/CD filename mismatch");
  if (lMethod !== hit.method) throw valErr("DOCX LFH/CD compression method mismatch");
  if ((lFlags & 0x08) === 0 && lComp !== hit.comp)
    throw valErr("DOCX LFH/CD compressed size mismatch");
  const slice = buf.subarray(start, start + hit.comp);
  if (hit.method === 0) {
    checkBudget(slice.byteLength, slice.byteLength, cap, "DOCX entry");
    return slice;
  }
  if (hit.method !== 8) throw valErr(`Unsupported DOCX compression method: ${hit.method}`);
  const lim = Math.min(cap, Math.max(RATIO_FLOOR, Math.max(1, hit.comp) * MAX_RATIO));
  try {
    const out = inflateRawSync(slice, { maxOutputLength: lim });
    checkBudget(hit.comp, out.byteLength, cap, "DOCX entry");
    return out;
  } catch (e) {
    throw e instanceof ThermiteError ? e : valErr(`DOCX inflate rejected: ${String(e)}`);
  }
}

export function extractDocxToMarkdown(buf: Buffer, limits?: Partial<ParseLimits>): ParsedDocument {
  const cap = Math.min(
    limits?.maxUncompressedBytes ?? MAX_UNCOMPRESSED_BYTES,
    MAX_UNCOMPRESSED_BYTES,
  );
  const xmlBuf = extractZipEntry(buf, "word/document.xml", cap);
  if (xmlBuf.includes(0)) throw valErr("DOCX document.xml contains binary NUL bytes");
  const rawXml = xmlBuf.toString("utf8");
  if (/<!(?:DOCTYPE|ENTITY)\b/i.test(rawXml))
    throw valErr("DOCX document.xml must not contain DTD or ENTITY declarations");
  const xml = stripDelimited(stripDelimited(rawXml, "<!--", "-->"), "<?", "?>");
  if (!/<w:(?:document|body|p)(?=[\s/>])/.test(xml)) throw valErr("Invalid DOCX document.xml");
  const blocks: string[] = [];
  let [pos, inP, inT, lvl, line, tStart] = [0, false, false, 0, "", 0];
  const flushP = () => {
    const clean = lvl > 0 ? line.replace(/\s+/g, " ").trim() : line.trim();
    if (clean) blocks.push(lvl > 0 ? `${"#".repeat(lvl)} ${clean}` : clean);
    [inP, inT, lvl, line] = [false, false, 0, ""];
  };
  while (pos < xml.length) {
    const lt = xml.indexOf("<", pos);
    if (lt < 0) break;
    const gt = xml.indexOf(">", lt + 1);
    if (gt < 0) break;
    const rawTag = xml.slice(lt + 1, gt);
    const closing = rawTag.startsWith("/");
    const selfClose = !closing && rawTag.endsWith("/");
    const nameEnd = rawTag.search(/[\s/]/);
    const tagName = closing
      ? rawTag.slice(1).trim()
      : nameEnd < 0
        ? rawTag
        : rawTag.slice(0, nameEnd);
    if (tagName === "w:p") {
      if (closing) {
        if (inP) flushP();
      } else if (!selfClose) {
        if (inP) flushP();
        inP = true;
      }
    } else if (inP) {
      if (tagName === "w:pStyle" && !closing) {
        const style = rawTag.match(/\bw:val\s*=\s*["']([^"']+)["']/)?.[1] ?? "";
        const hm = style.match(/^(?:Heading\s*([1-6])|Title|Subtitle)$/i);
        if (hm) lvl = hm[1] ? Number(hm[1]) : style.toLowerCase() === "subtitle" ? 2 : 1;
      } else if (tagName === "w:t") {
        if (!closing && !selfClose) [inT, tStart] = [true, gt + 1];
        else if (closing && inT) {
          line += decodeXmlEntities(xml.slice(tStart, lt));
          inT = false;
        }
      } else if (!closing && tagName === "w:tab") line += "\t";
      else if (!closing && (tagName === "w:br" || tagName === "w:cr")) line += "\n";
    }
    pos = gt + 1;
  }
  if (inP) flushP();
  return finishDoc(blocks.join("\n\n"), limits?.maxChars ?? DEFAULT_MAX_CHARS);
}

type PdfObj = { dict: string; stream?: Buffer };
type PdfVal = string | number | readonly PdfVal[];

function decodePdfLiteral(src: string, start: number): [string, number] {
  let [i, depth, out] = [start + 1, 1, ""];
  while (i < src.length && depth > 0) {
    const ch = src[i++] ?? "";
    if (ch === "\\") {
      const n = src[i++] ?? "";
      if (n === "\r") i += src[i] === "\n" ? 1 : 0;
      else if (n === "\n") continue;
      else if (n >= "0" && n <= "7") {
        let oct = n;
        for (let k = 0; k < 2 && (src[i] ?? "") >= "0" && (src[i] ?? "") <= "7"; k++)
          oct += src[i++];
        out += String.fromCharCode(Number.parseInt(oct, 8) & 0xff);
      } else out += PDF_ESC[n] ?? n;
    } else if (ch === "(") [depth, out] = [depth + 1, out + ch];
    else if (ch === ")") out += --depth > 0 ? ch : "";
    else out += ch;
  }
  return [out, i];
}

function decodePdfHex(raw: string): string {
  const hex = raw.replace(/\s+/g, "");
  const b = Buffer.from(hex.length % 2 === 1 ? `${hex}0` : hex, "hex");
  if (b.length < 2 || b[0] !== 0xfe || b[1] !== 0xff) return b.toString("latin1");
  let out = "";
  for (let i = 2; i + 1 < b.length; i += 2)
    out += String.fromCharCode(((b[i] ?? 0) << 8) | (b[i + 1] ?? 0));
  return out;
}

function extractPdfStreamText(src: string): string {
  const [parts, stack]: [string[], PdfVal[]] = [[], []];
  let [i, inText, hasText] = [0, false, false];
  let [arr, lastTy]: [PdfVal[] | null, number | undefined] = [null, undefined];
  const emit = (s: string) => {
    if (!s) return;
    parts.push(s);
    hasText = true;
  };
  const push = (v: PdfVal) => (arr ? arr.push(v) : inText && stack.length < 32 ? stack.push(v) : 0);
  while (i < src.length) {
    const ch = src[i] ?? "";
    if (/\s/.test(ch)) i++;
    else if (ch === "%") while (i < src.length && src[i] !== "\n" && src[i] !== "\r") i++;
    else if (ch === "(") {
      const [v, nxt] = decodePdfLiteral(src, i);
      push(v);
      i = nxt;
    } else if (ch === "<" && src[i + 1] !== "<") {
      const end = src.indexOf(">", i + 1);
      if (end < 0) break;
      push(decodePdfHex(src.slice(i + 1, end)));
      i = end + 1;
    } else if (ch === "[" && !arr) [arr, i] = [[], i + 1];
    else if (ch === "]" && arr) {
      const done = arr;
      [arr, i] = [null, i + 1];
      push(done);
    } else {
      const st = i;
      if (ch === "/") i++;
      while (i < src.length && !PDF_DELIM.test(src[i] ?? "")) i++;
      if (i === st) {
        i++;
        continue;
      }
      const tok = src.slice(st, i);
      if (ch === "/") push(tok);
      else if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(tok)) push(Number(tok));
      else if (!arr) {
        const top = stack.at(-1);
        if (tok === "BT") [inText, hasText, lastTy] = [true, false, undefined];
        else if (tok === "ET") {
          if (hasText) parts.push("\n");
          inText = false;
        } else if (inText) {
          if (tok === "Tj" && typeof top === "string") emit(top);
          else if ((tok === "'" || tok === '"') && typeof top === "string") {
            parts.push("\n");
            emit(top);
          } else if (tok === "TJ" && Array.isArray(top)) {
            for (const v of top) {
              if (typeof v === "string") emit(v);
              else if (typeof v === "number" && v < -120 && !parts.at(-1)?.endsWith(" "))
                parts.push(" ");
            }
          } else if (tok === "T*") parts.push("\n");
          else if (tok === "Td" || tok === "TD") {
            const [tx, ty] = [Number(stack.at(-2) ?? 0), Number(top ?? 0)];
            if (Math.abs(ty) > 0.01) parts.push("\n");
            else if (tx > 1 && !parts.at(-1)?.endsWith(" ")) parts.push(" ");
          } else if (tok === "Tm" && stack.length >= 6) {
            const ty = Number(top ?? 0);
            if (lastTy !== undefined && Math.abs(ty - lastTy) > 0.5) parts.push("\n");
            lastTy = ty;
          }
        }
        stack.length = 0;
      }
    }
  }
  return parts.join("");
}

function extractPdfArrayRefs(dict: string, key: string): number[] | undefined {
  const m = new RegExp(`${key}\\s*\\[`).exec(dict);
  if (!m) return undefined;
  const start = m.index + m[0].length;
  const end = dict.indexOf("]", start);
  if (end < 0) return undefined;
  return [...dict.slice(start, end).matchAll(/(\d+)\s+\d+\s+R\b/g)].map((r) => Number(r[1]));
}

function hasEncryptedTrailer(
  s: string,
  streamRanges: readonly (readonly [number, number])[],
): boolean {
  const re = /\btrailer\s*<</g;
  for (let m = re.exec(s); m; m = re.exec(s)) {
    const start = m.index;
    if (streamRanges.some(([a, b]) => start >= a && start < b)) continue;
    let [i, depth] = [start + m[0].length, 1];
    while (i + 1 < s.length && depth > 0) {
      if (s[i] === "<" && s[i + 1] === "<") [depth, i] = [depth + 1, i + 2];
      else if (s[i] === ">" && s[i + 1] === ">") [depth, i] = [depth - 1, i + 2];
      else i++;
    }
    if (/\/Encrypt\s*(?:<<|\d+\s+\d+\s+R\b)/.test(s.slice(start, i))) return true;
    re.lastIndex = i;
  }
  return false;
}

export function extractPdfBuiltin(buf: Buffer, limits?: Partial<ParseLimits>): ParsedDocument {
  if (buf.subarray(0, 1024).indexOf("%PDF-") < 0) throw valErr("Invalid PDF: missing %PDF- header");
  const maxPages = Math.max(1, Math.floor(limits?.maxPages ?? DEFAULT_MAX_PAGES));
  const cap = Math.min(
    limits?.maxUncompressedBytes ?? MAX_UNCOMPRESSED_BYTES,
    MAX_UNCOMPRESSED_BYTES,
  );
  const [s, objs] = [buf.toString("latin1"), new Map<number, PdfObj>()];
  const streamRanges: [number, number][] = [];
  const [objRe, strRe] = [/(\d+)\s+\d+\s+obj\b/g, /\bstream(?:\r\n|\n|\r)/g];
  for (let pos = 0; pos < s.length; ) {
    objRe.lastIndex = pos;
    const m = objRe.exec(s);
    if (!m) break;
    const [id, bStart, endObj] = [
      Number(m[1]),
      m.index + m[0].length,
      s.indexOf("endobj", m.index),
    ];
    if (endObj < 0) break;
    strRe.lastIndex = bStart;
    const sm = strRe.exec(s);
    if (sm && sm.index < endObj) {
      const [dict, dStart] = [s.slice(bStart, sm.index), sm.index + sm[0].length];
      const lit = dict.match(/\/Length\s+(\d+)(?!\s+\d+\s+R)\b/)?.[1];
      const p = lit !== undefined ? dStart + Number(lit) : -1;
      const ok = p >= dStart && p <= buf.length && /^\s{0,16}endstream\b/.test(s.slice(p, p + 32));
      const dEnd = ok ? p : s.indexOf("endstream", dStart);
      if (dEnd < 0) break;
      streamRanges.push([dStart, dEnd]);
      objs.set(id, { dict, stream: buf.subarray(dStart, dEnd) });
      const realEnd = s.indexOf("endobj", dEnd + 9);
      pos = realEnd >= 0 ? realEnd + 6 : dEnd + 9;
    } else {
      objs.set(id, { dict: s.slice(bStart, endObj) });
      pos = endObj + 6;
    }
  }
  if (!objs.size) throw valErr("Invalid PDF: no readable PDF objects");
  for (const [, o] of objs)
    if (/\/Encrypt\s*(?:<<|\d+\s+\d+\s+R\b)/.test(o.dict))
      throw valErr("Encrypted PDF unsupported");
  if (hasEncryptedTrailer(s, streamRanges)) throw valErr("Encrypted PDF unsupported");
  const [pageIds, seen, pageRe] = [
    [] as number[],
    new Set<number>(),
    /\/Type\s*\/Page(?![A-Za-z0-9_])/,
  ];
  let trunc = false;
  const walkIter = (rootId: number): void => {
    const stack: [number, number][] = [[rootId, 0]];
    while (stack.length && !trunc) {
      const top = stack.pop();
      if (!top) break;
      const [id, depth] = top;
      if (depth > MAX_PDF_TREE_DEPTH) throw valErr("PDF page tree exceeds maximum depth");
      if (seen.has(id)) continue;
      if (seen.size >= MAX_PDF_TREE_NODES) throw valErr("PDF page tree exceeds maximum node limit");
      seen.add(id);
      const o = objs.get(id);
      if (!o) continue;
      if (pageRe.test(o.dict)) {
        if (pageIds.length >= maxPages) trunc = true;
        else pageIds.push(id);
        continue;
      }
      const kids = extractPdfArrayRefs(o.dict, "/Kids");
      if (kids) for (let k = kids.length - 1; k >= 0; k--) stack.push([kids[k] ?? 0, depth + 1]);
    }
  };
  for (const [, o] of objs) {
    const ref = /\/Type\s*\/Catalog\b/.test(o.dict)
      ? o.dict.match(/\/Pages\s+(\d+)\s+\d+\s+R\b/)?.[1]
      : undefined;
    if (ref) walkIter(Number(ref));
  }
  if (!pageIds.length)
    for (const [id, o] of objs)
      if (pageRe.test(o.dict)) {
        if (pageIds.length >= maxPages) {
          trunc = true;
          break;
        }
        pageIds.push(id);
      }
  let totalRefs = 0;
  const pages: PdfObj[][] = pageIds.map((pid) => {
    const d = objs.get(pid)?.dict ?? "";
    const arr = extractPdfArrayRefs(d, "/Contents");
    const one = arr ? undefined : d.match(/\/Contents\s+(\d+)\s+\d+\s+R\b/)?.[1];
    const cids = arr ?? (one ? [Number(one)] : []);
    totalRefs += cids.length;
    if (totalRefs > MAX_PDF_CONTENT_REFS)
      throw valErr(`PDF exceeds maximum content stream reference limit (${MAX_PDF_CONTENT_REFS})`);
    return cids.flatMap((cid) => (objs.get(cid)?.stream ? [objs.get(cid) as PdfObj] : []));
  });
  if (!pages.length)
    for (const [, o] of objs)
      if (o.stream) {
        if (pages.length >= maxPages) {
          trunc = true;
          break;
        }
        pages.push([o]);
      }
  let totalDecoded = 0;
  const texts = pages.map((streams) =>
    streams
      .map((o) => {
        const raw = o.stream ?? Buffer.alloc(0);
        let decoded = raw;
        const remain = cap - totalDecoded;
        if (remain <= 0) throw valErr("PDF stream bytes exceed memory limit");
        if (/\/FlateDecode\b/.test(o.dict)) {
          const lim = Math.min(
            remain,
            Math.max(RATIO_FLOOR, Math.max(1, raw.byteLength) * MAX_RATIO),
          );
          try {
            decoded = inflateSync(raw, { maxOutputLength: lim });
          } catch (e) {
            throw valErr(`PDF FlateDecode rejected: ${e instanceof Error ? e.message : String(e)}`);
          }
          checkBudget(raw.byteLength, decoded.byteLength, remain, "PDF FlateDecode stream");
        } else if (raw.byteLength > remain) {
          throw valErr("PDF decoded stream bytes exceed memory limit");
        }
        totalDecoded += decoded.byteLength;
        return extractPdfStreamText(decoded.toString("latin1"));
      })
      .join("\n"),
  );
  const note = trunc ? `truncated to ${maxPages} pages` : undefined;
  return finishDoc(texts.join("\n\n"), limits?.maxChars ?? DEFAULT_MAX_CHARS, pages.length, note);
}
