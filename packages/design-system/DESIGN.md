# Magnesium Design Guidelines & Anti-Slop Craft Guide

`@iammrduncan/magnesium` is the shared design system for Thermite and `fxbot`. It ships product-neutral primitives (`@iammrduncan/magnesium/primitives`), composed parts (`@iammrduncan/magnesium/parts`), a shared pure-SVG character avatar engine (`@iammrduncan/magnesium/avatars`), optional feature modules (`/charts`, `/providers`, `/chat`, `/editor`), a three-style surface materiality engine (`Crisp`, `Cozy`, `Glass`), and semantic CSS tokens with thin brand presets (`theme/base.css` + `theme/thermite.css` or `theme/fxbot.css`).

This guide states the visual, structural, editorial, and security rules that govern every screen built on Magnesium. Every rule is verifiable in code review and in browser inspection across light mode, dark mode, desktop, and mobile viewports.

---

## 1. Brand & Palette Restraint (60 / 30 / 10)

Keep surfaces neutral so data, status, and the single primary action read immediately.

- **60% primary canvas:** `bg-background` — clean white and black `fxbot.sh` OKLCH pure neutrals (`oklch(1 0 0)` light, `oklch(0.145 0 0)` dark) shared across both Thermite and `fxbot`.
- **30% recessed structure:** `bg-sidebar` (`oklch(0.985 0 0)` light, `oklch(0.205 0 0)` dark) for navigation rails, code blocks, and recessed trays; `bg-chosen` for neutral hover and selected rows; `border-border` (`border-line`) and `border-edge` for single `1px` hairlines.
- **10% deliberate signal:**
  - **One restrained brand accent:** `--primary` / `--brand-accent` / `--brand-accent-tint` (default Warm Orange Thermite flame `#b83c0a` light, `#f0712a` primary / `#fb923c` accent dark paired with Blue Flame Thermy and crisp blue `--working` with zero semantic collision; neutral ink on `fxbot`). Use it at the key focal moment only: the screen's single primary button (`Act look="main"`), active sidebar item, active tab bottom rule, and inline text links (`TextLink`).
  - **Orthogonal CSS-only color theme plugins:** Optional color packs (`plugins/theme-cobalt`, `plugins/theme-dracula`, `plugins/theme-slate`, `plugins/theme-high-contrast`) override palette, `--cozy-*`, `--glass-*`, and `--scrollbar-*` custom properties with zero JavaScript. `theme-cobalt` delivers the Cool Blue Flame oxy-cobalt palette (`#0c5db9` light / `#38b2f6` + `#5cb8ff` dark) and shifts `--working` to indigo (`#4f46e5` / `#818cf8`) so primary CTAs and active-measurement status never collide. `theme-high-contrast` explicitly locks WCAG AAA opaque rendering (`--glass-blur: 0px`, opaque canvas/card/bar/sidebar surfaces and borders) even when `Glass` is selected.
  - **Five semantic state tones:** `good`, `working`, `needs`, `wrong`, `idle` (`none`). Each pairs a foreground colour with a subtle tint (`*-tint`) and is always paired with a word or shape so colour never carries meaning alone.
- **Light and dark parity:** Every custom property mapped in `@theme inline` (`src/theme/base.css`) must define both light and dark values, every preset override must define both light and dark pairs, and every `plugins/theme-*/theme.css` pack must keep Light, `@media (prefers-color-scheme: dark)`, and `:root.dark` tokens in sync. `npm run check:design` enforces this automatically.

### Brand marks and logos

- **No slop icon-in-gradient-square logos.** Never place a stock outline icon (flame, sparkle, bolt, cube, star) inside a rounded gradient square and call it a brand logo.
- Host products own their real bespoke marks and illustrations and inject them through the `brand` prop (`Frame`, `Lone`) and `art` prop (`Empty`, `Lone`).
- `@iammrduncan/magnesium` itself stays completely product-neutral (`npm run check:design` enforces zero imports from host packages). Its own gallery uses a minimal geometric `Mg` emblem strictly as a neutral placeholder.

### Explicit palette bans

