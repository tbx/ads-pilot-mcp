// Copyright (C) 2026 Tobias Leingruber
// SPDX-License-Identifier: AGPL-3.0-only
// Targeting: locations, languages and networks of a campaign.
//
// Locations and the location option are sent as one request, so they change together or not at all. Removing a
// location or language is allowed: it is a targeting change, nothing is deleted from the account.

import type { GoogleAds, GeoTarget } from "./ads.ts";
import { Refused } from "./config.ts";
import { Plan } from "./engine.ts";
import { isNumber, lastId, type Row, words } from "./format.ts";
import { campaignNotFound, MAX_ITEMS } from "./writes.ts";

export const GEO_LABELS: Record<string, string> = {
  PRESENCE: "presence (people in the location)",
  PRESENCE_OR_INTEREST: "presence or interest (people in or interested in the location)",
  SEARCH_INTEREST: "search interest",
};

async function loadCampaign(ads: GoogleAds, cid: string, login: string | null, campaignId: string, extra = ""): Promise<Row> {
  if (!isNumber(campaignId)) throw new Refused("campaign_id must be a number.");
  const [[row]] = await ads.search(cid, "SELECT campaign.resource_name, campaign.name, campaign.status, " +
    `campaign.advertising_channel_type${extra} FROM campaign WHERE campaign.id = ${campaignId}`, login, 1);
  if (!row || row["campaign.status"] === "REMOVED") throw campaignNotFound(campaignId, cid);
  return row;
}
const labelOf = (row: Row) => `campaign '${row["campaign.name"]}' (${row["campaign.advertising_channel_type"]})`;

// ---- locations ------------------------------------------------------------------------

/** Each input (geo target ID or name) -> one location. Ambiguous names are refused. */
export async function resolveLocations(ads: GoogleAds, cid: string, login: string | null, entries: string[], countryCode: string | null): Promise<Map<string, GeoTarget>> {
  const found = new Map<string, GeoTarget>();
  const ids = entries.filter((entry) => isNumber(entry));
  const names = entries.filter((entry) => !isNumber(entry));
  if (ids.length) {
    const g = "geo_target_constant";
    const [rows] = await ads.search(cid, `SELECT ${g}.id, ${g}.name, ${g}.canonical_name, ${g}.target_type, ${g}.status FROM ${g} WHERE ${g}.id IN (${ids.join(", ")})`, login, ids.length);
    for (const r of rows) {
      found.set(String(r[`${g}.id`]), { id: String(r[`${g}.id`]), name: r[`${g}.name`], canonical_name: r[`${g}.canonical_name`], type: r[`${g}.target_type`], status: r[`${g}.status`] });
    }
    const missing = ids.filter((id) => !found.has(id));
    if (missing.length) throw new Refused(`Unknown geo target ID(s): ${missing.join(", ")}.`);
  }
  if (names.length) {
    const suggestions = await ads.suggestGeoTargets(names, countryCode);
    for (const name of names) {
      const candidates = suggestions[name] ?? [];
      if (!candidates.length) throw new Refused(`No location found for '${name}'. Check the spelling or use the geo target ID.`);
      const exact = candidates.filter((c) => [c.name.toLowerCase(), c.canonical_name.toLowerCase()].includes(name.toLowerCase()));
      const match = exact.length === 1 ? exact[0] : candidates.length === 1 ? candidates[0] : null;
      if (!match) {
        const options = (exact.length ? exact : candidates).slice(0, 6).map((c) => `${c.id} = ${c.canonical_name} (${c.type})`).join("; ");
        throw new Refused(`'${name}' is ambiguous. Use one of these IDs, or add country_code: ${options}.`);
      }
      found.set(name, match);
    }
  }
  return found;
}

export interface LocationChange { add: string[]; exclude: string[]; remove: string[]; countryCode: string | null; locationType: string | null }

