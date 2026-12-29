// Copyright (C) 2026 Tobias Leingruber
// SPDX-License-Identifier: AGPL-3.0-only
// create_search_campaign: a complete Search campaign in one request, so all of it is created or nothing.
//
// What every new campaign has in common (budget, bidding, locations, languages, limits) is here too, see build-pmax.ts.
//
// The campaign always starts PAUSED, there is no argument for that. What is inside (ad groups, keywords, ads) is
// enabled, so enabling the campaign later (set_status) is the one step that starts spending.
// The account's limits count at once, as if the campaign were already running.

import type { GoogleAds } from "./ads.ts";
import { type Profile, Refused } from "./config.ts";
import { type Operation, Plan } from "./engine.ts";
import { length, micros, round, unique, words } from "./format.ts";
import { cleanKeywords, wouldBlock } from "./negatives.ts";
import { checkAllowed, checkValues, describe, standardStrategy, STRATEGIES, type Values } from "./strategy.ts";
import { GEO_LABELS, loadLanguages, resolveLocations } from "./targeting.ts";
import { checkFinalUrl, checkTexts, checkTotalBudget, type Keyword, MAX_ITEMS } from "./writes.ts";

const MAX_AD_GROUPS = 10;
const MAX_PATH = 15;

export interface NewAdGroup {
  name: string; keywords: Keyword[]; final_url: string; headlines: string[]; descriptions: string[];
  path1?: string; path2?: string; max_cpc?: number;
}
/** What every new campaign needs */
export interface Basics {
  name: string; budget: number; politicalAds: boolean; strategy: string; values: Values;
  locations: string[]; excluded: string[]; countryCode: string | null; locationType: string; languages: string[]; negatives: Keyword[];
}
export interface NewCampaign extends Basics { searchPartners: boolean; adGroups: NewAdGroup[] }

/** The checks that need no question to Google. Returns the plan with the warnings about the bid strategy. */
export function startPlan(given: Basics, strategies: string[], profile: Profile): Plan {
  if (!profile.allow_location_changes) {
    throw new Refused("A new campaign needs locations, and this profile does not allow setting them (allow_location_changes: false).");
  }
  checkName(given.name, "name");
  if (!(round(given.budget) > 0)) throw new Refused("daily_budget must be greater than 0.");
  if (!strategies.includes(given.strategy)) throw new Refused(`strategy must be one of: ${strategies.join(", ")}.`);
  checkAllowed(given.strategy, profile);
  return new Plan("googleAds", { critical: checkValues(given.strategy, given.values, profile) });
}

