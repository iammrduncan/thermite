import { type ReactNode, useState } from "react";
import { Button } from "../primitives/button.tsx";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "../primitives/dialog.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../primitives/tabs.tsx";
import { Blob } from "./blob.tsx";
import {
  AVATAR_COLORS,
  AVATAR_FACES,
  AVATAR_HEADS,
  AVATAR_MOODS,
  AVATAR_OUTFITS,
  AVATAR_SHAPES,
  AVATAR_TINTS,
  type AvatarLook,
  FLAME_AVATAR_LOOK,
} from "./blob-data.ts";
import { fits } from "./blob-draw.ts";

const title = (name: string) => name.replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase());
const CALLED: Record<string, string> = {
  flame: "Flame",
  flame_sleek: "Sleek flame",
  cobalt: "Oxy-Cobalt",
  none: "Nothing",
  calm: "Unbothered",
  focus: "Focused",
  doubt: "Doubtful",
  wow: "Amazed",
  wink: "Cheeky",
  swoop: "Side part",
  bowtie: "Bow tie",
  badge: "Name tag",
  own: "Own color",
};
const named = (name: string) => CALLED[name] ?? title(name);

const CHOICES: Record<keyof Omit<AvatarLook, "tint">, readonly string[]> = {
  shape: AVATAR_SHAPES,
  color: AVATAR_COLORS,
  mood: AVATAR_MOODS,
  head: AVATAR_HEADS,
  face: AVATAR_FACES,
  outfit: AVATAR_OUTFITS,
};

const TABS = [
  ["shape", "Shape"],
  ["color", "Color"],
  ["mood", "Feeling"],
  ["head", "Head"],
  ["face", "Face"],
  ["outfit", "Body"],
] as const;

const pickAny = <T,>(list: readonly [T, ...T[]]): T =>
  list[Math.floor(Math.random() * list.length)] ?? list[0];
const pickMaybe = <T extends string>(list: readonly [T, ...T[]], chance: number): T =>
  Math.random() < chance ? pickAny(list) : ("none" as T);

/** Randomizes a playful Magnesium avatar look. */
export function surpriseAvatarLook(base: Partial<AvatarLook> = {}): AvatarLook {
  return {
    ...FLAME_AVATAR_LOOK,
    shape: pickAny(AVATAR_SHAPES),
    color: pickAny(AVATAR_COLORS),
    mood: pickAny(AVATAR_MOODS),
    head: pickMaybe(AVATAR_HEADS, 0.55),
    face: pickMaybe(AVATAR_FACES, 0.3),
    outfit: pickMaybe(AVATAR_OUTFITS, 0.55),
    tint: "own",
    ...base,
  };
}

/**
 * Shared Magnesium interactive avatar customizer (ported from `fxbot`'s `LookEditor`).
 * Renders the live pointer-following avatar beside 6 customization tabs (Shape, Color, Feeling,
 * Head, Face, Body) plus live `40px / 28px / 18px` sidebar scale previews.
 */
