// Copyright (C) 2026 Tobias Leingruber
// SPDX-License-Identifier: AGPL-3.0-only
// Portfolio bid strategies: one strategy shared by several campaigns, each keeping its own budget.
//
//   create    a portfolio and assign campaigns to it, in one request (all or nothing)
//   assign    campaigns to an existing portfolio
//   unassign  campaigns back to a standard strategy
//   update    the targets of a portfolio
//   remove    a portfolio that no campaign uses any more
//
// Shared budgets are never created or changed here. A portfolio that Google created together with a shared budget
// ("aligned") only works with that budget: ads-pilot neither assigns campaigns to it nor removes it.

import type { GoogleAds } from "./ads.ts";
import { formatId, type Profile, Refused } from "./config.ts";
import { type Change, type LogEntry, Plan } from "./engine.ts";
import { isNumber, lastId, length, micros, moneyOrNull, quote, round, type Row, same, short, show, signed, unique } from "./format.ts";
import * as standard from "./strategy.ts";
import type { State, Values } from "./strategy.ts";

const ACTIONS = ["create", "assign", "unassign", "update", "remove"];
/** Type -> its name in GAQL and in the request, and which target it has */
const TYPES: Record<string, { field: string; group: string; target?: "cpa" | "roas" }> = {
  MAXIMIZE_CONVERSIONS: { field: "maximize_conversions", group: "maximizeConversions", target: "cpa" },
  MAXIMIZE_CONVERSION_VALUE: { field: "maximize_conversion_value", group: "maximizeConversionValue", target: "roas" },
  TARGET_CPA: { field: "target_cpa", group: "targetCpa", target: "cpa" },
  TARGET_ROAS: { field: "target_roas", group: "targetRoas", target: "roas" },
  TARGET_SPEND: { field: "target_spend", group: "targetSpend" },
};
export const TYPE_NAMES = Object.keys(TYPES);
const MAX_CAMPAIGNS = 50;

const b = "bidding_strategy";
const STRATEGY_FIELDS = [...["resource_name", "id", "name", "type", "status", "non_removed_campaign_count", "aligned_campaign_budget_id"].map((f) => `${b}.${f}`),
  `${b}.maximize_conversions.target_cpa_micros`, `${b}.maximize_conversions.cpc_bid_ceiling_micros`,
  `${b}.maximize_conversion_value.target_roas`, `${b}.maximize_conversion_value.cpc_bid_ceiling_micros`,
  `${b}.target_cpa.target_cpa_micros`, `${b}.target_cpa.cpc_bid_ceiling_micros`,
  `${b}.target_roas.target_roas`, `${b}.target_roas.cpc_bid_ceiling_micros`, `${b}.target_spend.cpc_bid_ceiling_micros`].join(", ");
const CAMPAIGN_FIELDS = ["campaign.resource_name", "campaign.id", "campaign.name", "campaign.status", "campaign.advertising_channel_type",
  "campaign.bidding_strategy", "campaign.bidding_strategy_type", "campaign.bidding_strategy_system_status", "campaign.campaign_budget",
  "campaign_budget.amount_micros", "campaign_budget.explicitly_shared", ...standard.READ_FIELDS, "customer.currency_code"].join(", ");

function portfolioState(row: Row): State {
  const strategy = row[`${b}.type`];
  const type = TYPES[strategy];
  const value = (field: string) => row[`${b}.${type?.field}.${field}`];
  return stateOf(row[`${b}.name`], String(row[`${b}.id`]), strategy, {
    ...standard.NO_VALUES,
    targetCpa: moneyOrNull(value("target_cpa_micros")),
    targetRoas: value("target_roas") ? value("target_roas") * 100 : null,
    cpcCeiling: moneyOrNull(value("cpc_bid_ceiling_micros")),
  });
}

function stateOf(portfolio: string, id: string | null, strategy: string, { targetCpa, targetRoas, cpcCeiling }: Values): State {
  const target = TYPES[strategy]?.target;
  return {
    portfolio, portfolio_id: id, strategy,
    ...(target === "cpa" ? { target_cpa: targetCpa ? round(targetCpa) : null } : {}),
    ...(target === "roas" ? { target_roas_percent: targetRoas ? round(targetRoas, 1) : null } : {}),
    cpc_bid_ceiling: cpcCeiling ? round(cpcCeiling) : null,
  };
}

