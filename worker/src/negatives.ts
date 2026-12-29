// Copyright (C) 2026 Tobias Leingruber
// SPDX-License-Identifier: AGPL-3.0-only
// Negative keywords: add, remove, and manage negative keyword lists.
//
// - campaign:    works for Search, Shopping and Performance Max
// - ad_group:    not for Performance Max, it has no ad groups
// - shared_list: a negative keyword list (shared set of type NEGATIVE_KEYWORDS)
// - account:     the account-level list, must already exist in Google Ads
//
// Removing is allowed here, because it undoes mistakes.

import type { GoogleAds, Service } from "./ads.ts";
import { formatId, Refused } from "./config.ts";
import { Plan } from "./engine.ts";
import { isNumber, length, words } from "./format.ts";
import { campaignNotFound, type Keyword } from "./writes.ts";

const LEVELS = ["campaign", "ad_group", "shared_list", "account"];
const MAX_CONFLICTS_SHOWN = 10;

/** Which object the negatives belong to. The ID that fits the level is needed. */
export interface NegativeTarget { level: string; campaignId: string | null; adGroupId: string | null; sharedSetId: string | null }

interface Target {
  level: string; id: string; resource: string; label: string; objectType: string;
  /** Condition for the campaigns it affects. "": all, null: none */
  affects: string | null;
}

function needId(value: string | null, name: string, level: string): string {
  if (!isNumber(value)) throw new Refused(`level '${level}' needs ${name} (a number).`);
  return String(value).trim();
}

async function resolveTarget(ads: GoogleAds, cid: string, login: string | null, { level, campaignId, adGroupId, sharedSetId }: NegativeTarget): Promise<Target> {
  if (!LEVELS.includes(level)) throw new Refused(`level must be one of: ${LEVELS.join(", ")}.`);

  if (level === "campaign") {
    const id = needId(campaignId, "campaign_id", level);
    const [[r]] = await ads.search(cid, "SELECT campaign.resource_name, campaign.name, campaign.status, " +
      `campaign.advertising_channel_type FROM campaign WHERE campaign.id = ${id}`, login, 1);
    if (!r || r["campaign.status"] === "REMOVED") throw campaignNotFound(id, cid);
    return { level, id, resource: r["campaign.resource_name"], label: `campaign '${r["campaign.name"]}' (${id}, ${r["campaign.advertising_channel_type"]})`,
      objectType: "campaign_negative_keyword", affects: `campaign.id = ${id}` };
  }

  if (level === "ad_group") {
    const id = needId(adGroupId, "ad_group_id", level);
    const [[r]] = await ads.search(cid, "SELECT ad_group.resource_name, ad_group.name, ad_group.status, campaign.name, " +
      `campaign.status FROM ad_group WHERE ad_group.id = ${id}`, login, 1);
    if (!r || [r["ad_group.status"], r["campaign.status"]].includes("REMOVED")) {
      throw new Refused(`Ad group ${id} not found, or it or its campaign is removed, in account ${formatId(cid)}.`);
    }
    return { level, id, resource: r["ad_group.resource_name"], label: `ad group '${r["ad_group.name"]}' (${id}) in campaign '${r["campaign.name"]}'`,
      objectType: "ad_group_negative_keyword", affects: `ad_group.id = ${id}` };
  }

  if (level === "shared_list") {
    const id = needId(sharedSetId, "shared_set_id", level);
    const [[r]] = await ads.search(cid, "SELECT shared_set.resource_name, shared_set.name, shared_set.type, shared_set.status " +
      `FROM shared_set WHERE shared_set.id = ${id}`, login, 1);
    if (r?.["shared_set.status"] !== "ENABLED") throw new Refused(`Negative keyword list ${id} not found (or removed) in account ${formatId(cid)}.`);
    if (r["shared_set.type"] !== "NEGATIVE_KEYWORDS") throw new Refused(`Shared set ${id} is a ${r["shared_set.type"]} list, not a negative keyword list.`);
    const [linked] = await ads.search(cid, `SELECT campaign.id FROM campaign_shared_set WHERE shared_set.id = ${id} AND ` +
      "campaign_shared_set.status = 'ENABLED' AND campaign.status != 'REMOVED'", login, 1000);
    const campaigns = linked.map((row) => row["campaign.id"]);
    return { level, id, resource: r["shared_set.resource_name"], label: `negative keyword list '${r["shared_set.name"]}' (${id}, used by ${campaigns.length} campaigns)`,
      objectType: "shared_list_negative_keyword", affects: campaigns.length ? `campaign.id IN (${campaigns.join(", ")})` : null };
  }

  const [[r]] = await ads.search(cid, "SELECT shared_set.resource_name, shared_set.id, shared_set.name FROM shared_set " +
    "WHERE shared_set.type = ACCOUNT_LEVEL_NEGATIVE_KEYWORDS AND shared_set.status = 'ENABLED'", login, 1);
  if (!r) {
    throw new Refused(`Account ${formatId(cid)} has no account-level negative keyword list yet. Create it once in Google Ads ` +
      "(Admin > Account settings > Negative keywords), then this works.");
  }
  return { level, id: String(r["shared_set.id"]), resource: r["shared_set.resource_name"], label: `account-level negative keywords of ${formatId(cid)}`,
    objectType: "account_negative_keyword", affects: "" };
}

