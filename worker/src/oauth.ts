// Copyright (C) 2026 Tobias Leingruber
// SPDX-License-Identifier: AGPL-3.0-only
// Signing in. For Claude, this server is the OAuth server; for the person, Google is.
//
//   Claude --/authorize--> our page "connect?" --/consent--> Google --/auth/callback--> Claude --/token--> access token
//
// Claude gets tokens of this server, never those of Google. What has to be remembered on the way travels encrypted
// through the browser, so requests of strangers store nothing. Only people on the list get a session.
// Rules: https://claude.com/docs/connectors/building/authentication, OAuth 2.1, RFC 8414, 9728, 7591, 8252

import { AdsError, SignInExpired } from "./ads.ts";
import { hmac, randomCode, type Sealer, sha256 } from "./crypto.ts";
import { CONNECTORS, consentPage, html, type Link, messagePage } from "./pages.ts";
import type { Store } from "./store.ts";

const ADS_SCOPE = "https://www.googleapis.com/auth/adwords";
const GOOGLE_SCOPES = `openid https://www.googleapis.com/auth/userinfo.email ${ADS_SCOPE}`;
export const GOOGLE_SIGN_IN = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN = "https://oauth2.googleapis.com/token";

/** Where a finished sign-in may be sent: Claude, and Claude Code on the same computer (any port) */
const CLAUDE_CALLBACKS = ["https://claude.ai/api/mcp/auth_callback", "https://claude.com/api/mcp/auth_callback",
  "http://localhost/callback", "http://127.0.0.1/callback"];

const MINUTE = 60_000;
const SIGN_IN_TIME = 15 * MINUTE;
const CODE_TIME = 5 * MINUTE;
const ACCESS_TIME = 60 * MINUTE;
const SESSION_TIME = 180 * 24 * 60 * MINUTE; // without use
const RENEW_EARLY = 5 * MINUTE; // so that a Google token does not run out during a call
const COOKIE = "__Host-ads-pilot";

export interface SignInSettings {
  publicUrl: string; // e.g. https://ads.example.com or https://ads.example.com/c/name
  clientId: string;
  clientSecret: string;
  users: string[]; // email addresses in lower case
  /** Signs the client IDs this server hands out */
  clientKey: string;
}

/** A sign-in on its way through the browser */
interface Attempt { redirectUri: string; clientId: string; state: string | null; challenge: string; browser: string; expires: number }
interface GoogleTokens { access: string; expires: number; refresh: string }
interface Person { user: string; email: string; google: GoogleTokens }
interface Code extends Person { clientId: string; redirectUri: string; challenge: string }
interface Session extends Person {
  clientId: string;
  access: { hash: string; expires: number }[];
  /** Newest first. The one before stays valid until the newest is used: an answer can get lost on the way. */
  refresh: string[];
}
export interface SignedIn { user: string; email: string; googleToken: string }

/** Refusals of /register and /token, as Claude expects them */
const refuse = (error: string, description: string, status = 400) =>
  Response.json({ error, error_description: description }, { status, headers: { "cache-control": "no-store" } });
const message = (title: string, text: string, status = 400, link: Link | undefined = CONNECTORS) => html(messagePage(title, text, link), status);
const EXPIRED = () => message("Anmeldung abgelaufen", "Bitte in Claude noch einmal auf Verbinden klicken, im selben Browser.");

export class SignIn {
  #settings: SignInSettings;
  #store: Store;
  #sealer: Sealer;
  #renewals = new Map<string, Promise<Session>>();

  constructor(settings: SignInSettings, store: Store, sealer: Sealer) {
    this.#settings = settings;
    this.#store = store;
    this.#sealer = sealer;
  }

