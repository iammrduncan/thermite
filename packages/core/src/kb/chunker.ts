type C1 = { chunkNo: number; headingPath: string; charStart: number; charEnd: number };
export type KbChunkDraft = Readonly<C1 & { content: string }>;
export type KbChunkOptions = Readonly<{ maxChars?: number; overlapChars?: number }>;
type Blk = Readonly<{ s: number; e: number; p: string; fen: boolean; hd: boolean }>;

const isHi = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLo = (c: number) => c >= 0xdc00 && c <= 0xdfff;
const isWs = (c: number) => c === 32 || (c >= 9 && c <= 13) || c === 0xa0 || c === 0xfeff;
const clamp = (v: number | undefined, d: number, lo: number, hi: number) =>
  Math.max(lo, Math.min(hi, v !== undefined && Number.isFinite(v) ? Math.floor(v) : d));
const hasNonWs = (s: string, a: number, b: number) => {
  for (let i = a; i < b; i++) if (!isWs(s.charCodeAt(i))) return true;
  return false;
};
const isMidPair = (s: string, idx: number) =>
  idx > 0 && idx < s.length && isHi(s.charCodeAt(idx - 1)) && isLo(s.charCodeAt(idx));
const snapEnd = (s: string, min: number, e: number) =>
  e > min && isMidPair(s, e) ? (e - 1 > min ? e - 1 : e + 1) : e;
const snapStart = (s: string, p: number) => (isMidPair(s, p) ? p + 1 : p);

function scanBlocks(content: string): Blk[] {
  const out: Blk[] = [];
  const stack: { lv: number; tx: string }[] = [];
  let path = "";
  let fen: { ch: string; len: number; s: number; p: string } | null = null;
  for (let pos = 0; pos < content.length; ) {
    const nl = content.indexOf("\n", pos);
    const e = nl === -1 ? content.length : nl + 1;
    let first = pos;
    const lim = Math.min(pos + 3, e);
    while (first < lim && content.charCodeAt(first) === 32) first++;
    const ch = first < e ? content.charCodeAt(first) : 0;
    const special = fen ? ch === 96 || ch === 126 : ch === 96 || ch === 126 || ch === 35;
    if (!special) {
      if (!fen) out.push({ s: pos, e, p: path, fen: false, hd: false });
      pos = e;
      continue;
    }
    const raw = nl === -1 ? content.length : nl;
    const lineEnd = raw > pos && content.charCodeAt(raw - 1) === 13 ? raw - 1 : raw;
    const line = content.slice(pos, lineEnd);
    if (fen) {
      const cm = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (cm?.[1]?.[0] === fen.ch && cm[1].length >= fen.len) {
        out.push({ s: fen.s, e, p: fen.p, fen: true, hd: false });
        fen = null;
      }
    } else {
      const fm = /^[ ]{0,3}(`{3,}|~{3,})/.exec(line);
      const fch = fm?.[1]?.[0];
      if (fm?.[1] && fch && (fch !== "`" || !line.slice(fm[0].length).includes("`"))) {
        fen = { ch: fch, len: fm[1].length, s: pos, p: path };
      } else {
        const hm = /^[ ]{0,3}(#{1,6})(?:[ \t]+(.*))?$/.exec(line);
        const tx = hm?.[1] ? (hm[2] ?? "").replace(/[ \t]+#+[ \t]*$/, "").trim() : "";
        if (hm?.[1] && tx) {
          const lv = hm[1].length;
          while (stack.length && (stack[stack.length - 1]?.lv ?? 0) >= lv) stack.pop();
          stack.push({ lv, tx });
          path = stack.map((x) => x.tx).join(" > ");
          out.push({ s: pos, e, p: path, fen: false, hd: true });
        } else out.push({ s: pos, e, p: path, fen: false, hd: false });
      }
    }
    pos = e;
  }
  if (fen) out.push({ s: fen.s, e: content.length, p: fen.p, fen: true, hd: false });
  return out;
}

export function chunkKbDocument(content: string, opts?: KbChunkOptions): KbChunkDraft[] {
  if (!content.trim()) return [];
  const max = clamp(opts?.maxChars, 1000, 200, 4000);
  const ov = clamp(opts?.overlapChars, 150, 0, Math.floor(max / 2));
  const blocks = scanBlocks(content);
  const out: KbChunkDraft[] = [];

  const emit = (a: number, b: number, hp: string) => {
    let [s, e] = [a, b];
    while (s < e && isWs(content.charCodeAt(s))) s++;
    while (e > s && isWs(content.charCodeAt(e - 1))) e--;
    if (s < e) {
      const draft = { chunkNo: out.length, headingPath: hp, charStart: s, charEnd: e };
      out.push({ ...draft, content: content.slice(s, e) });
    }
  };
  const emitLarge = (a: number, b: number, hp: string) => {
    for (let p = a; p < b; ) {
      let cut = Math.min(b, p + max);
      if (cut < b) {
        const mb = p + Math.floor(max * 0.4);
        const nl = content.lastIndexOf("\n", cut - 1);
        const sp = nl >= mb ? -1 : content.lastIndexOf(" ", cut - 1);
        cut = snapEnd(content, p, nl >= mb ? nl + 1 : sp >= mb ? sp + 1 : cut);
      }
      emit(p, cut, hp);
      if (cut >= b) break;
      p = snapStart(content, Math.max(p + 1, cut - ov));
    }
  };

  let [curS, curE, curP, hasBody, last] = [-1, -1, "", false, -1];
  const flush = () => {
    emit(curS, curE, curP);
    curS = -1;
    hasBody = false;
  };
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (!b) continue;
    if (b.hd && curS !== -1 && hasBody) flush();
    if (curS !== -1 && b.e - curS > max) {
      const prevS = curS;
      flush();
      const budget = Math.min(ov, max - (b.e - b.s));
      if (budget > 0 && !b.hd) {
        let [ovS, hitFen] = [-1, false];
        for (let j = last; j >= 0; j--) {
          const prev = blocks[j];
          if (!prev || prev.p !== b.p) break;
          if (prev.s <= prevS || curE - prev.s > budget) {
            hitFen = prev.fen;
            break;
          }
          if (hasNonWs(content, prev.s, prev.e)) ovS = prev.s;
        }
        if (ovS === -1 && !hitFen && last >= 0 && !blocks[last]?.fen)
          ovS = snapStart(content, Math.max(prevS + 1, curE - budget));
        if (ovS !== -1 && b.e - ovS <= max) [curS, curP, hasBody] = [ovS, b.p, true];
      }
    }
    if (b.e - b.s > max) {
      if (curS !== -1) flush();
      emitLarge(b.s, b.e, b.p);
      last = i;
      continue;
    }
    if (curS === -1) curS = b.s;
    [curE, curP, last] = [b.e, b.p, i];
    if (!b.hd && hasNonWs(content, b.s, b.e)) hasBody = true;
  }
  if (curS !== -1) flush();
  return out;
}
