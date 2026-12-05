import { Act, Callout } from "@iammrduncan/magnesium/parts";

export default function Callouts() {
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
    </div>
  );
}
