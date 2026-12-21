import { type ReactNode, useEffect, useRef, useState } from "react";
import { useIsMobile } from "../hooks/use-mobile.ts";
import { cn } from "../lib/utils.ts";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "../primitives/sheet.tsx";
import { PaneGutter, usePaneWidth } from "./resize.tsx";
import { BesideFrame } from "./screen-header.tsx";

const OVERLAY_BREAKPOINT = 1080;

function useOverlayBeside(): boolean {
  const [overlay, setOverlay] = useState(
    () => typeof window !== "undefined" && window.innerWidth < OVERLAY_BREAKPOINT,
  );
  useEffect(() => {
    const mq = window.matchMedia(`(max-width: ${OVERLAY_BREAKPOINT - 1}px)`);
    const sync = () => setOverlay(window.innerWidth < OVERLAY_BREAKPOINT);
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);
  return overlay;
}

const LITERAL_WIDTH_RE = /^\s*(\d+(?:\.\d+)?)\s*(px|rem)\s*$/i;

/** Resolves the reset/snap home width in pixels, matching literal `px`/`rem` defaults directly. */
export function resolveHomeWidth(
  defaultWidth: string | undefined,
  row: number,
  maxWidth: number | undefined,
): number {
  const match = typeof defaultWidth === "string" ? LITERAL_WIDTH_RE.exec(defaultWidth) : null;
  if (match) {
    const value = Number(match[1]);
    if (Number.isFinite(value) && value > 0) {
      return Math.round(match[2]?.toLowerCase() === "rem" ? value * 16 : value);
    }
  }
  return Math.min(Math.max(352, row / 2), maxWidth ?? 800);
}

/**
 * Secondary inspection panel rendered beside the main screen on desktop (with a draggable
 * `PaneGutter`) and as a full-screen `Sheet` on mobile.
 */
export function BesidePanel({
  open = true,
  label = "Detail panel",
  description = "Secondary panel",
  storageKey = "beside",
  storagePrefix,
  minWidth = 320,
  maxWidth,
  defaultWidth = "clamp(22rem, 50%, 50rem)",
  onFull,
  onClose,
  className,
  children,
}: {
  open?: boolean;
  label?: string;
  description?: string;
  storageKey?: string;
  storagePrefix?: string;
  minWidth?: number;
  maxWidth?: number;
  defaultWidth?: string;
  onFull?: () => void;
  onClose: () => void;
  className?: string;
  children: ReactNode;
}) {
  const mobile = useIsMobile();
  const overlay = useOverlayBeside();
  const aside = useRef<HTMLElement>(null);
  const [width, setWidth] = usePaneWidth(storageKey, storagePrefix);

  if (!open) return null;

  const body = (
    <BesideFrame.Provider value={{ full: onFull, close: onClose }}>
      <div data-beside className="flex min-h-0 flex-1 flex-col">
        {children}
      </div>
    </BesideFrame.Provider>
  );

  if (mobile || overlay) {
    return (
      <Sheet open onOpenChange={(next) => !next && onClose()}>
        <SheetContent
          side="right"
          showCloseButton={false}
          data-mg-surface="popover"
          className={cn(
            "gap-0 p-0",
            mobile ? "w-full sm:max-w-none" : "w-[min(420px,92vw)] sm:max-w-[420px]",
          )}
        >
          <SheetTitle className="sr-only">{label}</SheetTitle>
          <SheetDescription className="sr-only">{description}</SheetDescription>
          {body}
        </SheetContent>
      </Sheet>
    );
  }

  return (
    <aside
      ref={aside}
      aria-label={label}
      data-mg-surface="sidebar"
      className={cn(
        "relative flex min-h-0 max-w-[calc(100%-24rem)] shrink-0 flex-col border-l bg-background print:w-full! print:max-w-none print:border-0",
        className,
      )}
      style={{ width: width ?? defaultWidth }}
    >
      <PaneGutter
        pane={aside}
        label={`Resize ${label}`}
        min={minWidth}
        max={maxWidth}
        home={(row) => resolveHomeWidth(defaultWidth, row, maxWidth)}
        width={width}
        setWidth={setWidth}
        close={onClose}
      />
      {body}
    </aside>
  );
}

/**
 * Container keeping the primary view mounted while a `BesidePanel` opens or closes beside it.
 */
export function BesideHost({
  panel,
  className,
  children,
}: {
  panel?: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div className={cn("flex min-h-0 flex-1", className)}>
      <div data-chat className="@container flex min-h-0 min-w-0 flex-1 flex-col">
        {children}
      </div>
      {panel}
    </div>
  );
}
