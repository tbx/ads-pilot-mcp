// Copyright (C) 2026 Tobias Leingruber
// SPDX-License-Identifier: AGPL-3.0-only
// revert_change: put the old value of one logged change back.
//
// The inverse change is built with the same functions as the original tools, so it gets the same checks. The current
// value must still equal the logged new value; if someone changed it in the meantime, nothing is reverted and both
// values are shown. Changes that would need a delete are refused with a reason.

import type { GoogleAds } from "./ads.ts";
import { planBiddingTarget, planKeywordBid } from "./bidding.ts";
import { type Profile, Refused } from "./config.ts";
import * as conversions from "./conversions.ts";
import { type LogEntry, Plan } from "./engine.ts";
import { lastId, micros, same, show } from "./format.ts";
import { planNegativeKeywordList, planNegativeKeywords } from "./negatives.ts";
import { planBrandExclusions, planSearchThemes, planTextAssets } from "./pmax.ts";
import * as portfolio from "./portfolio.ts";
import { planBiddingStrategy, revertTo, type State } from "./strategy.ts";
import { GEO_LABELS, planLanguageTargeting, planLocationTargeting, planNetworkSettings } from "./targeting.ts";
import { checkTotalBudget, planDeviceBid, planScheduleBid, planSetStatus, planUpdateRsa } from "./writes.ts";

const NEGATIVE_LEVELS: Record<string, string> = {
  campaign_negative_keyword: "campaign", ad_group_negative_keyword: "ad_group", shared_list_negative_keyword: "shared_list",
  account_negative_keyword: "account",
};
const NOT_REVERTIBLE: Record<string, string> = {
  add_keywords: "Keywords cannot be deleted with ads-pilot. Pause the keyword instead (set_status).",
  create_search_campaign: "Campaigns are never deleted with ads-pilot. Pause the campaign instead (set_status), or remove it in Google Ads.",
  create_performance_max_campaign: "Campaigns are never deleted with ads-pilot. Pause the campaign instead (set_status), or remove it in Google Ads.",
  upload_images: "Images stay in the account. Remove them in Google Ads under Assets.",
  unlock_account: "Use lock_account to lock the account again.",
  lock_account: "Use unlock_account to unlock the account again.",
  set_account_limits: "Use set_account_limits to set the old value again.",
};

function numberIn(text: unknown): number {
  const match = /-?\d+(\.\d+)?/.exec(String(text ?? ""));
  if (!match) throw new Refused(`Cannot read a number from the logged value '${text}'.`);
  return Number(match[0]);
}
const percentIn = (text: string) => (String(text).startsWith("no adjustment") ? 0 : numberIn(text));

const comparable = (value: unknown): unknown =>
  Array.isArray(value) ? value.map((v) => String(v).trim().toLowerCase()) : value === null || value === undefined ? null : String(value).trim().toLowerCase();

/** The value we would change away from must be the logged new value. */
function expectCurrent(plan: Plan, entry: LogEntry): Plan {
  if (!plan.changes.length) {
    throw new Refused(`Nothing to revert: the current value already is the old value ${show(entry.old)}, or the object no longer exists in that form.`);
  }
  const current = plan.changes[0].old;
  if (!same(comparable(current), comparable(entry.new))) {
    throw new Refused(`Not reverted: the value changed since. Logged new value: ${show(entry.new)}. Current value: ${show(current)}. Check in Google ` +
      "Ads and change it by hand if needed.");
  }
  return plan;
}

function expectChange(plan: Plan, what: string): Plan {
  if (!plan.changes.length) throw new Refused(`Nothing to revert: the ${what} is already in its old state.`);
  return plan;
}

/** Reads details out of a log entry. An entry without them cannot be reverted. */
function details(pattern: RegExp, text: string | null, what: string): RegExpExecArray {
  const match = pattern.exec(text ?? "");
  if (!match) throw new Refused(`This ${what} entry lacks the details needed to revert it.`);
  return match;
}

