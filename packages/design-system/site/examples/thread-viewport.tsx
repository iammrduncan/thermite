import {
  Segmented,
  Status,
  SteeringComposer,
  type SteeringLaneOption,
  type SteeringRuleKind,
  type SteeringStatusBadge,
  ThreadViewport,
} from "@iammrduncan/magnesium/parts";
import { useState } from "react";

const LANES: readonly SteeringLaneOption[] = [
  { id: "lane-1", label: "lane-1" },
  { id: "lane-2", label: "lane-2" },
  { id: "planner", label: "planner" },
  { id: "advisor", label: "advisor" },
];

interface SampleSteer {
  id: string;
  target: string;
  text: string;
  badge: SteeringStatusBadge;
}

const INITIAL_STEERS: SampleSteer[] = [
  {
    id: "s-1",
    target: "lane-1",
    text: "Try shared-memory bank padding (+8 halfs) before touching warp-level unrolling.",
    badge: { tone: "good", label: "Live" },
  },
];

export default function ThreadViewportAndSteeringShowcase() {
  const [runState, setRunState] = useState<"running" | "paused" | "completed">("running");
  const [draft, setDraft] = useState("");
  const [laneId, setLaneId] = useState("lane-1");
  const [keepAsRule, setKeepAsRule] = useState(false);
  const [ruleKind, setRuleKind] = useState<SteeringRuleKind>("focus");
  const [steers, setSteers] = useState<SampleSteer[]>(INITIAL_STEERS);
  const [badge, setBadge] = useState<SteeringStatusBadge>({ tone: "good", label: "Live" });

  const handleSubmit = () => {
    const trimmed = draft.trim();
    if (!trimmed) return;
    const nextBadge: SteeringStatusBadge = keepAsRule
      ? { tone: "working", label: "Saved rule" }
      : runState === "paused" || !laneId
        ? { tone: "needs", label: "Queued" }
        : { tone: "good", label: "Live" };
    setSteers((prev) => [
      ...prev,
      {
        id: `s-${prev.length + 1}`,
        target: laneId || "All lanes",
        text: trimmed,
        badge: nextBadge,
      },
    ]);
    setBadge(nextBadge);
    setDraft("");
    if (keepAsRule) setKeepAsRule(false);
  };

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-3">
        <Segmented
          label="Run state"
          options={[
            { value: "running", label: "Running" },
            { value: "paused", label: "Paused" },
            { value: "completed", label: "Completed" },
          ]}
          chosen={runState}
          onChoose={setRunState}
          small
        />
      </div>

      <div className="flex h-[380px] overflow-hidden rounded-md border bg-background text-foreground">
        <ThreadViewport
          label="Sample agent thread"
          header={
            <div className="flex items-center justify-between gap-2 border-b bg-background px-4 py-2">
              <div className="flex items-center gap-2 font-mono text-xs">
                <span className="font-semibold text-foreground">{laneId || "All lanes"}</span>
                <span className="text-quiet">attempt #14</span>
              </div>
              <Status
                tone={runState === "running" ? "good" : runState === "paused" ? "needs" : "none"}
              >
                {runState === "running"
                  ? "SSE live"
                  : runState === "paused"
                    ? "Paused"
                    : "Completed"}
              </Status>
            </div>
          }
          footer={
            <SteeringComposer
              value={draft}
              onChange={setDraft}
              onSubmit={handleSubmit}
              lanes={LANES}
              laneId={laneId}
              onLaneChange={setLaneId}
              keepAsRule={keepAsRule}
              onKeepAsRuleChange={setKeepAsRule}
              ruleKind={ruleKind}
              onRuleKindChange={setRuleKind}
              disabled={runState === "completed"}
              disabledReason={
                runState === "completed" ? "Run is completed — steering is unavailable." : undefined
              }
              hint={
                runState === "paused"
                  ? "Run is paused — message queues for resume, or check Keep as active rule."
                  : undefined
              }
              statusBadge={badge}
              placeholder={`Steer ${laneId || "all lanes"} mid-turn…`}
            />
          }
        >
          <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 py-3">
            <div className="mx-auto flex w-full max-w-4xl flex-col gap-3">
              <div className="border-b pb-3 text-sm text-foreground">
                <p className="font-mono text-xs text-quiet">worker:lane-1 · 18ms</p>
                <p className="mt-1">
                  Loaded <code className="rounded-sm bg-muted px-1 font-mono text-xs">gemv.cu</code>{" "}
                  and verified shared-memory tile stride alignment.
                </p>
              </div>
              {steers.map((entry) => (
                <div
                  key={entry.id}
                  className="flex flex-col gap-1 rounded-md border border-l-2 border-l-brand-accent bg-sidebar px-3 py-2 text-sm"
                >
                  <div className="flex items-start gap-2">
                    <span className="font-mono font-semibold text-brand-accent">&gt;</span>
                    <span className="whitespace-pre-wrap text-foreground">{entry.text}</span>
                  </div>
                  <div className="flex items-center gap-2 pl-4 font-mono text-[11px] text-quiet">
                    <span>{entry.target}</span>
                    <span>·</span>
                    <span>{entry.badge.label}</span>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </ThreadViewport>
      </div>
    </div>
  );
}
