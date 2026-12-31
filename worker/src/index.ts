// Copyright (C) 2026 Tobias Leingruber
// SPDX-License-Identifier: AGPL-3.0-only
// Claude --https--> this Worker --> one Durable Object per server: sign-in, tools and an encrypted database
//
//   /mcp            the operator's own server
//   /c/<name>/mcp   one customer's server: own database, own keys, own Google Cloud project
//   /upload         where people add images for their ads, with a link from the chat (also /c/<name>/upload)
//   /admin          add, block and remove customers (only with ADMIN_TOKEN)
//   /signup         where people ask for the operator's service (only with SIGNUP), then /account
//   /mail/          the script that sends our emails collects them here (only with MAIL_URL), plus logo and font
//   /setup/<name>   where a customer enters their Google login, with a one-time link

import { DurableObject } from "cloudflare:workers";
import { deriveSecret, randomCode, Sealer, sha256 } from "./crypto.ts";
import { admin, type CustomerLogin, directoryOf, serverOf, setup } from "./customers.ts";
import { isMailPath, mailRoutes, send } from "./mail.ts";
import { asset, plain } from "./pages.ts";
import { isSignUpPath, signUp } from "./signup.ts";
import { Server, type ServerSettings } from "./server.ts";

/** Bindings and secrets, set by deploy.ts */
export interface Env {
  SERVER: DurableObjectNamespace<AdsPilot>;
  DIRECTORY: DurableObjectNamespace<Directory>;
  SIGN_IN_LIMIT: RateLimit;
  JURISDICTION?: DurableObjectJurisdiction; // not available on your own computer
  ENCRYPTION_SECRET: string;
  GOOGLE_CLIENT_ID?: string; // empty: no own server, only customers
  GOOGLE_CLIENT_SECRET?: string;
  ALLOWED_USERS?: string;
  SETTINGS?: string; // JSON
  ADMIN_TOKEN?: string; // empty: no customers
  SIGNUP?: string; // JSON: name, email and privacy page of the operator. Empty: no sign-up
  NOTIFY_URL?: string; // told about new sign-ups, e.g. a webhook of Google Chat or Slack
  MAIL_URL?: string; // script on the operator's website that sends our emails (mail.ts). Empty: no emails
  PUBLIC_URL?: string; // empty: the workers.dev address
}

const SIGN_IN_PATHS = ["/register", "/authorize", "/consent", "/auth/callback", "/token", "/revoke"];
const DISCOVERY = /^(\/\.well-known\/(?:oauth-authorization-server|oauth-protected-resource))(?:\/c\/([a-z0-9-]+))?(?:\/mcp)?$/;
const LINK_DAYS = 14;

const text = (body: string, status = 200) => new Response(body, { status });

export default {
  async fetch(request, env, context) {
    const url = new URL(request.url);
    const origin = env.PUBLIC_URL || url.origin;
    if (url.origin !== origin) return text(`This server moved to ${origin}\n`, 404);
    if (url.pathname === "/") return plain(request, "running", env.SIGNUP && env.GOOGLE_CLIENT_ID ? { url: "/signup", en: "Create an account", de: "Konto anlegen" } : undefined);
    const file = asset(url.pathname);
    if (file) return file;

    if (env.MAIL_URL && isMailPath(url.pathname)) return mailRoutes(request, env);

    if (env.SIGNUP && env.GOOGLE_CLIENT_ID && isSignUpPath(url)) {
      return (await tooMany(request, env)) ?? signUp(request, env, origin, (work) => context.waitUntil(work));
    }

    const page = url.pathname === "/admin" || url.pathname.startsWith("/admin/") ? admin : url.pathname.startsWith("/setup/") ? setup : null;
    if (page) return !env.ADMIN_TOKEN ? plain(request, "missing") : (await tooMany(request, env)) ?? page(request, env, origin);

    const [name, path] = splitPath(url.pathname);
    if (!path) return plain(request, "missing");
    if (SIGN_IN_PATHS.includes(path)) {
      const refused = await tooMany(request, env);
      if (refused) return refused;
    }
    const exists = name === null ? env.GOOGLE_CLIENT_ID : env.ADMIN_TOKEN && (await directoryOf(env).has(name));
    if (!exists) return plain(request, "missing");
    return serverOf(env, name).handle(request, path, name === null ? origin : `${origin}/c/${name}`, name);
  },

  /** Every hour: reports and warnings. Needs PUBLIC_URL, because nobody's request tells us our address here. */
  async scheduled(_event, env) {
    if (!env.MAIL_URL || !env.PUBLIC_URL) return;
    const names = [...(env.GOOGLE_CLIENT_ID ? [null] : []), ...(env.ADMIN_TOKEN ? (await directoryOf(env).list()).map(({ name }) => name) : [])];
    for (const name of names) {
      await serverOf(env, name).sendDue(name === null ? env.PUBLIC_URL : `${env.PUBLIC_URL}/c/${name}`, name)
        .catch((error: unknown) => console.error("Reports failed:", error instanceof Error ? error.name : typeof error));
    }
  },
} satisfies ExportedHandler<Env>;

