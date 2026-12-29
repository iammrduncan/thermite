export function formatAgentRoleLabel(role: string): string {
  const clean = role.trim().toLowerCase();
  switch (clean) {
    case "teacher":
      return "Teacher";
    case "reviewer":
      return "Reviewer";
    case "auditor":
      return "Auditor";
    case "combiner":
      return "Combiner";
    case "bootstrap":
      return "Bootstrap";
    case "synthesis":
      return "Synthesis";
    case "control":
      return "Control";
    case "agent":
      return "Agent";
    case "advisor":
    case "strategist":
      return "Advisor";
    default:
      return role;
  }
}
