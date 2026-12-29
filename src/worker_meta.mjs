/**
 * Worker discovery metadata and HTML/Accept helpers.
 * Kept out of worker.mjs so the Worker module exports only the fetch handler.
 * Runtime-agnostic: no Node builtins, no npm packages.
 */

export const WORKER_VERSION = "0.1.1";
export const REGISTRY_NAME = "io.github.jmeitz-claw/coalition-clearing-referee";
export const REPOSITORY_URL = "https://github.com/jmeitz-claw/coalition-clearing-referee-mcp";
export const SERVICE_NAME = "Coalition Clearing Referee";
export const SERVICE_DESCRIPTION =
  "Deterministic coalition clearing, DAG delay blame, SLA settlement, and dispute arbitration.";

export function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function parseAccept(header) {
  if (!header || !header.trim()) return [];
  return header.split(",").map((part) => {
    const [rawType, ...params] = part.trim().split(";");
    let q = 1;
    for (const param of params) {
      const [k, v] = param.trim().split("=");
      if (k === "q") {
        const n = Number(v);
        if (Number.isFinite(n)) q = n;
      }
    }
    return { type: rawType.trim().toLowerCase(), q };
  });
}

function explicitQuality(entries, type) {
  let best = -1;
  for (const entry of entries) {
    if (entry.type === type && entry.q > best) best = entry.q;
  }
  return best;
}

export function prefersHtml(request) {
  const entries = parseAccept(request.headers.get("accept"));
  const htmlQ = explicitQuality(entries, "text/html");
  if (htmlQ <= 0) return false;
  const jsonQ = explicitQuality(entries, "application/json");
  if (jsonQ < 0) return true;
  return htmlQ >= jsonQ;
}

export function serviceIndex(origin, engine, engineVersion) {
  const base = origin.replace(/\/$/, "");
  return {
    name: SERVICE_NAME,
    version: WORKER_VERSION,
    description: SERVICE_DESCRIPTION,
    engine,
    engine_version: engineVersion,
    registry_name: REGISTRY_NAME,
    repository: REPOSITORY_URL,
    links: {
      mcp: `${base}/mcp`,
      clear: `${base}/v1/clear`,
      health: `${base}/health`,
      agent_card: `${base}/.well-known/agent.json`,
      agent_card_alias: `${base}/.well-known/agent-card.json`,
      mcp_server_card: `${base}/.well-known/mcp/server-card.json`,
    },
  };
}

export function serviceIndexHtml(index) {
  const links = index.links;
  const rows = [
    ["MCP", links.mcp],
    ["REST clear", links.clear],
    ["Health", links.health],
    ["Agent card", links.agent_card],
    ["Agent card (alias)", links.agent_card_alias],
    ["MCP server card", links.mcp_server_card],
    ["Repository", index.repository],
  ]
    .map(
      ([label, href]) =>
        `<li>${escapeHtml(label)}: <a href="${escapeHtml(href)}">${escapeHtml(href)}</a></li>`,
    )
    .join("");
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>${escapeHtml(index.name)}</title>
</head>
<body>
  <h1>${escapeHtml(index.name)}</h1>
  <p>${escapeHtml(index.description)}</p>
  <p>Worker version ${escapeHtml(index.version)}. Engine ${escapeHtml(index.engine)} ${escapeHtml(index.engine_version)}.</p>
  <p>Registry name: ${escapeHtml(index.registry_name)}</p>
  <ul>${rows}</ul>
</body>
</html>
`;
}

export function aiCatalog(origin) {
  const base = origin.replace(/\/$/, "");
  return {
    specVersion: "1.0",
    host: {
      displayName: "jmeitz-claw",
      identifier: "https://github.com/jmeitz-claw",
    },
    entries: [
      {
        identifier: "urn:air:jmeitz-claw.github.io:mcp:coalition-clearing-referee",
        type: "application/mcp-server-card+json",
        url: `${base}/.well-known/mcp/server-card.json`,
        displayName: SERVICE_NAME,
        description: "Deterministic coalition clearing, Shapley settlement, delay attribution, and SLA arbitration.",
        tags: ["mcp", "multi-agent", "coalition-clearing", "shapley-value", "sla", "dispute-arbitration"],
        name: SERVICE_NAME,
        mcp_endpoint: `${base}/mcp`,
        agent_card_url: `${base}/.well-known/agent.json`,
        registry_name: REGISTRY_NAME,
        repository: REPOSITORY_URL,
      },
    ],
  };
}

export function ownersDoc() {
  return {
    owners: [{ github: "jmeitz-claw" }],
    repository: REPOSITORY_URL,
  };
}

export function robotsTxt() {
  return "User-agent: *\nAllow: /\n# Agent card: /.well-known/agent.json\n";
}
