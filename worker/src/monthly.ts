// Copyright (C) 2026 Tobias Leingruber
// SPDX-License-Identifier: AGPL-3.0-only
// Monthly report, made to be forwarded to a client: the numbers, the three most important changes (changes.ts), and what comes next.
//
// It claims no more than the numbers show. An effect of a change is only named if it is clear: per campaign, whole weeks before the first change are compared with equally many at
// the end of the month, and the difference has to be more than chance. Even then the report does not call it the cause.

import { AdsError, type GoogleAds } from "./ads.ts";
import { type Change, daysOf, describeChanges, EVENT_FIELDS, fromEvent, fromLog, settle, withoutOurs } from "./changes.ts";
import { formatId } from "./config.ts";
import type { Subscription } from "./emails.ts";
import type { Row } from "./format.ts";
import type { Block, Content } from "./mail.ts";
import { type Account, addDays, between, campaignTable, costOf, figures, footer, leadsIn, sum, type Totals, type Words, words } from "./report-parts.ts";
import type { Store } from "./store.ts";

/** Google shows changes of the last 30 days only. One day less, because its days may start at another time than ours. */
const HISTORY_DAYS = 29;
const MAX_EVENTS = 5000;
const MAX_WEEKS = 4;
/** Fewer inquiries before and after together say nothing */
const MIN_LEADS = 10;
const MAX_CHANGES = 3;
const MAX_NEXT = 4;

export const isMonth = (month: string): boolean => /^20\d\d-(0[1-9]|1[0-2])$/.test(month);
/** day or month -> the month before, YYYY-MM */
export const monthBefore = (day: string): string => addDays(`${day.slice(0, 7)}-01`, -1).slice(0, 7);
const lastDayOf = (month: string): string => addDays(`${addDays(`${month}-01`, 31).slice(0, 7)}-01`, -1);
const max = (a: string, b: string) => (a > b ? a : b);
const min = (a: string, b: string) => (a < b ? a : b);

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
  const [from, to] = [max(`${month}-01`, addDays(today, -HISTORY_DAYS)), addDays(today, -1)];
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
  /** For the outlook. IDs of campaigns that are switched on now */
  running: Set<string>;
  /** Share of possible impressions missed: too little budget, or too low a rank */
  missed: Map<string, { budget: number; rank: number }>;
  wasted: { term: string; cost: number }[];
}

