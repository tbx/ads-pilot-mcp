// Copyright (C) 2026 Tobias Leingruber
// SPDX-License-Identifier: AGPL-3.0-only
// Weekly report, monthly report (monthly.ts) and warnings by email, per account. Each person turns them on for themselves in the chat (email_reports),
// and they only go to the address that person signed in with. The numbers are read with that person's Google sign-in.
//
// The clock (index.ts) calls sendDue() every hour. Days and weeks are those of the account's own time zone.

import { AdsError, type GoogleAds, RestAds } from "./ads.ts";
import { formatId, Refused } from "./config.ts";
import { type Row, unique } from "./format.ts";
import { type Block, type Cell, compose, type Content, type Lang, type Mail } from "./mail.ts";
import { historyFrom, type History, isMonth, monthBefore, monthlyReport, readMonth } from "./monthly.ts";
import type { SignIn } from "./oauth.ts";
import { type Account, addDays, between, campaignTable, costOf, figures, footer, leadsIn, localTime, mondayOf, per, readAccount, sum, type Totals,
  weekday, weekNumber, type Words, words } from "./report-parts.ts";
import type { Store } from "./store.ts";

/** What one person wants to get about one account */
export interface Subscription {
  user: string; email: string; cid: string; login: string | null; lang: Lang;
  weekly: boolean; alerts: boolean;
  /** Names of the conversion actions that count as inquiries. Empty: the primary ones, as in Google Ads */
  leads: string[];
  searchTerms: boolean;
  /** Every month. Missing in settings from before the monthly report */
  monthly?: boolean;
  /** Own words for the outlook of the next monthly report, instead of what the numbers suggest */
  outlook?: string[];
  /** Monday of the last week reported, the last day checked, and the last month reported (YYYY-MM) */
  lastWeek?: string; lastDay?: string; lastMonth?: string;
  /** Kind of warning -> day it was last sent */
  warned?: Record<string, string>;
  /** Failed attempts today, so that a broken mail server does not get the same email all day */
  tries?: { day: string; count: number };
  /** The person was told that their Google sign-in no longer works */
  signedOut?: boolean;
}

const REPORT_HOUR = 7;
const ALERT_HOUR = 8;
/** Not on the 1st: Google adds many inquiries a day or two later. */
const MONTH_DAY = 3;
/** From this day on, the change history of the month so far is kept, because Google only shows 30 days of it. */
const KEEP_DAY = 15;
const MAX_TRIES = 3;
const MAX_ROWS = 40; // inquiries shown one by one

// ---- reading ---------------------------------------------------------------------------------------------------

interface Campaign { id: string; name: string; cost: number; clicks: number; leads: number; costBefore: number; leadsBefore: number }
interface Inquiry { day: string; action: string; campaign: string; count: number; term: string | null; keyword: string | null }
export interface Week {
  account: Account; cid: string; monday: string;
  now: Totals; before: Totals;
  campaigns: Campaign[]; inquiries: Inquiry[]; others: { action: string; count: number }[];
  wasted: { term: string; cost: number }[];
}

const CONVERSIONS = "segments.date, segments.conversion_action_name, campaign.id, campaign.name, metrics.conversions, metrics.all_conversions";

