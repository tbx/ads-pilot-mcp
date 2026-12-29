// Copyright (C) 2026 Tobias Leingruber
// SPDX-License-Identifier: AGPL-3.0-only
// Every change follows the same two calls:
//
// 1. Dry run (confirm=false, the default): read the current values, build the operations, let Google validate
//    them (validateOnly) and return old and new values plus a confirm_token. Nothing changes.
// 2. Execute (confirm=true + that confirm_token): the plan is built again from the live account. Only if it is
//    identical to the dry run (same token) is it sent for real, and every change is written to the change log.
//    Where the app can show it, ads-pilot asks the user in between (approval.ts).
//
// Guardrails: changes only in accounts the user has unlocked one by one (access.ts); there, Google decides what
// the sign-in may do. No deletes of campaigns, ad groups, ads or keywords, no billing, users or account settings.
// Risky changes are not blocked but carry critical warnings, which need confirm_critical=true on top.

import { type Access, mayChange } from "./access.ts";
import { askForClick, type Click } from "./approval.ts";
import type { GoogleAds, MutateResult, Service } from "./ads.ts";
import { ACCOUNT_LIMITS, formatId, type Limits, type Profile, Refused } from "./config.ts";
import { hmac } from "./crypto.ts";
import { lastId, unique } from "./format.ts";

export const TOKEN_MINUTES = 15;

/** Tools that always need the extra confirmation, and why. Accounts limited to "standard" refuse them. */
export const CRITICAL_TOOLS: Record<string, string> = {
  set_bidding_strategy: "This changes the bid strategy: Google bids differently from then on, and results can swing for 1 to 2 weeks.",
  manage_portfolio_bidding_strategy: "This changes a bid strategy shared by several campaigns: results of all of them can swing for 1 to 2 weeks.",
  set_conversion_action_status: "This changes what counts as a conversion, and with it what smart bidding optimizes for.",
  set_conversion_action_settings: "This changes how conversions count, and with it what smart bidding optimizes for.",
};

export interface Change {
  object: string; // readable, e.g. "keyword 'espresso beans' [PHRASE] in ad group 'Espresso'"
  field: string;
  old: any;
  new: any;
  resource: string;
  object_type?: string; // e.g. "campaign_negative_keyword"
  object_id?: string; // e.g. the campaign or list the change belongs to
  name?: string; // e.g. the keyword text
  created?: boolean; // resource and object_id come from Google's answer
}

const NEXT_STEP_CLICK = "Show these changes to the user in a clear list, with the account name and any critical_warnings first. Then, without " +
  "waiting for an answer, call this tool again with exactly the same arguments plus confirm=true and this confirm_token. ads-pilot then asks " +
  "the user itself, and only their click makes the change. Do not ask for a yes in the chat as well.";

export type Operation = Record<string, any>;

export class Plan {
  service: Service;
  operations: Operation[] = [];
  changes: Change[] = [];
  warnings: string[] = [];
  /** Warnings the user must accept separately (confirm_critical=true) */
  critical: string[];
  /** true: one operation per change, good ones go through even if others fail */
  partialFailure: boolean;
  /** What to say when everything went through */
  done = "Changes are live and logged.";
  /** Extra fields for every log entry of this plan */
  logExtra: Record<string, unknown> = {};

  constructor(service: Service, options: { partialFailure?: boolean; critical?: string[] } = {}) {
    this.service = service;
    this.partialFailure = options.partialFailure ?? false;
    this.critical = options.critical ?? [];
  }

  add(operation: Operation, change: Change): void {
    this.operations.push(operation);
    this.changes.push(change);
  }
}

export interface LogEntry extends Omit<Change, "object_type" | "object_id" | "name" | "created"> {
  change_id: string;
  time: string;
  profile: string;
  user?: string;
  customer_id: string;
  tool: string;
  object_type: string | null;
  object_id: string | null;
  name: string | null;
  [extra: string]: unknown;
}

export interface ChangeLog {
  append(entries: LogEntry[]): Promise<void>;
  find(changeId: string): Promise<LogEntry | null>;
  /** Newest first */
  recent(limit: number): Promise<LogEntry[]>;
}

