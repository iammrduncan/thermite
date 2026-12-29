import {
  type ComponentProps,
  createContext,
  type MouseEvent,
  memo,
  useContext,
  useMemo,
  useSyncExternalStore,
} from "react";
import {
  type Components,
  type DiagramPlugin,
  defaultComponents,
  type ExtraProps,
  Streamdown,
} from "streamdown";
import { cn } from "../lib/utils.ts";
import { breaks, code } from "./said.ts";

type InternalLinkHandler = (href: string, event: MouseEvent<HTMLAnchorElement>) => void;

const InternalLinkContext = createContext<InternalLinkHandler | null>(null);

let mermaidPluginPromise: Promise<DiagramPlugin> | null = null;

function loadMermaidPlugin(): Promise<DiagramPlugin> {
  if (!mermaidPluginPromise) {
    mermaidPluginPromise = import("@streamdown/mermaid").then((mod) => mod.mermaid);
  }
  return mermaidPluginPromise;
}

/**
 * Lazy `@streamdown/mermaid` plugin: avoids pulling `mermaid` into the initial bundle
 * until a message actually renders a fenced `mermaid` diagram block in the browser.
 */
const lazyMermaidPlugin: DiagramPlugin = {
  name: "mermaid",
  type: "diagram",
  language: "mermaid",
  getMermaid(config) {
    let activeConfig = config;
    return {
      initialize(nextConfig) {
        activeConfig = { ...activeConfig, ...nextConfig };
      },
      async render(id, source) {
        const plugin = await loadMermaidPlugin();
        return plugin.getMermaid(activeConfig).render(id, source);
      },
    };
  },
};

function readDocumentDarkMode(): boolean {
  if (typeof document === "undefined") return false;
  const classes = document.documentElement.classList;
  if (classes.contains("dark")) return true;
  if (classes.contains("light")) return false;
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-color-scheme: dark)").matches
  );
}

const darkListeners = new Set<() => void>();
let darkObserver: MutationObserver | null = null;
let darkMediaQuery: MediaQueryList | null = null;

function notifyDarkListeners() {
  for (const listener of darkListeners) listener();
}

function subscribeDocumentDarkMode(listener: () => void): () => void {
  darkListeners.add(listener);
  if (darkListeners.size === 1 && typeof document !== "undefined") {
    if (typeof MutationObserver !== "undefined") {
      darkObserver = new MutationObserver(notifyDarkListeners);
      darkObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["class"],
      });
    }
    if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
      darkMediaQuery = window.matchMedia("(prefers-color-scheme: dark)");
      darkMediaQuery.addEventListener?.("change", notifyDarkListeners);
    }
  }
  return () => {
    darkListeners.delete(listener);
    if (darkListeners.size === 0) {
      darkObserver?.disconnect();
      darkObserver = null;
      darkMediaQuery?.removeEventListener?.("change", notifyDarkListeners);
      darkMediaQuery = null;
    }
  };
}

function useDocumentDarkMode(): boolean {
  return useSyncExternalStore(subscribeDocumentDarkMode, readDocumentDarkMode, () => false);
}

function MarkdownLink({
  node,
  href = "",
  onClick,
  className,
  ...props
}: ComponentProps<"a"> & ExtraProps) {
  const onInternalLink = useContext(InternalLinkContext);
  if (!onInternalLink || !/^\/(?!\/|api\/)/.test(href)) {
    return (
      <defaultComponents.a
        node={node}
        href={href}
        onClick={onClick}
        className={className}
        {...props}
      />
    );
  }
  return (
    <a
      {...props}
      href={href}
      target={undefined}
      rel={undefined}
      className={cn("wrap-anywhere font-medium text-primary underline", className)}
      data-streamdown="link"
      onClick={(event) => {
        onClick?.(event);
        onInternalLink(href, event);
      }}
    />
  );
}

export interface MarkdownProps extends ComponentProps<typeof Streamdown> {
  /** Optional handler for internal `/...` links (excluding `/api/...`). */
  onInternalLink?: InternalLinkHandler;
}

/**
 * Streaming-capable Markdown renderer built on `streamdown`, with lazy `@streamdown/mermaid`
 * diagram rendering (themed for Light/Dark modes) and optional internal-link interception.
 */
export const Markdown = memo(function Markdown({
  components,
  onInternalLink,
  plugins,
  mermaid,
  ...props
}: MarkdownProps) {
  const isDark = useDocumentDarkMode();
  const mergedComponents = useMemo<Components>(
    () => (onInternalLink ? { a: MarkdownLink, ...components } : (components ?? {})),
    [components, onInternalLink],
  );
  const mergedPlugins = useMemo(() => ({ mermaid: lazyMermaidPlugin, ...plugins }), [plugins]);
  const mergedMermaid = useMemo(
    () => ({
      ...mermaid,
      config: {
        theme: isDark ? ("dark" as const) : ("neutral" as const),
        fontFamily: "var(--font-sans, sans-serif)",
        ...mermaid?.config,
      },
    }),
    [isDark, mermaid],
  );

  return (
    <InternalLinkContext.Provider value={onInternalLink ?? null}>
      <Streamdown
        {...props}
        components={mergedComponents}
        plugins={mergedPlugins}
        mermaid={mergedMermaid}
      />
    </InternalLinkContext.Provider>
  );
});

/**
 * Renders user-entered Markdown preserving single line breaks outside fenced code blocks and
 * escaping raw angle-bracket tokens outside autolinks.
 */
export const SaidMarkdown = memo(function SaidMarkdown({
  text,
  className,
}: {
  text: string;
  className?: string;
}) {
  const escaped = useMemo(
    () =>
      text
        .split(code)
        .map((piece, i) =>
          i % 2
            ? piece
            : piece.replace(
                /\\[\s\S]|<(?![a-z][a-z\d+.-]{1,31}:[^\s<>]*>|[^\s<>@]+@[^\s<>@]+>)/gi,
                (m) => (m === "<" ? "&lt;" : m),
              ),
        )
        .join(""),
    [text],
  );
  return (
    <Markdown mode="static" parseIncompleteMarkdown={false} className={className}>
      {breaks(escaped)}
    </Markdown>
  );
});
