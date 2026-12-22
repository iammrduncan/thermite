// @ts-check
// Browser half of the Black Glass theme: runs the burn behind the app, and only while it can be
// seen (this theme active, on the Glass surface, with transparency allowed).
import { startBurn } from "./burn.mjs";

const THEME = "theme-black-glass";
const FADE_MS = 700;
const DISPOSE = Symbol.for(`thermite.${THEME}.dispose`);

// Section headings and hints sit straight on the canvas, with no pane behind them. A tight black
// halo keeps them readable over the fire, the way subtitles are. Text on light fills
// is dark, so it takes none. The canvas color is see-through on Glass, so where the app uses it as
// ink (dark letters on a light avatar) it is put back to solid.
const GLASS_CSS = `
:root[data-theme="${THEME}"][data-ui-style="glass"] body {
  text-shadow: 0 0 1px #000, 0 0 2px #000, 0 0 3px #000, 0 0 5px #000, 0 0 9px #000, 0 0 14px #000;
}
:root[data-theme="${THEME}"][data-ui-style="glass"] button {
  text-shadow: inherit;
}
:root[data-theme="${THEME}"][data-ui-style="glass"]
  :is(.bg-primary, .bg-foreground, .bg-toast, .bg-brand-accent, input, textarea, select) {
  text-shadow: none;
}
:root[data-theme="${THEME}"][data-ui-style="glass"] .text-background {
  color: #050506;
}`;

/** @type {Record<symbol, (() => void) | undefined>} */
const registry = /** @type {any} */ (globalThis);

/** @returns {() => void} */
function mount() {
  const root = document.documentElement;
  const lessMotion = matchMedia("(prefers-reduced-motion: reduce)");
  const lessGlass = matchMedia("(prefers-reduced-transparency: reduce)");
  /** @type {{ canvas: HTMLCanvasElement; burn: { setMotion(on: boolean): void; stop(): void } } | null} */
  let live = null;
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(GLASS_CSS);
  const style = (/** @type {boolean} */ on) => {
    const others = document.adoptedStyleSheets.filter((item) => item !== sheet);
    document.adoptedStyleSheets = on ? [...others, sheet] : others;
  };

  const stop = () => {
    live?.burn.stop();
    live?.canvas.remove();
    live = null;
  };
  const sync = () => {
    const glass = root.dataset.theme === THEME && root.dataset.uiStyle === "glass";
    style(glass);
    if (!glass || lessGlass.matches) return stop();
    if (live) return live.burn.setMotion(!lessMotion.matches);

    const canvas = document.createElement("canvas");
    canvas.setAttribute("aria-hidden", "true");
    canvas.dataset.testid = "black-glass-burn";
    canvas.style.cssText =
      "position:fixed;inset:0;width:100%;height:100%;z-index:-1;pointer-events:none";
    document.body.prepend(canvas);
    // Without a usable WebGL2 the theme's static ember gradient stays as the backdrop.
    let burn = null;
    try {
      burn = startBurn(canvas, { motion: !lessMotion.matches });
    } catch (err) {
      console.error("Black Glass: the burn could not start.", err);
    }
    if (!burn) return canvas.remove();
    live = { canvas, burn };
    canvas.animate([{ opacity: 0 }, { opacity: 1 }], { duration: FADE_MS, easing: "ease-out" });
  };

  const observer = new MutationObserver(sync);
  observer.observe(root, { attributes: true, attributeFilter: ["data-theme", "data-ui-style"] });
  lessMotion.addEventListener("change", sync);
  lessGlass.addEventListener("change", sync);
  sync();

  return () => {
    observer.disconnect();
    lessMotion.removeEventListener("change", sync);
    lessGlass.removeEventListener("change", sync);
    style(false);
    stop();
  };
}

// Thermite re-imports this module after a disable and re-enable; the newest copy replaces the last.
registry[DISPOSE]?.();
registry[DISPOSE] = mount();
