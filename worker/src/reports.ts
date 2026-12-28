// Copyright (C) 2026 Tobias Leingruber
// SPDX-License-Identifier: AGPL-3.0-only
// Reading: account list, field reference and ready-made reports, so Claude does not have to build GAQL every time.

import { type Access, mayChange } from "./access.ts";
import { AdsError, type GoogleAds } from "./ads.ts";
import { formatId, Refused } from "./config.ts";
import { isNumber, lastId, money, round, type Row, unique } from "./format.ts";

export const DATE_RANGES = ["TODAY", "YESTERDAY", "LAST_7_DAYS", "LAST_14_DAYS", "LAST_30_DAYS", "THIS_MONTH", "LAST_MONTH"];
const NETWORK_LABELS: Record<string, string> = {
  SEARCH: "Google Search", SEARCH_PARTNERS: "Search partners", CONTENT: "Display", YOUTUBE: "YouTube", DISCOVER: "Discover", MAPS: "Maps",
  GMAIL: "Gmail", GOOGLE_TV: "Google TV", GOOGLE_OWNED_CHANNELS: "Google owned channels", MIXED: "Mixed (cross-network)",
};
const MAX_ACCOUNTS = 50;

type Report = Record<string, unknown>;

// ---- helpers ----------------------------------------------------------------------------------------

export interface Period { dateRange: string; startDate: string | null; endDate: string | null }

/** GAQL condition for the period, and a readable label */
function periodFilter({ dateRange, startDate, endDate }: Period): { where: string; label: string } {
  if (startDate || endDate) {
    if (!startDate || !endDate) throw new Refused("Give both start_date and end_date (YYYY-MM-DD), or a date_range.");
    for (const date of [startDate, endDate]) {
      const time = /^\d{4}-\d\d-\d\d$/.test(date) ? Date.parse(date) : NaN;
      if (Number.isNaN(time) || new Date(time).toISOString().slice(0, 10) !== date) throw new Refused(`'${date}' is not a date in the form YYYY-MM-DD.`);
    }
    return { where: `segments.date BETWEEN '${startDate}' AND '${endDate}'`, label: `${startDate} to ${endDate}` };
  }
  const range = dateRange.toUpperCase();
  if (!DATE_RANGES.includes(range)) throw new Refused(`date_range must be one of: ${DATE_RANGES.join(", ")}.`);
  return { where: `segments.date DURING ${range}`, label: range };
}

/** " AND campaign.id = 123", or nothing if no campaign is given */
function onlyCampaign(campaignId: string | null): string {
  if (!campaignId?.trim()) return "";
  if (!isNumber(campaignId)) throw new Refused("campaign_id must be a number.");
  return ` AND campaign.id = ${campaignId.trim()}`;
}

const statuses = (includePaused: boolean) => (includePaused ? "('ENABLED', 'PAUSED')" : "('ENABLED')");
const ratio = (a: number, b: number): number | null => (b ? round(a / b) : null);

/** Rows of a query that some accounts or API versions refuse. The report works without them. */
async function searchIfPossible(ads: GoogleAds, cid: string, query: string, login: string | null, maxRows: number): Promise<Row[]> {
  try {
    return (await ads.search(cid, query, login, maxRows))[0];
  } catch (error) {
    if (error instanceof AdsError) return [];
    throw error;
  }
}

/** Adds "metrics.cost" next to "metrics.cost_micros", and so on for every amount in millionths. */
export function addMoney(rows: Row[]): Row[] {
  for (const row of rows) {
    for (const [key, value] of Object.entries(row)) {
      if (key.endsWith("_micros") && typeof value === "number") row[key.slice(0, -"_micros".length)] = round(value / 1_000_000);
    }
  }
  return rows;
}

// ---- accounts ---------------------------------------------------------------------------------------