- Muddy warm-paper, beige, stone, or tinted brown backgrounds and borders — an overused AI-slop default that dulls contrast and visual clarity. Keep surfaces clean white & black `fxbot.sh` OKLCH pure neutrals and let restrained brand accents carry identity.
- Generic blue-to-purple, blue-to-cyan, purple-to-pink, or rainbow gradients as primary surfaces or hero treatments.
- Neon glows, blurred radial background orbs, or tinted box shadows on cards, buttons, and badges.
- Ad-hoc or unguarded `backdrop-blur` on arbitrary elements, or per-row blur inside scrolling tables, lists, or log streams. Frosted glass is governed strictly by Magnesium's opt-in `data-ui-style="glass"` materiality engine (top-level shell chrome, popovers, and `[data-mg-surface="pane|card|sidebar|bar|kpi"]` containers only — zero per-row blur).
- Scattered palettes with 5–7 arbitrary accent colours on one screen.
- Forcing dark mode with no brand justification or breaking system `prefers-color-scheme` support.

---

## 2. Built-In Surface Materiality Styles (`Crisp` / `Cozy` / `Glass`) & Floating-Pill Scrollbars

Magnesium builds three orthogonal surface styles directly into `src/theme/base.css` behind `data-ui-style="crisp" | "cozy" | "glass"` (`settings.theme.surface`, defaulting to `"cozy"` on Thermite and hydrated pre-paint across `/` and `/docs` to prevent FOUC). Surface style composes independently with Light/Dark mode, brand presets, and CSS-only theme plugins via semantic `[data-mg-surface="canvas|sidebar|bar|card|list|pane|kpi|popover"]` slots and plugin-overridable `--cozy-*`, `--glass-*`, and `--scrollbar-*` custom properties:

| Surface Style | Material Character | Corners & Elevation | Blur & Compositor Rules |
| --- | --- | --- | --- |
| **`Crisp`** *(tight hairline baseline)* | Flat white (`oklch(1 0 0)`) and obsidian (`oklch(0.145 0 0)`) surfaces separated by `1px` hairlines (`border-border`). | Tight Thermite `4px / 6px / 8px` scale (`--r-sm: 4px`, `--r-md/lg: 6px`, `--r-xl..3xl: 8px`, `--r-4xl: 4px`); flat `0` card shadow. | `--surface-blur: 0px` (`0` GPU `backdrop-filter` layers). |
| **`Cozy`** *(Thermite default)* | Airy alabaster Light canvas (`oklch(0.962 0.004 250)`) and lifted charcoal-slate Dark canvas (`oklch(0.228 0.011 255)`) beneath pure elevated cards (`--cozy-card`), recessed sidebar (`--cozy-sidebar`), and distinct `--cozy-surface-header` bands. | Softer tactile geometry (`--r-sm: 6px`, `--r-md: 10px`, `--r-lg: 14px`, `--r-xl: 16px`, `--r-4xl: 12px`) with subtle diffused `--elev-card` / `--elev-bar` shadows and grouped `KpiStrip`/`HairlineList` containers. | `--surface-blur: 0px` (`0` GPU `backdrop-filter` layers — strictly blur-free tonal elevation). |
| **`Glass`** *(opt-in neutral frosted panes)* | Neutral translucent crystal Light (`rgb(255 255 255 / 0.64–0.80)`) and smoked-graphite Dark (`rgb(24–40 … / 0.62–0.76)`) floating panes with top specular rim highlights (`--surface-sheen`, `--surface-edge`) over a theme-overridable atmospheric `--glass-canvas-bg` (zero baked-in blue cast so every color theme plugin harmonizes). | Floating rounded panes (`18–24px` bars/panes, pill controls inside Glass only) with `--elev-glass-pane` depth. | `-webkit-backdrop-filter` **before** standard `backdrop-filter` (`blur(var(--surface-blur)) saturate(var(--surface-saturate))`, `28px` / `190–195%`) on top-level shell/bar/card/pane/popover slots only — **zero per-row blur** in tables/log streams. Automatic opaque fallback under `@media (prefers-reduced-transparency: reduce)` and `@supports not (backdrop-filter: blur(1px))`; automatic opaque AAA lock in `theme-high-contrast`. |

### Mandatory CSS Guardrails for Glass & Scrollbars

