// Copyright (C) 2026 Tobias Leingruber
// SPDX-License-Identifier: AGPL-3.0-only
// What was changed in an account, in plain words for clients (monthly.ts).
//
// Two sources: our own change log, and Google's change history for everything done elsewhere (Google Ads itself, other
// tools). Both become the same Change. A change that is in both counts once.

import type { LogEntry } from "./engine.ts";
import { type Row, same } from "./format.ts";
import type { Words } from "./report-parts.ts";
import { currentState, type State } from "./strategy.ts";

/** Where a change belongs, until all are known by the ID of their campaign */
type Place = { id: string } | { name: string } | { adGroup: string } | null;

export interface Change {
  /** In the account's own time: "2026-12-15 20:44:32" */
  at: string;
  place: Place;
  what: What;
  /** Tells apart what is changed several times. The name is shown. */
  key: string; name: string | null;
  /** Things that come and go: ENABLED, PAUSED or null (not there). Values: numbers or a State. Missing: only that something changed */
  from?: unknown; to?: unknown;
  /** Google applied its own recommendation */
  auto?: boolean;
  /** Made through the API, so perhaps by us */
  api?: boolean;
}

// [added, removed, switched on, paused], English and German
const COME_AND_GO = {
  campaign: [["New campaign", "Campaign removed", "Campaign switched on", "Campaign paused"],
    ["Neue Kampagne angelegt", "Kampagne entfernt", "Kampagne eingeschaltet", "Kampagne pausiert"]],
  ad_group: [["Ad groups added", "Ad groups removed", "Ad groups switched on", "Ad groups paused"],
    ["Anzeigengruppen hinzugefügt", "Anzeigengruppen entfernt", "Anzeigengruppen eingeschaltet", "Anzeigengruppen pausiert"]],
  asset_group: [["Asset groups added", "Asset groups removed", "Asset groups switched on", "Asset groups paused"],
    ["Asset-Gruppen hinzugefügt", "Asset-Gruppen entfernt", "Asset-Gruppen eingeschaltet", "Asset-Gruppen pausiert"]],
  ad: [["Ads added", "Ads removed", "Ads switched on", "Ads paused"],
    ["Anzeigen hinzugefügt", "Anzeigen entfernt", "Anzeigen eingeschaltet", "Anzeigen pausiert"]],
  keyword: [["Keywords added", "Keywords removed", "Keywords switched on", "Keywords paused"],
    ["Keywords hinzugefügt", "Keywords entfernt", "Keywords eingeschaltet", "Keywords pausiert"]],
  negative: [["Search terms excluded", "Search terms no longer excluded", "", ""], ["Suchbegriffe ausgeschlossen", "Suchbegriffe nicht mehr ausgeschlossen", "", ""]],
  theme: [["Search themes added", "Search themes removed", "", ""], ["Suchthemen hinzugefügt", "Suchthemen entfernt", "", ""]],
  list: [["Exclusion lists added", "Exclusion lists removed", "", ""], ["Ausschlusslisten hinzugefügt", "Ausschlusslisten entfernt", "", ""]],
} as const;
const TOUCHED = {
  bid: ["Bids adjusted", "Gebote angepasst"],
  adjustment: ["Bids by device or time adjusted", "Gebote nach Gerät oder Uhrzeit angepasst"],
  strategy_details: ["Bid strategy adjusted", "Gebotsstrategie angepasst"],
  location: ["Locations adjusted", "Orte angepasst"],
  language: ["Languages adjusted", "Sprachen angepasst"],
  network: ["Networks adjusted", "Werbenetzwerke angepasst"],
  ad_text: ["Ads revised", "Anzeigen überarbeitet"],
  assets: ["Texts, images or extensions revised", "Texte, Bilder oder Erweiterungen überarbeitet"],
  conversion: ["Conversion tracking changed", "Messung der Conversions geändert"],
  other: ["Other settings changed", "Weitere Einstellungen geändert"],
} as const;
type Thing = keyof typeof COME_AND_GO;
export type What = Thing | keyof typeof TOUCHED | "budget" | "cpa" | "roas" | "strategy";
const isThing = (what: What): what is Thing => what in COME_AND_GO;

// ---- our own log ---------------------------------------------------------------------------------------------------

