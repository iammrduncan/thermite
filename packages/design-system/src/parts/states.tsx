import { CircleAlertIcon, LoaderCircleIcon, XIcon } from "lucide-react";
import { type ReactNode, useState, useSyncExternalStore } from "react";
import { cn } from "../lib/utils.ts";
import { Button } from "../primitives/button.tsx";
import { Act } from "./act.tsx";
import {
  clearDismissedCallout,
  dismissCallout,
  getDismissedCalloutsVersion,
  isCalloutDismissed,
  resetDismissedCallouts,
  subscribeDismissedCallouts,
} from "./callout-dismiss.ts";
import { Dot } from "./chip.tsx";
import { type Tone, toneText } from "./tone.ts";

export {
  CALLOUT_DISMISSED_STORAGE_PREFIX,
  clearDismissedCallout,
  dismissCallout,
  isCalloutDismissed,
  resetDismissedCallouts,
} from "./callout-dismiss.ts";

/**
 * React hook returning which `keys` are currently dismissed alongside a `reset()` helper for
 * shared `"Show hidden notes (N)"` restore triggers.
 */
export function useDismissedCallouts(keys: readonly string[]): {
  dismissedKeys: readonly string[];
  dismissedCount: number;
  reset: () => void;
} {
  useSyncExternalStore(subscribeDismissedCallouts, getDismissedCalloutsVersion, () => 0);
  const dismissedKeys = keys.filter(isCalloutDismissed);
  return {
    dismissedKeys,
    dismissedCount: dismissedKeys.length,
    reset: () => resetDismissedCallouts(keys),
  };
}

/** Semantic tone for an inline `Callout`: neutral note, calm blue info, positive confirmation, amber caution, or red error. */
export type CalloutTone = "neutral" | "info" | "good" | "needs" | "wrong";

const CALLOUT_SURFACE: Record<CalloutTone, string> = {
  neutral: "border-border bg-sidebar",
  info: "border-working-edge bg-working-tint",
  good: "border-good-edge bg-good-tint",
  needs: "border-needs-edge bg-needs-card",
  wrong: "border-wrong-edge bg-wrong-tint",
};

const CALLOUT_DOT_TONE: Record<CalloutTone, Tone> = {
  neutral: "none",
  info: "working",
  good: "good",
  needs: "needs",
  wrong: "wrong",
};

export interface CalloutProps {
  /** Semantic tone (`neutral` default; `info` for calm blue notices; `needs` for caution; `wrong` for errors). */
  tone?: CalloutTone;
  /** Optional monospace eyebrow label paired with a circular 6 px status dot. */
  eyebrow?: ReactNode;
  /** Optional primary headline inside the callout. */
  title?: ReactNode;
  /** Body copy or consequence details. */
  children?: ReactNode;
  /** Optional right-aligned action control. */
  action?: ReactNode;
  /** When true, renders a subtle top-right dismiss button (`Hide note`) for read-once notes. */
  dismissible?: boolean;
  /**
   * Optional persistence key used when `dismissible` is true. Persists hidden state in
   * `localStorage` under `thermite:callout:dismissed:<dismissKey>` (with safe SSR /
   * private-browsing fallback).
   */
  dismissKey?: string;
  /** Optional callback fired when the user dismisses the callout. */
  onDismiss?: () => void;
  /**
   * Optional quiet ghost button label rendered when dismissed (e.g. `"Show note"`) so the user can
   * restore the callout inline. When omitted, the dismissed callout returns `null`.
   */
  restoreLabel?: string;
  className?: string;
  "data-testid"?: string;
}

/**
 * Inline semantic callout rendered with a uniform 1 px semantic hairline, circular 6 px status
 * dot, and zero coloured left stripe. Uses `role="alert"` strictly on `wrong`, `role="status"`
 * on `info` / `good` / `needs`, and a plain neutral container on `neutral`.
 */
