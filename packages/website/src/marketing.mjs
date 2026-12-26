const planInfo = [
  [
    "Community",
    "Free",
    "Open source under **Apache 2.0** — free to self-host at **any company size or annual revenue** with unlimited runners and no run caps.",
    [
      "All three campaign modes (Research, Goal, Hill climb) with A/A & A/B/B/A statistical judging",
      "Unlimited Linux & Apple Silicon runners, REST, Streamable HTTP MCP, and CLI",
      "6 bundled core plugins (Thermy, Notebooks, Web, Git Sync, NATS, Dashboards) + 14 open-source optional plugins",
    ],
  ],
  [
    "Pro",
    "By quote",
    "**100% self-hosted plugins** on your own Control plane for teams with **under $10M annual revenue** needing accounts, editable dashboards, or dataset exports.",
    [
      "Multi-user workspace accounts, team roles, and per-user Thermy isolation — [`auth-users`](/plugins/auth-users/)",
      "Create, edit, and share custom 12-column telemetry dashboards — [`dashboards-pro`](/plugins/dashboards-pro/)",
      "Judge-verified SFT/DPO Parquet exports with PII/secret redaction + 50k Explorer rows — [`distill-sft`](/plugins/distill-sft/)",
    ],
  ],
  [
    "Enterprise",
    "By quote",
    "**100% self-hosted plugins** on your own Control plane for organizations at **$10M+ annual revenue** or requiring central SSO, SIEM audit delivery, or Kubernetes runners.",
    [
      "OIDC, SAML 2.0, SCIM 2.0 directory sync, and org-wide RBAC — [`auth-sso`](/plugins/auth-sso/)",
      "Splunk HEC, Datadog & signed webhook SIEM audit streaming, org ceilings, and team spend quotas — [`audit-siem`](/plugins/audit-siem/)",
      "Hardened, autoscaling GPU and CPU Kubernetes runner pods — [`compute-k8s`](/plugins/compute-k8s/)",
    ],
  ],
];
const features = [
  [
    "Deployment model",
    "Self-hosted (your VPC)",
    "Self-hosted plugins (your VPC)",
    "Self-hosted plugins (your VPC)",
  ],
  [
    "Annual revenue eligibility",
    "Free at any revenue",
    "Under $10M annual revenue",
    "$10M+ or any organization",
  ],
  ["Research, goal and hill climb", "All three", "All three", "All three"],
  ["Run on your own machines", "Unlimited runners", "Unlimited runners", "Unlimited runners"],
  ["REST, MCP and CLI", "Included", "Included", "Included"],
  [
    "Accounts & team roles ([`auth-users`](/plugins/auth-users/))",
    "Single owner",
    "Team roles",
    "Team roles and SSO",
  ],
  ["Thermy chat, inbox & memory history", "Owner", "Per user", "Per user"],
  [
    "Dashboards ([`dashboards-pro`](/plugins/dashboards-pro/))",
    "Built-in starters",
    "Create, edit and share",
    "Create, edit and share",
  ],
  [
    "Explorer export ([`distill-sft`](/plugins/distill-sft/))",
    "1,000 rows (metadata)",
    "50,000 rows + payloads",
    "50,000 rows + payloads",
  ],
  [
    "SFT trajectories & DPO pairs ([`distill-sft`](/plugins/distill-sft/))",
    "—",
    "JSONL & Parquet + redaction",
    "JSONL & Parquet + redaction",
  ],
  ["OIDC, SAML 2.0 & SCIM ([`auth-sso`](/plugins/auth-sso/))", "—", "—", "Included"],
  [
    "SIEM streaming, org ceilings & quotas ([`audit-siem`](/plugins/audit-siem/))",
    "—",
    "—",
    "Included",
  ],
  ["Kubernetes runner autoscaling ([`compute-k8s`](/plugins/compute-k8s/))", "—", "—", "Included"],
];
const selfHostedFacts = [
  [
    "100% self-hosted inside your VPC",
    "Pro and Enterprise are signed plugins running inside your own Thermite Control plane on the exact same `PluginApi` seams as open-source plugins. Zero code, experiment metrics, prompts, or credentials leave your infrastructure to Thermite servers. Read the [Security and isolation model](/docs/explanation/security-and-isolation/).",
  ],
  [
    "Persists cleanly across Compose updates",
    "Commercial plugins ship as signed versioned packages mounted into Control's persistent plugins directory (or Docker Compose volume) and enabled in **Setup › Plugins**. They stay intact across `thermite update` and Control image upgrades whenever `minThermite` compatibility holds.",
  ],
  [
    "Offline & air-gapped license activation",
    "Licenses use cryptographically signed offline keys verified locally inside Control with zero required outbound phone-home calls, so Pro and Enterprise operate cleanly in fully air-gapped clusters (`offlineMode: true`).",
  ],
  [
    "In-place upgrade & non-destructive lapse",
    "Upgrading Community to Pro preserves your existing owner account, PostgreSQL 18 database, campaigns, runs, attempts, and runners in place. If a license lapses, commercial writes pause while every `plugin_<name>` schema stays preserved read-only — zero data is destroyed. See [Open-core & plugin boundaries](/docs/explanation/open-core-and-plugins/).",
  ],
];
const pricing = {
  key: "pricing",
  path: "/pricing/",
  title: "Pricing",
  lead: "Community (Apache 2.0) is free to self-host at any company revenue. Pro and Enterprise are 100% self-hosted plugins running on your own Control plane — zero data leaves your VPC. You supply compute and model access on every plan.",
  keywords: [...planInfo, ...features, ...selfHostedFacts].flat(2).join(" "),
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
    "Can organizations over $10M annual revenue use Community for free?",
    "Yes. Community is licensed under Apache 2.0 and is free to self-host at any company size or annual revenue, with unlimited runners and zero artificial run caps. You supply your own machines and model access.",
  ],
  [
    "Are Pro and Enterprise hosted SaaS or self-hosted?",
    "Pro and Enterprise are 100% self-hosted plugins running inside your own Thermite Control plane and PostgreSQL 18 database. Zero repositories, experiment metrics, prompts, or audit records leave your VPC to Thermite servers. See [Security and isolation model](/docs/explanation/security-and-isolation/).",
  ],
  [
    "When should I choose Pro vs. Enterprise?",
    "Choose Pro if your team has **under $10M annual revenue** and needs [`auth-users`](/plugins/auth-users/), [`dashboards-pro`](/plugins/dashboards-pro/), or [`distill-sft`](/plugins/distill-sft/). For organizations at $10M or more annual revenue — or any team needing [`auth-sso`](/plugins/auth-sso/), [`audit-siem`](/plugins/audit-siem/), or [`compute-k8s`](/plugins/compute-k8s/) — contact sales about Enterprise.",
  ],
  [
    "How are commercial plugins installed and kept across Compose updates?",
    "Commercial plugins are delivered as signed versioned packages mounted into Control's persistent plugins directory (or a Docker Compose volume) and enabled in **Setup › Plugins**. Because plugin files live in persistent storage outside the Control image, they survive `thermite update` and Compose upgrades cleanly. Public catalog entries in [`commercial.json`](/plugins/commercial.json) document each plugin's capabilities without direct OSS installation.",
  ],
  [
    "Do commercial licenses work in air-gapped networks, and what happens if a license lapses?",
    "Yes — signed license keys verify locally inside Control with no outbound phone-home telemetry (`offlineMode: true` is supported). If a license expires, commercial write and management actions pause cleanly while each plugin's isolated PostgreSQL schema (`plugin_<name>`) is preserved read-only — zero data is destroyed, and upgrading from Community to Pro preserves all existing runs, database state, and owner data in place.",
  ],
];

export {
  features,
  permissions,
  planInfo,
  playbooks,
  priceQuestions,
  pricing,
  selfHostedFacts,
  thermy,
};
