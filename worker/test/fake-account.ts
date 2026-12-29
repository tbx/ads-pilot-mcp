// Copyright (C) 2026 Tobias Leingruber
// SPDX-License-Identifier: AGPL-3.0-only
// One Google Ads account for the tests of new campaigns.

import assert from "node:assert/strict";
import { Access, type Grant } from "../src/access.ts";
import { type GoogleAds } from "../src/ads.ts";
import { type Limits, profileFrom } from "../src/config.ts";
import { type LogEntry, Writer } from "../src/engine.ts";
import { callTool } from "../src/tools.ts";

export const CID = "1234567890";

/** One unlocked account with a running campaign of 100 EUR a day. answers: part of a query -> its rows */
export function account(settings: object = {}, limits?: Limits, active = 100, answers: Record<string, object[]> = {}, tested = "create_search_campaign") {
  const sent: { validateOnly: boolean; operations: any[] }[] = [];
  const logged: LogEntry[] = [];
  const places: Record<string, object> = { Portugal: { id: "2620", name: "Portugal", canonical_name: "Portugal", type: "Country", status: "ENABLED" }, Lisbon: { id: "1011742", name: "Lisbon", canonical_name: "Lisbon,Portugal", type: "City", status: "ENABLED" } };
  const ads = {
    accountInfo: async () => ({ name: "Fjord Coffee", manager: false, status: "ENABLED" }),
    currency: async () => "EUR",
    suggestGeoTargets: async (names: string[]) => Object.fromEntries(names.map((name) => [name, places[name] ? [places[name]] : []])),
    search: async (_: string, query: string) => {
      if (query.includes("FROM language_constant")) return [[{ "language_constant.id": 1000, "language_constant.code": "en", "language_constant.name": "English", "language_constant.targetable": true }], false];
      if (query.includes("campaign.serving_status")) return [active ? [{ "campaign.id": 1, "campaign.status": "ENABLED", "campaign_budget.resource_name": "b1", "campaign_budget.amount_micros": active * 1e6 }] : [], false];
      const known = Object.keys(answers).find((part) => query.includes(part));
      if (known) return [answers[known], false];
      throw new Error(`unexpected query: ${query}`);
    },
    mutate: async (_: string, service: string, operations: any[], __: unknown, { validateOnly }: any) => {
      assert.equal(service, "googleAds");
      sent.push({ validateOnly, operations });
      return { failures: new Map(), names: validateOnly ? [] : operations.map((operation) => Object.values<any>(operation)[0].create.resourceName?.replace("/-", "/900")) };
    },
  } as unknown as GoogleAds;
  const profile = profileFrom("test", { default_customer_id: CID, ...settings });
  const grants: Record<string, Grant> = { [CID]: { unlocked: true, name: "", time: "", ...(limits ? { limits } : {}) } };
  const access = new Access(profile, { read: async () => grants, set: async () => {} });
  const log = { append: async (entries: LogEntry[]) => void logged.push(...entries), find: async (id: string) => logged.find((e) => e.change_id === id) ?? null, recent: async () => logged };
  const writer = new Writer({ profile, ads, access, log, secret: "s", user: "me@example.com" });
  const run = (args: object, tool = tested): Promise<any> => callTool({ profile, ads, access, writer, log }, tool, args as any);
  return { run, sent, logged };
}