export async function readWeek(ads: GoogleAds, account: Account, { cid, login, leads }: Pick<Subscription, "cid" | "login" | "leads">, monday: string): Promise<Week> {
  const sunday = addDays(monday, 6);
  const [week, weekBefore] = [between(monday, sunday), between(addDays(monday, -7), addDays(monday, -1))];
  const search = async (query: string, maxRows = 5000) => (await ads.search(cid, query, login, maxRows))[0];
  // Google does not offer these in every account. The report works without them.
  const ifPossible = (query: string, maxRows?: number) => search(query, maxRows).catch((error) => { if (error instanceof AdsError) return []; throw error; });
  const costs = (where: string) => search(`SELECT campaign.id, campaign.name, metrics.cost_micros, metrics.clicks FROM campaign WHERE ${where} AND metrics.impressions > 0`);
  const conversions = (where: string) => search(`SELECT ${CONVERSIONS} FROM campaign WHERE ${where} AND metrics.all_conversions > 0`);

  const [cost, costBefore, converted, convertedBefore, searchTerms, pmaxTerms, expensive] = await Promise.all([
    costs(week), costs(weekBefore), conversions(week), conversions(weekBefore),
    ifPossible(`SELECT ${CONVERSIONS}, segments.keyword.info.text, search_term_view.search_term FROM search_term_view WHERE ${week} AND metrics.all_conversions > 0`),
    ifPossible(`SELECT ${CONVERSIONS}, campaign_search_term_view.search_term FROM campaign_search_term_view WHERE ${week} ` +
      "AND campaign.advertising_channel_type = PERFORMANCE_MAX AND metrics.all_conversions > 0"),
    ifPossible(`SELECT search_term_view.search_term, metrics.cost_micros FROM search_term_view WHERE ${week} AND metrics.all_conversions = 0 ORDER BY metrics.cost_micros DESC`, 200),
  ]);

  const campaigns = new Map<string, Campaign>();
  const campaign = (row: Row) => {
    const id = String(row["campaign.id"]);
    if (!campaigns.has(id)) campaigns.set(id, { id, name: row["campaign.name"], cost: 0, clicks: 0, leads: 0, costBefore: 0, leadsBefore: 0 });
    return campaigns.get(id)!;
  };
  for (const row of cost) { const c = campaign(row); c.cost += costOf(row); c.clicks += row["metrics.clicks"] ?? 0; }
  for (const row of costBefore) campaign(row).costBefore += costOf(row);
  for (const row of converted) campaign(row).leads += leadsIn(row, leads);
  for (const row of convertedBefore) campaign(row).leadsBefore += leadsIn(row, leads);

  // Each inquiry once: from the campaigns, with the search term where Google shows one.
  const keyOf = (row: Row) => [row["segments.date"], row["campaign.id"], row["segments.conversion_action_name"]].join("|");
  const terms = Map.groupBy([...searchTerms, ...pmaxTerms], keyOf);
  const inquiries: Inquiry[] = [];
  for (const row of converted) {
    let open = leadsIn(row, leads);
    const base = { day: row["segments.date"], action: row["segments.conversion_action_name"], campaign: row["campaign.name"] };
    for (const term of open > 0 ? terms.get(keyOf(row)) ?? [] : []) {
      const count = Math.min(open, leadsIn(term, leads));
      if (count < 0.005) continue;
      inquiries.push({ ...base, count, term: term["search_term_view.search_term"] ?? term["campaign_search_term_view.search_term"] ?? null, keyword: term["segments.keyword.info.text"] ?? null });
      open -= count;
    }
    if (open > 0.005) inquiries.push({ ...base, count: open, term: null, keyword: null });
  }
  inquiries.sort((a, b) => a.day.localeCompare(b.day));

  const others = new Map<string, number>();
  for (const row of converted) {
    const rest = (row["metrics.all_conversions"] ?? 0) - leadsIn(row, leads);
    if (rest > 0.005) others.set(row["segments.conversion_action_name"], (others.get(row["segments.conversion_action_name"]) ?? 0) + rest);
  }
  const wasted = new Map<string, number>();
  for (const row of expensive) wasted.set(row["search_term_view.search_term"], (wasted.get(row["search_term_view.search_term"]) ?? 0) + costOf(row));
  for (const term of [...searchTerms, ...pmaxTerms]) wasted.delete(term["search_term_view.search_term"] ?? term["campaign_search_term_view.search_term"]);

  const all = [...campaigns.values()];
  return {
    account, cid, monday,
    now: { cost: sum(all, (c) => c.cost), clicks: sum(all, (c) => c.clicks), leads: sum(all, (c) => c.leads) },
    before: { cost: sum(all, (c) => c.costBefore), clicks: sum(costBefore, (r) => r["metrics.clicks"] ?? 0), leads: sum(all, (c) => c.leadsBefore) },
    campaigns: all.filter((c) => c.cost > 0 || c.leads > 0).sort((a, b) => b.leads - a.leads || b.cost - a.cost),
    inquiries,
    others: [...others].map(([action, count]) => ({ action, count })).sort((a, b) => b.count - a.count),
    wasted: [...wasted].map(([term, amount]) => ({ term, cost: amount })).sort((a, b) => b.cost - a.cost).slice(0, 3),
  };
}

