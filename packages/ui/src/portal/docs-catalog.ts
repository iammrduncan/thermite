import agentSetupRaw from "../../../../agent-setup.txt?raw";
import cutoverRaw from "../../../../docs/plan/v1/cutover-runbook.md?raw";
import decisionsRaw from "../../../../docs/plan/v1/decisions.md?raw";
import designPlanRaw from "../../../../docs/plan/v1/design-plan.md?raw";
import roadmapRaw from "../../../../docs/plan/v1/roadmap.md?raw";
import apiMcpCliRaw from "../../../../docs/reference/api-mcp-cli.md?raw";
import quickstartRaw from "../../../../docs/v1-quickstart.md?raw";
import pluginComputeK8sRaw from "../../../../plugins/compute-k8s/README.md?raw";
import pluginComputeRunpodRaw from "../../../../plugins/compute-runpod/README.md?raw";
import pluginComputeSshRaw from "../../../../plugins/compute-ssh/README.md?raw";
import pluginDeviceRocmRaw from "../../../../plugins/device-rocm/README.md?raw";
import pluginDeviceVulkanRaw from "../../../../plugins/device-vulkan/README.md?raw";
import pluginKnowledgePdfRaw from "../../../../plugins/knowledge-ingest-pdf/README.md?raw";
import pluginKnowledgeSemanticRaw from "../../../../plugins/knowledge-semantic/README.md?raw";
import pluginNetWireguardRaw from "../../../../plugins/net-wireguard/README.md?raw";
import pluginP2pWebrtcRaw from "../../../../plugins/p2p-webrtc/README.md?raw";
import pluginsOverviewRaw from "../../../../plugins/README.md?raw";
import overviewRaw from "../../../../README.md?raw";
import securityRaw from "../../../../SECURITY.md?raw";
import pkgCliRaw from "../../../cli/README.md?raw";
import pkgControlRaw from "../../../control/README.md?raw";
import pluginNatsRaw from "../../../control/src/plugins/nats/README.md?raw";
import pkgCoreRaw from "../../../core/README.md?raw";
import pkgDesignSystemRaw from "../../../design-system/README.md?raw";
import pkgHarnessRaw from "../../../harness-libfx/README.md?raw";
import packagesOverviewRaw from "../../../README.md?raw";
import pkgRunnerRaw from "../../../runner/README.md?raw";
import pkgUiRaw from "../../README.md?raw";

export type DocSectionId =
  | "Start Here"
  | "Architecture & Reference"
  | "Packages"
  | "Plugins"
  | "Project";

export const DOC_SECTIONS: readonly DocSectionId[] = [
  "Start Here",
  "Architecture & Reference",
  "Packages",
  "Plugins",
  "Project",
];

export interface DocPage {
  readonly slug: string;
  readonly title: string;
  readonly section: DocSectionId;
  readonly repoPath: string;
  readonly format: "markdown" | "text";
  readonly content: string;
}

export type ResolvedDocLink =
  | { readonly kind: "doc"; readonly slug: string; readonly hash?: string }
  | { readonly kind: "anchor"; readonly hash: string }
  | { readonly kind: "portal"; readonly view: "api" | "mcp" }
  | { readonly kind: "external"; readonly href: string }
  | { readonly kind: "repo-file"; readonly repoPath: string };

