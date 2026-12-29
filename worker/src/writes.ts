// Copyright (C) 2026 Tobias Leingruber
// SPDX-License-Identifier: AGPL-3.0-only
// Status, keywords, bid adjustments, budgets and responsive search ads.

import type { GoogleAds, Service } from "./ads.ts";
import { formatId, Refused } from "./config.ts";
import { Plan } from "./engine.ts";
import { isNumber, lastId, length, micros, quote, round, type Row, same, signed, unique, words } from "./format.ts";

export const MAX_ITEMS = 50;
const MATCH_TYPES = ["EXACT", "PHRASE", "BROAD"];
export const DAYS = ["MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY", "SATURDAY", "SUNDAY"];
const MINUTES: Record<number, string> = { 0: "ZERO", 15: "FIFTEEN", 30: "THIRTY", 45: "FORTY_FIVE" };
const PARENTS = "ad_group.name, ad_group.status, campaign.name, campaign.status";

// ---- pause / enable -------------------------------------------------------------

interface Target { id: RegExp; help: string; service: Service; table: string; fields: string; parents: string }
const STATUS_TARGETS: Record<string, Target> = {
  keyword: {
    id: /^\d+~\d+$/, help: "adGroupId~criterionId, e.g. 123456~789012", service: "adGroupCriteria", table: "ad_group_criterion",
    fields: "ad_group_criterion.keyword.text, ad_group_criterion.keyword.match_type, ad_group_criterion.type, ad_group_criterion.negative",
    parents: PARENTS,
  },
  ad: {
    id: /^\d+~\d+$/, help: "adGroupId~adId, e.g. 123456~789012", service: "adGroupAds", table: "ad_group_ad",
    fields: "ad_group_ad.ad.id, ad_group_ad.ad.type", parents: PARENTS,
  },
  ad_group: { id: /^\d+$/, help: "adGroupId, e.g. 123456", service: "adGroups", table: "ad_group", fields: "ad_group.id", parents: PARENTS },
  campaign: {
    id: /^\d+$/, help: "campaignId, e.g. 123456", service: "campaigns", table: "campaign",
    fields: "campaign.id, campaign.advertising_channel_type, campaign_budget.amount_micros, customer.currency_code", parents: "campaign.name",
  },
  asset_group: {
    id: /^\d+$/, help: "assetGroupId, e.g. 123456 (Performance Max)", service: "assetGroups", table: "asset_group",
    fields: "asset_group.id, asset_group.name, campaign.id, campaign.advertising_channel_type", parents: "campaign.name, campaign.status",
  },
};

