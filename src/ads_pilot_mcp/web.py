# Copyright (C) 2026 Tobias Leingruber
# SPDX-License-Identifier: AGPL-3.0-only
"""ads-pilot as a server: reachable over HTTPS, everyone signs in with their own Google account.

    uv run ads-pilot-serve        (settings come from environment variables, see docs/server.md)

The same tools and guardrails as the local version. What is different:
- No profile file with a refresh token. Claude opens Google's sign-in, and every call to Google Ads
  uses the token of the person who is signed in. Nobody can do more than their own Google Ads access.
- Only the email addresses in ADS_PILOT_ALLOWED_USERS get in.
- Sign-ins, unlocked accounts and the change log are stored encrypted (store.py).

One process serves one team with one Google Cloud project. Several customers means several
processes with separate storage and separate keys. On Cloudflare, worker/ does this without Python.
"""

from __future__ import annotations

import logging
import os
import re
import sys
import threading
from collections import OrderedDict
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import urlparse

import yaml
from fastmcp.server.auth import AccessToken
from fastmcp.server.auth.providers.google import GoogleProvider
from fastmcp.server.dependencies import get_access_token
from google.ads.googleads.client import GoogleAdsClient
from google.oauth2.credentials import Credentials
from mcp.server.auth.provider import TokenError
from starlette.requests import Request
from starlette.responses import PlainTextResponse

from .access import Access
from .ads import API_VERSION, Ads, AdsError
from .config import ConfigError, Profile, profile_from_dict
from .server import create_server
from .store import Backend, Sealer, SignInStore, StoredChangeLog, StoredGrants, StoreError, derive_key, open_backend
from .writes import Writer

log = logging.getLogger("ads_pilot")

ADWORDS_SCOPE = "https://www.googleapis.com/auth/adwords"
SCOPES = ["openid", "https://www.googleapis.com/auth/userinfo.email", ADWORDS_SCOPE]
MIN_SECRET_LENGTH = 32
MAX_USERS_IN_MEMORY = 100

# Where a finished sign-in may be sent: Claude (web, desktop, mobile) and Claude Code on the same computer.
CLAUDE_CALLBACKS = [
    "https://claude.ai/api/mcp/auth_callback",
    "https://claude.com/api/mcp/auth_callback",
    "http://localhost:*/callback",
    "http://127.0.0.1:*/callback",
]


# ---- settings ---------------------------------------------------------------


