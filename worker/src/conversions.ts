// Copyright (C) 2026 Tobias Leingruber
// SPDX-License-Identifier: AGPL-3.0-only
// Conversion actions: list them, change their status, change their settings.
//
// They decide what smart bidding optimizes for, so the write tools always need the extra confirmation:
// - The API can set ENABLED and REMOVED, not HIDDEN (Google rejects it). Making an action secondary
//   (primary_for_goal=false) is the way to stop it from steering bids.
// - REMOVED is final. Universal Analytics actions cannot be changed through the API at all. For GA4 imports, counting
//   type and click-through window come from GA4. Details and what was tested: docs/conversions.md
// - If a change leaves a goal without any enabled primary action, the campaigns bidding on that goal are named.
// ads-pilot never creates conversion actions and never changes campaign goals.

import type { GoogleAds } from "./ads.ts";
import { formatId, type Profile, Refused } from "./config.ts";
import { type LogEntry, Plan } from "./engine.ts";
import { isNumber, lastId, quote, round, type Row, short, show, unique } from "./format.ts";

const STATUSES = ["ENABLED", "REMOVED"];
const COUNTING_TYPES = ["ONE_PER_CLICK", "MANY_PER_CLICK"];
const CALL_TYPES = ["AD_CALL", "WEBSITE_CALL"];
const GA4_TYPES = ["GOOGLE_ANALYTICS_4_CUSTOM", "GOOGLE_ANALYTICS_4_PURCHASE"];
const UA_TYPES = ["UNIVERSAL_ANALYTICS_GOAL", "UNIVERSAL_ANALYTICS_TRANSACTION"];
const SMART_BIDDING = ["MAXIMIZE_CONVERSIONS", "MAXIMIZE_CONVERSION_VALUE", "TARGET_CPA", "TARGET_ROAS"];
const GOOGLE_OWNED_TYPES = ["GOOGLE_HOSTED", "STORE_VISITS", "STORE_SALES", "SMART_CAMPAIGN_AD_CLICKS_TO_CALL", "SMART_CAMPAIGN_MAP_CLICKS_TO_CALL",
  "SMART_CAMPAIGN_MAP_DIRECTIONS", "SMART_CAMPAIGN_TRACKED_CALLS", "ANDROID_APP_PRE_REGISTRATION", "ANDROID_INSTALLS_ALL_OTHER_APPS"];

const P = "conversion_action.";
const FIELDS = ["resource_name", "id", "name", "type", "category", "origin", "status", "primary_for_goal", "include_in_conversions_metric",
  "counting_type", "value_settings.default_value", "value_settings.always_use_default_value", "click_through_lookback_window_days",
  "view_through_lookback_window_days", "phone_call_duration_seconds", "owner_customer", "google_analytics_4_settings.property_name",
  "google_analytics_4_settings.event_name"].map((field) => P + field).join(", ");

const labelOf = (row: Row) => `conversion action '${row[`${P}name`]}' (${row[`${P}type`]})`;
const goalOf = (row: Row, table = "conversion_action") => `${row[`${table}.category`]} (${row[`${table}.origin`]})`;

/** null if ads-pilot can change this action, else the reason why not */
function whyFixed(row: Row, cid: string): string | null {
  if (row[`${P}status`] === "REMOVED") return "removed (final)";
  if (row[`${P}origin`] === "GOOGLE_HOSTED" || GOOGLE_OWNED_TYPES.includes(row[`${P}type`])) return "Google-owned action, managed by Google";
  if (UA_TYPES.includes(row[`${P}type`])) return "Universal Analytics action: the API allows no changes, remove it in Google Ads (Goals > Conversions)";
  const owner = row[`${P}owner_customer`];
  if (owner && owner !== `customers/${cid}`) return `owned by account ${formatId(lastId(owner))} (manager), change it there`;
  return null;
}

type Counts = Map<string, { conversions: number; all: number }>;

/** Conversions per action over the last days */
async function conversionCounts(ads: GoogleAds, cid: string, login: string | null, days: number): Promise<Counts> {
  const day = (time: number) => new Date(time).toISOString().slice(0, 10);
  const [rows] = await ads.search(cid, "SELECT segments.conversion_action, metrics.conversions, metrics.all_conversions FROM customer " +
    `WHERE segments.date BETWEEN '${day(Date.now() - days * 864e5)}' AND '${day(Date.now())}'`, login, 1000);
  const counts: Counts = new Map();
  for (const r of rows) {
    const entry = counts.get(r["segments.conversion_action"]) ?? { conversions: 0, all: 0 };
    entry.conversions += Number(r["metrics.conversions"] ?? 0);
    entry.all += Number(r["metrics.all_conversions"] ?? 0);
    counts.set(r["segments.conversion_action"], entry);
  }
  return counts;
}