export async function planSetStatus(ads: GoogleAds, cid: string, login: string | null, type: string, given: string[], status: string, campaignsAllowed = true, maxTotal: number | null = null): Promise<Plan> {
  const target = STATUS_TARGETS[type];
  if (!target) throw new Refused(`object_type must be one of: ${Object.keys(STATUS_TARGETS).join(", ")}.`);
  if (type === "campaign" && !campaignsAllowed) {
    throw new Refused("This profile does not allow pausing or enabling whole campaigns (allow_campaign_status_change: false).");
  }
  if (status !== "PAUSED" && status !== "ENABLED") throw new Refused("status must be PAUSED or ENABLED. Deleting is not supported.");
  const ids = checkIds(given, target.id, target.help);

  const { table, service } = target;
  const names = ids.map((id) => `customers/${cid}/${service}/${id}`);
  const [rows] = await ads.search(cid, `SELECT ${table}.resource_name, ${table}.status, ${target.fields}, ${target.parents} ` +
    `FROM ${table} WHERE ${table}.resource_name IN (${quote(names)})`, login, MAX_ITEMS);
  const found = findAll(rows, `${table}.resource_name`, names, cid);

  const plan = new Plan(service);
  for (const name of names) {
    const row = found.get(name)!;
    const label = describe(type, row);
    const old = row[`${table}.status`];
    if ([old, row["ad_group.status"], row["campaign.status"]].includes("REMOVED")) {
      throw new Refused(`${label} is removed or sits in a removed ad group or campaign. It cannot be changed.`);
    }
    if (type === "asset_group" && row["campaign.advertising_channel_type"] !== "PERFORMANCE_MAX") throw new Refused(`${label} is not in a Performance Max campaign.`);
    if (type === "keyword" && row["ad_group_criterion.type"] !== "KEYWORD") throw new Refused(`${lastId(name)} is not a keyword.`);
    if (type === "keyword" && row["ad_group_criterion.negative"]) {
      throw new Refused(`${label} is a negative keyword. Google does not allow pausing or enabling negative keywords.`);
    }
    if (old === status) {
      plan.warnings.push(`${label} is already ${status}, skipped.`);
      continue;
    }
    plan.add({ update: { resourceName: name, status }, updateMask: "status" },
      { object: label, field: "status", old, new: status, resource: name, object_type: type, object_id: lastId(name), name: nameOf(type, row) });
    if (type === "campaign" && status === "PAUSED") plan.warnings.push(`Pausing ${label} stops all its ads.`);
    if (type === "campaign" && status === "ENABLED") {
      const budget = ((row["campaign_budget.amount_micros"] ?? 0) / 1_000_000).toFixed(2);
      plan.warnings.push(`${`Enabling ${label} starts spending again, daily budget ${budget} ${row["customer.currency_code"] ?? ""}`.trimEnd()}.`);
    }
    if (type === "asset_group" && status === "PAUSED") {
      const [others] = await ads.search(cid, "SELECT asset_group.id FROM asset_group WHERE asset_group.status = 'ENABLED' AND " +
        `campaign.id = ${row["campaign.id"]} AND asset_group.id != ${row["asset_group.id"]}`, login, 100);
      plan.warnings.push(others.length
        ? `Pausing ${label} stops its ads; the campaign keeps running with ${others.length} other active asset group(s).`
        : `${label} is the campaign's last active asset group: pausing it stops the whole campaign from serving.`);
    }
  }
  if (type === "campaign" && status === "ENABLED" && plan.changes.length) {
    await checkTotalBudget(ads, cid, login, plan, maxTotal, { enable: plan.changes.map((change) => change.object_id!) });
  }
  return plan;
}

export function checkIds(given: string[], pattern: RegExp, help: string): string[] {
  const ids = given.map((id) => String(id).trim());
  if (!ids.length || ids.length > MAX_ITEMS) throw new Refused(`Give between 1 and ${MAX_ITEMS} IDs.`);
  const bad = ids.filter((id) => !pattern.test(id));
  if (bad.length) throw new Refused(`Invalid ID(s) ${quote(bad)}. Expected format: ${help}.`);
  return unique(ids);
}

export function findAll(rows: Row[], field: string, names: string[], cid: string): Map<string, Row> {
  const found = new Map(rows.map((row) => [row[field] as string, row]));
  const missing = names.filter((name) => !found.has(name)).map(lastId);
  if (missing.length) throw new Refused(`Not found in account ${formatId(cid)}: ${quote(missing)}.`);
  return found;
}

function nameOf(type: string, row: Row): string {
  const field = { keyword: "ad_group_criterion.keyword.text", ad: "ad_group_ad.ad.id", ad_group: "ad_group.name", campaign: "campaign.name", asset_group: "asset_group.name" }[type]!;
  return String(row[field] ?? "");
}

function describe(type: string, row: Row): string {
  if (type === "campaign") return `campaign '${row["campaign.name"]}' (${row["campaign.advertising_channel_type"]})`;
  if (type === "asset_group") return `asset group '${row["asset_group.name"]}' (campaign '${row["campaign.name"]}')`;
  const group = `ad group '${row["ad_group.name"]}' (campaign '${row["campaign.name"]}')`;
  if (type === "keyword") return `keyword '${row["ad_group_criterion.keyword.text"]}' [${row["ad_group_criterion.keyword.match_type"]}] in ${group}`;
  if (type === "ad") return `ad ${row["ad_group_ad.ad.id"]} (${row["ad_group_ad.ad.type"]}) in ${group}`;
  return group;
}

