import { copyText } from "@iammrduncan/magnesium/parts";
import { Button } from "@iammrduncan/magnesium/primitives";
import { CheckIcon, ChevronRightIcon, CopyIcon, ExternalLinkIcon, HashIcon } from "lucide-react";
import { Fragment, type ReactNode, useEffect, useId, useMemo, useRef, useState } from "react";
import { resolveDocLink } from "./docs-catalog.ts";
import {
  buildDocHash,
  type DocHeading,
  extractHeadings,
  type MdBlock,
  parseMarkdownBlocks,
  type ResolvedDocLink,
  resolvePortalScreenshotPath,
  slugifyHeading,
  stripInlineMarkdown,
  type TableAlign,
} from "./docs-helpers.ts";
import { apiUrl } from "./types.ts";

export { type DocHeading, extractHeadings, slugifyHeading, stripInlineMarkdown };

export interface MarkdownDocProps {
  readonly content: string;
  readonly format: "markdown" | "text";
  readonly repoPath: string;
  readonly fallbackTitle?: string;
  readonly afterTitle?: ReactNode;
  readonly resolveLink?: (currentRepoPath: string, rawHref: string) => ResolvedDocLink;
  readonly onNavigateDoc: (slug: string, anchor?: string) => void;
  readonly onNavigatePortal: (view: "api" | "mcp", target?: string) => void;
  readonly onScrollAnchor: (anchor: string) => void;
}

interface InlineContext {
  readonly repoPath: string;
  readonly resolveLink: (currentRepoPath: string, rawHref: string) => ResolvedDocLink;
  readonly onNavigateDoc: (slug: string, anchor?: string) => void;
  readonly onNavigatePortal: (view: "api" | "mcp", target?: string) => void;
  readonly onScrollAnchor: (anchor: string) => void;
}

function isWordChar(ch: string | undefined): boolean {
  return Boolean(ch && /[A-Za-z0-9_]/.test(ch));
}

