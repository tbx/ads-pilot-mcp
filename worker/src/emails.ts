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
import { changesAndOutlook, historyFrom, type History, isMonth, monthBefore, monthlyReport, type Period, readMonth, readPeriod } from "./monthly.ts";
import type { SignIn } from "./oauth.ts";
import { type Account, addDays, between, CALL, callNote, campaignTable, costOf, type Counting, figures, leadsIn, localTime, mondayOf, newsletter, type OtherAction, otherActions, readAccount, readConversions, sum, type Totals,
  weekday, weekNumber, words } from "./report-parts.ts";
import type { Store } from "./store.ts";

/** What one person wants to get about one account */
export interface Subscription extends Counting {
  user: string; email: string; lang: Lang;
  weekly: boolean; alerts: boolean;
  searchTerms: boolean;
  /** Every month. Missing in settings from before the monthly report */
  monthly?: boolean;
  /** Own words for the outlook of the next report, instead of what the numbers suggest */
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

const isAutomatic = ({ weekly, monthly, alerts }: Subscription) => weekly || !!monthly || alerts;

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
  campaigns: Campaign[]; inquiries: Inquiry[]; others: OtherAction[];
}

const CONVERSIONS = "segments.date, segments.conversion_action_name, campaign.id, campaign.name, metrics.conversions, metrics.all_conversions";

export async function readWeek(ads: GoogleAds, account: Account, reader: Counting, monday: string): Promise<Week> {
  const { cid, login, leads } = reader;
  const sunday = addDays(monday, 6);
  const [week, weekBefore] = [between(monday, sunday), between(addDays(monday, -7), addDays(monday, -1))];
  const search = async (query: string, maxRows = 5000) => (await ads.search(cid, query, login, maxRows))[0];
  // Google does not offer these in every account. The report works without them.
  const ifPossible = (query: string, maxRows?: number) => search(query, maxRows).catch((error) => { if (error instanceof AdsError) return []; throw error; });
  const costs = (where: string) => search(`SELECT campaign.id, campaign.name, metrics.cost_micros, metrics.clicks FROM campaign WHERE ${where} AND metrics.impressions > 0`);

  const [cost, costBefore, conversions, searchTerms, pmaxTerms] = await Promise.all([
    costs(week), costs(weekBefore), readConversions(ads, reader, addDays(monday, -7), sunday),
    ifPossible(`SELECT ${CONVERSIONS}, segments.keyword.info.text, search_term_view.search_term FROM search_term_view WHERE ${week} AND metrics.all_conversions > 0`),
    ifPossible(`SELECT ${CONVERSIONS}, campaign_search_term_view.search_term FROM campaign_search_term_view WHERE ${week} ` +
      "AND campaign.advertising_channel_type = PERFORMANCE_MAX AND metrics.all_conversions > 0"),
  ]);

  const [converted, convertedBefore] = [conversions.rows.filter((row) => row["segments.date"] >= monday), conversions.rows.filter((row) => row["segments.date"] < monday)];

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

  const all = [...campaigns.values()];
  return {
    account, cid, monday,
    now: { cost: sum(all, (c) => c.cost), clicks: sum(all, (c) => c.clicks), leads: sum(all, (c) => c.leads) },
    before: { cost: sum(all, (c) => c.costBefore), clicks: sum(costBefore, (r) => r["metrics.clicks"] ?? 0), leads: sum(all, (c) => c.leadsBefore) },
    campaigns: all.filter((c) => c.cost > 0 || c.leads > 0).sort((a, b) => b.leads - a.leads || b.cost - a.cost),
    inquiries, others: conversions.others,
  };
}

// ---- weekly report ------------------------------------------------------------------------------------------------

