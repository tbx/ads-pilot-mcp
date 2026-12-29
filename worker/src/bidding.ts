// Copyright (C) 2026 Tobias Leingruber
// SPDX-License-Identifier: AGPL-3.0-only
// Bids: target CPA / target ROAS of a campaign, max CPC of keywords and ad groups.
//
// - set_bidding_target changes only the target of a strategy the campaign already uses. It never switches strategies
//   and refuses portfolio (shared) strategies.
// - set_keyword_bid sets max CPC only where bids are manual.

import type { GoogleAds } from "./ads.ts";
import { Refused } from "./config.ts";
import { Plan } from "./engine.ts";
import { isNumber, lastId, micros, money, quote, round, short, signed } from "./format.ts";
import { campaignNotFound, checkIds, findAll, MAX_ITEMS } from "./writes.ts";

// strategy -> field with its target, in GAQL and in the request
const CPA_FIELDS: Record<string, [string, string]> = {
  TARGET_CPA: ["target_cpa.target_cpa_micros", "targetCpa"],
  MAXIMIZE_CONVERSIONS: ["maximize_conversions.target_cpa_micros", "maximizeConversions"],
};
const ROAS_FIELDS: Record<string, [string, string]> = {
  TARGET_ROAS: ["target_roas.target_roas", "targetRoas"],
  MAXIMIZE_CONVERSION_VALUE: ["maximize_conversion_value.target_roas", "maximizeConversionValue"],
};

export async function planBiddingTarget(ads: GoogleAds, cid: string, login: string | null, campaignId: string, targetCpa: number | null, targetRoas: number | null, maxChange: number, maxTargetCpa: number | null): Promise<Plan> {
  if ((targetCpa === null) === (targetRoas === null)) {
    throw new Refused("Give exactly one of target_cpa (in account currency) or target_roas_percent (e.g. 400).");
  }
  if (!isNumber(campaignId)) throw new Refused("campaign_id must be a number.");
  const fields = [...Object.values(CPA_FIELDS), ...Object.values(ROAS_FIELDS)].map(([field]) => `campaign.${field}`).join(", ");
  const [[row]] = await ads.search(cid, "SELECT campaign.resource_name, campaign.name, campaign.status, campaign.bidding_strategy, " +
    `campaign.bidding_strategy_type, ${fields}, customer.currency_code FROM campaign WHERE campaign.id = ${campaignId}`, login, 1);
  if (!row || row["campaign.status"] === "REMOVED") throw campaignNotFound(campaignId, cid);
  const label = `campaign '${row["campaign.name"]}'`;
  const strategy = row["campaign.bidding_strategy_type"];
  const currency = row["customer.currency_code"] ?? "";
  if (row["campaign.bidding_strategy"]) {
    throw new Refused(`${label} uses a portfolio bid strategy shared by several campaigns. Change its targets with ` +
      "manage_portfolio_bidding_strategy (action update); that shows every campaign it affects.");
  }

  const isCpa = targetCpa !== null;
  const name = isCpa ? "target CPA" : "target ROAS";
  const found = (isCpa ? CPA_FIELDS : ROAS_FIELDS)[strategy];
  if (!found) throw new Refused(`${label} uses ${strategy}, not a ${name} strategy. ads-pilot changes targets only, it does not switch bid strategies.`);
  const [field, group] = found;
  const old = isCpa ? money(row[`campaign.${field}`]) : round((row[`campaign.${field}`] ?? 0) * 100, 1);
  if (old <= 0) {
    throw new Refused(`${label} uses ${strategy} without a ${name}. Setting one changes how the campaign bids, which is a strategy change ` +
      "and not part of this tool.");
  }
  const value = isCpa ? round(targetCpa) : round(targetRoas!, 1);
  if (!(value > 0)) throw new Refused(`${isCpa ? "target_cpa" : "target_roas_percent"} must be greater than 0.`);
  const text = (n: number) => (isCpa ? `${n.toFixed(2)} ${currency}`.trim() : `${short(n)}%`);

  const plan = new Plan("campaigns");
  if (old === value) return plan;
  const change = ((value - old) / old) * 100;
  if (isCpa && maxTargetCpa !== null && value > maxTargetCpa) {
    plan.critical.push(`${value.toFixed(2)} is above this account's max_target_cpa of ${maxTargetCpa.toFixed(2)}.`);
  }
  if (Math.abs(change) > maxChange) {
    plan.critical.push(`From ${text(old)} to ${text(value)} is a change of ${signed(change)}%, more than the ${maxChange.toFixed(0)}% per step ` +
      "in this account (max_target_change_percent).");
  }
  const resource = row["campaign.resource_name"];
  const target = isCpa ? { targetCpaMicros: micros(value) } : { targetRoas: value / 100 };
  plan.add({ update: { resourceName: resource, [group]: target }, updateMask: `${group}.${Object.keys(target)[0]}` },
    { object: `${name} of ${label} (${strategy})`, field: isCpa ? "target_cpa" : "target_roas", old: text(old), new: text(value), resource,
      object_type: "campaign_bidding_target", object_id: String(campaignId), name: row["campaign.name"] });
  plan.warnings.push("Smart bidding needs some days to adjust after a target change; judge results after 1-2 weeks.");
  return plan;
}

