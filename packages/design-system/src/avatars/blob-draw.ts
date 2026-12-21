/**
 * Pure SVG avatar renderer shared by `fxbot` and Thermite via `@iammrduncan/magnesium`.
 * Ported from `iammrduncan/fxbot` (`packages/ui/src/blob-draw.ts`): soft 3-stop OKLCH shading,
 * blurred specular shine, expressive superellipse eyes, and outline-cut headwear/outfits.
 */
import { type AvatarOutline, outlines, tones } from "./blob-data.ts";

export type Look = {
  shape: string;
  color: string;
  head?: string;
  face?: string;
  outfit?: string;
  tint?: string;
};

export type Eye = {
  w: number;
  h: number;
  lt: number;
  lb: number;
  st: number;
  ct: number;
  cb: number;
  n: number;
};

type Point = [number, number];
type ToneStops = readonly [string, string, string, string, string, string, string, string];

const DEFAULT_OUTLINE: AvatarOutline = outlines.circle ?? {
  face: [50, 50],
  points: "50 9 91 50 50 91 9 50",
};

const DEFAULT_TONE: ToneStops = [
  "#c2ecfe",
  "#79c8fa",
  "#4ca0f1",
  "#2366a4",
  "#004c86",
  "#003667",
  "#2987da",
  "#0d4779",
];

function resolveOutline(shapeName: string): AvatarOutline {
  return outlines[shapeName] ?? DEFAULT_OUTLINE;
}

function resolveTone(colorName: string): ToneStops {
  const ramp = tones[colorName];
  if (ramp && ramp.length >= 8) {
    return [
      ramp[0] ?? DEFAULT_TONE[0],
      ramp[1] ?? DEFAULT_TONE[1],
      ramp[2] ?? DEFAULT_TONE[2],
      ramp[3] ?? DEFAULT_TONE[3],
      ramp[4] ?? DEFAULT_TONE[4],
      ramp[5] ?? DEFAULT_TONE[5],
      ramp[6] ?? DEFAULT_TONE[6],
      ramp[7] ?? DEFAULT_TONE[7],
    ];
  }
  return DEFAULT_TONE;
}

const f = (n: number) => +n.toFixed(2);
const flat: Eye = { w: 10, h: 24, lt: 0, lb: 0, st: 0, ct: 0, cb: 0, n: 2.5 };
const open = (e: Partial<Eye>): Eye => ({ ...flat, ...e });
const smile = open({ w: 13, h: 17, cb: 12, n: 2.2 });
const half = open({ w: 11, h: 22, lt: 0.44, ct: -1.5 });
const shut = open({ w: 14, h: 12, lt: 0.5, lb: 0.5, cb: -6.4, ct: 4.6 });
const wide = open({ w: 13.5, h: 27, n: 2.2 });
const low = open({ w: 9.5, h: 20, lt: 0.14 });

type FeelingSpec = { l: Eye; r: Eye; gaze?: Point; glint?: number };
const DEFAULT_FEELING: FeelingSpec = { l: flat, r: flat };

const feelings: Record<string, FeelingSpec> = {
  bright: DEFAULT_FEELING,
  happy: { l: smile, r: smile, glint: 0 },
  calm: { l: half, r: half },
  focus: {
    l: open({ w: 11, h: 22, lt: 0.17, st: 1.3 }),
    r: open({ w: 11, h: 22, lt: 0.17, st: -1.3 }),
  },
  doubt: { l: half, r: open({ h: 25 }), gaze: [3, 0] },
  wow: { l: wide, r: wide, glint: 1.35 },
  shy: { l: low, r: low, gaze: [-4, 3.5] },
  wink: { l: flat, r: smile },
  asleep: { l: shut, r: shut, glint: 0 },
};

