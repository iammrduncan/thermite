# Security Policy

Thermite runs model-authored code on real hardware while isolating it from the Judge, sealed secrets, Control state, and other campaigns. If you find a way past those boundaries, please report it privately using the process below.

## Supported versions

Thermite **v1** is the active development and release line. Only the latest `v1` release receives security fixes. Earlier `v0.x` releases are no longer maintained.

| Version | Security fixes |
| --- | --- |
| Latest `v1` release | Yes |
| Older `v1` releases and `v0.x` | No |

## Report a vulnerability privately

Please report security issues privately through GitHub's private vulnerability reporting:

1. Open the repository's [**Security** tab](https://github.com/iammrduncan/thermite/security) and select **Report a vulnerability**, or open the [new advisory form](https://github.com/iammrduncan/thermite/security/advisories/new) directly.
2. Provide a short title and the details listed in [What to include in a report](#what-to-include-in-a-report).

Only you and the maintainers can see the advisory thread. Do **not** open a public GitHub issue, pull request, or public chat message about an unpatched vulnerability.

## What counts as a security vulnerability

A security vulnerability is a bypass of Thermite's documented trust and isolation boundaries (see [Security and isolation](docs/explanation/security-and-isolation.md)), including:

- **Judge and experiment integrity:** Agent-authored code or candidate evaluation escaping its worktree or wall to read or modify read-only Judge snapshots (`createJudgeSnapshot`), held-out cases, logical on-demand `judge.hidden.mounts`, trust-domain build caches (`worker` vs. `judge`), sibling lanes, Control PostgreSQL state, or recorded verdicts; or leaking hidden judge inputs through Auditor feedback, KB roles, or candidate-edited `Dockerfile` builds.
- **Wall escapes and host takeover:** Bypassing Control walls (`wall-tools` incl. `virtual-bash` redirects/`chmod`, `wall-os`, `wall-microsandbox`), worktree `.git`/`.gitattributes` pinning and local Git path confinement (`assertSafeLocalGitPath`, `git-sync` `allowLocalPush: "false"`), Runner container walls (`wall-container`, `--network=none`, two-phase epoch-pinned `prepare`), Linux local-runner UID separation (`thermite-runner` vs. `thermite`), `-pgid` process-group cleanup, or the host update dropbox (`thermite apply` / `O_NOFOLLOW` request handling).
- **Authorization and credential boundaries:** Escalating past `PolicyGrant` capabilities or `PolicyScope`, invoking Control Door/REST/MCP/plugin endpoints as an internal `run_worker` or `run_advisor` principal, bypassing the interactive owner-session boundary (`isOwnerSessionAuth`) on provider or Git secret routes, bypassing plugin endpoint `auth` or WebSocket same-origin checks, or escalating privileges through Thermy's `callerGrant ∩ thermyGrant` bridge or sandboxed Thermy Pages iframe CSP.
- **Secret exposure and SSRF:** Leaking sealed secrets (`thermite_secrets`, `/etc/thermite/secret.key`), `PolicyGrant` tokens, NATS Ed25519 NKeys, or `thm_git_*` tokens into logs, events, exports, runners, or agent context; or bypassing pre-flight DNS SSRF guards on provider tests, `web` Direct Fetch / `firecrawl-local` sidecar calls, or `knowledge-semantic`.
- **Transport integrity:** Forging, replaying, or tampering with NATS JetStream messages, WebRTC P2P handshakes (`p2p-webrtc`), or read-only Git Smart HTTP mirror fetches.

Some trade-offs are explicit parts of the documented design — for example, `--wall host` runs jobs directly on the runner host OS without a filesystem or network sandbox (honestly reported via `boundary: "app"` and `"unisolated_host"` `selfTest()` probes), although on `setup.sh` Linux Control hosts the co-located local runner is UID-separated under dedicated system user `thermite-runner` (`/var/lib/thermite-runner`, outside groups `thermite` and `docker`, unable to read `/etc/thermite/secret.key` or `/var/lib/thermite`), mixed clusters never spill unpinned jobs onto `wall-host` when isolated runners match, and both Control and Runner refuse hidden judge inputs on `wall-host` by default unless runner-local `runtimePolicy.allowHostHiddenInputs: true` is explicitly configured in `runner.json`. Likewise, `wall-container` shares the host OS kernel (and omits `--read-only` rootfs on NVIDIA CDI GPU jobs so device hooks can initialize inside an ephemeral overlay). Read [Security and isolation](docs/explanation/security-and-isolation.md) for the exact boundaries and known limits.

## What to include in a report

- **Affected component and impact:** Control (`@thermite/control`), Runner (`@thermite/runner`), Core/Policy (`@thermite/core`), Harness (`@thermite/harness-libfx`), CLI (`@thermite/cli`), Web UI/Portal (`@thermite/ui`), installer/host wrapper (`setup.sh`, `join.sh`, `deploy/thermite`), or a named bundled/OSS plugin — and what an attacker can achieve.
- **Thermite version:** Release tag or commit hash (`git log -1 --oneline`).
- **Environment:** Operating system, container engine (Docker/Podman), Control wall mode (`wall-tools`, `wall-os`, `wall-microsandbox`), and Runner wall mode (`wall-container`, `wall-host`).
- **Reproduction steps:** Clear minimal steps or a proof of concept.
- **Redacted evidence:** Relevant logs or output with all real keys, tokens, passwords, hostnames, and private IP addresses removed.
- **Disclosure context:** Whether anyone else knows about the issue, and how you would like to be credited when an advisory is published.

Never include live API keys, tokens, passwords, or private keys in a report.

## Disclosure process

1. The maintainers acknowledge receipt in the private advisory thread as soon as possible.
2. They reproduce and assess the report, confirming scope and severity with you.
3. A fix and regression test are developed privately; we may ask you to verify the patch.
4. Once a fixed release ships, the maintainers publish a GitHub Security Advisory (crediting you unless you request anonymity) and may request a CVE identifier.

Please keep details confidential until the coordinated advisory is published.
