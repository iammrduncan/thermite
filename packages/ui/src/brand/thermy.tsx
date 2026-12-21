import {
  type AvatarLook,
  Blob,
  FLAME_AVATAR_LOOK,
  normalizeAvatarLook,
} from "@iammrduncan/magnesium/avatars";
import { cn } from "@iammrduncan/magnesium/lib/utils";
import { useEffect, useState } from "react";

/** Default Thermite mascot look: Blue Flame Thermy (`shape: "flame"`, `color: "blue"`, `mood: "bright"`). */
export const DEFAULT_THERMY_LOOK: AvatarLook = FLAME_AVATAR_LOOK;
export const THERMY_AVATAR_STORAGE_KEY = "thermite-theme-avatar";
export const THERMY_AVATAR_EVENT = "thermite:avatar-look";

let cachedAvatarLook: AvatarLook | null = null;

/** Reads the persisted Thermy avatar look (falling back to Blue Flame Thermy). */
export function readThermyAvatarLook(): AvatarLook {
  if (cachedAvatarLook) return cachedAvatarLook;
  if (typeof window === "undefined") return DEFAULT_THERMY_LOOK;
  try {
    const raw = window.localStorage.getItem(THERMY_AVATAR_STORAGE_KEY);
    if (!raw) return DEFAULT_THERMY_LOOK;
    const parsed = JSON.parse(raw) as Partial<Record<keyof AvatarLook, unknown>>;
    return normalizeAvatarLook(parsed, DEFAULT_THERMY_LOOK);
  } catch {
    return DEFAULT_THERMY_LOOK;
  }
}

/**
 * Updates the active Thermy avatar look in memory and `localStorage`, notifying all mounted
 * `<Thermy />` and `<Mark />` instances immediately. Pass `null` to reset to Blue Flame Thermy.
 */
export function setThermyAvatarLook(next: Partial<AvatarLook> | null): AvatarLook {
  const resolved = next ? normalizeAvatarLook(next, DEFAULT_THERMY_LOOK) : DEFAULT_THERMY_LOOK;
  cachedAvatarLook = next ? resolved : null;
  if (typeof window !== "undefined") {
    try {
      if (next) {
        window.localStorage.setItem(THERMY_AVATAR_STORAGE_KEY, JSON.stringify(resolved));
      } else {
        window.localStorage.removeItem(THERMY_AVATAR_STORAGE_KEY);
      }
    } catch {
      // Storage unavailable; in-memory override still updates live avatars.
    }
    window.dispatchEvent(new CustomEvent(THERMY_AVATAR_EVENT, { detail: resolved }));
  }
  return resolved;
}

/** React hook returning the active Thermy avatar look, with optional per-instance `override`. */
export function useThermyAvatarLook(override?: Partial<AvatarLook> | null): AvatarLook {
  const [persisted, setPersisted] = useState<AvatarLook>(readThermyAvatarLook);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const sync = () => {
      cachedAvatarLook = null;
      setPersisted(readThermyAvatarLook());
    };
    const onLocal = () => setPersisted(readThermyAvatarLook());
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === THERMY_AVATAR_STORAGE_KEY) sync();
    };
    window.addEventListener(THERMY_AVATAR_EVENT, onLocal);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(THERMY_AVATAR_EVENT, onLocal);
      window.removeEventListener("storage", onStorage);
    };
  }, []);

  if (!override) return persisted;
  return normalizeAvatarLook(override, persisted);
}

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
