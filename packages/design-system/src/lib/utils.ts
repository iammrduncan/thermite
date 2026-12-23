export { cn } from "cn";

export interface PlatformNavigatorLike {
  readonly userAgentData?: { readonly platform?: string };
  readonly platform?: string;
  readonly userAgent?: string;
}

/**
 * Returns true when running on an Apple platform (macOS, iOS, iPadOS) where `⌘` is the primary
 * command modifier, and false on Windows, Linux, Android, ChromeOS, or SSR (`Ctrl+`).
 */
export function isApplePlatform(nav?: PlatformNavigatorLike): boolean {
  const target =
    nav ?? (typeof navigator !== "undefined" ? (navigator as PlatformNavigatorLike) : undefined);
  if (!target) return false;
  const platform = target.userAgentData?.platform || target.platform || "";
  if (platform) {
    return /mac|iphone|ipad|ipod/i.test(platform);
  }
  return /mac os x|macintosh|iphone|ipad|ipod/i.test(target.userAgent || "");
}

/** Formats a command-modifier keyboard shortcut for the viewer's platform (`⌘B` vs `Ctrl+B`). */
export function formatModShortcut(key: string, apple = isApplePlatform()): string {
  const k = key.length === 1 ? key.toUpperCase() : key;
  return apple ? `⌘${k}` : `Ctrl+${k}`;
}

/**
 * A short description for lists and cards: the first sentence, cut on a word boundary to `max`
 * characters (100 fits two lines on desktop).
 */
export function blurb(text: string | undefined, max = 100): string {
  const flat = (text ?? "").replace(/\s+/g, " ").trim();
  const first = /^.*?[.!?](?=\s|$)/.exec(flat)?.[0] ?? flat;
  if (first.length <= max) return first;
  const cut = first.slice(0, max);
  const word = cut.lastIndexOf(" ");
  return `${(word > max / 2 ? cut.slice(0, word) : cut.slice(0, max - 1)).replace(/[\s,;:–—-]+$/, "")}…`;
}
