import { Chip, Count, Dot, Legend, Status } from "@iammrduncan/magnesium/parts";

export default function Chips() {
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-4">
        <Status tone="good">Promoted</Status>
        <Status tone="working">Running</Status>
        <Status tone="needs">Held</Status>
        <Status tone="wrong">Blocked</Status>
        <Status tone="none">Paused</Status>
        <Status tone="brand">Active lane</Status>
      </div>
      <div className="flex flex-wrap gap-2">
        <Chip state={{ word: "Kept", tone: "good" }} />
        <Chip state={{ word: "At work", tone: "working" }} />
        <Chip state={{ word: "Needs you", tone: "needs" }} />
        <Chip state={{ word: "Failed", tone: "wrong" }} />
        <Chip state={{ word: "Paused", tone: "none" }} />
      </div>
      <div className="flex flex-wrap items-center gap-6">
        <span className="flex items-center gap-2">
          <Dot tone="working" label="At work" />
          <Dot tone="good" label="Kept" />
          <Dot tone="needs" label="Needs you" />
          <Dot tone="wrong" label="Failed" />
          <Dot tone="none" label="Paused" />
        </span>
        <span className="inline-flex items-center gap-2 text-xs text-soft">
          <span>Pending decisions</span>
          <Count>2</Count>
        </span>
      </div>
      <Legend
        items={[
          { tone: "good", word: "Kept", count: 2 },
          { tone: "working", word: "Judging", count: 2 },
          { tone: "wrong", word: "Broken", count: 8 },
          { tone: "none", word: "Lost", count: 34 },
        ]}
      />
    </div>
  );
}