- **LightningCSS `-webkit-backdrop-filter`-first rule:** Every CSS rule block declaring `backdrop-filter:` MUST declare an identical `-webkit-backdrop-filter:` immediately before standard `backdrop-filter:` — otherwise LightningCSS strips unprefixed `backdrop-filter` when `var(--surface-blur)` is present. Enforced permanently by `npm run check:design`.
- **Mandatory opaque fallbacks:** Both `@media (prefers-reduced-transparency: reduce)` and `@supports not (backdrop-filter: blur(1px))` set `--surface-blur: 0px; --surface-saturate: 100%;` and swap translucent surface variables back to solid opaque surfaces (and explicitly set `backdrop-filter: none` under reduced transparency).
- **Global floating-pill scrollbars:** `@layer base` in `base.css` replaces heavy OS scrollbars across all three surface styles with transparent tracks, hidden arrow buttons (`display: none`), and sleek floating-pill thumbs (`10px` hit box, `3px` transparent inset narrowing to `2px` on hover/active) driven by `--scrollbar-thumb`, `--scrollbar-thumb-hover`, and `--scrollbar-thumb-active`, with a Firefox `scrollbar-width: thin` fallback (`@supports not selector(::-webkit-scrollbar)`). Horizontal tab strips (`WorkbenchSubbar`, Inspector tab rows, `RunConfigSheet` tab rows) apply `.no-scrollbar overflow-y-hidden` so stubby vertical scrollbars never appear beside tabs.

---

## 3. Geometry, Flat Structure & Zero Badge Soup

Hierarchy comes from whitespace, tonal separation, type weight, and single `1px` hairlines — never layers of card-in-card nesting, pastel `999px` badge soup, or harsh `0px` brutalist boxes.

- **Token-driven corner geometry across surface styles and presets:** Every Magnesium part binds its corners strictly to Magnesium's radius tokens (`rounded-sm`, `rounded-md`, `rounded-lg`, `rounded-xl`, `rounded-4xl`) — never hardcoded `rounded-full` capsules on chips/badges or arbitrary pixel radii in views.
  - Under **Thermite `Crisp` (`thermite.css`)**, the radius tokens form a tight Linear / Vercel / `fxbot.sh` scale: `--radius: 0.375rem` (`6px`), `--r-sm: 4px` (compact chips, counts, inline controls, checkboxes), `--r-md` / `--r-lg: 6px` (buttons, inputs, selects, nav items, panels, tables, flat cards), `--r-xl`..`--r-3xl: 8px` (modals, dialogs, large containers), and `--r-4xl: 4px`.
  - Under **Thermite `Cozy` (default)** and opt-in **`Glass`**, `base.css` scales the same `--r-*` tokens (`6px / 10px / 14px / 16px` in `Cozy`; `10px–28px` floating panes in `Glass`) consistently across every part without per-screen overrides.
  - **Tasteful natural circles only where circles belong:** keep tiny `6px`/`8px` status `Dot` indicators (`Dot` and the `size-1.5` dot inside `Chip`) and functional `Switch` thumbs naturally circular (`rounded-full`). Never turn status chips or filter tags into pastel capsule soup.
  - On **`fxbot` (`fxbot.css`)**, the exact same parts inherit the proportional `0.625rem` radius scale automatically.
- **No card-in-card nesting or bubble washes:** Never wrap bordered rounded cards inside bordered rounded cards, never wrap every list item, metric, or help paragraph in its own card, and never wash whole panels in pastel bubbles. Separate sibling regions with `border-border` hairlines and spacing (`gap-4`, `gap-6`, `md:gap-10`). `NeedCard` uses a uniform `1px` amber hairline panel (`rounded-md border border-needs-edge bg-needs-card`) with a circular `6px` `Dot` and optional `footer` slot — zero coloured left stripe, matching `Wrong`'s uniform `1px` semantic hairline (`border-wrong-edge bg-wrong-tint`).
- **Zero badge & pastel pill soup:** Reserve `Chip` and `Badge` strictly for real mutable states (`At work`, `Kept`, `Needs you`, `Failed`, `Paused`) or structured protocol tokens (HTTP verbs `GET`, `POST`, `DELETE`).
  - `Chip` renders as a restrained status readout (`rounded-sm` `4px`, transparent surface, `1px` hairline border, natural circular `6px` status dot, high-contrast semantic text — zero pastel capsule fill).
  - `Dot` is a natural circular `8px` status indicator; `Count` renders as a quiet tabular monospace counter (`rounded-sm` `4px`, `1px` hairline border, no bright capsule fill); `FoldPill` renders as a flat `rounded-md` (`6px`) disclosure trigger.
  - Never put a decorative category eyebrow pill directly above an `<h1>` repeating what the heading already says.
  - Never ship decorative `"AI Powered"`, `"Beta"`, `"New"`, or `"Pro"` capsule pills.
  - Never place a coloured dot beside a static heading or nav label unless it encodes a live state.
