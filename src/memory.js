import { createHash } from "node:crypto";

export class HostedMemoryClient {
  constructor({ baseUrl, apiKey, fetchImpl = globalThis.fetch, timeoutMs = 30_000 }) {
    this.baseUrl = baseUrl.replace(/\/$/, "");
    this.apiKey = apiKey;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
  }

  async request(path, body) {
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(this.timeoutMs),
      headers: {
        authorization: `Bearer ${this.apiKey}`,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify(body),
    });
    return response;
  }

  async recall({ query, contextTokens }) {
    const response = await this.request("/v2/recall", {
      query: query.slice(0, 2000),
      top_k: 6,
      context_tokens: Math.max(1, Math.min(contextTokens, 1_000_000)),
    });
    if (response.status === 424) return "";
    if (!response.ok) throw new Error(`SPM recall returned HTTP ${response.status}`);
    const payload = await response.json();
    if (payload?.gate_reason !== "passed" || !Number.isInteger(payload.evidence_count)
      || payload.evidence_count < 1) return "";
    if (typeof payload.answer !== "string") throw new Error("SPM recall returned an invalid response");
    return payload.answer;
  }

  async ingest({ text, sourceId }) {
    const chunks = [];
    for (let index = 0; index < text.length; index += 12_000) chunks.push(text.slice(index, index + 12_000));
    for (let index = 0; index < chunks.length; index += 1) {
      const id = chunks.length === 1 ? sourceId : `${sourceId}:${index}`;
      const response = await this.request("/v2/ingest", { text: chunks[index], source_id: id });
      if (!response.ok) throw new Error(`SPM ingest returned HTTP ${response.status}`);
    }
  }
}

export function memorySourceId(scope, kind, text) {
  const digest = createHash("sha256").update(text, "utf8").digest("hex").slice(0, 24);
  return `gateway:${scope}:${kind}:${digest}`;
}