/** Closed Catmull-Rom curve through `points` as cubic Béziers. */
function smooth(points: readonly Point[]): string {
  const at = (i: number): Point => points[(i + points.length) % points.length] ?? [50, 50];
  let d = `M${f(at(0)[0])} ${f(at(0)[1])}`;
  for (let i = 0; i < points.length; i++) {
    const p0 = at(i - 1);
    const p1 = at(i);
    const p2 = at(i + 1);
    const p3 = at(i + 2);
    d += `C${f(p1[0] + (p2[0] - p0[0]) / 6)} ${f(p1[1] + (p2[1] - p0[1]) / 6)} ${f(p2[0] - (p3[0] - p1[0]) / 6)} ${f(p2[1] - (p3[1] - p1[1]) / 6)} ${f(p2[0])} ${f(p2[1])}`;
  }
  return `${d}Z`;
}

/** One superellipse eye outline parameterized by width, height, lid heights, slant, and curvature. */
export function eye(cx: number, cy: number, { w, h, lt, lb, st, ct, cb, n }: Eye): string {
  const hw = w / 2;
  const hh = h / 2;
  const points = Array.from({ length: 40 }, (_, i): Point => {
    const t = (i / 40) * 2 * Math.PI;
    const c = Math.cos(t);
    const s = Math.sin(t);
    const x = hw * Math.sign(c) * Math.abs(c) ** (2 / n);
    const u = x / hw;
    const y = hh * Math.sign(s) * Math.abs(s) ** (2 / n);
    const top = -hh + lt * h + st * u + ct * (1 - u * u);
    const bottom = hh - lb * h - cb * (1 - u * u);
    return [cx + x, cy + (top > bottom ? (top + bottom) / 2 : Math.min(bottom, Math.max(top, y)))];
  });
  return smooth(points);
}

const crossing = (points: readonly Point[], axis: 0 | 1, at: number): Point | null => {
  const otherAxis: 0 | 1 = axis === 0 ? 1 : 0;
  const hits: number[] = [];
  points.forEach((a, i) => {
    const b = points[(i + 1) % points.length];
    if (!b) return;
    if ((a[axis] - at) * (b[axis] - at) <= 0 && a[axis] !== b[axis]) {
      hits.push(
        a[otherAxis] + ((at - a[axis]) / (b[axis] - a[axis])) * (b[otherAxis] - a[otherAxis]),
      );
    }
  });
  return hits.length ? [Math.min(...hits), Math.max(...hits)] : null;
};

const known = new Map<string, { points: Point[]; d: string }>();
function outline(shapeName: string) {
  let found = known.get(shapeName);
  if (!found) {
    const raw = resolveOutline(shapeName).points.split(" ").map(Number);
    const points = Array.from(
      { length: raw.length / 2 },
      (_, i): Point => [raw[2 * i] ?? 50, raw[2 * i + 1] ?? 50],
    );
    found = { points, d: smooth(points) };
    known.set(shapeName, found);
  }
  return found;
}

/** Eye layout metrics for a look at `size` px; redraws bolder at <= 28 px. */
export function layout({ shape, face }: Look, size: number) {
  const entry = resolveOutline(shape);
  const [cx, cy] = entry.face;
  const wideGap = entry.gap;
  const small = size <= 28;
  const [gap, k] =
    face === "glasses"
      ? [25, 0.84]
      : face === "shades"
        ? [24, 0.62]
        : small
          ? [wideGap ? wideGap + 2 : 23, wideGap ? 0.98 : 1.14]
          : [wideGap ?? 21, wideGap ? 0.86 : 1];
  return { cx, cy, gap, k, small };
}

export function feeling(mood: string, k: number) {
  const spec = feelings[mood] ?? DEFAULT_FEELING;
  const gaze: Point = spec.gaze ?? [0, 0];
  const glint = spec.glint ?? 1;
  const sized = (e: Eye): Eye => ({
    ...e,
    w: e.w * k,
    h: e.h * k,
    st: e.st * k,
    ct: e.ct * k,
    cb: e.cb * k,
  });
  return { l: sized(spec.l), r: sized(spec.r), gaze, glint: glint * 2.3 };
}