- **No default dashboard shell:** Do not assemble left sidebar + top bar + four equal stat cards + decorative chart + generic `Name / Status / Date / Actions` table by habit. Name the single decision the user makes on the screen and build the hierarchy around that decision.

---

## 4. Typography & Editorial Hierarchy

- **UI typeface:** `Geist Variable` (`--sans-font`) for all navigation, headings, body copy, labels, and buttons.
- **Monospace typeface:** `--mono-font` (`Geist Mono Variable` on Thermite) with `tabular-nums` strictly for copyable IDs, code, commands, metrics, timestamps, and masked secrets. Never use large monospace headings as a decorative "technical" aesthetic, and never use wide-tracked ALL-CAPS labels (`HOW IT WORKS`) as section chrome.
- **Left-aligned content:** Keep headings, paragraphs, forms, and tables left-aligned so the eye tracks a single left edge. Center alignment is reserved for standalone shells (`Lone`, `Alone`) and `Empty` boxes.
- **Three-step ink contrast:**
  1. `text-foreground` — primary deciding value, names, headings, numbers.
  2. `text-soft` — body descriptions, secondary explanations, active reading copy.
  3. `text-quiet` — metadata, timestamps, units, table column heads, secondary labels.
- **Type scale:**
  - `text-sentence` (`1.375rem`, `600`, tight leading) — a screen's single status sentence (≤ 20 words) and primary `Stat` figures.
  - `text-base font-semibold` — `Section` headings.
  - `text-sm` / `--body-size` (`14px` on Thermite, `16px` on `fxbot`) — default body and control text.
  - `text-xs` — metadata, chips, table heads, `Mono`, `CopyId`, `SecretValue`.

---

## 5. Icons, Motion & Decoration Dose Caps

Every mark, border, shadow, and animation must carry information.

- **Concrete Lucide icons only:** Pick icons that directly match the domain concept. Stroke width follows `--icon-stroke` (`1.75` on Thermite, `2` on `fxbot`). When no icon clarifies the label, omit the icon.
- **Zero generic AI icons:** Never use `SparklesIcon`, stars, magic wands, glowing orbs, diamonds, robots, or lightning bolts as feature filler.
- **Zero emoji decoration:** Never place emoji (`🚀`, `✨`, `🔥`, `✅`, `📈`) in headings, buttons, navigation, badges, or UI bullets.
- **Zero decorative arrows on buttons:** Do not append `→` or `↗` to buttons as decoration. Reserve `ArrowUpRightIcon` strictly for external navigation (`NavLine out`).
- **Left-border = selected only:** Colored or thick left borders (`shadow-[inset_2px_0_0_var(--brand-accent)]`, or `border-l-2 border-brand-accent` on active vertical TOC links) are reserved strictly for interactive **selected / active** items. Never use colored or thick left borders on static cards, banners, callouts, `NeedCard`, notices, or milestone rows — signal state with a circular `6px` `Dot`/`Status`, a uniform `1px` semantic hairline (`border-working-edge`, `border-good-edge`, `border-needs-edge`, `border-wrong-edge`), or a neutral `bg-surface-header` band. Neutral `1px` structural dividers (`border-l border-border`) and neutral typographic `blockquote` rules remain allowed.
- **Restrained elevation by surface style:** In `Crisp`, surfaces sit flat on `bg-background` or `bg-sidebar` with a `1px` border (`--elev-md` and `--elev-dialog` reserved for lifted popovers, menus, and dialogs). In `Cozy` (default) and `Glass`, top-level `[data-mg-surface="card|list|pane|bar|kpi"]` containers read `--elev-card` / `--elev-bar` / `--elev-glass-pane` without per-row shadows or nested card-in-card borders.
- **Purposeful motion only:** Zero endless `animate-pulse`, `animate-bounce`, or floating loops on static UI. Spinners (`LoaderCircleIcon` inside `Loading` or `FoldPill busy`) and `Skeleton` placeholders appear only while a real operation is in flight.