export interface Confirmation { confirm: boolean; confirmToken: string | null; confirmCritical: boolean; click?: Click }

/** New objects are planned under a temporary name (.../-1). Once they exist, result and log need the real one. */
function useRealNames(plan: Plan, names: (string | undefined)[]): void {
  const real = new Map(plan.operations.map((operation, i) => [(Object.values(operation)[0] as any)?.create?.resourceName, names[i]]));
  for (const change of plan.changes) {
    const name = real.get(change.resource);
    if (name) Object.assign(change, { resource: name, object_id: lastId(name), created: true });
  }
}

const shown = ({ object, field, old, new: value }: Change) => ({ object, field, old, new: value });

export class Writer {
  profile: Profile;
  ads: GoogleAds;
  access: Access;
  log: ChangeLog;
  secret: string;
  user: string;
  now: () => number;

  /** secret: key for the confirm tokens. user: email address of the person signed in, part of token and log. */
  constructor(options: { profile: Profile; ads: GoogleAds; access: Access; log: ChangeLog; secret: string; user: string; now?: () => number }) {
    this.profile = options.profile;
    this.ads = options.ads;
    this.access = options.access;
    this.log = options.log;
    this.secret = options.secret;
    this.user = options.user;
    this.now = options.now ?? Date.now;
  }

  /** Dry run or execute one plan. originalTool: for revert_change, the tool whose change is reverted; its rules apply. */
  async run(tool: string, cid: string, login: string | null, build: () => Promise<Plan>, confirmation: Confirmation, originalTool = tool): Promise<Record<string, any>> {
    await this.checkAccess(cid, originalTool);
    const { name } = await this.ads.accountInfo(cid, login);
    const where = { profile: this.profile.name, customer_id: formatId(cid), account_name: name };

    const plan = await build();
    if (!plan.changes.length) {
      return { ...where, mode: "no_change", message: "Everything already has the requested value.", warnings: plan.warnings };
    }
    if (plan.partialFailure && plan.operations.length !== plan.changes.length) throw new Error("partialFailure needs one operation per change");
    if (CRITICAL_TOOLS[originalTool]) plan.critical.unshift(CRITICAL_TOOLS[originalTool]);
    if (!confirmation.confirm) return { ...where, ...(await this.dryRun(tool, cid, login, plan, confirmation)) };

    await this.checkToken(tool, cid, plan, confirmation.confirmToken);
    if (this.asksItself(tool, confirmation)) {
      const refusal = await this.click(cid, name, plan, confirmation);
      if (refusal) return { ...where, ...refusal };
      plan.logExtra = { ...plan.logExtra, approved_by: "click" };
    } else if (plan.critical.length && !confirmation.confirmCritical) {
      throw new Refused("Nothing was changed. This change has critical warnings the user must accept separately: " +
        `${plan.critical.join(" ")} Ask the user, then repeat with confirm_critical=true.`);
    }
    const { failures, names } = await this.send(cid, login, plan, false);
    if (names) useRealNames(plan, names);
    const done = plan.changes.filter((_, i) => !failures.has(i));
    const ids = await this.record(tool, cid, done, { account_name: name || null, ...plan.logExtra });
    const result: Record<string, any> = {
      ...where, mode: "executed", message: plan.done,
      changes: done.map((change, i) => ({ ...shown(change), ...(change.created ? { id: change.object_id } : {}), change_id: ids[i] })), warnings: plan.warnings,
    };
    if (plan.critical.length) result.critical_warnings = plan.critical;
    if (failures.size) {
      result.mode = "partially_executed";
      result.message = `${done.length} of ${plan.changes.length} changes are live and logged. The others failed.`;
      result.failed = [...failures].sort(([a], [b]) => a - b).filter(([i]) => plan.changes[i])
        .map(([i, error]) => ({ ...shown(plan.changes[i]), error }));
    }
    return result;
  }