  /** Answers the sign-in addresses. null: not one of them */
  async handle(path: string, request: Request): Promise<Response | null> {
    switch (`${request.method} ${path}`) {
      case "GET /.well-known/oauth-protected-resource": return Response.json(this.#resourceMetadata());
      case "GET /.well-known/oauth-authorization-server": return Response.json(this.#serverMetadata());
      case "POST /register": return this.#register(request);
      case "GET /authorize": return this.#authorize(request);
      case "POST /consent": return this.#consent(request);
      case "GET /auth/callback": return this.#callback(request);
      case "POST /token": return this.#token(new URLSearchParams(await request.text()));
      case "POST /revoke": return this.#revoke(new URLSearchParams(await request.text()));
      default: return null;
    }
  }

  // ---- discovery ----

  #resourceMetadata() {
    const { publicUrl } = this.#settings;
    return { resource: `${publicUrl}/mcp`, authorization_servers: [publicUrl], bearer_methods_supported: ["header"], resource_name: "Ads-Pilot" };
  }

  #serverMetadata() {
    const { publicUrl } = this.#settings;
    return {
      issuer: publicUrl,
      authorization_endpoint: `${publicUrl}/authorize`,
      token_endpoint: `${publicUrl}/token`,
      registration_endpoint: `${publicUrl}/register`,
      revocation_endpoint: `${publicUrl}/revoke`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      revocation_endpoint_auth_methods_supported: ["none"],
      authorization_response_iss_parameter_supported: true,
    };
  }

  /** The answer to a call without a valid token. Claude then starts the sign-in, or renews its token. */
  unauthorized(hadToken: boolean): Response {
    const url = new URL(this.#settings.publicUrl);
    const metadata = `${url.origin}/.well-known/oauth-protected-resource${url.pathname.replace(/\/$/, "")}/mcp`;
    return new Response(null, { status: 401, headers: {
      "www-authenticate": `Bearer ${hadToken ? 'error="invalid_token", ' : ""}resource_metadata="${metadata}"`,
    } });
  }

  // ---- Claude registers ----

  /** The client ID holds the allowed addresses, signed. So nothing needs to be stored. */
  async #register(request: Request): Promise<Response> {
    const body: any = await request.json().catch(() => null);
    const uris: unknown = body?.redirect_uris;
    if (!Array.isArray(uris) || !uris.length || uris.length > CLAUDE_CALLBACKS.length || !uris.every((uri) => CLAUDE_CALLBACKS.includes(withoutPort(uri)))) {
      return refuse("invalid_redirect_uri", "This server only works with Claude.");
    }
    const redirects = uris.map((uri) => String(CLAUDE_CALLBACKS.indexOf(withoutPort(uri)))).join("");
    const payload = `${redirects}.${randomCode().slice(0, 16)}`;
    return Response.json({
      client_id: `${payload}.${await hmac(this.#settings.clientKey, payload)}`,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      redirect_uris: uris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      ...(typeof body.client_name === "string" ? { client_name: body.client_name.slice(0, 100) } : {}),
    }, { status: 201, headers: { "cache-control": "no-store" } });
  }