const keyOf = (text: string, match: string) => `${text.toLowerCase()} [${match}]`;

/** Negative keywords already there -> resource name */
async function existingNegatives(ads: GoogleAds, cid: string, login: string | null, { level, id }: Target): Promise<Map<string, string>> {
  const table = level === "campaign" ? "campaign_criterion" : level === "ad_group" ? "ad_group_criterion" : "shared_criterion";
  const where = table === "shared_criterion" ? `shared_set.id = ${id} AND shared_criterion.type = KEYWORD`
    : `${level}.id = ${id} AND ${table}.type = KEYWORD AND ${table}.negative = TRUE AND ${table}.status != 'REMOVED'`;
  const [rows] = await ads.search(cid, `SELECT ${table}.resource_name, ${table}.keyword.text, ${table}.keyword.match_type FROM ${table} WHERE ${where}`, login, 20000);
  return new Map(rows.map((r) => [keyOf(r[`${table}.keyword.text`], r[`${table}.keyword.match_type`]), r[`${table}.resource_name`]]));
}

// ---- conflicts with own keywords ----------------------------------------------------

const split = (text: string) => text.split(/\s+/).map((word) => word.replace(/^[+"[\]]+|[+"[\]]+$/g, "").toLowerCase()).filter(Boolean);

/** Rough check: would this negative keyword stop searches that this own keyword is meant for? */
export function wouldBlock(negative: string, match: string, own: string): boolean {
  const [neg, pos] = [split(negative), split(own)];
  if (!neg.length) return false;
  if (match === "BROAD") return neg.every((word) => pos.includes(word));
  const starts = match === "EXACT" ? (neg.length === pos.length ? [0] : []) : pos.map((_, i) => i);
  return starts.some((start) => neg.every((word, i) => pos[start + i] === word));
}

async function conflicts(ads: GoogleAds, cid: string, login: string | null, target: Target, added: Keyword[]): Promise<string[]> {
  if (target.affects === null) return [];
  const [rows] = await ads.search(cid, "SELECT ad_group_criterion.keyword.text, ad_group_criterion.keyword.match_type, " +
    "ad_group.name, campaign.name FROM ad_group_criterion WHERE ad_group_criterion.type = KEYWORD AND ad_group_criterion.negative = FALSE AND " +
    "ad_group_criterion.status = 'ENABLED' AND ad_group.status = 'ENABLED' AND campaign.status = 'ENABLED'" +
    (target.affects && ` AND ${target.affects}`), login, 10000);
  const hits = added.flatMap(({ text, match_type }) => rows.filter((r) => wouldBlock(text, match_type, r["ad_group_criterion.keyword.text"]))
    .map((r) => `Negative '${text}' [${match_type}] would block your active keyword '${r["ad_group_criterion.keyword.text"]}' ` +
      `[${r["ad_group_criterion.keyword.match_type"]}] in ad group '${r["ad_group.name"]}' (campaign '${r["campaign.name"]}').`));
  if (hits.length <= MAX_CONFLICTS_SHOWN) return hits;
  return [...hits.slice(0, MAX_CONFLICTS_SHOWN), `... and ${hits.length - MAX_CONFLICTS_SHOWN} more conflicts.`];
}

