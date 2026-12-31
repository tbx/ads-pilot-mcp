// Copyright (C) 2026 Tobias Leingruber
// SPDX-License-Identifier: AGPL-3.0-only
// Monthly report: what was changed, from our log and from Google, and what may be said about it. The account is invented.
// With PREVIEW=<folder>, the emails are also written there as HTML files.

import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { test } from "node:test";
import { AdsError, type GoogleAds } from "../src/ads.ts";
import { type Change, describeChanges, fromEvent, fromLog, settle } from "../src/changes.ts";
import { Emails, type Subscription } from "../src/emails.ts";
import type { LogEntry } from "../src/engine.ts";
import type { Row } from "../src/format.ts";
import { compose, type Mail } from "../src/mail.ts";
import { effectOf, historyFrom, isMonth, monthBefore, monthlyReport, readMonth } from "../src/monthly.ts";
import { addDays, readAccount, type Totals, words } from "../src/report-parts.ts";

const CID = "1234567890";
const ORIGIN = process.env.PREVIEW_ORIGIN ?? "https://ads.example.com";
const SUB: Subscription = { user: "u1", email: "me@example.com", cid: CID, login: null, lang: "de", weekly: false, monthly: true, alerts: false, leads: [], searchTerms: true };
const NAMES: Record<string, string> = { 1: "Röstkaffee für Cafés", 2: "Kaffee fürs Büro", 3: "Performance Max Deutschland", 4: "Marke Fjord Kaffee", 5: "Kaffee Großhandel" };
const plain = (text: string) => text.replace(/[\u00a0\u202f]/g, " ");
const german = words("de", "EUR");

/** Cost and inquiries per day and campaign */
function onDay(id: number, day: string): [cost: number, leads: number] {
  const number = Number(day.slice(8));
  const december = day >= "2026-12";
  switch (id) {
    case 1: return december && number > 9 ? [44, number % 2] : [46, number % 7 === 0 ? 1 : 0]; // clearly more
    case 2: return [december && number > 14 ? 18 : 30, number % 5 === 0 ? 1 : 0]; // cheaper, too few to tell
    case 3: return [24, number % 2]; // no change
    case 4: return [4, number % 6 === 0 ? 1 : 0];
    default: return day >= "2026-12-16" ? [0, 0] : [9, 0]; // paused
  }
}

const event = (at: string, type: string, campaign: number, fields: string, old: object | null, now: object | null, more: Row = {}): Row => ({
  "change_event.change_date_time": `${at}.123456`, "change_event.client_type": "GOOGLE_ADS_WEB_CLIENT", "change_event.change_resource_type": type,
  "change_event.change_resource_name": `customers/${CID}/${type}/${campaign}/${JSON.stringify(now ?? old)}`, "change_event.resource_change_operation": !old ? "CREATE" : now ? "UPDATE" : "REMOVE",
  "change_event.changed_fields": fields, "change_event.old_resource": old, "change_event.new_resource": now, "campaign.id": campaign, ...more });
const budget = (amount: number) => ({ campaign_budget: { amount_micros: amount * 1e6 } });
const negative = (text: string) => ({ campaign_criterion: { negative: true, keyword: { text, match_type: "PHRASE" }, status: "ENABLED" } });
const API = { "change_event.client_type": "GOOGLE_ADS_API" };

const EVENTS = [
  event("2026-12-15 11:20:00", "CAMPAIGN", 5, "status", { campaign: { status: "ENABLED" } }, { campaign: { status: "PAUSED" } }),
  event("2026-12-14 09:29:59", "CAMPAIGN_BUDGET", 2, "amountMicros", budget(30), budget(20), API), // also in our log
  event("2026-12-28 16:00:00", "CAMPAIGN_BUDGET", 4, "amountMicros", budget(5), budget(8), API), // another tool
  event("2026-12-09 15:00:00", "AD", 1, "responsiveSearchAd.headlines", { ad: {} }, { ad: {} }),
];

const entry = (time: string, tool: string, field: string, old: unknown, now: unknown, more: Partial<LogEntry>): LogEntry => ({ change_id: time + field + String(more.name), time, profile: "server",
  customer_id: "123-456-7890", tool, object: "", field, old, new: now, resource: "", object_type: null, object_id: null, name: null, ...more } as LogEntry);
