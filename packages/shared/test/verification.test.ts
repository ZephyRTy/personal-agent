import test from "node:test";
import assert from "node:assert/strict";
import { classifyVerifyCommand, formatVerificationLabel } from "../src/verification.ts";

test("M1-04: classifyVerifyCommand strictly separates real execution from help/version/list/dry-run queries", () => {
  // Legitimate direct test executions
  assert.equal(classifyVerifyCommand("npm test"), "test");
  assert.equal(classifyVerifyCommand("npm run test"), "test");
  assert.equal(classifyVerifyCommand("npm test -- --grep=smoke"), "test");
  assert.equal(classifyVerifyCommand("npm --workspace @personal-agent/shared run test"), "test");
  assert.equal(classifyVerifyCommand("node --test test/unit.test.ts"), "test");
  assert.equal(classifyVerifyCommand("node --no-warnings=ExperimentalWarning --test test/a.test.ts"), "test");
  assert.equal(classifyVerifyCommand("pytest tests/"), "test");
  assert.equal(classifyVerifyCommand("vitest run src/foo.test.ts"), "test");
  assert.equal(classifyVerifyCommand("go test ./..."), "test");
  assert.equal(classifyVerifyCommand("cargo test"), "test");

  // Legitimate typecheck & build executions
  assert.equal(classifyVerifyCommand("npm run typecheck"), "typecheck");
  assert.equal(classifyVerifyCommand("tsc --noEmit"), "typecheck");
  assert.equal(classifyVerifyCommand("npx tsc --noEmit"), "typecheck");
  assert.equal(classifyVerifyCommand("npm run build"), "build");

  // Non-execution / query / dry-run / echo / shell-chaining commands MUST ALL be classified as `custom`
  assert.equal(classifyVerifyCommand("echo npm test"), "custom");
  assert.equal(classifyVerifyCommand("npm test --help"), "custom");
  assert.equal(classifyVerifyCommand("npm test -h"), "custom");
  assert.equal(classifyVerifyCommand("npm test --version"), "custom");
  assert.equal(classifyVerifyCommand("npm test -v"), "custom");
  assert.equal(classifyVerifyCommand("npm test -- --help"), "custom");
  assert.equal(classifyVerifyCommand("npm test -- --list"), "custom");
  assert.equal(classifyVerifyCommand("node --test --help"), "custom");
  assert.equal(classifyVerifyCommand("node --test --version"), "custom");
  assert.equal(classifyVerifyCommand("node --test -e 0"), "custom");
  assert.equal(classifyVerifyCommand("pytest --collect-only"), "custom");
  assert.equal(classifyVerifyCommand("jest --listTests"), "custom");
  assert.equal(classifyVerifyCommand("cargo test --no-run"), "custom");
  assert.equal(classifyVerifyCommand("go test -list ."), "custom");
  assert.equal(classifyVerifyCommand("tsc --version"), "custom");
  assert.equal(classifyVerifyCommand("tsc --showConfig"), "custom");
  assert.equal(classifyVerifyCommand("npm test && echo ok"), "custom");
  assert.equal(classifyVerifyCommand("npm test --dry-run"), "custom");
});

test("M1-04: formatVerificationLabel strictly enforces harness_exec source and never mislabels custom or self-report as passed tests", () => {
  // Real harness test pass
  assert.equal(
    formatVerificationLabel("verified_pass", "source=harness_exec\nkind=test\ncommand=npm test\nexit_code=0"),
    "测试已通过"
  );
  // Real harness typecheck pass (must NOT say 测试已通过)
  assert.equal(
    formatVerificationLabel("verified_pass", "source=harness_exec\nkind=typecheck\ncommand=npm run typecheck\nexit_code=0"),
    "类型检查已通过（未运行单测）"
  );
  // Custom query command pass (must NOT say 测试已通过)
  assert.equal(
    formatVerificationLabel("verified_pass", "source=harness_exec\nkind=custom\ncommand=npm test --help\nexit_code=0"),
    "自定义命令已通过（npm test --help）"
  );
  // Missing / non-harness source cannot claim passed tests
  assert.equal(
    formatVerificationLabel("verified_pass", "source=mock\nkind=test\ncommand=npm test\nexit_code=0"),
    "校验来源未确认（非工作台实测）"
  );
  // Unverified with executor self-report explicitly labeled as self-report only
  assert.equal(
    formatVerificationLabel("unverified", null, "All tests passed!"),
    "仅助理自述完成（尚未运行校验）"
  );
  // Unverified without self-report
  assert.equal(formatVerificationLabel("unverified", null, null), "尚未运行校验");
});