/** Budget, campaign and targeting as operations, and how the user sees them. Negative numbers stand for the IDs that Google gives out. */
export async function planBasics(ads: GoogleAds, cid: string, login: string | null, given: Basics, profile: Profile, plan: Plan) {
  const negatives = given.negatives.length ? cleanKeywords(given.negatives, profile.max_negative_keywords_per_call) : [];
  const [included, excluded] = [given.locations, given.excluded].map((list) => unique(list.map(words).filter(Boolean)));
  if (!included.length) throw new Refused("Give at least one location. Without one, the campaign would show ads worldwide.");
  if (included.length + excluded.length > MAX_ITEMS) throw new Refused(`At most ${MAX_ITEMS} locations per call.`);
  const found = await resolveLocations(ads, cid, login, [...included, ...excluded], given.countryCode);
  const places = (keys: string[]) => [...new Map(keys.map((key) => [found.get(key)!.id, found.get(key)!])).values()];
  const [targets, exclusions] = [places(included), places(excluded)];
  const both = targets.filter((geo) => exclusions.some(({ id }) => id === geo.id));
  if (both.length) throw new Refused(`${both.map((geo) => geo.canonical_name).join(", ")}: either target it or exclude it.`);
  for (const geo of [...targets, ...exclusions]) {
    if (geo.status === "REMOVAL_PLANNED") plan.warnings.push(`Google plans to retire location '${geo.canonical_name}'. Prefer another one.`);
  }
  const wanted = given.languages.map((entry) => entry.trim()).filter(Boolean);
  const language = wanted.length ? await loadLanguages(ads, cid, login) : null;
  const languages = [...new Map(wanted.map((entry) => language!(entry)).map((l) => [l.id, l])).values()];
  const currency = await ads.currency(cid, login);
  const amount = (value: number) => `${value.toFixed(2)} ${currency}`.trim();

  const name = checkName(given.name, "name");
  const budget = round(given.budget);
  const [budgetName, campaign] = [`customers/${cid}/campaignBudgets/-1`, `customers/${cid}/campaigns/-2`];
  const { fields, state } = standardStrategy(given.strategy, given.values);
  const criterion = (content: object): Operation => ({ campaignCriterionOperation: { create: { campaign, ...content } } });
  const place = (geo: { canonical_name: string; type: string; id: string }) => `${geo.canonical_name} (${geo.type}, ${geo.id})`;
  return {
    name, campaign, amount, negatives,
    budgetOperation: { campaignBudgetOperation: { create: { resourceName: budgetName, amountMicros: micros(budget), explicitlyShared: false } } } as Operation,
    campaignFields: {
      resourceName: campaign, name, status: "PAUSED", campaignBudget: budgetName, ...withoutZeros(fields),
      geoTargetTypeSetting: { positiveGeoTargetType: given.locationType },
      containsEuPoliticalAdvertising: given.politicalAds ? "CONTAINS_EU_POLITICAL_ADVERTISING" : "DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING",
    },
    criteria: [
      ...targets.map(({ id }) => criterion({ location: { geoTargetConstant: `geoTargetConstants/${id}` }, negative: false })),
      ...exclusions.map(({ id }) => criterion({ location: { geoTargetConstant: `geoTargetConstants/${id}` }, negative: true })),
      ...languages.map(({ id }) => criterion({ language: { languageConstant: `languageConstants/${id}` } })),
      ...negatives.map(({ text, match_type }) => criterion({ keyword: { text, matchType: match_type }, negative: true })),
    ],
    /** What the user sees and the log keeps */
    settings: {
      status: "PAUSED", daily_budget: amount(budget), bidding: describe(state, currency), locations: targets.map(place),
      ...(exclusions.length ? { excluded_locations: exclusions.map(place) } : {}),
      location_option: GEO_LABELS[given.locationType], languages: languages.length ? languages.map((l) => l.name) : "all languages",
      ...(negatives.length ? { negative_keywords: shown(negatives) } : {}),
      eu_political_ads: given.politicalAds ? "yes" : "no",
    },
    /** Limits and warnings. The new campaign counts as if it were already running. */
    async checkLimits() {
      if (profile.max_daily_budget !== null && budget > profile.max_daily_budget) {
        plan.critical.push(`${amount(budget)} per day is above this account's max_daily_budget of ${profile.max_daily_budget.toFixed(2)}.`);
      }
      await checkTotalBudget(ads, cid, login, plan, profile.max_total_daily_budget, { added: { amount: budget, currency } });
      if (!languages.length) plan.warnings.push("No language given: the campaign targets users of ALL languages.");
      if (given.politicalAds) plan.warnings.push("Declared as EU political advertising: Google does not show such ads in the EU.");
      if (given.strategy.startsWith("MAXIMIZE_CONVERSION")) {
        plan.warnings.push("A new campaign has no conversions to learn from yet. It needs working conversion tracking and may spend unevenly in the first 1 to 2 weeks.");
      }
    },
  };
}

export const CREATED = "The campaign is created and logged. It is PAUSED: no ads and no costs until the user enables it (set_status, or in Google Ads).";
const shown = (list: Keyword[]) => list.map(({ text, match_type }) => `${text} [${match_type}]`);

export async function planSearchCampaign(ads: GoogleAds, cid: string, login: string | null, given: NewCampaign, profile: Profile): Promise<Plan> {
  const plan = startPlan(given, STRATEGIES, profile);
  const groups = checkAdGroups(given.adGroups, given.strategy, profile, plan);
  const { name, campaign, amount, negatives, budgetOperation, campaignFields, criteria, settings, checkLimits } = await planBasics(ads, cid, login, given, profile, plan);
  const groupName = (index: number) => `customers/${cid}/adGroups/${-3 - index}`;
  plan.operations = [
    budgetOperation,
    { campaignOperation: { create: {
      ...campaignFields, advertisingChannelType: "SEARCH",
      networkSettings: { targetGoogleSearch: true, targetSearchNetwork: given.searchPartners, targetContentNetwork: false },
      aiMaxSetting: { enableAiMax: false }, // Google would write own texts and choose other landing pages
    } } },
    ...criteria,
    ...groups.flatMap((group, i): Operation[] => [
      { adGroupOperation: { create: { resourceName: groupName(i), campaign, name: group.name, status: "ENABLED", type: "SEARCH_STANDARD",
        ...(group.max_cpc ? { cpcBidMicros: micros(group.max_cpc) } : {}) } } },
      ...group.keywords.map(({ text, match_type }) => ({
        adGroupCriterionOperation: { create: { adGroup: groupName(i), status: "ENABLED", keyword: { text, matchType: match_type } } } })),
      { adGroupAdOperation: { create: { adGroup: groupName(i), status: "ENABLED", ad: { finalUrls: [group.final_url], responsiveSearchAd: {
        headlines: group.headlines.map((text) => ({ text })), descriptions: group.descriptions.map((text) => ({ text })),
        ...(group.path1 ? { path1: group.path1 } : {}), ...(group.path2 ? { path2: group.path2 } : {}) } } } } },
    ]),
  ];

  plan.changes.push({ object: `new Search campaign '${name}'`, field: "campaign", old: null, resource: campaign, object_type: "campaign", name,
    new: { ...settings, networks: given.searchPartners ? "Google Search and search partners" : "Google Search only" } });
  for (const [i, group] of groups.entries()) {
    plan.changes.push({
      object: `new ad group '${group.name}' in campaign '${name}'`, field: "ad_group", old: null, resource: groupName(i), object_type: "ad_group", name: group.name,
      new: {
        ...(group.max_cpc ? { max_cpc: amount(group.max_cpc) } : {}), keywords: shown(group.keywords), final_url: group.final_url,
        ...(group.path1 ? { display_path: [group.path1, group.path2].filter(Boolean).join("/") } : {}),
        headlines: group.headlines, descriptions: group.descriptions,
      },
    });
  }
  plan.done = CREATED;
  await checkLimits();
  if (given.strategy === "TARGET_SPEND" && !given.values.cpcCeiling) {
    plan.warnings.push("Maximize clicks without cpc_bid_ceiling: Google may pay any price per click within the budget.");
  }
  const seen = new Map<string, string>();
  for (const group of groups) {
    for (const { text, match_type } of group.keywords) {
      const key = `${text.toLowerCase()} [${match_type}]`;
      const other = seen.get(key);
      if (other) plan.warnings.push(`Keyword '${text}' [${match_type}] is in ad group '${other}' and in '${group.name}'. One is enough.`);
      seen.set(key, group.name);
      for (const negative of negatives.filter((n) => wouldBlock(n.text, n.match_type, text))) {
        plan.warnings.push(`Negative '${negative.text}' [${negative.match_type}] would block the keyword '${text}' in ad group '${group.name}'.`);
      }
    }
  }
  return plan;
}

