/**
 * Avatar look types, enums, defaults, and sanitizer (tree-shakeable without SVG outline tables).
 */
export interface AvatarOutline {
  readonly face: readonly [number, number];
  readonly crown?: number;
  readonly gap?: number;
  readonly hatless?: boolean;
  readonly points: string;
}

export const AVATAR_SHAPES = [
  "flame",
  "flame_sleek",
  "circle",
  "cloud",
  "squircle",
  "star",
  "clover",
  "heart",
  "flower",
  "egg",
  "bean",
  "triangle",
  "diamond",
  "sparkle",
  "hexagon",
  "pumpkin",
  "mochi",
  "gumdrop",
  "toast",
  "arch",
  "pill",
  "drop",
  "peanut",
  "puff",
  "mushroom",
  "bear",
  "cat",
  "mouse",
  "bunny",
  "frog",
  "imp",
  "bot",
  "ghost",
  "sprout",
] as const;

export type AvatarShape = (typeof AVATAR_SHAPES)[number];

export const AVATAR_COLORS = [
  "blue",
  "cobalt",
  "teal",
  "green",
  "amber",
  "orange",
  "red",
  "pink",
  "purple",
  "brown",
  "gray",
  "black",
] as const;

export type AvatarColor = (typeof AVATAR_COLORS)[number];

export const AVATAR_MOODS = [
  "bright",
  "happy",
  "calm",
  "focus",
  "doubt",
  "wow",
  "shy",
  "wink",
] as const;

export type AvatarMood = (typeof AVATAR_MOODS)[number];

export const AVATAR_HEADS = [
  "none",
  "headphones",
  "beanie",
  "cap",
  "beret",
  "headband",
  "swoop",
] as const;

export type AvatarHead = (typeof AVATAR_HEADS)[number];

export const AVATAR_FACES = ["none", "glasses", "shades", "mustache"] as const;
export type AvatarFace = (typeof AVATAR_FACES)[number];

export const AVATAR_OUTFITS = [
  "none",
  "blazer",
  "turtleneck",
  "hoodie",
  "scarf",
  "bowtie",
  "badge",
] as const;

export type AvatarOutfit = (typeof AVATAR_OUTFITS)[number];

export const AVATAR_TINTS = ["own", "black", "white"] as const;
export type AvatarTint = (typeof AVATAR_TINTS)[number];

export interface AvatarLook {
  readonly shape: AvatarShape;
  readonly color: AvatarColor;
  readonly mood: AvatarMood;
  readonly head: AvatarHead;
  readonly face: AvatarFace;
  readonly outfit: AvatarOutfit;
  readonly tint: AvatarTint;
}

export const PLAIN_AVATAR_LOOK: AvatarLook = {
  shape: "circle",
  color: "blue",
  mood: "bright",
  head: "none",
  face: "none",
  outfit: "none",
  tint: "own",
};

export const FLAME_AVATAR_LOOK: AvatarLook = {
  shape: "flame",
  color: "blue",
  mood: "bright",
  head: "none",
  face: "none",
  outfit: "none",
  tint: "own",
};

const SHAPE_SET = new Set<string>(AVATAR_SHAPES);
const COLOR_SET = new Set<string>(AVATAR_COLORS);
const MOOD_SET = new Set<string>(AVATAR_MOODS);
const HEAD_SET = new Set<string>(AVATAR_HEADS);
const FACE_SET = new Set<string>(AVATAR_FACES);
const OUTFIT_SET = new Set<string>(AVATAR_OUTFITS);
const TINT_SET = new Set<string>(AVATAR_TINTS);

/** Validates a partial persisted avatar look against the allowed Magnesium sets. */
export function normalizeAvatarLook(
  input?: Partial<Record<keyof AvatarLook, unknown>> | null,
  fallback: AvatarLook = FLAME_AVATAR_LOOK,
): AvatarLook {
  if (!input || typeof input !== "object") return fallback;
  const pick = <T extends string>(raw: unknown, allowed: ReadonlySet<string>, def: T): T =>
    typeof raw === "string" && allowed.has(raw) ? (raw as T) : def;
  return {
    shape: pick(input.shape, SHAPE_SET, fallback.shape),
    color: pick(input.color, COLOR_SET, fallback.color),
    mood: pick(input.mood, MOOD_SET, fallback.mood),
    head: pick(input.head, HEAD_SET, fallback.head),
    face: pick(input.face, FACE_SET, fallback.face),
    outfit: pick(input.outfit, OUTFIT_SET, fallback.outfit),
    tint: pick(input.tint, TINT_SET, fallback.tint),
  };
}
