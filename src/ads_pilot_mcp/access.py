# Copyright (C) 2026 Tobias Leingruber
# SPDX-License-Identifier: AGPL-3.0-only
"""Which accounts Claude may change, and up to which limits: decided one by one, remembered in profiles/<name>.access.json.

- Every account starts locked: readable, not changeable. The user unlocks each account once, in the
  chat (unlock_account). A manager account (MCC) cannot be unlocked and never opens its clients.
- In an unlocked account, Google decides. ads-pilot does not guess the login's Google Ads role: the API
  has no call for "my role here", customer_user_access lists the users of an account without saying which
  one is signed in, and Google does not document whether it covers access inherited from a manager.
  Instead, every dry run is validated by Google with the same login, and Google rejects what it may not do.
- The profile can still hold an account back (accounts: read_only or standard). The chat cannot lift that.
- Every account can have its own money limits (set_account_limits). They replace the profile's for this account.
"""

from __future__ import annotations

import json
import os
import tempfile
from dataclasses import replace
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from .config import ACCOUNT_LIMITS, ConfigError, Profile, format_customer_id, normalize_customer_id, profiles_dir

# What Claude may do in an account.
ACCESS = {
    "locked": "reading only, until the user unlocks the account (unlock_account)",
    "read_only": "reading only, set in the profile file; unlock_account cannot change it",
    "standard": "unlocked, but the profile file blocks bid strategies, portfolios and conversion actions",
    "full": "unlocked: everything the signed-in Google account may do there",
}


class FileGrants:
    """Where the user's decisions are stored: normalized account ID -> {"unlocked": bool, "name", "time", "limits"}.
    Default: one local file per profile. Another storage only needs the same read() and set()."""

    def __init__(self, path: Path):
        self.path = path

    def read(self) -> dict[str, dict[str, Any]]:
        try:
            data = json.loads(self.path.read_text(encoding="utf-8"))
            accounts = {normalize_customer_id(k): v for k, v in data["accounts"].items()}
            if not all(isinstance(v["unlocked"], bool) for v in accounts.values()):
                raise ValueError("unlocked must be true or false")
            for name, value in (limit for v in accounts.values() for limit in v.get("limits", {}).items()):
                if name not in ACCOUNT_LIMITS or isinstance(value, bool) or not value > 0:
                    raise ValueError(f"wrong limit {name}: {value}")
            return accounts
        except FileNotFoundError:
            return {}
        except (OSError, ValueError, KeyError, TypeError, AttributeError, ConfigError) as e:
            raise ConfigError(f"Cannot read the unlocked accounts in {self.path} ({e}). Nothing can be changed until the "
                              "file is repaired or deleted (then unlock the accounts again).") from e

    def set(self, customer_id: str, entry: dict[str, Any]) -> None:
        accounts = {**self.read(), customer_id: entry}
        data = {"accounts": {format_customer_id(c): v for c, v in sorted(accounts.items())}}
        self.path.parent.mkdir(parents=True, exist_ok=True)
        fd, temp = tempfile.mkstemp(dir=self.path.parent, prefix=self.path.name, suffix=".tmp")
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                f.write(json.dumps(data, ensure_ascii=False, indent=2) + "\n")
            os.replace(temp, self.path)
        except BaseException:
            Path(temp).unlink(missing_ok=True)
            raise


class Access:
    """What Claude may do per account: the profile's limits plus the user's decisions in the chat.
    Reads the decisions every time, so a lock set in another Claude window counts at once."""

    def __init__(self, profile: Profile, grants: FileGrants | None = None):
        self.profile = profile
        self.grants = grants or FileGrants(profiles_dir() / f"{profile.name}.access.json")

    def access_for(self, customer_id: str) -> str:
        """One of ACCESS."""
        return self._access(normalize_customer_id(customer_id), self.grants.read())

    def _access(self, cid: str, stored: dict[str, dict[str, Any]]) -> str:
        limit = self.profile.account_levels.get(cid)
        if limit == "read_only":
            return "read_only"
        if cid in stored:
            unlocked = stored[cid]["unlocked"]
        else:  # accounts entered by hand in the profile were released one by one already
            unlocked = limit is not None or cid in self.profile.allowed_customer_ids
        return (limit or "full") if unlocked else "locked"

    def is_write_allowed(self, customer_id: str) -> bool:
        return self.access_for(customer_id) in ("standard", "full")

    def known_accounts(self) -> dict[str, str]:
        """Formatted account ID -> access, for every account named in the profile or decided in the chat."""
        stored = self.grants.read()
        ids = set(stored) | set(self.profile.account_levels) | self.profile.allowed_customer_ids
        return {format_customer_id(c): self._access(c, stored) for c in sorted(ids)}

    def own_limits(self) -> dict[str, dict[str, float]]:
        """Formatted account ID -> the limits set for this account in the chat."""
        return {format_customer_id(c): v["limits"] for c, v in sorted(self.grants.read().items()) if v.get("limits")}

    def limits_for(self, customer_id: str) -> Profile:
        """The profile as it applies to one account: its own limits instead of the general ones."""
        own = self.own_limits().get(format_customer_id(normalize_customer_id(customer_id)))
        return replace(self.profile, **own) if own else self.profile

    def set_limits(self, customer_id: str, name: str, limits: dict[str, float]) -> None:
        """Replaces the own limits of an unlocked account."""
        self._decide(customer_id, True, name, limits)

    def unlock(self, customer_id: str, name: str = "") -> None:
        self._decide(customer_id, True, name)

    def lock(self, customer_id: str) -> None:
        self._decide(customer_id, False)

    def _decide(self, customer_id: str, unlocked: bool, name: str = "", limits: dict[str, float] | None = None) -> None:
        cid = normalize_customer_id(customer_id)
        if limits is None:  # locking and unlocking keep the account's limits
            limits = self.grants.read().get(cid, {}).get("limits", {})
        self.grants.set(cid, {
            "unlocked": unlocked, "name": name,
            "time": datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds"),
            **({"limits": limits} if limits else {})})
