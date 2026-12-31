// Copyright (C) 2026 Tobias Leingruber
// SPDX-License-Identifier: AGPL-3.0-only
// Monthly report, made to be forwarded to a client: what was changed (changes.ts), and what the numbers did before and after.
//
// It claims no more than the numbers show. Per campaign, whole weeks before the first change are compared with equally many at
// the end of the month. Whether a difference is more than chance is tested, and even then the report does not call it the cause.

import { AdsError, type GoogleAds } from "./ads.ts";
import { type Change, daysOf, describeChanges, EVENT_FIELDS, fromEvent, fromLog, settle, withoutOurs } from "./changes.ts";
import { formatId } from "./config.ts";
import type { Subscription } from "./emails.ts";
import type { Row } from "./format.ts";
import type { Block, Content, Tone } from "./mail.ts";
import { type Account, addDays, between, campaignTable, costOf, figures, footer, leadsIn, sum, type Totals, type Words, words } from "./report-parts.ts";
import type { Store } from "./store.ts";

/** Google shows changes of the last 30 days only. One day less, because its days may start at another time than ours. */
const HISTORY_DAYS = 29;
const MAX_EVENTS = 5000;
const MAX_WEEKS = 4;
/** Fewer inquiries before and after together say nothing */
const MIN_LEADS = 10;
const MAX_CARDS = 15;

export const isMonth = (month: string): boolean => /^20\d\d-(0[1-9]|1[0-2])$/.test(month);
/** day or month -> the month before, YYYY-MM */
export const monthBefore = (day: string): string => addDays(`${day.slice(0, 7)}-01`, -1).slice(0, 7);
const lastDayOf = (month: string): string => addDays(`${addDays(`${month}-01`, 31).slice(0, 7)}-01`, -1);
const max = (a: string, b: string) => (a > b ? a : b);
const min = (a: string, b: string) => (a < b ? a : b);
/** Changes in the last days of a month had no full week yet. They come again in the next report. */
const lateFrom = (month: string): string => addDays(`${month}-01`, -7);

// ---- reading ---------------------------------------------------------------------------------------------------

export interface History { month: string; from: string; to: string; changes: Change[] }
type Reader = Pick<Subscription, "cid" | "login" | "leads">;

async function events(ads: GoogleAds, { cid, login }: Reader, from: string, to: string): Promise<Change[] | null> {
  try {
    const [rows, cut] = await ads.search(cid, `SELECT ${EVENT_FIELDS} FROM change_event WHERE change_event.change_date_time >= '${from} 00:00:00' ` +
      `AND change_event.change_date_time <= '${to} 23:59:59' ORDER BY change_event.change_date_time DESC LIMIT ${MAX_EVENTS + 1}`, login, MAX_EVENTS);
    return cut ? null : rows.flatMap(fromEvent);
  } catch (error) {
    if (error instanceof AdsError) return null; // the report then says what is missing
    throw error;
  }
}

/** Google's change history up to yesterday, to be kept for the report of this month */
export async function historyFrom(ads: GoogleAds, reader: Reader, month: string, today: string): Promise<History | null> {
  const [from, to] = [max(lateFrom(month), addDays(today, -HISTORY_DAYS)), addDays(today, -1)];
  const changes = await events(ads, reader, from, to);
  return changes && { month, from, to, changes };
}

type Days = Map<string, Totals>;
interface Campaign { id: string; name: string; days: Days }
export interface Month {
  account: Account; cid: string; month: string; first: string; last: string; whole: boolean;
  campaigns: Campaign[];
  /** By campaign ID. null: several campaigns, or the whole account */
  changes: Map<string | null, Change[]>;
  /** Changes from the end of the month before that could not be judged then */
  late: Map<string | null, Change[]>;
  undone: number;
  /** Changes made outside ads-pilot are only known from this day on. null: not known at all */
  historyFrom: string | null;
}