export function checkName(given: string, field: string): string {
  const name = words(given);
  if (!name || length(name) > 255) throw new Refused(`${field} must have 1 to 255 characters.`);
  return name;
}

/** Cleaned ad groups. Adds a critical warning for bids above the account's limit. */
function checkAdGroups(given: NewAdGroup[], strategy: string, profile: Profile, plan: Plan): NewAdGroup[] {
  if (!given.length || given.length > MAX_AD_GROUPS) throw new Refused(`Give between 1 and ${MAX_AD_GROUPS} ad groups.`);
  const groups = given.map((group, i) => {
    const name = checkName(group.name, `ad_groups[${i}].name`);
    return inGroup(name, () => {
      if (!group.keywords.length || group.keywords.length > MAX_ITEMS) throw new Refused(`give between 1 and ${MAX_ITEMS} keywords.`);
      const keywords = cleanKeywords(group.keywords, MAX_ITEMS);
      checkTexts("headlines", group.headlines, "");
      checkTexts("descriptions", group.descriptions, "");
      const final_url = checkFinalUrl(group.final_url);
      const [path1, path2] = [group.path1, group.path2].map((path) => path?.trim() || undefined);
      for (const path of [path1, path2]) if (path && !path.includes("{") && length(path) > MAX_PATH) throw new Refused(`display path '${path}' is longer than ${MAX_PATH} characters.`);
      if (path2 && !path1) throw new Refused("path2 needs path1.");

      const max_cpc = group.max_cpc === undefined ? undefined : round(group.max_cpc);
      if (strategy === "MANUAL_CPC" && max_cpc === undefined) throw new Refused("MANUAL_CPC needs max_cpc in every ad group.");
      if (strategy !== "MANUAL_CPC" && max_cpc !== undefined) throw new Refused("max_cpc only goes with MANUAL_CPC. For other strategies, use cpc_bid_ceiling where it is possible.");
      if (max_cpc !== undefined && !(max_cpc > 0)) throw new Refused("max_cpc must be greater than 0.");
      if (max_cpc !== undefined && profile.max_cpc !== null && max_cpc > profile.max_cpc) {
        plan.critical.push(`Ad group '${name}': max CPC ${max_cpc.toFixed(2)} is above this account's max_cpc of ${profile.max_cpc.toFixed(2)}.`);
      }
      const texts = (list: string[]) => list.map((text) => text.trim());
      return { name, keywords, final_url, headlines: texts(group.headlines), descriptions: texts(group.descriptions), path1, path2, max_cpc };
    });
  });
  if (new Set(groups.map(({ name }) => name.toLowerCase())).size !== groups.length) throw new Refused("Every ad group needs its own name.");
  return groups;
}

/** Errors name the ad group they are about */
export function inGroup<T>(name: string, check: () => T, kind = "Ad group"): T {
  try {
    return check();
  } catch (error) {
    if (error instanceof Refused) error.message = `${kind} '${name}': ${error.message}`;
    throw error;
  }
}

/** On creation, a target or ceiling of 0 would be a value. Not set means none. */
const withoutZeros = (fields: Record<string, object>) => Object.fromEntries(Object.entries(fields)
  .map(([group, content]) => [group, Object.fromEntries(Object.entries(content).filter(([, value]) => typeof value === "boolean" || Number(value) !== 0))]));