export async function planRevert(ads: GoogleAds, cid: string, login: string | null, tool: string, entry: LogEntry, profile: Profile): Promise<Plan> {
  const { field, old, new: value, resource, object } = entry;
  const id = entry.object_id ?? "";
  if (NOT_REVERTIBLE[tool]) throw new Refused(`This change cannot be reverted cleanly. ${NOT_REVERTIBLE[tool]}`);
  const campaignIn = () => details(/\/(?:campaignCriteria|campaigns)\/(\d+)/, resource, "bid adjustment")[1];

  switch (tool) {
    case "set_status":
      return expectCurrent(await planSetStatus(ads, cid, login, entry.object_type ?? "keyword", [id || lastId(resource)], old, profile.allow_campaign_status_change), entry);

    case "set_campaign_budget": {
      const [[row]] = await ads.search(cid, "SELECT campaign_budget.amount_micros, customer.currency_code FROM campaign_budget " +
        `WHERE campaign_budget.resource_name = '${resource}'`, login, 1);
      if (!row) throw new Refused("The budget no longer exists.");
      const current = `${((row["campaign_budget.amount_micros"] ?? 0) / 1_000_000).toFixed(2)} ${row["customer.currency_code"] ?? ""}`.trim();
      const plan = new Plan("campaignBudgets");
      plan.add({ update: { resourceName: resource, amountMicros: micros(numberIn(old)) }, updateMask: "amountMicros" },
        { object, field, old: current, new: old, resource, object_type: "campaign_budget", object_id: id, name: entry.name ?? "" });
      plan.warnings.push("Revert restores the old budget without the step limit, but it stays a dry run first.");
      if (micros(numberIn(old)) > (row["campaign_budget.amount_micros"] ?? 0)) {
        await checkTotalBudget(ads, cid, login, plan, profile.max_total_daily_budget, { budgets: { [resource]: numberIn(old) } });
      }
      return expectCurrent(plan, entry);
    }

    case "add_negative_keywords":
    case "remove_negative_keywords": {
      const level = NEGATIVE_LEVELS[entry.object_type ?? ""];
      const [, text, match_type] = details(/^(.*) \[(EXACT|PHRASE|BROAD)\]$/, level ? entry.name : null, "negative keyword");
      const target = { level, campaignId: level === "campaign" ? id : null, adGroupId: level === "ad_group" ? id : null, sharedSetId: level === "shared_list" ? id : null };
      const action = tool === "add_negative_keywords" ? "remove" : "add";
      return expectChange(await planNegativeKeywords(ads, cid, login, action, target, [{ text, match_type }], 1), "negative keyword");
    }

    case "manage_negative_keyword_list":
    case "set_brand_exclusions": {
      if (old === null) throw new Refused("Creating a list cannot be reverted: lists are never deleted. Detach it instead.");
      const [, listId] = details(/\((\d+)\)$/, entry.name, "list");
      const action = value === "attached" ? "detach" : "attach";
      return expectCurrent(tool === "set_brand_exclusions"
        ? await planBrandExclusions(ads, cid, login, id, listId, action)
        : await planNegativeKeywordList(ads, cid, login, action, null, listId, id), entry);
    }

    case "set_device_bid_adjustment":
      return expectCurrent(await planDeviceBid(ads, cid, login, campaignIn(), object.split(" ")[0], percentIn(old)), entry);

    case "set_ad_schedule_bid_adjustment": {
      if (old === "no time window yet") {
        throw new Refused("A newly added time window cannot be reverted: removing it would delete it. Remove it in Google Ads or set its adjustment to 0%.");
      }
      const [, day, start, end] = details(/^ad schedule (\w+) (\d{1,2}:\d\d)-(\d{1,2}:\d\d) in/, object, "ad schedule");
      return expectCurrent(await planScheduleBid(ads, cid, login, campaignIn(), [day], start, end, percentIn(old)), entry);
    }

    case "update_responsive_search_ad": {
      const texts = (old ?? []).map((text: string) => text.replace(/ \[pinned [A-Z_0-9]+\]$/, ""));
      const plan = expectCurrent(await planUpdateRsa(ads, cid, login, lastId(resource), field === "final_url" ? (texts[0] ?? null) : null,
        field === "headlines" ? texts : null, field === "descriptions" ? texts : null), entry);
      if (texts.some((text: string, i: number) => text !== old[i])) {
        plan.warnings.push("Pins come back only for texts that are unchanged; check pinning in Google Ads.");
      }
      return plan;
    }

    case "set_location_targeting": {
      const change = { add: [] as string[], exclude: [] as string[], remove: [] as string[], countryCode: null, locationType: null as string | null };
      if (field === "positive_geo_target_type") {
        change.locationType = Object.entries(GEO_LABELS).find(([, label]) => label === old)?.[0] ?? old;
        return expectCurrent(await planLocationTargeting(ads, cid, login, id, change, profile.allow_location_changes), entry);
      }
      const [, geoId] = details(/\([^,]+, (\d+)\) in campaign/, object, "location");
      change[["targeted", "excluded"].includes(value) ? "remove" : old === "targeted" ? "add" : "exclude"] = [geoId];
      return expectChange(await planLocationTargeting(ads, cid, login, id, change, profile.allow_location_changes), "location");
    }

    case "set_language_targeting": {
      const [, languageId] = details(/\(\w+, (\d+)\) in campaign/, object, "language");
      const [add, remove] = value === "targeted" ? [[], [languageId]] : [[languageId], []];
      return expectChange(await planLanguageTargeting(ads, cid, login, id, add, remove), "language");
    }

    case "set_network_settings":
      return expectCurrent(await planNetworkSettings(ads, cid, login, id, field === "target_search_network" ? old === "on" : null,
        field === "target_content_network" ? old === "on" : null), entry);

    case "update_asset_group_text_assets":
      return expectCurrent(await planTextAssets(ads, cid, login, id, {
        headlines: field === "headline" ? old : null, longHeadlines: field === "long_headline" ? old : null,
        descriptions: field === "description" ? old : null, businessName: field === "business_name" ? old[0] : null,
      }), entry);

    case "set_search_themes": {
      const [add, remove] = value === "added" ? [[], [entry.name ?? ""]] : [[entry.name ?? ""], []];
      return expectChange(await planSearchThemes(ads, cid, login, id, add, remove), "search theme");
    }

    case "set_bidding_target":
      return expectCurrent(await planBiddingTarget(ads, cid, login, id, field === "target_cpa" ? numberIn(old) : null,
        field === "target_roas" ? numberIn(old) : null, Infinity, null), entry);

    case "set_bidding_strategy": {
      if (!old?.strategy || !value?.strategy) throw new Refused("This entry lacks the strategy details needed to revert it.");
      const { strategy, values } = revertTo(old as State);
      const plan = await planBiddingStrategy(ads, cid, login, id, strategy, values, profile, [], true);
      if (!plan.changes.length) throw new Refused("Nothing to revert: the campaign already uses the old strategy with the old values.");
      if (!same(plan.changes[0].old, value)) {
        throw new Refused(`Not reverted: the strategy changed since. Logged new state: ${show(value)}. Current state: ${show(plan.changes[0].old)}. ` +
          "Check in Google Ads and change it by hand if needed.");
      }
      if (strategy !== old.strategy) {
        plan.warnings.push(`The old strategy ${old.strategy} comes back as ${strategy} with the same target, which is how Google offers it today.`);
      }
      return plan;
    }

    case "manage_portfolio_bidding_strategy":
      return portfolio.planRevert(ads, cid, login, entry, profile);

    case "set_conversion_action_status":
    case "set_conversion_action_settings":
      return conversions.planRevert(ads, cid, login, tool, entry);

    case "set_keyword_bid":
      if (String(old).startsWith("ad group default")) {
        throw new Refused("The keyword used the ad group default bid before. Clearing a keyword bid is not supported; set a max CPC instead.");
      }
      return expectCurrent(await planKeywordBid(ads, cid, login, entry.object_type === "keyword_bid" ? "keyword" : "ad_group", [id], numberIn(old), null), entry);

    default:
      throw new Refused(`Changes of '${tool}' cannot be reverted automatically.`);
  }
}