/** Finds the matching closing `]` starting after an opening `[`, respecting nested brackets & backticks. */
function findMatchingBracket(text: string, openIdx: number): number {
  let depth = 0;
  let inCode = false;
  for (let i = openIdx; i < text.length; i += 1) {
    const ch = text[i] ?? "";
    if (ch === "\\" && !inCode) {
      i += 1;
      continue;
    }
    if (ch === "`") {
      inCode = !inCode;
      continue;
    }
    if (inCode) continue;
    if (ch === "[") depth += 1;
    else if (ch === "]") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Finds the matching closing `)` for a Markdown link destination starting at `openIdx`. */
function findMatchingParen(text: string, openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < text.length; i += 1) {
    const ch = text[i] ?? "";
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function parseLinkOrImageAt(
  text: string,
  index: number,
): { readonly label: string; readonly href: string; readonly end: number } | null {
  const closeBracket = findMatchingBracket(text, index);
  if (closeBracket < 0 || text[closeBracket + 1] !== "(") return null;
  const closeParen = findMatchingParen(text, closeBracket + 1);
  if (closeParen < 0) return null;
  const label = text.slice(index + 1, closeBracket);
  const rawDest = text.slice(closeBracket + 2, closeParen).trim();
  // Strip optional Markdown link title (`url "title"`)
  const href = rawDest.replace(/\s+(?:"[^"]*"|'[^']*')\s*$/, "").trim();
  return { label, href, end: closeParen + 1 };
}

function renderResolvedAnchor(
  labelNode: ReactNode,
  href: string,
  key: string,
  ctx: InlineContext,
  asBadge: boolean,
): ReactNode {
  const resolved = ctx.resolveLink(ctx.repoPath, href);
  const badgeClass =
    "inline-flex items-center gap-1 rounded-sm border border-border bg-sidebar px-2 py-0.5 text-xs font-medium text-soft no-underline transition-colors hover:border-brand-accent/50 hover:text-foreground";
  const linkClass =
    "font-medium text-brand-accent underline decoration-brand-accent/35 underline-offset-2 transition-colors hover:decoration-brand-accent";

  if (resolved.kind === "doc") {
    return (
      <a
        key={key}
        href={buildDocHash(resolved.slug, resolved.hash)}
        onClick={(e) => {
          e.preventDefault();
          ctx.onNavigateDoc(resolved.slug, resolved.hash);
        }}
        className={asBadge ? badgeClass : linkClass}
      >
        {labelNode}
      </a>
    );
  }

  if (resolved.kind === "anchor") {
    return (
      <a
        key={key}
        href={`#${resolved.hash}`}
        onClick={(e) => {
          e.preventDefault();
          ctx.onScrollAnchor(resolved.hash);
        }}
        className={asBadge ? badgeClass : linkClass}
      >
        {labelNode}
      </a>
    );
  }

  if (resolved.kind === "portal") {
    const portalHash =
      resolved.view === "api" && resolved.target
        ? `#/api/${resolved.target}`
        : `#/${resolved.view}`;
    return (
      <a
        key={key}
        href={portalHash}
        onClick={(e) => {
          e.preventDefault();
          ctx.onNavigatePortal(resolved.view, resolved.target);
        }}
        className={asBadge ? badgeClass : linkClass}
      >
        {labelNode}
      </a>
    );
  }

  if (resolved.kind === "external") {
    return (
      <a
        key={key}
        href={resolved.href}
        target="_blank"
        rel="noopener noreferrer"
        className={asBadge ? badgeClass : `inline-flex items-baseline gap-0.5 ${linkClass}`}
      >
        <span>{labelNode}</span>
        <ExternalLinkIcon
          className="inline size-3 shrink-0 self-center text-quiet"
          aria-hidden="true"
        />
      </a>
    );
  }

  if (asBadge) {
    return (
      <span
        key={key}
        title={`Repository path: ${resolved.repoPath}`}
        className="inline-flex items-center rounded-sm border border-border bg-sidebar px-2 py-0.5 text-xs font-medium text-soft"
      >
        {labelNode}
      </span>
    );
  }

  return (
    <span
      key={key}
      title={`Repository path: ${resolved.repoPath}`}
      className="text-foreground underline decoration-dotted decoration-border underline-offset-2"
    >
      {labelNode}
    </span>
  );
}

function renderInline(text: string, ctx: InlineContext, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  let plain = "";
  let i = 0;

  const flushPlain = () => {
    if (!plain) return;
    nodes.push(plain);
    plain = "";
  };

  while (i < text.length) {
    const ch = text[i] ?? "";
    const next = text[i + 1] ?? "";

    // Backslash escape
    if (ch === "\\" && next && /[\\`*_{}[\]()#+\-.!|<>]/.test(next)) {
      plain += next;
      i += 2;
      continue;
    }

    // Inline <br> / <br/> / <br />
    if (ch === "<") {
      const brMatch = text.slice(i).match(/^<br\s*\/?>/i);
      if (brMatch) {
        flushPlain();
        nodes.push(<br key={`${keyPrefix}:br:${i}`} />);
        i += brMatch[0].length;
        continue;
      }
    }

    // Inline code (`...` or ``...``)
    if (ch === "`") {
      let ticks = 1;
      while (text[i + ticks] === "`") ticks += 1;
      const delim = "`".repeat(ticks);
      const closeIdx = text.indexOf(delim, i + ticks);
      if (closeIdx > i + ticks) {
        flushPlain();
        const code = text.slice(i + ticks, closeIdx).trim();
        nodes.push(
          <code
            key={`${keyPrefix}:code:${i}`}
            className="rounded-sm border border-border/70 bg-muted/60 px-1 py-0.5 font-mono text-[0.84em] text-foreground"
          >
            {code}
          </code>,
        );
        i = closeIdx + ticks;
        continue;
      }
    }

    // Standalone image ![alt](url) -> render safe zero-request badge (never fire external <img>)
    if (ch === "!" && next === "[") {
      const parsed = parseLinkOrImageAt(text, i + 1);
      if (parsed) {
        flushPlain();
        const alt = parsed.label.trim() || "Badge";
        nodes.push(
          <span
            key={`${keyPrefix}:img:${i}`}
            className="inline-flex items-center rounded-sm border border-border bg-sidebar px-2 py-0.5 text-xs font-medium text-soft"
          >
            {alt}
          </span>,
        );
        i = parsed.end;
        continue;
      }
    }

    // Link [label](href) — also catches linked badge images [![alt](img)](href)
    if (ch === "[") {
      const parsed = parseLinkOrImageAt(text, i);
      if (parsed) {
        flushPlain();
        const innerImg = parsed.label.trim().startsWith("![")
          ? parseLinkOrImageAt(parsed.label.trim(), 1)
          : null;
        if (innerImg && innerImg.end === parsed.label.trim().length) {
          const badgeLabel = innerImg.label.trim() || "Link";
          nodes.push(
            renderResolvedAnchor(badgeLabel, parsed.href, `${keyPrefix}:bl:${i}`, ctx, true),
          );
        } else {
          const children = renderInline(parsed.label, ctx, `${keyPrefix}:l:${i}`);
          nodes.push(
            renderResolvedAnchor(children, parsed.href, `${keyPrefix}:a:${i}`, ctx, false),
          );
        }
        i = parsed.end;
        continue;
      }
    }

    // Bold **...**
    if (ch === "*" && next === "*") {
      const closeIdx = text.indexOf("**", i + 2);
      if (closeIdx > i + 2) {
        const inner = text.slice(i + 2, closeIdx);
        if (inner.trim() === inner) {
          flushPlain();
          nodes.push(
            <strong key={`${keyPrefix}:b:${i}`} className="font-semibold text-foreground">
              {renderInline(inner, ctx, `${keyPrefix}:bi:${i}`)}
            </strong>,
          );
          i = closeIdx + 2;
          continue;
        }
      }
    }

    // Bold __...__ (strict word boundary so __THERMITE_PLUGIN_RUNTIME__ stays intact)
    if (ch === "_" && next === "_" && !isWordChar(text[i - 1])) {
      const closeIdx = text.indexOf("__", i + 2);
      if (closeIdx > i + 2 && !isWordChar(text[closeIdx + 2])) {
        const inner = text.slice(i + 2, closeIdx);
        if (inner.trim() === inner) {
          flushPlain();
          nodes.push(
            <strong key={`${keyPrefix}:ub:${i}`} className="font-semibold text-foreground">
              {renderInline(inner, ctx, `${keyPrefix}:ubi:${i}`)}
            </strong>,
          );
          i = closeIdx + 2;
          continue;
        }
      }
    }

    // Strikethrough ~~...~~
    if (ch === "~" && next === "~") {
      const closeIdx = text.indexOf("~~", i + 2);
      if (closeIdx > i + 2) {
        const inner = text.slice(i + 2, closeIdx);
        if (inner.trim() === inner) {
          flushPlain();
          nodes.push(
            <del key={`${keyPrefix}:del:${i}`} className="text-quiet line-through">
              {renderInline(inner, ctx, `${keyPrefix}:deli:${i}`)}
            </del>,
          );
          i = closeIdx + 2;
          continue;
        }
      }
    }

    // Italic *...*
    if (ch === "*" && next !== "*" && next !== " ") {
      let closeIdx = -1;
      for (let j = i + 1; j < text.length; j += 1) {
        if (text[j] === "\\" && j + 1 < text.length) {
          j += 1;
          continue;
        }
        if (text[j] === "*" && text[j + 1] !== "*" && text[j - 1] !== "*") {
          closeIdx = j;
          break;
        }
      }
      if (closeIdx > i + 1 && text[closeIdx - 1] !== " ") {
        flushPlain();
        const inner = text.slice(i + 1, closeIdx);
        nodes.push(
          <em key={`${keyPrefix}:em:${i}`} className="italic">
            {renderInline(inner, ctx, `${keyPrefix}:emi:${i}`)}
          </em>,
        );
        i = closeIdx + 1;
        continue;
      }
    }

    // Italic _..._ (strict word boundary so snake_case identifiers never break)
    if (ch === "_" && next !== "_" && next !== " " && !isWordChar(text[i - 1])) {
      let closeIdx = -1;
      for (let j = i + 1; j < text.length; j += 1) {
        if (text[j] === "\\" && j + 1 < text.length) {
          j += 1;
          continue;
        }
        if (
          text[j] === "_" &&
          text[j + 1] !== "_" &&
          text[j - 1] !== "_" &&
          !isWordChar(text[j + 1])
        ) {
          closeIdx = j;
          break;
        }
      }
      if (closeIdx > i + 1 && text[closeIdx - 1] !== " ") {
        flushPlain();
        const inner = text.slice(i + 1, closeIdx);
        nodes.push(
          <em key={`${keyPrefix}:uem:${i}`} className="italic">
            {renderInline(inner, ctx, `${keyPrefix}:uemi:${i}`)}
          </em>,
        );
        i = closeIdx + 1;
        continue;
      }
    }

    plain += ch;
    i += 1;
  }

  flushPlain();
  return nodes;
}

function isBadgeOnlyParagraph(raw: string): boolean {
  const withoutBadges = raw
    .replace(/\[!\[[^\]]*\]\([^)]+\)\]\([^)]+\)/g, "")
    .replace(/!\[[^\]]*\]\([^)]+\)/g, "")
    .trim();
  return withoutBadges.length === 0 && raw.includes("![");
}