export async function planLocationTargeting(ads: GoogleAds, cid: string, login: string | null, campaignId: string, given: LocationChange, allowed: boolean): Promise<Plan> {
  if (!allowed) throw new Refused("This profile does not allow location changes (allow_location_changes: false).");
  const [add, exclude, remove] = [given.add, given.exclude, given.remove].map((list) => list.map(words).filter(Boolean));
  const { countryCode, locationType } = given;
  const count = add.length + exclude.length + remove.length;
  if (!count && !locationType) throw new Refused("Give locations to add, exclude or remove, or a location_type.");
  if (count > MAX_ITEMS) throw new Refused(`At most ${MAX_ITEMS} locations per call.`);
  if (locationType && !["PRESENCE", "PRESENCE_OR_INTEREST"].includes(locationType)) throw new Refused("location_type must be PRESENCE or PRESENCE_OR_INTEREST.");

  const row = await loadCampaign(ads, cid, login, campaignId, ", campaign.geo_target_type_setting.positive_geo_target_type");
  const label = labelOf(row);
  const campaign = row["campaign.resource_name"];
  const locations = await resolveLocations(ads, cid, login, [...add, ...exclude, ...remove], countryCode);
  const [rows] = await ads.search(cid, "SELECT campaign_criterion.resource_name, campaign_criterion.type, campaign_criterion.negative, " +
    `campaign_criterion.location.geo_target_constant FROM campaign_criterion WHERE campaign.id = ${campaignId} AND campaign_criterion.type IN ` +
    "(LOCATION, PROXIMITY, LOCATION_GROUP) AND campaign_criterion.status != 'REMOVED'", login, 10000);
  const isLocation = (r: Row) => r["campaign_criterion.type"] === "LOCATION";
  const existing = new Map(rows.filter(isLocation).map((r) => [lastId(r["campaign_criterion.location.geo_target_constant"]),
    { resource: r["campaign_criterion.resource_name"] as string, excluded: Boolean(r["campaign_criterion.negative"]) }]));
  const areas = rows.filter((r) => !isLocation(r) && !r["campaign_criterion.negative"]).length; // radius and location groups
  const targeted = new Set([...existing].filter(([, { excluded }]) => !excluded).map(([id]) => id));
  const before = targeted.size + areas;

  const plan = new Plan("googleAds");
  const describe = (geo: GeoTarget) => `location '${geo.canonical_name}' (${geo.type}, ${geo.id}) in ${label}`;
  const change = (geo: GeoTarget, old: string, value: string, resource: string) => ({ object: describe(geo), field: "location_targeting", old, new: value,
    resource, object_type: "campaign_location", object_id: String(campaignId), name: geo.canonical_name });
  const create = (geo: GeoTarget, negative: boolean) => ({
    campaignCriterionOperation: { create: { campaign, location: { geoTargetConstant: `geoTargetConstants/${geo.id}` }, negative } },
  });

  for (const key of add) {
    const geo = locations.get(key)!;
    const now = existing.get(geo.id);
    if (now?.excluded) throw new Refused(`${describe(geo)} is currently excluded. Remove the exclusion first (remove), then add it in a second call.`);
    if (now) {
      plan.warnings.push(`${describe(geo)} is already targeted, skipped.`);
      continue;
    }
    plan.add(create(geo, false), change(geo, "not targeted", "targeted", campaign));
    targeted.add(geo.id);
  }
  for (const key of exclude) {
    const geo = locations.get(key)!;
    const now = existing.get(geo.id);
    if (now && !now.excluded) throw new Refused(`${describe(geo)} is currently targeted. Remove it first (remove), then exclude it in a second call.`);
    if (now) {
      plan.warnings.push(`${describe(geo)} is already excluded, skipped.`);
      continue;
    }
    plan.add(create(geo, true), change(geo, "not excluded", "excluded", campaign));
  }
  for (const key of remove) {
    const geo = locations.get(key)!;
    const now = existing.get(geo.id);
    if (!now) {
      plan.warnings.push(`${describe(geo)} is neither targeted nor excluded, nothing to remove.`);
      continue;
    }
    plan.add({ campaignCriterionOperation: { remove: now.resource } }, change(geo, now.excluded ? "excluded" : "targeted", "removed", now.resource));
    if (!now.excluded) targeted.delete(geo.id);
  }
  for (const geo of locations.values()) {
    if (geo.status === "REMOVAL_PLANNED") plan.warnings.push(`Google plans to retire ${describe(geo)}. Prefer another location.`);
  }

  const option = row["campaign.geo_target_type_setting.positive_geo_target_type"];
  if (locationType && locationType !== option) {
    plan.add({ campaignOperation: { update: { resourceName: campaign, geoTargetTypeSetting: { positiveGeoTargetType: locationType } }, updateMask: "geoTargetTypeSetting.positiveGeoTargetType" } },
      { object: `location option of ${label}`, field: "positive_geo_target_type", old: GEO_LABELS[option] ?? option, new: GEO_LABELS[locationType],
        resource: campaign, object_type: "campaign_location_option", object_id: String(campaignId), name: row["campaign.name"] });
  }

  if (targeted.size + areas === 0) {
    plan.warnings.unshift(before
      ? `WARNING: after this change ${label} has NO location targeting and shows ads WORLDWIDE. Add at least one location if that is not intended.`
      : `Note: ${label} has no location targeting and shows ads worldwide, also after this change.`);
  }
  return plan;
}

// ---- languages ----------------------------------------------------------------------------

/** Finds a language by ID, code or English name */
export async function loadLanguages(ads: GoogleAds, cid: string, login: string | null): Promise<(entry: string) => { id: string; name: string; code: string }> {
  const l = "language_constant";
  const [languages] = await ads.search(cid, `SELECT ${l}.id, ${l}.code, ${l}.name, ${l}.targetable FROM ${l}`, login, 1000);
  const lookup = new Map(languages.flatMap((r) => ["id", "code", "name"].map((key) => [String(r[`${l}.${key}`]).toLowerCase(), r] as const)));
  return (entry) => {
    const r = lookup.get(entry.toLowerCase());
    if (!r) throw new Refused(`Unknown language '${entry}'. Use an ID (e.g. 1001), a code (e.g. de) or an English name (e.g. German).`);
    if (!r[`${l}.targetable`]) throw new Refused(`Language '${r[`${l}.name`]}' cannot be targeted in Google Ads.`);
    return { id: String(r[`${l}.id`]), name: r[`${l}.name`], code: r[`${l}.code`] };
  };
}

