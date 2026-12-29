# Copyright (C) 2026 Tobias Leingruber
# SPDX-License-Identifier: AGPL-3.0-only
"""Write tools with guardrails.

Every write follows the same two calls:

1. Dry run (confirm=False, the default): read the current values, build the
   operations, let Google validate them (validate_only=True) and return
   old and new values plus a confirm_token. Nothing changes.
2. Execute (confirm=True + that confirm_token): the plan is built again from
   the live account. Only if it is identical to the dry run (same token) is it
   sent for real, and every change is written to logs/changes.jsonl.

Guardrails: writes only in accounts the user has unlocked one by one (access.py); there, Google decides
what the login may do. No deletes of campaigns, ad groups, ads or keywords, no billing, users or
account settings. Risky changes (above the account's money limits, bid strategies, conversion actions)
are not blocked but carry critical warnings, which need confirm_critical=true on top of confirm=true.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import re
import secrets
import time
import uuid
from dataclasses import asdict, dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

from google.protobuf.field_mask_pb2 import FieldMask

from .access import Access
from .approval import NEXT_STEP_CLICK, Click, ClickInvalid, ask_for_click
from .ads import Ads, MutateResult
from .config import ACCOUNT_LIMITS, Profile, format_customer_id

MAX_ITEMS = 50
TOKEN_TTL_SECONDS = 15 * 60  # confirm tokens of tools that use expiry are valid this long
HEADLINE_LIMITS = (3, 15, 30)  # min count, max count, max characters
DESCRIPTION_LIMITS = (2, 4, 90)
DAYS = ("MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY", "SATURDAY", "SUNDAY")
MINUTES = {0: "ZERO", 15: "FIFTEEN", 30: "THIRTY", 45: "FORTY_FIVE"}


# Tools that always need the extra confirmation, and why. Accounts limited to "standard" in the profile refuse them.
CRITICAL_TOOLS = {
    "set_bidding_strategy": "This changes the bid strategy: Google bids differently from then on, and results can "
                            "swing for 1 to 2 weeks.",
    "manage_portfolio_bidding_strategy": "This changes a bid strategy shared by several campaigns: results of all of "
                                         "them can swing for 1 to 2 weeks.",
    "set_conversion_action_status": "This changes what counts as a conversion, and with it what smart bidding "
                                    "optimizes for.",
    "set_conversion_action_settings": "This changes how conversions count, and with it what smart bidding optimizes for.",
}


class WriteRefused(Exception):
    """A write was blocked by a guardrail or by invalid input."""


@dataclass
class Change:
    object: str  # human readable, e.g. "keyword 'espresso beans' [PHRASE] in ad group 'Espresso'"
    field: str
    old: Any
    new: Any
    resource: str
    object_type: str = ""  # e.g. "campaign_negative_keyword"
    object_id: str = ""  # e.g. the campaign or shared set ID the change belongs to
    name: str = ""  # e.g. the keyword text


@dataclass
class Plan:
    service: str
    method: str
    operations: list = field(default_factory=list)
    changes: list[Change] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)
    # Warnings the user must accept separately (confirm_critical=true).
    critical: list[str] = field(default_factory=list)
    # True: one operation per change, good ones go through even if others fail.
    partial_failure: bool = False
    # Extra fields written into every change log line of this plan (e.g. reverted_change_id).
    log_extra: dict = field(default_factory=dict)


# ---- the change log --------------------------------------------------------


class ChangeLog:
    """The change log in a local file, one JSON line per change. The server stores it in a database instead."""

    def __init__(self, path: Path):
        self.path = path

    def append(self, entries: list[dict[str, Any]]) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self.path.open("a", encoding="utf-8") as f:
            for entry in entries:
                f.write(json.dumps(entry, ensure_ascii=False) + "\n")

    def find(self, change_id: str) -> dict[str, Any] | None:
        for line in self._lines():
            if f'"{change_id}"' in line:
                entry = json.loads(line)
                if entry.get("change_id") == change_id:
                    return entry
        return None

    def recent(self, limit: int) -> list[dict[str, Any]]:
        """Newest first."""
        return [json.loads(line) for line in reversed(self._lines()[-limit:])]

    def _lines(self) -> list[str]:
        if not self.path.is_file():
            return []
        return [line for line in self.path.read_text(encoding="utf-8").splitlines() if line.strip()]


# ---- the engine ------------------------------------------------------------


class Writer:
    def __init__(self, profile: Profile, ads: Ads, log_folder: Path | None, access: Access | None = None,
                 changelog: ChangeLog | None = None, secret: bytes | None = None,
                 actor: Callable[[], str | None] | None = None):
        """changelog, secret and actor are for the server: where changes are stored, a key for confirm tokens that
        survives restarts, and who is signed in right now (part of the token and of every log entry)."""
        self.profile = profile
        self.access = access or Access(profile)
        self.ads = ads
        self.changelog = changelog or ChangeLog(log_folder / "changes.jsonl")
        self._secret = secret or secrets.token_bytes(32)  # without a key, tokens are only valid while this process runs
        self._actor = actor or (lambda: None)

    def run(
        self,
        tool: str,
        customer_id: str,
        login_customer_id: str | None,
        build: Callable[[], Plan],
        confirm: bool,
        confirm_token: str | None,
        ttl: int | None = TOKEN_TTL_SECONDS,
        confirm_critical: bool = False,
        original_tool: str | None = None,
        click: Click | None = None,
    ) -> dict[str, Any]:
        """Dry run or execute one plan. The confirm_token expires after ttl seconds (default 15 minutes).
        original_tool: for revert_change, the tool whose change is reverted; its rules apply."""
        rules = original_tool or tool
        self._check_access(customer_id, rules)
        name = self.ads.account_info(customer_id, login_customer_id).get("name") or ""
        where = {"profile": self.profile.name, "customer_id": format_customer_id(customer_id), "account_name": name}

        plan = build()
        if not plan.changes:
            return {**where, "mode": "no_change", "message": "Everything already has the requested value.",
                    "warnings": plan.warnings}

        if plan.partial_failure and len(plan.operations) != len(plan.changes):
            raise ValueError("partial_failure plans need exactly one operation per change")
        changes = [_public(c) for c in plan.changes]
        if rules in CRITICAL_TOOLS:
            plan.critical.insert(0, CRITICAL_TOOLS[rules])

        if not confirm:
            result = self._send(customer_id, login_customer_id, plan, validate_only=True)
            if plan.partial_failure and result.failures and len(result.failures) == len(plan.changes):
                raise WriteRefused("Google rejects every change: " + "; ".join(sorted(set(result.failures.values()))))
            for index, error in result.failures.items():
                if 0 <= index < len(changes):
                    changes[index]["would_fail"] = error
            issued = int(time.time()) if ttl else None
            out = {
                **where,
                "mode": "dry_run",
                "message": "Validated by Google. Nothing was changed.",
                "changes": changes,
                "warnings": plan.warnings,
                "confirm_token": self._token(tool, customer_id, plan, issued),
                "next_step": (
                    "Show these changes to the user. Only after the user explicitly approves them, call this "
                    "tool again with exactly the same arguments plus confirm=true and this confirm_token."
                ),
            }
            if plan.critical:
                out["critical_warnings"] = plan.critical
                out["next_step"] = (
                    "Show these changes to the user, with the account name, and put the critical_warnings first. Ask the "
                    "user explicitly whether to go ahead despite them. Only after a clear yes to that, call this tool "
                    "again with exactly the same arguments plus confirm=true, confirm_critical=true and this confirm_token."
                )
            if self._asks_itself(tool, click):
                out["next_step"] = NEXT_STEP_CLICK
            if ttl:
                out["confirm_token_valid_minutes"] = ttl // 60
            if result.failures:
                out["message"] = (f"Validated by Google. {len(result.failures)} of {len(changes)} changes would fail "
                                  "(see would_fail); the others would go through. Nothing was changed.")
            return out

        self._check_token(tool, customer_id, plan, confirm_token, ttl)
        by_click = self._asks_itself(tool, click)
        if by_click and (refusal := self._click(click, plan, customer_id, name, confirm_token)):
            return {**where, **refusal}
        if not by_click and plan.critical and not confirm_critical:
            raise WriteRefused("Nothing was changed. This change has critical warnings the user must accept separately: "
                               + " ".join(plan.critical) + " Ask the user, then repeat with confirm_critical=true.")
        result = self._send(customer_id, login_customer_id, plan, validate_only=False)
        done = [c for i, c in enumerate(plan.changes) if i not in result.failures]
        ids = self._log(tool, customer_id, done, {"account_name": name or None, **plan.log_extra, **_approved(by_click)})
        out = {**where, "mode": "executed", "message": "Changes are live and logged.",
               "changes": [{**_public(c), "change_id": cid} for c, cid in zip(done, ids)], "warnings": plan.warnings}
        if plan.critical:
            out["critical_warnings"] = plan.critical
        if result.failures:
            out["mode"] = "partially_executed"
            out["message"] = f"{len(done)} of {len(plan.changes)} changes are live and logged. The others failed."
            out["failed"] = [{**_public(plan.changes[i]), "error": e} for i, e in sorted(result.failures.items())
                             if 0 <= i < len(plan.changes)]
        return out

    def _asks_itself(self, tool: str, click: Click | None) -> bool:
        """True: ads-pilot asks the user itself. False: the user says yes in the chat, because the app cannot ask or the
        profile says so."""
        return click is not None and tool not in self.profile.approve_in_chat

    def _click(self, click: Click, plan: Plan, customer_id: str, name: str, token: str) -> dict[str, Any] | None:
        try:
            return ask_for_click(click, plan, customer_id, name, token, self._secret)
        except ClickInvalid as e:
            raise WriteRefused(str(e)) from e

    def _check_access(self, customer_id: str, tool: str) -> None:
        account = format_customer_id(customer_id)
        access = self.access.access_for(customer_id)
        if access == "locked":
            raise WriteRefused(
                f"Account {account} is locked: reading works, changing does not. Every account is unlocked once, on its "
                "own. Ask the user whether ads-pilot may make changes in this account, naming it. If yes, use "
                "unlock_account, then repeat this call.")
        if access == "read_only":
            raise WriteRefused(
                f"Account {account} is set to read_only in the profile file '{self.profile.name}'. Reading still works. "
                "Only the user can change that, in the file.")
        if access == "standard" and tool in CRITICAL_TOOLS:
            raise WriteRefused(
                f"Account {account} is limited to standard in the profile file '{self.profile.name}': no bid strategies, "
                "portfolios or conversion actions. Only the user can lift that, by removing the line from the file.")

    def unlock(self, customer_id: str, login_customer_id: str | None, confirm: bool,
               confirm_token: str | None, click: Click | None = None) -> dict[str, Any]:
        """Unlock exactly one client account for changes, in the same two steps as every write."""
        tool, account = "unlock_account", format_customer_id(customer_id)
        access = self.access.access_for(customer_id)
        if access == "read_only":
            raise WriteRefused(f"Account {account} is set to read_only in the profile file '{self.profile.name}'. Only the "
                               "user can change that, in the file.")
        info = self.ads.account_info(customer_id, login_customer_id)
        name = info.get("name") or ""
        where = {"profile": self.profile.name, "customer_id": account, "account_name": name}
        if access != "locked":
            return {**where, "mode": "no_change", "access": access, "message": "This account is already unlocked."}
        if info.get("manager") is None:
            raise WriteRefused(f"Google returned no details for account {account}, so it stays locked.")
        if info["manager"]:
            raise WriteRefused(f"{account} '{name}' is a manager account. Manager accounts cannot be unlocked, and would "
                               "not open their clients. Unlock the client accounts one by one.")
        plan = Plan("", "", changes=[Change(f"account '{name}' ({account})", "changes_allowed", False, True,
                                            f"customers/{customer_id}", object_type="account", object_id=customer_id,
                                            name=name)])
        by_click = self._asks_itself(tool, click)
        if not confirm:
            return {
                **where, "mode": "dry_run", "account_status": info.get("status"),
                "message": f"Nothing is unlocked yet. This would allow changes in '{name}' ({account}) and in no other "
                           "account, from now on. What is possible there is decided by the rights of your Google login.",
                "confirm_token": self._token(tool, customer_id, plan, int(time.time())),
                "next_step": NEXT_STEP_CLICK if by_click else
                             "Ask the user whether to unlock exactly this account, naming it. Only after a clear yes, call "
                             "unlock_account again with the same arguments plus confirm=true and this confirm_token.",
                "confirm_token_valid_minutes": TOKEN_TTL_SECONDS // 60,
            }
        self._check_token(tool, customer_id, plan, confirm_token, TOKEN_TTL_SECONDS)
        if by_click and (refusal := self._click(click, plan, customer_id, name, confirm_token)):
            return {**where, **refusal}
        self.access.unlock(customer_id, name)
        self._log(tool, customer_id, plan.changes, {"account_name": name or None, **_approved(by_click)})
        return {**where, "mode": "executed", "access": self.access.access_for(customer_id),
                "message": f"'{name}' ({account}) is unlocked. It stays unlocked until lock_account. Every change still "
                           "starts as a dry run.",
                "limits": self._limits(customer_id),
                "next_step": "Tell the user which limits apply in this account and ask whether it should get its own "
                             "(set_account_limits)."}

    def _limits(self, customer_id: str) -> dict[str, float | None]:
        profile = self.access.limits_for(customer_id)
        return {limit: getattr(profile, limit) for limit in ACCOUNT_LIMITS}

    def set_limits(self, customer_id: str, login_customer_id: str | None, values: dict[str, float | None],
                   remove: list[str], confirm: bool, confirm_token: str | None, confirm_critical: bool,
                   click: Click | None = None) -> dict[str, Any]:
        """Give one unlocked account its own limits, in the same two steps as every write. Changes nothing in Google Ads."""
        tool, account = "set_account_limits", format_customer_id(customer_id)
        self._check_access(customer_id, tool)
        values = {limit: value for limit, value in values.items() if value is not None}
        for limit, value in values.items():
            if not 0 < value < float("inf"):
                raise WriteRefused(f"{limit} must be greater than 0. To take a limit off this account, name it in remove.")
        unknown = [limit for limit in remove if limit not in ACCOUNT_LIMITS]
        if unknown:
            raise WriteRefused(f"Unknown limit(s) in remove: {', '.join(unknown)}. Possible: {', '.join(ACCOUNT_LIMITS)}.")
        if not values and not remove:
            raise WriteRefused(f"Give at least one limit: {', '.join(ACCOUNT_LIMITS)}.")
        both = [limit for limit in remove if limit in values]
        if both:
            raise WriteRefused(f"{', '.join(both)}: either set it or remove it.")

        name = self.ads.account_info(customer_id, login_customer_id).get("name") or ""
        where = {"profile": self.profile.name, "customer_id": account, "account_name": name}
        own, current = self.access.own_limits().get(account, {}), self._limits(customer_id)
        new_own = {limit: value for limit, value in {**own, **values}.items() if limit not in remove}
        plan = Plan("", "")
        for limit in ACCOUNT_LIMITS:
            if own.get(limit) == new_own.get(limit):
                continue
            old, new = current[limit], new_own.get(limit, getattr(self.profile, limit))
            plan.changes.append(Change(f"limit of account '{name}' ({account})", limit, old, new, f"customers/{customer_id}",
                                       object_type="account_limit", object_id=customer_id, name=name))
            if old is not None and (new is None or new > old):
                plan.critical.append(f"This loosens a safety limit: {limit} goes from {old:.12g} to "
                                     f"{'no limit' if new is None else f'{new:.12g}'}.")
        if not plan.changes:
            return {**where, "mode": "no_change", "message": "This account already has these limits.", "limits": current}
        changes = [_public(c) for c in plan.changes]
        critical = {"critical_warnings": plan.critical} if plan.critical else {}
        by_click = self._asks_itself(tool, click)
        if not confirm:
            return {
                **where, "mode": "dry_run", "message": "Nothing was changed yet. These limits would apply to this account only.",
                "changes": changes, **critical,
                "confirm_token": self._token(tool, customer_id, plan, int(time.time())),
                "next_step": NEXT_STEP_CLICK if by_click else
                             "Show the user the limits and the account name. Only after a clear yes, call set_account_limits "
                             "again with the same arguments plus confirm=true and this confirm_token"
                             + (", and confirm_critical=true if the user accepts the critical_warnings." if plan.critical else "."),
                "confirm_token_valid_minutes": TOKEN_TTL_SECONDS // 60,
            }
        self._check_token(tool, customer_id, plan, confirm_token, TOKEN_TTL_SECONDS)
        if by_click and (refusal := self._click(click, plan, customer_id, name, confirm_token)):
            return {**where, **refusal}
        if not by_click and plan.critical and not confirm_critical:
            raise WriteRefused("Nothing was changed. " + " ".join(plan.critical) + " Ask the user, then repeat with "
                               "confirm_critical=true.")
        self.access.set_limits(customer_id, name, new_own)
        self._log(tool, customer_id, plan.changes, {"account_name": name or None, **_approved(by_click)})
        return {**where, "mode": "executed", "message": "These limits apply to this account from now on.", "changes": changes,
                "limits": self._limits(customer_id)}

    def lock(self, customer_id: str) -> dict[str, Any]:
        """Lock one account again. Takes effect at once: it only makes things safer."""
        account = format_customer_id(customer_id)
        where = {"profile": self.profile.name, "customer_id": account}
        if not self.access.is_write_allowed(customer_id):
            return {**where, "mode": "no_change", "message": "No changes are allowed in this account already."}
        self.access.lock(customer_id)
        self._log("lock_account", customer_id, [Change(f"account {account}", "changes_allowed", True, False,
                                                       f"customers/{customer_id}", object_type="account",
                                                       object_id=customer_id)])
        return {**where, "mode": "executed", "access": "locked", "message": f"{account} is locked. Reading still works."}

    def _send(self, customer_id: str, login: str | None, plan: Plan, validate_only: bool) -> MutateResult:
        result = self.ads.mutate(customer_id, plan.service, plan.method, plan.operations, login,
                                 validate_only=validate_only, partial_failure=plan.partial_failure)
        return result if isinstance(result, MutateResult) else MutateResult(results=list(result or []))

    def _check_token(self, tool: str, customer_id: str, plan: Plan, token: str | None, ttl: int | None) -> None:
        issued = None
        if ttl and token and "." in token:
            stamp, _ = token.split(".", 1)
            issued = int(stamp) if stamp.isdigit() else None
            if issued is not None and time.time() - issued > ttl:
                raise WriteRefused(f"confirm_token expired (valid {ttl // 60} minutes). Run the dry run again.")
        if not token or not hmac.compare_digest(token, self._token(tool, customer_id, plan, issued)):
            raise WriteRefused(
                "confirm_token missing or not matching. Either the arguments differ from the dry run, the "
                "account changed in the meantime, or the server was restarted. Run the dry run again."
            )

    def find_change(self, change_id: str) -> dict[str, Any] | None:
        return self.changelog.find(change_id)

    def recent_changes(self, limit: int) -> list[dict[str, Any]]:
        return self.changelog.recent(limit)

    def _token(self, tool: str, customer_id: str, plan: Plan, issued: int | None = None) -> str:
        """HMAC over profile, account, tool, planned changes and signed-in user. With issued, the time is part of it."""
        payload = json.dumps(
            {"profile": self.profile.name, "customer": customer_id, "tool": tool,
             "changes": [asdict(c) for c in plan.changes], "critical": plan.critical, "issued": issued,
             "user": self._actor()},
            sort_keys=True,
            default=str,
        )
        digest = hmac.new(self._secret, payload.encode(), hashlib.sha256).hexdigest()[:20]
        return f"{issued}.{digest}" if issued else digest

    def _log(self, tool: str, customer_id: str, changes: list[Change], extra: dict | None = None) -> list[str]:
        """Append one entry per change and return the change_ids."""
        now = datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds")
        user = self._actor()
        entries = [{
            "change_id": uuid.uuid4().hex[:12],
            "time": now,
            "profile": self.profile.name,
            **({"user": user} if user else {}),
            "customer_id": format_customer_id(customer_id),
            "tool": tool,
            "object": change.object,
            "field": change.field,
            "old": change.old,
            "new": change.new,
            "resource": change.resource,
            "object_type": change.object_type or None,
            "object_id": change.object_id or None,
            "name": change.name or None,
            **(extra or {}),
        } for change in changes]
        self.changelog.append(entries)
        return [entry["change_id"] for entry in entries]


def _approved(by_click: bool) -> dict[str, str]:
    return {"approved_by": "click"} if by_click else {}


def _public(change: Change) -> dict[str, Any]:
    return {"object": change.object, "field": change.field, "old": change.old, "new": change.new}


def _mask(*paths: str) -> FieldMask:
    return FieldMask(paths=list(paths))


def _quote(values: list[str]) -> str:
    return ", ".join(f"'{v}'" for v in values)


# ---- 1. pause / enable -----------------------------------------------------

STATUS_TARGETS = {
    "keyword": {
        "id_pattern": r"\d+~\d+",
        "id_help": "adGroupId~criterionId, e.g. 123456~789012",
        "collection": "adGroupCriteria",
        "table": "ad_group_criterion",
        "fields": "ad_group_criterion.keyword.text, ad_group_criterion.keyword.match_type, ad_group_criterion.type, "
                  "ad_group_criterion.negative",
        "service": "AdGroupCriterionService",
        "method": "mutate_ad_group_criteria",
        "operation": "AdGroupCriterionOperation",
        "enum": "AdGroupCriterionStatusEnum",
        "parents": "ad_group.name, ad_group.status, campaign.name, campaign.status",
    },
    "ad": {
        "id_pattern": r"\d+~\d+",
        "id_help": "adGroupId~adId, e.g. 123456~789012",
        "collection": "adGroupAds",
        "table": "ad_group_ad",
        "fields": "ad_group_ad.ad.id, ad_group_ad.ad.type",
        "service": "AdGroupAdService",
        "method": "mutate_ad_group_ads",
        "operation": "AdGroupAdOperation",
        "enum": "AdGroupAdStatusEnum",
        "parents": "ad_group.name, ad_group.status, campaign.name, campaign.status",
    },
    "ad_group": {
        "id_pattern": r"\d+",
        "id_help": "adGroupId, e.g. 123456",
        "collection": "adGroups",
        "table": "ad_group",
        "fields": "ad_group.id",
        "service": "AdGroupService",
        "method": "mutate_ad_groups",
        "operation": "AdGroupOperation",
        "enum": "AdGroupStatusEnum",
        "parents": "ad_group.name, ad_group.status, campaign.name, campaign.status",
    },
    "campaign": {
        "id_pattern": r"\d+",
        "id_help": "campaignId, e.g. 123456",
        "collection": "campaigns",
        "table": "campaign",
        "fields": "campaign.id, campaign.advertising_channel_type, campaign_budget.amount_micros, customer.currency_code",
        "service": "CampaignService",
        "method": "mutate_campaigns",
        "operation": "CampaignOperation",
        "enum": "CampaignStatusEnum",
        "parents": "campaign.name",
    },
    "asset_group": {
        "id_pattern": r"\d+",
        "id_help": "assetGroupId, e.g. 123456 (Performance Max)",
        "collection": "assetGroups",
        "table": "asset_group",
        "fields": "asset_group.id, asset_group.name, campaign.id, campaign.advertising_channel_type",
        "service": "AssetGroupService",
        "method": "mutate_asset_groups",
        "operation": "AssetGroupOperation",
        "enum": "AssetGroupStatusEnum",
        "parents": "campaign.name, campaign.status",
    },
}


def plan_set_status(ads: Ads, cid: str, login: str | None, object_type: str, ids: list[str], status: str,
                    allow_campaign_status_change: bool = True, max_total_daily_budget: float | None = None) -> Plan:
    target = STATUS_TARGETS.get(object_type)
    if target is None:
        raise WriteRefused(f"object_type must be one of: {', '.join(STATUS_TARGETS)}.")
    if object_type == "campaign" and not allow_campaign_status_change:
        raise WriteRefused("This profile does not allow pausing or enabling whole campaigns "
                           "(allow_campaign_status_change: false).")
    if status not in ("PAUSED", "ENABLED"):
        raise WriteRefused("status must be PAUSED or ENABLED. Deleting is not supported.")
    ids = [str(i).strip() for i in ids]
    if not ids or len(ids) > MAX_ITEMS:
        raise WriteRefused(f"Give between 1 and {MAX_ITEMS} IDs.")
    bad = [i for i in ids if not re.fullmatch(target["id_pattern"], i)]
    if bad:
        raise WriteRefused(f"Invalid ID(s) {_quote(bad)}. Expected format: {target['id_help']}.")

    table = target["table"]
    names = [f"customers/{cid}/{target['collection']}/{i}" for i in dict.fromkeys(ids)]
    query = (
        f"SELECT {table}.resource_name, {table}.status, {target['fields']}, {target['parents']} "
        f"FROM {table} WHERE {table}.resource_name IN ({_quote(names)})"
    )
    rows, _ = ads.search(cid, query, login_customer_id=login, max_rows=MAX_ITEMS)
    found = {r[f"{table}.resource_name"]: r for r in rows}
    missing = [n.rsplit("/", 1)[-1] for n in names if n not in found]
    if missing:
        raise WriteRefused(f"Not found in account {format_customer_id(cid)}: {_quote(missing)}.")

    client = ads.client(login)
    plan = Plan(target["service"], target["method"])
    for name in names:
        row = found[name]
        old = row[f"{table}.status"]
        if "REMOVED" in (old, row.get("ad_group.status"), row.get("campaign.status")):
            raise WriteRefused(
                f"{_describe(object_type, row)} is removed or sits in a removed ad group or campaign. "
                "It cannot be changed."
            )
        if object_type == "asset_group" and row.get("campaign.advertising_channel_type") != "PERFORMANCE_MAX":
            raise WriteRefused(f"{_describe(object_type, row)} is not in a Performance Max campaign.")
        if object_type == "keyword" and row.get("ad_group_criterion.type") != "KEYWORD":
            raise WriteRefused(f"{name.rsplit('/', 1)[-1]} is not a keyword.")
        if object_type == "keyword" and row.get("ad_group_criterion.negative"):
            raise WriteRefused(
                f"{_describe(object_type, row)} is a negative keyword. Google does not allow pausing or "
                "enabling negative keywords."
            )
        if old == status:
            plan.warnings.append(f"{_describe(object_type, row)} is already {status}, skipped.")
            continue
        op = client.get_type(target["operation"])
        op.update.resource_name = name
        op.update.status = getattr(client.enums, target["enum"])[status]
        client.copy_from(op.update_mask, _mask("status"))
        plan.operations.append(op)
        plan.changes.append(Change(_describe(object_type, row), "status", old, status, name,
                                   object_type=object_type, object_id=name.rsplit("/", 1)[-1],
                                   name=_name_of(object_type, row)))
        if object_type == "campaign" and status == "PAUSED":
            plan.warnings.append(f"Pausing {_describe(object_type, row)} stops all its ads.")
        if object_type == "campaign" and status == "ENABLED":
            budget = (row.get("campaign_budget.amount_micros") or 0) / 1_000_000
            plan.warnings.append(f"Enabling {_describe(object_type, row)} starts spending again, "
                                 f"daily budget {budget:.2f} {row.get('customer.currency_code') or ''}".rstrip() + ".")
        if object_type == "asset_group" and status == "PAUSED":
            others, _ = ads.search(
                cid, "SELECT asset_group.id FROM asset_group WHERE asset_group.status = 'ENABLED' AND "
                f"campaign.id = {row.get('campaign.id')} AND asset_group.id != {row.get('asset_group.id')}",
                login_customer_id=login, max_rows=100)
            if others:
                plan.warnings.append(f"Pausing {_describe(object_type, row)} stops its ads; the campaign keeps running "
                                     f"with {len(others)} other active asset group(s).")
            else:
                plan.warnings.append(f"{_describe(object_type, row)} is the campaign's last active asset group: "
                                     "pausing it stops the whole campaign from serving.")
    if object_type == "campaign" and status == "ENABLED" and plan.changes:
        check_total_budget(ads, cid, login, plan, max_total_daily_budget, enable=[c.object_id for c in plan.changes])
    return plan


def _name_of(object_type: str, row: dict) -> str:
    return {
        "keyword": row.get("ad_group_criterion.keyword.text"),
        "ad": str(row.get("ad_group_ad.ad.id")),
        "ad_group": row.get("ad_group.name"),
        "campaign": row.get("campaign.name"),
        "asset_group": row.get("asset_group.name"),
    }.get(object_type) or ""


def _describe(object_type: str, row: dict) -> str:
    if object_type == "campaign":
        return f"campaign '{row.get('campaign.name')}' ({row.get('campaign.advertising_channel_type')})"
    if object_type == "asset_group":
        return f"asset group '{row.get('asset_group.name')}' (campaign '{row.get('campaign.name')}')"
    where = f"in ad group '{row.get('ad_group.name')}' (campaign '{row.get('campaign.name')}')"
    if object_type == "keyword":
        return f"keyword '{row.get('ad_group_criterion.keyword.text')}' [{row.get('ad_group_criterion.keyword.match_type')}] {where}"
    if object_type == "ad":
        return f"ad {row.get('ad_group_ad.ad.id')} ({row.get('ad_group_ad.ad.type')}) {where}"
    return f"ad group '{row.get('ad_group.name')}' (campaign '{row.get('campaign.name')}')"


# ---- 2. add keywords -------------------------------------------------------


def plan_add_keywords(ads: Ads, cid: str, login: str | None, ad_group_id: str, keywords: list[dict], status: str) -> Plan:
    if not re.fullmatch(r"\d+", str(ad_group_id)):
        raise WriteRefused("ad_group_id must be a number.")
    if status not in ("PAUSED", "ENABLED"):
        raise WriteRefused("status must be PAUSED or ENABLED.")
    if not keywords or len(keywords) > MAX_ITEMS:
        raise WriteRefused(f"Give between 1 and {MAX_ITEMS} keywords.")

    rows, _ = ads.search(
        cid,
        "SELECT ad_group.resource_name, ad_group.name, ad_group.status, campaign.name, campaign.status "
        f"FROM ad_group WHERE ad_group.id = {ad_group_id}",
        login_customer_id=login,
        max_rows=1,
    )
    if not rows or "REMOVED" in (rows[0]["ad_group.status"], rows[0].get("campaign.status")):
        raise WriteRefused(f"Ad group {ad_group_id} not found, or it or its campaign is removed, in account {format_customer_id(cid)}.")
    group = rows[0]

    existing_rows, _ = ads.search(
        cid,
        "SELECT ad_group_criterion.keyword.text, ad_group_criterion.keyword.match_type FROM ad_group_criterion "
        f"WHERE ad_group.id = {ad_group_id} AND ad_group_criterion.type = KEYWORD "
        "AND ad_group_criterion.negative = FALSE AND ad_group_criterion.status != 'REMOVED'",
        login_customer_id=login,
        max_rows=10000,
    )
    existing = {(r["ad_group_criterion.keyword.text"].lower(), r["ad_group_criterion.keyword.match_type"]) for r in existing_rows}

    client = ads.client(login)
    plan = Plan("AdGroupCriterionService", "mutate_ad_group_criteria")
    seen: set[tuple[str, str]] = set()
    for kw in keywords:
        text = " ".join(str(kw.get("text", "")).split())
        match = str(kw.get("match_type", "PHRASE")).upper()
        if not text:
            raise WriteRefused("Empty keyword text.")
        if match not in ("EXACT", "PHRASE", "BROAD"):
            raise WriteRefused(f"match_type for '{text}' must be EXACT, PHRASE or BROAD.")
        key = (text.lower(), match)
        if key in existing or key in seen:
            plan.warnings.append(f"Keyword '{text}' [{match}] already exists in this ad group, skipped.")
            continue
        seen.add(key)
        op = client.get_type("AdGroupCriterionOperation")
        op.create.ad_group = group["ad_group.resource_name"]
        op.create.status = client.enums.AdGroupCriterionStatusEnum[status]
        op.create.keyword.text = text
        op.create.keyword.match_type = client.enums.KeywordMatchTypeEnum[match]
        plan.operations.append(op)
        plan.changes.append(
            Change(
                f"keyword '{text}' [{match}] in ad group '{group['ad_group.name']}' (campaign '{group['campaign.name']}')",
                "keyword",
                None,
                f"added, status {status}",
                group["ad_group.resource_name"],
            )
        )
    return plan


# ---- 3. bid adjustments: device and ad schedule ----------------------------


def percent_to_modifier(percent: float) -> float:
    return round(1 + float(percent) / 100, 4)


def modifier_to_text(modifier: float | None) -> str:
    if modifier is None:
        return "no adjustment (0%)"
    if modifier == 0:
        return "-100% (excluded)"
    pct = round((modifier - 1) * 100, 1)
    pct = int(pct) if pct == int(pct) else pct
    return f"{'+' if pct > 0 else ''}{pct}%"


def _campaign(ads: Ads, cid: str, login: str | None, campaign_id: str) -> dict:
    if not re.fullmatch(r"\d+", str(campaign_id)):
        raise WriteRefused("campaign_id must be a number.")
    rows, _ = ads.search(
        cid,
        "SELECT campaign.resource_name, campaign.name, campaign.status, campaign.advertising_channel_type "
        f"FROM campaign WHERE campaign.id = {campaign_id}",
        login_customer_id=login,
        max_rows=1,
    )
    if not rows or rows[0]["campaign.status"] == "REMOVED":
        raise WriteRefused(f"Campaign {campaign_id} not found (or removed) in account {format_customer_id(cid)}.")
    if rows[0]["campaign.advertising_channel_type"] == "PERFORMANCE_MAX":
        raise WriteRefused("Performance Max campaigns do not support bid adjustments.")
    return rows[0]


def plan_device_bid(ads: Ads, cid: str, login: str | None, campaign_id: str, device: str, percent: float) -> Plan:
    device = device.upper()
    if device not in ("MOBILE", "DESKTOP", "TABLET"):
        raise WriteRefused("device must be MOBILE, DESKTOP or TABLET.")
    if not -100 <= float(percent) <= 900:
        raise WriteRefused("adjustment_percent must be between -100 (exclude device) and +900.")
    campaign = _campaign(ads, cid, login, campaign_id)
    rows, _ = ads.search(
        cid,
        "SELECT campaign_criterion.resource_name, campaign_criterion.bid_modifier FROM campaign_criterion "
        f"WHERE campaign.id = {campaign_id} AND campaign_criterion.type = DEVICE "
        f"AND campaign_criterion.device.type = {device}",
        login_customer_id=login,
        max_rows=1,
    )
    old = rows[0]["campaign_criterion.bid_modifier"] if rows else None
    new = percent_to_modifier(percent)
    plan = Plan("CampaignCriterionService", "mutate_campaign_criteria")
    if old is not None and round(old, 4) == new or old is None and new == 1:
        return plan

    client = ads.client(login)
    op = client.get_type("CampaignCriterionOperation")
    if rows:
        resource = rows[0]["campaign_criterion.resource_name"]
        op.update.resource_name = resource
        op.update.bid_modifier = new
        client.copy_from(op.update_mask, _mask("bid_modifier"))
    else:
        resource = campaign["campaign.resource_name"]
        op.create.campaign = resource
        op.create.device.type_ = client.enums.DeviceEnum[device]
        op.create.bid_modifier = new
    plan.operations.append(op)
    plan.changes.append(
        Change(f"{device} bid adjustment in campaign '{campaign['campaign.name']}'", "bid_modifier",
               modifier_to_text(old), modifier_to_text(new), resource)
    )
    return plan


def parse_time(value: str, is_end: bool) -> tuple[int, int]:
    match = re.fullmatch(r"(\d{1,2}):(\d{2})", value.strip())
    if not match:
        raise WriteRefused(f"Time '{value}' must look like 08:00.")
    hour, minute = int(match.group(1)), int(match.group(2))
    if minute not in MINUTES:
        raise WriteRefused(f"Time '{value}': minutes must be 00, 15, 30 or 45.")
    if hour > 24 or hour == 24 and (minute != 0 or not is_end):
        raise WriteRefused(f"Time '{value}' is out of range (00:00 to 24:00).")
    return hour, minute


def plan_schedule_bid(
    ads: Ads, cid: str, login: str | None, campaign_id: str, days: list[str], start: str, end: str, percent: float
) -> Plan:
    days = [d.upper() for d in dict.fromkeys(days)]
    bad = [d for d in days if d not in DAYS]
    if not days or bad:
        raise WriteRefused(f"days must be a list of: {', '.join(DAYS)}.")
    start_t, end_t = parse_time(start, False), parse_time(end, True)
    if start_t >= end_t:
        raise WriteRefused("start must be before end.")
    if not -90 <= float(percent) <= 900:
        raise WriteRefused("adjustment_percent must be between -90 and +900 for ad schedules.")

    campaign = _campaign(ads, cid, login, campaign_id)
    rows, _ = ads.search(
        cid,
        "SELECT campaign_criterion.resource_name, campaign_criterion.bid_modifier, campaign_criterion.ad_schedule.day_of_week, "
        "campaign_criterion.ad_schedule.start_hour, campaign_criterion.ad_schedule.start_minute, "
        "campaign_criterion.ad_schedule.end_hour, campaign_criterion.ad_schedule.end_minute "
        f"FROM campaign_criterion WHERE campaign.id = {campaign_id} AND campaign_criterion.type = AD_SCHEDULE",
        login_customer_id=login,
        max_rows=500,
    )
    minute_value = {v: k for k, v in MINUTES.items()}

    def window(r: dict) -> tuple[str, tuple[int, int], tuple[int, int]]:
        p = "campaign_criterion.ad_schedule."
        return (r[p + "day_of_week"], (r[p + "start_hour"], minute_value[r[p + "start_minute"]]),
                (r[p + "end_hour"], minute_value[r[p + "end_minute"]]))

    windows = [(window(r), r) for r in rows]
    new = percent_to_modifier(percent)
    client = ads.client(login)
    plan = Plan("CampaignCriterionService", "mutate_campaign_criteria")
    if not rows:
        plan.warnings.append(
            f"Campaign '{campaign['campaign.name']}' has no ad schedule yet. Adding a time window means ads "
            "ONLY run in the scheduled windows from then on."
        )
    label = f"{start}-{end}"
    for day in days:
        exact = next((r for (d, s, e), r in windows if d == day and s == start_t and e == end_t), None)
        if exact:
            old = exact["campaign_criterion.bid_modifier"]
            if old is not None and round(old, 4) == new or old is None and new == 1:
                plan.warnings.append(f"{day} {label} already has {modifier_to_text(old)}, skipped.")
                continue
            op = client.get_type("CampaignCriterionOperation")
            op.update.resource_name = exact["campaign_criterion.resource_name"]
            op.update.bid_modifier = new
            client.copy_from(op.update_mask, _mask("bid_modifier"))
            resource = exact["campaign_criterion.resource_name"]
        else:
            overlaps = [f"{s[0]:02d}:{s[1]:02d}-{e[0]:02d}:{e[1]:02d}" for (d, s, e), _ in windows
                        if d == day and s < end_t and start_t < e]
            if overlaps:
                raise WriteRefused(
                    f"{day} {label} overlaps existing window(s) {', '.join(overlaps)}. ads-pilot only changes the "
                    "adjustment of an existing window (use its exact times) or adds non-overlapping windows. "
                    "Splitting or removing windows has to be done in Google Ads."
                )
            old = None
            op = client.get_type("CampaignCriterionOperation")
            op.create.campaign = campaign["campaign.resource_name"]
            op.create.bid_modifier = new
            sched = op.create.ad_schedule
            sched.day_of_week = client.enums.DayOfWeekEnum[day]
            sched.start_hour, sched.end_hour = start_t[0], end_t[0]
            sched.start_minute = client.enums.MinuteOfHourEnum[MINUTES[start_t[1]]]
            sched.end_minute = client.enums.MinuteOfHourEnum[MINUTES[end_t[1]]]
            resource = campaign["campaign.resource_name"]
        plan.operations.append(op)
        plan.changes.append(
            Change(f"ad schedule {day} {label} in campaign '{campaign['campaign.name']}'", "bid_modifier",
                   "no time window yet" if not exact else modifier_to_text(old), modifier_to_text(new), resource)
        )
    return plan


# ---- 4. campaign budget ---------------------------------------------------


def plan_campaign_budget(
    ads: Ads,
    cid: str,
    login: str | None,
    campaign_id: str,
    daily_amount: float,
    max_daily_budget: float | None,
    max_change_percent: float,
    max_total_daily_budget: float | None = None,
) -> Plan:
    """Change the daily budget of one campaign. Beyond the account's limits it needs an extra confirmation."""
    if not re.fullmatch(r"\d+", str(campaign_id)):
        raise WriteRefused("campaign_id must be a number.")
    new = round(float(daily_amount), 2)
    if new <= 0:
        raise WriteRefused("daily_amount must be greater than 0. To stop spending, pause the campaign instead.")

    rows, _ = ads.search(
        cid,
        "SELECT campaign.name, campaign.status, campaign_budget.resource_name, campaign_budget.amount_micros, "
        "campaign_budget.explicitly_shared, campaign_budget.reference_count, customer.currency_code "
        f"FROM campaign WHERE campaign.id = {campaign_id}",
        login_customer_id=login,
        max_rows=1,
    )
    if not rows or rows[0]["campaign.status"] == "REMOVED":
        raise WriteRefused(f"Campaign {campaign_id} not found (or removed) in account {format_customer_id(cid)}.")
    row = rows[0]
    if row.get("campaign_budget.explicitly_shared") or (row.get("campaign_budget.reference_count") or 1) > 1:
        raise WriteRefused(
            f"Campaign '{row['campaign.name']}' uses a shared budget. Changing it would affect other campaigns too, "
            "so ads-pilot does not change shared budgets. Do this in Google Ads."
        )

    currency = row.get("customer.currency_code") or ""
    old = round((row["campaign_budget.amount_micros"] or 0) / 1_000_000, 2)
    plan = Plan("CampaignBudgetService", "mutate_campaign_budgets")
    if old == new:
        return plan
    if max_daily_budget is not None and new > max_daily_budget:
        plan.critical.append(f"{new:.2f} {currency} per day is above this account's max_daily_budget of "
                             f"{max_daily_budget:.2f}.")
    if old > 0:
        change = (new - old) / old * 100
        if abs(change) > max_change_percent:
            plan.critical.append(
                f"From {old:.2f} to {new:.2f} {currency} is a change of {change:+.0f}%, more than the "
                f"{max_change_percent:.0f}% per step in this account (max_budget_change_percent)."
            )

    client = ads.client(login)
    op = client.get_type("CampaignBudgetOperation")
    op.update.resource_name = row["campaign_budget.resource_name"]
    op.update.amount_micros = int(round(new * 100)) * 10_000  # Google wants whole cents
    client.copy_from(op.update_mask, _mask("amount_micros"))
    plan.operations.append(op)
    plan.changes.append(
        Change(f"daily budget of campaign '{row['campaign.name']}'", "daily_budget",
               f"{old:.2f} {currency}".strip(), f"{new:.2f} {currency}".strip(), row["campaign_budget.resource_name"],
               object_type="campaign_budget", object_id=str(campaign_id), name=row["campaign.name"])
    )
    if new > old:
        plan.warnings.append("A higher budget means Google may spend more from today on.")
        check_total_budget(ads, cid, login, plan, max_total_daily_budget, budgets={row["campaign_budget.resource_name"]: new})
    return plan