function CodeBlock({
  code,
  lang,
  label,
}: {
  readonly code: string;
  readonly lang?: string;
  readonly label?: string;
}) {
  const [copied, setCopied] = useState(false);
  const headerLabel = label || (lang ? lang : "code");

  return (
    <div className="my-4 overflow-hidden rounded-md border border-border bg-sidebar">
      <div className="flex items-center justify-between border-b border-border bg-surface-header px-3 py-1.5">
        <span className="font-mono text-[11px] font-medium text-quiet">{headerLabel}</span>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-6 gap-1 px-2 text-xs text-quiet hover:text-foreground"
          onClick={() => {
            void copyText(code).then((ok) => {
              if (!ok) return;
              setCopied(true);
              window.setTimeout(() => setCopied(false), 1800);
            });
          }}
        >
          {copied ? (
            <>
              <CheckIcon className="size-3 text-good" aria-hidden="true" />
              <span className="text-good">Copied</span>
            </>
          ) : (
            <>
              <CopyIcon className="size-3" aria-hidden="true" />
              <span>Copy</span>
            </>
          )}
        </Button>
      </div>
      <pre className="overflow-x-auto p-3.5 font-mono text-[12.5px] leading-relaxed text-foreground">
        <code>{code}</code>
      </pre>
    </div>
  );
}

