import { type AvatarLook, Blob } from "@iammrduncan/magnesium/avatars";
import { cn } from "@iammrduncan/magnesium/lib/utils";
import { useThermyAvatarLook } from "./thermy.tsx";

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

/**
 * Thermite's brand mark: live 40 px Blue Flame `<Blob />` in sidebars (with pointer-following
 * gaze, blinking, and click-to-poke squish), automatically switching to optical bold small-size
 * redraw when rendered at compact sizes (`size <= 28` or `size-4`/`size-5`/`size-6`/`size-7`).
 */
export function Mark({
  className,
  look,
  size,
  follow = true,
  still,
  busy = false,
  waiting = false,
  asleep = false,
  pokeSignal,
  label,
}: MarkProps) {
  const resolvedLook = useThermyAvatarLook(look);
  const inferredTiny = size === undefined && /(?:^|\s)size-[45]\b/.test(className ?? "");
  const inferredCompact =
    !inferredTiny && size === undefined && /(?:^|\s)size-[67]\b/.test(className ?? "");
  const resolvedSize = size ?? (inferredTiny ? 20 : inferredCompact ? 28 : 40);
  const resolvedStill = still ?? inferredTiny;

  return (
    <Blob
      {...resolvedLook}
      size={resolvedSize}
      follow={!resolvedStill && follow}
      still={resolvedStill}
      busy={busy}
      waiting={waiting}
      provider={asleep ? "" : undefined}
      pokeSignal={pokeSignal}
      label={label}
      className={cn(
        resolvedSize >= 38 ? "size-10" : "size-7",
        !resolvedStill && "cursor-pointer",
        className,
      )}
    />
  );
}
