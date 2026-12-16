// From the repository root: node docs/audit/m2-batch.mjs
// Run every group even if another fails. Requires local loopback access.
import {spawnSync} from "node:child_process";
import {existsSync} from "node:fs";
if (!existsSync("packages/core/src/runtime/engine.ts")) throw new Error("Run from the repository root");
const groups = [
  ["diff", "git", "diff", "--check", "HEAD"],
  ["types", "npm", "run", "typecheck"],
  ["desktop", "npm", "run", "build:desktop"],
  ["workspace", "npm", "test"],
  ["prior", process.execPath, "--test", "docs/audit/m2-recheck.mjs", "docs/audit/m2-recheck-2.mjs"],
  ["selection", process.execPath, "--test", "docs/audit/m2-recheck-3.mjs"],
  ["coverage", process.execPath, "--test", "docs/audit/m2-coverage.mjs"],
  ["index", process.execPath, "--test", "docs/audit/m2-index-preservation.mjs"],
  ["reconnect", process.execPath, "--test", "docs/audit/m2-reconnect.mjs"]
];
if (process.argv.includes("--acceptance")) {
  groups.push(["fixture", "npm", "run", "acceptance"]);
  if (process.argv.includes("--live")) groups.push(["live", "npm", "run", "acceptance:live"]);
}
const summary = [];
for (const [group,command,...args] of groups) {
  console.log("\n>>>",group);
  const result = spawnSync(command,args,{stdio:"inherit"});
  if(result.error)console.error(result.error.message);
  summary.push([group,result.status===0?"PASS":"FAIL"]);
  if(result.status!==0)process.exitCode=1;
}
console.table(Object.fromEntries(summary));