function readDocumentDarkMode(): boolean {
  if (typeof document === "undefined") return false;
  if (document.documentElement.classList.contains("dark")) return true;
  if (document.documentElement.classList.contains("light")) return false;
  return typeof window !== "undefined" && window.matchMedia("(prefers-color-scheme: dark)").matches;
}

function usePortalDarkMode(): boolean {
  const [isDark, setIsDark] = useState<boolean>(readDocumentDarkMode);

  useEffect(() => {
    if (typeof document === "undefined") return undefined;
    const sync = () => setIsDark(readDocumentDarkMode());
    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    mq.addEventListener("change", sync);
    sync();
    return () => {
      observer.disconnect();
      mq.removeEventListener("change", sync);
    };
  }, []);

  return isDark;
}

function PortalPictureBlock({
  repoPath,
  alt,
  src,
  darkSrc,
  mobileSrc,
  mobileDarkSrc,
}: {
  readonly repoPath: string;
  readonly alt: string;
  readonly src?: string;
  readonly darkSrc?: string;
  readonly mobileSrc?: string;
  readonly mobileDarkSrc?: string;
}) {
  const isDark = usePortalDarkMode();
  const [failedUrl, setFailedUrl] = useState<string | null>(null);

  const lightPath = resolvePortalScreenshotPath(repoPath, src);
  const darkPath = resolvePortalScreenshotPath(repoPath, darkSrc);
  const mobileLightPath = resolvePortalScreenshotPath(repoPath, mobileSrc);
  const mobileDarkPath = resolvePortalScreenshotPath(repoPath, mobileDarkSrc);

  const desktopPath = (isDark ? darkPath : lightPath) ?? lightPath ?? darkPath;
  const mobilePath =
    (isDark ? mobileDarkPath : mobileLightPath) ?? mobileLightPath ?? mobileDarkPath;

  const desktopUrl = desktopPath ? apiUrl(desktopPath) : null;
  const mobileUrl = mobilePath ? apiUrl(mobilePath) : null;
  const activeKey = `${desktopUrl ?? ""}|${mobileUrl ?? ""}`;

  if (!desktopUrl || failedUrl === activeKey) {
    return (
      <div className="my-3.5 flex flex-wrap items-center gap-1.5">
        <span className="inline-flex items-center rounded-sm border border-border bg-sidebar px-2 py-0.5 text-xs font-medium text-soft">
          {alt}
        </span>
      </div>
    );
  }

  return (
    <figure className="my-5 overflow-hidden rounded-md border border-border bg-card">
      <picture>
        {mobileUrl && <source media="(max-width: 640px)" srcSet={mobileUrl} />}
        <img
          src={desktopUrl}
          alt={alt}
          loading="lazy"
          decoding="async"
          onError={() => setFailedUrl(activeKey)}
          className="block h-auto w-full"
        />
      </picture>
      <figcaption className="border-t border-border bg-surface-header px-3 py-1.5 text-xs text-quiet">
        {alt}
      </figcaption>
    </figure>
  );
}

