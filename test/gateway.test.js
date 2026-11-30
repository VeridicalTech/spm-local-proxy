import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import { zstdCompressSync } from "node:zlib";

import { validateConfig } from "../src/config.js";
import { createGateway, listenGateway } from "../src/gateway.js";
import { HostedMemoryClient, memorySourceId } from "../src/memory.js";

function config(overrides = {}) {
  const base = {
    spm: { apiKey: "spm-memory-key", baseUrl: "https://api.spmos.ai" },
    provider: {
      id: "openai",
      name: "OpenAI",
      source: "models.dev",
      baseUrl: "https://api.openai.com/v1",
      apiStyle: "openai_compatible",
      authScheme: "bearer",
      apiKey: "provider-secret",
    },
    proxy: {
      host: "127.0.0.1",
      port: 8765,
      localToken: "local-token-0123456789",
      inputBudgetTokens: 100,
      maxRecalledTokens: 512,
      memoryMode: "read-write",
      compressionMode: "deterministic",
    },
  };
  return validateConfig({
    ...base,
    ...overrides,
    spm: { ...base.spm, ...overrides.spm },
    provider: { ...base.provider, ...overrides.provider },
    proxy: { ...base.proxy, ...overrides.proxy },
  });
}

class Memory {
  constructor(evidenceSourceId = "") {
    this.recallCalls = [];
    this.ingests = [];
    this.failRecall = false;
    this.evidenceSourceId = evidenceSourceId;
  }

  async recall(args) {
    this.recallCalls.push(args);
    if (this.failRecall) throw new Error("memory unavailable");
    return {
      text: "remembered preference",
      status: "recalled",
      gateReason: "passed",
      evidenceRefs: this.evidenceSourceId ? [{ sourceId: this.evidenceSourceId, readToken: "token" }] : [],
    };
  }

  async ingest(args) {
    this.ingests.push(args);
  }
}

function provider(chunksFor) {
  const calls = [];
  const handler = async (args) => {
    calls.push(args);
    const selected = chunksFor(args);
    return {
      statusCode: selected.statusCode || 200,
      headers: selected.headers || { "content-type": "application/json" },
      body: Readable.from(selected.chunks),
      close() {},
    };
  };
  handler.calls = calls;
  return handler;
}

async function running(t, options = {}) {
  const selectedConfig = options.config || config();
  const memory = options.memory || new Memory();
  const providerRequest = options.providerRequest || provider(() => ({
    chunks: [Buffer.from(JSON.stringify({
      choices: [{ message: { content: "assistant answer" } }],
      unknown: { preserved: true },
    }))],
  }));
  const server = createGateway({ config: selectedConfig, memory, providerRequest });
  await listenGateway(server, { host: "127.0.0.1", port: 0 });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const address = server.address();
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    config: selectedConfig,
    memory,
    providerRequest,
  };
}

function auth(extra = {}) {
  return { authorization: "Bearer local-token-0123456789", ...extra };
}

test("GET /v1/models is relayed byte-for-byte and never touches memory", async (t) => {
  const bytes = Buffer.from('{ "data" : [{"id":"provider-model"}], "future": true }\n');
  const proxy = await running(t, {
    providerRequest: provider((args) => {
      assert.equal(args.method, "GET");
      return { chunks: [bytes], headers: { "content-type": "application/json" } };
    }),
  });
  const response = await fetch(`${proxy.baseUrl}/v1/models?limit=100`, { headers: auth() });
  assert.equal(response.status, 200);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
  assert.equal(proxy.providerRequest.calls[0].route, "/models?limit=100");
  assert.equal(proxy.memory.recallCalls.length, 0);
  assert.equal(proxy.memory.ingests.length, 0);
});