export const glintAt = (x: number, cy: number, e: Eye): [number, number] => [
  x - e.w * 0.14,
  cy - e.h * 0.24 + e.lt * e.h * 0.5,
];

export const glintShows = (e: Eye) => Math.min(1, Math.max(0, 1.6 - e.lt * 4 - e.cb / 3));

export const fits = (shapeName: string, head: string) =>
  head === "none" || head === "headphones" || !outlines[shapeName]?.hatless;

const line = (d: string, color: string, width: number, more = "") =>
  `<path d="${d}" fill="none" stroke="${color}" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round" ${more}/>`;
const fillPath = (d: string, color: string) => `<path d="${d}" fill="${color}"/>`;

function worn(
  look: Look,
  id: string,
  points: readonly Point[],
  crown: number,
  small: boolean,
  gap: number,
) {
  const { face, outfit, tint = "own" } = look;
  const [cx, cy] = resolveOutline(look.shape).face;
  const head = fits(look.shape, look.head ?? "none") ? look.head : "none";
  const tone = resolveTone(look.color);
  const [hi, mid, lo] =
    tint === "black"
      ? ["var(--blob-ink-hi)", "var(--blob-ink)", "var(--blob-ink-lo)"]
      : tint === "white"
        ? ["#fff", "#f4f4f4", "#cfcfcf"]
        : [tone[3], tone[4], tone[5]];
  const accent = tone[6];
  const shadow = tone[7];
  const paper = "#fff";
  const paperLo = "#c9c9c9";
  const eyesH = small ? 27 : 24;
  const bottom = crossing(points, 0, cx)?.[1] ?? 91;
  const sides = crossing(points, 1, cy) ?? [10, 90];
  const yh = Math.max(crown + 11, cy - eyesH / 2 - 8);
  const ny = Math.max(cy + 15, Math.min(cy + 19, bottom - 15));
  const hx = crossing(points, 1, yh) ?? [cx - 30, cx + 30];
  const cut = (inner: string) => `<g mask="url(#${id}m)">${inner}</g>`;
  const clip = (inner: string) => `<g clip-path="url(#${id}c)">${inner}</g>`;
  const cast = (d: string, width: number, dy = 2.5, opacity = 0.2) =>
    small
      ? ""
      : clip(
          `<path d="${d}" fill="none" stroke="${shadow}" stroke-width="${width}" opacity="${opacity}" filter="url(#${id}s)" transform="translate(0 ${dy})"/>`,
        );
  const cloth = `url(#${id}i)`;
  const card = `url(#${id}p)`;
  const hatEdge = `M-10 ${yh - 5}Q${cx} ${yh + 7} 110 ${yh - 5}`;
  const above = `${hatEdge}V-30H-10Z`;
  const neckEdge = `M-10 ${ny - 5}Q${cx} ${ny + 7} 110 ${ny - 5}`;
  const below = `${neckEdge}V130H-10Z`;
  let under = "";
  let lens = "";
  let frame = "";
  let over = "";

  if (outfit === "blazer") {
    const v = ny + Math.min(15, bottom - ny - 2);
    under +=
      cast(neckEdge, 6, 1.5) +
      cut(
        fillPath(below, cloth) +
          fillPath(
            `M${cx - 12} ${ny - 2}L${cx} ${v}L${cx + 12} ${ny - 2}Q${cx} ${ny + 4} ${cx - 12} ${ny - 2}Z`,
            card,
          ) +
          (small
            ? ""
            : fillPath(
                `M${cx - 2.6} ${ny + 2.6}H${cx + 2.6}L${cx + 1.5} ${ny + 5.6}L${cx + 2.9} ${v - 3}L${cx} ${v}L${cx - 2.9} ${v - 3}L${cx - 1.5} ${ny + 5.6}Z`,
                accent,
              ) +
              line(`M${cx - 12} ${ny - 2}L${cx} ${v}M${cx + 12} ${ny - 2}L${cx} ${v}`, hi, 1.1)),
      );
  }
  if (outfit === "turtleneck") {
    under +=
      cast(neckEdge, 7, 0) +
      cut(
        fillPath(below, cloth) +
          fillPath(
            `M${cx - 22} ${ny - 4}Q${cx} ${ny + 1} ${cx + 22} ${ny - 4}L${cx + 23} ${ny + 3.5}Q${cx} ${ny + 9.5} ${cx - 23} ${ny + 3.5}Z`,
            hi,
          ) +
          (small
            ? ""
            : line(`M${cx - 23} ${ny + 3.5}Q${cx} ${ny + 9.5} ${cx + 23} ${ny + 3.5}`, lo, 0.9)),
      );
  }
  if (outfit === "hoodie") {
    under +=
      cast(neckEdge, 6, 1.5) +
      cut(
        fillPath(below, cloth) +
          fillPath(
            `M${cx - 20} ${ny - 3}Q${cx - 16} ${ny + 12} ${cx} ${ny + 12}Q${cx + 16} ${ny + 12} ${cx + 20} ${ny - 3}Q${cx} ${ny + 6} ${cx - 20} ${ny - 3}Z`,
            hi,
          ) +
          (small ? "" : line(`M${cx - 6} ${ny + 11}v9M${cx + 6} ${ny + 11}v7`, paper, 1.3)),
      );
  }
  if (outfit === "scarf") {
    const a = ny - 3;
    const tail = Math.max(
      cx - 4,
      Math.min(cx + 10, (crossing(points, 1, a + 7)?.[1] ?? cx + 34) - 17),
    );
    under +=
      cast(`M-10 ${a}Q${cx} ${a + 12} 110 ${a}`, 6, 1) +
      cut(
        fillPath(
          `M-10 ${a - 3}Q${cx} ${a + 9} 110 ${a - 3}V${a + 7}Q${cx} ${a + 19} -10 ${a + 7}Z`,
          cloth,
        ) + (small ? "" : line(`M-10 ${a + 2}Q${cx} ${a + 14} 110 ${a + 2}`, hi, 0.9)),
      );
    under +=
      cast(`M${tail + 7} ${a + 8}V${a + 24}`, 7, 1, 0.26) +
      fillPath(
        `M${tail} ${a + 8}Q${tail + 7} ${a + 9} ${tail + 14} ${a + 6}L${tail + 16} ${a + 24}Q${tail + 10} ${a + 26.5} ${tail + 4} ${a + 25}Z`,
        hi,
      ) +
      (small
        ? ""
        : line(
            `M${tail + 5.5} ${a + 25.4}v3M${tail + 9.5} ${a + 25.6}v3.2M${tail + 13.5} ${a + 24.8}v3`,
            hi,
            1.2,
          ));
  }
  if (outfit === "bowtie") {
    const y = ny + 1.5;
    const wing = (s: number) =>
      `M${cx} ${y}C${cx + s * 5} ${y - 7} ${cx + s * 13} ${y - 8} ${cx + s * 15} ${y - 6.5}C${cx + s * 16.5} ${y - 3} ${cx + s * 16.5} ${y + 3} ${cx + s * 15} ${y + 6.5}C${cx + s * 13} ${y + 8} ${cx + s * 5} ${y + 7} ${cx} ${y}Z`;
    under +=
      cast(`M${cx - 12} ${y}H${cx + 12}`, 6, 2, 0.28) +
      fillPath(wing(-1), cloth) +
      fillPath(wing(1), cloth) +
      (small
        ? ""
        : line(
            `M${cx - 4} ${y - 1}L${cx - 12} ${y - 3}M${cx - 4} ${y + 1}L${cx - 12} ${y + 3}M${cx + 4} ${y - 1}L${cx + 12} ${y - 3}M${cx + 4} ${y + 1}L${cx + 12} ${y + 3}`,
            hi,
            0.9,
          )) +
      `<rect x="${cx - 3.2}" y="${y - 3.8}" width="6.4" height="7.6" rx="2.6" fill="${hi}"/>`;
  }
  if (outfit === "badge") {
    const w = 21;
    const h = 15;
    const y = Math.min(ny - 2, bottom - h - 4);
    const x = Math.max(
      cx - w / 2,
      Math.min(cx + 8, (crossing(points, 1, y + h / 2)?.[1] ?? cx + 34) - w - 3),
    );
    const turn = `transform="rotate(-4 ${x + w / 2} ${y + h / 2})"`;
    under +=
      cast(`M${x} ${y + h}H${x + w}`, 4, 1.5, 0.3) +
      `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="2.4" fill="${card}" ${turn}/>` +
      (small
        ? ""
        : `<g ${turn}>${fillPath(`M${x} ${y + 3.6}V${y + 2.4}a2.4 2.4 0 0 1 2.4 -2.4H${x + w - 2.4}a2.4 2.4 0 0 1 2.4 2.4V${y + 3.6}Z`, accent)}<rect x="${x + 3}" y="${y + 6}" width="${w - 6}" height="1.5" rx=".75" fill="${paperLo}"/><rect x="${x + 3}" y="${y + 8.9}" width="${w - 9}" height="1.5" rx=".75" fill="${paperLo}"/></g>`);
  }

  const eyesAt = [cx - gap / 2, cx + gap / 2] as const;
  if (face === "glasses") {
    const w = gap - 2;
    const h = 27;
    const box = (x: number) =>
      `<rect x="${x - w / 2}" y="${cy - h / 2}" width="${w}" height="${h}" rx="${w * 0.46}"`;
    lens += eyesAt
      .map((x) => `${box(x)} fill="#fff" fill-opacity="${look.color === "black" ? 0.08 : 0.28}"/>`)
      .join("");
    frame += eyesAt
      .map(
        (x) =>
          `${box(x)} fill="none" stroke="${mid}" stroke-width="${small ? 3 : 1.9}"/>` +
          (small
            ? ""
            : line(
                `M${x - w * 0.26} ${cy - h * 0.2}L${x - w * 0.14} ${cy - h * 0.31}`,
                "#fff",
                1.3,
                'opacity=".7"',
              )),
      )
      .join("");
    if (!small) {
      frame += clip(
        line(
          `M${eyesAt[0] - w / 2} ${cy - 3}H${sides[0] - 3}M${eyesAt[1] + w / 2} ${cy - 3}H${sides[1] + 3}`,
          mid,
          2.1,
        ),
      );
    }
  }
  if (face === "shades") {
    const w = gap - 1;
    const h = 19;
    const y = cy - 1;
    frame += eyesAt
      .map(
        (x) =>
          `<rect x="${x - w / 2}" y="${y - h / 2}" width="${w}" height="${h}" rx="${h * 0.38}" fill="${cloth}" fill-opacity=".93"/>` +
          (small
            ? ""
            : line(
                `M${x - w * 0.26} ${y - h * 0.02}L${x - w * 0.04} ${y - h * 0.26}`,
                "#fff",
                1.6,
                'opacity=".6"',
              )),
      )
      .join("");
    frame += line(`M${cx - 2} ${y - 4}Q${cx} ${y - 6} ${cx + 2} ${y - 4}`, mid, 2.4);
    if (!small) {
      frame += clip(
        line(
          `M${eyesAt[0] - w / 2} ${y - 3}H${sides[0] - 3}M${eyesAt[1] + w / 2} ${y - 3}H${sides[1] + 3}`,
          mid,
          2.1,
        ),
      );
    }
  }
  if (face === "mustache") {
    const y = Math.min(cy + eyesH / 2 + 7, bottom - 8);
    const row = crossing(points, 1, y + 3) ?? [cx - 21, cx + 21];
    const fit = Math.min(1, (Math.min(cx - row[0], row[1] - cx) - 1) / 20);
    const halfM = (s: number) =>
      `C${cx + s * 1} ${y + 2} ${cx + s * 3} ${y + 3} ${cx + s * 5} ${y + 4}C${cx + s * 11} ${y + 7} ${cx + s * 20} ${y + 6.4} ${cx + s * 19.5} ${y + 0.6}C${cx + s * 19} ${y + 2.6} ${cx + s * 16} ${y + 3.5} ${cx + s * 14} ${y + 0.5}C${cx + s * 11} ${y - 5} ${cx + s * 3} ${y - 6} ${cx} ${y - 2.6}`;
    frame += fillPath(`M${cx} ${y + 0.6}${halfM(fit)}${halfM(-fit)}Z`, cloth);
  }

  if (head === "beanie") {
    const ribs = small
      ? ""
      : Array.from({ length: 15 }, (_, i) => {
          const x = cx - 42 + i * 6;
          return line(`M${x} ${yh - 10.5 + 5.6 * (1 - ((x - cx) / 60) ** 2)}v5.4`, lo, 0.9);
        }).join("");
    over +=
      cast(hatEdge, 7) +
      cut(
        fillPath(above, cloth) +
          fillPath(
            `M-10 ${yh - 12}Q${cx} ${yh} 110 ${yh - 12}V${yh - 5}Q${cx} ${yh + 7} -10 ${yh - 5}Z`,
            hi,
          ) +
          ribs,
      ) +
      `<circle cx="${cx}" cy="${crown - 2.5}" r="${small ? 7 : 6}" fill="${cloth}"/>`;
  }
  if (head === "cap") {
    const right = hx[1];
    over +=
      cast(`M${hx[0]} ${yh + 2}Q${cx} ${yh + 8} ${right + 6} ${yh + 4}`, 6) +
      cut(
        fillPath(above, cloth) +
          (small
            ? ""
            : line(`M${cx} ${crown}Q${cx - 13} ${yh - 7} ${cx - 16} ${yh + 1}`, hi, 1) +
              line(`M${cx} ${crown}Q${cx + 13} ${yh - 7} ${cx + 16} ${yh + 1}`, hi, 1)),
      );
    over += fillPath(
      `M${cx - 14} ${yh + 1.8}C${cx + 2} ${yh + 5.6} ${right - 6} ${yh + 3.6} ${right + 5} ${yh - 1.5}C${right + 10} ${yh + 0.5} ${right + 9} ${yh + 5} ${right + 3} ${yh + 7}C${right - 10} ${yh + 11.5} ${cx - 4} ${yh + 11} ${cx - 14} ${yh + 1.8}Z`,
      hi,
    );
    if (!small) over += `<circle cx="${cx}" cy="${crown + 1.2}" r="2" fill="${hi}"/>`;
  }
  if (head === "beret") {
    const hw = Math.min(40, (hx[1] - hx[0]) / 2 + 7);
    const y = crown + 7;
    over += cast(`M${cx - hw + 4} ${y + 8}Q${cx} ${y + 15} ${cx + hw - 4} ${y + 8}`, 6, 2);
    over += fillPath(
      `M${cx - hw} ${y + 2}C${cx - hw - 1} ${y - 11} ${cx - 10} ${y - 15} ${cx + 8} ${y - 13}C${cx + 26} ${y - 11} ${cx + hw + 5} ${y - 1} ${cx + hw - 1} ${y + 7}C${cx + hw - 12} ${y + 13} ${cx - hw + 8} ${y + 14} ${cx - hw} ${y + 2}Z`,
      cloth,
    );
    if (!small)
      over += line(`M${cx - hw + 6} ${y + 7.5}Q${cx} ${y + 13} ${cx + hw - 5} ${y + 7}`, hi, 1.1);
    over += line(`M${cx + 3} ${y - 13}q.4 -3.4 2.4 -5.2`, mid, small ? 3.4 : 2.4);
  }
  if (head === "headband") {
    const a = yh - 1;
    const r = hx[1];
    over +=
      cast(`M-10 ${a - 3}Q${cx} ${a + 7} 110 ${a - 3}`, 6, 3) +
      cut(
        fillPath(
          `M-10 ${a - 7}Q${cx} ${a + 3} 110 ${a - 7}V${a + 1}Q${cx} ${a + 11} -10 ${a + 1}Z`,
          cloth,
        ) + (small ? "" : line(`M-10 ${a - 3}Q${cx} ${a + 7} 110 ${a - 3}`, hi, 0.9)),
      );
    if (!small) {
      over += fillPath(
        `M${r - 3} ${a - 4}C${r + 3} ${a - 9} ${r + 10} ${a - 9} ${r + 13} ${a - 6}C${r + 9} ${a - 5} ${r + 8} ${a - 3} ${r + 9} ${a}C${r + 5} ${a + 1} ${r + 1} ${a} ${r - 3} ${a - 4}Z`,
        hi,
      );
    }
  }
  if (head === "swoop") {
    over += cast(
      `M${hx[0] - 4} ${yh + 4}C${cx - 18} ${yh - 2} ${cx - 8} ${yh - 8} ${cx + 6} ${yh - 7}C${cx + 18} ${yh - 6} ${cx + 26} ${yh + 1} ${hx[1] + 6} ${yh + 9}`,
      6,
    );
    over += cut(
      fillPath(
        `M-10 ${yh + 8}C${cx - 24} ${yh + 4} ${cx - 12} ${yh - 9} ${cx + 4} ${yh - 8}C${cx + 18} ${yh - 7} ${cx + 26} ${yh + 3} 110 ${yh + 16}V-30H-10Z`,
        cloth,
      ) +
        (small
          ? ""
          : line(
              `M${cx - 14} ${crown + 9}C${cx - 2} ${crown + 5} ${cx + 12} ${crown + 9} ${cx + 22} ${yh - 2}`,
              hi,
              1.1,
            )),
    );
    over += fillPath(
      `M${cx - 6} ${crown + 3}C${cx - 2} ${crown - 7} ${cx + 8} ${crown - 8} ${cx + 13} ${crown - 3}C${cx + 8} ${crown - 3} ${cx + 5} ${crown} ${cx + 4} ${crown + 4}Z`,
      cloth,
    );
  }
  if (head === "headphones") {
    const l = sides[0] - 1.5;
    const r = sides[1] + 1.5;
    const y = cy - 3;
    const control = y + ((crown - 4 - y) * 4) / 3;
    const cup = (x: number, side: number) =>
      `<rect x="${x - 5.6}" y="${cy - 12}" width="11.2" height="22" rx="5.2" fill="${cloth}"/>` +
      (small
        ? ""
        : `<rect x="${x - side * 2.4 - 1.5}" y="${cy - 8}" width="3" height="14" rx="1.5" fill="${hi}"/>`);
    over +=
      line(`M${l} ${y}C${l} ${control} ${r} ${control} ${r} ${y}`, mid, small ? 5 : 3) +
      cast(`M${l + 5} ${cy - 10}V${cy + 8}M${r - 5} ${cy - 10}V${cy + 8}`, 5, 0, 0.3) +
      cup(l, -1) +
      cup(r, 1);
  }

  return { under, lens, frame, over, gradients: [hi, mid, lo] as const };
}

