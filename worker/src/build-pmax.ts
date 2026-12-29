// Copyright (C) 2026 Tobias Leingruber
// SPDX-License-Identifier: AGPL-3.0-only
// create_performance_max_campaign: a complete Performance Max campaign in one request, so all of it is created or nothing.
// https://developers.google.com/google-ads/api/performance-max/create-campaign
//
// Like every new campaign, it starts PAUSED and counts against the account's limits at once (build.ts).
// Images are already in the account (images.ts), here they are only linked. Videos are on YouTube.
// Business name and logo belong to the campaign (brand guidelines), everything else to an asset group.

import type { GoogleAds } from "./ads.ts";
import { type Basics, checkName, CREATED, inGroup, planBasics, startPlan } from "./build.ts";
import { type Profile, Refused } from "./config.ts";
import type { Operation, Plan } from "./engine.ts";
import { length, unique, words } from "./format.ts";
import { type Image, loadImages } from "./images.ts";
import { checkTexts, MAX_SEARCH_THEMES } from "./pmax.ts";
import { CONVERSION_STRATEGIES } from "./strategy.ts";
import { checkFinalUrl } from "./writes.ts";

const MAX_ASSET_GROUPS = 5;
const MAX_IMAGES = 20; // per format
const MAX_VIDEOS = 15;
const MAX_LOGOS = 5;
const MAX_PATH = 15;
const MAX_THEME = 80;
const SHORT_DESCRIPTION = 60; // Google wants at least one of this length

const TEXTS = ["TEXT_ASSET_AUTOMATION", "FINAL_URL_EXPANSION_TEXT_ASSET_AUTOMATION"];
const MEDIA = ["GENERATE_IMAGE_EXTRACTION", "GENERATE_IMAGE_ENHANCEMENT", "GENERATE_ENHANCED_YOUTUBE_VIDEOS"];

export interface NewAssetGroup {
  name: string; final_url: string; headlines: string[]; long_headlines: string[]; descriptions: string[]; image_ids: string[];
  youtube_videos?: string[]; search_themes?: string[]; path1?: string; path2?: string;
}
export interface NewPmax extends Basics {
  businessName: string; logoIds: string[]; assetGroups: NewAssetGroup[];
  /** Google may write own texts and change or add pictures and videos */
  automaticAssets: boolean;
  /** Google may send people to other pages of the website, with texts to match */
  urlExpansion: boolean;
}