// ---- add keywords -----------------------------------------------------------------

export interface Keyword { text: string; match_type: string }

export async function planAddKeywords(ads: GoogleAds, cid: string, login: string | null, adGroupId: string, keywords: Keyword[], status: string): Promise<Plan> {
  if (!isNumber(adGroupId)) throw new Refused("ad_group_id must be a number.");
  if (status !== "PAUSED" && status !== "ENABLED") throw new Refused("status must be PAUSED or ENABLED.");
  if (!keywords.length || keywords.length > MAX_ITEMS) throw new Refused(`Give between 1 and ${MAX_ITEMS} keywords.`);

  const [[group]] = await ads.search(cid, "SELECT ad_group.resource_name, ad_group.name, ad_group.status, campaign.name, campaign.status " +
    `FROM ad_group WHERE ad_group.id = ${adGroupId}`, login, 1);
  if (!group || [group["ad_group.status"], group["campaign.status"]].includes("REMOVED")) {
    throw new Refused(`Ad group ${adGroupId} not found, or it or its campaign is removed, in account ${formatId(cid)}.`);
  }
  const [rows] = await ads.search(cid, "SELECT ad_group_criterion.keyword.text, ad_group_criterion.keyword.match_type FROM ad_group_criterion " +
    `WHERE ad_group.id = ${adGroupId} AND ad_group_criterion.type = KEYWORD ` +
    "AND ad_group_criterion.negative = FALSE AND ad_group_criterion.status != 'REMOVED'", login, 10000);
  const key = (text: string, match: string) => `${text.toLowerCase()} [${match}]`;
  const existing = new Set(rows.map((r) => key(r["ad_group_criterion.keyword.text"], r["ad_group_criterion.keyword.match_type"])));

  const plan = new Plan("adGroupCriteria");
  for (const keyword of keywords) {
    const text = words(keyword.text);
    const match = String(keyword.match_type || "PHRASE").toUpperCase();
    if (!text) throw new Refused("Empty keyword text.");
    if (!MATCH_TYPES.includes(match)) throw new Refused(`match_type for '${text}' must be EXACT, PHRASE or BROAD.`);
    if (existing.has(key(text, match))) {
      plan.warnings.push(`Keyword '${text}' [${match}] already exists in this ad group, skipped.`);
      continue;
    }
    existing.add(key(text, match));
    plan.add({ create: { adGroup: group["ad_group.resource_name"], status, keyword: { text, matchType: match } } },
      { object: `keyword '${text}' [${match}] in ad group '${group["ad_group.name"]}' (campaign '${group["campaign.name"]}')`,
        field: "keyword", old: null, new: `added, status ${status}`, resource: group["ad_group.resource_name"] });
  }
  return plan;
}

// ---- bid adjustments: device and ad schedule ----------------------------------------

const modifier = (percent: number) => round(1 + percent / 100, 4);
function modifierText(value: number | null): string {
  if (value === null) return "no adjustment (0%)";
  if (value === 0) return "-100% (excluded)";
  const percent = round((value - 1) * 100, 1);
  return `${percent > 0 ? "+" : ""}${percent}%`;
}
const isSet = (old: number | null, value: number) => (old === null ? value === 1 : round(old, 4) === value);

async function adjustableCampaign(ads: GoogleAds, cid: string, login: string | null, campaignId: string): Promise<Row> {
  if (!isNumber(campaignId)) throw new Refused("campaign_id must be a number.");
  const [[row]] = await ads.search(cid, "SELECT campaign.resource_name, campaign.name, campaign.status, campaign.advertising_channel_type " +
    `FROM campaign WHERE campaign.id = ${campaignId}`, login, 1);
  if (!row || row["campaign.status"] === "REMOVED") throw campaignNotFound(campaignId, cid);
  if (row["campaign.advertising_channel_type"] === "PERFORMANCE_MAX") throw new Refused("Performance Max campaigns do not support bid adjustments.");
  return row;
}

