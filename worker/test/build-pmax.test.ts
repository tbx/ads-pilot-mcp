// Copyright (C) 2026 Tobias Leingruber
// SPDX-License-Identifier: AGPL-3.0-only
// create_performance_max_campaign and list_images: what is sent to Google, what the user sees, limits and refusals.

import assert from "node:assert/strict";
import { test } from "node:test";
import { youtubeId } from "../src/build-pmax.ts";
import type { Limits } from "../src/config.ts";
import { account as anyAccount, CID } from "./fake-account.ts";

const image = (id: number, width: number, height: number, name: string | null = null) => ({ "asset.id": id, "asset.resource_name": `customers/${CID}/assets/${id}`, "asset.name": name,
  "asset.source": "ADVERTISER", "asset.image_asset.full_size.width_pixels": width, "asset.image_asset.full_size.height_pixels": height, "asset.image_asset.full_size.url": `https://img.example/${id}` });
const IMAGES = [image(11, 1200, 628, "Terrace"), image(12, 1200, 1200), image(13, 960, 1200), image(14, 128, 128, "Logo"), image(15, 1200, 300), image(16, 1000, 700)];
const group = { name: "Espresso", final_url: "https://example.com/espresso", headlines: ["Fresh Espresso", "Roasted in Porto", "Order Online"], long_headlines: ["Fresh espresso from our own roastery"],
  descriptions: ["Beans from our own roastery.", "Fresh Espresso"], image_ids: ["11", "12", "13"], youtube_videos: ["https://youtu.be/dQw4w9WgXcQ?si=x"], search_themes: ["espresso beans", "Espresso Beans", "coffee roastery"] };
const campaign = { name: "Coffee PMax", daily_budget: 20, contains_eu_political_ads: false, strategy: "MAXIMIZE_CONVERSIONS", locations: ["Portugal"], languages: ["en"],
  business_name: "Fjord Coffee", logo_ids: ["14"], asset_groups: [group] };

const account = (settings: object = {}, limits?: Limits, goals: object[] = [{ "conversion_action.id": 1 }]) =>
  anyAccount(settings, limits, 100, { "asset.id IN": IMAGES, "FROM asset": IMAGES, "FROM conversion_action": goals }, "create_performance_max_campaign");

test("a complete campaign: paused, assets first, brand on the campaign, nothing automatic", async () => {
  const { run, sent, logged } = account();
  const dry = await run(campaign);
  assert.deepEqual([dry.mode, dry.critical_warnings, dry.changes.length, dry.warnings.length], ["dry_run", undefined, 2, 1]);
  const seen = dry.changes[0].new;
  assert.deepEqual([seen.status, seen.daily_budget, seen.bidding, seen.business_name, seen.logos], ["PAUSED", "20.00 EUR", "Maximize conversions", "Fjord Coffee", ["Logo (128x128, 14)"]]);
  assert.deepEqual([seen.google_may_change_texts_and_images, seen.google_may_choose_other_landing_pages], ["no", "no"]);
  assert.deepEqual(dry.changes[1].new.images, ["Terrace (1200x628, 11)", "image (1200x1200, 12)", "image (960x1200, 13)"]);
  assert.deepEqual([dry.changes[1].new.search_themes, dry.changes[1].new.youtube_videos], [["Espresso Beans", "coffee roastery"], ["https://youtu.be/dQw4w9WgXcQ"]]);

  const done = await run({ ...campaign, confirm: true, confirm_token: dry.confirm_token });
  assert.match(done.message, /PAUSED: no ads and no costs/);
  assert.deepEqual(sent[1].operations, sent[0].operations);
  assert.deepEqual(logged.map((e) => [e.object_type, e.object_id === e.resource.split("/").at(-1)]), [["campaign", true], ["asset_group", true]]);
  await assert.rejects(run({ change_id: logged[0].change_id }, "revert_change"), /never deleted/);

  const operations: [string, any][] = sent[1].operations.map((operation) => Object.entries<any>(operation)[0]).map(([kind, { create }]) => [kind.replace("Operation", ""), create]);
  assert.deepEqual([...new Set(operations.map(([kind]) => kind))], ["asset", "campaignBudget", "campaign", "campaignAsset", "campaignCriterion", "assetGroup", "assetGroupAsset", "assetGroupSignal"]);
  const of = (kind: string) => operations.filter(([k]) => k === kind).map(([, create]) => create);
  assert.equal(of("asset").length, 7, "a text used twice is one asset"); // name, 3 headlines, long headline, 1 more description, video
  const [created] = of("campaign");
  assert.deepEqual([created.status, created.advertisingChannelType, created.brandGuidelinesEnabled, created.maximizeConversions, created.networkSettings, created.aiMaxSetting],
    ["PAUSED", "PERFORMANCE_MAX", true, {}, undefined, undefined]);
  assert.ok(created.assetAutomationSettings.length === 5 && created.assetAutomationSettings.every((setting: any) => setting.assetAutomationStatus === "OPTED_OUT"));
  assert.deepEqual(of("campaignAsset").map((c) => c.fieldType), ["BUSINESS_NAME", "LOGO"]);
  const count: Record<string, number> = {};
  for (const { fieldType } of of("assetGroupAsset")) count[fieldType] = (count[fieldType] ?? 0) + 1;
  assert.deepEqual(count, { HEADLINE: 3, LONG_HEADLINE: 1, DESCRIPTION: 2, MARKETING_IMAGE: 1, SQUARE_MARKETING_IMAGE: 1, PORTRAIT_MARKETING_IMAGE: 1, YOUTUBE_VIDEO: 1 });
  const made = operations.map(([, create]) => create.resourceName).filter(Boolean);
  assert.equal(new Set(made).size, made.length, "every temporary ID once");
  for (const { asset } of [...of("campaignAsset"), ...of("assetGroupAsset")]) assert.ok(made.includes(asset) || /assets\/1[1-6]$/.test(asset));
});

