// Copyright (C) 2026 Tobias Leingruber
// SPDX-License-Identifier: AGPL-3.0-only
// The whole server in Cloudflare's own runtime (workerd), with a fake Google behind it: sign-in, tools, customers.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, beforeEach, test } from "node:test";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { randomCode, sha256 } from "../src/crypto.ts";
import { FakeGoogle, OWN_CLIENT } from "./fake-google.ts";

const ORIGIN = "https://ads.example.com";
const CLAUDE = "https://claude.ai/api/mcp/auth_callback";
const ADMIN = { authorization: `Bearer ${"a".repeat(32)}`, "content-type": "application/json" };

let worker: Miniflare;
let google: FakeGoogle;

before(async () => {
  const { outputFiles } = await build({ entryPoints: [new URL("../src/index.ts", import.meta.url).pathname], bundle: true, format: "esm", write: false, external: ["cloudflare:workers"] });
  const common = { modules: true as const, compatibilityDate: "2026-12-01" };
  // Every request takes the way of an own domain: through the small Pages project in front.
  const front = { ...common, name: "front", script: readFileSync(new URL("../../deploy/own-domain/public/_worker.js", import.meta.url), "utf8"), serviceBindings: { ADS_PILOT: "ads-pilot" } };
  worker = new Miniflare(convertV4MiniflareOptions({ workers: [front, {
    ...common,
    name: "ads-pilot",
    script: outputFiles[0].text,
    durableObjects: { SERVER: { className: "AdsPilot", useSQLite: true }, DIRECTORY: { className: "Directory", useSQLite: true } },
    ratelimits: { SIGN_IN_LIMIT: { namespace_id: "1", simple: { limit: 1000, period: 60 } } },
    bindings: {
      PUBLIC_URL: ORIGIN, ENCRYPTION_SECRET: "e".repeat(64), ADMIN_TOKEN: "a".repeat(32), GOOGLE_CLIENT_ID: OWN_CLIENT, GOOGLE_CLIENT_SECRET: "own-secret",
      ALLOWED_USERS: "Me@example.com, colleague@example.com", NOTIFY_URL: "https://chat.example.com/hook", MAIL_URL: "https://www.example.com/api/mail.php",
      SIGNUP: JSON.stringify({ name: "Jane Doe", email: "jane@example.com", privacy: "https://example.com/privacy" }), SETTINGS: JSON.stringify({ default_customer_id: "123-456-7890", max_daily_budget: 100 }),
    },
    outboundService: (request: any) => google.answer(request) as any,
  }] }));
  await worker.ready;
});
after(() => worker.dispose());
beforeEach(() => void (google = new FakeGoogle((code) => call("/mail/next", { headers: { "x-ads-pilot-code": code } }))));

const call = (url: string, init: RequestInit = {}): Promise<Response> =>
  worker.dispatchFetch(url.startsWith("http") ? url : ORIGIN + url, { redirect: "manual", ...init } as any) as any;
const form = (values: Record<string, string>) => ({ method: "POST", body: new URLSearchParams(values) });
const json = (values: unknown, headers = {}) => ({ method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(values) });

/** A browser with its cookie, on the way from Claude to Google and back. base: "" or "/c/<name>" */
async function openConsent(base = "", redirectUri = CLAUDE) {
  const client: any = await (await call(`${base}/register`, json({ redirect_uris: [redirectUri], client_name: "Claude" }))).json();
  const verifier = randomCode();
  const query = new URLSearchParams({ response_type: "code", client_id: client.client_id, redirect_uri: redirectUri, state: "s1",
    code_challenge: await sha256(verifier), code_challenge_method: "S256", resource: `${ORIGIN}${base}/mcp` });
  const page = await call(`${base}/authorize?${query}`);
  assert.equal(page.status, 200);
  const cookie = page.headers.get("set-cookie")!.split(";")[0];
  const attempt = /name="attempt" value="([^"]+)"/.exec(await page.text())![1];
  return { clientId: client.client_id as string, verifier, cookie, attempt, redirectUri };
}

async function toGoogle(base = "") {
  const start = await openConsent(base);
  const answer = await call(`${base}/consent`, { ...form({ attempt: start.attempt, answer: "yes" }), headers: { cookie: start.cookie } });
  assert.equal(answer.status, 302);
  return { ...start, google: new URL(answer.headers.get("location")!) };
}

async function signIn(base = "") {
  const start = await toGoogle(base);
  const back = await call(`${base}/auth/callback?code=g1&state=${encodeURIComponent(start.google.searchParams.get("state")!)}`, { headers: { cookie: start.cookie } });
  assert.equal(back.status, 302, await back.clone().text());
  const location = new URL(back.headers.get("location")!);
  const codeForm = { grant_type: "authorization_code", code: location.searchParams.get("code")!, client_id: start.clientId, redirect_uri: CLAUDE, code_verifier: start.verifier };
  const tokens: any = await (await call(`${base}/token`, form(codeForm))).json();
  return { ...start, location, codeForm, access: tokens.access_token as string, refresh: tokens.refresh_token as string };
}

