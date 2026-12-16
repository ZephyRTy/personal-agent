import {
  checkout,
  manifest,
  executeCheck,
  collectScreenshots,
} from "../../packages/core/src/runtime/verification.ts";
import { writeArtifactAtomic } from "../../packages/core/src/utils/id.ts";
import { join } from "node:path";
import assert from "node:assert/strict";

const root = process.cwd();
const source = manifest(root);
const copy = checkout(source);
const out = join(root, ".acceptance", "verified-" + source.hash.slice(0, 12));
try {
  const result = await executeCheck(copy.dir, "npm run test:ui", AbortSignal.timeout(120000), () => {});
  writeArtifactAtomic(join(out, "output.log"), result.output);
  console.log("Evidence", out);
  assert.equal(result.exitCode, 0, result.output.slice(-500));
  assert.ok(result.stop.confirmed && !result.unavailable);
  const screenshots = collectScreenshots(copy.dir, result.output);
  assert.equal(screenshots.length, 5);
  for (const shot of screenshots) writeArtifactAtomic(join(out, shot.name + ".png"), shot.data);
  assert(!copy.changed());
  assert.equal(source.hash, manifest(root).hash);
  writeArtifactAtomic(join(out, "manifest.json"), JSON.stringify(source));
  console.log("PASS", source.hash);
} finally {
  copy.dispose();
}
