# Slate Theme

CSS-only neutral cool blue-slate theme pack for Thermite Control with crisp indigo accents across Light and Dark modes.

## Install & enable

Install and activate Slate with one click in **Setup › Appearance** (`#/setup/appearance`), or via the CLI:

```sh
thermite plugins install --source theme-slate --json
thermite plugins set-enabled theme-slate --enabled true --json
thermite settings update --patch '{"theme":{"plugin":"theme-slate"}}' --json
```

Revert to **Thermite (Default)** at any time in **Setup › Appearance** or by disabling/uninstalling `theme-slate` (Control automatically resets `settings.theme.plugin` to `null` while keeping your surface style and avatar). See [Manage plugins, surface styles, themes, and avatars](../../docs/how-to/manage-plugins-and-themes.md).

## Configuration & secrets

This theme pack requires no settings or secrets. Color mode (`System`, `Light`, `Dark`) and surface style (`Cozy`, `Glass`, `Crisp`) are controlled orthogonally in **Setup › Appearance**.

## Usage

Slate applies automatically across both the Control web app (`/`) and the embedded API & docs Portal (`/docs`) via server-injected `<link id="thermite-theme-css">` for zero flash on reload:

- **Light mode:** Cool `#f8fafc` canvas, `#f1f5f9` sidebar, `#ffffff` cards, `#0f172a` foreground, `#4338ca` primary/brand accents, and `#1d4ed8` working status.
- **Dark mode:** Deep slate `#0b1120` canvas, `#0f172a` sidebar, `#162033` cards, `#818cf8` primary/brand accents, and `#60a5fa` working status.
- **Surface style harmony:** Provides matching Light and Dark tokens for Magnesium's `Cozy`, `Glass`, and `Crisp` surface styles.

## Security & isolation

- **Zero JavaScript & zero database tables:** Ships strictly declarative CSS custom properties with zero server code, zero PostgreSQL schemas, and zero runtime overhead when disabled.
- **Strict CSS sanitization:** Control validates and sanitizes `theme.css` on load (token-only custom properties, `<= 64 KiB`, zero external `url()` or `@import` fetches, zero arbitrary selectors) and serves it with `nosniff` and content-hashed caching.
