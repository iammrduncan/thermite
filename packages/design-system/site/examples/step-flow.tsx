import { Act, Dot, StepFlow, type StepFlowItem } from "@iammrduncan/magnesium/parts";
import { useState } from "react";

const DEMO_STEPS = [
  {
    id: "artifacts",
    label: "Stage & verify artifacts",
    done: "16.6 GiB · sha256 ok",
    active: "64% · 20.4 MB/s",
    metaDone: "02:18",
    progressPct: 64,
  },
  {
    id: "image",
    label: "Prepare image online",
    done: "OCI digest pinned",
    active: "Building container",
    metaDone: "01:09",
  },
  {
    id: "device",
    label: "Allocate device",
    done: "2× GPU CDI ready",
    active: "Binding CDI",
    metaDone: "00:02",
  },
  {
    id: "wall",
    label: "Offline wall ready",
    done: "--network=none ok",
    active: "Checking egress block",
    metaDone: "00:01",
  },
] as const;

export default function StepFlowExample() {
  const [stepIdx, setStepIdx] = useState(0);
  const [failed, setFailed] = useState(false);

  const items: StepFlowItem[] = DEMO_STEPS.map((st, idx) => {
    const status =
      stepIdx >= DEMO_STEPS.length
        ? "done"
        : idx < stepIdx
          ? "done"
          : idx === stepIdx
            ? failed
              ? "failed"
              : "active"
            : "pending";
    return {
      id: st.id,
      label: st.label,
      status,
      detail:
        status === "done"
          ? st.done
          : status === "failed"
            ? "Check failed"
            : status === "active"
              ? st.active
              : "Queued",
      meta:
        status === "done"
          ? st.metaDone
          : status === "failed"
            ? "ERR"
            : status === "active"
              ? "01:42"
              : "—",
      ...(status === "active" && "progressPct" in st ? { progressPct: st.progressPct } : {}),
    };
  });

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center gap-2">
        {[0, 1, 2, 3, 4].map((idx) => (
          <Act
            key={idx}
            type="button"
            look={stepIdx === idx && !failed ? "main" : "plain"}
            onClick={() => {
              setStepIdx(idx);
              setFailed(false);
            }}
            className="h-7 px-2.5 text-xs"
          >
            {idx === 4 ? "Complete" : `Step ${idx + 1}`}
          </Act>
        ))}
        <Act
          type="button"
          look={failed ? "red" : "plain"}
          onClick={() => {
            if (stepIdx >= DEMO_STEPS.length) setStepIdx(0);
            setFailed((v) => !v);
          }}
          className="h-7 px-2.5 text-xs"
        >
          {failed ? "Clear error" : "Simulate error"}
        </Act>
      </div>

      <StepFlow
        steps={items}
        trailing={
          <span className="inline-flex items-center gap-1.5 font-mono text-[11px] text-quiet">
            <Dot tone={failed ? "wrong" : "good"} className="size-1.5" />
            {failed ? "PAUSED" : "LIVE"}
          </span>
        }
      />

      <StepFlow
        compact
        label="Wizard steps"
        steps={[
          { id: "account", label: "Account", status: "done" },
          { id: "provider", label: "Provider", status: "active" },
          { id: "campaign", label: "Campaign", status: "pending" },
        ]}
      />
    </div>
  );
}
