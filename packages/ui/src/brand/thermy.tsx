import { type AvatarLook, Blob } from "@iammrduncan/magnesium/avatars";
import { cn } from "@iammrduncan/magnesium/lib/utils";
import { useThermyAvatarLook } from "./avatar-look.ts";

export {
  DEFAULT_THERMY_LOOK,
  readThermyAvatarLook,
  setThermyAvatarLook,
  THERMY_AVATAR_EVENT,
  THERMY_AVATAR_STORAGE_KEY,
  useThermyAvatarLook,
} from "./avatar-look.ts";

/** Thermy sizes: beside a name (40 px), in cards/empty states (96 px), and hero/login (128 px). */
const SIZE_PX = { small: 40, medium: 96, large: 128 } as const;

export interface ThermyProps {
  size?: keyof typeof SIZE_PX;
  px?: number;
  look?: Partial<AvatarLook> | null;
  follow?: boolean;
  still?: boolean;
  busy?: boolean;
  waiting?: boolean;
  asleep?: boolean;
  pokeSignal?: number;
  label?: string;
  className?: string;
}

/**
 * Thermy character avatar built as a thin wrapper over `@iammrduncan/magnesium/avatars` `<Blob />`.
 * Defaults to Blue Flame Thermy with live pointer-following gaze, blinking, and click-to-poke squish.
 */
export function Thermy({
  size = "medium",
  px,
  look,
  follow = true,
  still = false,
  busy = false,
  waiting = false,
  asleep = false,
  pokeSignal,
  label = "Thermy",
  className,
}: ThermyProps) {
  const resolvedLook = useThermyAvatarLook(look);
  const resolvedPx = px ?? SIZE_PX[size];

  return (
    <Blob
      {...resolvedLook}
      size={resolvedPx}
      follow={!still && follow}
      still={still}
      busy={busy}
      waiting={waiting}
      provider={asleep ? "" : undefined}
      pokeSignal={pokeSignal}
      label={label}
      className={cn(!still && "cursor-pointer", className)}
    />
  );
}
