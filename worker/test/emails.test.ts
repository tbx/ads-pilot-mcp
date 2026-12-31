// Copyright (C) 2026 Tobias Leingruber
// SPDX-License-Identifier: AGPL-3.0-only
// Weekly report and warnings: numbers, words and when they go out. The account is invented.
// With PREVIEW=<folder>, the emails are also written there as HTML files.

import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { test } from "node:test";
import type { GoogleAds } from "../src/ads.ts";
import { Emails, findWarnings, readWeek, type Subscription, warningEmail, weeklyReport } from "../src/emails.ts";
import type { Row } from "../src/format.ts";
import { compose, type Content, type Mail } from "../src/mail.ts";
import { readPeriod } from "../src/monthly.ts";
import { localTime, readAccount } from "../src/report-parts.ts";

const CID = "1234567890";
const ORIGIN = process.env.PREVIEW_ORIGIN ?? "https://ads.example.com";
const MONDAY = "2026-12-21";
const FORM = "Anfrage Formular", CALL = "Anruf über Anzeige", NEWS = "Newsletter-Anmeldung", ROUTE = "Lokale Aktionen: Wegbeschreibung", MAPS = "Lokale\u00a0Aktionen: andere";
const campaign = (id: number, name: string) => ({ "campaign.id": id, "campaign.name": name });
const [CAFES, OFFICE, PMAX, BRAND] = [campaign(1, "Röstkaffee für Cafés"), campaign(2, "Kaffee fürs Büro"), campaign(3, "Performance Max Deutschland"), campaign(4, "Marke Fjord Kaffee")];
const spent = (c: Row, cost: number, clicks: number): Row => ({ ...c, "metrics.cost_micros": cost * 1e6, "metrics.clicks": clicks });
const got = (c: Row, day: string, action: string, count = 1, more: Row = {}): Row => ({ ...c, "segments.date": day, "segments.conversion_action_name": action,
  "metrics.all_conversions": count, "metrics.conversions": [FORM, CALL].includes(action) ? count : 0, ...more });
const term = (text: string, keyword: string) => ({ "search_term_view.search_term": text, "segments.keyword.info.text": keyword });

/** Cost per day before the last one, and on the last one */
interface Days { usual: number; last: number; leads: (daysAgo: number) => number }

