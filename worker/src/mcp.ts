// Copyright (C) 2026 Tobias Leingruber
// SPDX-License-Identifier: AGPL-3.0-only
// The Model Context Protocol over HTTP: one JSON request in, one JSON answer out, no sessions, no streams.
// https://modelcontextprotocol.io/specification/2025-11-25/basic/transports

import { AdsError } from "./ads.ts";
import { Refused } from "./config.ts";
import { type Context, callTool, INSTRUCTIONS, TOOL_LIST } from "./tools.ts";

const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const TOOLS_ANSWER = JSON.stringify({ tools: TOOL_LIST }); // once per start, it is the largest answer

/** Answers one request. Throws SignInExpired if Google no longer accepts the person. */
export async function answerMcp(request: Request, context: () => Context): Promise<Response> {
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
  const message: any = await request.json().catch(() => undefined);
  if (message === undefined) return failure(null, -32700, "Parse error", 400);
  if (message === null || typeof message !== "object" || typeof message.method !== "string") return failure(null, -32600, "Invalid request", 400);
  const { id, method, params = {} } = message;
  if (id === undefined || id === null) return new Response(null, { status: 202 }); // a notification: nothing to answer

  switch (method) {
    case "initialize":
      return success(id, {
        protocolVersion: VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: { name: "ads-pilot", title: "Ads-Pilot", version: "2.0.0" },
        instructions: INSTRUCTIONS,
      });
    case "ping": return success(id, {});
    case "tools/list": return json(`{"jsonrpc":"2.0","id":${JSON.stringify(id)},"result":${TOOLS_ANSWER}}`);
    case "tools/call": return success(id, await runTool(context(), params));
    default: return failure(id, -32601, `Method not found: ${method}`);
  }
}

async function runTool(context: Context, { name, arguments: args }: { name?: string; arguments?: Record<string, unknown> }) {
  const answer = (text: string, isError = false) => ({ content: [{ type: "text", text }], isError });
  try {
    return answer(JSON.stringify(await callTool(context, String(name), args ?? {})));
  } catch (error) {
    if (error instanceof Refused || error instanceof AdsError) return answer(error.message, true);
    throw error;
  }
}

const json = (body: string, status = 200) => new Response(body, { status, headers: { "content-type": "application/json" } });
const success = (id: unknown, result: unknown) => json(JSON.stringify({ jsonrpc: "2.0", id, result }));
export const failure = (id: unknown, code: number, message: string, status = 200) => json(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }), status);