function describe(state: State, currency: string): string {
  if (state.portfolio === undefined) return standard.describe(state, currency);
  return `portfolio '${state.portfolio}': ${standard.describe(state, currency)}`.replace(", no max. CPC", "");
}

const loadPortfolios = async (ads: GoogleAds, cid: string, login: string | null, where: string): Promise<Row[]> =>
  (await ads.search(cid, `SELECT ${STRATEGY_FIELDS} FROM bidding_strategy ${where}`, login, 200))[0];
const loadCampaigns = async (ads: GoogleAds, cid: string, login: string | null, where: string): Promise<Row[]> =>
  (await ads.search(cid, `SELECT ${CAMPAIGN_FIELDS} FROM campaign ${where}`, login, 500))[0];

async function findPortfolio(ads: GoogleAds, cid: string, login: string | null, id: string | null): Promise<Row> {
  if (!isNumber(id)) throw new Refused("portfolio_id must be a number (see list_bidding_strategies).");
  const [row] = await loadPortfolios(ads, cid, login, `WHERE bidding_strategy.id = ${id}`);
  if (!row || row[`${b}.status`] === "REMOVED") throw new Refused(`Portfolio bid strategy ${id} not found (or removed) in account ${formatId(cid)}.`);
  return row;
}

async function findCampaigns(ads: GoogleAds, cid: string, login: string | null, given: string[] | null): Promise<Row[]> {
  const ids = unique((given ?? []).map((id) => String(id).trim()));
  if (!ids.length || ids.length > MAX_CAMPAIGNS) throw new Refused(`Give between 1 and ${MAX_CAMPAIGNS} campaign IDs.`);
  const bad = ids.filter((id) => !isNumber(id));
  if (bad.length) throw new Refused(`Invalid campaign ID(s) ${quote(bad)}.`);
  const rows = new Map((await loadCampaigns(ads, cid, login, `WHERE campaign.id IN (${ids.join(", ")})`)).map((r) => [String(r["campaign.id"]), r]));
  const missing = ids.filter((id) => !rows.has(id) || rows.get(id)!["campaign.status"] === "REMOVED");
  if (missing.length) throw new Refused(`Campaign(s) not found (or removed) in account ${formatId(cid)}: ${quote(missing)}.`);
  for (const r of rows.values()) {
    if (r["campaign.advertising_channel_type"] !== "SEARCH") {
      throw new Refused(`Campaign '${r["campaign.name"]}' is ${r["campaign.advertising_channel_type"]}. ads-pilot puts only Search campaigns ` +
        "into portfolio strategies (Performance Max does not support them).");
    }
  }
  return ids.map((id) => rows.get(id)!);
}

function refuseAligned(row: Row, action: string): void {
  const budget = row[`${b}.aligned_campaign_budget_id`];
  if (budget) {
    throw new Refused(`Portfolio '${row[`${b}.name`]}' is tied to shared budget ${budget} (created together in Google Ads). ads-pilot does not ` +
      `touch shared budgets, so it does not ${action}. Create a new portfolio with action create instead, or do it in Google Ads.`);
  }
}

/** The state of a campaign, whether it bids on its own or in a portfolio. cache: portfolios already loaded */
async function campaignState(ads: GoogleAds, cid: string, login: string | null, row: Row, cache = new Map<string, State>()): Promise<State> {
  const portfolio = row["campaign.bidding_strategy"];
  if (!portfolio) return standard.currentState(row);
  if (!cache.has(portfolio)) {
    const [found] = await loadPortfolios(ads, cid, login, `WHERE bidding_strategy.resource_name = '${portfolio}'`);
    cache.set(portfolio, found ? portfolioState(found) : { portfolio, portfolio_id: lastId(portfolio), strategy: row["campaign.bidding_strategy_type"] });
  }
  return cache.get(portfolio)!;
}

// ---- reading ------------------------------------------------------------------------------------

