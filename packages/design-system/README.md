# `@iammrduncan/magnesium`

Magnesium is the shared design system for Thermite and `fxbot`: semantic CSS tokens with thin brand presets, three composable surface materialities (**Cozy**, **Glass**, and **Crisp**), stock shadcn/ui `radix-nova` primitives, composed operator parts, pure-SVG avatars, lazy Chart.js charts, and optional subpath entries for providers, chat/trace transcripts, rich Input Markdown editing, and Vite icon optimization.

It imports nothing from Thermite or any host product. Brand assets (`Mark`, `Thermy`) stay in each consumer app and pass in via `brand` / `art` props. Read [DESIGN.md](DESIGN.md) for visual, structural, anti-slop, and secret-masking guidelines.

## Surface styles (`Cozy`, `Glass`, `Crisp`)

[`src/theme/base.css`](src/theme/base.css) implements a 3-style materiality engine that composes orthogonally with Light/Dark mode, brand presets (`thermite.css`, `fxbot.css`), and CSS-only theme plugins:

- **Crisp** (baseline `:root` without `data-ui-style`): flat `1px` hairlines, tight `4px / 6px / 8px` geometry, and zero drop-shadow elevation.
- **Cozy** (`:root[data-ui-style="cozy"]`, Thermite's default): airy light alabaster / lifted dark charcoal-slate canvas with pure elevated cards and refined headers, overridable by theme plugins via `--cozy-*` custom properties.
- **Glass** (`:root[data-ui-style="glass"]`): neutral crystal Light and smoked-graphite Dark translucent panes over an atmospheric canvas, overridable by theme plugins via `--glass-*` custom properties.

## Commands

```sh
npm ci                   # once, from the repository root (npm workspaces)
npm run design:dev       # dev-only gallery at http://127.0.0.1:5174/?preset=thermite
npm run design:build     # builds the gallery into dist/
npm run check:design     # verifies isolation, light/dark token parity, and portal/theme.css sync
npm run typecheck        # typechecks the design system alongside all workspaces
```

Pass `?preset=thermite` or `?preset=fxbot` (or use the in-page Preset switcher) to preview both brand presets live across Light/Dark and Cozy/Glass/Crisp modes.

## Package layout & subpaths

All export entries declared in [`package.json`](package.json):

| Subpath | Source | Purpose |
| --- | --- | --- |
| `@iammrduncan/magnesium` | [`src/index.ts`](src/index.ts) | Convenience re-export of core parts, utilities, hooks, and non-colliding primitives |
| `@iammrduncan/magnesium/primitives` | [`src/primitives/index.ts`](src/primitives/index.ts) | Stock `radix-nova` shadcn/ui primitives (`Avatar`, `Badge`, `Button`, `Checkbox`, `Collapsible`, `ContextMenu`, `Dialog`, `DropdownMenu`, `Empty`, `Input`, `InputGroup`, `NativeSelect`, `Popover`, `Separator`, `Sheet`, `Sidebar`, `Skeleton`, `Switch`, `Tabs`, `Textarea`, `Tooltip`) |
| `@iammrduncan/magnesium/primitives/*` | `src/primitives/*.tsx` | Any individual primitive (including `attachment`, `bubble`, `message`, `message-scroller`, `trace`) |
| `@iammrduncan/magnesium/parts` | [`src/parts/index.ts`](src/parts/index.ts) | Composed operator parts (`Frame`, `Screen`, `ScreenHeader`, `WorkbenchBar`, `Act`, `Chip`, `Stat`, `KpiStrip`, `NeedCard`, `ThreadViewport`, `SteeringComposer`, `DiffView`, `Histogram`, `StepChart`, `StepFlow`, `TraceList`, `Explorer`, `Tree`, `ResizeGutter`, `BesidePanel`, `SettingsShell`, `ResponsiveDialog`, `FoldPill`, `PluginIcon`, `CopyId`, `SecretValue`, `SecretInput`, and re-exported `./avatars`) |
| `@iammrduncan/magnesium/avatars` | [`src/avatars/index.ts`](src/avatars/index.ts) | Pure-SVG avatar engine and studio (`Blob`, `drawBlob`, `LookEditor`, `LookDialog`, `surpriseAvatarLook`, `AVATAR_OUTLINES`, `AVATAR_TONES`, `FLAME_AVATAR_LOOK`, `PLAIN_AVATAR_LOOK`) |
| `@iammrduncan/magnesium/charts` | [`src/charts/index.ts`](src/charts/index.ts) | Lazy Chart.js canvas wrapper (`Chart`, `buildChartConfig`, `ensureChartRegistered`, `resolveChartTheme`, `observeChartTheme`, `resolveSeriesColor`) plus `Histogram` and `StepChart` |
| `@iammrduncan/magnesium/chat` | [`src/chat/index.ts`](src/chat/index.ts) | Optional chat/trace entry (`TraceSteps`, `Markdown`, `SaidMarkdown`, `Attachment`, `Bubble`, `Message`, `MessageScroller`, `Trace`) |
| `@iammrduncan/magnesium/providers` | [`src/providers/index.ts`](src/providers/index.ts) | API-agnostic `ProviderCatalog`, `ProviderConnectCard`, `ModelCombobox`, `DeviceCodePanel`, `QrCode`, and lazy `ProviderMark` |
| `@iammrduncan/magnesium/provider-logos` | [`src/providers/logos.ts`](src/providers/logos.ts) | Lazy-loaded bundle of MIT-licensed provider SVGs |
| `@iammrduncan/magnesium/editor` | [`src/editor/index.ts`](src/editor/index.ts) | Optional ProseMirror Input Markdown `Editor`, `FormatBar`, `FormatButton`, and `formatting` helpers |
| `@iammrduncan/magnesium/lib/utils` | [`src/lib/utils.ts`](src/lib/utils.ts) | Class-name merge and UI utility helpers |
| `@iammrduncan/magnesium/lib/nonce` | [`src/lib/nonce.ts`](src/lib/nonce.ts) | CSP nonce reader (`takePageNonce`) |
| `@iammrduncan/magnesium/hooks/use-mobile` | [`src/hooks/use-mobile.ts`](src/hooks/use-mobile.ts) | Responsive viewport hook (`useIsMobile`) |
| `@iammrduncan/magnesium/vite/lucide-icons` | [`src/vite/lucide-icons.ts`](src/vite/lucide-icons.ts) | Vite dev plugin rewriting `lucide-react` barrel imports into per-icon imports |
| `@iammrduncan/magnesium/theme/base.css` | [`src/theme/base.css`](src/theme/base.css) | Tailwind 4, `tw-animate-css`, `radix-nova` `tailwind.css`, `@source`, semantic tokens, Cozy/Glass/Crisp surface styles, and structural rules |
| `@iammrduncan/magnesium/theme/thermite.css` | [`src/theme/presets/thermite.css`](src/theme/presets/thermite.css) | Thermite brand preset (OKLCH neutrals, restrained flame accent, 2 weights, 3-step radii, 36 px controls, Geist Mono, Lucide 1.75) |
| `@iammrduncan/magnesium/theme/fxbot.css` | [`src/theme/presets/fxbot.css`](src/theme/presets/fxbot.css) | `fxbot` brand preset (OKLCH neutral surfaces, 0.625 rem proportional radii, 500/600 weights, 32 px controls, Lucide 2) |
| `@iammrduncan/magnesium/theme/chat.css` | [`src/theme/chat.css`](src/theme/chat.css) | Optional Streamdown bubble overrides |
| `@iammrduncan/magnesium/theme/editor.css` | [`src/theme/editor.css`](src/theme/editor.css) | Optional ProseMirror / `.fx-editor` rules |

## Consumer usage

```css
@import "@iammrduncan/magnesium/theme/base.css";
@import "@iammrduncan/magnesium/theme/thermite.css"; /* or fxbot.css */
```

```tsx
import { Chip, Frame, Screen, SteeringComposer, ThreadViewport } from "@iammrduncan/magnesium/parts";
import { Badge, Button } from "@iammrduncan/magnesium/primitives";
```
