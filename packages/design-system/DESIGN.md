# Magnesium Design Guidelines & Anti-Slop Craft Guide

`@iammrduncan/magnesium` is the shared design system for Thermite and `fxbot`. It ships product-neutral primitives (`@iammrduncan/magnesium/primitives`), composed parts (`@iammrduncan/magnesium/parts`), optional feature modules (`/providers`, `/chat`, `/editor`), and semantic CSS tokens with thin brand presets (`theme/base.css` + `theme/thermite.css` or `theme/fxbot.css`).

This guide states the visual, structural, editorial, and security rules that govern every screen built on Magnesium. Every rule is verifiable in code review and in browser inspection across light mode, dark mode, desktop, and mobile viewports.

---

## 1. Brand & Palette Restraint (60 / 30 / 10)

Keep surfaces neutral so data, status, and the single primary action read immediately.

- **60% primary canvas:** `bg-background` — clean white and black `fxbot.sh` OKLCH pure neutrals (`oklch(1 0 0)` light, `oklch(0.145 0 0)` dark) shared across both Thermite and `fxbot`.
- **30% recessed structure:** `bg-sidebar` (`oklch(0.985 0 0)` light, `oklch(0.205 0 0)` dark) for navigation rails, code blocks, and recessed trays; `bg-chosen` for neutral hover and selected rows; `border-border` (`border-line`) and `border-edge` for single `1px` hairlines.
- **10% deliberate signal:**
  - **One restrained brand accent:** `--primary` / `--brand-accent` / `--brand-accent-tint` (restrained Thermite flame `#c2410c` / `#fb923c` on Thermite; neutral ink on `fxbot`). Use it at the key focal moment only: the screen's single primary button (`Act look="main"`), active sidebar item, active tab bottom rule, and inline text links (`TextLink`).
  - **Five semantic state tones:** `good`, `working`, `needs`, `wrong`, `idle` (`none`). Each pairs a foreground colour with a subtle tint (`*-tint`) and is always paired with a word or shape so colour never carries meaning alone.
- **Light and dark parity:** Every custom property mapped in `@theme inline` (`src/theme/base.css`) must define both light and dark values, and every preset override must define both light and dark pairs. `npm run check:design` enforces this automatically.

### Brand marks and logos

- **No slop icon-in-gradient-square logos.** Never place a stock outline icon (flame, sparkle, bolt, cube, star) inside a rounded gradient square and call it a brand logo.
- Host products own their real bespoke marks and illustrations and inject them through the `brand` prop (`Frame`, `Lone`) and `art` prop (`Empty`, `Lone`).
- `@iammrduncan/magnesium` itself stays completely product-neutral (`npm run check:design` enforces zero imports from host packages). Its own gallery uses a minimal geometric `Mg` emblem strictly as a neutral placeholder.

### Explicit palette bans

- Muddy warm-paper, beige, stone, or tinted brown backgrounds and borders — an overused AI-slop default that dulls contrast and visual clarity. Keep surfaces clean white & black `fxbot.sh` OKLCH pure neutrals and let restrained brand accents carry identity.
- Generic blue-to-purple, blue-to-cyan, purple-to-pink, or rainbow gradients as primary surfaces or hero treatments.
- Neon glows, blurred radial background orbs, or tinted box shadows on cards, buttons, and badges.
- Page-wide glassmorphism (`backdrop-blur`) on navbars, sidebars, cards, or tables. Backdrop blur belongs strictly to lifted modal and sheet scrims (dose cap: active overlay only).
- Scattered palettes with 5–7 arbitrary accent colours on one screen.
- Forcing dark mode with no brand justification or breaking system `prefers-color-scheme` support.

---

## 2. Tight Refined Geometry (4px / 6px / 8px), Flat Structure & Zero Badge Soup

Hierarchy comes from whitespace, type weight, and single `1px` hairlines — never layers of bubbly `16px` cards, clusters of `999px` pastel pills, or harsh `0px` brutalist boxes.

- **Tight refined `4px / 6px / 8px` geometry on Thermite (token-driven across presets):** Every Magnesium part binds its corners strictly to Magnesium's radius tokens (`rounded-sm`, `rounded-md`, `rounded-lg`, `rounded-xl`, `rounded-4xl`) — never hardcoded `rounded-full` capsules or bubbly `>= 12px` corners.
  - On **Thermite (`thermite.css`)**, the radius tokens form a crisp, restrained Linear / Vercel / `fxbot.sh` scale: `--radius: 0.375rem` (`6px`), `--r-sm: 4px` (compact chips, counts, inline controls, checkboxes), `--r-md` / `--r-lg: 6px` (buttons, inputs, selects, nav items, panels, tables, flat cards), `--r-xl`..`--r-3xl: 8px` (modals, dialogs, large containers — never bubbly `16px`), and `--r-4xl: 4px` (badges/tags stay crisp `4px`, never `999px` capsule pills).
  - **Tasteful natural circles only where circles belong:** keep tiny `6px`/`8px` status `Dot` indicators (`Dot` and the `size-1.5` dot inside `Chip`) and functional `Switch` thumbs naturally circular (`rounded-full`). Never make chips, badges, buttons, filter pills, inputs, or cards pill-shaped.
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

