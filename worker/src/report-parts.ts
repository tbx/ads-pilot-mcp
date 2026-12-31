// Copyright (C) 2026 Tobias Leingruber
// SPDX-License-Identifier: AGPL-3.0-only
// What the weekly and the monthly report have in common: days, words, numbers and the blocks that look the same.

import { AdsError, type GoogleAds } from "./ads.ts";
import { formatId, Refused } from "./config.ts";
import type { Row } from "./format.ts";
import type { Block, Cell, Lang, Tone } from "./mail.ts";

const MAX_CAMPAIGNS = 15;

// ---- days ---------------------------------------------------------------------------------------------------

export const DAY = 864e5;
export const addDays = (day: string, days: number): string => new Date(Date.parse(day) + days * DAY).toISOString().slice(0, 10);
/** 0 = Monday */
export const weekday = (day: string): number => (new Date(day).getUTCDay() + 6) % 7;
export const mondayOf = (day: string): string => addDays(day, -weekday(day));

export function localTime(now: number, timeZone: string): { day: string; hour: number } {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" })
    .formatToParts(now).map(({ type, value }) => [type, value]));
  return { day: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) };
}

/** ISO 8601: the week belongs to the year its Thursday is in. */
export function weekNumber(monday: string): number {
  const thursday = addDays(monday, 3);
  return 1 + Math.floor((Date.parse(thursday) - Date.parse(`${thursday.slice(0, 4)}-01-01`)) / (7 * DAY));
}

// ---- words and numbers -----------------------------------------------------------------------------------------

export function words(lang: Lang, currency: string) {
  const locale = lang === "de" ? "de-DE" : "en-GB";
  const amount = (digits: number) => new Intl.NumberFormat(locale, { style: "currency", currency, maximumFractionDigits: digits, minimumFractionDigits: digits });
  const date = (options: Intl.DateTimeFormatOptions) => { const f = new Intl.DateTimeFormat(locale, { timeZone: "UTC", ...options }); return (day: string) => f.format(Date.parse(day)); };
  const dayMonth = date({ day: "numeric", month: "long" });
  const count = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });
  const percent = new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 0, signDisplay: "exceptZero" });
  return {
    lang,
    t: (en: string, de: string) => (lang === "de" ? de : en),
    /** Cents only for small amounts, where they matter */
    money: (value: number) => amount(value < 20 && currency !== "JPY" ? 2 : 0).format(value),
    /** Amounts somebody has set: 8 €, but 7,50 € */
    price: (value: number) => amount(Number.isInteger(value) || currency === "JPY" ? 0 : 2).format(value),
    count: (value: number) => count.format(value),
    percent: (now: number, before: number) => percent.format((now - before) / before),
    percentOf: (share: number) => new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 0 }).format(share),
    shortDay: (day: string) => `${date({ weekday: "short" })(day).replace(".", "")} ${date({ day: "2-digit", month: "2-digit" })(day)}`,
    monthOf: date({ month: "long" }),
    longDay: date({ weekday: "long", day: "numeric", month: "long" }),
    fullDate: date({ day: "numeric", month: "long", year: "numeric" }),
    dayMonth,
    /** "1. bis 14. Dezember", or both months if they differ */
    range: (from: string, to: string) => {
      const start = from.slice(0, 7) === to.slice(0, 7) ? Number(from.slice(8)) + (lang === "de" ? "." : "") : dayMonth(from);
      return from === to ? dayMonth(from) : `${start} ${lang === "de" ? "bis" : "to"} ${dayMonth(to)}`;
    },
    quote: (text: string) => (lang === "de" ? `„${text}“` : `"${text}"`),
  };
}
export type Words = ReturnType<typeof words>;

// ---- reading ---------------------------------------------------------------------------------------------------

export interface Account { name: string; currency: string; timeZone: string }
export interface Totals { cost: number; clicks: number; leads: number }

