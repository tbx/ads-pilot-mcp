"""Offline tests for unlocking accounts one by one (access.py, unlock_account, lock_account)."""

import asyncio
import json

import pytest
from fastmcp import Client
from fastmcp.exceptions import ToolError
from google.ads.googleads.client import GoogleAdsClient
from google.auth.credentials import AnonymousCredentials

from ads_pilot_mcp.access import Access, FileGrants
from ads_pilot_mcp.ads import Ads, AdsError, MutateResult, explain
from ads_pilot_mcp.config import ConfigError, Profile
from ads_pilot_mcp.server import create_server

MANAGER, CLIENT_A, CLIENT_B = "9998887777", "1112223333", "4445556666"
NAMES = {MANAGER: "Agency", CLIENT_A: "Bakery", CLIENT_B: "Dentist"}
PAUSE = {"object_type": "campaign", "ids": ["555"], "status": "PAUSED"}


class FakeAgency:
    """A manager account with two client accounts."""

    def __init__(self):
        self._client = GoogleAdsClient(credentials=AnonymousCredentials(), version="v26", use_proto_plus=True)
        self.mutations = []
        self.google_refuses = False

    def client(self, login_customer_id=None):
        return self._client

    def account_info(self, customer_id, login_customer_id=None):
        if customer_id not in NAMES:
            return {"name": "", "manager": None, "status": None}
        return {"name": NAMES[customer_id], "manager": customer_id == MANAGER, "status": "ENABLED"}

    def list_accessible_customer_ids(self):
        return [MANAGER]

    def search(self, customer_id, query, login_customer_id=None, max_rows=200):
        if "FROM customer_client" in query:
            return [{"customer_client.id": int(c), "customer_client.descriptive_name": NAMES[c],
                     "customer_client.manager": False} for c in (CLIENT_A, CLIENT_B)], False
        if "FROM customer" in query:
            return [{"customer.descriptive_name": NAMES[customer_id], "customer.manager": customer_id == MANAGER}], False
        return [{"campaign.resource_name": f"customers/{customer_id}/campaigns/555", "campaign.id": 555,
                 "campaign.status": "ENABLED", "campaign.name": "Search", "campaign.advertising_channel_type": "SEARCH"}], False

    def mutate(self, customer_id, service, method, operations, login_customer_id=None, validate_only=True,
               partial_failure=False):
        if self.google_refuses:
            raise AdsError("authorization_error=ACTION_NOT_PERMITTED | " + explain("authorization_error=ACTION_NOT_PERMITTED"))
        self.mutations.append((customer_id, validate_only))
        return MutateResult(results=["r"] * len(operations))


@pytest.fixture
def agency():
    return FakeAgency()


@pytest.fixture
def grants(tmp_path):
    return FileGrants(tmp_path / "agency.access.json")


def make_server(agency, grants, tmp_path, **profile):
    p = Profile("agency", {"client_id": "x"}, login_customer_id=MANAGER, **profile)
    return create_server(p, agency, log_folder=tmp_path, access=Access(p, grants))


@pytest.fixture
def server(agency, grants, tmp_path):
    return make_server(agency, grants, tmp_path)


def call(server, tool, **args):
    async def run():
        async with Client(server) as client:
            return json.loads((await client.call_tool(tool, args)).content[0].text)
    return asyncio.run(run())


def unlock(server, customer_id):
    token = call(server, "unlock_account", customer_id=customer_id)["confirm_token"]
    return call(server, "unlock_account", customer_id=customer_id, confirm=True, confirm_token=token)


def test_every_account_starts_locked(server, agency):
    for cid in (MANAGER, CLIENT_A, CLIENT_B):
        with pytest.raises(ToolError, match="is locked"):
            call(server, "set_status", customer_id=cid, **PAUSE)
    assert agency.mutations == []


def test_unlocking_one_client_leaves_all_others_locked(server, agency):
    dry = call(server, "unlock_account", customer_id=CLIENT_A)
    assert dry["account_name"] == "Bakery" and dry["mode"] == "dry_run"
    with pytest.raises(ToolError, match="is locked"):  # asking alone unlocks nothing
        call(server, "set_status", customer_id=CLIENT_A, **PAUSE)
    call(server, "unlock_account", customer_id=CLIENT_A, confirm=True, confirm_token=dry["confirm_token"])

    out = call(server, "set_status", customer_id=CLIENT_A, **PAUSE)
    assert out["mode"] == "dry_run" and out["account_name"] == "Bakery"
    for cid in (CLIENT_B, MANAGER):
        with pytest.raises(ToolError, match="is locked"):
            call(server, "set_status", customer_id=cid, **PAUSE)
    assert {c for c, _ in agency.mutations} == {CLIENT_A}


def test_manager_account_cannot_be_unlocked(server, grants):
    with pytest.raises(ToolError, match="manager account"):
        call(server, "unlock_account", customer_id=MANAGER)
    with pytest.raises(ToolError, match="stays locked"):  # Google says nothing about it
        call(server, "unlock_account", customer_id="1010101010")
    assert grants.read() == {}