export const campaignNotFound = (campaignId: string, cid: string) =>
  new Refused(`Campaign ${campaignId} not found (or removed) in account ${formatId(cid)}.`);

export async function planDeviceBid(ads: GoogleAds, cid: string, login: string | null, campaignId: string, given: string, percent: number): Promise<Plan> {
  const device = given.toUpperCase();
  if (!["MOBILE", "DESKTOP", "TABLET"].includes(device)) throw new Refused("device must be MOBILE, DESKTOP or TABLET.");
  if (!(percent >= -100 && percent <= 900)) throw new Refused("adjustment_percent must be between -100 (exclude device) and +900.");
  const campaign = await adjustableCampaign(ads, cid, login, campaignId);
  const [[criterion]] = await ads.search(cid, "SELECT campaign_criterion.resource_name, campaign_criterion.bid_modifier FROM campaign_criterion " +
    `WHERE campaign.id = ${campaignId} AND campaign_criterion.type = DEVICE AND campaign_criterion.device.type = ${device}`, login, 1);
  const old = criterion?.["campaign_criterion.bid_modifier"] ?? null;
  const value = modifier(percent);
  const plan = new Plan("campaignCriteria");
  if (isSet(old, value)) return plan;
  const resource = criterion ? criterion["campaign_criterion.resource_name"] : campaign["campaign.resource_name"];
  plan.add(criterion
    ? { update: { resourceName: resource, bidModifier: value }, updateMask: "bidModifier" }
    : { create: { campaign: resource, device: { type: device }, bidModifier: value } },
    { object: `${device} bid adjustment in campaign '${campaign["campaign.name"]}'`, field: "bid_modifier", old: modifierText(old), new: modifierText(value), resource });
  return plan;
}