// ---- weekly report ------------------------------------------------------------------------------------------------

/** Only statements that follow from the numbers. Reasons and plans are for people. */
function findings({ now, before, campaigns, wasted }: Week, { t, money, count, percent, quote }: Words): { good: string[]; open: string[] } {
  const [good, open]: [string[], string[]] = [[], []];
  const [each, eachBefore] = [per(now.cost, now.leads), per(before.cost, before.leads)];
  const inquiries = (n: number) => `${count(n)} ${n === 1 ? t("inquiry", "Anfrage") : t("inquiries", "Anfragen")}`;
  if (now.leads - before.leads >= 1) good.push(t(`${inquiries(now.leads - before.leads)} more than the week before.`, `${inquiries(now.leads - before.leads)} mehr als in der Vorwoche.`));
  if (before.leads - now.leads >= 1) open.push(t(`${inquiries(before.leads - now.leads)} fewer than the week before.`, `${inquiries(before.leads - now.leads)} weniger als in der Vorwoche.`));
  if (each && eachBefore && Math.abs(each / eachBefore - 1) >= 0.1) {
    (each < eachBefore ? good : open).push(t(`An inquiry cost ${money(each)} instead of ${money(eachBefore)} (${percent(each, eachBefore)}).`,
      `Eine Anfrage kostete ${money(each)} statt ${money(eachBefore)} (${percent(each, eachBefore)}).`));
  }
  const [best] = campaigns;
  if (best?.leads >= 1 && campaigns.length > 1) {
    good.push(t(`Most inquiries came from ${quote(best.name)}: ${count(best.leads)} for ${money(best.cost / best.leads)} each.`,
      `Die meisten Anfragen brachte ${quote(best.name)}: ${count(best.leads)} für je ${money(best.cost / best.leads)}.`));
  }
  // Without inquiries only counts once a campaign had the money for one.
  const enough = each ?? eachBefore ?? now.cost * 0.1;
  for (const c of campaigns.filter((c) => c.leads < 0.005 && c.cost >= enough).sort((a, b) => b.cost - a.cost).slice(0, 3)) {
    open.push(t(`${quote(c.name)} spent ${money(c.cost)} without an inquiry.`, `${quote(c.name)} hat ${money(c.cost)} ausgegeben, ohne Anfrage.`));
  }
  const terms = wasted.filter(({ cost }) => cost >= Math.max(1, enough * 0.2));
  if (terms.length) {
    const list = terms.map(({ term, cost }) => `${quote(term)} (${money(cost)})`).join(", ");
    open.push(t(`Search terms with the highest cost and no conversion: ${list}.`, `Suchbegriffe mit den höchsten Kosten ohne Conversion: ${list}.`));
  }
  return { good, open };
}

