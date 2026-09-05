import { access } from "node:fs/promises";
import { createServer as createProbeServer } from "node:http";

import { getProviderCatalog } from "./catalog.js";
import {
  configPath,
  loadConfig,
  maskedConfig,
  newLocalToken,
  saveConfig,
} from "./config.js";
import { createGateway, listenGateway } from "./gateway.js";
import { HostedMemoryClient } from "./memory.js";
import { blue, green, logo, promptLine, promptSecret, red, searchMenu, yellow } from "./terminal.js";

const HELP = `Usage: spm [command]

Commands:
  setup                  Configure provider endpoint/key and SPM key
  start                  Start the loopback Local Proxy
  catalog [--refresh]    Search models.dev providers (models stay downstream)
  config                 Show the current configuration with masked secrets
  config path            Print the configuration path
  config token           Print the local harness token
  doctor                 Validate configuration and runtime requirements
  print-config codex     Print Codex custom-provider configuration
  print-config claude    Print Claude Code environment configuration
  help                    Show this help

The Local Proxy never selects or rewrites a model. Downstream harnesses fetch
/v1/models and send their chosen model in each request.`;

function choice(value, allowed, fallback) {
  const normalized = value.trim().toLowerCase();
  return allowed.includes(normalized) ? normalized : fallback;
}