/** "08:15" -> minutes since midnight */
function parseTime(text: string, isEnd: boolean): number {
  const match = /^(\d{1,2}):(\d{2})$/.exec(text.trim());
  if (!match) throw new Refused(`Time '${text}' must look like 08:00.`);
  const [hour, minute] = [Number(match[1]), Number(match[2])];
  if (!(minute in MINUTES)) throw new Refused(`Time '${text}': minutes must be 00, 15, 30 or 45.`);
  if (hour > 24 || (hour === 24 && (minute !== 0 || !isEnd))) throw new Refused(`Time '${text}' is out of range (00:00 to 24:00).`);
  return hour * 60 + minute;
}
const clock = (minutes: number) => `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;

export async function planScheduleBid(ads: GoogleAds, cid: string, login: string | null, campaignId: string, given: string[], start: string, end: string, percent: number): Promise<Plan> {
  const days = unique(given).map((day) => day.toUpperCase());
  if (!days.length || !days.every((day) => DAYS.includes(day))) throw new Refused(`days must be a list of: ${DAYS.join(", ")}.`);
  const [from, to] = [parseTime(start, false), parseTime(end, true)];
  if (from >= to) throw new Refused("start must be before end.");
  if (!(percent >= -90 && percent <= 900)) throw new Refused("adjustment_percent must be between -90 and +900 for ad schedules.");

  const campaign = await adjustableCampaign(ads, cid, login, campaignId);
  const p = "campaign_criterion.ad_schedule.";
  const [rows] = await ads.search(cid, `SELECT campaign_criterion.resource_name, campaign_criterion.bid_modifier, ${p}day_of_week, ` +
    `${p}start_hour, ${p}start_minute, ${p}end_hour, ${p}end_minute ` +
    `FROM campaign_criterion WHERE campaign.id = ${campaignId} AND campaign_criterion.type = AD_SCHEDULE`, login, 500);
  const minutes = (r: Row, edge: string) => {
    const quarter = Object.entries(MINUTES).find(([, name]) => name === (r[`${p}${edge}_minute`] ?? "ZERO"));
    if (!quarter) throw new Refused("The campaign has an ad schedule ads-pilot cannot read. Change it in Google Ads.");
    return (r[`${p}${edge}_hour`] ?? 0) * 60 + Number(quarter[0]);
  };
  const windows = rows.map((row) => ({ row, day: row[`${p}day_of_week`], from: minutes(row, "start"), to: minutes(row, "end") }));

  const value = modifier(percent);
  const plan = new Plan("campaignCriteria");
  if (!rows.length) {
    plan.warnings.push(`Campaign '${campaign["campaign.name"]}' has no ad schedule yet. Adding a time window means ads ONLY run in ` +
      "the scheduled windows from then on.");
  }
  const label = `${start}-${end}`;
  for (const day of days) {
    const object = `ad schedule ${day} ${label} in campaign '${campaign["campaign.name"]}'`;
    const exact = windows.find((w) => w.day === day && w.from === from && w.to === to)?.row;
    if (exact) {
      const old = exact["campaign_criterion.bid_modifier"] ?? null;
      if (isSet(old, value)) {
        plan.warnings.push(`${day} ${label} already has ${modifierText(old)}, skipped.`);
        continue;
      }
      const resource = exact["campaign_criterion.resource_name"];
      plan.add({ update: { resourceName: resource, bidModifier: value }, updateMask: "bidModifier" },
        { object, field: "bid_modifier", old: modifierText(old), new: modifierText(value), resource });
      continue;
    }
    const overlaps = windows.filter((w) => w.day === day && w.from < to && from < w.to).map((w) => `${clock(w.from)}-${clock(w.to)}`);
    if (overlaps.length) {
      throw new Refused(`${day} ${label} overlaps existing window(s) ${overlaps.join(", ")}. ads-pilot only changes the adjustment of an ` +
        "existing window (use its exact times) or adds non-overlapping windows. Splitting or removing windows has to be done in Google Ads.");
    }
    const resource = campaign["campaign.resource_name"];
    const adSchedule = { dayOfWeek: day, startHour: Math.floor(from / 60), startMinute: MINUTES[from % 60], endHour: Math.floor(to / 60), endMinute: MINUTES[to % 60] };
    plan.add({ create: { campaign: resource, bidModifier: value, adSchedule } },
      { object, field: "bid_modifier", old: "no time window yet", new: modifierText(value), resource });
  }
  return plan;
}

// ---- campaign budget ------------------------------------------------------------------

/** Beyond the limits of the account, the change needs an extra confirmation. */
export async function planCampaignBudget(ads: GoogleAds, cid: string, login: string | null, campaignId: string, amount: number, maxBudget: number | null, maxChange: number, maxTotal: number | null = null): Promise<Plan> {
  if (!isNumber(campaignId)) throw new Refused("campaign_id must be a number.");
  const value = round(amount);
  if (!(value > 0)) throw new Refused("daily_amount must be greater than 0. To stop spending, pause the campaign instead.");
  const [[row]] = await ads.search(cid, "SELECT campaign.name, campaign.status, campaign_budget.resource_name, campaign_budget.amount_micros, " +
    "campaign_budget.explicitly_shared, campaign_budget.reference_count, customer.currency_code " +
    `FROM campaign WHERE campaign.id = ${campaignId}`, login, 1);
  if (!row || row["campaign.status"] === "REMOVED") throw campaignNotFound(campaignId, cid);
  if (row["campaign_budget.explicitly_shared"] || (row["campaign_budget.reference_count"] || 1) > 1) {
    throw new Refused(`Campaign '${row["campaign.name"]}' uses a shared budget. Changing it would affect other campaigns too, so ` +
      "ads-pilot does not change shared budgets. Do this in Google Ads.");
  }
  const currency = row["customer.currency_code"] ?? "";
  const old = round((row["campaign_budget.amount_micros"] ?? 0) / 1_000_000);
  const plan = new Plan("campaignBudgets");
  if (old === value) return plan;
  if (maxBudget !== null && value > maxBudget) {
    plan.critical.push(`${value.toFixed(2)} ${currency} per day is above this account's max_daily_budget of ${maxBudget.toFixed(2)}.`);
  }
  const change = old > 0 ? ((value - old) / old) * 100 : 0;
  if (Math.abs(change) > maxChange) {
    plan.critical.push(`From ${old.toFixed(2)} to ${value.toFixed(2)} ${currency} is a change of ${signed(change)}%, more than the ` +
      `${maxChange.toFixed(0)}% per step in this account (max_budget_change_percent).`);
  }
  const resource = row["campaign_budget.resource_name"];
  plan.add({ update: { resourceName: resource, amountMicros: micros(value) }, updateMask: "amountMicros" },
    { object: `daily budget of campaign '${row["campaign.name"]}'`, field: "daily_budget", old: `${old.toFixed(2)} ${currency}`.trim(),
      new: `${value.toFixed(2)} ${currency}`.trim(), resource, object_type: "campaign_budget", object_id: String(campaignId), name: row["campaign.name"] });
  if (value > old) {
    plan.warnings.push("A higher budget means Google may spend more from today on.");
    await checkTotalBudget(ads, cid, login, plan, maxTotal, { budgets: { [resource]: value } });
  }
  return plan;
}

