// Copyright (C) 2026 Tobias Leingruber
// SPDX-License-Identifier: AGPL-3.0-only
// Google Ads over its REST API: queries, changes, errors.
// https://developers.google.com/google-ads/api/rest/overview

import { type Row } from "./format.ts";
import { INT64_FIELDS } from "./int64.ts";

export const API_VERSION = "v26";
const BASE = `https://googleads.googleapis.com/${API_VERSION}`;

/** An error from Google Ads, reduced to what a human needs to read */
export class AdsError extends Error {}
/** Google no longer accepts the sign-in: the person has to sign in again */
export class SignInExpired extends Error {}

/** The part of the REST path that takes the changes, e.g. customers/123/campaigns:mutate */
export type Service = "googleAds" | "customers" | "adGroupAds" | "adGroupCriteria" | "adGroups" | "ads" | "assetGroups" |
  "assetGroupSignals" | "assets" | "biddingStrategies" | "campaignBudgets" | "campaignCriteria" | "campaigns" | "campaignSharedSets" |
  "conversionActions" | "sharedCriteria" | "sharedSets";

/** failures: index of the operation -> readable error. names: resource name per operation, after a real change */
export interface MutateResult { failures: Map<number, string>; names?: (string | undefined)[] }
export interface AccountInfo { name: string; manager: boolean | null; status: string | null }
export interface GeoTarget { id: string; name: string; canonical_name: string; type: string; status: string }
export interface FieldInfo {
  name: string; category?: string; data_type?: string; selectable?: boolean; filterable?: boolean; sortable?: boolean;
  enum_values: string[]; selectable_with: string[];
}

/** One request to the Keyword Planner, with exactly one seed */
export interface KeywordIdeasRequest {
  keywordSeed?: { keywords: string[] }; urlSeed?: { url: string }; keywordAndUrlSeed?: { keywords: string[]; url: string }; siteSeed?: { site: string };
  geoTargetConstants: string[]; language?: string; keywordPlanNetwork: "GOOGLE_SEARCH" | "GOOGLE_SEARCH_AND_PARTNERS"; pageSize: number;
}
/** As Google sends it: 64 bit numbers as text, values it does not have left out */
export interface KeywordIdea {
  text: string; closeVariants?: string[];
  keywordIdeaMetrics?: {
    avgMonthlySearches?: string; competition?: string; competitionIndex?: string; lowTopOfPageBidMicros?: string; highTopOfPageBidMicros?: string;
    monthlySearchVolumes?: { year: string; month: string; monthlySearches?: string }[];
  };
}

export interface GoogleAds {
  /** Runs a GAQL query. Returns [rows, truncated]. */
  search(cid: string, query: string, login: string | null, maxRows?: number): Promise<[Row[], boolean]>;
  mutate(cid: string, service: Service, operations: object[], login: string | null, options: { validateOnly: boolean; partialFailure: boolean }): Promise<MutateResult>;
  searchFields(query: string): Promise<FieldInfo[]>;
  accessibleCustomerIds(): Promise<string[]>;
  currency(cid: string, login: string | null): Promise<string>;
  accountInfo(cid: string, login: string | null): Promise<AccountInfo>;
  suggestGeoTargets(names: string[], countryCode: string | null): Promise<Record<string, GeoTarget[]>>;
  /** total: how many ideas Google has, also beyond this page */
  keywordIdeas(cid: string, request: KeywordIdeasRequest, login: string | null): Promise<{ ideas: KeywordIdea[]; total: number }>;
}

// Short explanations in plain words, matched against the name of the error code.
const HINTS = [
  ["DUPLICATE", "It already exists."],
  ["CAMPAIGN_TYPE", "Google does not allow this for this campaign type."],
  ["NOT_SUPPORTED", "Google does not support this for this object or campaign type."],
  ["NOT_ALLOWED", "Google does not allow this here."],
  ["POLICY", "It violates a Google Ads policy."],
  ["INVALID_CHARACTERS", "The text contains characters Google does not accept."],
  ["TOO_LONG", "The text is too long."],
  ["TOO_MANY", "A Google limit on the number of items is reached."],
  ["REMOVED", "The object or its parent is removed."],
  ["SUSPENDED_ACCOUNT", "Google has suspended this account."],
  ["ACTION_NOT_PERMITTED", "Your Google login may not do this in this account, e.g. because it only has read access. " +
    "An admin of the account can change that in Google Ads (Admin > Access and security)."],
  ["PERMISSION", "The signed-in Google account lacks the rights for this."],
  ["NOT_FOUND", "The object does not exist (any more)."],
];

const camel = (path: string) => path.replace(/_([a-z0-9])/g, (_, c) => c.toUpperCase());
const snake = (name: string) => name.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);

