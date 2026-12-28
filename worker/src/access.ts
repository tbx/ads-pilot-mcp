// Copyright (C) 2026 Tobias Leingruber
// SPDX-License-Identifier: AGPL-3.0-only
// Which accounts Claude may change: unlocked one by one, remembered per signed-in person.
//
// - Every account starts locked: readable, not changeable. The user unlocks each account once, in the chat
//   (unlock_account). A manager account (MCC) cannot be unlocked and never opens its clients.
// - In an unlocked account, Google decides: every dry run is validated with the user's own sign-in, and Google
//   rejects what it may not do. ads-pilot does not guess the role, the API has no call for "my role here".
// - The settings can still hold an account back (accounts: read_only or standard). The chat cannot lift that.

import { formatId, normalizeId, type Profile } from "./config.ts";
import { unique } from "./format.ts";

export const ACCESS = {
  locked: "reading only, until the user unlocks the account (unlock_account)",
  read_only: "reading only, set in the profile file; unlock_account cannot change it",
  standard: "unlocked, but the profile file blocks bid strategies, portfolios and conversion actions",
  full: "unlocked: everything the signed-in Google account may do there",
};
export type AccessLevel = keyof typeof ACCESS;

export interface Grant { unlocked: boolean; name: string; time: string }
/** Where the user's decisions are stored */
export interface Grants {
  read(): Promise<Record<string, Grant>>;
  set(customerId: string, grant: Grant): Promise<void>;
}

export class Access {
  profile: Profile;
  grants: Grants;

  constructor(profile: Profile, grants: Grants) {
    this.profile = profile;
    this.grants = grants;
  }

  /** The current level of any account. Reads the decisions once. */
  async lookup(): Promise<(customerId: string) => AccessLevel> {
    const stored = await this.grants.read();
    return (customerId) => {
      const id = normalizeId(customerId);
      const limit = this.profile.account_levels[id];
      if (limit === "read_only") return "read_only";
      // Accounts entered by hand in the settings were released one by one already.
      const unlocked = stored[id]?.unlocked ?? (limit !== undefined || this.profile.allowed_customer_ids.includes(id));
      return unlocked ? (limit ?? "full") : "locked";
    };
  }

  async of(customerId: string): Promise<AccessLevel> {
    return (await this.lookup())(customerId);
  }

  /** Every account named in the settings or decided in the chat */
  async known(): Promise<Record<string, AccessLevel>> {
    const of = await this.lookup();
    const ids = unique([...Object.keys(await this.grants.read()), ...Object.keys(this.profile.account_levels), ...this.profile.allowed_customer_ids]);
    return Object.fromEntries(ids.sort().map((id) => [formatId(id), of(id)]));
  }

  async decide(customerId: string, unlocked: boolean, name = ""): Promise<void> {
    await this.grants.set(normalizeId(customerId), { unlocked, name, time: new Date().toISOString() });
  }
}

export const mayChange = (level: AccessLevel): boolean => level === "standard" || level === "full";
