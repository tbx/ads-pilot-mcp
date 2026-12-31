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
/** How many inquiries a row stands for. The rest of its conversions does not count. */
export const leadsIn = (row: Row, leads: string[]): number =>
  leads.length ? (leads.includes(row["segments.conversion_action_name"]) ? row["metrics.all_conversions"] ?? 0 : 0) : row["metrics.conversions"] ?? 0;
export const sum = <T>(items: T[], value: (item: T) => number) => items.reduce((total, item) => total + value(item), 0);

export async function readAccount(ads: GoogleAds, cid: string, login: string | null): Promise<Account> {
  const [[row]] = await ads.search(cid, "SELECT customer.descriptive_name, customer.currency_code, customer.time_zone, customer.manager FROM customer LIMIT 1", login, 1);
  if (!row) throw new AdsError("Google returned no details for this account.");
  if (row["customer.manager"]) throw new Refused("This is a manager account. Reports and warnings work per client account.");
  return { name: row["customer.descriptive_name"] || formatId(cid), currency: row["customer.currency_code"] ?? "EUR", timeZone: row["customer.time_zone"] ?? "UTC" };
}

// ---- blocks ----------------------------------------------------------------------------------------------------

export const per = (cost: number, leads: number): number | null => (leads > 0 ? cost / leads : null);

/** The four numbers at the top. than: what they are compared with, e.g. "zur Vorwoche", and what to say if there was nothing */
export function figures({ t, money, count, percent }: Words, now: Totals, before: Totals, than: { to: string; nothing: string }): Block {
  const change = (a: number, b: number, better: "up" | "down" | null): { change: string; than?: string; tone: Tone } => ({
    ...(b > 0 ? { change: percent(a, b), than: than.to } : { change: than.nothing }),
    tone: !b || !better || Math.abs(a / b - 1) < 0.05 ? "muted" : (a > b) === (better === "up") ? "good" : "bad",
  });
  const [each, eachBefore] = [per(now.cost, now.leads), per(before.cost, before.leads)];
  return { type: "figures", items: [
    { label: t("Inquiries", "Anfragen"), value: count(now.leads), ...change(now.leads, before.leads, "up") },
    { label: t("Cost per inquiry", "Kosten pro Anfrage"), value: each ? money(each) : "–", ...(each && eachBefore ? change(each, eachBefore, "down") : {}) },
    { label: t("Cost", "Kosten"), value: money(now.cost), ...change(now.cost, before.cost, null) },
    { label: t("Clicks", "Klicks"), value: count(now.clicks), ...change(now.clicks, before.clicks, "up") },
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

const OFF = { weekly: ["weekly report", "den Wochenbericht"], monthly: ["monthly report", "den Monatsbericht"], alerts: ["warnings", "die Warnungen"] };
export const footer = (t: Words["t"], email: string, about: keyof typeof OFF = "weekly") => t(
  `This email goes to ${email} because it was turned on in Ads-Pilot. To change or stop it, tell Claude, for example: "Turn off the ${OFF[about][0]} for this account."`,
  `Diese E-Mail geht an ${email}, weil sie in Ads-Pilot eingeschaltet wurde. Zum Ändern oder Abschalten genügt ein Satz an Claude, zum Beispiel: „Schalte ${OFF[about][1]} für dieses Konto ab.“`);