function account({ days, broken }: { days?: Days; broken?: string } = {}): GoogleAds {
  const search = async (_cid: string, query: string): Promise<[Row[], boolean]> => {
    const [, from, to] = /BETWEEN '(\S+)' AND '(\S+)'/.exec(query) ?? [];
    const rows = (): Row[] => {
      if (broken && query.includes(broken)) throw new Error("broken");
      if (query.includes("FROM customer LIMIT 1")) return [{ "customer.descriptive_name": "Fjord Kaffee GmbH", "customer.currency_code": "EUR", "customer.time_zone": "Europe/Berlin", "customer.manager": false }];
      if (query.includes("FROM conversion_action")) return [FORM, CALL, NEWS, ROUTE, MAPS].map((name) => ({ "conversion_action.name": name, "conversion_action.type": name === CALL ? "AD_CALL" : [ROUTE, MAPS].includes(name) ? "GOOGLE_HOSTED" : "WEBPAGE", "conversion_action.category": name === ROUTE ? "GET_DIRECTIONS" : name === MAPS ? "ENGAGEMENT" : "DEFAULT" }));
      if (days && !to) return []; // changes, and what is running
      if (days) {
        const list = [...Array(35).keys()].map((i) => ({ i, day: new Date(Date.parse(to) - i * 864e5).toISOString().slice(0, 10) }));
        if (query.includes("click_type")) return [];
        if (query.includes("conversion_action_name")) return list.filter(({ i }) => days.leads(i)).map(({ i, day }) => got(CAFES, day, FORM, days.leads(i)));
        if (query.includes("FROM campaign")) return from === to ? [spent(CAFES, days.last - 20, 1), spent(OFFICE, 20, 1)] : [spent(CAFES, (days.usual - 20) * 28, 1), spent(OFFICE, 20 * 28, 1)];
        return list.map(({ i, day }) => ({ "segments.date": day, "metrics.cost_micros": (i ? days.usual : days.last) * 1e6 }));
      }
      if (query.includes("FROM change_event")) return [{ "change_event.change_date_time": "2026-12-23 10:00:00", "change_event.change_resource_type": "CAMPAIGN_BUDGET", "change_event.change_resource_name": `customers/${CID}/campaignBudgets/7`,
        "change_event.resource_change_operation": "UPDATE", "change_event.changed_fields": "amountMicros", "change_event.old_resource": { campaign_budget: { amount_micros: 30e6 } },
        "change_event.new_resource": { campaign_budget: { amount_micros: 20e6 } }, "change_event.client_type": "GOOGLE_ADS_API", "campaign.id": 2 }];
      if (query.includes("campaign.status")) return [CAFES, OFFICE, PMAX, BRAND].map((c) => ({ ...c, "campaign.status": "ENABLED" }));
      if (query.includes("lost_impression_share")) return [{ "campaign.id": 1, "metrics.search_budget_lost_impression_share": 0.23, "metrics.search_rank_lost_impression_share": 0.1 }];
      // The call of the 23rd is also a conversion, the one of the 25th is not.
      if (query.includes("click_type")) return [["2026-12-23", CAFES], ["2026-12-25", BRAND]].map(([day, c]) => ({ ...(c as Row), "segments.date": day, "metrics.clicks": 1 }));
      // The weeks before are only read for the changes, day by day.
      const current = from === MONDAY || from === "2026-11-23";
      if (query.includes("FROM campaign_search_term_view")) return [got(PMAX, "2026-12-26", FORM, 1, { "campaign_search_term_view.search_term": "kaffee großhandel" })];
      if (query.includes("all_conversions = 0")) return [["kaffeemaschine reparatur", 31.4], ["nespresso kapseln", 18.2], ["kaffee bilder", 2]].map(([t, c]) => ({ "search_term_view.search_term": t, "metrics.cost_micros": Number(c) * 1e6 }));
      if (query.includes("FROM search_term_view")) return [
        got(CAFES, "2026-12-21", FORM, 1, term("röstkaffee lieferant café", "kaffee lieferant")), got(CAFES, "2026-12-23", FORM, 1, term("espressobohnen gastronomie", "espresso gastronomie")),
        got(OFFICE, "2026-12-22", NEWS, 1, term("kaffee büro", "kaffee büro"))];
      if (query.includes("metrics.clicks")) return current ? [spent(CAFES, 212.4, 148), spent(OFFICE, 164.9, 97), spent(PMAX, 98.15, 203), spent(BRAND, 12.3, 41)].map((row) => ({ ...row, "segments.date": MONDAY }))
        : [spent(CAFES, 224.1, 139), spent(OFFICE, 151.2, 90), spent(PMAX, 101.6, 180), spent(BRAND, 11.9, 38)];
      return [got(CAFES, "2026-12-21", FORM), got(CAFES, "2026-12-23", FORM), got(CAFES, "2026-12-23", CALL), got(PMAX, "2026-12-26", FORM), got(BRAND, "2026-12-22", CALL),
        got(OFFICE, "2026-12-22", NEWS), got(PMAX, "2026-12-24", ROUTE, 3), got(PMAX, "2026-12-24", MAPS, 44), got(CAFES, "2026-12-15", FORM, 2), got(PMAX, "2026-12-16", CALL), got(PMAX, "2026-12-16", ROUTE), got(PMAX, "2026-12-17", NEWS)];
    };
    return [rows(), false];
  };
  return { search } as unknown as GoogleAds;
}

const NO_LOG = { since: async () => [] };
const SUB: Subscription = { user: "u1", email: "me@example.com", cid: CID, login: null, lang: "de", weekly: true, alerts: true, leads: [], searchTerms: true };
const mail = (content: Content & { subject: string }, name: string) => {
  const made = compose(ORIGIN, content);
  assert.doesNotMatch(made.text + made.html, /Claude|@example/, "clients read this: no hints for the user");
  if (process.env.PREVIEW) writeFileSync(`${process.env.PREVIEW}/${name}.html`, made.html);
  return { subject: content.subject, ...made };
};
const plain = (text: string) => text.replace(/[\u00a0\u202f]/g, " ");

