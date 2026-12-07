import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type * as Api from "../src/app/api.ts";
import type * as CampaignsMod from "../src/app/CampaignsView.tsx";
import type * as ResourcePickerMod from "../src/app/ResourceAllocationPicker.tsx";
import type * as SetupMod from "../src/app/SetupView.tsx";

const UI_ROOT = resolve(import.meta.dirname, "..");

function makeCred(overrides: Partial<Api.GitCredentialSummary> = {}): Api.GitCredentialSummary {
  return {
    id: "gcr_gh_pat",
    name: "GitHub Org PAT",
    kind: "https_pat",
    forge: "github",
    host: "github.com",
    pathPrefix: "acme",
    username: "x-access-token",
    sshPublicKey: null,
    fingerprint: null,
    knownHosts: null,
    apiBase: null,
    hasSecret: true,
    isDefault: true,
    createdAt: "2026-12-06T00:00:00.000Z",
    updatedAt: "2026-12-06T00:00:00.000Z",
    ...overrides,
  };
}

function makeSshCred(overrides: Partial<Api.GitCredentialSummary> = {}): Api.GitCredentialSummary {
  return makeCred({
    id: "gcr_gh_ssh",
    name: "Kernel Deploy Key",
    kind: "ssh_key",
    forge: "github",
    host: "github.com",
    pathPrefix: "acme/kernel",
    username: null,
    sshPublicKey:
      "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleDeployKeyFixture thermite@github.com",
    fingerprint: "SHA256:ExampleFingerprintDigest0123456789",
    knownHosts:
      "github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl",
    isDefault: false,
    ...overrides,
  });
}