export async function readMonth(ads: GoogleAds, account: Account, reader: Reader, month: string, today: string, log: Pick<Store, "since">, kept: History | null): Promise<Month> {
  const { cid, login, leads } = reader;
  const first = `${month}-01`;
  const last = min(lastDayOf(month), addDays(today, -1));
  const start = min(`${monthBefore(month)}-01`, addDays(lateFrom(month), -7 * MAX_WEEKS));
  const search = async (query: string) => {
    const [rows, cut] = await ads.search(cid, query, login, 50_000);
    if (cut) throw new AdsError("This account has too many campaigns for a monthly report.");
    return rows;
  };
  const oldest = addDays(today, -HISTORY_DAYS);
  const useful = kept?.month === month ? kept : null;
  const missingFrom = max(useful ? addDays(useful.to, 1) : lateFrom(month), oldest);
  const [costs, converted, recent, entries] = await Promise.all([
    search(`SELECT segments.date, campaign.id, campaign.name, metrics.cost_micros, metrics.clicks FROM campaign WHERE ${between(start, last)} AND metrics.impressions > 0`),
    search(`SELECT segments.date, segments.conversion_action_name, campaign.id, campaign.name, metrics.conversions, metrics.all_conversions FROM campaign WHERE ${between(start, last)} AND metrics.all_conversions > 0`),
    missingFrom <= last ? events(ads, reader, missingFrom, last) : [],
    log.since(addDays(lateFrom(month), -1)),
  ]);

  const campaigns = new Map<string, Campaign>();
  const totals = (row: Row): Totals => {
    const id = String(row["campaign.id"]);
    if (!campaigns.has(id)) campaigns.set(id, { id, name: row["campaign.name"], days: new Map() });
    const { days } = campaigns.get(id)!;
    const day = row["segments.date"];
    if (!days.has(day)) days.set(day, { cost: 0, clicks: 0, leads: 0 });
    return days.get(day)!;
  };
  for (const row of costs) { const day = totals(row); day.cost += costOf(row); day.clicks += row["metrics.clicks"] ?? 0; }
  for (const row of converted) totals(row).leads += leadsIn(row, leads);

  const clock = new Intl.DateTimeFormat("sv-SE", { timeZone: account.timeZone, dateStyle: "short", timeStyle: "medium" }); // 2026-12-15 20:44:32
  const ours = entries.filter((entry) => entry.customer_id === formatId(cid)).flatMap((entry) => fromLog(entry, (time) => clock.format(time)) ?? []);
  const theirs = withoutOurs([...(useful?.changes ?? []), ...(recent ?? [])], ours);
  const all = [...ours, ...theirs].filter(({ at }) => at.slice(0, 10) >= lateFrom(month) && at.slice(0, 10) <= last);

  // Changes in ad groups: which campaign is it? And campaigns that never ran have no numbers, but a name.
  const adGroups = [...new Set(all.flatMap(({ place }) => (place && "adGroup" in place ? place.adGroup : [])))];
  const parents = new Map<string, string>();
  for (let i = 0; i < adGroups.length; i += 500) {
    for (const row of await search(`SELECT ad_group.id, campaign.id FROM ad_group WHERE ad_group.id IN (${adGroups.slice(i, i + 500).join(", ")})`)) parents.set(String(row["ad_group.id"]), String(row["campaign.id"]));
  }
  if (all.some(({ place }) => place)) {
    for (const row of await search("SELECT campaign.id, campaign.name FROM campaign")) {
      const id = String(row["campaign.id"]);
      if (!campaigns.has(id)) campaigns.set(id, { id, name: row["campaign.name"], days: new Map() });
    }
  }
  const byName = new Map([...campaigns.values()].map(({ id, name }) => [name, id]));
  const campaignOf = ({ place }: Change): string | null => {
    const id = !place ? null : "id" in place ? place.id : "adGroup" in place ? parents.get(place.adGroup) : byName.get(place.name);
    return id && campaigns.has(id) ? id : null;
  };

  let undone = 0;
  const settled = (list: Change[]) => {
    const groups = new Map<string | null, Change[]>();
    for (const [id, group] of Map.groupBy(list, campaignOf)) {
      const result = settle(group);
      undone += result.undone;
      if (result.left.length) groups.set(id, result.left);
    }
    return groups;
  };
  const late = settled(all.filter(({ at }) => at < first));
  undone = 0; // those of the month before were in its report
  const changes = settled(all.filter(({ at }) => at >= first));
  return {
    account, cid, month, first, last, whole: last === lastDayOf(month), campaigns: [...campaigns.values()], changes, undone,
    late: new Map([...late].filter(([id]) => id && !changes.has(id))),
    historyFrom: recent ? (useful ? useful.from : missingFrom) : null,
  };
}