export async function listAccounts(ads: GoogleAds, access: Access): Promise<Report> {
  const ids = await ads.accessibleCustomerIds();
  const levelOf = await access.lookup();
  const describe = async (cid: string): Promise<Report> => {
    const rights = (id: string) => ({ writable: mayChange(levelOf(id)), access: levelOf(id) });
    const entry: Report = { customer_id: formatId(cid), ...rights(cid) };
    try {
      const [[row]] = await ads.search(cid, "SELECT customer.id, customer.descriptive_name, customer.currency_code, customer.time_zone, " +
        "customer.manager, customer.test_account, customer.status FROM customer LIMIT 1", cid, 1);
      if (!row) return entry;
      for (const [key, field] of [["name", "descriptive_name"], ["currency", "currency_code"], ["time_zone", "time_zone"], ["status", "status"],
        ["manager", "manager"], ["test_account", "test_account"]]) entry[key] = row[`customer.${field}`] ?? null;
    } catch (error) {
      if (!(error instanceof AdsError)) throw error;
      return { ...entry, error: error.message };
    }
    if (!entry.manager) return entry;
    try {
      const [clients] = await ads.search(cid, "SELECT customer_client.id, customer_client.descriptive_name, customer_client.manager, " +
        "customer_client.status, customer_client.currency_code FROM customer_client WHERE customer_client.level = 1", cid, MAX_ACCOUNTS);
      entry.clients = clients.map((c) => ({
        customer_id: formatId(String(c["customer_client.id"])), name: c["customer_client.descriptive_name"] ?? null, manager: c["customer_client.manager"] ?? null,
        status: c["customer_client.status"] ?? null, currency: c["customer_client.currency_code"] ?? null, login_customer_id: formatId(cid),
        ...rights(String(c["customer_client.id"])),
      }));
    } catch (error) {
      if (!(error instanceof AdsError)) throw error;
      entry.clients_error = error.message;
    }
    return entry;
  };
  const accounts: Report[] = [];
  for (const id of ids.slice(0, MAX_ACCOUNTS)) accounts.push(await describe(id));
  return { accounts, truncated: ids.length > MAX_ACCOUNTS };
}

// ---- fields -----------------------------------------------------------------------------------------

export async function describeResource(ads: GoogleAds, given: string, field: string | null): Promise<Report> {
  const resource = given.trim().toLowerCase();
  if (!/^[a-z_]+$/.test(resource)) throw new Refused("resource must be a resource name like 'campaign' or 'search_term_view'.");
  if (field) {
    if (!/^[a-z0-9_.]+$/.test(field)) throw new Refused("field must look like 'segments.ad_network_type'.");
    const [found] = await ads.searchFields("SELECT name, category, data_type, selectable, filterable, sortable, is_repeated, enum_values, " +
      `selectable_with WHERE name = '${field}'`);
    if (!found) throw new Refused(`No field '${field}' in this API version.`);
    return { field: found.name, data_type: found.data_type, filterable: found.filterable, sortable: found.sortable, enum_values: found.enum_values };
  }
  const [main] = await ads.searchFields(`SELECT name, category, selectable_with WHERE name = '${resource}'`);
  if (main?.category !== "RESOURCE") throw new Refused(`'${resource}' is not a resource in this API version.`);
  const attributes = await ads.searchFields("SELECT name, category, data_type, selectable, filterable, sortable, is_repeated, enum_values " +
    `WHERE name LIKE '${resource}.%'`);
  const compatible = [...main.selectable_with].sort();
  return {
    resource,
    fields: attributes.filter((f) => f.selectable).map((f) => ({
      name: f.name, type: f.data_type, filterable: f.filterable, ...(f.enum_values.length ? { enum_values: f.enum_values } : {}),
    })),
    segments: compatible.filter((name) => name.startsWith("segments.")),
    metrics: compatible.filter((name) => name.startsWith("metrics.")),
    attributed_resources: compatible.filter((name) => !name.includes(".")),
    hint: "For the valid values of one segment or field, call describe_resource with field='segments.xyz'.",
  };
}

/** 0 (nothing in common) to 1 (equal), by pairs of neighboring letters */
function similarity(a: string, b: string): number {
  const pairs = (text: string) => new Set([...text.slice(1)].map((c, i) => text[i] + c));
  const [x, y] = [pairs(a), pairs(b)];
  return (2 * [...x].filter((pair) => y.has(pair)).length) / (x.size + y.size);
}

