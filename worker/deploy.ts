// Copyright (C) 2026 Tobias Leingruber
// SPDX-License-Identifier: AGPL-3.0-only
//
// Deploys or updates ads-pilot in one Cloudflare account. Same command for both.
// Used by .github/workflows/server.yml, or by hand: npm ci && npm run deploy
//
// Environment variables:
//   CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN   where to deploy (read by wrangler)
//   GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET        login of type "Web application" from the Google Cloud project
//   ALLOWED_USERS                                 email addresses that may sign in, separated by commas
//                                                 (leave out these three for a server that only has customers)
//   PUBLIC_DOMAIN                                 optional own subdomain, e.g. ads.example.com
//   ADMIN_TOKEN                                   optional, turns on customers: the password for /admin, 32+ characters
//   SIGNUP                                        optional, turns on /signup: name, email and privacy (address of your privacy page)
//   NOTIFY_URL                                    optional, webhook of Google Chat or Slack that is told about new sign-ups
//   MAIL_URL                                      optional, turns on emails: a script on your website that sends them (needs PUBLIC_DOMAIN)
//   SETTINGS                                      optional, options as in profiles/example.yaml, without auth

import { spawnSync, type SpawnSyncOptions } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { profileFrom } from "./src/config.ts";

// Outside of this folder: inside, wrangler would take the settings of the Worker instead.
const OWN_DOMAIN = new URL("../deploy/own-domain/", import.meta.url).pathname;
const WRANGLER = new URL("node_modules/.bin/wrangler", import.meta.url).pathname;

function fail(message: string): never {
  console.error(`ERROR ${message}`);
  process.exit(1);
}
const value = (name: string) => process.env[name]?.trim() ?? "";
const need = (name: string) => value(name) || fail(`${name} is missing. See docs/server.md.`);

// ---- check everything before anything is deployed ----

const account = need("CLOUDFLARE_ACCOUNT_ID");
const apiToken = need("CLOUDFLARE_API_TOKEN");
const domain = value("PUBLIC_DOMAIN");
if (domain && !/^([a-z0-9-]+\.){2,}[a-z]{2,}$/.test(domain)) fail("PUBLIC_DOMAIN must be a subdomain like ads.example.com, without https://");
const adminToken = value("ADMIN_TOKEN");
if (adminToken && adminToken.length < 32) fail("ADMIN_TOKEN needs at least 32 random characters, e.g. from: openssl rand -hex 32");

const ownServer = ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "ALLOWED_USERS"].some(value) || !adminToken;
const google = ownServer
  ? { GOOGLE_CLIENT_ID: need("GOOGLE_CLIENT_ID"), GOOGLE_CLIENT_SECRET: need("GOOGLE_CLIENT_SECRET"), ALLOWED_USERS: need("ALLOWED_USERS") }
  : { GOOGLE_CLIENT_ID: "", GOOGLE_CLIENT_SECRET: "", ALLOWED_USERS: "" };
const badUsers = google.ALLOWED_USERS.split(",").map((user) => user.trim()).filter((user) => user && !/^[^\s@*]+@[^\s@*]+$/.test(user));
if (badUsers.length) fail(`ALLOWED_USERS must list full email addresses, separated by commas. Not valid: ${badUsers.join(", ")}`);

let settings: Record<string, unknown>;
try {
  settings = parse(value("SETTINGS")) ?? {};
  profileFrom("server", settings);
} catch (error) {
  fail(`SETTINGS: ${(error as Error).message}`);
}

let signUp: Record<string, unknown> | null = null;
try {
  signUp = parse(value("SIGNUP"));
} catch (error) {
  fail(`SIGNUP: ${(error as Error).message}`);
}
if (signUp) {
  if (!ownServer) fail("SIGNUP needs GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET and ALLOWED_USERS.");
  if (!["name", "email", "privacy"].every((key) => typeof signUp![key] === "string") || !/^https:\/\//.test(String(signUp.privacy))) {
    fail("SIGNUP needs three lines: name, email and privacy (starting with https://).");
  }
}
const notifyUrl = value("NOTIFY_URL");
if (notifyUrl && !notifyUrl.startsWith("https://")) fail("NOTIFY_URL must start with https://");
const mailUrl = value("MAIL_URL");
if (mailUrl && !mailUrl.startsWith("https://")) fail("MAIL_URL must start with https://");
if (mailUrl && !domain) fail("MAIL_URL needs PUBLIC_DOMAIN: the emails load logo and font from there.");

