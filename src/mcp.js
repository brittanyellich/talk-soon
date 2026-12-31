import { INSTRUCTIONS, TOOLS, runTool } from "./agent-tools.js";

const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];

// Answers one MCP message over HTTP. No sessions: every request stands alone.
// Returns null for a notification, which needs no answer.
export async function answer(message, context) {
  const { jsonrpc, id, method, params } = message ?? {};
  const fail = (code, text) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message: text } });
  if (jsonrpc !== "2.0" || typeof method !== "string") return fail(-32600, "Send one JSON-RPC message.");
  if (id === undefined) return null;
  const done = (result) => ({ jsonrpc: "2.0", id, result });

  if (method === "initialize")
    return done({
      protocolVersion: VERSIONS.includes(params?.protocolVersion) ? params.protocolVersion : VERSIONS[0],
      capabilities: { tools: {} },
      serverInfo: { name: "talk-soon", title: "Talk Soon", version: "0.0.0" },
      instructions: INSTRUCTIONS,
    });
  if (method === "ping") return done({});
  if (method === "tools/list") return done({ tools: TOOLS });
  if (method === "tools/call") {
    const { value, problem, failed } = await runTool({
      ...context, name: params?.name, input: params?.arguments });
    // Never what went wrong: it could hold part of a letter.
    if (failed) context.log("mcp: a tool failed");
    return done({
      content: [{ type: "text", text: problem ?? JSON.stringify(value, null, 2) }],
      ...(problem && { isError: true }),
    });
  }
  return fail(-32601, "We don't support that method.");
}