/** For one person and one request. token: access token of the signed-in Google account. */
export class RestAds implements GoogleAds {
  #token: string;
  #currency = new Map<string, Promise<string>>();
  #info = new Map<string, Promise<AccountInfo>>();

  constructor(token: string) {
    this.#token = token;
  }

  async #call(path: string, body: object | null, login: string | null = null): Promise<any> {
    const response = await fetch(`${BASE}/${path}`, {
      method: body ? "POST" : "GET",
      headers: {
        authorization: `Bearer ${this.#token}`,
        ...(body ? { "content-type": "application/json" } : {}),
        ...(login ? { "login-customer-id": login } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await response.text();
    let answer: any;
    try {
      answer = JSON.parse(text);
    } catch {
      throw new AdsError(`Google Ads did not answer properly (HTTP ${response.status}). Try again in a moment.`);
    }
    if (response.status === 401 && isSignInError(answer)) throw new SignInExpired();
    if (!response.ok) throw new AdsError(describeFailure(answer, response.status));
    return answer;
  }

  async search(cid: string, query: string, login: string | null, maxRows = 200): Promise<[Row[], boolean]> {
    // Without a limit, Google would send all rows, also those nobody sees.
    const limited = /\b(LIMIT|PARAMETERS)\b(?=[^']*(?:'[^']*'[^']*)*$)/i.test(query) ? query : `${query} LIMIT ${maxRows + 1}`;
    const batches: any[] = await this.#call(`customers/${cid}/googleAds:searchStream`, { query: limited }, login);
    const paths = selectedPaths(query);
    const rows: Row[] = [];
    for (const batch of batches) {
      for (const result of batch.results ?? []) {
        if (rows.length >= maxRows) return [rows, true];
        rows.push(Object.fromEntries(paths.map(({ name, steps }) => [name, valueAt(result, steps)])));
      }
    }
    return [rows, false];
  }

  async mutate(cid: string, service: Service, operations: object[], login: string | null, { validateOnly, partialFailure }: { validateOnly: boolean; partialFailure: boolean }): Promise<MutateResult> {
    const answer = await this.#call(`customers/${cid}/${service}:mutate`, {
      [service === "googleAds" ? "mutateOperations" : "operations"]: operations,
      validateOnly,
      ...(partialFailure ? { partialFailure } : {}),
    }, login);
    const results: any[] = answer.results ?? answer.mutateOperationResponses ?? [];
    return { failures: failuresByOperation(answer, operations.length),
      names: results.map((result) => result?.resourceName ?? (Object.values(result ?? {})[0] as any)?.resourceName) };
  }

  async searchFields(query: string): Promise<FieldInfo[]> {
    const fields: FieldInfo[] = [];
    let pageToken: string | undefined;
    do {
      const answer = await this.#call("googleAdsFields:search", { query, pageSize: 10000, ...(pageToken ? { pageToken } : {}) });
      for (const f of answer.results ?? []) {
        fields.push({
          name: f.name, category: f.category, data_type: f.dataType, selectable: f.selectable ?? false,
          filterable: f.filterable ?? false, sortable: f.sortable ?? false, enum_values: f.enumValues ?? [], selectable_with: f.selectableWith ?? [],
        });
      }
      pageToken = answer.nextPageToken;
    } while (pageToken);
    return fields;
  }

  async accessibleCustomerIds(): Promise<string[]> {
    const answer = await this.#call("customers:listAccessibleCustomers", null);
    return (answer.resourceNames ?? []).map((name: string) => name.split("/")[1]);
  }

  currency(cid: string, login: string | null): Promise<string> {
    return cached(this.#currency, cid, async () => {
      const [rows] = await this.search(cid, "SELECT customer.currency_code FROM customer LIMIT 1", login, 1);
      return rows[0]?.["customer.currency_code"] ?? "";
    });
  }

  accountInfo(cid: string, login: string | null): Promise<AccountInfo> {
    return cached(this.#info, cid, async () => {
      const [rows] = await this.search(cid, "SELECT customer.descriptive_name, customer.manager, customer.status FROM customer LIMIT 1", login, 1);
      const row = rows[0] ?? {};
      return { name: row["customer.descriptive_name"] ?? "", manager: row["customer.manager"] ?? null, status: row["customer.status"] ?? null };
    });
  }

  async suggestGeoTargets(names: string[], countryCode: string | null): Promise<Record<string, GeoTarget[]>> {
    const answer = await this.#call("geoTargetConstants:suggest", {
      locale: "en", locationNames: { names }, ...(countryCode ? { countryCode: countryCode.toUpperCase() } : {}),
    });
    const found: Record<string, GeoTarget[]> = Object.fromEntries(names.map((name) => [name, []]));
    for (const { searchTerm, geoTargetConstant: geo } of answer.geoTargetConstantSuggestions ?? []) {
      (found[searchTerm] ??= []).push({ id: String(geo.id), name: geo.name, canonical_name: geo.canonicalName, type: geo.targetType, status: geo.status });
    }
    return found;
  }

  async keywordIdeas(cid: string, request: KeywordIdeasRequest, login: string | null): Promise<{ ideas: KeywordIdea[]; total: number }> {
    const answer = await this.#call(`customers/${cid}:generateKeywordIdeas`, request, login);
    const ideas: KeywordIdea[] = answer.results ?? [];
    return { ideas, total: Math.max(Number(answer.totalSize ?? 0), ideas.length) };
  }
}

function cached<T>(cache: Map<string, Promise<T>>, key: string, load: () => Promise<T>): Promise<T> {
  let value = cache.get(key);
  if (!value) cache.set(key, (value = load()));
  return value;
}

// ---- answers ------------------------------------------------------------------

/** "SELECT campaign.name, metrics.clicks FROM ..." -> the fields, and how to find them in the answer */
export function selectedPaths(query: string): { name: string; steps: string[] }[] {
  const list = /^\s*SELECT\s+([\s\S]+?)\s+FROM\s/i.exec(query)?.[1] ?? "";
  return list.split(",").map((field) => field.trim()).filter(Boolean).map((name) => ({ name, steps: name.split(".").map(camel) }));
}

export function valueAt(result: any, steps: string[]): any {
  let value = result;
  for (const step of steps) value = value?.[step];
  const last = steps[steps.length - 1];
  if (last === "level" && steps[0] === "customerClient") return value === undefined ? null : Number(value);
  return plain(value ?? null, last);
}

/** Numbers sent as text become numbers, keys of nested objects look like in GAQL (pinned_field). */
function plain(value: any, name: string): any {
  if (typeof value === "string") return INT64_FIELDS.has(name) && /^-?\d+$/.test(value) ? Number(value) : value;
  if (Array.isArray(value)) return value.map((item) => plain(item, name));
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [snake(key), plain(item, key)]));
}

