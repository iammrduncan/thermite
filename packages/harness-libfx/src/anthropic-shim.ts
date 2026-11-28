import type { FxFetch } from "libfx";
import { feedSseLines } from "./sse-usage.ts";

type ShimO = { effort?: string; defaultMaxTokens?: number; onError?: (msg: string) => void };
export type AnthropicShimOptions = Readonly<ShimO>;
type Obj = Record<string, unknown>;
type Think = Readonly<{ type: "thinking"; thinking: string; signature: string }>;
type Block = { kind: string; tIdx: number; think: string; sig: string; args: boolean };
type Ctrl = TransformStreamDefaultController<Uint8Array>;
type Sigs = Map<string, readonly Think[]>;
const EPH = { type: "ephemeral" } as const;
const BUDGETS: Record<string, number> = { low: 2048, medium: 8192, high: 16384, xhigh: 32768 };
const obj = (v: unknown): Obj | null =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : null;
const str = (v: unknown) => (typeof v === "string" ? v : "");
const num = (v: unknown) => (typeof v === "number" ? v : undefined);
const parseArgs = (r: unknown): Obj => {
  try {
    return typeof r === "string" && r.trim() ? (obj(JSON.parse(r)) ?? {}) : {};
  } catch {
    return {};
  }
};
const textOf = (c: unknown): string => {
  if (typeof c === "string") return c;
  if (!Array.isArray(c)) return "";
  return c.map((p) => (obj(p)?.type === "text" ? str(obj(p)?.text) : "")).join("");
};
const sigKeys = (ids: readonly string[], t: string) => {
  const a = ids.length ? [`t:${ids.join(",")}`] : [];
  return t.trim() ? [...a, `s:${t.trim()}`] : a;
};
function userBlocks(c: unknown): Obj[] {
  if (typeof c === "string") return c ? [{ type: "text", text: c }] : [];
  if (!Array.isArray(c)) return [];
  return c.flatMap((raw): Obj[] => {
    const p = obj(raw);
    if (p?.type === "text" && str(p.text)) return [{ type: "text", text: p.text }];
    if (p?.type !== "image_url") return [];
    const m = /^data:([^;]+);base64,(.+)$/.exec(str(obj(p.image_url)?.url));
    const src = m?.[1] && m[2] ? { type: "base64", media_type: m[1], data: m[2] } : null;
    return src ? [{ type: "image", source: src }] : [];
  });
}

function assistantBlocks(m: Obj, sigs: Sigs): Obj[] {
  const text = textOf(m.content);
  const calls = Array.isArray(m.tool_calls) ? m.tool_calls : [];
  const ids = calls.map((c) => str(obj(c)?.id)).filter(Boolean);
  const key = sigKeys(ids, text).find((k) => sigs.has(k));
  const saved = key ? sigs.get(key) : undefined;
  const tools = calls.flatMap((rc): Obj[] => {
    const [c, fn] = [obj(rc), obj(obj(rc)?.function)];
    const name = str(fn?.name);
    if (!c || !name) return [];
    return [{ type: "tool_use", id: str(c.id), name, input: parseArgs(fn?.arguments) }];
  });
  const out: Obj[] = saved ? saved.map((b) => ({ ...b })) : [];
  if (text) out.push({ type: "text", text });
  return [...out, ...tools];
}