## 3. Typography & Editorial Hierarchy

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

## 4. Icons, Motion & Decoration Dose Caps

Every mark, border, shadow, and animation must carry information.

- **Concrete Lucide icons only:** Pick icons that directly match the domain concept. Stroke width follows `--icon-stroke` (`1.75` on Thermite, `2` on `fxbot`). When no icon clarifies the label, omit the icon.
- **Zero generic AI icons:** Never use `SparklesIcon`, stars, magic wands, glowing orbs, diamonds, robots, or lightning bolts as feature filler.
- **Zero emoji decoration:** Never place emoji (`🚀`, `✨`, `🔥`, `✅`, `📈`) in headings, buttons, navigation, badges, or UI bullets.
- **Zero decorative arrows on buttons:** Do not append `→` or `↗` to buttons as decoration. Reserve `ArrowUpRightIcon` strictly for external navigation (`NavLine out`).
- **Left-border = selected only:** Colored or thick left borders (`shadow-[inset_2px_0_0_var(--brand-accent)]`, or `border-l-2 border-brand-accent` on active vertical TOC links) are reserved strictly for interactive **selected / active** items. Never use colored or thick left borders on static cards, banners, callouts, `NeedCard`, notices, or milestone rows — signal state with a circular `6px` `Dot`/`Status`, a uniform `1px` semantic hairline (`border-working-edge`, `border-good-edge`, `border-needs-edge`, `border-wrong-edge`), or a neutral `bg-surface-header` band. Neutral `1px` structural dividers (`border-l border-border`) and neutral typographic `blockquote` rules remain allowed.
- **Flat elevation by default:** Most elements sit flat on `bg-background` or `bg-sidebar` with a `1px` border. Reserve `--elev-md` and `--elev-dialog` shadows strictly for lifted popovers, dropdown menus, and dialogs.
- **Purposeful motion only:** Zero endless `animate-pulse`, `animate-bounce`, or floating loops on static UI. Spinners (`LoaderCircleIcon` inside `Loading` or `FoldPill busy`) and `Skeleton` placeholders appear only while a real operation is in flight.

### Dose caps

| Element | Allowed use | Hard cap |
| --- | --- | --- |
| Brand accent (`bg-primary`) | Screen's primary action (`Act look="main"`) | 1 primary CTA per screen / modal |
| Glass / `backdrop-blur` | Active `Dialog` / `Sheet` overlay scrim | Overlay scrim only (0 on cards/nav/bars) |
| Glow / tinted shadow | None by default | 0 on static chrome |
| Elevation shadow | Popovers, menus, dialogs, primary button lip | Lifted surfaces only |
| `Stat` tiles | Real metrics tied to the screen's decision | At most 4 in a row |
| `Menu` lines | Rare secondary actions, destructive last | At most 7 items |
| Corner radius (Thermite) | Tight token-driven `--r-*` scale (`4px` / `6px` / `8px`; circular `6px`/`8px` status dots & `Switch` only) | `<= 8px` (zero `16px` bubbles, zero `999px` pills, zero `0px` brutalism) |
| Status `Dot` / `Chip` | Real mutable runtime or review state (circular dot + hairline `4px` readout, zero pastel fill) | Never beside static headings |
| Left accent bar / border | Interactive selected row, active nav, or active TOC link only | 0 on static cards, banners, or milestones |
| Endless CSS animations | Active in-flight spinner / fetch skeleton only | 0 on idle content |

---

## 5. Honest Data, Actionable States & Secret Hygiene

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

## 6. Magnesium Component Selection & Usage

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
| `BesideHost`, `BesidePanel`, `ScreenHeader` | `/parts` | Secondary detail/inspector pane beside a live workspace on desktop, collapsing to a right `Sheet` on mobile | Simple modal forms (use `ResponsiveDialog`) |
| `ResizeGutter`, `PaneGutter`, `SidebarGutter` | `/parts` | Accessible WAI-ARIA splitter between resizable panes (pointer drag, 8 px snap, double-click reset, keyboard arrows) | Fixed-width layouts |
| `Tree`, `Split` | `/parts` | Hierarchical folders/files beside a detail pane; stacks cleanly on narrow viewports | Flat navigation lists |
| `Views`, `Fields`, `Band` | `/parts` | Faceted log/candidate explorer with selectable time histogram and dense `Grid` | Simple lists without filtering or time ranges |
| `Empty`, `Nothing`, `Loading` | `/parts` | `Empty` (cause + next CTA + optional host `art`), `Nothing` (quiet single-line zero state), `Loading` (single-line in-flight status) | Bare `"No data"` messages or layout-shifting spinners |
| `Wrong`, `Failure` | `/parts` | Plain-language error banner (`role="alert"`) with direct recovery control (`Try again`) | Form field validation (use `aria-invalid` + `FormError`) |
| `Lone`, `Alone` | `/parts` | `Lone` for centered sign-in/onboarding (`brand` + `art` props); `Alone` for fatal faults before the shell mounts | Normal signed-in views |
| `PluginIcon` | `/parts` | Deterministic procedural emblems keyed by plugin ID (`com.example/name`) | Product logos (pass host mark via `brand`) |

