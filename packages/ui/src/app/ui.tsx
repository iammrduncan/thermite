import * as M from "@iammrduncan/magnesium/parts";
import * as P from "@iammrduncan/magnesium/primitives";
import { type ReactNode, useCallback, useEffect, useId, useRef, useState } from "react";
import { Thermy } from "../brand/index.ts";
import * as Api from "./api.ts";

export function useAsync<T>(loader: () => Promise<T>, key: string | number = 0) {
  const ref = useRef(loader);
  ref.current = loader;
  const [st, setSt] = useState<{ data: T | null; loading: boolean; error: string }>({
    data: null,
    loading: true,
    error: "",
  });
  const reload = useCallback(async () => {
    setSt((s) => ({ ...s, loading: true, error: "" }));
    try {
      setSt({ data: await ref.current(), loading: false, error: "" });
    } catch (e) {
      setSt((s) => ({ ...s, loading: false, error: Api.errMsg(e) }));
    }
  }, []);
  useEffect(() => {
    void key;
    void reload();
  }, [key, reload]);
  return { ...st, reload };
}

export type FieldBind<T extends string = string> = {
  id: string;
  label: string;
  help: string;
  value: T;
  onChange: (v: T) => void;
};

export function useForm<T extends Record<string, string>>(init: T) {
  const id = useId();
  const ref = useRef(init);
  const [values, setValues] = useState<T>(init);
  const set = useCallback((p: Partial<T>) => setValues((s) => ({ ...s, ...p })), []);
  const reset = useCallback((n?: Partial<T>) => setValues({ ...ref.current, ...n }), []);
  const bind = <K extends keyof T & string>(
    k: K,
    label: string,
    help = "Value for this field.",
  ): FieldBind<T[K]> => ({
    id: `${id}-${k}`,
    label,
    help,
    value: values[k],
    onChange: (v: T[K]) => setValues((s) => ({ ...s, [k]: v })),
  });
  return { values, set, reset, bind };
}

type InpProps = {
  f: FieldBind;
  ph?: string;
  req?: boolean;
  rows?: number;
  secret?: boolean;
  min?: number;
  ac?: string;
  num?: boolean;
  mono?: boolean;
};

export function FieldInput({ f, ph, req, rows, secret, min, ac, num, mono }: InpProps) {
  const cls = mono ? "font-mono text-xs" : undefined;
  const on = (v: string) => f.onChange(num ? v.replace(/\D/g, "") : v);
  const el = secret ? (
    <M.SecretInput
      id={f.id}
      label={f.label}
      required={req}
      minLength={min}
      autoComplete={ac}
      value={f.value}
      onChange={(e) => on(e.target.value)}
      placeholder={ph}
    />
  ) : rows ? (
    <M.TextArea
      id={f.id}
      required={req}
      rows={rows}
      value={f.value}
      onChange={(e) => on(e.target.value)}
      placeholder={ph}
      className={cls}
    />
  ) : (
    <M.TextInput
      id={f.id}
      required={req}
      autoComplete={ac}
      inputMode={num ? "numeric" : undefined}
      value={f.value}
      onChange={(e) => on(e.target.value)}
      placeholder={ph}
      className={cls}
    />
  );
  return (
    <M.Field label={f.label} help={f.help} htmlFor={f.id}>
      {el}
    </M.Field>
  );
}

export function FieldSelect<T extends string>({
  f,
  options,
}: {
  f: FieldBind<T>;
  options: readonly (string | { value: string; label: string })[];
}) {
  return (
    <M.Field label={f.label} help={f.help} htmlFor={f.id}>
      <M.Select id={f.id} value={f.value} onChange={(e) => f.onChange(e.target.value as T)}>
        {options.map((o) => {
          const [v, text] = typeof o === "string" ? [o, o] : [o.value, o.label];
          return (
            <P.NativeSelectOption key={v} value={v}>
              {text}
            </P.NativeSelectOption>
          );
        })}
      </M.Select>
    </M.Field>
  );
}

export const Rows = ({ children }: { children: ReactNode }) => (
  <ul className="flex flex-col border-b">{children}</ul>
);

type RowProps = {
  title: ReactNode;
  tag?: string;
  chip?: [M.Tone, string];
  badges?: ReactNode;
  meta?: ReactNode;
  actions?: ReactNode;
  extra?: ReactNode;
};

export function Row({ title, tag, chip, badges, meta, actions, extra }: RowProps) {
  return (
    <li className="flex flex-col gap-2 border-t py-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="truncate font-semibold">{title}</span>
            {tag && <P.Badge variant="outline">{tag}</P.Badge>}
            {chip && <M.Chip tone={chip[0]}>{chip[1]}</M.Chip>}
            {badges}
          </div>
          {meta && (
            <div className="mt-1 flex flex-wrap items-center gap-3 text-xs text-quiet">{meta}</div>
          )}
        </div>
        {actions && <M.Acts>{actions}</M.Acts>}
      </div>
      {extra}
    </li>
  );
}

export function RunList({
  runs,
  blockedRunIds,
  emptyText,
  emptyAction,
}: {
  runs: readonly Api.RunSummary[];
  blockedRunIds?: ReadonlySet<string>;
  emptyText: string;
  emptyAction?: ReactNode;
}) {
  if (!runs.length)
    return (
      <M.Empty art={<Thermy size="medium" />} action={emptyAction}>
        {emptyText}
      </M.Empty>
    );
  return (
    <M.Things>
      {runs.map((r) => {
        const isBlocked = Boolean(blockedRunIds?.has(r.runId));
        const alloc = Api.formatResourceAllocation(r.resources);
        return (
          <M.Thing
            key={r.runId}
            name={
              <a href={`#/runs/${encodeURIComponent(r.runId)}`} className="hover:underline">
                {r.runId}
              </a>
            }
            sub={alloc ? `${r.mode} · ${r.campaignId} · ${alloc}` : `${r.mode} · ${r.campaignId}`}
            end={
              isBlocked ? (
                <M.Dot tone="needs" label="Blocked" />
              ) : r.live && r.status === "running" ? (
                <M.Dot tone="good" label="Live" />
              ) : (
                <M.Dot tone="none" label={r.status} />
              )
            }
          >
            {isBlocked ? (
              <M.Chip tone="needs">blocked</M.Chip>
            ) : (
              <M.Chip tone={Api.runTone(r.status)}>{r.status}</M.Chip>
            )}
          </M.Thing>
        );
      })}
    </M.Things>
  );
}