export const between = (from: string, to: string) => `segments.date BETWEEN '${from}' AND '${to}'`;
export const costOf = (row: Row): number => (row["metrics.cost_micros"] ?? 0) / 1e6;
/** Marks rows for calls from ads, see readConversions */
export const CALL = "call from an ad";
/** How many inquiries a row stands for. The rest of its conversions does not count. */
export const leadsIn = (row: Row, leads: string[]): number =>
  row["segments.conversion_action_name"] === CALL ? row["metrics.all_conversions"] : leads.length ? (leads.includes(row["segments.conversion_action_name"]) ? row["metrics.all_conversions"] ?? 0 : 0) : row["metrics.conversions"] ?? 0;
export const sum = <T>(items: T[], value: (item: T) => number) => items.reduce((total, item) => total + value(item), 0);

/** What counts, per person and account */
export interface Counting {
  cid: string; login: string | null;
  /** Names of the conversion actions that count as inquiries. Empty: the primary ones, as in Google Ads */
  leads: string[];
  /** Calls from ads count as inquiries too. Missing: yes */
  calls?: boolean;
  /** Names of the other actions to mention. Missing or empty: all, except clicks around in the Google Maps entry */
  others?: string[];
}
/** kind: what Google itself counts in ads and in Google Maps, e.g. GET_DIRECTIONS */
export interface OtherAction { day: string; campaign: string; action: string; kind: string | null; count: number }

const CALL_CLICKS = "CALLS, CALL_TRACKING, MOBILE_CALL_TRACKING, LOCATION_FORMAT_CALL";

/** Conversions per day and campaign, with calls from ads as rows of their own (CALL), and the actions that are no inquiry.
 *
 * Google knows calls from two places: clicks on the phone number, and conversion actions. The same call is often in both, and each
 * place misses some. So per day and campaign, the higher number of the two counts, never the sum. */
export async function readConversions(ads: GoogleAds, { cid, login, leads, calls, others }: Counting, from: string, to: string): Promise<{ rows: Row[]; others: OtherAction[] }> {
  // Google does not offer these in every account. The report works without them.
  const ifPossible = (query: string) => ads.search(cid, query, login, 10_000).then(([rows]) => rows).catch((error) => { if (error instanceof AdsError) return []; throw error; });
  const [[converted, cut], clicks, actions] = await Promise.all([
    ads.search(cid, "SELECT segments.date, segments.conversion_action_name, campaign.id, campaign.name, metrics.conversions, metrics.all_conversions " +
      `FROM campaign WHERE ${between(from, to)} AND metrics.all_conversions > 0`, login, 50_000),
    calls === false ? [] : ifPossible(`SELECT segments.date, segments.click_type, campaign.id, campaign.name, metrics.clicks FROM campaign WHERE ${between(from, to)} AND segments.click_type IN (${CALL_CLICKS}) AND metrics.clicks > 0`),
    ifPossible("SELECT conversion_action.name, conversion_action.type, conversion_action.category FROM conversion_action WHERE conversion_action.type IN (AD_CALL, GOOGLE_HOSTED)"),
  ]);
  if (cut) throw new AdsError("This account has too many campaigns for a report.");
  const kinds = new Map(actions.map((row) => [row["conversion_action.name"] as string, row["conversion_action.type"] === "AD_CALL" ? "CONTACT" : row["conversion_action.category"] as string]));
  const kindOf = (row: Row) => kinds.get(row["segments.conversion_action_name"]) ?? null;
  const isCall = (row: Row) => calls !== false && kindOf(row) === "CONTACT";

  const found = new Map<string, { row: Row; clicked: number; converted: number }>();
  const callsOf = (row: Row) => {
    const key = `${row["segments.date"]}|${row["campaign.id"]}`;
    if (!found.has(key)) found.set(key, { row, clicked: 0, converted: 0 });
    return found.get(key)!;
  };
  for (const row of clicks) callsOf(row).clicked += row["metrics.clicks"] ?? 0;
  for (const row of converted.filter(isCall)) callsOf(row).converted += row["metrics.all_conversions"] ?? 0;
  const rest = converted.filter((row) => !isCall(row));
  return {
    rows: [...rest, ...[...found.values()].map(({ row, clicked, converted }): Row => ({ "segments.date": row["segments.date"], "campaign.id": row["campaign.id"], "campaign.name": row["campaign.name"],
      "segments.conversion_action_name": CALL, "metrics.all_conversions": Math.max(clicked, converted) }))],
    others: rest.map((row) => ({ day: row["segments.date"], campaign: row["campaign.name"], action: row["segments.conversion_action_name"], kind: kindOf(row), count: (row["metrics.all_conversions"] ?? 0) - leadsIn(row, leads) }))
      .filter(({ action, kind, count }) => count > 0.005 && (others?.length ? others.includes(action) : kind !== "ENGAGEMENT" && kind !== "PAGE_VIEW")),
  };
}

