"""Offline tests for the server: sign-in, allowed users, separation of users, encrypted storage.
Google is replaced by fakes, no network."""

import base64
import hashlib
import json
import re
import threading
import time
from contextlib import asynccontextmanager
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.parse import parse_qs, urlparse

import pytest
from fastmcp.server.auth import AccessToken
from google.ads.googleads.client import GoogleAdsClient
from starlette.testclient import TestClient

from ads_pilot_mcp import web
from ads_pilot_mcp.ads import AdsError
from ads_pilot_mcp.config import ConfigError
from ads_pilot_mcp.store import HttpBackend, Sealer, SqliteBackend, StoredChangeLog, StoreError
from test_writes import FakeAccount

URL = "https://ads.example.com"
CALLBACK = "https://claude.ai/api/mcp/auth_callback"
ENV = {
    "ADS_PILOT_PUBLIC_URL": URL,
    "ADS_PILOT_GOOGLE_CLIENT_ID": "id.apps.googleusercontent.com",
    "ADS_PILOT_GOOGLE_CLIENT_SECRET": "google-secret",
    "ADS_PILOT_SECRET": "s" * 40,
    "ADS_PILOT_ALLOWED_USERS": "Ann@example.com, bob@example.com",
    "ADS_PILOT_SETTINGS": 'default_customer_id: "123-456-7890"\nallowed_customer_ids: ["123-456-7890"]\n',
}


def settings(**changes):
    return web.Settings.from_env({**ENV, **changes})


# ---- settings ---------------------------------------------------------------


@pytest.mark.parametrize("name,value,message", [
    ("ADS_PILOT_SECRET", "", "not set"),
    ("ADS_PILOT_SECRET", "short", "at least 32"),
    ("ADS_PILOT_ALLOWED_USERS", "", "not set"),
    ("ADS_PILOT_ALLOWED_USERS", "*@example.com", "full email"),
    ("ADS_PILOT_ALLOWED_USERS", "@example.com", "full email"),
    ("ADS_PILOT_PUBLIC_URL", "http://ads.example.com", "https"),
    ("ADS_PILOT_PUBLIC_URL", "https://ads.example.com/x?y=1", "must look like"),
    ("ADS_PILOT_SETTINGS", "auth: {client_id: x}", "must not contain 'auth'"),
    ("ADS_PILOT_SETTINGS", "max_daily_budget: lots", "must be a number"),
])
def test_unsafe_settings_stop_the_start(name, value, message):
    with pytest.raises(ConfigError, match=message):
        settings(**{name: value})


def test_secrets_are_not_printed():
    assert "google-secret" not in repr(settings()) and "s" * 40 not in repr(settings())


# ---- the whole sign-in, as Claude does it -------------------------------------


GOOGLE_USERS = {
    "ann": {"sub": "1", "email": "ann@example.com", "email_verified": "true"},
    "bob": {"sub": "2", "email": "bob@example.com", "email_verified": "true"},
    "eve": {"sub": "3", "email": "eve@example.com", "email_verified": "true"},
    "unverified": {"sub": "4", "email": "ann@example.com", "email_verified": "false"},
}


class WithoutPrefix:
    """What the Cloudflare Worker does for customers at /c/name: remove the prefix, except for /.well-known/."""

    def __init__(self, app, prefix):
        self.app, self.prefix = app, prefix

    async def __call__(self, scope, receive, send):
        if self.prefix and scope["type"] == "http" and not scope["path"].startswith("/.well-known/"):
            assert scope["path"].startswith(self.prefix + "/"), scope["path"]
            path = scope["path"].removeprefix(self.prefix)
            scope = {**scope, "path": path, "raw_path": path.encode()}
        await self.app(scope, receive, send)