test("the weekly report adds up, and lists every inquiry once", async () => {
  const ads = account();
  const week = await readWeek(ads, await readAccount(ads, CID, null), SUB, MONDAY);
  const period = await readPeriod(ads, week.account, SUB, [MONDAY, "2026-12-27"], "2026-12-28", NO_LOG);
  assert.deepEqual([week.now.leads, week.before.leads, week.now.clicks, week.before.clicks], [6, 3, 489, 447]);
  assert.equal(Math.round(week.now.cost * 100), 48775);
  assert.equal(week.inquiries.length, 6, "a call Google lists twice counts once");
  assert.deepEqual(week.inquiries.map(({ term }) => term), ["röstkaffee lieferant café", null, "espressobohnen gastronomie", null, null, "kaffee großhandel"]);

  const { subject, html, text } = mail(weeklyReport(week, period, SUB), "wochenbericht");
  assert.equal(subject, "Google Ads KW 52: Fjord Kaffee GmbH");
  const words = plain(text);
  for (const part of ["21. bis 27. Dezember 2026", "Anfragen: 6 (Vorwoche: 3)", "Anruf über Anzeige (Marke Fjord Kaffee)", "Routen in Google Maps | Anzahl: 3 | Vorwoche: 1", "Newsletter-Anmeldungen: 1 (Vorwoche: 1)", "Kaffee fürs Büro | Anzahl: 1 | Vorwoche: 0", "Performance Max Deutschland | Anzahl: 0 | Vorwoche: 1", "Als Anruf zählt auch ein Tippen", "Kosten pro Anfrage: 81 € (Vorwoche: 163 €)", "„Kaffee fürs Büro“: Tagesbudget 20 € statt 30 €",
    "„Kaffee fürs Büro“ überarbeiten: 165 € in 5 Wochen ausgegeben, keine Anfrage.", "„kaffeemaschine reparatur“ (31 €)"]) assert.ok(words.includes(part), `${part}
${words}`);
  assert.doesNotMatch(words, /Anfragen: 6 \([+-]|44|Wegbeschreibung/, "no percentages of a few inquiries, no clicks around in Google Maps");
  assert.match(text, /Automatisch erstellt mit Ads-Pilot von Leingruber Consulting\.\n$/);
  assert.deepEqual([...html.matchAll(/<a href="(.+?)"/g)].map(([, url]) => url), ["https://leingruber.com/ads-pilot/de/", "https://leingruberconsulting.com/de/"]);
  assert.ok(html.length < 100_000, "Gmail cuts longer emails off");
  assert.doesNotMatch(mail(weeklyReport(week, period, { ...SUB, lang: "en", searchTerms: false }), "weekly-report-en").text, /röstkaffee lieferant|Anfragen/);
});

test("what counts as an inquiry can be chosen", async () => {
  const ads = account();
  const week = await readWeek(ads, await readAccount(ads, CID, null), { ...SUB, leads: [CALL, NEWS] }, MONDAY);
  assert.equal(week.now.leads, 4);
  const own = await readWeek(ads, week.account, { ...SUB, calls: false, others: [MAPS] }, MONDAY);
  assert.equal(own.now.leads, 5, "without calls: as Google counts them");
  assert.deepEqual(own.others.map(({ action, count }) => [action, count]), [[MAPS, 44]]);
});

test("names from an account cannot break the email", async () => {
  const ads = account();
  const week = await readWeek(ads, { name: `<script>"x"</script>`, currency: "EUR", timeZone: "UTC" }, SUB, MONDAY);
  const period = await readPeriod(ads, week.account, SUB, [MONDAY, "2026-12-27"], "2026-12-28", NO_LOG);
  assert.doesNotMatch(compose(ORIGIN, weeklyReport(week, period, SUB)).html, /<script/);
});

test("warnings: high cost, stopped ads, fewer inquiries, and none on a normal day", async () => {
  const DAY = "2026-12-28";
  const find = (days: Days) => findWarnings(account({ days }), SUB, DAY);
  const everyDay = () => 1;
  assert.deepEqual(await find({ usual: 80, last: 100, leads: everyDay }), []);
  assert.deepEqual(await find({ usual: 4, last: 9, leads: everyDay }), [], "small amounts are not worth an email");
  const high = await find({ usual: 80, last: 171, leads: everyDay });
  assert.deepEqual(high, [{ kind: "cost", cost: 171, usual: 80, campaign: { name: CAFES["campaign.name"], cost: 151, usual: 60 } }]);
  assert.deepEqual(await find({ usual: 80, last: 0, leads: everyDay }), [{ kind: "stopped", usual: 80 }]);
  const fewer = await find({ usual: 80, last: 80, leads: (i) => (i > 6 || i === 3 ? 1 : 0) });
  assert.deepEqual(fewer, [{ kind: "leads", leads: 1, usual: 7 }]);

  const about = { name: "Fjord Kaffee GmbH", currency: "EUR", timeZone: "Europe/Berlin" };
  const { subject, text } = mail(warningEmail(about, CID, DAY, [...high, ...fewer], SUB), "warnung");
  assert.equal(subject, "Ungewöhnlich hohe Kosten, Deutlich weniger Anfragen: Fjord Kaffee GmbH");
  assert.match(plain(text), /171 € am Montag, 28\. Dezember, üblich sind etwa 80 € \(\+114 %\)/);
});

test("the clock: once per week and day, in the account's time zone, and again if sending failed", async () => {
  assert.deepEqual(localTime(Date.parse("2026-12-27T23:30:00Z"), "Europe/Berlin"), { day: "2026-12-28", hour: 0 });
  const saved = new Map<string, Subscription>([["x", { ...SUB, lastWeek: "2026-12-14", lastDay: "2026-12-26" }]]);
  const store: any = { ...NO_LOG, get: async () => address, all: async () => structuredClone([...saved.values()]), put: async (_: string, _key: string, sub: Subscription) => void saved.set("x", structuredClone(sub)) };
  let address: string | null = null;
  let token: string | null = "google", works = true;
  const sent: Mail[] = [];
  const signIn: any = { isListed: () => true, offlineToken: async () => token };
  const days: Days = { usual: 80, last: 200, leads: () => 0 };
  const emails = new Emails(store, signIn, ORIGIN, async (mail) => works && !!sent.push(mail), () => (account({ days })));
  const at = async (time: string) => { sent.length = 0; await emails.sendDue(Date.parse(`${time}:00+01:00`)); return sent.map(({ subject }) => subject.split(" ")[0]); };

  assert.deepEqual(await at("2026-12-28T06:05"), []);
  works = false;
  assert.deepEqual(await at("2026-12-28T07:05"), []);
  works = true;
  assert.deepEqual(await at("2026-12-28T08:05"), ["Google", "Ungewöhnlich"]);
  assert.ok(sent.every(({ to }) => to === SUB.email));
  assert.deepEqual(await at("2026-12-28T09:05"), []);
  assert.deepEqual(await at("2026-12-29T08:05"), [], "the same warning not every day");
  assert.deepEqual(await at("2026-12-31T08:05"), ["Ungewöhnlich"]);

  address = "office@example.com";
  assert.deepEqual([await at("2027-01-03T08:05"), sent[0].to], [["Ungewöhnlich"], address], "the address somebody chose");

  works = false;
  for (const hour of ["07", "08", "09"]) await at(`2027-01-04T${hour}:05`);
  works = true;
  assert.deepEqual(await at("2027-01-04T10:05"), [], "three attempts a day");
  assert.deepEqual(await at("2027-01-05T07:05"), ["Google"]);

  token = null;
  assert.deepEqual(await at("2027-01-06T09:05"), ["Ads-Pilot:"]);
  assert.deepEqual(await at("2027-01-06T10:05"), [], "told once");
});
