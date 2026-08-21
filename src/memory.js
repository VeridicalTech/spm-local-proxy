import { createHash } from "node:crypto";

const MEMORY_CHUNK_CODE_POINTS = 12_000;

export function memorySourceIds(sourceId, text) {
  const chunkCount = Math.max(1, Math.ceil([...text].length / MEMORY_CHUNK_CODE_POINTS));
  if (chunkCount === 1) return [sourceId];
  return Array.from({ length: chunkCount }, (_, index) => `${sourceId}:${index}`);
}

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
    if (response.status === 424) {
      return { text: "", status: "empty", gateReason: "upstream_dependency", evidenceRefs: [] };
    }
    if (!response.ok) throw new Error(`SPM recall returned HTTP ${response.status}`);
    const payload = await response.json();
    if (payload?.gate_reason !== "passed" || !Number.isInteger(payload.evidence_count)
      || payload.evidence_count < 1) {
      return {
        text: "",
        status: String(payload?.status || "empty"),
        gateReason: String(payload?.gate_reason || "no_candidate"),
        evidenceRefs: [],
      };
    }
    if (typeof payload.answer !== "string") throw new Error("SPM recall returned an invalid response");
    const evidenceRefs = Array.isArray(payload.evidence_refs)
      ? payload.evidence_refs.filter((item) => item && typeof item.source_id === "string")
        .map((item) => ({ sourceId: item.source_id, readToken: typeof item.read_token === "string" ? item.read_token : "" }))
      : [];
    return {
      text: payload.answer,
      status: String(payload.status || "recalled"),
      gateReason: String(payload.gate_reason || "passed"),
      evidenceRefs,
    };
  }

  async ingest({ text, sourceId, sourceKind = "", roleSpans = [] }) {
    const characters = [...text];
    const chunks = [];
    for (let index = 0; index < characters.length; index += MEMORY_CHUNK_CODE_POINTS) {
      chunks.push(characters.slice(index, index + MEMORY_CHUNK_CODE_POINTS).join(""));
    }
    const sourceIds = memorySourceIds(sourceId, text);
    for (let index = 0; index < chunks.length; index += 1) {
      const id = sourceIds[index];
      const chunkStart = index * MEMORY_CHUNK_CODE_POINTS;
      const chunkEnd = chunkStart + [...chunks[index]].length;
      const chunkSpans = roleSpans.flatMap(([role, start, end]) => {
        const overlapStart = Math.max(start, chunkStart);
        const overlapEnd = Math.min(end, chunkEnd);
        return overlapStart < overlapEnd
          ? [[role, overlapStart - chunkStart, overlapEnd - chunkStart]]
          : [];
      });
      const response = await this.request("/v2/ingest", {
        text: chunks[index],
        source_id: id,
        source_kind: sourceKind,
        role_spans: chunkSpans,
      });
      if (!response.ok) throw new Error(`SPM ingest returned HTTP ${response.status}`);
    }
  }
}

export function memorySourceId(scope, kind, text) {
  const digest = createHash("sha256").update(text, "utf8").digest("hex").slice(0, 24);
  return `gateway:${scope}:${kind}:${digest}`;
}
