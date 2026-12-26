// @ts-check
// Shared pure mapping between public website routes and per-page Open Graph PNG paths.

export const OG_IMAGE_WIDTH = 1200;
export const OG_IMAGE_HEIGHT = 630;

/**
 * Maps a website route pathname (e.g. `/`, `/pricing/`, `/docs/tutorials/install/`,
 * `/api/runs/start/`, `/404.html`) to its per-page OG image URL path (`/og/<key>.png`).
 * @param {string} pathname
 * @returns {string}
 */
export function ogImagePathForRoute(pathname) {
  let clean = String(pathname || "/").trim();
  const qIdx = clean.indexOf("?");
  if (qIdx >= 0) clean = clean.slice(0, qIdx);
  const hIdx = clean.indexOf("#");
  if (hIdx >= 0) clean = clean.slice(0, hIdx);
  clean = clean.replace(/\/index\.html$/i, "/").replace(/\.html$/i, "");
  clean = clean.replace(/^\/+|\/+$/g, "");
  if (!clean) return "/og/home.png";
  if (clean === "404") return "/og/404.png";
  const segments = clean
    .split("/")
    .filter(Boolean)
    .map((seg) => seg.replace(/[^a-zA-Z0-9._-]+/g, "-"));
  return `/og/${segments.join("/")}.png`;
}

/**
 * Maps an `out/`-relative HTML file path (e.g. `index.html`, `404.html`,
 * `docs/tutorials/install/index.html`) to its `out/`-relative OG PNG path (`og/...png`).
 * @param {string} htmlRelPath
 * @returns {string}
 */
export function ogImageRelPathForHtmlFile(htmlRelPath) {
  const norm = String(htmlRelPath || "").replaceAll("\\", "/");
  if (norm === "index.html") return "og/home.png";
  if (norm === "404.html") return "og/404.png";
  return ogImagePathForRoute(`/${norm}`).slice(1);
}
