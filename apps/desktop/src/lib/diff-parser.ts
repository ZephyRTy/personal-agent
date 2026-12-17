export type DiffFileStatus = "A" | "M" | "D" | "R";

export interface InlineSegment {
  text: string;
  changed: boolean;
}

export interface DiffRow {
  type: "ctx" | "add" | "del";
  oldLine: number | null;
  newLine: number | null;
  content: string;
  segments?: InlineSegment[];
}

export interface DiffHunk {
  header: string;
  oldStart: number;
  newStart: number;
  rows: DiffRow[];
}

export interface DiffFile {
  filename: string;
  oldFilename?: string;
  status: DiffFileStatus;
  isBinary: boolean;
  added: number;
  removed: number;
  hunks: DiffHunk[];
}

export interface SplitDiffPair {
  left: DiffRow | null;
  right: DiffRow | null;
}

const MAX_INLINE_LEN = 400;
const MAX_LCS_LINES = 1200;

/**
 * Compute lightweight token/character inline diff highlights for a paired del/add line.
 * Uses prefix/suffix trimming + fine word-boundary tokenization for crisp readability.
 */
export function computeInlineSegments(
  oldText: string,
  newText: string
): { oldSegments: InlineSegment[]; newSegments: InlineSegment[] } {
  if (oldText === newText) {
    return {
      oldSegments: [{ text: oldText, changed: false }],
      newSegments: [{ text: newText, changed: false }],
    };
  }
  if (oldText.length > MAX_INLINE_LEN || newText.length > MAX_INLINE_LEN) {
    return {
      oldSegments: [{ text: oldText, changed: false }],
      newSegments: [{ text: newText, changed: false }],
    };
  }

  let prefix = 0;
  const minLen = Math.min(oldText.length, newText.length);
  while (prefix < minLen && oldText.charCodeAt(prefix) === newText.charCodeAt(prefix)) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    oldText.charCodeAt(oldText.length - 1 - suffix) === newText.charCodeAt(newText.length - 1 - suffix)
  ) {
    suffix++;
  }

  // If almost the entire line changed (>85%), skip noisy inline highlight so the whole line stays calm
  const commonRatio = (prefix + suffix) / Math.max(oldText.length, newText.length, 1);
  if (commonRatio < 0.15) {
    return {
      oldSegments: [{ text: oldText, changed: false }],
      newSegments: [{ text: newText, changed: false }],
    };
  }

  const build = (str: string): InlineSegment[] => {
    const segs: InlineSegment[] = [];
    const pre = str.slice(0, prefix);
    const mid = str.slice(prefix, str.length - suffix);
    const suf = suffix > 0 ? str.slice(str.length - suffix) : "";
    if (pre) segs.push({ text: pre, changed: false });
    if (mid) segs.push({ text: mid, changed: true });
    if (suf) segs.push({ text: suf, changed: false });
    return segs.length > 0 ? segs : [{ text: "", changed: false }];
  };

  return { oldSegments: build(oldText), newSegments: build(newText) };
}

/**
 * Enrich adjacent del/add blocks inside a hunk with inline diff segments.
 */
function annotateHunkInlineDiffs(rows: DiffRow[]): DiffRow[] {
  let i = 0;
  while (i < rows.length) {
    if (rows[i].type !== "del") {
      i++;
      continue;
    }
    const delStart = i;
    while (i < rows.length && rows[i].type === "del") i++;
    const addStart = i;
    while (i < rows.length && rows[i].type === "add") i++;
    const delCount = addStart - delStart;
    const addCount = i - addStart;
    const pairCount = Math.min(delCount, addCount);
    for (let k = 0; k < pairCount; k++) {
      const d = rows[delStart + k];
      const a = rows[addStart + k];
      const { oldSegments, newSegments } = computeInlineSegments(d.content, a.content);
      d.segments = oldSegments;
      a.segments = newSegments;
    }
  }
  return rows;
}

/**
 * Parse a standard git unified diff into structured DiffFile objects with exact old/new line numbers.
 */