/** Critical warning if the daily budgets of all active campaigns together would be above the account's limit.
 *  enable: campaigns the plan turns on. budgets: budget resource -> new daily amount. added: a new campaign, counted as if it ran. */
export async function checkTotalBudget(ads: GoogleAds, cid: string, login: string | null, plan: Plan, limit: number | null,
  { enable = [], budgets = {}, added }: { enable?: string[]; budgets?: Record<string, number>; added?: { amount: number; currency: string } }): Promise<void> {
  if (limit === null) return;
  const [rows] = await ads.search(cid, "SELECT campaign.id, campaign.status, campaign_budget.resource_name, campaign_budget.amount_micros, " +
    "customer.currency_code FROM campaign WHERE campaign.status != 'REMOVED' AND campaign.serving_status != 'ENDED'", login, 10000);
  // By budget, not by campaign: a shared budget counts once.
  const amounts = new Map<string, number>(rows.filter((row) => row["campaign.status"] === "ENABLED" || enable.includes(String(row["campaign.id"])))
    .map((row) => [row["campaign_budget.resource_name"], (row["campaign_budget.amount_micros"] ?? 0) / 1_000_000]));
  const uncounted = [...amounts.values()].filter((amount) => !amount).length;
  if (uncounted) {
    plan.warnings.push(`${uncounted} active budget(s) have no daily amount (e.g. a total budget for a period) and are not part of the check ` +
      "against max_total_daily_budget.");
  }
  const total = round([...amounts].reduce((sum, [resource, amount]) => sum + (budgets[resource] ?? amount), added?.amount ?? 0));
  if (total > limit) {
    const currency = added?.currency ?? rows[0]["customer.currency_code"] ?? "";
    plan.critical.push(`${added ? "Once the new campaign is enabled, all" : "All"} active campaigns of this account together would have ${total.toFixed(2)} ${currency} per day, ` +
      `above this account's max_total_daily_budget of ${limit.toFixed(2)}.`);
  }
}

// ---- responsive search ad: final URL, headlines, descriptions ----------------------------

const TEXT_LIMITS = { headlines: [3, 15, 30], descriptions: [2, 4, 90] } as const; // min count, max count, max characters

