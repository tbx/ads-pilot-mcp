// Copyright (C) 2026 Tobias Leingruber
// SPDX-License-Identifier: AGPL-3.0-only
// create_search_campaign: what is sent to Google, what the user sees, limits and refusals.

import assert from "node:assert/strict";
import { test } from "node:test";
import { Access, type Grant } from "../src/access.ts";
import { type GoogleAds } from "../src/ads.ts";
import { type Limits, profileFrom } from "../src/config.ts";
import { type LogEntry, Writer } from "../src/engine.ts";
import { callTool } from "../src/tools.ts";

const CID = "1234567890";
const group = { name: "Espresso", final_url: "https://example.com/espresso", keywords: [{ text: "espresso beans" }, { text: "buy espresso", match_type: "EXACT" }],
  headlines: ["Fresh Espresso", "Roasted in Porto", "Order Online"], descriptions: ["Beans from our own roastery.", "Delivered to your door."], path1: "beans" };
const campaign = { name: "Coffee PT", daily_budget: 20, contains_eu_political_ads: false, strategy: "TARGET_SPEND", cpc_bid_ceiling: 1.2, locations: ["Portugal"], languages: ["en"], ad_groups: [group] };

/** One unlocked account with a running campaign of 100 EUR a day */
function account(settings: object = {}, limits?: Limits, active = 100) {
  const sent: { validateOnly: boolean; operations: any[] }[] = [];
  const logged: LogEntry[] = [];
  const places: Record<string, object> = { Portugal: { id: "2620", name: "Portugal", canonical_name: "Portugal", type: "Country", status: "ENABLED" }, Lisbon: { id: "1011742", name: "Lisbon", canonical_name: "Lisbon,Portugal", type: "City", status: "ENABLED" } };
  const ads = {
    accountInfo: async () => ({ name: "Fjord Coffee", manager: false, status: "ENABLED" }),
    currency: async () => "EUR",
    suggestGeoTargets: async (names: string[]) => Object.fromEntries(names.map((name) => [name, places[name] ? [places[name]] : []])),
    search: async (_: string, query: string) => {
      if (query.includes("FROM language_constant")) return [[{ "language_constant.id": 1000, "language_constant.code": "en", "language_constant.name": "English", "language_constant.targetable": true }], false];
      if (query.includes("campaign.serving_status")) return [active ? [{ "campaign.id": 1, "campaign.status": "ENABLED", "campaign_budget.resource_name": "b1", "campaign_budget.amount_micros": active * 1e6 }] : [], false];
      throw new Error(`unexpected query: ${query}`);
    },
    mutate: async (_: string, service: string, operations: any[], __: unknown, { validateOnly }: any) => {
      assert.equal(service, "googleAds");
      sent.push({ validateOnly, operations });
      return { failures: new Map(), names: validateOnly ? [] : operations.map((operation) => Object.values<any>(operation)[0].create.resourceName?.replace("/-", "/900")) };
    },
  } as unknown as GoogleAds;
  const profile = profileFrom("test", { default_customer_id: CID, ...settings });
  const grants: Record<string, Grant> = { [CID]: { unlocked: true, name: "", time: "", ...(limits ? { limits } : {}) } };
  const access = new Access(profile, { read: async () => grants, set: async () => {} });
  const log = { append: async (entries: LogEntry[]) => void logged.push(...entries), find: async (id: string) => logged.find((e) => e.change_id === id) ?? null, recent: async () => logged };
  const writer = new Writer({ profile, ads, access, log, secret: "s", user: "me@example.com" });
  const run = (args: object, tool = "create_search_campaign"): Promise<any> => callTool({ profile, ads, access, writer, log }, tool, args as any);
  return { run, sent, logged };
}

test("a complete campaign: dry run, then created paused, with real IDs in answer and log", async () => {
  const { run, sent, logged } = account();
  const args = { ...campaign, exclude_locations: ["Lisbon"], negative_keywords: [{ text: "free", match_type: "BROAD" }] };
  const dry = await run(args);
  assert.deepEqual([dry.mode, dry.critical_warnings, dry.warnings, dry.changes.length], ["dry_run", undefined, [], 2]);
  assert.deepEqual(dry.changes[0].new, {
    status: "PAUSED", daily_budget: "20.00 EUR", bidding: "Maximize clicks, max. CPC 1.20 EUR", locations: ["Portugal (Country, 2620)"], excluded_locations: ["Lisbon,Portugal (City, 1011742)"],
    location_option: "presence (people in the location)", languages: ["English"], networks: "Google Search only", negative_keywords: ["free [BROAD]"], eu_political_ads: "no",
  });
  assert.deepEqual(dry.changes[1].new.keywords, ["espresso beans [PHRASE]", "buy espresso [EXACT]"]);
  assert.deepEqual([sent.length, sent[0].validateOnly, logged.length], [1, true, 0]);

  const done = await run({ ...args, confirm: true, confirm_token: dry.confirm_token });
  assert.match(done.message, /PAUSED: no ads and no costs/);
  assert.deepEqual(done.changes.map((c: any) => c.id), ["9002", "9003"]);
  assert.deepEqual(logged.map((e) => [e.object_type, e.object_id, e.resource]),
    [["campaign", "9002", `customers/${CID}/campaigns/9002`], ["ad_group", "9003", `customers/${CID}/adGroups/9003`]]);
  await assert.rejects(run({ change_id: logged[0].change_id }, "revert_change"), /never deleted/);

  assert.deepEqual(sent[1].operations, sent[0].operations, "what Google validated is what is sent");
  const [budget, created, ...rest] = sent[1].operations;
  assert.deepEqual(budget.campaignBudgetOperation.create, { resourceName: `customers/${CID}/campaignBudgets/-1`, amountMicros: "20000000", explicitlyShared: false });
  assert.deepEqual(created.campaignOperation.create, {
    resourceName: `customers/${CID}/campaigns/-2`, name: "Coffee PT", status: "PAUSED", advertisingChannelType: "SEARCH", campaignBudget: `customers/${CID}/campaignBudgets/-1`,
    targetSpend: { cpcBidCeilingMicros: "1200000" }, networkSettings: { targetGoogleSearch: true, targetSearchNetwork: false, targetContentNetwork: false },
    geoTargetTypeSetting: { positiveGeoTargetType: "PRESENCE" }, containsEuPoliticalAdvertising: "DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING", aiMaxSetting: { enableAiMax: false },
  });
  assert.deepEqual(rest.map((operation: any) => Object.keys(operation)[0]), [...Array(4).fill("campaignCriterionOperation"), "adGroupOperation", ...Array(2).fill("adGroupCriterionOperation"), "adGroupAdOperation"]);
  assert.deepEqual(rest.at(-1).adGroupAdOperation.create.ad, { finalUrls: ["https://example.com/espresso"], responsiveSearchAd: {
    headlines: group.headlines.map((text) => ({ text })), descriptions: group.descriptions.map((text) => ({ text })), path1: "beans" } });
});