describe("Git credentials & New Campaign Git auth UI (Wave 2A)", () => {
  let vite: ViteDevServer;
  let setupMod: typeof SetupMod;
  let campaignsMod: typeof CampaignsMod;
  let resourcePickerMod: typeof ResourcePickerMod;

  before(async () => {
    vite = await createServer({
      root: UI_ROOT,
      server: { middlewareMode: true, hmr: false, watch: null },
      appType: "custom",
      logLevel: "silent",
      optimizeDeps: { noDiscovery: true },
    });
    setupMod = (await vite.ssrLoadModule("/src/app/SetupView.tsx")) as typeof SetupMod;
    campaignsMod = (await vite.ssrLoadModule("/src/app/CampaignsView.tsx")) as typeof CampaignsMod;
    resourcePickerMod = (await vite.ssrLoadModule(
      "/src/app/ResourceAllocationPicker.tsx",
    )) as typeof ResourcePickerMod;
  });

  after(async () => {
    await vite?.close();
  });

  it("renders Setup Git credentials list with PAT, SSH public key + fingerprint, test results, and calm security note", () => {
    const pat = makeCred();
    const ssh = makeSshCred();
    const html = renderToStaticMarkup(
      createElement(setupMod.GitCredentialsPanel, {
        credentials: [pat, ssh],
        loading: false,
        error: "",
        onReload: () => {},
        onUpdated: () => {},
        onError: () => {},
        initialTestingDrawerId: pat.id,
        initialTestResults: {
          [pat.id]: {
            ok: true,
            latencyMs: 340,
            defaultBranch: "main",
            headCommit: "abc1234567890",
            refCount: 12,
          },
          [ssh.id]: {
            ok: false,
            latencyMs: 180,
            error: "Permission denied (publickey).",
          },
        },
      }),
    );

    // Calm flat 1px AES-256-GCM security note without colored left border
    assert.match(html, /data-testid="git-credentials-security-note"/);
    assert.match(html, /AES-256-GCM/);
    assert.match(html, /never returned to the browser or MCP/);
    assert.match(html, /never exposed to workers or runners/);
    assert.doesNotMatch(html, /border-l-[24]|border-l-(?:needs|wrong|good|working|brand-accent)/);

    // Saved HTTPS PAT row
    assert.match(html, /data-testid="git-cred-row-gcr_gh_pat"/);
    assert.match(html, /GitHub Org PAT/);
    assert.match(html, /HTTPS PAT/);
    assert.match(html, /github\.com\/acme/);
    assert.match(html, /Secret sealed/);
    assert.match(html, /Default/);
    assert.match(html, /Edit \/ Rotate/);
    assert.match(html, /Remove/);

    // Inline test drawer + formatted success result
    assert.match(html, /data-testid="git-cred-test-drawer-gcr_gh_pat"/);
    assert.match(html, /Test on repository/);
    assert.match(html, /Run ls-remote/);
    assert.match(html, /Connected · main · 12 refs \(340ms\)/);
    assert.match(html, /abc1234/);

    // Saved SSH key row with copyable public key + fingerprint + failure result
    assert.match(html, /data-testid="git-cred-row-gcr_gh_ssh"/);
    assert.match(html, /SSH Key/);
    assert.match(html, /ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleDeployKeyFixture/);
    assert.match(html, /SHA256:ExampleFingerprintDigest0123456789/);
    assert.match(html, /Copy public key/);
    assert.match(html, /StrictHostKeyChecking=yes/);
    assert.match(html, /Connection failed/);
    assert.match(html, /Permission denied \(publickey\)\./);
  });

  it("renders newly generated Ed25519 deploy key callout, inline Edit / Rotate form, and empty state", () => {
    const ssh = makeSshCred({ id: "gcr_gen_01", name: "Fresh Deploy Key" });
    const generatedHtml = renderToStaticMarkup(
      createElement(setupMod.GitCredentialsPanel, {
        credentials: [ssh],
        loading: false,
        error: "",
        onReload: () => {},
        onUpdated: () => {},
        onError: () => {},
        newlyGenerated: ssh,
        onDismissGenerated: () => {},
        initialEditingId: ssh.id,
      }),
    );

    assert.match(generatedHtml, /data-testid="generated-ssh-key-callout"/);
    assert.match(generatedHtml, /Ed25519 deploy key ready: Fresh Deploy Key/);
    assert.match(generatedHtml, /Copy public key/);
    assert.match(generatedHtml, /data-testid="git-cred-edit-form-gcr_gen_01"/);
    assert.match(generatedHtml, /Leave blank to keep existing sealed private key/);
    assert.match(generatedHtml, /Clear saved passphrase/);

    const emptyHtml = renderToStaticMarkup(
      createElement(setupMod.GitCredentialsPanel, {
        credentials: [],
        loading: false,
        error: "",
        onReload: () => {},
        onUpdated: () => {},
        onError: () => {},
      }),
    );
    assert.match(emptyHtml, /No Git credentials saved yet/);
  });

  it("renders Add Git credential form across all 3 M.Segmented tabs with mobile-safe inputs and [i] tooltips", () => {
    const patHtml = renderToStaticMarkup(
      createElement(setupMod.AddGitCredentialForm, {
        initialTab: "https_pat",
        onCreated: () => {},
      }),
    );
    assert.match(patHtml, /HTTPS Token \(PAT\)/);
    assert.match(patHtml, /Generate SSH Deploy Key/);
    assert.match(patHtml, /Paste SSH Key/);
    assert.match(patHtml, /Personal access token/);
    assert.match(patHtml, /type="password"/);
    assert.match(patHtml, /Save HTTPS token/);
    assert.match(patHtml, /Forge API base URL/);
    assert.match(patHtml, /text-base/);

    const genHtml = renderToStaticMarkup(
      createElement(setupMod.AddGitCredentialForm, {
        initialTab: "generate_ssh",
        onCreated: () => {},
      }),
    );
    assert.match(genHtml, /Generate Ed25519 deploy key/);
    assert.match(genHtml, /Pinned known_hosts/);
    assert.doesNotMatch(genHtml, /Paste your OpenSSH or PEM private key/);

    const pasteHtml = renderToStaticMarkup(
      createElement(setupMod.AddGitCredentialForm, {
        initialTab: "paste_ssh",
        onCreated: () => {},
      }),
    );
    assert.match(pasteHtml, /SSH private key/);
    assert.match(pasteHtml, /Key passphrase \(optional\)/);
    assert.match(pasteHtml, /Pinned known_hosts/);
    assert.match(pasteHtml, /Save SSH key/);

    // Pure formatting helpers
    assert.equal(
      setupMod.formatGitTestSummary({
        ok: true,
        latencyMs: 125,
        defaultBranch: "develop",
        refCount: 1,
      }),
      "Connected · develop · 1 ref (125ms)",
    );
    assert.equal(setupMod.inferGitForgeFromHost("ssh.github.com"), "github");
    assert.equal(setupMod.inferGitForgeFromHost("altssh.gitlab.com"), "gitlab");
    assert.equal(setupMod.inferGitForgeFromHost("codeberg.org"), "gitea");
    assert.equal(
      setupMod.defaultTestRepoPlaceholder(makeSshCred()),
      "git@github.com:acme/kernel.git",
    );
  });

  it("warns and blocks embedded-credential HTTPS URLs immediately in New Campaign", () => {
    const creds = [makeCred(), makeSshCred()];
    const embedded = campaignsMod.resolveCampaignGitAuth(
      "https://alice:example-token-value@github.com/acme/repo.git",
      creds,
      "auto",
      "push",
    );

    assert.equal(embedded.hasRepo, true);
    assert.equal(embedded.urlValid, false);
    assert.equal(embedded.hasEmbeddedCredentials, true);
    assert.match(embedded.urlError ?? "", /embedded credentials/i);

    const html = renderToStaticMarkup(
      createElement(campaignsMod.CampaignGitAuthRow, {
        id: "cmp-git-auth",
        authState: embedded,
        credentials: creds,
        choice: "auto",
        onChangeChoice: () => {},
        onNavigate: () => {},
      }),
    );
    assert.match(html, /data-testid="repo-url-cred-error"/);
    assert.match(html, /embedded credentials/i);
    assert.match(html, /href="#\/setup\/git"/);
    assert.doesNotMatch(html, /data-testid="campaign-git-auth-row"/);
    assert.doesNotMatch(html, /border-l-[24]|border-l-wrong/);
  });

  it("auto-matches credentials by host, prefix, and port-443 SSH alias and renders compact Git authentication row", () => {
    const hostDefault = makeCred({
      id: "gcr_gh_host",
      name: "GitHub Default PAT",
      pathPrefix: null,
      isDefault: true,
    });
    const orgPat = makeCred({
      id: "gcr_gh_org",
      name: "Acme Org PAT",
      pathPrefix: "acme",
      isDefault: false,
    });
    const sshCred = makeSshCred({
      id: "gcr_gh_ssh",
      name: "Acme SSH Key",
      host: "github.com",
      pathPrefix: "acme",
    });
    const creds = [hostDefault, orgPat, sshCred];

    // Longest pathPrefix wins for HTTPS URL
    const autoHttps = campaignsMod.resolveCampaignGitAuth(
      "https://github.com/acme/kernel.git",
      creds,
      "auto",
      "push",
    );
    assert.equal(autoHttps.urlValid, true);
    assert.equal(autoHttps.matchedCredential?.id, "gcr_gh_org");
    assert.equal(autoHttps.syncWarning, null);

    const autoHtml = renderToStaticMarkup(
      createElement(campaignsMod.CampaignGitAuthRow, {
        id: "cmp-git-auth",
        authState: autoHttps,
        credentials: creds,
        choice: "auto",
        onChangeChoice: () => {},
        onNavigate: () => {},
      }),
    );
    assert.match(autoHtml, /data-testid="campaign-git-auth-row"/);
    assert.match(autoHtml, /Git authentication/);
    assert.match(autoHtml, /Auto-matched: Acme Org PAT/);
    assert.match(autoHtml, /HTTPS PAT/);
    assert.match(autoHtml, /github\.com\/acme/);
    assert.match(autoHtml, /Auto-match by host/);
    assert.match(autoHtml, /None \(public repo\)/);
    assert.match(autoHtml, /href="#\/setup\/git"/);

    // SSH port-443 alias matches github.com SSH key and warns if PR mode is chosen
    const sshPr = campaignsMod.resolveCampaignGitAuth(
      "ssh://git@ssh.github.com:443/acme/kernel.git",
      creds,
      "auto",
      "pr",
    );
    assert.equal(sshPr.matchedCredential?.id, "gcr_gh_ssh");
    assert.match(sshPr.syncWarning ?? "", /Pull request sync requires an HTTPS PAT/i);

    // Explicit "none" shows Public / no credential and omits gitCredentialId
    const publicChoice = campaignsMod.resolveCampaignGitAuth(
      "https://github.com/acme/kernel.git",
      creds,
      "none",
      "push",
    );
    assert.equal(publicChoice.matchedCredential, null);
    assert.equal(campaignsMod.resolvePinnedGitCredentialId("auto"), undefined);
    assert.equal(campaignsMod.resolvePinnedGitCredentialId("none"), undefined);
    assert.equal(campaignsMod.resolvePinnedGitCredentialId("gcr_gh_org"), "gcr_gh_org");

    const publicHtml = renderToStaticMarkup(
      createElement(campaignsMod.CampaignGitAuthRow, {
        id: "cmp-git-auth",
        authState: publicChoice,
        credentials: creds,
        choice: "none",
        onChangeChoice: () => {},
        onNavigate: () => {},
      }),
    );
    assert.match(publicHtml, /Public \/ no credential/);
    assert.match(publicHtml, /Champion sync \(push\) has no matching Git credential/);

    // Pinned credential transport mismatch surfaces clearly
    const mismatch = campaignsMod.resolveCampaignGitAuth(
      "https://github.com/acme/kernel.git",
      creds,
      "gcr_gh_ssh",
      "none",
    );
    assert.equal(mismatch.matchedCredential, null);
    assert.match(mismatch.matchError ?? "", /SSH key.*HTTPS/i);

    // Empty repoUrl renders nothing
    const empty = campaignsMod.resolveCampaignGitAuth("", creds, "auto", "none");
    assert.equal(
      renderToStaticMarkup(
        createElement(campaignsMod.CampaignGitAuthRow, {
          id: "cmp-git-auth",
          authState: empty,
          credentials: creds,
          choice: "auto",
          onChangeChoice: () => {},
          onNavigate: () => {},
        }),
      ),
      "",
    );

    assert.equal(
      campaignsMod.extractRepoUrlFromYaml('name: demo\nrepo: "https://github.com/acme/repo.git"\n'),
      "https://github.com/acme/repo.git",
    );
  });

  it("renders dryRun.gitCheck matched credential, push/PR warnings, and error states cleanly", () => {
    const okWithPrWarning = renderToStaticMarkup(
      createElement(
        "ul",
        null,
        createElement(campaignsMod.DryRunGitCheckItems, {
          gitCheck: {
            ok: true,
            repoUrl: "git@github.com:acme/kernel.git",
            scheme: "ssh",
            matchedCredential: {
              id: "gcr_gh_ssh",
              name: "Acme SSH Key",
              kind: "ssh_key",
              host: "github.com",
              pathPrefix: "acme",
            },
            summary: "SSH authentication matched for github.com/acme",
            warnings: [
              "Champion sync mode 'pr' requires an HTTPS PAT; SSH deploy keys can push branches and tags only.",
            ],
          },
        }),
      ),
    );

    assert.match(okWithPrWarning, /data-testid="dry-run-git-check"/);
    assert.match(okWithPrWarning, /SSH authentication matched for github\.com\/acme/);
    assert.match(okWithPrWarning, /Acme SSH Key/);
    assert.match(okWithPrWarning, /SSH Key/);
    assert.match(okWithPrWarning, /github\.com\/acme/);
    assert.match(okWithPrWarning, /data-testid="dry-run-git-warning"/);
    assert.match(okWithPrWarning, /Champion sync mode &#x27;pr&#x27; requires an HTTPS PAT/);

    const failedCheck = renderToStaticMarkup(
      createElement(
        "ul",
        null,
        createElement(campaignsMod.DryRunGitCheckItems, {
          gitCheck: {
            ok: false,
            repoUrl: "https://github.com/acme/kernel.git",
            scheme: "https",
            summary: 'Git credential "Acme SSH Key" cannot be used with an HTTPS repository URL.',
            warnings: [],
          },
        }),
      ),
    );
    assert.match(failedCheck, /text-wrong/);
    assert.match(failedCheck, /cannot be used with an HTTPS repository URL/);
  });

  it("wires repoUrl + gitCredentialId into campaigns.dry_run and campaigns.create and upholds Magnesium rules", () => {
    const setupSrc = readFileSync(resolve(UI_ROOT, "src/app/SetupView.tsx"), "utf8");
    const campaignsSrc = readFileSync(resolve(UI_ROOT, "src/app/CampaignsView.tsx"), "utf8");

    // CampaignsView passes repoUrl and gitCredentialId to both dry_run and create
    assert.match(campaignsSrc, /campaigns\.dry_run/);
    assert.match(campaignsSrc, /campaigns\.create/);
    assert.match(campaignsSrc, /gitCredentialId:\s*pinnedCredId/);
    assert.match(campaignsSrc, /dryRun\.gitCheck/);

    // SetupView keeps Champion sync defaults intact alongside Git credentials
    assert.match(setupSrc, /Champion sync defaults/);
    assert.match(setupSrc, /Save Git settings/);
    assert.match(setupSrc, /listGitCredentials/);
    assert.match(setupSrc, /createGitCredential/);
    assert.match(setupSrc, /updateGitCredential/);
    assert.match(setupSrc, /deleteGitCredential/);
    assert.match(setupSrc, /testGitCredential/);

    // Magnesium compliance: zero raw <select>, raw checkbox, or colored left borders
    for (const [name, src] of [
      ["SetupView.tsx", setupSrc],
      ["CampaignsView.tsx", campaignsSrc],
    ] as const) {
      assert.doesNotMatch(src, /<select\b/, `${name}: raw <select> forbidden`);
      assert.doesNotMatch(
        src,
        /<input\b[^>]*type=["']checkbox["']/,
        `${name}: raw checkbox forbidden`,
      );
      assert.doesNotMatch(
        src,
        /\bborder-[ls]-(?:needs|wrong|good|working|destructive|primary|brand-accent)\b/,
        `${name}: colored left-border class forbidden`,
      );
    }
  });

  it("stacks Git credential rows vertically on 390px mobile and keeps ResourceAllocationPicker NumericField >=16px", () => {
    const ssh = makeSshCred({ name: "Production Deploy Key Long Title" });
    const panelHtml = renderToStaticMarkup(
      createElement(setupMod.GitCredentialsPanel, {
        credentials: [ssh],
        loading: false,
        error: "",
        onReload: () => {},
        onUpdated: () => {},
        onError: () => {},
      }),
    );

    // Credential row header & SSH public key header stack on mobile so title/status never overlap action buttons
    assert.match(
      panelHtml,
      /data-testid="git-cred-row-gcr_gh_ssh"[^>]*><div class="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-2\.5">/,
    );
    assert.match(
      panelHtml,
      /data-testid="git-cred-ssh-pub-gcr_gh_ssh"[^>]*><div class="flex flex-col gap-1\.5 sm:flex-row sm:items-center sm:justify-between sm:gap-2">/,
    );

    // ResourceAllocationPicker NumericField uses >=16px (text-base) + h-8 on mobile and compact h-7 text-xs on sm+
    const pickerHtml = renderToStaticMarkup(
      createElement(resourcePickerMod.ResourceAllocationPicker, {
        multiMachine: true,
        targetDevice: "cpu",
        machines: [
          {
            machineId: "mach_1",
            name: "workstation-01",
            status: "online",
            wallPlugin: "host",
            wallVersion: "1.0.0",
            wallPassed: true,
            devices: [
              {
                id: "cpu:0",
                kind: "cpu",
                name: "CPU (8 cores)",
                cpuCores: 8,
                memoryBytes: 16 * 1024 ** 3,
              },
            ],
            activeJobs: [],
            artifacts: [],
          },
        ],
        runs: [],
        value: { machines: [{ machineId: "mach_1", cpuCores: 4, memoryMb: 8192 }] },
        onChange: () => {},
      }),
    );

    const numberInputs = [...pickerHtml.matchAll(/<input\b[^>]*type="number"[^>]*>/g)].map(
      (m) => m[0],
    );
    assert.ok(numberInputs.length >= 2, "expected CPU cores and RAM numeric inputs");
    for (const tag of numberInputs) {
      assert.match(tag, /\btext-base\b/, `mobile NumericField must use text-base: ${tag}`);
      assert.match(tag, /\bh-8\b/, `mobile NumericField must use h-8: ${tag}`);
      assert.match(tag, /\bsm:h-7\b/, `desktop NumericField should keep sm:h-7: ${tag}`);
      assert.match(tag, /\bsm:text-xs\b/, `desktop NumericField should keep sm:text-xs: ${tag}`);
    }
  });
});