### Dose caps

| Element | Allowed use | Hard cap |
| --- | --- | --- |
| Brand accent (`bg-primary`) | Screen's primary action (`Act look="main"`) | 1 primary CTA per screen / modal |
| Glass / `backdrop-blur` | Active `Dialog` / `Sheet` scrims, plus top-level shell/bar/card/pane/popover slots strictly under opt-in `data-ui-style="glass"` | `0` blur in `Crisp`, `Cozy`, `theme-high-contrast`, and `prefers-reduced-transparency: reduce`; `0` per-row blur inside tables or log streams; `-webkit-backdrop-filter` before `backdrop-filter` |
| Glow / tinted shadow | None by default | 0 on static chrome |
| Elevation shadow | Popovers, menus, dialogs, primary button lip, plus top-level `--elev-card`/`--elev-bar`/`--elev-glass-pane` in `Cozy` & `Glass` | Top-level surfaces & lifted overlays only (`0` per-row shadows) |
| `Stat` tiles | Real metrics tied to the screen's decision | At most 4 in a row |
| `Menu` lines | Rare secondary actions, destructive last | At most 7 items |
| Corner radius (Thermite) | Token-driven `--r-*` scale (`Crisp`: `4px / 6px / 8px`; `Cozy`: `6px / 10px / 14px / 16px`; `Glass`: floating panes) | Always bind `--r-*` tokens (never raw pastel pill soup or `0px` brutalism) |
| Status `Dot` / `Chip` | Real mutable runtime or review state (circular dot + hairline `4px` readout, zero pastel fill) | Never beside static headings |
| Left accent bar / border | Interactive selected row, active nav, or active TOC link only | 0 on static cards, banners, or milestones |
| Endless CSS animations | Active in-flight spinner / fetch skeleton only | 0 on idle content |

---

## 6. Honest Data, Actionable States & Secret Hygiene

### Honest data and real controls

- **Zero invented numbers or deltas:** Never ship fabricated KPI cards (`12,483`, `$48.2K`, `+12% this week`) without a real backing series and a named baseline period.
- **Zero fake people or filler feeds:** Never populate feeds, tables, or forms with invented people (`John Doe`, `Sarah Chen`, `johndoe@example.com`) or buzzword filler (`"Let's build something"`). Leave empty cells empty and use clear format hints (`Your name`, `name@example.com`).
- **Every chart answers a written question:** Put the question in the section or tile title. If one sentence answers it better than a chart, write the sentence.
- **Every control works:** No dead links, no silent no-op buttons, no disabled controls without explanation.

### Actionable empty, loading, and error states

Never ship a bare `"No data available"` message or an unlabelled spinner.

- **Empty (`Empty` / `Nothing`):** State why it is empty (first run vs. filtered to zero vs. permission) and provide the single next action when the user can fill it.
- **Loading (`Loading`):** Single-line status naming what is loading (`Loading campaigns`) to prevent layout shift.
- **Error (`Wrong` / `Failure`):** State plainly what failed and offer a direct recovery button (`Try again`, link to the failing resource).

### Secrets & Tokens Rule (Non-Negotiable)

Raw credentials must never leak to screen shares, screenshots, shoulder surfers, or copied DOM text — and active or stored tokens do not belong on persistent UI screens at all.

1. **Never display active or stored tokens anywhere in Thermite UI.** Do not put bearer tokens, internal `token:<grantId>` strings, or persistent masked token preview/reveal widgets in headers, auth bars, or entity views. Show the human-readable caller or grant label (`dev-owner · all capabilities`), never the credential.
2. **One-time minted secret copy only (`SecretValue`, copy-only by default).** Only at the moment a brand-new token is created (e.g. minting a `PolicyGrant` or join token), render `SecretValue` (masked via `maskSecret()`, 1-click **Copy** via `copyText()`, **no reveal eye**). Once dismissed, the token is never displayed again.
3. **Always accept secret form entry with `SecretInput`.** `SecretInput` wraps stock `Input` with `type="password"` by default, `autoComplete="off"`, and `spellCheck={false}` for passwords or pasted credentials.
4. **Never interpolate raw tokens into displayed code snippets.** Visible `<pre>` blocks (`curl`, TypeScript, JavaScript, JSON-RPC) must always show `$THERMITE_TOKEN` or `process.env.THERMITE_TOKEN`.