export function parseUnifiedDiff(rawDiff: string): DiffFile[] {
  if (!rawDiff.trim()) return [];
  const chunks = rawDiff.split(/^diff --git /m).filter((c) => c.trim().length > 0);
  const files: DiffFile[] = [];

  for (const chunk of chunks) {
    const lines = chunk.replace(/\r\n/g, "\n").split("\n");
    const first = lines[0] ?? "";
    const headerMatch = first.match(/^a\/(.+?)\s+b\/(.+)$/);
    let oldFilename = headerMatch ? headerMatch[1].trim() : undefined;
    let filename = headerMatch ? headerMatch[2].trim() : first.trim();
    let status: DiffFileStatus = "M";
    let isBinary = false;
    let added = 0;
    let removed = 0;
    const hunks: DiffHunk[] = [];

    let currentHunk: DiffHunk | null = null;
    let oldLine = 0;
    let newLine = 0;

    for (let idx = 1; idx < lines.length; idx++) {
      const line = lines[idx];
      if (!currentHunk) {
        if (line.startsWith("new file mode")) {
          status = "A";
          continue;
        }
        if (line.startsWith("deleted file mode")) {
          status = "D";
          continue;
        }
        if (line.startsWith("rename from ")) {
          status = "R";
          oldFilename = line.slice("rename from ".length).trim();
          continue;
        }
        if (line.startsWith("rename to ")) {
          status = "R";
          filename = line.slice("rename to ".length).trim();
          continue;
        }
        if (line.startsWith("Binary files ") || line.startsWith("GIT binary patch")) {
          isBinary = true;
          continue;
        }
        if (line.startsWith("+++ b/")) {
          filename = line.slice("+++ b/".length).trim();
          continue;
        }
        if (line.startsWith("--- ") || line.startsWith("+++ ") || line.startsWith("index ") || line.startsWith("old mode") || line.startsWith("new mode") || line.startsWith("similarity index")) {
          continue;
        }
      }

      if (line.startsWith("@@")) {
        if (currentHunk) {
          annotateHunkInlineDiffs(currentHunk.rows);
          hunks.push(currentHunk);
        }
        const m = line.match(/^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@(.*)$/);
        oldLine = m ? Number(m[1]) : 1;
        newLine = m ? Number(m[2]) : 1;
        currentHunk = {
          header: line,
          oldStart: oldLine,
          newStart: newLine,
          rows: [],
        };
        continue;
      }

      if (!currentHunk) continue;
      if (line === "\\ No newline at end of file") continue;

      if (line.startsWith("+")) {
        added++;
        currentHunk.rows.push({
          type: "add",
          oldLine: null,
          newLine: newLine++,
          content: line.slice(1),
        });
      } else if (line.startsWith("-")) {
        removed++;
        currentHunk.rows.push({
          type: "del",
          oldLine: oldLine++,
          newLine: null,
          content: line.slice(1),
        });
      } else if (line.startsWith(" ")) {
        currentHunk.rows.push({
          type: "ctx",
          oldLine: oldLine++,
          newLine: newLine++,
          content: line.slice(1),
        });
      } else if (line === "" && idx === lines.length - 1) {
        // trailing split empty line
        continue;
      } else {
        currentHunk.rows.push({
          type: "ctx",
          oldLine: oldLine++,
          newLine: newLine++,
          content: line,
        });
      }
    }

    if (currentHunk) {
      annotateHunkInlineDiffs(currentHunk.rows);
      hunks.push(currentHunk);
    }

    files.push({
      filename,
      oldFilename: status === "R" ? oldFilename : undefined,
      status,
      isBinary,
      added,
      removed,
      hunks,
    });
  }

  return files;
}

/**
 * Build unified hunks from raw before/after strings (used for Direct Workspace mode edits).
 */
export function buildDirectDiffFiles(
  edits: Array<{ path: string; before: string | null; after: string }>
): DiffFile[] {
  return edits.map((edit) => {
    const isNew = edit.before === null;
    const oldLines = isNew ? [] : splitLines(edit.before ?? "");
    const newLines = splitLines(edit.after);

    if (isNew) {
      const rows: DiffRow[] = newLines.map((content, i) => ({
        type: "add",
        oldLine: null,
        newLine: i + 1,
        content,
      }));
      return {
        filename: edit.path,
        status: "A",
        isBinary: false,
        added: rows.length,
        removed: 0,
        hunks: rows.length
          ? [{ header: `@@ -0,0 +1,${rows.length} @@`, oldStart: 0, newStart: 1, rows }]
          : [],
      };
    }

    const rawOps = diffLineArrays(oldLines, newLines);
    let added = 0;
    let removed = 0;
    for (const op of rawOps) {
      if (op.type === "add") added++;
      else if (op.type === "del") removed++;
    }

    const hunks = groupOpsIntoHunks(rawOps, 3);
    for (const h of hunks) annotateHunkInlineDiffs(h.rows);

    return {
      filename: edit.path,
      status: "M",
      isBinary: false,
      added,
      removed,
      hunks,
    };
  });
}