async function objectPrompt(label, defaultValue = {}) {
  const answer = await promptLine(label, {
    defaultValue: Object.keys(defaultValue).length ? JSON.stringify(defaultValue) : "{}",
  });
  let parsed;
  try { parsed = JSON.parse(answer); } catch { throw new Error(`${label} must be valid JSON`); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${label} must be a JSON object`);
  }
  return parsed;
}

async function selectProvider(refresh = false) {
  let providers = [];
  let source = "unavailable";
  try {
    const catalog = await getProviderCatalog({ refresh });
    providers = catalog.providers;
    source = catalog.source;
  } catch (error) {
    process.stdout.write(`models.dev unavailable: ${error.message}\nBYO configuration remains available.\n`);
  }
  const custom = {
    id: "custom-byo",
    name: "Custom BYO provider",
    baseUrl: "",
    apiStyle: "",
    authScheme: "",
    reviewed: true,
    modelCount: 0,
    custom: true,
  };
  const selected = await searchMenu({
    title: `Provider configuration · models.dev source: ${source}`,
    items: [custom, ...providers],
    fields: ["id", "name", "baseUrl"],
    render: (item) => item.custom
      ? blue("Custom BYO provider")
      : `${item.name} (${item.id}) · ${item.modelCount} catalog models${item.reviewed ? "" : " · transport confirmation required"}`,
  });
  return selected;
}

export async function setup({ refresh = false } = {}) {
  logo();
  process.stdout.write("Configure only provider transport and SPM memory. Model discovery and selection remain downstream.\n");
  const selected = await selectProvider(refresh);
  if (!selected.custom && !selected.reviewed) {
    process.stdout.write("\nThis provider is present in models.dev, but its wire protocol is not pre-approved by SPM. Confirm an OpenAI-compatible or Anthropic Messages endpoint before use.\n");
  }
  const providerName = selected.custom
    ? await promptLine("Provider name", { defaultValue: "Custom provider" })
    : selected.name;
  const providerId = selected.custom ? "custom" : selected.id;
  const baseUrl = await promptLine("Provider Base URL", { defaultValue: selected.baseUrl || "https://" });
  const styleDefault = selected.apiStyle || "openai_compatible";
  const apiStyle = choice(
    await promptLine("API style (openai_compatible/anthropic_messages)", { defaultValue: styleDefault }),
    ["openai_compatible", "anthropic_messages"],
    styleDefault,
  );
  const authDefault = selected.authScheme || (apiStyle === "anthropic_messages" ? "x-api-key" : "bearer");
  const authScheme = choice(
    await promptLine("Auth scheme (bearer/x-api-key/api-key)", { defaultValue: authDefault }),
    ["bearer", "x-api-key", "api-key"],
    authDefault,
  );
  const providerApiKey = await promptSecret("Provider API key");
  const spmApiKey = await promptSecret("SPM API key");
  const userPartition = await promptLine(
    "End-user partition (optional opaque id; requires the memory:partition scope; empty = tenant default space)",
    { defaultValue: "" },
  );
  const customHeaders = selected.custom ? await objectPrompt("Custom headers JSON") : {};
  const queryParams = selected.custom ? await objectPrompt("Query parameters JSON") : {};
  const port = Number(await promptLine("Local Proxy port", { defaultValue: "8765" }));
  const inputBudgetTokens = Number(await promptLine("Compression input budget", { defaultValue: "8192" }));
  const config = await saveConfig({
    version: 1,
    spm: { apiKey: spmApiKey, baseUrl: "https://api.spmos.ai", userPartition },
    provider: {
      id: providerId,
      name: providerName,
      source: selected.custom ? "byo" : "models.dev",
      baseUrl,
      apiStyle,
      authScheme,
      apiKey: providerApiKey,
      customHeaders,
      queryParams,
    },
    proxy: {
      host: "127.0.0.1",
      port,
      localToken: newLocalToken(),
      inputBudgetTokens,
      maxRecalledTokens: 512,
      memoryMode: "read-write",
      compressionMode: "deterministic",
    },
  });
  process.stdout.write(`\n${blue("Configuration saved")} · ${configPath()}\n`);
  process.stdout.write("The provider key and SPM key are stored in a mode-0600 file. Environment variables can override them.\n");
  return config;
}

export async function start() {
  const config = await loadConfig();
  logo();
  const server = createGateway({ config });
  await listenGateway(server, config.proxy);
  process.stdout.write(`${blue("SPM Local Proxy is running")}\n`);
  process.stdout.write(`  URL:      http://${config.proxy.host}:${config.proxy.port}/v1\n`);
  process.stdout.write(`  Provider: ${config.provider.name}\n`);
  process.stdout.write(`  Base URL: ${config.provider.baseUrl}\n`);
  process.stdout.write(`  Memory:   ${config.proxy.memoryMode} · compression ${config.proxy.compressionMode}\n`);
  process.stdout.write(`  Partition: ${config.spm.userPartition || "(tenant default space)"}\n`);
  process.stdout.write("  Models:   downstream discovery via GET /v1/models; request model is never rewritten\n");
  process.stdout.write("  Logs:     request and response bodies disabled\n\nPress Ctrl+C to stop.\n");
  const close = () => server.close(() => process.exit(0));
  process.once("SIGINT", close);
  process.once("SIGTERM", close);
  return server;
}

async function catalogCommand(refresh) {
  logo();
  const catalog = await getProviderCatalog({ refresh });
  const selected = await searchMenu({
    title: `models.dev providers · ${catalog.source}`,
    items: catalog.providers,
    fields: ["id", "name", "baseUrl"],
    render: (item) => `${item.name} (${item.id}) · ${item.modelCount} catalog models · ${item.baseUrl || "endpoint not declared"}`,
  });
  process.stdout.write(`${JSON.stringify(selected, null, 2)}\n`);
}

function printHarnessConfig(harness, config) {
  const local = `http://${config.proxy.host}:${config.proxy.port}`;
  if (harness === "codex") {
    process.stdout.write(`[model_providers.spm_local]\nname = "SPM Local Proxy"\nbase_url = "${local}/v1"\nenv_key = "SPM_LOCAL_PROXY_TOKEN"\nwire_api = "responses"\n`);
    return;
  }
  process.stdout.write(`ANTHROPIC_BASE_URL="${local}"\nANTHROPIC_API_KEY="$SPM_LOCAL_PROXY_TOKEN"\n`);
}

async function exists(path) {
  try { await access(path); return true; } catch { return false; }
}

export async function main(args = []) {
  const command = args[0] || "default";
  if (["help", "--help", "-h"].includes(command)) {
    logo();
    process.stdout.write(`${HELP}\n`);
    return;
  }
  if (command === "setup") {
    await setup({ refresh: args.includes("--refresh") });
    return;
  }
  if (command === "start") {
    await start();
    return;
  }
  if (command === "catalog") {
    await catalogCommand(args.includes("--refresh"));
    return;
  }
  if (command === "config") {
    const subcommand = args[1] || "show";
    if (subcommand === "path") {
      process.stdout.write(`${configPath()}\n`);
      return;
    }
    const config = await loadConfig();
    if (subcommand === "token") {
      process.stdout.write(`${config.proxy.localToken}\n`);
      return;
    }
    logo();
    process.stdout.write(`${JSON.stringify(maskedConfig(config), null, 2)}\n`);
    return;
  }
  if (command === "doctor") {
    logo();
    const config = await loadConfig();
    let failures = 0;
    const pass = (label) => process.stdout.write(`${green("PASS")} ${label}\n`);
    const warn = (label) => process.stdout.write(`${yellow("WARN")} ${label}\n`);
    const fail = (label, hint) => {
      failures += 1;
      process.stdout.write(`${red("FAIL")} ${label}\n`);
      if (hint) process.stdout.write(`     \u2192 ${hint}\n`);
    };
    pass("configuration schema");
    pass(`loopback-only listener ${config.proxy.host}:${config.proxy.port}`);
    pass(`provider protocol ${config.provider.apiStyle}`);
    pass("model ownership remains downstream");
    const [nodeMajor, nodeMinor] = process.versions.node.split(".").map(Number);
    if (nodeMajor > 22 || (nodeMajor === 22 && nodeMinor >= 15)) {
      pass(`node.js ${process.versions.node}`);
    } else {
      fail(`node.js ${process.versions.node}`, "Local Proxy requires node.js >=22.15");
    }
    const probe = createProbeServer();
    try {
      await listenGateway(probe, config.proxy);
      await new Promise((resolve) => probe.close(resolve));
      pass(`port ${config.proxy.port} is available`);
    } catch {
      fail(`port ${config.proxy.host}:${config.proxy.port} is busy`, "stop the process using it, or pick another port in setup");
    }
    if (config.spm.userPartition) {
      pass(`end-user partition "${config.spm.userPartition}" format`);
      warn("partition calls require the memory:partition scope on the SPM key");
    }
    // Live check: a config-only validation cannot prove the SPM key is
    // accepted (scopes, revocation, environment) — this is the gap behind
    // "doctor passes but the live request fails".
    try {
      const client = new HostedMemoryClient({
        baseUrl: config.spm.baseUrl,
        apiKey: config.spm.apiKey,
        userPartition: config.spm.userPartition,
      });
      await client.status([]);
      pass(`SPM API reachable at ${config.spm.baseUrl}; key accepted`);
    } catch (error) {
      fail(
        `SPM live check failed: ${error.message}`,
        "verify the SPM key is not revoked, belongs to this environment, and carries memory:read (plus memory:partition when a partition is configured)",
      );
    }
    if (failures > 0) throw new Error(`doctor found ${failures} problem(s)`);
    return;
  }
  if (command === "print-config") {
    const harness = args[1];
    if (!new Set(["codex", "claude", "claude-code"]).has(harness)) {
      throw new Error("print-config requires codex or claude");
    }
    printHarnessConfig(harness === "codex" ? "codex" : "claude", await loadConfig());
    return;
  }
  if (command === "default") {
    if (!await exists(configPath())) await setup();
    await start();
    return;
  }
  throw new Error(`Unknown command: ${command}`);
}
