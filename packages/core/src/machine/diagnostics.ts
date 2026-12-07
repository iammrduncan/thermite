const DEFAULT_EXCERPT_MAX_LEN = 4096;
const MAX_NORMALIZED_LINES = 64;
const MAX_NORMALIZED_LEN = 4096;

/**
 * Strips ANSI CSI/OSC/single-character escape sequences using a linear char-code pass
 * (avoids control-character regexes and guarantees O(n) runtime).
 */
export function stripAnsiEscapes(input: string): string {
  if (!input?.includes("\u001b")) return input;
  let out = "";
  let i = 0;
  const n = input.length;
  while (i < n) {
    const code = input.charCodeAt(i);
    if (code === 27) {
      const next = i + 1 < n ? input.charCodeAt(i + 1) : -1;
      if (next === 91) {
        // CSI: ESC [ ... <final byte 0x40..0x7E>
        i += 2;
        while (i < n) {
          const c = input.charCodeAt(i);
          i += 1;
          if (c >= 0x40 && c <= 0x7e) break;
        }
        continue;
      }
      if (next === 93) {
        // OSC: ESC ] ... (BEL or ST = ESC \)
        i += 2;
        while (i < n) {
          const c = input.charCodeAt(i);
          if (c === 7) {
            i += 1;
            break;
          }
          if (c === 27 && i + 1 < n && input.charCodeAt(i + 1) === 92) {
            i += 2;
            break;
          }
          i += 1;
        }
        continue;
      }
      // 2-byte escape sequence
      i += next >= 0 ? 2 : 1;
      continue;
    }
    out += input[i] ?? "";
    i += 1;
  }
  return out;
}

/**
 * Strips non-printable ASCII control characters while optionally preserving newlines and tabs.
 */
function stripControlChars(input: string, keepNewlines: boolean): string {
  let out = "";
  for (let i = 0; i < input.length; i += 1) {
    const c = input.charCodeAt(i);
    if (c === 13) {
      // Normalize CR / CRLF to LF when keeping newlines, else space
      if (keepNewlines) {
        out += "\n";
        if (i + 1 < input.length && input.charCodeAt(i + 1) === 10) i += 1;
      } else {
        out += " ";
      }
      continue;
    }
    if (c === 10) {
      out += keepNewlines ? "\n" : " ";
      continue;
    }
    if (c === 9) {
      out += keepNewlines ? "\t" : " ";
      continue;
    }
    if (c < 32 || c === 127) continue;
    out += input[i] ?? "";
  }
  return out;
}

/**
 * Scrubs secret-shaped tokens, credentials, and auth headers without altering line structure.
 */
export function scrubDiagnosticSecrets(raw: string): string {
  return raw
    .replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
    .replace(
      /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|authorization|x-api-key|token|secret|password)\s*[:=]\s*["']?[^\s"',;]+/gi,
      "$1=[redacted]",
    )
    .replace(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]*)?/g, "[redacted]")
    .replace(
      /\b(?:sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{10,}|xox[bp]-[A-Za-z0-9-]{8,}|AKIA[0-9A-Z]{16}|thm_(?:tok|git|ml|join)_[A-Za-z0-9._-]+)\b/g,
      "[redacted]",
    )
    .replace(/(https?:\/\/)[^/\s@]+@/gi, "$1[redacted]@");
}

/**
 * Newline-preserving diagnostic scrubber for multi-line step excerpts.
 * Strips ANSI escapes and control characters, redacts secret patterns, keeps line breaks,
 * and bounds output to `maxLen` characters (default 4096).
 */
export function sanitizeJobExcerpt(raw: string, maxLen = DEFAULT_EXCERPT_MAX_LEN): string {
  if (typeof raw !== "string" || raw.length === 0) return "";
  const noAnsi = stripAnsiEscapes(raw);
  const noCtrl = stripControlChars(noAnsi, true);
  const scrubbed = scrubDiagnosticSecrets(noCtrl);
  const cleaned = scrubbed
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/g, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (!cleaned) return "";
  const lim = Math.max(16, Math.trunc(maxLen));
  if (cleaned.length <= lim) return cleaned;
  return `${cleaned.slice(0, lim - 1).trimEnd()}…`;
}

const STREAM_HEADER_RE = /^(?:---+\s*(?:stderr|stdout)\s*---+|\[\s*(?:stderr|stdout)\s*\])$/i;
const OMITTED_MARKER_RE = /^…\s*\d+\s+bytes?\s+omitted\s*…$/i;
const PARALLEL_PROGRESS_PREFIX_RE =
  /^(?:\[\s*\d+\s*\/\s*\d+\s*\]|\[\s*\d+(?:\.\d+)?%\s*\]|\(\s*\d+\s*\/\s*\d+\s*\))\s*/;
const PURE_PROGRESS_LINE_RE =
  /^(?:Building\s+(?:C|CXX|CUDA|OBJ|Rust|Go)|Compiling\s+|Linking\s+|Scanning dependencies|Consolidate compiler|Built target\s+|Creating library|Finished\s+(?:dev|release|test)\s+profile|Downloading\s+|Fresh\s+)/i;

