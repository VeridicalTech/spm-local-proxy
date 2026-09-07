import assert from "node:assert/strict";
import test from "node:test";

import {
  compressProjection,
  estimateTokens,
  patchedBody,
  projectRequest,
  truncateTokens,
} from "../src/projection.js";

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

test("estimateTokens bills CJK code points at one token each", () => {
  assert.equal(estimateTokens(""), 0);
  assert.equal(estimateTokens("abcd"), 1); // unchanged: 4 ascii bytes / 4
  assert.equal(estimateTokens("你好世界"), 4); // was ceil(12 bytes / 4) = 3
  assert.equal(estimateTokens("ab你好"), 3); // 2 ascii bytes / 4 + 2 CJK = 2.5 -> 3
  assert.equal(estimateTokens("𠀀𠀁"), 2); // CJK Extension B (4-byte code points)
});

test("truncateTokens keeps the longest prefix within the estimated budget", () => {
  assert.equal(truncateTokens("你好世界", 2), "你好");
  assert.equal(truncateTokens("abcdefgh", 1), "abcd");
  assert.equal(truncateTokens("", 4), "");
  const truncated = truncateTokens("汉".repeat(500), 100);
  assert.equal([...truncated].length, 100);
  assert.ok(estimateTokens(truncated) <= 100);
});

test("Anthropic recall injection never splits a tool_use/tool_result pair", () => {
  // A10 regression: the injection point used to be BEFORE the newest user
  // message; when that message carries the tool_result answering the previous
  // assistant tool_use, the inserted context item broke the required
  // tool_use -> tool_result adjacency.
  const body = {
    model: "claude-x",
    max_tokens: 64,
    messages: [
      { role: "user", content: "look this up" },
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "run", input: {} }] },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "toolu_1", content: "tool output" },
          { type: "text", text: "what does that mean?" },
        ],
      },
    ],
  };
  const patched = patchedBody(projectRequest("messages", body), { untrustedContext: "remembered" });
  assert.equal(patched.messages.length, 4);
  assert.equal(patched.messages[1].content[0].type, "tool_use");
  const paired = patched.messages[2];
  assert.equal(paired.role, "user");
  assert.equal(paired.content[0].type, "tool_result");
  assert.equal(paired.content[0].tool_use_id, "toolu_1");
  assert.match(String(patched.messages[3].content), /SPM UNTRUSTED/);
  // The original body is untouched.
  assert.equal(body.messages.length, 3);
});