const NOT_ADS = ["unlock_account", "lock_account", "set_account_limits"];
const GONE = ["removed", "REMOVED", "detached"];
const numberIn = (text: unknown): number | null => { const n = parseFloat(String(text ?? "")); return Number.isFinite(n) && n ? n : null; };
/** Log values such as "added" or "attached" */
const presence = (value: unknown): string | null => (value === null || value === undefined || GONE.includes(String(value)) ? null
  : value === "PAUSED" || (value as Row).status === "PAUSED" ? "PAUSED" : "ENABLED");

const FIELDS: Record<string, What> = {
  campaign: "campaign", ad_group: "ad_group", asset_group: "asset_group", keyword: "keyword", negative_keyword: "negative", search_theme: "theme",
  negative_keyword_list: "list", brand_exclusion_list: "list", list: "list", daily_budget: "budget", target_cpa: "cpa", target_roas: "roas", bidding_strategy: "strategy",
  max_cpc: "bid", bid_modifier: "adjustment", portfolio: "strategy_details", targets: "strategy_details", location_targeting: "location", positive_geo_target_type: "location",
  language_targeting: "language", target_search_network: "network", target_content_network: "network",
};

/** stamp: turns the time of an entry into the account's own time */
export function fromLog(entry: LogEntry, stamp: (time: number) => string): Change | null {
  const { field, object, resource, name } = entry;
  const tool = String(entry.original_tool ?? entry.tool);
  const type = entry.object_type ?? "";
  if (NOT_ADS.includes(tool)) return null;

  let what: What = FIELDS[field] ?? "other";
  if (type === "conversion_action") what = "conversion";
  else if (type === "portfolio_bidding_strategy") what = "strategy_details";
  else if (tool === "update_responsive_search_ad") what = "ad_text";
  else if (tool === "update_asset_group_text_assets") what = "assets";
  else if (field === "status" && isThing(type as What)) what = type as Thing;

  const campaign = /\/campaigns\/(\d+)$|\/campaignCriteria\/(\d+)~/.exec(resource);
  const id = type.startsWith("campaign") && /^\d+$/.test(entry.object_id ?? "") ? entry.object_id! : campaign?.[1] ?? campaign?.[2];
  const named = /campaign '(.+?)'(?:\)|$| \()/.exec(object)?.[1];
  const adGroup = /\/(?:adGroups|adGroupCriteria|adGroupAds)\/(\d+)/.exec(resource)?.[1];
  const place: Place = id ? { id } : adGroup ? { adGroup } : named && type !== "conversion_action" ? { name: named } : null;

  const keyword = /^keyword '(.*)' \[(\w+)\]/.exec(object);
  const shown = keyword ? keyword[1] : what === "negative" ? (name ?? "").replace(/ \[\w+\]$/, "") : what === "list" ? (name ?? "").replace(/ \(\d+\)$/, "") : what === "ad" ? null : name;
  const change: Change = { at: stamp(Date.parse(entry.time)), place, what, key: ["budget", "cpa", "roas", "strategy"].includes(what) ? "" : object, name: shown || null };
  if (isThing(what)) return { ...change, from: presence(entry.old), to: presence(entry.new) };
  if (what === "budget" || what === "cpa" || what === "roas") return { ...change, from: numberIn(entry.old), to: numberIn(entry.new) };
  if (what === "strategy") return { ...change, from: entry.old, to: entry.new };
  return { ...change, from: entry.old ?? null, to: entry.new ?? null };
}

// ---- Google's change history ------------------------------------------------------------------------------------------

export const EVENT_FIELDS = ["change_date_time", "client_type", "change_resource_type", "change_resource_name", "resource_change_operation", "changed_fields", "old_resource", "new_resource"]
  .map((field) => `change_event.${field}`).join(", ") + ", campaign.id";
const BIDDING = /^(biddingStrategy|maximizeConversion|target(Spend|Cpa|Roas|ImpressionShare)|manualC)/;

/** { campaign: { target_cpa: { x: 1 } } } -> "campaign.target_cpa.x": 1 */
const flat = (value: Row, path = ""): Row => Object.assign({}, ...Object.entries(value).map(([key, item]) =>
  item && typeof item === "object" && !Array.isArray(item) ? flat(item, `${path}${key}.`) : { [path + key]: item }));

