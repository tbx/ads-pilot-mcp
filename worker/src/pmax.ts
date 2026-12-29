// Copyright (C) 2026 Tobias Leingruber
// SPDX-License-Identifier: AGPL-3.0-only
// Performance Max: text assets of an asset group, search themes, brand exclusions.
//
// - Text assets: a given list REPLACES the advertiser's texts of that kind. New texts become text assets (or reuse
//   identical ones), texts that are no longer wanted are unlinked. Assets are never deleted, and automatically created
//   ones are left alone. Everything goes in one request.
// - Business name: with brand guidelines on, it belongs to the campaign, otherwise to the asset group.

import type { GoogleAds } from "./ads.ts";
import { formatId, Refused } from "./config.ts";
import { type Operation, Plan } from "./engine.ts";
import { isNumber, length, type Row, unique, words } from "./format.ts";
import { planListLink } from "./negatives.ts";
import { campaignNotFound } from "./writes.ts";

export const TEXT_LIMITS = { // min count, max count, max characters
  HEADLINE: [3, 15, 30],
  LONG_HEADLINE: [1, 5, 90],
  DESCRIPTION: [2, 5, 90],
  BUSINESS_NAME: [1, 1, 25],
} as const;
type Kind = keyof typeof TEXT_LIMITS;
export const MAX_SEARCH_THEMES = 50;

async function loadAssetGroup(ads: GoogleAds, cid: string, login: string | null, id: string): Promise<{ row: Row; label: string }> {
  if (!isNumber(id)) throw new Refused("asset_group_id must be a number.");
  const [[row]] = await ads.search(cid, "SELECT asset_group.resource_name, asset_group.name, asset_group.status, campaign.id, " +
    "campaign.resource_name, campaign.name, campaign.status, campaign.advertising_channel_type, " +
    `campaign.brand_guidelines_enabled FROM asset_group WHERE asset_group.id = ${id}`, login, 1);
  if (!row || [row["asset_group.status"], row["campaign.status"]].includes("REMOVED")) {
    throw new Refused(`Asset group ${id} not found, or it or its campaign is removed, in account ${formatId(cid)}.`);
  }
  if (row["campaign.advertising_channel_type"] !== "PERFORMANCE_MAX") throw new Refused(`Asset group ${id} is not in a Performance Max campaign.`);
  return { row, label: `asset group '${row["asset_group.name"]}' (campaign '${row["campaign.name"]}')` };
}

export function checkTexts(kind: Kind, given: string[], replaces = true): string[] {
  const [low, high, characters] = TEXT_LIMITS[kind];
  const texts = given.map(words);
  const name = kind.toLowerCase();
  if (texts.length < low || texts.length > high) {
    throw new Refused(`${name}: give between ${low} and ${high} texts (got ${texts.length}).${replaces ? ` The list replaces all current advertiser ${name}s.` : ""}`);
  }
  for (const text of texts) {
    if (!text) throw new Refused(`${name}: empty text.`);
    if (length(text) > characters) throw new Refused(`${name}: '${text}' has ${length(text)} characters, the limit is ${characters}.`);
  }
  if (new Set(texts.map((text) => text.toLowerCase())).size !== texts.length) throw new Refused(`${name}: duplicate texts.`);
  return texts;
}

// ---- text assets ---------------------------------------------------------------------------

export interface TextAssets { headlines: string[] | null; longHeadlines: string[] | null; descriptions: string[] | null; businessName: string | null }