// ---- before and after ---------------------------------------------------------------------------------------------------

type Span = [from: string, to: string];
function total(days: Days, [from, to]: Span): Totals {
  const list = [...days].filter(([day]) => day >= from && day <= to).map(([, totals]) => totals);
  return { cost: sum(list, (d) => d.cost), clicks: sum(list, (d) => d.clicks), leads: sum(list, (d) => d.leads) };
}

export type Verdict = "more" | "fewer" | "same" | "unclear" | "tracking";
export type Effect =
  | { kind: "early"; days: number }
  | { kind: "started" | "stopped" | "idle" | "compared"; days: number; before: Span; after: Span; was: Totals; is: Totals;
      verdict: Verdict; /** Cost per inquiry: a clear difference */ cheaper: boolean | null };

/** Is the split between before and after further from the expected share than chance explains? About 95 % sure. */
const isClear = (before: number, after: number, share = 0.5): boolean =>
  share > 0 && share < 1 && before + after >= MIN_LEADS && Math.abs(after - (before + after) * share) > 2 * Math.sqrt((before + after) * share * (1 - share));

/** changed: days with changes. tracking: days on which the counting of conversions was changed */
export function effectOf(days: Days, changed: string[], last: string, tracking: string[] = []): Effect {
  const since = Math.round((Date.parse(last) - Date.parse(changed.at(-1)!)) / 864e5);
  // Whole weeks, so that both sides have the same weekdays.
  const length = 7 * Math.min(MAX_WEEKS, Math.floor(since / 7));
  if (!length) return { kind: "early", days: since };
  const before: Span = [addDays(changed[0], -length), addDays(changed[0], -1)];
  const after: Span = [addDays(last, 1 - length), last];
  const [was, is] = [total(days, before), total(days, after)];
  const kind = was.cost && is.cost ? "compared" : is.cost ? "started" : was.cost ? "stopped" : "idle";
  const verdict = tracking.some((day) => day >= before[0] && day <= after[1]) ? "tracking"
    : was.leads + is.leads < MIN_LEADS ? "unclear" : !isClear(was.leads, is.leads) ? "same" : is.leads > was.leads ? "more" : "fewer";
  const share = is.cost / (was.cost + is.cost);
  const cheaper = verdict !== "tracking" && was.leads && is.leads && isClear(was.leads, is.leads, share) ? is.leads > (was.leads + is.leads) * share : null;
  return { kind, days: length, before, after, was, is, verdict, cheaper };
}