/** Which server (null: the operator's own), and the path without its name. In discovery paths the name comes last (RFC 8414). */
function splitPath(pathname: string): [string | null, string | null] {
  const discovery = DISCOVERY.exec(pathname);
  if (discovery) return [discovery[2] ?? null, discovery[1]];
  const [, name = null, path] = /^(?:\/c\/([a-z0-9-]+))?(\/.*)$/.exec(pathname) ?? [];
  return [name, path === "/mcp" || path === "/upload" || SIGN_IN_PATHS.includes(path) ? path : null];
}

async function tooMany(request: Request, env: Env): Promise<Response | null> {
  const { success } = await env.SIGN_IN_LIMIT.limit({ key: request.headers.get("cf-connecting-ip") ?? "unknown" });
  return success ? null : plain(request, "busy");
}

/** What is stored about a customer. The Google login in it is encrypted. */
interface CustomerRecord {
  name: string;
  /** Its own part of all keys. Deleted with the customer, and then nothing of theirs can be decrypted. */
  salt: string;
  blocked: boolean;
  users?: string[];
  login?: string;
  codeHash?: string;
  codeExpires?: number;
}

/** One ads-pilot server with its own database */
export class AdsPilot extends DurableObject<Env> {
  /** Kept while this object is awake. Reset when something about the customer changes. */
  #server: Promise<Server | null> | null = null;

  /** customer: name, or null for the operator's own server */
  async handle(request: Request, path: string, publicUrl: string, customer: string | null): Promise<Response> {
    this.#server ??= this.#start(publicUrl, customer);
    let server;
    try {
      server = await this.#server;
    } catch (error) {
      this.#server = null;
      console.error("Cannot start:", error instanceof Error ? error.message : error);
      return plain(request, "broken");
    }
    return server ? server.handle(path, request) : plain(request, "closed");
  }