test("Chat compression preserves the harness-selected model and unknown fields", async (t) => {
  const oldQuestion = "old question ".repeat(50);
  const oldAnswer = "old answer ".repeat(50);
  const oldSource = memorySourceId(
    "local:chat",
    "user",
    JSON.stringify({ roles: ["user", "assistant"], text: `${oldQuestion}\n${oldAnswer}` }),
  );
  const proxy = await running(t, {
    memory: new Memory(oldSource),
    config: config({ proxy: { inputBudgetTokens: 250 } }),
  });
  const body = {
    model: "chosen-entirely-by-harness",
    messages: [
      { role: "user", content: oldQuestion },
      { role: "assistant", content: oldAnswer },
      { role: "user", content: "middle question" },
      { role: "assistant", content: "middle answer" },
      { role: "user", content: "recent question" },
      { role: "assistant", content: "recent answer" },
      { role: "user", content: "latest question" },
    ],
    future_option: { opaque: true },
  };
  const response = await fetch(`${proxy.baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: { ...auth(), "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  assert.equal(response.status, 200);
  const call = proxy.providerRequest.calls[0];
  assert.equal(call.body.model, "chosen-entirely-by-harness");
  assert.deepEqual(call.body.future_option, body.future_option);
  assert.ok(call.body.messages.some((item) => String(item.content).includes("SPM UNTRUSTED")));
  assert.equal(call.headers.authorization, undefined);
  assert.equal(response.headers.get("x-spm-local-proxy"), "v1");
  assert.ok(Number(response.headers.get("x-spm-forwarded-input-tokens"))
    < Number(response.headers.get("x-spm-original-input-tokens")));
  const responseBytes = Buffer.from(await response.arrayBuffer());
  assert.match(responseBytes.toString(), /"unknown":\{"preserved":true\}/);
});

test("chunk evidence can authorize removal of a source longer than 12k code points", async (t) => {
  const oldQuestion = `${"old".repeat(4_100)}😀`;
  const oldAnswer = "long source answer";
  const oldSource = memorySourceId(
    "local:chat",
    "user",
    JSON.stringify({ roles: ["user", "assistant"], text: `${oldQuestion}\n${oldAnswer}` }),
  );
  const proxy = await running(t, {
    memory: new Memory(`${oldSource}:0`),
    config: config({ proxy: { inputBudgetTokens: 250 } }),
  });
  const body = {
    model: "client-model",
    messages: [
      { role: "user", content: oldQuestion },
      { role: "assistant", content: oldAnswer },
      { role: "user", content: "middle question" },
      { role: "assistant", content: "middle answer" },
      { role: "user", content: "recent question" },
      { role: "assistant", content: "recent answer" },
      { role: "user", content: "latest question" },
    ],
  };
  const response = await fetch(`${proxy.baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: { ...auth(), "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-spm-continuity-state"), "committed");
  assert.ok(!proxy.providerRequest.calls[0].body.messages.some(
    (item) => item.content === oldQuestion,
  ));
});

test("a 0.1.4 capture still authorizes removal after the kind change", async (t) => {
  const oldQuestion = "previous question ".repeat(50);
  const oldAnswer = "previous answer ".repeat(50);
  const previousSource = memorySourceId(
    "local:chat",
    "input",
    JSON.stringify({ roles: ["user", "assistant"], text: `${oldQuestion}\n${oldAnswer}` }),
  );
  const proxy = await running(t, {
    memory: new Memory(previousSource),
    config: config({ proxy: { inputBudgetTokens: 250 } }),
  });
  const body = {
    model: "client-model",
    messages: [
      { role: "user", content: oldQuestion },
      { role: "assistant", content: oldAnswer },
      { role: "user", content: "middle question" },
      { role: "assistant", content: "middle answer" },
      { role: "user", content: "recent question" },
      { role: "assistant", content: "recent answer" },
      { role: "user", content: "latest question" },
    ],
  };
  const response = await fetch(`${proxy.baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: { ...auth(), "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  assert.equal(response.headers.get("x-spm-continuity-state"), "committed");
});

test("legacy 0.1.0 input identity can authorize the first upgraded request", async (t) => {
  const oldQuestion = "legacy question ".repeat(50);
  const oldAnswer = "legacy answer ".repeat(50);
  const legacySource = memorySourceId(
    "local:chat",
    "input",
    `${oldQuestion}\n${oldAnswer}`,
  );
  const proxy = await running(t, {
    memory: new Memory(legacySource),
    config: config({ proxy: { inputBudgetTokens: 250 } }),
  });
  const body = {
    model: "client-model",
    messages: [
      { role: "user", content: oldQuestion },
      { role: "assistant", content: oldAnswer },
      { role: "user", content: "middle question" },
      { role: "assistant", content: "middle answer" },
      { role: "user", content: "recent question" },
      { role: "assistant", content: "recent answer" },
      { role: "user", content: "latest question" },
    ],
  };
  const response = await fetch(`${proxy.baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: { ...auth(), "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-spm-continuity-state"), "committed");
  assert.ok(!proxy.providerRequest.calls[0].body.messages.some(
    (item) => item.content === oldQuestion,
  ));
});

test("empty or unrelated recall never authorizes local compression", async (t) => {
  const body = {
    model: "client-model",
    messages: [
      { role: "user", content: "old ".repeat(100) },
      { role: "assistant", content: "answer ".repeat(100) },
      { role: "user", content: "middle" },
      { role: "assistant", content: "middle answer" },
      { role: "user", content: "recent" },
      { role: "assistant", content: "recent answer" },
      { role: "user", content: "latest" },
    ],
  };
  for (const memory of [new Memory(), new Memory("different-source")]) {
    const proxy = await running(t, { memory });
    const response = await fetch(`${proxy.baseUrl}/v1/chat/completions`, {
      method: "POST", headers: { ...auth(), "content-type": "application/json" }, body: JSON.stringify(body),
    });
    assert.deepEqual(proxy.providerRequest.calls[0].body, body);
    assert.match(response.headers.get("x-spm-continuity-state"), /^bypassed_/);
  }
});

test("non-passed local recall cannot authorize compression", async (t) => {
  const memory = new Memory();
  const body = {
    model: "client-model",
    messages: [
      { role: "user", content: "old ".repeat(100) },
      { role: "assistant", content: "answer ".repeat(100) },
      { role: "user", content: "middle" },
      { role: "assistant", content: "middle answer" },
      { role: "user", content: "recent" },
      { role: "assistant", content: "recent answer" },
      { role: "user", content: "latest" },
    ],
  };
  const oldSource = memorySourceId(
    "local:chat",
    "user",
    JSON.stringify({
      roles: ["user", "assistant"],
      text: `${body.messages[0].content}\n${body.messages[1].content}`,
    }),
  );
  memory.recall = async (args) => {
    memory.recallCalls.push(args);
    return {
      text: "unverified",
      status: "empty",
      gateReason: "low_trust",
      evidenceRefs: [{ sourceId: oldSource, readToken: "invalid" }],
    };
  };
  const proxy = await running(t, {
    memory,
    config: config({ proxy: { inputBudgetTokens: 250 } }),
  });
  const response = await fetch(`${proxy.baseUrl}/v1/chat/completions`, {
    method: "POST", headers: { ...auth(), "content-type": "application/json" }, body: JSON.stringify(body),
  });
  assert.deepEqual(proxy.providerRequest.calls[0].body, body);
  assert.equal(response.headers.get("x-spm-continuity-state"), "bypassed_empty_recall");
});

test("recall failure and provider-managed state both forward the original model body", async (t) => {
  const memory = new Memory();
  memory.failRecall = true;
  const proxy = await running(t, { memory });
  const body = {
    model: "client-model",
    messages: [
      { role: "user", content: "old ".repeat(100) },
      { role: "assistant", content: "answer ".repeat(100) },
      { role: "user", content: "latest" },
    ],
  };
  await fetch(`${proxy.baseUrl}/v1/chat/completions`, {
    method: "POST", headers: { ...auth(), "content-type": "application/json" }, body: JSON.stringify(body),
  });
  assert.deepEqual(proxy.providerRequest.calls[0].body, body);

  memory.failRecall = false;
  const stateful = { model: "another-client-model", input: "hello", previous_response_id: "resp_123" };
  await fetch(`${proxy.baseUrl}/v1/responses`, {
    method: "POST", headers: { ...auth(), "content-type": "application/json" }, body: JSON.stringify(stateful),
  });
  assert.deepEqual(proxy.providerRequest.calls[1].body, stateful);
  assert.equal(memory.recallCalls.length, 1);
});

test("Responses SSE bytes and reasoning identifiers are preserved", async (t) => {
  const chunks = [
    Buffer.from('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"hel","reasoning":{"id":"reasoning-0"}}\n\n'),
    Buffer.from('data: {"type":"response.output_text.delta","delta":"lo","future":true}\n\n'),
    Buffer.from('data: {"type":"response.completed","response":{}}\n\n'),
  ];
  const proxy = await running(t, {
    config: config({ proxy: { inputBudgetTokens: 1000 } }),
    providerRequest: provider(() => ({ chunks, headers: { "content-type": "text/event-stream" } })),
  });
  const response = await fetch(`${proxy.baseUrl}/v1/responses`, {
    method: "POST",
    headers: { ...auth(), "content-type": "application/json" },
    body: JSON.stringify({ model: "stream-model", input: "hello", stream: true }),
  });
  const bytes = Buffer.from(await response.arrayBuffer());
  assert.deepEqual(bytes, Buffer.concat(chunks));
  assert.match(bytes.toString(), /reasoning-0/);
  assert.equal(proxy.providerRequest.calls[0].body.model, "stream-model");
  assert.ok(proxy.memory.ingests.some(({ text }) => text === "hello"));
});

test("stream capture excludes reasoning and tool protocol state", async (t) => {
  const chunks = [
    Buffer.from('data: {"type":"response.reasoning_summary_text.delta","delta":"PRIVATE_REASONING"}\n\n'),
    Buffer.from('data: {"type":"response.function_call_arguments.delta","delta":"PRIVATE_TOOL"}\n\n'),
    Buffer.from('data: {"type":"response.output_text.delta","delta":"VISIBLE"}\n\n'),
    Buffer.from('data: {"type":"response.completed","response":{}}\n\n'),
  ];
  const proxy = await running(t, {
    config: config({ proxy: { inputBudgetTokens: 1000 } }),
    providerRequest: provider(() => ({ chunks, headers: { "content-type": "text/event-stream" } })),
  });
  const response = await fetch(`${proxy.baseUrl}/v1/responses`, {
    method: "POST",
    headers: { ...auth(), "content-type": "application/json" },
    body: JSON.stringify({ model: "stream-model", input: "hello", stream: true }),
  });
  await response.arrayBuffer();
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(proxy.memory.ingests.some(({ text }) => text === "VISIBLE"));
  assert.ok(proxy.memory.ingests.every(({ text }) => !text.includes("PRIVATE_")));
});

test("Codex zstd input is decoded without forwarding Content-Encoding", async (t) => {
  const proxy = await running(t, { config: config({ proxy: { inputBudgetTokens: 1000 } }) });
  const body = { model: "zstd-client-model", input: "compressed", stream: false };
  const response = await fetch(`${proxy.baseUrl}/v1/responses`, {
    method: "POST",
    headers: {
      ...auth(),
      "content-type": "application/json",
      "content-encoding": "zstd",
      "x-spm-memory-mode": "off",
      "x-spm-compression-mode": "passthrough",
    },
    body: zstdCompressSync(Buffer.from(JSON.stringify(body))),
  });
  assert.equal(response.status, 200);
  assert.deepEqual(proxy.providerRequest.calls[0].body, body);
  assert.equal(proxy.providerRequest.calls[0].headers["content-encoding"], undefined);
});

test("Anthropic Messages uses x-api-key locally but keeps model downstream", async (t) => {
  const selected = config({
    provider: {
      id: "anthropic",
      name: "Anthropic",
      baseUrl: "https://api.anthropic.com/v1",
      apiStyle: "anthropic_messages",
      authScheme: "x-api-key",
    },
    proxy: { inputBudgetTokens: 1000 },
  });
  const proxy = await running(t, { config: selected });
  const response = await fetch(`${proxy.baseUrl}/v1/messages`, {
    method: "POST",
    headers: {
      "x-api-key": "local-token-0123456789",
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: "claude-client-selection",
      max_tokens: 32,
      messages: [{ role: "user", content: "hello" }],
    }),
  });
  assert.equal(response.status, 200);
  assert.equal(proxy.providerRequest.calls[0].body.model, "claude-client-selection");
  assert.equal(proxy.providerRequest.calls[0].headers["x-api-key"], undefined);
  assert.equal(proxy.providerRequest.calls[0].headers["anthropic-version"], "2023-06-01");
});

test("missing local auth and browser Origin fail before egress", async (t) => {
  const proxy = await running(t);
  const body = JSON.stringify({ model: "x", messages: [{ role: "user", content: "hello" }] });
  const missing = await fetch(`${proxy.baseUrl}/v1/chat/completions`, {
    method: "POST", headers: { "content-type": "application/json" }, body,
  });
  const browser = await fetch(`${proxy.baseUrl}/v1/chat/completions`, {
    method: "POST", headers: { ...auth(), origin: "https://malicious.example", "content-type": "application/json" }, body,
  });
  assert.equal(missing.status, 401);
  assert.equal(browser.status, 403);
  assert.equal(proxy.providerRequest.calls.length, 0);
  assert.equal(proxy.memory.recallCalls.length, 0);
});

test("hosted memory ingest preserves assistant provenance across chunks", async () => {
  const requests = [];
  const fetchImpl = async (_url, options) => {
    requests.push(JSON.parse(options.body));
    return { ok: true, status: 200 };
  };
  const memory = new HostedMemoryClient({
    baseUrl: "https://memory.test",
    apiKey: "test-key",
    fetchImpl,
  });
  const text = `${"a".repeat(11_999)}😀bcdef`;
  await memory.ingest({
    text,
    sourceId: "source",
    sourceKind: "assistant",
    roleSpans: [["assistant", 0, text.length]],
  });
  assert.equal(requests.length, 2);
  assert.deepEqual(requests.map((item) => item.source_id), ["source:0", "source:1"]);
  assert.deepEqual(requests.map((item) => item.source_kind), ["assistant", "assistant"]);
  assert.deepEqual(requests[0].role_spans, [["assistant", 0, 12_000]]);
  assert.equal([...requests[0].text].length, 12_000);
  assert.equal(requests[0].text.endsWith("😀"), true);
  assert.deepEqual(requests[1].role_spans, [["assistant", 0, 5]]);
});
