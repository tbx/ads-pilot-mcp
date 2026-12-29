// Copyright (C) 2026 Tobias Leingruber
// SPDX-License-Identifier: AGPL-3.0-only
// Replays every tool call of the Python tests (recorded.json, see record.py). Same questions to Google, same
// operations, same answers.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mock, test } from "node:test";
import { Access, type Grant } from "../src/access.ts";
import { AdsError, type GoogleAds } from "../src/ads.ts";
import type { Profile } from "../src/config.ts";
import { type LogEntry, Writer } from "../src/engine.ts";
import { callTool } from "../src/tools.ts";

interface Asked { method: string; args: any[]; options?: any; result?: any; error?: string }
interface Call {
  test: string; server: number; profile: Profile; now: number; tool: string; args: any; log: LogEntry[]; grants: Record<string, Grant>;
  result?: any; error?: string; google: Asked[]; logged: LogEntry[];
}
const calls: Call[] = JSON.parse(readFileSync(new URL("recorded.json", import.meta.url), "utf8"));
// The one correction: Python created a portfolio for "maximize clicks" without a limit, but did not say which type.
for (const [operation] of calls.flatMap((call) => call.google).filter((asked) => asked.method === "mutate").map((asked) => asked.args[3])) {
  const created = operation.biddingStrategyOperation?.create;
  if (created && Object.keys(created).length === 2) created.targetSpend = {};
}

const SERVICES: Record<string, string> = { GoogleAdsService: "googleAds", BiddingStrategyService: "biddingStrategies" };
const serviceName = (name: string) => SERVICES[name] ?? `${name[0].toLowerCase()}${name.slice(1).replace("Service", "")}s`.replace(/(Criterion)s$/, "Criteria").replace("criterions", "criteria");

// Here, Python leaves a 0 out, which means the same to Google.
const ZERO_MEANS_NONE = ["targetCpaMicros", "targetRoas", "cpcBidCeilingMicros"];

/** Same content, same text: order of keys and fields in a mask, spaces in a query do not matter. */
function normal(value: any): any {
  if (Array.isArray(value)) return value.map(normal);
  if (value === null || typeof value !== "object") return value;
  const keys = Object.keys(value).sort().filter((key) => !(ZERO_MEANS_NONE.includes(key) && Number(value[key]) === 0));
  return Object.fromEntries(keys.map((key) => [key, key === "updateMask" ? value[key].split(",").sort().join() : normal(value[key])]));
}
const spaces = (query: string) => query.replace(/\s+/g, " ").trim();

/** Answers like the recorded account, and fails when asked something else. */
function replay(recorded: Asked[]): { ads: GoogleAds; open: Asked[]; problems: string[] } {
  const open = [...recorded];
  const problems: string[] = [];
  const answer = (method: string, ...args: any[]) => {
    const key = JSON.stringify(normal(args));
    const index = open.findIndex((asked) => asked.method === method && JSON.stringify(normal(keyOf(asked))) === key);
    if (index < 0) {
      problems.push(`not recorded: ${method} ${key}`);
      throw new Error(problems.at(-1));
    }
    const [asked] = open.splice(index, 1);
    if (asked.error !== undefined) throw new AdsError(asked.error);
    return asked.result;
  };
  const keyOf = ({ method, args, options }: Asked) => {
    if (method === "search") return [args[0], spaces(args[1]), args[2] ?? null];
    if (method !== "mutate") return args.map((arg) => arg ?? null);
    const [cid, service, , operations, login] = args;
    return [cid, serviceName(service), operations, login ?? null, options.validate_only ?? false, options.partial_failure ?? false];
  };
  const ads: GoogleAds = {
    search: async (cid, query, login) => structuredClone(answer("search", cid, spaces(query), login)),
    mutate: async (cid, service, operations, login, { validateOnly, partialFailure }) => {
      const result = answer("mutate", cid, service, operations, login, validateOnly, partialFailure);
      return { failures: new Map(Object.entries<string>(result.failures ?? {}).map(([i, error]) => [Number(i), error])) };
    },
    searchFields: async (query) => answer("search_fields", query),
    accessibleCustomerIds: async () => answer("list_accessible_customer_ids"),
    currency: async (cid, login) => answer("currency", cid, login),
    accountInfo: async (cid, login) => answer("account_info", cid, login),
    suggestGeoTargets: async (names, country) => answer("suggest_geo_targets", names, country),
    keywordIdeas: async () => assert.fail("only on the server, never recorded"),
  };
  return { ads, open, problems };
}

const VOLATILE = new Set(["confirm_token", "change_id", "time"]);
const stable = (value: any): any => {
  if (Array.isArray(value)) return value.map(stable);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined).map(([key, v]) => [key, VOLATILE.has(key) ? typeof v : stable(v)]));
};
/** Python writes None, True and {'a': 1} where TypeScript writes null, true and {"a":1}. */
const sameWords = (error: string) => error.replaceAll("None", "null").replaceAll("True", "true").replaceAll("False", "false").replace(/["'\[\]]/g, "").replace(/([:,]) /g, "$1");

const byTest = Map.groupBy(calls, (call) => call.test);
for (const [name, steps] of byTest) {
  test(name, async () => {
    const tokens = new Map<string, string>();
    for (const call of steps) {
      mock.timers.reset();
      mock.timers.enable({ apis: ["Date"], now: Math.round(call.now * 1000) });
      const { ads, open, problems } = replay(call.google);
      const grants = structuredClone(call.grants);
      const logged: LogEntry[] = [];
      const access = new Access(call.profile, { read: async () => grants, set: async (id, grant) => void (grants[id] = grant) });
      const log = {
        append: async (entries: LogEntry[]) => void logged.push(...entries),
        find: async (id: string) => call.log.find((entry) => entry.change_id === id) ?? null,
        recent: async (limit: number) => call.log.toReversed().slice(0, limit),
      };
      const writer = new Writer({ profile: call.profile, ads, access, log, secret: `secret ${call.server}`, user: "" });
      const args = { ...call.args };
      if (args.confirm_token) args.confirm_token = tokens.get(args.confirm_token) ?? args.confirm_token;

      let result: any, error: string | undefined;
      try {
        result = JSON.parse(JSON.stringify(await callTool({ profile: call.profile, ads, access, writer, log }, call.tool, args)));
      } catch (e) {
        error = e instanceof Error ? e.message : String(e);
      }
      const label = `${call.tool} ${JSON.stringify(call.args)}`;
      if (problems.length) {
        assert.fail(`${label}\n${problems[0]}\nstill open: ${JSON.stringify(open, null, 1).slice(0, 3000)}`);
      }
      if (call.error?.includes("validation error")) { // wrong arguments: own wording instead of the one of a Python library
        assert.match(error ?? "", / must be /, label);
        continue;
      }
      assert.equal(error && sameWords(error), call.error && sameWords(call.error), label);
      assert.deepEqual(stable(result), stable(call.result), label);
      assert.deepEqual(stable(logged), stable(call.logged), `change log of ${label}`);
      assert.deepEqual(open, [], `not asked: ${label}`);
      if (result?.confirm_token) tokens.set(call.result.confirm_token, result.confirm_token);
    }
  });
}
