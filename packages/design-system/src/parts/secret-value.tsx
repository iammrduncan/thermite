import { CheckIcon, CopyIcon, EyeIcon, EyeOffIcon } from "lucide-react";
import { type ComponentProps, useEffect, useRef, useState } from "react";
import { cn } from "../lib/utils.ts";
import { Input } from "../primitives/input.tsx";
import { copyText } from "./copy-id.tsx";

const FULL_MASK = "••••••••••••";
const PARTIAL_MASK = "••••••••";

/**
 * Recognized non-secret token prefixes, ordered longest-first so specific prefixes match before
 * shorter ones (e.g. `sk-proj-` before `sk-`).
 */
const KNOWN_SECRET_PREFIXES = [
  "github_pat_",
  "thm_join_",
  "thm_tok_",
  "sk-proj-",
  "sk-ant-",
  "glpat-",
  "xoxb-",
  "xoxp-",
  "ghp_",
  "gho_",
  "ghu_",
  "ghs_",
  "ghr_",
  "sk-",
] as const;

/**
 * Masks a secret for visible display. Keeps only a recognized non-secret token prefix (or an
 * explicit `prefixLength` when enough trailing entropy remains hidden) followed by bullets.
 * Never returns the raw secret.
 */
export function maskSecret(
  value: string,
  opts?: { prefixLength?: number; suffixLength?: number },
): string {
  if (!value) return "";

  const matchedPrefix = KNOWN_SECRET_PREFIXES.find((prefix) => value.startsWith(prefix));
  const hasCustomPrefix = opts?.prefixLength !== undefined;
  const prefixLength = hasCustomPrefix
    ? Math.max(0, Math.floor(opts.prefixLength ?? 0))
    : (matchedPrefix?.length ?? 0);
  const suffixLength =
    opts?.suffixLength !== undefined ? Math.max(0, Math.floor(opts.suffixLength)) : 0;

  if (prefixLength === 0 && suffixLength === 0) return FULL_MASK;
  // Keep at least three characters of secret entropy hidden so short or prefix-only values never leak.
  if (value.length <= prefixLength + suffixLength + 2) return FULL_MASK;

  const head = prefixLength > 0 ? value.slice(0, prefixLength) : "";
  const tail = suffixLength > 0 ? value.slice(value.length - suffixLength) : "";
  return `${head}${PARTIAL_MASK}${tail}`;
}

export interface SecretValueProps {
  value: string;
  label?: string;
  allowReveal?: boolean;
  prefixLength?: number;
  className?: string;
}

/**
 * Displays a secret masked by default (`thm_tok_••••••••`) so the raw token never enters DOM text
 * unless explicitly revealed. One-click Copy copies the real value cleanly without unmasking.
 */
