// Copyright (C) 2026 Tobias Leingruber
// SPDX-License-Identifier: AGPL-3.0-only
// Adding, setting up, blocking and removing customers.

import { DurableObject } from "cloudflare:workers";
import { newCode, sha256 } from "./keys.js";
import { adminPage, setupPage } from "./pages.js";
import { directoryOf, serverOf } from "./servers.js";

const NAME = /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/;
const EMAIL = /^[^\s@,*"<>]+@[^\s@,*"<>]+\.[^\s@,*"<>]+$/;
const MAX_USERS = 20;

/** The list of customer names. Everything else is with the customer's own server. */
export class Directory extends DurableObject {
  async has(name) {
    return (await this.ctx.storage.get(`customer:${name}`)) !== undefined;
  }

  async list() {
    const entries = await this.ctx.storage.list({ prefix: "customer:" });
    return [...entries].map(([key, value]) => ({ name: key.slice("customer:".length), ...value }));
  }

  async add(name) {
    await this.ctx.storage.put(`customer:${name}`, { created: new Date().toISOString() });
  }

  async remove(name) {
    await this.ctx.storage.delete(`customer:${name}`);
  }
}

const refuse = (error, status = 400) => Response.json({ error }, { status });

function page(html) {
  const nonce = newCode();
  return new Response(html(nonce), {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'; ` +
                                 "base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      "referrer-policy": "no-referrer",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

async function readJson(request) {
  try {
    const body = await request.json();
    return body && typeof body === "object" ? body : {};
  } catch {
    return {};
  }
}

// ---- /admin -----------------------------------------------------------------

export async function admin(request, env, origin) {
  const path = new URL(request.url).pathname;
  if (path === "/admin" && request.method === "GET") return page(adminPage);

  // Comparing digests takes the same time for every wrong token.
  const token = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
  if ((await sha256(token)) !== (await sha256(env.ADMIN_TOKEN))) return refuse("Zugangsschlüssel stimmt nicht.", 401);

  const link = async (name) => ({ link: `${origin}/setup/${name}#${await serverOf(env, name).newLink(name)}` });

  if (path === "/admin/customers" && request.method === "GET") {
    const customers = await directoryOf(env).list();
    return Response.json(await Promise.all(customers.map(async (c) => ({ ...c, ...(await serverOf(env, c.name).info()) }))));
  }
  if (path === "/admin/customers" && request.method === "POST") {
    const { name } = await readJson(request);
    if (!NAME.test(name ?? "")) return refuse("Kürzel: 3 bis 32 Zeichen, nur Kleinbuchstaben, Ziffern und Bindestrich.");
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

export async function setup(request, env, origin) {
  const name = new URL(request.url).pathname.slice("/setup/".length);
  if (!NAME.test(name) || !(await directoryOf(env).has(name))) return new Response("Not found\n", { status: 404 });
  const url = `${origin}/c/${name}`;
  if (request.method === "GET") return page((nonce) => setupPage(nonce, url));
  if (request.method !== "POST") return refuse("Nicht erlaubt.", 405);

  const body = await readJson(request);
  const server = serverOf(env, name);
  if (!(await server.checkCode(body.code))) return refuse("Dieser Link ist abgelaufen oder wurde schon benutzt.", 403);

  const { login, error } = checkLogin(body);
  if (error) return refuse(error);
  if (!(await server.saveLogin(body.code, login))) return refuse("Dieser Link wurde schon benutzt.", 403);
  return Response.json({ connector: `${url}/mcp` });
}

/** What a customer entered, checked: {login} or {error} */
export function checkLogin({ clientId, clientSecret, users, maxDailyBudget }) {
  const id = String(clientId ?? "").trim();
  const secret = String(clientSecret ?? "").trim();
  const emails = [...new Set(String(users ?? "").toLowerCase().split(/[\s,;]+/).filter(Boolean))];
  const budget = String(maxDailyBudget ?? "").trim().replace(",", ".");
  if (!/^[\w-]+\.apps\.googleusercontent\.com$/.test(id)) return { error: "Die Client-ID endet auf .apps.googleusercontent.com." };
  if (!/^[\w-]{10,200}$/.test(secret)) return { error: "Der Clientschlüssel sieht nicht richtig aus. Er beginnt meist mit GOCSPX-." };
  if (!emails.length || !emails.every((e) => EMAIL.test(e))) return { error: "Bitte vollständige E-Mail-Adressen eintragen." };
  if (emails.length > MAX_USERS) return { error: `Höchstens ${MAX_USERS} Personen.` };
  if (budget && !(/^\d+(\.\d+)?$/.test(budget) && Number(budget) > 0)) return { error: "Das Tagesbudget muss eine Zahl größer als 0 sein." };
  return { login: { clientId: id, clientSecret: secret, users: emails, maxDailyBudget: budget ? Number(budget) : null } };
}
