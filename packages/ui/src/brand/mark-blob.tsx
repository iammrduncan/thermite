import { Blob } from "@iammrduncan/magnesium/avatars";
import { cn } from "@iammrduncan/magnesium/lib/utils";
import { useThermyAvatarLook } from "./avatar-look.ts";
import type { MarkProps } from "./mark.tsx";

export default function MarkBlob({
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
