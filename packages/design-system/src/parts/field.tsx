import { ChevronRightIcon } from "lucide-react";
import { type ComponentProps, type ReactNode, useEffect, useState } from "react";
import { cn } from "../lib/utils.ts";
import { Input } from "../primitives/input.tsx";
import { NativeSelect } from "../primitives/native-select.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "../primitives/popover.tsx";
import { Textarea } from "../primitives/textarea.tsx";

/** Help behind a label: an "i" button whose explanation opens on click/tap, keyboard, and hover. */
export function Info({ children }: { children: string }) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          title={children}
          aria-label={children}
          className="group -m-1 inline-flex size-6 flex-none cursor-pointer select-none items-center justify-center rounded-sm text-quiet transition-colors outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span
            aria-hidden="true"
            className="inline-flex size-4 items-center justify-center rounded-sm border border-edge text-xs transition-colors group-hover:border-foreground/40"
          >
            i
          </span>
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-64 p-2.5 text-xs leading-relaxed text-soft">
        {children}
      </PopoverContent>
    </Popover>
  );
}

/** A form field: a label with its "i" help icon and one control. */
export function Field({
  label,
  help,
  htmlFor,
  children,
}: {
  label: string;
  help: string;
  /** The control's id, so the label names it. */
  htmlFor?: string;
  children: ReactNode;
}) {
  const trimmedHelp = help.trim();
  return (
    <div className="flex flex-col gap-2">
      <span className="flex items-center gap-2">
        <label htmlFor={htmlFor} className="font-semibold">
          {label}
        </label>
        {trimmedHelp ? <Info>{trimmedHelp}</Info> : null}
      </span>
      {children}
    </div>
  );
}

/** Shared form control overrides layered on top of stock primitives. */
const FIELD_CONTROL =
  "max-w-[480px] rounded-md border-edge bg-background px-2 text-base sm:text-sm text-foreground placeholder:text-quiet focus-visible:ring-2 focus-visible:ring-ring/40 aria-invalid:border-wrong dark:bg-background";

export function TextInput({ className, ...rest }: ComponentProps<typeof Input>) {
  return <Input className={cn(FIELD_CONTROL, "h-(--control-h)", className)} {...rest} />;
}

export function TextArea({ className, rows = 3, ...rest }: ComponentProps<typeof Textarea>) {
  return (
    <Textarea
      rows={rows}
      className={cn(FIELD_CONTROL, "min-h-0 max-w-[720px] resize-y py-2", className)}
      {...rest}
    />
  );
}

/** A native select wrapped on the stock NativeSelect primitive. */
export function Select({ className, ...rest }: ComponentProps<typeof NativeSelect>) {
  return (
    <NativeSelect
      className={cn(
        "w-full max-w-[480px] [&_select]:h-(--control-h) [&_select]:rounded-md [&_select]:border-edge [&_select]:bg-background [&_select]:px-2 [&_select]:pr-8 [&_select]:aria-invalid:border-wrong dark:[&_select]:bg-background",
        className,
      )}
      {...rest}
    />
  );
}

/**
 * A choice of a few options, all visible: one of them is chosen. The `small` variant is for
 * compact toolbars such as switching between Filters and SQL.
 */
export function Segmented<T extends string>({
  label,
  options,
  chosen,
  onChoose,
  small = false,
}: {
  label: string;
  options: readonly { value: T; label: string }[];
  chosen: T;
  onChoose: (value: T) => void;
  small?: boolean;
}) {
  return (
    <span
      role="radiogroup"
      aria-label={label}
      className="no-scrollbar inline-flex max-w-full self-start overflow-x-auto overflow-y-hidden rounded-md border border-edge"
    >
      {options.map((o, i) => (
        // biome-ignore lint/a11y/useSemanticElements: one control in the look of a segmented switch
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={o.value === chosen}
          onClick={() => onChoose(o.value)}
          className={cn(
            "inline-flex shrink-0 items-center outline-none focus-visible:bg-chosen",
            small ? "h-7 px-2 text-xs" : "h-(--control-h) px-4 text-sm",
            i > 0 && "border-l border-edge",
            o.value === chosen
              ? "bg-chosen font-semibold text-foreground"
              : "text-soft hover:bg-chosen",
          )}
        >
          {o.label}
        </button>
      ))}
    </span>
  );
}

/** One-way Fold open transition: auto-opens when `defaultOpen` becomes true, never forces shut on false. */
export function resolveFoldOpen(currentOpen: boolean, defaultOpen: boolean): boolean {
  return defaultOpen ? true : currentOpen;
}

/** A collapsible section closed by default, e.g. Advanced form options or example code. */
export function Fold({
  title = "Advanced",
  defaultOpen = false,
  children,
}: {
  title?: string;
  defaultOpen?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(Boolean(defaultOpen));
  useEffect(() => {
    setOpen((prev) => resolveFoldOpen(prev, Boolean(defaultOpen)));
  }, [defaultOpen]);
  return (
    <details open={open} onToggle={(e) => setOpen(e.currentTarget.open)} className="group border-y">
      <summary className="flex min-h-14 cursor-pointer list-none items-center gap-2 font-semibold outline-none focus-visible:text-brand-accent [&::-webkit-details-marker]:hidden">
        <ChevronRightIcon
          className="size-4 shrink-0 text-quiet transition-transform group-open:rotate-90"
          aria-hidden="true"
        />
        <span>{title}</span>
      </summary>
      <div className="flex flex-col gap-4 pb-6 text-soft">{children}</div>
    </details>
  );
}

/** Settings that belong together: a title, one line on what they are for, then the settings. */
export function Group({
  title,
  about,
  children,
}: {
  title: string;
  about: string;
  children: ReactNode;
}) {
  return (
    <fieldset className="flex min-w-0 flex-col gap-4 border-t pt-6 first:border-t-0 first:pt-0">
      <legend className="contents">
        <span className="flex flex-col gap-1">
          <span className="font-semibold text-foreground">{title}</span>
          <span className="text-soft">{about}</span>
        </span>
      </legend>
      <div className="flex min-w-0 flex-col gap-6">{children}</div>
    </fieldset>
  );
}
