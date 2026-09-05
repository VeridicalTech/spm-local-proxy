import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";

import { validateConfig, validateUserPartition } from "../src/config.js";
import { createGateway, listenGateway } from "../src/gateway.js";
import { HostedMemoryClient } from "../src/memory.js";

/* ---------- validateUserPartition ---------- */

test("user partition validation mirrors the hosted contract", () => {
  assert.equal(validateUserPartition(undefined), "");
  assert.equal(validateUserPartition(""), "");
  assert.equal(validateUserPartition("  "), "");
  assert.equal(validateUserPartition("user-123"), "user-123");
  assert.equal(validateUserPartition("a.b:c@d_e"), "a.b:c@d_e");
  assert.equal(validateUserPartition("x".repeat(128)), "x".repeat(128));
  assert.throws(() => validateUserPartition("-leading-dash"), /must match/);
  assert.throws(() => validateUserPartition("has space"), /must match/);
  assert.throws(() => validateUserPartition("x".repeat(129)), /must match/);
  assert.throws(() => validateUserPartition(42), /must be a string/);
});

test("validateConfig carries and validates spm.userPartition", () => {
  const base = {
    spm: { apiKey: "k", baseUrl: "https://api.spmos.ai", userPartition: "user-123" },
    provider: {
      id: "openai", name: "OpenAI", source: "byo", baseUrl: "https://api.openai.com/v1",
      apiStyle: "openai_compatible", authScheme: "bearer", apiKey: "p",
    },
    proxy: { localToken: "local-token-0123456789" },
  };
  assert.equal(validateConfig(base).spm.userPartition, "user-123");
  assert.equal(validateConfig({ ...base, spm: { ...base.spm, userPartition: undefined } }).spm.userPartition, "");
  assert.throws(
    () => validateConfig({ ...base, spm: { ...base.spm, userPartition: "bad partition" } }),
    /must match/,
  );
});

/* ---------- HostedMemoryClient partition fields ---------- */

function recordingFetch(calls) {
  return async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    if (url.endsWith("/v2/recall")) {
      return new Response(JSON.stringify({
        answer: "fact",
        status: "recalled",
        gate_reason: "passed",
        evidence_count: 1,
        evidence_refs: [],
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.endsWith("/v2/ingest")) {
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }
    // MCP initialize / tools-call
    return new Response(
      "data: " + JSON.stringify({ result: { structuredContent: { ready_source_ids: [] } } }) + "\n",
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
  };
}

test("memory client sends user_partition on recall, ingest, and status when configured", async () => {
  const calls = [];
  const client = new HostedMemoryClient({
    baseUrl: "https://api.spmos.ai",
    apiKey: "key",
    userPartition: "user-123",
    fetchImpl: recordingFetch(calls),
  });
  await client.recall({ query: "hello", contextTokens: 10 });
  await client.ingest({ text: "some memory", sourceId: "src-1" });
  await client.status(["src-1"]);
  assert.equal(calls[0].body.user_partition, "user-123");
  assert.equal(calls[1].body.user_partition, "user-123");
  // mcpCall: init has no partition, tools/call args carry it
  const toolCall = calls.find((c) => c.body.method === "tools/call");
  assert.equal(toolCall.body.params.arguments.user_partition, "user-123");
});

test("memory client omits user_partition by default; withPartition isolates", async () => {
  const calls = [];
  const client = new HostedMemoryClient({
    baseUrl: "https://api.spmos.ai",
    apiKey: "key",
    fetchImpl: recordingFetch(calls),
  });
  await client.recall({ query: "hello", contextTokens: 10 });
  assert.equal("user_partition" in calls[0].body, false);

  const scoped = client.withPartition("user-456");
  await scoped.recall({ query: "hello", contextTokens: 10 });
  assert.equal(calls[1].body.user_partition, "user-456");
  assert.equal(client.userPartition, "");
  assert.equal(scoped.userPartition, "user-456");
});

/* ---------- gateway per-request partition header ---------- */

class PartitionAwareMemory {
  constructor() {
    this.recallCalls = [];
    this.partition = "";
  }

  withPartition(partition) {
    const clone = new PartitionAwareMemory();
    clone.partition = partition;
    clone.recallCalls = this.recallCalls;
    return clone;
  }

  async recall(args) {
    this.recallCalls.push({ ...args, partition: this.partition });
    return { text: "", status: "empty", gateReason: "no_candidate", evidenceRefs: [] };
  }

  async ingest() { return true; }

  async status() { return { readySourceIds: [] }; }
}

function gatewayConfig() {
  return validateConfig({
    spm: { apiKey: "spm-memory-key", baseUrl: "https://api.spmos.ai" },
    provider: {
      id: "openai", name: "OpenAI", source: "models.dev", baseUrl: "https://api.openai.com/v1",
      apiStyle: "openai_compatible", authScheme: "bearer", apiKey: "provider-secret",
    },
    proxy: {
      host: "127.0.0.1", port: 8765, localToken: "local-token-0123456789",
      inputBudgetTokens: 100, maxRecalledTokens: 512,
      memoryMode: "read-write", compressionMode: "passthrough",
    },
  });
}

async function postChat(proxy, headers = {}) {
  return proxy.fetch("/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer local-token-0123456789", ...headers },
    body: JSON.stringify({ model: "gpt-test", messages: [{ role: "user", content: "hi there" }] }),
  });
}

async function startProxy(memory) {
  const providerRequest = async () => ({
    statusCode: 200,
    headers: { "content-type": "application/json" },
    body: Readable.from([
      Buffer.from(JSON.stringify({ choices: [{ message: { content: "assistant answer" } }] })),
    ]),
    close() {},
  });
  const server = createGateway({ config: gatewayConfig(), memory, providerRequest });
  await listenGateway(server, { host: "127.0.0.1", port: 0 });
  const { port } = server.address();
  return {
    fetch: (path, init) => fetch(`http://127.0.0.1:${port}${path}`, init),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test("x-spm-user-partition scopes that request's memory calls", async (t) => {
  const memory = new PartitionAwareMemory();
  const proxy = await startProxy(memory);
  t.after(proxy.close);
  const response = await postChat(proxy, { "x-spm-user-partition": "user-789" });
  assert.equal(response.status, 200);
  assert.equal(memory.recallCalls.length, 1);
  assert.equal(memory.recallCalls[0].partition, "user-789");
});

test("invalid x-spm-user-partition fails closed with 400", async (t) => {
  const memory = new PartitionAwareMemory();
  const proxy = await startProxy(memory);
  t.after(proxy.close);
  const response = await postChat(proxy, { "x-spm-user-partition": "bad partition!" });
  assert.equal(response.status, 400);
  const body = await response.json();
  assert.equal(body.error.code, "spm_invalid_user_partition");
  assert.equal(memory.recallCalls.length, 0);
});

test("requests without the header use the configured (empty) partition", async (t) => {
  const memory = new PartitionAwareMemory();
  const proxy = await startProxy(memory);
  t.after(proxy.close);
  const response = await postChat(proxy);
  assert.equal(response.status, 200);
  assert.equal(memory.recallCalls[0].partition, "");
});
