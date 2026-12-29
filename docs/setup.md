# Setup guide

From zero to "Claude works in my Google Ads account". About 15 minutes the first time.

You need: a Mac, the Google account that has access to your Google Ads accounts, and ads-pilot-mcp installed (see [README](../README.md#installation)).

| Step | What | How often |
|---|---|---|
| [1](#step-1-create-a-google-cloud-project) | Create a Google Cloud project | once |
| [2](#step-2-create-a-login-for-ads-pilot) | Create a login for ads-pilot | once |
| [3](#step-3-create-a-profile-and-sign-in) | Create a profile and sign in | per profile |
| [4](#step-4-fill-in-the-default-account) | Fill in the default account | per profile |
| [5](#step-5-test) | Test | per profile |
| [6](#step-6-connect-to-claude-desktop) | Connect to Claude Desktop | per profile |

A profile is one Google login plus the Google Ads accounts it works with. Usually you create one per client.

---

## Step 1: Create a Google Cloud project

We recommend a new project just for ads-pilot. It keeps your Google Ads access separate from everything else.

> **Exception:** your company already uses a Google Cloud project with the Google Ads API at access level "Basic" or "Standard"? Use that one instead (a new project starts lower) and continue at d).

**a)** Open <https://console.cloud.google.com> and sign in with the Google account that has access to your Google Ads accounts.

**b)** Click the project name at the top left > **New project**.
- Project name: `ads-pilot`
- Organization / Location: leave as suggested (often "No organization")
- Click **Create**.

**c)** Wait a few seconds, click the project name at the top left again and select **ads-pilot**.

**d)** Type "Google Ads API" in the search bar at the top, open it and click **Enable**. When it worked, the page shows "Status: Enabled".
- Do not click "Disable API" at the top.
- Ignore the "Create credentials" button. Step 2 creates the right kind of login in the right order.

**e)** On the same page, find the box **Access levels** and click **Manage**. Look under "Current access level":
- **Explorer**, **Basic** or **Standard**: all good, go to step 2.
- **Test**: in the box "Upgrade access level" (next level: Explorer) click **Apply for access** and answer the questions. Google shows "currently under review" for a few minutes. You do not have to wait: continue with step 2 and check back later. The test in step 5 only works once the page shows "Explorer".

Lost the page? Menu **APIs & Services** > **Enabled APIs & services** > scroll down past the charts to the table > **Google Ads API**.

No developer token is needed. Google retired it in September 2026.

---

## Step 2: Create a login for ads-pilot

**a) Consent screen.** Menu **APIs & Services** > **OAuth consent screen**. This opens "Google Auth Platform". Click **Get started**:
- App Information: App name `ads-pilot`, support email = your email
- Audience: **External** ("Internal" only exists with Google Workspace)
- Contact Information: your email
- Finish: tick the "Google API Services: User Data Policy" box > **Continue** > **Create**

You land on "OAuth Overview" with a menu on the left (Branding, Audience, Clients, Data Access). Ignore "Create OAuth client" for now.

**b) Google Ads access.** Left menu **Data Access** > **Add or remove scopes**. Type `adwords` in the filter and tick **Google Ads API** (`.../auth/adwords`). Not listed? Scroll down to "Manually add scopes", paste

```
https://www.googleapis.com/auth/adwords
```

and click **Add to table**. Then **Update**, scroll down and click **Save**.

Google describes this scope as "See, edit, create, and delete your Google Ads accounts". That is Google's standard text and there is no narrower one. ads-pilot itself never deletes and only changes the accounts you unlock in the chat.

**c) Test user and publishing.** Left menu **Audience**:
1. Under "Test users" click **+ Add users**, enter the email of your Google account, click **Save**. Required while the app is in "Testing".
2. Recommended: publish the app, otherwise the sign-in expires after about 7 days (ads-pilot then tells you so and you repeat step 3).
   - Left menu **Branding**: fill in what is missing, typically app home page and privacy policy link (pages on your own website), authorized domain (that website's domain without `https://`) and developer contact email. **Leave "App logo" empty:** a logo makes Google require a review, which can take days. Click **Save**.
   - Left menu **Audience** > **Publish app** > confirm. The status now reads "In production".
   - A yellow banner "Your app requires verification" appears. Ignore it. A Google review is only needed for apps offered to the public; your own use works without it (up to 100 users).

**d) Client.** Left menu **Clients** > **+ Create client**:
- Application type: **Desktop app**
- Name: `ads-pilot`
- Leave **"Use this client for an AI-powered agent" unticked.** It is meant for Google's own hosted MCP tools; ads-pilot uses the regular Google Ads API.
- Click **Create**.