let mermaidSeq = 0;

function MermaidBlock({ code, label }: { readonly code: string; readonly label?: string }) {
  const isDark = usePortalDarkMode();
  const baseId = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const containerRef = useRef<HTMLDivElement>(null);
  const [showSource, setShowSource] = useState(false);
  const [copied, setCopied] = useState(false);
  const [status, setStatus] = useState<"loading" | "rendered" | "error">("loading");

  useEffect(() => {
    if (showSource || typeof document === "undefined") return undefined;
    let cancelled = false;
    setStatus("loading");
    const renderId = `portal-mmd-${baseId}-${++mermaidSeq}`;

    void (async () => {
      try {
        const { default: mermaid } = await import("mermaid");
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: "strict",
          theme: isDark ? "dark" : "neutral",
          fontFamily: "var(--font-sans, system-ui, sans-serif)",
        });
        const { svg } = await mermaid.render(renderId, code);
        if (cancelled) return;
        const parsed = new DOMParser().parseFromString(svg, "image/svg+xml");
        const svgEl = parsed.documentElement;
        if (svgEl.tagName.toLowerCase() !== "svg" || parsed.querySelector("parsererror")) {
          throw new Error("Invalid Mermaid SVG output");
        }
        svgEl.removeAttribute("height");
        svgEl.style.maxWidth = "100%";
        svgEl.style.height = "auto";
        if (containerRef.current) {
          containerRef.current.replaceChildren(document.importNode(svgEl, true));
        }
        setStatus("rendered");
      } catch {
        if (!cancelled) setStatus("error");
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [baseId, code, isDark, showSource]);

  if (status === "error" || showSource) {
    return (
      <div
        className="my-4 overflow-hidden rounded-md border border-border bg-sidebar"
        data-portal-mermaid={status === "error" ? "error" : "source"}
      >
        <div className="flex items-center justify-between border-b border-border bg-surface-header px-3 py-1.5">
          <span className="font-mono text-[11px] font-medium text-quiet">{label || "mermaid"}</span>
          <div className="flex items-center gap-1">
            {status !== "error" && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-6 px-2 text-xs text-quiet hover:text-foreground"
                onClick={() => setShowSource(false)}
              >
                Diagram
              </Button>
            )}
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-6 gap-1 px-2 text-xs text-quiet hover:text-foreground"
              onClick={() => {
                void copyText(code).then((ok) => {
                  if (!ok) return;
                  setCopied(true);
                  window.setTimeout(() => setCopied(false), 1800);
                });
              }}
            >
              {copied ? (
                <>
                  <CheckIcon className="size-3 text-good" aria-hidden="true" />
                  <span className="text-good">Copied</span>
                </>
              ) : (
                <>
                  <CopyIcon className="size-3" aria-hidden="true" />
                  <span>Copy</span>
                </>
              )}
            </Button>
          </div>
        </div>
        <pre className="overflow-x-auto p-3.5 font-mono text-[12.5px] leading-relaxed text-foreground">
          <code>{code}</code>
        </pre>
      </div>
    );
  }

  return (
    <div
      className="my-4 overflow-hidden rounded-md border border-border bg-card"
      data-portal-mermaid={status}
    >
      <div className="flex items-center justify-between border-b border-border bg-surface-header px-3 py-1.5">
        <span className="font-mono text-[11px] font-medium text-quiet">{label || "mermaid"}</span>
        <div className="flex items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-6 px-2 text-xs text-quiet hover:text-foreground"
            onClick={() => setShowSource(true)}
          >
            Source
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-6 gap-1 px-2 text-xs text-quiet hover:text-foreground"
            onClick={() => {
              void copyText(code).then((ok) => {
                if (!ok) return;
                setCopied(true);
                window.setTimeout(() => setCopied(false), 1800);
              });
            }}
          >
            {copied ? (
              <>
                <CheckIcon className="size-3 text-good" aria-hidden="true" />
                <span className="text-good">Copied</span>
              </>
            ) : (
              <>
                <CopyIcon className="size-3" aria-hidden="true" />
                <span>Copy</span>
              </>
            )}
          </Button>
        </div>
      </div>
      <div
        ref={containerRef}
        data-portal-mermaid-canvas=""
        className="flex justify-center overflow-x-auto p-4 [&_svg]:block [&_svg]:h-auto [&_svg]:max-w-full"
      />
    </div>
  );
}

function renderBlocks(
  blocks: readonly MdBlock[],
  ctx: InlineContext,
  keyPrefix: string,
  afterTitle?: ReactNode,
): ReactNode[] {
  const rendered: ReactNode[] = [];
  let titleSlotInserted = false;

  blocks.forEach((block) => {
    const key = `${keyPrefix}:${block.uid}`;

    switch (block.kind) {
      case "heading": {
        const inline = renderInline(block.raw, ctx, `${key}:h`);
        const anchorBtn =
          block.level > 1 ? (
            <a
              href={`#${block.id}`}
              aria-label={`Link to ${block.text}`}
              onClick={(e) => {
                e.preventDefault();
                ctx.onScrollAnchor(block.id);
              }}
              className="ml-1.5 inline-flex align-middle text-quiet opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100"
            >
              <HashIcon className="size-3.5" aria-hidden="true" />
            </a>
          ) : null;

        if (block.level === 1) {
          rendered.push(
            <h1
              key={key}
              id={block.id}
              className="portal-doc-heading mt-1 mb-4 text-2xl font-semibold tracking-tight text-foreground sm:text-[1.75rem]"
            >
              {inline}
            </h1>,
          );
          if (afterTitle && !titleSlotInserted) {
            titleSlotInserted = true;
            rendered.push(<Fragment key={`${key}:after-title`}>{afterTitle}</Fragment>);
          }
        } else if (block.level === 2) {
          rendered.push(
            <h2
              key={key}
              id={block.id}
              className="portal-doc-heading group mt-9 mb-3 border-b border-border pb-2 text-lg font-semibold tracking-tight text-foreground"
            >
              {inline}
              {anchorBtn}
            </h2>,
          );
        } else if (block.level === 3) {
          rendered.push(
            <h3
              key={key}
              id={block.id}
              className="portal-doc-heading group mt-6 mb-2 text-[15px] font-semibold text-foreground"
            >
              {inline}
              {anchorBtn}
            </h3>,
          );
        } else {
          rendered.push(
            <h4
              key={key}
              id={block.id}
              className="portal-doc-heading group mt-4 mb-1.5 text-sm font-semibold text-foreground"
            >
              {inline}
              {anchorBtn}
            </h4>,
          );
        }
        break;
      }

      case "paragraph": {
        if (isBadgeOnlyParagraph(block.raw)) {
          rendered.push(
            <div key={key} className="my-3.5 flex flex-wrap items-center gap-1.5">
              {renderInline(block.raw, ctx, `${key}:bp`)}
            </div>,
          );
        } else {
          rendered.push(
            <p key={key} className="my-3.5 text-[14.5px] leading-7 text-soft">
              {renderInline(block.raw, ctx, `${key}:p`)}
            </p>,
          );
        }
        break;
      }

      case "code": {
        if (block.lang.toLowerCase() === "mermaid") {
          rendered.push(<MermaidBlock key={key} code={block.code} label={block.label} />);
        } else {
          rendered.push(
            <CodeBlock key={key} code={block.code} lang={block.lang} label={block.label} />,
          );
        }
        break;
      }

      case "hr": {
        rendered.push(<hr key={key} className="my-7 border-border" />);
        break;
      }

      case "picture": {
        rendered.push(
          <PortalPictureBlock
            key={key}
            repoPath={ctx.repoPath}
            alt={block.alt}
            src={block.src}
            darkSrc={block.darkSrc}
            mobileSrc={block.mobileSrc}
            mobileDarkSrc={block.mobileDarkSrc}
          />,
        );
        break;
      }

      case "blockquote": {
        rendered.push(
          <blockquote
            key={key}
            className="my-4 rounded-r-md border-l-2 border-edge bg-sidebar/60 px-4 py-2.5 text-sm text-soft [&>*:first-child]:mt-0 [&>*:last-child]:mb-0"
          >
            {renderBlocks(block.blocks, ctx, `${key}:bq`)}
          </blockquote>,
        );
        break;
      }

      case "list": {
        const listItems = block.items.map((item) => (
          <li
            key={item.uid}
            className="text-[14.5px] leading-7 text-soft [&>ol]:my-1.5 [&>ul]:my-1.5"
          >
            <span>{renderInline(item.raw, ctx, `${item.uid}:t`)}</span>
            {item.children.length > 0 && renderBlocks(item.children, ctx, `${item.uid}:c`)}
          </li>
        ));

        if (block.ordered) {
          rendered.push(
            <ol
              key={key}
              start={block.start !== 1 ? block.start : undefined}
              className="my-3.5 list-decimal space-y-1.5 pl-6 marker:font-mono marker:text-xs marker:text-quiet"
            >
              {listItems}
            </ol>,
          );
        } else {
          rendered.push(
            <ul key={key} className="my-3.5 list-disc space-y-1.5 pl-5 marker:text-quiet">
              {listItems}
            </ul>,
          );
        }
        break;
      }

      case "table": {
        const alignClass = (align: TableAlign) => {
          if (align === "center") return "text-center";
          if (align === "right") return "text-right";
          return "text-left";
        };
        rendered.push(
          <div key={key} className="my-4 overflow-x-auto rounded-md border border-border">
            <table className="w-full border-collapse text-xs">
              <thead className="bg-surface-header">
                <tr className="border-b border-border text-foreground">
                  {block.headers.map((header) => (
                    <th
                      key={header.uid}
                      className={`px-3 py-2 font-semibold whitespace-nowrap ${alignClass(header.align)}`}
                    >
                      {renderInline(header.raw, ctx, header.uid)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-border bg-card">
                {block.rows.map((row) => (
                  <tr key={row.uid} className="align-top">
                    {row.cells.map((cell) => (
                      <td
                        key={cell.uid}
                        className={`px-3 py-2 leading-relaxed text-soft ${alignClass(cell.align)}`}
                      >
                        {renderInline(cell.raw, ctx, cell.uid)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>,
        );
        break;
      }

      case "details": {
        rendered.push(
          <details
            key={key}
            className="group my-4 overflow-hidden rounded-md border border-border bg-card"
          >
            <summary className="flex cursor-pointer list-none items-center gap-2 bg-surface-header px-3.5 py-2.5 text-xs font-semibold text-foreground select-none hover:bg-chosen">
              <ChevronRightIcon
                className="portal-details-chevron size-3.5 shrink-0 text-quiet transition-transform"
                aria-hidden="true"
              />
              <span>{renderInline(block.summary, ctx, `${key}:sum`)}</span>
            </summary>
            <div className="border-t border-border px-3.5 py-3 [&>*:first-child]:mt-0 [&>*:last-child]:mb-0">
              {renderBlocks(block.blocks, ctx, `${key}:det`)}
            </div>
          </details>,
        );
        break;
      }
    }
  });

  if (afterTitle && !titleSlotInserted) {
    rendered.unshift(<Fragment key={`${keyPrefix}:after-title-top`}>{afterTitle}</Fragment>);
  }

  return rendered;
}

export function MarkdownDoc({
  content,
  format,
  repoPath,
  fallbackTitle,
  afterTitle,
  resolveLink = resolveDocLink,
  onNavigateDoc,
  onNavigatePortal,
  onScrollAnchor,
}: MarkdownDocProps) {
  const blocks = useMemo(() => {
    if (format !== "markdown") return [];
    return parseMarkdownBlocks(content, fallbackTitle ? { fallbackTitle } : undefined);
  }, [content, format, fallbackTitle]);

  if (format === "text") {
    return (
      <div className="min-w-0">
        {afterTitle}
        <CodeBlock code={content.trimEnd()} label={`${repoPath} · plain text`} />
      </div>
    );
  }

  const ctx: InlineContext = {
    repoPath,
    resolveLink,
    onNavigateDoc,
    onNavigatePortal,
    onScrollAnchor,
  };

  return <div className="min-w-0">{renderBlocks(blocks, ctx, repoPath, afterTitle)}</div>;
}