export async function listBiddingStrategies(ads: GoogleAds, cid: string, login: string | null): Promise<Record<string, unknown>> {
  const portfolios = await loadPortfolios(ads, cid, login, "WHERE bidding_strategy.status != 'REMOVED'");
  const campaigns = await loadCampaigns(ads, cid, login, "WHERE campaign.status != 'REMOVED' AND campaign.bidding_strategy IS NOT NULL");
  const budgets = await sharedBudgetUsers(ads, cid, login);
  const currency = await ads.currency(cid, login);
  const list = portfolios.map((p) => {
    const members = campaigns.filter((c) => c["campaign.bidding_strategy"] === p[`${b}.resource_name`]);
    const ids = members.map((c) => String(c["campaign.id"]));
    const state = portfolioState(p);
    const aligned = p[`${b}.aligned_campaign_budget_id`];
    return {
      ...state, description: describe(state, currency), campaign_count: p[`${b}.non_removed_campaign_count`] ?? null,
      aligned_shared_budget_id: aligned ? String(aligned) : null,
      campaigns: members.map((c) => ({
        id: String(c["campaign.id"]), name: c["campaign.name"], status: c["campaign.status"], system_status: c["campaign.bidding_strategy_system_status"] ?? null,
        daily_budget: moneyOrNull(c["campaign_budget.amount_micros"]), shared_budget: Boolean(c["campaign_budget.explicitly_shared"]),
        shares_budget_outside_portfolio: sharesOutside(c, ids, budgets),
      })),
    };
  });
  return { portfolio_bidding_strategies: list, count: list.length,
    note: "system_status shows Google's view, e.g. LEARNING_NEW or MISCONFIGURED_SHARED_BUDGET. Portfolios with an aligned_shared_budget_id are " +
      "tied to that shared budget; ads-pilot does not assign campaigns to them or remove them." };
}

/** Shared budget -> IDs of the campaigns that use it */
async function sharedBudgetUsers(ads: GoogleAds, cid: string, login: string | null): Promise<Map<string, string[]>> {
  const [rows] = await ads.search(cid, "SELECT campaign.id, campaign.campaign_budget FROM campaign WHERE campaign.status != 'REMOVED' " +
    "AND campaign_budget.explicitly_shared = TRUE", login, 500);
  const users = new Map<string, string[]>();
  for (const r of rows) users.set(r["campaign.campaign_budget"], [...(users.get(r["campaign.campaign_budget"]) ?? []), String(r["campaign.id"])]);
  return users;
}
const sharesOutside = (row: Row, members: string[], budgets: Map<string, string[]>): boolean =>
  Boolean(row["campaign_budget.explicitly_shared"]) && (budgets.get(row["campaign.campaign_budget"]) ?? []).some((id) => !members.includes(id));

// ---- what the dry run warns about -----------------------------------------------------------------

