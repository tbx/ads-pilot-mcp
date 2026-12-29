// Copyright (C) 2026 Tobias Leingruber
// SPDX-License-Identifier: AGPL-3.0-only
// set_bidding_strategy: switch the standard bid strategy of one campaign, never a portfolio strategy.
//
// Search: all of STRATEGIES. Performance Max: only the two "Maximize conversion" strategies. Old and new state are logged
// as an object, so revert_change can restore the strategy plus its values.

import { AdsError, type GoogleAds } from "./ads.ts";
import { type Profile, Refused } from "./config.ts";
import { type LogEntry, Plan } from "./engine.ts";
import { isNumber, micros, moneyOrNull, round, type Row, same, short } from "./format.ts";
import { campaignNotFound } from "./writes.ts";

export const STRATEGIES = ["MAXIMIZE_CONVERSIONS", "MAXIMIZE_CONVERSION_VALUE", "TARGET_SPEND", "MANUAL_CPC", "TARGET_IMPRESSION_SHARE"];
export const CONVERSION_STRATEGIES = ["MAXIMIZE_CONVERSIONS", "MAXIMIZE_CONVERSION_VALUE"];
export const LOCATIONS = ["ANYWHERE_ON_PAGE", "TOP_OF_PAGE", "ABSOLUTE_TOP_OF_PAGE"];
const LABELS: Record<string, string> = {
  MAXIMIZE_CONVERSIONS: "Maximize conversions", MAXIMIZE_CONVERSION_VALUE: "Maximize conversion value", TARGET_SPEND: "Maximize clicks",
  MANUAL_CPC: "Manual CPC", TARGET_IMPRESSION_SHARE: "Target impression share", TARGET_CPA: "Target CPA", TARGET_ROAS: "Target ROAS",
};
// The start of a changed field that means "bidding changed" in Google's change history.
const BIDDING_FIELDS = ["maximizeConversions", "maximizeConversionValue", "targetSpend", "manualCpc", "targetCpa", "targetRoas",
  "targetImpressionShare", "biddingStrategy", "biddingStrategyType"];
export const MIN_CONVERSIONS = 15;
export const LEARNING_DAYS = 14;

export const READ_FIELDS = ["campaign.maximize_conversions.target_cpa_micros", "campaign.maximize_conversion_value.target_roas",
  "campaign.target_spend.cpc_bid_ceiling_micros", "campaign.target_cpa.target_cpa_micros", "campaign.target_roas.target_roas",
  "campaign.target_impression_share.location", "campaign.target_impression_share.location_fraction_micros",
  "campaign.target_impression_share.cpc_bid_ceiling_micros"];

export interface Values {
  targetCpa: number | null;
  targetRoas: number | null; // in percent
  cpcCeiling: number | null;
  location: string | null;
  share: number | null; // impression share in percent
}
export const NO_VALUES: Values = { targetCpa: null, targetRoas: null, cpcCeiling: null, location: null, share: null };

/** A strategy with its values, as logged and shown. The keys are part of the change log format. */
export interface State {
  strategy: string;
  portfolio?: string;
  portfolio_id?: string | null;
  target_cpa?: number | null;
  target_roas_percent?: number | null;
  cpc_bid_ceiling?: number | null;
  location?: string | null;
  impression_share_percent?: number | null;
}

const percent = (roas: number | null | undefined) => (roas ? round(roas * 100, 1) : null);

export function currentState(row: Row): State {
  const strategy = row["campaign.bidding_strategy_type"];
  const value = (field: string) => row[`campaign.${field}`];
  switch (strategy) {
    case "MAXIMIZE_CONVERSIONS": return { strategy, target_cpa: moneyOrNull(value("maximize_conversions.target_cpa_micros")) };
    case "TARGET_CPA": return { strategy, target_cpa: moneyOrNull(value("target_cpa.target_cpa_micros")) };
    case "MAXIMIZE_CONVERSION_VALUE": return { strategy, target_roas_percent: percent(value("maximize_conversion_value.target_roas")) };
    case "TARGET_ROAS": return { strategy, target_roas_percent: percent(value("target_roas.target_roas")) };
    case "TARGET_SPEND": return { strategy, cpc_bid_ceiling: moneyOrNull(value("target_spend.cpc_bid_ceiling_micros")) };
    case "TARGET_IMPRESSION_SHARE": {
      const fraction = value("target_impression_share.location_fraction_micros");
      return { strategy, location: value("target_impression_share.location"), impression_share_percent: fraction ? round(fraction / 10_000, 1) : null,
        cpc_bid_ceiling: moneyOrNull(value("target_impression_share.cpc_bid_ceiling_micros")) };
    }
    default: return { strategy };
  }
}

