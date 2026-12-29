// Copyright (C) 2026 Tobias Leingruber
// SPDX-License-Identifier: AGPL-3.0-only
// The sign-up for people who want the operator's service: an account with Google, so the operator can get in touch.
//
//   /signup --> Google --/auth/callback--> /account
//
// It asks Google only who someone is, never for Google Ads, and gives no access to any ads-pilot server.
// The operator (everyone in ALLOWED_USERS) sees the list of sign-ups on /account instead.
// Only on when SIGNUP is set.

import { deriveSecret, randomCode, Sealer, sha256 } from "./crypto.ts";
import { directoryOf } from "./customers.ts";
import type { Env } from "./index.ts";
import { askGoogle, claimsOf, GOOGLE_SIGN_IN, redirect } from "./oauth.ts";
import { html } from "./pages.ts";
import { accountPage, type Lang, listPage, noticePage, signUpPage } from "./signup-pages.ts";

const PREFIX = "signup."; // tells our way back from Google from the one of Claude: both use the same address
const TRY_COOKIE = "__Host-ads-pilot-signup";
const COOKIE = "__Host-ads-pilot-account";
const TRY_TIME = 15 * 60; // seconds
const NOTICE_TIME = 5 * 60 * 1000; // milliseconds
const SESSION_TIME = 30 * 24 * 3600;
const LIMITS = { company: 200, phone: 50, accounts: 50, message: 2000 };

/** Who offers the service, from SIGNUP */
export interface Operator { name: string; email: string; privacy: string }
export interface Details { company: string; phone: string; accounts: string; message: string }
export interface SignUp extends Details { id: string; email: string; name: string; lang: Lang; created: string; contacted: boolean }

interface Attempt { browser: string; lang: Lang; expires: number }
interface Session { id: string; email: string; lang: Lang; expires: number }

export const isSignUpPath = (url: URL) => ["/signup", "/signup/new", "/account", "/account/list"].includes(url.pathname) ||
  (url.pathname === "/auth/callback" && (url.searchParams.get("state") ?? "").startsWith(PREFIX));

export async function signUp(request: Request, env: Env, origin: string, later: (work: Promise<unknown>) => void): Promise<Response> {
  const url = new URL(request.url);
  const operator: Operator = JSON.parse(env.SIGNUP!);
  const key = (purpose: string) => deriveSecret(env.ENCRYPTION_SECRET, "signup", purpose);
  const travel = new Sealer(await key("browser"));
  const accounts = new Accounts(env, new Sealer(await key("accounts")));
  const isOperator = (email: string) => (env.ALLOWED_USERS ?? "").toLowerCase().split(",").some((user) => user.trim() === email);

  // Forms only from our own pages. Browsers that do not send this header are covered by SameSite.
  if (request.method === "POST" && !["same-origin", null].includes(request.headers.get("sec-fetch-site"))) return new Response("Forbidden\n", { status: 403 });

  const session = await readSession(request, travel);
  const lang: Lang = url.searchParams.get("lang") === "de" ? "de" : url.searchParams.get("lang") === "en" ? "en" : session?.lang ?? "en";

  switch (`${request.method} ${url.pathname}`) {
    case "GET /signup": return session ? redirect(`${origin}/account?lang=${lang}`) : html(signUpPage(operator, lang));

    case "POST /signup": {
      // The cookie ties the sign-up to this browser: nobody can start one and let someone else finish it.
      const browser = randomCode();
      const attempt: Attempt = { browser: await sha256(browser), lang, expires: Date.now() + TRY_TIME * 1000 };
      const query = new URLSearchParams({
        client_id: env.GOOGLE_CLIENT_ID!, redirect_uri: `${origin}/auth/callback`, response_type: "code", scope: "openid email profile",
        prompt: "select_account", state: PREFIX + (await travel.seal(attempt)),
      });
      return withCookie(redirect(`${GOOGLE_SIGN_IN}?${query}`), TRY_COOKIE, browser, TRY_TIME);
    }

    case "GET /auth/callback": {
      const attempt = await travel.open<Attempt>(url.searchParams.get("state")!.slice(PREFIX.length)).catch(() => null);
      const browser = cookie(request, TRY_COOKIE);
      if (!attempt || !browser || attempt.expires < Date.now() || attempt.browser !== (await sha256(browser))) return html(noticePage("expired", lang), 400);
      if (url.searchParams.get("error")) return redirect(`${origin}/signup?lang=${attempt.lang}`);
      const answer = await askGoogle({
        grant_type: "authorization_code", code: url.searchParams.get("code") ?? "", redirect_uri: `${origin}/auth/callback`,
        client_id: env.GOOGLE_CLIENT_ID!, client_secret: env.GOOGLE_CLIENT_SECRET!,
      });
      // Straight from Google over HTTPS, so the signature needs no check (OpenID Connect Core 3.1.3.7).
      const person = claimsOf(answer.id_token ?? "");
      if (person.aud !== env.GOOGLE_CLIENT_ID || !person.sub || !person.email || person.email_verified !== true) return html(noticePage("failed", attempt.lang), 400);
      const id = String(person.sub);
      const email = String(person.email).toLowerCase();
      if (!isOperator(email)) {
        const isNew = await accounts.add({ id, email, name: String(person.name ?? "").slice(0, 200), lang: attempt.lang });
        if (isNew && env.NOTIFY_URL) later(notify(env.NOTIFY_URL, `${origin}/account?lang=de`, await accounts.announce(id)));
      }
      const sealed = await travel.seal({ id, email, lang: attempt.lang, expires: Date.now() + SESSION_TIME * 1000 } satisfies Session);
      return withCookie(withCookie(redirect(`${origin}/account?lang=${attempt.lang}`), COOKIE, sealed, SESSION_TIME), TRY_COOKIE, "", 0);
    }

    // Who just signed up, for the script behind NOTIFY_URL. The code came with our message and works once.
    case "GET /signup/new": {
      const account = await accounts.announced(request.headers.get("x-ads-pilot-code") ?? "");
      if (!account) return new Response("Not found\n", { status: 404 });
      return Response.json({ name: account.name, email: account.email, lang: account.lang }, { headers: { "cache-control": "no-store" } });
    }

    case "GET /account": {
      if (session && isOperator(session.email)) return html(listPage(await accounts.all()));
      const account = session && (await accounts.get(session.id));
      if (!account) return withCookie(redirect(`${origin}/signup?lang=${lang}`), COOKIE, "", 0);
      return html(accountPage(account, operator, lang, url.searchParams.has("saved")));
    }

    case "POST /account": {
      const form = new URLSearchParams(await request.text());
      const signedOut = () => withCookie(redirect(`${origin}/signup?lang=${lang}`), COOKIE, "", 0);
      if (!session || form.get("action") === "leave") return signedOut();
      if (form.get("action") === "delete") {
        await accounts.remove(session.id);
        return withCookie(html(noticePage("deleted", lang)), COOKIE, "", 0);
      }
      const details = Object.fromEntries(Object.entries(LIMITS).map(([name, max]) => [name, (form.get(name) ?? "").trim().slice(0, max)])) as unknown as Details;
      return (await accounts.change(session.id, details)) ? redirect(`${origin}/account?lang=${lang}&saved`) : signedOut();
    }

    case "POST /account/list": {
      if (!session || !isOperator(session.email)) return new Response("Not found\n", { status: 404 });
      const form = new URLSearchParams(await request.text());
      const id = form.get("id") ?? "";
      if (form.get("action") === "delete") await accounts.remove(id);
      else await accounts.change(id, { contacted: form.get("action") === "contacted" });
      return redirect(`${origin}/account`);
    }

    default: return new Response("Not found\n", { status: 404 });
  }
}