  async sendDue(publicUrl: string, customer: string | null): Promise<void> {
    this.#server ??= this.#start(publicUrl, customer);
    try {
      await (await this.#server)?.sendDue();
    } catch (error) {
      this.#server = null;
      throw error;
    }
  }

  async #start(publicUrl: string, customer: string | null): Promise<Server | null> {
    const settings = customer ? await this.#customerSettings() : {
      name: "server", clientId: this.env.GOOGLE_CLIENT_ID!, clientSecret: this.env.GOOGLE_CLIENT_SECRET!, salt: "server",
      users: (this.env.ALLOWED_USERS ?? "").toLowerCase().split(",").map((user) => user.trim()).filter(Boolean),
      options: JSON.parse(this.env.SETTINGS || "{}"), operator: this.env.SIGNUP ? JSON.parse(this.env.SIGNUP).email : undefined,
    };
    return settings && Server.create({ ...settings, publicUrl, secret: this.env.ENCRYPTION_SECRET, ...(this.env.MAIL_URL && this.env.PUBLIC_URL ? { sendMail: (mail) => send(this.env, mail) } : {}) }, this.ctx.storage);
  }

  // ---- customers ----

  #record = () => this.ctx.storage.get<CustomerRecord>("customer");

  async #save(record: CustomerRecord): Promise<void> {
    await this.ctx.storage.put("customer", record);
    this.#server = null;
  }

  #loginSealer = async (salt: string) => new Sealer(await deriveSecret(this.env.ENCRYPTION_SECRET, salt, "login"));

  /** A new one-time link. The first one also creates the customer's keys. */
  async newLink(name: string): Promise<string> {
    const code = randomCode();
    const record = (await this.#record()) ?? { name, salt: randomCode(), blocked: false };
    await this.#save({ ...record, codeHash: await sha256(code), codeExpires: Date.now() + LINK_DAYS * 864e5 });
    return code;
  }

  async checkCode(code: string): Promise<boolean> {
    const record = await this.#record();
    return record?.codeHash !== undefined && record.codeExpires! > Date.now() && (await sha256(code)) === record.codeHash;
  }

  async saveLogin(code: string, login: CustomerLogin): Promise<boolean> {
    if (!(await this.checkCode(code))) return false;
    const { codeHash: _, codeExpires: __, ...record } = (await this.#record())!;
    await this.#save({ ...record, login: await (await this.#loginSealer(record.salt)).seal(login), users: login.users });
    return true;
  }

  async #customerSettings(): Promise<Omit<ServerSettings, "publicUrl" | "secret" | "sendMail"> | null> {
    const record = await this.#record();
    if (!record?.login || record.blocked) return null;
    const { maxDailyBudget, ...login } = await (await this.#loginSealer(record.salt)).open<CustomerLogin>(record.login);
    return { ...login, name: record.name, salt: record.salt, options: { max_daily_budget: maxDailyBudget } };
  }

  async setBlocked(blocked: boolean): Promise<void> {
    const record = await this.#record();
    if (record) await this.#save({ ...record, blocked });
  }

  async info(): Promise<{ status: string; users: string[] }> {
    const record = await this.#record();
    return { status: record?.blocked ? "blocked" : record?.login ? "active" : "waiting", users: record?.users ?? [] };
  }

  /** Deletes sign-ins, unlocked accounts, change log and keys. Cannot be undone. */
  async erase(): Promise<void> {
    await this.ctx.storage.deleteAll();
    this.#server = null;
  }
}

/** The list of customer names, everything else is with the customer's own server. And the sign-ups, already encrypted. */
export class Directory extends DurableObject<Env> {
  async has(name: string): Promise<boolean> {
    return (await this.ctx.storage.get(`customer:${name}`)) !== undefined;
  }

  async list(): Promise<{ name: string; created: string }[]> {
    const entries = await this.ctx.storage.list<{ created: string }>({ prefix: "customer:" });
    return [...entries].map(([key, value]) => ({ name: key.slice("customer:".length), ...value }));
  }

  async add(name: string): Promise<void> {
    await this.ctx.storage.put(`customer:${name}`, { created: new Date().toISOString() });
  }

  async remove(name: string): Promise<void> {
    await this.ctx.storage.delete(`customer:${name}`);
  }

  async getSignUp(id: string): Promise<string | undefined> {
    return this.ctx.storage.get(`signup:${id}`);
  }

  async listSignUps(): Promise<string[]> {
    return [...(await this.ctx.storage.list<string>({ prefix: "signup:" })).values()];
  }

  async putSignUp(id: string, sealed: string): Promise<void> {
    await this.ctx.storage.put(`signup:${id}`, sealed);
  }

  /** An email waits here until the script collects it. Old ones go with the next one. */
  async putMail(code: string, sealed: string, expires: number): Promise<void> {
    const old = [...(await this.ctx.storage.list<{ expires: number }>({ prefix: "mail:" }))].filter(([, mail]) => mail.expires <= Date.now());
    await this.ctx.storage.delete(old.map(([key]) => key).slice(0, 128));
    await this.ctx.storage.put(`mail:${code}`, { sealed, expires });
  }

  /** Works once */
  async takeMail(code: string): Promise<string | null> {
    const mail = await this.ctx.storage.get<{ sealed: string; expires: number }>(`mail:${code}`);
    await this.ctx.storage.delete(`mail:${code}`);
    return mail && mail.expires > Date.now() ? mail.sealed : null;
  }

  async removeSignUp(id: string): Promise<void> {
    await this.ctx.storage.delete(`signup:${id}`);
  }
}