test("other landing pages switch on Google's texts, but not its images", async () => {
  const { run, sent } = account();
  const dry = await run({ ...campaign, final_url_expansion: true });
  assert.deepEqual([dry.changes[0].new.google_may_change_texts_and_images, dry.changes[0].new.google_may_choose_other_landing_pages], ["only write texts", "yes"]);
  const settings = sent[0].operations.find((operation) => operation.campaignOperation).campaignOperation.create.assetAutomationSettings;
  assert.deepEqual(settings.filter((s: any) => s.assetAutomationStatus === "OPTED_IN").map((s: any) => s.assetAutomationType), ["TEXT_ASSET_AUTOMATION", "FINAL_URL_EXPANSION_TEXT_ASSET_AUTOMATION"]);
});

test("limits count, and an account without a goal gets a critical warning", async () => {
  const { run } = account({}, { max_daily_budget: 15, max_total_daily_budget: 110, max_target_cpa: 5 }, []);
  const { critical_warnings } = await run({ ...campaign, target_cpa: 8 });
  assert.equal(critical_warnings.length, 4);
  assert.match(critical_warnings.join(" "), /max_target_cpa.*max_daily_budget.*max_total_daily_budget.*no active primary conversion action/);
});

test("refused before anything reaches Google", async () => {
  const { run, sent } = account();
  const inGroup = (more: object) => ({ asset_groups: [{ ...group, ...more }] });
  const cases: [object, RegExp][] = [
    [{ status: "ENABLED" }, /Unknown argument/],
    [{ strategy: "TARGET_SPEND" }, /strategy must be one of/],
    [{ business_name: "x".repeat(26) }, /limit is 25/],
    [{ logo_ids: ["15"] }, /must be square/],
    [{ logo_ids: ["11"] }, /Logo Terrace .* does not fit/],
    [{ logo_ids: ["99"] }, /No image with ID 99/],
    [{ logo_ids: ["1 OR 1"] }, /Not an image ID/],
    [{ locations: [] }, /worldwide/],
    [inGroup({ image_ids: ["12"] }), /Asset group 'Espresso': give between 1 and 20 landscape/],
    [inGroup({ image_ids: ["11", "12", "16"] }), /1000x700, 16\) does not fit/],
    [inGroup({ headlines: ["One", "Two"] }), /between 3 and 15 texts \(got 2\)\.$/],
    [inGroup({ descriptions: ["x".repeat(61), "y".repeat(61)] }), /60 characters or less/],
    [inGroup({ youtube_videos: ["https://vimeo.com/123"] }), /not a YouTube video/],
    [inGroup({ search_themes: ["x".repeat(81)] }), /longer than 80/],
    [{ asset_groups: [group, { ...group, name: "espresso" }] }, /own name/],
  ];
  for (const [change, expected] of cases) await assert.rejects(run({ ...campaign, ...change }), expected);
  assert.equal(sent.length, 0);
});

test("YouTube links in every form", () => {
  for (const link of ["dQw4w9WgXcQ", "https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=3", "https://m.youtube.com/watch?app=x&v=dQw4w9WgXcQ", "youtube.com/shorts/dQw4w9WgXcQ?feature=share", "https://youtu.be/dQw4w9WgXcQ"]) {
    assert.equal(youtubeId(link), "dQw4w9WgXcQ", link);
  }
});

test("list_images says what each image is good for", async () => {
  const { images } = await account().run({}, "list_images");
  assert.deepEqual(images.map((i: any) => i.usable_as), [["MARKETING_IMAGE"], ["SQUARE_MARKETING_IMAGE", "LOGO"], ["PORTRAIT_MARKETING_IMAGE"], ["LOGO"], ["LANDSCAPE_LOGO"], []]);
});