export async function planKeywordBid(ads: GoogleAds, cid: string, login: string | null, type: string, given: string[], maxCpc: number, limit: number | null): Promise<Plan> {
  if (type !== "keyword" && type !== "ad_group") throw new Refused("object_type must be keyword or ad_group.");
  const isKeyword = type === "keyword";
  const ids = isKeyword ? checkIds(given, /^\d+~\d+$/, "adGroupId~criterionId") : checkIds(given, /^\d+$/, "adGroupId");
  const value = round(maxCpc);
  if (!(value > 0)) throw new Refused("max_cpc must be greater than 0.");

  const table = isKeyword ? "ad_group_criterion" : "ad_group";
  const service = isKeyword ? "adGroupCriteria" : "adGroups";
  const extra = isKeyword ? "ad_group_criterion.keyword.text, ad_group_criterion.keyword.match_type, ad_group_criterion.negative, " +
    "ad_group_criterion.cpc_bid_micros, ad_group.cpc_bid_micros, " : "ad_group.cpc_bid_micros, ";
  const names = ids.map((id) => `customers/${cid}/${service}/${id}`);
  const [rows] = await ads.search(cid, `SELECT ${table}.resource_name, ${table}.status, ${extra}ad_group.name, campaign.name, ` +
    "campaign.status, campaign.bidding_strategy_type, customer.currency_code " +
    `FROM ${table} WHERE ${table}.resource_name IN (${quote(names)})`, login, MAX_ITEMS);
  const found = findAll(rows, `${table}.resource_name`, names, cid);

  const plan = new Plan(service, { partialFailure: true });
  if (limit !== null && value > limit) plan.critical.push(`${value.toFixed(2)} is above this account's max_cpc of ${limit.toFixed(2)}.`);
  for (const resource of names) {
    const r = found.get(resource)!;
    const currency = r["customer.currency_code"] ?? "";
    if (r["campaign.bidding_strategy_type"] !== "MANUAL_CPC") {
      throw new Refused(`Campaign '${r["campaign.name"]}' uses ${r["campaign.bidding_strategy_type"]}. Max CPC can only be set with manual CPC bidding.`);
    }
    if (r[`${table}.status`] === "REMOVED" || r["campaign.status"] === "REMOVED") throw new Refused(`${lastId(resource)} is removed and cannot be changed.`);
    if (isKeyword && r["ad_group_criterion.negative"]) throw new Refused(`${lastId(resource)} is a negative keyword, it has no bid.`);
    const label = isKeyword
      ? `keyword '${r["ad_group_criterion.keyword.text"]}' [${r["ad_group_criterion.keyword.match_type"]}] in ad group '${r["ad_group.name"]}'`
      : `ad group '${r["ad_group.name"]}' (campaign '${r["campaign.name"]}')`;
    const groupBid = money(r["ad_group.cpc_bid_micros"]);
    const own = isKeyword ? money(r["ad_group_criterion.cpc_bid_micros"]) : groupBid;
    if (own === value) {
      plan.warnings.push(`${label} already has max CPC ${value.toFixed(2)}, skipped.`);
      continue;
    }
    const reference = own || groupBid;
    if (limit === null && reference && value > 2 * reference) plan.critical.push(`${label}: ${value.toFixed(2)} is more than double the current ${reference.toFixed(2)}.`);
    const old = isKeyword && !own ? `ad group default (${groupBid.toFixed(2)} ${currency})` : `${own.toFixed(2)} ${currency}`.trim();
    plan.add({ update: { resourceName: resource, cpcBidMicros: micros(value) }, updateMask: "cpcBidMicros" },
      { object: label, field: "max_cpc", old, new: `${value.toFixed(2)} ${currency}`.trim(), resource, object_type: `${type}_bid`,
        object_id: lastId(resource), name: r[isKeyword ? "ad_group_criterion.keyword.text" : "ad_group.name"] });
  }
  return plan;
}
