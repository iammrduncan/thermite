import * as M from "@iammrduncan/magnesium/parts";
import * as P from "@iammrduncan/magnesium/primitives";
import { FlagIcon } from "lucide-react";
import { useEffect, useState } from "react";
import type * as Api from "./api.ts";

export function formatWrapUpReasonLabel(reason?: Api.ResearchWrapUpReason): string {
  switch (reason) {
    case "operator_requested":
      return "Requested by operator";
    case "no_progress_cooldown":
      return "No-progress cooldown";
    case "target_grades_met":
      return "Target grades met";
    default:
      return "Synthesis queued";
  }
}

export function WrapUpDialog({
  open,
  onOpenChange,
  run,
  busy = false,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  run: Api.RunDetail;
  busy?: boolean;
  onConfirm: (opts: { mode: Api.ResearchWrapUpMode; reason?: string }) => void;
}) {
  const clock = run.researchProgressClock;
  const isPaused = run.status === "paused";
  const isDraining = !isPaused && clock?.wrapUpRequestedAt !== undefined;
  const [mode, setMode] = useState<Api.ResearchWrapUpMode>(
    isDraining || isPaused ? "immediate" : "drain",
  );
  const [note, setNote] = useState("");

  useEffect(() => {
    if (!open) return;
    setMode(isDraining || isPaused ? "immediate" : "drain");
    setNote("");
  }, [open, isDraining, isPaused]);

  const questions = run.researchQuestions ?? [];
  const metCount = questions.filter((q) => {
    const rank = { unanswered: 0, minimal: 1, solid: 2, thorough: 3, verified: 4 } as const;
    const cur = rank[q.grade ?? "unanswered"] ?? 0;
    const tgt = rank[q.targetGrade ?? "solid"] ?? 2;
    return cur >= tgt && cur > 0;
  }).length;
  const ev = run.research?.evidence;
  const summaryParts = [
    questions.length > 0 ? `${metCount} / ${questions.length} questions at target grade` : null,
    ev ? `${ev.verifiedQuotes} verified quotes` : null,
    ev ? `${ev.sourcesArchived} sources archived` : null,
  ].filter(Boolean);

  const title = isDraining
    ? "Synthesize immediately?"
    : isPaused
      ? "Wrap up paused research & synthesize?"
      : "Wrap up research & synthesize report?";

  const description = isDraining
    ? "Wrap-up is already queued to finish the current round. Stop the in-flight worker round now to write the final report and handoff immediately."
    : isPaused
      ? "Resumes directly into final synthesis using all archived sources and verified quotes collected so far. No new worker rounds will run."
      : "Stops spawning new research rounds, runs final synthesis over archived sources and verified quotes, writes the report & handoff, and marks the run completed.";

  const effectiveMode: Api.ResearchWrapUpMode = isDraining || isPaused ? "immediate" : mode;
  const submitLabel = isDraining ? "Synthesize now" : "Wrap up & synthesize";

  return (
    <P.Dialog open={open} onOpenChange={onOpenChange}>
      <P.DialogContent
        role="dialog"
        showCloseButton={false}
        data-testid="research-wrap-up-dialog"
        className="max-w-[480px] gap-4 rounded-xl border border-edge p-6 shadow-dialog ring-0 sm:max-w-[480px]"
      >
        <div className="flex flex-col gap-1.5">
          <P.DialogTitle className="text-base font-semibold text-foreground">{title}</P.DialogTitle>
          <P.DialogDescription className="text-sm leading-relaxed text-soft">
            {description}
          </P.DialogDescription>
        </div>

        {summaryParts.length > 0 && (
          <div
            data-testid="wrap-up-evidence-summary"
            className="rounded-md border border-border bg-surface-header px-3 py-2 font-mono text-[11.5px] text-soft tabular-nums"
          >
            {summaryParts.join(" · ")}
          </div>
        )}

        {!isPaused && !isDraining && (
          <fieldset
            aria-label="Wrap-up mode"
            className="flex flex-col gap-2 border-0 p-0"
            data-testid="wrap-up-mode-group"
          >
            {(
              [
                {
                  value: "drain" as const,
                  title: "Finish current round & synthesize",
                  badge: "Recommended",
                  detail:
                    "Stops new rounds, lets active worker round(s) finish and save verified quotes, then runs final synthesis.",
                },
                {
                  value: "immediate" as const,
                  title: "Stop active round now & synthesize",
                  detail:
                    "Cancels in-flight worker turn(s) immediately and synthesizes from verified quotes already recorded.",
                },
              ] as const
            ).map((opt) => {
              const selected = mode === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  aria-pressed={selected}
                  data-testid={`wrap-up-mode-${opt.value}`}
                  onClick={() => setMode(opt.value)}
                  className={`flex w-full cursor-pointer items-start gap-3 rounded-md border px-3 py-2.5 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring ${
                    selected
                      ? "border-brand-accent bg-chosen"
                      : "border-edge bg-background hover:bg-chosen/60"
                  }`}
                >
                  <span
                    aria-hidden="true"
                    className={`mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border ${
                      selected
                        ? "border-brand-accent bg-brand-accent"
                        : "border-border bg-background"
                    }`}
                  >
                    {selected && <span className="size-1.5 rounded-full bg-background" />}
                  </span>
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="flex flex-wrap items-center gap-2 text-xs font-semibold text-foreground">
                      <span>{opt.title}</span>
                      {"badge" in opt && opt.badge && (
                        <P.Badge variant="outline" className="h-4.5 px-1.5 font-mono text-[10px]">
                          {opt.badge}
                        </P.Badge>
                      )}
                    </span>
                    <span className="text-xs leading-snug text-soft">{opt.detail}</span>
                  </span>
                </button>
              );
            })}
          </fieldset>
        )}

        <div className="flex flex-col gap-1.5">
          <label htmlFor="wrap-up-reason-input" className="text-xs font-medium text-soft">
            Optional note (recorded in run journal &amp; audit log)
          </label>
          <M.TextInput
            id="wrap-up-reason-input"
            data-testid="wrap-up-reason-input"
            placeholder="e.g. Solid evidence gathered across primary questions; synthesize now."
            value={note}
            onChange={(e) => setNote(e.target.value)}
            className="h-9 max-w-none bg-background text-base sm:h-8 sm:text-xs"
          />
        </div>

        <P.DialogFooter className="mx-0 mb-0 flex-row justify-end gap-2 border-0 bg-transparent p-0">
          <M.Act disabled={busy} onClick={() => onOpenChange(false)}>
            Cancel
          </M.Act>
          <M.Act
            look="main"
            icon={FlagIcon}
            disabled={busy}
            data-testid="wrap-up-confirm-btn"
            onClick={() => {
              onConfirm({ mode: effectiveMode, ...(note.trim() ? { reason: note.trim() } : {}) });
              onOpenChange(false);
            }}
          >
            {submitLabel}
          </M.Act>
        </P.DialogFooter>
      </P.DialogContent>
    </P.Dialog>
  );
}
