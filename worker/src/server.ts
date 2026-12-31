// Copyright (C) 2026 Tobias Leingruber
// SPDX-License-Identifier: AGPL-3.0-only
// One ads-pilot server: sign-in, tools and database of the operator or of one customer. Runs inside its Durable Object.

import { Access } from "./access.ts";
import { AdsError, RestAds, SignInExpired } from "./ads.ts";
import { type Profile, profileFrom } from "./config.ts";
import { deriveSecret, Sealer } from "./crypto.ts";
import { Emails } from "./emails.ts";
import { Writer } from "./engine.ts";
import { handleUpload } from "./images.ts";
import type { Mail } from "./mail.ts";
import { answerMcp, failure } from "./mcp.ts";
import { SignIn } from "./oauth.ts";
import { Store } from "./store.ts";

export interface ServerSettings {
  name: string;
  publicUrl: string;
  clientId: string;
  clientSecret: string;
  users: string[];
  /** Options as in profiles/example.yaml */
  options: Record<string, unknown>;
  /** Master key plus salt: every server has its own keys */
  secret: string;
  salt: string;
  /** Sends an email. Missing: this server has no way to send any */
  sendMail?: (mail: Mail) => Promise<boolean>;
  /** Address of the person who runs this server. Reports may go there too */
  operator?: string;
}

export class Server {
  #profile: Profile;
  #store: Store;
  #signIn: SignIn;
  #confirmKey: string;
  #emails: Emails | null;
  #publicUrl: string;

  private constructor(profile: Profile, store: Store, signIn: SignIn, confirmKey: string, emails: Emails | null, publicUrl: string) {
    this.#profile = profile;
    this.#store = store;
    this.#signIn = signIn;
    this.#confirmKey = confirmKey;
    this.#emails = emails;
    this.#publicUrl = publicUrl;
  }

  static async create(settings: ServerSettings, storage: DurableObjectStorage): Promise<Server> {
    const key = (purpose: string) => deriveSecret(settings.secret, settings.salt, purpose);
    const sealer = new Sealer(await key("storage"));
    const store = new Store(storage, sealer);
    const { publicUrl, clientId, clientSecret, users } = settings;
    const signIn = new SignIn({ publicUrl, clientId, clientSecret, users, clientKey: await key("clients") }, store, new Sealer(await key("sign-in")));
    const emails = settings.sendMail ? new Emails(store, signIn, new URL(publicUrl).origin, settings.sendMail, undefined, settings.operator) : null;
    return new Server(profileFrom(settings.name, settings.options), store, signIn, await key("confirm"), emails, publicUrl);
  }

  /** Reports and warnings that are due */
  sendDue = async (): Promise<void> => this.#emails?.sendDue();

  /** path: without /c/<name> */
  async handle(path: string, request: Request): Promise<Response> {
    if (path === "/upload") return this.#upload(request);
    if (path !== "/mcp") return (await this.#signIn.handle(path, request)) ?? new Response("Not found\n", { status: 404 });
    const token = /^Bearer (\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
    if (!token) return this.#signIn.unauthorized(false);
    try {
      const person = await this.#signIn.whoIs(token);
      if (!person) return this.#signIn.unauthorized(true);
      return await answerMcp(request, () => this.#contextFor(person));
    } catch (error) {
      if (error instanceof SignInExpired) {
        this.#signIn.forget(token);
        return this.#signIn.unauthorized(true);
      }
      if (error instanceof AdsError) return failure(null, -32603, error.message, 503);
      // Its text can hold details of an account, so only the place goes to the log.
      console.error("Unexpected error:", error instanceof Error ? `${error.name} ${error.stack?.split("\n").slice(1, 4).join(" ")}` : typeof error);
      return failure(null, -32603, "Internal error in ads-pilot", 500);
    }
  }

  #upload = (request: Request): Promise<Response> => handleUpload(request, {
    store: this.#store, log: this.#store, profile: this.#profile.name,
    accessOf: (user) => new Access(this.#profile, this.#store.grantsOf(user)),
    adsOf: async (user) => {
      const token = await this.#signIn.offlineToken(user);
      return token ? new RestAds(token) : null;
    },
  });

  #contextFor({ user, email, googleToken }: { user: string; email: string; googleToken: string }) {
    const [profile, log] = [this.#profile, this.#store];
    const ads = new RestAds(googleToken);
    const access = new Access(profile, log.grantsOf(user));
    return { profile, ads, access, log, person: { user, email }, emails: this.#emails, uploads: { store: this.#store, publicUrl: this.#publicUrl }, writer: new Writer({ profile, ads, access, log, secret: this.#confirmKey, user: email }) };
  }
}
