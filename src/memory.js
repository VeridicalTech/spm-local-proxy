import { createHash } from "node:crypto";

const MEMORY_CHUNK_CODE_POINTS = 12_000;

export function memorySourceIds(sourceId, text) {
  const chunkCount = Math.max(1, Math.ceil([...text].length / MEMORY_CHUNK_CODE_POINTS));
  if (chunkCount === 1) return [sourceId];
  return Array.from({ length: chunkCount }, (_, index) => `${sourceId}:${index}`);
}

export class HostedMemoryClient {
  constructor({ baseUrl, apiKey, userPartition = "", fetchImpl = globalThis.fetch, timeoutMs = 30_000 }) {
    this.baseUrl = baseUrl.replace(/\/$/, "");
    this.apiKey = apiKey;
    this.userPartition = userPartition;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
  }

  // A per-request partition override shares the transport but never mutates
  // the configured client: cross-partition memory mixing is a data-integrity
  // failure, so the scoped client is always a separate object.
  withPartition(userPartition) {
    return new HostedMemoryClient({
      baseUrl: this.baseUrl,
      apiKey: this.apiKey,
      userPartition,
      fetchImpl: this.fetchImpl,
      timeoutMs: this.timeoutMs,
    });
  }

  partitionFields() {
    return this.userPartition ? { user_partition: this.userPartition } : {};
  }

  async request(path, body) {
    // One retry on 429. A turn costs a recall plus an ingest or two, so a
    // low-rate plan hits its own ceiling during ordinary use and the turn
    // would otherwise lose memory entirely. The retry honours Retry-After,
    // capped so a hint of a minute does not stall the turn.
    for (let attempt = 0; ; attempt += 1) {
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
      if (response.status !== 429 || attempt >= 1) return response;
      const hinted = Number(response.headers?.get?.("retry-after"));
      const waitMs = Math.min(Number.isFinite(hinted) && hinted > 0 ? hinted * 1000 : 750, 2_500);
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }

  async recall({ query, contextTokens }) {
    const response = await this.request("/v2/recall", {
      query: query.slice(0, 2000),
      top_k: 6,
      // A proxy recalls on every turn, so it asks for the bounded path: the
      // account default can be `auto`, which may escalate to selector rounds
      // and outrun this client's timeout on a large tenant.
      depth: "fast",
      context_tokens: Math.max(1, Math.min(contextTokens, 1_000_000)),
      ...this.partitionFields(),
    });
    if (response.status === 424) {
      // 424 carries two codes and they are not the same condition: an empty
      // partition is the reader's to fix, extraction still running is a wait.
      // Upstream trouble is 503, not 424.
      let code = "";
      try {
        const detail = await response.json();
        code = String(detail?.detail?.code || "");
      } catch {
        code = "";
      }
      const gateReason = code === "PARTITION_EMPTY"
        ? "partition_empty"
        : code === "NO_READY_EVIDENCE" ? "no_ready_evidence" : "not_ready";
      return { text: "", status: "empty", gateReason, evidenceRefs: [] };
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
        // Declare the channel: the public route labels an undeclared caller
        // "ingest", which would hide that this text came off a model proxy.
        origin: "proxy",
        ...this.partitionFields(),
      });
      if (!response.ok) throw new Error(`SPM ingest returned HTTP ${response.status}`);
    }
  }

  async mcpCall(toolName, args) {
    const headers = {
      authorization: "Bearer " + this.apiKey,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    const init = await this.fetchImpl(this.baseUrl + "/mcp", {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(this.timeoutMs),
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "spm-local-proxy", version: "0" },
        },
      }),
    });
    if (!init.ok) throw new Error("SPM MCP initialize returned HTTP " + init.status);
    const response = await this.fetchImpl(this.baseUrl + "/mcp", {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(this.timeoutMs),
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: toolName, arguments: args },
      }),
    });
    if (!response.ok) throw new Error("SPM MCP tools/call returned HTTP " + response.status);
    const raw = await response.text();
    for (const line of raw.split(String.fromCharCode(10))) {
      if (line.startsWith("data:")) return JSON.parse(line.slice(5).trim());
    }
    return JSON.parse(raw);
  }

  // Readiness check (Gate C): which candidate source ids are persisted and
  // extraction-ready. Elision must only stub outputs the memory plane can
  // actually serve back.
  async status(sourceIds) {
    const result = await this.mcpCall("status", { source_ids: sourceIds, ...this.partitionFields() });
    let payload = result && result.result && result.result.structuredContent;
    if (!payload) {
      const content = result && result.result && result.result.content;
      const text = content && content[0] && content[0].text;
      payload = {};
      if (typeof text === "string") {
        try { payload = JSON.parse(text); } catch { payload = {}; }
      }
    }
    const ready = Array.isArray(payload.ready_source_ids) ? payload.ready_source_ids : [];
    return { readySourceIds: ready.map(String) };
  }
}

export function memorySourceId(scope, kind, text) {
  const digest = createHash("sha256").update(text, "utf8").digest("hex").slice(0, 24);
  return `gateway:${scope}:${kind}:${digest}`;
}
