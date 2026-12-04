import {
  Act,
  Change,
  Chip,
  Dot,
  Empty,
  HairlineList,
  HairlineRow,
  NeedCard,
  SecretValue,
  Stat,
  TextLink,
  Thing,
  Things,
  TraceItem,
  TraceList,
} from "@iammrduncan/magnesium/parts";
import { BellIcon, CheckIcon, PlayIcon, SparklesIcon, XIcon } from "lucide-react";
import { type ReactNode, useState } from "react";
import { GalleryArt, GalleryMark } from "../demo-brand.tsx";
import { follow, to } from "../nav.ts";

const SAFE_MASKED_TOKEN = "thm_tok_antislop_masked_preview";

function Comparison({
  number,
  title,
  why,
  avoid,
  use,
}: {
  number: string;
  title: string;
  why: string;
  avoid: ReactNode;
  use: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-4 border-t pt-6 first:border-t-0 first:pt-0">
      <div className="flex flex-col gap-1">
        <div className="flex items-baseline gap-2">
          <span className="font-mono text-xs text-quiet tabular-nums">{number}</span>
          <h3 className="text-base font-semibold text-foreground">{title}</h3>
        </div>
        <p className="max-w-[720px] text-soft">{why}</p>
      </div>

      <div className="grid gap-4 @2xl:grid-cols-2">
        <div className="flex min-w-0 flex-col overflow-hidden rounded-xl border border-wrong-edge bg-background">
          <div className="flex items-center gap-1.5 border-b border-wrong-edge bg-wrong-tint px-3 py-2 text-xs font-semibold text-wrong">
            <XIcon className="size-3.5 shrink-0" aria-hidden="true" />
            <span>Avoid (AI slop)</span>
          </div>
          <div data-anti-slop-demo="avoid" className="min-w-0 flex-1 p-4">
            {avoid}
          </div>
        </div>

        <div className="flex min-w-0 flex-col overflow-hidden rounded-xl border border-border bg-background">
          <div className="flex items-center gap-1.5 border-b border-border bg-good-tint px-3 py-2 text-xs font-semibold text-good">
            <CheckIcon className="size-3.5 shrink-0" aria-hidden="true" />
            <span>Use (Magnesium)</span>
          </div>
          <div data-anti-slop-demo="use" className="min-w-0 flex-1 p-4">
            {use}
          </div>
        </div>
      </div>
    </section>
  );
}

