import { useEffect, useMemo, useRef } from "react";
import { cn } from "../lib/utils.ts";
import type {
  AvatarColor,
  AvatarFace,
  AvatarHead,
  AvatarMood,
  AvatarOutfit,
  AvatarShape,
  AvatarTint,
} from "./blob-data.ts";
import {
  drawBlob,
  type Eye,
  eye,
  feeling,
  glintAt,
  glintShows,
  type Look,
  layout,
} from "./blob-draw.ts";

type Point = [number, number];
type Doing = { mood: string; follow: boolean; busy: boolean; waiting: boolean; asleep: boolean };
type Mate = {
  node: SVGSVGElement;
  next: number;
  tick: (t: number) => boolean;
  set: (doing: Doing) => void;
  poke: () => void;
};

// Every avatar on the page shares one animation loop, running frames only while one is moving.
const mates = new Set<Mate>();
let frame = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
let pointer: { x: number; y: number; at: number } | null = null;

const wake = () => {
  clearTimeout(timer);
  if (!frame) frame = requestAnimationFrame(run);
};

function run(t: number) {
  frame = 0;
  let moving = false;
  let next = Infinity;
  for (const mate of mates) {
    if (mate.tick(t)) moving = true;
    next = Math.min(next, mate.next);
  }
  if (moving) frame = requestAnimationFrame(run);
  else if (next < Infinity) timer = setTimeout(wake, Math.max(16, next - performance.now()));
}

function moved(event: PointerEvent) {
  pointer = { x: event.clientX, y: event.clientY, at: performance.now() };
  wake();
}

function join(mate: Mate) {
  if (!mates.size) window.addEventListener("pointermove", moved, { passive: true });
  mates.add(mate);
  wake();
  return () => {
    mates.delete(mate);
    if (!mates.size) {
      window.removeEventListener("pointermove", moved);
      clearTimeout(timer);
      if (frame) {
        cancelAnimationFrame(frame);
        frame = 0;
      }
    }
  };
}

const EYE_KEYS = ["w", "h", "lt", "lb", "st", "ct", "cb", "n"] as const;
const center = (node: Element) => {
  const box = node.getBoundingClientRect();
  return { x: box.left + box.width / 2, y: box.top + box.height / 2, width: box.width };
};