  async #mayUse(clientId: string | null, redirectUri: string): Promise<boolean> {
    const [redirects = "", nonce = "", signature = ""] = (clientId ?? "").split(".");
    if (signature !== (await hmac(this.#settings.clientKey, `${redirects}.${nonce}`))) return false;
    return [...redirects].some((index) => CLAUDE_CALLBACKS[Number(index)] === withoutPort(redirectUri));
  }

  // ---- the person signs in ----

  async #authorize(request: Request): Promise<Response> {
    const query = new URL(request.url).searchParams;
    const [clientId, redirectUri, state, challenge] = ["client_id", "redirect_uri", "state", "code_challenge"].map((name) => query.get(name));
    if (!clientId && !redirectUri) {
      return message("Bitte in Claude starten", "Diese Seite öffnet sich von selbst, wenn Sie in Claude beim Konnektor Ads-Pilot auf Verbinden klicken. Direkt aufgerufen fehlt ihr die Anfrage von Claude.");
    }
    if (!redirectUri || !(await this.#mayUse(clientId, redirectUri))) {
      return message("Anmeldung nicht möglich", "Dieser Link gehört nicht zu Claude. Bitte in Claude den Konnektor entfernen und neu hinzufügen.");
    }
    const resource = query.get("resource");
    const problem = query.get("response_type") !== "code" ? "unsupported_response_type"
      : !challenge || query.get("code_challenge_method") !== "S256" ? "invalid_request"
      : resource && resource.replace(/\/$/, "") !== `${this.#settings.publicUrl}/mcp` ? "invalid_target" : null;
    if (problem) return this.#backToClaude({ redirectUri, state }, { error: problem });

    // The cookie ties the sign-in to this browser: nobody can start one and let someone else finish it.
    const known = cookieOf(request);
    const browser = known ?? randomCode();
    const attempt: Attempt = { clientId: clientId!, redirectUri, state, challenge: challenge!, browser: await sha256(browser), expires: Date.now() + SIGN_IN_TIME };
    const page = html(consentPage(`${this.#settings.publicUrl}/consent`, await this.#sealer.seal(attempt), new URL(redirectUri).hostname));
    if (!known) page.headers.append("set-cookie", `${COOKIE}=${browser}; Path=/; Max-Age=${SIGN_IN_TIME / 1000}; Secure; HttpOnly; SameSite=Lax`);
    return page;
  }

  /** Reads what travelled through the browser. null: too old, tampered with or from another browser */
  async #attempt(sealed: string | null, request: Request): Promise<Attempt | null> {
    const attempt = await this.#sealer.open<Attempt>(sealed ?? "").catch(() => null);
    const browser = cookieOf(request);
    if (!attempt || !browser || attempt.expires < Date.now() || attempt.browser !== (await sha256(browser))) return null;
    return attempt;
  }

  async #consent(request: Request): Promise<Response> {
    const form = new URLSearchParams(await request.text());
    const sealed = form.get("attempt");
    const attempt = await this.#attempt(sealed, request);
    if (!attempt) return EXPIRED();
    if (form.get("answer") !== "yes") return this.#backToClaude(attempt, { error: "access_denied" });
    const query = new URLSearchParams({
      client_id: this.#settings.clientId, redirect_uri: `${this.#settings.publicUrl}/auth/callback`, response_type: "code", scope: GOOGLE_SCOPES,
      access_type: "offline", prompt: "consent", // both are needed to get a refresh token every time
      state: sealed!,
    });
    return redirect(`${GOOGLE_SIGN_IN}?${query}`);
  }

  async #callback(request: Request): Promise<Response> {
    const query = new URL(request.url).searchParams;
    const attempt = await this.#attempt(query.get("state"), request);
    if (!attempt) return EXPIRED();
    if (query.get("error")) return this.#backToClaude(attempt, { error: "access_denied" });

    const answer = await askGoogle({
      grant_type: "authorization_code", code: query.get("code") ?? "", redirect_uri: `${this.#settings.publicUrl}/auth/callback`,
      client_id: this.#settings.clientId, client_secret: this.#settings.clientSecret,
    });
    if (answer.error === "invalid_client") {
      return message("Google-Zugang stimmt nicht", "Client-ID oder Clientschlüssel dieses Servers sind falsch. Bitte den Betreiber informieren.", 502);
    }
    if (!answer.access_token || !answer.id_token) return EXPIRED();
    // Straight from Google over HTTPS, so the signature needs no check (OpenID Connect Core 3.1.3.7).
    const person = claimsOf(answer.id_token);
    const email = String(person.email ?? "").toLowerCase();
    if (person.aud !== this.#settings.clientId || !person.sub) return EXPIRED();
    if (person.email_verified !== true || !this.#settings.users.includes(email)) {
      return message("Kein Zugang", "Dieses Google-Konto steht nicht auf der Liste dieses Servers. Bitte ein anderes Konto wählen oder den Betreiber fragen.", 403);
    }
    if (!String(answer.scope ?? "").split(" ").includes(ADS_SCOPE) || !answer.refresh_token) {
      return message("Häkchen für Google Ads fehlt", "Bitte in Claude noch einmal auf Verbinden klicken und auf der Seite von Google das Häkchen für Google Ads setzen.");
    }
    const code = randomCode();
    const entry: Code = { user: person.sub, email, google: tokensFrom(answer), clientId: attempt.clientId, redirectUri: attempt.redirectUri, challenge: attempt.challenge };
    await this.#store.put("code", await sha256(code), entry, Date.now() + CODE_TIME);
    return this.#backToClaude(attempt, { code });
  }

  #backToClaude({ redirectUri, state }: { redirectUri: string; state: string | null }, result: Record<string, string>): Response {
    const url = new URL(redirectUri);
    for (const [name, value] of Object.entries({ ...result, ...(state === null ? {} : { state }), iss: this.#settings.publicUrl })) url.searchParams.set(name, value);
    return redirect(url.href);
  }

  // ---- Claude gets and renews its tokens ----

  async #token(form: URLSearchParams): Promise<Response> {
    switch (form.get("grant_type")) {
      case "authorization_code": return this.#firstTokens(form);
      case "refresh_token": return this.#renewedTokens(form);
      default: return refuse("unsupported_grant_type", "Use authorization_code or refresh_token.");
    }
  }

  async #firstTokens(form: URLSearchParams): Promise<Response> {
    const code = await this.#store.take<Code>("code", await sha256(form.get("code") ?? ""));
    if (!code || code.clientId !== form.get("client_id") || code.redirectUri !== form.get("redirect_uri") ||
        code.challenge !== (await sha256(form.get("code_verifier") ?? ""))) {
      return refuse("invalid_grant", "The code is wrong, expired or was used before.");
    }
    const { user, email, google, clientId } = code;
    return this.#issue(randomCode(), { user, email, google, clientId, access: [], refresh: [] });
  }

  async #renewedTokens(form: URLSearchParams): Promise<Response> {
    const token = form.get("refresh_token") ?? "";
    const { id, session } = await this.#find(token);
    const position = session?.refresh.indexOf(await sha256(token)) ?? -1;
    if (!session || position < 0 || session.clientId !== form.get("client_id")) return refuse("invalid_grant", "Please sign in again.");
    // The newest token arrived, so the one before is no longer needed.
    return this.#issue(id, { ...session, refresh: session.refresh.slice(position) });
  }

  async #issue(id: string, session: Session): Promise<Response> {
    const [access, refresh] = [`${id}.${randomCode()}`, `${id}.${randomCode()}`];
    session.access = [{ hash: await sha256(access), expires: Date.now() + ACCESS_TIME }, ...session.access.filter((old) => old.expires > Date.now())].slice(0, 5);
    session.refresh = [await sha256(refresh), ...session.refresh].slice(0, 2);
    await this.#save(id, session);
    return Response.json({ access_token: access, token_type: "Bearer", expires_in: ACCESS_TIME / 1000, refresh_token: refresh }, { headers: { "cache-control": "no-store" } });
  }

