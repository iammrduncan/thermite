import {
  Field,
  Grid,
  Mono,
  SecretInput,
  SecretValue,
  TextLink,
} from "@iammrduncan/magnesium/parts";
import { useState } from "react";
import { follow, to } from "../nav.ts";

const DEMO_TOKEN = "thm_tok_guidelines_demo_masked";
const DEMO_PASSPHRASE = "example_local_passphrase_only";

const CRAFT_RULES = [
  {
    number: "01",
    title: "Clean white & black neutrals (60 / 30 / 10) + restrained accent",
    summary:
      "Pure achromatic OKLCH white and black surfaces (fxbot.sh scale: bg-background, bg-sidebar, bg-chosen) carry 90% of the screen. Reserve the restrained Thermite flame accent for one primary action, active navigation, active tabs, and links. Avoid muddy warm-paper/beige/brown backgrounds, generic blue-purple gradients, neon glows, or 5–7 arbitrary colours.",
  },
  {
    number: "02",
    title: "Tight refined 4 px / 6 px / 8 px geometry, flat hairlines & zero badge soup",
    summary:
      "Thermite uses a crisp 4 px / 6 px / 8 px radius scale (zero 16 px bubble cards, zero 999 px pill soup, zero 0 px brutalist harshness; fxbot inherits its proportional scale cleanly). Keep tiny 6 px / 8 px status dots and Switch thumbs naturally circular, separate regions with 1 px hairlines, and reserve restrained Chip readouts for real mutable states only.",
  },
  {
    number: "03",
    title: "Editorial typography & left alignment",
    summary:
      "Geist Variable for UI copy; monospace with tabular figures strictly for copyable IDs, metrics, commands, and masked tokens. Keep headings and prose left-aligned with clear ink contrast (foreground, soft, quiet).",
  },
  {
    number: "04",
    title: "Concrete icons, left-border = selected only & strict motion caps",
    summary:
      "Use relevant Lucide icons only — zero generic AI sparkles, orbs, or robots, zero decorative emoji, zero decorative arrows on buttons, and zero endless pulse or bounce loops. Left-border = selected only: reserve colored or thick left borders strictly for interactive selected or active items, never on static cards, banners, callouts, NeedCard, or milestone rows. Shadows belong only on lifted overlays.",
  },
  {
    number: "05",
    title: "Honest data, actionable states & bespoke brand slots",
    summary:
      "Never invent KPI deltas (+12%) or fake users. Empty, loading, and error states name the cause and one next action. Host apps pass their real bespoke mark via brand — never a stock icon inside a gradient square.",
  },
  {
    number: "06",
    title: "Masked secrets everywhere",
    summary:
      "Never render raw tokens, API keys, or passwords in DOM text or displayed snippets. Always render credentials with SecretValue, accept input with SecretInput, and display $THERMITE_TOKEN placeholders in visible commands.",
  },
] as const;

const DOSE_CAPS = [
  ["Primary CTA (Act main)", "One deciding action per view, last in its row", "1 per screen"],
  ["Glass (backdrop-blur)", "Active Dialog / Sheet scrim only", "0 on cards, bars, nav"],
  ["Elevation shadow", "Popovers, dropdown menus, dialogs", "Flat cards by default"],
  ["Stat tiles", "Real metrics with named baselines", "At most 4 in a row"],
  ["Menu items", "Rare actions, destructive item last", "At most 7 lines"],
  [
    "Corner radius (Thermite)",
    "Tight 4 px / 6 px / 8 px via --r-* (circular 6 px/8 px status dots & Switch only)",
    "4 / 6 / 8 px (0 pills)",
  ],
  [
    "Status Dot / Chip",
    "Real mutable runtime or review state (circular dot + 4 px hairline, no fill)",
    "0 beside static headings",
  ],
  [
    "Left accent bar / border",
    "Interactive selected row, active nav, or active TOC link only",
    "0 on static cards, banners, or milestones",
  ],
  ["Animation", "In-flight Loading spinner or active fetch Skeleton", "0 endless idle loops"],
] as const;

const COMPONENT_GUIDE = [
  [
    "App chrome",
    "Frame, NavLine, NavList",
    "Desktop sidebar + mobile drawer; pass host mark via brand",
  ],
  [
    "View structure",
    "Screen, Section, Tabs",
    "Breadcrumbs, H1, state chip, actions, <=20-word summary",
  ],
  ["1–4 items", "Things, Thing", "Flat hairline rows with inline sparkline and state chip"],
  ["5+ rows", "Grid, Named", "Single-line columns with horizontal scroll on mobile"],
  ["Entity metadata", "Facts, Mono", "Up to 6 key-value pairs without card boxes"],
  [
    "Owner decision",
    "NeedCard",
    "Uniform 1 px amber hairline panel (border-needs-edge bg-needs-card, 0 left stripe) with 6 px dot, primary action last, and optional footer slot",
  ],
  [
    "Live trace & milestones",
    "TraceList, TraceItem",
    "Flat 1 px hairline rows with 6 px dot, expandable monospace body, optional action beside meta, and data-message-id support",
  ],
  [
    "Secrets & tokens",
    "SecretValue, SecretInput",
    "Masked by default; 1-click Copy never unmasks on screen",
  ],
  ["Public IDs", "CopyId", "HTTP-safe one-click copy for non-secret identifiers"],
  ["Forms & options", "Field, Fold, Group", "Controls scaled by --control-h with i help badges"],
  [
    "Adaptive layout",
    "BesidePanel, SettingsShell, ResponsiveDialog",
    "Desktop panes and rails that adapt cleanly on phones",
  ],
  [
    "Zero & error states",
    "Empty, Nothing, Loading, Wrong, Failure",
    "Name the cause and offer the single next action",
  ],
] as const;

