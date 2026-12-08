import { type ChildProcess, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { ThermiteError } from "@thermite/core/errors";
import { type AgentExtensionTool, MAX_EXTENSION_TOOL_OUTPUT_BYTES } from "@thermite/core/plugin";
import {
  capAndScrubMcpOutput,
  computeToolsSchemaHash,
  isMcpToolWriteOrDestructive,
  normalizeDiscoveredMcpTools,
} from "./mcp-client.ts";
import {
  computeApprovalTargetHash,
  type DiscoveredMcpTool,
  type SkillsMcpEntryRecord,
} from "./store.ts";

/** Strict minimal environment allowlist passed to `stdio_mcp` subprocesses (all secrets scrubbed). */
export const STDIO_ENV_ALLOWLIST = [
  "PATH",
  "HOME",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "TERM",
  "NODE_ENV",
] as const;

export const MAX_STDIO_ARGS = 32;
export const MAX_STDIO_ARG_CHARS = 2048;
export const MAX_STDIO_STDOUT_LINE_BYTES = 256 * 1024;
export const MAX_STDIO_STDERR_BYTES = 16 * 1024;
export const DEFAULT_STDIO_CALL_TIMEOUT_MS = 15_000;
export const DEFAULT_STDIO_IDLE_TIMEOUT_MS = 60_000;
export const DEFAULT_STDIO_KILL_GRACE_MS = 1_000;

export type StdioMcpRunnerOptions = Readonly<{
  signal?: AbortSignal;
  sourceEnv?: NodeJS.ProcessEnv;
  callTimeoutMs?: number;
  idleTimeoutMs?: number;
  killGraceMs?: number;
}>;

export type StdioMcpRunner = ReturnType<typeof createStdioMcpRunner>;

export type BuildStdioMcpToolsOptions = Readonly<{
  runner: StdioMcpRunner;
  getLiveEntry: (id: string) => Promise<SkillsMcpEntryRecord | null>;
}>;

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** Validates an explicit `argv` array for `shell: false` execution. */
export function validateStdioCommand(argv: unknown): readonly string[] {
  if (!Array.isArray(argv) || argv.length === 0) {
    throw new ThermiteError(
      "VALIDATION_ERROR",
      "stdio_mcp command must be a non-empty argv array.",
    );
  }
  if (argv.length > MAX_STDIO_ARGS) {
    throw new ThermiteError(
      "VALIDATION_ERROR",
      `stdio_mcp command exceeds maximum of ${MAX_STDIO_ARGS} arguments.`,
    );
  }
  const out: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    if (typeof raw !== "string") {
      throw new ThermiteError("VALIDATION_ERROR", `stdio_mcp argv[${i}] must be a string.`);
    }
    if (raw.length > MAX_STDIO_ARG_CHARS) {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        `stdio_mcp argv[${i}] exceeds ${MAX_STDIO_ARG_CHARS} characters.`,
      );
    }
    if (raw.includes("\0") || hasControlChars(raw)) {
      throw new ThermiteError(
        "VALIDATION_ERROR",
        `stdio_mcp argv[${i}] contains forbidden NUL or control characters.`,
      );
    }
    if (i === 0 && raw.trim().length === 0) {
      throw new ThermiteError("VALIDATION_ERROR", "stdio_mcp executable path must be non-empty.");
    }
    out.push(raw);
  }
  return Object.freeze(out);
}

/**
 * Builds a minimal scrubbed environment containing strictly `STDIO_ENV_ALLOWLIST`.
 * Explicitly omits `DATABASE_URL`, `THERMITE_SECRET_KEY`, `NATS_*`, and all provider keys.
 */
export function buildSanitizedStdioEnv(
  sourceEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const key of STDIO_ENV_ALLOWLIST) {
    const val = sourceEnv[key];
    if (typeof val === "string" && val.length > 0) {
      clean[key] = val;
    }
  }
  return clean;
}

function isPidDeadOrZombie(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "ESRCH";
  }
  // Container PID-1 reaping resilience: zombies still answer kill(pid, 0) on Linux.
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const closeParen = stat.lastIndexOf(")");
    const state = closeParen >= 0 ? stat.slice(closeParen + 2, closeParen + 3) : "";
    return state === "Z" || state === "X";
  } catch {
    return false;
  }
}

function signalProcessGroup(pid: number, sig: NodeJS.Signals): void {
  try {
    process.kill(-pid, sig);
    return;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ESRCH") return;
  }
  try {
    process.kill(pid, sig);
  } catch {
    // Process already exited.
  }
}