function translateReq(body: Obj, sigs: Sigs, opts: AnthropicShimOptions) {
  const sys: Obj[] = [];
  const msgs: { role: "user" | "assistant"; content: Obj[] }[] = [];
  const push = (role: "user" | "assistant", blocks: Obj[]) => {
    if (!blocks.length) return;
    const prev = msgs.at(-1);
    if (prev?.role === role) prev.content.push(...blocks);
    else msgs.push({ role, content: blocks });
  };
  for (const raw of Array.isArray(body.messages) ? body.messages : []) {
    const m = obj(raw);
    if (!m) continue;
    const t = textOf(m.content);
    if ((m.role === "system" || m.role === "developer") && t) sys.push({ type: "text", text: t });
    else if (m.role === "tool")
      push("user", [{ type: "tool_result", tool_use_id: str(m.tool_call_id), content: t }]);
    else if (m.role === "user") push("user", userBlocks(m.content));
    else if (m.role === "assistant") push("assistant", assistantBlocks(m, sigs));
  }
  const tools = (Array.isArray(body.tools) ? body.tools : []).flatMap((rt): Obj[] => {
    const fn = obj(obj(rt)?.function);
    if (!fn || !str(fn.name)) return [];
    const t: Obj = { name: fn.name, input_schema: obj(fn.parameters) ?? { type: "object" } };
    if (str(fn.description)) t.description = fn.description;
    return [t];
  });
  const lastUser = msgs.findLast((m) => m.role === "user" && m.content.length > 0)?.content.at(-1);
  for (const b of [sys.at(-1), tools.at(-1), lastUser]) if (b) b.cache_control = EPH;
  const budget = BUDGETS[str(body.reasoning_effort) || (opts.effort ?? "")];
  const base = num(body.max_completion_tokens) ?? num(body.max_tokens) ?? opts.defaultMaxTokens;
  const maxTokens = budget ? Math.max(base ?? 8192, budget + 4096) : (base ?? 8192);
  const req: Obj = { model: body.model, max_tokens: maxTokens, stream: true, messages: msgs };
  if (sys.length) req.system = sys;
  if (tools.length) req.tools = tools;
  if (budget) req.thinking = { type: "enabled", budget_tokens: budget };
  else if (num(body.temperature) !== undefined) req.temperature = body.temperature;
  return req;
}

function translateSse(res: Response, reqModel: string, sigs: Sigs, onErr?: (msg: string) => void) {
  if (!res.body) return res;
  const enc = new TextEncoder();
  const st = { id: "chatcmpl-anthropic", model: reqModel, role: false, tIdx: -1, stop: "stop" };
  let [text, failed] = ["", false];
  const tok = { in: 0, out: 0, read: null as number | null, write: null as number | null };
  const [toolIds, signed, blocks] = [[] as string[], [] as Think[], new Map<number, Block>()];
  let ctrlRef!: Ctrl;
  const chunk = (choices: Obj[], usage?: Obj) => {
    const p: Obj = { id: st.id, object: "chat.completion.chunk", model: st.model, choices };
    if (usage) p.usage = usage;
    ctrlRef.enqueue(enc.encode(`data: ${JSON.stringify(p)}\n\n`));
  };
  const emit = (delta: Obj) => {
    const d = st.role ? delta : { role: "assistant", ...delta };
    st.role = true;
    chunk([{ index: 0, delta: d, finish_reason: null }]);
  };
  const emitText = (t: string) => {
    text += t;
    emit({ content: t });
  };
  const readUsage = (u: Obj | null) => {
    if (!u) return;
    tok.in = num(u.input_tokens) ?? tok.in;
    tok.out = num(u.output_tokens) ?? tok.out;
    tok.read = num(u.cache_read_input_tokens) ?? tok.read;
    tok.write = num(u.cache_creation_input_tokens) ?? tok.write;
  };
  const sse = feedSseLines((ev) => {
    if (failed) return;
    const idx = num(ev.index) ?? 0;
    const e = blocks.get(idx);
    if (ev.type === "message_start") {
      const m = obj(ev.message);
      st.id = str(m?.id) || st.id;
      st.model = str(m?.model) || st.model;
      readUsage(obj(m?.usage));
    } else if (ev.type === "content_block_start") {
      const b = obj(ev.content_block);
      const kind = str(b?.type);
      if (kind === "tool_use") {
        const id = str(b?.id) || `tool_${st.tIdx + 1}`;
        st.tIdx++;
        toolIds.push(id);
        blocks.set(idx, { kind, tIdx: st.tIdx, think: "", sig: "", args: false });
        const fn = { name: str(b?.name), arguments: "" };
        emit({ tool_calls: [{ index: st.tIdx, id, type: "function", function: fn }] });
      } else {
        const think = str(b?.thinking);
        blocks.set(idx, { kind, tIdx: -1, think, sig: str(b?.signature), args: false });
        if (kind === "text" && str(b?.text)) emitText(str(b?.text));
        else if (kind === "thinking" && think) emit({ reasoning_content: think });
      }
    } else if (ev.type === "content_block_delta") {
      const d = obj(ev.delta);
      if (d?.type === "text_delta" && str(d.text)) emitText(str(d.text));
      else if (d?.type === "thinking_delta" && str(d.thinking)) {
        if (e) e.think += str(d.thinking);
        emit({ reasoning_content: d.thinking });
      } else if (d?.type === "signature_delta" && str(d.signature) && e) e.sig += str(d.signature);
      else if (d?.type === "input_json_delta" && typeof d.partial_json === "string" && e) {
        e.args = true;
        emit({ tool_calls: [{ index: e.tIdx, function: { arguments: d.partial_json } }] });
      }
    } else if (ev.type === "content_block_stop") {
      if (e?.kind === "thinking" && e.sig)
        signed.push({ type: "thinking", thinking: e.think, signature: e.sig });
      else if (e?.kind === "tool_use" && !e.args)
        emit({ tool_calls: [{ index: e.tIdx, function: { arguments: "{}" } }] });
    } else if (ev.type === "message_delta") {
      const r = obj(ev.delta)?.stop_reason;
      if (r !== undefined)
        st.stop = r === "tool_use" ? "tool_calls" : r === "max_tokens" ? "length" : "stop";
      readUsage(obj(ev.usage));
    } else if (ev.type === "message_stop") {
      if (signed.length) for (const k of sigKeys(toolIds, text)) sigs.set(k, [...signed]);
      chunk([{ index: 0, delta: {}, finish_reason: st.stop }]);
      const pt = tok.in + (tok.read ?? 0) + (tok.write ?? 0);
      const u: Obj = { prompt_tokens: pt, completion_tokens: tok.out };
      if (tok.read !== null) u.cache_read_input_tokens = tok.read;
      if (tok.write !== null) u.cache_creation_input_tokens = tok.write;
      chunk([], u);
      ctrlRef.enqueue(enc.encode("data: [DONE]\n\n"));
    } else if (ev.type === "error") {
      failed = true;
      const err = obj(ev.error);
      const [k, m] = [str(err?.type), str(err?.message)];
      const msg = k && m ? `${k}: ${m}` : m || k || "Anthropic stream error";
      onErr?.(msg);
      ctrlRef.error(new Error(msg));
    }
  });
  const run = (c: Ctrl, fn: () => void) => {
    ctrlRef = c;
    fn();
  };
  const xform = new TransformStream<Uint8Array, Uint8Array>({
    transform: (b, c) => run(c, () => sse.push(b)),
    flush: (c) => run(c, () => sse.flush()),
  });
  const headers = new Headers(res.headers);
  headers.set("content-type", "text/event-stream");
  return new Response(res.body.pipeThrough(xform), { status: res.status, headers });
}