test("a target that is not given is not sent as 0", async () => {
  const { run, sent } = account();
  await run({ ...campaign, strategy: "MAXIMIZE_CONVERSIONS", cpc_bid_ceiling: null });
  assert.deepEqual(sent[0].operations[1].campaignOperation.create.maximizeConversions, {});
});

test("the account's limits count for a new campaign, although it is paused", async () => {
  const { run, sent } = account({ max_daily_budget: 1000 }, { max_daily_budget: 15, max_total_daily_budget: 110, max_cpc: 1 });
  const dry = await run(campaign);
  assert.equal(dry.critical_warnings.length, 3);
  assert.match(dry.critical_warnings.join(" "), /cpc_bid_ceiling 1\.20 is above.*max_daily_budget of 15\.00.*Once the new campaign is enabled, all active campaigns .* 120\.00 EUR per day, above this account's max_total_daily_budget of 110\.00/);
  await assert.rejects(run({ ...campaign, confirm: true, confirm_token: dry.confirm_token }), /confirm_critical/);
  assert.ok(sent.every(({ validateOnly }) => validateOnly));

  const empty = account({ max_total_daily_budget: 10 }, undefined, 0);
  assert.match((await empty.run(campaign)).critical_warnings[0], /20\.00 EUR per day/, "also without any other campaign");
  const manual = await run({ ...campaign, strategy: "MANUAL_CPC", cpc_bid_ceiling: null, ad_groups: [{ ...group, max_cpc: 2 }] });
  assert.match(manual.critical_warnings.join(" "), /'Espresso': max CPC 2\.00 is above this account's max_cpc of 1\.00/);
});

test("warnings: languages, own negatives, double keywords, missing ceiling", async () => {
  const { run } = account();
  const { warnings } = await run({ ...campaign, languages: [], cpc_bid_ceiling: null, negative_keywords: [{ text: "beans", match_type: "BROAD" }], ad_groups: [group, { ...group, name: "Second" }] });
  for (const expected of [/ALL languages/, /any price per click/, /'beans' \[BROAD\] would block the keyword 'espresso beans'/, /in ad group 'Espresso' and in 'Second'/]) assert.match(warnings.join("\n"), expected);
});

test("refused before anything reaches Google", async () => {
  const { run, sent } = account();
  const inGroup = (more: object) => ({ ad_groups: [{ ...group, ...more }] });
  const cases: [object, RegExp][] = [
    [{ status: "ENABLED" }, /Unknown argument/],
    [inGroup({ status: "PAUSED" }), /Unknown in ad_groups\[0\]: status/],
    [{ contains_eu_political_ads: null }, /contains_eu_political_ads is missing/],
    [inGroup({ final_url: undefined }), /ad_groups\[0\]\.final_url is missing/],
    [{ locations: [] }, /worldwide/],
    [{ locations: ["Atlantis"] }, /No location found/],
    [{ exclude_locations: ["Portugal"] }, /either target it or exclude it/],
    [{ daily_budget: 0 }, /greater than 0/],
    [{ ad_groups: [] }, /between 1 and 10 ad groups/],
    [{ ad_groups: [group, { ...group, name: "espresso" }] }, /own name/],
    [inGroup({ headlines: ["One", "Two"] }), /Ad group 'Espresso': headlines: give between 3 and 15 texts \(got 2\)\.$/],
    [inGroup({ headlines: ["One", "Two", "x".repeat(31)] }), /has 31 characters/],
    [inGroup({ path1: undefined, path2: "b" }), /path2 needs path1/],
    [inGroup({ final_url: "example.com" }), /https/],
    [inGroup({ max_cpc: 1 }), /only goes with MANUAL_CPC/],
    [{ strategy: "MANUAL_CPC", cpc_bid_ceiling: null }, /needs max_cpc/],
  ];
  for (const [change, expected] of cases) await assert.rejects(run({ ...campaign, ...change }), expected);
  await assert.rejects(account({ allow_location_changes: false }).run(campaign), /allow_location_changes/);
  await assert.rejects(account({ allowed_bidding_strategies: ["MANUAL_CPC"] }).run(campaign), /allows only/);
  await assert.rejects(account({ accounts: { [CID]: "read_only" } }).run(campaign), /read_only/);
  assert.equal(sent.length, 0);
});