---

## 7. Magnesium Component Selection & Usage

Import composed parts from `@iammrduncan/magnesium/parts` and stock primitives from `@iammrduncan/magnesium/primitives`.

| Part | Import | When to use | Avoid when |
| --- | --- | --- | --- |
| `Frame`, `NavLine`, `NavList`, `NavItem`, `NavAccount` | `/parts` | Primary app shell with desktop sidebar and mobile drawer; pass host mark via `brand` | Standalone sign-in or fatal fault screens (use `Lone` or `Alone`) |
| `Screen`, `Section` | `/parts` | Standard view layout: breadcrumbs, `<h1>`, state `Chip`, actions (main last), `Tabs`, ≤20-word `sentence`, and stacked sections | Split-pane inspectors or settings rails (use `BesideHost` / `SettingsShell`) |
| `Facts`, `Mono` | `/parts` | 2–6 key-value metadata pairs for one entity (`dl` layout) | Multi-row collections (use `Things` or `Grid`) |
| `Things` / `Thing` vs. `Grid` / `Named` | `/parts` | Use `Things` for 1–4 items with inline sparkline/chip; switch to `Grid` (table) at 5+ rows or multi-column scanning | Wrapping each row in its own bordered card |
| `Stat`, `Stats`, `Sparkline`, `ShareBar`, `Change` | `/parts` | Up to 4 real metrics with unit, baseline note, and history (`tone="good"` for objective, `"none"` for guard) | Invented KPIs, missing baselines, or >4 tiles in a row |
| `Callout` | `/parts` | Inline semantic callout across five tones (`neutral`, `info`, `good`, `needs`, `wrong`) with uniform `1px` hairline, `6px` `Dot`, optional `eyebrow`/`title`/`action`, and `role="alert"` strictly on `wrong` | Interactive pending approval decisions with multi-choice footer (use `NeedCard`) |
| `NeedCard` | `/parts` | Pending owner decisions requiring attention; uniform `1px` amber hairline panel (`border-needs-edge bg-needs-card`, `0` left stripe) with `6px` `Dot`, primary action last, and optional `footer` slot | Routine notices or completed items (use `Callout` `neutral`/`info`) |
| `TraceList`, `TraceItem` | `/parts` | Flat `1px` hairline live trace and milestone rows with `6px` `Dot`, expandable monospace `body`, optional `action` beside `meta`, and `data-message-id` forwarding | Boxed status cards with left stripes |
| `SecretValue`, `SecretInput`, `maskSecret` | `/parts` | One-time copy of a freshly minted token (`SecretValue`, copy-only) or password/token form entry (`SecretInput`) | Active/stored tokens in headers or auth bars (never display them); public IDs (use `CopyId`) |
| `CopyId`, `copyText` | `/parts` | Public copyable IDs (`run-0007`, commit SHAs) with HTTP-safe clipboard fallback | Secrets or tokens (use `SecretValue`) |
| `Chip`, `Dot`, `Count`, `Legend` | `/parts` | Restrained `rounded-sm` (`4px`) hairline status readout with circular dot (`Chip`), circular status dot (`Dot`), quiet tabular count (`Count`), chart key (`Legend`) — zero pastel capsule pills | Decorative eyebrows, marketing tags, static headings |
| `Act`, `IconAct`, `TextLink` | `/parts` | `look="main"` (1 per view, last), `plain` (default), `red` (destructive), `text` (inline Undo); `IconAct` for labelled icon buttons | Adding decorative arrows or multiple `main` buttons in one row |
| `Field`, `Info`, `TextInput`, `TextArea`, `Select`, `Segmented` | `/parts` | Structured forms with `"i"` help tooltips and `--control-h` controls; `Segmented` for 2–4 visible mutually exclusive choices | Passwords or API tokens (use `SecretInput`); >4 options in `Segmented` (use `Select`) |
| `Fold`, `Group`, `FoldPill` | `/parts` | `Fold` hides optional/advanced form fields or raw code; `Group` clusters related settings; `FoldPill` renders a compact `6px` hairline disclosure trigger for inline trace notes or a side panel | Hiding required inputs or primary error messages |
| `Menu`, `Confirm`, `Undo` | `/parts` | `Menu` for ≤7 rare actions (red last); `Confirm` only when irreversible work is lost (safe option first); `Undo` banner when reversible | Asking confirmation for reversible actions |
| `ResponsiveDialog` | `/parts` | Centered desktop dialog (`sm:max-w-2xl`) that expands to a full-height `dvh` sheet on phones | Destructive yes/no confirmation (use `Confirm`) |
| `SettingsShell` | `/parts` | Settings pages: horizontal scrollable strip on mobile (`< lg`), `w-48` vertical rail on desktop | Primary app navigation (use `Frame`) |
| `BesideHost`, `BesidePanel`, `ScreenHeader` | `/parts` | Secondary detail/inspector pane beside a live workspace on desktop (`@container` main pane; smart default-open docking `>= 1280px`, overlay sheet `< 1080px` / mobile) | Simple modal forms (use `ResponsiveDialog`) |
| `ResizeGutter`, `PaneGutter`, `SidebarGutter` | `/parts` | Accessible WAI-ARIA splitter between resizable panes (pointer drag, 8 px snap, double-click reset, keyboard arrows) | Fixed-width layouts |
| `Tree`, `Split` | `/parts` | Hierarchical folders/files beside a detail pane; stacks cleanly on narrow viewports | Flat navigation lists |
| `Views`, `Fields`, `Band` | `/parts` | Faceted log/candidate explorer with selectable time histogram and dense `Grid` | Simple lists without filtering or time ranges |
| `Empty`, `Nothing`, `Loading` | `/parts` | `Empty` (cause + next CTA + optional host `art`), `Nothing` (quiet single-line zero state), `Loading` (single-line in-flight status) | Bare `"No data"` messages or layout-shifting spinners |
| `Wrong`, `Failure` | `/parts` | Plain-language error banner (`role="alert"`) with direct recovery control (`Try again`) | Form field validation (use `aria-invalid` + `FormError`) |
| `Lone`, `Alone` | `/parts` | `Lone` for centered sign-in/onboarding (`brand` + `art` props); `Alone` for fatal faults before the shell mounts | Normal signed-in views |
| `PluginIcon` | `/parts` | Deterministic procedural emblems keyed by plugin ID (`com.example/name`) | Product logos (pass host mark via `brand`) |

