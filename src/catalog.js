import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { configPath } from "./config.js";

export const MODELS_DEV_URL = "https://cdn.jsdelivr.net/gh/anomalyco/models.dev@dev/models.json";
const MAX_BYTES = 16 * 1024 * 1024;
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

const REVIEWED = {
  openai: ["OpenAI", "https://api.openai.com/v1", "openai_compatible", "bearer"],
  anthropic: ["Anthropic", "https://api.anthropic.com/v1", "anthropic_messages", "x-api-key"],
  deepseek: ["DeepSeek", "https://api.deepseek.com/v1", "openai_compatible", "bearer"],
  openrouter: ["OpenRouter", "https://openrouter.ai/api/v1", "openai_compatible", "bearer"],
  groq: ["Groq", "https://api.groq.com/openai/v1", "openai_compatible", "bearer"],
  mistral: ["Mistral", "https://api.mistral.ai/v1", "openai_compatible", "bearer"],
  xai: ["xAI", "https://api.x.ai/v1", "openai_compatible", "bearer"],
  togetherai: ["Together AI", "https://api.together.xyz/v1", "openai_compatible", "bearer"],
  "fireworks-ai": ["Fireworks AI", "https://api.fireworks.ai/inference/v1", "openai_compatible", "bearer"],
  moonshotai: ["Moonshot AI", "https://api.moonshot.cn/v1", "openai_compatible", "bearer"],
  alibaba: ["Alibaba DashScope", "https://dashscope.aliyuncs.com/compatible-mode/v1", "openai_compatible", "bearer"],
};

export function catalogCachePath(env = process.env) {
  return join(dirname(configPath(env)), "models-dev-providers.json");
}

function text(value) {
  return typeof value === "string" ? value.trim() : "";
}

export function parseCatalog(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("models.dev returned an invalid catalog");
  }
  let entries;
  if (Object.hasOwn(payload, "data")) {
    if (!Array.isArray(payload.data)) throw new Error("models.dev returned an invalid catalog");
    const modelCounts = new Map();
    for (const raw of payload.data) {
      const modelId = text(raw?.id);
      const separator = modelId.indexOf("/");
      if (separator <= 0 || separator === modelId.length - 1) continue;
      const providerId = modelId.slice(0, separator);
      modelCounts.set(providerId, (modelCounts.get(providerId) || 0) + 1);
    }
    entries = [...modelCounts].map(([id, modelCount]) => [id, { id, modelCount }]);
  } else {
    entries = Object.entries(payload);
  }
  return entries.map(([key, raw]) => {
    const value = raw && typeof raw === "object" ? raw : {};
    const id = text(value.id) || key;
    const reviewed = REVIEWED[id] || REVIEWED[key];
    const rawBaseUrl = text(value.api) || text(value.base_url) || text(value.baseURL);
    const models = Number.isInteger(value.modelCount)
      ? value.modelCount
      : value.models && typeof value.models === "object"
        ? Object.keys(value.models).length : 0;
    return {
      id,
      name: reviewed?.[0] || text(value.name) || id,
      baseUrl: reviewed?.[1] || rawBaseUrl,
      apiStyle: reviewed?.[2] || "",
      authScheme: reviewed?.[3] || "",
      reviewed: Boolean(reviewed),
      modelCount: models,
      docs: text(value.doc) || text(value.docs),
      env: Array.isArray(value.env) ? value.env.map(String) : [],
    };
  }).sort((left, right) => left.name.localeCompare(right.name));
}

async function fetchPayload(fetchImpl, url = MODELS_DEV_URL) {
  let current = new URL(url);
  const trustedOrigin = current.origin;
  for (let redirects = 0; redirects < 3; redirects += 1) {
    const response = await fetchImpl(current, {
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
      headers: { accept: "application/json" },
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const next = new URL(response.headers.get("location"), current);
      if (next.protocol !== "https:" || next.origin !== trustedOrigin) {
        throw new Error("models.dev redirect left the trusted origin");
      }
      current = next;
      continue;
    }
    if (!response.ok) throw new Error(`models.dev returned HTTP ${response.status}`);
    const declared = Number(response.headers.get("content-length") || 0);
    if (declared > MAX_BYTES) throw new Error("models.dev catalog exceeds the size limit");
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > MAX_BYTES) throw new Error("models.dev catalog exceeds the size limit");
    return JSON.parse(new TextDecoder().decode(bytes));
  }
  throw new Error("models.dev redirect chain did not resolve");
}

async function writeCache(path, catalog) {
  const wrapper = {
    version: 1,
    fetchedAt: new Date().toISOString(),
    providers: catalog,
  };
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(temporary, `${JSON.stringify(wrapper)}\n`, { mode: 0o600, flag: "wx" });
  await rename(temporary, path);
  await chmod(path, 0o600).catch(() => {});
}

export async function getProviderCatalog({
  fetchImpl = globalThis.fetch,
  cachePath = catalogCachePath(),
  refresh = false,
} = {}) {
  if (!refresh) {
    try {
      const cached = JSON.parse(await readFile(cachePath, "utf8"));
      const age = Date.now() - Date.parse(cached.fetchedAt);
      if (cached.version === 1 && Array.isArray(cached.providers) && age < CACHE_TTL_MS) {
        return { providers: cached.providers, source: "cache", fetchedAt: cached.fetchedAt };
      }
    } catch {}
  }
  try {
    const providers = parseCatalog(await fetchPayload(fetchImpl));
    if (!providers.length) throw new Error("models.dev catalog is empty");
    await writeCache(cachePath, providers);
    return { providers, source: "models.dev", fetchedAt: new Date().toISOString() };
  } catch (error) {
    try {
      const cached = JSON.parse(await readFile(cachePath, "utf8"));
      if (cached.version === 1 && Array.isArray(cached.providers)) {
        return { providers: cached.providers, source: "stale-cache", fetchedAt: cached.fetchedAt };
      }
    } catch {}
    throw error;
  }
}