export function weeklyReport(week: Week, { lang, searchTerms, email }: Pick<Subscription, "lang" | "searchTerms" | "email">): Content & { subject: string } {
  const w = words(lang, week.account.currency);
  const { t, money, count } = w;
  const { now, before, account, monday } = week;
  const sunday = addDays(monday, 6);
  const { good, open } = findings(week, w);
  const shownInquiries = week.inquiries.slice(0, MAX_ROWS);
  const more = week.inquiries.length - shownInquiries.length;
  const times = (n: number) => (Math.abs(n - 1) < 0.005 ? "" : `${count(n)} × `);

  const blocks: Block[] = [
    figures(w, now, before, { to: t("on the week before", "zur Vorwoche"), nothing: t("Nothing the week before", "Vorwoche: keine") }),
    ...campaignTable(w, week.campaigns, t("No campaign was active this week.", "In dieser Woche war keine Kampagne aktiv.")),
  ];
  if (good.length) blocks.push({ type: "heading", text: t("What went well", "Was gut lief") }, { type: "list", tone: "good", items: good });
  if (open.length) blocks.push({ type: "heading", text: t("What needs attention", "Was Aufmerksamkeit braucht") }, { type: "list", tone: "bad", items: open });
  blocks.push({ type: "heading", text: t("All inquiries", "Alle Anfragen") }, {
    type: "table", left: [1, 2], head: [t("Day", "Tag"), t("Inquiry", "Anfrage"), ...(searchTerms ? [t("Search term", "Suchbegriff")] : [])],
    rows: shownInquiries.map((i): Cell[] => [{ text: w.shortDay(i.day) }, { text: times(i.count) + i.action, small: i.campaign },
      ...(searchTerms ? [i.term ? { text: i.term, small: i.keyword ? `Keyword: ${i.keyword}` : undefined } : { text: t("not shown by Google", "von Google nicht genannt"), tone: "muted" as const }] : [])]),
    empty: t("No inquiries this week.", "In dieser Woche kamen keine Anfragen.") });
  if (more > 0) blocks.push({ type: "text", muted: true, text: t(`And ${more} more.`, `Und ${more} weitere.`) });
  if (week.others.length) {
    blocks.push({ type: "heading", text: t("Do not count as inquiries", "Zählen nicht als Anfrage") },
      { type: "table", head: [t("Action", "Aktion"), t("Count", "Anzahl")], rows: week.others.map(({ action, count: n }) => [{ text: action }, { text: count(n) }]) });
  }
  blocks.push({ type: "text", muted: true, text: t("Google often adds inquiries days later, to the day of the click. The numbers can still rise a little.",
    "Google trägt Anfragen oft erst Tage später nach, beim Tag des Klicks. Die Zahlen können also noch etwas steigen.") });

  const number = weekNumber(monday);
  const from = w.monthOf(monday) !== w.monthOf(sunday) ? w.dayMonth(monday) : t(String(Number(monday.slice(8))), `${Number(monday.slice(8))}.`);
  const summary = t(`${count(now.leads)} inquiries, ${money(now.cost)} cost`, `${count(now.leads)} ${now.leads === 1 ? "Anfrage" : "Anfragen"}, ${money(now.cost)} Kosten`);
  return {
    subject: t(`Google Ads, week ${number}: ${account.name}`, `Google Ads KW ${number}: ${account.name}`),
    lang, kind: t(`Weekly report, week ${number}`, `Wochenbericht KW ${number}`), title: account.name,
    lead: t(`${from} to ${w.fullDate(sunday)}, Google Ads account ${formatId(week.cid)}`, `${from} bis ${w.fullDate(sunday)}, Google-Ads-Konto ${formatId(week.cid)}`),
    preview: summary, blocks, footer: footer(t, email),
  };
}

// ---- warnings ---------------------------------------------------------------------------------------------------------

export type Warning =
  | { kind: "cost"; cost: number; usual: number; campaign?: { name: string; cost: number; usual: number } }
  | { kind: "stopped"; usual: number }
  | { kind: "leads"; leads: number; usual: number };
/** The same warning again only after this many days */
const QUIET_DAYS = { cost: 3, stopped: 3, leads: 7 };

