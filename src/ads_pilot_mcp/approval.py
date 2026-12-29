# Copyright (C) 2026 Tobias Leingruber
# SPDX-License-Identifier: AGPL-3.0-only
"""Approval by click. Where the app can show a question (MCP elicitation), ads-pilot asks the user itself before a
change runs. The answer comes from the app, next to the tool's arguments and not in them, so the model cannot give it.
https://modelcontextprotocol.io/specification/2026-07-28/client/elicitation

Apps that cannot ask, and the tools listed in approve_in_chat, work as before: the user says yes in the chat.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import re
import time
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

from fastmcp.server.dependencies import get_context
from mcp_types import ElicitRequest, ElicitRequestFormParams, InputRequiredResult

from .config import format_customer_id

if TYPE_CHECKING:
    from .writes import Change, Plan

FIRST_VERSION = "2026-07-28"  # older protocol versions ask in another way, which Claude does not show reliably
ANSWER_SECONDS = 10 * 60  # how long an answer counts. Claude waits up to about 4 minutes.
MAX_MESSAGE = 3500  # Claude shows up to 4000 characters, as one paragraph
KEY = "approval"

NEXT_STEP_CLICK = (
    "Show these changes to the user in a clear list, with the account name and any critical_warnings first. Then, without "
    "waiting for an answer, call this tool again with exactly the same arguments plus confirm=true and this confirm_token. "
    "ads-pilot then asks the user itself, and only their click makes the change. Do not ask for a yes in the chat as well."
)


@dataclass
class Click:
    """What the app sent along with this call. Only there if the app can ask."""

    action: str | None = None
    content: dict[str, Any] | None = None
    state: str | None = None


class ClickNeeded(Exception):
    """The user has to be asked. result is the answer to the call; the app then repeats it with the user's answer."""

    def __init__(self, result: InputRequiredResult):
        super().__init__("The user has to approve this change.")
        self.result = result


class ClickInvalid(Exception):
    """The answer does not belong to this change, or came too late."""


def current_click() -> Click | None:
    """The answer in the current call. None if the app cannot ask the user."""
    context = get_context()
    request = context.request_context
    if request is None or str(request.protocol_version or "") < FIRST_VERSION:
        return None
    able = getattr(context.session.client_capabilities, "elicitation", None)
    # An empty "elicitation" means forms; one with only "url" cannot show ours.
    can_ask = able is not None and (able.form is not None or able.url is None)
    responses = context.input_responses
    if not can_ask and responses is None:
        return None
    answer = (responses or {}).get(KEY)
    return Click(getattr(answer, "action", None), getattr(answer, "content", None), context.request_state)


def ask_for_click(click: Click, plan: Plan, customer_id: str, name: str, token: str, secret: bytes) -> dict[str, Any] | None:
    """Ask the user, or read their answer. Returns None if they approved, otherwise what to tell Claude.
    token: the checked confirm_token. It stands for account, tool, person and exactly these changes."""
    now = int(time.time())
    if click.action is None or click.state is None:
        params = ElicitRequestFormParams(message=_question(plan, customer_id, name), requested_schema=_form(plan))
        raise ClickNeeded(InputRequiredResult(input_requests={KEY: ElicitRequest(params=params)},
                                              request_state=_sign(token, secret, now)))
    stamp = re.match(r"(\d+)\.", click.state)
    asked = int(stamp[1]) if stamp else 0
    if not hmac.compare_digest(click.state.encode(), _sign(token, secret, asked).encode()):
        raise ClickInvalid("Nothing was changed. This approval belongs to another change. Run the dry run again.")
    if now - asked > ANSWER_SECONDS:
        raise ClickInvalid("Nothing was changed. The approval came too late. Run the dry run again.")

    if click.action == "accept":
        if not plan.critical or (click.content or {}).get("accept_warnings") is True:
            return None
        message = ("Nothing was changed. The user approved, but did not tick the box for the critical warnings. Tell them, "
                   "and ask whether they want to see the question again.")
    elif click.action == "decline":
        message = "Nothing was changed. The user declined. Do not try again unless they ask for it."
    else:
        message = ("Nothing was changed. The question was closed or not answered in time. Tell the user, and call this again "
                   "only when they say they are ready. In a scheduled task nobody can answer: the user can list this tool "
                   "under approve_in_chat in the settings.")
    return {"mode": "not_approved", "message": message}


def _sign(token: str, secret: bytes, asked: int) -> str:
    return f"{asked}.{hmac.new(secret, json.dumps(['click', token, asked]).encode(), hashlib.sha256).hexdigest()}"


def _form(plan: Plan) -> dict[str, Any]:
    box = {"type": "boolean", "title": "I have read the warnings and want this anyway", "default": False}
    return {"type": "object", "properties": {"accept_warnings": box} if plan.critical else {}}


def _question(plan: Plan, customer_id: str, name: str) -> str:
    def value(v: Any) -> str:
        return "none" if v in (None, "") else v if isinstance(v, str) else json.dumps(v, ensure_ascii=False, default=str)

    def line(change: Change) -> str:
        return f"{change.object}: {change.field} from {value(change.old)} to {value(change.new)}"

    count = len(plan.changes)
    message = f"Make {'this change' if count == 1 else f'these {count} changes'} in account '{name}' ({format_customer_id(customer_id)})? "
    if plan.critical:
        message += f"WARNING: {' '.join(plan.critical)} "
    for i, change in enumerate(plan.changes):
        part = f"{f'({i + 1}) ' if count > 1 else ''}{line(change)}. "
        if len(message) + len(part) > MAX_MESSAGE:
            message = (f"{message[:MAX_MESSAGE]}... NOT SHOWN HERE: {count - i} of {count} changes. Compare them in the chat, "
                       "or decline and ask for smaller steps.")
            break
        message += part
    return " ".join(message.split())