def test_token_of_one_account_does_not_unlock_another(server, grants):
    token = call(server, "unlock_account", customer_id=CLIENT_A)["confirm_token"]
    for wrong in (token, None):
        with pytest.raises(ToolError, match="confirm_token"):
            call(server, "unlock_account", customer_id=CLIENT_B, confirm=True, confirm_token=wrong)
    assert grants.read() == {}


def test_unlock_survives_a_restart_and_is_logged(server, agency, grants, tmp_path):
    unlock(server, CLIENT_A)
    again = make_server(agency, grants, tmp_path)
    assert call(again, "set_status", customer_id=CLIENT_A, **PAUSE)["mode"] == "dry_run"
    assert call(again, "unlock_account", customer_id=CLIENT_A)["mode"] == "no_change"
    entry = json.loads((tmp_path / "changes.jsonl").read_text().splitlines()[-1])
    assert entry["tool"] == "unlock_account" and entry["account_name"] == "Bakery"
    with pytest.raises(ToolError, match="Use lock_account"):
        call(again, "revert_change", change_id=entry["change_id"])


def test_lock_takes_effect_at_once_also_in_other_windows(server, agency, grants, tmp_path):
    unlock(server, CLIENT_A)
    other_window = make_server(agency, grants, tmp_path)
    token = call(server, "set_status", customer_id=CLIENT_A, **PAUSE)["confirm_token"]
    assert call(other_window, "lock_account", customer_id=CLIENT_A)["mode"] == "executed"
    with pytest.raises(ToolError, match="is locked"):
        call(server, "set_status", customer_id=CLIENT_A, **PAUSE, confirm=True, confirm_token=token)
    assert all(validate_only for _, validate_only in agency.mutations)


def test_read_only_in_the_profile_cannot_be_unlocked(agency, grants, tmp_path):
    server = make_server(agency, grants, tmp_path, account_levels={CLIENT_A: "read_only"})
    with pytest.raises(ToolError, match="read_only in the profile"):
        call(server, "unlock_account", customer_id=CLIENT_A)
    grants.set(CLIENT_A, {"unlocked": True})  # not even with an old decision in the file
    with pytest.raises(ToolError, match="read_only in the profile"):
        call(server, "set_status", customer_id=CLIENT_A, **PAUSE)


def test_accounts_in_older_profiles_stay_unlocked(agency, grants, tmp_path):
    server = make_server(agency, grants, tmp_path, allowed_customer_ids=frozenset({CLIENT_A}),
                         account_levels={CLIENT_B: "full"})
    assert call(server, "show_profile")["accounts"] == {"111-222-3333": "full", "444-555-6666": "full"}
    call(server, "lock_account", customer_id=CLIENT_A)  # the chat can still lock them
    assert call(server, "show_profile")["accounts"]["111-222-3333"] == "locked"


def test_manager_listed_in_an_older_profile_does_not_open_clients(agency, grants, tmp_path):
    server = make_server(agency, grants, tmp_path, allowed_customer_ids=frozenset({MANAGER}))
    with pytest.raises(ToolError, match="is locked"):
        call(server, "set_status", customer_id=CLIENT_A, **PAUSE)


def test_list_accounts_shows_access_per_client(server):
    unlock(server, CLIENT_A)
    manager = call(server, "list_accounts")["accounts"][0]
    assert manager["access"] == "locked"
    assert {c["name"]: c["access"] for c in manager["clients"]} == {"Bakery": "full", "Dentist": "locked"}


@pytest.mark.parametrize("content", ["not json", "[]", '{"accounts": {"111-222-3333": {"unlocked": "no"}}}',
                                     '{"accounts": {"*": {"unlocked": true}}}'])
def test_broken_file_locks_everything(agency, grants, tmp_path, content):
    grants.path.write_text(content)
    server = make_server(agency, grants, tmp_path, allowed_customer_ids=frozenset({CLIENT_A}))
    with pytest.raises(ConfigError):
        grants.read()
    for tool, args in (("set_status", PAUSE), ("unlock_account", {}), ("lock_account", {})):
        with pytest.raises(ToolError, match="Cannot read the unlocked accounts"):
            call(server, tool, customer_id=CLIENT_A, **args)
    assert grants.path.read_text() == content  # never overwritten


def test_google_decides_in_an_unlocked_account(server, agency):
    unlock(server, CLIENT_A)
    agency.google_refuses = True
    with pytest.raises(ToolError, match="Google login may not do this"):
        call(server, "set_status", customer_id=CLIENT_A, **PAUSE)


def test_account_info_reads_name_and_manager_flag(monkeypatch):
    ads = Ads(Profile("agency", {"client_id": "x"}))
    row = {"customer.descriptive_name": "Bakery", "customer.manager": False, "customer.status": "ENABLED"}
    monkeypatch.setattr(ads, "search", lambda *a, **k: ([row], False))
    assert ads.account_info(CLIENT_A) == {"name": "Bakery", "manager": False, "status": "ENABLED"}
    monkeypatch.setattr(ads, "search", lambda *a, **k: ([], False))
    assert ads.account_info(CLIENT_B)["manager"] is None
