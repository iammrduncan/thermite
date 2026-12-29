import type { AvatarLook } from "@iammrduncan/magnesium/avatars";
import { cn } from "@iammrduncan/magnesium/lib/utils";
import { lazy, Suspense } from "react";

export interface MarkProps {
  className?: string;
  look?: Partial<AvatarLook> | null;
  size?: number;
  follow?: boolean;
  still?: boolean;
  busy?: boolean;
  waiting?: boolean;
  asleep?: boolean;
  pokeSignal?: number;
  label?: string;
}

const loadMarkBlob = () => import("./mark-blob.tsx");
const LazyMarkBlob = lazy(loadMarkBlob);

/** Preloads the live `<Blob />` renderer during shell bootstrap so `<M.Frame>` mounts without fallback swap. */
export function preloadBrandMark(): Promise<unknown> {
  return loadMarkBlob();
}

function StaticFlameFallback({ size, className }: { size: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 100 100"
      aria-hidden="true"
      className={cn(size >= 38 ? "size-10" : "size-7", "shrink-0", className)}
    >
      <path
        d="M52 7C47 16 41 24 35 32C28 31 19 32 15 39C11 47 12 61 15 72C21 85 35 93 50 93C67 93 81 84 86 70C90 57 88 41 85 30C82 23 76 26 70 32C65 25 60 15 52 7Z"
        fill="var(--brand-accent)"
      />
    </svg>
  );
}

/**
 * Thermite's brand mark: live 40 px Blue Flame `<Blob />` in sidebars (with pointer-following
 * gaze, blinking, and click-to-poke squish), lazily loading the avatar outline tables so the
 * eager SPA entry stays compact while matching the static flame silhouette on frame 0.
 */
export function Mark(props: MarkProps) {
  const inferredTiny =
    props.size === undefined && /(?:^|\s)size-[45]\b/.test(props.className ?? "");
  const inferredCompact =
    !inferredTiny && props.size === undefined && /(?:^|\s)size-[67]\b/.test(props.className ?? "");
  const resolvedSize = props.size ?? (inferredTiny ? 20 : inferredCompact ? 28 : 40);

  return (
    <Suspense fallback={<StaticFlameFallback size={resolvedSize} className={props.className} />}>
      <LazyMarkBlob {...props} />
    </Suspense>
  );
}
