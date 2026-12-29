import { CheckIcon, CopyIcon } from "lucide-react";
import { memo, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { useVirtualList } from "../hooks/use-virtual-list.ts";
import { cn } from "../lib/utils.ts";
import { copyText } from "./copy-id.tsx";

const DIFF_VIRTUALIZE_THRESHOLD = 150;
const DIFF_LINE_HEIGHT_PX = 20;

type DiffLineKind = "meta" | "hunk" | "add" | "del" | "ctx";

interface ParsedDiffLine {
  kind: DiffLineKind;
  oldNum: number | null;
  newNum: number | null;
  text: string;
}

interface ParsedDiff {
  lines: ParsedDiffLine[];
  inferredTitle?: string;
  added: number;
  removed: number;
}

const HUNK_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

function parseUnifiedDiff(diff: string): ParsedDiff {
  const raw = diff.replace(/\r\n/g, "\n").split("\n");
  if (raw.length > 0 && raw[raw.length - 1] === "") raw.pop();

  const lines: ParsedDiffLine[] = [];
  let inferredTitle: string | undefined;
  let oldNum = 1;
  let newNum = 1;
  let added = 0;
  let removed = 0;

  for (const line of raw) {
    if (line.startsWith("diff --git ")) {
      const parts = line.split(" ");
      const bPath = parts[3];
      if (!inferredTitle && bPath) inferredTitle = bPath.replace(/^b\//, "");
      lines.push({ kind: "meta", oldNum: null, newNum: null, text: line });
      continue;
    }
    if (
      line.startsWith("index ") ||
      line.startsWith("--- ") ||
      line.startsWith("+++ ") ||
      line.startsWith("new file mode ") ||
      line.startsWith("deleted file mode ") ||
      line.startsWith("\\ No newline")
    ) {
      if (line.startsWith("+++ ") && !inferredTitle) {
        const cleaned = line.slice(4).trim().replace(/^b\//, "");
        if (cleaned && cleaned !== "/dev/null") inferredTitle = cleaned;
      }
      lines.push({ kind: "meta", oldNum: null, newNum: null, text: line });
      continue;
    }

    const hunk = HUNK_RE.exec(line);
    if (hunk) {
      oldNum = Number(hunk[1]);
      newNum = Number(hunk[2]);
      lines.push({ kind: "hunk", oldNum: null, newNum: null, text: line });
      continue;
    }

    if (line.startsWith("+")) {
      added += 1;
      lines.push({ kind: "add", oldNum: null, newNum, text: line });
      newNum += 1;
      continue;
    }

    if (line.startsWith("-")) {
      removed += 1;
      lines.push({ kind: "del", oldNum, newNum: null, text: line });
      oldNum += 1;
      continue;
    }

    lines.push({ kind: "ctx", oldNum, newNum, text: line });
    oldNum += 1;
    newNum += 1;
  }

  return { lines, inferredTitle, added, removed };
}

/**
 * Sharp bordered monospace unified diff viewer with sticky header, old/new line gutters,
 * semantic diff highlight tokens, and a built-in copy-patch control.
 */
export const DiffView = memo(function DiffView({
  title,
  stats,
  diff,
  emptyText = "No diff available.",
  actions,
  maxHeight,
  copyable = true,
  className,
}: {
  title?: string;
  stats?: string;
  diff: string;
  emptyText?: string;
  actions?: ReactNode;
  /** Optional scroll height cap: either a Tailwind `max-h-*` class or a CSS length (e.g. `420px`). */
  maxHeight?: string;
  /** Show a copy-patch button in the sticky header when diff content is present. */
  copyable?: boolean;
  className?: string;
}) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => () => clearTimeout(timerRef.current), []);

  const hasDiff = diff.trim().length > 0;
  const parsed = useMemo(() => (hasDiff ? parseUnifiedDiff(diff) : null), [diff, hasDiff]);
  const lines = parsed?.lines ?? [];
  const shouldVirtualize = lines.length > DIFF_VIRTUALIZE_THRESHOLD;
  const virtual = useVirtualList(scrollRef, {
    count: lines.length,
    estimateSize: DIFF_LINE_HEIGHT_PX,
    overscan: 20,
    enabled: shouldVirtualize,
  });

  const headerTitle = title ?? parsed?.inferredTitle;
  const maxHeightClass = maxHeight?.startsWith("max-h-")
    ? maxHeight
    : shouldVirtualize && !maxHeight
      ? "max-h-[70vh]"
      : undefined;
  const maxHeightStyle = maxHeight && !maxHeight.startsWith("max-h-") ? { maxHeight } : undefined;

  const handleCopy = () => {
    void copyText(diff).then((ok) => {
      if (!ok) return;
      setCopied(true);
      clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopied(false), 2000);
    });
  };

  const showHeader =
    Boolean(headerTitle) ||
    Boolean(stats) ||
    Boolean(actions) ||
    (hasDiff && (copyable || (parsed && (parsed.added > 0 || parsed.removed > 0))));

  const visibleSlice = useMemo(() => {
    if (!parsed || lines.length === 0) return [];
    if (!virtual.virtualized) return lines.map((line, idx) => ({ line, idx }));
    const out: Array<{ line: ParsedDiffLine; idx: number }> = [];
    for (let idx = virtual.startIndex; idx <= virtual.endIndex && idx < lines.length; idx += 1) {
      const line = lines[idx];
      if (line) out.push({ line, idx });
    }
    return out;
  }, [parsed, lines, virtual.virtualized, virtual.startIndex, virtual.endIndex]);

  return (
    <div
      className={cn("overflow-hidden rounded-md border bg-sidebar font-mono text-xs", className)}
    >
      <div
        ref={scrollRef}
        onScroll={virtual.onScroll}
        className={cn("overflow-auto", maxHeightClass)}
        style={maxHeightStyle}
      >
        {showHeader && (
          <div className="sticky top-0 z-10 flex flex-wrap items-center justify-between gap-2 border-b bg-surface-header px-3 py-1.5 text-[11.5px] text-quiet">
            <span className="min-w-0 truncate text-foreground">{headerTitle ?? "patch"}</span>
            <div className="flex flex-none items-center gap-2.5">
              {stats ? (
                <span className="tabular-nums">{stats}</span>
              ) : parsed && (parsed.added > 0 || parsed.removed > 0) ? (
                <span className="inline-flex items-center gap-1.5 tabular-nums">
                  {parsed.added > 0 && (
                    <span className="text-diff-add-ink">{`+${parsed.added}`}</span>
                  )}
                  {parsed.removed > 0 && (
                    <span className="text-diff-del-ink">{`-${parsed.removed}`}</span>
                  )}
                </span>
              ) : null}
              {actions}
              {copyable && hasDiff && (
                <button
                  type="button"
                  onClick={handleCopy}
                  aria-label={copied ? "Patch copied" : "Copy patch"}
                  title={copied ? "Copied" : "Copy patch"}
                  className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-sm border bg-background px-2 font-sans text-[11.5px] font-medium text-soft outline-none transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {copied ? (
                    <>
                      <CheckIcon className="size-3 text-good" aria-hidden="true" />
                      <span>Copied</span>
                    </>
                  ) : (
                    <>
                      <CopyIcon className="size-3" aria-hidden="true" />
                      <span>Copy</span>
                    </>
                  )}
                </button>
              )}
            </div>
          </div>
        )}

        {!hasDiff || !parsed ? (
          <div className="px-3 py-5 text-center font-sans text-xs text-quiet">{emptyText}</div>
        ) : (
          <div className="leading-5">
            {virtual.virtualized && virtual.offsetTop > 0 && (
              <div aria-hidden="true" style={{ height: `${virtual.offsetTop}px` }} />
            )}
            {visibleSlice.map(({ line, idx }) => {
              const rowLooks =
                line.kind === "add"
                  ? "bg-diff-add-bg text-diff-add-ink"
                  : line.kind === "del"
                    ? "bg-diff-del-bg text-diff-del-ink"
                    : line.kind === "hunk"
                      ? "bg-muted/70 text-quiet"
                      : line.kind === "meta"
                        ? "bg-sidebar text-quiet"
                        : "text-foreground";
              return (
                <div key={idx} className={cn("flex px-2.5", rowLooks)}>
                  <span
                    aria-hidden="true"
                    className="w-8 flex-none pr-2 text-right text-[11px] text-quiet/80 tabular-nums select-none"
                  >
                    {line.oldNum ?? ""}
                  </span>
                  <span
                    aria-hidden="true"
                    className="w-8 flex-none pr-2.5 text-right text-[11px] text-quiet/80 tabular-nums select-none"
                  >
                    {line.newNum ?? ""}
                  </span>
                  <span className="min-w-0 flex-1 whitespace-pre-wrap break-words">
                    {line.text || " "}
                  </span>
                </div>
              );
            })}
            {virtual.virtualized && virtual.offsetBottom > 0 && (
              <div aria-hidden="true" style={{ height: `${virtual.offsetBottom}px` }} />
            )}
          </div>
        )}
      </div>
    </div>
  );
});