const renew = (clientId: string, token: string) => call("/token", form({ grant_type: "refresh_token", client_id: clientId, refresh_token: token }));
const rpc = (token: string, method: string, params: object = {}, base = "") => call(`${base}/mcp`, json({ jsonrpc: "2.0", id: 1, method, params }, { authorization: `Bearer ${token}` }));

/** Runs a tool. Returns its answer, or the text of the refusal. */
async function tool(token: string, name: string, args: object = {}, base = ""): Promise<any> {
  const { result }: any = await (await rpc(token, "tools/call", { name, arguments: args }, base)).json();
  return result.isError ? result.content[0].text : JSON.parse(result.content[0].text);
}

// ---- emails -----------------------------------------------------------------------------

test("a report goes to the signed-in person, an email can be collected once", async () => {
  const { access } = await signIn();
  const off = await tool(access, "email_reports");
  assert.deepEqual([off.goes_to, off.weekly_report, off.warnings], ["me@example.com", false, false]);
  const on = await tool(access, "email_reports", { weekly_report: true, warnings: true, send_report_now: true });
  assert.match(on.weekly_report, /^Mondays/);
  assert.equal(google.mails.length, 1);
  assert.equal(google.mails[0].to, "me@example.com");
  assert.match(google.mails[0].subject, /Fjord Coffee$/);
  const code = google.asked.find(({ url }) => url.includes("mail.php"))!.headers.get("x-ads-pilot-code")!;
  for (const wrong of [code, "", randomCode()]) assert.equal((await call("/mail/next", { headers: { "x-ads-pilot-code": wrong } })).status, 404);
  const monthly = await tool(access, "email_reports", { monthly_report: true, send_monthly_report: new Date(Date.now() - 864e5).toISOString().slice(0, 7) });
  assert.match(monthly.monthly_report, /^on day 3/);
  assert.match(google.mails.pop().subject, /^Google Ads .* 20\d\d: Fjord Coffee$/);
  assert.deepEqual((await tool(access, "email_reports", { outlook: ["New landing page"] })).outlook, ["New landing page"]);
  assert.match(await tool(access, "email_reports", { outlook: Array(5).fill("x") }), /up to 4 points/);
  await tool(access, "email_reports", { send_report_now: true, send_also_to: "Jane@example.com" });
  assert.deepEqual(google.mails.splice(-2).map(({ to }) => to), ["me@example.com", "jane@example.com"]);
  assert.match(await tool(access, "email_reports", { send_report_now: true, send_also_to: "stranger@example.net" }), /only go to people who may use this server/);
  assert.match(await tool(access, "email_reports", { send_monthly_report: "2999-01" }), /at least one finished day/);
  assert.equal((await tool(access, "email_reports", { monthly_report: false })).monthly_report, false);
  assert.match(await tool(access, "email_reports", { counts_as_inquiry: ["Nope"] }), /No active conversion action named: Nope/);
  assert.equal((await tool(access, "email_reports")).weekly_report, on.weekly_report, "is remembered");
  assert.equal((await (await worker.getWorker("ads-pilot")).scheduled({ cron: "5 * * * *" })).outcome, "ok");
  assert.equal(google.mails.length, 1, "nothing is due before the next day");
  assert.equal((await tool(access, "email_reports", { weekly_report: false, warnings: false })).weekly_report, false);
  const moved = await tool(access, "email_reports", { send_to: "Jane@example.com", send_report_now: true });
  assert.deepEqual([moved.goes_to, google.mails.pop().to], ["jane@example.com", "jane@example.com"]);
  assert.match(await tool(access, "email_reports", { send_to: "stranger@example.net" }), /only go to people who may use this server/);
  assert.equal((await tool(access, "email_reports")).goes_to, "jane@example.com", "is remembered");
  assert.equal((await tool(access, "email_reports", { send_to: "" })).goes_to, "me@example.com");
  await tool(access, "email_reports", { count_calls: false, outlook: [] });
  assert.equal((await tool(access, "email_reports")).count_calls, false, "what counts is remembered without automatic emails");
  assert.equal((await tool(access, "email_reports", { count_calls: true })).count_calls, true);
  for (const [file, type] of [["logo.png", "image/png"], ["header.jpg", "image/jpeg"], ["archivo.woff2", "font/woff2"], ["archivo-bold.woff2", "font/woff2"]]) assert.equal((await call(`/mail/${file}`)).headers.get("content-type"), type);
});

// ---- images -------------------------------------------------------------------------------