export async function readAccount(ads: GoogleAds, cid: string, login: string | null): Promise<Account> {
  const [[row]] = await ads.search(cid, "SELECT customer.descriptive_name, customer.currency_code, customer.time_zone, customer.manager FROM customer LIMIT 1", login, 1);
  if (!row) throw new AdsError("Google returned no details for this account.");
  if (row["customer.manager"]) throw new Refused("This is a manager account. Reports and warnings work per client account.");
  return { name: row["customer.descriptive_name"] || formatId(cid), currency: row["customer.currency_code"] ?? "EUR", timeZone: row["customer.time_zone"] ?? "UTC" };
}

// ---- blocks ----------------------------------------------------------------------------------------------------

export const per = (cost: number, leads: number): number | null => (leads > 0 ? cost / leads : null);

/** With fewer inquiries than this, a percentage only looks precise: one more or less moves it a lot. */
const MIN_FOR_PERCENT = 10;

/** The four numbers at the top. than: what they are compared with, e.g. "zur Vorwoche", and its name, e.g. "Vorwoche" */
export function figures({ t, money, count, percent }: Words, now: Totals, before: Totals, than: { to: string; name: string }, signUps: { now: number; then: number } | null = null): Block {
  const plain = (value: string) => ({ change: `${than.name}: ${value}`, tone: "muted" as Tone });
  const change = (a: number, b: number, better: "up" | "down" | null): { change: string; than?: string; tone: Tone } => (b > 0 ? {
    change: percent(a, b), than: than.to, tone: !better || Math.abs(a / b - 1) < 0.05 ? "muted" : (a > b) === (better === "up") ? "good" : "bad",
  } : plain(t("none", "keine")));
  const [each, eachBefore] = [per(now.cost, now.leads), per(before.cost, before.leads)];
  const enough = Math.min(now.leads, before.leads) >= MIN_FOR_PERCENT;
  return { type: "figures", items: [
    { label: t("Inquiries", "Anfragen"), value: count(now.leads), ...(enough || !before.leads ? change(now.leads, before.leads, "up") : plain(count(before.leads))) },
    { label: t("Cost per inquiry", "Kosten pro Anfrage"), value: each ? money(each) : "–", ...(!eachBefore ? {} : enough && each ? change(each, eachBefore, "down") : plain(money(eachBefore))) },
    { label: t("Cost", "Kosten"), value: money(now.cost), ...change(now.cost, before.cost, null) },
    { label: t("Clicks", "Klicks"), value: count(now.clicks), ...change(now.clicks, before.clicks, "up") },
    ...(signUps ? [{ label: t("Newsletter sign-ups", "Newsletter-Anmeldungen"), value: count(signUps.now), ...plain(signUps.then ? count(signUps.then) : t("none", "keine")) }] : []),
  ] };
}