export async function readMonth(ads: GoogleAds, account: Account, reader: Reader, month: string, today: string, log: Pick<Store, "since">, kept: History | null): Promise<Month> {
  const { cid, login, leads } = reader;
  const first = `${month}-01`;
  const last = min(lastDayOf(month), addDays(today, -1));
  const start = min(`${monthBefore(month)}-01`, addDays(first, -7 * MAX_WEEKS));
  const search = async (query: string) => {
    const [rows, cut] = await ads.search(cid, query, login, 50_000);
    if (cut) throw new AdsError("This account has too many campaigns for a monthly report.");
    return rows;
  };
  const oldest = addDays(today, -HISTORY_DAYS);
  const useful = kept?.month === month ? kept : null;
  const missingFrom = max(useful ? addDays(useful.to, 1) : first, oldest);
  // Google does not offer these in every account. The report works without them.
  const ifPossible = (query: string, maxRows: number) => ads.search(cid, query, login, maxRows).then(([rows]) => rows).catch((error) => { if (error instanceof AdsError) return []; throw error; });
  const [costs, converted, recent, entries, shares, expensive, worked] = await Promise.all([
    search(`SELECT segments.date, campaign.id, campaign.name, metrics.cost_micros, metrics.clicks FROM campaign WHERE ${between(start, last)} AND metrics.impressions > 0`),
    search(`SELECT segments.date, segments.conversion_action_name, campaign.id, campaign.name, metrics.conversions, metrics.all_conversions FROM campaign WHERE ${between(start, last)} AND metrics.all_conversions > 0`),
    missingFrom <= last ? events(ads, reader, missingFrom, last) : [],
    log.since(addDays(first, -1)),
    ifPossible(`SELECT campaign.id, metrics.search_budget_lost_impression_share, metrics.search_rank_lost_impression_share FROM campaign WHERE ${between(first, last)} AND metrics.impressions > 0`, 5000),
    ifPossible(`SELECT search_term_view.search_term, metrics.cost_micros FROM search_term_view WHERE ${between(first, last)} AND metrics.all_conversions = 0 ORDER BY metrics.cost_micros DESC`, 500),
    ifPossible(`SELECT search_term_view.search_term FROM search_term_view WHERE ${between(first, last)} AND metrics.all_conversions > 0`, 5000),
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
  const all = [...ours, ...theirs].filter(({ at }) => at.slice(0, 10) >= first && at.slice(0, 10) <= last);

  // Changes in ad groups: which campaign is it? And campaigns that never ran have no numbers, but a name.
  const adGroups = [...new Set(all.flatMap(({ place }) => (place && "adGroup" in place ? place.adGroup : [])))];
  const parents = new Map<string, string>();
  for (let i = 0; i < adGroups.length; i += 500) {
    for (const row of await search(`SELECT ad_group.id, campaign.id FROM ad_group WHERE ad_group.id IN (${adGroups.slice(i, i + 500).join(", ")})`)) parents.set(String(row["ad_group.id"]), String(row["campaign.id"]));
  }
  const running = new Set<string>();
  for (const row of await search("SELECT campaign.id, campaign.name, campaign.status FROM campaign")) {
    const id = String(row["campaign.id"]);
    if (row["campaign.status"] === "ENABLED") running.add(id);
    if (!campaigns.has(id)) campaigns.set(id, { id, name: row["campaign.name"], days: new Map() });
  }
  const byName = new Map([...campaigns.values()].map(({ id, name }) => [name, id]));
  const campaignOf = ({ place }: Change): string | null => {
    const id = !place ? null : "id" in place ? place.id : "adGroup" in place ? parents.get(place.adGroup) : byName.get(place.name);
    return id && campaigns.has(id) ? id : null;
  };

  const changes = new Map<string | null, Change[]>();
  for (const [id, group] of Map.groupBy(all, campaignOf)) {
    const { left } = settle(group);
    if (left.length) changes.set(id, left);
  }
  const wasted = new Map<string, number>();
  for (const row of expensive) wasted.set(row["search_term_view.search_term"], (wasted.get(row["search_term_view.search_term"]) ?? 0) + costOf(row));
  for (const row of worked) wasted.delete(row["search_term_view.search_term"]);
  return {
    account, cid, month, first, last, whole: last === lastDayOf(month), campaigns: [...campaigns.values()], changes, running,
    missed: new Map(shares.map((row) => [String(row["campaign.id"]), { budget: row["metrics.search_budget_lost_impression_share"] ?? 0, rank: row["metrics.search_rank_lost_impression_share"] ?? 0 }])),
    wasted: [...wasted].map(([term, cost]) => ({ term, cost })).sort((a, b) => b.cost - a.cost),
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

/** The most important changes of the month, at most three lines */
export function topChanges({ campaigns, changes, last }: Month, w: Words): { lines: string[]; compared: boolean } {
  const { t, count, quote } = w;
  const byId = new Map(campaigns.map((campaign) => [campaign.id, campaign]));
  const tracking = daysOf([...changes.values()].flat().filter(({ what }) => what === "conversion"));
  const found: { line: string; weight: number; compared?: boolean }[] = [];
  const onOff = new Map<string, string[]>();
  for (const [id, list] of changes) {
    const name = id ? quote(byId.get(id)!.name) : t("Several campaigns", "Mehrere Kampagnen");
    const lines = describeChanges(list, w);
    const effect = id ? effectOf(byId.get(id)!.days, daysOf(list), last, tracking) : null;
    if (effect && effect.kind === "compared" && ["more", "fewer"].includes(effect.verdict)) {
      const { was, is, days } = effect;
      const then = t(`${count(is.leads)} instead of ${count(was.leads)} inquiries in ${days / 7} weeks`, `${count(is.leads)} statt ${count(was.leads)} Anfragen in ${days / 7} Wochen`);
      found.push({ line: `${name}: ${lines.slice(0, 2).join(". ")}. ${t("Afterwards", "Danach")}: ${then}.`, weight: 1000 + Math.abs(is.leads - was.leads), compared: true });
      continue;
    }
    // Campaigns switched on or off share one line.
    const status = list.find(({ what }) => what === "campaign");
    if (status) {
      const [line] = describeChanges([status], w);
      onOff.set(line, [...(onOff.get(line) ?? []), name]);
      continue;
    }
    // Then by how much the change moves: a bid strategy, or the change of the budget. Lists of keywords by their length.
    const budget = list.find(({ what }) => what === "budget") as { from: number; to: number } | undefined;
    const weight = list.some(({ what }) => what === "strategy") ? 500 : budget?.from && budget.to ? 100 + Math.min(300, Math.abs(budget.to - budget.from)) : Math.min(99, list.length);
    found.push({ line: `${name}: ${lines[0]}`, weight });
  }
  for (const [line, names] of onOff) {
    const shown = names.slice(0, 3).join(", ") + (names.length > 3 ? t(` and ${names.length - 3} more`, ` und ${names.length - 3} weitere`) : "");
    found.push({ line: `${line}: ${shown}`, weight: 700 + names.length });
  }
  const top = found.sort((a, b) => b.weight - a.weight).slice(0, MAX_CHANGES);
  return { lines: top.map(({ line }) => line), compared: top.some(({ compared }) => compared) };
}

/** What comes next, as far as the account shows it: what is being tested, and where the numbers call for a look. */
export function nextSteps({ campaigns, changes, running, missed, wasted, first, last }: Month, { t, money, count, quote, dayMonth, percentOf }: Words, searchTerms: boolean): string[] {
  const list = campaigns.filter(({ id }) => running.has(id)).map(({ id, name, days }) => ({ id, name: quote(name), ...total(days, [first, last]), missed: missed.get(id) ?? { budget: 0, rank: 0 } }));
  const all = campaigns.map(({ days }) => total(days, [first, last]));
  const [cost, leads] = [sum(all, (c) => c.cost), sum(all, (c) => c.leads)];
  const steps: string[] = [];

  const started = list.filter(({ id }) => changes.get(id)?.some(({ what, to }) => what === "campaign" && to === "ENABLED"));
  if (started.length) {
    const since = started.flatMap(({ id }) => changes.get(id)!.filter(({ what }) => what === "campaign").map(({ at }) => at.slice(0, 10))).sort()[0];
    const [n, spent] = [sum(started, (c) => c.leads), sum(started, (c) => c.cost)];
    const names = started.slice(0, 3).map(({ name }) => name).join(", ") + (started.length > 3 ? t(` and ${started.length - 3} more`, ` und ${started.length - 3} weitere`) : "");
    steps.push(t(`Being tested since ${dayMonth(since)}: ${names}. So far ${count(n)} ${count(n) === "1" ? "inquiry" : "inquiries"} for ${money(spent)}.`,
      `Im Test seit dem ${dayMonth(since)}: ${names}. Bisher ${count(n)} ${count(n) === "1" ? "Anfrage" : "Anfragen"} für ${money(spent)}.`));
  }
  const old = list.filter((c) => !started.includes(c));
  const [silent] = old.filter((c) => c.leads < 0.005 && leads > 0 && c.cost >= cost / leads).sort((a, b) => b.cost - a.cost);
  if (silent) steps.push(t(`Rework ${silent.name}: ${money(silent.cost)} spent, no inquiry yet.`, `${silent.name} überarbeiten: ${money(silent.cost)} ausgegeben, noch keine Anfrage.`));
  const [short] = old.filter((c) => c.leads >= 1 && c.missed.budget >= 0.1).sort((a, b) => b.missed.budget * b.leads - a.missed.budget * a.leads);
  if (short) {
    steps.push(t(`Check a higher budget for ${short.name}: ${percentOf(short.missed.budget)} of possible impressions were lost because of the budget.`,
      `Mehr Budget für ${short.name} prüfen: ${percentOf(short.missed.budget)} der möglichen Einblendungen entfielen wegen des Budgets.`));
  }
  const [weak] = old.filter((c) => c !== silent && c.missed.rank >= 0.4).sort((a, b) => b.cost - a.cost);
  if (weak) {
    steps.push(t(`Improve ads and landing page of ${weak.name}: ${percentOf(weak.missed.rank)} of possible impressions were lost because of a low ad rank.`,
      `Anzeigen und Zielseite von ${weak.name} verbessern: ${percentOf(weak.missed.rank)} der möglichen Einblendungen entfielen wegen eines zu niedrigen Anzeigenrangs.`));
  }
  const terms = wasted.filter((term) => term.cost >= Math.max(5, cost * 0.01)).slice(0, 2);
  if (terms.length) {
    const names = searchTerms ? terms.map(({ term, cost }) => `${quote(term)} (${money(cost)})`).join(", ") : "";
    steps.push(t(`Check costly search terms without a conversion${names && `: ${names}`}.`, `Teure Suchbegriffe ohne Conversion prüfen${names && `: ${names}`}.`));
  }
  return steps.slice(0, MAX_NEXT);
}

// ---- the report ------------------------------------------------------------------------------------------------------------

export function monthlyReport(data: Month, { lang, email, searchTerms, outlook }: Pick<Subscription, "lang" | "email" | "searchTerms" | "outlook">): Content & { subject: string } {
  const { account, first, last, whole, campaigns } = data;
  const w = words(lang, account.currency);
  const { t, money, count, monthOf, fullDate } = w;
  const startBefore = `${monthBefore(first)}-01`;
  const before: Span = [startBefore, whole ? addDays(first, -1) : min(addDays(first, -1), addDays(startBefore, Number(last.slice(8)) - 1))];
  const all = campaigns.map(({ id, name, days }) => ({ id, name, ...total(days, [first, last]), before: total(days, before) }));
  const add = (list: Totals[]): Totals => ({ cost: sum(list, (c) => c.cost), clicks: sum(list, (c) => c.clicks), leads: sum(list, (c) => c.leads) });
  const [now, then] = [add(all), add(all.map((c) => c.before))];
  const nothing = t(`${monthOf(startBefore)}: none`, `${monthOf(startBefore)}: keine`);
  const active = all.filter((c) => c.cost > 0 || c.leads > 0).sort((a, b) => b.leads - a.leads || b.cost - a.cost);

  const blocks: Block[] = [
    figures(w, now, then, { to: whole ? t(`on ${monthOf(startBefore)}`, "zum Vormonat") : t(`on the same days of ${monthOf(startBefore)}`, `zu den gleichen Tagen im ${monthOf(startBefore)}`), nothing }),
    ...campaignTable(w, active, t("No campaign was active this month.", "In diesem Monat war keine Kampagne aktiv.")),
  ];
  const top = topChanges(data, w);
  if (top.lines.length) blocks.push({ type: "heading", text: t("Most important changes", "Wichtigste Änderungen") }, { type: "list", items: top.lines });
  const next = outlook?.length ? outlook : nextSteps(data, w, searchTerms);
  if (next.length) blocks.push({ type: "heading", text: t("What's next", "Wie es weitergeht") }, { type: "list", items: next });
  blocks.push({ type: "text", muted: true, text: t("Google often adds inquiries days later, so the numbers can still rise a little.", "Google trägt Anfragen oft erst Tage später nach. Die Zahlen können also noch etwas steigen.") +
    (top.compared ? t(" A comparison of before and after does not prove a cause.", " Ein Vergleich von vorher und nachher beweist keine Ursache.") : "") });

  const title = `${monthOf(first)} ${first.slice(0, 4)}`;
  return {
    subject: `Google Ads ${title}: ${account.name}`, lang, kind: t(`Monthly report, ${title}`, `Monatsbericht ${title}`), title: account.name,
    lead: t(`${Number(first.slice(8))} to ${fullDate(last)}, Google Ads account ${formatId(data.cid)}`, `1. bis ${fullDate(last)}, Google-Ads-Konto ${formatId(data.cid)}`),
    preview: t(`${count(now.leads)} inquiries, ${money(now.cost)} cost`, `${count(now.leads)} ${count(now.leads) === "1" ? "Anfrage" : "Anfragen"}, ${money(now.cost)} Kosten`),
    blocks, footer: footer(t, email, "monthly"),
  };
}
