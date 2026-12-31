import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

type R<T> = Readonly<T>;
type Env = R<Record<string, string>>;
type Base = R<{ configDir: string; env?: Env }>;
export type SystemdUnitOptions = Base &
  R<{
    execStart: string;
    user?: string;
    unitName?: string;
    wallMode?: "container" | "host";
    environmentFile?: string;
  }>;
type L1 = { label?: string; programArguments: readonly string[]; logDir: string };
export type LaunchdPlistOptions = Base & R<L1>;
type W1 = { platform: NodeJS.Platform; outDir: string; execStart?: string; logDir?: string };
type W2 = {
  programArguments?: readonly string[];
  user?: string;
  unitName?: string;
  label?: string;
  wallMode?: "container" | "host";
  environmentFile?: string;
};
export type WriteServiceOptions = Base & R<W1 & W2>;
export type ServiceFileResult = R<{ path: string; format: "systemd" | "launchd"; content: string }>;

const oneLine = (v: string, f: string) => {
  if (/[\r\n]/.test(v)) throw new Error(`Service field ${f} must not contain newlines`);
  return v;
};
const XML: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&apos;",
};
const xml = (v: string) => v.replace(/[&<>"']/g, (c) => XML[c] ?? c);
const envPairs = (dir: string, env?: Env, wallMode?: "container" | "host") => {
  const entries: Array<[string, string]> = [["THERMITE_RUNNER_CONFIG_DIR", dir]];
  if (wallMode === "container" && !Object.hasOwn(env ?? {}, "TMPDIR")) {
    entries.push(["TMPDIR", join(dir, "tmp")]);
  }
  entries.push(...Object.entries(env ?? {}));
  return [...new Map(entries)].sort(([a], [b]) => a.localeCompare(b));
};

export function renderSystemdUnit(opts: SystemdUnitOptions): string {
  const [exec, dir] = [oneLine(opts.execStart, "execStart"), oneLine(opts.configDir, "configDir")];
  const envs = envPairs(dir, opts.env, opts.wallMode)
    .map(
      ([k, v]) => `Environment="${oneLine(k, "env")}=${oneLine(v, k).replace(/[\\"]/g, "\\$&")}"`,
    )
    .join("\n");
  const usr = opts.user ? `\nUser=${oneLine(opts.user, "user")}` : "";
  const envFile = opts.environmentFile
    ? `\nEnvironmentFile=${oneLine(opts.environmentFile, "environmentFile")}`
    : "";
  const isContainerWall = opts.wallMode === "container";
  // Rootless Podman needs setuid/file-cap newuidmap/newgidmap and cgroup v2 Delegate=yes.
  // Omit NoNewPrivileges=yes only when container wall is active; retain it under host wall.
  const wallHardening = isContainerWall ? "Delegate=yes" : "NoNewPrivileges=yes";
  return `[Unit]\nDescription=Thermite Hardware Runner\nAfter=network-online.target\nWants=network-online.target\n\n[Service]\nType=simple${usr}\nWorkingDirectory=${dir}\n${envs}${envFile}\nExecStart=${exec}\nKillMode=control-group\nRestart=always\nRestartSec=3\n${wallHardening}\nPrivateTmp=yes\nProtectKernelTunables=yes\nProtectKernelModules=yes\n\n[Install]\nWantedBy=multi-user.target\n`;
}

export function renderLaunchdPlist(opts: LaunchdPlistOptions): string {
  const label = opts.label ?? "com.usethermite.runner";
  const args = opts.programArguments.map((a) => `    <string>${xml(a)}</string>`).join("\n");
  const envs = envPairs(opts.configDir, opts.env)
    .map(([k, v]) => `    <key>${xml(k)}</key><string>${xml(v)}</string>`)
    .join("\n");
  const [o, e] = [join(opts.logDir, "runner.out.log"), join(opts.logDir, "runner.err.log")];
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>\n  <key>Label</key><string>${xml(label)}</string>\n  <key>ProgramArguments</key><array>\n${args}\n  </array>\n  <key>WorkingDirectory</key><string>${xml(opts.configDir)}</string>\n  <key>EnvironmentVariables</key><dict>\n${envs}\n  </dict>\n  <key>KeepAlive</key><true/>\n  <key>RunAtLoad</key><true/>\n  <key>StandardOutPath</key><string>${xml(o)}</string>\n  <key>StandardErrorPath</key><string>${xml(e)}</string>\n</dict></plist>\n`;
}

export async function writeServiceFile(opts: WriteServiceOptions): Promise<ServiceFileResult> {
  await mkdir(opts.outDir, { recursive: true });
  const darwin = opts.platform === "darwin";
  if (opts.platform === "linux" && opts.wallMode === "container") {
    const tmpDir = join(opts.configDir, "tmp");
    await mkdir(tmpDir, { recursive: true, mode: 0o700 });
    await chmod(tmpDir, 0o700);
  }
  const label = opts.label ?? "com.usethermite.runner";
  const plist = label.endsWith(".plist") ? label : `${label}.plist`;
  const file = darwin ? plist : (opts.unitName ?? "thermite-runner.service");
  const argv = opts.programArguments ??
    opts.execStart?.split(/\s+/).filter(Boolean) ?? ["/usr/local/bin/thermite", "runner"];
  const execStart =
    opts.execStart ?? opts.programArguments?.join(" ") ?? "/usr/local/bin/thermite runner";
  const logDir = opts.logDir ?? join(opts.configDir, "logs");
  const content = darwin
    ? renderLaunchdPlist({ ...opts, label, programArguments: argv, logDir })
    : renderSystemdUnit({ ...opts, execStart, unitName: file });
  const path = join(opts.outDir, file);
  await writeFile(path, content, "utf8");
  return { path, format: darwin ? "launchd" : "systemd", content };
}
