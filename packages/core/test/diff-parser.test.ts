import assert from "node:assert/strict";
import test from "node:test";
import {
  buildDirectDiffFiles,
  buildSplitPairs,
  computeInlineSegments,
  parseUnifiedDiff,
} from "../../../apps/desktop/src/lib/diff-parser.ts";

test("parseUnifiedDiff extracts statuses, exact old/new line numbers, and inline highlights", () => {
  const raw = [
    "diff --git a/src/app.ts b/src/app.ts",
    "index 1111111..2222222 100644",
    "--- a/src/app.ts",
    "+++ b/src/app.ts",
    "@@ -10,3 +10,4 @@ function run()",
    " const a = 1;",
    "-const msg = 'hello';",
    "+const msg = 'hello world';",
    "+console.log(msg);",
    " return a;",
    "diff --git a/new.txt b/new.txt",
    "new file mode 100644",
    "--- /dev/null",
    "+++ b/new.txt",
    "@@ -0,0 +1,2 @@",
    "+line1",
    "+line2",
  ].join("\n");

  const files = parseUnifiedDiff(raw);
  assert.equal(files.length, 2);

  assert.equal(files[0].filename, "src/app.ts");
  assert.equal(files[0].status, "M");
  assert.equal(files[0].added, 2);
  assert.equal(files[0].removed, 1);

  const rows = files[0].hunks[0].rows;
  assert.equal(rows[0].oldLine, 10);
  assert.equal(rows[0].newLine, 10);
  assert.equal(rows[1].type, "del");
  assert.equal(rows[1].oldLine, 11);
  assert.equal(rows[1].newLine, null);
  assert.equal(rows[2].type, "add");
  assert.equal(rows[2].oldLine, null);
  assert.equal(rows[2].newLine, 11);
  // Inline diff should highlight only the inserted " world"
  assert.ok(rows[2].segments?.some((s) => s.changed && s.text.includes("world")));

  const split = buildSplitPairs(files[0].hunks[0]);
  assert.equal(split.length, 4);
  assert.equal(split[1].left?.type, "del");
  assert.equal(split[1].right?.type, "add");
  assert.equal(split[2].left, null);
  assert.equal(split[2].right?.content, "console.log(msg);");

  assert.equal(files[1].filename, "new.txt");
  assert.equal(files[1].status, "A");
  assert.equal(files[1].added, 2);
});

test("buildDirectDiffFiles computes hunks with context and handles brand-new files", () => {
  const files = buildDirectDiffFiles([
    { path: "a.txt", before: "1\n2\n3\n4\n5\n", after: "1\n2\n3-changed\n4\n5\n" },
    { path: "b.txt", before: null, after: "alpha\nbeta\n" },
  ]);

  assert.equal(files.length, 2);
  assert.equal(files[0].status, "M");
  assert.equal(files[0].added, 1);
  assert.equal(files[0].removed, 1);
  assert.equal(files[0].hunks.length, 1);

  assert.equal(files[1].status, "A");
  assert.equal(files[1].added, 2);
  assert.equal(files[1].hunks[0].rows[1].newLine, 2);
});

test("computeInlineSegments trims shared prefix/suffix cleanly", () => {
  const { oldSegments, newSegments } = computeInlineSegments("const port = 4789;", "const port = 5173;");
  assert.deepEqual(
    oldSegments.filter((s) => s.changed).map((s) => s.text),
    ["4789"]
  );
  assert.deepEqual(
    newSegments.filter((s) => s.changed).map((s) => s.text),
    ["5173"]
  );
});
