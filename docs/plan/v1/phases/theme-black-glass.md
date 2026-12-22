# Black Glass Theme Plugin

**Track:** `Feature / Plugin`  
**Status:** `In Review (Gate 5)`: built, waiting for owner sign-off  
**Intake (Gate 1):** Owner asked for it to be added as a plugin on `v1` · Requirement `REQ-NNN` not assigned yet  
**UX Mockup (Gate 4):** none. The plugin changes no screen, slot or control; [`preview.webp`](../../../../plugins/theme-black-glass/preview.webp) is the real app from `npm run dev:portal` · **LOC bound:** none was set

- **A dark theme of see-through black glass:** near-black panes, white text one weight bolder, orange accents.
- **A thermite burn behind the app:** a running WebGL2 simulation, shown only with this theme on the `Glass` surface.
- **Off by default:** disabled, it costs nothing. Enabled on another surface or theme, it costs one loaded script and no canvas.

**What prompted this:** a contributor remade the `Glass` look as a standalone page, and the owner asked for it as a `v1` plugin.

---

## 0. Core or plugin (Gate 3)

**Placement:** `Plugin (theme-black-glass)`. It is optional and visual, so Core does not change.
- **Smallest `PluginApi` hook needed:** none. It uses `css` for the tokens, and `control` + `uiEntry` to serve two static scripts.
- **Idle cost when disabled:** `0` processes, `0` timers, `0` UI bytes. Enabling it creates one empty `plugin_theme_black_glass` schema, as the loader does for any plugin with a `control` entry.

## 1. How it differs from the CSS-only themes

- `theme.css` passes `validateAndSanitizeThemeCss` unchanged. The validator is not relaxed.
- Tokens cannot draw a moving backdrop, so `ui/client.mjs` adds one canvas behind the app (`z-index: -1`, no pointer events, `aria-hidden`). It is not in a UI slot, because it holds no content or controls.
- `ui/client.mjs` also adds a stylesheet scoped to this theme on `Glass`: a black halo for text with no pane behind it, and a solid color where the app uses the see-through canvas color as ink.
- It is dark only. `ThemeMetaSchema.modes` already allows that, and Appearance already says so when such a theme is active.

## 2. Checklist (Gate 6)

- [x] Unit tests: contrast budget recomputed from `theme.css`, loading and serving, and the browser module's lifecycle.
- [x] Real browser at `1440px` and `390px`, Light and Dark: no console errors, failed requests or horizontal overflow on the screens checked.
- [x] Contrast of rendered text over the running burn, `4.5:1` or more on those screens.

**Human checks**
- [ ] Smoothness on a real GPU. It was built and checked with software rendering only.
- [ ] Safari and Firefox. Only Chromium was checked.

## 3. Open questions & Owner Sign-Off (Gate 5)

1. **Is a theme allowed to ship a browser module?** *Recommended default:* yes, as its own category in `plugins/README.md`, so "CSS-only" stays true of the other four.
2. **Should Setup › Appearance stop saying "Theme plugins are pure CSS tokens with zero JavaScript"?** *Recommended default:* yes, if this merges. It is Core copy, so this change leaves it alone.
3. **Should applying this theme also switch the surface to `Glass`?** *Recommended default:* no. Surface and theme are separate settings, and the README says to pick `Glass`.

- **Owner Sign-Off:** `[ ] Approved`
