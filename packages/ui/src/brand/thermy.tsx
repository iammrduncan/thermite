import { cn } from "@iammrduncan/magnesium/lib/utils";
import { useId } from "react";

/** Thermy's sizes: beside a name, in an empty list, and on a page of its own. */
const SIZE = { small: "size-7", medium: "size-16", large: "size-24" } as const;

const OUTER_FLAME =
  "M35 3C35 3 37.67 8.17 39 10.5C40.33 12.83 42.25 16.89 43 17C43.75 17.11 49 12 49 12C49 12 51.33 17.42 52.5 20.5C53.67 23.58 55.25 27 56 30.5C56.75 34 57.42 37.83 57 41.5C56.58 45.17 55.5 49.5 53.5 52.5C51.5 55.5 48.58 57.92 45 59.5C41.42 61.08 36.33 62 32 62C27.67 62 22.58 61.08 19 59.5C15.42 57.92 12.5 55.5 10.5 52.5C8.5 49.5 7.33 45.08 7 41.5C6.67 37.92 7.75 34.17 8.5 31C9.25 27.83 10.92 25.25 11.5 22.5C12.08 19.75 12 14.5 12 14.5C12 14.5 15.92 18.08 17.5 19.5C19.08 20.92 21.05 23.34 21.5 23C21.95 22.66 22.33 17.5 23.5 15C24.67 12.5 26.58 10 28.5 8C30.42 6 35 3 35 3Z";

/**
 * Thermy's hand-drawn rough-ink illustration with warm layered flame, rosy cheeks, eyes, smile,
 * and floating spark. Keeps its own palette in both light and dark themes.
 */
export function Thermy({ size = "medium" }: { size?: keyof typeof SIZE }) {
  const id = useId();
  const filterId = `${id}-rough-ink`;
  return (
    <svg
      role="img"
      aria-label="Thermy"
      viewBox="-3 -3 70 70"
      className={cn("block flex-none overflow-visible", SIZE[size])}
    >
      <defs>
        <filter
          id={filterId}
          x="-4%"
          y="-4%"
          width="108%"
          height="108%"
          colorInterpolationFilters="sRGB"
        >
          <feTurbulence
            type="fractalNoise"
            baseFrequency={0.16}
            numOctaves={2}
            seed={17}
            result="fiber"
          />
          <feDisplacementMap
            in="SourceGraphic"
            in2="fiber"
            scale={0.45}
            xChannelSelector="R"
            yChannelSelector="G"
          />
        </filter>
      </defs>
      <path d={OUTER_FLAME} fill="#f0712a" opacity={0.2} transform="translate(1.3 1.1)" />
      <path
        d={OUTER_FLAME}
        fill="none"
        stroke="#111315"
        strokeWidth={3.3}
        strokeLinejoin="round"
        opacity={0.12}
        transform="translate(-0.6 0.5)"
      />
      <path
        d={OUTER_FLAME}
        fill="#f0712a"
        stroke="#111315"
        strokeWidth={2.4}
        strokeLinejoin="round"
        filter={`url(#${filterId})`}
      />
      <path
        d="M33.5 15C33.5 15 36.25 19.58 38 22C39.75 24.42 42.25 26.67 44 29.5C45.75 32.33 47.83 35.75 48.5 39C49.17 42.25 49 46.17 48 49C47 51.83 45.17 54.42 42.5 56C39.83 57.58 35.5 58.5 32 58.5C28.5 58.5 24.17 57.58 21.5 56C18.83 54.42 17 51.75 16 49C15 46.25 15.08 42.58 15.5 39.5C15.92 36.42 17.42 33.17 18.5 30.5C19.58 27.83 22 23.5 22 23.5C22 23.5 24.92 28.71 25.5 28.5C26.08 28.29 27.67 23.25 29 21C30.33 18.75 33.5 15 33.5 15Z"
        fill="#ffcf94"
      />
      <path
        d="M33 26C33 26 35.83 29.08 37.5 31C39.17 32.92 41.75 35.08 43 37.5C44.25 39.92 45.17 42.92 45 45.5C44.83 48.08 44.17 51.25 42 53C39.83 54.75 35.33 56 32 56C28.67 56 24.17 54.75 22 53C19.83 51.25 19.17 48.08 19 45.5C18.83 42.92 19.75 39.83 21 37.5C22.25 35.17 24.5 33.42 26.5 31.5C28.5 29.58 33 26 33 26Z"
        fill="#fff6da"
      />
      <path
        d="M11.6 39.5Q11.6 32.5 14.2 27"
        fill="none"
        stroke="#fdfdfd"
        strokeWidth={1.7}
        strokeLinecap="round"
        opacity={0.7}
      />
      <path
        d="M21 56.5Q32 61 43 56.5"
        fill="none"
        stroke="#c8321e"
        strokeWidth={2.2}
        strokeLinecap="round"
        opacity={0.2}
      />
      <ellipse cx={20.4} cy={48.2} rx={3.3} ry={1.9} fill="#ffad7c" opacity={0.9} />
      <ellipse cx={43.6} cy={48.2} rx={3.3} ry={1.9} fill="#ffad7c" opacity={0.9} />
      <ellipse cx={25.2} cy={41.5} rx={3.4} ry={4.6} fill="#111315" />
      <circle cx={24.11} cy={39.75} r={1.22} fill="#fdfdfd" />
      <ellipse cx={38.8} cy={41.5} rx={3.4} ry={4.6} fill="#111315" />
      <circle cx={37.71} cy={39.75} r={1.22} fill="#fdfdfd" />
      <path
        d="M28.4 47.6Q32 48.2 35.6 47.6Q35.46 52.2 32 52.34Q28.54 52.2 28.4 47.6Z"
        fill="#642d24"
        stroke="#111315"
        strokeWidth={1.3}
        strokeLinejoin="round"
      />
      <path d="M30.2 51.41Q32 49.75 33.8 51.41Q32 52.27 30.2 51.41Z" fill="#df482e" />
      <path
        d="M56 2.9Q56.58 5.92 59.6 6.5Q56.58 7.08 56 10.1Q55.42 7.08 52.4 6.5Q55.42 5.92 56 2.9Z"
        fill="#ffcf94"
        stroke="#111315"
        strokeWidth={1.1}
        strokeLinejoin="round"
      />
    </svg>
  );
}