  private async dryRun(tool: string, cid: string, login: string | null, plan: Plan, confirmation: Confirmation): Promise<Record<string, any>> {
    const { failures } = await this.send(cid, login, plan, true);
    if (failures.size === plan.changes.length) {
      throw new Refused(`Google rejects every change: ${unique([...failures.values()]).sort().join("; ")}`);
    }
    const result: Record<string, any> = {
      mode: "dry_run",
      message: "Validated by Google. Nothing was changed.",
      changes: plan.changes.map((change, i) => ({ ...shown(change), ...(failures.has(i) ? { would_fail: failures.get(i) } : {}) })),
      warnings: plan.warnings,
      confirm_token: await this.token(tool, cid, plan, this.seconds()),
      next_step: "Show these changes to the user. Only after the user explicitly approves them, call this tool again with " +
        "exactly the same arguments plus confirm=true and this confirm_token.",
      confirm_token_valid_minutes: TOKEN_MINUTES,
    };
    if (plan.critical.length) {
      result.critical_warnings = plan.critical;
      result.next_step = "Show these changes to the user, with the account name, and put the critical_warnings first. Ask the " +
        "user explicitly whether to go ahead despite them. Only after a clear yes to that, call this tool again with exactly " +
        "the same arguments plus confirm=true, confirm_critical=true and this confirm_token.";
    }
    if (this.asksItself(tool, confirmation)) result.next_step = NEXT_STEP_CLICK;
    if (failures.size) {
      result.message = `Validated by Google. ${failures.size} of ${plan.changes.length} changes would fail (see would_fail); ` +
        "the others would go through. Nothing was changed.";
    }
    return result;
  }

  /** true: ads-pilot asks the user itself. false: the user says yes in the chat, because the app cannot ask or the settings say so. */
  private asksItself(tool: string, { click }: Confirmation): boolean {
    return click !== undefined && !this.profile.approve_in_chat?.includes(tool);
  }

  private click(cid: string, name: string, plan: Plan, { click, confirmToken }: Confirmation): Promise<object | null> {
    return askForClick(click!, plan, { cid, name }, confirmToken!, this.secret, this.seconds());
  }

  private async checkAccess(cid: string, tool: string): Promise<void> {
    const account = formatId(cid);
    const access = await this.access.of(cid);
    if (access === "locked") {
      throw new Refused(`Account ${account} is locked: reading works, changing does not. Every account is unlocked once, on its ` +
        "own. Ask the user whether ads-pilot may make changes in this account, naming it. If yes, use unlock_account, then " +
        "repeat this call.");
    }
    if (access === "read_only") throw this.readOnly(cid, "Reading still works. ");
    if (access === "standard" && CRITICAL_TOOLS[tool]) {
      throw new Refused(`Account ${account} is limited to standard in the profile file '${this.profile.name}': no bid strategies, ` +
        "portfolios or conversion actions. Only the user can lift that, by removing the line from the file.");
    }
  }

  private readOnly(cid: string, note = ""): Refused {
    return new Refused(`Account ${formatId(cid)} is set to read_only in the profile file '${this.profile.name}'. ${note}` +
      "Only the user can change that, in the file.");
  }