function effectText(effect: Effect, { t, money, count, range }: Words): { result: string; verdict?: string; tone?: Tone } {
  const inquiries = (n: number) => `${count(n)} ${count(n) === "1" ? t("inquiry", "Anfrage") : t("inquiries", "Anfragen")}`;
  if (effect.kind === "early") {
    return { result: t("Less than a week has passed since the last change. That is too early to judge.", "Seit der letzten Änderung ist noch keine volle Woche vergangen. Für ein Urteil ist das zu früh.") };
  }
  const { kind, days, before, after, was, is, verdict, cheaper } = effect;
  if (kind === "idle") return { result: t("No ads ran before or after.", "Weder davor noch danach liefen Anzeigen.") };
  if (kind === "started") return { result: t(`Before, no ads ran here. ${range(...after)}: ${inquiries(is.leads)} for ${money(is.cost)}.`, `Davor liefen hier keine Anzeigen. ${range(...after)}: ${inquiries(is.leads)} für ${money(is.cost)}.`) };
  if (kind === "stopped") return { result: t(`No cost any more. In the ${days} days before: ${inquiries(was.leads)} for ${money(was.cost)}.`, `Seitdem fallen keine Kosten mehr an. In den ${days} Tagen davor: ${inquiries(was.leads)} für ${money(was.cost)}.`) };

  const result = t(`${range(...after)}, compared with ${range(...before)}: ${count(is.leads)} instead of ${inquiries(was.leads)}, ${money(is.cost / days)} instead of ${money(was.cost / days)} per day.`,
    `${range(...after)} im Vergleich zu ${range(...before)}: ${count(is.leads)} statt ${inquiries(was.leads)}, ${money(is.cost / days)} statt ${money(was.cost / days)} Kosten pro Tag.`);
  if (verdict === "tracking") return { result, verdict: t("The counting of conversions was changed too, so the inquiries cannot be compared.", "Auch die Messung der Conversions wurde geändert. Die Anfragen sind deshalb nicht vergleichbar.") };
  if (verdict === "unclear") return { result, verdict: t("Too few inquiries to see an effect.", "Zu wenige Anfragen, um eine Wirkung zu erkennen.") };
  const each = cheaper === null ? "" : t(` One inquiry cost ${money(is.cost / is.leads)} instead of ${money(was.cost / was.leads)}.`, ` Eine Anfrage kostete ${money(is.cost / is.leads)} statt ${money(was.cost / was.leads)}.`);
  const main = { more: t("Clearly more inquiries, beyond the usual ups and downs.", "Deutlich mehr Anfragen, über die üblichen Schwankungen hinaus."),
    fewer: t("Clearly fewer inquiries, beyond the usual ups and downs.", "Deutlich weniger Anfragen, über die üblichen Schwankungen hinaus."),
    same: t("The number of inquiries is within the usual ups and downs.", "Die Zahl der Anfragen liegt im Rahmen üblicher Schwankungen.") }[verdict];
  // Colored only if both point the same way: more inquiries for a much higher price are not simply good.
  const signs = [verdict === "more" ? 1 : verdict === "fewer" ? -1 : 0, cheaper === null ? 0 : cheaper ? 1 : -1];
  return { result, verdict: main + each, tone: signs.includes(1) && signs.includes(-1) ? "muted" : signs.includes(1) ? "good" : signs.includes(-1) ? "bad" : "muted" };
}

// ---- the report ------------------------------------------------------------------------------------------------------------

