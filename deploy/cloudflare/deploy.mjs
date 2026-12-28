// Copyright (C) 2026 Tobias Leingruber
// SPDX-License-Identifier: AGPL-3.0-only
//
// Deploys or updates one ads-pilot server in one Cloudflare account. Same command for both.
// Used by .github/workflows/deploy-server.yml, or by hand (needs Docker): npm ci && npm run deploy
//
// Environment variables:
//   CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN   where to deploy (read by wrangler)
//   GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET        login of type "Web application" from the Google Cloud project
//   ALLOWED_USERS                                 email addresses that may sign in, separated by commas
//   PUBLIC_DOMAIN                                 optional own domain, e.g. ads.example.com (its DNS must be at Cloudflare)
//   ADMIN_TOKEN                                   optional, turns on customers: the password for /admin, 32+ characters
//   SETTINGS                                      optional, options as in profiles/example.yaml, without auth

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const env = process.env;
const fail = (message) => { console.error(`ERROR ${message}`); process.exit(1); };

for (const name of ["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN", "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "ALLOWED_USERS"]) {
  if (!env[name]?.trim()) fail(`${name} is missing. See docs/server.md.`);
}
const domain = env.PUBLIC_DOMAIN?.trim();
if (domain && !/^([a-z0-9-]+\.)+[a-z]{2,}$/.test(domain)) fail("PUBLIC_DOMAIN must look like ads.example.com, without https://");

if (env.ADMIN_TOKEN?.trim() && env.ADMIN_TOKEN.trim().length < 32) fail("ADMIN_TOKEN needs at least 32 random characters, e.g. from: openssl rand -hex 32");

const wrangler = (args, options = {}) => spawnSync("npx", ["wrangler", ...args], { encoding: "utf8", ...options });

/** The key that encrypts the stored sign-ins and the change log. Created once, then never replaced or shown. */
function newEncryptionSecret() {
  const list = wrangler(["secret", "list", "--format", "json"]);
  if (list.status === 0) return list.stdout.includes('"ENCRYPTION_SECRET"') ? {} : { ENCRYPTION_SECRET: randomBytes(32).toString("hex") };
  const output = list.stdout + list.stderr;
  // Only when wrangler says that this server does not exist yet. A new key for an existing one would lock its data.
  if (/Worker "ads-pilot"[^\n]* not found\./.test(output)) return { ENCRYPTION_SECRET: randomBytes(32).toString("hex") };
  fail(`Cannot check the existing server:\n${output}`);
}

const folder = mkdtempSync(join(tmpdir(), "ads-pilot-"));
let status = 1;
try {
  const secrets = {
    GOOGLE_CLIENT_ID: env.GOOGLE_CLIENT_ID.trim(),
    GOOGLE_CLIENT_SECRET: env.GOOGLE_CLIENT_SECRET.trim(),
    ALLOWED_USERS: env.ALLOWED_USERS.trim(),
    SETTINGS: env.SETTINGS ?? "",
    ADMIN_TOKEN: env.ADMIN_TOKEN?.trim() ?? "",
    PUBLIC_URL: domain ? `https://${domain}` : "",
    ...newEncryptionSecret(),
  };
  const file = join(folder, "secrets.json");
  writeFileSync(file, JSON.stringify(secrets), { mode: 0o600 });
  const args = ["deploy", "--secrets-file", file, "--containers-rollout", "immediate"];
  if (domain) args.push("--domain", domain);
  status = wrangler(args, { stdio: "inherit" }).status ?? 1;
} finally {
  rmSync(folder, { recursive: true, force: true });
}
if (status === 0 && domain) console.log(`\nConnector URL for Claude: https://${domain}/mcp`);
if (status === 0 && !domain) console.log("\nConnector URL for Claude: the workers.dev address above plus /mcp");
process.exit(status);
