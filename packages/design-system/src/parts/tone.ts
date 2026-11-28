/** A state's kind: good, at work, waits for you, wrong, or one that says nothing. */
export type Tone = "good" | "working" | "needs" | "wrong" | "none";

/** A state as a screen shows it: the word for it, and its kind. The app's server picks both. */
export interface State {
  word: string;
  tone: Tone;
}

/**
 * A state's colours (the brand guide's states): good, working, needs you, wrong, and "none",
 * which says nothing. A state always has a word or a shape beside its colour. The class names are
 * written out whole, since Tailwind reads them from the source.
 */

/** The state's colour as text, an icon or an arrow. */
export const toneText: Record<Tone, string> = {
  good: "text-good",
  needs: "text-needs",
  wrong: "text-wrong",
  working: "text-working",
  none: "text-quiet",
};

/** A chip: minimal hairline border on a transparent surface with semantic state text. */
export const toneChip: Record<Tone, string> = {
  good: "border-border text-good",
  needs: "border-needs-edge text-needs",
  wrong: "border-wrong-edge text-wrong",
  working: "border-border text-working",
  none: "border-border text-idle",
};

/** The dot inside a chip. */
export const toneChipDot: Record<Tone, string> = {
  good: "bg-good",
  needs: "bg-needs",
  wrong: "bg-wrong",
  working: "bg-working",
  none: "bg-idle-dot",
};

/** A dot alone, a bar's part, a line of a picture. */
export const toneMark: Record<Tone, string> = {
  good: "bg-good",
  needs: "bg-needs",
  wrong: "bg-wrong",
  working: "bg-working",
  none: "bg-idle-mark",
};

/** The same, for a line or an area drawn in a picture. */
export const toneStroke: Record<Tone, string> = {
  good: "stroke-good fill-good",
  needs: "stroke-needs fill-needs",
  wrong: "stroke-wrong fill-wrong",
  working: "stroke-working fill-working",
  none: "stroke-idle fill-idle",
};

/** A part of a bar or of a band of records: "says nothing" is paler there than a dot alone. */
export const toneBar: Record<Tone, string> = {
  good: "bg-good fill-good",
  needs: "bg-needs fill-needs",
  wrong: "bg-wrong fill-wrong",
  working: "bg-working fill-working",
  none: "bg-idle-bar fill-idle-bar",
};