/**
 * Terminates a detached child's entire process group (`-pgid`) with `SIGTERM` followed by
 * `SIGKILL` after `graceMs`.
 */
export async function killProcessGroup(
  pid: number | undefined,
  graceMs = DEFAULT_STDIO_KILL_GRACE_MS,
): Promise<void> {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return;
  signalProcessGroup(pid, "SIGTERM");
  const deadline = Date.now() + Math.max(25, graceMs);
  while (Date.now() < deadline) {
    if (isPidDeadOrZombie(pid)) return;
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, 25);
      t.unref();
    });
  }
  if (!isPidDeadOrZombie(pid)) {
    signalProcessGroup(pid, "SIGKILL");
  }
}

type PendingRpc = {
  resolve: (val: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

type PooledStdioProc = {
  key: string;
  child: ChildProcess;
  nextId: number;
  pending: Map<number, PendingRpc>;
  stdoutBuf: string;
  stdoutBytes: number;
  stderrBuf: string;
  idleTimer: ReturnType<typeof setTimeout> | null;
  closed: boolean;
  killPromise: Promise<void> | null;
};

/**
 * Hardened `stdio_mcp` JSON-RPC 2.0 runner:
 * - Strictly `shell: false` and `detached: true`
 * - Minimal env allowlist (`STDIO_ENV_ALLOWLIST`)
 * - `-pgid` `SIGTERM` -> `SIGKILL` process-group termination
 * - `60 KiB` UTF-8 output cap + stdout flood kill guard
 * - Idle timeout + automatic teardown on `t.signal` abort
 */
export function createStdioMcpRunner(opts: StdioMcpRunnerOptions = {}) {
  const callTimeoutMs = Math.max(
    100,
    Math.floor(opts.callTimeoutMs ?? DEFAULT_STDIO_CALL_TIMEOUT_MS),
  );
  const idleTimeoutMs = Math.max(
    50,
    Math.floor(opts.idleTimeoutMs ?? DEFAULT_STDIO_IDLE_TIMEOUT_MS),
  );
  const killGraceMs = Math.max(25, Math.floor(opts.killGraceMs ?? DEFAULT_STDIO_KILL_GRACE_MS));
  const pool = new Map<string, PooledStdioProc>();
  let disposed = false;

  const failPending = (proc: PooledStdioProc, err: Error) => {
    for (const [, p] of proc.pending) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    proc.pending.clear();
  };

  const teardownProc = (proc: PooledStdioProc, reason: string): Promise<void> => {
    if (proc.idleTimer) {
      clearTimeout(proc.idleTimer);
      proc.idleTimer = null;
    }
    pool.delete(proc.key);
    proc.closed = true;
    failPending(proc, new ThermiteError("CONFLICT", reason));
    if (!proc.killPromise) {
      proc.killPromise = killProcessGroup(proc.child.pid, killGraceMs);
    }
    return proc.killPromise;
  };

  const resetIdleTimer = (proc: PooledStdioProc) => {
    if (proc.idleTimer) {
      clearTimeout(proc.idleTimer);
      proc.idleTimer = null;
    }
    if (proc.closed || proc.pending.size > 0) return;
    proc.idleTimer = setTimeout(() => {
      void teardownProc(proc, "stdio_mcp subprocess idle timeout.");
    }, idleTimeoutMs);
    proc.idleTimer.unref();
  };

  const spawnProc = (key: string, argv: readonly string[]): PooledStdioProc => {
    const cmd = argv[0] ?? "";
    const args = argv.slice(1);
    const child = spawn(cmd, args, {
      shell: false,
      detached: true,
      env: buildSanitizedStdioEnv(opts.sourceEnv),
      stdio: ["pipe", "pipe", "pipe"],
    });

    const proc: PooledStdioProc = {
      key,
      child,
      nextId: 1,
      pending: new Map(),
      stdoutBuf: "",
      stdoutBytes: 0,
      stderrBuf: "",
      idleTimer: null,
      closed: false,
      killPromise: null,
    };

    const handleLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg: unknown;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (!msg || typeof msg !== "object" || Array.isArray(msg)) return;
      const rec = msg as Record<string, unknown>;
      const id = typeof rec.id === "number" ? rec.id : -1;
      const req = proc.pending.get(id);
      if (!req) return;
      proc.pending.delete(id);
      clearTimeout(req.timer);
      if (rec.error && typeof rec.error === "object") {
        const errMsg =
          typeof (rec.error as Record<string, unknown>).message === "string"
            ? String((rec.error as Record<string, unknown>).message)
            : "stdio_mcp JSON-RPC error.";
        req.reject(new ThermiteError("INTERNAL", errMsg));
      } else {
        const resVal = rec.result;
        req.resolve(
          resVal && typeof resVal === "object" && !Array.isArray(resVal)
            ? (resVal as Record<string, unknown>)
            : { value: resVal ?? null },
        );
      }
      resetIdleTimer(proc);
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      if (proc.closed) return;
      proc.stdoutBytes += chunk.byteLength;
      if (proc.stdoutBytes > MAX_STDIO_STDOUT_LINE_BYTES) {
        void teardownProc(
          proc,
          `stdio_mcp stdout exceeded ${MAX_STDIO_STDOUT_LINE_BYTES} byte safety cap.`,
        );
        return;
      }
      proc.stdoutBuf += chunk.toString("utf8");
      let nl = proc.stdoutBuf.indexOf("\n");
      while (nl >= 0) {
        const line = proc.stdoutBuf.slice(0, nl);
        proc.stdoutBuf = proc.stdoutBuf.slice(nl + 1);
        proc.stdoutBytes = Buffer.byteLength(proc.stdoutBuf, "utf8");
        handleLine(line);
        nl = proc.stdoutBuf.indexOf("\n");
      }
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      if (proc.stderrBuf.length >= MAX_STDIO_STDERR_BYTES) return;
      proc.stderrBuf += chunk
        .toString("utf8")
        .slice(0, MAX_STDIO_STDERR_BYTES - proc.stderrBuf.length);
    });

    child.on("error", (err) => {
      void teardownProc(proc, `stdio_mcp spawn error: ${err.message}`);
    });

    child.on("exit", (code, sig) => {
      if (!proc.closed) {
        void teardownProc(
          proc,
          `stdio_mcp subprocess exited unexpectedly (code=${String(code)}, signal=${String(sig)}).`,
        );
      }
    });

    pool.set(key, proc);
    return proc;
  };

  async function sendRpc(
    key: string,
    rawArgv: readonly string[],
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    if (disposed || opts.signal?.aborted) {
      throw new ThermiteError("CONFLICT", "stdio_mcp runner is shut down.");
    }
    if (signal?.aborted) {
      throw new ThermiteError("CONFLICT", `stdio_mcp "${method}" aborted.`);
    }
    const argv = validateStdioCommand(rawArgv);
    const poolKey = `${key}\0${JSON.stringify(argv)}`;
    let proc = pool.get(poolKey);
    if (!proc || proc.closed || proc.child.killed || proc.child.exitCode !== null) {
      proc = spawnProc(poolKey, argv);
    }
    if (proc.idleTimer) {
      clearTimeout(proc.idleTimer);
      proc.idleTimer = null;
    }

    const id = proc.nextId++;
    const payload = `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`;

    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const onCallerAbort = () => {
        proc.pending.delete(id);
        clearTimeout(timer);
        void teardownProc(proc, `stdio_mcp "${method}" aborted by caller.`);
        reject(new ThermiteError("CONFLICT", `stdio_mcp "${method}" aborted.`));
      };
      const cleanupAbort = () => {
        signal?.removeEventListener("abort", onCallerAbort);
      };
      const timer = setTimeout(() => {
        proc.pending.delete(id);
        cleanupAbort();
        void teardownProc(proc, `stdio_mcp "${method}" timed out after ${callTimeoutMs}ms.`);
        reject(
          new ThermiteError(
            "CONFLICT",
            `stdio_mcp "${method}" timed out after ${callTimeoutMs}ms.`,
          ),
        );
      }, callTimeoutMs);
      timer.unref();

      signal?.addEventListener("abort", onCallerAbort, { once: true });

      proc.pending.set(id, {
        resolve: (val) => {
          cleanupAbort();
          resolve(val);
        },
        reject: (err) => {
          cleanupAbort();
          reject(err);
        },
        timer,
      });

      if (!proc.child.stdin || proc.child.stdin.destroyed) {
        proc.pending.delete(id);
        clearTimeout(timer);
        cleanupAbort();
        reject(new ThermiteError("INTERNAL", "stdio_mcp stdin is not writable."));
        return;
      }
      proc.child.stdin.write(payload, "utf8", (err) => {
        if (err) {
          proc.pending.delete(id);
          clearTimeout(timer);
          cleanupAbort();
          void teardownProc(proc, `stdio_mcp stdin write error: ${err.message}`);
          reject(new ThermiteError("INTERNAL", `stdio_mcp stdin write error: ${err.message}`));
        }
      });
    });
  }

  async function listTools(
    entryKey: string,
    argv: readonly string[],
    signal?: AbortSignal,
  ): Promise<Readonly<{ tools: readonly DiscoveredMcpTool[]; toolsSchemaHash: string }>> {
    const res = await sendRpc(entryKey, argv, "tools/list", {}, signal);
    const tools = normalizeDiscoveredMcpTools(res.tools);
    const toolsSchemaHash = computeToolsSchemaHash(tools);
    return Object.freeze({ tools, toolsSchemaHash });
  }

  async function callTool(
    entryKey: string,
    argv: readonly string[],
    toolName: string,
    args: unknown,
    signal?: AbortSignal,
  ): Promise<string> {
    const argObj =
      args && typeof args === "object" && !Array.isArray(args)
        ? (args as Record<string, unknown>)
        : {};
    const res = await sendRpc(
      entryKey,
      argv,
      "tools/call",
      { name: toolName, arguments: argObj },
      signal,
    );
    return capAndScrubMcpOutput(res, MAX_EXTENSION_TOOL_OUTPUT_BYTES);
  }

  async function dispose(): Promise<void> {
    disposed = true;
    const active = [...pool.values()];
    await Promise.all(active.map((proc) => teardownProc(proc, "Plugin unloaded.")));
  }

  const onHostAbort = () => {
    void dispose();
  };
  if (opts.signal?.aborted) {
    disposed = true;
  } else {
    opts.signal?.addEventListener("abort", onHostAbort, { once: true });
  }

  return {
    listTools,
    callTool,
    dispose: async () => {
      opts.signal?.removeEventListener("abort", onHostAbort);
      await dispose();
    },
    activeProcessCount: () => pool.size,
  };
}

