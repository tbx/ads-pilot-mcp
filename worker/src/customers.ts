// Copyright (C) 2026 Tobias Leingruber
// SPDX-License-Identifier: AGPL-3.0-only
// Adding, setting up, blocking and removing customers.

import type { Env } from "./index.ts";
import { sha256 } from "./crypto.ts";
import { adminPage, html, setupPage } from "./pages.ts";

const NAME = /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/;
const EMAIL = /^[^\s@,*"<>]+@[^\s@,*"<>]+\.[^\s@,*"<>]+$/;
const MAX_USERS = 20;

/** What a customer entered on the setup page */
export interface CustomerLogin { clientId: string; clientSecret: string; users: string[]; maxDailyBudget: number | null }

/** Where the data stays. Fixed with the first deployment: elsewhere, the same names are different, empty servers. */
const within = <T extends Rpc.DurableObjectBranded>(env: Env, namespace: DurableObjectNamespace<T>) =>
  env.JURISDICTION ? namespace.jurisdiction(env.JURISDICTION) : namespace;

/** The operator's own server, or the one of a customer */
export const serverOf = (env: Env, name: string | null) => within(env, env.SERVER).getByName(name ? `customer:${name}` : "server");
export const directoryOf = (env: Env) => within(env, env.DIRECTORY).getByName("directory");

const refuse = (error: string, status = 400) => Response.json({ error }, { status });

async function readJson(request: Request): Promise<Record<string, unknown>> {
  const body: unknown = await request.json().catch(() => null);
  return body && typeof body === "object" ? body as Record<string, unknown> : {};
}

// ---- /admin -----------------------------------------------------------------

export async function admin(request: Request, env: Env, origin: string): Promise<Response> {
  const path = new URL(request.url).pathname;
  if (path === "/admin" && request.method === "GET") return html(adminPage);

  // Comparing digests takes the same time for every wrong token.
  const token = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
  if ((await sha256(token)) !== (await sha256(env.ADMIN_TOKEN!))) return refuse("Zugangsschlüssel stimmt nicht.", 401);

  const link = async (name: string) => ({ link: `${origin}/setup/${name}#${await serverOf(env, name).newLink(name)}` });

  if (path === "/admin/customers" && request.method === "GET") {
    const customers = await directoryOf(env).list();
    return Response.json(await Promise.all(customers.map(async (c) => ({ ...c, ...(await serverOf(env, c.name).info()) }))));
  }
  if (path === "/admin/customers" && request.method === "POST") {
    const name = String((await readJson(request)).name ?? "");
    if (!NAME.test(name)) return refuse("Kürzel: 3 bis 32 Zeichen, nur Kleinbuchstaben, Ziffern und Bindestrich.");
    if (await directoryOf(env).has(name)) return refuse("Diesen Kunden gibt es schon.", 409);
    await directoryOf(env).add(name);
    return Response.json(await link(name));
  }

  const [, name, action] = /^\/admin\/customers\/([a-z0-9-]+)(?:\/(link|block|unblock))?$/.exec(path) ?? [];
  if (!name || !(await directoryOf(env).has(name))) return refuse("Nicht gefunden.", 404);
  if (!action && request.method === "DELETE") {
    await serverOf(env, name).erase();
    await directoryOf(env).remove(name);
    return Response.json({});
  }
  if (request.method !== "POST" || !action) return refuse("Nicht erlaubt.", 405);
  if (action === "link") return Response.json(await link(name));
  await serverOf(env, name).setBlocked(action === "block");
  return Response.json({});
}

// ---- /setup/<name> ------------------------------------------------------------

export async function setup(request: Request, env: Env, origin: string): Promise<Response> {
  const name = new URL(request.url).pathname.slice("/setup/".length);
  if (!NAME.test(name) || !(await directoryOf(env).has(name))) return new Response("Not found\n", { status: 404 });
  const url = `${origin}/c/${name}`;
  if (request.method === "GET") return html(setupPage(url));
  if (request.method !== "POST") return refuse("Nicht erlaubt.", 405);

  const body = await readJson(request);
  const code = String(body.code ?? "");
  const server = serverOf(env, name);
  if (!(await server.checkCode(code))) return refuse("Dieser Link ist abgelaufen oder wurde schon benutzt.", 403);

  const login = checkLogin(body);
  if (typeof login === "string") return refuse(login);
  if (!(await server.saveLogin(code, login))) return refuse("Dieser Link wurde schon benutzt.", 403);
  return Response.json({ connector: `${url}/mcp` });
}

/** What a customer entered, checked. Or the text of the first problem. */
export function checkLogin({ clientId, clientSecret, users, maxDailyBudget }: Record<string, unknown>): CustomerLogin | string {
  const id = String(clientId ?? "").trim();
  const secret = String(clientSecret ?? "").trim();
  const emails = [...new Set(String(users ?? "").toLowerCase().split(/[\s,;]+/).filter(Boolean))];
  const budget = String(maxDailyBudget ?? "").trim().replace(",", ".");
  if (!/^[\w-]+\.apps\.googleusercontent\.com$/.test(id)) return "Die Client-ID endet auf .apps.googleusercontent.com.";
  if (!/^[\w-]{10,200}$/.test(secret)) return "Der Clientschlüssel sieht nicht richtig aus. Er beginnt meist mit GOCSPX-.";
  if (!emails.length || !emails.every((email) => EMAIL.test(email))) return "Bitte vollständige E-Mail-Adressen eintragen.";
  if (emails.length > MAX_USERS) return `Höchstens ${MAX_USERS} Personen.`;
  if (budget && !(/^\d+(\.\d+)?$/.test(budget) && Number(budget) > 0)) return "Das Tagesbudget muss eine Zahl größer als 0 sein.";
  return { clientId: id, clientSecret: secret, users: emails, maxDailyBudget: budget ? Number(budget) : null };
}

