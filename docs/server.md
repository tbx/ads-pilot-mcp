# ads-pilot as a server

The local version runs on your Mac. As a server, ads-pilot has an HTTPS address and becomes a custom connector: usable in claude.ai, in the mobile app, and with your Mac switched off. Same tools, same guardrails.

| | Local | Server |
|---|---|---|
| Google sign-in | once in the Terminal, stored in the profile | in Claude when you connect, per person |
| Who may use it | whoever uses the Mac | the email addresses you list |
| Unlocked accounts, change log | files on the Mac | encrypted database, change log with the person's email address |
| What is possible in an account | what your Google login may do, after unlocking it | the same |

## Cloudflare or your own server

| | Cloudflare (recommended) | VPS, e.g. Strato |
|---|---|---|
| HTTPS certificate | automatic, included | automatic with Caddy (in the setup below) |
| Maintenance | none, you only deploy updates | you keep the operating system up to date |
| Cost | Workers Paid plan, $5 per month plus usage beyond the included amount | see provider |
| Simple web hosting instead | | does not work: ads-pilot must run permanently, that needs a VPS with root access and Docker |

The Cloudflare server sleeps after 20 minutes without use. The first request afterwards takes a few seconds.

---

## Cloudflare

### Step 1: Cloudflare account

1. Sign up at <https://dash.cloudflare.com> and choose the **Workers Paid** plan (**Compute** > **Workers & Pages** > **Plans**). Containers need it.
2. Open **Workers & Pages** once. Cloudflare then creates your `workers.dev` address, e.g. `yourname.workers.dev`. Your server becomes `https://ads-pilot.yourname.workers.dev`.
3. Note the **Account ID** on the same page.
4. Create an API token: profile icon > **API Tokens** > **Create Token** > template **Edit Cloudflare Workers**. Add the permission **Account > Containers > Edit** (shown as "Containers Write" in some places). Restrict it to this one account.

Own domain instead of `workers.dev`? Its DNS must be managed by Cloudflare. Everything else is automatic (step 3, `PUBLIC_DOMAIN`).

### Step 2: Google login for the server

In the same Google Cloud project as before ([setup.md](setup.md), step 1 and 2): **APIs & Services** > **OAuth consent screen** > **Clients** > **+ Create client**.
- Application type: **Web application** (not "Desktop app")
- Authorized redirect URIs: `https://ads-pilot.yourname.workers.dev/auth/callback` (or `https://your-domain/auth/callback`), exactly like this
- Note client ID and client secret.

Under **Data Access**, `.../auth/adwords` and `.../auth/userinfo.email` must be listed. Under **Audience** the status should be "In production", otherwise everyone has to sign in again after about 7 days.

### Step 3: Enter the values in GitHub and start

In your copy of this repository: **Settings** > **Environments** > **New environment**, name `server`. Then add:

| Kind | Name | Value |
|---|---|---|
| Secret | `CLOUDFLARE_ACCOUNT_ID` | from step 1 |
| Secret | `CLOUDFLARE_API_TOKEN` | from step 1 |
| Secret | `GOOGLE_CLIENT_ID` | from step 2 |
| Secret | `GOOGLE_CLIENT_SECRET` | from step 2 |
| Secret | `ALLOWED_USERS` | who may sign in, e.g. `me@example.com, colleague@example.com` |
| Secret (optional) | `SETTINGS` | options as in [profiles/example.yaml](../profiles/example.yaml) without `auth`, e.g. `max_daily_budget: 100` |
| Variable (optional) | `PUBLIC_DOMAIN` | own domain, e.g. `ads.example.com` |

**Actions** > **Server** > **Run workflow**. It builds and deploys the server. Run it again to install an update or after changing a value. Unlocked accounts, change log and sign-ins stay.

### Step 4: Add it to Claude

<https://claude.ai/customize/connectors> > **+ Add** > **Add custom connector** > URL `https://ads-pilot.yourname.workers.dev/mcp`, sign-in method **OAuth**. Click **Connect** and sign in with the Google account that has access to Google Ads. Tick the box for Google Ads on Google's page.

Then ask: *"Show my ads-pilot profile"*. Every account starts locked; Claude asks once per account before the first change. Accounts unlocked in the local version have to be unlocked here again.

---

## Your own server (VPS)

You need a Linux server with root access and Docker, and a domain that points to it. The redirect URI in step 2 above is then `https://your-domain/auth/callback`.

```bash
git clone https://github.com/tbx/ads-pilot-mcp.git
cd ads-pilot-mcp/deploy/vps
cp .env.example .env     # fill in
docker compose up -d --build
```

Update: `git pull && docker compose up -d --build`. Back up the volume `data` and the value `ADS_PILOT_SECRET`; one is useless without the other.

---

## Security

- **Only listed people get in.** The email address must be confirmed by Google and be on the list. This is checked on every request, so removing someone works as soon as the server has restarted (on Cloudflare: after running the workflow).
- **Everyone acts as themselves.** Each call to Google Ads uses the token of the person who is signed in. Unlocked accounts and confirmation codes also count per person.
- **The change log is shared.** `recent_changes` shows all changes made through this server to everyone on the list. So put only people of one team on one server, not people from different companies.
- **Encrypted storage.** Google tokens, unlocked accounts and change log are encrypted before they are stored. On Cloudflare the key is created at the first deployment and stored as a secret nobody can read again.
- **Sign-ins only go to Claude:** claude.ai, claude.com and Claude Code on your own computer.
- **Stop access at once:** remove the app at <https://myaccount.google.com/connections>.

## Using it for clients

Working in your clients' accounts yourself, with your own Google access to these accounts, is what this server is made for.

Letting clients use your server is different. Google's [developer policies](https://support.google.com/adspolicy/answer/6169371) do not allow hosted services, MCP servers included, that only pass on Google Ads access, and expect clients to use their own Google Cloud project. Google reviews planned services on request. Clients who want to use ads-pilot themselves can run their own server with this guide.
