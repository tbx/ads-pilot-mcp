// Copyright (C) 2026 Tobias Leingruber
// SPDX-License-Identifier: AGPL-3.0-only
// The database side of HttpBackend in src/ads_pilot_mcp/store.py. Values arrive encrypted.

const SCHEMA = `
CREATE TABLE IF NOT EXISTS ap_kv (collection TEXT, key TEXT, value TEXT NOT NULL, expires_at REAL,
                                  PRIMARY KEY (collection, key));
CREATE TABLE IF NOT EXISTS ap_log (n INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, value TEXT NOT NULL);
`;

export class State {
  /** storage: ctx.storage of the Durable Object */
  constructor(storage) {
    this.storage = storage;
    this.sql = storage.sql;
    this.sql.exec(SCHEMA);
  }

  run({ op, ...args }) {
    if (!Object.hasOwn(OPERATIONS, op)) throw new Error(`Unknown operation ${op}`);
    return OPERATIONS[op](this, args);
  }

  values(query, ...bindings) {
    return this.sql.exec(query, ...bindings).toArray().map((row) => row.value);
  }
}

const now = () => Date.now() / 1000;

const OPERATIONS = {
  get: (s, { collection, key }) =>
    s.values("SELECT value FROM ap_kv WHERE collection = ? AND key = ? AND (expires_at IS NULL OR expires_at > ?)",
             collection, key, now())[0] ?? null,

  put(s, { collection, key, value, expires_at }) {
    s.sql.exec("DELETE FROM ap_kv WHERE expires_at <= ?", now());
    s.sql.exec("INSERT OR REPLACE INTO ap_kv VALUES (?, ?, ?, ?)", collection, key, value, expires_at ?? null);
    return null;
  },

  delete: (s, { collection, key }) =>
    s.values("DELETE FROM ap_kv WHERE collection = ? AND key = ? RETURNING key AS value", collection, key).length > 0,

  log_append(s, { entries }) {
    s.storage.transactionSync(() => {
      for (const [id, value] of entries) s.sql.exec("INSERT INTO ap_log (id, value) VALUES (?, ?)", id, value);
    });
    return null;
  },

  log_find: (s, { id }) => s.values("SELECT value FROM ap_log WHERE id = ?", id)[0] ?? null,

  log_recent: (s, { limit }) => s.values("SELECT value FROM ap_log ORDER BY n DESC LIMIT ?", limit),
};