/** Valid fields that look like the unknown ones named in a GAQL error */
export async function fieldHints(ads: GoogleAds, error: string): Promise<string[]> {
  const names = unique([...error.matchAll(/'([a-z_]+\.[a-z0-9_.]+)'/g)].map((match) => match[1])).sort();
  if (!names.length || !/UNRECOGNIZED_FIELD|INVALID_FIELD|unrecognized|not found/i.test(error)) return [];
  const hints: string[] = [];
  for (const name of names) {
    const [resource] = name.split(".");
    let known: string[];
    try {
      known = (await ads.searchFields(`SELECT name WHERE name LIKE '${resource}.%'`)).map((f) => f.name);
    } catch (failed) {
      if (failed instanceof AdsError) continue;
      throw failed;
    }
    const field = (path: string) => path.slice(resource.length + 1); // the common start says nothing about how similar they are
    const close = known.map((path) => ({ path, score: similarity(field(name), field(path)) })).filter(({ score }) => score >= 0.4)
      .sort((a, b) => b.score - a.score).slice(0, 5).map(({ path }) => path);
    if (close.length) hints.push(`'${name}' does not exist in this API version. Similar fields: ${close.join(", ")}.`);
    else if (known.length) hints.push(`'${name}' does not exist in this API version. See describe_resource('${resource}').`);
  }
  return hints;
}

// ---- reports ----------------------------------------------------------------------------------------

const METRICS = "metrics.cost_micros, metrics.clicks, metrics.impressions, metrics.conversions, metrics.conversions_value";

function metricsOf(row: Row) {
  const cost = (row["metrics.cost_micros"] ?? 0) / 1_000_000;
  const conversions = row["metrics.conversions"] ?? 0;
  return {
    cost: round(cost), clicks: row["metrics.clicks"] ?? 0, impressions: row["metrics.impressions"] ?? 0, conversions: round(conversions),
    cost_per_conversion: ratio(cost, conversions), conversion_value: round(row["metrics.conversions_value"] ?? 0),
  };
}

export async function campaignOverview(ads: GoogleAds, cid: string, login: string | null, period: Period, includePaused: boolean): Promise<Report> {
  const { where, label } = periodFilter(period);
  const [rows] = await ads.search(cid, "SELECT campaign.id, campaign.name, campaign.advertising_channel_type, campaign.status, " +
    `campaign.bidding_strategy_type, campaign_budget.amount_micros, ${METRICS} FROM campaign ` +
    `WHERE campaign.status IN ${statuses(includePaused)} AND ${where} ORDER BY metrics.cost_micros DESC`, login, 1000);
  const total = { cost: 0, clicks: 0, impressions: 0, conversions: 0, conversion_value: 0 };
  const campaigns = rows.map((r) => {
    const cost = (r["metrics.cost_micros"] ?? 0) / 1_000_000;
    const value = r["metrics.conversions_value"] ?? 0;
    total.cost += cost;
    total.clicks += r["metrics.clicks"] ?? 0;
    total.impressions += r["metrics.impressions"] ?? 0;
    total.conversions += r["metrics.conversions"] ?? 0;
    total.conversion_value += value;
    return {
      campaign_id: String(r["campaign.id"]), name: r["campaign.name"], type: r["campaign.advertising_channel_type"], status: r["campaign.status"],
      bidding: r["campaign.bidding_strategy_type"], daily_budget: money(r["campaign_budget.amount_micros"]), ...metricsOf(r), roas: ratio(value, cost),
    };
  });
  const [cost, conversions, conversion_value] = [round(total.cost), round(total.conversions), round(total.conversion_value)];
  return { period: label, currency: await ads.currency(cid, login), campaigns,
    total: { ...total, cost, conversions, conversion_value, cost_per_conversion: ratio(cost, conversions) },
    note: "Campaigns without any impressions in the period are not listed." };
}

export interface SearchTermOptions { campaignId: string | null; sortBy: string; minCostWithoutConversion: number | null; limit: number }