export async function listConversionActions(ads: GoogleAds, cid: string, login: string | null, includeRemoved: boolean, givenDays: number): Promise<Record<string, unknown>> {
  const days = Math.max(1, Math.min(Math.floor(givenDays), 365));
  const where = includeRemoved ? "" : " WHERE conversion_action.status != 'REMOVED'";
  const [rows, truncated] = await ads.search(cid, `SELECT ${FIELDS} FROM conversion_action${where} ORDER BY conversion_action.status, conversion_action.name`, login, 500);
  const counts = await conversionCounts(ads, cid, login, days);
  const summary: Record<string, number> = { ENABLED: 0, HIDDEN: 0, REMOVED: 0 };
  const goals = new Set<string>();
  const actions = rows.map((r) => {
    const item: Row = Object.fromEntries(Object.entries(r).map(([key, value]) => [key.replace(P, ""), value]));
    delete item.resource_name;
    if (!GA4_TYPES.includes(item.type)) {
      delete item["google_analytics_4_settings.property_name"];
      delete item["google_analytics_4_settings.event_name"];
    }
    if (!CALL_TYPES.includes(item.type)) delete item.phone_call_duration_seconds;
    const count = counts.get(r[`${P}resource_name`]);
    const reason = whyFixed(r, cid);
    summary[item.status] = (summary[item.status] ?? 0) + 1;
    if (item.status === "ENABLED" && item.primary_for_goal) goals.add(goalOf(r));
    return { ...item, conversions: round(count?.conversions ?? 0), all_conversions: round(count?.all ?? 0), mutable: !reason,
      ...(reason ? { not_mutable_because: reason } : {}) };
  });
  return { lookback_days: days, summary: { ...summary, goals_with_primary_actions: [...goals].sort() }, conversion_actions: actions, truncated };
}

/** The actions with these IDs, all of them changeable */
async function loadChangeable(ads: GoogleAds, cid: string, login: string | null, given: string[], limit: number): Promise<Row[]> {
  const ids = given.map((id) => String(id).trim());
  if (!ids.length || ids.length > limit) throw new Refused(`Give between 1 and ${limit} conversion action IDs (max_conversion_actions_per_call).`);
  const bad = ids.filter((id) => !isNumber(id));
  if (bad.length) throw new Refused(`Invalid ID(s) ${quote(bad)}. Conversion action IDs are numbers.`);
  const names = unique(ids).map((id) => `customers/${cid}/conversionActions/${id}`);
  const [rows] = await ads.search(cid, `SELECT ${FIELDS} FROM conversion_action WHERE conversion_action.resource_name IN (${quote(names)})`, login, names.length);
  const found = new Map(rows.map((r) => [r[`${P}resource_name`], r]));
  const missing = names.filter((name) => !found.has(name)).map(lastId);
  if (missing.length) throw new Refused(`Conversion action(s) not found in account ${formatId(cid)}: ${quote(missing)}.`);
  const actions = names.map((name) => found.get(name)!);
  for (const row of actions) {
    const reason = whyFixed(row, cid);
    if (reason) throw new Refused(`${labelOf(row)} cannot be changed: ${reason}.`);
  }
  return actions;
}

/** Warn when actions that stop counting as enabled and primary leave a goal empty. */
async function checkGoals(ads: GoogleAds, cid: string, login: string | null, leaving: Row[], plan: Plan): Promise<void> {
  const goals = unique(leaving.filter((r) => r[`${P}status`] === "ENABLED" && r[`${P}primary_for_goal`]).map((r) => goalOf(r)));
  if (!goals.length) return;
  const names = leaving.map((r) => r[`${P}resource_name`]);
  const [rows] = await ads.search(cid, "SELECT conversion_action.resource_name, conversion_action.category, conversion_action.origin " +
    "FROM conversion_action WHERE conversion_action.status = 'ENABLED' AND conversion_action.primary_for_goal = TRUE", login, 500);
  const remaining = rows.filter((r) => !names.includes(r[`${P}resource_name`])).map((r) => goalOf(r));
  const empty = goals.filter((goal) => !remaining.includes(goal)).sort();
  if (!empty.length) return;
  const [campaigns] = await ads.search(cid, "SELECT campaign.id, campaign.name, campaign.status, campaign.bidding_strategy_type, " +
    "campaign_conversion_goal.category, campaign_conversion_goal.origin FROM campaign_conversion_goal " +
    "WHERE campaign_conversion_goal.biddable = TRUE AND campaign.status != 'REMOVED'", login, 1000);
  for (const goal of empty) {
    const hit = campaigns.filter((c) => goalOf(c, "campaign_conversion_goal") === goal);
    const text = `Goal ${goal} would have no enabled primary conversion action left. Campaigns bidding on it: ` +
      `${hit.map((c) => `'${c["campaign.name"]}' (${c["campaign.bidding_strategy_type"]})`).join(", ") || "none"}.`;
    if (hit.some((c) => SMART_BIDDING.includes(c["campaign.bidding_strategy_type"]))) {
      plan.critical.push(`${text} Smart bidding would run without that goal. Safer: add another primary action first.`);
    } else {
      plan.warnings.push(text);
    }
  }
}