export default function GuidelinesReference() {
  const [tokenInput, setTokenInput] = useState("");

  return (
    <div className="flex flex-col gap-10">
      <ol className="flex flex-col border-b">
        {CRAFT_RULES.map((rule) => (
          <li
            key={rule.number}
            className="grid gap-1.5 border-t py-4 sm:grid-cols-[2.5rem_minmax(0,1fr)] sm:gap-4"
          >
            <span className="font-mono text-xs text-quiet tabular-nums">{rule.number}</span>
            <div className="flex min-w-0 flex-col gap-1">
              <h3 className="font-semibold text-foreground">{rule.title}</h3>
              <p className="max-w-[720px] text-soft">{rule.summary}</p>
            </div>
          </li>
        ))}
      </ol>

      <div className="flex flex-col gap-4">
        <div className="flex flex-col gap-1">
          <h3 className="text-base font-semibold text-foreground">
            Secret hygiene (copy-once only)
          </h3>
          <p className="max-w-[720px] text-soft">
            Never show active or stored tokens in headers, auth bars, or persistent views. Use{" "}
            <Mono>SecretValue</Mono> (masked, copy-only) strictly for one-time freshly minted tokens
            at creation, and <Mono>SecretInput</Mono> for password or token entry.
          </p>
        </div>

        <div className="grid gap-6 border-t pt-4 md:grid-cols-2">
          <div className="flex min-w-0 flex-col gap-4">
            <div className="flex flex-col gap-1.5">
              <span className="text-xs text-quiet">One-time minted token (copy-only)</span>
              <SecretValue value={DEMO_TOKEN} label="Bearer token" />
            </div>
            <div className="flex flex-col gap-1.5">
              <span className="text-xs text-quiet">Unprefixed secret (copy-only)</span>
              <SecretValue value={DEMO_PASSPHRASE} label="Signing passphrase" />
            </div>
            <Field
              label="Custom bearer token"
              htmlFor="guidelines-secret-input"
              help="Starts as type=password with autoComplete=off and spellCheck=false."
            >
              <SecretInput
                id="guidelines-secret-input"
                label="Bearer token"
                value={tokenInput}
                onChange={(e) => setTokenInput(e.target.value)}
                placeholder="Paste a bearer token"
              />
            </Field>
          </div>

          <div className="flex min-w-0 flex-col gap-2">
            <span className="text-xs text-quiet">
              Displayed command snippets always use an environment placeholder
            </span>
            <pre className="overflow-x-auto rounded-md border bg-sidebar p-3 font-mono text-xs text-foreground">
              {`curl -sS https://control.example/v1/runs \\
  -H "Authorization: Bearer $THERMITE_TOKEN"`}
            </pre>
            <p className="text-xs text-quiet">
              Written standard: <Mono>packages/design-system/DESIGN.md</Mono>.{" "}
              <TextLink href={to("/anti-slop")} onClick={follow}>
                Inspect side-by-side anti-slop comparisons
              </TextLink>
              .
            </p>
          </div>
        </div>
      </div>

      <div className="flex flex-col gap-3">
        <h3 className="text-base font-semibold text-foreground">
          Decoration &amp; motion dose caps
        </h3>
        <Grid
          label="Decoration dose caps"
          columns="minmax(0,1.1fr) minmax(0,1.4fr) 160px"
          heads={["Element", "Allowed use", "Hard cap"]}
          rows={DOSE_CAPS.map(([element, use, cap]) => ({
            key: element,
            cells: [
              <span key="e" className="font-semibold text-foreground">
                {element}
              </span>,
              <span key="u" className="text-soft">
                {use}
              </span>,
              <span key="c" className="font-mono text-xs text-quiet">
                {cap}
              </span>,
            ],
          }))}
        />
      </div>

      <div className="flex flex-col gap-3">
        <h3 className="text-base font-semibold text-foreground">When to use which part</h3>
        <Grid
          label="Component selection guide"
          columns="150px minmax(0,1fr) minmax(0,1.4fr)"
          heads={["Need", "Magnesium part", "Guidance"]}
          rows={COMPONENT_GUIDE.map(([need, part, why]) => ({
            key: need,
            cells: [
              <span key="n" className="font-semibold text-foreground">
                {need}
              </span>,
              <Mono key="p">{part}</Mono>,
              <span key="w" className="text-soft">
                {why}
              </span>,
            ],
          }))}
        />
      </div>
    </div>
  );
}