/** "Maximize clicks, max. CPC 1.20 EUR" */
export function describe(state: State, currency: string): string {
  const parts = [LABELS[state.strategy] ?? state.strategy];
  if (state.target_cpa) parts.push(`target CPA ${state.target_cpa.toFixed(2)} ${currency}`);
  if (state.target_roas_percent) parts.push(`target ROAS ${short(state.target_roas_percent)}%`);
  if (state.location) parts.push(`${state.impression_share_percent || "?"}% ${state.location}`);
  if (state.cpc_bid_ceiling) parts.push(`max. CPC ${state.cpc_bid_ceiling.toFixed(2)} ${currency}`);
  else if (["TARGET_SPEND", "TARGET_IMPRESSION_SHARE"].includes(state.strategy)) parts.push("no max. CPC");
  return parts.join(", ").trim();
}

const day = (time: number) => new Date(time).toISOString().slice(0, 10);

/** Date of the newest bidding change of this campaign in the last LEARNING_DAYS days, or null */
export async function lastBiddingChange(ads: GoogleAds, cid: string, login: string | null, campaignId: string, logged: LogEntry[]): Promise<string | null> {
  const since = Date.now() - LEARNING_DAYS * 864e5;
  const dates = logged.filter((entry) => ["set_bidding_strategy", "set_bidding_target"].includes(entry.tool) &&
    String(entry.object_id) === String(campaignId) && Date.parse(entry.time) >= since).map((entry) => day(Date.parse(entry.time)));
  let rows: Row[] = [];
  try {
    [rows] = await ads.search(cid, "SELECT change_event.change_date_time, change_event.changed_fields FROM change_event " +
      `WHERE change_event.change_resource_type = 'CAMPAIGN' AND change_event.campaign = 'customers/${cid}/campaigns/${campaignId}' ` +
      `AND change_event.change_date_time >= '${day(since)}' AND change_event.change_date_time <= '${day(Date.now() + 864e5)}' ` +
      "ORDER BY change_event.change_date_time DESC LIMIT 100", login, 100);
  } catch (error) {
    if (!(error instanceof AdsError)) throw error; // the change history is a bonus: never block a change because of it
  }
  for (const row of rows) {
    const fields = String(row["change_event.changed_fields"] ?? "").split(",");
    if (fields.some((field) => BIDDING_FIELDS.includes(field.split(".")[0]))) dates.push(String(row["change_event.change_date_time"]).slice(0, 10));
  }
  return dates.sort().at(-1) ?? null;
}

/** Above zero, or not given */
export function checkPositive(values: Values): void {
  for (const [name, value] of [["target_cpa", values.targetCpa], ["target_roas_percent", values.targetRoas], ["cpc_bid_ceiling", values.cpcCeiling]] as const) {
    if (value !== null && !(value > 0)) throw new Refused(`${name} must be greater than 0.`);
  }
}

/** Only the values that belong to the strategy. Returns a critical warning per profile limit they exceed. */
export function checkValues(strategy: string, values: Values, profile: Profile): string[] {
  const { targetCpa, targetRoas, cpcCeiling, location, share } = values;
  if (targetCpa !== null && !["MAXIMIZE_CONVERSIONS", "TARGET_CPA"].includes(strategy)) throw new Refused("target_cpa only goes with MAXIMIZE_CONVERSIONS.");
  if (targetRoas !== null && !["MAXIMIZE_CONVERSION_VALUE", "TARGET_ROAS"].includes(strategy)) throw new Refused("target_roas_percent only goes with MAXIMIZE_CONVERSION_VALUE.");
  const hasCeiling = ["TARGET_SPEND", "TARGET_IMPRESSION_SHARE"].includes(strategy);
  if (cpcCeiling !== null && !hasCeiling) throw new Refused("cpc_bid_ceiling only goes with TARGET_SPEND or TARGET_IMPRESSION_SHARE.");
  if ((location || share !== null) && strategy !== "TARGET_IMPRESSION_SHARE") {
    throw new Refused("impression_share_location and impression_share_percent only go with TARGET_IMPRESSION_SHARE.");
  }
  checkPositive(values);
  if (strategy === "TARGET_IMPRESSION_SHARE") {
    if (!LOCATIONS.includes(String(location ?? "").toUpperCase())) throw new Refused(`impression_share_location must be one of: ${LOCATIONS.join(", ")}.`);
    if (share === null || !(share > 0 && share <= 100)) throw new Refused("impression_share_percent must be between 1 and 100.");
  }
  return limitWarnings(values, profile, hasCeiling);
}

