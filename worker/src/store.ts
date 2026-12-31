// Copyright (C) 2026 Tobias Leingruber
// SPDX-License-Identifier: AGPL-3.0-only
// The database of one server (SQLite in its Durable Object). Every value is encrypted before it is stored.

import type { Grant, Grants } from "./access.ts";
import type { Sealer } from "./crypto.ts";
import type { ChangeLog, LogEntry } from "./engine.ts";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS entries (kind TEXT, key TEXT, value TEXT NOT NULL, expires INTEGER, PRIMARY KEY (kind, key)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS entries_expires ON entries (expires);
CREATE TABLE IF NOT EXISTS changes (n INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, value TEXT NOT NULL);
`;

/** code: finished sign-ins that Claude has not picked up yet. session: signed-in people. unlocked: per person.
 * email: who gets reports about which account. history: changes from Google for the next monthly report. upload: links for images, by the digest of their code */
type Kind = "code" | "session" | "unlocked" | "email" | "history" | "address" | "upload";

export class Store implements ChangeLog {
  #storage: DurableObjectStorage;
  #sealer: Sealer;

  constructor(storage: DurableObjectStorage, sealer: Sealer) {
    this.#storage = storage;
    this.#sealer = sealer;
    storage.sql.exec(SCHEMA);
  }

  #values(query: string, ...bindings: (string | number)[]): string[] {
    return this.#storage.sql.exec<{ value: string }>(query, ...bindings).toArray().map((row) => row.value);
  }

  async get<T>(kind: Kind, key: string): Promise<T | null> {
    const [value] = this.#values("SELECT value FROM entries WHERE kind = ? AND key = ? AND (expires IS NULL OR expires > ?)", kind, key, Date.now());
    return value ? this.#sealer.open<T>(value) : null;
  }

  async all<T>(kind: Kind): Promise<T[]> {
    return Promise.all(this.#values("SELECT value FROM entries WHERE kind = ? AND (expires IS NULL OR expires > ?) ORDER BY key", kind, Date.now()).map((value) => this.#sealer.open<T>(value)));
  }

  /** Reads and deletes in one step, so that nobody else gets it too. */
  async take<T>(kind: Kind, key: string): Promise<T | null> {
    const [value] = this.#values("DELETE FROM entries WHERE kind = ? AND key = ? AND expires > ? RETURNING value", kind, key, Date.now());
    return value ? this.#sealer.open<T>(value) : null;
  }

  /** expires: time in ms, or null to keep it */
  async put(kind: Kind, key: string, value: unknown, expires: number | null): Promise<void> {
    const sealed = await this.#sealer.seal(value);
    this.#storage.sql.exec("DELETE FROM entries WHERE expires <= ?", Date.now());
    this.#storage.sql.exec("INSERT OR REPLACE INTO entries VALUES (?, ?, ?, ?)", kind, key, sealed, expires);
  }

  delete(kind: Kind, key: string): void {
    this.#storage.sql.exec("DELETE FROM entries WHERE kind = ? AND key = ?", kind, key);
  }

  /** Which accounts this person has unlocked */
  grantsOf(user: string): Grants {
    return {
      read: async () => (await this.get<Record<string, Grant>>("unlocked", user)) ?? {},
      set: async (customerId, grant) => this.put("unlocked", user, { ...(await this.get<Record<string, Grant>>("unlocked", user)), [customerId]: grant }, null),
    };
  }

  // ---- change log, shared by everyone on this server ----

  async append(entries: LogEntry[]): Promise<void> {
    const sealed = await Promise.all(entries.map(async (entry) => [entry.change_id, await this.#sealer.seal(entry)]));
    this.#storage.transactionSync(() => {
      for (const [id, value] of sealed) this.#storage.sql.exec("INSERT INTO changes (id, value) VALUES (?, ?)", id, value);
    });
  }

  async find(changeId: string): Promise<LogEntry | null> {
    const [value] = this.#values("SELECT value FROM changes WHERE id = ?", changeId);
    return value ? this.#sealer.open<LogEntry>(value) : null;
  }

  async recent(limit: number): Promise<LogEntry[]> {
    return Promise.all(this.#values("SELECT value FROM changes ORDER BY n DESC LIMIT ?", limit).map((value) => this.#sealer.open<LogEntry>(value)));
  }

  /** Everything since that time (ISO), oldest first */
  async since(time: string): Promise<LogEntry[]> {
    const found: LogEntry[] = [];
    for (let skip = 0; ; skip += 500) {
      const values = this.#values("SELECT value FROM changes ORDER BY n DESC LIMIT 500 OFFSET ?", skip);
      const entries = await Promise.all(values.map((value) => this.#sealer.open<LogEntry>(value)));
      found.push(...entries.filter((entry) => entry.time >= time));
      if (entries.length < 500 || entries.at(-1)!.time < time) return found.reverse();
    }
  }
}
