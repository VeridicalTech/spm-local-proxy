import { randomUUID, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { zstdDecompressSync } from "node:zlib";

import { HostedMemoryClient, memorySourceId, memorySourceIds } from "./memory.js";
import { USER_PARTITION_PATTERN } from "./config.js";
import { applyElision, elisionCandidates } from "./elision.js";
import {
  ProjectionError,
  compressProjection,
  estimateTokens,
  patchedBody,
  projectRequest,
  truncateTokens,
} from "./projection.js";
import { requestProvider } from "./provider.js";

const MAX_BODY_BYTES = 10 * 1024 * 1024;
// Request-path latency bounds (A1/A4 parity with the hosted gateway, whose
// memory_status_timeout_seconds is 3.0): input captures fan out with bounded
// concurrency under one overall deadline, and Gate-C readiness checks are
// light calls that must not stall the provider request.
const CAPTURE_INPUTS_CONCURRENCY = 8;
const CAPTURE_INPUTS_DEADLINE_MS = 3_000;
const MEMORY_STATUS_TIMEOUT_MS = 3_000;
const POST_ROUTES = new Map([
  ["/v1/chat/completions", ["chat", "/chat/completions"]],
  ["/v1/responses", ["responses", "/responses"]],
  ["/v1/messages", ["messages", "/messages"]],
]);
const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);

function constantEqual(left, right) {
  const a = Buffer.from(left || "");
  const b = Buffer.from(right || "");
  return a.length === b.length && timingSafeEqual(a, b);
}

function incomingToken(request) {
  const authorization = request.headers.authorization || "";
  const [scheme, value] = authorization.split(/\s+/, 2);
  const bearer = scheme?.toLowerCase() === "bearer" ? value : "";
  return [bearer, request.headers["x-api-key"] || ""];
}

function authenticate(request, config) {
  if (!incomingToken(request).some((value) => value && constantEqual(value, config.proxy.localToken))) {
    const error = new Error("Local Proxy authentication failed");
    error.code = "spm_local_auth_invalid";
    error.statusCode = 401;
    throw error;
  }
}

function requestHost(request) {
  try {
    return new URL(`http://${request.headers.host || ""}`).hostname.replace(/^\[|\]$/g, "");
  } catch {
    return "";
  }
}

function errorPayload(protocol, code, message) {
  if (protocol === "messages") {
    return { type: "error", error: { type: code, message } };
  }
  return { error: { message, type: code, code } };
}

function sendJson(response, statusCode, payload, headers = {}) {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  response.writeHead(statusCode, {
    "content-type": "application/json",
    "content-length": String(body.length),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...headers,
  });
  response.end(body);
}

async function readRequestBody(request) {
  const declared = Number(request.headers["content-length"] || 0);
  if (declared > MAX_BODY_BYTES) throw Object.assign(new Error("Request body is too large"), { code: "spm_request_too_large", statusCode: 413 });
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw Object.assign(new Error("Request body is too large"), { code: "spm_request_too_large", statusCode: 413 });
    chunks.push(chunk);
  }
  let bytes = Buffer.concat(chunks);
  if (bytes.subarray(0, 4).equals(Buffer.from([0x28, 0xb5, 0x2f, 0xfd]))) {
    try {
      bytes = zstdDecompressSync(bytes, { maxOutputLength: MAX_BODY_BYTES + 1 });
    } catch (cause) {
      throw Object.assign(new Error("Request body decompression failed"), { code: "spm_invalid_request", statusCode: 422, cause });
    }
    if (bytes.length > MAX_BODY_BYTES) throw Object.assign(new Error("Decompressed request body is too large"), { code: "spm_request_too_large", statusCode: 413 });
  }
  try {
    const body = JSON.parse(bytes.toString("utf8"));
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("not an object");
    return body;
  } catch (cause) {
    throw Object.assign(new Error("Request body must be a JSON object"), { code: "spm_invalid_request", statusCode: 422, cause });
  }
}