  /** Unlock exactly one client account for changes, in the same two steps as every change. */
  async unlock(cid: string, login: string | null, confirmation: Confirmation): Promise<Record<string, any>> {
    const tool = "unlock_account";
    const account = formatId(cid);
    const access = await this.access.of(cid);
    if (access === "read_only") throw this.readOnly(cid);
    const { name, manager, status } = await this.ads.accountInfo(cid, login);
    const where = { profile: this.profile.name, customer_id: account, account_name: name };
    if (access !== "locked") return { ...where, mode: "no_change", access, message: "This account is already unlocked." };
    if (manager === null) throw new Refused(`Google returned no details for account ${account}, so it stays locked.`);
    if (manager) {
      throw new Refused(`${account} '${name}' is a manager account. Manager accounts cannot be unlocked, and would not open ` +
        "their clients. Unlock the client accounts one by one.");
    }
    const plan = new Plan("customers");
    plan.changes.push({ object: `account '${name}' (${account})`, field: "changes_allowed", old: false, new: true,
      resource: `customers/${cid}`, object_type: "account", object_id: cid, name });
    if (!confirmation.confirm) {
      return {
        ...where, mode: "dry_run", account_status: status,
        message: `Nothing is unlocked yet. This would allow changes in '${name}' (${account}) and in no other account, from now ` +
          "on. What is possible there is decided by the rights of your Google login.",
        confirm_token: await this.token(tool, cid, plan, this.seconds()),
        next_step: this.asksItself(tool, confirmation) ? NEXT_STEP_CLICK
          : "Ask the user whether to unlock exactly this account, naming it. Only after a clear yes, call unlock_account " +
            "again with the same arguments plus confirm=true and this confirm_token.",
        confirm_token_valid_minutes: TOKEN_MINUTES,
      };
    }
    await this.checkToken(tool, cid, plan, confirmation.confirmToken);
    const byClick = this.asksItself(tool, confirmation);
    const refusal = byClick && (await this.click(cid, name, plan, confirmation));
    if (refusal) return { ...where, ...refusal };
    await this.access.decide(cid, true, name);
    await this.record(tool, cid, plan.changes, { account_name: name || null, ...(byClick ? { approved_by: "click" } : {}) });
    return { ...where, mode: "executed", access: await this.access.of(cid),
      message: `'${name}' (${account}) is unlocked. It stays unlocked until lock_account. Every change still starts as a dry run.`,
      limits: await this.limits(cid),
      next_step: "Tell the user which limits apply in this account and ask whether it should get its own (set_account_limits)." };
  }

  private async limits(cid: string): Promise<Record<string, number | null>> {
    const profile = await this.access.limitsFor(cid);
    return Object.fromEntries(ACCOUNT_LIMITS.map((limit) => [limit, profile[limit]]));
  }

  /** Give one unlocked account its own limits, in the same two steps as every change. Changes nothing in Google Ads. */
  async setLimits(cid: string, login: string | null, given: Record<string, number | null>, remove: string[], confirmation: Confirmation): Promise<Record<string, any>> {
    const tool = "set_account_limits";
    const account = formatId(cid);
    await this.checkAccess(cid, tool);
    const values = Object.fromEntries(Object.entries(given).filter(([, value]) => value !== null)) as Limits;
    for (const [limit, value] of Object.entries(values)) {
      if (!(value > 0)) throw new Refused(`${limit} must be greater than 0. To take a limit off this account, name it in remove.`);
    }
    const possible = ACCOUNT_LIMITS.join(", ");
    const unknown = remove.filter((limit) => !(ACCOUNT_LIMITS as readonly string[]).includes(limit));
    if (unknown.length) throw new Refused(`Unknown limit(s) in remove: ${unknown.join(", ")}. Possible: ${possible}.`);
    if (!Object.keys(values).length && !remove.length) throw new Refused(`Give at least one limit: ${possible}.`);
    const both = remove.filter((limit) => limit in values);
    if (both.length) throw new Refused(`${both.join(", ")}: either set it or remove it.`);

    const { name } = await this.ads.accountInfo(cid, login);
    const where = { profile: this.profile.name, customer_id: account, account_name: name };
    const own = (await this.access.ownLimits())[account] ?? {};
    const current = await this.limits(cid);
    const newOwn = Object.fromEntries(Object.entries({ ...own, ...values }).filter(([limit]) => !remove.includes(limit))) as Limits;
    const plan = new Plan("customers");
    for (const limit of ACCOUNT_LIMITS.filter((limit) => own[limit] !== newOwn[limit])) {
      const old = current[limit];
      const value = newOwn[limit] ?? this.profile[limit];
      plan.changes.push({ object: `limit of account '${name}' (${account})`, field: limit, old, new: value, resource: `customers/${cid}`,
        object_type: "account_limit", object_id: cid, name });
      if (old !== null && (value === null || value > old)) {
        plan.critical.push(`This loosens a safety limit: ${limit} goes from ${old} to ${value ?? "no limit"}.`);
      }
    }
    if (!plan.changes.length) return { ...where, mode: "no_change", message: "This account already has these limits.", limits: current };
    const changes = plan.changes.map(shown);
    if (!confirmation.confirm) {
      return {
        ...where, mode: "dry_run", message: "Nothing was changed yet. These limits would apply to this account only.", changes,
        ...(plan.critical.length ? { critical_warnings: plan.critical } : {}),
        confirm_token: await this.token(tool, cid, plan, this.seconds()),
        next_step: this.asksItself(tool, confirmation) ? NEXT_STEP_CLICK
          : "Show the user the limits and the account name. Only after a clear yes, call set_account_limits again with the same " +
          `arguments plus confirm=true and this confirm_token${plan.critical.length ? ", and confirm_critical=true if the user accepts the critical_warnings." : "."}`,
        confirm_token_valid_minutes: TOKEN_MINUTES,
      };
    }
    await this.checkToken(tool, cid, plan, confirmation.confirmToken);
    const byClick = this.asksItself(tool, confirmation);
    const refusal = byClick && (await this.click(cid, name, plan, confirmation));
    if (refusal) return { ...where, ...refusal };
    if (!byClick && plan.critical.length && !confirmation.confirmCritical) {
      throw new Refused(`Nothing was changed. ${plan.critical.join(" ")} Ask the user, then repeat with confirm_critical=true.`);
    }
    await this.access.decide(cid, true, name, newOwn);
    await this.record(tool, cid, plan.changes, { account_name: name || null, ...(byClick ? { approved_by: "click" } : {}) });
    return { ...where, mode: "executed", message: "These limits apply to this account from now on.", changes, limits: await this.limits(cid) };
  }