export function SecretValue({
  value,
  label = "secret",
  allowReveal = false,
  prefixLength,
  className,
}: SecretValueProps) {
  const [revealed, setRevealed] = useState(false);
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevValue = useRef(value);

  useEffect(() => {
    if (prevValue.current !== value) {
      prevValue.current = value;
      setRevealed(false);
      setCopied(false);
      if (timer.current !== null) {
        clearTimeout(timer.current);
        timer.current = null;
      }
    }
  }, [value]);

  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );

  const empty = value.length === 0;
  const masked = empty
    ? ""
    : maskSecret(value, prefixLength !== undefined ? { prefixLength } : undefined);
  const shown = revealed ? value : masked;

  return (
    <span
      data-slot="secret-value"
      data-revealed={revealed ? "true" : "false"}
      className={cn(
        "inline-flex max-w-full items-center gap-1 rounded-md border border-border bg-sidebar px-2 py-0.5 text-xs text-foreground",
        className,
      )}
    >
      <code
        className={cn(
          "min-w-0 truncate font-mono text-xs tabular-nums",
          empty && "font-sans text-quiet",
          !revealed && "select-none",
        )}
      >
        {empty ? "Not set" : shown}
      </code>
      <button
        type="button"
        disabled={empty}
        title={copied ? "Copied" : `Copy ${label}`}
        aria-label={copied ? `${label} copied` : `Copy ${label}`}
        onClick={() => {
          if (empty) return;
          void copyText(value).then((done) => {
            if (!done) return;
            setCopied(true);
            if (timer.current !== null) clearTimeout(timer.current);
            timer.current = setTimeout(() => {
              setCopied(false);
              timer.current = null;
            }, 2000);
          });
        }}
        className="inline-flex h-6 shrink-0 items-center gap-1 rounded-sm px-1.5 font-sans text-xs font-medium text-soft transition-colors outline-none hover:bg-chosen hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40"
      >
        {copied ? (
          <>
            <CheckIcon className="size-3 shrink-0 text-good" aria-hidden="true" />
            <span>Copied</span>
          </>
        ) : (
          <>
            <CopyIcon className="size-3 shrink-0" aria-hidden="true" />
            <span>Copy</span>
          </>
        )}
      </button>
      {allowReveal && (
        <button
          type="button"
          disabled={empty}
          title={revealed ? `Hide ${label}` : `Reveal ${label}`}
          aria-label={revealed ? `Hide ${label}` : `Reveal ${label}`}
          aria-pressed={revealed}
          onClick={() => setRevealed((open) => !open)}
          className="inline-flex size-6 shrink-0 items-center justify-center rounded-sm text-quiet transition-colors outline-none hover:bg-chosen hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40"
        >
          {revealed ? (
            <EyeOffIcon className="size-3.5" aria-hidden="true" />
          ) : (
            <EyeIcon className="size-3.5" aria-hidden="true" />
          )}
        </button>
      )}
    </span>
  );
}

export interface SecretInputProps extends Omit<ComponentProps<typeof Input>, "type"> {
  allowReveal?: boolean;
  label?: string;
}

/**
 * Masked secret input wrapping Magnesium's stock `Input` primitive. Starts with `type="password"`,
 * `autoComplete="off"`, and `spellCheck={false}`, with an optional inline Show/Hide toggle.
 */
export function SecretInput({
  allowReveal = true,
  label = "secret",
  autoComplete = "off",
  spellCheck = false,
  className,
  disabled,
  ...rest
}: SecretInputProps) {
  const [revealed, setRevealed] = useState(false);

  return (
    <div
      data-slot="secret-input"
      className={cn(
        "flex h-(--control-h) w-full min-w-0 items-center gap-1 rounded-md border border-edge bg-background px-2 font-mono text-sm text-foreground transition-colors has-[input:focus-visible]:border-ring has-[input:focus-visible]:ring-2 has-[input:focus-visible]:ring-ring/40 has-[input:disabled]:bg-input/50 has-[input:disabled]:opacity-50 has-[input[aria-invalid=true]]:border-wrong dark:bg-background",
        className,
      )}
    >
      <Input
        type={revealed ? "text" : "password"}
        autoComplete={autoComplete}
        spellCheck={spellCheck}
        disabled={disabled}
        aria-label={rest["aria-label"] ?? (rest.id ? undefined : label)}
        className="h-full min-w-0 flex-1 rounded-none border-0 bg-transparent px-0 py-0 font-[inherit] text-[inherit] shadow-none ring-0 placeholder:font-sans placeholder:text-quiet focus-visible:border-0 focus-visible:ring-0 disabled:bg-transparent disabled:opacity-100 aria-invalid:border-0 aria-invalid:ring-0 md:text-[inherit] dark:bg-transparent dark:disabled:bg-transparent"
        {...rest}
      />
      {allowReveal && (
        <button
          type="button"
          disabled={disabled}
          title={revealed ? `Hide ${label}` : `Show ${label}`}
          aria-label={revealed ? `Hide ${label}` : `Show ${label}`}
          aria-pressed={revealed}
          onClick={() => setRevealed((open) => !open)}
          className="-mr-1 inline-flex size-7 shrink-0 items-center justify-center rounded-sm text-quiet transition-colors outline-none hover:bg-chosen hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40"
        >
          {revealed ? (
            <EyeOffIcon className="size-3.5" aria-hidden="true" />
          ) : (
            <EyeIcon className="size-3.5" aria-hidden="true" />
          )}
        </button>
      )}
    </div>
  );
}