**e) Download.** A window "OAuth client created" opens. Click **Download JSON** now: once you close the window, Google never shows the secret again. The file lands in Downloads and starts with `client_secret_`. Then click **OK**.

Treat this file like a password: do not share it, do not take screenshots of that window, never upload it anywhere.

---

## Step 3: Create a profile and sign in

Open the Terminal app. Type `cd ` (with a space), drag the ads-pilot-mcp folder from Finder into the Terminal window, press Enter.

Create the profile (here called `acme`, use any short name):

```bash
cp profiles/example.yaml profiles/acme.yaml
```

Sign in:

```bash
uv run ads-pilot-login acme
```

It uses the newest `client_secret_*.json` from your Downloads folder. (Stored it elsewhere? Type the command, a space, and drag the file into the Terminal window.)

A browser window opens:
1. Choose the Google account that has access to your Google Ads accounts.
2. "Google hasn't verified this app" names you as the developer. That is normal for your own app: click **Go to ads-pilot (unsafe)** in the red box (on some screens first **Advanced**).
3. Google lists broad rights (budgets, billing, deleting). That is the only Google Ads permission Google offers. ads-pilot itself never deletes, never touches billing, asks a second time before big budget steps, and it can never do more than your Google account. Click **Continue**.

The Terminal shows "Signed in". The program has written `client_id`, `client_secret` and `refresh_token` into `profiles/acme.yaml`. You do not need to copy anything.

- **Never show or send the `refresh_token`.** It is the key to your Google Ads accounts.
- Keep the JSON file, but move it out of Downloads to a safe place (password manager or e.g. `~/Documents/ads-pilot/`). **Not** into the ads-pilot-mcp folder. You need it again only to sign in anew or for another profile.
- Your access level in Google Ads also applies in ads-pilot: a login with "Read only" can only read. "Standard" is enough for everything ads-pilot does in campaigns.

---

## Step 4: Fill in the default account

Open `profiles/acme.yaml` in a text editor (e.g. TextEdit). Account IDs are shown at the top of the Google Ads screen, next to the account name (format `123-456-7890`).

| Line | What to enter |
|---|---|
| `default_customer_id` | The account Claude works in when you do not name another one |
| `login_customer_id` | Only if you reach the account through a manager account (MCC): the manager account's ID. Otherwise leave `""`. |

That is all you need. Everything else is optional:

| Line | What it does |
|---|---|
| `accounts` | Holds single accounts back (see below). |
| `max_daily_budget` | A campaign's daily budget above this needs a second confirmation, in the account currency. |
| `max_total_daily_budget` | The same for all active campaigns of an account together: raising a budget, enabling a campaign or creating one beyond this needs a second confirmation. |
| `max_budget_change_percent` | Budget changes larger than this need a second confirmation, in percent (default 50). |
| `max_negative_keywords_per_call` | The most negative keywords Claude may add or remove in one call (default 50). |
| `allow_campaign_status_change` | `false` stops Claude from pausing or enabling whole campaigns (default `true`). |
| `allow_location_changes` | `false` stops Claude from changing location targeting (default `true`). |
| `max_target_change_percent` | Larger changes of a target CPA or ROAS need a second confirmation, in percent (default 30). |
| `max_target_cpa` | A target CPA above this needs a second confirmation. |
| `max_cpc` | Bids above this, or Maximize clicks without a cap, need a second confirmation. Empty = above double the current bid. |
| `allowed_bidding_strategies` | Optional list, e.g. `[MAXIMIZE_CONVERSIONS, TARGET_SPEND]`: the only strategies Claude may switch to. Empty = all supported. |
| `conversion_remove_lookback_days` | Before removing a conversion action, Claude warns if it had conversions in this many days (default 90). |
| `max_conversion_actions_per_call` | The most conversion actions per call (default 50). |
| `approve_in_chat` | Optional list, e.g. `[set_campaign_budget]`: tools that run without your click, for [scheduled tasks](#approval-by-click). |

<a id="approval-by-click"></a>**Approval by click.** After the dry run, ads-pilot asks you itself, in a question shown by Claude. Only your click makes the change, and the change log notes `approved_by: click`. Claude cannot click for you. If you do not answer in time (plan for about a minute), nothing happens, and you can ask Claude to show the question again. This works in apps that support questions from connectors (MCP elicitation, protocol version 2026-07-28), see [where Claude shows them](https://claude.com/docs/connectors/building/elicitation). In other apps, your yes in the chat counts, as before.

**Scheduled tasks** that change something have nobody to click. List exactly the tools they need under `approve_in_chat`, before you update to this version. These tools then run without a click, in the scheduled task and in every chat, so keep the list short. The dry run, the limits and the change log stay. The chat cannot change this list.

**Which accounts may Claude change?** You decide that in the chat, not in this file. Claude can read every account your login sees. Before the first change in an account, it asks you whether to unlock exactly this one. Your yes is remembered in `profiles/acme.access.json`. To take it back, say *"Lock account 123-456-7890"*. A manager account cannot be unlocked and never opens its clients: with ten clients, you unlock each one you want to work in.

**Own limits per account.** The money limits above apply to every account. If your accounts differ, leave them empty and set them per account in the chat: *"Set a limit of 150 euros per day for all campaigns of account 123-456-7890 together"*. An own limit replaces the general one, also upwards, and works for `max_daily_budget`, `max_total_daily_budget`, `max_budget_change_percent`, `max_target_cpa`, `max_target_change_percent` and `max_cpc`. Raising or removing one needs a second confirmation. These limits make Claude ask again; they are no hard stop and do not reach changes made outside ads-pilot. A fixed cap on spending belongs in Google's payment settings.

**What may Claude do there?** Whatever Google allows your login. ads-pilot has no levels of its own to maintain: Google checks every dry run and rejects what your access level in Google Ads does not cover.

**Hold an account back (optional).** To rule out changes in an account no matter what is said in the chat, add it here:

```yaml
accounts:
  "345-678-9012": read_only   # client B: reports only, cannot be unlocked in the chat
  "234-567-8901": standard    # client A: no bid strategies, portfolios or conversion actions
```

Only you can change these lines. Restart Claude Desktop (Cmd+Q) afterwards. Profiles from version 1.0 keep working: accounts listed as `standard` or `full`, or under `allowed_customer_ids`, count as unlocked. To lift an old `standard` limit, remove the line and unlock the account in the chat.

**Manager account or not?** In Google Ads, click the account name at the top right. If you first see a manager account with the client accounts below it, you use an MCC. Not sure? Leave it empty; the test in step 5 lists every account your login can see.

---

## Step 5: Test

Changes nothing in your accounts:

```bash
ADS_PILOT_PROFILE=acme uv run ads-pilot-check
```

The last line should read `All good. Nothing was changed.` If not, see [Troubleshooting](../README.md#troubleshooting).

---

## Step 6: Connect to Claude Desktop

**a)** Claude Desktop > **Settings** > **Developer** > **Edit Config**. Finder shows `claude_desktop_config.json`. Open it with TextEdit.

**b)** Add this block inside the outer `{ }`, next to what is already there, with a comma between blocks. Replace the folder path with yours; find uv's path with `which uv`.

```json
"mcpServers": {
  "ads-pilot-acme": {
    "command": "/opt/homebrew/bin/uv",
    "args": ["--directory", "/full/path/to/ads-pilot-mcp", "run", "ads-pilot-mcp"],
    "env": { "ADS_PILOT_PROFILE": "acme" }
  }
}
```

Already have `"mcpServers"`? Then only add the `"ads-pilot-acme": { ... }` part inside it.

**c)** Save, quit Claude Desktop completely (**Cmd+Q**) and open it again.

**d)** In a new chat ask: *"Show my ads-pilot profile"*. Claude answers with the profile name and your default account. Done.

---

## Advanced: service account instead of your own login

Only for IT setups. In the profile, replace the three lines under `auth:` with

```yaml
  json_key_file_path: "/full/path/to/service-account-key.json"
```

and add the service account's email address as a user in Google Ads (Admin > Access and security), access level "Standard".