/** rows: campaigns that change. members: IDs of all campaigns in the portfolio afterwards. */
async function addWarnings(ads: GoogleAds, cid: string, login: string | null, rows: Row[], members: string[], logged: LogEntry[], plan: Plan): Promise<void> {
  plan.warnings.push("Every strategy switch starts a learning phase of about 1 to 2 weeks. Results swing in that time; judge them afterwards.");
  const ids = members.join(", ");
  const [stats] = await ads.search(cid, "SELECT campaign.id, campaign.name, metrics.conversions FROM campaign WHERE campaign.id IN " +
    `(${ids}) AND segments.date DURING LAST_30_DAYS`, login, 500);
  const perCampaign = new Map<string, { name: string; count: number }>();
  for (const s of stats) {
    const entry = perCampaign.get(String(s["campaign.id"])) ?? { name: s["campaign.name"], count: 0 };
    entry.count += Number(s["metrics.conversions"] ?? 0);
    perCampaign.set(String(s["campaign.id"]), entry);
  }
  const counts = [...perCampaign.values()];
  const total = counts.reduce((sum, { count }) => sum + count, 0);
  plan.warnings.push(`Primary conversions in the last 30 days: ${short(total)} in the portfolio (${counts.map((c) => `'${c.name}' ${short(c.count)}`).join(", ") || "none"}).` +
    (total < standard.MIN_CONVERSIONS ? ` That is under about ${standard.MIN_CONVERSIONS} in total: smart bidding has little data to learn from, even together.` : ""));
  for (const r of rows) {
    const last = await standard.lastBiddingChange(ads, cid, login, String(r["campaign.id"]), logged);
    if (last) {
      plan.warnings.push(`The bidding of campaign '${r["campaign.name"]}' was last changed on ${last}, less than ${standard.LEARNING_DAYS} days ago: ` +
        "its learning phase is probably still running.");
    }
  }

  // Do all campaigns bid on the same goals? And which conversion actions count for them?
  const [goals] = await ads.search(cid, "SELECT campaign.id, campaign.name, campaign_conversion_goal.category, campaign_conversion_goal.origin " +
    `FROM campaign_conversion_goal WHERE campaign_conversion_goal.biddable = TRUE AND campaign.id IN (${ids})`, login, 1000);
  const goalOf = (r: Row, table: string) => `${r[`${table}.category`]} (${r[`${table}.origin`]})`;
  const perName = new Map<string, { name: string; goals: string[] }>();
  for (const g of goals) {
    const entry = perName.get(String(g["campaign.id"])) ?? { name: g["campaign.name"], goals: [] };
    entry.goals = unique([...entry.goals, goalOf(g, "campaign_conversion_goal")]).sort();
    perName.set(String(g["campaign.id"]), entry);
  }
  const sets = [...perName.values()];
  if (new Set(sets.map((s) => s.goals.join())).size > 1) {
    plan.warnings.push(`The campaigns bid on different conversion goals: ${sets.map((s) => `'${s.name}': ${s.goals.join(", ")}`).join("; ")}. ` +
      "A portfolio learns from all of them together.");
  }
  if (sets.length) {
    const [actions] = await ads.search(cid, "SELECT conversion_action.name, conversion_action.category, conversion_action.origin " +
      "FROM conversion_action WHERE conversion_action.status = 'ENABLED' AND conversion_action.primary_for_goal = TRUE", login, 500);
    for (const goal of unique(sets.flatMap((s) => s.goals)).sort()) {
      const names = actions.filter((a) => goalOf(a, "conversion_action") === goal).map((a) => a["conversion_action.name"]);
      if (names.length > 1) {
        plan.warnings.push(`Goal ${goal} counts ${names.length} primary actions for every campaign: ${quote(names)}. If they belong to different ` +
          "websites, the campaigns optimize for all of them.");
      }
    }
  }
  const budgets = await sharedBudgetUsers(ads, cid, login);
  for (const r of rows.filter((row) => sharesOutside(row, members, budgets))) {
    plan.warnings.push(`Campaign '${r["campaign.name"]}' shares its budget with campaigns outside this portfolio. Google then shows the strategy as misconfigured.`);
  }
}

/** Checks the values. Returns a critical warning per profile limit they exceed. */
function checkValues(strategy: string, values: Values, profile: Profile): string[] {
  const type = TYPES[strategy];
  if (!type) throw new Refused(`strategy must be one of: ${TYPE_NAMES.join(", ")}.`);
  standard.checkAllowed(strategy, profile);
  if (values.targetCpa !== null && type.target !== "cpa") throw new Refused("target_cpa only goes with MAXIMIZE_CONVERSIONS or TARGET_CPA.");
  if (values.targetRoas !== null && type.target !== "roas") throw new Refused("target_roas_percent only goes with MAXIMIZE_CONVERSION_VALUE or TARGET_ROAS.");
  if (strategy === "TARGET_CPA" && !values.targetCpa) throw new Refused("TARGET_CPA needs target_cpa.");
  if (strategy === "TARGET_ROAS" && !values.targetRoas) throw new Refused("TARGET_ROAS needs target_roas_percent.");
  standard.checkPositive(values);
  return standard.limitWarnings(values, profile, strategy === "TARGET_SPEND");
}

/** The fields of a portfolio in the request, and their mask */
function requestFields(strategy: string, { targetCpa, targetRoas, cpcCeiling }: Values): { fields: Record<string, object>; updateMask: string } {
  const { group, target } = TYPES[strategy];
  const content = {
    ...(target === "cpa" ? { targetCpaMicros: micros(targetCpa ?? 0) } : {}),
    ...(target === "roas" ? { targetRoas: (targetRoas ?? 0) / 100 } : {}),
    ...(cpcCeiling ? { cpcBidCeilingMicros: micros(cpcCeiling) } : {}), // for some types, Google rejects 0 as a ceiling
  };
  return { fields: { [group]: content }, updateMask: Object.keys(content).map((key) => `${group}.${key}`).join(",") };
}