export function monthlyReport(data: Month, { lang, email }: Pick<Subscription, "lang" | "email">): Content & { subject: string } {
  const { account, first, last, whole, campaigns, changes, late, undone } = data;
  const w = words(lang, account.currency);
  const { t, money, count, monthOf, dayMonth, fullDate } = w;
  const startBefore = `${monthBefore(first)}-01`;
  const before: Span = [startBefore, whole ? addDays(first, -1) : min(addDays(first, -1), addDays(startBefore, Number(last.slice(8)) - 1))];
  const all = campaigns.map(({ id, name, days }) => ({ id, name, ...total(days, [first, last]), before: total(days, before) }));
  const add = (list: Totals[]): Totals => ({ cost: sum(list, (c) => c.cost), clicks: sum(list, (c) => c.clicks), leads: sum(list, (c) => c.leads) });
  const [now, then] = [add(all), add(all.map((c) => c.before))];
  const nothing = t(`${monthOf(startBefore)}: none`, `${monthOf(startBefore)}: keine`);
  const active = all.filter((c) => c.cost > 0 || c.leads > 0).sort((a, b) => b.leads - a.leads || b.cost - a.cost);

  const byId = new Map(campaigns.map((campaign) => [campaign.id, campaign]));
  const costNow = new Map(all.map(({ id, cost }) => [id, cost]));
  const tracking = daysOf([...changes, ...late].flatMap(([, list]) => list.filter(({ what }) => what === "conversion")));
  const card = ([id, list]: [string | null, Change[]]): Block => {
    const days = daysOf(list);
    return { type: "card", title: id ? byId.get(id)!.name : t("Several campaigns or the whole account", "Mehrere Kampagnen oder das ganze Konto"), small: w.range(days[0], days.at(-1)!),
      items: describeChanges(list, w), ...(id ? effectText(effectOf(byId.get(id)!.days, days, last, tracking), w) : {}) };
  };
  const sorted = (groups: Map<string | null, Change[]>) => [...groups].sort(([a], [b]) => Number(!a) - Number(!b) || (costNow.get(b!) ?? 0) - (costNow.get(a!) ?? 0));
  const cards = sorted(changes);

  const blocks: Block[] = [
    figures(w, now, then, { to: whole ? t(`on ${monthOf(startBefore)}`, "zum Vormonat") : t(`on the same days of ${monthOf(startBefore)}`, `zu den gleichen Tagen im ${monthOf(startBefore)}`), nothing }),
    { type: "heading", text: t("What was changed, and what followed", "Was geändert wurde und was danach geschah") },
    ...cards.slice(0, MAX_CARDS).map(card),
  ];
  const note = (text: string) => blocks.push({ type: "text", muted: true, text });
  if (!cards.length) blocks.push({ type: "text", text: t("No changes are known for this month.", "Für diesen Monat sind keine Änderungen bekannt.") });
  if (cards.length > MAX_CARDS) note(t(`${cards.length - MAX_CARDS} more campaigns with changes are not listed.`, `${cards.length - MAX_CARDS} weitere Kampagnen mit Änderungen sind nicht aufgeführt.`));
  if (undone) note(t("Changes that were taken back within the month are not listed.", "Änderungen, die im selben Monat zurückgenommen wurden, sind nicht aufgeführt."));
  if (!data.historyFrom) {
    note(t("Only changes made with Ads-Pilot are listed. Google's change history could not be read.", "Aufgeführt sind nur Änderungen über Ads-Pilot. Der Änderungsverlauf von Google war nicht lesbar."));
  } else if (data.historyFrom > first) {
    note(data.historyFrom > last ? t("Only changes made with Ads-Pilot are listed. Google shows others for 30 days only.", "Aufgeführt sind nur Änderungen über Ads-Pilot. Andere zeigt Google nur 30 Tage lang.")
      : t(`Changes before ${dayMonth(data.historyFrom)} are only listed if they were made with Ads-Pilot. Google shows others for 30 days only.`,
        `Änderungen vor dem ${dayMonth(data.historyFrom)} sind nur aufgeführt, wenn sie über Ads-Pilot liefen. Andere zeigt Google nur 30 Tage lang.`));
  }
  if (late.size) {
    blocks.push({ type: "heading", text: t(`Still open from ${monthOf(startBefore)}`, `Noch offen aus dem ${monthOf(startBefore)}`) }, ...sorted(late).slice(0, MAX_CARDS).map(card));
  }
  blocks.push(...campaignTable(w, active, t("No campaign was active this month.", "In diesem Monat war keine Kampagne aktiv.")));
  note(t("A comparison of before and after does not prove a cause: season, competitors and the website play a part too. Google often adds inquiries days later, to the day of the click, so the numbers can still rise a little.",
    "Ein Vergleich von vorher und nachher beweist keine Ursache: Auch Saison, Wettbewerb und Website spielen mit. Google trägt Anfragen oft erst Tage später nach, beim Tag des Klicks. Die Zahlen können also noch etwas steigen."));

  const title = `${monthOf(first)} ${first.slice(0, 4)}`;
  return {
    subject: `Google Ads ${title}: ${account.name}`, lang, kind: t(`Monthly report, ${title}`, `Monatsbericht ${title}`), title: account.name,
    lead: t(`${Number(first.slice(8))} to ${fullDate(last)}, Google Ads account ${formatId(data.cid)}`, `1. bis ${fullDate(last)}, Google-Ads-Konto ${formatId(data.cid)}`),
    preview: t(`${count(now.leads)} inquiries, ${money(now.cost)} cost`, `${count(now.leads)} ${count(now.leads) === "1" ? "Anfrage" : "Anfragen"}, ${money(now.cost)} Kosten`),
    blocks, footer: footer(t, email, "monthly"),
  };
}
