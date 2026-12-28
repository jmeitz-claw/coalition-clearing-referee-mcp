#!/usr/bin/env node
/**
 * Zero-dependency Node CLI: stdin JSON → canonical JSON stdout.
 * Exit 0 on ok, exit 2 on invalid_input.
 */
import { canonicalJson, clearCoalition, sha256HexWeb } from "./src/clearing_core.mjs";

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

async function invalidJson() {
  const body = {
    status: "invalid_input",
    engine: "clearing",
    engine_version: "0.1.0",
    mode: "coalition-clear",
    errors: ["input is not valid JSON"],
    warnings: [],
  };
  body.result_sha256 = await sha256HexWeb(canonicalJson(body));
  return body;
}

async function main() {
  const rawText = await readStdin();
  let parsed;
  try {
    parsed = rawText.trim().length === 0 ? null : JSON.parse(rawText);
  } catch {
    const result = await invalidJson();
    process.stdout.write(`${canonicalJson(result)}\n`);
    process.exit(2);
  }
  const result = await clearCoalition(parsed, { hosted: false });
  process.stdout.write(`${canonicalJson(result)}\n`);
  process.exit(result.status === "ok" ? 0 : 2);
}

main().catch(async (err) => {
  const body = {
    status: "invalid_input",
    engine: "clearing",
    engine_version: "0.1.0",
    mode: "coalition-clear",
    errors: [err instanceof Error ? err.message : "internal error"],
    warnings: [],
  };
  body.result_sha256 = await sha256HexWeb(canonicalJson(body));
  process.stdout.write(`${canonicalJson(body)}\n`);
  process.exit(2);
});