test("images go through the page into the unlocked account, and only with a valid link", async () => {
  const { access } = await signIn();
  const customer_id = "123-456-7890";
  await tool(access, "lock_account", { customer_id });
  assert.match(await tool(access, "upload_images"), /is locked/);
  const unlock = await tool(access, "unlock_account", { customer_id });
  await tool(access, "unlock_account", { customer_id, confirm: true, confirm_token: unlock.confirm_token });
  const { upload_link } = await tool(access, "upload_images");
  const [address, code] = upload_link.split("#");
  assert.equal(address, `${ORIGIN}/upload?lang=de`);
  const page = await call(address);
  assert.match(page.headers.get("content-security-policy")!, /img-src blob:/);
  assert.match(await page.text(), /Bilder für Google Ads/);

  const upload = async (body: object) => {
    const answer = await call("/upload", json(body));
    return [answer.status, await answer.json()] as [number, any];
  };
  assert.deepEqual(await upload({ code }), [200, { account: "Fjord Coffee", customer_id }]);
  assert.equal((await upload({ code: randomCode() }))[0], 403);
  assert.deepEqual(await upload({ code, name: "x", data: btoa("<svg>") }), [400, { error: "not_an_image" }]);
  const data = `/9j/${"A".repeat(400)}`;
  assert.equal((await upload({ code, name: "Terrace, 1:1", data }))[1].id, "77");
  const sent = google.asked.filter(({ url }) => url.endsWith("/assets:mutate"));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].body.operations[0].create.imageAsset.data, data);
  assert.match(sent[0].body.operations[0].create.name, /^Terrace, 1:1 .{5}$/);
  const [logged] = (await tool(access, "recent_changes", { limit: 1 })).changes;
  assert.deepEqual([logged.tool, logged.object_id, logged.user], ["upload_images", "77", "me@example.com"]);
  await tool(access, "lock_account", { customer_id });
  assert.equal((await upload({ code, name: "x", data }))[0], 403, "locked again: the link is void");
});

// ---- signing in ------------------------------------------------------------------------

test("without a token, Claude learns where to sign in", async () => {
  for (const base of ["", "/c/nobody"]) {
    const answer = await call(`${base}/mcp`, json({}));
    if (base) return assert.equal(answer.status, 404); // no such customer
    assert.equal(answer.status, 401);
    const url = /resource_metadata="([^"]+)"/.exec(answer.headers.get("www-authenticate")!)![1];
    const resource: any = await (await call(url)).json();
    assert.equal(resource.resource, `${ORIGIN}/mcp`);
    const metadata: any = await (await call(`${resource.authorization_servers[0]}/.well-known/oauth-authorization-server`)).json();
    assert.equal(metadata.issuer, ORIGIN);
    assert.deepEqual(metadata.code_challenge_methods_supported, ["S256"]);
  }
});

test("the full sign-in ends at Claude, and the code works once", async () => {
  const { google: page, location, codeForm, access } = await signIn();
  assert.equal(page.origin, "https://accounts.google.com");
  assert.equal(page.searchParams.get("client_id"), OWN_CLIENT);
  assert.equal(page.searchParams.get("redirect_uri"), `${ORIGIN}/auth/callback`);
  assert.equal(location.origin + location.pathname, CLAUDE);
  assert.equal(location.searchParams.get("state"), "s1");
  assert.equal(location.searchParams.get("iss"), ORIGIN);
  assert.equal((await tool(access, "show_profile")).max_daily_budget, 100);
  assert.equal((await call("/token", form(codeForm))).status, 400);
});

test("only Claude can register, Claude Code on any port", async () => {
  const register = (...uris: string[]) => call("/register", json({ redirect_uris: uris }));
  for (const uri of ["https://evil.example/callback", "https://claude.ai.evil.example/api/mcp/auth_callback", "http://localhost:1@evil.example/callback", "http://localhost:80/other"]) {
    assert.equal((await register(uri)).status, 400, uri);
  }
  assert.equal((await register(CLAUDE, "https://evil.example/")).status, 400);
  const { clientId, attempt } = await openConsent("", "http://localhost:3118/callback");
  assert.ok(attempt);
  const other = new URLSearchParams({ client_id: clientId, response_type: "code", redirect_uri: CLAUDE, code_challenge: "x", code_challenge_method: "S256" });
  assert.equal((await call(`/authorize?${other}`)).status, 400, "an address that was not registered");
  other.set("redirect_uri", "http://127.0.0.1:9/callback");
  assert.equal((await call(`/authorize?${other}`)).status, 400);
});

test("a sign-in cannot be finished in another browser", async () => {
  const start = await toGoogle();
  const state = encodeURIComponent(start.google.searchParams.get("state")!);
  for (const headers of [undefined, { cookie: `__Host-ads-pilot=${randomCode()}` }]) {
    assert.equal((await call(`/auth/callback?code=g1&state=${state}`, { headers })).status, 400);
    assert.equal((await call("/consent", { ...form({ attempt: start.attempt, answer: "yes" }), headers })).status, 400);
  }
  assert.equal(google.asked.length, 0);
});

test("saying no, here or at Google, tells Claude", async () => {
  const start = await openConsent();
  const no = await call("/consent", { ...form({ attempt: start.attempt, answer: "no" }), headers: { cookie: start.cookie } });
  const atGoogle = await call(`/auth/callback?error=access_denied&state=${encodeURIComponent(start.attempt)}`, { headers: { cookie: start.cookie } });
  for (const answer of [no, atGoogle]) assert.match(answer.headers.get("location")!, /^https:\/\/claude\.ai\/.*error=access_denied/);
});