export async function planUpdateRsa(ads: GoogleAds, cid: string, login: string | null, adId: string, finalUrl: string | null, headlines: string[] | null, descriptions: string[] | null): Promise<Plan> {
  if (!isNumber(adId)) throw new Refused("ad_id must be a number.");
  if (finalUrl === null && !headlines && !descriptions) throw new Refused("Give at least one of final_url, headlines, descriptions.");
  if (finalUrl !== null) checkFinalUrl(finalUrl);
  if (headlines) checkTexts("headlines", headlines);
  if (descriptions) checkTexts("descriptions", descriptions);

  const [[row]] = await ads.search(cid, "SELECT ad_group_ad.status, ad_group_ad.ad.type, ad_group_ad.ad.final_urls, " +
    "ad_group_ad.ad.responsive_search_ad.headlines, ad_group_ad.ad.responsive_search_ad.descriptions, " +
    `ad_group.name, ad_group.status, campaign.name, campaign.status FROM ad_group_ad WHERE ad_group_ad.ad.id = ${adId}`, login, 1);
  if (!row || [row["ad_group_ad.status"], row["ad_group.status"], row["campaign.status"]].includes("REMOVED")) {
    throw new Refused(`Ad ${adId} not found, or it, its ad group or its campaign is removed, in account ${formatId(cid)}.`);
  }
  if (row["ad_group_ad.ad.type"] !== "RESPONSIVE_SEARCH_AD") throw new Refused(`Ad ${adId} is a ${row["ad_group_ad.ad.type"]}, not a responsive search ad.`);

  const resource = `customers/${cid}/ads/${adId}`;
  const object = `responsive search ad ${adId} in ad group '${row["ad_group.name"]}' (campaign '${row["campaign.name"]}')`;
  const update: Record<string, any> = { resourceName: resource };
  const mask: string[] = [];
  const plan = new Plan("ads");

  if (finalUrl !== null) {
    const [old, value] = [row["ad_group_ad.ad.final_urls"] ?? [], [finalUrl.trim()]];
    if (!same(old, value)) {
      update.finalUrls = value;
      mask.push("finalUrls");
      plan.changes.push({ object, field: "final_url", old, new: value, resource });
    }
  }
  for (const [field, given] of [["headlines", headlines], ["descriptions", descriptions]] as const) {
    if (!given) continue;
    const oldAssets: Row[] = row[`ad_group_ad.ad.responsive_search_ad.${field}`] ?? [];
    const pin = (asset: Row): string | null => (asset.pinned_field && asset.pinned_field !== "UNSPECIFIED" ? asset.pinned_field : null);
    const pins = new Map(oldAssets.filter(pin).map((asset) => [asset.text as string, pin(asset)!]));
    const texts = given.map((text) => text.trim());
    const view = (text: string, pinned?: string | null) => (pinned ? `${text} [pinned ${pinned}]` : text);
    const old = oldAssets.map((asset) => view(asset.text, pin(asset)));
    const value = texts.map((text) => view(text, pins.get(text)));
    if (same(old, value)) continue;
    const dropped = [...pins.keys()].filter((text) => !texts.includes(text));
    if (dropped.length) plan.warnings.push(`Pinned ${field} removed: ${quote(dropped)}.`);
    (update.responsiveSearchAd ??= {})[field] = texts.map((text) => (pins.has(text) ? { text, pinnedField: pins.get(text) } : { text }));
    mask.push(`responsiveSearchAd.${field}`);
    plan.changes.push({ object, field, old, new: value, resource });
  }
  if (mask.length) {
    plan.operations.push({ update, updateMask: mask.join(",") });
    plan.warnings.push("Google reviews the edited ad again before it shows with the new content.");
  }
  return plan;
}

export function checkFinalUrl(given: string): string {
  const url = given.trim();
  if (!/^https?:\/\/\S+$/.test(url)) throw new Refused("final_url must start with https:// (or http://).");
  return url;
}

export function checkTexts(name: keyof typeof TEXT_LIMITS, texts: string[], note = ` The list replaces all current ${name}.`): void {
  const [low, high, characters] = TEXT_LIMITS[name];
  if (texts.length < low || texts.length > high) {
    throw new Refused(`${name}: give between ${low} and ${high} texts (got ${texts.length}).${note}`);
  }
  for (const text of texts) {
    // Texts with {KeyWord:...} or other insertions are checked by Google itself.
    if (!text.includes("{") && length(text.trim()) > characters) throw new Refused(`${name}: '${text}' has ${length(text.trim())} characters, the limit is ${characters}.`);
    if (!text.trim()) throw new Refused(`${name}: empty text.`);
  }
  if (new Set(texts.map((text) => text.trim().toLowerCase())).size !== texts.length) throw new Refused(`${name}: duplicate texts.`);
}
