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
    if (query.includes("FROM ad_group ")) return [[{ "ad_group.id": 77, "campaign.id": 1 }], false];
    if (query.includes("metrics.clicks")) return [daily((id, day) => ({ "metrics.cost_micros": onDay(id, day)[0] * 1e6, "metrics.clicks": Math.round(onDay(id, day)[0] / 1.4) })), false];
    if (query.includes("metrics.conversions")) return [daily((id, day) => ({ "segments.conversion_action_name": "Anfrage", "metrics.conversions": onDay(id, day)[1], "metrics.all_conversions": onDay(id, day)[1] })), false];
    return [Object.entries(NAMES).map(([id, name]) => ({ "campaign.id": id, "campaign.name": name })), false];
  };
  return { ads: { search } as unknown as GoogleAds, asked };
}
const log = (entries = LOG) => ({ since: async (time: string) => entries.filter((e) => e.time >= time) });

async function report({ month = "2026-12", today = "2027-01-03", ads = account().ads, entries = LOG, kept = null as Awaited<ReturnType<typeof historyFrom>>, lang = "de" as "de" | "en", name = "" } = {}) {
  const data = await readMonth(ads, await readAccount(ads, CID, null), SUB, month, today, log(entries), kept);
  const content = monthlyReport(data, { ...SUB, lang });
  const made = compose(ORIGIN, content);
  if (process.env.PREVIEW && name) writeFileSync(`${process.env.PREVIEW}/${name}.html`, made.html);
  return { data, subject: content.subject, html: made.html, text: plain(made.text) };
}

test("the report lists changes from both sources once, and says only what the numbers show", async () => {
  const kept = await historyFrom(account().ads, SUB, "2026-12", "2026-12-15");
  const { data, subject, html, text } = await report({ kept, name: "monatsbericht" });
  assert.equal(subject, "Google Ads Dezember 2026: Fjord Kaffee GmbH");
  assert.deepEqual([...data.changes.keys()].sort(), ["1", "2", "4", "5"]);
  for (const part of ["1. bis 31. Dezember 2026", "Suchbegriffe ausgeschlossen (6): „kaffeemaschine reparatur“, „nespresso kapseln“, „kaffee bilder“, „kaffee rezepte“, 2 weitere",
    "Keywords hinzugefügt: „espressobohnen gastronomie“", "Anzeigen überarbeitet", "Tagesbudget: 20 € statt 30 €", "Kampagne pausiert", "Tagesbudget: 8 € statt 5 €",
    "11. bis 31. Dezember im Vergleich zu 18. November bis 8. Dezember: 11 statt 3 Anfragen", "Zu wenige Anfragen, um eine Wirkung zu erkennen.",
    "Seitdem fallen keine Kosten mehr an. In den 14 Tagen davor: 0 Anfragen für 126 €.", "noch keine volle Woche", "beweist keine Ursache", "Schalte den Monatsbericht"]) assert.ok(text.includes(part), `${part}\n${text}`);
  assert.equal(text.match(/Tagesbudget: 20 €/g)!.length, 1);
  assert.doesNotMatch(text, /30 Tage lang|changes_allowed|Noch offen/, "nothing is missing, nothing about ads-pilot itself");
  assert.ok(html.length < 100_000, "Gmail cuts longer emails off");
  assert.doesNotMatch((await report({ lang: "en", name: "monthly-report-en" })).text, /Anfragen|Tagesbudget|Änderung/);
});

test("what is missing is said openly", async () => {
  assert.match((await report()).text, /Änderungen vor dem 5\. Dezember sind nur aufgeführt, wenn sie über Ads-Pilot liefen/);
  assert.match((await report({ ads: account({ broken: true }).ads })).text, /Der Änderungsverlauf von Google war nicht lesbar/);
  const old = await report({ month: "2026-10", entries: [] });
  assert.match(old.text, /keine Änderungen bekannt[\s\S]*Andere zeigt Google nur 30 Tage lang/);
});

test("a month that is not over is compared with the same days before", async () => {
  const { text, data } = await report({ today: "2026-12-29" });
  assert.deepEqual([data.last, data.whole], ["2026-12-28", false]);
  assert.match(text, /zu den gleichen Tagen im November/);
  assert.match(text, /1\. bis 28\. Dezember 2026/);
});

test("changes from the last days of a month come again in the next report", async () => {
  const { text } = await report({ month: "2027-01", today: "2027-02-03", entries: [{ ...LOG[7], time: "2026-12-29T10:00:00.000Z" }] });
  assert.match(text, /NOCH OFFEN AUS DEM DEZEMBER[\s\S]*Kaffee fürs Büro \(29\. Dezember\)[\s\S]*Tagesbudget/);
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
  assert.deepEqual(say([change("1", state("TARGET_SPEND", null), state("MAXIMIZE_CONVERSIONS", 30), { what: "strategy" })]), ["Gebotsstrategie: Conversions maximieren, Ziel 30 € statt Klicks maximieren"]);
  assert.deepEqual(say([change("1", null, 30, { what: "cpa" })]), ["Zielkosten pro Conversion: 30 € (neu)"]);
  assert.deepEqual(say([change("1", null, "PAUSED", { what: "campaign" })]), ["Neue Kampagne angelegt, noch pausiert"]);
  assert.deepEqual(say([change("1", null, "ENABLED", { what: "keyword", name: "a", auto: true })]), ["Keywords hinzugefügt (automatisch durch Google): „a“"]);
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
  assert.deepEqual([saved.get("history").from, saved.get("history").to], ["2026-11-24", "2026-12-14"]);
  assert.deepEqual(await at("2027-01-02T09:05"), []);
  assert.deepEqual(await at("2027-01-03T06:05"), []);
  assert.deepEqual(await at("2027-01-03T07:05"), ["Google Ads Dezember 2026: Fjord Kaffee GmbH"]);
  assert.doesNotMatch(sent[0].text, /30 Tage lang/);
  assert.deepEqual(await at("2027-01-03T08:05"), []);
});