type Opts = AnthropicShimOptions;
export function createAnthropicMessagesFetch(inner: FxFetch, opts: Opts = {}): FxFetch {
  const sigs: Sigs = new Map();
  const [enc, dec] = [new TextEncoder(), new TextDecoder()];
  return async (input, init) => {
    const b = init.body;
    if (!input.includes("/chat/completions") || !b) return inner(input, init);
    const bytes = b instanceof Uint8Array ? b : b instanceof ArrayBuffer ? new Uint8Array(b) : null;
    const raw = typeof b === "string" ? b : bytes ? dec.decode(bytes) : null;
    const parsed = raw !== null ? obj(JSON.parse(raw)) : null;
    if (!parsed) return inner(input, init);
    const headers = new Headers(init.headers);
    const auth = headers.get("authorization");
    if (auth) {
      headers.set("x-api-key", auth.replace(/^Bearer\s+/i, ""));
      headers.delete("authorization");
    }
    if (!headers.has("anthropic-version")) headers.set("anthropic-version", "2023-06-01");
    headers.set("content-type", "application/json");
    const u = new URL(input);
    u.pathname = u.pathname.replace(/(?:\/v1)?\/chat\/completions$/, "/v1/messages");
    const body = enc.encode(JSON.stringify(translateReq(parsed, sigs, opts)));
    const res = await inner(u.toString(), { ...init, headers, body });
    return res.ok ? translateSse(res, str(parsed.model), sigs, opts.onError) : res;
  };
}