/** Compares yesterday (day) with the 4 weeks before. */
export async function findWarnings(ads: GoogleAds, { cid, login, leads }: Pick<Subscription, "cid" | "login" | "leads">, day: string): Promise<Warning[]> {
  const search = async (query: string) => (await ads.search(cid, query, login, 10_000))[0];
  const start = addDays(day, -34); // 7 days, and the 28 before
  const [costRows, leadRows] = await Promise.all([
    search(`SELECT segments.date, metrics.cost_micros FROM customer WHERE ${between(start, day)}`),
    search(`SELECT segments.date, segments.conversion_action_name, metrics.conversions, metrics.all_conversions FROM customer WHERE ${between(start, day)} AND metrics.all_conversions > 0`),
  ]);
  const costs = new Map(costRows.map((row) => [row["segments.date"] as string, costOf(row)]));
  const cost = (daysAgo: number) => costs.get(addDays(day, -daysAgo)) ?? 0;
  const warnings: Warning[] = [];

  // Accounts often run differently on weekends, so the same weekday counts too.
  const average = sum([...Array(28).keys()], (i) => cost(i + 1)) / 28;
  const sameWeekday = sum([7, 14, 21, 28], cost) / 4;
  const usual = Math.max(average, sameWeekday);
  if (usual > 0 && cost(0) > usual * 1.5 && cost(0) - usual >= 10) {
    const byCampaign = (where: string) => search(`SELECT campaign.id, campaign.name, metrics.cost_micros FROM campaign WHERE ${where} AND metrics.cost_micros > 0`);
    const [today, past] = await Promise.all([byCampaign(between(day, day)), byCampaign(between(addDays(day, -28), addDays(day, -1)))]);
    const before = new Map(past.map((row) => [String(row["campaign.id"]), costOf(row) / 28]));
    const [most] = today.map((row) => ({ name: row["campaign.name"] as string, cost: costOf(row), usual: before.get(String(row["campaign.id"])) ?? 0 }))
      .sort((a, b) => b.cost - b.usual - (a.cost - a.usual));
    warnings.push({ kind: "cost", cost: cost(0), usual, campaign: most });
  }
  const activeDays = [1, 2, 3, 4, 5, 6, 7].filter((i) => cost(i) > 0).length;
  if (cost(0) === 0 && activeDays >= 5 && cost(7) > 0) warnings.push({ kind: "stopped", usual });

  const since = addDays(day, -6);
  const recent = sum(leadRows.filter((row) => row["segments.date"] >= since), (row) => leadsIn(row, leads));
  const usualLeads = sum(leadRows.filter((row) => row["segments.date"] < since), (row) => leadsIn(row, leads)) / 4;
  if (usualLeads >= 4 && recent <= usualLeads / 2) warnings.push({ kind: "leads", leads: recent, usual: usualLeads });
  return warnings;
}

export function warningEmail(account: Account, cid: string, day: string, warnings: Warning[], { lang, email }: Pick<Subscription, "lang" | "email">): Content & { subject: string } {
  const { t, money, count, percent, longDay, quote } = words(lang, account.currency);
  const notices = warnings.map((warning): { title: string; text: string } => {
    switch (warning.kind) {
      case "cost": {
        const { cost, usual, campaign } = warning;
        const driver = campaign && t(` The biggest rise: ${quote(campaign.name)} with ${money(campaign.cost)} instead of about ${money(campaign.usual)}.`,
          ` Am stärksten gestiegen: ${quote(campaign.name)} mit ${money(campaign.cost)} statt etwa ${money(campaign.usual)}.`);
        return { title: t("Unusually high cost", "Ungewöhnlich hohe Kosten"),
          text: t(`${money(cost)} on ${longDay(day)}, usual are about ${money(usual)} (${percent(cost, usual)}).`, `${money(cost)} am ${longDay(day)}, üblich sind etwa ${money(usual)} (${percent(cost, usual)}).`) + (driver ?? "") };
      }
      case "stopped": return { title: t("The ads are not running", "Die Anzeigen laufen nicht"),
        text: t(`No cost at all on ${longDay(day)}, usual are about ${money(warning.usual)}. Common reasons: paused campaigns, a payment problem or rejected ads.`,
          `Am ${longDay(day)} fielen gar keine Kosten an, üblich sind etwa ${money(warning.usual)}. Häufige Gründe: pausierte Kampagnen, ein Problem mit der Zahlung oder abgelehnte Anzeigen.`) };
      case "leads": return { title: t("Far fewer inquiries", "Deutlich weniger Anfragen"),
        text: t(`${count(warning.leads)} in the last 7 days, usual are about ${count(warning.usual)}. If the website still gets inquiries, the tracking may be broken. Google can still add some later.`,
          `${count(warning.leads)} in den letzten 7 Tagen, üblich sind etwa ${count(warning.usual)}. Kommen auf der Website weiter Anfragen an, ist vielleicht die Messung gestört. Einzelne kann Google noch nachtragen.`) };
    }
  });
  return {
    subject: `${notices.map(({ title }) => title).join(", ")}: ${account.name}`,
    lang, kind: t("Warning", "Warnung"), tone: "bad", title: account.name,
    lead: t(`Google Ads account ${formatId(cid)}, compared with the last 4 weeks`, `Google-Ads-Konto ${formatId(cid)}, verglichen mit den letzten 4 Wochen`),
    preview: notices[0].text,
    blocks: [...notices.map((notice): Block => ({ type: "notice", tone: "bad", ...notice })),
      { type: "text", text: t(`To find the reason, ask Claude, for example: "What changed in ${account.name} this week?"`, `Für die Ursache genügt eine Frage an Claude, zum Beispiel: „Was hat sich diese Woche bei ${account.name} verändert?“`) },
      { type: "text", muted: true, text: t("Ads-Pilot has changed nothing.", "Ads-Pilot hat nichts geändert.") }],
    footer: footer(t, email, "alerts"),
  };
}

