import * as React from "react";

export interface VirtualRange {
  readonly startIndex: number;
  readonly endIndex: number;
  readonly totalHeight: number;
  readonly offsetTop: number;
}

export interface ComputeVirtualRangeInput {
  readonly itemCount: number;
  readonly itemHeight: number;
  readonly scrollTop: number;
  readonly viewportHeight: number;
  readonly overscan?: number;
}

/**
 * Pure window calculation for fixed/estimated-height virtual lists.
 * Returns an inclusive `[startIndex, endIndex]` range (or `[0, -1]` when empty)
 * plus total scrollable height and top spacer offset in pixels.
 */
export function computeVirtualRange({
  itemCount,
  itemHeight,
  scrollTop,
  viewportHeight,
  overscan = 6,
}: ComputeVirtualRangeInput): VirtualRange {
  const safeCount = Math.max(0, Math.floor(itemCount));
  const safeHeight = Math.max(1, itemHeight);
  if (safeCount === 0) {
    return { startIndex: 0, endIndex: -1, totalHeight: 0, offsetTop: 0 };
  }
  const totalHeight = safeCount * safeHeight;
  const clampedScroll = Math.max(0, Math.min(scrollTop, totalHeight));
  const effectiveViewport = Math.max(safeHeight, viewportHeight);
  const rawStart = Math.floor(clampedScroll / safeHeight);
  const visibleCount = Math.ceil(effectiveViewport / safeHeight);
  const startIndex = Math.max(0, rawStart - overscan);
  const endIndex = Math.min(safeCount - 1, rawStart + visibleCount + overscan);
  return {
    startIndex,
    endIndex,
    totalHeight,
    offsetTop: startIndex * safeHeight,
  };
}

export interface UseVirtualListOptions {
  readonly count: number;
  readonly estimateSize: number;
  readonly overscan?: number;
  readonly enabled?: boolean;
  readonly defaultViewportHeight?: number;
}

export interface VirtualListResult {
  readonly startIndex: number;
  readonly endIndex: number;
  readonly totalHeight: number;
  readonly offsetTop: number;
  readonly offsetBottom: number;
  readonly virtualized: boolean;
  readonly onScroll: (event: React.UIEvent<HTMLElement>) => void;
}

/**
 * Zero-dependency virtual window hook (`Decision 2B`) supporting fixed/estimated row
 * heights, container measurement via `ResizeObserver`, and graceful SSR/disabled fallback.
 */
export function useVirtualList(
  containerRef: React.RefObject<HTMLElement | null>,
  options: UseVirtualListOptions,
): VirtualListResult {
  const {
    count,
    estimateSize,
    overscan = 6,
    enabled = true,
    defaultViewportHeight = 600,
  } = options;

  const [scrollTop, setScrollTop] = React.useState(0);
  const [viewportHeight, setViewportHeight] = React.useState(defaultViewportHeight);
  const rafRef = React.useRef<number | null>(null);
  const pendingScrollRef = React.useRef<number>(0);

  React.useEffect(() => {
    if (!enabled) return;
    const el = containerRef.current;
    if (!el) return;
    const updateSize = (h: number) => {
      if (Number.isFinite(h) && h > 0) {
        const rounded = Math.round(h);
        setViewportHeight((prev) => (prev === rounded ? prev : rounded));
      }
    };
    updateSize(el.clientHeight);
    setScrollTop(el.scrollTop);

    const onNativeScroll = () => {
      pendingScrollRef.current = el.scrollTop;
      if (rafRef.current !== null) return;
      if (typeof requestAnimationFrame === "function") {
        rafRef.current = requestAnimationFrame(() => {
          rafRef.current = null;
          setScrollTop(pendingScrollRef.current);
        });
      } else {
        setScrollTop(pendingScrollRef.current);
      }
    };

    el.addEventListener("scroll", onNativeScroll, { passive: true });

    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver((entries) => {
        const entry = entries[0];
        updateSize(entry?.contentRect.height ?? el.clientHeight);
      });
      observer.observe(el);
    }

    return () => {
      el.removeEventListener("scroll", onNativeScroll);
      observer?.disconnect();
      if (rafRef.current !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [containerRef, enabled]);

  const onScroll = React.useCallback(
    (event: React.UIEvent<HTMLElement>) => {
      if (!enabled) return;
      const top = event.currentTarget.scrollTop;
      pendingScrollRef.current = top;
      if (rafRef.current !== null) return;
      if (typeof requestAnimationFrame === "function") {
        rafRef.current = requestAnimationFrame(() => {
          rafRef.current = null;
          setScrollTop(pendingScrollRef.current);
        });
      } else {
        setScrollTop(top);
      }
    },
    [enabled],
  );

  return React.useMemo(() => {
    if (!enabled || count <= 0) {
      const totalHeight = Math.max(0, count) * Math.max(1, estimateSize);
      return {
        startIndex: 0,
        endIndex: count - 1,
        totalHeight,
        offsetTop: 0,
        offsetBottom: 0,
        virtualized: false,
        onScroll,
      };
    }
    const range = computeVirtualRange({
      itemCount: count,
      itemHeight: estimateSize,
      scrollTop,
      viewportHeight,
      overscan,
    });
    const renderedCount = Math.max(0, range.endIndex - range.startIndex + 1);
    const renderedHeight = renderedCount * Math.max(1, estimateSize);
    const offsetBottom = Math.max(0, range.totalHeight - range.offsetTop - renderedHeight);
    return {
      ...range,
      offsetBottom,
      virtualized: true,
      onScroll,
    };
  }, [count, enabled, estimateSize, onScroll, overscan, scrollTop, viewportHeight]);
}