def check_total_budget(ads: Ads, cid: str, login: str | None, plan: Plan, limit: float | None, enable: list[str] = (),
                       budgets: dict[str, float] | None = None) -> None:
    """Critical warning if the daily budgets of all active campaigns together would be above the account's limit.
    enable: campaigns the plan turns on. budgets: budget resource -> new daily amount."""
    if limit is None:
        return
    rows, _ = ads.search(
        cid, "SELECT campaign.id, campaign.status, campaign_budget.resource_name, campaign_budget.amount_micros, "
        "customer.currency_code FROM campaign WHERE campaign.status != 'REMOVED' AND campaign.serving_status != 'ENDED'",
        login_customer_id=login, max_rows=10000)
    # By budget, not by campaign: a shared budget counts once.
    active = {r["campaign_budget.resource_name"]: r for r in rows
              if r["campaign.status"] == "ENABLED" or str(r["campaign.id"]) in enable}
    amounts = {name: (r.get("campaign_budget.amount_micros") or 0) / 1_000_000 for name, r in active.items()}
    uncounted = sum(not amount for amount in amounts.values())
    if uncounted:
        plan.warnings.append(f"{uncounted} active budget(s) have no daily amount (e.g. a total budget for a period) and are not "
                             "part of the check against max_total_daily_budget.")
    total = round(sum({**amounts, **{name: new for name, new in (budgets or {}).items() if name in active}}.values()), 2)
    if total > limit:
        currency = rows[0].get("customer.currency_code") or ""
        plan.critical.append(f"All active campaigns of this account together would have {total:.2f} {currency} per day, above "
                             f"this account's max_total_daily_budget of {limit:.2f}.")


