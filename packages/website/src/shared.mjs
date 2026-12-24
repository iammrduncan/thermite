const walkthroughs = [
  [
    "build",
    "Build a campaign",
    "Choose a template with Thermy. Check which file the agent can edit, how the judge tests it and which machines can run it. Review the draft before launch.",
    "New campaign · Matrix Multiply (CPU)",
  ],
  [
    "run",
    "Inspect a speedup",
    "Open Thermy beside a run with Ctrl+J or ⌘J. Pick $experiment-review and ask whether the improvement over the previous attempt is larger than normal timing variation.",
    "Run summary · Campaign chat",
  ],
  [
    "inbox",
    "Review a question",
    "Start at Home, then open a proposed follow-up in Inbox. Ask what evidence you already have before adding the question to your research or dismissing it.",
    "Home · Research proposal in Inbox",
  ],
  [
    "access",
    "Set permissions",
    "Open the shield beside the message box. Compare Ask, Auto and Yolo before asking Thermy to pause a run. The recording leaves Ask selected.",
    "Thermy · Permission settings",
  ],
];
const sparkRuns = [
  ["Starting job", 20, 36, true],
  ["More workers", 15, 54, true],
  ["Tuned shuffle", 16, 36, true],
  ["Missing rows", 12, 36, false],
];
const sparkCost = ([, minutes, rate]) => (minutes * rate) / 60;
const sparkScore = (run) => 600 / sparkCost(run);
const sparkDecision = (run) => {
  if (!run[3])
    return "Rejected. The output is missing rows, so the apparent saving does not count.";
  if (run[1] > 25) return "Rejected. The job took longer than the 25-minute deadline.";
  const pct = 100 * (sparkScore(run) / sparkScore(sparkRuns[0]) - 1);
  if (Math.abs(pct) < 0.01) return "The cost per job matches the baseline.";
  return pct > 0
    ? `Worth repeating. This run processed ${pct.toFixed(1)}% more data per dollar.`
    : "Keep the baseline. This run processed " +
        Math.abs(pct).toFixed(1) +
        "% less data per dollar.";
};
const icon = (d, size = 20) =>
  `<svg width="${size}" height="${size}" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"><path d="${d}"/></svg>`;
const meter = (label, value, max, display = value.toFixed(2)) =>
  `<div class="measure"><div class="row">${label}<strong class="push">${display}</strong></div><div><i style="width:${(100 * value) / max}%"></i></div></div>`;
function climbPoints(c) {
  let value = c.start;
  return c.steps.map(([when, gain]) => {
    value *= 1 + gain / 100;
    return { when, gain, value };
  });
}

export { climbPoints, icon, meter, sparkCost, sparkDecision, sparkRuns, sparkScore, walkthroughs };