function requestModes(request, config) {
  const memoryMode = String(request.headers["x-spm-memory-mode"] || config.proxy.memoryMode).toLowerCase();
  const compressionMode = String(request.headers["x-spm-compression-mode"] || config.proxy.compressionMode).toLowerCase();
  if (!["off", "read", "write", "read-write"].includes(memoryMode)) {
    throw Object.assign(new Error("Unsupported memory mode"), { code: "spm_invalid_memory_mode", statusCode: 422 });
  }
  if (!["passthrough", "shadow", "deterministic"].includes(compressionMode)) {
    throw Object.assign(new Error("Unsupported compression mode"), { code: "spm_invalid_compression_mode", statusCode: 422 });
  }
  return { memoryMode, compressionMode };
}

function forwardHeaders(headers) {
  const denied = new Set(["authorization", "x-api-key", "host", "origin", "content-length", "content-encoding"]);
  const output = {};
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (!denied.has(lower)
      && !["cf-", "x-forwarded-", "x-spm-", "x-vercel-"].some((prefix) => lower.startsWith(prefix))) {
      output[lower] = Array.isArray(value) ? value.join(", ") : String(value);
    }
  }
  return output;
}

async function writeChunk(response, chunk) {
  if (!response.write(chunk)) await once(response, "drain");
}

async function captureText(memory, text, sourceId, sourceKind = "", roleSpans = []) {
  try {
    await memory.ingest({ text, sourceId, sourceKind, roleSpans });
    return true;
  } catch {
    return false;
  }
}

// A1: capture used to await every unit's ingest sequentially before the
// provider request (each with its own 30s timeout), so long agentic histories
// blocked the request path for minutes. Now the units fan out with bounded
// concurrency under one overall deadline; on timeout or failure the caller
// keeps the existing degrade semantics (memoryState "degraded", request still
// forwarded). In-flight ingests are not cancelled -- captureText swallows
// their errors and a completed write still improves later recall.
export async function captureInputs(memory, projection, {
  concurrency = CAPTURE_INPUTS_CONCURRENCY,
  deadlineMs = CAPTURE_INPUTS_DEADLINE_MS,
} = {}) {
  const jobs = [];
  for (const unit of projection.units) {
    if (!unit.captureEligible || !unit.text) continue;
    jobs.push([inputSourceId(projection, unit), unit]);
  }
  if (!jobs.length) return true;
  let ok = true;
  let expired = false;
  let next = 0;
  const deadline = new Promise((resolve) => {
    const timer = setTimeout(() => {
      expired = true;
      resolve();
    }, deadlineMs);
    timer.unref?.();
  });
  const worker = async () => {
    while (!expired && next < jobs.length) {
      const [id, unit] = jobs[next];
      next += 1;
      ok = await captureText(memory, unit.text, id, "input", unit.roleSpans) && ok;
    }
  };
  const workers = Array.from({ length: Math.min(concurrency, jobs.length) }, () => worker());
  await Promise.race([Promise.all(workers), deadline]);
  return ok && !expired;
}

function normalizeRecallOutcome(value) {
  if (typeof value === "string") {
    return { text: value, status: "legacy", gateReason: "legacy_unstructured", evidenceRefs: [] };
  }
  if (!value || typeof value !== "object" || typeof value.text !== "string") {
    throw new Error("SPM recall returned an unsupported value");
  }
  return {
    text: value.text,
    status: String(value.status || "empty"),
    gateReason: String(value.gateReason || "unknown"),
    evidenceRefs: Array.isArray(value.evidenceRefs) ? value.evidenceRefs : [],
  };
}

function inputSourceId(projection, unit) {
  return memorySourceId(
    `local:${projection.protocol}`,
    "input",
    JSON.stringify({ roles: unit.sourceRoles, text: unit.text }),
  );
}

function legacyInputSourceId(projection, unit) {
  return memorySourceId(`local:${projection.protocol}`, "input", unit.text);
}