/**
 * Generates the inner `<svg>` markup for an avatar look, namespaced by `id`.
 */
export function drawBlob(look: Look, mood: string, size: number, id: string): string {
  const { points, d } = outline(look.shape);
  const { cx, cy, gap, k, small } = layout(look, size);
  const tone = resolveTone(look.color);
  const light = look.color === "black";
  const crown = resolveOutline(look.shape).crown ?? crossing(points, 0, cx)?.[0] ?? 9;
  const {
    under,
    lens,
    frame,
    over,
    gradients: [hi, mid, lo],
  } = worn(look, id, points, crown, small, gap);
  const { l, r, glint } = feeling(mood, k);
  const ink = light ? "#fafafa" : "#171717";
  const anchored = (svg: string) =>
    svg.replace(
      /<g (mask|clip-path)="([^"]*)">([\s\S]*?)<\/g>/g,
      '<g $1="$2" class="blob-anti"><g class="blob-in">$3</g></g>',
    );
  const one = (side: string, x: number, e: Eye) => {
    const [gx, gy] = glintAt(x, cy, e);
    return (
      `<path class="blob-eye blob-eye-${side}" d="${eye(x, cy, e)}" fill="${ink}" stroke="${ink}" stroke-width="1.1" stroke-linejoin="round"/>` +
      (small || light
        ? ""
        : `<circle class="blob-glint-${side}" cx="${f(gx)}" cy="${f(gy)}" r="${glint || 0.01}" fill="#fff" opacity="${glintShows(e)}"/>`)
    );
  };
  const stem =
    look.shape === "pumpkin"
      ? line(
          `M${cx - 1} ${crown + 4}C${cx - 2} ${crown - 3} ${cx + 1} ${crown - 8} ${cx + 7} ${crown - 9}`,
          tone[4],
          4.5,
        )
      : "";
  const spark =
    look.shape === "flame" && !small && (!look.head || look.head === "none")
      ? `<circle cx="88" cy="13" r="3.6" fill="url(#${id}g)" opacity="0.92"/>`
      : "";
  const coreGlow =
    (look.shape === "flame" || look.shape === "flame_sleek") && look.color === "cobalt"
      ? `<ellipse cx="50" cy="72" rx="18" ry="15" fill="#eefaff" opacity="0.48" filter="url(#${id}b)"/>`
      : "";
  const stop = (offset: number | string, color: string) =>
    `<stop offset="${offset}" style="stop-color:${color}"/>`;
  return `<defs><clipPath id="${id}c"><path d="${d}"/></clipPath><mask id="${id}m" maskUnits="userSpaceOnUse" x="-30" y="-30" width="160" height="160"><path d="${d}" fill="#fff" stroke="#fff" stroke-width="3.4"/></mask><linearGradient id="${id}g" gradientUnits="userSpaceOnUse" x1="1" y1="-20" x2="99" y2="120">${stop(0, tone[0])}${stop(0.58, tone[1])}${stop(1, tone[2])}</linearGradient><linearGradient id="${id}i" x1="0" y1="0" x2=".5" y2="1">${stop(0, hi)}${stop(0.55, mid)}${stop(1, lo)}</linearGradient><linearGradient id="${id}p" x1="0" y1="0" x2=".5" y2="1">${stop(0, "#fff")}${stop(1, "#e4e4e4")}</linearGradient><filter id="${id}b" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="9"/></filter><filter id="${id}s" x="-30%" y="-30%" width="160%" height="160%"><feGaussianBlur stdDeviation="2.6"/></filter></defs><g class="blob-body"><g class="blob-lean">${stem}<path d="${d}" fill="url(#${id}g)"/><g clip-path="url(#${id}c)"><ellipse class="blob-shine" cx="34" cy="${crown + 14}" rx="24" ry="15" fill="#fff" opacity="${light ? 0.16 : 0.55}" filter="url(#${id}b)"/>${coreGlow}</g>${spark}${light ? `<path d="${d}" fill="none" stroke="#fff" stroke-opacity=".16" stroke-width="1.5"/>` : ""}<g class="blob-far">${anchored(under)}</g><g class="blob-mid">${anchored(lens)}</g><g class="blob-eyes">${one("l", cx - gap / 2, l)}${one("r", cx + gap / 2, r)}</g><g class="blob-mid">${anchored(frame)}</g><g class="blob-far">${anchored(over)}</g></g></g>`;
}