function splitLines(text: string): string[] {
  if (!text) return [];
  return text.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
}

function diffLineArrays(a: string[], b: string[]): DiffRow[] {
  // Trim identical prefix & suffix to keep DP tiny
  let start = 0;
  const minLen = Math.min(a.length, b.length);
  while (start < minLen && a[start] === b[start]) start++;

  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }

  const rows: DiffRow[] = [];
  for (let i = 0; i < start; i++) {
    rows.push({ type: "ctx", oldLine: i + 1, newLine: i + 1, content: a[i] });
  }

  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);

  if (midA.length * midB.length > MAX_LCS_LINES * MAX_LCS_LINES) {
    // Fallback for huge files: show deletions then additions cleanly without blocking UI
    for (let i = 0; i < midA.length; i++) {
      rows.push({ type: "del", oldLine: start + i + 1, newLine: null, content: midA[i] });
    }
    for (let j = 0; j < midB.length; j++) {
      rows.push({ type: "add", oldLine: null, newLine: start + j + 1, content: midB[j] });
    }
  } else {
    const n = midA.length;
    const m = midB.length;
    const dp = new Int32Array((n + 1) * (m + 1));
    const stride = m + 1;
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        if (midA[i] === midB[j]) {
          dp[i * stride + j] = dp[(i + 1) * stride + (j + 1)] + 1;
        } else {
          const down = dp[(i + 1) * stride + j];
          const right = dp[i * stride + (j + 1)];
          dp[i * stride + j] = down >= right ? down : right;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && midA[i] === midB[j]) {
        rows.push({
          type: "ctx",
          oldLine: start + i + 1,
          newLine: start + j + 1,
          content: midA[i],
        });
        i++;
        j++;
      } else if (i < n && (j === m || dp[(i + 1) * stride + j] >= dp[i * stride + (j + 1)])) {
        rows.push({ type: "del", oldLine: start + i + 1, newLine: null, content: midA[i] });
        i++;
      } else {
        rows.push({ type: "add", oldLine: null, newLine: start + j + 1, content: midB[j] });
        j++;
      }
    }
  }

  for (let k = 0; k < a.length - endA; k++) {
    rows.push({
      type: "ctx",
      oldLine: endA + k + 1,
      newLine: endB + k + 1,
      content: a[endA + k],
    });
  }

  return rows;
}

function groupOpsIntoHunks(rows: DiffRow[], context: number): DiffHunk[] {
  const changeIndices: number[] = [];
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].type !== "ctx") changeIndices.push(i);
  }
  if (changeIndices.length === 0) return [];

  const ranges: Array<[number, number]> = [];
  for (const idx of changeIndices) {
    const lo = Math.max(0, idx - context);
    const hi = Math.min(rows.length - 1, idx + context);
    const prev = ranges[ranges.length - 1];
    if (prev && lo <= prev[1] + 1) {
      prev[1] = Math.max(prev[1], hi);
    } else {
      ranges.push([lo, hi]);
    }
  }

  return ranges.map(([lo, hi]) => {
    const slice = rows.slice(lo, hi + 1);
    const oldStart = slice.find((r) => r.oldLine !== null)?.oldLine ?? 1;
    const newStart = slice.find((r) => r.newLine !== null)?.newLine ?? 1;
    const oldCount = slice.filter((r) => r.type !== "add").length;
    const newCount = slice.filter((r) => r.type !== "del").length;
    return {
      header: `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`,
      oldStart,
      newStart,
      rows: slice,
    };
  });
}

/**
 * Convert a DiffHunk's sequential rows into aligned Split (side-by-side) pairs.
 */
export function buildSplitPairs(hunk: DiffHunk): SplitDiffPair[] {
  const pairs: SplitDiffPair[] = [];
  const rows = hunk.rows;
  let i = 0;
  while (i < rows.length) {
    const row = rows[i];
    if (row.type === "ctx") {
      pairs.push({ left: row, right: row });
      i++;
      continue;
    }
    if (row.type === "del") {
      const dels: DiffRow[] = [];
      const adds: DiffRow[] = [];
      while (i < rows.length && rows[i].type === "del") {
        dels.push(rows[i++]);
      }
      while (i < rows.length && rows[i].type === "add") {
        adds.push(rows[i++]);
      }
      const len = Math.max(dels.length, adds.length);
      for (let k = 0; k < len; k++) {
        pairs.push({ left: dels[k] ?? null, right: adds[k] ?? null });
      }
      continue;
    }
    pairs.push({ left: null, right: row });
    i++;
  }
  return pairs;
}
