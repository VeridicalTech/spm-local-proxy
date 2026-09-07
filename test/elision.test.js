import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";

import { validateConfig } from "../src/config.js";
import { createGateway, listenGateway } from "../src/gateway.js";
import {
  MAX_OUTPUT_CHARS,
  MIN_OUTPUT_CHARS,
  applyElision,
  elisionCandidates,
  elisionStub,
  toolOutputSourceId,
} from "../src/elision.js";
import { memorySourceIds } from "../src/memory.js";

const SCOPE = "local:test";
const LONG = "y".repeat(400);

function chatBody(turns, outputChars = 400) {
  const messages = [];
  for (let i = 0; i < turns; i += 1) {
    messages.push({ role: "user", content: "q" + i });
    messages.push({ role: "assistant", content: "a" + i, tool_calls: [{ id: "c" + i, type: "function", function: { name: "run", arguments: "{}" } }] });
    messages.push({ role: "tool", tool_call_id: "c" + i, content: "output-" + i + " " + "y".repeat(outputChars) });
  }
  return { model: "m", messages };
}

function anthropicBody(turns, outputChars = 400) {
  const messages = [];
  for (let i = 0; i < turns; i += 1) {
    messages.push({ role: "assistant", content: [{ type: "tool_use", id: "toolu_" + i, name: "run", input: {} }] });
    messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_" + i, content: "output-" + i + " " + "y".repeat(outputChars) }] });
  }
  return { model: "claude-x", messages, max_tokens: 64 };
}

test("chat: oldest outputs elidable, recent capturable", () => {
  const [elidable, capturable] = elisionCandidates("chat", chatBody(6), { scope: SCOPE, keepRounds: 4 });
  assert.equal(elidable.length, 2);
  assert.equal(capturable.length, 4);
  assert.ok(elidable.every(({ candidate }) => candidate.text.startsWith("output-0") || candidate.text.startsWith("output-1")));
});

test("chat: small and oversized outputs skipped", () => {
  assert.deepEqual(elisionCandidates("chat", chatBody(6, 10), { scope: SCOPE, keepRounds: 4 }), [[], []]);
  const big = chatBody(6);
  big.messages[2].content = "z".repeat(MAX_OUTPUT_CHARS + 1);
  const [elidable, capturable] = elisionCandidates("chat", big, { scope: SCOPE, keepRounds: 4 });
  assert.equal(elidable.length + capturable.length, 5);
});

test("chat: outputs up to 48k chars (4 memory chunks) are candidates", () => {
  // The old 12k ceiling excluded exactly the largest token holders.
  const body = chatBody(6);
  body.messages[2].content = "z".repeat(25_000);
  const [elidable] = elisionCandidates("chat", body, { scope: SCOPE, keepRounds: 4 });
  assert.equal(elidable.length, 2);
  assert.ok(elidable.some(({ candidate }) => candidate.text.length === 25_000));
});

test("responses: function_call_output split by rounds", () => {
  const items = [];
  for (let i = 0; i < 6; i += 1) {
    items.push({ type: "message", role: "user", content: "t" + i });
    items.push({ type: "message", role: "assistant", content: "a" });
    items.push({ type: "function_call_output", call_id: "c" + i, output: "out-" + i + " " + LONG });
  }
  const [elidable, capturable] = elisionCandidates("responses", { input: items }, { scope: SCOPE, keepRounds: 4 });
  assert.equal(elidable.length, 2);
  assert.equal(capturable.length, 4);
});

test("responses: non-string output skipped", () => {
  const items = [
    { type: "message", role: "user", content: "t" },
    { type: "message", role: "assistant", content: "a" },
    { type: "message", role: "user", content: "t2" },
    { type: "message", role: "assistant", content: "a2" },
    { type: "message", role: "user", content: "t3" },
    { type: "function_call_output", call_id: "c", output: [{ type: "input_text", text: LONG }] },
  ];
  assert.deepEqual(elisionCandidates("responses", { input: items }, { scope: SCOPE, keepRounds: 1 }), [[], []]);
});

test("messages: tool_result blocks split by rounds with block index", () => {
  const [elidable, capturable] = elisionCandidates("messages", anthropicBody(6), { scope: SCOPE, keepRounds: 4 });
  assert.equal(elidable.length, 2);
  assert.equal(capturable.length, 4);
  assert.ok(elidable.every(({ candidate }) => candidate.blockIndex === 0));
});

