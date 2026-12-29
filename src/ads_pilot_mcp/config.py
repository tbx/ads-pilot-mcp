# Copyright (C) 2026 Tobias Leingruber
# SPDX-License-Identifier: AGPL-3.0-only
"""Profiles: one YAML file per Google Cloud login, chosen at start via env var.

A profile file looks like this (see profiles/example.yaml):

    auth:                      # passed unchanged to the google-ads library
      client_id: ...
      client_secret: ...
      refresh_token: ...
      # or instead: json_key_file_path: /path/to/service-account.json
    login_customer_id: ""      # optional, manager account (MCC) ID
    default_customer_id: "123-456-7890"
    accounts:                  # optional: hold single accounts back (read_only or standard)
      "234-567-8901": read_only
    max_daily_budget: 100      # optional, per campaign, budgets above this need an extra confirmation
    max_budget_change_percent: 50   # optional, larger steps need an extra confirmation

Accounts are unlocked in the chat, not here, and can get their own limits there (see access.py).
"""

from __future__ import annotations

import os
import re
from dataclasses import dataclass, field
from pathlib import Path

import yaml

PROJECT_DIR = Path(__file__).resolve().parents[2]

ENV_PROFILE = "ADS_PILOT_PROFILE"
ENV_PROFILES_DIR = "ADS_PILOT_PROFILES_DIR"
ENV_LOG_DIR = "ADS_PILOT_LOG_DIR"

AUTH_KEYS = {
    "client_id",
    "client_secret",
    "refresh_token",
    "json_key_file_path",
    "impersonated_email",
    "use_application_default_credentials",
}


# Optional limit per account, on top of what Google allows the login:
# read_only: reading and reports only, cannot be unlocked in the chat. standard: the daily work, but no bid
# strategies, portfolios and conversion actions. full: no limit from ads-pilot.
LEVELS = ("read_only", "standard", "full")

# Money limits every account can have for itself, set in the chat (access.py). Without an own value, the profile's applies.
ACCOUNT_LIMITS = ("max_daily_budget", "max_total_daily_budget", "max_budget_change_percent", "max_target_cpa",
                  "max_target_change_percent", "max_cpc")


class ConfigError(Exception):
    """Raised when the profile is missing or invalid."""


def normalize_customer_id(value: str | int | None) -> str:
    """Turn '123-456-7890' or 1234567890 into '1234567890'. Raises on bad input."""
    if value is None or str(value).strip() == "":
        raise ConfigError("No customer ID given and no default_customer_id in the profile.")
    digits = re.sub(r"[\s-]", "", str(value))
    if not re.fullmatch(r"\d{10}", digits):
        raise ConfigError(f"Invalid customer ID '{value}'. Expected 10 digits, e.g. 123-456-7890.")
    return digits


def format_customer_id(customer_id: str) -> str:
    """'1234567890' -> '123-456-7890' (the way Google Ads shows it)."""
    return f"{customer_id[:3]}-{customer_id[3:6]}-{customer_id[6:]}"


@dataclass(frozen=True)
class Profile:
    name: str
    auth: dict
    default_customer_id: str | None = None
    login_customer_id: str | None = None
    allowed_customer_ids: frozenset[str] = field(default_factory=frozenset)
    # Money limits (ACCOUNT_LIMITS): going beyond needs an extra confirmation. They apply to every account without own ones.
    max_daily_budget: float | None = None  # one campaign
    max_total_daily_budget: float | None = None  # all active campaigns of an account together
    max_budget_change_percent: float = 50.0
    max_negative_keywords_per_call: int = 50
    allow_campaign_status_change: bool = True
    allow_location_changes: bool = True
    max_target_change_percent: float = 30.0
    max_target_cpa: float | None = None
    max_cpc: float | None = None
    # Limit per account (normalized ID -> level). Accounts listed here or in allowed_customer_ids (older profiles)
    # count as unlocked, unless they are read_only or were locked in the chat.
    account_levels: dict[str, str] = field(default_factory=dict)
    # Tools that run after a yes in the chat, without a click, e.g. for scheduled tasks. The chat cannot change this.
    approve_in_chat: tuple[str, ...] = ()
    allowed_bidding_strategies: frozenset[str] | None = None  # None = all supported strategies
    conversion_remove_lookback_days: int = 90
    max_conversion_actions_per_call: int = 50

    def resolve_customer_id(self, customer_id: str | None) -> str:
        return normalize_customer_id(customer_id or self.default_customer_id)

    def resolve_login_customer_id(self, login_customer_id: str | None) -> str | None:
        value = login_customer_id or self.login_customer_id
        return normalize_customer_id(value) if value else None


