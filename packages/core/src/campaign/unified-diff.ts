type Op = Readonly<{ kind: "eq" | "del" | "add"; line: string }>;

const MAX_LCS_CELLS = 4_000_000;

function splitLines(src: string): string[] {
  if (!src) return [];
  const norm = src.replace(/\r\n/g, "\n");
  const lines = norm.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function computeOps(a: readonly string[], b: readonly string[]): Op[] {
  let pre = 0;
  const minLen = Math.min(a.length, b.length);
  while (pre < minLen && a[pre] === b[pre]) pre += 1;
  let suf = 0;
  while (suf < minLen - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf += 1;

  const midA = a.slice(pre, a.length - suf);
  const midB = b.slice(pre, b.length - suf);
  const ops: Op[] = [];
  for (let i = 0; i < pre; i += 1) ops.push({ kind: "eq", line: a[i] ?? "" });

  const n = midA.length;
  const m = midB.length;
  if (n === 0) {
    for (const line of midB) ops.push({ kind: "add", line });
  } else if (m === 0) {
    for (const line of midA) ops.push({ kind: "del", line });
  } else if (n * m > MAX_LCS_CELLS) {
    for (const line of midA) ops.push({ kind: "del", line });
    for (const line of midB) ops.push({ kind: "add", line });
  } else {
    const stride = m + 1;
    const dp = new Int32Array((n + 1) * stride);
    for (let i = n - 1; i >= 0; i -= 1) {
      const row = i * stride;
      const nextRow = (i + 1) * stride;
      for (let j = m - 1; j >= 0; j -= 1) {
        dp[row + j] =
          midA[i] === midB[j]
            ? (dp[nextRow + j + 1] ?? 0) + 1
            : Math.max(dp[nextRow + j] ?? 0, dp[row + j + 1] ?? 0);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (midA[i] === midB[j]) {
        ops.push({ kind: "eq", line: midA[i] ?? "" });
        i += 1;
        j += 1;
      } else if ((dp[(i + 1) * stride + j] ?? 0) >= (dp[i * stride + j + 1] ?? 0)) {
        ops.push({ kind: "del", line: midA[i] ?? "" });
        i += 1;
      } else {
        ops.push({ kind: "add", line: midB[j] ?? "" });
        j += 1;
      }
    }
    while (i < n) ops.push({ kind: "del", line: midA[i++] ?? "" });
    while (j < m) ops.push({ kind: "add", line: midB[j++] ?? "" });
  }

  for (let i = a.length - suf; i < a.length; i += 1) ops.push({ kind: "eq", line: a[i] ?? "" });
  return ops;
}

export function buildUnifiedDiff(
  beforeYaml: string,
  afterYaml: string,
  filename = "campaign.yaml",
  context = 3,
): string {
  if (beforeYaml === afterYaml) return "";
  const a = splitLines(beforeYaml);
  const b = splitLines(afterYaml);
  const ops = computeOps(a, b);
  if (ops.every((o) => o.kind === "eq")) return "";

  const ranges: Array<[number, number]> = [];
  for (let idx = 0; idx < ops.length; idx += 1) {
    if (ops[idx]?.kind === "eq") continue;
    const start = Math.max(0, idx - context);
    const end = Math.min(ops.length, idx + context + 1);
    const prev = ranges[ranges.length - 1];
    if (prev && start <= prev[1]) prev[1] = Math.max(prev[1], end);
    else ranges.push([start, end]);
  }

  const out: string[] = [`--- a/${filename}`, `+++ b/${filename}`];
  for (const [start, end] of ranges) {
    let oldLine = 1;
    let newLine = 1;
    for (let k = 0; k < start; k += 1) {
      const kind = ops[k]?.kind;
      if (kind !== "add") oldLine += 1;
      if (kind !== "del") newLine += 1;
    }
    let oldCount = 0;
    let newCount = 0;
    const body: string[] = [];
    for (let k = start; k < end; k += 1) {
      const op = ops[k];
      if (!op) continue;
      if (op.kind === "eq") {
        oldCount += 1;
        newCount += 1;
        body.push(` ${op.line}`);
      } else if (op.kind === "del") {
        oldCount += 1;
        body.push(`-${op.line}`);
      } else {
        newCount += 1;
        body.push(`+${op.line}`);
      }
    }
    const oldStart = oldCount === 0 ? oldLine - 1 : oldLine;
    const newStart = newCount === 0 ? newLine - 1 : newLine;
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`, ...body);
  }
  return `${out.join("\n")}\n`;
}