test("messages: cache_control breakpoints are never candidates", () => {
  const body = anthropicBody(6);
  for (const message of body.messages) {
    if (message.role === "user") message.content[0].cache_control = { type: "ephemeral" };
  }
  assert.deepEqual(elisionCandidates("messages", body, { scope: SCOPE, keepRounds: 4 }), [[], []]);
});

test("messages: non-text tool_result content skipped", () => {
  const body = anthropicBody(6);
  for (const message of body.messages) {
    if (message.role === "user") message.content[0].content = [{ type: "image", source: { data: "x" } }];
  }
  assert.deepEqual(elisionCandidates("messages", body, { scope: SCOPE, keepRounds: 4 }), [[], []]);
});

test("messages: text-block list content is elidable", () => {
  const body = anthropicBody(6);
  for (const message of body.messages) {
    if (message.role === "user") {
      message.content[0].content = [{ type: "text", text: message.content[0].content }];
    }
  }
  const [elidable] = elisionCandidates("messages", body, { scope: SCOPE, keepRounds: 4 });
  assert.equal(elidable.length, 2);
});

test("keepRounds validation and unsupported protocol", () => {
  assert.throws(() => elisionCandidates("chat", chatBody(2), { scope: SCOPE, keepRounds: 0 }));
  assert.deepEqual(elisionCandidates("unknown", {}, { scope: SCOPE, keepRounds: 4 }), [[], []]);
});

test("source id is deterministic and content-addressed", () => {
  const a = toolOutputSourceId(SCOPE, "same text");
  assert.equal(a, toolOutputSourceId(SCOPE, "same text"));
  assert.notEqual(a, toolOutputSourceId(SCOPE, "other text"));
  assert.ok(a.startsWith("gateway:local:test:tool_output:"));
});

test("stub carries source id and token count", () => {
  const stub = elisionStub("gateway:s:tool_output:abc", 123);
  assert.match(stub, /tool output elided/);
  assert.match(stub, /123 tokens/);
  assert.match(stub, /abc/);
});

test("applyElision chat replaces tool content, deep-clones body", () => {
  const body = chatBody(6);
  const [elidable] = elisionCandidates("chat", body, { scope: SCOPE, keepRounds: 4 });
  const patched = applyElision("chat", body, { elided: elidable });
  for (const { index, candidate } of elidable) {
    assert.match(patched.messages[index].content, /tool output elided/);
    assert.equal(patched.messages[index].tool_call_id, "c" + (index - 2) / 3);
  }
  assert.equal(typeof body.messages[2].content, "string");
  assert.ok(body.messages[2].content.startsWith("output-0"));
});

test("applyElision responses replaces output field", () => {
  const items = [
    { type: "function_call_output", call_id: "c", output: "out " + LONG },
    { type: "message", role: "assistant", content: "a" },
    { type: "message", role: "user", content: "t2" },
  ];
  const [elidable] = elisionCandidates("responses", { input: items }, { scope: SCOPE, keepRounds: 1 });
  assert.equal(elidable.length, 1);
  const patched = applyElision("responses", { input: items }, { elided: elidable });
  assert.match(patched.input[0].output, /tool output elided/);
  assert.equal(patched.input[0].call_id, "c");
});

test("applyElision messages preserves tool_use pairing, stubs only content", () => {
  const body = anthropicBody(6);
  const [elidable] = elisionCandidates("messages", body, { scope: SCOPE, keepRounds: 4 });
  const patched = applyElision("messages", body, { elided: elidable });
  for (const { index, candidate } of elidable) {
    const block = patched.messages[index].content[candidate.blockIndex];
    assert.equal(block.type, "tool_result");
    assert.equal(block.tool_use_id, "toolu_" + (index - 1) / 2);
    assert.match(block.content, /tool output elided/);
  }
  const last = patched.messages[patched.messages.length - 1];
  assert.ok(last.content[0].content.startsWith("output-"));
});

test("applyElision ignores out-of-range indexes and wrong block types", () => {
  const body = anthropicBody(2);
  const fake = [{ index: 99, candidate: { sourceId: "x", tokens: 1, blockIndex: 0 } }];
  const patched = applyElision("messages", body, { elided: fake });
  assert.ok(patched.messages[1].content[0].content.startsWith("output-"));
});

// ---- gateway integration ----

