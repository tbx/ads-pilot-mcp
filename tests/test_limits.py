# Copyright (C) 2026 Tobias Leingruber
# SPDX-License-Identifier: AGPL-3.0-only
"""Offline tests for the own limits of an account (set_account_limits) and the total daily budget."""

import json

import pytest
from fastmcp.exceptions import ToolError
from test_access import CLIENT_A, CLIENT_B, FakeAgency, call, unlock

from ads_pilot_mcp.access import Access, FileGrants
from ads_pilot_mcp.ads import MutateResult
from ads_pilot_mcp.config import ConfigError, Profile
from ads_pilot_mcp.server import create_server

LIMITS = {"max_daily_budget": None, "max_total_daily_budget": None, "max_budget_change_percent": 50.0, "max_target_cpa": None,
          "max_target_change_percent": 30.0, "max_cpc": None}
BUDGET = {"customer_id": CLIENT_A, "campaign_id": "1"}
ENABLE = {"customer_id": CLIENT_A, "object_type": "campaign", "ids": ["3"], "status": "ENABLED"}


class Account(FakeAgency):
    """Campaigns 1 and 2 are active with 40 and 50 per day, 3 is paused with 30, 4 and 5 share an active budget of 10."""

    def __init__(self):
        super().__init__()
        self.campaigns = {1: ("ENABLED", 11, 40), 2: ("ENABLED", 12, 50), 3: ("PAUSED", 13, 30), 4: ("ENABLED", 14, 10),
                          5: ("ENABLED", 14, 10)}
        self.total_queries = 0

    def search(self, customer_id, query, login_customer_id=None, max_rows=200):
        def row(number):
            status, budget, amount = self.campaigns[number]
            return {"campaign.id": number, "campaign.name": f"C{number}", "campaign.status": status,
                    "campaign.resource_name": f"customers/{customer_id}/campaigns/{number}",
                    "campaign.advertising_channel_type": "SEARCH", "customer.currency_code": "EUR",
                    "campaign_budget.resource_name": f"customers/{customer_id}/campaignBudgets/{budget}",
                    "campaign_budget.amount_micros": amount and amount * 1_000_000, "campaign_budget.reference_count": 1}
        if "FROM campaign_budget" in query:
            return [row(1)], False
        if "serving_status" in query:
            self.total_queries += 1
            return [row(n) for n in self.campaigns], False
        if "resource_name IN" in query:
            return [row(n) for n in self.campaigns if f"campaigns/{n}'" in query], False
        return [row(int(query.rsplit("=", 1)[1]))], False

    def mutate(self, customer_id, service, method, operations, login_customer_id=None, validate_only=True, partial_failure=False):
        if not validate_only and service == "CampaignBudgetService":
            status, budget, _ = self.campaigns[1]
            self.campaigns[1] = (status, budget, operations[0].update.amount_micros // 1_000_000)
        return MutateResult(results=["r"] * len(operations))


@pytest.fixture
def account():
    return Account()


@pytest.fixture
def grants(tmp_path):
    return FileGrants(tmp_path / "agency.access.json")


def make_server(account, grants, tmp_path, **profile):
    p = Profile("agency", {"client_id": "x"}, **profile)
    return create_server(p, account, log_folder=tmp_path, access=Access(p, grants))


@pytest.fixture
def server(account, grants, tmp_path):
    server = make_server(account, grants, tmp_path)
    unlock(server, CLIENT_A)
    return server


def confirmed(server, tool, **args):
    dry = call(server, tool, **args)
    return call(server, tool, **args, confirm=True, confirm_token=dry["confirm_token"],
                confirm_critical="critical_warnings" in dry)


def test_unlocking_shows_the_limits_and_asks_for_own_ones(account, grants, tmp_path):
    out = unlock(make_server(account, grants, tmp_path), CLIENT_A)
    assert out["limits"] == LIMITS and "set_account_limits" in out["next_step"]


def test_a_locked_account_gets_no_limits(server, grants):
    with pytest.raises(ToolError, match="is locked"):
        call(server, "set_account_limits", customer_id=CLIENT_B, max_daily_budget=10)
    assert CLIENT_B not in grants.read()


def test_limits_count_only_for_their_account(server, account, grants, tmp_path):
    unlock(server, CLIENT_B)
    dry = call(server, "set_account_limits", customer_id=CLIENT_A, max_daily_budget=45)
    assert dry["mode"] == "dry_run" and dry["account_name"] == "Bakery" and "critical_warnings" not in dry
    assert call(server, "show_profile")["account_limits"] == {}
    confirmed(server, "set_account_limits", customer_id=CLIENT_A, max_daily_budget=45)
    again = make_server(account, grants, tmp_path)  # also after a restart
    assert call(again, "show_profile")["account_limits"] == {"111-222-3333": {"max_daily_budget": 45.0}}
    over = {"campaign_id": "1", "daily_amount": 50}
    assert "max_daily_budget of 45.00" in call(again, "set_campaign_budget", customer_id=CLIENT_A, **over)["critical_warnings"][0]
    assert "critical_warnings" not in call(again, "set_campaign_budget", customer_id=CLIENT_B, **over)
    entry = json.loads((tmp_path / "changes.jsonl").read_text().splitlines()[-1])
    assert (entry["tool"], entry["field"], entry["old"], entry["new"]) == ("set_account_limits", "max_daily_budget", None, 45.0)
    with pytest.raises(ToolError, match="Use set_account_limits"):
        call(again, "revert_change", change_id=entry["change_id"])


def test_own_limit_replaces_the_general_one_and_can_be_removed(account, grants, tmp_path):
    server = make_server(account, grants, tmp_path, max_daily_budget=45, allowed_customer_ids=frozenset({CLIENT_A}))
    out = confirmed(server, "set_account_limits", customer_id=CLIENT_A, max_daily_budget=200)
    assert out["limits"]["max_daily_budget"] == 200
    assert "critical_warnings" not in call(server, "set_campaign_budget", **BUDGET, daily_amount=55)
    out = confirmed(server, "set_account_limits", customer_id=CLIENT_A, remove=["max_daily_budget"])
    assert out["limits"]["max_daily_budget"] == 45 and grants.read()[CLIENT_A].get("limits") is None


def test_loosening_a_limit_needs_the_second_yes(server):
    args = {"customer_id": CLIENT_A, "max_total_daily_budget": 150}
    confirmed(server, "set_account_limits", **args)
    assert call(server, "set_account_limits", **args)["mode"] == "no_change"
    assert "critical_warnings" not in call(server, "set_account_limits", customer_id=CLIENT_A, max_total_daily_budget=100)
    for more in ({"max_total_daily_budget": 151.5}, {"remove": ["max_total_daily_budget"]}):
        dry = call(server, "set_account_limits", customer_id=CLIENT_A, **more)
        assert "loosens" in dry["critical_warnings"][0]
        with pytest.raises(ToolError, match="confirm_critical"):
            call(server, "set_account_limits", customer_id=CLIENT_A, **more, confirm=True, confirm_token=dry["confirm_token"])
    with pytest.raises(ToolError, match="confirm_token"):
        call(server, "set_account_limits", customer_id=CLIENT_A, max_total_daily_budget=50, confirm=True, confirm_token="1.x")
    assert call(server, "show_profile")["account_limits"]["111-222-3333"] == {"max_total_daily_budget": 150.0}


@pytest.mark.parametrize("args, message", [
    ({}, "at least one"), ({"max_cpc": 0}, "greater than 0"), ({"remove": ["budget"]}, "Unknown limit"),
    ({"max_cpc": 1, "remove": ["max_cpc"]}, "either set it or remove it")])
def test_wrong_limits_are_refused(server, args, message):
    with pytest.raises(ToolError, match=message):
        call(server, "set_account_limits", customer_id=CLIENT_A, **args)


def test_total_budget_counts_all_active_campaigns_once(server, account):
    call(server, "set_campaign_budget", **BUDGET, daily_amount=50)
    assert account.total_queries == 0  # without a limit, Google is not asked
    confirmed(server, "set_account_limits", customer_id=CLIENT_A, max_total_daily_budget=110)
    assert "critical_warnings" not in call(server, "set_campaign_budget", **BUDGET, daily_amount=50)  # 50 + 50 + 10
    warning = call(server, "set_campaign_budget", **BUDGET, daily_amount=50.5)["critical_warnings"][0]
    assert "110.50 EUR per day" in warning and "max_total_daily_budget of 110.00" in warning
    # A paused campaign does not count until it is turned on.
    assert "critical_warnings" not in call(server, "set_campaign_budget", customer_id=CLIENT_A, campaign_id="3", daily_amount=40)


def test_lowering_a_budget_never_warns_about_the_total(server):
    confirmed(server, "set_account_limits", customer_id=CLIENT_A, max_total_daily_budget=20)
    assert "critical_warnings" not in call(server, "set_campaign_budget", **BUDGET, daily_amount=30)


def test_enabling_a_campaign_above_the_total_needs_the_second_yes(server):
    confirmed(server, "set_account_limits", customer_id=CLIENT_A, max_total_daily_budget=129)
    dry = call(server, "set_status", **ENABLE)
    assert "130.00 EUR" in dry["critical_warnings"][0]
    with pytest.raises(ToolError, match="confirm_critical"):
        call(server, "set_status", **ENABLE, confirm=True, confirm_token=dry["confirm_token"])
    assert confirmed(server, "set_status", **ENABLE)["mode"] == "executed"
    assert "critical_warnings" not in call(server, "set_status", **{**ENABLE, "ids": ["1"], "status": "PAUSED"})


def test_reverting_to_a_higher_budget_checks_the_total(server, tmp_path):
    confirmed(server, "set_campaign_budget", **BUDGET, daily_amount=30)
    change = json.loads((tmp_path / "changes.jsonl").read_text().splitlines()[-1])["change_id"]
    confirmed(server, "set_account_limits", customer_id=CLIENT_A, max_total_daily_budget=95)
    assert "100.00 EUR" in call(server, "revert_change", change_id=change)["critical_warnings"][0]


def test_budgets_without_a_daily_amount_are_named(server, account):
    account.campaigns[2] = ("ENABLED", 12, None)
    confirmed(server, "set_account_limits", customer_id=CLIENT_A, max_total_daily_budget=500)
    assert any("1 active budget(s) have no daily amount" in w for w in call(server, "set_campaign_budget", **BUDGET, daily_amount=50)["warnings"])


def test_limits_survive_locking(server, grants):
    confirmed(server, "set_account_limits", customer_id=CLIENT_A, max_cpc=2.5)
    call(server, "lock_account", customer_id=CLIENT_A)
    unlock(server, CLIENT_A)
    assert grants.read()[CLIENT_A]["limits"] == {"max_cpc": 2.5}


@pytest.mark.parametrize("limits", [{"max_cpc": -1}, {"max_cpc": True}, {"max_cpc": "2"}, {"budget": 5}])
def test_a_wrong_limit_in_the_file_stops_all_changes(server, grants, limits):
    grants.set(CLIENT_A, {"unlocked": True, "limits": limits})
    with pytest.raises(ConfigError):
        grants.read()
    with pytest.raises(ToolError, match="Cannot read the unlocked accounts"):
        call(server, "set_campaign_budget", **BUDGET, daily_amount=50)