export function limitWarnings({ targetCpa, cpcCeiling }: Values, profile: Profile, needsCeiling: boolean): string[] {
  const critical = [];
  if (targetCpa !== null && profile.max_target_cpa !== null && targetCpa > profile.max_target_cpa) {
    critical.push(`${targetCpa.toFixed(2)} is above this account's max_target_cpa of ${profile.max_target_cpa.toFixed(2)}.`);
  }
  if (profile.max_cpc === null) return critical;
  if (needsCeiling && cpcCeiling === null) {
    critical.push(`No cpc_bid_ceiling, although this account has a max_cpc (${profile.max_cpc.toFixed(2)}): Google may pay any price per click within the budget.`);
  }
  if (cpcCeiling !== null && cpcCeiling > profile.max_cpc) {
    critical.push(`cpc_bid_ceiling ${cpcCeiling.toFixed(2)} is above this account's max_cpc of ${profile.max_cpc.toFixed(2)}.`);
  }
  return critical;
}

export function checkAllowed(strategy: string, profile: Profile): void {
  if (profile.allowed_bidding_strategies && !profile.allowed_bidding_strategies.includes(strategy)) {
    throw new Refused(`This profile allows only these strategies: ${profile.allowed_bidding_strategies.join(", ")} (allowed_bidding_strategies).`);
  }
}

/** The change of a campaign to a standard strategy (values checked before): fields, their mask and the new state */
export function standardStrategy(strategy: string, values: Values): { fields: Record<string, object>; updateMask: string; state: State } {
  const cpa = values.targetCpa ? round(values.targetCpa) : null;
  const roas = values.targetRoas || null;
  const ceiling = values.cpcCeiling ? round(values.cpcCeiling) : null;
  const build = (group: string, content: Record<string, unknown>, state: Omit<State, "strategy"> = {}) => ({
    fields: { [group]: content }, updateMask: Object.keys(content).map((key) => `${group}.${key}`).join(","), state: { strategy, ...state },
  });
  switch (strategy) {
    case "MAXIMIZE_CONVERSIONS": return build("maximizeConversions", { targetCpaMicros: micros(cpa ?? 0) }, { target_cpa: cpa });
    case "MAXIMIZE_CONVERSION_VALUE":
      return build("maximizeConversionValue", { targetRoas: (roas ?? 0) / 100 }, { target_roas_percent: roas && round(roas, 1) });
    case "TARGET_SPEND": return build("targetSpend", { cpcBidCeilingMicros: micros(ceiling ?? 0) }, { cpc_bid_ceiling: ceiling });
    case "MANUAL_CPC": return build("manualCpc", { enhancedCpcEnabled: false });
    default: {
      const location = String(values.location).toUpperCase();
      const share = values.share!;
      return build("targetImpressionShare", { location, locationFractionMicros: String(Math.round(share * 10_000)), cpcBidCeilingMicros: micros(ceiling ?? 0) },
        { location, impression_share_percent: round(share, 1), cpc_bid_ceiling: ceiling });
    }
  }
}