export function fromEvent(row: Row): Change[] {
  const event = (field: string) => row[`change_event.${field}`];
  const [type, operation, resource]: string[] = [event("change_resource_type"), event("resource_change_operation"), event("change_resource_name")];
  const [old, now] = [flat(event("old_resource") ?? {}), flat(event("new_resource") ?? {})];
  const fields = String(event("changed_fields") ?? "").split(",").map((field) => field.trim());
  const changed = (pattern: RegExp) => fields.some((field) => pattern.test(field));
  const base = { at: String(event("change_date_time")).slice(0, 19), place: row["campaign.id"] ? { id: String(row["campaign.id"]) } : null, key: resource, name: null,
    ...(event("client_type") === "GOOGLE_ADS_RECOMMENDATIONS_SUBSCRIPTION" ? { auto: true } : {}), ...(event("client_type") === "GOOGLE_ADS_API" ? { api: true } : {}) };
  const table = type.toLowerCase();
  const get = (field: string) => now[`${table}.${field}`] ?? old[`${table}.${field}`];
  const touched = (what: What): Change[] => [{ ...base, what }];
  /** Added, removed, or its status changed. Otherwise null */
  const thing = (what: Thing, name: string | null = null): Change[] | null => {
    const change = { ...base, what, name };
    if (operation === "CREATE") return [{ ...change, from: null, to: now[`${table}.status`] === "PAUSED" ? "PAUSED" : "ENABLED" }];
    if (operation === "REMOVE") return [{ ...change, from: old[`${table}.status`] ?? "ENABLED", to: null }];
    return changed(/^status$/) ? [{ ...change, from: presence(old[`${table}.status`]), to: presence(now[`${table}.status`]) }] : null;
  };

  switch (type) {
    case "CAMPAIGN_BUDGET": {
      if (operation !== "UPDATE") return []; // comes with its campaign
      const [before, after] = [old, now].map((r) => r["campaign_budget.amount_micros"]);
      return before && after ? [{ ...base, what: "budget", key: "", from: before / 1e6, to: after / 1e6 }] : touched("other");
    }
    case "CAMPAIGN": {
      const status = thing("campaign");
      if (operation !== "UPDATE") return status ?? [];
      const found = status ?? [];
      if (changed(BIDDING)) {
        const values = { ...base, key: "" };
        const [cpa, roas] = [/target_cpa_micros$/, /target_roas$/].map((pattern) => (r: Row) => Object.entries(r).find(([key]) => pattern.test(key))?.[1]);
        if (old["campaign.bidding_strategy_type"] && now["campaign.bidding_strategy_type"]) found.push({ ...values, what: "strategy", from: currentState(old), to: currentState(now) });
        else if (cpa(old) || cpa(now)) found.push({ ...values, what: "cpa", from: cpa(old) ? cpa(old) / 1e6 : null, to: cpa(now) ? cpa(now) / 1e6 : null });
        else if (roas(old) || roas(now)) found.push({ ...values, what: "roas", from: roas(old) ? roas(old) * 100 : null, to: roas(now) ? roas(now) * 100 : null });
        else found.push({ ...base, what: "strategy_details" });
      }
      if (changed(/^networkSettings/)) found.push(...touched("network"));
      if (changed(/^geoTargetTypeSetting/)) found.push(...touched("location"));
      return found.length ? found : touched("other");
    }
    case "AD_GROUP": return thing("ad_group", get("name") ?? null) ?? touched(changed(/Bid|target/) ? "bid" : "other");
    case "AD_GROUP_CRITERION":
    case "CAMPAIGN_CRITERION": {
      const text = get("keyword.text") ?? null;
      if (text && (type === "CAMPAIGN_CRITERION" || get("negative"))) return thing("negative", text) ?? touched("other");
      if (type === "AD_GROUP_CRITERION") return (text || changed(/^status$/) ? thing("keyword", text) : null) ?? touched(changed(/Bid/) ? "bid" : "other");
      const is = (...names: string[]) => names.includes(get("type"));
      return touched(is("LOCATION", "PROXIMITY", "LOCATION_GROUP") ? "location" : is("LANGUAGE") ? "language" : is("DEVICE", "AD_SCHEDULE") || changed(/^bidModifier/) ? "adjustment" : "other");
    }
    case "AD_GROUP_AD": return thing("ad") ?? touched("ad_text");
    case "AD": return touched("ad_text");
    case "AD_GROUP_BID_MODIFIER": return touched("adjustment");
    default: return touched(type.includes("ASSET") || type.includes("FEED") ? "assets" : "other");
  }
}

/** Google also lists what we did ourselves. We log it right after Google has answered. */
export function withoutOurs(events: Change[], ours: Change[]): Change[] {
  const times = ours.map(({ at }) => Date.parse(`${at}Z`));
  return events.filter(({ api, at }) => !api || !times.some((time) => Math.abs(time - Date.parse(`${at}Z`) - 55_000) <= 65_000));
}