/** The people who signed up, encrypted in the directory */
class Accounts {
  #store;
  #sealer: Sealer;

  constructor(env: Env, sealer: Sealer) {
    this.#store = directoryOf(env);
    this.#sealer = sealer;
  }

  async get(id: string): Promise<SignUp | null> {
    const sealed = await this.#store.getSignUp(id);
    return sealed ? this.#sealer.open<SignUp>(sealed) : null;
  }

  async all(): Promise<SignUp[]> {
    const list = await Promise.all((await this.#store.listSignUps()).map((sealed) => this.#sealer.open<SignUp>(sealed)));
    return list.sort((a, b) => b.created.localeCompare(a.created));
  }

  /** true: signed up for the first time. Otherwise only name and address are brought up to date. */
  async add(person: Pick<SignUp, "id" | "email" | "name" | "lang">): Promise<boolean> {
    const known = await this.get(person.id);
    const account = { company: "", phone: "", accounts: "", message: "", created: new Date().toISOString(), contacted: false, ...known, ...person };
    await this.#store.putSignUp(person.id, await this.#sealer.seal(account));
    return !known;
  }

  async change(id: string, changes: Partial<SignUp>): Promise<boolean> {
    const account = await this.get(id);
    if (account) await this.#store.putSignUp(id, await this.#sealer.seal({ ...account, ...changes }));
    return account !== null;
  }

  /** A code to look this person up once, within a few minutes */
  async announce(id: string): Promise<string> {
    const code = randomCode();
    await this.#store.putNotice(code, await this.#sealer.seal({ id, expires: Date.now() + NOTICE_TIME }));
    return code;
  }

  async announced(code: string): Promise<SignUp | null> {
    const sealed = code ? await this.#store.takeNotice(code) : undefined;
    const notice = sealed && (await this.#sealer.open<{ id: string; expires: number }>(sealed));
    return notice && notice.expires > Date.now() ? this.get(notice.id) : null;
  }

  remove = (id: string) => this.#store.removeSignUp(id);
}

/**
 * Tells the operator, e.g. in Google Chat or Slack. The message has no personal data.
 * A script of the operator can use the code to ask GET /signup/new who it was, e.g. to send an email.
 */
async function notify(address: string, list: string, code: string): Promise<void> {
  try {
    const { ok, status } = await fetch(address, { method: "POST", headers: { "content-type": "application/json", "x-ads-pilot-code": code },
      body: JSON.stringify({ text: `Neue Anmeldung bei Ads-Pilot: ${list}` }), signal: AbortSignal.timeout(8000) });
    if (!ok) console.error("Notification refused:", status);
  } catch {
    console.error("Notification failed");
  }
}

// ---- cookies ----

const cookie = (request: Request, name: string): string | null =>
  (request.headers.get("cookie") ?? "").split("; ").find((entry) => entry.startsWith(`${name}=`))?.slice(name.length + 1) || null;

function withCookie(response: Response, name: string, value: string, seconds: number): Response {
  response.headers.append("set-cookie", `${name}=${value}; Path=/; Max-Age=${seconds}; Secure; HttpOnly; SameSite=Lax`);
  return response;
}

async function readSession(request: Request, sealer: Sealer): Promise<Session | null> {
  const session = await sealer.open<Session>(cookie(request, COOKIE) ?? "").catch(() => null);
  return session?.id && session.expires > Date.now() ? session : null;
}