export function weeklyReport(week: Week, period: Period, { lang, searchTerms, outlook }: Pick<Subscription, "lang" | "searchTerms" | "outlook">): Content & { subject: string } {
  const w = words(lang, week.account.currency);
  const { t, money, count } = w;
  const { now, before, account, monday } = week;
  const sunday = addDays(monday, 6);
  const shownInquiries = week.inquiries.slice(0, MAX_ROWS);
  const more = week.inquiries.length - shownInquiries.length;
  const times = (n: number) => (Math.abs(n - 1) < 0.005 ? "" : `${count(n)} × `);

  const [days, daysBefore]: [string, string][] = [[monday, sunday], [addDays(monday, -7), addDays(monday, -1)]];
  const weekBefore = t("Week before", "Vorwoche");
  const signUps = newsletter(w, week.others, days, daysBefore, weekBefore);
  const blocks: Block[] = [
    figures(w, now, before, { to: t("on the week before", "zur Vorwoche"), name: weekBefore }, signUps?.total),
    ...campaignTable(w, week.campaigns, t("No campaign was active this week.", "In dieser Woche war keine Kampagne aktiv.")),
  ];
  blocks.push({ type: "heading", text: t("All inquiries", "Alle Anfragen") }, {
    type: "table", left: [1, 2], head: [t("Day", "Tag"), t("Inquiry", "Anfrage"), ...(searchTerms ? [t("Search term", "Suchbegriff")] : [])],
    rows: shownInquiries.map((i): Cell[] => [{ text: w.shortDay(i.day) }, { text: times(i.count) + (i.action === CALL ? t("Call from the ad", "Anruf über Anzeige") : i.action), small: i.campaign },
      ...(searchTerms ? [i.term ? { text: i.term, small: i.keyword ? `Keyword: ${i.keyword}` : undefined } : { text: t("not shown by Google", "von Google nicht genannt"), tone: "muted" as const }] : [])]),
    empty: t("No inquiries this week.", "In dieser Woche kamen keine Anfragen.") });
  if (more > 0) blocks.push({ type: "text", muted: true, text: t(`And ${more} more.`, `Und ${more} weitere.`) });
  blocks.push(...(signUps?.blocks ?? []), ...otherActions(w, week.others, days, daysBefore, weekBefore));
  blocks.push(...changesAndOutlook(period, w, { searchTerms, outlook }).blocks);
  blocks.push({ type: "text", muted: true, text: t("Google often adds inquiries days later, to the day of the click. The numbers can still rise a little.",
    "Google trägt Anfragen oft erst Tage später nach, beim Tag des Klicks. Die Zahlen können also noch etwas steigen.") + (week.inquiries.some(({ action }) => action === CALL) ? ` ${callNote(w)}` : "") });

  const number = weekNumber(monday);
  const from = w.monthOf(monday) !== w.monthOf(sunday) ? w.dayMonth(monday) : t(String(Number(monday.slice(8))), `${Number(monday.slice(8))}.`);
  const summary = t(`${count(now.leads)} inquiries, ${money(now.cost)} cost`, `${count(now.leads)} ${now.leads === 1 ? "Anfrage" : "Anfragen"}, ${money(now.cost)} Kosten`);
  return {
    subject: t(`Google Ads, week ${number}: ${account.name}`, `Google Ads KW ${number}: ${account.name}`),
    lang, kind: t(`Weekly report, week ${number}`, `Wochenbericht KW ${number}`), title: account.name,
    lead: t(`${from} to ${w.fullDate(sunday)}, Google Ads account ${formatId(week.cid)}`, `${from} bis ${w.fullDate(sunday)}, Google-Ads-Konto ${formatId(week.cid)}`),
    preview: summary, blocks,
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
export async function findWarnings(ads: GoogleAds, reader: Counting, day: string): Promise<Warning[]> {
  const { cid, login, leads } = reader;
  const search = async (query: string) => (await ads.search(cid, query, login, 10_000))[0];
  const start = addDays(day, -34); // 7 days, and the 28 before
  const [costRows, { rows: leadRows }] = await Promise.all([
    search(`SELECT segments.date, metrics.cost_micros FROM customer WHERE ${between(start, day)}`),
    readConversions(ads, reader, start, day),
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

export function warningEmail(account: Account, cid: string, day: string, warnings: Warning[], { lang }: Pick<Subscription, "lang">): Content & { subject: string } {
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
      { type: "text", muted: true, text: t("Ads-Pilot has changed nothing.", "Ads-Pilot hat nichts geändert.") }],
  };
}

function signedOutEmail({ lang, cid }: Subscription): Content & { subject: string } {
  const { t } = words(lang, "EUR");
  const title = t("Please connect again", "Bitte neu verbinden");
  return {
    subject: t("Ads-Pilot: reports are paused", "Ads-Pilot: Berichte pausieren"), lang, kind: t("Reports are paused", "Berichte pausieren"), title,
    preview: t("The Google sign-in is no longer valid.", "Die Google-Anmeldung gilt nicht mehr."),
    blocks: [{ type: "text", text: t(`Google no longer accepts the sign-in for account ${formatId(cid)}. Open Claude, disconnect the connector Ads-Pilot and connect it again. The emails then continue by themselves.`,
      `Google nimmt die Anmeldung für das Konto ${formatId(cid)} nicht mehr an. Bitte in Claude den Konnektor Ads-Pilot trennen und neu verbinden. Danach kommen die E-Mails von selbst wieder.`) }],
  };
}

// ---- who gets what, and when --------------------------------------------------------------------------------------------

export interface Wishes { weekly: boolean | null; monthly: boolean | null; sendMonth: string | null; alerts: boolean | null; lang: Lang | null; leads: string[] | null; calls: boolean | null; others: string[] | null; searchTerms: boolean | null; sendNow: boolean; outlook: string[] | null; sendTo: string | null; alsoTo: string | null }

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
  /** Never just any address: a text Claude reads could ask for that. */
  #mayGet = (address: string) => this.#signIn.isListed(address) || address === this.#operator?.toLowerCase();
  /** Where the emails of a person go: the address they chose for all their accounts, or the one they signed in with */
  async #addressOf({ user, email }: { user: string; email: string }): Promise<string> {
    const chosen = await this.#store.get<string>("address", user);
    return chosen && this.#mayGet(chosen) ? chosen : email;
  }
  async #deliver(sub: Subscription, content: Content & { subject: string }, to?: string): Promise<boolean> {
    return this.#send({ to: to ?? (await this.#addressOf(sub)), subject: content.subject, ...compose(this.#origin, content) });
  }

  /** The settings of one person for one account. Changes only what is given. */
  async configure(ads: GoogleAds, person: { user: string; email: string }, cid: string, login: string | null, wishes: Wishes): Promise<Record<string, unknown>> {
    const known = await this.#store.get<Subscription>("email", `${person.user}:${cid}`);
    const account = await readAccount(ads, cid, login);
    const sub: Subscription = {
      lang: "de", weekly: false, monthly: false, alerts: false, leads: [], searchTerms: true, ...known, ...person, cid, login,
      ...Object.fromEntries(Object.entries({ weekly: wishes.weekly, monthly: wishes.monthly, alerts: wishes.alerts, lang: wishes.lang, calls: wishes.calls, searchTerms: wishes.searchTerms }).filter(([, value]) => value !== null)),
    };
    if (wishes.leads || wishes.others) {
      const [actions] = await ads.search(cid, "SELECT conversion_action.name FROM conversion_action WHERE conversion_action.status = ENABLED", login, 1000);
      const names = actions.flatMap((row) => (row["conversion_action.name"] as string | undefined) ?? []);
      // Google's own names have spaces that do not break. Nobody can type them.
      const plain = (name: string) => name.replace(/\s+/g, " ").trim();
      const real = (wished: string[]) => unique(wished.map((name) => names.find((known) => plain(known) === plain(name)) ?? name));
      const [leads, others] = [real(wishes.leads ?? []), real(wishes.others ?? [])];
      const unknown = [...leads, ...others].filter((name) => !names.includes(name));
      if (unknown.length) throw new Refused(`No active conversion action named: ${unknown.join(", ")}. Possible: ${names.join(", ")}.`);
      if (wishes.leads) sub.leads = leads;
      if (wishes.others) sub.others = others;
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
    const sendTo = wishes.sendTo?.trim().toLowerCase();
    if ([also, sendTo].some((address) => address && !this.#mayGet(address))) {
      throw new Refused("Reports only go to people who may use this server. For anyone else, forward the email.");
    }
    // What counts stays saved, even if nothing is sent by itself.
    const keep = () => isAutomatic(sub) || sub.leads.length || sub.others?.length || sub.calls === false || sub.outlook?.length || !sub.searchTerms || sub.lang !== "de";
    const save = async () => { if (keep()) await this.#save(sub); else this.#store.delete("email", `${sub.user}:${cid}`); };
    await save();
    if (!sub.monthly) this.#store.delete("history", `${sub.user}:${cid}`);

    const sent: string[] = [];
    if (sendTo && sendTo !== sub.email.toLowerCase()) await this.#store.put("address", sub.user, sendTo, null);
    else if (sendTo !== undefined) this.#store.delete("address", sub.user);
    const address = await this.#addressOf(sub);
    const readers = unique([address, ...(also ? [also] : [])]);
    const failed = "The email could not be sent. The settings are saved. Try again later.";
    if (wishes.sendMonth) {
      const content = await this.#month(ads, account, sub, wishes.sendMonth, day);
      for (const reader of readers) {
        if (!(await this.#deliver(sub, content, reader))) throw new AdsError(failed);
        sent.push(`The report for ${wishes.sendMonth} is on its way to ${reader}.`);
      }
    }
    if (wishes.sendNow) {
      const content = await this.#week(ads, account, sub, lastWeek, day);
      for (const reader of readers) {
        if (!(await this.#deliver(sub, content, reader))) throw new AdsError(failed);
        sent.push(`The report for the week from ${lastWeek} is on its way to ${reader}.`);
      }
    }
    // The outlook is for one report. Without automatic ones, that was this.
    if (sent.length && !isAutomatic(sub) && sub.outlook) {
      sub.outlook = undefined;
      await save();
    }
    return {
      account_name: account.name, goes_to: address, weekly_report: sub.weekly ? `Mondays after ${REPORT_HOUR}:00 (${account.timeZone})` : false,
      monthly_report: sub.monthly ? `on day ${MONTH_DAY} of every month after ${REPORT_HOUR}:00 (${account.timeZone})` : false,
      warnings: sub.alerts ? `daily check after ${ALERT_HOUR}:00 (${account.timeZone}), an email only if something is unusual` : false,
      language: sub.lang, counts_as_inquiry: sub.leads.length ? sub.leads : "primary conversion actions, as in the column Conversions", count_calls: sub.calls !== false,
      other_actions: sub.others?.length ? sub.others : "all, except clicks around in the Google Maps entry", show_search_terms: sub.searchTerms,
      outlook: sub.outlook?.length ? sub.outlook : "suggested from the numbers",
      ...(sent.length ? { sent: sent.join(" ") } : {}),
    };
  }

  async #week(ads: GoogleAds, account: Account, sub: Subscription, monday: string, today: string) {
    return weeklyReport(...(await Promise.all([readWeek(ads, account, sub, monday), readPeriod(ads, account, sub, [monday, addDays(monday, 6)], today, this.#store)])), sub);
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
    if (!isAutomatic(sub) || !this.#signIn.isListed(sub.email)) return;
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
      if (await this.#deliver(sub, await this.#week(ads, account, sub, week, day))) await this.#save(Object.assign(sub, { lastWeek: week, outlook: undefined }));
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