// ---- add and remove -------------------------------------------------------------------

export function cleanKeywords(keywords: Keyword[], limit: number): Keyword[] {
  if (!keywords.length) throw new Refused("Give at least one keyword.");
  if (keywords.length > limit) {
    throw new Refused(`${keywords.length} keywords, but this profile allows at most ${limit} per call (max_negative_keywords_per_call). ` +
      "Split them into several calls.");
  }
  const clean = new Map<string, Keyword>();
  for (const keyword of keywords) {
    const text = words(keyword.text);
    const match = String(keyword.match_type ?? "").toUpperCase();
    if (!text) throw new Refused("Empty keyword text.");
    if (/^[["]|[\]"]$/.test(text)) throw new Refused(`'${text}': give the plain text without brackets or quotes and set match_type instead.`);
    if (!["EXACT", "PHRASE", "BROAD"].includes(match)) throw new Refused(`match_type for '${text}' must be EXACT, PHRASE or BROAD.`);
    if (!clean.has(keyOf(text, match))) clean.set(keyOf(text, match), { text, match_type: match });
  }
  return [...clean.values()];
}

const SERVICES: Record<string, Service> = { campaign: "campaignCriteria", ad_group: "adGroupCriteria" };
const listed = (keywords: Keyword[]) => keywords.map((k) => `'${k.text}' [${k.match_type}]`).join(", ");

export async function planNegativeKeywords(ads: GoogleAds, cid: string, login: string | null, action: "add" | "remove", where: NegativeTarget, keywords: Keyword[], limit: number): Promise<Plan> {
  const wanted = cleanKeywords(keywords, limit);
  const target = await resolveTarget(ads, cid, login, where);
  const existing = await existingNegatives(ads, cid, login, target);
  const plan = new Plan(SERVICES[target.level] ?? "sharedCriteria", { partialFailure: true });
  const present = wanted.filter((k) => existing.has(keyOf(k.text, k.match_type)));
  const absent = wanted.filter((k) => !existing.has(keyOf(k.text, k.match_type)));
  const change = ({ text, match_type }: Keyword) => ({ object: `negative keyword '${text}' [${match_type}] on ${target.label}`, field: "negative_keyword",
    object_type: target.objectType, object_id: target.id, name: `${text} [${match_type}]` });

  if (action === "remove") {
    if (absent.length) plan.warnings.push(`Not a negative keyword on ${target.label}, nothing to remove: ${listed(absent)}.`);
    for (const keyword of present) {
      const resource = existing.get(keyOf(keyword.text, keyword.match_type))!;
      plan.add({ remove: resource }, { ...change(keyword), old: "present", new: "removed", resource });
    }
    if (present.length) plan.warnings.push("Searches these negatives blocked can trigger your ads again.");
    return plan;
  }

  if (present.length) plan.warnings.push(`Already negative on ${target.label}, skipped: ${listed(present)}.`);
  const parent = { campaign: { campaign: target.resource, negative: true }, ad_group: { adGroup: target.resource, negative: true } }[target.level] ?? { sharedSet: target.resource };
  for (const keyword of absent) {
    plan.add({ create: { ...parent, keyword: { text: keyword.text, matchType: keyword.match_type } } },
      { ...change(keyword), old: null, new: "added", resource: target.resource });
  }
  if (absent.length) plan.warnings.push(...(await conflicts(ads, cid, login, target, absent)));
  return plan;
}

// ---- lists ------------------------------------------------------------------------------

export async function planNegativeKeywordList(ads: GoogleAds, cid: string, login: string | null, action: string, givenName: string | null, sharedSetId: string | null, campaignId: string | null): Promise<Plan> {
  if (action === "create") {
    const name = words(givenName);
    if (!name) throw new Refused("action 'create' needs a name for the new list.");
    if (length(name) > 255) throw new Refused("The list name is too long (max 255 characters).");
    const [rows] = await ads.search(cid, "SELECT shared_set.name FROM shared_set WHERE shared_set.type = NEGATIVE_KEYWORDS " +
      "AND shared_set.status = 'ENABLED'", login, 10000);
    if (rows.some((r) => r["shared_set.name"].toLowerCase() === name.toLowerCase())) throw new Refused(`A negative keyword list named '${name}' already exists.`);
    const plan = new Plan("sharedSets");
    plan.add({ create: { name, type: "NEGATIVE_KEYWORDS" } }, { object: `negative keyword list '${name}'`, field: "list", old: null, new: "created",
      resource: `customers/${cid}`, object_type: "negative_keyword_list", name });
    plan.warnings.push("The new list is empty and not used by any campaign yet. Add keywords with add_negative_keywords (level " +
      "shared_list) and attach it with action 'attach'.");
    return plan;
  }
  if (action !== "attach" && action !== "detach") throw new Refused("action must be create, attach or detach. Deleting a list is not supported.");

  const setId = needId(sharedSetId, "shared_set_id", action);
  const id = needId(campaignId, "campaign_id", action);
  const [[list]] = await ads.search(cid, "SELECT shared_set.resource_name, shared_set.name, shared_set.type, shared_set.status, " +
    `shared_set.member_count FROM shared_set WHERE shared_set.id = ${setId}`, login, 1);
  if (list?.["shared_set.status"] !== "ENABLED" || list["shared_set.type"] !== "NEGATIVE_KEYWORDS") {
    throw new Refused(`Negative keyword list ${setId} not found (or removed, or not a negative keyword list) in account ${formatId(cid)}.`);
  }
  const [[campaign]] = await ads.search(cid, "SELECT campaign.resource_name, campaign.name, campaign.status, " +
    `campaign.advertising_channel_type FROM campaign WHERE campaign.id = ${id}`, login, 1);
  if (!campaign || campaign["campaign.status"] === "REMOVED") throw campaignNotFound(id, cid);
  return planListLink(ads, cid, login, action, { id: setId, row: list }, { id, row: campaign }, {
    label: `list '${list["shared_set.name"]}' (${setId}) on campaign '${campaign["campaign.name"]}' (${id})`,
    field: "negative_keyword_list", objectType: "campaign_negative_keyword_list",
    attached: `Its ${list["shared_set.member_count"]} negative keywords now apply to this campaign.`,
    detached: "The list stays as it is. Its negatives no longer apply to this campaign.",
  });
}

interface Found { id: string; row: Record<string, any> }

/** Attach a list to a campaign or detach it. Also used for brand lists (pmax.ts). */
export async function planListLink(ads: GoogleAds, cid: string, login: string | null, action: "attach" | "detach", list: Found, campaign: Found,
  texts: { label: string; field: string; objectType: string; attached: string; detached?: string }): Promise<Plan> {
  const [[linked]] = await ads.search(cid, "SELECT campaign_shared_set.resource_name FROM campaign_shared_set WHERE " +
    `campaign.id = ${campaign.id} AND shared_set.id = ${list.id} AND campaign_shared_set.status = 'ENABLED'`, login, 1);
  const plan = new Plan("campaignSharedSets");
  const change = { object: texts.label, field: texts.field, resource: campaign.row["campaign.resource_name"], object_type: texts.objectType,
    object_id: campaign.id, name: `${list.row["shared_set.name"]} (${list.id})` };
  if (action === "attach") {
    if (linked) {
      plan.warnings.push(`The ${texts.label} is already attached.`);
      return plan;
    }
    plan.add({ create: { campaign: campaign.row["campaign.resource_name"], sharedSet: list.row["shared_set.resource_name"] } },
      { ...change, old: "not attached", new: "attached" });
    plan.warnings.push(texts.attached);
    return plan;
  }
  if (!linked) {
    plan.warnings.push(`The ${texts.label} is not attached, nothing to detach.`);
    return plan;
  }
  plan.add({ remove: linked["campaign_shared_set.resource_name"] }, { ...change, old: "attached", new: "detached" });
  if (texts.detached) plan.warnings.push(texts.detached);
  return plan;
}
