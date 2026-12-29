# ads-pilot-mcp

**Steer Google Ads through Claude, with guardrails built for agencies.**

ads-pilot-mcp lets Claude work in Google Ads accounts without touching the web interface: report, pause or enable keywords and ads, add keywords, adjust bids and bid strategies, refine ad copy, tidy up conversion actions.

Built for anyone who manages several client accounts. Every change starts as a dry run showing the old and the new value. It only runs after confirmation, and only in accounts you have unlocked one by one, right in the chat. There, your access level in Google Ads decides what is possible. Risky steps, such as big budget jumps or a new bid strategy, come with a clear warning and ask a second time. Everything goes into a change log. Deleting campaigns, ads or keywords, billing and user management are deliberately out of reach.

Small and local: the server runs on your own machine with your own Google Cloud project, and the code is quick to read. For reporting only, Google's own [Google Ads MCP server](https://github.com/googleads/google-ads-mcp) is a good choice too.

> **Deutsch:** ads-pilot-mcp lässt Claude in Google-Ads-Konten arbeiten, ohne die Weboberfläche zu bedienen: auswerten, Keywords und Anzeigen pausieren oder aktivieren, Keywords ergänzen, Gebote und Gebotsstrategien anpassen, Anzeigentexte überarbeiten, Conversion-Aktionen aufräumen. Jede Änderung startet als Probelauf mit altem und neuem Wert, wird erst nach Bestätigung ausgeführt, nur in einzeln freigeschalteten Konten, und landet im Änderungsprotokoll. Was dort möglich ist, bestimmt Ihre Zugriffsebene bei Google Ads. Bei riskanten Schritten warnt ads-pilot deutlich und fragt ein zweites Mal. Mehr dazu: [docs/positioning.de.md](docs/positioning.de.md).

## What Claude can do

**Read and report** (Google Ads API v26)

