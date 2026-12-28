# Copyright (C) 2026 Tobias Leingruber
# SPDX-License-Identifier: AGPL-3.0-only
"""Records what the Python version does, as the yardstick for the TypeScript version.

    PYTHONPATH=worker/test uv run pytest -q -p record --ignore tests/test_web.py

Every tool call of the Python tests ends up in recorded.json: profile, arguments, what Google (the fake
account) was asked and answered, the operations sent, and the result. parity.test.ts replays it.
"""

import dataclasses
import json
import time
from pathlib import Path

import fastmcp
from google.protobuf.json_format import MessageToDict

from ads_pilot_mcp import server as server_module
from ads_pilot_mcp.access import Access
from ads_pilot_mcp.config import log_dir
from ads_pilot_mcp.writes import Writer

OUT = Path(__file__).parent
METHODS = ("search", "mutate", "search_fields", "currency", "account_info", "suggest_geo_targets",
           "list_accessible_customer_ids")
servers, calls, asked, current = {}, [], [], {"test": ""}
create_server, call_tool = server_module.create_server, fastmcp.Client.call_tool


def plain(value):
    if dataclasses.is_dataclass(value):
        return {f.name: plain(getattr(value, f.name)) for f in dataclasses.fields(value) if f.name != "auth"}
    if isinstance(value, dict):
        return {str(k): plain(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [plain(v) for v in value]
    if isinstance(value, (set, frozenset)):
        return sorted(value)
    return value


class RecordingAds:
    def __init__(self, ads):
        self._ads = ads

    def __getattr__(self, name):
        inner = getattr(self._ads, name)
        if name not in METHODS:
            return inner

        def method(*args, **kwargs):
            entry = {"method": name}
            if name == "mutate":
                cid, service, rpc, operations, login = [*args, None][:5]
                entry["args"] = [cid, service, rpc, [MessageToDict(type(o).pb(o)) for o in operations], login]
                entry["options"] = kwargs
            else:
                entry["args"] = [*map(plain, args), *(kwargs[k] for k in ("login_customer_id",) if k in kwargs)]
            asked.append(entry)
            try:
                result = inner(*args, **kwargs)
            except Exception as e:
                entry["error"] = str(e)
                raise
            entry["result"] = json.loads(json.dumps(plain(result)))
            return result
        return method


def recording_create_server(profile, ads=None, log_folder=None, access=None, writer=None, auth=None):
    ads = RecordingAds(ads) if ads is not None else server_module.Ads(profile)
    access = access or Access(profile)
    writer = writer or Writer(profile, ads, log_folder or log_dir(), access)
    mcp = create_server(profile, ads, log_folder, access, writer, auth)
    servers[id(mcp)] = (len(servers), profile, access, writer, mcp)
    return mcp


async def recording_call_tool(self, tool, args=None, **kwargs):
    server = getattr(self.transport, "server", None)
    if id(server) not in servers:
        return await call_tool(self, tool, args, **kwargs)
    number, profile, access, writer, _ = servers[id(server)]
    asked.clear()
    entry = {"test": current["test"], "server": number, "profile": plain(profile), "now": time.time(), "tool": tool,
             "args": args or {}, "log": writer.recent_changes(10**6)[::-1]}
    try:
        entry["grants"] = access.grants.read()
    except Exception:
        return await call_tool(self, tool, args, **kwargs)  # a damaged file: does not exist on the server
    calls.append(entry)
    try:
        result = await call_tool(self, tool, args, **kwargs)
        entry["result"] = json.loads(result.content[0].text)
        return result
    except Exception as e:
        entry["error"] = str(e)
        raise
    finally:
        entry["google"] = json.loads(json.dumps(asked))
        entry["logged"] = writer.recent_changes(10**6)[::-1][len(entry["log"]):]


server_module.create_server = recording_create_server
fastmcp.Client.call_tool = recording_call_tool


def pytest_runtest_setup(item):
    current["test"] = item.nodeid.removeprefix("tests/")


def pytest_sessionfinish(session):
    lines = ",\n".join(json.dumps(c, ensure_ascii=False) for c in calls)
    (OUT / "recorded.json").write_text(f"[\n{lines}\n]\n", encoding="utf-8")