function testConfig(overrides = {}) {
  const base = {
    spm: { apiKey: "spm-memory-key", baseUrl: "https://api.spmos.ai" },
    provider: {
      id: "openai", name: "OpenAI", source: "models.dev",
      baseUrl: "https://api.openai.com/v1", apiStyle: "openai_compatible",
      authScheme: "bearer", apiKey: "provider-secret",
    },
    proxy: {
      host: "127.0.0.1", port: 8765, localToken: "local-token-0123456789",
      inputBudgetTokens: 100000, maxRecalledTokens: 512,
      memoryMode: "read-write", compressionMode: "deterministic",
    },
  };
  return validateConfig({
    ...base, ...overrides,
    spm: { ...base.spm, ...overrides.spm },
    provider: { ...base.provider, ...overrides.provider },
    proxy: { ...base.proxy, ...overrides.proxy },
  });
}

class ElisionMemory {
  constructor(readyIds) {
    this.readyIds = new Set(readyIds || []);
    this.ingests = [];
    this.statusCalls = [];
    this.failStatus = false;
  }

  async recall() {
    return { text: "", status: "empty", gateReason: "no_candidate", evidenceRefs: [] };
  }

  async ingest(args) { this.ingests.push(args); }

  async status(sourceIds) {
    this.statusCalls.push(sourceIds);
    if (this.failStatus) throw new Error("status unavailable");
    return { readySourceIds: sourceIds.filter((id) => this.readyIds.has(id)) };
  }
}

async function runningGateway(t, { memory, proxyConfig, providerConfig }) {
  const providerRequest = async () => ({
    statusCode: 200,
    headers: { "content-type": "application/json" },
    body: Readable.from([Buffer.from(JSON.stringify({ choices: [{ message: { content: "ok" } }] }))]),
    close() {},
  });
  const gatewayConfig = testConfig({
    ...(proxyConfig ? { proxy: proxyConfig } : {}),
    ...(providerConfig ? { provider: providerConfig } : {}),
  });
  const server = createGateway({ config: gatewayConfig, memory, providerRequest });
  await listenGateway(server, { host: "127.0.0.1", port: 0 });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { baseUrl: "http://127.0.0.1:" + server.address().port, memory };
}

function agenticChat(turns) {
  const body = chatBody(turns);
  body.messages.push({ role: "user", content: "continue" });
  return body;
}