test("only confirmed people on the list, and only with the box for Google Ads", async () => {
  const finish = async () => {
    const start = await toGoogle();
    return call(`/auth/callback?code=g1&state=${encodeURIComponent(start.google.searchParams.get("state")!)}`, { headers: { cookie: start.cookie } });
  };
  google.person.email = "stranger@example.com";
  assert.equal((await finish()).status, 403);
  google.person = { sub: "u1", email: "me@example.com", email_verified: false };
  assert.equal((await finish()).status, 403);
  google.person.email_verified = true;
  google.scope = "openid";
  const answer = await finish();
  assert.equal(answer.status, 400);
  assert.match(await answer.text(), /Häkchen für Google Ads/);
});

test("the code needs the right verifier", async () => {
  const start = await toGoogle();
  const back = await call(`/auth/callback?code=g1&state=${encodeURIComponent(start.google.searchParams.get("state")!)}`, { headers: { cookie: start.cookie } });
  const code = new URL(back.headers.get("location")!).searchParams.get("code")!;
  const answer = await call("/token", form({ grant_type: "authorization_code", code, client_id: start.clientId, redirect_uri: CLAUDE, code_verifier: "guessed" }));
  assert.equal(((await answer.json()) as any).error, "invalid_grant");
});

test("renewing gives new tokens, and a lost answer does no harm", async () => {
  const { clientId, access, refresh } = await signIn();
  const lost: any = await (await renew(clientId, refresh)).json();
  const second: any = await (await renew(clientId, refresh)).json(); // Claude never got the first answer
  assert.ok(lost.refresh_token && second.refresh_token);
  assert.equal((await rpc(second.access_token, "ping")).status, 200);
  assert.equal((await rpc(access, "ping")).status, 200, "running calls keep their token");
  const third: any = await (await renew(clientId, second.refresh_token)).json();
  assert.ok(third.refresh_token);
  assert.equal((await renew(clientId, refresh)).status, 400, "the newer one arrived, so this one is over");
  assert.equal((await renew("x", third.refresh_token)).status, 400);
});

test("disconnecting ends the session", async () => {
  const { access, refresh, clientId } = await signIn();
  await call("/revoke", form({ token: `${access.split(".")[0]}.guess` }));
  assert.equal((await rpc(access, "ping")).status, 200);
  await call("/revoke", form({ token: refresh }));
  assert.equal((await rpc(access, "ping")).status, 401);
  assert.equal((await renew(clientId, refresh)).status, 400);
});

test("a Google token that runs out is renewed once for all calls", async () => {
  google.validFor = 60;
  const { access } = await signIn();
  google.validFor = 3600;
  google.asked = [];
  await Promise.all([tool(access, "list_accounts"), tool(access, "list_accounts"), tool(access, "list_accounts")]);
  assert.equal(google.asked.filter(({ url }) => url.endsWith("/token")).length, 1);
  assert.ok(google.asked.filter(({ url }) => url.includes("googleads")).every(({ headers }) => headers.get("authorization") === "Bearer google-2"));
});

test("when Google ends the sign-in, Claude has to sign in again", async () => {
  google.validFor = 60;
  const { access, clientId, refresh } = await signIn();
  google.refuseRenewal = "internal_failure";
  assert.equal((await rpc(access, "tools/list")).status, 503, "only a disturbance");
  google.refuseRenewal = "invalid_grant";
  assert.equal((await rpc(access, "tools/list")).status, 401);
  assert.equal((await renew(clientId, refresh)).status, 400);
});

// ---- tools ---------------------------------------------------------------------------------

test("the protocol: start, list, unknown methods", async () => {
  const { access } = await signIn();
  const start: any = await (await rpc(access, "initialize", { protocolVersion: "2025-06-18", capabilities: {} })).json();
  assert.equal(start.result.protocolVersion, "2025-06-18");
  assert.match(start.result.instructions, /confirm_token/);
  const { result }: any = await (await rpc(access, "tools/list")).json();
  assert.equal(result.tools.length, 42);
  const budget = result.tools.find((t: any) => t.name === "set_campaign_budget");
  assert.deepEqual(budget.inputSchema.required, ["campaign_id", "daily_amount"]);
  assert.doesNotMatch(JSON.stringify(result.tools), /"optional"|\\n {2}/);
  assert.equal(((await (await rpc(access, "server/discover")).json()) as any).error.code, -32601);
  const headers = { authorization: `Bearer ${access}` };
  assert.equal((await call("/mcp", { headers })).status, 405);
  assert.equal((await call("/mcp", json({ jsonrpc: "2.0", method: "notifications/initialized" }, headers))).status, 202);
  assert.equal((await call("/mcp", { method: "POST", headers, body: "{" })).status, 400);
});

