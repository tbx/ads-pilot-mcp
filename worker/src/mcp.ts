// Copyright (C) 2026 Tobias Leingruber
// SPDX-License-Identifier: AGPL-3.0-only
// The Model Context Protocol over HTTP: one JSON request in, one JSON answer out, no sessions, no streams.
// https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http
// Older versions, which start with "initialize", work at the same address. Only the new one can ask the user (approval.ts).

import { AdsError } from "./ads.ts";
import { type Click, ClickNeeded } from "./approval.ts";
import { Refused } from "./config.ts";
import { type Context, callTool, INSTRUCTIONS, TOOL_LIST } from "./tools.ts";

const CURRENT = "2026-07-28";
const OLDER = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const META = "io.modelcontextprotocol";
const SERVER = { name: "ads-pilot", title: "Ads-Pilot", version: "2.0.0" };
const ABOUT = { resultType: "complete", _meta: { [`${META}/serverInfo`]: SERVER } }; // part of every answer in the new version
const CACHE = { ttlMs: 300_000, cacheScope: "private" };
// Once per start, it is the largest answer:
const TOOLS_ANSWER = JSON.stringify({ tools: TOOL_LIST });
const TOOLS_ANSWER_CURRENT = JSON.stringify({ ...ABOUT, ...CACHE, tools: TOOL_LIST });

/** Answers one request. Throws SignInExpired if Google no longer accepts the person. */
export async function answerMcp(request: Request, context: () => Context): Promise<Response> {
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
  const message: any = await request.json().catch(() => undefined);
  if (message === undefined) return failure(null, -32700, "Parse error", 400);
  if (message === null || typeof message !== "object" || typeof message.method !== "string") return failure(null, -32600, "Invalid request", 400);
  const { id, method } = message;
  const params = message.params ?? {};
  if (id === undefined || id === null) return new Response(null, { status: 202 }); // a notification: nothing to answer
  if (params._meta?.[`${META}/protocolVersion`] !== undefined || request.headers.get("mcp-protocol-version") === CURRENT) {
    return answerCurrent(request, id, method, params, context);
  }

  switch (method) {
    case "initialize":
      return success(id, {
        protocolVersion: OLDER.includes(params.protocolVersion) ? params.protocolVersion : OLDER[0],
        capabilities: { tools: {} },
        serverInfo: SERVER,
        instructions: INSTRUCTIONS,
      });
    case "ping": return success(id, {});
    case "tools/list": return json(`{"jsonrpc":"2.0","id":${JSON.stringify(id)},"result":${TOOLS_ANSWER}}`);
    case "tools/call": return success(id, await runTool(context(), params));
    default: return failure(id, -32601, `Method not found: ${method}`);
  }
}

async function answerCurrent(request: Request, id: unknown, method: string, params: any, context: () => Context): Promise<Response> {
  const version = params._meta?.[`${META}/protocolVersion`];
  const abilities = params._meta?.[`${META}/clientCapabilities`];
  if (typeof version !== "string") return failure(id, -32602, `_meta["${META}/protocolVersion"] is missing`, 400);
  if (version !== CURRENT) return failure(id, -32022, "Unsupported protocol version", 400, { supported: [CURRENT, ...OLDER], requested: version });
  if (abilities === null || typeof abilities !== "object") return failure(id, -32602, `_meta["${META}/clientCapabilities"] is missing`, 400);
  const expected: Record<string, unknown> = { "MCP-Protocol-Version": version, "Mcp-Method": method, ...(method === "tools/call" ? { "Mcp-Name": params.name } : {}) };
  for (const [header, value] of Object.entries(expected)) {
    if (plain(request.headers.get(header)) !== value) return failure(id, -32020, `Header mismatch: ${header} is missing or differs from the body`, 400);
  }

  switch (method) {
    case "server/discover":
      return success(id, { ...ABOUT, ...CACHE, supportedVersions: [CURRENT, ...OLDER], capabilities: { tools: {} }, instructions: INSTRUCTIONS });
    case "tools/list": return json(`{"jsonrpc":"2.0","id":${JSON.stringify(id)},"result":${TOOLS_ANSWER_CURRENT}}`);
    case "tools/call": {
      const click = clickOf(abilities, params);
      try {
        return success(id, { ...ABOUT, ...(await runTool({ ...context(), ...(click ? { click } : {}) }, params)) });
      } catch (error) {
        if (error instanceof ClickNeeded) return success(id, { ...ABOUT, ...error.result });
        throw error;
      }
    }
    default: return failure(id, -32601, `Method not found: ${method}`, 404);
  }
}

/** What the app says about asking the user. An empty "elicitation" means forms; one with only "url" cannot show ours. */
function clickOf({ elicitation }: any, { inputResponses, requestState }: any): Click | undefined {
  const canAsk = elicitation && typeof elicitation === "object" && (elicitation.form !== undefined || elicitation.url === undefined);
  return canAsk || inputResponses !== undefined ? { responses: inputResponses, state: requestState } : undefined;
}

/** Header values with special characters arrive as =?base64?...?= */
function plain(value: string | null): string | null {
  const encoded = /^=\?base64\?(.*)\?=$/.exec(value ?? "")?.[1];
  if (encoded === undefined) return value;
  try {
    return new TextDecoder().decode(Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0)));
  } catch {
    return null;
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
export const failure = (id: unknown, code: number, message: string, status = 200, data?: object) =>
  json(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message, ...(data ? { data } : {}) } }), status);