Optional isolated subpaths (zero bundle cost unless imported):

- `@iammrduncan/magnesium/avatars` — Shared pure-SVG character engine ported from `iammrduncan/fxbot`: `<Blob />`, `drawBlob`, `<LookEditor />`, `<LookDialog />`, `FLAME_AVATAR_LOOK`, `34` SDF outlines (including `flame` & `flame_sleek`, `hatless: true`) × `12` OKLCH soft-color ramps (including `cobalt`), optical bold redraw at `<= 28px`, pointer-following gaze, natural blinking, and click-to-poke spring squish (`prefers-reduced-motion` respected; zero circular medallions, black outer ink strokes, or raster assets). Powers Thermite's **Blue Flame Thermy** (`shape: "flame"`, `color: "blue"`, `mood: "bright"`, `40px` live sidebar `<Mark />`, `128px` Login `<Thermy />`) and shared avatars in `fxbot`.
- `@iammrduncan/magnesium/charts` — Lazy `Chart.js` visualizations synced to Magnesium OKLCH tokens.
- `@iammrduncan/magnesium/providers` — `ProviderCatalog`, `ProviderConnectCard`, `ModelCombobox`, `DeviceCodePanel`, lazy `ProviderMark`.
- `@iammrduncan/magnesium/chat` — `TraceSteps`, `Markdown`, `Message`, `Bubble`, `MessageScroller`.
- `@iammrduncan/magnesium/editor` — ProseMirror `Editor`, `FormatBar`, and formatting helpers.

