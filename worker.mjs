/**
 * Stateless Cloudflare Worker: Streamable HTTP MCP + REST JSON.
 * Zero npm runtime dependencies. Uses the same clearing core as the CLI.
 * Worker 0.1.1 adds discovery routes; engine_version stays 0.1.0.
 * This module exports only the default fetch handler so workerd can boot.
 */
import {
  ENGINE,
  ENGINE_VERSION,
  agentCard,
  canonicalJson,
  clearCoalition,
  handleMcpMessage,
  invalidInputResult,
  serverCard,
} from "./src/clearing_core.mjs";
import {
  WORKER_VERSION,
  aiCatalog,
  ownersDoc,
  prefersHtml,
  robotsTxt,
  serviceIndex,
  serviceIndexHtml,
} from "./src/worker_meta.mjs";

const HOSTED = { hosted: true };

const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, HEAD, POST, OPTIONS",
  "access-control-allow-headers": "Content-Type, Accept, Mcp-Session-Id",
};

const DISCOVERY_CACHE = { "cache-control": "public, max-age=300" };

const DISCOVERY_PATHS = new Set([
  "/",
  "/health",
  "/robots.txt",
  "/favicon.ico",
  "/.well-known/agent.json",
  "/.well-known/agent-card.json",
  "/.well-known/mcp/server-card.json",
  "/.well-known/mcp.json",
  "/mcp/server-card",
  "/mcp/server-card.json",
  "/.well-known/ai-catalog.json",
  "/.well-known/owners.json",
]);

function jsonResponse(value, status = 200, extraHeaders = {}) {
  return new Response(typeof value === "string" ? value : canonicalJson(value), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  });
}

function discoveryJson(value, extraHeaders = {}) {
  return jsonResponse(value, 200, { ...DISCOVERY_CACHE, ...extraHeaders });
}

function textResponse(body, contentType, extraHeaders = {}) {
  return new Response(body, {
    status: 200,
    headers: {
      "content-type": contentType,
      ...DISCOVERY_CACHE,
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  });
}

function emptyResponse(status, extraHeaders = {}) {
  return new Response(null, {
    status,
    headers: {
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  });
}

function originOf(request) {
  try {
    return new URL(request.url).origin;
  } catch {
    return "https://coalition-clearing-referee.example";
  }
}

function asHead(request, response) {
  if (request.method.toUpperCase() !== "HEAD") return response;
  return new Response(null, {
    status: response.status,
    headers: response.headers,
  });
}

function isRead(method) {
  return method === "GET" || method === "HEAD";
}

async function readJson(request) {
  const text = await request.text();
  if (!text || text.trim().length === 0) return { error: "empty body" };
  try {
    return { value: JSON.parse(text) };
  } catch {
    return { error: "input is not valid JSON" };
  }
}

async function handleClear(request) {
  const parsed = await readJson(request);
  if (parsed.error) {
    const result = await invalidInputResult([parsed.error], HOSTED);
    return jsonResponse(result, 400);
  }
  const result = await clearCoalition(parsed.value, HOSTED);
  return jsonResponse(result, result.status === "ok" ? 200 : 400);
}

async function handleMcp(request) {
  if (request.method === "GET" || request.method === "HEAD") {
    return jsonResponse({ error: "POST JSON-RPC to /mcp" }, 405, { allow: "POST, OPTIONS" });
  }
  const parsed = await readJson(request);
  if (parsed.error) {
    return jsonResponse(
      { jsonrpc: "2.0", id: null, error: { code: -32700, message: parsed.error } },
      400,
    );
  }
  const payload = parsed.value;
  if (Array.isArray(payload)) {
    const out = [];
    for (const msg of payload) {
      const response = await handleMcpMessage(msg, HOSTED);
      if (response !== null) out.push(response);
    }
    return jsonResponse(out, 200);
  }
  const response = await handleMcpMessage(payload, HOSTED);
  if (response === null) return emptyResponse(202);
  return jsonResponse(response, 200);
}

function notFound(path) {
  return jsonResponse({ error: "not_found", path, see: "/" }, 404);
}

function methodNotAllowed() {
  return jsonResponse({ error: "method_not_allowed" }, 405, { allow: "GET, HEAD, OPTIONS" });
}

function healthBody() {
  return {
    ok: true,
    engine: ENGINE,
    engine_version: ENGINE_VERSION,
    worker_version: WORKER_VERSION,
    hosted_default_omits: ["run_counterfactual_sensitivity"],
  };
}

export default {
  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method.toUpperCase();
    const origin = originOf(request);

    if (method === "OPTIONS") {
      return emptyResponse(204);
    }

    if (DISCOVERY_PATHS.has(path) && !isRead(method)) {
      return methodNotAllowed();
    }

    if (isRead(method) && path === "/") {
      const index = serviceIndex(origin, ENGINE, ENGINE_VERSION);
      const vary = { vary: "Accept" };
      const response = prefersHtml(request)
        ? textResponse(serviceIndexHtml(index), "text/html; charset=utf-8", vary)
        : discoveryJson(index, vary);
      return asHead(request, response);
    }
    if (isRead(method) && path === "/robots.txt") {
      return asHead(request, textResponse(robotsTxt(), "text/plain; charset=utf-8"));
    }
    if (isRead(method) && path === "/favicon.ico") {
      return asHead(request, emptyResponse(204, DISCOVERY_CACHE));
    }
    if (isRead(method) && (path === "/.well-known/agent.json" || path === "/.well-known/agent-card.json")) {
      return asHead(request, discoveryJson(agentCard(origin)));
    }
    if (
      isRead(method) &&
      (path === "/.well-known/mcp/server-card.json" ||
        path === "/.well-known/mcp.json" ||
        path === "/mcp/server-card" ||
        path === "/mcp/server-card.json")
    ) {
      return asHead(request, discoveryJson(serverCard(origin)));
    }
    if (isRead(method) && path === "/.well-known/ai-catalog.json") {
      return asHead(request, discoveryJson(aiCatalog(origin)));
    }
    if (isRead(method) && path === "/.well-known/owners.json") {
      return asHead(request, discoveryJson(ownersDoc()));
    }
    if (isRead(method) && path === "/health") {
      return asHead(request, jsonResponse(healthBody()));
    }
    if (path === "/v1/clear" && method === "POST") {
      return handleClear(request);
    }
    if (path === "/mcp" && (method === "POST" || method === "GET" || method === "HEAD")) {
      return asHead(request, await handleMcp(request));
    }
    return asHead(request, notFound(path));
  },
};
