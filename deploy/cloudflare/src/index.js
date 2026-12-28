// Copyright (C) 2026 Tobias Leingruber
// SPDX-License-Identifier: AGPL-3.0-only
//
// Claude --https--> Worker (this file) --> container with the Python server (Dockerfile)
//                                            |  http://state.internal/  (never leaves Cloudflare)
//                                            v
//                                          database of the Durable Object
//
//   /mcp            the operator's own server
//   /c/<name>/mcp   one customer's server: own container, own database, own keys, own Google Cloud project
//   /admin          add, block and remove customers (only with ADMIN_TOKEN)
//   /setup/<name>   where a customer enters their Google login, with a one-time link
//
// The containers have no lasting disk and sleep when nobody uses them. Everything that must survive
// goes to the database, encrypted by the container.

import { WorkerEntrypoint } from "cloudflare:workers";
import { Container } from "@cloudflare/containers";
import { admin, Directory, setup } from "./customers.js";
import { deriveSecret, newCode, open, seal, sha256 } from "./keys.js";
import { directoryOf, serverOf } from "./servers.js";
import { State } from "./state.js";

export { Directory };

const SIGN_IN_PATHS = new Set(["/register", "/authorize", "/consent", "/auth/callback", "/token", "/revoke"]);
const DISCOVERY = /^\/\.well-known\/(?:oauth-authorization-server|openid-configuration|oauth-protected-resource)(?:\/c\/([a-z0-9-]+))?(?:\/mcp)?$/;
const LINK_DAYS = 14;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = env.PUBLIC_URL || url.origin;
    if (url.origin !== origin) return text(`This server moved to ${origin}\n`, 404);
    if (url.pathname === "/") return text("ads-pilot is running.\n");

    const customersOn = Boolean(env.ADMIN_TOKEN);
    if (customersOn && (url.pathname === "/admin" || url.pathname.startsWith("/admin/"))) {
      return (await tooMany(request, env)) ?? admin(request, env, origin);
    }
    if (customersOn && url.pathname.startsWith("/setup/")) return (await tooMany(request, env)) ?? setup(request, env, origin);

    // Which server, and the path it sees. Discovery paths stay as they are, there the name comes last (RFC 8414).
    let path = url.pathname;
    let name = null;
    const discovery = DISCOVERY.exec(path);
    if (discovery) {
      name = discovery[1] ?? null;
    } else {
      const customer = /^\/c\/([a-z0-9-]+)(\/.*)$/.exec(path);
      if (customer) [, name, path] = customer;
      // Anything else would only wake the container for bots.
      if (path !== "/mcp" && path !== "/healthz" && !SIGN_IN_PATHS.has(path) && !DISCOVERY.test(path)) return text("Not found\n", 404);
    }
    if (SIGN_IN_PATHS.has(path)) {
      const refused = await tooMany(request, env);
      if (refused) return refused;
    }

    url.pathname = path;
    const forwarded = new Request(url, request);
    if (name === null) {
      return env.GOOGLE_CLIENT_ID ? serverOf(env).handle(forwarded, origin) : text("Not found\n", 404);
    }
    if (!customersOn || !(await directoryOf(env).has(name))) return text("Not found\n", 404);
    return serverOf(env, name).handle(forwarded, `${origin}/c/${name}`, name);
  },
};

const text = (body, status = 200) => new Response(body, { status });

async function tooMany(request, env) {
  const { success } = await env.SIGN_IN_LIMIT.limit({ key: request.headers.get("cf-connecting-ip") ?? "unknown" });
  return success ? null : text("Too many requests\n", 429);
}

/** One ads-pilot server: a container plus its database. */
export class AdsPilot extends Container {
  defaultPort = 8080;
  pingEndpoint = "container/healthz";
  sleepAfter = "20m";

  /** customer: name, or undefined for the operator's own server */
  async handle(request, publicUrl, customer) {
    const settings = customer ? await this.customerSettings() : this.ownSettings();
    if (!settings) return text("This server is not set up or is blocked.\n", 403);
    this.envVars = { ...settings, ADS_PILOT_PUBLIC_URL: publicUrl, ADS_PILOT_STORAGE: "http://state.internal/" };
    await this.restartIfSettingsChanged();
    if (!this.ctx.container.running) {
      // Needed before every start. Only this container reaches this database.
      const proxy = this.ctx.exports.StateProxy({ props: { server: this.ctx.id.toString() } });
      await this.ctx.container.interceptOutboundHttp("state.internal", proxy);
    }
    return this.fetch(request);
  }