function assistantOutput(protocol, bytes) {
  let payload;
  try {
    payload = JSON.parse(bytes.toString("utf8"));
  } catch {
    return "";
  }
  if (protocol === "chat") {
    return Array.isArray(payload.choices) ? payload.choices.flatMap((choice) => {
      const content = choice?.message?.content;
      if (typeof content === "string") return [content];
      if (Array.isArray(content)) return content
        .filter((block) => block?.type === "text" && typeof block.text === "string")
        .map((block) => block.text);
      return [];
    }).join("\n") : "";
  }
  if (protocol === "responses") {
    if (typeof payload.output_text === "string") return payload.output_text;
    return Array.isArray(payload.output) ? payload.output
      .filter((item) => item?.type === "message" && [undefined, "assistant"].includes(item.role))
      .flatMap((item) => Array.isArray(item.content) ? item.content
        .filter((block) => block?.type === "output_text" && typeof block.text === "string")
        .map((block) => block.text) : []).join("\n") : "";
  }
  return Array.isArray(payload.content)
    ? payload.content.filter((block) => block?.type === "text" && typeof block.text === "string")
      .map((block) => block.text).join("\n") : "";
}

class SseObserver {
  constructor(protocol) {
    this.protocol = protocol;
    this.buffer = Buffer.alloc(0);
    this.parts = [];
    this.success = false;
  }

  feed(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (true) {
      const lf = this.buffer.indexOf("\n\n");
      const crlf = this.buffer.indexOf("\r\n\r\n");
      let index = -1;
      let width = 0;
      if (lf >= 0 && (crlf < 0 || lf < crlf)) [index, width] = [lf, 2];
      else if (crlf >= 0) [index, width] = [crlf, 4];
      if (index < 0) return;
      const frame = this.buffer.subarray(0, index);
      this.buffer = this.buffer.subarray(index + width);
      this.observe(frame);
    }
  }

  append(value) {
    if (typeof value === "string" && value) this.parts.push(value);
  }

  observe(frame) {
    const data = frame.toString("utf8").replaceAll("\r\n", "\n").split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart()).join("\n");
    if (!data) return;
    if (this.protocol === "chat" && data.trim() === "[DONE]") {
      this.success = true;
      return;
    }
    let event;
    try { event = JSON.parse(data); } catch { return; }
    if (this.protocol === "chat") {
      for (const choice of Array.isArray(event.choices) ? event.choices : []) {
        this.append(choice?.delta?.content);
      }
      return;
    }
    if (this.protocol === "responses") {
      if (event.type === "response.output_text.delta") this.append(event.delta);
      if (event.type === "response.completed") this.success = true;
      return;
    }
    if (event.type === "content_block_delta" && event.delta?.type === "text_delta") {
      this.append(event.delta?.text);
    }
    if (event.type === "message_stop") this.success = true;
  }
}

function spmHeaders({ requestId, memoryMode, memoryState, compressionMode, continuityState, original, forwarded, recalled, elidedItems, elidedTokens }) {
  return {
    "x-spm-local-proxy": "v1",
    "x-spm-request-id": requestId,
    "x-spm-memory-mode": memoryMode,
    "x-spm-memory-state": memoryState,
    "x-spm-compression-mode": compressionMode,
    "x-spm-continuity-state": continuityState,
    "x-spm-original-input-tokens": String(original),
    "x-spm-forwarded-input-tokens": String(forwarded),
    "x-spm-recalled-tokens": String(recalled),
    "x-spm-elided-items": String(elidedItems || 0),
    "x-spm-elided-tokens": String(elidedTokens || 0),
  };
}