@dataclass(frozen=True)
class Settings:
    public_url: str
    google_client_id: str
    google_client_secret: str = field(repr=False)
    secret: str = field(repr=False)
    allowed_users: frozenset[str]
    storage: str
    profile: Profile
    port: int = 8080

    @classmethod
    def from_env(cls, env: Mapping[str, str] = os.environ) -> Settings:
        def need(name: str) -> str:
            value = env.get(name, "").strip()
            if not value:
                raise ConfigError(f"Environment variable {name} is not set. See docs/server.md.")
            return value

        url = need("ADS_PILOT_PUBLIC_URL").rstrip("/")
        parts = urlparse(url)
        local = parts.hostname in ("localhost", "127.0.0.1")
        path_ok = re.fullmatch(r"(/[a-z0-9-]+)*", parts.path) and not parts.query and not parts.fragment
        if not parts.hostname or not path_ok or not (parts.scheme == "https" or (parts.scheme == "http" and local)):
            raise ConfigError("ADS_PILOT_PUBLIC_URL must look like https://ads.example.com or "
                              "https://ads.example.com/c/name (https, no / at the end).")

        secret = need("ADS_PILOT_SECRET")
        if len(secret) < MIN_SECRET_LENGTH:
            raise ConfigError(f"ADS_PILOT_SECRET needs at least {MIN_SECRET_LENGTH} random characters, "
                              "e.g. from: openssl rand -hex 32")

        users = frozenset(u.strip().lower() for u in need("ADS_PILOT_ALLOWED_USERS").split(",") if u.strip())
        bad = sorted(u for u in users if "@" not in u.strip("@") or "*" in u)
        if bad or not users:
            raise ConfigError("ADS_PILOT_ALLOWED_USERS must list full email addresses, separated by commas"
                              + (f". Not valid: {', '.join(bad)}" if bad else "."))

        try:
            options = yaml.safe_load(env.get("ADS_PILOT_SETTINGS") or "") or {}
        except yaml.YAMLError as e:
            raise ConfigError(f"ADS_PILOT_SETTINGS is not valid YAML: {e}") from e
        if not isinstance(options, dict):
            raise ConfigError("ADS_PILOT_SETTINGS must hold the same options as a profile file, e.g. max_daily_budget: 100")
        if options.get("auth"):
            raise ConfigError("ADS_PILOT_SETTINGS must not contain 'auth': on a server everyone signs in with Google.")

        try:
            port = int(env.get("PORT") or 8080)
        except ValueError:
            raise ConfigError("PORT must be a number.") from None
        return cls(
            public_url=url,
            google_client_id=need("ADS_PILOT_GOOGLE_CLIENT_ID"),
            google_client_secret=need("ADS_PILOT_GOOGLE_CLIENT_SECRET"),
            secret=secret,
            allowed_users=users,
            storage=env.get("ADS_PILOT_STORAGE") or "data/ads-pilot.db",
            profile=profile_from_dict(env.get("ADS_PILOT_NAME") or "server", options, "ADS_PILOT_SETTINGS"),
            port=port,
        )


# ---- signing in ---------------------------------------------------------------


class GoogleSignIn(GoogleProvider):
    """Google sign-in for Claude, limited to the allowed email addresses."""

    def __init__(self, settings: Settings, storage: SignInStore):
        super().__init__(
            client_id=settings.google_client_id,
            client_secret=settings.google_client_secret,
            base_url=settings.public_url,
            required_scopes=SCOPES,
            allowed_client_redirect_uris=CLAUDE_CALLBACKS,
            client_storage=storage,
            jwt_signing_key=derive_key(settings.secret, "tokens"),
            cache_ttl_seconds=300,  # ask Google at most every 5 minutes whether a token is still valid
            token_expiry_threshold_seconds=300,  # renew early, so that a token does not run out during a call
        )
        self._allowed_users = settings.allowed_users

    def _is_allowed(self, token: AccessToken | None) -> bool:
        if token is None:
            return False
        verified = token.claims.get("email_verified") in (True, "true")
        return verified and str(token.claims.get("email") or "").lower() in self._allowed_users

    async def load_access_token(self, token: str) -> AccessToken | None:
        """Checked on every request, so taking someone off the list works at once."""
        access = await super().load_access_token(token)
        return access if self._is_allowed(access) else None

    async def exchange_authorization_code(self, client, authorization_code):
        """Refuse before anything is stored about someone who may not come in."""
        code = await self._code_store.get(key=authorization_code.code)
        google_token = code.idp_tokens.get("access_token") if code else None
        access = await self._token_validator.verify_token(google_token) if google_token else None
        if access is None:
            await self._code_store.delete(key=authorization_code.code)
            raise TokenError("invalid_grant", "Google sign-in incomplete. Please sign in again and tick the box for "
                                              "Google Ads on Google's page.")
        if not self._is_allowed(access):
            await self._code_store.delete(key=authorization_code.code)
            log.warning("sign-in refused: %s is not in ADS_PILOT_ALLOWED_USERS", access.claims.get("email"))
            raise TokenError("invalid_grant", "This Google account may not use this ads-pilot server.")
        return await super().exchange_authorization_code(client, authorization_code)


def signed_in() -> AccessToken:
    token = get_access_token()
    if token is None or not token.subject:
        raise AdsError("Not signed in. Reconnect ads-pilot in Claude.")
    return token


def signed_in_email() -> str:
    return str(signed_in().claims.get("email") or "")