export function LookEditor({
  look,
  onChange,
  name,
  surface = "bg-card",
  sticky = false,
  busy = false,
  waiting = false,
  asleep = false,
  pokeSignal,
  children,
}: {
  look: AvatarLook;
  onChange: (look: AvatarLook) => void;
  name: string;
  surface?: string;
  sticky?: boolean;
  busy?: boolean;
  waiting?: boolean;
  asleep?: boolean;
  pokeSignal?: number;
  children?: ReactNode;
}) {
  const [tab, setTab] = useState<(typeof TABS)[number][0]>("shape");

  return (
    <Tabs
      value={tab}
      onValueChange={(next) => setTab(next as (typeof TABS)[number][0])}
      className="min-w-0 gap-3 @2xl:grid @2xl:grid-cols-[16rem_minmax(0,1fr)] @2xl:grid-rows-[auto_1fr] @2xl:gap-x-8"
    >
      <div
        className={
          sticky
            ? `sticky top-0 z-10 grid gap-3 ${surface} pt-2 pb-1 @2xl:contents`
            : "grid gap-3 @2xl:contents"
        }
      >
        <div className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-4 @2xl:col-start-1 @2xl:row-span-2 @2xl:row-start-1 @2xl:flex @2xl:flex-col @2xl:items-stretch @2xl:gap-3">
          <Blob
            {...look}
            size={196}
            follow
            busy={busy}
            waiting={waiting}
            provider={asleep ? "" : undefined}
            pokeSignal={pokeSignal}
            label={name.trim() || "Avatar preview"}
            className="size-28 cursor-pointer @2xl:mx-auto @2xl:my-2 @2xl:size-49"
          />
          <div className="grid gap-2">
            {children}
            <Button type="button" variant="outline" onClick={() => onChange(surpriseAvatarLook())}>
              Surprise me
            </Button>
          </div>
          <div className="mt-auto hidden items-center gap-3 rounded-md border bg-surface-header/60 px-3 py-2.5 @2xl:flex">
            <Blob
              {...look}
              size={40}
              follow
              busy={busy}
              waiting={waiting}
              provider={asleep ? "" : undefined}
            />
            <div className="min-w-0 flex-1">
              <p className="truncate text-xs font-semibold text-foreground">
                {name.trim() || "Thermy"}
              </p>
              <p className="text-[11px] text-quiet">In your sidebar</p>
            </div>
            <Blob {...look} size={28} still />
            <Blob {...look} size={18} still />
          </div>
        </div>
        <TabsList
          variant="line"
          className="no-scrollbar w-full justify-between gap-0 overflow-x-auto overflow-y-hidden @2xl:col-start-2 @2xl:row-start-1 @2xl:justify-start @2xl:gap-1"
        >
          {TABS.map(([id, label]) => (
            <TabsTrigger
              key={id}
              value={id}
              className="flex-none px-1.5 text-xs @sm:px-2 @sm:text-sm @2xl:px-2.5"
            >
              {label}
            </TabsTrigger>
          ))}
        </TabsList>
      </div>

      {TABS.map(([id, label]) => (
        <TabsContent
          key={id}
          value={id}
          className="grid content-start gap-3 @2xl:col-start-2 @2xl:row-start-2"
        >
          <fieldset
            aria-label={label}
            className="m-0 grid grid-cols-[repeat(auto-fill,minmax(4.5rem,1fr))] gap-1.5 border-0 p-0"
          >
            {CHOICES[id]
              .filter((choice) => id !== "head" || fits(look.shape, choice))
              .map((choice) => {
                const selected = look[id] === choice;
                return (
                  <button
                    key={choice}
                    type="button"
                    aria-label={named(choice)}
                    title={named(choice)}
                    aria-pressed={selected}
                    onClick={() => onChange({ ...look, [id]: choice } as AvatarLook)}
                    className={`grid aspect-square cursor-pointer place-items-center rounded-md outline-none ring-inset transition-colors focus-visible:ring-2 focus-visible:ring-ring ${
                      selected
                        ? "bg-brand-accent-tint/50 ring-2 ring-brand-accent"
                        : "hover:bg-muted"
                    }`}
                  >
                    <Blob {...look} {...{ [id]: choice }} size={54} still />
                  </button>
                );
              })}
          </fieldset>
          {(id === "head" || id === "face" || id === "outfit") && (
            <fieldset
              aria-label="Clothes tint"
              className="m-0 flex flex-wrap items-center gap-1.5 border-0 p-0"
            >
              <span className="mr-1 text-xs text-quiet">Accessory color</span>
              {AVATAR_TINTS.map((tint) => (
                <Button
                  key={tint}
                  type="button"
                  size="sm"
                  variant={look.tint === tint ? "default" : "outline"}
                  aria-pressed={look.tint === tint}
                  onClick={() => onChange({ ...look, tint })}
                >
                  {named(tint)}
                </Button>
              ))}
            </fieldset>
          )}
        </TabsContent>
      ))}
    </Tabs>
  );
}

/** Modal dialog wrapper around `LookEditor` for editing an avatar look in place. */
export function LookDialog({
  name,
  look,
  onSave,
  triggerLabel = "Customize look",
}: {
  name: string;
  look: AvatarLook;
  onSave: (look: AvatarLook) => Promise<void> | void;
  triggerLabel?: string;
}) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<AvatarLook>(look);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function save() {
    setBusy(true);
    setError("");
    try {
      await onSave(draft);
      setOpen(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) {
          setDraft(look);
          setError("");
        }
      }}
    >
      <DialogTrigger asChild>
        <Button type="button" variant="outline" size="sm">
          {triggerLabel}
        </Button>
      </DialogTrigger>
      <DialogContent aria-describedby={undefined} className="gap-0 p-0 sm:max-w-3xl">
        <DialogHeader className="border-b px-6 py-4">
          <DialogTitle className="text-base">
            {name.trim() ? `${name.trim()}'s look` : "Avatar look"}
          </DialogTitle>
        </DialogHeader>
        <div className="@container grid h-[min(70dvh,34rem)] content-start gap-6 overflow-y-auto px-4 pb-6 sm:px-6 @2xl:pt-6">
          <LookEditor look={draft} onChange={setDraft} name={name} surface="bg-popover" sticky />
          {error && (
            <p role="alert" className="text-sm text-wrong">
              {error}
            </p>
          )}
        </div>
        <DialogFooter className="mx-0 mb-0 px-6 py-4">
          <DialogClose asChild>
            <Button type="button" variant="outline">
              Cancel
            </Button>
          </DialogClose>
          <Button type="button" disabled={busy} onClick={() => void save()}>
            Save look
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
