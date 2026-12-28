/**
 * Stateless Cloudflare Worker: Streamable HTTP MCP + REST JSON.
 * Zero npm runtime dependencies. Uses the same clearing core as the CLI.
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

const HOSTED = { hosted: true };

const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "Content-Type, Accept, Mcp-Session-Id",
};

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
  if (request.method === "GET") {
    return jsonResponse({ error: "POST JSON-RPC to /mcp" }, 405);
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

export default {
  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method.toUpperCase();

    if (method === "OPTIONS") {
      return emptyResponse(204);
    }
    if (method === "GET" && path === "/health") {
      return jsonResponse({
        ok: true,
        engine: ENGINE,
        engine_version: ENGINE_VERSION,
        hosted_default_omits: ["run_counterfactual_sensitivity"],
      });
    }
    if (method === "GET" && path === "/.well-known/agent.json") {
      return jsonResponse(agentCard(originOf(request)));
    }
    if (method === "GET" && path === "/.well-known/mcp/server-card.json") {
      return jsonResponse(serverCard(originOf(request)));
    }
    if (path === "/v1/clear" && method === "POST") {
      return handleClear(request);
    }
    if (path === "/mcp" && (method === "POST" || method === "GET")) {
      return handleMcp(request);
    }
    return jsonResponse({ error: "not found", engine: ENGINE }, 404);
  },
};