# ---- one set of objects per signed-in person ----------------------------------


class PerUser:
    """Stands in for an object that every signed-in person needs their own copy of."""

    def __init__(self, create: Callable[[str], Any]):
        self._create = create
        self._objects: OrderedDict[str, Any] = OrderedDict()
        self._lock = threading.Lock()

    def current(self) -> Any:
        user = signed_in().subject
        with self._lock:
            if user not in self._objects:
                self._objects[user] = self._create(user)
                if len(self._objects) > MAX_USERS_IN_MEMORY:
                    self._objects.popitem(last=False)
            self._objects.move_to_end(user)
            return self._objects[user]

    def __getattr__(self, name: str) -> Any:
        if name.startswith("__"):
            raise AttributeError(name)
        return getattr(self.current(), name)


class SignedInAds(Ads):
    """Google Ads with the token of the current request instead of a stored refresh token."""

    def client(self, login_customer_id: str | None = None) -> GoogleAdsClient:
        token = signed_in().token
        cached = self._clients.get(login_customer_id)
        if cached is None or cached.credentials.token != token:
            cached = GoogleAdsClient(credentials=Credentials(token=token), version=API_VERSION, use_proto_plus=True,
                                     login_customer_id=login_customer_id)
            self._clients[login_customer_id] = cached
        return cached


# ---- the app --------------------------------------------------------------------


def create_app(settings: Settings, backend: Backend | None = None, ads: Any = None):
    """The ASGI app. ads is replaced in tests."""
    backend = backend or open_backend(settings.storage)
    sealer = Sealer(settings.secret)
    profile = settings.profile
    ads = ads or PerUser(lambda user: SignedInAds(profile))
    access = PerUser(lambda user: Access(profile, StoredGrants(backend, sealer, user)))
    writer = Writer(profile, ads, None, access, changelog=StoredChangeLog(backend, sealer),
                    secret=derive_key(settings.secret, "confirm"), actor=signed_in_email)
    auth = GoogleSignIn(settings, SignInStore(backend, sealer))
    mcp = create_server(profile, ads, access=access, writer=writer, auth=auth)

    @mcp.custom_route("/", methods=["GET"])
    async def home(request: Request) -> PlainTextResponse:
        return PlainTextResponse("ads-pilot is running.\n\nAdd it to Claude: Settings > Connectors > Add custom connector\n"
                                 f"URL: {settings.public_url}/mcp\n")

    @mcp.custom_route("/healthz", methods=["GET"])
    async def healthz(request: Request) -> PlainTextResponse:
        return PlainTextResponse("ok")

    # Stateless: a restart or a sleeping container never breaks a running chat.
    app = mcp.http_app(path="/mcp", stateless_http=True, json_response=True,
                       host_origin_protection=False)  # every call needs a bearer token, there are no cookies to abuse
    # With a public URL like https://ads.example.com/c/name, the proxy in front removes /c/name from the path,
    # except below /.well-known/, where the standard (RFC 8414) puts the name at the end.
    app.router.routes.extend(auth.get_well_known_routes("/mcp"))
    return app


def main() -> None:
    import uvicorn

    logging.basicConfig(stream=sys.stderr, level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    try:
        settings = Settings.from_env()
        app = create_app(settings)
    except (ConfigError, StoreError) as e:
        sys.exit(f"Startup aborted: {e}")
    log.info("ads-pilot server for %s, %d allowed user(s)", settings.public_url, len(settings.allowed_users))
    # No access log: request lines of the sign-in contain one-time codes.
    # connection: close, because after a refused request (401) uvicorn drops the connection without saying so. The
    # Cloudflare Worker would reuse it, and the next request, Claude looking for the sign-in, would fail.
    uvicorn.run(app, host="0.0.0.0", port=settings.port, access_log=False, log_level="warning",
                headers=[("connection", "close")])


if __name__ == "__main__":
    main()