export function Callout({
  tone = "neutral",
  eyebrow,
  title,
  children,
  action,
  dismissible = false,
  dismissKey,
  onDismiss,
  restoreLabel,
  className,
  "data-testid": dataTestId,
}: CalloutProps) {
  const [localDismissed, setLocalDismissed] = useState(false);
  const persistedDismissed = useSyncExternalStore(
    subscribeDismissedCallouts,
    () => (dismissible && dismissKey ? isCalloutDismissed(dismissKey) : false),
    () => false,
  );
  const isDismissed = dismissible && (dismissKey ? persistedDismissed : localDismissed);

  const handleDismiss = () => {
    if (dismissKey) {
      dismissCallout(dismissKey);
    } else {
      setLocalDismissed(true);
    }
    onDismiss?.();
  };

  const handleRestore = () => {
    if (dismissKey) {
      clearDismissedCallout(dismissKey);
    } else {
      setLocalDismissed(false);
    }
  };

  if (isDismissed) {
    if (!restoreLabel) return null;
    return (
      <Button
        type="button"
        variant="ghost"
        size="xs"
        data-slot="callout-restore"
        data-testid={dataTestId ? `${dataTestId}-restore` : undefined}
        onClick={handleRestore}
        className="w-fit rounded-sm px-1.5 text-xs font-normal text-quiet hover:bg-accent hover:text-foreground"
      >
        {restoreLabel}
      </Button>
    );
  }

  const dotTone = CALLOUT_DOT_TONE[tone];
  const role = tone === "wrong" ? "alert" : tone === "neutral" ? undefined : "status";
  const bodySize = title ? "text-xs" : "text-sm";

  const content = (
    <>
      <div className="flex min-w-0 flex-[1_1_220px] flex-col gap-1">
        {eyebrow ? (
          <>
            <div className="flex min-w-0 items-center gap-1.5">
              <Dot tone={dotTone} className="size-1.5" />
              <span className={cn("min-w-0 break-words font-mono text-xs", toneText[dotTone])}>
                {eyebrow}
              </span>
            </div>
            {title && (
              <div className="break-words text-sm font-semibold text-foreground">{title}</div>
            )}
            {children && <div className={cn("break-words text-soft", bodySize)}>{children}</div>}
          </>
        ) : title ? (
          <>
            <div className="flex min-w-0 items-start gap-2">
              <Dot tone={dotTone} className="mt-1.5 size-1.5" />
              <div className="min-w-0 flex-1 break-words text-sm font-semibold text-foreground">
                {title}
              </div>
            </div>
            {children && <div className="pl-3.5 break-words text-xs text-soft">{children}</div>}
          </>
        ) : (
          children && (
            <div className="flex min-w-0 items-start gap-2">
              <Dot tone={dotTone} className="mt-1.5 size-1.5" />
              <div className="min-w-0 flex-1 break-words text-sm text-soft">{children}</div>
            </div>
          )
        )}
      </div>
      {action && (
        <div className="flex min-w-0 max-w-full flex-none flex-wrap items-center gap-1.5 self-center">
          {action}
        </div>
      )}
    </>
  );

  if (!dismissible) {
    return (
      <div
        role={role}
        data-slot="callout"
        data-tone={tone}
        data-testid={dataTestId}
        className={cn(
          "flex min-w-0 max-w-full flex-wrap items-start justify-between gap-x-3.5 gap-y-2.5 rounded-md border px-3.5 py-3",
          CALLOUT_SURFACE[tone],
          className,
        )}
      >
        {content}
      </div>
    );
  }

  return (
    <div
      role={role}
      data-slot="callout"
      data-tone={tone}
      data-testid={dataTestId}
      className={cn(
        "flex min-w-0 max-w-full items-start justify-between gap-2 rounded-md border px-3.5 py-3",
        CALLOUT_SURFACE[tone],
        className,
      )}
    >
      <div className="flex min-w-0 flex-1 flex-wrap items-start justify-between gap-x-3.5 gap-y-2.5">
        {content}
      </div>
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        data-slot="callout-dismiss"
        aria-label="Hide note"
        title="Hide note"
        onClick={handleDismiss}
        className="-mt-0.5 -mr-1.5 size-6 flex-none rounded-sm text-quiet hover:bg-accent hover:text-foreground"
      >
        <XIcon className="size-3.5" aria-hidden="true" />
      </Button>
    </div>
  );
}

/** Single-line loading indicator that prevents layout shift. */
export function Loading({ what }: { what: string }) {
  return (
    <p className="flex items-center gap-2 text-quiet">
      <LoaderCircleIcon className="size-4 animate-spin" /> {what}
    </p>
  );
}

/** Error banner with optional recovery action. */
export function Wrong({ said, children }: { said: string; children?: ReactNode }) {
  return (
    <div
      role="alert"
      className="flex flex-wrap items-center gap-4 rounded-xl border border-wrong-edge bg-wrong-tint p-4 font-semibold text-wrong"
    >
      <CircleAlertIcon className="size-4 flex-none" />
      <span className="min-w-0 flex-1">{said}</span>
      {children}
    </div>
  );
}

/** Failed read banner with an optional Try again button. */
export function Failure({ said, again }: { said: string; again?: () => void }) {
  return <Wrong said={said}>{again && <Act onClick={again}>Try again</Act>}</Wrong>;
}

/** An empty state box: optional artwork, a message, and an optional primary action. */
export function Empty({
  art,
  children,
  action,
}: {
  /** Optional illustration or icon above the message. */
  art?: ReactNode;
  children: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="flex flex-col items-center gap-4 rounded-xl border border-dashed border-edge px-6 py-10">
      {art}
      <p className="text-center text-soft">{children}</p>
      {action}
    </div>
  );
}

/** Quiet single-line empty notice where no call-to-action is needed. */
export function Nothing({ children }: { children: ReactNode }) {
  return <p className="text-quiet">{children}</p>;
}