const excluded = (text: string) => entry("2026-12-09T13:05:00.000Z", "add_negative_keywords", "negative_keyword", null, "added", { object: `negative keyword '${text}' [PHRASE] on campaign '${NAMES[1]}' (1, SEARCH)`,
  resource: `customers/${CID}/campaigns/1`, object_type: "campaign_negative_keyword", object_id: "1", name: `${text} [PHRASE]` });
const LOG: LogEntry[] = [
  ...["kaffeemaschine reparatur", "nespresso kapseln", "kaffee bilder", "kaffee rezepte", "kaffee jobs", "kaffee kurs"].map(excluded),
  entry("2026-12-09T13:10:00.000Z", "add_keywords", "keyword", null, "added, status ENABLED", { object: `keyword 'espressobohnen gastronomie' [PHRASE] in ad group 'Espresso' (campaign '${NAMES[1]}')`, resource: `customers/${CID}/adGroups/77` }),
  entry("2026-12-14T08:30:00.000Z", "set_campaign_budget", "daily_budget", "30.00 EUR", "20.00 EUR", { object: `daily budget of campaign '${NAMES[2]}'`, resource: `customers/${CID}/campaignBudgets/7`, object_type: "campaign_budget", object_id: "2", name: NAMES[2] }),
  entry("2026-12-14T08:40:00.000Z", "unlock_account", "changes_allowed", false, true, { object_type: "account" }),
  entry("2026-12-14T08:50:00.000Z", "set_campaign_budget", "daily_budget", "1.00 EUR", "2.00 EUR", { customer_id: "999-999-9999", object_type: "campaign_budget", object_id: "2" }),
];

function account({ rows = EVENTS, broken = false }: { rows?: Row[]; broken?: boolean } = {}) {
  const asked: string[] = [];
  const search = async (_cid: string, query: string): Promise<[Row[], boolean]> => {
    asked.push(query);
    const [, from, to] = /BETWEEN '(\S+)' AND '(\S+)'/.exec(query) ?? [];
    const daily = (row: (id: number, day: string) => Row | null) => {
      const list: Row[] = [];
      for (let day = from; day <= to; day = addDays(day, 1)) for (const id of [1, 2, 3, 4, 5]) list.push({ ...row(id, day), "segments.date": day, "campaign.id": id, "campaign.name": NAMES[id] });
      return list;
    };
    if (query.includes("FROM customer LIMIT 1")) return [[{ "customer.descriptive_name": "Fjord Kaffee GmbH", "customer.currency_code": "EUR", "customer.time_zone": "Europe/Berlin", "customer.manager": false }], false];
    if (query.includes("FROM change_event")) {
      if (broken) throw new AdsError("no");
      const [, start, end] = />= '(.+?)' .*<= '(.+?)'/.exec(query)!;
      return [rows.filter((row) => row["change_event.change_date_time"] >= start && row["change_event.change_date_time"] <= `${end}.9`), false];
    }
    if (query.includes("click_type") || query.includes("FROM conversion_action")) return [[], false];
    if (query.includes("FROM ad_group ")) return [[{ "ad_group.id": 77, "campaign.id": 1 }], false];
    if (query.includes("metrics.clicks")) return [daily((id, day) => ({ "metrics.cost_micros": onDay(id, day)[0] * 1e6, "metrics.clicks": Math.round(onDay(id, day)[0] / 1.4) })), false];
    if (query.includes("metrics.conversions")) return [daily((id, day) => ({ "segments.conversion_action_name": "Anfrage", "metrics.conversions": onDay(id, day)[1], "metrics.all_conversions": onDay(id, day)[1] })), false];
    if (query.includes("lost_impression_share")) return [Object.keys(NAMES).map((id) => ({ "campaign.id": id, "metrics.search_budget_lost_impression_share": id === "3" ? 0.23 : 0.02, "metrics.search_rank_lost_impression_share": id === "1" ? 0.52 : 0.1 })), false];
    if (query.includes("all_conversions = 0")) return [[["kaffeemaschine kaufen", 41], ["espresso", 38], ["kaffee", 2]].map(([term, cost]) => ({ "search_term_view.search_term": term, "metrics.cost_micros": Number(cost) * 1e6 })), false];
    if (query.includes("FROM search_term_view")) return [[{ "search_term_view.search_term": "espresso" }], false];
    return [Object.entries(NAMES).map(([id, name]) => ({ "campaign.id": id, "campaign.name": name, "campaign.status": id === "5" ? "PAUSED" : "ENABLED" })), false];
  };
  return { ads: { search } as unknown as GoogleAds, asked };
}
const log = (entries = LOG) => ({ since: async (time: string) => entries.filter((e) => e.time >= time) });

