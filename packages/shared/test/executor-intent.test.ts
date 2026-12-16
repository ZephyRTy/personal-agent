import assert from "node:assert/strict";
import test from "node:test";
import { detectExecutorDirective } from "../src/index.ts";

test("Explicit executor assignments support mixed Chinese and English, aliases and anchors", () => {
  for (const text of [
    "让codex根据审计原则检查 M1",
    "请帮我用 Codex 审计",
    "请使用 `CODEX` 审查",
    "不要用 AGY，改用 codex-exec",
    "交给 Codex 来复核",
    "Please use Codex to audit the project",
    "@repo @codex 审计",
  ]) {
    assert.equal(detectExecutorDirective(text), "codex-exec", text);
  }
  assert.equal(detectExecutorDirective("由 AGY 执行"), "agy-acp");
  assert.equal(detectExecutorDirective("切换到 OpenCode"), "opencode-acp");
});

test("Mentions, comparisons and negated requests do not select an executor", () => {
  for (const text of [
    "不要用 Codex 审计",
    "请别让codex执行",
    "如何使用 Codex？",
    "检查 Codex CLI 是否可用",
    "用 Codex 还是 AGY？",
    "使用 Codex 的时候出现错误",
    "用 codex-tools 分析",
    "可以",
  ]) {
    assert.equal(detectExecutorDirective(text), undefined, text);
  }
});