function campaignChange(row: Row, old: State, value: State): Change {
  const currency = row["customer.currency_code"] ?? "";
  const budget = (moneyOrNull(row["campaign_budget.amount_micros"]) ?? 0).toFixed(2);
  return {
    object: `bid strategy of campaign '${row["campaign.name"]}': ${describe(old, currency)} -> ${describe(value, currency)}; budget stays ` +
      `${budget} ${currency}/day${row["campaign_budget.explicitly_shared"] ? " (shared budget)" : ""}`,
    field: "bidding_strategy", old, new: value, resource: row["campaign.resource_name"], object_type: "campaign_bidding_strategy",
    object_id: String(row["campaign.id"]), name: row["campaign.name"],
  };
}

// ---- the write tool ---------------------------------------------------------------------------------

export interface PortfolioChange {
  action: string;
  name?: string | null;
  portfolioId?: string | null;
  strategy?: string | null;
  standardStrategy?: string | null;
  campaignIds?: string[] | null;
  values: Values;
  isRevert?: boolean;
}

const BUDGETS_STAY = "Budgets are not touched: every campaign keeps its own budget.";

export async function planPortfolio(ads: GoogleAds, cid: string, login: string | null, change: PortfolioChange, profile: Profile, logged: LogEntry[]): Promise<Plan> {
  switch (change.action) {
    case "create": return create(ads, cid, login, change, profile, logged);
    case "assign": return assign(ads, cid, login, change, logged);
    case "unassign": return unassign(ads, cid, login, change, profile);
    case "update": return update(ads, cid, login, change, profile);
    case "remove": return remove(ads, cid, login, change);
    default: throw new Refused(`action must be one of: ${ACTIONS.join(", ")}.`);
  }
}

async function create(ads: GoogleAds, cid: string, login: string | null, change: PortfolioChange, profile: Profile, logged: LogEntry[]): Promise<Plan> {
  const name = String(change.name ?? "").trim();
  if (!name || length(name) > 255) throw new Refused("create needs a name (max 255 characters).");
  const strategy = String(change.strategy ?? "").toUpperCase();
  const critical = checkValues(strategy, change.values, profile);
  const taken = (await loadPortfolios(ads, cid, login, "WHERE bidding_strategy.status != 'REMOVED'"))
    .find((p) => p[`${b}.name`].trim().toLowerCase() === name.toLowerCase());
  if (taken) throw new Refused(`A portfolio named '${name}' exists already (ID ${taken[`${b}.id`]}). Use assign, or choose another name.`);
  const rows = await findCampaigns(ads, cid, login, change.campaignIds ?? null);

  const temporary = `customers/${cid}/biddingStrategies/-1`;
  const state = stateOf(name, null, strategy, change.values);
  const plan = new Plan("googleAds", { critical });
  plan.add({ biddingStrategyOperation: { create: { resourceName: temporary, name, ...requestFields(strategy, change.values).fields } } },
    { object: `new ${describe(state, rows[0]["customer.currency_code"] ?? "")}`, field: "portfolio", old: null, new: state, resource: temporary,
      object_type: "portfolio_bidding_strategy", name });
  const cache = new Map<string, State>();
  for (const r of rows) {
    plan.add({ campaignOperation: { update: { resourceName: r["campaign.resource_name"], biddingStrategy: temporary }, updateMask: "biddingStrategy" } },
      campaignChange(r, await campaignState(ads, cid, login, r, cache), state));
  }
  plan.warnings.push(BUDGETS_STAY);
  await addWarnings(ads, cid, login, rows, rows.map((r) => String(r["campaign.id"])), logged, plan);
  return plan;
}