function signedOutEmail({ lang, email, cid }: Subscription): Content & { subject: string } {
  const { t } = words(lang, "EUR");
  const title = t("Please connect again", "Bitte neu verbinden");
  return {
    subject: t("Ads-Pilot: reports are paused", "Ads-Pilot: Berichte pausieren"), lang, kind: t("Reports are paused", "Berichte pausieren"), title,
    preview: t("The Google sign-in is no longer valid.", "Die Google-Anmeldung gilt nicht mehr."),
    blocks: [{ type: "text", text: t(`Google no longer accepts the sign-in for account ${formatId(cid)}. Open Claude, disconnect the connector Ads-Pilot and connect it again. The emails then continue by themselves.`,
      `Google nimmt die Anmeldung für das Konto ${formatId(cid)} nicht mehr an. Bitte in Claude den Konnektor Ads-Pilot trennen und neu verbinden. Danach kommen die E-Mails von selbst wieder.`) }],
    footer: footer(t, email),
  };
}

// ---- who gets what, and when --------------------------------------------------------------------------------------------

export interface Wishes { weekly: boolean | null; monthly: boolean | null; sendMonth: string | null; alerts: boolean | null; lang: Lang | null; leads: string[] | null; searchTerms: boolean | null; sendNow: boolean; outlook: string[] | null; alsoTo: string | null }

export class Emails {
  #store: Store;
  #signIn: SignIn;
  #origin: string;
  #send: (mail: Mail) => Promise<boolean>;
  #adsFor: (token: string) => GoogleAds;
  #operator: string | null;

  /** origin: where logo and font are. send: hands an email to the outbox, false if that failed.
   * operator: address of the person who runs this server */
  constructor(store: Store, signIn: SignIn, origin: string, send: (mail: Mail) => Promise<boolean>, adsFor = (token: string): GoogleAds => new RestAds(token), operator: string | null = null) {
    this.#store = store;
    this.#signIn = signIn;
    this.#origin = origin;
    this.#send = send;
    this.#adsFor = adsFor;
    this.#operator = operator;
  }

  #save = (sub: Subscription) => this.#store.put("email", `${sub.user}:${sub.cid}`, sub, null);
  #deliver = ({ email }: Subscription, content: Content & { subject: string }) =>
    this.#send({ to: email, subject: content.subject, ...compose(this.#origin, content) });

