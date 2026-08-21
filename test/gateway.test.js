import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import { zstdCompressSync } from "node:zlib";

import { validateConfig } from "../src/config.js";
import { createGateway, listenGateway } from "../src/gateway.js";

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
  constructor() {
    this.recallCalls = [];
    this.ingests = [];
    this.failRecall = false;
  }

  async recall(args) {
    this.recallCalls.push(args);
    if (this.failRecall) throw new Error("memory unavailable");
    return "remembered preference";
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
  const proxy = await running(t);
  const body = {
    model: "chosen-entirely-by-harness",
    messages: [
      { role: "user", content: "old question ".repeat(50) },
      { role: "assistant", content: "old answer ".repeat(50) },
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