// ---- deploy ----

const wrangler = (args: string[], options: SpawnSyncOptions = {}) => spawnSync(WRANGLER, args, { encoding: "utf8", ...options });

/** The key that encrypts sign-ins and change log. Created once, then never replaced or shown. */
function newEncryptionSecret(): { ENCRYPTION_SECRET?: string } {
  const created = { ENCRYPTION_SECRET: randomBytes(32).toString("hex") };
  const list = wrangler(["secret", "list", "--format", "json"]);
  if (list.status === 0) return String(list.stdout).includes('"ENCRYPTION_SECRET"') ? {} : created;
  const output = `${list.stdout}${list.stderr}`;
  // Only when wrangler says that this server does not exist yet. A new key for an existing one would lock its data.
  if (/Worker "ads-pilot"[^\n]* not found\./.test(output)) return created;
  fail(`Cannot check the existing server:\n${output}`);
}

function deployWorker(): void {
  const folder = mkdtempSync(join(tmpdir(), "ads-pilot-"));
  try {
    const file = join(folder, "secrets.json");
    writeFileSync(file, JSON.stringify({
      ...google, SETTINGS: JSON.stringify(settings), ADMIN_TOKEN: adminToken, SIGNUP: signUp ? JSON.stringify(signUp) : "", NOTIFY_URL: notifyUrl, MAIL_URL: mailUrl, PUBLIC_URL: domain ? `https://${domain}` : "", ...newEncryptionSecret(),
    }), { mode: 0o600 });
    const { status } = wrangler(["deploy", "--secrets-file", file], { stdio: "inherit" });
    if (status !== 0) process.exitCode = 1;
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** One call to Cloudflare's API. null: does not exist */
async function cloudflare(method: string, path: string, body?: object): Promise<any> {
  const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/pages/projects${path}`, {
    method, headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/json" }, body: body && JSON.stringify(body),
  });
  if (response.status === 404) return null;
  const answer: any = await response.json();
  if (!answer.success) fail(`Cloudflare Pages: ${answer.errors?.map((e: any) => e.message).join("; ") || response.status}. The API token needs Cloudflare Pages > Edit.`);
  return answer.result;
}

/** Connects the own domain, see deploy/own-domain/wrangler.jsonc. Returns where its CNAME record has to point. */
async function connectDomain(): Promise<{ target: string; active: boolean }> {
  const project = (await cloudflare("GET", "/ads-pilot")) ?? (await cloudflare("POST", "", { name: "ads-pilot", production_branch: "main" }));
  const { status } = wrangler(["pages", "deploy", "--branch", "main", "--commit-dirty=true"], { stdio: "inherit", cwd: OWN_DOMAIN });
  if (status !== 0) fail("The own domain could not be connected, see above. The server itself is deployed.");
  const connected = (await cloudflare("GET", `/ads-pilot/domains/${domain}`)) ?? (await cloudflare("POST", "/ads-pilot/domains", { name: domain }));
  return { target: project.subdomain, active: connected.status === "active" };
}

deployWorker();
if (!process.exitCode) {
  const own = domain ? await connectDomain() : null;
  if (own && !own.active) console.log(`\nNext, where the DNS of your domain is: CNAME record for ${domain}, target ${own.target}\nThe certificate follows by itself, usually within minutes.`);
  const address = domain ? `https://${domain}` : "the workers.dev address above";
  console.log(`\n${ownServer ? `Connector URL for Claude: ${address}${domain ? "" : " plus "}/mcp` : `Customers: ${address}${domain ? "" : " plus "}/admin`}`);
}
