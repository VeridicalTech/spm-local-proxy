import { estimateTokens } from "./projection.js";
import { memorySourceId } from "./memory.js";

// Tool-output elision (0.1.2): local port of the hosted gateway rule.
// Agentic histories are mostly old tool outputs; the exchange-unit
// compressor cannot touch them (protected units veto the request), so
// elision works at item level: tool RESULTS older than K assistant rounds
// are replaced with a bounded stub, but only when the identical content is
// already persisted in hosted SPM and extraction-ready (Gate C). The model
// can always retrieve the original through memory recall by source id.

export const MIN_OUTPUT_CHARS = 200;
// 48k chars = 4 memory chunks (MEMORY_CHUNK_CODE_POINTS = 12_000 code points;
// BMP text has one code point per UTF-16 char). The old 12k ceiling excluded
// exactly the largest token holders from elision; chunked ingest in memory.js
// already covers the larger payloads, and the gateway Gate-C readiness check
// requires every chunk id to be ready before eliding.
export const MAX_OUTPUT_CHARS = 48_000;

export function elisionStub(sourceId, tokens) {
  return "[SPM: tool output elided — " + tokens + " tokens retrievable via memory recall "
    + "(source " + sourceId + "). Ask for this source or re-run the tool if the full "
    + "content is needed.]";
}

export function toolOutputSourceId(scope, text) {
  return memorySourceId(scope, "tool_output", text);
}

function walkChat(messages, keepRounds, scope) {
  const elidable = [];
  const capturable = [];
  let roundsAfter = 0;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const item = messages[index];
    if (!item || typeof item !== "object") continue;
    if (item.role === "assistant") { roundsAfter += 1; continue; }
    if (item.role !== "tool") continue;
    const text = typeof item.content === "string" ? item.content : "";
    if (text.length < MIN_OUTPUT_CHARS || text.length > MAX_OUTPUT_CHARS) continue;
    const candidate = { item, sourceId: toolOutputSourceId(scope, text), text, tokens: estimateTokens(item) };
    (roundsAfter >= keepRounds ? elidable : capturable).push({ index, candidate });
  }
  elidable.reverse();
  capturable.reverse();
  return [elidable, capturable];
}

function walkResponses(items, keepRounds, scope) {
  const elidable = [];
  const capturable = [];
  let roundsAfter = 0;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (!item || typeof item !== "object") continue;
    if (item.type === "message" && item.role === "assistant") { roundsAfter += 1; continue; }
    if (item.type !== "function_call_output") continue;
    const text = typeof item.output === "string" ? item.output : "";
    if (text.length < MIN_OUTPUT_CHARS || text.length > MAX_OUTPUT_CHARS) continue;
    const candidate = { item, sourceId: toolOutputSourceId(scope, text), text, tokens: estimateTokens(item) };
    (roundsAfter >= keepRounds ? elidable : capturable).push({ index, candidate });
  }
  elidable.reverse();
  capturable.reverse();
  return [elidable, capturable];
}

function anthropicToolResultText(block) {
  const content = block.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const texts = [];
    for (const sub of content) {
      if (!sub || typeof sub !== "object" || sub.type !== "text" || typeof sub.text !== "string") return null;
      texts.push(sub.text);
    }
    return texts.join(String.fromCharCode(10));
  }
  return null;
}

function walkAnthropic(messages, keepRounds, scope) {
  // The block is never removed -- Anthropic requires every tool_use to keep
  // its paired tool_result -- so elision replaces only the block CONTENT,
  // leaving tool_use_id pairing intact. Blocks with cache_control are
  // skipped: they are deliberate prompt-cache breakpoints.
  const elidable = [];
  const capturable = [];
  let roundsAfter = 0;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const item = messages[index];
    if (!item || typeof item !== "object") continue;
    if (item.role === "assistant") { roundsAfter += 1; continue; }
    if (item.role !== "user" || !Array.isArray(item.content)) continue;
    item.content.forEach((block, blockIndex) => {
      if (!block || typeof block !== "object" || block.type !== "tool_result") return;
      if (block.cache_control) return;
      const text = anthropicToolResultText(block);
      if (text === null || text.length < MIN_OUTPUT_CHARS || text.length > MAX_OUTPUT_CHARS) return;
      const candidate = {
        item,
        sourceId: toolOutputSourceId(scope, text),
        text,
        tokens: estimateTokens({ t: text }),
        blockIndex,
      };
      (roundsAfter >= keepRounds ? elidable : capturable).push({ index, candidate });
    });
  }
  elidable.reverse();
  capturable.reverse();
  return [elidable, capturable];
}

export function elisionCandidates(protocol, body, { scope, keepRounds }) {
  if (!Number.isInteger(keepRounds) || keepRounds < 1) {
    throw new Error("keepRounds must be a positive integer");
  }
  if (protocol === "chat" && Array.isArray(body.messages)) {
    return walkChat(body.messages, keepRounds, scope);
  }
  if (protocol === "responses" && Array.isArray(body.input)) {
    return walkResponses(body.input, keepRounds, scope);
  }
  if (protocol === "messages" && Array.isArray(body.messages)) {
    return walkAnthropic(body.messages, keepRounds, scope);
  }
  return [[], []];
}

export function applyElision(protocol, body, { elided }) {
  const result = structuredClone(body);
  const collectionName = protocol === "responses" ? "input" : "messages";
  const collection = result[collectionName];
  if (!Array.isArray(collection)) return result;
  for (const { index, candidate } of elided) {
    if (index < 0 || index >= collection.length) continue;
    const item = collection[index];
    if (!item || typeof item !== "object") continue;
    const stub = elisionStub(candidate.sourceId, candidate.tokens);
    if (protocol === "chat" && item.role === "tool") {
      item.content = stub;
    } else if (protocol === "responses" && item.type === "function_call_output") {
      item.output = stub;
    } else if (protocol === "messages" && Number.isInteger(candidate.blockIndex)) {
      const content = item.content;
      const block = Array.isArray(content) ? content[candidate.blockIndex] : null;
      if (block && typeof block === "object" && block.type === "tool_result") {
        block.content = stub;
      }
    }
  }
  return result;
}
