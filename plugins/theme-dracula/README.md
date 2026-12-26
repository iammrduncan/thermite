# Dracula Theme

CSS-only theme pack for Thermite Control pairing the official MIT-licensed Dracula palette in Dark mode with the Alucard warm parchment palette in Light mode.

## Install & enable

Install and activate Dracula with one click in **Setup › Appearance** (`#/setup/appearance`), or via the CLI:

```sh
thermite plugins install --source theme-dracula --json
thermite plugins set-enabled theme-dracula --enabled true --json
thermite settings update --patch '{"theme":{"plugin":"theme-dracula"}}' --json
```

Revert to **Thermite (Default)** at any time in **Setup › Appearance** or by disabling/uninstalling `theme-dracula` (Control automatically resets `settings.theme.plugin` to `null` while preserving your surface style and avatar). See [Manage plugins, surface styles, themes, and avatars](../../docs/how-to/manage-plugins-and-themes.md).

## Configuration & secrets

This theme pack requires no settings or secrets. Color mode (`System`, `Light`, `Dark`) and surface style (`Cozy`, `Glass`, `Crisp`) are controlled orthogonally in **Setup › Appearance**.

## Usage

Dracula applies automatically across both the Control web app (`/`) and the embedded API & docs Portal (`/docs`) via server-injected `<link id="thermite-theme-css">` for zero flash on reload:

- **Dark mode (Dracula):** `#282a36` canvas, `#2f3241` cards, `#21222c` sidebar, purple primary accents (`#bd93f9`), pink highlight accent (`#ff79c6`), `#50fa7b` good status, and `#8be9fd` working status.
- **Light mode (Alucard):** Warm parchment `#fffbeb` canvas with `#ffffff` cards, purple primary accents (`#644ac9`), magenta brand accent (`#a3144d`), and `#036a96` working status.
- **Surface style harmony:** Provides matching Light and Dark tokens for Magnesium's `Cozy`, `Glass`, and `Crisp` surface styles.

## Security & isolation

- **Zero JavaScript & zero database tables:** Ships strictly declarative CSS custom properties with zero server code, zero PostgreSQL schemas, and zero runtime overhead when disabled.
- **Strict CSS sanitization:** Control validates and sanitizes `theme.css` on load (token-only custom properties, `<= 64 KiB`, zero external `url()` or `@import` fetches, zero arbitrary selectors) and serves it with `nosniff` and content-hashed caching.
