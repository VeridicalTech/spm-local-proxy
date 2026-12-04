import assert from "node:assert/strict";
import { test } from "node:test";

import { HostedMemoryClient } from "../src/memory.js";

function clientFor(status, body) {
  const calls = [];
  const client = new HostedMemoryClient({
    baseUrl: "https://memory.test",
    apiKey: "spm_live_test",
    fetchImpl: async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body) });
      return {
        status,
        ok: status >= 200 && status < 300,
        json: async () => {
          if (body === undefined) throw new Error("no body");
          return body;
        },
      };
    },
  });
  return { client, calls };
}

test("an empty partition is reported apart from extraction still running", async () => {
  const { client } = clientFor(424, { detail: { code: "PARTITION_EMPTY", user_partition: "p1" } });
  const outcome = await client.recall({ query: "q", contextTokens: 10 });
  assert.equal(outcome.gateReason, "partition_empty");
  assert.equal(outcome.status, "empty");
});

test("a partition whose extraction is still running keeps its own reason", async () => {
  const { client } = clientFor(424, { detail: { code: "NO_READY_EVIDENCE" } });
  assert.equal((await client.recall({ query: "q", contextTokens: 10 })).gateReason, "no_ready_evidence");
});

test("a 424 with no readable body still degrades instead of throwing", async () => {
  const { client } = clientFor(424, undefined);
  assert.equal((await client.recall({ query: "q", contextTokens: 10 })).gateReason, "not_ready");
});

test("recall asks for the bounded depth", async () => {
  const { client, calls } = clientFor(200, { gate_reason: "passed", evidence_count: 1, answer: "a" });
  await client.recall({ query: "q", contextTokens: 10 });
  assert.equal(calls[0].body.depth, "fast");
});

test("a passed gate with no evidence is not an error", async () => {
  const { client } = clientFor(200, { gate_reason: "no_candidate", evidence_count: 0 });
  const outcome = await client.recall({ query: "q", contextTokens: 10 });
  assert.deepEqual([outcome.status, outcome.gateReason], ["empty", "no_candidate"]);
});

test("a rate-limited recall is retried once", async () => {
  let calls = 0;
  const client = new HostedMemoryClient({
    baseUrl: "https://memory.test",
    apiKey: "spm_live_test",
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) {
        return { status: 429, ok: false, headers: { get: () => "0" }, json: async () => ({}) };
      }
      return {
        status: 200,
        ok: true,
        json: async () => ({ gate_reason: "passed", evidence_count: 1, answer: "a" }),
      };
    },
  });
  const outcome = await client.recall({ query: "q", contextTokens: 10 });
  assert.equal(calls, 2);
  assert.equal(outcome.gateReason, "passed");
});

test("a second 429 is returned rather than retried forever", async () => {
  let calls = 0;
  const client = new HostedMemoryClient({
    baseUrl: "https://memory.test",
    apiKey: "spm_live_test",
    fetchImpl: async () => {
      calls += 1;
      return { status: 429, ok: false, headers: { get: () => "0" }, json: async () => ({}) };
    },
  });
  await assert.rejects(() => client.recall({ query: "q", contextTokens: 10 }), /HTTP 429/);
  assert.equal(calls, 2);
});

test("ingest declares the proxy channel on every chunk", async () => {
  const { client, calls } = clientFor(200, { status: "accepted" });
  await client.ingest({ text: "hello world", sourceId: "turn-1" });
  assert.ok(calls.length > 0);
  for (const call of calls) assert.equal(call.body.origin, "proxy");
});