export async function searchTermsReport(ads: GoogleAds, cid: string, login: string | null, period: Period, options: SearchTermOptions): Promise<Report> {
  const { where, label } = periodFilter(period);
  const only = onlyCampaign(options.campaignId);
  const sortBy = options.sortBy as "cost" | "conversions" | "clicks";
  if (!["cost", "conversions", "clicks"].includes(sortBy)) throw new Refused("sort_by must be cost, conversions or clicks.");
  const [search] = await ads.search(cid, "SELECT search_term_view.search_term, search_term_view.status, campaign.id, campaign.name, ad_group.name, " +
    `${METRICS} FROM search_term_view WHERE ${where}${only}`, login, 10000);
  const pmax = await searchIfPossible(ads, cid, `SELECT campaign_search_term_view.search_term, campaign.id, campaign.name, ${METRICS} ` +
    `FROM campaign_search_term_view WHERE ${where} AND campaign.advertising_channel_type = PERFORMANCE_MAX${only}`, login, 10000);
  const campaignOf = (r: Row) => ({ campaign: r["campaign.name"], campaign_id: String(r["campaign.id"]) });
  let terms = [
    ...search.map((r) => ({ search_term: r["search_term_view.search_term"], source: "Search", ...campaignOf(r), ad_group: r["ad_group.name"],
      status: r["search_term_view.status"], ...metricsOf(r) })),
    ...pmax.map((r) => ({ search_term: r["campaign_search_term_view.search_term"], source: "Performance Max", ...campaignOf(r), ...metricsOf(r) })),
  ];
  const minimum = options.minCostWithoutConversion;
  if (minimum !== null) terms = terms.filter((t) => t.cost >= minimum && !t.conversions);
  terms.sort((a, b) => b[sortBy] - a[sortBy]);
  const limit = Math.max(1, Math.min(Math.floor(options.limit), 1000));
  return { period: label, currency: await ads.currency(cid, login), count: terms.length, truncated: terms.length > limit, search_terms: terms.slice(0, limit),
    note: "Performance Max search terms come from campaign_search_term_view; Google hides low-volume terms." };
}

export async function pmaxChannelReport(ads: GoogleAds, cid: string, login: string | null, period: Period, campaignId: string | null): Promise<Report> {
  const filter = periodFilter(period);
  const where = `campaign.advertising_channel_type = PERFORMANCE_MAX AND ${filter.where}${onlyCampaign(campaignId)}`;
  const [rows] = await ads.search(cid, `SELECT campaign.id, campaign.name, segments.ad_network_type, ${METRICS} FROM campaign WHERE ${where}`, login, 10000);
  const [byAction] = await ads.search(cid, "SELECT campaign.id, segments.ad_network_type, segments.conversion_action_name, metrics.conversions, " +
    `metrics.conversions_value FROM campaign WHERE ${where}`, login, 10000);
  const formats = await searchIfPossible(ads, cid, "SELECT campaign.id, segments.ad_format_type, metrics.impressions, metrics.cost_micros " +
    `FROM campaign WHERE ${where}`, login, 1000);

  const channelOf = (r: Row): string => NETWORK_LABELS[r["segments.ad_network_type"]] ?? r["segments.ad_network_type"];
  type Channel = ReturnType<typeof metricsOf> & { conversions_by_action: Record<string, number> };
  const campaigns = new Map<string, { campaign_id: string; name: string; channels: Record<string, Channel>; formats: Record<string, object> }>();
  for (const r of rows) {
    const id = String(r["campaign.id"]);
    if (!campaigns.has(id)) campaigns.set(id, { campaign_id: id, name: r["campaign.name"], channels: {}, formats: {} });
    campaigns.get(id)!.channels[channelOf(r)] = { ...metricsOf(r), conversions_by_action: {} };
  }
  for (const r of byAction) {
    const channel = campaigns.get(String(r["campaign.id"]))?.channels[channelOf(r)];
    if (channel && r["metrics.conversions"]) channel.conversions_by_action[r["segments.conversion_action_name"]] = round(r["metrics.conversions"]);
  }
  for (const r of formats) {
    const campaign = campaigns.get(String(r["campaign.id"]));
    if (campaign) campaign.formats[r["segments.ad_format_type"]] = { impressions: r["metrics.impressions"], cost: money(r["metrics.cost_micros"]) };
  }
  return { period: filter.label, currency: await ads.currency(cid, login), campaigns: [...campaigns.values()],
    note: "Channels come from segments.ad_network_type. Google cannot combine it with the ad format in one query, so 'formats' is a separate split " +
      "per campaign; for Performance Max it usually only shows OTHER, i.e. the API gives no split such as local versus text ads." };
}

