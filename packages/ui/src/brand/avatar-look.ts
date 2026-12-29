import {
  type AvatarLook,
  FLAME_AVATAR_LOOK,
  normalizeAvatarLook,
} from "@iammrduncan/magnesium/avatars";
import { useEffect, useState } from "react";

/** Default Thermite mascot look: Blue Flame Thermy (`shape: "flame"`, `color: "blue"`, `mood: "bright"`). */
export const DEFAULT_THERMY_LOOK: AvatarLook = FLAME_AVATAR_LOOK;
export const THERMY_AVATAR_STORAGE_KEY = "thermite-theme-avatar";
export const THERMY_AVATAR_EVENT = "thermite:avatar-look";

let cachedAvatarLook: AvatarLook | null = null;

/** Reads the persisted Thermy avatar look (falling back to boot theme, then Blue Flame Thermy). */
export function readThermyAvatarLook(): AvatarLook {
  if (cachedAvatarLook) return cachedAvatarLook;
  if (typeof window === "undefined") return DEFAULT_THERMY_LOOK;
  const bootAvatar = (
    window as {
      __THERMITE_BOOT_THEME__?: { avatar?: Partial<Record<keyof AvatarLook, unknown>> | null };
    }
  ).__THERMITE_BOOT_THEME__?.avatar;
  if (bootAvatar && typeof bootAvatar === "object" && !Array.isArray(bootAvatar)) {
    return normalizeAvatarLook(bootAvatar, DEFAULT_THERMY_LOOK);
  }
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