export async function planBiddingStrategy(ads: GoogleAds, cid: string, login: string | null, campaignId: string, given: string, values: Values, profile: Profile, logged: LogEntry[], isRevert = false): Promise<Plan> {
  const strategy = String(given ?? "").trim().toUpperCase();
  if (!STRATEGIES.includes(strategy)) throw new Refused(`strategy must be one of: ${STRATEGIES.join(", ")}.`);
  checkAllowed(strategy, profile);
  if (!isNumber(campaignId)) throw new Refused("campaign_id must be a number.");
  const [[row]] = await ads.search(cid, "SELECT campaign.resource_name, campaign.name, campaign.status, campaign.advertising_channel_type, " +
    `campaign.bidding_strategy, campaign.bidding_strategy_type, ${READ_FIELDS.join(", ")}, customer.currency_code FROM campaign ` +
    `WHERE campaign.id = ${campaignId}`, login, 1);
  if (!row || row["campaign.status"] === "REMOVED") throw campaignNotFound(campaignId, cid);
  const label = `campaign '${row["campaign.name"]}'`;
  const currency = row["customer.currency_code"] ?? "";
  const channel = row["campaign.advertising_channel_type"];
  if (row["campaign.bidding_strategy"]) {
    throw new Refused(`${label} uses a portfolio bid strategy. To take it out of the portfolio, use manage_portfolio_bidding_strategy with action unassign.`);
  }
  if (channel === "PERFORMANCE_MAX" && !CONVERSION_STRATEGIES.includes(strategy)) {
    throw new Refused(`${label} is Performance Max, which only supports ${CONVERSION_STRATEGIES.join(" and ")}.`);
  }
  if (!["SEARCH", "PERFORMANCE_MAX"].includes(channel)) {
    throw new Refused(`${label} is a ${channel} campaign. ads-pilot switches strategies only for Search and Performance Max campaigns.`);
  }

  const critical = checkValues(strategy, values, profile);
  const { fields, updateMask, state } = standardStrategy(strategy, values);
  const old = currentState(row);
  const plan = new Plan("campaigns", { critical });
  if (same(old, state)) return plan;
  const target = ({ MAXIMIZE_CONVERSIONS: "target_cpa", MAXIMIZE_CONVERSION_VALUE: "target_roas_percent" } as const)[strategy];
  if (old.strategy === strategy && target && old[target] && state[target] && !isRevert) {
    throw new Refused(`${label} already uses ${LABELS[strategy]} with a target. To change the target, use set_bidding_target (it checks the step size).`);
  }
  const resource = row["campaign.resource_name"];
  plan.add({ update: { resourceName: resource, ...fields }, updateMask },
    { object: `bid strategy of ${label}: ${describe(old, currency)} -> ${describe(state, currency)}`, field: "bidding_strategy", old, new: state, resource,
      object_type: "campaign_bidding_strategy", object_id: String(campaignId), name: row["campaign.name"] });

  if (old.strategy === strategy && target) {
    plan.warnings.push("Adding or removing a target changes how smart bidding bids and starts a new learning phase of about 1 to 2 weeks.");
  }
  if (old.strategy !== strategy) {
    plan.warnings.push("Every strategy switch starts a learning phase of about 1 to 2 weeks. Results swing in that time; judge them afterwards.");
    if (CONVERSION_STRATEGIES.includes(strategy)) {
      const [[stats]] = await ads.search(cid, `SELECT metrics.conversions FROM campaign WHERE campaign.id = ${campaignId} AND segments.date DURING LAST_30_DAYS`, login, 1);
      const conversions = round(Number(stats?.["metrics.conversions"] ?? 0), 1);
      plan.warnings.push(`${label} had ${short(conversions)} primary conversions in the last 30 days.` + (conversions < MIN_CONVERSIONS
        ? ` That is under about ${MIN_CONVERSIONS}: smart bidding has little data to learn from and may spend unevenly at first.` : ""));
    }
  }
  if (strategy === "TARGET_SPEND" && !values.cpcCeiling) {
    plan.warnings.push("Maximize clicks without cpc_bid_ceiling: Google may pay any price per click within the budget.");
  }
  if (strategy === "MANUAL_CPC") {
    plan.warnings.push("With manual CPC, the max CPC of ad groups and keywords decides the bids (set_keyword_bid). Check them before confirming.");
  }
  const last = await lastBiddingChange(ads, cid, login, campaignId, logged);
  if (last) {
    plan.warnings.push(`The bidding of ${label} was last changed on ${last}, less than ${LEARNING_DAYS} days ago: the learning phase is probably still running.`);
  }
  return plan;
}

/** What to set to get back to a logged old state */
export function revertTo(old: State): { strategy: string; values: Values } {
  // Google now offers Target CPA and Target ROAS as Maximize conversions (value) with a target.
  const strategy = { TARGET_CPA: "MAXIMIZE_CONVERSIONS", TARGET_ROAS: "MAXIMIZE_CONVERSION_VALUE" }[old.strategy] ?? old.strategy;
  if (!STRATEGIES.includes(strategy)) throw new Refused(`The old strategy ${old.strategy} cannot be set with ads-pilot. Change it in Google Ads.`);
  return { strategy, values: { targetCpa: old.target_cpa ?? null, targetRoas: old.target_roas_percent ?? null, cpcCeiling: old.cpc_bid_ceiling ?? null,
    location: old.location ?? null, share: old.impression_share_percent ?? null } };
}
