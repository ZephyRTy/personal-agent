// Run this external renderer against either checkout, without modifying its code.
import { registerHooks } from "node:module";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import assert from "node:assert/strict";
import ts from "typescript";
const file = pathToFileURL(resolve(process.argv[2] ?? ".", "apps/desktop/src/components/QualityPanel.tsx"));
const hooks = registerHooks({
  load(url, context, next) {
    if (url.endsWith(".css")) return { format: "module", source: "", shortCircuit: true };
    if (!url.endsWith(".tsx")) return next(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023 },
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});
const { QualityPanel } = await import(file.href);
const mods = new URL("../../../../node_modules/", file);
const React = await import(new URL("react/index.js", mods));
const { renderToStaticMarkup } = await import(new URL("react-dom/server.node.js", mods));
const render = (deliveryReport) =>
  renderToStaticMarkup(
    React.createElement(QualityPanel, {
      detail: { task: { id: "sample" }, events: [], artifacts: [], deliveryReport },
      client: {},
    }),
  );
const report = {
  level: "普通",
  plan: ["核对验收"],
  commands: ["npm test"],
  risks: [],
  diagnostics: [],
  links: [{ seq: 23, command: "npm test", status: "verified_pass" }],
  elapsedMs: 0,
  verificationMs: null,
  repairs: 0,
  changedFiles: ["example.ts"],
  coverage: { total: 5, supported: 3, failed: 1, missing: 1, manual: 0, uniqueEvidence: 3, stale: false },
  tokens: { total: 0, cached: 0, uncached: 0, known: 1, unknown: 0, roles: { 执行: 0 } },
};
assert.doesNotMatch(render(undefined), /交付报告/);
assert.match(render(report), /3\/5/);
assert.match(render(report), /#23/);
assert.match(render(report), /合计[^<]*[\s\S]{0,20}0|总量[\s\S]{0,20}0|总 Token[\s\S]{0,20}0/);
console.log("PASS panel.zero");
const stale = render({ ...report, coverage: { ...report.coverage, stale: true } });
assert.match(stale, /已失效/);
assert.doesNotMatch(stale, /3\/5|验证通过/);
console.log("PASS panel.stale");
const missing = render({
  ...report,
  tokens: { known: 0, unknown: 1, total: null, cached: null, uncached: null, roles: {} },
});
assert.match(missing, /未上报|未提供|暂无数据/);
assert.doesNotMatch(missing, /NaN|undefined|Infinity/);
console.log("PASS panel.missing");
hooks.deregister();
