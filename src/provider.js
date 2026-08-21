import { lookup } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";

const blocked = new BlockList();
for (const [network, prefix, family] of [
  ["0.0.0.0", 8, "ipv4"], ["10.0.0.0", 8, "ipv4"], ["100.64.0.0", 10, "ipv4"],
  ["127.0.0.0", 8, "ipv4"], ["169.254.0.0", 16, "ipv4"], ["172.16.0.0", 12, "ipv4"],
  ["192.0.0.0", 24, "ipv4"], ["192.0.2.0", 24, "ipv4"], ["192.88.99.0", 24, "ipv4"],
  ["192.168.0.0", 16, "ipv4"],
  ["198.18.0.0", 15, "ipv4"], ["198.51.100.0", 24, "ipv4"], ["203.0.113.0", 24, "ipv4"],
  ["224.0.0.0", 4, "ipv4"], ["240.0.0.0", 4, "ipv4"],
  ["::", 128, "ipv6"], ["::1", 128, "ipv6"], ["2001::", 23, "ipv6"],
  ["2001:db8::", 32, "ipv6"], ["2002::", 16, "ipv6"], ["3fff::", 20, "ipv6"],
  ["fc00::", 7, "ipv6"], ["fe80::", 10, "ipv6"], ["ff00::", 8, "ipv6"],
]) blocked.addSubnet(network, prefix, family);

const globalUnicastV6 = new BlockList();
// Keep provider egress on ordinary global unicast. Translation, transition,
// and other special-purpose IPv6 space fails closed even when locally routed.
globalUnicastV6.addSubnet("2000::", 3, "ipv6");

export function validateProviderBaseUrl(value) {
  const parsed = new URL(value);
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || !parsed.hostname) {
    throw new Error("Provider Base URL must be HTTPS and must not contain user info");
  }
  return parsed;
}

export function isPublicAddress(address) {
  const family = isIP(address);
  if (!family || address.toLowerCase().startsWith("::ffff:")) return false;
  if (family === 6 && !globalUnicastV6.check(address, "ipv6")) return false;
  return !blocked.check(address, family === 4 ? "ipv4" : "ipv6");
}

export async function resolvePublicAddresses(hostname, lookupImpl = lookup) {
  const records = await lookupImpl(hostname, { all: true, verbatim: true });
  if (!records.length || records.some(({ address }) => !isPublicAddress(address))) {
    throw new Error("Provider hostname resolved to a non-public address");
  }
  return records;
}

const REQUEST_DENY = new Set([
  "authorization", "api-key", "x-api-key", "host", "content-length", "content-encoding",
  "connection", "cookie", "cookie2", "forwarded", "keep-alive", "proxy-authenticate",
  "proxy-authorization", "proxy-connection", "set-cookie", "te", "trailer", "transfer-encoding",
  "upgrade", "x-real-ip", "true-client-ip", "x-client-ip", "x-cluster-client-ip",
  "x-envoy-external-address", "x-nf-client-connection-ip", "x-azure-clientip",
]);
const RESPONSE_DENY = new Set([
  "connection", "content-length", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "set-cookie", "te", "trailer", "transfer-encoding", "upgrade",
]);

export function providerRequestHeaders(headers, config) {
  const output = {};
  for (const [key, value] of Object.entries(headers || {})) {
    const lower = key.toLowerCase();
    if (!REQUEST_DENY.has(lower)
      && !["cf-", "x-forwarded-", "x-spm-", "x-vercel-"].some((prefix) => lower.startsWith(prefix))) {
      output[lower] = String(value);
    }
  }
  for (const [key, value] of Object.entries(config.provider.customHeaders || {})) {
    const lower = key.toLowerCase();
    if (!REQUEST_DENY.has(lower)
      && !["cf-", "x-forwarded-", "x-spm-", "x-vercel-"].some((prefix) => lower.startsWith(prefix))) {
      output[lower] = value === "$API_KEY" ? config.provider.apiKey : value;
    }
  }
  output["accept-encoding"] = "identity";
  if (config.provider.authScheme === "bearer") output.authorization = `Bearer ${config.provider.apiKey}`;
  else output[config.provider.authScheme] = config.provider.apiKey;
  return output;
}

export function providerTargetUrl(baseUrl, route, queryParams, apiKey) {
  const base = `${baseUrl.replace(/\/$/, "")}/`;
  const target = new URL(route.replace(/^\//, ""), base);
  for (const [key, value] of Object.entries(queryParams || {})) {
    target.searchParams.set(key, value === "$API_KEY" ? apiKey : value);
  }
  return target;
}

export async function requestProvider({
  config,
  method,
  route,
  body = null,
  headers = {},
  lookupImpl = lookup,
  timeoutMs = 120_000,
}) {
  const base = validateProviderBaseUrl(config.provider.baseUrl);
  const records = await resolvePublicAddresses(base.hostname, lookupImpl);
  const pinned = records[0];
  const target = providerTargetUrl(
    config.provider.baseUrl,
    route,
    config.provider.queryParams,
    config.provider.apiKey,
  );
  const payload = body === null ? null : Buffer.from(JSON.stringify(body), "utf8");
  const requestHeaders = providerRequestHeaders(headers, config);
  if (payload) {
    requestHeaders["content-type"] = "application/json";
    requestHeaders["content-length"] = String(payload.length);
  }
  return await new Promise((resolve, reject) => {
    const request = httpsRequest({
      protocol: "https:",
      hostname: target.hostname,
      port: target.port || 443,
      path: `${target.pathname}${target.search}`,
      method,
      headers: requestHeaders,
      servername: target.hostname,
      family: pinned.family,
      autoSelectFamily: false,
      lookup: (_hostname, options, callback) => {
        if (options?.all) callback(null, [pinned]);
        else callback(null, pinned.address, pinned.family);
      },
      timeout: timeoutMs,
    });
    request.once("response", (response) => {
      const responseHeaders = {};
      for (const [key, value] of Object.entries(response.headers)) {
        if (!RESPONSE_DENY.has(key.toLowerCase()) && value !== undefined) {
          responseHeaders[key.toLowerCase()] = Array.isArray(value) ? value.join(", ") : String(value);
        }
      }
      resolve({
        statusCode: response.statusCode || 502,
        headers: responseHeaders,
        body: response,
        close: () => response.destroy(),
      });
    });
    request.once("timeout", () => request.destroy(new Error("Provider request timed out")));
    request.once("error", reject);
    if (payload) request.end(payload);
    else request.end();
  });
}
