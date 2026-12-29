// Copyright (C) 2026 Tobias Leingruber
// SPDX-License-Identifier: AGPL-3.0-only
// The settings of one server: default account and limits. The options are the same as in profiles/example.yaml.

/** Wrong input or a guardrail: nothing was changed. The text goes to Claude. */
export class Refused extends Error {}

export type Level = "read_only" | "standard" | "full";

/** Money limits every account can have for itself, set in the chat (access.ts). Without an own value, the general one applies. */
export const ACCOUNT_LIMITS = ["max_daily_budget", "max_total_daily_budget", "max_budget_change_percent", "max_target_cpa",
  "max_target_change_percent", "max_cpc"] as const;
export type Limits = Partial<Record<(typeof ACCOUNT_LIMITS)[number], number>>;

export interface Profile {
  name: string;
  default_customer_id: string | null;
  login_customer_id: string | null;
  /** Accounts released in older profiles. They count as unlocked, unless they were locked in the chat. */
  allowed_customer_ids: string[];
  /** Holds single accounts back. The chat cannot lift this. */
  account_levels: Record<string, Level>;
  /** Tools that run after a yes in the chat, without a click, e.g. for scheduled tasks. The chat cannot change this. */
  approve_in_chat?: string[];
  // Going beyond these needs an extra confirmation:
  max_daily_budget: number | null; // one campaign
  max_total_daily_budget: number | null; // all active campaigns of an account together
  max_budget_change_percent: number;
  max_target_change_percent: number;
  max_target_cpa: number | null;
  max_cpc: number | null;
  conversion_remove_lookback_days: number;
  // Fixed limits:
  max_negative_keywords_per_call: number;
  max_conversion_actions_per_call: number;
  allow_campaign_status_change: boolean;
  allow_location_changes: boolean;
  allowed_bidding_strategies: string[] | null; // null = all supported strategies
}

/** "123-456-7890" -> "1234567890" */
export function normalizeId(value: unknown): string {
  if (value === null || value === undefined || String(value).trim() === "") {
    throw new Refused("No customer ID given and no default_customer_id in the profile.");
  }
  const digits = String(value).replace(/[\s-]/g, "");
  if (!/^\d{10}$/.test(digits)) throw new Refused(`Invalid customer ID '${value}'. Expected 10 digits, e.g. 123-456-7890.`);
  return digits;
}

/** "1234567890" -> "123-456-7890", the way Google Ads shows it */
export const formatId = (id: string): string => `${id.slice(0, 3)}-${id.slice(3, 6)}-${id.slice(6)}`;

const KEYS = new Set(["default_customer_id", "login_customer_id", "allowed_customer_ids", "accounts", "max_daily_budget", "max_total_daily_budget",
  "max_budget_change_percent", "max_target_change_percent", "max_target_cpa", "max_cpc", "conversion_remove_lookback_days",
  "max_negative_keywords_per_call", "max_conversion_actions_per_call", "allow_campaign_status_change",
  "allow_location_changes", "allowed_bidding_strategies", "approve_in_chat"]);
const LEVELS = ["read_only", "standard", "full"];

/** Checks the settings. A typo must not silently switch a limit off, so unknown keys are an error. */
export function profileFrom(name: string, data: Record<string, any>): Profile {
  const unknown = Object.keys(data).filter((key) => !KEYS.has(key));
  if (unknown.length) throw new Refused(`Unknown setting(s): ${unknown.join(", ")}.`);
  const empty = (key: string) => data[key] === undefined || data[key] === null || data[key] === "";
  const id = (key: string) => (empty(key) ? null : normalizeId(data[key]));
  const number = (key: string): number | null => {
    if (empty(key)) return null;
    const value = typeof data[key] === "boolean" ? NaN : Number(data[key]);
    if (!(value > 0) || !Number.isFinite(value)) throw new Refused(`${key} must be a number greater than 0, got '${data[key]}'.`);
    return value;
  };
  const flag = (key: string): boolean => {
    if (empty(key)) return true;
    if (typeof data[key] !== "boolean") throw new Refused(`${key} must be true or false, got '${data[key]}'.`);
    return data[key];
  };
  const list = (key: string): unknown[] | null => {
    if (empty(key)) return null;
    if (!Array.isArray(data[key])) throw new Refused(`${key} must be a list.`);
    return data[key];
  };

  const levels: Record<string, Level> = {};
  const accounts = data.accounts ?? {};
  if (typeof accounts !== "object" || Array.isArray(accounts)) throw new Refused('accounts must map account IDs to a level, e.g. "123-456-7890": standard.');
  for (const [account, value] of Object.entries(accounts)) {
    const level = String(value ?? "").trim().toLowerCase();
    if (!LEVELS.includes(level)) throw new Refused(`Level of account ${account} must be one of ${LEVELS.join(", ")}, got '${level}'.`);
    levels[normalizeId(account)] = level as Level;
  }
  const strategies = list("allowed_bidding_strategies")?.map((s) => String(s).trim().toUpperCase());
  return {
    name,
    default_customer_id: id("default_customer_id"),
    login_customer_id: id("login_customer_id"),
    allowed_customer_ids: (list("allowed_customer_ids") ?? []).map(normalizeId),
    account_levels: levels,
    approve_in_chat: (list("approve_in_chat") ?? []).map((tool) => String(tool).trim()),
    max_daily_budget: number("max_daily_budget"),
    max_total_daily_budget: number("max_total_daily_budget"),
    max_budget_change_percent: number("max_budget_change_percent") ?? 50,
    max_target_change_percent: number("max_target_change_percent") ?? 30,
    max_target_cpa: number("max_target_cpa"),
    max_cpc: number("max_cpc"),
    conversion_remove_lookback_days: Math.floor(number("conversion_remove_lookback_days") ?? 90),
    max_negative_keywords_per_call: Math.floor(number("max_negative_keywords_per_call") ?? 50),
    max_conversion_actions_per_call: Math.floor(number("max_conversion_actions_per_call") ?? 50),
    allow_campaign_status_change: flag("allow_campaign_status_change"),
    allow_location_changes: flag("allow_location_changes"),
    allowed_bidding_strategies: strategies?.length ? strategies.sort() : null,
  };
}