export async function planPmaxCampaign(ads: GoogleAds, cid: string, login: string | null, given: NewPmax, profile: Profile): Promise<Plan> {
  const plan = startPlan(given, CONVERSION_STRATEGIES, profile);
  const [businessName] = checkTexts("BUSINESS_NAME", [given.businessName], false);
  const groups = checkAssetGroups(given.assetGroups);
  const logoIds = unique(given.logoIds.map((id) => id.trim()));
  if (!logoIds.length || logoIds.length > MAX_LOGOS) throw new Refused(`Give between 1 and ${MAX_LOGOS} logo_ids.`);

  const images = await loadImages(ads, cid, login, [...logoIds, ...groups.flatMap((group) => group.image_ids)]);
  const logos = logoIds.map((id) => images.get(id)!);
  for (const logo of logos) if (!logo.logo) throw new Refused(`Logo ${label(logo)} does not fit. A logo is square (at least 128x128) or 4:1 (at least 512x128).`);
  if (!logos.some(({ logo }) => logo === "LOGO")) throw new Refused("At least one logo must be square.");
  const pictures = groups.map((group) => inGroup(group.name, () => checkPictures(group.image_ids.map((id) => images.get(id)!)), "Asset group"));

  const { name, campaign, budgetOperation, campaignFields, criteria, settings, checkLimits } = await planBasics(ads, cid, login, given, profile, plan);

  // ---- the request. All assets come first: Google checks the minimum numbers as soon as it reaches the first link.
  let next = -3;
  const temporary = (kind: string) => `customers/${cid}/${kind}/${next--}`;
  const assets = new Map<string, Operation>();
  const names = new Map<string, string>();
  const asset = (key: string, content: object): string => {
    let resource = names.get(key);
    if (!resource) {
      names.set(key, (resource = temporary("assets")));
      assets.set(key, { assetOperation: { create: { resourceName: resource, ...content } } });
    }
    return resource;
  };
  const text = (value: string) => asset(`text ${value}`, { textAsset: { text: value } });
  const video = (id: string) => asset(`video ${id}`, { youtubeVideoAsset: { youtubeVideoId: id } });
  const onCampaign = (resource: string, fieldType: string): Operation => ({ campaignAssetOperation: { create: { campaign, asset: resource, fieldType } } });

  const brand = [onCampaign(text(businessName), "BUSINESS_NAME"), ...logos.map((logo) => onCampaign(logo.resource, logo.logo!))];
  const groupNames = groups.map(() => temporary("assetGroups"));
  const groupOperations = groups.flatMap((group, i): Operation[] => {
    const link = (resource: string, fieldType: string): Operation => ({ assetGroupAssetOperation: { create: { assetGroup: groupNames[i], asset: resource, fieldType } } });
    return [
      { assetGroupOperation: { create: { resourceName: groupNames[i], campaign, name: group.name, status: "ENABLED", finalUrls: [group.final_url],
        ...(group.path1 ? { path1: group.path1 } : {}), ...(group.path2 ? { path2: group.path2 } : {}) } } },
      ...group.headlines.map((value) => link(text(value), "HEADLINE")),
      ...group.long_headlines.map((value) => link(text(value), "LONG_HEADLINE")),
      ...group.descriptions.map((value) => link(text(value), "DESCRIPTION")),
      ...pictures[i].map((image) => link(image.resource, image.format!)),
      ...group.youtube_videos.map((id) => link(video(id), "YOUTUBE_VIDEO")),
    ];
  });
  const themes = groups.flatMap((group, i) => group.search_themes.map((theme): Operation => ({ assetGroupSignalOperation: { create: { assetGroup: groupNames[i], searchTheme: { text: theme } } } })));
  const automation = (types: string[], on: boolean) => types.map((type) => ({ assetAutomationType: type, assetAutomationStatus: on ? "OPTED_IN" : "OPTED_OUT" }));
  // Other landing pages only work together with texts written for them.
  const assetAutomationSettings = [...automation(TEXTS.slice(0, 1), given.automaticAssets || given.urlExpansion), ...automation(TEXTS.slice(1), given.urlExpansion),
    ...automation(MEDIA, given.automaticAssets)];
  plan.operations = [
    ...assets.values(),
    budgetOperation,
    { campaignOperation: { create: { ...campaignFields, advertisingChannelType: "PERFORMANCE_MAX", brandGuidelinesEnabled: true, assetAutomationSettings } } },
    ...brand,
    ...criteria,
    ...groupOperations,
    ...themes,
  ];

  // ---- what the user sees and the log keeps
  plan.changes.push({
    object: `new Performance Max campaign '${name}'`, field: "campaign", old: null, resource: campaign, object_type: "campaign", name,
    new: {
      ...settings, networks: "all Google networks (Search, Maps, YouTube, Display, Discover, Gmail)", business_name: businessName, logos: logos.map(label),
      google_may_change_texts_and_images: given.automaticAssets ? "yes" : given.urlExpansion ? "only write texts" : "no",
      google_may_choose_other_landing_pages: given.urlExpansion ? "yes" : "no",
    },
  });
  for (const [i, group] of groups.entries()) {
    plan.changes.push({
      object: `new asset group '${group.name}' in campaign '${name}'`, field: "asset_group", old: null, resource: groupNames[i], object_type: "asset_group", name: group.name,
      new: {
        final_url: group.final_url, ...(group.path1 ? { display_path: [group.path1, group.path2].filter(Boolean).join("/") } : {}),
        headlines: group.headlines, long_headlines: group.long_headlines, descriptions: group.descriptions, images: pictures[i].map(label),
        ...(group.youtube_videos.length ? { youtube_videos: group.youtube_videos.map((id) => `https://youtu.be/${id}`) } : {}),
        ...(group.search_themes.length ? { search_themes: group.search_themes } : {}),
      },
    });
    if (!pictures[i].some(({ format }) => format === "PORTRAIT_MARKETING_IMAGE")) plan.warnings.push(`Asset group '${group.name}' has no portrait image (4:5). Google recommends at least one.`);
    if (!group.youtube_videos.length) plan.warnings.push(`Asset group '${group.name}' has no video. Google may make one from the images and texts and show it on YouTube.`);
  }
  plan.done = CREATED;

  await checkLimits();
  const [goals] = await ads.search(cid, "SELECT conversion_action.id FROM conversion_action WHERE conversion_action.status = 'ENABLED' AND " +
    "conversion_action.primary_for_goal = TRUE LIMIT 1", login, 1);
  if (!goals.length) plan.critical.push("This account has no active primary conversion action. Performance Max optimizes for conversions only: without any, it spends money without a goal.");
  return plan;
}

