import assert from "node:assert/strict";
import test from "node:test";

import {
  isPublicAddress,
  providerRequestHeaders,
  providerTargetUrl,
  resolvePublicAddresses,
  validateProviderBaseUrl,
} from "../src/provider.js";

function config() {
  return {
    provider: {
      baseUrl: "https://provider.example/v1",
      apiKey: "provider-secret",
      authScheme: "bearer",
      customHeaders: {
        "x-feature": "enabled",
        "x-spm-leak": "blocked",
        authorization: "spoofed",
      },
      queryParams: { key: "$API_KEY", region: "global" },
    },
  };
}

test("provider address gate rejects non-global and special-purpose ranges", () => {
  for (const address of [
    "127.0.0.1", "10.0.0.1", "192.88.99.1", "192.88.99.2",
    "192.168.1.1", "169.254.169.254",
    "::1", "::ffff:8.8.8.8", "64:ff9b::808:808", "64:ff9b:1::7f00:1",
    "100::1", "2001:2::1", "2001:db8::1", "2002:7f00:1::",
    "3fff::1", "5f00::1", "fc00::1", "fe80::1", "ff00::1", "not-an-ip",
  ]) {
    assert.equal(isPublicAddress(address), false, address);
  }
  for (const address of ["8.8.8.8", "192.31.196.1", "192.52.193.1", "192.175.48.1"]) {
    assert.equal(isPublicAddress(address), true, address);
  }
  assert.equal(isPublicAddress("2001:4860:4860::8888"), true);
  assert.equal(isPublicAddress("2606:4700:4700::1111"), true);
});

test("provider endpoint and DNS checks fail closed", async () => {
  assert.throws(() => validateProviderBaseUrl("http://provider.example/v1"), /HTTPS/);
  assert.throws(() => validateProviderBaseUrl("https://user:pass@provider.example/v1"), /user info/);
  await assert.rejects(
    resolvePublicAddresses("provider.example", async () => [
      { address: "8.8.8.8", family: 4 },
      { address: "127.0.0.1", family: 4 },
    ]),
    /non-public/,
  );
});

test("provider key is injected only after client and custom headers are filtered", () => {
  const headers = providerRequestHeaders({
    authorization: "Bearer local-token",
    cookie: "private",
    "x-forwarded-for": "127.0.0.1",
    "openai-beta": "responses=v1",
  }, config());
  assert.equal(headers.authorization, "Bearer provider-secret");
  assert.equal(headers["x-feature"], "enabled");
  assert.equal(headers["openai-beta"], "responses=v1");
  assert.equal(headers.cookie, undefined);
  assert.equal(headers["x-forwarded-for"], undefined);
  assert.equal(headers["x-spm-leak"], undefined);
});

test("provider target keeps the configured Base URL and substitutes query secrets", () => {
  const target = providerTargetUrl(
    "https://provider.example/v1",
    "/models?limit=100",
    config().provider.queryParams,
    "provider-secret",
  );
  assert.equal(target.pathname, "/v1/models");
  assert.equal(target.searchParams.get("limit"), "100");
  assert.equal(target.searchParams.get("key"), "provider-secret");
  assert.equal(target.searchParams.get("region"), "global");
});
