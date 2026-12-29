// Copyright (C) 2026 Tobias Leingruber
// SPDX-License-Identifier: AGPL-3.0-only
// Approval by click. Where the app can show a question (MCP elicitation), ads-pilot asks the user itself before a
// change runs. The answer comes from the app, next to the tool's arguments and not in them, so the model cannot give it.
// https://modelcontextprotocol.io/specification/2026-07-28/client/elicitation
//
// Apps that cannot ask, and the tools listed in approve_in_chat, work as before: the user says yes in the chat.

import { formatId, Refused } from "./config.ts";
import { hmac } from "./crypto.ts";
import type { Change, Plan } from "./engine.ts";

/** How long an answer counts. Claude waits up to about 4 minutes. */
const ANSWER_MINUTES = 10;
/** Claude shows up to 4000 characters, as one paragraph. */
const MAX_MESSAGE = 3500;
const KEY = "approval";

/** What the app sent along with this call. Only there if the app can ask. */
export interface Click { responses?: Record<string, any>; state?: unknown }

/** Thrown when the user has to be asked. Becomes the answer to the call; the app then repeats it with the user's answer. */
export class ClickNeeded extends Error {
  result: object;
  constructor(result: object) {
    super("The user has to approve this change.");
    this.result = result;
  }
}

/**
 * Asks the user, or reads their answer. Returns null if they approved, otherwise what to tell Claude.
 * token: the checked confirm_token. It stands for account, tool, person and exactly these changes.
 */
export async function askForClick(click: Click, plan: Plan, account: { cid: string; name: string }, token: string, secret: string, now: number): Promise<object | null> {
  const answer = click.responses?.[KEY];
  if (!answer || click.state === undefined) {
    throw new ClickNeeded({
      resultType: "input_required",
      inputRequests: { [KEY]: { method: "elicitation/create", params: { mode: "form", message: question(plan, account), requestedSchema: form(plan) } } },
      requestState: await sign(token, secret, now),
    });
  }
  const asked = Number(/^(\d+)\./.exec(String(click.state))?.[1] ?? NaN);
  if (click.state !== (await sign(token, secret, asked))) throw new Refused("Nothing was changed. This approval belongs to another change. Run the dry run again.");
  if (now - asked > ANSWER_MINUTES * 60) throw new Refused("Nothing was changed. The approval came too late. Run the dry run again.");

  if (answer.action === "accept") {
    if (!plan.critical.length || answer.content?.accept_warnings === true) return null;
    return { mode: "not_approved", message: "Nothing was changed. The user approved, but did not tick the box for the critical warnings. " +
      "Tell them, and ask whether they want to see the question again." };
  }
  if (answer.action === "decline") {
    return { mode: "not_approved", message: "Nothing was changed. The user declined. Do not try again unless they ask for it." };
  }
  return { mode: "not_approved", message: "Nothing was changed. The question was closed or not answered in time. Tell the user, and call this " +
    "again only when they say they are ready. In a scheduled task nobody can answer: the user can list this tool under approve_in_chat in the settings." };
}

const sign = async (token: string, secret: string, asked: number) => `${asked}.${await hmac(secret, JSON.stringify(["click", token, asked]))}`;

const form = (plan: Plan) => ({
  type: "object",
  properties: plan.critical.length ? { accept_warnings: { type: "boolean", title: "I have read the warnings and want this anyway", default: false } } : {},
});

function question(plan: Plan, { cid, name }: { cid: string; name: string }): string {
  // Settings of a new object read better as text: "daily budget: 20.00 EUR; locations: Lisbon | Porto"
  const settings = (v: object) => Object.entries(v).map(([key, item]) => `${key.replaceAll("_", " ")}: ${Array.isArray(item) ? item.join(" | ") : item}`).join("; ");
  const value = (v: unknown) => (v === null || v === undefined || v === "" ? "none" : typeof v === "string" ? v : JSON.stringify(v));
  const line = ({ object, field, old, new: next }: Change) => (old === null && next && typeof next === "object" && !Array.isArray(next)
    ? `${object}: ${settings(next)}` : `${object}: ${field} from ${value(old)} to ${value(next)}`);
  const count = plan.changes.length;
  let message = `Make ${count === 1 ? "this change" : `these ${count} changes`} in account '${name}' (${formatId(cid)})? `;
  if (plan.critical.length) message += `WARNING: ${plan.critical.join(" ")} `;
  for (const [i, change] of plan.changes.entries()) {
    const next = `${count > 1 ? `(${i + 1}) ` : ""}${line(change)}. `;
    if (message.length + next.length > MAX_MESSAGE) {
      message = `${message.slice(0, MAX_MESSAGE)}... NOT SHOWN HERE: ${count - i} of ${count} changes. Compare them in the chat, or decline and ask for smaller steps.`;
      break;
    }
    message += next;
  }
  return message.replace(/\s+/g, " ").trim();
}