function writeUpstreamHeaders(response, upstream, extra = {}) {
  const safe = {};
  const denied = new Set(["connection", "content-length", "set-cookie", "transfer-encoding"]);
  for (const [key, value] of Object.entries(upstream.headers || {})) {
    if (!denied.has(key.toLowerCase())) safe[key.toLowerCase()] = value;
  }
  response.writeHead(upstream.statusCode, {
    ...safe,
    ...extra,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
}

async function relayModelRequest(request, response, config, providerRequest) {
  authenticate(request, config);
  const local = new URL(request.url, "http://localhost");
  const route = `${local.pathname.replace(/^\/v1/, "")}${local.search}`;
  const upstream = await providerRequest({
    config, method: "GET", route, headers: forwardHeaders(request.headers),
  });
  writeUpstreamHeaders(response, upstream, { "x-spm-local-proxy": "v1" });
  try {
    for await (const chunk of upstream.body) await writeChunk(response, chunk);
    response.end();
  } finally {
    upstream.close?.();
  }
}

async function handleModelPost(request, response, config, memory, providerRequest, protocol, route) {
  authenticate(request, config);
  const body = await readRequestBody(request);
  const { memoryMode, compressionMode } = requestModes(request, config);
  // Tool-output elision (0.1.2): stub old tool results whose identical
  // content hosted SPM has already persisted and indexed (Gate C); capture
  // the rest fire-and-forget so later turns can elide them. Elision runs
  // before projection/recall/compression, mirroring the hosted gateway;
  // every downstream path (including compression bypass) forwards the
  // elided body. Best-effort: any failure leaves the body untouched.
  let workingBody = body;
  let elidedInfo = null;
  if (config.proxy.elisionEnabled && memoryMode.includes("write")) {
    try {
      const scope = "local:" + protocol;
      const [elidable, capturable] = elisionCandidates(protocol, body, {
        scope,
        keepRounds: config.proxy.elisionKeepRounds,
      });
      let ready = new Set();
      if (elidable.length) {
        try {
          // Chunk-aware Gate C: outputs above one memory chunk ingest under
          // <sourceId>:<n> identities, so the readiness query must cover every
          // chunk id and a candidate is elidable only when ALL of its chunks
          // are extraction-ready.
          const report = await memory.status(
            elidable.flatMap((entry) => memorySourceIds(entry.candidate.sourceId, entry.candidate.text)),
            { timeoutMs: MEMORY_STATUS_TIMEOUT_MS },
          );
          ready = new Set(report.readySourceIds);
        } catch {
          ready = new Set();
        }
      }
      const fullyReady = (entry) => memorySourceIds(entry.candidate.sourceId, entry.candidate.text)
        .every((sourceId) => ready.has(sourceId));
      const elideNow = elidable.filter(fullyReady);
      const captureQueue = [
        ...capturable,
        ...elidable.filter((entry) => !fullyReady(entry)),
      ].slice(0, config.proxy.elisionCaptureLimit);
      for (const { candidate } of captureQueue) {
        void captureText(
          memory,
          candidate.text,
          candidate.sourceId,
          "tool_output",
          [["assistant", 0, [...candidate.text].length]],
        );
      }
      if (elideNow.length) {
        workingBody = applyElision(protocol, body, { elided: elideNow });
        elidedInfo = {
          items: elideNow.length,
          tokens: elideNow.reduce((sum, entry) => sum + entry.candidate.tokens, 0),
        };
      }
    } catch {
      workingBody = body;
      elidedInfo = null;
    }
  }
  const projection = projectRequest(protocol, workingBody);
  const original = estimateTokens(body);
  let recalledContext = "";
  let recallOutcome = { text: "", status: "off", gateReason: "memory_read_disabled", evidenceRefs: [] };
  let recallFailed = false;
  const projectionBypass = projection.decision === "bypass";
  if (!projectionBypass && memoryMode.includes("read") && projection.newestUserText) {
    try {
      recallOutcome = normalizeRecallOutcome(await memory.recall({
        query: projection.newestUserText,
        contextTokens: original,
      }));
      recalledContext = recallOutcome.status === "recalled" && recallOutcome.gateReason === "passed"
        ? truncateTokens(recallOutcome.text, config.proxy.maxRecalledTokens)
        : "";
    } catch {
      recallFailed = true;
    }
  }
  const compression = compressProjection(projection, {
    inputBudget: config.proxy.inputBudgetTokens,
    recalledContext,
    keepRecentEligible: 2,
  });
  const deterministicBypass = compressionMode === "deterministic" && compression.mode === "bypass";
  let effectiveCompression = compressionMode;
  let continuityState = "not_applicable";
  let forwardedBody;
  // Gate C (A4, hosted parity): a deterministic commit is proven by the memory
  // plane, not by this turn's recall. Every removed unit must be persisted and
  // extraction-ready under at least one known identity (current or legacy
  // 0.1.0); recall coverage no longer gates the commit, so an empty recall no
  // longer forces bypass. The status check fail-closes: any error or any
  // unready chunk means passthrough.
  const removedIdentities = compression.removedUnitIndexes.map((index) => {
    const unit = projection.units[index];
    return [inputSourceId(projection, unit), legacyInputSourceId(projection, unit)]
      .map((sourceId) => memorySourceIds(sourceId, unit.text));
  });
  let removalStatusFailed = false;
  let removalProven = true;
  if (compressionMode === "deterministic" && compression.removedUnitCount > 0) {
    if (memoryMode === "off") {
      // Fail closed without touching the memory plane: with memory disabled
      // the caller opted out of SPM entirely, so removal can never be proven
      // and no readiness probe may be emitted (hosted parity would probe
      // anyway; local stays conservative).
      removalProven = false;
    } else {
      let ready = new Set();
      try {
        const report = await memory.status(
          [...new Set(removedIdentities.flat(2))],
          { timeoutMs: MEMORY_STATUS_TIMEOUT_MS },
        );
        ready = new Set(report.readySourceIds);
      } catch {
        removalStatusFailed = true;
      }
      removalProven = removedIdentities.every((identities) => identities
        .some((chunkIds) => chunkIds.every((sourceId) => ready.has(sourceId))));
    }
  }
  const unprovenRemoval = compressionMode === "deterministic"
    && compression.removedUnitCount > 0
    && !removalProven;
  if (recallFailed || projectionBypass || deterministicBypass || unprovenRemoval) {
    effectiveCompression = "passthrough";
    forwardedBody = structuredClone(workingBody);
    continuityState = recallFailed || removalStatusFailed ? "bypassed_recall_degraded"
      : projectionBypass ? "bypassed_provider_state"
        : deterministicBypass ? "bypassed_protected_context"
          : "bypassed_sources_not_ready";
  } else if (compressionMode === "deterministic") {
    forwardedBody = compression.body;
    continuityState = compression.removedUnitCount ? "committed" : "not_needed";
  } else if (compressionMode === "passthrough" && recalledContext) {
    forwardedBody = patchedBody(projection, { untrustedContext: recalledContext });
    continuityState = "not_applicable";
  } else {
    forwardedBody = structuredClone(workingBody);
    continuityState = compressionMode === "shadow" ? "shadow_only" : "not_applicable";
  }
  if (elidedInfo && continuityState !== "committed") continuityState = "elided_tool_output";
  let inputCaptureOk = true;
  if (memoryMode.includes("write")) inputCaptureOk = await captureInputs(memory, projection);
  const upstream = await providerRequest({
    config,
    method: "POST",
    route,
    body: forwardedBody,
    headers: forwardHeaders(request.headers),
  });
  const requestId = String(request.headers["x-request-id"] || `spm_local_${randomUUID()}`);
  const metrics = {
    requestId,
    memoryMode,
    compressionMode: effectiveCompression,
    continuityState,
    original,
    forwarded: estimateTokens(forwardedBody),
    recalled: estimateTokens(recalledContext),
    elidedItems: elidedInfo ? elidedInfo.items : 0,
    elidedTokens: elidedInfo ? elidedInfo.tokens : 0,
  };
  if (body.stream === true) {
    const observer = new SseObserver(protocol);
    const state = recallFailed || !inputCaptureOk ? "degraded"
      : memoryMode.includes("write") ? "pending"
        : metrics.recalled ? "recalled" : memoryMode.includes("read") ? "empty" : "off";
    writeUpstreamHeaders(response, upstream, spmHeaders({ ...metrics, memoryState: state }));
    try {
      for await (const chunk of upstream.body) {
        observer.feed(chunk);
        await writeChunk(response, chunk);
      }
      response.end();
    } finally {
      upstream.close?.();
      if (memoryMode.includes("write") && observer.success && observer.parts.length) {
        const text = observer.parts.join("");
        await captureText(
          memory,
          text,
          memorySourceId("local", "assistant", text),
          "assistant",
          [["assistant", 0, [...text].length]],
        );
      }
    }
    return;
  }
  const chunks = [];
  try {
    for await (const chunk of upstream.body) chunks.push(chunk);
  } finally {
    upstream.close?.();
  }
  const bytes = Buffer.concat(chunks);
  let outputCaptureOk = true;
  if (memoryMode.includes("write") && upstream.statusCode >= 200 && upstream.statusCode < 300) {
    const text = assistantOutput(protocol, bytes);
    if (text) outputCaptureOk = await captureText(
      memory,
      text,
      memorySourceId("local", "assistant", text),
      "assistant",
      [["assistant", 0, [...text].length]],
    );
  }
  const state = recallFailed || !inputCaptureOk || !outputCaptureOk ? "degraded"
    : memoryMode.includes("write") ? "captured"
      : metrics.recalled ? "recalled" : memoryMode.includes("read") ? "empty" : "off";
  writeUpstreamHeaders(response, upstream, spmHeaders({ ...metrics, memoryState: state }));
  response.end(bytes);
}

export function createGateway({
  config,
  memory = new HostedMemoryClient({
    baseUrl: config.spm.baseUrl,
    apiKey: config.spm.apiKey,
    userPartition: config.spm.userPartition || "",
  }),
  providerRequest = requestProvider,
} = {}) {
  return createServer(async (request, response) => {
    let protocol = "chat";
    try {
      const host = requestHost(request);
      if (!LOOPBACK.has(host)) throw Object.assign(new Error("Local Proxy Host is forbidden"), { code: "spm_local_host_forbidden", statusCode: 403 });
      if (request.headers.origin) throw Object.assign(new Error("Browser-origin requests are forbidden"), { code: "spm_local_browser_forbidden", statusCode: 403 });
      // Optional per-request end-user partition. An invalid value fails the
      // request closed: silently falling back to the configured partition
      // would mix one user's memory into another user's space.
      let requestMemory = memory;
      const partitionHeader = request.headers["x-spm-user-partition"];
      if (typeof partitionHeader === "string" && partitionHeader.trim()) {
        const partition = partitionHeader.trim();
        if (!USER_PARTITION_PATTERN.test(partition)) {
          throw Object.assign(
            new Error("x-spm-user-partition must match ^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$"),
            { code: "spm_invalid_user_partition", statusCode: 400 },
          );
        }
        requestMemory = memory.withPartition(partition);
      }
      const local = new URL(request.url, "http://localhost");
      if (request.method === "GET" && ["/health", "/livez"].includes(local.pathname)) {
        sendJson(response, 200, local.pathname === "/livez" ? { status: "ok" } : {
          status: "ok",
          provider: config.provider.id,
          base_url: config.provider.baseUrl,
          api_style: config.provider.apiStyle,
          models: "downstream",
        });
        return;
      }
      if (request.method === "GET" && /^\/v1\/models(?:\/|$)/.test(local.pathname)) {
        await relayModelRequest(request, response, config, providerRequest);
        return;
      }
      const target = POST_ROUTES.get(local.pathname);
      if (request.method !== "POST" || !target) {
        sendJson(response, 404, errorPayload("chat", "spm_not_found", "Route not found"));
        return;
      }
      [protocol] = target;
      const expected = protocol === "messages" ? "anthropic_messages" : "openai_compatible";
      if (config.provider.apiStyle !== expected) {
        throw Object.assign(new Error("Request protocol is incompatible with the configured provider"), { code: "spm_provider_route_invalid", statusCode: 422 });
      }
      await handleModelPost(request, response, config, requestMemory, providerRequest, protocol, target[1]);
    } catch (error) {
      if (response.headersSent) {
        response.destroy();
        return;
      }
      const code = error instanceof ProjectionError ? error.code : error.code || "spm_local_proxy_unavailable";
      const status = error instanceof ProjectionError ? 422 : error.statusCode || 503;
      const message = status >= 500 ? "Local Proxy request failed" : error.message;
      sendJson(response, status, errorPayload(protocol, code, message));
    }
  });
}

export async function listenGateway(server, { host, port }) {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });
  return server;
}
