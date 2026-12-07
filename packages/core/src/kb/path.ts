export const MAX_KB_PATH_LEN = 512 as const;
export const ATTEMPT_LOG_PREFIX = "attempt-log" as const;

export type KbPathValidationResult = Readonly<
  { ok: true; path: string } | { ok: false; error: string }
>;

const hasControlChar = (s: string): boolean => {
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code < 32 || code === 127) return true;
  }
  return false;
};

export function validateKbPath(
  raw: string,
  opts?: Readonly<{ allowEmpty?: boolean }>,
): KbPathValidationResult {
  if (typeof raw !== "string") return { ok: false, error: "KB path must be a string." };
  if (raw.length === 0) {
    return opts?.allowEmpty
      ? { ok: true, path: "" }
      : { ok: false, error: "KB path cannot be empty." };
  }
  if (raw.length > MAX_KB_PATH_LEN) {
    return { ok: false, error: `KB path exceeds ${MAX_KB_PATH_LEN} characters.` };
  }
  if (raw.includes("\0") || hasControlChar(raw)) {
    return { ok: false, error: "KB path contains forbidden control characters." };
  }
  if (raw.includes("\\")) return { ok: false, error: "KB path must use POSIX '/' separators." };
  if (raw.startsWith("/")) return { ok: false, error: "KB path must not start with '/'." };
  if (raw.endsWith("/")) return { ok: false, error: "KB path must not end with '/'." };
  for (const seg of raw.split("/")) {
    if (!seg || seg === "." || seg === "..") {
      return { ok: false, error: `KB path contains invalid segment "${seg}".` };
    }
  }
  return { ok: true, path: raw };
}

export function normalizeKbPath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("/")) throw new Error("KB path must not start with '/'.");
  const collapsed = trimmed.replace(/\/{2,}/g, "/").replace(/\/+$/, "");
  const check = validateKbPath(collapsed, { allowEmpty: true });
  if (!check.ok) throw new Error(check.error);
  return check.path;
}

export function parentKbPath(path: string): string {
  const norm = normalizeKbPath(path);
  const idx = norm.lastIndexOf("/");
  return idx <= 0 ? "" : norm.slice(0, idx);
}

export function isAttemptLogPath(path: string): boolean {
  const cleaned = path
    .trim()
    .replace(/\/{2,}/g, "/")
    .replace(/\/+$/, "")
    .toLowerCase();
  return cleaned === ATTEMPT_LOG_PREFIX || cleaned.startsWith(`${ATTEMPT_LOG_PREFIX}/`);
}

export function listAncestorPaths(path: string): string[] {
  const norm = normalizeKbPath(path);
  if (!norm) return [];
  const segs = norm.split("/");
  const out: string[] = [];
  for (let i = 1; i < segs.length; i += 1) {
    out.push(segs.slice(0, i).join("/"));
  }
  return out;
}