async function report({ month = "2026-12", today = "2027-01-03", ads = account().ads, entries = LOG, kept = null as Awaited<ReturnType<typeof historyFrom>>, lang = "de" as "de" | "en", name = "", more = {} as Partial<Subscription> } = {}) {
  const data = await readMonth(ads, await readAccount(ads, CID, null), SUB, month, today, log(entries), kept);
  const content = monthlyReport(data, { ...SUB, lang, ...more });
  const made = compose(ORIGIN, content);
  assert.doesNotMatch(made.text + made.html, /Claude|@example/, "clients read this: no hints for the user");
  if (process.env.PREVIEW && name) writeFileSync(`${process.env.PREVIEW}/${name}.html`, made.html);
  return { data, subject: content.subject, html: made.html, text: plain(made.text) };
}

test("the three most important changes, from both sources, and an outlook the numbers support", async () => {
  const kept = await historyFrom(account().ads, SUB, "2026-12", "2026-12-15");
  const { data, subject, html, text } = await report({ kept, name: "monatsbericht" });
  assert.equal(subject, "Google Ads Dezember 2026: Fjord Kaffee GmbH");
  assert.deepEqual([...data.changes.keys()].sort(), ["1", "2", "4", "5"]);
  assert.equal(data.changes.get("2")!.length, 1, "what is in both sources counts once");
  const part = (title: string) => text.split(`${title}\n`)[1].split("\n\n")[0].split("\n").filter((line) => line.startsWith("- "));
  const changes = part("WICHTIGSTE ÄNDERUNGEN");
  assert.equal(changes.length, 3, text);
  assert.match(changes[0], /^- „Röstkaffee für Cafés“: Suchbegriffe ausgeschlossen \(6\)\. Keywords hinzugefügt \(1\)\. Danach: 11 statt 3 Anfragen in 3 Wochen\.$/);
  assert.equal(changes[1], "- Kampagne pausiert: „Kaffee Großhandel“");
  assert.equal(changes[2], "- „Kaffee fürs Büro“: Tagesbudget 20 € statt 30 €");
  assert.deepEqual(part("WIE ES WEITERGEHT"), [
    "- Mehr Budget für „Performance Max Deutschland“ prüfen: 23 % der möglichen Einblendungen entfielen wegen des Budgets.",
    "- Anzeigen und Zielseite von „Röstkaffee für Cafés“ verbessern: 52 % der möglichen Einblendungen entfielen wegen eines zu niedrigen Anzeigenrangs.",
    "- Teure Suchbegriffe ohne Conversion prüfen: „kaffeemaschine kaufen“ (41 €).",
  ]);
  assert.doesNotMatch(text, /je \d|changes_allowed/);
  assert.match(text, /beweist keine Ursache/);
  assert.ok(html.length < 100_000, "Gmail cuts longer emails off");
  assert.doesNotMatch((await report({ lang: "en", name: "monthly-report-en" })).text, /Anfragen|Tagesbudget|Änderung|prüfen/);
});