export async function planConversionStatus(ads: GoogleAds, cid: string, login: string | null, ids: string[], given: string, profile: Profile): Promise<Plan> {
  const status = String(given ?? "").trim().toUpperCase();
  if (status === "HIDDEN") {
    throw new Refused("Google does not allow hiding conversion actions through the API. Hide them in Google Ads, or make them secondary with " +
      "set_conversion_action_settings(primary_for_goal=false) so they no longer steer bidding.");
  }
  if (!STATUSES.includes(status)) throw new Refused(`status must be one of: ${STATUSES.join(", ")}.`);
  const rows = await loadChangeable(ads, cid, login, ids, profile.max_conversion_actions_per_call);
  const plan = new Plan("conversionActions", { partialFailure: true });
  const todo = rows.filter((r) => r[`${P}status`] !== status);
  for (const r of rows.filter((row) => !todo.includes(row))) plan.warnings.push(`${labelOf(r)} already is ${status}, skipped.`);
  if (!todo.length) return plan;

  if (status === "REMOVED") {
    const days = profile.conversion_remove_lookback_days;
    const counts = await conversionCounts(ads, cid, login, days);
    const used = todo.map((r) => ({ name: r[`${P}name`], count: counts.get(r[`${P}resource_name`])?.all ?? 0 })).filter(({ count }) => count > 0);
    if (used.length) {
      plan.critical.push(`These actions had conversions in the last ${days} days: ${used.map((u) => `'${u.name}' (${short(u.count)})`).join("; ")}. ` +
        "Removing them is final. Safer: make them secondary (set_conversion_action_settings primary_for_goal=false) or hide them in Google Ads.");
    }
    plan.critical.push("Removing is final: Google cannot enable a removed conversion action again, and revert_change cannot undo it. Past " +
      "conversions stay in the reports.");
    await checkGoals(ads, cid, login, todo, plan);
  }
  for (const r of todo) {
    const resource = r[`${P}resource_name`];
    plan.add(status === "REMOVED" ? { remove: resource } : { update: { resourceName: resource, status }, updateMask: "status" },
      { object: labelOf(r), field: "status", old: r[`${P}status`], new: status, resource, object_type: "conversion_action", object_id: String(r[`${P}id`]), name: r[`${P}name`] });
  }
  return plan;
}

/** Setting -> where it is in the request. Limits for whole numbers: lowest and highest value */
const SETTINGS: Record<string, { path: string; limits?: [number, number] }> = {
  primary_for_goal: { path: "primaryForGoal" },
  default_value: { path: "valueSettings.defaultValue" },
  always_use_default_value: { path: "valueSettings.alwaysUseDefaultValue" },
  counting_type: { path: "countingType" },
  click_through_lookback_window_days: { path: "clickThroughLookbackWindowDays", limits: [1, 90] },
  view_through_lookback_window_days: { path: "viewThroughLookbackWindowDays", limits: [1, 30] },
  phone_call_duration_seconds: { path: "phoneCallDurationSeconds", limits: [0, 10000] },
};
export const SETTING_NAMES = Object.keys(SETTINGS);
const FROM_GA4 = ["counting_type", "click_through_lookback_window_days"];