async function assign(ads: GoogleAds, cid: string, login: string | null, change: PortfolioChange, logged: LogEntry[]): Promise<Plan> {
  const portfolio = await findPortfolio(ads, cid, login, change.portfolioId ?? null);
  refuseAligned(portfolio, "assign campaigns to it");
  const resource = portfolio[`${b}.resource_name`];
  const rows = await findCampaigns(ads, cid, login, change.campaignIds ?? null);
  const plan = new Plan("campaigns", { partialFailure: true });
  const cache = new Map<string, State>();
  const todo = rows.filter((r) => r["campaign.bidding_strategy"] !== resource);
  for (const r of rows.filter((row) => !todo.includes(row))) plan.warnings.push(`Campaign '${r["campaign.name"]}' already uses this portfolio, skipped.`);
  for (const r of todo) {
    plan.add({ update: { resourceName: r["campaign.resource_name"], biddingStrategy: resource }, updateMask: "biddingStrategy" },
      campaignChange(r, await campaignState(ads, cid, login, r, cache), portfolioState(portfolio)));
  }
  if (todo.length && !change.isRevert) {
    const members = await loadCampaigns(ads, cid, login, `WHERE campaign.bidding_strategy = '${resource}' AND campaign.status != 'REMOVED'`);
    plan.warnings.push(BUDGETS_STAY);
    await addWarnings(ads, cid, login, todo, unique([...members, ...todo].map((r) => String(r["campaign.id"]))), logged, plan);
  }
  return plan;
}

async function unassign(ads: GoogleAds, cid: string, login: string | null, change: PortfolioChange, profile: Profile): Promise<Plan> {
  const strategy = String(change.standardStrategy ?? "").toUpperCase();
  if (!standard.STRATEGIES.includes(strategy)) throw new Refused(`unassign needs standard_strategy, one of: ${standard.STRATEGIES.join(", ")}.`);
  standard.checkAllowed(strategy, profile);
  const critical = standard.checkValues(strategy, change.values, profile);
  const rows = await findCampaigns(ads, cid, login, change.campaignIds ?? null);
  const { fields, updateMask, state } = standard.standardStrategy(strategy, change.values);
  const plan = new Plan("campaigns", { partialFailure: true, critical });
  const cache = new Map<string, State>();
  for (const r of rows) {
    const portfolio = r["campaign.bidding_strategy"];
    if (!portfolio) throw new Refused(`Campaign '${r["campaign.name"]}' does not use a portfolio. Use set_bidding_strategy.`);
    if (change.portfolioId && lastId(portfolio) !== String(change.portfolioId)) throw new Refused(`Campaign '${r["campaign.name"]}' is not in portfolio ${change.portfolioId}.`);
    plan.add({ update: { resourceName: r["campaign.resource_name"], ...fields }, updateMask }, campaignChange(r, await campaignState(ads, cid, login, r, cache), state));
  }
  if (!change.isRevert) plan.warnings.push("Leaving a portfolio starts a new learning phase of about 1 to 2 weeks for each campaign.");
  return plan;
}

async function remove(ads: GoogleAds, cid: string, login: string | null, change: PortfolioChange): Promise<Plan> {
  const portfolio = await findPortfolio(ads, cid, login, change.portfolioId ?? null);
  const label = `portfolio bid strategy '${portfolio[`${b}.name`]}'`;
  refuseAligned(portfolio, "remove it (Google removes such a portfolio only together with its budget)");
  const count = portfolio[`${b}.non_removed_campaign_count`] ?? 0;
  if (count) throw new Refused(`${label} is still used by ${count} campaign(s). Unassign them first.`);
  const resource = portfolio[`${b}.resource_name`];
  const plan = new Plan("biddingStrategies");
  plan.add({ remove: resource }, { object: label, field: "status", old: "ENABLED", new: "REMOVED", resource, object_type: "portfolio_bidding_strategy",
    object_id: String(portfolio[`${b}.id`]), name: portfolio[`${b}.name`] });
  plan.warnings.push("Removing a portfolio is final; revert_change cannot bring it back.");
  return plan;
}