function animate(node: SVGSVGElement, look: Look, size: number, start: Doing): Mate {
  const one = (name: string) => node.querySelector(`.${name}`);
  const lean = one("blob-lean");
  const eyes = one("blob-eyes");
  const shine = one("blob-shine");
  const left = one("blob-eye-l");
  const right = one("blob-eye-r");
  const glints = [one("blob-glint-l"), one("blob-glint-r")] as const;
  const layers = [...node.querySelectorAll(".blob-far, .blob-mid")].map((group) => ({
    group,
    by: group.classList.contains("blob-mid") ? 0.62 : 0.24,
    anti: [...group.querySelectorAll(".blob-anti")],
    inner: [...group.querySelectorAll(".blob-in")],
  }));
  const { cx, cy, gap, k } = layout(look, size);
  const lx = cx - gap / 2;
  const rx = cx + gap / 2;
  let doing = start;
  let shown = "";
  let wanted = feeling(start.mood, k);
  const l: Eye = { ...wanted.l };
  const r: Eye = { ...wanted.r };
  let gx = 0;
  let gy = 0;
  let tilt = 0;
  let near = 0;
  let last = performance.now();
  let glance: Point = [0, 0];
  let nextLook = last + Math.random() * 3000;
  let nextBlink = last + 800 + Math.random() * 4000;
  let blinkAt = -1e9;
  let pokedAt = -1e9;
  let happyUntil = 0;

  function lookAround(t: number) {
    if (t < nextLook) return;
    nextLook = t + (1300 + Math.random() * 3400) * (1 + mates.size / 6);
    const { x, y } = center(node);
    const others = [...mates].filter((mate) => mate.node !== node && mate.node.isConnected);
    const chance = Math.random();
    const picked =
      others.length && chance >= 0.42 && chance < 0.8
        ? others[Math.floor(Math.random() * others.length)]
        : undefined;
    const other = picked ? center(picked.node) : null;
    if (other?.width) {
      const dx = other.x - x;
      const dy = other.y - y;
      const distance = Math.hypot(dx, dy) || 1;
      glance = [(dx / distance) * 7.5, (dy / distance) * 5.5];
    } else {
      glance = chance < 0.42 ? [0, 0] : [(Math.random() - 0.5) * 13, (Math.random() - 0.5) * 8];
    }
  }

  const mate: Mate = {
    node,
    next: Math.min(nextBlink, nextLook),
    set(next) {
      if (doing.busy && !next.busy && !next.asleep) happyUntil = performance.now() + 4000;
      doing = next;
      wake();
    },
    poke() {
      pokedAt = performance.now();
      wake();
    },
    tick(t) {
      if (!lean || !eyes || !left || !right) return false;
      const dt = Math.max(0, Math.min(48, t - last));
      last = t;
      const ease = (ms: number) => 1 - Math.exp(-dt / ms);
      const { busy, waiting, asleep } = doing;
      const activePointer =
        doing.follow && pointer !== null && t - pointer.at < 3200 ? pointer : null;
      const fresh = activePointer !== null;
      const here = activePointer ? center(node) : { x: 0, y: 0, width: 0 };
      let dx = activePointer ? activePointer.x - here.x : 0;
      let dy = activePointer ? activePointer.y - here.y : 0;
      const distance = Math.hypot(dx, dy) || 1;
      const reach = fresh ? Math.min(1, distance / (here.width * 1.5)) : 0;
      dx /= distance;
      dy /= distance;
      let mood = doing.mood;
      let target: Point = [dx * 8.5 * reach, dy * 6.5 * reach];
      let turn = dx * 6 * reach;
      let lift = 0;
      let sx = 1;
      let sy = 1;
      if (asleep) {
        mood = "asleep";
        target = [0, 0];
        turn = 0;
      } else if (waiting) {
        const bob = Math.max(0, Math.sin(t / 300)) ** 3 * (t % 2400 < 940 ? 1 : 0);
        lift = -bob * 5;
        sy += bob * 0.03;
        sx -= bob * 0.03;
        if (!fresh) target = [0, -2];
      } else if (busy) {
        mood = "focus";
        const hop = (t % 1100) / 1100;
        const round = (t % 2600) / 2600;
        const swing = Math.sin(hop * 2 * Math.PI);
        const squash = Math.cos(hop * 4 * Math.PI) * 0.035;
        lift = -Math.abs(swing) * 6;
        turn = swing * 4.5;
        sx += squash;
        sy -= squash;
        target =
          round < 0.1
            ? [0, 0]
            : round < 0.42
              ? [-7, -3.5]
              : round < 0.72
                ? [7, -3]
                : round < 0.92
                  ? [3, 5]
                  : [0, 0];
      } else {
        if (t < happyUntil) mood = "happy";
        if (!fresh && size >= 32) {
          lookAround(t);
          target = glance;
        }
      }
      const since = t - pokedAt;
      const poked = since < 1100;
      if (poked) {
        const tau = since / 1000;
        const wobble = Math.exp(-5 * tau) * Math.sin(17 * tau);
        sx += wobble * 0.17;
        sy -= wobble * 0.17;
        lift -= Math.exp(-6 * tau) * Math.abs(Math.sin(9 * tau)) * 7;
        if (!asleep) mood = "happy";
      }
      if (mood !== shown) {
        shown = mood;
        wanted = feeling(mood, k);
      }
      target = [target[0] + wanted.gaze[0], target[1] + wanted.gaze[1]];

      const moves =
        Math.abs(target[0] - gx) + Math.abs(target[1] - gy) + Math.abs(turn - tilt) > 0.04;
      gx += (target[0] - gx) * ease(55);
      gy += (target[1] - gy) * ease(55);
      tilt += (turn - tilt) * ease(150);
      const close = fresh && distance < here.width * 0.6 ? 1 : 0;
      const widens = Math.abs(close - near) > 0.01;
      near += (close - near) * ease(120);
      let changes = false;
      for (const key of EYE_KEYS) {
        if (Math.abs(wanted.l[key] - l[key]) + Math.abs(wanted.r[key] - r[key]) > 0.01) {
          changes = true;
        }
        l[key] += (wanted.l[key] - l[key]) * ease(85);
        r[key] += (wanted.r[key] - r[key]) * ease(85);
      }
      if (t > nextBlink && !asleep) {
        blinkAt = t;
        nextBlink =
          t + (Math.random() < 0.18 ? 240 : (1800 + Math.random() * 4600) * (1 + mates.size / 12));
      }
      const blinkPart = (t - blinkAt) / 150;
      const blink = blinkPart >= 0 && blinkPart <= 1 && !asleep ? Math.sin(blinkPart * Math.PI) : 0;
      const hopping = busy || waiting || poked;

      if (changes || widens || blink > 0 || blinkPart < 1.3) {
        const lidded = (e: Eye): Eye => ({
          ...e,
          lt: e.lt + (0.5 - e.lt) * blink,
          lb: e.lb + (0.5 - e.lb) * blink,
          w: e.w * (1 + 0.07 * near),
          h: e.h * (1 + 0.07 * near),
        });
        const el = lidded(l);
        const er = lidded(r);
        left.setAttribute("d", eye(lx, cy, el));
        right.setAttribute("d", eye(rx, cy, er));
        const place = (glint: Element | null, x: number, e: Eye) => {
          const [px, py] = glintAt(x, cy, e);
          glint?.setAttribute("cx", px.toFixed(2));
          glint?.setAttribute("cy", py.toFixed(2));
          glint?.setAttribute("r", (wanted.glint || 0.01).toFixed(2));
          glint?.setAttribute("opacity", Math.max(0, glintShows(e) - blink * 2.5).toFixed(2));
        };
        place(glints[0], lx, el);
        place(glints[1], rx, er);
      }
      if (moves || hopping) {
        eyes.setAttribute("transform", `translate(${gx.toFixed(2)} ${gy.toFixed(2)})`);
        shine?.setAttribute(
          "transform",
          `translate(${(-gx * 0.55).toFixed(2)} ${(-gy * 0.55).toFixed(2)})`,
        );
        for (const { group, by, anti, inner } of layers) {
          const x = (gx * by).toFixed(2);
          const y = (gy * by).toFixed(2);
          group.setAttribute("transform", `translate(${x} ${y})`);
          for (const cut of anti)
            cut.setAttribute("transform", `translate(${-Number(x)} ${-Number(y)})`);
          for (const item of inner) item.setAttribute("transform", `translate(${x} ${y})`);
        }
        lean.setAttribute(
          "transform",
          `translate(0 ${lift.toFixed(2)}) rotate(${tilt.toFixed(2)} 50 62) translate(50 92) scale(${sx.toFixed(3)} ${sy.toFixed(3)}) translate(-50 -92)`,
        );
      }
      mate.next = Math.min(
        asleep ? Infinity : nextBlink,
        !asleep && size >= 32 ? nextLook : Infinity,
        t < happyUntil ? happyUntil : Infinity,
        activePointer ? activePointer.at + 3200 : Infinity,
      );
      return moves || hopping || changes || widens || blink > 0;
    },
  };
  return mate;
}