test("the outlook: own words win, new campaigns are named as a test, search terms can be left out", async () => {
  const own = (await report({ more: { outlook: ["Neue Zielseite für Cafés"] } })).text;
  assert.match(own, /WIE ES WEITERGEHT\n- Neue Zielseite für Cafés\n/);
  const started = event("2026-12-18 10:00:00", "CAMPAIGN", 4, "status", { campaign: { status: "PAUSED" } }, { campaign: { status: "ENABLED" } });
  assert.match((await report({ ads: account({ rows: [started] }).ads })).text, /- Im Test seit dem 18\. Dezember: „Marke Fjord Kaffee“\. Bisher 5 Anfragen für 124 €\./);
  assert.match((await report({ more: { searchTerms: false } })).text, /- Teure Suchbegriffe ohne Conversion prüfen\.\n/);
});

test("without changes or change history, the report still goes out", async () => {
  assert.doesNotMatch((await report({ ads: account({ broken: true }).ads, entries: [] })).text, /WICHTIGSTE/);
});

test("a month that is not over is compared with the same days before", async () => {
  const { text, data } = await report({ today: "2026-12-29" });
  assert.deepEqual([data.last, data.whole], ["2026-12-28", false]);
  assert.match(text, /zu den gleichen Tagen im November/);
  assert.match(text, /1\. bis 28\. Dezember 2026/);
});

test("before and after: whole weeks, and a difference has to be more than chance", () => {
  const days = (before: number, after: number, cost = [10, 10]) => {
    const list = new Map<string, Totals>();
    for (let i = 1; i <= 14; i++) {
      list.set(addDays("2026-12-15", -i), { cost: cost[0], clicks: 1, leads: before / 14 });
      list.set(addDays("2026-12-15", i), { cost: cost[1], clicks: 1, leads: after / 14 });
    }
    return list;
  };
  const effect = (before: number, after: number, cost?: number[], tracking?: string[]) => effectOf(days(before, after, cost), ["2026-12-15"], "2026-12-29", tracking) as any;
  assert.deepEqual(effect(3, 6).verdict, "unclear");
  assert.deepEqual([effect(12, 16).verdict, effect(12, 16).cheaper], ["same", null]);
  assert.deepEqual([effect(10, 25).verdict, effect(10, 25).cheaper], ["more", true]);
  assert.deepEqual([effect(25, 10).verdict, effect(25, 10).cheaper], ["fewer", false]);
  assert.deepEqual([effect(20, 45, [10, 40]).verdict, effect(20, 45, [10, 40]).cheaper], ["more", false], "more, but dearer");
  assert.equal(effect(10, 25, undefined, ["2026-12-20"]).verdict, "tracking");
  assert.deepEqual([effect(0, 5, [0, 10]).kind, effect(5, 0, [10, 0]).kind], ["started", "stopped"]);
  assert.deepEqual(effectOf(days(5, 5), ["2026-12-15"], "2026-12-21"), { kind: "early", days: 6 });
  assert.equal((effectOf(days(5, 5), ["2026-12-15"], "2026-12-28") as any).days, 7);
});

test("several changes of the same thing become one, and what was taken back disappears", () => {
  const change = (at: string, from: unknown, to: unknown, more: Partial<Change> = {}): Change => ({ at, place: null, what: "budget", key: "", name: null, from, to, ...more });
  assert.deepEqual(settle([change("2", 20, 30), change("1", 10, 20)]).left.map(({ from, to }) => [from, to]), [[10, 30]]);
  assert.deepEqual(settle([change("1", 10, 20), change("2", 20, 10)]), { left: [], undone: 2 });
  const say = (list: Change[]) => describeChanges(list, german).map(plain);
  const state = (strategy: string, target: number | null) => ({ strategy, target_cpa: target });
  assert.deepEqual(say([change("1", state("TARGET_SPEND", null), state("MAXIMIZE_CONVERSIONS", 30), { what: "strategy" })]), ["Gebotsstrategie Conversions maximieren, Ziel 30 € statt Klicks maximieren"]);
  assert.deepEqual(say([change("1", null, 30, { what: "cpa" })]), ["Zielkosten pro Conversion 30 € (neu)"]);
  assert.deepEqual(say([change("1", null, "PAUSED", { what: "campaign" })]), ["Neue Kampagne angelegt, noch pausiert"]);
  assert.deepEqual(say([change("1", null, "ENABLED", { what: "keyword", name: "a", auto: true })]), ["Keywords hinzugefügt (automatisch durch Google) (1)"]);
});

