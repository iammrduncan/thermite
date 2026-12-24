const planInfo = [
  [
    "Community",
    "Free",
    "You run experiments on your own hardware and want full control of the checks.",
    [
      "All three campaign modes",
      "One owner, multiple runners",
      "Built-in dashboards and API access",
    ],
  ],
  [
    "Pro",
    "By quote",
    "For teams with **under $1M in annual revenue** that need accounts, shared views or training exports.",
    [
      "Team roles and per-user chat history",
      "Custom dashboards you can share",
      "Bulk exports and training pairs",
    ],
  ],
  [
    "Enterprise",
    "By quote",
    "Your organization needs central identity, audit delivery or Kubernetes scheduling.",
    [
      "Single sign-on and directory sync",
      "Audit streaming and team spend quotas",
      "Kubernetes runner autoscaling",
    ],
  ],
];
const features = [
  ["Research, goal and hill climb", "All three", "All three", "All three"],
  ["Run on your own machines", "Included", "Included", "Included"],
  ["REST, MCP and CLI", "Included", "Included", "Included"],
  ["Accounts", "Single owner", "Team roles", "Team roles and SSO"],
  ["Thermy chat history", "Owner", "Per user", "Per user"],
  ["Dashboards", "Built-in", "Create and share", "Create and share"],
  ["Explorer export", "1,000 rows", "50,000 rows", "50,000 rows"],
  ["Full model request and response export", "—", "Included", "Included"],
  ["Training trajectories and preference pairs", "—", "SFT and DPO", "SFT and DPO"],
  ["OIDC, SAML and SCIM", "—", "—", "Included"],
  ["Audit streaming to a SIEM", "—", "—", "Included"],
  ["Organization permissions and team quotas", "—", "—", "Included"],
  ["Kubernetes runner autoscaling", "—", "—", "Included"],
];
const pricing = {
  key: "pricing",
  path: "/pricing/",
  title: "Pricing",
  lead: "Start free with Community. Contact sales to confirm pricing and feature availability for Pro and Enterprise. You supply compute and model access on every plan.",
  keywords: [...planInfo, ...features].flat(2).join(" "),
};
const playbooks = [
  [
    "experiment-review",
    "Is this speedup worth keeping?",
    "Inspect the diff, repeated measurements and accuracy checks. Thermy can open the selected attempt and compare it with its parent or the original baseline. The judge decides which changes pass.",
    "Compare attempt 2 with its parent. Did the gain clear the noise floor? Show me the diff and the accuracy check.",
    "matmul-cpu",
  ],
  [
    "goal-diagnosis",
    "Why is the build stuck?",
    "Find the first failing step. A compiler error in a header outside the allowed files calls for a different fix from a missed throughput target.",
    "Check the last three builds. Which file keeps failing, and is the agent allowed to edit it?",
    "llvm-pass-goal",
  ],
  [
    "kb-research",
    "Has another campaign already answered this?",
    "Look up earlier findings and verdicts in the collections you can access. Ask Thermy to distinguish prior results from the outside sources you still need to verify.",
    "Find our previous results on KV cache quantization. Which context lengths did we test, and where does the evidence conflict?",
    "kv-cache-survey",
  ],
  [
    "template-guide",
    "Which experiment fits my question?",
    "Pick a hill climb for a metric, a goal for explicit acceptance tests or research for a question that needs evidence. Match a starting template to your hardware.",
    "I want more Spark throughput per dollar with identical output. Which mode should I use, and what needs to stay fixed?",
    "spark",
  ],
  [
    "campaign-setup",
    "How do I turn my repository into an experiment?",
    "Ask Thermy to inspect the repository read-only, draft the build and measurement commands, restrict edits and check the plan against available devices.",
    "Draft a CPU campaign for this repository. Only allow changes to src/matmul.c. Show me the correctness check and dry-run the plan.",
    "matmul-cpu",
  ],
  [
    "inspect-run",
    "What happened overnight?",
    "Review recent attempts, the best result so far and outstanding decisions. Separate a failed experiment from an interrupted job before changing direction.",
    "Summarize this run since yesterday. What improved, what stopped, and which decisions need me?",
    "cuda-fp8-gemm",
  ],
  [
    "compute-triage",
    "Why is my GPU idle?",
    "Check runner health, device availability and isolation checks. Find out whether a job is waiting for a busy device or a runner that cannot take work.",
    "Check why my CUDA job is waiting. Which runners can see a GPU, and what is blocking each one?",
    "cuda-fp8-gemm",
  ],
];
const permissions = [
  [
    "Ask",
    "Review changes yourself.",
    "Thermy can read the run immediately. By default it asks before pausing it. Approve once, allow the tool for future requests or deny it.",
  ],
  [
    "Auto",
    "Let a second model review.",
    "A reviewer checks a proposed change against your request. If it is unsure whether you meant to pause this run, it asks you.",
  ],
  [
    "Yolo",
    "Skip confirmation for permitted actions.",
    "Thermy can pause the run immediately if you both have permission. Choose this only when you want it to act without another prompt.",
  ],
];
const thermy = {
  key: "thermy",
  path: "/thermy/",
  title: "Meet Thermy.",
  lead: "Thermy is the AI research assistant built into Thermite. It can draft a campaign from your repository, investigate a surprising speedup and pause a run with your permission.",
};
const priceQuestions = [
  [
    "Does Community limit the number of machines?",
    "You can connect multiple runners to one Control. Additional hardware alone is no reason to upgrade. You pay for the machines and any model usage.",
  ],
  [
    "When would I choose Pro?",
    "Choose Pro for separate team accounts, shared custom dashboards or training exports. Pro requires annual revenue below $1M.",
  ],
  [
    "When would I choose Enterprise?",
    "Consider Enterprise for centralized identity, audit streaming, team spending controls or Kubernetes. For paid features at $1M or more in annual revenue, contact sales about Enterprise.",
  ],
  [
    "Can I install paid plugins from Community?",
    "The public catalog describes the paid plugins. It does not install them. Contact sales for access and licensing terms.",
  ],
];

export { features, permissions, planInfo, playbooks, priceQuestions, pricing, thermy };