export function campaignTable({ t, money, count }: Words, campaigns: ({ name: string } & Totals)[], empty: string): Block[] {
  const rest = campaigns.length - MAX_CAMPAIGNS;
  return [
    { type: "heading", text: t("Campaigns", "Kampagnen") },
    { type: "table", head: [t("Campaign", "Kampagne"), t("Cost", "Kosten"), t("Clicks", "Klicks"), t("Inquiries", "Anfragen")],
      rows: campaigns.slice(0, MAX_CAMPAIGNS).map((c): Cell[] => [{ text: c.name }, { text: money(c.cost) }, { text: count(c.clicks) },
        { text: count(c.leads) }]), empty },
    ...(rest > 0 ? [{ type: "text", muted: true, text: t(`${rest} more campaigns are not listed. The totals include them.`,
      `${rest} weitere Kampagnen sind nicht aufgeführt, in den Summen aber enthalten.`) } as Block] : []),
  ];
}

type Span = [from: string, to: string];
const isNewsletter = ({ action }: OtherAction) => /newsletter/i.test(action);
/** Sums per name, in the time of the report and in the time before */
const perName = (others: OtherAction[], nameOf: (other: OtherAction) => string, [first, last]: Span, [from, to]: Span) =>
  [...Map.groupBy(others, nameOf)].map(([name, list]) => ({
    name, now: sum(list.filter(({ day }) => day >= first && day <= last), (o) => o.count), then: sum(list.filter(({ day }) => day >= from && day <= to), (o) => o.count),
  })).filter(({ now, then }) => now > 0.005 || then > 0.005).sort((a, b) => b.now - a.now || b.then - a.then);

/** Sign-ups for a newsletter: the total for the top of the report, and where they came from. null: there were none */
export function newsletter({ t, count }: Words, others: OtherAction[], now: Span, before: Span, name: string): { total: { now: number; then: number }; blocks: Block[] } | null {
  const campaigns = perName(others.filter(isNewsletter), ({ campaign }) => campaign, now, before);
  if (!campaigns.length) return null;
  return { total: { now: sum(campaigns, (c) => c.now), then: sum(campaigns, (c) => c.then) }, blocks: [
    { type: "heading", text: t("Newsletter sign-ups", "Newsletter-Anmeldungen") },
    { type: "table", head: [t("Campaign", "Kampagne"), t("Count", "Anzahl"), name], rows: campaigns.map((c) => [{ text: c.name }, { text: count(c.now) }, { text: count(c.then), tone: "muted" }]) },
  ] };
}

/** Actions that matter but are no inquiry, against the time before */
export function otherActions({ t, count }: Words, others: OtherAction[], now: Span, before: Span, name: string): Block[] {
  const names: Record<string, string> = {
    GET_DIRECTIONS: t("Directions in Google Maps", "Routen in Google Maps"), CONTACT: t("Calls from ads", "Anrufe über Anzeigen"),
    ENGAGEMENT: t("Other clicks in the Google Maps entry", "Andere Klicks im Google-Maps-Eintrag"), PAGE_VIEW: t("Website visits from Google Maps", "Website-Besuche über Google Maps"),
  };
  const lines = perName(others.filter((other) => !isNewsletter(other)), ({ action, kind }) => names[kind ?? ""] ?? action, now, before);
  if (!lines.length) return [];
  return [{ type: "heading", text: t("Other actions", "Weitere Aktionen") },
    { type: "text", muted: true, text: t("They do not count as inquiries.", "Sie zählen nicht als Anfragen.") },
    { type: "table", head: [t("Action", "Aktion"), t("Count", "Anzahl"), name], rows: lines.map((line) => [{ text: line.name }, { text: count(line.now) }, { text: count(line.then), tone: "muted" }]) }];
}

export const callNote = ({ t }: Words) => t("A tap on the phone number in an ad counts as a call.", "Als Anruf zählt auch ein Tippen auf die Telefonnummer in der Anzeige.");
