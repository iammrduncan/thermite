import { cn } from "@iammrduncan/magnesium/lib/utils";
import { type ComponentProps, type ComponentType, memo, useEffect, useState } from "react";
import { loadChat, type MagnesiumChatModule } from "./plugin-bridge.ts";

export type LazyMarkdownProps = ComponentProps<MagnesiumChatModule["Markdown"]>;

let cachedMarkdown: ComponentType<LazyMarkdownProps> | null = null;

/**
 * Thin async wrapper over `@iammrduncan/magnesium/chat`'s `Markdown` (powered by `streamdown`).
 * Keeps `streamdown`/`remark`/`rehype`/`micromark` 100% out of eager SPA bundles while rendering
 * readable plain text synchronously on first paint and in SSR tests with zero blank flash.
 */
export const LazyMarkdown = memo(function LazyMarkdown({
  children,
  className,
  ...rest
}: LazyMarkdownProps) {
  const [Resolved, setResolved] = useState<ComponentType<LazyMarkdownProps> | null>(
    () => cachedMarkdown,
  );

  useEffect(() => {
    if (cachedMarkdown) {
      if (Resolved !== cachedMarkdown) setResolved(() => cachedMarkdown);
      return;
    }
    let active = true;
    void loadChat()
      .then((mod) => {
        cachedMarkdown = mod.Markdown;
        if (active) setResolved(() => mod.Markdown);
      })
      .catch((err) => {
        // Keep readable plain-text fallback if the optional Markdown chunk fails to load,
        // but surface the error so broken bundles never degrade silently.
        console.error("[thermite] Failed to load Markdown module:", err);
      });
    return () => {
      active = false;
    };
  }, [Resolved]);

  if (Resolved) {
    return (
      <Resolved className={className} {...rest}>
        {children}
      </Resolved>
    );
  }

  return (
    <div className={cn("whitespace-pre-wrap break-words", className)}>
      {typeof children === "string" ? children : children}
    </div>
  );
});