export async function planConversionSettings(ads: GoogleAds, cid: string, login: string | null, id: string, given: Record<string, any>): Promise<Plan> {
  const values = Object.fromEntries(Object.entries(given).filter(([, value]) => value !== null && value !== undefined));
  const unknown = Object.keys(values).filter((key) => !SETTINGS[key]);
  if (unknown.length) throw new Refused(`Unknown setting(s): ${unknown.sort().join(", ")}.`);
  if (!Object.keys(values).length) throw new Refused(`Give at least one setting to change: ${Object.keys(SETTINGS).join(", ")}.`);
  for (const [key, value] of Object.entries(values)) {
    const { limits } = SETTINGS[key];
    if (!limits) continue;
    values[key] = Math.floor(value);
    if (!(values[key] >= limits[0] && values[key] <= limits[1])) throw new Refused(`${key} must be between ${limits[0]} and ${limits[1]}.`);
  }
  if ("counting_type" in values) {
    values.counting_type = String(values.counting_type).toUpperCase();
    if (!COUNTING_TYPES.includes(values.counting_type)) throw new Refused(`counting_type must be ${COUNTING_TYPES.join(" or ")}.`);
  }
  if ("default_value" in values) {
    values.default_value = round(Number(values.default_value));
    if (!(values.default_value >= 0)) throw new Refused("default_value cannot be negative.");
  }

  const [row] = await loadChangeable(ads, cid, login, [id], 1);
  const label = labelOf(row);
  const fixed = GA4_TYPES.includes(row[`${P}type`]) ? Object.keys(values).filter((key) => FROM_GA4.includes(key)) : [];
  if (fixed.length) throw new Refused(`${fixed.join(", ")} cannot be changed for ${label}: for GA4 imports this comes from Google Analytics. Change it in GA4.`);
  if ("phone_call_duration_seconds" in values && !CALL_TYPES.includes(row[`${P}type`])) {
    throw new Refused(`phone_call_duration_seconds only works for call actions (${CALL_TYPES.join(", ")}). ${label} is not one.`);
  }

  const resource = row[`${P}resource_name`];
  const update: Record<string, any> = { resourceName: resource };
  const mask: string[] = [];
  const plan = new Plan("conversionActions");
  for (const [key, value] of Object.entries(values)) {
    const { path } = SETTINGS[key];
    const old = row[P + (path.startsWith("valueSettings") ? `value_settings.${key}` : key)] ?? null;
    if (old === value) {
      plan.warnings.push(`${key} already is ${value}, skipped.`);
      continue;
    }
    const [group, field] = path.split(".");
    const sent = SETTINGS[key].limits ? String(value) : value;
    if (field) (update[group] ??= {})[field] = sent;
    else update[group] = sent;
    mask.push(path);
    plan.changes.push({ object: label, field: key, old, new: value, resource, object_type: "conversion_action", object_id: String(row[`${P}id`]), name: row[`${P}name`] });
  }
  if (!mask.length) return plan;
  plan.operations.push({ update, updateMask: mask.join(",") });

  const changed = plan.changes.map((c) => c.field);
  if (changed.includes("primary_for_goal")) {
    if (values.primary_for_goal === false) {
      await checkGoals(ads, cid, login, [row], plan);
    } else if (row[`${P}status`] === "ENABLED") {
      plan.warnings.push(`${label} becomes a primary action for goal ${goalOf(row)}. Smart bidding campaigns on that goal start learning again.`);
    } else {
      plan.warnings.push(`${label} is ${row[`${P}status`]}: it only counts as primary once it is enabled.`);
    }
  }
  if (["default_value", "always_use_default_value", "counting_type"].some((key) => changed.includes(key))) {
    plan.warnings.push("Value and counting changes apply from now on. Past conversions are not recalculated.");
  }
  return plan;
}

export async function planRevert(ads: GoogleAds, cid: string, login: string | null, tool: string, entry: LogEntry): Promise<Plan> {
  const { field, old, new: value } = entry;
  if (tool === "set_conversion_action_status") {
    if (value === "REMOVED") {
      throw new Refused("Removing a conversion action is final. Google cannot enable it again, so this cannot be reverted. Create a new " +
        "conversion action in Google Ads if needed.");
    }
    throw new Refused(`The old status was ${old}. The API cannot set ${old}, so set it back in Google Ads.`);
  }
  const plan = await planConversionSettings(ads, cid, login, entry.object_id!, { [field]: old });
  if (!plan.changes.length) throw new Refused(`Nothing to revert: ${field} already is the old value '${old}'.`);
  const current = plan.changes[0].old;
  if (String(current).toLowerCase() !== String(value).toLowerCase()) {
    throw new Refused(`Not reverted: the value changed since. Logged new value: ${show(value)}. Current value: ${show(current)}. Check in Google Ads ` +
      "and change it by hand if needed.");
  }
  return plan;
}