test("changes as Google and our log write them", () => {
  const first = (row: Row) => { const [{ what, from, to, name }] = fromEvent(row); return [what, from, to, name]; };
  assert.deepEqual(first(event("2026-12-01 10:00:00", "CAMPAIGN_CRITERION", 1, "", null, negative("gratis"))), ["negative", null, "ENABLED", "gratis"]);
  assert.deepEqual(first(event("2026-12-01 10:00:00", "CAMPAIGN_CRITERION", 1, "", negative("gratis"), null)), ["negative", "ENABLED", null, "gratis"]);
  assert.deepEqual(first(event("2026-12-01 10:00:00", "CAMPAIGN", 1, "maximizeConversions.targetCpaMicros", { campaign: { maximize_conversions: { target_cpa_micros: 3e7 } } },
    { campaign: { maximize_conversions: { target_cpa_micros: 2e7 } } })), ["cpa", 30, 20, null]);
  assert.deepEqual(first(event("2026-12-01 10:00:00", "CAMPAIGN_ASSET", 1, "", null, {})), ["assets", undefined, undefined, null]);
  assert.deepEqual(fromEvent(event("2026-12-01 10:00:00", "CAMPAIGN_BUDGET", 1, "", null, budget(5))), []);
  const stamp = () => "2026-12-01 10:00:00";
  const reverted = fromLog({ ...LOG[0], tool: "revert_change", original_tool: "add_negative_keywords", old: "present", new: "removed" }, stamp)!;
  assert.deepEqual(settle([fromLog(LOG[0], stamp)!, { ...reverted, at: "2026-12-02 10:00:00" }]), { left: [], undone: 2 });
  assert.deepEqual(fromLog(entry("2026-12-01T09:00:00.000Z", "set_status", "status", "ENABLED", "PAUSED", { object: "keyword 'kaffee' [BROAD] in ad group 'X' (campaign 'Y')", resource: `customers/${CID}/adGroupCriteria/77~5`,
    object_type: "keyword", object_id: "77~5", name: "kaffee" }), stamp), { at: stamp(), place: { adGroup: "77" }, what: "keyword", key: "keyword 'kaffee' [BROAD] in ad group 'X' (campaign 'Y')", name: "kaffee", from: "ENABLED", to: "PAUSED" });
});

test("the clock: on the 3rd, once, and the history is kept in time", async () => {
  assert.deepEqual([isMonth("2026-12"), isMonth("2026-13"), monthBefore("2027-01-03")], [true, false, "2026-12"]);
  const saved = new Map<string, any>([["email", { ...SUB, lastMonth: "2026-11" }]]);
  const store: any = { ...log(), all: async () => [structuredClone(saved.get("email"))], get: async (kind: string) => saved.get(kind) ?? null, put: async (kind: string, _key: string, value: unknown) => void saved.set(kind, structuredClone(value)) };
  const { ads, asked } = account();
  const sent: Mail[] = [];
  const emails = new Emails(store, { isListed: () => true, offlineToken: async () => "google" } as any, ORIGIN, async (mail) => !!sent.push(mail), () => ads);
  const at = async (time: string) => { sent.length = asked.length = 0; await emails.sendDue(Date.parse(`${time}:00+01:00`)); return sent.map(({ subject }) => subject); };
  const history = () => asked.filter((query) => query.includes("change_event")).length;

  assert.deepEqual([await at("2026-12-14T09:05"), history()], [[], 0]);
  assert.deepEqual([await at("2026-12-15T00:05"), history()], [[], 1]);
  assert.deepEqual([await at("2026-12-15T01:05"), history()], [[], 0]);
  assert.deepEqual([saved.get("history").from, saved.get("history").to], ["2026-12-01", "2026-12-14"]);
  assert.deepEqual(await at("2027-01-02T09:05"), []);
  assert.deepEqual(await at("2027-01-03T06:05"), []);
  assert.deepEqual(await at("2027-01-03T07:05"), ["Google Ads Dezember 2026: Fjord Kaffee GmbH"]);
  assert.deepEqual(await at("2027-01-03T08:05"), []);
});