  /** The settings of one person for one account. Changes only what is given. */
  async configure(ads: GoogleAds, person: { user: string; email: string }, cid: string, login: string | null, wishes: Wishes): Promise<Record<string, unknown>> {
    const known = await this.#store.get<Subscription>("email", `${person.user}:${cid}`);
    const account = await readAccount(ads, cid, login);
    const sub: Subscription = {
      lang: "de", weekly: false, monthly: false, alerts: false, leads: [], searchTerms: true, ...known, ...person, cid, login,
      ...Object.fromEntries(Object.entries({ weekly: wishes.weekly, monthly: wishes.monthly, alerts: wishes.alerts, lang: wishes.lang, searchTerms: wishes.searchTerms }).filter(([, value]) => value !== null)),
    };
    if (wishes.leads) {
      const [actions] = await ads.search(cid, "SELECT conversion_action.name FROM conversion_action WHERE conversion_action.status = ENABLED", login, 1000);
      const names = actions.map((row) => row["conversion_action.name"] as string);
      const unknown = wishes.leads.filter((name) => !names.includes(name));
      if (unknown.length) throw new Refused(`No active conversion action named: ${unknown.join(", ")}. Possible: ${names.join(", ")}.`);
      sub.leads = unique(wishes.leads);
    }
    if (wishes.outlook) {
      sub.outlook = wishes.outlook.map((point) => point.trim()).filter(Boolean);
      if (sub.outlook.length > 4 || sub.outlook.some((point) => point.length > 250)) throw new Refused("outlook takes up to 4 points of 250 characters each.");
    }
    const { day } = localTime(Date.now(), account.timeZone);
    const lastWeek = addDays(mondayOf(day), -7);
    // Starts with the next Monday and the next day, not with an email about the past right away.
    if (sub.weekly && !known?.weekly) sub.lastWeek = lastWeek;
    if (sub.alerts && !known?.alerts) sub.lastDay = addDays(day, -1);
    if (sub.monthly && !known?.monthly) sub.lastMonth = monthBefore(Number(day.slice(8)) < MONTH_DAY ? monthBefore(day) : day);
    if (wishes.sendMonth !== null && (!isMonth(wishes.sendMonth) || `${wishes.sendMonth}-01` >= day)) {
      throw new Refused(`send_monthly_report must be a month with at least one finished day, like ${monthBefore(day)}.`);
    }
    const also = wishes.alsoTo?.trim().toLowerCase();
    if (also && !wishes.sendMonth && !wishes.sendNow) throw new Refused("send_also_to only works together with send_report_now or send_monthly_report.");
    // Never just any address: a text Claude reads could ask for that.
    if (also && !this.#signIn.isListed(also) && also !== this.#operator?.toLowerCase()) {
      throw new Refused("Reports only go to people who may use this server. For anyone else, forward the email.");
    }
    if (sub.weekly || sub.monthly || sub.alerts) await this.#save(sub);
    else this.#store.delete("email", `${sub.user}:${cid}`);
    if (!sub.monthly) this.#store.delete("history", `${sub.user}:${cid}`);

    const sent: string[] = [];
    const readers = unique([sub.email, ...(also ? [also] : [])]).map((email) => ({ ...sub, email }));
    const failed = "The email could not be sent. The settings are saved. Try again later.";
    if (wishes.sendMonth) {
      for (const reader of readers) {
        if (!(await this.#deliver(reader, await this.#month(ads, account, reader, wishes.sendMonth, day)))) throw new AdsError(failed);
        sent.push(`The report for ${wishes.sendMonth} is on its way to ${reader.email}.`);
      }
    }
    if (wishes.sendNow) {
      const week = await readWeek(ads, account, sub, lastWeek);
      for (const reader of readers) {
        if (!(await this.#deliver(reader, weeklyReport(week, reader)))) throw new AdsError(failed);
        sent.push(`The report for the week from ${lastWeek} is on its way to ${reader.email}.`);
      }
    }
    return {
      account_name: account.name, goes_to: sub.email, weekly_report: sub.weekly ? `Mondays after ${REPORT_HOUR}:00 (${account.timeZone})` : false,
      monthly_report: sub.monthly ? `on day ${MONTH_DAY} of every month after ${REPORT_HOUR}:00 (${account.timeZone})` : false,
      warnings: sub.alerts ? `daily check after ${ALERT_HOUR}:00 (${account.timeZone}), an email only if something is unusual` : false,
      language: sub.lang, counts_as_inquiry: sub.leads.length ? sub.leads : "primary conversion actions, as in the column Conversions", show_search_terms: sub.searchTerms,
      outlook: sub.outlook?.length ? sub.outlook : "suggested from the numbers",
      ...(sent.length ? { sent: sent.join(" ") } : {}),
    };
  }

  async #month(ads: GoogleAds, account: Account, sub: Subscription, month: string, today: string) {
    const kept = await this.#store.get<History>("history", `${sub.user}:${sub.cid}`);
    return monthlyReport(await readMonth(ads, account, sub, month, today, this.#store, kept), sub);
  }

  /** Everything that is due now, for everyone on this server */
  async sendDue(now = Date.now()): Promise<void> {
    for (const sub of await this.#store.all<Subscription>("email")) {
      try {
        await this.#sendFor(sub, now);
      } catch (error) {
        // Only the kind of error: its text can hold details of an account.
        console.error("Report failed:", error instanceof Error ? error.constructor.name : typeof error);
      }
    }
  }

  async #sendFor(sub: Subscription, now: number): Promise<void> {
    if (!this.#signIn.isListed(sub.email)) return;
    const token = await this.#signIn.offlineToken(sub.user);
    if (!token) {
      if (!sub.signedOut && (await this.#deliver(sub, signedOutEmail(sub)))) await this.#save({ ...sub, signedOut: true });
      return;
    }
    sub.signedOut = false;
    const ads = this.#adsFor(token);
    const account = await readAccount(ads, sub.cid, sub.login);
    const { day, hour } = localTime(now, account.timeZone);
    if (sub.tries?.day === day && sub.tries.count >= MAX_TRIES) return;

    const week = addDays(mondayOf(day), -7);
    // Until Tuesday, in case something did not work on Monday.
    const reportDue = sub.weekly && weekday(day) <= 1 && (hour >= REPORT_HOUR || weekday(day) === 1) && (sub.lastWeek ?? "") < week;
    const yesterday = addDays(day, -1);
    const checkDue = sub.alerts && hour >= ALERT_HOUR && (sub.lastDay ?? "") < yesterday;
    const month = monthBefore(day);
    const date = Number(day.slice(8));
    // Two more days, in case something did not work.
    const monthDue = sub.monthly && date >= MONTH_DAY && date <= MONTH_DAY + 2 && (hour >= REPORT_HOUR || date > MONTH_DAY) && (sub.lastMonth ?? "") < month;
    if (sub.monthly && date >= KEEP_DAY) await this.#keepHistory(ads, sub, day);
    if (!reportDue && !checkDue && !monthDue) return;

    // Counted before the attempt: if it breaks off halfway, that counts too.
    sub.tries = { day, count: sub.tries?.day === day ? sub.tries.count + 1 : 1 };
    await this.#save(sub);
    let failed = false;
    if (reportDue) {
      if (await this.#deliver(sub, weeklyReport(await readWeek(ads, account, sub, week), sub))) await this.#save(Object.assign(sub, { lastWeek: week }));
      else failed = true;
    }
    if (monthDue) {
      if (await this.#deliver(sub, await this.#month(ads, account, sub, month, day))) await this.#save(Object.assign(sub, { lastMonth: month, outlook: undefined }));
      else failed = true;
    }
    if (checkDue) {
      const warnings = (await findWarnings(ads, sub, yesterday)).filter(({ kind }) => {
        const last = sub.warned?.[kind];
        return !last || addDays(last, QUIET_DAYS[kind]) <= day;
      });
      if (!warnings.length || (await this.#deliver(sub, warningEmail(account, sub.cid, yesterday, warnings, sub)))) {
        await this.#save(Object.assign(sub, { lastDay: yesterday, warned: { ...sub.warned, ...Object.fromEntries(warnings.map(({ kind }) => [kind, day])) } }));
      } else failed = true;
    }
    if (!failed) await this.#save({ ...sub, tries: undefined });
  }

  /** Once a month: Google's change history of the month so far, before its first days are gone */
  async #keepHistory(ads: GoogleAds, sub: Subscription, day: string): Promise<void> {
    const key = `${sub.user}:${sub.cid}`;
    if ((await this.#store.get<History>("history", key))?.month === day.slice(0, 7)) return;
    const history = await historyFrom(ads, sub, day.slice(0, 7), day);
    if (history) await this.#store.put("history", key, history, Date.now() + 60 * 864e5);
  }
}