// ---- errors ---------------------------------------------------------------------

const failuresIn = (error: any): any[] => (error?.details ?? []).filter((d: any) => String(d["@type"]).endsWith("GoogleAdsFailure"));

/** Every error of a refused request in one text */
export function describeFailure(answer: any, status: number): string {
  const { error } = (Array.isArray(answer) ? answer[0] : answer) ?? {};
  const failures = failuresIn(error);
  if (!failures.length) return `Google Ads refused the request (HTTP ${status}): ${error?.message ?? "no reason given"}`;
  const messages = failures.flatMap((failure) => (failure.errors ?? []).map(describeError));
  return `Google Ads API error (request_id ${failures[0].requestId ?? "-"}): ${messages.join("; ")}`;
}

/** "criterion_error=KEYWORD_HAS_INVALID_CHARS | message | field: ... | hint in plain words" */
function describeError(error: any): string {
  const [kind, value] = Object.entries(error.errorCode ?? {})[0] ?? [];
  const code = kind ? `${snake(kind)}=${value}` : "";
  const field = (error.location?.fieldPathElements ?? []).map((e: any) => e.fieldName).join(".");
  const hint = HINTS.find(([key]) => code.includes(key))?.[1];
  return [code, error.message, field && `field: ${field}`, hint].filter(Boolean).join(" | ");
}

/** Not every 401 is about the sign-in: people without any Google Ads account get one too, and signing in again won't help. */
function isSignInError(answer: any): boolean {
  const { error } = (Array.isArray(answer) ? answer[0] : answer) ?? {};
  const codes = failuresIn(error).flatMap((f) => (f.errors ?? []).map((e: any) => String(e.errorCode?.authenticationError ?? "")));
  return !codes.length || codes.some((code) => code.startsWith("OAUTH_TOKEN") || code.startsWith("GOOGLE_ACCOUNT"));
}

/** From the answer to a request with partialFailure */
export function failuresByOperation(answer: any, count: number): Map<number, string> {
  const failures = new Map<number, string>();
  const status = answer.partialFailureError;
  if (!status?.code) return failures;
  const add = (index: number, message: string) => failures.set(index, failures.has(index) ? `${failures.get(index)}; ${message}` : message);
  const unassigned: string[] = [];
  for (const error of failuresIn(status).flatMap((failure) => failure.errors ?? [])) {
    const element = (error.location?.fieldPathElements ?? []).find((e: any) => ["operations", "mutate_operations"].includes(e.fieldName));
    if (element) add(Number(element.index ?? 0), describeError(error));
    else unassigned.push(describeError(error));
  }
  if (failures.size && !unassigned.length) return failures;
  // Google does not say which change failed. Those that worked have a resource name in the results, the others do not.
  const message = unassigned.join("; ") || status.message || "Google gave no reason";
  for (let i = 0; i < count; i++) if (!answer.results?.[i]?.resourceName && !failures.has(i)) add(i, message);
  return failures;
}