export default function AntiSlopComparisons() {
  const [selectedLane, setSelectedLane] = useState<"lane-1" | "lane-2">("lane-1");
  const [diffOpen, setDiffOpen] = useState(false);

  return (
    <div className="flex flex-col gap-8">
      <Comparison
        number="01"
        title="Bubbly 16 px cards + pastel pill soup → Tight 4 / 6 / 8 px hairlines + typographic inline status"
        why="Nested 16 px bubble cards, pastel capsule washes, and clusters of 999 px pills drown out the deciding state (while harsh 0 px brutalism swings too far). Use flat 1 px hairlines (Things / Thing), tight 4 / 6 / 8 px geometry (NeedCard), and restrained hairline Chip readouts with natural circular dots for real mutable states only."
        avoid={
          <div className="flex flex-col gap-3">
            <div className="rounded-[16px] border bg-sidebar p-3 shadow-lg">
              <div className="flex flex-col gap-2.5">
                <div className="rounded-[12px] border bg-card p-3 shadow-md">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold">pn-prefill-2</span>
                    <div className="flex flex-wrap gap-1">
                      <span className="rounded-full bg-indigo-500/15 px-2 py-0.5 text-[11px] font-medium text-indigo-600 dark:text-indigo-300">
                        AI Powered
                      </span>
                      <span className="rounded-full bg-fuchsia-500/15 px-2 py-0.5 text-[11px] font-medium text-fuchsia-600 dark:text-fuchsia-300">
                        Fast
                      </span>
                      <span className="rounded-full border px-2 py-0.5 text-[11px] text-quiet">
                        v2
                      </span>
                    </div>
                  </div>
                  <p className="mt-1 text-xs text-quiet">Hill climb · 9 days</p>
                </div>
                <div className="rounded-[12px] border bg-card p-3 shadow-md">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold">pn-quality-2</span>
                    <div className="flex flex-wrap gap-1">
                      <span className="rounded-full bg-cyan-500/15 px-2 py-0.5 text-[11px] font-medium text-cyan-700 dark:text-cyan-300">
                        Pro
                      </span>
                      <span className="rounded-full border px-2 py-0.5 text-[11px] text-quiet">
                        Synced
                      </span>
                    </div>
                  </div>
                  <p className="mt-1 text-xs text-quiet">Goal · paused</p>
                </div>
              </div>
            </div>
            <div className="flex items-center gap-3 rounded-[16px] border border-needs-edge bg-needs-card p-3">
              <span className="inline-flex size-8 flex-none items-center justify-center rounded-full bg-needs-tint text-needs">
                <BellIcon className="size-4" />
              </span>
              <span className="min-w-0 flex-1 text-xs font-semibold text-needs">
                Allow custom GPU kernel?
              </span>
              <span className="rounded-full bg-needs px-3 py-1 text-xs font-semibold text-white">
                Answer
              </span>
            </div>
          </div>
        }
        use={
          <div className="flex flex-col gap-4">
            <Things>
              <Thing
                name="pn-prefill-2"
                sub="day 9 · hill climb"
                end={
                  <Change direction="up" better>
                    57% faster
                  </Change>
                }
              >
                <Chip state={{ word: "At work", tone: "working" }} />
              </Thing>
              <Thing name="pn-quality-2" sub="day 2 · goal">
                <Chip state={{ word: "Paused", tone: "none" }} />
              </Thing>
            </Things>
            <NeedCard
              who="pn-prefill-2 · planner asks"
              question="Allow hand-edited GPU machine code?"
            >
              <Act>Later</Act>
              <Act look="main">Answer</Act>
            </NeedCard>
          </div>
        }
      />

      <Comparison
        number="02"
        title="Gradient-square icon logo, eyebrow pill, left stripe & pulsing dot → Bespoke mark & clean heading"
        why="A stock outline icon inside a gradient box is not a logo, and decorative eyebrows, coloured left stripes, emojis, pulsing dots, and button arrows add noise without facts."
        avoid={
          <div className="flex flex-col gap-3 rounded-[12px] border border-l-4 border-l-violet-500 p-4">
            <div className="flex items-center gap-2.5">
              <span
                aria-hidden="true"
                className="inline-flex size-7 items-center justify-center rounded-[8px] bg-gradient-to-br from-indigo-500 via-purple-500 to-pink-500 text-white shadow-md"
              >
                <SparklesIcon className="size-4" />
              </span>
              <span className="inline-flex items-center gap-1.5 rounded-full border border-violet-500/30 bg-violet-500/10 px-2.5 py-0.5 text-[11px] font-semibold tracking-wider text-violet-600 uppercase dark:text-violet-300">
                <span className="size-1.5 animate-pulse rounded-full bg-violet-500" />
                NEXT-GEN PLATFORM
              </span>
            </div>
            <p className="font-mono text-lg font-semibold">✨ Autonomous Engine 🚀</p>
            <div className="flex flex-wrap gap-2">
              <span className="inline-flex h-8 items-center rounded-full bg-gradient-to-r from-indigo-500 to-purple-600 px-3.5 text-xs font-semibold text-white">
                Get Started →
              </span>
              <span className="inline-flex h-8 items-center rounded-full border px-3.5 text-xs font-medium text-soft">
                Learn More ↗
              </span>
            </div>
          </div>
        }
        use={
          <div className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center gap-2.5">
              <GalleryMark />
              <h4 className="text-base font-semibold text-foreground">Campaign control</h4>
              <Chip state={{ word: "At work", tone: "working" }} />
            </div>
            <p className="text-soft">
              Assign candidates, inspect judge verdicts, and steer active runs from one control
              plane.
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <Act>Inspect runs</Act>
              <Act look="main" icon={PlayIcon}>
                Start a run
              </Act>
            </div>
          </div>
        }
      />

      <Comparison
        number="03"
        title="Token shown in UI or snippet → No active token in UI + $THERMITE_TOKEN"
        why="Active tokens never belong in headers, auth bars, or visible snippets — even masked reveal pills invite leaks. Show only the human grant label in persistent UI, keep commands on $THERMITE_TOKEN, and reserve copy-only SecretValue for one-time token creation."
        avoid={
          <div className="flex flex-col gap-3">
            <div className="rounded-md border bg-sidebar px-3 py-2 font-mono text-xs break-all text-foreground">
              Bearer thm_tok_example_plaintext_leak
            </div>
            <pre className="overflow-x-auto rounded-md border bg-sidebar p-3 font-mono text-xs text-foreground">
              {`curl -H "Authorization: Bearer thm_tok_example_plaintext_leak" \\
  https://control.example/v1/runs`}
            </pre>
          </div>
        }
        use={
          <div className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <Chip state={{ word: "dev-owner · all capabilities", tone: "good" }} />
              <SecretValue value={SAFE_MASKED_TOKEN} label="Newly minted token" />
            </div>
            <pre className="overflow-x-auto rounded-md border bg-sidebar p-3 font-mono text-xs text-foreground">
              {`curl -H "Authorization: Bearer $THERMITE_TOKEN" \\
  https://control.example/v1/runs`}
            </pre>
          </div>
        }
      />

      <Comparison
        number="04"
        title="Invented +12% stat cards & bare No data → Honest baseline metric + actionable Empty"
        why="Unbacked trend deltas deceive readers, and bare 'No data' leaves them stranded. Pair real metrics with named baselines, and tell the user why a view is empty and what to do next."
        avoid={
          <div className="flex flex-col gap-3">
            <div className="grid grid-cols-2 gap-2.5">
              <div className="rounded-[12px] border bg-card p-3 shadow-sm">
                <span className="text-xs text-quiet">Total Activity</span>
                <p className="mt-1 text-lg font-semibold">12,483</p>
                <span className="text-xs font-medium text-good">+12% this week</span>
              </div>
              <div className="rounded-[12px] border bg-card p-3 shadow-sm">
                <span className="text-xs text-quiet">Efficiency</span>
                <p className="mt-1 text-lg font-semibold">99.9%</p>
                <span className="text-xs font-medium text-good">+4.2% this week</span>
              </div>
            </div>
            <div className="rounded-[12px] border border-dashed p-5 text-center text-xs text-quiet">
              No data available.
            </div>
          </div>
        }
        use={
          <div className="flex flex-col gap-3">
            <Stat
              label="Prompt speed · the score"
              number="189"
              unit="tok/s"
              aside={
                <Change direction="up" better>
                  57% faster
                </Change>
              }
              note="120 tok/s at start (298 candidates measured)"
            />
            <Empty
              art={<GalleryArt size="small" />}
              action={
                <Act look="main" icon={PlayIcon}>
                  Start first run
                </Act>
              }
            >
              No active runs yet. Start a run to measure candidate changes.
            </Empty>
          </div>
        }
      />

      <Comparison
        number="05"
        title="Muddy warm-paper & brown surfaces → Clean white & black OKLCH neutrals + restrained accent"
        why="Warm-paper, beige, and brown dark surfaces are an AI-slop default that muddies contrast. Keep surfaces pure achromatic white and black (fxbot.sh OKLCH scale) and let one restrained Thermite flame accent carry the focal action and links."
        avoid={
          <div className="flex flex-col gap-3 rounded-[12px] border border-stone-300 bg-amber-50/70 p-4 text-stone-800 dark:border-stone-700 dark:bg-stone-900 dark:text-stone-200">
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold">Control overview</span>
              <span className="text-xs text-stone-500 dark:text-stone-400">Warm parchment</span>
            </div>
            <div className="rounded-[8px] border border-stone-300/80 bg-stone-200/60 p-3 text-xs text-stone-700 dark:border-stone-700 dark:bg-stone-800 dark:text-stone-300">
              Beige light surfaces and brown dark surfaces muddy borders, status tones, and code
              contrast.
            </div>
          </div>
        }
        use={
          <div className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-semibold text-foreground">Control overview</span>
              <TextLink href={to("/foundations")} onClick={follow}>
                Inspect neutral tokens
              </TextLink>
            </div>
            <div className="rounded-md border border-border bg-sidebar p-3 text-xs text-soft">
              Pure white and black OKLCH neutrals keep 1 px hairlines crisp so status tones and the
              single primary action stand out cleanly.
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Act>View campaigns</Act>
              <Act look="main" icon={PlayIcon}>
                Start run
              </Act>
            </div>
          </div>
        }
      />

      <Comparison
        number="06"
        title="Left-edge status stripes + boxed milestone cards → Left-border = selected only + flat TraceItem rows & uniform NeedCard"
        why="Colored left borders on static cards and boxed milestones collide with interactive selection and double up beside status dots. Reserve left accent bars strictly for selected items (HairlineRow), use a uniform 1 px amber hairline on NeedCard, and render milestones as flat TraceItem rows."
        avoid={
          <div className="flex flex-col gap-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-l-2 border-l-needs bg-background p-3">
              <div className="min-w-0 flex-1">
                <div className="font-mono text-xs font-semibold text-needs">approval · run-402</div>
                <div className="text-sm font-semibold text-foreground">
                  Approve attempt #15 (+14.2%)?
                </div>
              </div>
              <span className="rounded-md border px-2 py-1 text-xs text-soft">Dismiss</span>
            </div>
            {(
              [
                ["good", "border-l-good", "Attempt #15 promoted (+14.2%)", "01:38:04"],
                ["needs", "border-l-needs", "Held attempt #14 for review", "01:35:51"],
              ] as const
            ).map(([tone, edge, text, at]) => (
              <div
                key={text}
                className={`flex items-center gap-2 rounded-sm border border-l-2 ${edge} bg-sidebar px-3 py-2 text-xs`}
              >
                <Dot tone={tone} className="size-1.5" />
                <span className="min-w-0 flex-1 truncate font-medium text-foreground">{text}</span>
                <span className="font-mono text-[11px] text-quiet tabular-nums">{at}</span>
              </div>
            ))}
          </div>
        }
        use={
          <div className="flex flex-col gap-3">
            <NeedCard who="approval · run-402" question="Approve attempt #15 (+14.2%)?">
              <Act className="h-7 px-2.5 text-xs">Dismiss</Act>
              <Act look="main" className="h-7 px-2.5 text-xs">
                Approve
              </Act>
            </NeedCard>
            <TraceList>
              <TraceItem
                who="judge"
                title="Attempt #15 promoted (+14.2%)"
                tone="good"
                badge="Promoted"
                meta="01:38:04"
                open={diffOpen}
                onOpenChange={setDiffOpen}
                action={
                  <Act className="h-6 px-2 text-xs" onClick={() => setDiffOpen((v) => !v)}>
                    {diffOpen ? "Hide" : "Diff"}
                  </Act>
                }
                body={'{\n  "attemptId": "att_015",\n  "deltaPct": 14.2\n}'}
              />
              <TraceItem
                who="control"
                title="Need resolved (dismiss)"
                tone="good"
                badge="Resolved"
                meta="01:35:51"
              />
            </TraceList>
            <HairlineList label="Interactive lane selection (left-border = selected only)">
              {(["lane-1", "lane-2"] as const).map((lane) => (
                <HairlineRow
                  key={lane}
                  selected={selectedLane === lane}
                  onClick={() => setSelectedLane(lane)}
                >
                  <Dot tone={lane === "lane-1" ? "working" : "none"} className="size-1.5" />
                  <span className="min-w-0 flex-1 truncate font-mono text-xs font-medium text-foreground">
                    {lane}
                  </span>
                  <span className="font-mono text-[11px] text-quiet">
                    {selectedLane === lane ? "selected" : "click to select"}
                  </span>
                </HairlineRow>
              ))}
            </HairlineList>
          </div>
        }
      />
    </div>
  );
}