  async #revoke(form: URLSearchParams): Promise<Response> {
    const token = form.get("token") ?? "";
    const { id, session } = await this.#find(token);
    const hash = await sha256(token);
    if (session && (session.refresh.includes(hash) || session.access.some((access) => access.hash === hash))) this.#store.delete("session", id);
    return new Response(null);
  }

  // ---- every call ----

  #save = (id: string, session: Session) => this.#store.put("session", id, session, Date.now() + SESSION_TIME);

  /** The session a token belongs to, if its person is still on the list. The token itself is not checked yet. */
  async #find(token: string): Promise<{ id: string; session: Session | null }> {
    const [id] = token.split(".");
    const session = await this.#store.get<Session>("session", id);
    return { id, session: session && this.#settings.users.includes(session.email) ? session : null };
  }

  /** Who is calling, with a valid Google token. null: has to sign in */
  async whoIs(token: string): Promise<SignedIn | null> {
    const { id, session } = await this.#find(token);
    const hash = await sha256(token);
    if (!session?.access.some((access) => access.hash === hash && access.expires > Date.now())) return null;
    const { user, email, google } = session.google.expires > Date.now() + RENEW_EARLY ? session : await this.#renewGoogle(id);
    return { user, email, googleToken: google.access };
  }

  isListed = (email: string): boolean => this.#settings.users.includes(email);

  /**
   * A Google token for a report while the person is away. null: they have to sign in again.
   * Nothing is saved, so reports do not keep a sign-in alive that nobody uses any more.
   */
  async offlineToken(user: string): Promise<string | null> {
    const sessions = (await this.#store.all<Session>("session")).filter((session) => session.user === user && this.isListed(session.email));
    for (const { google } of sessions.sort((a, b) => b.google.expires - a.google.expires)) {
      if (google.expires > Date.now() + RENEW_EARLY) return google.access;
      const answer = await askGoogle({ grant_type: "refresh_token", refresh_token: google.refresh, client_id: this.#settings.clientId, client_secret: this.#settings.clientSecret });
      if (answer.access_token) return answer.access_token;
      if (answer.error !== "invalid_grant") throw new AdsError("Google did not renew the sign-in.");
    }
    return null;
  }

  /** Google no longer accepts this sign-in. */
  forget(token: string): void {
    this.#store.delete("session", token.split(".")[0]);
  }

  /** Several calls at the same moment share one renewal. */
  #renewGoogle(id: string): Promise<Session> {
    let renewal = this.#renewals.get(id);
    if (!renewal) {
      renewal = this.#askForNewGoogleToken(id).finally(() => this.#renewals.delete(id));
      this.#renewals.set(id, renewal);
    }
    return renewal;
  }

  async #askForNewGoogleToken(id: string): Promise<Session> {
    const refresh = (await this.#store.get<Session>("session", id))?.google.refresh ?? "";
    const answer = await askGoogle({ grant_type: "refresh_token", refresh_token: refresh, client_id: this.#settings.clientId, client_secret: this.#settings.clientSecret });
    if (answer.error === "invalid_grant") throw new SignInExpired();
    if (!answer.access_token) throw new AdsError(`Google did not renew the sign-in (${answer.error ?? "no reason given"}). Try again in a moment.`);
    const session = await this.#store.get<Session>("session", id); // again: Claude may have renewed its own token meanwhile
    if (!session) throw new SignInExpired();
    session.google = { ...tokensFrom(answer), refresh: answer.refresh_token ?? session.google.refresh };
    await this.#save(id, session);
    return session;
  }
}

// ---- helpers ----

export const redirect = (location: string) => new Response(null, { status: 302, headers: { location, "cache-control": "no-store", "referrer-policy": "no-referrer" } });

const cookieOf = (request: Request): string | null => new RegExp(`(?:^|; )${COOKIE}=([\\w-]{43})(?:;|$)`).exec(request.headers.get("cookie") ?? "")?.[1] ?? null;

/** "http://localhost:3118/callback" -> "http://localhost/callback". Claude Code uses another port every time. */
const withoutPort = (uri: unknown): string => String(uri).replace(/^(http:\/\/(?:localhost|127\.0\.0\.1)):\d{1,5}\//, "$1/");

const tokensFrom = (answer: any): GoogleTokens => ({ access: answer.access_token, expires: Date.now() + Number(answer.expires_in ?? 3600) * 1000, refresh: answer.refresh_token ?? "" });

export function claimsOf(idToken: string): any {
  try {
    const base64 = idToken.split(".")[1].replaceAll("-", "+").replaceAll("_", "/");
    return JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))));
  } catch {
    return {};
  }
}

export async function askGoogle(form: Record<string, string>): Promise<any> {
  try {
    const response = await fetch(GOOGLE_TOKEN, { method: "POST", body: new URLSearchParams(form), signal: AbortSignal.timeout(8000) });
    return await response.json();
  } catch {
    return { error: "no answer" };
  }
}
