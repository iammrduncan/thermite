# `theme-black-glass`

Dark theme for Thermite Control: see-through black glass panes, white text one weight bolder, and a live thermite burn behind the app.

![Home on the Glass surface with the Black Glass theme](./preview.webp)

## Use it

1. **Setup › Appearance › Available bundled themes › Black Glass › Install & apply**.
2. Pick the **Glass** surface style on the same page. The burn runs only there; `Cozy` and `Crisp` show solid black panes.

```sh
thermite plugins install theme-black-glass
thermite settings update --patch '{"theme":{"plugin":"theme-black-glass","surface":"glass"}}'
```

## What it provides

- **`theme.css`**: the palette and `--glass-*` / `--cozy-*` tokens, checked by the same token-only validator as every other theme. Dark only: Light mode shows the same palette.
- **`ui/burn.mjs`**: the burn, in WebGL2 with no dependencies. Smoke is a small fluid simulation lit by the fire; sparks fly in 3D with gravity and motion blur. It is a running simulation, not a clip, so there is no loop point.
- **`ui/client.mjs`**: starts the burn when this theme and the Glass surface are both active and removes it when either changes. It also adds one scoped stylesheet: a black halo for text that sits directly on the canvas, and a solid color where the app uses the canvas color as ink.
- **`src/index.ts`**: serves those two files. No actions, no settings, no migrations, no network calls.

## Cost, and when it stops

- **The burn uses the GPU of the machine showing the page.** If that is also a machine Thermite measures on, use another surface or theme while a run measures there: the backdrop competes with the job.
- Disabled, or on another theme: no canvas, no timers, no GPU memory. While the plugin is enabled its script stays loaded.
- When a page cannot keep up, it lowers resolution, then smoke detail. If it is still under 15 frames a second, it holds a still frame until the tab is next shown.
- `prefers-reduced-motion` shows a still frame. `prefers-reduced-transparency` removes the burn and the glass.
- Without WebGL2, and on `/docs` (which loads theme CSS but no plugin scripts), the backdrop is a static ember gradient.
- Control creates an empty `plugin_theme_black_glass` schema, as it does for any plugin with a `control` entry.

## Test it

```sh
node scripts/test.mjs plugins/theme-black-glass/tests/*.test.ts
```
