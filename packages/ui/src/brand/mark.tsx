import { cn } from "@iammrduncan/magnesium/lib/utils";
import { useId } from "react";

/**
 * Thermite's bespoke hand-drawn Thermy mark, tuned for 24-32 px navigation headers.
 * Keeps its warm ink-outlined flame palette in both light and dark themes.
 */
export function Mark({ className }: { className?: string }) {
  const id = useId();
  const titleId = `${id}-mark`;
  return (
    <svg
      aria-hidden="true"
      aria-labelledby={titleId}
      viewBox="0 0 64 64"
      className={cn("block size-7 flex-none", className)}
    >
      <title id={titleId}>Thermite</title>
      <path
        d="M35 3C35 3 37.67 8.17 39 10.5C40.33 12.83 42.25 16.89 43 17C43.75 17.11 49 12 49 12C49 12 51.33 17.42 52.5 20.5C53.67 23.58 55.25 27 56 30.5C56.75 34 57.42 37.83 57 41.5C56.58 45.17 55.5 49.5 53.5 52.5C51.5 55.5 48.58 57.92 45 59.5C41.42 61.08 36.33 62 32 62C27.67 62 22.58 61.08 19 59.5C15.42 57.92 12.5 55.5 10.5 52.5C8.5 49.5 7.33 45.08 7 41.5C6.67 37.92 7.75 34.17 8.5 31C9.25 27.83 10.92 25.25 11.5 22.5C12.08 19.75 12 14.5 12 14.5C12 14.5 15.92 18.08 17.5 19.5C19.08 20.92 21.05 23.34 21.5 23C21.95 22.66 22.33 17.5 23.5 15C24.67 12.5 26.58 10 28.5 8C30.42 6 35 3 35 3Z"
        fill="#f0712a"
        stroke="#111315"
        strokeWidth={3}
        strokeLinejoin="round"
      />
      <path
        d="M33.5 15C33.5 15 36.25 19.58 38 22C39.75 24.42 42.25 26.67 44 29.5C45.75 32.33 47.83 35.75 48.5 39C49.17 42.25 49 46.17 48 49C47 51.83 45.17 54.42 42.5 56C39.83 57.58 35.5 58.5 32 58.5C28.5 58.5 24.17 57.58 21.5 56C18.83 54.42 17 51.75 16 49C15 46.25 15.08 42.58 15.5 39.5C15.92 36.42 17.42 33.17 18.5 30.5C19.58 27.83 22 23.5 22 23.5C22 23.5 24.92 28.71 25.5 28.5C26.08 28.29 27.67 23.25 29 21C30.33 18.75 33.5 15 33.5 15Z"
        fill="#ffcf94"
      />
      <path
        d="M33 26C33 26 35.83 29.08 37.5 31C39.17 32.92 41.75 35.08 43 37.5C44.25 39.92 45.17 42.92 45 45.5C44.83 48.08 44.17 51.25 42 53C39.83 54.75 35.33 56 32 56C28.67 56 24.17 54.75 22 53C19.83 51.25 19.17 48.08 19 45.5C18.83 42.92 19.75 39.83 21 37.5C22.25 35.17 24.5 33.42 26.5 31.5C28.5 29.58 33 26 33 26Z"
        fill="#fff6da"
      />
      <ellipse cx={20.4} cy={48.2} rx={3.6} ry={2.1} fill="#ffad7c" opacity={0.9} />
      <ellipse cx={43.6} cy={48.2} rx={3.6} ry={2.1} fill="#ffad7c" opacity={0.9} />
      <ellipse cx={25} cy={41.5} rx={3.8} ry={5.1} fill="#111315" />
      <circle cx={23.63} cy={39.26} r={1.05} fill="#fdfdfd" />
      <ellipse cx={39} cy={41.5} rx={3.8} ry={5.1} fill="#111315" />
      <circle cx={37.63} cy={39.26} r={1.05} fill="#fdfdfd" />
      <path
        d="M28.2 47.6Q32 48.2 35.8 47.6Q35.65 52.4 32 52.55Q28.35 52.4 28.2 47.6Z"
        fill="#642d24"
        stroke="#111315"
        strokeWidth={1.4}
        strokeLinejoin="round"
      />
      <path d="M30.1 51.56Q32 49.82 33.9 51.56Q32 52.48 30.1 51.56Z" fill="#df482e" />
    </svg>
  );
}