test("gateway: ready tool outputs are elided and reported in headers", async (t) => {
  const body = agenticChat(6);
  const scope = "local:chat";
  const ready = elisionCandidates("chat", body, { scope, keepRounds: 4 })[0]
    .map(({ candidate }) => candidate.sourceId);
  const memory = new ElisionMemory(ready);
  const proxy = await runningGateway(t, { memory });
  const response = await fetch(proxy.baseUrl + "/v1/chat/completions", {
    method: "POST",
    headers: { authorization: "Bearer local-token-0123456789", "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-spm-elided-items"), "2");
  assert.equal(response.headers.get("x-spm-continuity-state"), "elided_tool_output");
  assert.ok(Number(response.headers.get("x-spm-original-input-tokens")) > Number(response.headers.get("x-spm-forwarded-input-tokens")));
});

test("gateway: not-ready outputs are captured fire-and-forget, never elided", async (t) => {
  const body = agenticChat(6);
  const memory = new ElisionMemory([]);
  const proxy = await runningGateway(t, { memory });
  const response = await fetch(proxy.baseUrl + "/v1/chat/completions", {
    method: "POST",
    headers: { authorization: "Bearer local-token-0123456789", "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-spm-elided-items"), "0");
  assert.equal(memory.statusCalls.length, 1);
  const deadline = Date.now() + 2000;
  while (memory.ingests.length === 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(memory.ingests.some((args) => args.sourceKind === "tool_output"));
});

test("gateway: status failure fails open (no elision, request proceeds)", async (t) => {
  const memory = new ElisionMemory([]);
  memory.failStatus = true;
  const proxy = await runningGateway(t, { memory });
  const response = await fetch(proxy.baseUrl + "/v1/chat/completions", {
    method: "POST",
    headers: { authorization: "Bearer local-token-0123456789", "content-type": "application/json" },
    body: JSON.stringify(agenticChat(6)),
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-spm-elided-items"), "0");
});

test("gateway: elisionEnabled=false disables elision entirely", async (t) => {
  const memory = new ElisionMemory([]);
  const proxy = await runningGateway(t, { memory, proxyConfig: { elisionEnabled: false } });
  const response = await fetch(proxy.baseUrl + "/v1/chat/completions", {
    method: "POST",
    headers: { authorization: "Bearer local-token-0123456789", "content-type": "application/json" },
    body: JSON.stringify(agenticChat(6)),
  });
  assert.equal(response.status, 200);
  assert.equal(memory.statusCalls.length, 0);
  assert.equal(response.headers.get("x-spm-elided-items"), "0");
});

test("gateway: memory write off means no elision and no capture", async (t) => {
  const memory = new ElisionMemory([]);
  const proxy = await runningGateway(t, { memory, proxyConfig: { memoryMode: "read" } });
  const response = await fetch(proxy.baseUrl + "/v1/chat/completions", {
    method: "POST",
    headers: { authorization: "Bearer local-token-0123456789", "content-type": "application/json" },
    body: JSON.stringify(agenticChat(6)),
  });
  assert.equal(response.status, 200);
  assert.equal(memory.statusCalls.length, 0);
  const toolIngests = memory.ingests.filter((args) => args.sourceKind === "tool_output");
  assert.equal(toolIngests.length, 0);
});

test("gateway: anthropic tool_result elided with pairing preserved upstream", async (t) => {
  const body = anthropicBody(6);
  body.messages.push({ role: "user", content: "continue" });
  const scope = "local:messages";
  const ready = elisionCandidates("messages", body, { scope, keepRounds: 4 })[0]
    .map(({ candidate }) => candidate.sourceId);
  const memory = new ElisionMemory(ready);
  const anthropicProvider = {
    id: "custom", name: "c", source: "byo",
    baseUrl: "https://api.anthropic.com", apiStyle: "anthropic_messages",
    authScheme: "x-api-key", apiKey: "sk-test",
  };
  let upstreamBody;
  const providerRequest = async (args) => {
    upstreamBody = args.body;
    return {
      statusCode: 200,
      headers: { "content-type": "application/json" },
      body: Readable.from([Buffer.from(JSON.stringify({ content: [{ type: "text", text: "ok" }] }))]),
      close() {},
    };
  };
  const server = createGateway({ config: testConfig({ provider: anthropicProvider }), memory, providerRequest });
  await listenGateway(server, { host: "127.0.0.1", port: 0 });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch("http://127.0.0.1:" + server.address().port + "/v1/messages", {
    method: "POST",
    headers: { authorization: "Bearer local-token-0123456789", "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-spm-elided-items"), "2");
  // Every tool_use still has its paired tool_result block upstream.
  const toolResults = upstreamBody.messages
    .filter((message) => message.role === "user")
    .flatMap((message) => message.content)
    .filter((block) => block.type === "tool_result");
  assert.equal(toolResults.length, 6);
  const elidedBlocks = toolResults.filter((block) => typeof block.content === "string" && block.content.includes("tool output elided"));
  assert.equal(elidedBlocks.length, 2);
  assert.ok(elidedBlocks.every((block) => typeof block.tool_use_id === "string"));
});

test("gateway: multi-chunk tool output elides only when every chunk id is ready", async (t) => {
  const body = chatBody(6);
  body.messages[2].content = "z".repeat(25_000);
  body.messages.push({ role: "user", content: "continue" });
  const scope = "local:chat";
  const [elidable] = elisionCandidates("chat", body, { scope, keepRounds: 4 });
  const big = elidable.find(({ candidate }) => candidate.text.length === 25_000);
  const other = elidable.find(({ candidate }) => candidate.text.length !== 25_000);
  const bigChunks = memorySourceIds(big.candidate.sourceId, big.candidate.text);
  assert.equal(bigChunks.length, 3);

  // Partial readiness: the big output is NOT elided even though most chunk
  // ids are ready; the fully ready small output still elides.
  const partial = new ElisionMemory([other.candidate.sourceId, bigChunks[0], bigChunks[1]]);
  const partialProxy = await runningGateway(t, { memory: partial });
  let response = await fetch(partialProxy.baseUrl + "/v1/chat/completions", {
    method: "POST",
    headers: { authorization: "Bearer local-token-0123456789", "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-spm-elided-items"), "1");
  // The readiness query covered every chunk id, not just the base source id.
  assert.ok(bigChunks.every((id) => partial.statusCalls[0].includes(id)));

  // Full readiness: the big output elides too.
  const full = new ElisionMemory([other.candidate.sourceId, ...bigChunks]);
  const fullProxy = await runningGateway(t, { memory: full });
  response = await fetch(fullProxy.baseUrl + "/v1/chat/completions", {
    method: "POST",
    headers: { authorization: "Bearer local-token-0123456789", "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-spm-elided-items"), "2");
});