def profiles_dir() -> Path:
    return Path(os.environ.get(ENV_PROFILES_DIR) or PROJECT_DIR / "profiles")


def log_dir() -> Path:
    return Path(os.environ.get(ENV_LOG_DIR) or PROJECT_DIR / "logs")


def load_profile(name: str | None = None) -> Profile:
    """Load the profile named by `name` or by the ADS_PILOT_PROFILE env var."""
    name = name or os.environ.get(ENV_PROFILE)
    if not name:
        raise ConfigError(f"Environment variable {ENV_PROFILE} is not set (e.g. {ENV_PROFILE}=fjord).")
    if not re.fullmatch(r"[A-Za-z0-9_.-]+", name):
        raise ConfigError(f"Invalid profile name '{name}'.")

    path = profiles_dir() / f"{name}.yaml"
    if not path.is_file():
        raise ConfigError(f"Profile file not found: {path}")

    data = yaml.safe_load(path.read_text(encoding="utf-8")) or {}
    if not data.get("auth"):
        raise ConfigError(f"Section 'auth' is missing or empty in {path.name}.")
    return profile_from_dict(name, data, path.name)


def profile_from_dict(name: str, data: dict, source: str) -> Profile:
    """Check the values of a profile. source names their origin in error messages. The server has no 'auth'
    section: there everyone signs in with their own Google account."""
    auth = data.get("auth") or {}
    unknown = set(auth) - AUTH_KEYS
    if unknown:
        raise ConfigError(f"Unknown keys under 'auth' in {source}: {', '.join(sorted(unknown))}")

    def optional_id(key: str) -> str | None:
        value = data.get(key)
        return normalize_customer_id(value) if value not in (None, "") else None

    def optional_number(key: str) -> float | None:
        value = data.get(key)
        if value in (None, ""):
            return None
        try:
            number = float(value)
        except (TypeError, ValueError):
            raise ConfigError(f"{key} in {source} must be a number, got '{value}'.")
        if number <= 0:
            raise ConfigError(f"{key} in {source} must be greater than 0.")
        return number

    def optional_bool(key: str, default: bool) -> bool:
        value = data.get(key)
        if value is None or value == "":
            return default
        if not isinstance(value, bool):
            raise ConfigError(f"{key} in {source} must be true or false, got '{value}'.")
        return value

    levels: dict[str, str] = {}
    accounts = data.get("accounts") or {}
    if not isinstance(accounts, dict):
        raise ConfigError(f"accounts in {source} must map account IDs to a level, e.g. \"123-456-7890\": standard.")
    for key, level in accounts.items():
        level = str(level or "").strip().lower()
        if level not in LEVELS:
            raise ConfigError(f"Level of account {key} in {source} must be one of {', '.join(LEVELS)}, got '{level}'.")
        levels[normalize_customer_id(key)] = level

    strategies = data.get("allowed_bidding_strategies")
    if strategies not in (None, "") and not isinstance(strategies, list):
        raise ConfigError(f"allowed_bidding_strategies in {source} must be a list, e.g. [MAXIMIZE_CONVERSIONS].")

    in_chat = data.get("approve_in_chat")
    if in_chat not in (None, "") and not isinstance(in_chat, list):
        raise ConfigError(f"approve_in_chat in {source} must be a list of tools, e.g. [set_campaign_budget].")

    return Profile(
        name=name,
        auth=dict(auth),
        default_customer_id=optional_id("default_customer_id"),
        login_customer_id=optional_id("login_customer_id"),
        allowed_customer_ids=frozenset(normalize_customer_id(v) for v in data.get("allowed_customer_ids") or []),
        max_daily_budget=optional_number("max_daily_budget"),
        max_total_daily_budget=optional_number("max_total_daily_budget"),
        max_budget_change_percent=optional_number("max_budget_change_percent") or 50.0,
        max_negative_keywords_per_call=int(optional_number("max_negative_keywords_per_call") or 50),
        allow_campaign_status_change=optional_bool("allow_campaign_status_change", True),
        allow_location_changes=optional_bool("allow_location_changes", True),
        max_target_change_percent=optional_number("max_target_change_percent") or 30.0,
        max_target_cpa=optional_number("max_target_cpa"),
        max_cpc=optional_number("max_cpc"),
        account_levels=levels,
        approve_in_chat=tuple(str(tool).strip() for tool in in_chat or []),
        allowed_bidding_strategies=frozenset(str(s).strip().upper() for s in strategies) if strategies else None,
        conversion_remove_lookback_days=int(optional_number("conversion_remove_lookback_days") or 90),
        max_conversion_actions_per_call=int(optional_number("max_conversion_actions_per_call") or 50),
    )
