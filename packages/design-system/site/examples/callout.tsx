import { Act, Callout, useDismissedCallouts } from "@iammrduncan/magnesium/parts";
import { Button } from "@iammrduncan/magnesium/primitives";

const GALLERY_SHARED_NOTE_KEYS = [
  "gallery-callout-public-note",
  "gallery-callout-scan-note",
] as const;

export default function Callouts() {
  const { dismissedCount, reset } = useDismissedCallouts(GALLERY_SHARED_NOTE_KEYS);

  return (
    <div className="flex flex-col gap-3">
      <Callout
        tone="neutral"
        eyebrow="neutral · note"
        title="Default context and quiet operational notes"
      >
        Use neutral (<code>border-border bg-sidebar</code>) for background explanations, defaults,
        or inline notes that carry no status urgency.
      </Callout>

      <Callout
        tone="info"
        eyebrow="info · consequence"
        title="Starts Judge Epoch #3 and re-baselines the current champion"
        action={<Act className="h-7.5 px-2.5 text-xs">View epoch</Act>}
      >
        Use calm blue info (<code>border-working-edge bg-working-tint</code>) for expected
        consequences, provisioning steps, and non-alarming state transitions instead of amber.
      </Callout>

      <Callout
        tone="good"
        eyebrow="good · verified"
        title="Container wall self-test passed on runner gpu-box-1"
      >
        Use green good (<code>border-good-edge bg-good-tint</code>) for completed checks, verified
        isolation proofs, or confirmed outcomes.
      </Callout>

      <Callout
        tone="needs"
        eyebrow="needs · caution"
        title="Editing the evaluation command invalidates cross-epoch comparisons"
      >
        Reserve amber needs (<code>border-needs-edge bg-needs-card</code>) strictly for genuine
        caution or human-decision warnings where comparability or work may be affected.
      </Callout>

      <Callout
        tone="wrong"
        eyebrow="wrong · error"
        title="Image pull failed: registry returned 403 Forbidden"
        action={<Act className="h-7.5 px-2.5 text-xs">Retry pull</Act>}
      >
        Reserve red wrong (<code>border-wrong-edge bg-wrong-tint</code>, <code>role="alert"</code>)
        strictly for hard errors and blocking failures.
      </Callout>

      <Callout
        tone="info"
        eyebrow="dismissible · inline restore"
        title="Read-once explanatory note with inline restore trigger"
        dismissible
        dismissKey="gallery-callout-inline-restore"
        restoreLabel="Show storage note"
      >
        Pass <code>dismissible</code> + <code>dismissKey</code> on read-once explanations so
        operators can hide them persistently in <code>localStorage</code>. Provide{" "}
        <code>restoreLabel</code> for a quiet inline ghost button, or omit it to return{" "}
        <code>null</code> and restore from a shared toolbar button.
      </Callout>

      <div className="flex flex-col gap-2">
        {dismissedCount > 0 && (
          <div className="flex items-center justify-end">
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={reset}
              className="rounded-sm px-1.5 text-xs font-normal text-quiet hover:bg-accent hover:text-foreground"
            >
              Show hidden notes ({dismissedCount})
            </Button>
          </div>
        )}
        <Callout
          tone="neutral"
          eyebrow="dismissible · shared restore"
          dismissible
          dismissKey={GALLERY_SHARED_NOTE_KEYS[0]}
        >
          Public repositories download with zero credentials. Hide either note to preview a shared{" "}
          <code>useDismissedCallouts</code> restore trigger.
        </Callout>
        <Callout
          tone="neutral"
          eyebrow="dismissible · shared restore"
          dismissible
          dismissKey={GALLERY_SHARED_NOTE_KEYS[1]}
        >
          Local host discovery applies only to runners opted into runner-host cache mode.
        </Callout>
      </div>
    </div>
  );
}