---

## 8. Presets: Thermite vs. `fxbot`

Always import `theme/base.css` first, followed by one preset:

```css
@import "@iammrduncan/magnesium/theme/base.css";
@import "@iammrduncan/magnesium/theme/thermite.css"; /* or fxbot.css */
```

| Token / property | Thermite (`thermite.css`) | `fxbot` (`fxbot.css`) |
| --- | --- | --- |
| Surface styles (`data-ui-style`) | `Cozy` default (alabaster Light / charcoal-slate Dark), plus built-in `Crisp` hairline baseline and opt-in `Glass` neutral frosted panes | Inherits all 3 surface styles from `base.css` (`Crisp` baseline unless `data-ui-style` set) |
| Brand accent (`--primary` / `--brand-accent`) | Default Warm Orange (`#b83c0a` light, `#f0712a` primary / `#fb923c` accent dark) + Blue Flame Thermy; optional CSS-only theme plugins (`theme-cobalt`, `theme-dracula`, `theme-slate`, `theme-high-contrast`) | Neutral foreground ink (`var(--foreground)`) |
| Body size (`--body-size`) | `0.875rem` (`14px`) | `1rem` (`16px`) |
| Control height (`--control-h`) | `2.25rem` (`36px`) | `2rem` (`32px`) |
| Radius scale (`Crisp` baseline) | Tight `4px / 6px / 8px` (`--radius: 0.375rem`, `--r-sm`/`--r-4xl: 4px`, `--r-md`/`--r-lg: 6px`, `--r-xl`..`--r-3xl: 8px`); `Cozy` & `Glass` scale via `base.css` | Proportional `0.625rem` (`--radius * 0.6..2.6`) |
| Monospace font (`--mono-font`) | `Geist Mono Variable` | System monospace stack |
| Medium weight (`--weight-medium`) | `600` (2-weight system: `400` & `600`) | `500` (`400`, `500`, `600`) |
| Lucide stroke (`--icon-stroke`) | `1.75` | `2` |

---

## 9. Pre-Ship Craft Checklist

Before shipping any screen or part:

- [ ] Surfaces honor Magnesium's 3-style contract (`Crisp`, default `Cozy`, opt-in `Glass`) via `[data-mg-surface]` and `--cozy-*`/`--glass-*`/`--scrollbar-*` tokens with zero muddy warm-paper/beige tints, zero per-row blur, `-webkit-backdrop-filter` before `backdrop-filter`, opaque fallbacks under `prefers-reduced-transparency: reduce` and `@supports`, and WCAG AAA opaque lock under `theme-high-contrast`.
- [ ] Zero slop icon-in-gradient-square logos; host apps pass real marks via `brand` / `art` (or `@iammrduncan/magnesium/avatars` `<Blob />` / Blue Flame Thermy).
- [ ] Corner radii bind to Magnesium `--r-*` tokens (`Crisp` `4px / 6px / 8px`, `Cozy` softer elevation, `Glass` floating panes) with natural circular `6px`/`8px` status dots & `Switch` thumbs — zero pastel badge soup and zero `0px` brutalism.
- [ ] Clean section hierarchy with no card-in-card nesting, no eyebrow pills above `<h1>`, sleek floating-pill scrollbars (`no-scrollbar overflow-y-hidden` on horizontal tab bars), `@container` layouts inside split panes, and left-border = selected only.
- [ ] Zero generic AI icons (`SparklesIcon`, stars, robots, orbs), zero decorative emoji, zero decorative arrows on buttons, and zero endless pulse/bounce loops.
- [ ] Every number, delta, and table row is real (or clearly labelled in gallery examples); empty, loading, and error states state cause and next action.
- [ ] Zero active or stored tokens shown anywhere in the UI (no raw tokens, no `token:<grantId>`, no persistent token preview widgets); one-time minted secrets use copy-only `SecretValue`, secret form inputs use `SecretInput`, and code snippets stay on `$VAR`.
- [ ] Passes light mode, dark mode, `Crisp` / `Cozy` / `Glass`, desktop (`1440×900`), medium split (`1140×860`), mobile (`390×844`, `0px` horizontal overflow), keyboard navigation, and `npm run check:design`.
