/**
 * Neutral bespoke geometric emblem for the Magnesium gallery (`brand` slot demo).
 * Uses a clean faceted element monogram rather than a stock outline icon inside a gradient box.
 */
export function GalleryMark() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      className="size-6 flex-none text-foreground"
      fill="none"
    >
      <polygon
        points="6,2 18,2 22,6 22,18 18,22 6,22 2,18 2,6"
        className="fill-foreground stroke-foreground"
        strokeWidth="1.25"
        strokeLinejoin="round"
      />
      <text
        x="12"
        y="15.25"
        textAnchor="middle"
        className="fill-background font-sans text-[10px] font-semibold tracking-tight"
      >
        Mg
      </text>
    </svg>
  );
}

/**
 * Neutral bespoke geometric crystal-lattice artwork for the Magnesium gallery (`art` slot demo).
 * Demonstrates host-supplied `Empty` / `Lone` artwork without stock AI sparkle icons.
 */
export function GalleryArt({ size = "medium" }: { size?: "small" | "medium" | "large" }) {
  const dim = size === "large" ? "size-16" : size === "small" ? "size-7" : "size-12";
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 48 48"
      className={`${dim} flex-none text-brand-accent`}
      fill="none"
    >
      <polygon
        points="24,4 41,14 41,34 24,44 7,34 7,14"
        className="fill-brand-accent-tint stroke-current"
        strokeWidth="1.75"
        strokeLinejoin="round"
      />
      <polygon
        points="24,13 33,18.5 33,29.5 24,35 15,29.5 15,18.5"
        className="stroke-current"
        strokeWidth="1.5"
        strokeLinejoin="round"
        strokeOpacity="0.65"
      />
      <line x1="24" y1="4" x2="24" y2="13" stroke="currentColor" strokeWidth="1.5" />
      <line x1="41" y1="34" x2="33" y2="29.5" stroke="currentColor" strokeWidth="1.5" />
      <line x1="7" y1="34" x2="15" y2="29.5" stroke="currentColor" strokeWidth="1.5" />
      <circle cx="24" cy="24" r="2.25" fill="currentColor" />
    </svg>
  );
}
