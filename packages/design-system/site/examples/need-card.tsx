import { Act, NeedCard, TextInput } from "@iammrduncan/magnesium/parts";
import { useState } from "react";

export default function ANeed() {
  const [note, setNote] = useState("");

  return (
    <div className="flex flex-col gap-4">
      <NeedCard
        who="pn-prefill-2 · planner asks"
        question="May the agents ship hand-edited GPU machine code in the engine?"
        note="They work on other ideas until you answer."
      >
        <Act>Not now</Act>
        <Act look="main">Answer</Act>
      </NeedCard>

      <NeedCard
        who={
          <>
            <span className="font-semibold">approval</span>
            <span className="text-quiet"> · run-402 / need-08</span>
          </>
        }
        question="Promote candidate #15 (+14.2% throughput across 3/3 A/B blocks)?"
        note="Optional decision notes are recorded with the verdict."
        footer={
          <TextInput
            aria-label="Optional decision note"
            placeholder="Optional decision note..."
            value={note}
            onChange={(e) => setNote(e.target.value)}
            className="h-8 max-w-none text-xs"
          />
        }
      >
        <Act className="h-7.5 px-2.5 text-xs">Dismiss</Act>
        <Act look="red" className="h-7.5 px-2.5 text-xs">
          Decline
        </Act>
        <Act look="main" className="h-7.5 px-2.5 text-xs">
          Approve
        </Act>
      </NeedCard>
    </div>
  );
}