| Tool | What it does |
|---|---|
| `show_profile` | Active profile, default account, which accounts are unlocked, all limits |
| `list_accounts` | All Google Ads accounts the login can see, incl. clients under a manager account |
| `run_gaql` | Any read-only GAQL query; money also as normal amounts plus currency; suggests valid fields on errors |
| `describe_resource` | Fields, segments, metrics and enum values of a resource, to write GAQL that works |
| `campaign_overview` | Campaigns with type, status, budget, bid strategy, cost, clicks, conversions, cost per conversion |
| `search_terms_report` | Search terms of Search and Performance Max, e.g. "cost over X without conversion" |
| `keyword_ideas` | Server only so far: keyword research with search volume, competition and bid range, from keywords, a page or a whole site. Needs [Basic access](docs/server.md#keyword-research) |
| `pmax_channel_report` | Performance Max by channel (Search, YouTube, Discover, Maps, ...) with conversions per action |
| `targeting_overview` | Locations, languages, networks, location assets per campaign; warns about campaigns running worldwide |
| `list_conversion_actions` | Conversion actions with type, status, primary or secondary, counting, value, windows, conversions, and whether ads-pilot can change them |
| `list_bidding_strategies` | Portfolio bid strategies with targets, campaigns, budgets and Google's status per campaign |
| `email_reports` | Weekly report, monthly report for clients and warnings by email, to yourself, per account ([server](docs/server.md#reports-and-warnings-by-email) only) |
| `list_images` | Server only so far: images in the account, with their size and what they can be used as |
| `recent_changes` | Latest executed changes from the change log, with their `change_id` |

**Change** (every one: dry run first, then confirm; only in unlocked accounts; ⚠ = always asks a second time)

| Tool | What it does |
|---|---|
| `unlock_account`, `lock_account` | Allow changes in exactly one account, or stop them again |
| `set_account_limits` | Own budget, bid and target limits for one account, e.g. a daily total for all its campaigns |
| `create_search_campaign` | Server only so far: a complete Search campaign with budget, bid strategy, locations, languages, negative keywords, ad groups, keywords and ads. Always starts paused; the account's limits count at once |
| `create_performance_max_campaign` | Server only so far: a complete Performance Max campaign with budget, bid strategy, locations, languages, logo and up to 5 asset groups with texts, images, YouTube videos and search themes. Always starts paused; Google's own texts, image changes and landing pages are off unless you want them |
| `upload_images` | Server only so far: a link where you add photos and a logo from your phone or computer, cropped to Google's formats ([how it works](docs/server.md#images-for-ads)) |
| `set_status` | Pause or enable keywords, ads, ad groups, campaigns and Performance Max asset groups |
| `add_keywords` | Add keywords (exact, phrase, broad) to an ad group |
| `add_negative_keywords` | Negative keywords on a campaign (incl. Performance Max), ad group, negative keyword list or the account-level list |
| `remove_negative_keywords` | Remove negative keywords again, to undo mistakes |
| `manage_negative_keyword_list` | Create a negative keyword list, attach it to a campaign or detach it |
| `set_campaign_budget` | Daily budget of a campaign, asks a second time beyond the account's limits |
| `set_bidding_target` | Target CPA or target ROAS of the current strategy, asks a second time beyond the account's limits; never switches strategies |
| `set_keyword_bid` | Max CPC of keywords or ad groups with manual CPC bidding |
| `set_bidding_strategy` | ⚠ Switch the bid strategy: Maximize conversions (opt. target CPA), Maximize conversion value (opt. target ROAS), Maximize clicks (opt. max CPC), Manual CPC, Target impression share. Performance Max: the two Maximize conversion strategies |
| `manage_portfolio_bidding_strategy` | ⚠ Portfolio bid strategies shared by several Search campaigns, each keeping its own budget: create, assign, unassign, update targets, remove unused ones |
| `set_conversion_action_status` | ⚠ Enable or remove conversion actions; warns when an action still had conversions in the last 90 days or a smart bidding campaign would lose its last primary action |
| `set_conversion_action_settings` | ⚠ Primary or secondary, value, counting, conversion windows, minimum call length |
| `set_device_bid_adjustment` | Bid adjustment per device, -100% to +900% |
| `set_ad_schedule_bid_adjustment` | Bid adjustment per time window (ad schedule) |
| `set_location_targeting` | Add, exclude or remove locations (by ID or name), presence or interest; warns before a campaign would run worldwide |
| `set_language_targeting` | Add or remove target languages (by ID, code or name) |
| `set_network_settings` | Search partners and Display network on or off (Search campaigns only) |
| `update_responsive_search_ad` | Final URL, headlines, descriptions of a responsive search ad |
| `update_asset_group_text_assets` | Headlines, long headlines, descriptions, business name of a Performance Max asset group |
| `set_search_themes` | Add or remove search themes of a Performance Max asset group |
| `set_brand_exclusions` | Attach or detach brand exclusion lists of a Performance Max campaign |
| `revert_change` | Put the old value of one logged change back, if nobody changed it in the meantime |

Details on conversion actions, including what the API allows per type: [docs/conversions.md](docs/conversions.md).

## Guardrails

1. **Dry run by default.** A write tool first only validates with Google and returns every change with old and new value plus a `confirm_token`. It executes only when called again with `confirm=true` and that token. The token is valid for 15 minutes and no longer fits if the arguments or the account changed in between. **Where the app can show it, ads-pilot then asks you itself, and only your click makes the change;** Claude cannot answer that question for you. Risky changes also need a tick next to the warning. Apps that cannot ask fall back to your yes in the chat. Details: [docs/setup.md](docs/setup.md#approval-by-click).
2. **Every account is unlocked on its own.** At first Claude can only read. Before the first change in an account it asks you, naming the account, and remembers your yes (`unlock_account`; `lock_account` takes it back). A manager account cannot be unlocked and never opens its clients. In an unlocked account, Google decides: every dry run is checked by Google with your login, so a read-only login stays read only. Want to rule an account out for good? Set it to `read_only` in the profile; the chat cannot lift that.
3. **One profile per login.** Chosen at startup. Every response names profile and customer ID, every change also the account name.
4. **No deleting of campaigns, ad groups, ads or keywords,** only pause and enable. Removing works for things you can add back (negative keywords, locations, languages, search themes, list links, replaced text assets). The one final removal: conversion actions, after a second confirmation. No billing, users or account settings.
5. **A second confirmation for risky changes.** Budgets above `max_daily_budget` (per campaign) or `max_total_daily_budget` (all active campaigns of the account), or more than `max_budget_change_percent` per step (default 50%), bids and targets beyond the limits, every bid strategy switch and every change to conversion actions: the dry run returns `critical_warnings`, and nothing runs without `confirm_critical=true` on top of the normal confirmation. New campaigns count against the limits as if they were already running. Every account can have its own limits (`set_account_limits`). Shared budgets are never changed.
6. **Change log.** Every executed change goes to `logs/changes.jsonl` with a unique `change_id`, time, profile, account, tool, object type and ID, name, old and new value.
7. **Partial failures are reported.** Where several items go in one call (e.g. negative keywords), good ones go through and each failing one is named with Google's error code and a short explanation.
8. **Undo.** `revert_change` puts the old value back after a dry run, and refuses if someone changed the value since.

## Installation

Requirements: macOS or Linux, [uv](https://docs.astral.sh/uv/) (on a Mac: `brew install uv`). uv brings the right Python version along.

```bash
git clone https://github.com/tbx/ads-pilot-mcp.git
cd ads-pilot-mcp
uv sync
```

No developer token is needed. Google retired it in September 2026; API access now belongs to your Google Cloud project.

## Set up

**[docs/setup.md](docs/setup.md)** walks you through everything, click by click (about 15 minutes the first time): Google Cloud project, sign-in, profile, test, Claude Desktop.

A profile is one Google login plus the accounts it works with, usually one per client. It is a short file:

```yaml
auth:                                # filled in by: uv run ads-pilot-login <name>
  client_id: ""
  client_secret: ""
  refresh_token: ""
login_customer_id: ""                # manager account (MCC) ID, or "" if none
default_customer_id: "123-456-7890"  # account used when none is named
```

You do not list the accounts Claude may change: you unlock them in the chat, and ads-pilot remembers them in `profiles/<name>.access.json`. Older profiles keep working: accounts listed under `accounts` (`standard`, `full`) or `allowed_customer_ids` count as unlocked.

Profile files stay on your machine. `profiles/*` is ignored by git, except the example.

## Test without changing anything

```bash
ADS_PILOT_PROFILE=acme uv run ads-pilot-check
```

It signs in, reads the default account and lets Google validate a write as a dry run. Expected last line: `All good. Nothing was changed.`

Offline tests (no Google account needed):

```bash
uv run pytest
```

## Connect to Claude Desktop

Details in [docs/setup.md](docs/setup.md#step-6-connect-to-claude-desktop). In short: Claude Desktop > Settings > Developer > Edit Config, add one entry per profile (full paths; find uv's path with `which uv`):

```json
{
  "mcpServers": {
    "ads-pilot-acme": {
      "command": "/opt/homebrew/bin/uv",
      "args": ["--directory", "/full/path/to/ads-pilot-mcp", "run", "ads-pilot-mcp"],
      "env": { "ADS_PILOT_PROFILE": "acme" }
    }
  }
}
```

Restart Claude Desktop. Then ask for example: *"Show my ads-pilot profile"* or *"Which keywords in campaign X had no clicks last month?"*

Claude Code: `claude mcp add ads-pilot-acme -e ADS_PILOT_PROFILE=acme -- uv --directory /full/path/to/ads-pilot-mcp run ads-pilot-mcp`

## Run it as a server

With an HTTPS address, for claude.ai, the mobile app and colleagues: [docs/server.md](docs/server.md) (Cloudflare, free plan is enough, or a VPS with Docker).

## Website

The website is https://leingruber.com/ads-pilot/. The old address https://tbx.github.io/ads-pilot-mcp/ redirects there: `site/index.html`, published by `.github/workflows/pages.yml`.

## Logs

| File | Content |
|---|---|
| `logs/changes.jsonl` | Every executed change (one JSON line each) |
| `logs/ads-pilot.log` | Every tool call with profile and customer ID, errors |

## Troubleshooting

| Message | Fix |
|---|---|
| `CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION` | Your Cloud project only has Test access. Profile step 1e: apply for Explorer. |
| `The Google sign-in has expired or was revoked` | Run `uv run ads-pilot-login <profile>` again. |
| `is locked` | Intended. Tell Claude to unlock this account, once. |
| `is set to read_only` / `is limited to standard` | Set in your profile under `accounts`. Remove the line, restart Claude Desktop, then unlock the account in the chat. |
| `ACTION_NOT_PERMITTED` | Your Google login may not do this in that account, e.g. because it only has read access. An admin can change that in Google Ads. |
| `USER_PERMISSION_DENIED` | The Google login has no access to that account, or a manager account is needed: set `login_customer_id`. |

## Roadmap

1. **Optimize** (this version)
2. **Build:** create complete Search campaigns, started paused, within the account's limits (on the server: done, `create_search_campaign`)
3. **Extend:** create Performance Max campaigns with images and videos (on the server: done, `create_performance_max_campaign`), other campaign types, keyword research
4. **Accompany:** recurring checks and reports; Claude proposes, a human approves

**On your Mac or on your own server.** As a server with HTTPS and Google sign-in, ads-pilot is a custom connector in Claude: usable from claude.ai, the mobile app and by colleagues. Still self-hosted, still your own Google Cloud project, same guardrails. Guide for Cloudflare and VPS: [docs/server.md](docs/server.md).

## Status

Version 1.1. Tested against Google Ads API v26 (google-ads 35.1.0) and FastMCP 4.2.

## License

ads-pilot-mcp is free software under the [GNU Affero General Public License v3.0](LICENSE) (AGPL-3.0-only).

- **Using it**, also inside your agency and for your clients: free, no strings attached.
- **Changing it** for your own use: free. If you offer a modified version to others as a network service, the AGPL requires you to publish your changes under the same license.
- **Commercial license:** want to build ads-pilot into a closed product or a hosted service without the AGPL obligations? A commercial license is available from the author, Tobias Leingruber ([leingruberconsulting.com](https://leingruberconsulting.com)).

The name "ads-pilot" is not covered by the license. Forks and derived services need a different name.

Contributions are welcome, see [CONTRIBUTING.md](CONTRIBUTING.md).
