# Copyright (C) 2026 Tobias Leingruber
# SPDX-License-Identifier: AGPL-3.0-only
"""Where the server keeps what must survive a restart: sign-ins, unlocked accounts and the change log.

Two places, same behaviour:
- SqliteBackend: one database file (own server with a disk, e.g. a VPS).
- HttpBackend: the database of the Cloudflare Durable Object that runs this container (deploy/cloudflare).

Every value is encrypted before it leaves this process, so neither the file nor the
database shows Google tokens or account data without the server's secret.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import sqlite3
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Protocol

import anyio.to_thread
from cryptography.fernet import Fernet, InvalidToken
from key_value.aio.stores.base import BaseStore, ManagedEntry

from .ads import AdsError
from .config import ConfigError


class StoreError(AdsError):
    """The storage cannot be reached or a value cannot be read. Shown to the user like any other error."""


def derive_key(secret: str, purpose: str) -> bytes:
    """32 bytes for one purpose, so that no key is used for two things."""
    return hmac.new(secret.encode(), f"ads-pilot:{purpose}".encode(), hashlib.sha256).digest()


# ---- backends: plain key/value plus an append-only log ----------------------


class Backend(Protocol):
    def get(self, collection: str, key: str) -> str | None: ...
    def put(self, collection: str, key: str, value: str, expires_at: float | None) -> None: ...
    def delete(self, collection: str, key: str) -> bool: ...
    def log_append(self, entries: list[tuple[str, str]]) -> None: ...
    def log_find(self, entry_id: str) -> str | None: ...
    def log_recent(self, limit: int) -> list[str]: ...


SCHEMA = """
CREATE TABLE IF NOT EXISTS kv (collection TEXT, key TEXT, value TEXT NOT NULL, expires_at REAL,
                               PRIMARY KEY (collection, key));
CREATE TABLE IF NOT EXISTS log (n INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, value TEXT NOT NULL);
"""


class SqliteBackend:
    def __init__(self, path: Path):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.touch(mode=0o600, exist_ok=True)
        self._db = sqlite3.connect(path, check_same_thread=False)
        self._lock = threading.Lock()
        with self._lock, self._db:
            self._db.executescript(SCHEMA)

    def get(self, collection: str, key: str) -> str | None:
        with self._lock:
            row = self._db.execute("SELECT value FROM kv WHERE collection = ? AND key = ? AND "
                                   "(expires_at IS NULL OR expires_at > ?)", (collection, key, time.time())).fetchone()
        return row[0] if row else None

    def put(self, collection: str, key: str, value: str, expires_at: float | None) -> None:
        with self._lock, self._db:
            self._db.execute("DELETE FROM kv WHERE expires_at <= ?", (time.time(),))
            self._db.execute("INSERT OR REPLACE INTO kv VALUES (?, ?, ?, ?)", (collection, key, value, expires_at))

    def delete(self, collection: str, key: str) -> bool:
        with self._lock, self._db:
            return self._db.execute("DELETE FROM kv WHERE collection = ? AND key = ?", (collection, key)).rowcount > 0

    def log_append(self, entries: list[tuple[str, str]]) -> None:
        with self._lock, self._db:
            self._db.executemany("INSERT INTO log (id, value) VALUES (?, ?)", entries)

    def log_find(self, entry_id: str) -> str | None:
        with self._lock:
            row = self._db.execute("SELECT value FROM log WHERE id = ?", (entry_id,)).fetchone()
        return row[0] if row else None

    def log_recent(self, limit: int) -> list[str]:
        with self._lock:
            return [r[0] for r in self._db.execute("SELECT value FROM log ORDER BY n DESC LIMIT ?", (limit,))]


class HttpBackend:
    """Same operations as JSON calls: POST <url> {"op": "get", ...} -> {"result": ...}."""

    def __init__(self, url: str, timeout: float = 10):
        self._url = url
        self._timeout = timeout
        self._opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    def _call(self, op: str, **args: Any) -> Any:
        request = urllib.request.Request(self._url, data=json.dumps({"op": op, **args}).encode(),
                                         headers={"content-type": "application/json"}, method="POST")
        try:
            with self._opener.open(request, timeout=self._timeout) as response:
                return json.load(response)["result"]
        except (OSError, ValueError, KeyError) as e:
            raise StoreError(f"Storage not reachable ({op}): {e}") from e

    def get(self, collection: str, key: str) -> str | None:
        return self._call("get", collection=collection, key=key)

    def put(self, collection: str, key: str, value: str, expires_at: float | None) -> None:
        self._call("put", collection=collection, key=key, value=value, expires_at=expires_at)

    def delete(self, collection: str, key: str) -> bool:
        return self._call("delete", collection=collection, key=key)

    def log_append(self, entries: list[tuple[str, str]]) -> None:
        self._call("log_append", entries=entries)

    def log_find(self, entry_id: str) -> str | None:
        return self._call("log_find", id=entry_id)

    def log_recent(self, limit: int) -> list[str]:
        return self._call("log_recent", limit=limit)


def open_backend(location: str) -> Backend:
    return HttpBackend(location) if location.startswith(("http://", "https://")) else SqliteBackend(Path(location))


# ---- what the server puts in ------------------------------------------------


class Sealer:
    """Encrypts JSON values with a key derived from the server's secret."""

    def __init__(self, secret: str):
        self._fernet = Fernet(base64.urlsafe_b64encode(derive_key(secret, "storage")))

    def seal(self, value: Any) -> str:
        return self._fernet.encrypt(json.dumps(value, ensure_ascii=False, default=str).encode()).decode()

    def open(self, sealed: str) -> Any:
        try:
            return json.loads(self._fernet.decrypt(sealed.encode()))
        except (InvalidToken, ValueError) as e:
            raise StoreError("A stored value cannot be decrypted. Was the server's secret changed?") from e


