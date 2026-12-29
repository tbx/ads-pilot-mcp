// Copyright (C) 2026 Tobias Leingruber
// SPDX-License-Identifier: AGPL-3.0-only
// Which accounts Claude may change, and up to which limits: decided one by one, remembered per signed-in person.
//
// - Every account starts locked: readable, not changeable. The user unlocks each account once, in the chat
//   (unlock_account). A manager account (MCC) cannot be unlocked and never opens its clients.
// - In an unlocked account, Google decides: every dry run is validated with the user's own sign-in, and Google
//   rejects what it may not do. ads-pilot does not guess the role, the API has no call for "my role here".
// - The settings can still hold an account back (accounts: read_only or standard). The chat cannot lift that.
// - Every account can have its own money limits (set_account_limits). They replace the general ones for this account.

import { formatId, type Limits, normalizeId, type Profile } from "./config.ts";
import { unique } from "./format.ts";

export const ACCESS = {
  locked: "reading only, until the user unlocks the account (unlock_account)",
  read_only: "reading only, set in the profile file; unlock_account cannot change it",
  standard: "unlocked, but the profile file blocks bid strategies, portfolios and conversion actions",
  full: "unlocked: everything the signed-in Google account may do there",
};
export type AccessLevel = keyof typeof ACCESS;

export interface Grant { unlocked: boolean; name: string; time: string; limits?: Limits }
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

  /** The limits set for single accounts in the chat */
  async ownLimits(): Promise<Record<string, Limits>> {
    const stored = Object.entries(await this.grants.read()).filter(([, grant]) => Object.keys(grant.limits ?? {}).length);
    return Object.fromEntries(stored.sort(([a], [b]) => (a < b ? -1 : 1)).map(([id, grant]) => [formatId(id), grant.limits!]));
  }

  /** The settings as they apply to one account: its own limits instead of the general ones */
  async limitsFor(customerId: string): Promise<Profile> {
    return { ...this.profile, ...(await this.grants.read())[normalizeId(customerId)]?.limits };
  }

  /** limits: replaces the account's own ones. Without it, they stay as they are. */
  async decide(customerId: string, unlocked: boolean, name = "", limits?: Limits): Promise<void> {
    const id = normalizeId(customerId);
    const own = limits ?? (await this.grants.read())[id]?.limits ?? {};
    await this.grants.set(id, { unlocked, name, time: new Date().toISOString(), ...(Object.keys(own).length ? { limits: own } : {}) });
  }
}

export const mayChange = (level: AccessLevel): boolean => level === "standard" || level === "full";