Optional isolated subpaths (zero bundle cost unless imported):

- `@iammrduncan/magnesium/providers` — `ProviderCatalog`, `ProviderConnectCard`, `ModelCombobox`, `DeviceCodePanel`, lazy `ProviderMark`.
- `@iammrduncan/magnesium/chat` — `TraceSteps`, `Markdown`, `Message`, `Bubble`, `MessageScroller`.
- `@iammrduncan/magnesium/editor` — ProseMirror `Editor`, `FormatBar`, and formatting helpers.

---

## 7. Presets: Thermite vs. `fxbot`

Always import `theme/base.css` first, followed by one preset:

```css
@import "@iammrduncan/magnesium/theme/base.css";
@import "@iammrduncan/magnesium/theme/thermite.css"; /* or fxbot.css */
```

| Token / property | Thermite (`thermite.css`) | `fxbot` (`fxbot.css`) |
| --- | --- | --- |
| Surface palette | Clean white & black `fxbot.sh` OKLCH pure neutrals (`oklch(1 0 0)` light, `oklch(0.145 0 0)` dark) | Clean white & black OKLCH pure neutrals (`oklch(1 0 0)` light, `oklch(0.145 0 0)` dark) |
| Brand accent (`--brand-accent`) | Restrained Thermite flame (`#c2410c` light, `#fb923c` dark) | Neutral foreground ink (`var(--foreground)`) |
| Body size (`--body-size`) | `0.875rem` (`14px`) | `1rem` (`16px`) |
| Control height (`--control-h`) | `2.25rem` (`36px`) | `2rem` (`32px`) |
| Radius scale | Tight refined `4px / 6px / 8px` (`--radius: 0.375rem`, `--r-sm`/`--r-4xl: 4px`, `--r-md`/`--r-lg: 6px`, `--r-xl`..`--r-3xl: 8px`) | Proportional `0.625rem` (`--radius * 0.6..2.6`) |
| Monospace font (`--mono-font`) | `Geist Mono Variable` | System monospace stack |
| Medium weight (`--weight-medium`) | `600` (2-weight system: `400` & `600`) | `500` (`400`, `500`, `600`) |
| Lucide stroke (`--icon-stroke`) | `1.75` | `2` |

---

## 8. Pre-Ship Craft Checklist

Before shipping any screen or part:

- [ ] Palette uses clean white & black `fxbot.sh` OKLCH neutral surfaces with zero muddy warm-paper, beige, or brown tints; restrained brand accent appears at the key focal action, active state, and links — not everywhere.
- [ ] Zero slop icon-in-gradient-square logos; host apps pass their real bespoke mark via `brand` / `art`.
- [ ] Tight refined `4px / 6px / 8px` geometry on Thermite (`rounded-sm` `4px`, `rounded-md`/`rounded-lg` `6px`, `rounded-xl` `8px`) with natural circular `6px`/`8px` status dots & `Switch` thumbs — zero bubbly `>= 12px` cards/modals, zero `999px` capsule pill soup, and zero harsh `0px` brutalism.
- [ ] Flat hairline structure with no card-in-card nesting, no eyebrow pills above `<h1>`, no pastel badge soup, and left-border = selected only (zero colored/thick left borders on static cards, banners, callouts, `NeedCard`, or milestone rows).
- [ ] Zero generic AI icons (`SparklesIcon`, stars, robots, orbs), zero decorative emoji, zero decorative arrows on buttons, and zero endless pulse/bounce loops.
- [ ] Every number, delta, and table row is real (or clearly labelled in gallery examples); empty, loading, and error states state cause and next action.
- [ ] Zero active or stored tokens shown anywhere in the UI (no raw tokens, no `token:<grantId>`, no persistent token preview widgets); one-time minted secrets use copy-only `SecretValue`, secret form inputs use `SecretInput`, and code snippets stay on `$VAR`.
- [ ] Passes light mode, dark mode, desktop (`1440×900`), mobile (`390×844`, `0px` horizontal overflow), keyboard navigation, and `npm run check:design`.