export async function planTextAssets(ads: GoogleAds, cid: string, login: string | null, assetGroupId: string, given: TextAssets): Promise<Plan> {
  const wanted = new Map<Kind, string[]>();
  for (const [kind, texts] of [["HEADLINE", given.headlines], ["LONG_HEADLINE", given.longHeadlines], ["DESCRIPTION", given.descriptions],
    ["BUSINESS_NAME", given.businessName === null ? null : [given.businessName]]] as const) {
    if (texts) wanted.set(kind, checkTexts(kind, texts));
  }
  if (!wanted.size) throw new Refused("Give at least one of headlines, long_headlines, descriptions, business_name.");

  const { row: group, label } = await loadAssetGroup(ads, cid, login, assetGroupId);
  const nameOnCampaign = Boolean(group["campaign.brand_guidelines_enabled"]);
  const current = new Map<Kind, { link: string; text: string }[]>([...wanted.keys()].map((kind) => [kind, []]));
  const [rows] = await ads.search(cid, "SELECT asset_group_asset.resource_name, asset_group_asset.field_type, asset.resource_name, " +
    `asset.text_asset.text FROM asset_group_asset WHERE asset_group.id = ${assetGroupId} AND asset_group_asset.status != 'REMOVED' AND ` +
    "asset_group_asset.source = ADVERTISER AND asset_group_asset.field_type IN (HEADLINE, LONG_HEADLINE, DESCRIPTION, BUSINESS_NAME)", login, 500);
  for (const r of rows) {
    const kind = r["asset_group_asset.field_type"] as Kind;
    if (kind === "BUSINESS_NAME" && nameOnCampaign) continue;
    current.get(kind)?.push({ link: r["asset_group_asset.resource_name"], text: r["asset.text_asset.text"] ?? "" });
  }
  if (wanted.has("BUSINESS_NAME") && nameOnCampaign) {
    const [names] = await ads.search(cid, "SELECT campaign.id, campaign_asset.resource_name, asset.resource_name, asset.text_asset.text " +
      `FROM campaign_asset WHERE campaign.id = ${group["campaign.id"]} AND campaign_asset.field_type = BUSINESS_NAME AND ` +
      "campaign_asset.status != 'REMOVED'", login, 5);
    current.set("BUSINESS_NAME", names.map((r) => ({ link: r["campaign_asset.resource_name"], text: r["asset.text_asset.text"] ?? "" })));
  }
  const has = (kind: Kind, text: string) => current.get(kind)!.some((c) => c.text.toLowerCase() === text.toLowerCase());

  // Reuse identical text assets that already exist in the account, create the rest.
  const added = unique([...wanted].flatMap(([kind, texts]) => texts.filter((text) => !has(kind, text)))).sort();
  const reuse = new Map<string, string>();
  if (added.length) {
    const quoted = added.map((text) => `'${text.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`).join(", ");
    const [assets] = await ads.search(cid, `SELECT asset.resource_name, asset.text_asset.text FROM asset WHERE asset.type = TEXT AND asset.text_asset.text IN (${quoted})`, login, 500);
    for (const r of assets) reuse.set(r["asset.text_asset.text"], r["asset.resource_name"]);
  }

  const [creates, links, unlinks]: Operation[][] = [[], [], []];
  const plan = new Plan("googleAds");
  let nextTemporaryId = -1;
  for (const [kind, texts] of wanted) {
    const old = current.get(kind)!;
    const lower = (list: string[]) => list.map((text) => text.toLowerCase());
    if (lower(texts).join("\n") === lower(old.map((c) => c.text)).join("\n")) continue;
    const onCampaign = kind === "BUSINESS_NAME" && nameOnCampaign;
    const operation = onCampaign ? "campaignAssetOperation" : "assetGroupAssetOperation";
    const parent = onCampaign ? { campaign: group["campaign.resource_name"] } : { assetGroup: group["asset_group.resource_name"] };
    for (const text of texts.filter((t) => !has(kind, t))) {
      let asset = reuse.get(text);
      if (!asset) {
        asset = `customers/${cid}/assets/${nextTemporaryId--}`;
        creates.push({ assetOperation: { create: { resourceName: asset, textAsset: { text } } } });
      }
      links.push({ [operation]: { create: { ...parent, asset, fieldType: kind } } });
    }
    for (const c of old) {
      if (!lower(texts).includes(c.text.toLowerCase())) unlinks.push({ [operation]: { remove: c.link } });
    }
    const where = onCampaign ? `campaign '${group["campaign.name"]}' (brand guidelines)` : label;
    plan.changes.push({ object: `${kind.toLowerCase()}s of ${where}`, field: kind.toLowerCase(), old: old.map((c) => c.text), new: texts,
      resource: group["asset_group.resource_name"], object_type: "asset_group_text_assets", object_id: String(assetGroupId), name: group["asset_group.name"] });
  }
  // New assets first, then new links, then unlinks: the counts stay valid inside the one request.
  plan.operations = [...creates, ...links, ...unlinks];
  if (plan.changes.length) {
    plan.warnings.push("Old texts are only unlinked, the assets stay in the account. Automatically created assets are not touched. " +
      "Google reviews new texts before they show.");
  }
  return plan;
}

// ---- search themes ----------------------------------------------------------------------------

