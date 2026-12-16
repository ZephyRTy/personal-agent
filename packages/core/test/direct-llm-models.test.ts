import assert from "node:assert/strict";
import test from "node:test";
import { DirectLlmAdapter } from "../src/executors/direct-llm.ts";

test("direct catalog uses only IDs returned by the configured endpoint", async (t) => {
  const adapter = new DirectLlmAdapter({ apiKey: "test", baseUrl: "https://example.org/v1/", defaultModel: "local" });
  t.mock.method(globalThis, "fetch", async (url: string) => {
    assert.equal(url, "https://example.org/v1/models");
    return Response.json({ data: [{ id: "new" }, { id: "local" }] });
  });
  const result = await adapter.fetchModels();
  assert.equal(result.source, "official_live");
  assert.deepEqual(result.models.map(m => [m.id, m.isDefault]), [["new", false], ["local", true]]);
});

test("DeepSeek fallback excludes legacy IDs even for a saved legacy default", async () => {
  for (const baseUrl of ["https://api.deepseek.com", "https://api.deepseek.com/v1/"]) {
    const adapter = new DirectLlmAdapter({ apiKey: "", baseUrl, defaultModel: "deepseek-chat" });
    const result = await adapter.fetchModels();
    assert.equal(result.source, "fallback");
    assert.deepEqual(result.models.map(m => m.id), ["deepseek-flash", "deepseek-v4-pro"]);
  }
});

test("a failed compatible gateway lists only the configured model", async (t) => {
  const adapter = new DirectLlmAdapter({ apiKey: "test", baseUrl: "https://example.org/v1", defaultModel: "local" });
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 401 }));
  const result = await adapter.fetchModels();
  assert.equal(result.source, "fallback");
  assert.deepEqual(result.models.map(m => m.id), ["local"]);
});