export const DOC_PAGES: readonly DocPage[] = [
  // Start Here
  {
    slug: "overview",
    title: "Overview",
    section: "Start Here",
    repoPath: "README.md",
    format: "markdown",
    content: overviewRaw,
  },
  {
    slug: "quickstart",
    title: "Quickstart & Operator Guide",
    section: "Start Here",
    repoPath: "docs/v1-quickstart.md",
    format: "markdown",
    content: quickstartRaw,
  },
  {
    slug: "agent-setup",
    title: "Agent-Driven Setup",
    section: "Start Here",
    repoPath: "agent-setup.txt",
    format: "text",
    content: agentSetupRaw,
  },

  // Architecture & Reference
  {
    slug: "api-mcp-cli",
    title: "API, MCP & CLI Reference",
    section: "Architecture & Reference",
    repoPath: "docs/reference/api-mcp-cli.md",
    format: "markdown",
    content: apiMcpCliRaw,
  },
  {
    slug: "design-plan",
    title: "Architecture & Design Plan",
    section: "Architecture & Reference",
    repoPath: "docs/plan/v1/design-plan.md",
    format: "markdown",
    content: designPlanRaw,
  },
  {
    slug: "decisions",
    title: "Architecture Decisions",
    section: "Architecture & Reference",
    repoPath: "docs/plan/v1/decisions.md",
    format: "markdown",
    content: decisionsRaw,
  },
  {
    slug: "roadmap",
    title: "v1 Roadmap",
    section: "Architecture & Reference",
    repoPath: "docs/plan/v1/roadmap.md",
    format: "markdown",
    content: roadmapRaw,
  },
  {
    slug: "cutover",
    title: "Cutover & Operations Runbook",
    section: "Architecture & Reference",
    repoPath: "docs/plan/v1/cutover-runbook.md",
    format: "markdown",
    content: cutoverRaw,
  },

  // Packages
  {
    slug: "packages",
    title: "Packages Overview",
    section: "Packages",
    repoPath: "packages/README.md",
    format: "markdown",
    content: packagesOverviewRaw,
  },
  {
    slug: "pkg-control",
    title: "Control Plane",
    section: "Packages",
    repoPath: "packages/control/README.md",
    format: "markdown",
    content: pkgControlRaw,
  },
  {
    slug: "pkg-runner",
    title: "Compute Runner",
    section: "Packages",
    repoPath: "packages/runner/README.md",
    format: "markdown",
    content: pkgRunnerRaw,
  },
  {
    slug: "pkg-core",
    title: "Core & Policy",
    section: "Packages",
    repoPath: "packages/core/README.md",
    format: "markdown",
    content: pkgCoreRaw,
  },
  {
    slug: "pkg-cli",
    title: "CLI",
    section: "Packages",
    repoPath: "packages/cli/README.md",
    format: "markdown",
    content: pkgCliRaw,
  },
  {
    slug: "pkg-harness",
    title: "Agent Harness",
    section: "Packages",
    repoPath: "packages/harness-libfx/README.md",
    format: "markdown",
    content: pkgHarnessRaw,
  },
  {
    slug: "pkg-ui",
    title: "Web UI & Docs Portal",
    section: "Packages",
    repoPath: "packages/ui/README.md",
    format: "markdown",
    content: pkgUiRaw,
  },
  {
    slug: "pkg-design-system",
    title: "Magnesium Design System",
    section: "Packages",
    repoPath: "packages/design-system/README.md",
    format: "markdown",
    content: pkgDesignSystemRaw,
  },

  // Plugins
  {
    slug: "plugins",
    title: "Plugins Overview",
    section: "Plugins",
    repoPath: "plugins/README.md",
    format: "markdown",
    content: pluginsOverviewRaw,
  },
  {
    slug: "plugin-nats",
    title: "NATS Bus (Bundled)",
    section: "Plugins",
    repoPath: "packages/control/src/plugins/nats/README.md",
    format: "markdown",
    content: pluginNatsRaw,
  },
  {
    slug: "plugin-p2p-webrtc",
    title: "WebRTC P2P Pairing",
    section: "Plugins",
    repoPath: "plugins/p2p-webrtc/README.md",
    format: "markdown",
    content: pluginP2pWebrtcRaw,
  },
  {
    slug: "plugin-net-wireguard",
    title: "WireGuard & Tailscale",
    section: "Plugins",
    repoPath: "plugins/net-wireguard/README.md",
    format: "markdown",
    content: pluginNetWireguardRaw,
  },
  {
    slug: "plugin-compute-ssh",
    title: "SSH Compute",
    section: "Plugins",
    repoPath: "plugins/compute-ssh/README.md",
    format: "markdown",
    content: pluginComputeSshRaw,
  },
  {
    slug: "plugin-compute-k8s",
    title: "Kubernetes Compute",
    section: "Plugins",
    repoPath: "plugins/compute-k8s/README.md",
    format: "markdown",
    content: pluginComputeK8sRaw,
  },
  {
    slug: "plugin-compute-runpod",
    title: "RunPod Compute",
    section: "Plugins",
    repoPath: "plugins/compute-runpod/README.md",
    format: "markdown",
    content: pluginComputeRunpodRaw,
  },
  {
    slug: "plugin-device-rocm",
    title: "AMD ROCm Devices",
    section: "Plugins",
    repoPath: "plugins/device-rocm/README.md",
    format: "markdown",
    content: pluginDeviceRocmRaw,
  },
  {
    slug: "plugin-device-vulkan",
    title: "Vulkan GPUs",
    section: "Plugins",
    repoPath: "plugins/device-vulkan/README.md",
    format: "markdown",
    content: pluginDeviceVulkanRaw,
  },
  {
    slug: "plugin-knowledge-semantic",
    title: "Semantic Knowledge",
    section: "Plugins",
    repoPath: "plugins/knowledge-semantic/README.md",
    format: "markdown",
    content: pluginKnowledgeSemanticRaw,
  },
  {
    slug: "plugin-knowledge-pdf",
    title: "PDF Ingestion",
    section: "Plugins",
    repoPath: "plugins/knowledge-ingest-pdf/README.md",
    format: "markdown",
    content: pluginKnowledgePdfRaw,
  },

  // Project
  {
    slug: "security",
    title: "Security Policy",
    section: "Project",
    repoPath: "SECURITY.md",
    format: "markdown",
    content: securityRaw,
  },
];

