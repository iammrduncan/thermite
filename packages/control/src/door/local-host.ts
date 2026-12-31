import { randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { access, chmod, lstat, open, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type * as Api from "@thermite/core/api";
import { ThermiteError } from "@thermite/core/errors";
import type { DeviceInfo, MachineStatus } from "@thermite/core/machine";
import type { PluginSql } from "@thermite/core/plugin";
import { z } from "zod";
import type { ControlRecord } from "../record/index.ts";

export const DEFAULT_CONTROL_REQUESTS_DIR = "/var/lib/thermite/control/requests";

const MAX_LOCAL_HOST_FILE_BYTES = 256 * 1024;
const MACHINE_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
const DEVICE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

const LOCAL_HOST_DEVICE_SCHEMA = z.object({
  id: z.string().min(1).max(64),
  kind: z.string().min(1).max(64),
  name: z.string().min(1).max(200),
  cpuCores: z.number().positive().max(1024).optional(),
  memoryBytes: z.number().int().nonnegative().optional(),
  capabilities: z.array(z.string().min(1).max(64)).optional(),
});

const LOCAL_HOST_FILE_SCHEMA = z.object({
  hostname: z.string().min(1).max(255),
  platform: z.string().min(1).max(64),
  arch: z.string().min(1).max(64),
  wallMode: z.enum(["host", "container"]).optional(),
  containerEngine: z.enum(["docker", "podman"]).nullable().optional(),
  machineId: z.string().max(128).nullable().optional(),
  detectedAt: z.string().max(64).optional(),
  devices: z.array(LOCAL_HOST_DEVICE_SCHEMA),
  allowedDevices: z.array(z.string().regex(DEVICE_ID_RE)).nullable().optional(),
});

const LOCAL_HOST_CONSTRAINTS_SCHEMA = z.object({
  allowedDevices: z.array(z.string().regex(DEVICE_ID_RE)).nullable().optional(),
  machineId: z.string().max(128).nullable().optional(),
});

export const CONFIGURE_LOCAL_HOST_SCHEMA = z.object({
  name: z.string().regex(MACHINE_NAME_RE).optional(),
  devices: z.array(z.string().regex(DEVICE_ID_RE)).nullable().optional(),
  wall: z.enum(["host", "container"]).optional(),
});

export type LocalHostWallMode = "host" | "container";
export type LocalHostContainerEngine = "docker" | "podman";

export type LocalHostInfo = Readonly<{
  hostname: string;
  platform: string;
  arch: string;
  wallMode: LocalHostWallMode;
  containerEngine?: LocalHostContainerEngine | null;
  machineId?: string;
  detectedAt?: string;
  devices: readonly DeviceInfo[];
}>;

export type LocalHostMachineSummary = Readonly<{
  machineId: string;
  name: string;
  status: MachineStatus;
  wallPlugin: string;
  wallVersion: string;
  wallPassed: boolean;
  runnerVersion?: string;
  devices: readonly DeviceInfo[];
  transport?: string;
}>;

export type LocalHostStatus = Readonly<{
  available: boolean;
  canConfigure: boolean;
  host?: LocalHostInfo;
  machine: LocalHostMachineSummary | null;
  allowedDevices: readonly string[] | null;
}>;

export type ConfigureLocalHostResult = Readonly<{
  queued: true;
  requestId: string;
  devices: readonly string[] | null;
}>;

type MachineRow = {
  machine_id: string;
  name: string;
  status: string;
  wall_plugin: string;
  wall_version: string;
  wall_passed: boolean;
  devices: unknown;
};

type ParsedLocalHost = Readonly<{
  host: LocalHostInfo;
  fileAllowedDevices: readonly string[] | null | undefined;
}>;

const errCode = (err: unknown): string | undefined =>
  err && typeof err === "object" && "code" in err && typeof err.code === "string"
    ? err.code
    : undefined;

export function resolveControlRequestsDir(override?: string): string {
  return (
    override?.trim() ||
    process.env.THERMITE_CONTROL_REQUESTS_DIR?.trim() ||
    DEFAULT_CONTROL_REQUESTS_DIR
  );
}

async function assertNotSymlinkPath(targetPath: string, label: string): Promise<void> {
  const st = await lstat(targetPath).catch(() => null);
  if (st?.isSymbolicLink()) {
    throw new ThermiteError("FORBIDDEN", `Refusing symlinked ${label}.`);
  }
}

async function readSafeJsonFile(filePath: string, label: string): Promise<unknown | null> {
  await assertNotSymlinkPath(filePath, label);
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  let fh: Awaited<ReturnType<typeof open>> | null = null;
  try {
    fh = await open(filePath, flags);
    const st = await fh.stat();
    if (!st.isFile() || st.size > MAX_LOCAL_HOST_FILE_BYTES) return null;
    const raw = await fh.readFile("utf8");
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      return null;
    }
  } catch (err) {
    const code = errCode(err);
    if (code === "ELOOP") {
      throw new ThermiteError("FORBIDDEN", `Refusing symlinked ${label}.`);
    }
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    return null;
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
}

async function checkControlRequestsDir(
  dirPath: string,
): Promise<Readonly<{ ok: boolean; isSymlink: boolean; reason?: string }>> {
  const st = await lstat(dirPath).catch(() => null);
  if (!st) {
    return {
      ok: false,
      isSymlink: false,
      reason: "Control requests directory is not available.",
    };
  }
  if (st.isSymbolicLink()) {
    return {
      ok: false,
      isSymlink: true,
      reason: "Refusing symlinked control requests directory.",
    };
  }
  if (!st.isDirectory()) {
    return {
      ok: false,
      isSymlink: false,
      reason: "Control requests path is not a directory.",
    };
  }
  try {
    await access(dirPath, fsConstants.W_OK);
    return { ok: true, isSymlink: false };
  } catch {
    return {
      ok: false,
      isSymlink: false,
      reason: "Control requests directory is not writable.",
    };
  }
}

async function writeAtomicFile(
  dir: string,
  fileName: string,
  tmpPrefix: string,
  content: string,
  mode: number,
  label: string,
): Promise<void> {
  await assertNotSymlinkPath(dir, `${label} directory`);
  const finalPath = join(dir, fileName);
  await assertNotSymlinkPath(finalPath, label);
  const tmpPath = join(dir, `.${tmpPrefix}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
  await writeFile(tmpPath, content, { flag: "wx", mode });
  try {
    await chmod(tmpPath, mode);
    await rename(tmpPath, finalPath);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

async function readLocalHostMetadata(dataDir: string | undefined): Promise<{
  parsedHost: ParsedLocalHost | null;
  allowedDevices: readonly string[] | null;
}> {
  if (!dataDir) return { parsedHost: null, allowedDevices: null };
  await assertNotSymlinkPath(dataDir, "data directory");

  const rawHost = await readSafeJsonFile(join(dataDir, "local-host.json"), "local-host.json");
  let parsedHost: ParsedLocalHost | null = null;
  let hostFileMachineId: string | undefined;
  if (rawHost !== null) {
    const parsed = LOCAL_HOST_FILE_SCHEMA.safeParse(rawHost);
    if (parsed.success) {
      const d = parsed.data;
      hostFileMachineId = d.machineId?.trim() || undefined;
      const defaultWallMode: LocalHostWallMode =
        d.containerEngine === "docker" || d.containerEngine === "podman"
          ? "container"
          : d.containerEngine === null
            ? "host"
            : d.platform.trim().toLowerCase() === "linux"
              ? "container"
              : "host";
      const host: LocalHostInfo = {
        hostname: d.hostname,
        platform: d.platform,
        arch: d.arch,
        wallMode: d.wallMode ?? defaultWallMode,
        ...(d.containerEngine !== undefined ? { containerEngine: d.containerEngine } : {}),
        ...(hostFileMachineId !== undefined ? { machineId: hostFileMachineId } : {}),
        ...(d.detectedAt !== undefined ? { detectedAt: d.detectedAt } : {}),
        devices: d.devices,
      };
      parsedHost = { host, fileAllowedDevices: d.allowedDevices };
    }
  }

  let allowedDevices: readonly string[] | null = null;
  let constraintsMachineId: string | undefined;
  const rawConstraints = await readSafeJsonFile(
    join(dataDir, "local-host-constraints.json"),
    "local-host-constraints.json",
  );
  if (rawConstraints !== null) {
    const parsedC = LOCAL_HOST_CONSTRAINTS_SCHEMA.safeParse(rawConstraints);
    if (parsedC.success) {
      constraintsMachineId = parsedC.data.machineId?.trim() || undefined;
      if (parsedC.data.allowedDevices !== undefined) {
        allowedDevices =
          parsedC.data.allowedDevices && parsedC.data.allowedDevices.length > 0
            ? [...new Set(parsedC.data.allowedDevices)]
            : null;
      }
    }
  } else if (parsedHost?.fileAllowedDevices && parsedHost.fileAllowedDevices.length > 0) {
    allowedDevices = [...new Set(parsedHost.fileAllowedDevices)];
  }

  const effectiveMachineId = constraintsMachineId ?? hostFileMachineId;
  if (parsedHost && effectiveMachineId !== parsedHost.host.machineId) {
    parsedHost = {
      ...parsedHost,
      host: {
        ...parsedHost.host,
        ...(effectiveMachineId !== undefined ? { machineId: effectiveMachineId } : {}),
      },
    };
  }

  return { parsedHost, allowedDevices };
}

async function listNonRetiredMachines(
  sql: PluginSql,
  record?: ControlRecord,
  machineTransports?: ReadonlyMap<string, string>,
): Promise<LocalHostMachineSummary[]> {
  const rows = await sql<MachineRow>`
    SELECT machine_id, name, status, wall_plugin, wall_version, wall_passed, devices
    FROM thermite_machines
    WHERE status <> 'retired'
    ORDER BY enrolled_at DESC
  `;
  const stateMachines = record?.getState().machines;
  const out: LocalHostMachineSummary[] = [];
  for (const r of rows) {
    const machineId = String(r.machine_id);
    const live = stateMachines?.[machineId];
    const status = (live?.status ?? String(r.status)) as MachineStatus;
    if (status === "retired") continue;
    const rawDevs =
      live?.devices ??
      ((typeof r.devices === "string" ? JSON.parse(r.devices) : r.devices) as DeviceInfo[]);
    const devices = rawDevs.map((d) => ({
      ...d,
      ...(d.capabilities ? { capabilities: [...d.capabilities] } : {}),
    }));
    const transport = machineTransports?.get(machineId);
    out.push({
      machineId,
      name: String(r.name),
      status,
      wallPlugin: live?.wallPlugin ?? String(r.wall_plugin),
      wallVersion: live?.wallVersion ?? String(r.wall_version),
      wallPassed: live?.wallPassed ?? Boolean(r.wall_passed),
      ...(live?.runnerVersion ? { runnerVersion: live.runnerVersion } : {}),
      devices,
      ...(transport ? { transport } : {}),
    });
  }
  return out;
}

function findMatchingLocalMachines(
  nonRetired: readonly LocalHostMachineSummary[],
  host: LocalHostInfo | null,
): LocalHostMachineSummary[] {
  if (!nonRetired.length) return [];
  const sortOnlineFirst = (list: readonly LocalHostMachineSummary[]) =>
    [...list].sort((a, b) => Number(b.status === "online") - Number(a.status === "online"));
  if (host?.machineId) {
    const byId = nonRetired.filter((m) => m.machineId === host.machineId);
    if (byId.length > 0) return sortOnlineFirst(byId);
  }
  if (host) {
    const target = host.hostname.trim().toLowerCase();
    const byHost = nonRetired.filter((m) => m.name.trim().toLowerCase() === target);
    if (byHost.length > 0) return sortOnlineFirst(byHost);
  }
  if (nonRetired.length === 1 && nonRetired[0]?.name.trim().toLowerCase() === "local-host") {
    return [nonRetired[0]];
  }
  return [];
}

function normalizeAllowedDevices(
  requested: readonly string[] | null | undefined,
  host: LocalHostInfo | null,
): string[] | null {
  if (!requested || requested.length === 0) return null;
  const unique = [...new Set(requested)];
  const detected = host?.devices.map((d) => d.id) ?? [];
  if (detected.length > 0 && detected.every((id) => unique.includes(id))) {
    return null;
  }
  return unique;
}

export async function getLocalHostStatus(opts: {
  readonly sql: PluginSql;
  readonly record?: ControlRecord;
  readonly machineTransports?: ReadonlyMap<string, string>;
  readonly dataDir?: string;
  readonly controlRequestsDir?: string;
  readonly canManage: boolean;
}): Promise<LocalHostStatus> {
  const { parsedHost, allowedDevices } = await readLocalHostMetadata(opts.dataDir);
  if (!parsedHost) {
    return {
      available: false,
      canConfigure: false,
      machine: null,
      allowedDevices: null,
    };
  }
  const reqDirCheck = await checkControlRequestsDir(
    resolveControlRequestsDir(opts.controlRequestsDir),
  );
  const nonRetired = await listNonRetiredMachines(opts.sql, opts.record, opts.machineTransports);
  const matched = findMatchingLocalMachines(nonRetired, parsedHost.host);
  return {
    available: true,
    canConfigure: opts.canManage && reqDirCheck.ok,
    host: parsedHost.host,
    machine: matched[0] ?? null,
    allowedDevices,
  };
}

export async function configureLocalHost(opts: {
  readonly body: unknown;
  readonly auth: Api.DoorAuth;
  readonly door: Api.DoorExecutor;
  readonly sql: PluginSql;
  readonly record?: ControlRecord;
  readonly machineTransports?: ReadonlyMap<string, string>;
  readonly dataDir?: string;
  readonly controlRequestsDir?: string;
  readonly now: () => number;
}): Promise<ConfigureLocalHostResult> {
  const parsed = CONFIGURE_LOCAL_HOST_SCHEMA.safeParse(opts.body);
  if (!parsed.success) {
    throw new ThermiteError("VALIDATION_ERROR", "Invalid local host configuration payload.", {
      issues: parsed.error.issues,
    });
  }
  const { parsedHost } = await readLocalHostMetadata(opts.dataDir);
  const host = parsedHost?.host ?? null;

  const reqDir = resolveControlRequestsDir(opts.controlRequestsDir);
  const reqDirCheck = await checkControlRequestsDir(reqDir);
  if (reqDirCheck.isSymlink) {
    throw new ThermiteError("FORBIDDEN", reqDirCheck.reason ?? "Refusing symlinked directory.");
  }
  if (!reqDirCheck.ok) {
    throw new ThermiteError(
      "CONFLICT",
      reqDirCheck.reason ?? "Local runner host configuration is unavailable.",
    );
  }
  if (opts.dataDir) {
    await assertNotSymlinkPath(opts.dataDir, "data directory");
    await assertNotSymlinkPath(
      join(opts.dataDir, "local-host-constraints.json"),
      "local-host-constraints.json",
    );
  }

  const nonRetired = await listNonRetiredMachines(opts.sql, opts.record, opts.machineTransports);
  const existingLocal = findMatchingLocalMachines(nonRetired, host);
  const stateMachines = opts.record?.getState().machines;
  for (const m of existingLocal) {
    const stM = stateMachines?.[m.machineId];
    const activeCount = (stM?.activeJobs.length ?? 0) + (stM?.reportedActiveJobs?.length ?? 0);
    if (activeCount > 0) {
      throw new ThermiteError(
        "CONFLICT",
        "Wait for active jobs on this machine to finish before changing device constraints.",
      );
    }
  }

  const normalizedDevices = normalizeAllowedDevices(parsed.data.devices, host);
  const existingCustomName =
    existingLocal[0]?.name &&
    MACHINE_NAME_RE.test(existingLocal[0].name) &&
    (!host || existingLocal[0].name.trim().toLowerCase() !== host.hostname.trim().toLowerCase())
      ? existingLocal[0].name
      : undefined;
  const reqName = parsed.data.name ?? existingCustomName;
  const chosenName = reqName ?? host?.hostname;
  const existingWallPlugin = existingLocal[0]?.wallPlugin;
  const existingWallMode: LocalHostWallMode | undefined =
    existingWallPlugin === "wall-container"
      ? "container"
      : existingWallPlugin === "wall-host"
        ? "host"
        : undefined;
  const fallbackWall: LocalHostWallMode =
    host?.containerEngine === "docker" || host?.containerEngine === "podman"
      ? "container"
      : host?.containerEngine === null
        ? "host"
        : (host ? host.platform.trim().toLowerCase() : process.platform) === "linux"
          ? "container"
          : "host";
  const wall: LocalHostWallMode =
    parsed.data.wall ?? existingWallMode ?? host?.wallMode ?? fallbackWall;

  const { token } = await opts.door.execute(
    "machines.token_create",
    { label: chosenName || "local-host", ttlSeconds: 300 },
    opts.auth,
  );

  for (const m of existingLocal) {
    await opts.door.execute("machines.retire", { machineId: m.machineId }, opts.auth);
  }

  const requestId = `local-runner-${opts.now()}-${randomBytes(4).toString("hex")}`;
  const reqPayload = {
    action: "enroll-local-runner" as const,
    token,
    ...(reqName ? { name: reqName } : {}),
    ...(normalizedDevices ? { devices: normalizedDevices } : {}),
    wall,
  };
  await writeAtomicFile(
    reqDir,
    `${requestId}.json`,
    requestId,
    `${JSON.stringify(reqPayload)}\n`,
    0o660,
    "local-runner request",
  );

  if (opts.dataDir) {
    await writeAtomicFile(
      opts.dataDir,
      "local-host-constraints.json",
      "local-host-constraints",
      `${JSON.stringify({ allowedDevices: normalizedDevices })}\n`,
      0o644,
      "local-host-constraints.json",
    );
  }

  return {
    queued: true,
    requestId,
    devices: normalizedDevices,
  };
}
