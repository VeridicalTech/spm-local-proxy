# SPM Local Proxy

SPM Local Proxy is a standalone terminal application that keeps the upstream
provider credential on the user's machine while using hosted SPM memory and
deterministic context compression.

```text
Codex / Claude Code / SDK
          |
          | local harness token
          v
http://127.0.0.1:8765/v1
          |
          +-- SPM key ------> api.spmos.ai memory
          |
          +-- provider key -> configured provider Base URL
```

The proxy owns only the provider Base URL, provider API key, SPM key, and local
listener authentication. **It does not select, validate, cache, or rewrite a
model.** Downstream harnesses can call `GET /v1/models` through the proxy and
send their selected `model` unchanged in Chat Completions, Responses, or
Anthropic Messages requests.

## Install

```bash
npm install --global @spmos/local-proxy
spm
```

The first run opens an English-only terminal wizard with blue SPM ASCII art.
Provider search is derived from the models.dev `models.json` dataset delivered
through jsDelivr, so it remains reachable in environments where `models.dev`
cannot be fetched directly. Catalog model counts are discovery metadata only;
model selection is never written to Local Proxy configuration.

## Commands

```bash
spm setup
spm start
spm catalog --refresh
spm config
spm config path
spm config token
spm doctor
spm print-config codex
spm print-config claude
```

## BYO provider configuration

The Custom BYO flow accepts:

- HTTPS Base URL
- OpenAI-compatible or Anthropic Messages wire API
- bearer, `x-api-key`, or `api-key` authentication
- API key
- custom headers as JSON
- query parameters as JSON

Use the literal value `$API_KEY` in a custom header or query parameter when the
provider requires its secret outside the standard authentication header.

## Secret handling

The configuration is written atomically to
`$SPM_CONFIG_HOME/local-proxy.json`, `$XDG_CONFIG_HOME/spm/local-proxy.json`, or
`~/.config/spm/local-proxy.json`, with mode `0600` where supported. Secrets are
masked by `spm config` and request/response bodies are never logged.

The following environment variables override stored secrets:

```text
SPM_API_KEY
SPM_LOCAL_PROVIDER_API_KEY
SPM_LOCAL_PROXY_TOKEN
```

For the strongest process boundary, run the proxy in a dedicated shell or user
service and remove the provider/SPM keys from the downstream harness process.

## Protocol and security behavior

- Listener binds only to `127.0.0.1`, `::1`, or `localhost`.
- Browser `Origin` requests and unexpected `Host` values are rejected.
- Provider endpoints must use HTTPS and resolve only to public addresses.
- Client, edge, cookie, and SPM headers are removed before provider egress.
- OpenAI Chat Completions, OpenAI Responses, and Anthropic Messages are supported.
- Codex zstd request bodies are decoded locally.
- Provider JSON response bytes and SSE chunks are relayed without reserialization.
- `previous_response_id` requests bypass recall mutation and compression.
- If hosted recall fails, the complete original request is forwarded unchanged.

SPM still receives recall queries and memory content. This package keeps the
provider credential local; it is not an offline or zero-disclosure memory mode.