  ownSettings() {
    return {
      ADS_PILOT_GOOGLE_CLIENT_ID: this.env.GOOGLE_CLIENT_ID,
      ADS_PILOT_GOOGLE_CLIENT_SECRET: this.env.GOOGLE_CLIENT_SECRET,
      ADS_PILOT_ALLOWED_USERS: this.env.ALLOWED_USERS,
      ADS_PILOT_SETTINGS: this.env.SETTINGS ?? "",
      ADS_PILOT_SECRET: this.env.ENCRYPTION_SECRET,
    };
  }

  /** A container that is still running from before a change has the old settings, e.g. the old list of users. */
  async restartIfSettingsChanged() {
    const current = await sha256(JSON.stringify(this.envVars));
    if ((await this.ctx.storage.get("settings-digest")) === current) return;
    if (this.ctx.container.running) await this.destroy();
    await this.ctx.storage.put("settings-digest", current);
  }

  database(call) {
    this.stateStore ??= new State(this.ctx.storage);
    return this.stateStore.run(call);
  }

  // ---- customers: one record per server, the Google login in it is encrypted ----

  /** A new one-time link. The first one also creates the server's own salt, so its keys exist nowhere else. */
  async newLink(name) {
    const code = newCode();
    const record = (await this.ctx.storage.get("customer")) ?? { name, salt: newCode(), blocked: false };
    await this.ctx.storage.put("customer", { ...record, codeHash: await sha256(code), codeExpires: Date.now() + LINK_DAYS * 864e5 });
    return code;
  }

  async checkCode(code) {
    const record = await this.ctx.storage.get("customer");
    return Boolean(record?.codeHash) && record.codeExpires > Date.now() && (await sha256(String(code))) === record.codeHash;
  }

  async saveLogin(code, login) {
    if (!(await this.checkCode(code))) return false;
    const { codeHash, codeExpires, ...record } = await this.ctx.storage.get("customer");
    const key = await deriveSecret(this.env.ENCRYPTION_SECRET, record.salt, "login");
    await this.ctx.storage.put("customer", { ...record, login: await seal(key, login), users: login.users });
    return true;
  }

  async customerSettings() {
    const record = await this.ctx.storage.get("customer");
    if (!record?.login || record.blocked) return null;
    const login = await open(await deriveSecret(this.env.ENCRYPTION_SECRET, record.salt, "login"), record.login);
    return {
      ADS_PILOT_NAME: record.name,
      ADS_PILOT_GOOGLE_CLIENT_ID: login.clientId,
      ADS_PILOT_GOOGLE_CLIENT_SECRET: login.clientSecret,
      ADS_PILOT_ALLOWED_USERS: login.users.join(","),
      ADS_PILOT_SETTINGS: login.maxDailyBudget ? `max_daily_budget: ${login.maxDailyBudget}` : "",
      ADS_PILOT_SECRET: await deriveSecret(this.env.ENCRYPTION_SECRET, record.salt, "container"),
    };
  }

  async setBlocked(blocked) {
    const record = await this.ctx.storage.get("customer");
    if (!record) return;
    await this.ctx.storage.put("customer", { ...record, blocked });
    if (blocked && this.ctx.container.running) await this.destroy();
  }

  async info() {
    const record = await this.ctx.storage.get("customer");
    const status = record?.blocked ? "blocked" : record?.login ? "active" : "waiting";
    return { status, users: record?.users ?? [] };
  }

  /** Deletes sign-ins, unlocked accounts, change log and keys. Cannot be undone. */
  async erase() {
    if (this.ctx.container.running) await this.destroy();
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    this.stateStore = undefined;
  }
}

/** Answers a container's calls to http://state.internal/ from the database of the server that started it. */
export class StateProxy extends WorkerEntrypoint {
  async fetch(request) {
    const server = this.env.SERVER.get(this.env.SERVER.idFromString(this.ctx.props.server));
    return Response.json({ result: await server.database(await request.json()) });
  }
}