const ERROR_LINE_RE =
  /(?:\b(?:fatal\s+error|error|ptxas\s+(?:fatal|error)|nvcc\s+fatal|cmake\s+error|undefined\s+reference|unresolved\s+external|multiple\s+definition|assertion(?:error)?|exception|traceback|panic|segmentation\s+fault|sigsegv|sigabrt|syntaxerror|typeerror|referenceerror|importerror|modulenotfounderror|cannot\s+find|no\s+such\s+file|permission\s+denied|out\s+of\s+memory|oom|failed|fail)\b(?:\s*[:([\]]|\s+)|error\[[A-Za-z0-9]+\]:|\bTS\d{4,5}:|\bld:\s|\bcollect2:\s|^not\s+ok\s+\d+)/i;

const GENERIC_WRAPPER_ERROR_RE =
  /^(?:ninja:\s*build\s+stopped:|make(?:\[\d+\])?:\s*\*\*\*|scons:\s*building\s+terminated|error:\s*could\s+not\s+compile|command\s+failed\s+with\s+exit\s+code|exit\s+status\s+\d+)/i;

function canonicalizeDiagnosticLine(rawLine: string): string {
  let line = rawLine.trim();
  if (!line) return "";
  if (STREAM_HEADER_RE.test(line) || OMITTED_MARKER_RE.test(line)) return "";

  // Strip optional stream tags like `[stderr]` or `stderr:` at line start
  line = line.replace(/^\[(?:stderr|stdout)\]\s*/i, "");

  // Strip ISO-8601 timestamps and bracketed/leading clock timestamps
  line = line
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/g, "<ts>")
    .replace(/\[?\b\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?\b\]?/g, "<ts>")
    .replace(/\b\d{4}\/\d{2}\/\d{2}\s+\d{2}:\d{2}:\d{2}\b/g, "<ts>");

  // Strip PID / TID tokens and bracketed numeric process IDs (e.g. `[pid=1234]`, `pid 1234`, `[12345]`)
  line = line
    .replace(/\[?\b(?:pid|tid)\s*[:= ]\s*\d+\b\]?/gi, "<pid>")
    .replace(/\bprocess\s+\d+\b/gi, "process <pid>")
    .replace(/\/proc\/\d+\b/g, "/proc/<pid>")
    .replace(/(?:^|\s)\[\d{3,7}\](?=\s|:|$)/g, " <pid>");

  // Strip leading parallel build progress prefixes (`[12/400]`, `[ 42%]`, `(3/10)`) repeatedly
  let prev = "";
  while (line !== prev) {
    prev = line;
    line = line
      .replace(/^(?:<ts>|<pid>)\s*[:-]?\s*/g, "")
      .replace(PARALLEL_PROGRESS_PREFIX_RE, "")
      .trim();
  }
  if (!line) return "";

  // Normalize make sub-job nesting `make[2]:` -> `make:`
  line = line.replace(/^make\[\d+\]:/i, "make:");

  // Normalize temp / jobDir paths and volatile slugs/UUIDs/addresses/timings
  line = line
    .replace(/(?:\/private)?\/(?:var\/)?tmp\/[^/\s:'")]+/gi, "<tmp>")
    .replace(/(?:\/[^/\s:'")]+)*\/jobs\/[^/\s:'")]+/gi, "<jobdir>")
    .replace(/\bthermite-job-[A-Za-z0-9._-]+/gi, "<job>")
    .replace(/\b(?:job|run|att|tmp|work)[-_][0-9a-f]{6,}\b/gi, "<id>")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<uuid>")
    .replace(/(?<=\/)[0-9a-f]{8,}(?=\/|$)/gi, "<id>")
    .replace(/\.tmp\.[A-Za-z0-9._-]+/gi, ".tmp")
    .replace(/\b0x[0-9a-f]{6,}\b/gi, "<addr>")
    .replace(/\(\s*\d+(?:\.\d+)?\s*(?:ms|s|sec|secs|seconds)\s*\)/gi, "")
    .replace(/\b(?:in|took)\s+\d+(?:\.\d+)?\s*(?:ms|s|sec|secs|seconds)\b/gi, "")
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|s)\b(?=\s*$)/gi, "");

  // Collapse placeholder noise & internal whitespace
  line = line
    .replace(/(?:<ts>|<pid>)\s*/g, "")
    .replace(/\s+/g, " ")
    .trim();

  return line;
}

/**
 * Pure Sans-I/O diagnostic normalizer for deterministic `errorHash` computation.
 * Strips ANSI escapes, timestamps, PIDs, temp/jobDir paths, hex job slugs, and parallel
 * build progress prefixes (`[12/400]`, `[42%]`), extracts and canonicalizes compiler/test
 * error lines, deduplicates, and sorts them deterministically so parallel build reordering
 * and volatile runtime noise map to the exact same canonical string.
 */
export function normalizeDiagnosticForHash(text: string): string {
  if (typeof text !== "string" || text.length === 0) return "";
  const scrubbed = scrubDiagnosticSecrets(stripControlChars(stripAnsiEscapes(text), true));
  const rawLines = scrubbed.split("\n");

  const specificErrors = new Set<string>();
  const genericErrors = new Set<string>();
  const nonProgressLines = new Set<string>();
  const allCanonical = new Set<string>();

  for (const rawLine of rawLines) {
    const canon = canonicalizeDiagnosticLine(rawLine);
    if (!canon) continue;
    allCanonical.add(canon);
    if (ERROR_LINE_RE.test(canon)) {
      if (GENERIC_WRAPPER_ERROR_RE.test(canon)) {
        genericErrors.add(canon);
      } else {
        specificErrors.add(canon);
      }
    } else if (!PURE_PROGRESS_LINE_RE.test(canon)) {
      nonProgressLines.add(canon);
    }
  }

  let selected: string[];
  if (specificErrors.size > 0) {
    selected = [...specificErrors];
  } else if (genericErrors.size > 0) {
    selected = [...genericErrors];
  } else if (nonProgressLines.size > 0) {
    selected = [...nonProgressLines];
  } else {
    selected = [...allCanonical];
  }

  selected.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const joined = selected.slice(0, MAX_NORMALIZED_LINES).join("\n");
  return joined.length > MAX_NORMALIZED_LEN ? joined.slice(0, MAX_NORMALIZED_LEN) : joined;
}