class SignInStore(BaseStore):
    """Sign-in state of FastMCP's OAuth proxy, incl. the Google tokens."""

    def __init__(self, backend: Backend, sealer: Sealer):
        self._backend = backend
        self._sealer = sealer
        super().__init__(default_collection="oauth", stable_api=True)

    async def _get_managed_entry(self, *, collection: str, key: str) -> ManagedEntry | None:
        sealed = await anyio.to_thread.run_sync(self._backend.get, collection, key)
        if sealed is None:
            return None
        try:
            return self._serialization_adapter.load_json(json_str=self._sealer.open(sealed))
        except StoreError:
            return None  # secret was changed: everyone signs in again

    async def _put_managed_entry(self, *, collection: str, key: str, managed_entry: ManagedEntry) -> None:
        sealed = self._sealer.seal(self._serialization_adapter.dump_json(entry=managed_entry))
        expires_at = managed_entry.expires_at.timestamp() if managed_entry.expires_at else None
        await anyio.to_thread.run_sync(self._backend.put, collection, key, sealed, expires_at)

    async def _delete_managed_entry(self, *, key: str, collection: str) -> bool:
        return await anyio.to_thread.run_sync(self._backend.delete, collection, key)


class StoredChangeLog:
    """The change log in the server's storage. Same methods as writes.ChangeLog."""

    def __init__(self, backend: Backend, sealer: Sealer):
        self._backend = backend
        self._sealer = sealer

    def append(self, entries: list[dict[str, Any]]) -> None:
        """Called right after a change went live, so a failure must never look as if nothing had happened."""
        if not entries:
            return
        try:
            self._backend.log_append([(e["change_id"], self._sealer.seal(e)) for e in entries])
        except (StoreError, sqlite3.Error) as e:
            raise StoreError("The changes ARE LIVE, but writing the change log failed, so revert_change "
                             f"does not know them. Do not repeat the call. Not logged: {json.dumps(entries, ensure_ascii=False)}. "
                             f"Reason: {e}") from e

    def find(self, change_id: str) -> dict[str, Any] | None:
        sealed = self._backend.log_find(change_id)
        return self._sealer.open(sealed) if sealed else None

    def recent(self, limit: int) -> list[dict[str, Any]]:
        return [self._sealer.open(v) for v in self._backend.log_recent(limit)]


class StoredGrants:
    """The accounts one person has unlocked. Same methods as access.FileGrants."""

    def __init__(self, backend: Backend, sealer: Sealer, user: str):
        self._backend = backend
        self._sealer = sealer
        self._user = user
        self._lock = threading.Lock()

    def read(self) -> dict[str, dict[str, Any]]:
        try:
            sealed = self._backend.get("unlocked-accounts", self._user)
            return self._sealer.open(sealed) if sealed else {}
        except (StoreError, sqlite3.Error) as e:
            raise ConfigError(f"Cannot read the unlocked accounts ({e}). Nothing can be changed until this works "
                              "again.") from e

    def set(self, customer_id: str, entry: dict[str, Any]) -> None:
        with self._lock:
            accounts = {**self.read(), customer_id: entry}
            self._backend.put("unlocked-accounts", self._user, self._sealer.seal(accounts), None)