export const DEFAULT_DOC_SLUG = "overview";

const DOC_BY_SLUG = new Map<string, DocPage>(DOC_PAGES.map((doc) => [doc.slug, doc]));
const DOC_BY_PATH = new Map<string, DocPage>(
  DOC_PAGES.map((doc) => [doc.repoPath.toLowerCase(), doc]),
);

export function getDocBySlug(slug: string): DocPage | undefined {
  return DOC_BY_SLUG.get(slug);
}

export function getDocOrDefault(slug: string): DocPage {
  return DOC_BY_SLUG.get(slug) ?? (DOC_PAGES[0] as DocPage);
}

export function buildDocHash(slug: string, anchor?: string): string {
  const base = slug === DEFAULT_DOC_SLUG && !anchor ? "#/docs" : `#/docs/${slug}`;
  return anchor ? `${base}#${anchor}` : base;
}

function normalizeRepoPath(currentRepoPath: string, relativePath: string): string {
  const baseParts = currentRepoPath.split("/").filter(Boolean);
  baseParts.pop(); // drop current file name

  const stack = relativePath.startsWith("/") ? [] : [...baseParts];
  for (const segment of relativePath.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      stack.pop();
    } else {
      stack.push(segment);
    }
  }
  return stack.join("/");
}

/**
 * Resolves a Markdown link relative to `currentRepoPath` into either an in-portal document
 * (`#/docs/<slug>`), a same-page heading anchor, another portal tab, an external HTTPS link,
 * or a non-navigating repository file path.
 */
export function resolveDocLink(currentRepoPath: string, rawHref: string): ResolvedDocLink {
  const href = rawHref.trim();
  if (!href) return { kind: "repo-file", repoPath: currentRepoPath };

  if (href.startsWith("#")) {
    const clean = href.slice(1);
    if (clean === "/api" || clean.startsWith("/api/")) return { kind: "portal", view: "api" };
    if (clean === "/mcp") return { kind: "portal", view: "mcp" };
    if (clean === "/docs") return { kind: "doc", slug: DEFAULT_DOC_SLUG };
    if (clean.startsWith("/docs/")) {
      const rest = clean.slice(6);
      const [slugPart = "", hashPart] = rest.split("#", 2);
      if (DOC_BY_SLUG.has(slugPart)) {
        return hashPart
          ? { kind: "doc", slug: slugPart, hash: hashPart }
          : { kind: "doc", slug: slugPart };
      }
    }
    return { kind: "anchor", hash: clean };
  }

  if (/^https?:\/\//i.test(href) || /^mailto:/i.test(href)) {
    return { kind: "external", href };
  }

  // Block javascript:, data:, or other non-HTTP URI schemes from ever becoming active links.
  if (/^[a-z][a-z0-9+.-]*:/i.test(href)) {
    return { kind: "repo-file", repoPath: href };
  }

  if (href === "/docs" || href === "/docs/") {
    return { kind: "doc", slug: DEFAULT_DOC_SLUG };
  }

  const hashIdx = href.indexOf("#");
  const withoutHash = hashIdx >= 0 ? href.slice(0, hashIdx) : href;
  const hashPart = hashIdx >= 0 ? href.slice(hashIdx + 1) : undefined;
  const cleanPath = withoutHash.split("?", 1)[0] ?? "";

  if (!cleanPath && hashPart) {
    return { kind: "anchor", hash: hashPart };
  }

  const normalized = normalizeRepoPath(currentRepoPath, cleanPath);
  const lower = normalized.toLowerCase();

  const matched =
    DOC_BY_PATH.get(lower) ??
    DOC_BY_PATH.get(lower ? `${lower}/readme.md` : "readme.md") ??
    DOC_BY_PATH.get(`${lower}.md`);

  if (matched) {
    return hashPart
      ? { kind: "doc", slug: matched.slug, hash: hashPart }
      : { kind: "doc", slug: matched.slug };
  }

  return { kind: "repo-file", repoPath: normalized || cleanPath };
}