class Server:
    def __init__(self, tmp_path, monkeypatch, **env):
        self.path = tmp_path / "state.db"
        self.google_calls = []
        self.accounts = {}
        monkeypatch.setattr(web, "GoogleSignIn", self._sign_in_class())
        self.settings = settings(**env)
        self.start()

    def start(self):
        """Also used to simulate a restart: only the storage survives."""
        ads = web.PerUser(lambda user: self.accounts.setdefault(user, FakeAccount()))
        app = web.create_app(self.settings, SqliteBackend(self.path), ads=ads)
        self.prefix = urlparse(self.settings.public_url).path
        self.http = TestClient(WithoutPrefix(app, self.prefix), base_url=URL)
        self.http.__enter__()

    def _sign_in_class(server):
        class FakeGoogleSignIn(web.GoogleSignIn):
            def __init__(self, *args):
                super().__init__(*args)
                self._token_validator.verify_token = self._fake_verify

            async def _fake_verify(self, token):
                user = GOOGLE_USERS.get(token.removeprefix("google-access-"))
                return user and AccessToken(token=token, client_id=user["sub"], subject=user["sub"], scopes=web.SCOPES,
                                            expires_at=int(time.time()) + 3600, claims=user)

            @asynccontextmanager
            async def _upstream_oauth_client(self):
                class Google:
                    async def fetch_token(self, url, code, **kwargs):
                        server.google_calls.append((url, kwargs))
                        return {"access_token": f"google-access-{code}", "refresh_token": f"google-refresh-{code}",
                                "expires_in": 3600, "scope": " ".join(web.SCOPES)}
                yield Google()
        return FakeGoogleSignIn

    def sign_in(self, user, callback=CALLBACK):
        """Register, authorize, consent, Google, token. Returns the token response."""
        client = self.http.post(self.prefix + "/register", json={"client_name": "Claude", "redirect_uris": [callback],
                                                   "token_endpoint_auth_method": "none"})
        if client.status_code != 201:
            return client
        client_id = client.json()["client_id"]
        verifier = "v" * 64
        challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
        r = self.http.get(self.prefix + "/authorize", params={
            "response_type": "code", "client_id": client_id, "redirect_uri": callback, "state": "st",
            "code_challenge": challenge, "code_challenge_method": "S256", "resource": f"{self.settings.public_url}/mcp"}, follow_redirects=False)
        consent = self.http.get(r.headers["location"])
        form = dict(re.findall(r'name="(\w+)" value="([^"]*)"', consent.text))
        r = self.http.post(self.prefix + "/consent", data={**form, "action": "approve"}, follow_redirects=False)
        google = urlparse(r.headers["location"])
        assert google.netloc == "accounts.google.com"
        asked = parse_qs(google.query)
        assert web.ADWORDS_SCOPE in asked["scope"][0] and asked["access_type"] == ["offline"]
        assert asked["redirect_uri"] == [f"{self.settings.public_url}/auth/callback"]
        r = self.http.get(self.prefix + "/auth/callback", params={"code": user, "state": asked["state"][0]}, follow_redirects=False)
        back = urlparse(r.headers["location"])
        assert back.geturl().startswith(callback)
        return self.http.post(self.prefix + "/token", data={"grant_type": "authorization_code", "code": parse_qs(back.query)["code"][0],
                                              "redirect_uri": callback, "client_id": client_id, "code_verifier": verifier})

    def call(self, token, tool, **arguments):
        r = self.http.post(self.prefix + "/mcp", headers={"authorization": f"Bearer {token}", "accept": "application/json, text/event-stream"},
                           json={"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                                 "params": {"name": tool, "arguments": arguments}})
        assert r.status_code == 200, r.text
        result = r.json()["result"]
        return result["content"][0]["text"] if result.get("isError") else result["structuredContent"]


@pytest.fixture
def server(tmp_path, monkeypatch):
    s = Server(tmp_path, monkeypatch)
    yield s
    s.http.__exit__(None, None, None)


PAUSE = dict(object_type="keyword", ids=["111~222"], status="PAUSED")


def test_without_sign_in_claude_is_sent_to_the_sign_in(server):
    r = server.http.post("/mcp", json={"jsonrpc": "2.0", "id": 1, "method": "tools/list"})
    assert r.status_code == 401
    metadata_url = re.search(r'resource_metadata="([^"]+)"', r.headers["www-authenticate"]).group(1)
    metadata = server.http.get(metadata_url).json()
    assert metadata["resource"] == f"{URL}/mcp"
    issuer = server.http.get("/.well-known/oauth-authorization-server").json()
    assert issuer["code_challenge_methods_supported"] == ["S256"] and issuer["registration_endpoint"]
    assert issuer["client_id_metadata_document_supported"] is True
    assert "none" in issuer["token_endpoint_auth_methods_supported"]


def test_customer_below_a_path(tmp_path, monkeypatch):
    """https://ads.example.com/c/acme: discovery as Claude does it, then the complete sign-in."""
    base = f"{URL}/c/acme"
    s = Server(tmp_path, monkeypatch, ADS_PILOT_PUBLIC_URL=base)
    r = s.http.post("/c/acme/mcp", json={})
    metadata = s.http.get(re.search(r'resource_metadata="([^"]+)"', r.headers["www-authenticate"]).group(1)).json()
    assert metadata["resource"] == f"{base}/mcp"
    issuer = metadata["authorization_servers"][0].rstrip("/")
    assert issuer == base
    found = s.http.get("/.well-known/oauth-authorization-server/c/acme").json()
    assert found["issuer"].rstrip("/") == issuer and found["token_endpoint"] == f"{base}/token"
    token = s.sign_in("ann").json()["access_token"]
    assert s.call(token, "show_profile")["profile"] == "server"


def test_change_with_sign_in_survives_a_restart(server):
    token = server.sign_in("ann").json()["access_token"]
    assert "google" not in token
    dry = server.call(token, "set_status", **PAUSE)
    assert dry["mode"] == "dry_run"
    server.start()  # the container slept in between
    done = server.call(token, "set_status", **PAUSE, confirm=True, confirm_token=dry["confirm_token"])
    assert done["mode"] == "executed"
    server.start()
    change = server.call(token, "recent_changes")["changes"][0]
    assert change["user"] == "ann@example.com" and change["new"] == "PAUSED"
    assert change["change_id"] == done["changes"][0]["change_id"]


def test_users_are_separate(server):
    ann, bob = (server.sign_in(u).json()["access_token"] for u in ("ann", "bob"))
    dry = server.call(ann, "set_status", **PAUSE)
    assert "not matching" in server.call(bob, "set_status", **PAUSE, confirm=True, confirm_token=dry["confirm_token"])
    assert set(server.accounts) == {"1", "2"}
    assert all(validate_only for validate_only, *_ in server.accounts["1"].mutations + server.accounts["2"].mutations)


def test_everyone_unlocks_accounts_for_themselves(server):
    server.settings = settings(ADS_PILOT_SETTINGS='default_customer_id: "123-456-7890"')
    server.start()
    ann, bob = (server.sign_in(u).json()["access_token"] for u in ("ann", "bob"))
    assert "locked" in server.call(ann, "set_status", **PAUSE)
    ask = server.call(ann, "unlock_account", customer_id="123-456-7890")
    done = server.call(ann, "unlock_account", customer_id="123-456-7890", confirm=True, confirm_token=ask["confirm_token"])
    assert done["mode"] == "executed"
    server.start()
    assert server.call(ann, "set_status", **PAUSE)["mode"] == "dry_run"
    assert "locked" in server.call(bob, "set_status", **PAUSE)


@pytest.mark.parametrize("user", ["eve", "unverified", "nobody"])
def test_strangers_get_no_token_and_leave_no_trace(server, user):
    r = server.sign_in(user)
    assert r.status_code in (400, 401) and r.json()["error"] == "invalid_grant"
    rows = SqliteBackend(server.path)._db.execute("SELECT collection FROM kv").fetchall()
    assert not {c for (c,) in rows} & {"mcp-upstream-tokens", "mcp-refresh-tokens", "mcp-authorization-codes"}


def test_removed_user_is_out_at_once(server):
    token = server.sign_in("bob").json()["access_token"]
    server.call(token, "show_profile")
    server.settings = settings(ADS_PILOT_ALLOWED_USERS="ann@example.com")
    server.start()
    r = server.http.post("/mcp", headers={"authorization": f"Bearer {token}"}, json={})
    assert r.status_code == 401


def test_only_claude_may_receive_a_sign_in(server):
    assert server.sign_in("ann", callback="http://localhost:3118/callback").status_code == 200
    for bad in ("https://evil.example/cb", "https://claude.ai.evil.example/api/mcp/auth_callback"):
        assert server.sign_in("ann", callback=bad).status_code == 400


def test_storage_holds_nothing_readable(server):
    token = server.sign_in("ann").json()["access_token"]
    dry = server.call(token, "set_status", **PAUSE)
    server.call(token, "set_status", **PAUSE, confirm=True, confirm_token=dry["confirm_token"])
    raw = b"".join(f.read_bytes() for f in server.path.parent.glob("state.db*"))
    for secret in (b"google-refresh", b"google-access", b"ann@example.com", b"espresso"):
        assert secret not in raw


def test_google_ads_gets_the_token_of_the_person_asking(monkeypatch):
    ads = web.PerUser(lambda user: web.SignedInAds(settings().profile))
    current = {}
    monkeypatch.setattr(web, "get_access_token", lambda: current.get("token"))
    with pytest.raises(AdsError, match="Not signed in"):
        ads.client()
    for sub, token in (("1", "A"), ("2", "B"), ("1", "A2")):
        current["token"] = AccessToken(token=token, client_id=sub, subject=sub, scopes=[])
        client = ads.client("9998887777")
        assert isinstance(client, GoogleAdsClient)
        assert client.credentials.token == token and client.login_customer_id == "9998887777"


# ---- storage --------------------------------------------------------------------


@pytest.fixture(params=["sqlite", "http"])
def backend(request, tmp_path):
    local = SqliteBackend(tmp_path / "x.db")
    if request.param == "sqlite":
        yield local
        return

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            args = json.loads(self.rfile.read(int(self.headers["content-length"])))
            op = args.pop("op")
            if op == "log_find":
                args = {"entry_id": args["id"]}
            body = json.dumps({"result": getattr(local, op)(**args)}).encode()
            self.send_response(200)
            self.send_header("content-length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *args):
            pass

    http = HTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=http.serve_forever, daemon=True).start()
    yield HttpBackend(f"http://127.0.0.1:{http.server_port}/")
    http.shutdown()


def test_backends_behave_the_same(backend):
    backend.put("a", "k", "1", None)
    backend.put("a", "k", "2", None)
    backend.put("a", "old", "x", time.time() - 1)
    assert backend.get("a", "k") == "2" and backend.get("b", "k") is None and backend.get("a", "old") is None
    assert backend.delete("a", "k") is True and backend.delete("a", "k") is False
    log = StoredChangeLog(backend, Sealer("secret"))
    log.append([{"change_id": "1", "new": "ä"}, {"change_id": "2"}])
    assert [e["change_id"] for e in log.recent(5)] == ["2", "1"] and len(log.recent(1)) == 1
    assert log.find("1")["new"] == "ä" and log.find("3") is None
    with pytest.raises(StoreError, match="cannot be decrypted"):
        StoredChangeLog(backend, Sealer("other")).find("1")


def test_failed_log_says_the_change_is_live():
    log = StoredChangeLog(HttpBackend("http://127.0.0.1:9/", timeout=1), Sealer("secret"))
    with pytest.raises(StoreError, match="ARE LIVE"):
        log.append([{"change_id": "1"}])