# ---- 5. responsive search ad: final URL, headlines, descriptions -----------


def plan_update_rsa(
    ads: Ads,
    cid: str,
    login: str | None,
    ad_id: str,
    final_url: str | None,
    headlines: list[str] | None,
    descriptions: list[str] | None,
) -> Plan:
    if not re.fullmatch(r"\d+", str(ad_id)):
        raise WriteRefused("ad_id must be a number.")
    if final_url is None and headlines is None and descriptions is None:
        raise WriteRefused("Give at least one of final_url, headlines, descriptions.")
    if final_url is not None and not re.match(r"https?://\S+$", final_url.strip()):
        raise WriteRefused("final_url must start with https:// (or http://).")
    if headlines is not None:
        _check_texts("headlines", headlines, HEADLINE_LIMITS)
    if descriptions is not None:
        _check_texts("descriptions", descriptions, DESCRIPTION_LIMITS)

    rows, _ = ads.search(
        cid,
        "SELECT ad_group_ad.status, ad_group_ad.ad.type, ad_group_ad.ad.final_urls, "
        "ad_group_ad.ad.responsive_search_ad.headlines, ad_group_ad.ad.responsive_search_ad.descriptions, "
        f"ad_group.name, ad_group.status, campaign.name, campaign.status FROM ad_group_ad WHERE ad_group_ad.ad.id = {ad_id}",
        login_customer_id=login,
        max_rows=1,
    )
    if not rows or "REMOVED" in (rows[0]["ad_group_ad.status"], rows[0].get("ad_group.status"), rows[0].get("campaign.status")):
        raise WriteRefused(f"Ad {ad_id} not found, or it, its ad group or its campaign is removed, in account {format_customer_id(cid)}.")
    row = rows[0]
    if row["ad_group_ad.ad.type"] != "RESPONSIVE_SEARCH_AD":
        raise WriteRefused(f"Ad {ad_id} is a {row['ad_group_ad.ad.type']}, not a responsive search ad.")

    client = ads.client(login)
    resource = f"customers/{cid}/ads/{ad_id}"
    label = f"responsive search ad {ad_id} in ad group '{row['ad_group.name']}' (campaign '{row['campaign.name']}')"
    op = client.get_type("AdOperation")
    op.update.resource_name = resource
    paths: list[str] = []
    plan = Plan("AdService", "mutate_ads")

    if final_url is not None:
        old_urls = list(row["ad_group_ad.ad.final_urls"] or [])
        if old_urls != [final_url.strip()]:
            op.update.final_urls.append(final_url.strip())
            paths.append("final_urls")
            plan.changes.append(Change(label, "final_url", old_urls, [final_url.strip()], resource))

    for name, new_texts in (("headlines", headlines), ("descriptions", descriptions)):
        if new_texts is None:
            continue
        old_assets = row[f"ad_group_ad.ad.responsive_search_ad.{name}"] or []
        pins = {a["text"]: a.get("pinned_field") for a in old_assets if a.get("pinned_field") not in (None, "UNSPECIFIED")}
        new_texts = [t.strip() for t in new_texts]
        old_view = [_asset_text(a) for a in old_assets]
        new_view = [t + (f" [pinned {pins[t]}]" if t in pins else "") for t in new_texts]
        if old_view == new_view:
            continue
        dropped = [t for t in pins if t not in new_texts]
        if dropped:
            plan.warnings.append(f"Pinned {name} removed: {_quote(dropped)}.")
        target = getattr(op.update.responsive_search_ad, name)
        for text in new_texts:
            asset = client.get_type("AdTextAsset")
            asset.text = text
            if text in pins:
                asset.pinned_field = client.enums.ServedAssetFieldTypeEnum[pins[text]]
            target.append(asset)
        paths.append(f"responsive_search_ad.{name}")
        plan.changes.append(Change(label, name, old_view, new_view, resource))

    if paths:
        client.copy_from(op.update_mask, _mask(*paths))
        plan.operations.append(op)
        plan.warnings.append("Google reviews the edited ad again before it shows with the new content.")
    return plan


def _asset_text(asset: dict) -> str:
    pin = asset.get("pinned_field")
    return asset["text"] + (f" [pinned {pin}]" if pin not in (None, "UNSPECIFIED") else "")


def _check_texts(name: str, texts: list[str], limits: tuple[int, int, int]) -> None:
    low, high, chars = limits
    if not low <= len(texts) <= high:
        raise WriteRefused(f"{name}: give between {low} and {high} texts (got {len(texts)}). The list replaces all current {name}.")
    for t in texts:
        # Texts with {KeyWord:...} or other insertions are checked by Google itself.
        if "{" not in t and len(t.strip()) > chars:
            raise WriteRefused(f"{name}: '{t}' has {len(t.strip())} characters, the limit is {chars}.")
        if not t.strip():
            raise WriteRefused(f"{name}: empty text.")
    if len({t.strip().lower() for t in texts}) != len(texts):
        raise WriteRefused(f"{name}: duplicate texts.")