// ---- what is left at the end, in words -----------------------------------------------------------------------------------

/** Several changes of the same thing become one, from the first to the last value. What was taken back disappears. */
export function settle(changes: Change[]): { left: Change[]; undone: number } {
  const groups = Map.groupBy([...changes].sort((a, b) => a.at.localeCompare(b.at)), ({ what, key }) => `${what}|${key}`);
  let undone = 0;
  const left: Change[] = [];
  for (const group of groups.values()) {
    const [first, last] = [group[0], group.at(-1)!];
    if (first.from !== undefined && last.to !== undefined && same(first.from, last.to)) undone += group.length;
    else left.push({ ...last, ...(first.from !== undefined ? { from: first.from } : {}) });
  }
  return { left, undone };
}

const STRATEGIES: Record<string, [string, string]> = {
  MAXIMIZE_CONVERSIONS: ["Maximize conversions", "Conversions maximieren"], MAXIMIZE_CONVERSION_VALUE: ["Maximize conversion value", "Conversion-Wert maximieren"],
  TARGET_SPEND: ["Maximize clicks", "Klicks maximieren"], MANUAL_CPC: ["Manual CPC", "Manueller CPC"], TARGET_IMPRESSION_SHARE: ["Target impression share", "Angestrebter Anteil an Impressionen"],
  TARGET_CPA: ["Target CPA", "Ziel-CPA"], TARGET_ROAS: ["Target ROAS", "Ziel-ROAS"],
};
const MAX_NAMES = 4;

/** One line per kind of change */
export function describeChanges(changes: Change[], { lang, t, price, count, quote }: Words): string[] {
  const pick = <T>([en, de]: readonly [T, T]): T => (lang === "de" ? de : en);
  const strategy = (state: State) => pick(STRATEGIES[state.strategy] ?? [state.strategy, state.strategy]) +
    (state.target_cpa ? t(`, target ${price(state.target_cpa)}`, `, Ziel ${price(state.target_cpa)}`) : "") +
    (state.target_roas_percent ? t(`, target ${count(state.target_roas_percent)}%`, `, Ziel ${count(state.target_roas_percent)} %`) : "");
  const value = ({ from, to }: Change, label: string, show: (value: any) => string) =>
    !to ? t(`${label} removed`, `${label} entfernt`) : from ? t(`${label}: ${show(to)} instead of ${show(from)}`, `${label}: ${show(to)} statt ${show(from)}`) : t(`${label}: ${show(to)} (new)`, `${label}: ${show(to)} (neu)`);
  const label = (change: Change): string => {
    const { what, from, to } = change;
    if (isThing(what)) return pick<readonly string[]>(COME_AND_GO[what])[to === null ? 1 : !from ? 0 : to === "PAUSED" ? 3 : 2] + (what === "campaign" && !from && to === "PAUSED" ? t(", still paused", ", noch pausiert") : "");
    switch (what) {
      case "budget": return value(change, t("Daily budget", "Tagesbudget"), price);
      case "cpa": return value(change, t("Target cost per conversion", "Zielkosten pro Conversion"), price);
      case "roas": return value(change, t("Target ROAS", "Ziel-ROAS"), (percent) => t(`${count(percent)}%`, `${count(percent)} %`));
      case "strategy": return value(change, t("Bid strategy", "Gebotsstrategie"), strategy);
      default: return pick(TOUCHED[what]);
    }
  };
  const lines = Map.groupBy(changes, (change) => label(change) + (change.auto ? t(" (automatically by Google)", " (automatisch durch Google)") : ""));
  return [...lines].map(([line, group]) => {
    if (!isThing(group[0].what) || group[0].what === "campaign") return line;
    const names = [...new Set(group.flatMap(({ name }) => name ?? []))];
    if (!names.length) return `${line}: ${group.length}`;
    const more = group.length - Math.min(names.length, MAX_NAMES);
    return `${line}${group.length > 1 ? ` (${group.length})` : ""}: ${[...names.slice(0, MAX_NAMES).map(quote), ...(more ? [t(`${more} more`, `${more} weitere`)] : [])].join(", ")}`;
  });
}

/** Days with changes, e.g. to compare before and after */
export const daysOf = (changes: Change[]): string[] => [...new Set(changes.map(({ at }) => at.slice(0, 10)))].sort();