export async function planSearchThemes(ads: GoogleAds, cid: string, login: string | null, assetGroupId: string, givenAdd: string[], givenRemove: string[]): Promise<Plan> {
  const [add, remove] = [givenAdd, givenRemove].map((list) => list.map(words).filter(Boolean));
  if (!add.length && !remove.length) throw new Refused("Give search themes to add or remove.");
  if (add.length + remove.length > MAX_SEARCH_THEMES) throw new Refused(`At most ${MAX_SEARCH_THEMES} search themes per call.`);
  const { row: group, label } = await loadAssetGroup(ads, cid, login, assetGroupId);
  const [rows] = await ads.search(cid, "SELECT asset_group_signal.resource_name, asset_group_signal.search_theme.text FROM " +
    `asset_group_signal WHERE asset_group.id = ${assetGroupId}`, login, 1000);
  const existing = new Map(rows.filter((r) => r["asset_group_signal.search_theme.text"])
    .map((r) => [r["asset_group_signal.search_theme.text"].toLowerCase(), r["asset_group_signal.resource_name"]]));

  const plan = new Plan("assetGroupSignals", { partialFailure: true });
  const change = (text: string) => ({ object: `search theme '${text}' in ${label}`, field: "search_theme", object_type: "asset_group_search_theme",
    object_id: String(assetGroupId), name: text });
  const assetGroup = group["asset_group.resource_name"];
  let after = existing.size;
  for (const text of unique(add)) {
    if (existing.has(text.toLowerCase())) {
      plan.warnings.push(`Search theme '${text}' already in ${label}, skipped.`);
      continue;
    }
    plan.add({ create: { assetGroup, searchTheme: { text } } }, { ...change(text), old: null, new: "added", resource: assetGroup });
    after++;
  }
  for (const text of unique(remove)) {
    const resource = existing.get(text.toLowerCase());
    if (!resource) {
      plan.warnings.push(`Search theme '${text}' is not in ${label}, nothing to remove.`);
      continue;
    }
    plan.add({ remove: resource }, { ...change(text), old: "present", new: "removed", resource });
    after--;
  }
  if (after > MAX_SEARCH_THEMES) {
    plan.warnings.push(`${label} would have ${after} search themes; Google allows ${MAX_SEARCH_THEMES} per asset group, so some additions will fail.`);
  }
  return plan;
}

// ---- brand exclusions ----------------------------------------------------------------------------

export async function planBrandExclusions(ads: GoogleAds, cid: string, login: string | null, campaignId: string, sharedSetId: string, action: string): Promise<Plan> {
  if (action !== "attach" && action !== "detach") throw new Refused("action must be attach or detach.");
  if (!isNumber(campaignId)) throw new Refused("campaign_id must be a number.");
  if (!isNumber(sharedSetId)) throw new Refused("shared_set_id must be a number.");
  const [[list]] = await ads.search(cid, "SELECT shared_set.resource_name, shared_set.name, shared_set.type, shared_set.status, " +
    `shared_set.member_count FROM shared_set WHERE shared_set.id = ${sharedSetId}`, login, 1);
  if (list?.["shared_set.status"] !== "ENABLED" || list["shared_set.type"] !== "BRANDS") {
    throw new Refused(`Brand list ${sharedSetId} not found (or removed, or not a brand list) in account ${formatId(cid)}. Brand lists are ` +
      "created in Google Ads under Tools > Shared library > Brand lists.");
  }
  const [[campaign]] = await ads.search(cid, "SELECT campaign.resource_name, campaign.name, campaign.status, " +
    `campaign.advertising_channel_type FROM campaign WHERE campaign.id = ${campaignId}`, login, 1);
  if (!campaign || campaign["campaign.status"] === "REMOVED") throw campaignNotFound(campaignId, cid);
  if (campaign["campaign.advertising_channel_type"] !== "PERFORMANCE_MAX") {
    throw new Refused(`Campaign '${campaign["campaign.name"]}' is a ${campaign["campaign.advertising_channel_type"]} campaign. This tool ` +
      "handles brand exclusions of Performance Max campaigns.");
  }
  return planListLink(ads, cid, login, action, { id: String(sharedSetId), row: list }, { id: String(campaignId), row: campaign }, {
    label: `brand list '${list["shared_set.name"]}' (${sharedSetId}) on campaign '${campaign["campaign.name"]}' (${campaignId})`,
    field: "brand_exclusion_list", objectType: "campaign_brand_exclusion",
    attached: `Ads of this campaign no longer show for searches about the ${list["shared_set.member_count"]} brands in the list.`,
  });
}