export async function planLanguageTargeting(ads: GoogleAds, cid: string, login: string | null, campaignId: string, givenAdd: string[], givenRemove: string[]): Promise<Plan> {
  const [add, remove] = [givenAdd, givenRemove].map((list) => list.map((entry) => String(entry).trim()).filter(Boolean));
  if (!add.length && !remove.length) throw new Refused("Give languages to add or remove.");
  const row = await loadCampaign(ads, cid, login, campaignId);
  const label = labelOf(row);
  const campaign = row["campaign.resource_name"];

  const find = await loadLanguages(ads, cid, login);
  const resolve = (entry: string) => {
    const { id, name, code } = find(entry);
    return { id, name, text: `language ${name} (${code}, ${id}) in ${label}` };
  };
  const [rows] = await ads.search(cid, "SELECT campaign_criterion.resource_name, campaign_criterion.language.language_constant " +
    `FROM campaign_criterion WHERE campaign.id = ${campaignId} AND campaign_criterion.type = LANGUAGE AND campaign_criterion.status != 'REMOVED'`, login, 1000);
  const existing = new Map(rows.map((r) => [lastId(r["campaign_criterion.language.language_constant"]), r["campaign_criterion.resource_name"] as string]));
  const after = new Set(existing.keys());

  const plan = new Plan("campaignCriteria");
  const change = { field: "language_targeting", object_type: "campaign_language", object_id: String(campaignId) };
  for (const { id, name, text } of add.map(resolve)) {
    if (existing.has(id)) {
      plan.warnings.push(`${text} is already targeted, skipped.`);
      continue;
    }
    plan.add({ create: { campaign, language: { languageConstant: `languageConstants/${id}` } } },
      { ...change, object: text, old: "not targeted", new: "targeted", resource: campaign, name });
    after.add(id);
  }
  for (const { id, name, text } of remove.map(resolve)) {
    const resource = existing.get(id);
    if (!resource) {
      plan.warnings.push(`${text} is not targeted, nothing to remove.`);
      continue;
    }
    plan.add({ remove: resource }, { ...change, object: text, old: "targeted", new: "removed", resource, name });
    after.delete(id);
  }
  if (plan.changes.length && !after.size) {
    plan.warnings.unshift(`WARNING: after this change ${label} has no language targeting and shows ads to users of ALL languages.`);
  }
  return plan;
}

// ---- networks -------------------------------------------------------------------------------

export async function planNetworkSettings(ads: GoogleAds, cid: string, login: string | null, campaignId: string, searchPartners: boolean | null, displayNetwork: boolean | null): Promise<Plan> {
  if (searchPartners === null && displayNetwork === null) throw new Refused("Give search_partners and/or display_network (true or false).");
  const row = await loadCampaign(ads, cid, login, campaignId, ", campaign.network_settings.target_search_network, campaign.network_settings.target_content_network");
  const label = labelOf(row);
  const type = row["campaign.advertising_channel_type"];
  if (type !== "SEARCH") {
    throw new Refused(`${label} is a ${type} campaign. Network settings can only be changed for Search campaigns.` +
      (type === "PERFORMANCE_MAX" ? " Performance Max always uses all Google networks; there is no such setting." : ""));
  }
  const resource = row["campaign.resource_name"];
  const networkSettings: Record<string, boolean> = {};
  const plan = new Plan("campaigns");
  const text = (on: boolean) => (on ? "on" : "off");
  for (const [wanted, field, key, name] of [[searchPartners, "target_search_network", "targetSearchNetwork", "Search partners"],
    [displayNetwork, "target_content_network", "targetContentNetwork", "Display network"]] as const) {
    if (wanted === null) continue;
    const current = Boolean(row[`campaign.network_settings.${field}`]);
    if (current === wanted) {
      plan.warnings.push(`${name} in ${label} is already ${text(wanted)}, skipped.`);
      continue;
    }
    networkSettings[key] = wanted;
    plan.changes.push({ object: `${name} in ${label}`, field, old: text(current), new: text(wanted), resource, object_type: "campaign_network",
      object_id: String(campaignId), name });
    if (wanted && key === "targetContentNetwork") {
      plan.warnings.push("With the Display network on, the Search campaign also shows ads on websites and apps. Watch costs and conversion quality.");
    }
  }
  const mask = Object.keys(networkSettings).map((key) => `networkSettings.${key}`).join(",");
  if (mask) plan.operations.push({ update: { resourceName: resource, networkSettings }, updateMask: mask });
  return plan;
}
