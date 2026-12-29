// Copyright (C) 2026 Tobias Leingruber
// SPDX-License-Identifier: AGPL-3.0-only
// keyword_ideas: what Google is asked over REST, what Claude gets, refusals.

import assert from "node:assert/strict";
import { afterEach, mock, test } from "node:test";
import { RestAds } from "../src/ads.ts";
import { profileFrom } from "../src/config.ts";
import { callTool } from "../src/tools.ts";

const idea = (text: string, searches?: number, more: object = {}) => ({ text, keywordIdeaMetrics: { ...(searches === undefined ? {} : { avgMonthlySearches: String(searches) }), ...more } });
const IDEAS = { totalSize: "2400", results: [
  idea("espresso beans", 1900, { competition: "HIGH", competitionIndex: "88", lowTopOfPageBidMicros: "420000", highTopOfPageBidMicros: "1310000",
    monthlySearchVolumes: [{ year: "2026", month: "NOVEMBER", monthlySearches: "2400" }, { year: "2026", month: "DECEMBER" }] }),
  { ...idea("coffee beans", 8100, { competition: "UNSPECIFIED" }), closeVariants: ["coffee bean"] },
  idea("rare roast"),
] };
const refusal = (errorCode: object, status: number) => Response.json({ error: { code: status, details: [{ "@type": "x/google.ads.googleads.v26.errors.GoogleAdsFailure", requestId: "r1", errors: [{ errorCode, message: "No." }] }] } }, { status });

afterEach(() => mock.restoreAll());

/** Runs the tool against a stand-in for Google's REST API */
function setUp(answer: () => Response = () => Response.json(IDEAS)) {
  const asked: { url: string; login: string | null; body: any }[] = [];
  mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    if (url.endsWith(":generateKeywordIdeas")) {
      asked.push({ url, login: new Headers(init.headers).get("login-customer-id"), body });
      return answer();
    }
    if (url.endsWith("geoTargetConstants:suggest")) {
      return Response.json({ geoTargetConstantSuggestions: body.locationNames.names.map((searchTerm: string) => ({ searchTerm,
        geoTargetConstant: { id: "2620", name: searchTerm, canonicalName: searchTerm, targetType: "Country", status: "ENABLED" } })) });
    }
    if (body.query.includes("FROM language_constant")) return Response.json([{ results: [{ languageConstant: { id: "1014", code: "pt", name: "Portuguese", targetable: true } }] }]);
    return Response.json([{ results: [{ customer: { currencyCode: "EUR" } }] }]);
  });
  const profile = profileFrom("test", { default_customer_id: "123-456-7890", login_customer_id: "999-888-7777" });
  const run = (args: object): Promise<any> => callTool({ profile, ads: new RestAds("t") } as any, "keyword_ideas", args);
  return { run, asked };
}

test("ideas with place and language, the most searched first", async () => {
  const { run, asked } = setUp();
  const answer = await run({ keywords: [" espresso  beans ", "espresso beans"], url: "https://example.com/espresso", locations: ["Portugal"], language: "pt", monthly: true });
  assert.deepEqual(asked, [{ url: "https://googleads.googleapis.com/v26/customers/1234567890:generateKeywordIdeas", login: "9998887777", body: {
    keywordAndUrlSeed: { keywords: ["espresso beans"], url: "https://example.com/espresso" }, geoTargetConstants: ["geoTargetConstants/2620"],
    language: "languageConstants/1014", keywordPlanNetwork: "GOOGLE_SEARCH", pageSize: 1000 } }]);
  assert.deepEqual([answer.profile, answer.customer_id, answer.currency, answer.language], ["test", "123-456-7890", "EUR", "Portuguese"]);
  assert.deepEqual(answer.locations, [{ id: "2620", name: "Portugal" }]);
  assert.deepEqual([answer.ideas_at_google, answer.ideas_checked, answer.count, answer.truncated], [2400, 3, 3, false]);
  assert.deepEqual(answer.ideas.map((i: any) => i.keyword), ["coffee beans", "espresso beans", "rare roast"]);
  assert.deepEqual(answer.ideas[1], { keyword: "espresso beans", avg_monthly_searches: 1900, competition: "HIGH", competition_index: 88,
    top_of_page_bid_low: 0.42, top_of_page_bid_high: 1.31, monthly_searches: { "2026-11": 2400, "2026-12": null } });
  assert.deepEqual([answer.ideas[0].competition, answer.ideas[0].close_variants, answer.ideas[2].avg_monthly_searches], [null, ["coffee bean"], null]);
});

test("each way to start, filter and order", async () => {
  const { run, asked } = setUp();
  const all = await run({ keywords: ["coffee"], sort_by: "google_order", limit: 2, search_partners: true });
  assert.deepEqual([all.locations, all.language, all.truncated], ["worldwide", "all languages", true]);
  assert.deepEqual(all.ideas.map((i: any) => i.keyword), ["espresso beans", "coffee beans"]);
  assert.deepEqual((await run({ url: "https://example.com", min_searches: 2000 })).ideas.map((i: any) => i.keyword), ["coffee beans"]);
  await run({ site: "example.com" });
  assert.deepEqual(asked.map(({ body }) => [body.keywordSeed, body.urlSeed, body.siteSeed]),
    [[{ keywords: ["coffee"] }, undefined, undefined], [undefined, { url: "https://example.com" }, undefined], [undefined, undefined, { site: "example.com" }]]);
  assert.equal(asked[0].body.keywordPlanNetwork, "GOOGLE_SEARCH_AND_PARTNERS");
});

test("no ideas is an answer, not an error", async () => {
  const answer = await setUp(() => Response.json({})).run({ keywords: ["xyzzy"] });
  assert.deepEqual([answer.ideas, answer.ideas_at_google], [[], 0]);
});

test("wrong input never reaches Google", async () => {
  const { run, asked } = setUp();
  await assert.rejects(run({}), /Give keywords, a url or a site/);
  await assert.rejects(run({ keywords: [" "] }), /Give keywords, a url or a site/);
  await assert.rejects(run({ site: "example.com", keywords: ["a"] }), /cannot be combined/);
  await assert.rejects(run({ keywords: Array.from({ length: 21 }, (_, i) => `k${i}`) }), /At most 20 keywords/);
  await assert.rejects(run({ keywords: ["a"], locations: Array.from({ length: 11 }, (_, i) => `${i}`) }), /At most 10 locations/);
  await assert.rejects(run({ keywords: ["a"], language: "xx" }), /Unknown language 'xx'/);
  assert.equal(asked.length, 0);
});

test("Explorer access and too many requests are explained", async () => {
  await assert.rejects(setUp(() => refusal({ authorizationError: "DEVELOPER_TOKEN_NOT_APPROVED" }, 403)).run({ keywords: ["a"] }), /DEVELOPER_TOKEN_NOT_APPROVED.*Basic or Standard access/);
  mock.restoreAll();
  await assert.rejects(setUp(() => refusal({ quotaError: "RESOURCE_TEMPORARILY_EXHAUSTED" }, 429)).run({ keywords: ["a"] }), /one keyword research request per second/);
});