let drawn = 0;
const reducedMotion = () =>
  typeof window !== "undefined" &&
  typeof window.matchMedia === "function" &&
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;

export interface BlobProps {
  shape?: AvatarShape | string;
  color?: AvatarColor | string;
  mood?: AvatarMood | string;
  head?: AvatarHead | string;
  face?: AvatarFace | string;
  outfit?: AvatarOutfit | string;
  tint?: AvatarTint | string;
  size?: number;
  follow?: boolean;
  busy?: boolean;
  waiting?: boolean;
  provider?: string;
  still?: boolean;
  pokeSignal?: number;
  label?: string;
  className?: string;
}

/**
 * Shared Magnesium expressive SVG character avatar (originated in `fxbot`).
 * Supports 34 SDF shapes (including `flame`), 12 OKLCH soft colors, 8 moods, 15 outline-cut
 * accessories, pointer-following gaze/lean, natural shared blinking, and click-to-poke bounce.
 */
export function Blob({
  shape = "flame",
  color = "blue",
  mood = "bright",
  head = "none",
  face = "none",
  outfit = "none",
  tint = "own",
  size = 40,
  follow = false,
  busy = false,
  waiting = false,
  provider,
  still = false,
  pokeSignal,
  label,
  className = "",
}: BlobProps) {
  const svg = useRef<SVGSVGElement>(null);
  const mate = useRef<Mate | null>(null);
  const seen = useRef(false);
  const id = useMemo(() => `mgblob${++drawn}`, []);
  const asleep = provider === "";
  const held = still || reducedMotion();
  const first = useRef(mood);
  const shown = asleep ? "asleep" : busy && !waiting ? "focus" : mood;
  const initialMood = held ? shown : first.current;

  const lookRef = useRef<Look>({ shape, color, head, face, outfit, tint });
  lookRef.current = { shape, color, head, face, outfit, tint };
  const sizeRef = useRef(size);
  sizeRef.current = size;
  const doingRef = useRef<Doing>({ mood, follow, busy, waiting, asleep });
  doingRef.current = { mood, follow, busy, waiting, asleep };

  const html = useMemo(
    () => drawBlob({ shape, color, head, face, outfit, tint }, initialMood, size, id),
    [shape, color, head, face, outfit, tint, initialMood, size, id],
  );

  useEffect(() => {
    if (held || !svg.current) return;
    // Reference `html` so the animator rebinds whenever the SVG DOM is rebuilt.
    void html;
    const live = animate(svg.current, lookRef.current, sizeRef.current, doingRef.current);
    mate.current = live;
    const leave = join(live);
    if (seen.current) live.poke();
    seen.current = true;
    return () => {
      mate.current = null;
      leave();
    };
  }, [html, held]);

  useEffect(() => {
    mate.current?.set({ mood, follow, busy, waiting, asleep });
  }, [mood, follow, busy, waiting, asleep]);

  useEffect(() => {
    if (pokeSignal) mate.current?.poke();
  }, [pokeSignal]);

  return (
    <svg
      ref={svg}
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      viewBox="0 0 100 100"
      width={size}
      height={size}
      data-shape={shape}
      data-busy={busy || undefined}
      data-waiting={waiting || undefined}
      data-asleep={asleep || undefined}
      onPointerDown={() => mate.current?.poke()}
      className={cn("blob block shrink-0 overflow-visible select-none", className)}
      // biome-ignore lint/security/noDangerouslySetInnerHtml: deterministic SVG generated strictly from numeric geometry and allowlisted tokens
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}
