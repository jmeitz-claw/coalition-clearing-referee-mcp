#!/usr/bin/env node
/**
 * Zero-dependency JSON-RPC 2.0 stdio MCP server.
 * Accepts newline-delimited JSON and Content-Length framing.
 * Writes no files.
 */
import { handleMcpMessage } from "./src/clearing_core.mjs";

const runtime = { hosted: false };

function encodeNdjson(value) {
  return `${JSON.stringify(value)}\n`;
}

function encodeContentLength(value) {
  const body = JSON.stringify(value);
  const bytes = Buffer.byteLength(body, "utf8");
  return `Content-Length: ${bytes}\r\n\r\n${body}`;
}

let buffer = Buffer.alloc(0);
let preferContentLength = false;
let chain = Promise.resolve();

function tryParseMessages() {
  const messages = [];
  while (buffer.length > 0) {
    const asText = buffer.toString("utf8");
    if (/^content-length:/i.test(asText.trimStart()) || /^content-length:/i.test(asText)) {
      preferContentLength = true;
      const headerEnd = asText.indexOf("\r\n\r\n");
      if (headerEnd === -1) return messages;
      const header = asText.slice(0, headerEnd);
      const match = header.match(/content-length:\s*(\d+)/i);
      if (!match) {
        buffer = Buffer.alloc(0);
        messages.push({ parseError: "invalid Content-Length framing" });
        return messages;
      }
      const len = Number(match[1]);
      const headerBytes = Buffer.byteLength(`${asText.slice(0, headerEnd)}\r\n\r\n`, "utf8");
      if (buffer.length < headerBytes + len) return messages;
      const body = buffer.subarray(headerBytes, headerBytes + len).toString("utf8");
      buffer = buffer.subarray(headerBytes + len);
      try {
        messages.push({ message: JSON.parse(body) });
      } catch {
        messages.push({ parseError: "Parse error" });
      }
      continue;
    }
    const nl = asText.indexOf("\n");
    if (nl === -1) return messages;
    const line = asText.slice(0, nl).trim();
    buffer = Buffer.from(asText.slice(nl + 1), "utf8");
    if (line.length === 0) continue;
    try {
      messages.push({ message: JSON.parse(line) });
    } catch {
      messages.push({ parseError: "Parse error" });
    }
  }
  return messages;
}

function emit(response) {
  if (response === null) return;
  if (preferContentLength) process.stdout.write(encodeContentLength(response));
  else process.stdout.write(encodeNdjson(response));
}

function enqueue(item) {
  chain = chain.then(async () => {
    if (item.parseError) {
      emit({ jsonrpc: "2.0", id: null, error: { code: -32700, message: item.parseError } });
      return;
    }
    const response = await handleMcpMessage(item.message, runtime);
    emit(response);
  });
}

function drain() {
  const parsed = tryParseMessages();
  for (const item of parsed) enqueue(item);
}

process.stdin.on("data", (chunk) => {
  buffer = Buffer.concat([buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
  drain();
});

process.stdin.on("end", () => {
  const leftover = buffer.toString("utf8").trim();
  if (leftover.length > 0 && !/^content-length:/i.test(leftover)) {
    try {
      enqueue({ message: JSON.parse(leftover) });
    } catch {
      enqueue({ parseError: "Parse error" });
    }
    buffer = Buffer.alloc(0);
  }
  chain.then(() => process.exit(0));
});