const label = ({ id, name, width, height }: Image) => `${name || "image"} (${width}x${height}, ${id})`;

/** At least one landscape and one square image, and only formats that fit */
function checkPictures(images: Image[]): Image[] {
  for (const image of images) {
    if (!image.format) throw new Refused(`image ${label(image)} does not fit. Possible: landscape 1.91:1 (at least 600x314), square (300x300), portrait 4:5 (480x600). upload_images crops photos to all of them.`);
  }
  for (const [format, name, least] of [["MARKETING_IMAGE", "landscape (1.91:1)", 1], ["SQUARE_MARKETING_IMAGE", "square", 1], ["PORTRAIT_MARKETING_IMAGE", "portrait (4:5)", 0]] as const) {
    const count = images.filter((image) => image.format === format).length;
    if (count < least || count > MAX_IMAGES) throw new Refused(`give between ${least} and ${MAX_IMAGES} ${name} images (got ${count}).`);
  }
  return images;
}

type Checked = Required<Omit<NewAssetGroup, "path1" | "path2">> & Pick<NewAssetGroup, "path1" | "path2">;

function checkAssetGroups(given: NewAssetGroup[]): Checked[] {
  if (!given.length || given.length > MAX_ASSET_GROUPS) throw new Refused(`Give between 1 and ${MAX_ASSET_GROUPS} asset groups.`);
  const groups = given.map((group, i) => {
    const name = checkName(group.name, `asset_groups[${i}].name`);
    return inGroup(name, (): Checked => {
      const descriptions = checkTexts("DESCRIPTION", group.descriptions, false);
      if (!descriptions.some((text) => length(text) <= SHORT_DESCRIPTION)) throw new Refused(`at least one description must have ${SHORT_DESCRIPTION} characters or less.`);
      const videos = unique((group.youtube_videos ?? []).map(youtubeId));
      if (videos.length > MAX_VIDEOS) throw new Refused(`at most ${MAX_VIDEOS} videos.`);
      const themes = [...new Map((group.search_themes ?? []).map(words).filter(Boolean).map((theme) => [theme.toLowerCase(), theme])).values()];
      if (themes.length > MAX_SEARCH_THEMES) throw new Refused(`at most ${MAX_SEARCH_THEMES} search themes.`);
      for (const theme of themes) if (length(theme) > MAX_THEME) throw new Refused(`search theme '${theme}' is longer than ${MAX_THEME} characters.`);
      const [path1, path2] = [group.path1, group.path2].map((path) => path?.trim() || undefined);
      for (const path of [path1, path2]) if (path && length(path) > MAX_PATH) throw new Refused(`display path '${path}' is longer than ${MAX_PATH} characters.`);
      if (path2 && !path1) throw new Refused("path2 needs path1.");
      return {
        name, final_url: checkFinalUrl(group.final_url), headlines: checkTexts("HEADLINE", group.headlines, false),
        long_headlines: checkTexts("LONG_HEADLINE", group.long_headlines, false), descriptions, image_ids: unique(group.image_ids.map((id) => id.trim())),
        youtube_videos: videos, search_themes: themes, path1, path2,
      };
    }, "Asset group");
  });
  if (new Set(groups.map(({ name }) => name.toLowerCase())).size !== groups.length) throw new Refused("Every asset group needs its own name.");
  return groups;
}

/** From any YouTube link, or the ID itself */
export function youtubeId(given: string): string {
  const id = /^(?:https?:\/\/)?(?:(?:www\.|m\.)?youtube\.com\/(?:watch\?(?:[^#\s]*&)?v=|shorts\/|embed\/|live\/)|youtu\.be\/)?([\w-]{11})(?:[?&#/]\S*)?$/.exec(given.trim())?.[1];
  if (!id) throw new Refused(`'${given}' is not a YouTube video. Give a link such as https://youtu.be/... Videos have to be on YouTube first (public or unlisted).`);
  return id;
}
