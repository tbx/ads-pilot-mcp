// Copyright (C) 2026 Tobias Leingruber
// SPDX-License-Identifier: AGPL-3.0-only
//
// Claude --https--> Worker (this file) --> container with the Python server (Dockerfile)
//                                            |  http://state.internal/  (never leaves Cloudflare)
//                                            v
//                                          database of the Durable Object
//
// The container has no lasting disk and sleeps when nobody uses it. Everything that must survive
// goes to the database, encrypted by the container.

import { WorkerEntrypoint } from "cloudflare:workers";
import { Container } from "@cloudflare/containers";
import { State } from "./state.js";

const SIGN_IN_PATHS = new Set(["/register", "/authorize", "/consent", "/auth/callback", "/token", "/revoke"]);
const passedOn = (path) =>
  path === "/mcp" || path === "/healthz" || path.startsWith("/.well-known/oauth-") || SIGN_IN_PATHS.has(path);

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const publicUrl = env.PUBLIC_URL || url.origin;
    if (url.origin !== publicUrl) return new Response(`This server moved to ${publicUrl}/mcp\n`, { status: 404 });
    if (url.pathname === "/") {
      return new Response("ads-pilot is running.\n\nAdd it to Claude: Settings > Connectors > Add custom connector\n" +
                          `URL: ${publicUrl}/mcp\n`);
    }
    // Anything else would only wake the container for bots.
    if (!passedOn(url.pathname)) return new Response("Not found\n", { status: 404 });
    if (SIGN_IN_PATHS.has(url.pathname)) {
      const { success } = await env.SIGN_IN_LIMIT.limit({ key: request.headers.get("cf-connecting-ip") ?? "unknown" });
      if (!success) return new Response("Too many requests\n", { status: 429 });
    }
    return env.SERVER.get(env.SERVER.idFromName("server")).handle(request, publicUrl);
  },
};

export class AdsPilot extends Container {
  defaultPort = 8080;
  pingEndpoint = "container/healthz";
  sleepAfter = "20m";

  async handle(request, publicUrl) {
    this.envVars = {
      ADS_PILOT_PUBLIC_URL: publicUrl,
      ADS_PILOT_STORAGE: "http://state.internal/",
      ADS_PILOT_GOOGLE_CLIENT_ID: this.env.GOOGLE_CLIENT_ID,
      ADS_PILOT_GOOGLE_CLIENT_SECRET: this.env.GOOGLE_CLIENT_SECRET,
      ADS_PILOT_ALLOWED_USERS: this.env.ALLOWED_USERS,
      ADS_PILOT_SETTINGS: this.env.SETTINGS ?? "",
      ADS_PILOT_SECRET: this.env.ENCRYPTION_SECRET,
    };
    await this.restartIfSettingsChanged();
    if (!this.ctx.container.running) {
      // Needed before every start. Only this container reaches this database.
      const proxy = this.ctx.exports.StateProxy({ props: { server: this.ctx.id.toString() } });
      await this.ctx.container.interceptOutboundHttp("state.internal", proxy);
    }
    return this.fetch(request);
  }

  /** A container that is still running from before a deployment has the old settings, e.g. the old list of users. */
  async restartIfSettingsChanged() {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(this.envVars)));
    const current = btoa(String.fromCharCode(...new Uint8Array(digest)));
    if ((await this.ctx.storage.get("settings-digest")) === current) return;
    if (this.ctx.container.running) await this.destroy();
    await this.ctx.storage.put("settings-digest", current);
  }

  database(call) {
    this.stateStore ??= new State(this.ctx.storage);
    return this.stateStore.run(call);
  }
}

/** Answers the container's calls to http://state.internal/ from the database of the server that started it. */
export class StateProxy extends WorkerEntrypoint {
  async fetch(request) {
    const server = this.env.SERVER.get(this.env.SERVER.idFromString(this.ctx.props.server));
    return Response.json({ result: await server.database(await request.json()) });
  }
}
