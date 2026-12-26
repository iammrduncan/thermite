# Support for Themes with a Canvas or GPU Effect

**Track:** `Feature / Core`  
**Status:** `Approved` in principle, built; waiting for review  
**Intake (Gate 1):** PR `#136` · Requirements `REQ-039`, `REQ-043` ([`requirements.md`](../requirements.md))  
**UX Mockup (Gate 4):** none was made. The only screen change is the wording the owner asked for in Setup › Appearance · **LOC bound:** none was set

- **Disabling a plugin cleans up its browser side at once:** observers, listeners, styles and canvases go without a reload.
- **A plugin that stores nothing gets no database schema.**
- **Setup › Appearance says which themes run a canvas or GPU effect.**

**What prompted this:** Decision #3 in [`v1-issues-and-prs-audit.md`](v1-issues-and-prs-audit.md) (2026-12-26) allows optional JS/WebGL2 community themes, given a cleanup hook and a `Canvas / GPU effect` indicator. The first such theme, `theme-black-glass`, lives in its own repository; this phase is only what Thermite needs for themes like it.

---

## 0. Core or plugin (Gate 3)

**Placement:** `Core`. A plugin cannot add these for itself. All three are optional and additive, nothing names a particular theme, and `plugin-breaks.json` stays `[]`.

| Change | Why |
| --- | --- |
| `registerCleanup(pluginName, cleanup)` on the browser plugin runtime, run by `unregisterPlugin()` | Tabs and slots were removed on disable, but nothing told a module to stop its own observers, listeners, styles or canvas. `App.tsx` also runs it when a plugin is disabled while its module is still loading. |
| `"database": false` in `plugin.json` | The loader made a schema for every plugin with a `control` entry. With this set it makes none, and `t.sql` rejects instead of falling back to Core's handle. |
| `"gpuEffect": true` in a theme's metadata | Setup › Appearance shows `Canvas / GPU effect` on that theme's card, installed or not, and its intro no longer says every theme has zero JavaScript. |

- **Idle cost:** `0` processes, `0` timers, `0` tables. Plugins that use none of the three behave as before.
- **Theme CSS rules are unchanged:** `validateAndSanitizeThemeCss` is not relaxed.

## 1. Checklist (Gate 6)

- [x] A plugin with `"database": false` gets no schema and cannot run SQL.
- [x] Cleanups run once, a faulty one does not stop the rest, and other plugins are left alone.
- [x] The card label appears only on a theme that declares the effect.
- [x] Real app in Chromium: `theme-black-glass` installed from a Git URL in Setup › Plugins gets no schema, shows the label, and **Disable** removes its canvas, stylesheet and listeners without a reload.

## 2. Open questions

1. **`gpuEffect` is the author's own statement.** Control does not detect it. *Recommended default:* have the listing check in [`plugin-registry.md`](plugin-registry.md) require it of a theme with a `uiEntry`.