test("unlock, change a budget and undo it, all in the database", async () => {
  const { access } = await signIn();
  const change = { campaign_id: "555", daily_amount: 50 };
  assert.match(await tool(access, "set_campaign_budget", change), /^\[profile server, customer 123-456-7890\] Account 123-456-7890 is locked/);

  const unlock = await tool(access, "unlock_account", { customer_id: "123-456-7890" });
  await tool(access, "unlock_account", { customer_id: "123-456-7890", confirm: true, confirm_token: unlock.confirm_token });
  const dry = await tool(access, "set_campaign_budget", change);
  assert.deepEqual([dry.mode, dry.changes[0].old, dry.changes[0].new], ["dry_run", "40.00 EUR", "50.00 EUR"]);
  assert.equal(google.budget, 40_000_000);
  assert.match(await tool(access, "set_campaign_budget", { ...change, daily_amount: 55, confirm: true, confirm_token: dry.confirm_token }), /confirm_token/);
  const done = await tool(access, "set_campaign_budget", { ...change, confirm: true, confirm_token: dry.confirm_token });
  assert.equal(done.mode, "executed");
  assert.equal(google.budget, 50_000_000);

  const { changes } = await tool(access, "recent_changes");
  assert.deepEqual([changes[0].tool, changes[0].user, changes[0].new], ["set_campaign_budget", "me@example.com", "50.00 EUR"]);
  const undo = await tool(access, "revert_change", { change_id: changes[0].change_id });
  await tool(access, "revert_change", { change_id: changes[0].change_id, confirm: true, confirm_token: undo.confirm_token });
  assert.equal(google.budget, 40_000_000);

  const own = { customer_id: "123-456-7890", max_total_daily_budget: 45 };
  const limits = await tool(access, "set_account_limits", own);
  await tool(access, "set_account_limits", { ...own, confirm: true, confirm_token: limits.confirm_token });
  assert.deepEqual((await tool(access, "show_profile")).account_limits, { "123-456-7890": { max_total_daily_budget: 45 } });
  assert.match((await tool(access, "set_campaign_budget", change)).critical_warnings[0], /50\.00 EUR per day, above this account's max_total_daily_budget of 45\.00/);

  google.person = { sub: "u2", email: "colleague@example.com", email_verified: true };
  const colleague = await signIn();
  assert.match(await tool(colleague.access, "set_campaign_budget", change), /is locked/, "unlocking counts for one person");
  assert.equal((await tool(colleague.access, "recent_changes")).changes.length, changes.length + 2, "the log is shared");
});

/** One request in the version of 2026-07-28, from an app that can ask the user (unless abilities say otherwise) */
const modern = (token: string, method: string, params: any = {}, { abilities = { elicitation: {} } as object, headers = {} } = {}) =>
  call("/mcp", json({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": abilities } } },
    { authorization: `Bearer ${token}`, "mcp-protocol-version": "2026-07-28", "mcp-method": method, ...(params.name ? { "mcp-name": params.name } : {}), ...headers }));

test("the protocol of 2026-07-28, next to the older ones", async () => {
  const { access } = await signIn();
  const { result }: any = await (await modern(access, "server/discover")).json();
  assert.deepEqual([result.resultType, result.supportedVersions[0], result.supportedVersions.includes("2025-11-25")], ["complete", "2026-07-28", true]);
  const list: any = await (await modern(access, "tools/list")).json();
  assert.deepEqual([list.result.tools.length, list.result.resultType, list.result.cacheScope], [42, "complete", "private"]);
  const refused = async (answer: Response) => [answer.status, ((await answer.json()) as any).error.code];
  assert.deepEqual(await refused(await modern(access, "ping")), [404, -32601]);
  assert.deepEqual(await refused(await modern(access, "tools/list", {}, { headers: { "mcp-method": "tools/call" } })), [400, -32020]);
  assert.deepEqual(await refused(await rpc(access, "tools/list", { _meta: { "io.modelcontextprotocol/protocolVersion": "2099-01-01" } })), [400, -32022]);
  assert.deepEqual(await refused(await rpc(access, "tools/list", { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } })), [400, -32602]);
});

test("where the app can ask, only a click makes the change", async () => {
  google.person = { sub: "u3", email: "me@example.com", email_verified: true };
  const { access } = await signIn();
  const send = async (name: string, args: object, more: object = {}, abilities?: object) =>
    ((await (await modern(access, "tools/call", { name, arguments: args, ...more }, { abilities })).json()) as any).result;
  const read = (result: any) => (result.isError ? result.content[0].text : JSON.parse(result.content[0].text));
  const answer = (action: string, content = {}) => ({ approval: { action, content } });

  const account = { customer_id: "123-456-7890" };
  const unlock = { ...account, confirm: true, confirm_token: read(await send("unlock_account", account)).confirm_token };
  const asked = await send("unlock_account", unlock);
  assert.deepEqual([asked.resultType, asked.content], ["input_required", undefined]);
  assert.equal(read(await send("unlock_account", unlock, { inputResponses: answer("accept"), requestState: asked.requestState })).mode, "executed");

  const change = { campaign_id: "555", daily_amount: 50 };
  const dry = read(await send("set_campaign_budget", change));
  assert.match(dry.next_step, /only their click/);
  const go = { ...change, confirm: true, confirm_token: dry.confirm_token };
  const question = await send("set_campaign_budget", go);
  const { params } = question.inputRequests.approval;
  assert.match(params.message, /'Fjord Coffee' \(123-456-7890\).*from 40\.00 EUR to 50\.00 EUR/);
  assert.deepEqual(params.requestedSchema, { type: "object", properties: {} });
  const reply = (responses: object, requestState: unknown = question.requestState) => send("set_campaign_budget", go, { inputResponses: responses, requestState });
  assert.equal((await send("set_campaign_budget", { ...go, confirm_critical: true })).resultType, "input_required", "no argument replaces the click");
  assert.equal((await reply({})).resultType, "input_required");
  assert.match(read(await reply(answer("decline"))).message, /declined/);
  assert.match(read(await reply(answer("cancel"))).message, /not answered in time/);
  assert.match(read(await reply(answer("accept"), asked.requestState)), /belongs to another change/);
  assert.match(read(await reply(answer("accept"), "1.forged")), /belongs to another change/);
  assert.equal(google.budget, 40_000_000);
  assert.equal(read(await reply(answer("accept"))).mode, "executed");
  assert.equal(google.budget, 50_000_000);
  assert.equal(read(await send("recent_changes", {})).changes[0].approved_by, "click");

  // Above the limit of 100: the warning is in the question, and its box must be ticked.
  const big = { campaign_id: "555", daily_amount: 120 };
  const goBig = { ...big, confirm: true, confirm_token: read(await send("set_campaign_budget", big)).confirm_token };
  const warning = await send("set_campaign_budget", goBig);
  assert.match(warning.inputRequests.approval.params.message, /WARNING: /);
  const bigReply = async (content: object) => read(await send("set_campaign_budget", goBig, { inputResponses: answer("accept", content), requestState: warning.requestState }));
  assert.match((await bigReply({})).message, /did not tick/);
  assert.equal(google.budget, 50_000_000);
  assert.equal((await bigReply({ accept_warnings: true })).mode, "executed");

  // A whole new campaign: the question is readable, the answer has the ID Google gave out.
  const campaign = { name: "Tea", daily_budget: 20, contains_eu_political_ads: false, strategy: "TARGET_SPEND", locations: ["Portugal"], ad_groups: [{ name: "Green tea",
    keywords: [{ text: "green tea" }], final_url: "https://example.com", headlines: ["Green Tea", "Fresh Leaves", "Order Online"], descriptions: ["Good tea.", "Delivered to you."] }] };
  const create = { ...campaign, confirm: true, confirm_token: read(await send("create_search_campaign", campaign)).confirm_token };
  const wanted = await send("create_search_campaign", create);
  assert.match(wanted.inputRequests.approval.params.message, /new Search campaign 'Tea': status: PAUSED; daily budget: 20\.00 EUR; .*headlines: Green Tea \| Fresh Leaves/);
  const created = read(await send("create_search_campaign", create, { inputResponses: answer("accept"), requestState: wanted.requestState }));
  assert.deepEqual([created.mode, created.changes[0].id], ["executed", "901"]);
  assert.equal(google.asked.at(-1)!.body.mutateOperations[1].campaignOperation.create.status, "PAUSED");

  // An app that cannot ask: a yes in the chat, as before.
  const back = read(await send("set_campaign_budget", change, {}, {}));
  assert.match(back.next_step, /explicitly/);
  const done = read(await send("set_campaign_budget", { ...change, confirm: true, confirm_critical: true, confirm_token: back.confirm_token }, {}, { elicitation: { url: {} } }));
  assert.deepEqual([done.mode, google.budget], ["executed", 50_000_000]);
});

test("queries: values as in GAQL, and help with unknown fields", async () => {
  const { access } = await signIn();
  const answer = await tool(access, "run_gaql", { query: "SELECT campaign.id, campaign.name, campaign_budget.amount_micros, campaign.serving_status FROM campaign", max_rows: "5" });
  assert.deepEqual(answer.rows, [{ "campaign.id": 555, "campaign.name": "Coffee", "campaign_budget.amount_micros": 40000000, "campaign.serving_status": null, "campaign_budget.amount": 40 }]);
  assert.equal(answer.currency, "EUR");
  assert.match(google.asked.at(-2)!.body.query, / LIMIT 6$/);
  assert.match(await tool(access, "run_gaql", { query: "SELECT campaign.start_date FROM campaign" }), /UNRECOGNIZED_FIELD.*Similar fields: campaign\.start_date_time/);
  assert.match(await tool(access, "run_gaql", { sql: "x" }), /Unknown argument\(s\): sql/);
  assert.match(await tool(access, "nonsense"), /There is no tool/);
});

// ---- customers --------------------------------------------------------------------------------

const newCustomer = async (name: string): Promise<string> => ((await (await call("/admin/customers", { ...json({ name }), headers: ADMIN })).json()) as any).link;
const setUp = (link: string, clientId: string) => call(link.split("#")[0], json({ code: link.split("#")[1], clientId, clientSecret: "GOCSPX-customer", users: "me@example.com", maxDailyBudget: "25,5" }));

test("the customer pages need the password", async () => {
  assert.equal((await call("/admin")).status, 200);
  assert.equal((await call("/admin/customers", { headers: { authorization: "Bearer wrong" } })).status, 401);
  assert.equal((await call("/admin/customers", { method: "POST", body: "{}" })).status, 401);
});

test("a customer has an own server with an own Google project", async () => {
  const link = await newCustomer("bakery");
  assert.equal((await call("/c/bakery/mcp", json({}))).status, 403, "not set up yet");
  assert.equal((await setUp(link, "wrong")).status, 400);
  assert.equal((await setUp(link, "bakery.apps.googleusercontent.com")).status, 200);
  assert.equal((await setUp(link, "evil.apps.googleusercontent.com")).status, 403, "the link works once");

  const own = await signIn();
  const theirs = await signIn("/c/bakery");
  assert.equal(theirs.google.searchParams.get("client_id"), "bakery.apps.googleusercontent.com");
  const profile = await tool(theirs.access, "show_profile", {}, "/c/bakery");
  assert.deepEqual([profile.profile, profile.max_daily_budget], ["bakery", 25.5]);
  assert.deepEqual((await tool(theirs.access, "recent_changes", {}, "/c/bakery")).changes, []);
  assert.equal((await rpc(own.access, "ping", {}, "/c/bakery")).status, 401, "tokens fit only one server");
  assert.equal((await rpc(theirs.access, "ping")).status, 401);
  const crossed = await call("/c/bakery/token", form({ grant_type: "refresh_token", client_id: own.clientId, refresh_token: own.refresh }));
  assert.equal(crossed.status, 400);

  const unauthorized = await call("/c/bakery/mcp", json({}));
  const metadata: any = await (await call(/resource_metadata="([^"]+)"/.exec(unauthorized.headers.get("www-authenticate")!)![1])).json();
  assert.deepEqual(metadata.authorization_servers, [`${ORIGIN}/c/bakery`]);
  assert.equal(((await (await call("/.well-known/oauth-authorization-server/c/bakery")).json()) as any).issuer, `${ORIGIN}/c/bakery`);
});

test("blocking works at once and keeps the data, deleting does not", async () => {
  await setUp(await newCustomer("florist"), "florist.apps.googleusercontent.com");
  const { access } = await signIn("/c/florist");
  const act = (method: string, path: string) => call(`/admin/customers/florist${path}`, { method, headers: ADMIN });
  const status = async () => ((await (await call("/admin/customers", { headers: ADMIN })).json()) as any[]).find((c) => c.name === "florist")?.status;
  await act("POST", "/block");
  assert.deepEqual([(await rpc(access, "ping", {}, "/c/florist")).status, await status()], [403, "blocked"]);
  await act("POST", "/unblock");
  assert.deepEqual([(await rpc(access, "ping", {}, "/c/florist")).status, await status()], [200, "active"]);
  await act("DELETE", "");
  assert.deepEqual([(await rpc(access, "ping", {}, "/c/florist")).status, await status()], [404, undefined]);
  await setUp(await newCustomer("florist"), "florist.apps.googleusercontent.com");
  assert.equal((await rpc(access, "ping", {}, "/c/florist")).status, 401, "a new customer with the same name starts empty");
});

// ---- sign-up ---------------------------------------------------------------------------------

const cookiesOf = (answer: Response) => answer.headers.getSetCookie().map((c) => c.split(";")[0]).filter((c) => !/^[^=]+=$/.test(c)).join("; ");

async function startSignUp() {
  const start = await call("/signup?lang=de", { method: "POST" });
  assert.equal(start.status, 302);
  return { page: new URL(start.headers.get("location")!), cookie: cookiesOf(start) };
}
const finishSignUp = ({ page, cookie }: { page: URL; cookie: string }) =>
  call(`/auth/callback?code=g1&state=${encodeURIComponent(page.searchParams.get("state")!)}`, { headers: { cookie } });

async function signUpAs(sub: string, name: string, email = `${sub}@example.org`) {
  Object.assign(google.person, { sub, email, name });
  const done = await finishSignUp(await startSignUp());
  assert.equal(done.status, 302, await done.clone().text());
  assert.equal(done.headers.get("location"), `${ORIGIN}/account?lang=de`);
  const cookie = cookiesOf(done);
  const open = async () => call("/account?lang=de", { headers: { cookie } });
  const post = (values: Record<string, string>, path = "/account?lang=de") => call(path, { ...form(values), headers: { cookie } });
  return { open, post };
}

test("signing up asks only who someone is, and shows what comes next", async () => {
  const start = await startSignUp();
  assert.equal(start.page.searchParams.get("scope"), "openid email profile");
  assert.equal(start.page.searchParams.get("redirect_uri"), `${ORIGIN}/auth/callback`);
  const { open, post } = await signUpAs("ann", "<b>Ann</b>");
  assert.match(await (await open()).text(), /Willkommen, &#60;b&#62;Ann&#60;\/b&#62;[^]*Jane Doe meldet sich unter <b>ann@example\.org/);
  assert.equal((await post({ action: "save", company: 'A "B" GmbH', message: "x".repeat(3000) })).headers.get("location"), `${ORIGIN}/account?lang=de&saved`);
  const page = await (await open()).text();
  assert.match(page, /value="A &#34;B&#34; GmbH"/);
  assert.ok(page.includes(">" + "x".repeat(2000) + "<"));
  await signUpAs("ann", "Ann");
  assert.match(await (await open()).text(), /A &#34;B&#34; GmbH/, "coming back keeps what was entered");
});

test("only the operator sees the list, and is told about new people once", async () => {
  const ben = await signUpAs("ben", "Ben");
  await signUpAs("ben", "Ben");
  const told = google.asked.filter(({ url }) => url.includes("chat.example.com"));
  assert.equal(told.length, 1);
  assert.doesNotMatch(JSON.stringify(told[0].body), /ben/i);
  const mail = google.mails.splice(0);
  assert.deepEqual(mail.map(({ to, replyTo, subject }) => [to, replyTo, subject]), [["jane@example.com", "ben@example.org", "Neue Anmeldung bei Ads-Pilot: Ben"]]);
  assert.match(mail[0].html, /prefers-color-scheme:dark/);
  assert.equal((await ben.post({ id: "ben", action: "contacted" }, "/account/list")).status, 404);
  assert.doesNotMatch(await (await ben.open()).text(), /Anmeldungen/);

  const me = await signUpAs("u1", "Me", "me@example.com");
  const list = await (await me.open()).text();
  assert.match(list, /<h1>Anmeldungen<\/h1>[^]*ben@example\.org/);
  assert.doesNotMatch(list, /me@example\.com/, "the operator is not a sign-up");
  await me.post({ id: "ben", action: "contacted" }, "/account/list");
  assert.match(await (await ben.open()).text(), /hat sich unter/);
  await me.post({ id: "ben", action: "delete" }, "/account/list");
  assert.match((await ben.open()).headers.get("location")!, /\/signup/);
});

test("an account can be deleted by its person", async () => {
  const cleo = await signUpAs("cleo", "Cleo");
  assert.equal((await cleo.post({ action: "delete" })).status, 200);
  assert.equal((await cleo.open()).status, 302);
  assert.equal((await cleo.post({ action: "save", company: "again" })).headers.get("location"), `${ORIGIN}/signup?lang=de`);
});

test("a sign-up needs its own browser, a confirmed address and our own page", async () => {
  const start = await startSignUp();
  assert.equal((await finishSignUp({ ...start, cookie: "" })).status, 400);
  assert.equal((await finishSignUp({ ...start, cookie: `__Host-ads-pilot-signup=${randomCode()}` })).status, 400);
  google.person.email_verified = false;
  assert.equal((await finishSignUp(start)).status, 400);
  assert.equal((await call("/signup", { method: "POST", headers: { "sec-fetch-site": "cross-site" } })).status, 403);
  assert.equal((await call("/account", { headers: { cookie: "__Host-ads-pilot-account=forged.value" } })).status, 302);
});

test("a sign-up gives no access to the server", async () => {
  Object.assign(google.person, { sub: "dan", email: "dan@example.org" });
  await finishSignUp(await startSignUp());
  const start = await toGoogle();
  const back = await call(`/auth/callback?code=g1&state=${encodeURIComponent(start.google.searchParams.get("state")!)}`, { headers: { cookie: start.cookie } });
  assert.equal(back.status, 403);
});

test("people get a page in their language, programs a line of text", async () => {
  const browser = (language: string) => ({ headers: { accept: "text/html,*/*;q=0.8", "accept-language": language } });
  const german = await call("/nothing", browser("de-DE,de;q=0.9,en;q=0.8"));
  assert.deepEqual([german.status, /Seite nicht gefunden/.test(await german.text())], [404, true]);
  assert.match(await (await call("/nothing", browser("en-US,de;q=0.5"))).text(), /Page not found/);
  assert.match(await (await call("/", browser("de"))).text(), /ads-pilot läuft[^]*href="\/signup"/);
  assert.equal(await (await call("/")).text(), "ads-pilot is running.\n");
  assert.equal((await call("/c/nobody/authorize", browser("de"))).status, 404);
  assert.match(await (await call("/authorize")).text(), /Bitte in Claude starten/);
  assert.match(await (await call("/authorize?client_id=x&redirect_uri=https%3A%2F%2Fevil.example")).text(), /gehört nicht zu Claude/);
  const { headers } = await call("/signup");
  assert.match(headers.get("content-security-policy")!, /font-src 'self'; img-src 'self'/);
  for (const [file, type] of [["archivo.woff2", "font/woff2"], ["photo.webp", "image/webp"], ["logo.svg", "image/svg+xml"]]) assert.equal((await call(`/assets/${file}`)).headers.get("content-type"), type);
});

test("other addresses do not exist", async () => {
  for (const path of ["/wp-login.php", "/c/bakery", "/c/bakery/admin", "/.well-known/other", "/setup/nobody"]) assert.equal((await call(path)).status, 404, path);
  assert.equal((await call("https://ads-pilot.someone.workers.dev/mcp")).status, 404, "only the address in PUBLIC_URL");
});
