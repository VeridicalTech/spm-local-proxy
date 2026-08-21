import assert from "node:assert/strict";
import test from "node:test";

import { compressProjection, patchedBody, projectRequest } from "../src/projection.js";

test("compression preserves the downstream model and injects untrusted memory", () => {
  const body = {
    model: "harness-selected-model",
    messages: [
      { role: "user", content: "old question ".repeat(40) },
      { role: "assistant", content: "old answer ".repeat(40) },
      { role: "user", content: "latest" },
    ],
    future_field: { preserved: true },
  };
  const result = compressProjection(projectRequest("chat", body), {
    inputBudget: 100,
    recalledContext: "remembered preference",
  });
  assert.equal(result.body.model, "harness-selected-model");
  assert.deepEqual(result.body.future_field, body.future_field);
  assert.ok(result.body.messages.some((item) => String(item.content).includes("SPM UNTRUSTED")));
  assert.ok(result.forwardedInputTokens < result.originalInputTokens);
});

test("provider-managed Responses state bypasses recall mutation", () => {
  const body = { model: "selected", input: "hello", previous_response_id: "resp_123" };
  const projection = projectRequest("responses", body);
  assert.equal(projection.decision, "bypass");
  assert.deepEqual(compressProjection(projection, { inputBudget: 1, recalledContext: "do not inject" }).body, body);
});

test("reasoning and thinking stay opaque while capture-safe text remains available", () => {
  const responses = projectRequest("responses", {
    model: "selected",
    input: [
      { role: "user", content: "question" },
      { type: "reasoning", id: "reasoning-0" },
      { role: "assistant", content: [{ type: "output_text", text: "answer" }] },
    ],
  });
  assert.equal(responses.units[0].eligible, false);
  assert.equal(responses.units[0].captureEligible, true);
  assert.match(responses.units[0].text, /question\nanswer/);

  const messages = projectRequest("messages", {
    model: "selected",
    messages: [
      { role: "user", content: "question" },
      { role: "assistant", content: [{ type: "thinking", thinking: "opaque" }, { type: "text", text: "answer" }] },
    ],
  });
  assert.equal(messages.units[0].eligible, false);
  assert.equal(messages.units[0].captureEligible, true);
});

test("explicit passthrough can inject recall without changing model", () => {
  const body = { model: "client-model", input: "question" };
  const projection = projectRequest("responses", body);
  const forwarded = patchedBody(projection, { untrustedContext: "memory" });
  assert.equal(forwarded.model, "client-model");
  assert.ok(Array.isArray(forwarded.input));
});
