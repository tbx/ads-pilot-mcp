# Copyright (C) 2026 Tobias Leingruber
# SPDX-License-Identifier: AGPL-3.0-only
"""Offline tests for the approval by click (approval.py)."""

import asyncio
import json

import pytest
from fastmcp import Client
from fastmcp.client.elicitation import ElicitResult
from test_access import CLIENT_A, unlock
from test_limits import Account, make_server

from ads_pilot_mcp.access import FileGrants
from ads_pilot_mcp.approval import MAX_MESSAGE, _question
from ads_pilot_mcp.config import ConfigError, profile_from_dict
from ads_pilot_mcp.writes import Change, Plan

RAISE = {"customer_id": CLIENT_A, "campaign_id": "1", "daily_amount": 55}


class User:
    """Someone in front of an app that can ask. answer: (action, content)"""

    def __init__(self, *answer):
        self.answer = answer
        self.asked = []

    def call(self, server, tool, **args):
        async def handler(message, response_type, params, context):
            self.asked.append(params)
            action, *content = self.answer
            return ElicitResult(action=action, content=content[0] if content else {} if action == "accept" else None)

        async def run():
            async with Client(server, elicitation_handler=handler) as client:
                return json.loads((await client.call_tool(tool, args)).content[0].text)
        return asyncio.run(run())

    def change(self, server, tool, **args):
        dry = self.call(server, tool, **args)
        return self.call(server, tool, **args, confirm=True, confirm_token=dry["confirm_token"])


@pytest.fixture
def account():
    return Account()


@pytest.fixture
def grants(tmp_path):
    return FileGrants(tmp_path / "agency.access.json")


@pytest.fixture
def server(account, grants, tmp_path):
    server = make_server(account, grants, tmp_path)
    unlock(server, CLIENT_A)
    return server


def test_a_click_makes_the_change_and_is_logged(server, account):
    user = User("accept")
    assert "only their click" in user.call(server, "set_campaign_budget", **RAISE)["next_step"]
    assert user.asked == []  # the dry run asks nothing
    assert user.change(server, "set_campaign_budget", **RAISE)["mode"] == "executed"
    assert account.campaigns[1][2] == 55
    [question] = user.asked
    assert "'Bakery' (111-222-3333)" in question.message and "from 40.00 EUR to 55.00 EUR" in question.message
    assert user.call(server, "recent_changes")["changes"][0]["approved_by"] == "click"


@pytest.mark.parametrize("answer, says", [("decline", "declined"), ("cancel", "not answered in time")])
def test_without_a_click_nothing_happens(server, account, answer, says):
    out = User(answer).change(server, "set_campaign_budget", **RAISE)
    assert out["mode"] == "not_approved" and says in out["message"]
    assert account.campaigns[1][2] == 40


def test_critical_warnings_need_a_tick(server, account):
    args = {**RAISE, "daily_amount": 100, "confirm_critical": True}  # the argument alone is not enough
    user = User("accept", {"accept_warnings": False})
    assert "did not tick" in user.change(server, "set_campaign_budget", **args)["message"]
    assert "WARNING: " in user.asked[0].message and account.campaigns[1][2] == 40
    assert User("accept", {"accept_warnings": True}).change(server, "set_campaign_budget", **args)["mode"] == "executed"


def test_unlocking_and_limits_need_a_click_too(account, grants, tmp_path):
    server = make_server(account, grants, tmp_path)
    assert User("decline").change(server, "unlock_account", customer_id=CLIENT_A)["mode"] == "not_approved"
    assert grants.read() == {}
    assert User("accept").change(server, "unlock_account", customer_id=CLIENT_A)["mode"] == "executed"
    limit = {"customer_id": CLIENT_A, "max_daily_budget": 80}
    assert User("cancel").change(server, "set_account_limits", **limit)["mode"] == "not_approved"
    assert User("accept").change(server, "set_account_limits", **limit)["limits"]["max_daily_budget"] == 80


def test_tools_for_scheduled_tasks_ask_in_the_chat(account, grants, tmp_path):
    server = make_server(account, grants, tmp_path, approve_in_chat=("set_campaign_budget",))
    unlock(server, CLIENT_A)
    nobody = User("cancel")
    assert "explicitly approves" in nobody.call(server, "set_campaign_budget", **RAISE)["next_step"]
    assert nobody.change(server, "set_campaign_budget", **RAISE)["mode"] == "executed"
    assert nobody.asked == []
    pause = {"customer_id": CLIENT_A, "object_type": "campaign", "ids": ["1"], "status": "PAUSED"}
    assert nobody.change(server, "set_status", **pause)["mode"] == "not_approved"


def test_the_setting_is_a_list():
    assert profile_from_dict("x", {"approve_in_chat": ["set_status"]}, "x.yaml").approve_in_chat == ("set_status",)
    with pytest.raises(ConfigError, match="approve_in_chat"):
        profile_from_dict("x", {"approve_in_chat": "set_status"}, "x.yaml")


def test_a_long_list_says_what_is_missing():
    plan = Plan("", "", changes=[Change(f"keyword {i} {'x' * 80}", "status", "ENABLED", "PAUSED", "r") for i in range(50)])
    text = _question(plan, CLIENT_A, "Bakery")
    assert len(text) < MAX_MESSAGE + 200 and "NOT SHOWN HERE: " in text and "of 50 changes" in text