/**
 * Builds Core `AgentExtensionTool[]` for a `stdio_mcp` entry.
 * Enforces per-tool strict allowlist in BOTH `getTools()` AND `tool.execute()` fail-closed!
 */
export function buildStdioMcpExtensionTools(
  entry: SkillsMcpEntryRecord,
  opts: BuildStdioMcpToolsOptions,
): readonly AgentExtensionTool[] {
  if (!entry.enabled || entry.kind !== "stdio_mcp" || entry.command.length === 0) return [];
  const allowSet = new Set(entry.enabledTools);
  if (allowSet.size === 0) return [];

  const targetHash = computeApprovalTargetHash(entry);
  const permittedTools = entry.discoveredTools.filter(
    (t) => allowSet.has(t.name) && !isMcpToolWriteOrDestructive(t),
  );
  const allowedNames = permittedTools.map((t) => t.name);
  if (allowedNames.length === 0) return [];

  return permittedTools.map((tool) => ({
    name: tool.name,
    description: tool.description || `Read-only stdio MCP tool "${tool.name}" on "${entry.name}".`,
    inputSchema: { ...tool.inputSchema },
    idempotent: true,
    writes: false as const,
    readOnly: true as const,
    destructive: false as const,
    transport: "stdio_mcp" as const,
    usesSecrets: false,
    approvalEntryId: entry.id,
    approvalTargetHash: targetHash,
    allowedToolNames: allowedNames,
    async execute(input, execCtx) {
      if (execCtx.signal.aborted) {
        throw new ThermiteError("CONFLICT", `stdio_mcp tool "${tool.name}" aborted.`);
      }
      const live = await opts.getLiveEntry(entry.id);
      if (!live?.enabled || live.kind !== "stdio_mcp") {
        throw new ThermiteError(
          "FORBIDDEN",
          `stdio_mcp server "${entry.name}" is disabled or no longer installed.`,
        );
      }
      const liveTool = live.discoveredTools.find((t) => t.name === tool.name);
      if (
        !liveTool ||
        !live.enabledTools.includes(tool.name) ||
        isMcpToolWriteOrDestructive(liveTool)
      ) {
        throw new ThermiteError(
          "FORBIDDEN",
          `stdio_mcp tool "${tool.name}" is not in the active read-only allowlist.`,
        );
      }
      return opts.runner.callTool(live.id, live.command, tool.name, input, execCtx.signal);
    },
  }));
}
