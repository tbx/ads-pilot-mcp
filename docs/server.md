# ads-pilot as a server

The local version runs on your Mac. As a server, ads-pilot has an HTTPS address and becomes a custom connector: usable in claude.ai, in the mobile app, and with your Mac switched off. Same tools, same guardrails.

| | Local | Server |
|---|---|---|
| Google sign-in | once in the Terminal, stored in the profile | in Claude when you connect, per person |
| Who may use it | whoever uses the Mac | the email addresses you list |
| Unlocked accounts and their limits, change log | files on the Mac | encrypted database, change log with the person's email address |
| What is possible in an account | what your Google login may do, after unlocking it | the same |

The server is its own program in TypeScript ([worker/](../worker)), the local version is in Python. Both do the same: every tool call of the Python tests is replayed against the server's code.

## Cloudflare or your own server

| | Cloudflare (recommended) | VPS, e.g. Strato |
|---|---|---|
| Runs | the TypeScript version, no container | the Python version in Docker |
| HTTPS certificate | automatic, included | automatic with Caddy (in the setup below) |
| Maintenance | none, you only deploy updates | you keep the operating system up to date |
| Cost | free plan: 100,000 requests a day, 10 ms computing time per request. If that is ever not enough: $5 per month, nothing to rebuild | see provider |
| Several [customers](#customers-on-your-server) | yes | no |
| Simple web hosting instead | | does not work: ads-pilot must run permanently, that needs a VPS with root access and Docker |

---

## Cloudflare

### Step 1: Cloudflare account

1. Sign up at <https://dash.cloudflare.com>. The free plan is enough.
2. Open **Compute** > **Workers & Pages** once. Cloudflare then creates your `workers.dev` address, e.g. `yourname.workers.dev`. Your server becomes `https://ads-pilot.yourname.workers.dev`.
3. Note the **Account ID** on the same page.
4. Create an API token: profile icon > **API Tokens** > **Create Token** > template **Edit Cloudflare Workers**. For an own domain, add the permission **Account > Cloudflare Pages > Edit**. Restrict the token to this one account.

**Own subdomain** instead of `workers.dev`, e.g. `ads.example.com`? Your domain can stay where it is (Strato, IONOS, ...). Set `PUBLIC_DOMAIN` in step 3. At the end, the deployment shows one CNAME record. Enter it for the subdomain at your provider; the certificate follows by itself. Enter the record only after that first deployment, otherwise Cloudflare answers with error 522. Decide before step 2, because the address is part of the Google login.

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
| Secret (optional) | `SETTINGS` | options as in [profiles/example.yaml](../profiles/example.yaml) without `auth`, e.g. `max_daily_budget: 100`. Limits that differ per account are set in the chat instead (`set_account_limits`) |
| Secret (optional) | `ADMIN_TOKEN` | turns on [customers](#customers-on-your-server) |
| Variable (optional) | `SIGNUP` | turns on the [sign-up](#sign-up-for-your-service) |
| Secret (optional) | `NOTIFY_URL` | webhook of Google Chat or Slack, told about new [sign-ups](#sign-up-for-your-service) |
| Variable (optional) | `MAIL_URL` | turns on [emails](#reports-and-warnings-by-email): address of the script that sends them, needs `PUBLIC_DOMAIN` |
| Variable (optional) | `PUBLIC_DOMAIN` | own subdomain, e.g. `ads.example.com` |

**Actions** > **Server** > **Run workflow**. It tests and deploys the server. Run it again to install an update or after changing a value. Unlocked accounts, change log and sign-ins stay.

### Step 4: Add it to Claude

<https://claude.ai/customize/connectors> > **+ Add** > **Add custom connector** > URL `https://ads-pilot.yourname.workers.dev/mcp`, sign-in method **OAuth**. Click **Connect** and sign in with the Google account that has access to Google Ads. Tick the box for Google Ads on Google's page.

Then ask: *"Show my ads-pilot profile"*. Every account starts locked; Claude asks once per account before the first change. Accounts unlocked in the local version have to be unlocked here again.

---

## Keyword research

`keyword_ideas` uses Google's Keyword Planner. Google [opens it](https://developers.google.com/google-ads/api/docs/api-policy/access-levels) only to Cloud projects with **Basic** or **Standard** access, not with Explorer. Everything else works with Explorer. Without Basic, Claude gets an explanation instead of ideas. The upgrade is free and counts for the whole project:

1. **APIs & Services** > **OAuth consent screen** > **Audience**: user type **External**, status **In production**.
2. **Branding**: fill in everything, save, click **Verify branding**. After the check, click **Publish branding** within 7 days. Details: [brand verification](https://developers.google.com/google-ads/api/docs/api-policy/brand-verification).
3. <https://console.cloud.google.com/google/ads-apis/overview> > **Upgrade access level** (next level: Basic) > **Apply for access**.

Every [customer](#customers-on-your-server) has an own project and needs these steps there too. Google allows one request per second and account. Cloudflare only: the VPS version does not have this tool yet.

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

- **Only listed people get in.** The email address must be confirmed by Google and be on the list. This is checked on every request, so removing someone works as soon as the workflow has run (VPS: after a restart).
- **Everyone acts as themselves.** Each call to Google Ads uses the token of the person who is signed in. Unlocked accounts, their limits and confirmation codes also count per person.
- **Only a click changes something.** Where Claude can show the question, ads-pilot asks the person before each change, see [approval by click](setup.md#approval-by-click). For scheduled tasks, list the tools they need under `approve_in_chat` in `SETTINGS` (VPS: `ADS_PILOT_SETTINGS`). Customers' servers always ask.
- **The change log is shared.** `recent_changes` shows all changes made through this server to everyone on the list. So put only people of one team on the list, not people from different companies. Those get [their own server](#customers-on-your-server).
- **Encrypted storage.** Google tokens, unlocked accounts and change log are encrypted before they are stored. On Cloudflare the key is created at the first deployment and stored as a secret nobody can read again, and the database stays in the EU.
- **Sign-ins only go to Claude:** claude.ai, claude.com and Claude Code on your own computer.
- **Stop access at once:** remove the app at <https://myaccount.google.com/connections>.

## Reports and warnings by email

On Cloudflare only. Everyone signed in can turn them on per account, in the chat: *"Send me a weekly report, a monthly report and warnings for account 123-456-7890"*.

- **Weekly report:** Mondays after 7:00 in the account's time zone. Cost, clicks, inquiries and cost per inquiry against the week before, all campaigns, every single inquiry with its search term, the three most important changes and an outlook. With fewer than 10 inquiries it shows the number of the week before instead of a percentage, in the monthly report too.
- **Monthly report, for clients:** on the 3rd of every month after 7:00. The month against the month before, all campaigns, the three most important changes and an outlook. For another month: *"Send me the monthly report for 2026-11"*.
  - **Changes** come from the change log and from Google's own change history, so work done in Google Ads or with other tools counts too. Google shows only 30 days of it, so with the monthly report turned on, the server keeps the first half of each month in time.
  - **Effects** are only named if they are clear: whole weeks (1 to 4) before the first change against equally many at the end of the month, at least 10 inquiries, and a difference of more than chance (about 95%). The report never says that a change was the cause.
  - **Changed the conversion tracking?** Then a comparison across that day misleads. Use the weekly report until both months are counted the same way.
  - **Outlook:** up to four points the numbers suggest: campaigns being tested, campaigns without inquiries, missed impressions, costly search terms. Or your own words for the next report: *"Outlook for the next report: new landing page, test of English ads"*.
- **What counts as an inquiry:** the primary conversion actions, or the ones you name: *"Only the contact form and calls count as inquiries"*.
- **Calls from ads count too,** unless you turn that off. Google lists them as clicks on the phone number and as conversions, and often the same call in both. So per day and campaign, only the higher number counts.
- **Newsletter sign-ups** stand at the top and in a part of their own, by campaign. They never count as inquiries. Every conversion action with "newsletter" in its name belongs there.
- **Other actions,** such as directions in Google Maps, follow below. They never count as inquiries either. Clicks around in the Google Maps entry are left out, because they jump a lot. Name the actions you want: *"Mention only newsletter sign-ups and directions"*.
- **Warnings:** a daily check after 8:00, with an email only if yesterday's cost was more than 50% (and at least 10 in the account currency) above the usual, if the ads stopped, or if inquiries fell to half or less in the last 7 days (only with 4 or more in a usual week). Usual means the 4 weeks before.
- **They only go to the person who turned them on,** at the address they signed in with. `send_to` picks another one for all emails of that person and all their accounts. A report sent at once can also go to a second address (`send_also_to`). Both only take addresses of someone on the user list or the operator in `SIGNUP`. For a client, forward the report; `show_search_terms: false` leaves the search terms out. Reports and warnings hold no hints on using ads-pilot. To change or stop them, ask in the chat: *"Turn off the monthly report for this account"*.
- **They need a valid sign-in.** Reports use the Google sign-in of that person. If it is no longer valid, for example after 180 days without using ads-pilot, one email says so.

**Turn it on:** the server cannot send emails itself, a script on your own website does. Add its address as variable `MAIL_URL`. The script gets a POST with a code in the header `x-ads-pilot-code`, sends it in the same header to `GET https://<your server>/mail/next` and gets the finished email as JSON: `to`, `subject`, `html`, `text`, and sometimes `replyTo`. Each code works once, for 5 minutes. The script answers with a status of 200 to 299 once the email is on its way. The content passes through your web host, so choose one you trust with it.

All emails share one design, light or dark like the reader's device ([worker/src/mail.ts](../worker/src/mail.ts)). Apple Mail follows the device; some programs, such as Gmail, decide on their own colors in dark mode.

## Images for ads

On Cloudflare only. Claude cannot pass on pictures from the chat, so they take their own way: ask *"I want to add photos for my ads"*, and Claude gives you a link (`upload_images`). It works on a phone too.

1. Pick photos and a logo. The page crops every photo to landscape, square and portrait; tap the spot that should always be visible.
2. Tap **Upload to Google Ads**. The images go into the library of exactly the account named on the page. This tap is your approval, there is no dry run for it.
3. Back in Claude, say that you are done. Claude finds the images with `list_images` and can use them in a new Performance Max campaign.

The link works for 60 minutes, for up to 100 images, only for an unlocked account, and can do nothing else. Whoever has it can add images to that account, so do not pass it on. This server does not store the images. Every upload is in the change log. Ads show an image only once a campaign with it is running.

**Videos** have to be on YouTube (public or unlisted); then their link is enough.

## Customers on your server

Working in your clients' accounts yourself, with your own Google access, needs nothing from this section.

If clients should use ads-pilot in their own Claude, each one gets a separate server at `https://<your server>/c/<name>/mcp` (Cloudflare only). Separate means: own database, own keys, and the client's **own Google Cloud project**. You maintain the server, the client signs in with Google.

> **Before the first paying client, ask Google.** Google's [developer policies](https://support.google.com/adspolicy/answer/6169371) do not allow hosted services, MCP servers included, that only pass on Google Ads access, and they expect clients to use their own Google Cloud project. ads-pilot meets the second point. Whether it counts as more than "passing on" is Google's decision; the policy page describes how to request a review.

**Turn it on:** create a password with `openssl rand -hex 32`, add it as secret `ADMIN_TOKEN` in the GitHub environment `server`, and run the workflow again. Keep it in your password manager.

**Add a client:**
1. Open `https://<your server>/admin`, enter the password, choose a short name, click **Anlegen**.
2. Send the setup link to the client. It works once, for 14 days. The page guides them through their Google project, asks for client ID, client secret and email addresses, and then shows the address for Claude.

**Block, unblock, delete:** also on `/admin`. Blocking stops a client at once and keeps the data. Deleting removes sign-ins and change log for good. For a new list of people or a new client secret, send a new setup link; the data stays.

What you as the operator can see: names, status and email addresses on `/admin`. Google logins and change logs are encrypted and not shown anywhere. Technically you run the server and hold its keys, so you need a data processing agreement with each client and a privacy policy.

Only customers and no server of your own? Leave out `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` and `ALLOWED_USERS`.

## Sign-up for your service

If you offer to set up ads-pilot for others, people can create an account at `https://<your server>/signup` with their Google login. You get their name and email address and take it from there personally. The sign-up asks Google only who they are, not for Google Ads, and it gives no access to your server.

**Turn it on:** add the variable `SIGNUP` in the GitHub environment `server` and run the workflow again:

```yaml
name: Jane Doe
email: jane@example.com
privacy: https://example.com/privacy
```

- **See who signed up:** open `/signup` and sign in with an address from `ALLOWED_USERS`. You then get the list instead of an account, and can mark people as contacted or delete them.
- **Get told:** create an incoming webhook in Google Chat or Slack and add its address as secret `NOTIFY_URL`. The message only says that someone signed up, without their name. With [emails](#reports-and-warnings-by-email) turned on, you also get one with name and address.
- **Google:** the same client as in step 2 is used, with the same redirect URI. Under **Audience** the app must be **External** and **In production**, otherwise only people of your organization or test users can sign up.
- **Privacy:** names, email addresses and what people enter are stored encrypted. People can delete their account themselves. Mention the sign-up in your privacy policy.

`/signup?lang=de` opens it in German, `?lang=en` in English.

## Working on the server's code

```bash
cd worker
npm ci
npm run check    # types
npm test         # replays the Python tests, then runs the whole server in Cloudflare's runtime with a fake Google
```

After changing a tool in Python: `PYTHONPATH=worker/test uv run pytest -q -p record --ignore tests/test_web.py` records its behavior again. `npm test` then shows what the TypeScript version has to follow.