export async function targetingOverview(ads: GoogleAds, cid: string, login: string | null, campaignId: string | null, includePaused: boolean): Promise<Report> {
  const [campaigns] = await ads.search(cid, "SELECT campaign.id, campaign.name, campaign.status, campaign.advertising_channel_type, " +
    "campaign.geo_target_type_setting.positive_geo_target_type, campaign.network_settings.target_search_network, " +
    `campaign.network_settings.target_content_network FROM campaign WHERE campaign.status IN ${statuses(includePaused)}${onlyCampaign(campaignId)}`, login, 1000);
  if (!campaigns.length) return { campaigns: [], warnings: [] };
  const ids = campaigns.map((c) => c["campaign.id"]).join(", ");
  const [criteria] = await ads.search(cid, "SELECT campaign.id, campaign_criterion.type, campaign_criterion.negative, " +
    "campaign_criterion.location.geo_target_constant, campaign_criterion.language.language_constant FROM campaign_criterion " +
    `WHERE campaign.id IN (${ids}) AND campaign_criterion.type IN (LOCATION, PROXIMITY, LOCATION_GROUP, LANGUAGE) ` +
    "AND campaign_criterion.status != 'REMOVED'", login, 20000);
  const locationId = (r: Row) => lastId(r["campaign_criterion.location.geo_target_constant"] ?? "");
  const geoIds = unique(criteria.map(locationId).filter(Boolean)).sort();
  const geoNames = new Map<string, string>();
  for (let i = 0; i < geoIds.length; i += 500) {
    const chunk = geoIds.slice(i, i + 500);
    const [rows] = await ads.search(cid, "SELECT geo_target_constant.id, geo_target_constant.canonical_name, geo_target_constant.target_type " +
      `FROM geo_target_constant WHERE geo_target_constant.id IN (${chunk.join(", ")})`, login, chunk.length);
    for (const r of rows) geoNames.set(String(r["geo_target_constant.id"]), `${r["geo_target_constant.canonical_name"]} (${r["geo_target_constant.target_type"]})`);
  }
  const [languages] = await ads.search(cid, "SELECT language_constant.id, language_constant.name FROM language_constant", login, 1000);
  const languageNames = new Map(languages.map((r) => [String(r["language_constant.id"]), r["language_constant.name"] as string]));
  const assetSets = await searchIfPossible(ads, cid, "SELECT campaign.id, asset_set.type, asset_set.name FROM campaign_asset_set " +
    `WHERE campaign.id IN (${ids}) AND campaign_asset_set.status = 'ENABLED'`, login, 5000);
  const accountSets = await searchIfPossible(ads, cid, "SELECT asset_set.type, asset_set.name FROM customer_asset_set " +
    "WHERE customer_asset_set.status = 'ENABLED'", login, 500);
  const locationAssets = (rows: Row[]) => rows.filter((r) => r["asset_set.type"]?.includes("LOCATION")).map((r) => `${r["asset_set.name"]} (${r["asset_set.type"]})`);

  const warnings: string[] = [];
  const list = campaigns.map((c) => {
    const id = c["campaign.id"];
    const type = c["campaign.advertising_channel_type"];
    const mine = criteria.filter((r) => r["campaign.id"] === id);
    const ofType = (...types: string[]) => mine.filter((r) => types.includes(r["campaign_criterion.type"]));
    const locations = (negative: boolean) => ofType("LOCATION").filter((r) => Boolean(r["campaign_criterion.negative"]) === negative)
      .map((r) => geoNames.get(locationId(r)) ?? "?");
    const targeted = locations(false);
    const radius = ofType("PROXIMITY", "LOCATION_GROUP").filter((r) => !r["campaign_criterion.negative"]).length;
    const spoken = ofType("LANGUAGE").map((r) => languageNames.get(lastId(r["campaign_criterion.language.language_constant"])) ?? "?");
    const worldwide = !targeted.length && !radius;
    if (worldwide) warnings.push(`Campaign '${c["campaign.name"]}' (${id}) has no location targeting and runs worldwide.`);
    if (!spoken.length) warnings.push(`Campaign '${c["campaign.name"]}' (${id}) targets all languages.`);
    return {
      campaign_id: String(id), name: c["campaign.name"], type, status: c["campaign.status"],
      location_option: c["campaign.geo_target_type_setting.positive_geo_target_type"],
      locations_targeted: targeted, locations_excluded: locations(true), radius_or_location_groups: radius,
      languages: spoken.length ? spoken : ["all languages"],
      networks: type === "SEARCH"
        ? { search_partners: c["campaign.network_settings.target_search_network"], display: c["campaign.network_settings.target_content_network"] }
        : type === "PERFORMANCE_MAX" ? "all Google networks (not configurable)" : null,
      location_assets: locationAssets(assetSets.filter((r) => r["campaign.id"] === id)),
      ...(worldwide ? { warning: "No location targeting: this campaign shows ads WORLDWIDE." } : {}),
    };
  });
  return { campaigns: list, account_location_assets: locationAssets(accountSets), warnings };
}