/** Change the targets of a portfolio */
async function update(ads: GoogleAds, cid: string, login: string | null, change: PortfolioChange, profile: Profile): Promise<Plan> {
  const portfolio = await findPortfolio(ads, cid, login, change.portfolioId ?? null);
  const label = `portfolio bid strategy '${portfolio[`${b}.name`]}'`;
  const resource = portfolio[`${b}.resource_name`];
  const old = portfolioState(portfolio);
  const target = TYPES[old.strategy]?.target;
  if (!TYPES[old.strategy]) throw new Refused(`${label} is ${old.strategy}; ads-pilot changes targets only of ${TYPE_NAMES.join(", ")}.`);
  const given = change.values;
  if ((given.targetCpa !== null && target !== "cpa") || (given.targetRoas !== null && target !== "roas")) {
    throw new Refused(`${label} is ${old.strategy}; that target does not apply.`);
  }
  // What is not given stays as it is.
  const values: Values = { ...standard.NO_VALUES, targetCpa: given.targetCpa ?? old.target_cpa ?? null, targetRoas: given.targetRoas ?? old.target_roas_percent ?? null,
    cpcCeiling: given.cpcCeiling ?? old.cpc_bid_ceiling ?? null };
  standard.checkAllowed(old.strategy, profile);
  standard.checkPositive(given);
  const critical = standard.limitWarnings({ ...given, cpcCeiling: values.cpcCeiling }, profile, old.strategy === "TARGET_SPEND");
  const state = stateOf(old.portfolio!, old.portfolio_id!, old.strategy, values);
  const plan = new Plan("biddingStrategies", { critical });
  if (same(old, state)) return plan;
  if (!change.isRevert) {
    for (const key of ["target_cpa", "target_roas_percent"] as const) {
      const [before, after] = [old[key], state[key]];
      if (!before || !after) continue;
      const step = ((after - before) / before) * 100;
      if (Math.abs(step) > profile.max_target_change_percent) {
        plan.critical.push(`From ${short(before)} to ${short(after)} is a change of ${signed(step)}%, more than the ` +
          `${profile.max_target_change_percent.toFixed(0)}% per step in this profile (max_target_change_percent).`);
      }
    }
  }
  const { fields, updateMask } = requestFields(old.strategy, values);
  const campaigns = await loadCampaigns(ads, cid, login, `WHERE campaign.bidding_strategy = '${resource}' AND campaign.status != 'REMOVED'`);
  const currency = await ads.currency(cid, login);
  plan.add({ update: { resourceName: resource, ...fields }, updateMask },
    { object: `targets of ${label} (${campaigns.length} campaigns): ${describe(old, currency)} -> ${describe(state, currency)}`, field: "targets", old, new: state,
      resource, object_type: "portfolio_bidding_strategy", object_id: old.portfolio_id!, name: old.portfolio });
  plan.warnings.push(campaigns.length
    ? `This changes the bidding of all ${campaigns.length} campaigns in the portfolio: ${quote(campaigns.map((c) => c["campaign.name"]))}. ` +
      "Smart bidding needs some days to adjust; judge results after 1-2 weeks."
    : "No campaign uses this portfolio right now.");
  return plan;
}

// ---- undo --------------------------------------------------------------------------------------------

export async function planRevert(ads: GoogleAds, cid: string, login: string | null, entry: LogEntry, profile: Profile): Promise<Plan> {
  const { old, new: value } = entry as { old: State; new: State };
  let change: PortfolioChange;
  if (entry.object_type === "portfolio_bidding_strategy") {
    if (entry.field !== "targets") {
      throw new Refused("Creating or removing a portfolio cannot be reverted. A created portfolio can be removed with action remove once no campaign uses it.");
    }
    change = { action: "update", portfolioId: entry.object_id, values: { ...standard.NO_VALUES, targetCpa: old.target_cpa ?? null,
      targetRoas: old.target_roas_percent ?? null, cpcCeiling: old.cpc_bid_ceiling ?? null } };
  } else {
    const campaignIds = [entry.object_id!];
    const [row] = await findCampaigns(ads, cid, login, campaignIds);
    const current = await campaignState(ads, cid, login, row);
    const unchanged = value.portfolio !== undefined ? current.portfolio === value.portfolio && current.strategy === value.strategy : same(current, value);
    if (!unchanged) {
      throw new Refused(`Not reverted: the strategy changed since. Logged new state: ${show(value)}. Current state: ${show(current)}. Check in ` +
        "Google Ads and change it by hand if needed.");
    }
    if (old.portfolio !== undefined) {
      change = { action: "assign", portfolioId: old.portfolio_id, campaignIds, values: standard.NO_VALUES };
    } else {
      const { strategy, values } = standard.revertTo(old);
      change = { action: "unassign", standardStrategy: strategy, campaignIds, values };
    }
  }
  const plan = await planPortfolio(ads, cid, login, { ...change, isRevert: true }, profile, []);
  if (!plan.changes.length) throw new Refused("Nothing to revert: the old state is already in place.");
  return plan;
}