  /** Lock one account again. Takes effect at once: it only makes things safer. */
  async lock(cid: string): Promise<Record<string, any>> {
    const account = formatId(cid);
    const where = { profile: this.profile.name, customer_id: account };
    if (!mayChange(await this.access.of(cid))) {
      return { ...where, mode: "no_change", message: "No changes are allowed in this account already." };
    }
    await this.access.decide(cid, false);
    await this.record("lock_account", cid, [{ object: `account ${account}`, field: "changes_allowed", old: true, new: false,
      resource: `customers/${cid}`, object_type: "account", object_id: cid }]);
    return { ...where, mode: "executed", access: "locked", message: `${account} is locked. Reading still works.` };
  }

  private send(cid: string, login: string | null, plan: Plan, validateOnly: boolean): Promise<MutateResult> {
    return this.ads.mutate(cid, plan.service, plan.operations, login, { validateOnly, partialFailure: plan.partialFailure });
  }

  private seconds = (): number => Math.floor(this.now() / 1000);

  /** Covers account, tool, planned changes, signed-in person and time: a token fits nothing else. */
  private async token(tool: string, cid: string, plan: Plan, issued: number): Promise<string> {
    const payload = [this.profile.name, cid, tool, this.user, issued, plan.changes, plan.critical];
    return `${issued}.${await hmac(this.secret, JSON.stringify(payload))}`;
  }

  private async checkToken(tool: string, cid: string, plan: Plan, token: string | null): Promise<void> {
    const issued = Number(/^(\d+)\./.exec(token ?? "")?.[1] ?? NaN);
    if (this.seconds() - issued > TOKEN_MINUTES * 60) {
      throw new Refused(`confirm_token expired (valid ${TOKEN_MINUTES} minutes). Run the dry run again.`);
    }
    if (!token || Number.isNaN(issued) || token !== (await this.token(tool, cid, plan, issued))) {
      throw new Refused("confirm_token missing or not matching. Either the arguments differ from the dry run, the account " +
        "changed in the meantime, or the server was restarted. Run the dry run again.");
    }
  }

  /** One log entry per change. Returns the change_ids. */
  private async record(tool: string, cid: string, changes: Change[], extra: Record<string, unknown> = {}): Promise<string[]> {
    const time = new Date(this.now()).toISOString();
    const entries = changes.map((change): LogEntry => ({
      change_id: crypto.randomUUID().replaceAll("-", "").slice(0, 12),
      time,
      profile: this.profile.name,
      ...(this.user ? { user: this.user } : {}),
      customer_id: formatId(cid),
      tool,
      ...shown(change),
      resource: change.resource,
      object_type: change.object_type || null,
      object_id: change.object_id || null,
      name: change.name || null,
      ...extra,
    }));
    await this.log.append(entries);
    return entries.map((entry) => entry.change_id);
  }
}
