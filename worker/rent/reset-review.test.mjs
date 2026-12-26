import test from "node:test";
import assert from "node:assert/strict";
import { reviewReset, summarizeReset } from "./reset-review.js";
const device = "test-device"; const delivery = "0123456789abcdef";
function memory() { const data = new Map(); return { data, async put(k, v, opts) { data.set(k, { value: JSON.parse(v), opts }); } }; }
const payload = { passed: false, items: ["/Users/alice/Documents/private-project", "blocked: /Users/alice/Library/Safari", "shared: /Users/Shared/UURemote"] };
test("only categories leave the service and review is persisted", async () => {
  const kv = memory(); let request;
  const result = await reviewReset(kv, "secret-key", device, delivery, payload, async (url, opts) => {
    request = { url, opts };
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({risk:"high", findings:["保留凭据"], suggestedChecks:["人工核验"]}) } }] }), {status:200});
  });
  assert.equal(result.status, "ok"); assert.equal(request.url, "https://api.deepseek.com/chat/completions");
  assert.equal(request.opts.body.includes("private-project"), false); assert.equal(request.opts.body.includes("alice"), false);
  assert.equal(request.opts.body.includes("secret-key"), false);
  assert.equal(kv.data.size, 1); const saved = [...kv.data.values()][0];
  assert.equal(saved.value.status, "ok"); assert.equal(saved.value.review.risk, "high");
  assert.equal(JSON.stringify(saved.value).includes("private-project"), false); assert.equal(saved.opts.expirationTtl, 30*86400);
});
test("provider or malformed JSON failure is safely logged", async () => {
  for (const fetcher of [async () => { throw new Error("sensitive provider error"); }, async () => new Response(JSON.stringify({choices:[{message:{content:"not-json"}}]}))]) {
    const kv = memory(); const result = await reviewReset(kv, "secret-key", device, delivery, payload, fetcher);
    assert.ok(["request_failed", "invalid_json"].includes(result.status));
    assert.equal(JSON.stringify([...kv.data.values()]).includes("sensitive provider error"), false);
  }
});
test("missing key does not invoke the provider", async () => {
  const kv = memory(); const result = await reviewReset(kv, "", device, delivery, payload, () => { throw Error("must not call"); });
  assert.equal(result.status, "unavailable"); assert.equal(kv.data.size, 1);
  assert.equal(summarizeReset(payload).categories.preserved_shared, 1);
});

test('pre-reset summaries retain phase and omit item names', () => {
  const summary = summarizeReset({ ...payload, phase: "pre_reset" });
  assert.equal(summary.phase, "pre_reset");
  assert.equal(JSON.stringify(summary).includes("private-project"), false);
});

test('pre-reset result is unknown', () => { assert.equal(summarizeReset({ phase: 'pre_reset', passed: true }).passed, null); assert.equal(summarizeReset({ phase: 'post_reset', passed: true }).passed, true); });
