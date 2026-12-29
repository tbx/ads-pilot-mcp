// Copyright (C) 2026 Tobias Leingruber
// SPDX-License-Identifier: AGPL-3.0-only
// Keyword research: ideas from Google's Keyword Planner with search volume, competition and bid range. Only reads.
// https://developers.google.com/google-ads/api/docs/keyword-planning/generate-keyword-ideas

import { AdsError, type GoogleAds, type KeywordIdea, type KeywordIdeasRequest } from "./ads.ts";
import { Refused } from "./config.ts";
import { moneyOrNull, unique, words } from "./format.ts";
import { loadLanguages, resolveLocations } from "./targeting.ts";

// Google's limits per request
const MAX_SEEDS = 20;
const MAX_LOCATIONS = 10;
/** Ideas fetched per call. Google has up to 10,000 per page, too much to read and to hold in memory. */
const MAX_IDEAS = 1000;
const MONTHS = ["JANUARY", "FEBRUARY", "MARCH", "APRIL", "MAY", "JUNE", "JULY", "AUGUST", "SEPTEMBER", "OCTOBER", "NOVEMBER", "DECEMBER"];

export interface KeywordQuestion {
  keywords: string[]; url: string | null; site: string | null; locations: string[]; countryCode: string | null; language: string | null;
  searchPartners: boolean; minSearches: number | null; sortBy: string; monthly: boolean; limit: number;
}

/** What the ideas start from. Google takes keywords, a page, both together, or a whole site. */
function seedOf({ keywords, url, site }: { keywords: string[]; url: string; site: string }): Partial<KeywordIdeasRequest> {
  if (keywords.length > MAX_SEEDS) throw new Refused(`At most ${MAX_SEEDS} keywords per call.`);
  if (site) {
    if (keywords.length || url) throw new Refused("site cannot be combined with keywords or url. For both, use keywords with url.");
    return { siteSeed: { site } };
  }
  if (keywords.length && url) return { keywordAndUrlSeed: { keywords, url } };
  if (keywords.length) return { keywordSeed: { keywords } };
  if (url) return { urlSeed: { url } };
  throw new Refused("Give keywords, a url or a site to start from.");
}

/** Google only opens the Keyword Planner to Cloud projects with Basic access. Its own message does not say so. */
function explain(error: unknown): unknown {
  if (!(error instanceof AdsError)) return error;
  if (/NOT_APPROVED/.test(error.message)) {
    return new AdsError(`${error.message} | Google allows keyword research only for Google Cloud projects with Basic or Standard access, not with ` +
      "Explorer. The owner of the project can apply for Basic (free): https://console.cloud.google.com/google/ads-apis/overview > Upgrade " +
      "access level, after the brand verification. Everything else in ads-pilot keeps working without it.");
  }
  if (/RESOURCE_(TEMPORARILY_)?EXHAUSTED/.test(error.message)) {
    return new AdsError(`${error.message} | Google allows about one keyword research request per second and account. Wait a moment, then try again.`);
  }
  return error;
}

const count = (value: string | undefined): number | null => (value === undefined ? null : Number(value));

function readable({ text, closeVariants, keywordIdeaMetrics: m = {} }: KeywordIdea, monthly: boolean) {
  return {
    keyword: text,
    avg_monthly_searches: count(m.avgMonthlySearches),
    competition: m.competition && !["UNSPECIFIED", "UNKNOWN"].includes(m.competition) ? m.competition : null,
    competition_index: count(m.competitionIndex),
    top_of_page_bid_low: moneyOrNull(count(m.lowTopOfPageBidMicros)),
    top_of_page_bid_high: moneyOrNull(count(m.highTopOfPageBidMicros)),
    ...(closeVariants?.length ? { close_variants: closeVariants } : {}),
    ...(monthly ? { monthly_searches: Object.fromEntries((m.monthlySearchVolumes ?? []).map((v) =>
      [`${v.year}-${String(MONTHS.indexOf(v.month) + 1).padStart(2, "0")}`, count(v.monthlySearches)])) } : {}),
  };
}

export async function keywordIdeas(ads: GoogleAds, cid: string, login: string | null, question: KeywordQuestion): Promise<Record<string, unknown>> {
  const seed = seedOf({ keywords: unique(question.keywords.map(words).filter(Boolean)), url: words(question.url), site: words(question.site) });
  const places = unique(question.locations.map(words).filter(Boolean));
  if (places.length > MAX_LOCATIONS) throw new Refused(`At most ${MAX_LOCATIONS} locations per call.`);
  const locations = [...(await resolveLocations(ads, cid, login, places, question.countryCode)).values()];
  const language = question.language?.trim() ? (await loadLanguages(ads, cid, login))(question.language.trim()) : null;

  let answer;
  try {
    answer = await ads.keywordIdeas(cid, {
      ...seed,
      geoTargetConstants: unique(locations.map(({ id }) => `geoTargetConstants/${id}`)),
      ...(language ? { language: `languageConstants/${language.id}` } : {}),
      keywordPlanNetwork: question.searchPartners ? "GOOGLE_SEARCH_AND_PARTNERS" : "GOOGLE_SEARCH",
      pageSize: MAX_IDEAS,
    }, login);
  } catch (error) {
    throw explain(error);
  }
  const { minSearches } = question;
  let ideas = answer.ideas.map((idea) => readable(idea, question.monthly));
  if (minSearches !== null) ideas = ideas.filter((idea) => (idea.avg_monthly_searches ?? 0) >= minSearches);
  if (question.sortBy === "searches") ideas.sort((a, b) => (b.avg_monthly_searches ?? 0) - (a.avg_monthly_searches ?? 0));
  const limit = Math.max(1, Math.min(question.limit, MAX_IDEAS));
  return {
    locations: locations.length ? locations.map(({ id, canonical_name }) => ({ id, name: canonical_name })) : "worldwide",
    language: language?.name ?? "all languages",
    network: question.searchPartners ? "Google Search and search partners" : "Google Search",
    currency: await ads.currency(cid, login),
    ideas_at_google: answer.total, ideas_checked: answer.ideas.length, count: ideas.length, truncated: ideas.length > limit,
    ideas: ideas.slice(0, limit),
    note: "Searches are Google's rounded average per month over the last 12 months, for the locations and language above. Bids are what advertisers paid " +
      "for the top of the page (20th and 80th percentile), not a forecast. competition is about advertisers, not about ranking in the normal search " +
      "results. null = Google gives no value." +
      (answer.total > answer.ideas.length ? ` Google has more ideas than the ${answer.ideas.length} checked here; narrower keywords bring up others.` : ""),
  };
}
