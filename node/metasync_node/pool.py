"""Pool client — a pool is any SIN-compatible backend. SIN is one pool.

PERMISSION MODEL (Boulder's rule), enforced HERE, on the node's side:

- A pool joined with role "node" (every normal user) may ONLY:
    POST /v1/report        (push this node's weekly signals)
    GET  /v1/index/*       (pull the published index)
    GET  /v1/playlists     (pull the pool's CANONICAL playlist data)
    GET  /v1/whoami        (check the exchange-issued credential)
    PUT  /v1/catalog/playlists/:entryKey  (publish this node's OWN
                           public playlist catalog entries)
    DELETE /v1/catalog/playlists/:entryKey  (remove its own entry)
    GET  /v1/catalog/search  (search the public playlist catalog)
    PUT/DELETE /v1/social/profiles/:profileKey, POST .../reclaim,
    POST .../:profileKey/rotate-code, PUT/DELETE .../:profileKey/presence
                           (publish this node's OWN opt-in social
                           profiles and their Now Playing presence)
    GET  /v1/social/search, /v1/social/profiles/by-handle/:handle,
         /v1/social/profiles/by-code/:code, /v1/social/friends,
         /v1/social/baselines  (read the opt-in social graph)
    POST /v1/social/friends/request, /v1/social/friends/respond,
    DELETE /v1/social/friends/:id  (mutate this node's OWN profiles'
                           friendships)
    POST /v1/social/friends/block  (block a person by handle)
    POST /v1/social/reports  (report a profile, a playlist or
                           messages to the pool's operator)
    POST /v1/social/messages, POST /v1/social/messages/ack,
    GET  /v1/social/messages  (carry sealed IM boxes for this node's
                           OWN profiles — ciphertext only, the node
                           never inspects it)
- The ADMIN operations exist only on a pool joined with role "admin"
  (Boulder's official MetaSync):
    POST /v1/aggregate     (trigger aggregation)
    POST /v1/playlists     (publish canonical playlist definitions)
  Calling them on a node-role pool raises PermissionError BEFORE any
  HTTP request is made.

Pool authentication follows PORTAL-DESIGN §3A.4: the long-lived pool key
is presented only to ``POST /v1/auth/exchange``, together with this
node's Ed25519 request signature. The pool returns a short-lived access
token; routine calls then use ``Authorization: Bearer <token>`` plus a
fresh node signature and never carry the raw pool key again. A pool on
loopback that answers the exchange with 404 is used in a clearly
labelled legacy direct-key development fallback; any other pool that
404s the exchange is an error, and the raw key is never sent to it.
"""
from __future__ import annotations

import ipaddress
import json
import time
from datetime import datetime, timezone
from typing import Any, Callable
from urllib.parse import quote, urlencode, urlparse

import requests

from .attestation import verify_attestation
from .identity import NodeIdentity

INDEX_KINDS = ("trending", "most-wanted", "breakouts")
NODE_OPERATIONS = (
    "post_report", "get_index", "get_playlists", "get_whoami",
    "publish_catalog_entry", "unpublish_catalog_entry", "search_catalog",
    "publish_social_profile", "rotate_social_friend_code",
    "unpublish_social_profile", "reclaim_social_profile",
    "update_social_presence", "clear_social_presence",
    "search_social_profiles", "get_social_profile",
    "get_social_profile_by_code", "list_social_friends",
    "request_social_friend", "respond_social_friend",
    "remove_social_friend", "get_social_baselines",
    "send_social_message", "fetch_social_messages", "ack_social_messages",
    "block_social_profile", "send_social_report",
)
ADMIN_OPERATIONS = ("post_aggregate", "publish_playlists")


class PoolError(Exception):
    def __init__(self, message: str, status: int = 0, code: str | None = None):
        super().__init__(message)
        self.status = status
        # The pool's own machine-readable error code (the SIN body's
        # "error" field, e.g. "publish_cap_reached"), when the pool
        # sent one. Callers that must surface a specific code verbatim
        # read this instead of parsing the human message.
        self.code = code


class PoolNotAvailable(PoolError):
    """The pool does not implement an endpoint yet (HTTP 404)."""


class PoolBindingPending(PoolError):
    """The pool has the node/key pair, but a person has not approved it."""

    def __init__(self, message: str = "waiting for approval in the portal", status: int = 202):
        super().__init__(message, status=status)


class PoolAuthError(PoolError):
    """The pool rejected the key, binding, signature, or access token."""


class _ExchangeUnsupported(Exception):
    pass


def is_loopback_url(url: str) -> bool:
    host = (urlparse(url).hostname or "").lower()
    if host == "localhost":
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def _iso_from_epoch(value: float) -> str:
    return datetime.fromtimestamp(value, tz=timezone.utc).isoformat()


def _parse_expiry(body: dict[str, Any], now: float) -> float:
    raw = body.get("expires_at", body.get("expiresAt", body.get("expiry")))
    if isinstance(raw, (int, float)):
        return float(raw)
    if isinstance(raw, str) and raw:
        try:
            return float(raw)
        except ValueError:
            try:
                return datetime.fromisoformat(raw.replace("Z", "+00:00")).timestamp()
            except ValueError:
                pass
    expires_in = body.get("expires_in", body.get("expiresIn"))
    if isinstance(expires_in, (int, float)):
        return now + float(expires_in)
    return now + 3600.0


class PoolClient:
    def __init__(
        self,
        pool: dict[str, Any],
        timeout_s: int = 15,
        session: requests.Session | None = None,
        *,
        identity: NodeIdentity | None = None,
        auth_state: dict[str, Any] | None = None,
        persist: Callable[[], None] | None = None,
        allow_legacy: bool = False,
        issuer_key_provider: Callable[[], Any] | None = None,
        revocation_sink: Callable[[Any], None] | None = None,
    ):
        self.pool_id = str(pool.get("id") or "pool")
        self.name = str(pool.get("name") or self.pool_id)
        self.base = str(pool.get("url") or "").rstrip("/")
        self.api_key = str(pool.get("api_key") or "")
        self.role = str(pool.get("role") or "node")
        self.timeout_s = timeout_s
        self.session = session or requests.Session()
        self.identity = identity
        self.auth_state = auth_state if auth_state is not None else {}
        self._persist_callback = persist
        # The direct-key fallback is for a development pool on this
        # machine only (or an operator who explicitly allowed it).
        self.legacy_allowed = allow_legacy or is_loopback_url(self.base)
        # Supplies the token issuer's Ed25519 public key, for
        # verifying the binding attestation an exchange response may
        # carry (§9). None (or a provider returning None) means no
        # attestation can ever verify here, so none is ever stored.
        self._issuer_key_provider = issuer_key_provider
        # Receives the exchange response's revocation list (§10),
        # raw: verification against the issuer key and application
        # at sequence live in the sink (the service's shared
        # revocation store), exactly as attestation verification
        # lives behind the key provider. NOTE: the portal side
        # emitting `revocations` in exchange responses is the known
        # portal follow-up (attestation issuance + revocation-list
        # endpoint pair); the node consumes the field whenever a
        # pool sends it, and its absence changes nothing.
        self._revocation_sink = revocation_sink

    # -- role gate ---------------------------------------------------------
    def _require(self, operation: str) -> None:
        if operation in NODE_OPERATIONS:
            return
        if operation in ADMIN_OPERATIONS and self.role == "admin":
            return
        raise PermissionError(
            f"pool '{self.name}' is joined with role '{self.role}': operation "
            f"'{operation}' requires an admin (official) pool connection"
        )

    # -- auth-state helpers --------------------------------------------------
    def _persist(self) -> None:
        if self._persist_callback is not None:
            try:
                self._persist_callback()
            except Exception:
                # Persistence is attempted after every auth transition; a
                # state-write failure must not turn a completed pool call
                # into a misleading network failure.
                pass

    def _update_auth(self, **updates: Any) -> None:
        self.auth_state.update(updates)
        self._persist()

    def _clear_token(self) -> None:
        for field in ("access_token", "token_expires_at", "token_expires_epoch", "scopes"):
            self.auth_state.pop(field, None)
        self._persist()

    def auth_status(self) -> dict[str, Any]:
        """Non-secret except for the access token, which callers must not render."""
        return dict(self.auth_state)

    def _note_attestation(self, body: dict[str, Any]) -> None:
        """Store the exchange response's binding attestation (§9),
        when it carries one AND it verifies: pool signature against
        the issuer key, and node_key naming THIS node's key. An
        unverifiable or foreign attestation is dropped — never
        stored, never embedded — and never replaces a previously
        verified one: a glitched or tampered response must not be
        able to strip the node's standing. Absence (an older pool)
        likewise leaves the stored attestation alone; its own
        window is what ages it out of usefulness."""
        if "attestation" not in body or self.identity is None:
            return
        # Failure-isolated (SF-2): attestation is optional garnish on
        # the exchange. A raising issuer-key lookup must degrade to
        # "no attestation noted", never propagate out of exchange()
        # after the token was stored and read as a token failure.
        try:
            issuer_key = self._issuer_key_provider() \
                if self._issuer_key_provider is not None else None
            verified = verify_attestation(
                body.get("attestation"), issuer_key,
                self.identity.public_key_b64url)
        except Exception:  # noqa: BLE001 - see above: degrade, never break
            return
        if verified is not None:
            self._update_auth(attestation=verified)

    def _note_revocations(self, body: dict[str, Any]) -> None:
        """Hand the exchange response's revocation list (§10) to the
        revocation sink, when the response carries one. This is the
        delivery channel a withholding relay cannot sit on — the
        exchange is the issuer's own endpoint — and it is what
        bounds a withheld revocation's delay to one token lifetime.
        Failure-isolated like _note_attestation: a raising sink
        degrades to 'no list noted', never a broken exchange."""
        if "revocations" not in body or self._revocation_sink is None:
            return
        try:
            self._revocation_sink(body.get("revocations"))
        except Exception:  # noqa: BLE001 - degrade, never break
            return

    def current_attestation(self) -> dict[str, Any] | None:
        """The verified binding attestation this client last stored
        from an exchange, if any (auth_state survives restarts, so
        this is the node's current attestation for the pool)."""
        stored = self.auth_state.get("attestation")
        return stored if isinstance(stored, dict) else None

    def _token_fresh(self, skew_s: float = 30.0) -> bool:
        if not self.auth_state.get("access_token"):
            return False
        try:
            expires = float(self.auth_state.get("token_expires_epoch") or 0)
        except (TypeError, ValueError):
            return False
        return expires > time.time() + skew_s

    # -- HTTP primitives -----------------------------------------------------
    @staticmethod
    def _encode_body(method: str, body: Any) -> bytes:
        if method.upper() == "GET":
            return b""
        if body is None:
            return b"{}"
        if isinstance(body, (bytes, bytearray)):
            return bytes(body)
        return json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode("utf-8")

    def _send(self, method: str, path: str, raw_body: bytes, headers: dict[str, str]) -> tuple[int, Any]:
        try:
            res = self.session.request(
                method,
                f"{self.base}{path}",
                data=raw_body if method.upper() != "GET" else None,
                headers=headers,
                timeout=self.timeout_s,
            )
        except requests.RequestException as err:
            raise PoolError(f"pool {self.name} unreachable at {path}: {err}") from err
        try:
            parsed = res.json()
        except ValueError:
            parsed = {}
        return res.status_code, parsed

    def _legacy_request(self, method: str, path: str, body: Any, *, include_key: bool) -> tuple[int, Any]:
        raw_body = self._encode_body(method, body)
        headers = {"Accept": "application/json"}
        if raw_body:
            headers["Content-Type"] = "application/json"
        if include_key:
            headers["X-SIN-Key"] = self.api_key
        if self.identity is not None:
            # Even the labelled legacy fallback is a pool request, so it
            # carries the node's signature; only the credential differs.
            headers.update(self.identity.sign_request(method, path, raw_body))
        return self._send(method, path, raw_body, headers)

    def _signed_request(self, method: str, path: str, body: Any, token: str) -> tuple[int, Any]:
        if self.identity is None:  # defensive; token mode is only entered with an identity
            raise PoolError("pool token mode requires a node signing identity")
        raw_body = self._encode_body(method, body)
        headers = {
            "Accept": "application/json",
            "Authorization": f"Bearer {token}",
            **self.identity.sign_request(method, path, raw_body),
        }
        if raw_body:
            headers["Content-Type"] = "application/json"
        return self._send(method, path, raw_body, headers)

    # -- exchange --------------------------------------------------------------
    def exchange(self, *, force: bool = False) -> dict[str, Any]:
        """Exchange the stored pool key for an access token.

        Returns the pool's token response (or a small summary when a fresh
        token is already held). ``PoolBindingPending`` and ``PoolAuthError``
        are meaningful outcomes, not generic transport failures.
        """
        if self.identity is None:
            self._update_auth(mode="legacy", binding_status="not_applicable")
            return {"mode": "legacy"}
        if self.auth_state.get("exchange_supported") is False:
            return {"mode": "legacy"}
        if not force and self._token_fresh():
            return {
                "access_token": self.auth_state.get("access_token"),
                "expires_at": self.auth_state.get("token_expires_at"),
                "mode": "exchange",
                "cached": True,
            }

        raw_body = b"{}"
        headers: dict[str, str] = {
            "Accept": "application/json",
            "Content-Type": "application/json",
            "X-SIN-Key": self.api_key,
            **self.identity.sign_request("POST", "/v1/auth/exchange", raw_body),
        }
        if self.auth_state.get("binding_status") != "bound":
            headers["X-Node-Public-Key"] = self.identity.public_key_b64url

        now = time.time()
        now_iso = _iso_from_epoch(now)
        status, body = self._send("POST", "/v1/auth/exchange", raw_body, headers)
        if not isinstance(body, dict):
            body = {}

        if status == 404 and not self.legacy_allowed:
            # A production pool always has the exchange. A 404 here is a
            # wrong URL, a proxy, or someone in the path — never a reason to
            # start sending the raw pool key on every request.
            self._update_auth(
                last_exchange_at=now_iso,
                last_exchange_error="exchange HTTP 404",
                status_note="This pool has no key exchange (404). Check the pool URL; the key is not sent without it.",
            )
            raise PoolError(
                f"pool {self.name} has no key exchange at {self.base} (HTTP 404); refusing to send the pool key directly",
                status=404,
            )

        if status == 404:
            self._update_auth(
                exchange_supported=False,
                mode="legacy",
                binding_status=self.auth_state.get("binding_status") or "not_checked",
                last_exchange_at=now_iso,
                last_exchange_error=None,
                status_note="Legacy direct-key dev fallback: this pool does not support the key exchange (404).",
            )
            raise _ExchangeUnsupported("pool does not implement POST /v1/auth/exchange")

        if status == 202:
            fingerprint = str(body.get("node_fingerprint") or body.get("fingerprint") or self.identity.fingerprint)
            self._clear_token()
            self._update_auth(
                exchange_supported=True,
                mode="exchange",
                binding_status="pending_approval",
                pending_node_fingerprint=fingerprint,
                last_exchange_at=now_iso,
                last_exchange_error=None,
                status_note="Waiting for approval in the portal — compare this node's fingerprint there.",
            )
            raise PoolBindingPending(
                "waiting for approval in the portal — no access token has been issued",
                status=202,
            )

        if status == 401:
            self._clear_token()
            self._update_auth(
                exchange_supported=True,
                mode="exchange",
                binding_status="auth_failed",
                last_exchange_at=now_iso,
                last_exchange_error="pool rejected the key, node binding, or node signature",
                status_note="Pool authentication failed. Check the pool key and portal binding.",
            )
            raise PoolAuthError(f"pool {self.name} exchange failed: authentication rejected", status=401)

        if status >= 400:
            self._update_auth(
                last_exchange_at=now_iso,
                last_exchange_error=f"exchange HTTP {status}",
            )
            raise PoolError(f"pool {self.name} exchange failed: HTTP {status} {str(body)[:200]}", status=status)

        token = body.get("access_token") or body.get("token")
        if not isinstance(token, str) or not token:
            raise PoolError(f"pool {self.name} exchange returned no access token", status=status)
        returned_node_id = body.get("node_id")
        if returned_node_id and str(returned_node_id) != self.identity.node_id:
            self._clear_token()
            self._update_auth(
                binding_status="auth_failed",
                last_exchange_at=now_iso,
                last_exchange_error="pool issued a token for a different node",
            )
            raise PoolAuthError(f"pool {self.name} exchange returned a token for a different node", status=401)

        expires_epoch = _parse_expiry(body, now)
        self._update_auth(
            exchange_supported=True,
            mode="exchange",
            access_token=token,
            token_expires_epoch=expires_epoch,
            token_expires_at=_iso_from_epoch(expires_epoch),
            scopes=body.get("scopes") or [],
            key_prefix=body.get("key_prefix"),
            node_id=self.identity.node_id,
            binding_status=str(body.get("binding_status") or "bound"),
            bound=True,
            pending_node_fingerprint=None,
            last_exchange_at=now_iso,
            last_exchange_error=None,
            status_note="Exchange complete; routine calls use the short-lived access token.",
        )
        self._note_attestation(body)
        self._note_revocations(body)
        return body

    def _ensure_auth(self) -> str:
        """Return "token" or "legacy", exchanging first when needed."""
        if self.identity is None:
            return "legacy"
        if self.auth_state.get("exchange_supported") is False:
            self.auth_state.setdefault("mode", "legacy")
            self.auth_state.setdefault(
                "status_note",
                "Legacy direct-key dev fallback: this pool does not support the key exchange (404).",
            )
            return "legacy"
        if self._token_fresh():
            return "token"
        try:
            self.exchange(force=True)
        except _ExchangeUnsupported:
            return "legacy"
        return "token"

    def _request(self, method: str, path: str, body: Any = None, auth: bool = True, _retry: bool = False) -> tuple[int, Any]:
        if self.identity is None:
            return self._legacy_request(method, path, body, include_key=auth)

        # With a signing identity, every pool operation uses the exchange
        # path. The historical ``auth=False`` on index/playlist GETs meant
        # "public" in the pre-exchange MVP; §3A.7 gates those reads too.
        mode = self._ensure_auth()
        if mode == "legacy":
            return self._legacy_request(method, path, body, include_key=True)

        token = str(self.auth_state.get("access_token") or "")
        status, parsed = self._signed_request(method, path, body, token)
        if status == 401 and not _retry:
            # A 401 on a token call gets exactly one fresh exchange + retry.
            # Treat the binding as unbound for that exchange so the public
            # key is presented again if the pool dropped the binding.
            self._clear_token()
            self._update_auth(binding_status="unbound", bound=False)
            try:
                self.exchange(force=True)
            except _ExchangeUnsupported:
                return self._legacy_request(method, path, body, include_key=True)
            return self._request(method, path, body, auth=True, _retry=True)
        return status, parsed

    # -- node operations ---------------------------------------------------
    def post_report(self, report: dict[str, Any]) -> dict[str, Any]:
        self._require("post_report")
        status, body = self._request("POST", "/v1/report", report)
        if status >= 400:
            raise PoolError(f"pool {self.name} report failed: HTTP {status} {str(body)[:200]}", status=status)
        return body if isinstance(body, dict) else {}

    def get_index(self, kind: str) -> dict[str, Any]:
        self._require("get_index")
        if kind not in INDEX_KINDS:
            raise ValueError(f"unknown index kind: {kind}")
        status, body = self._request("GET", f"/v1/index/{kind}", auth=False)
        if status == 404:
            raise PoolNotAvailable(f"pool {self.name} has no index '{kind}'", status=404)
        if status >= 400:
            raise PoolError(f"pool {self.name} index {kind} failed: HTTP {status}", status=status)
        items = []
        for item in (body or {}).get("items") or []:
            count = item.get("nodeCount")
            if not isinstance(count, (int, float)):
                count = item.get("addsThisWeek") or 0
            items.append({
                "mbid": str(item.get("mbid")),
                "count": count,
                "reason": item.get("reason") or "",
                "raw": item,
            })
        return {"week": (body or {}).get("week"), "items": items}

    def get_playlists(self) -> dict[str, Any]:
        """Pull the pool's canonical playlist data (published by the official node)."""
        self._require("get_playlists")
        status, body = self._request("GET", "/v1/playlists", auth=False)
        if status == 404:
            raise PoolNotAvailable(
                f"pool {self.name} does not publish playlist data yet (GET /v1/playlists missing)",
                status=404,
            )
        if status >= 400:
            raise PoolError(f"pool {self.name} playlists pull failed: HTTP {status}", status=status)
        return {
            "week": (body or {}).get("week"),
            "playlists": (body or {}).get("playlists") or [],
        }

    def get_whoami(self) -> dict[str, Any]:
        self._require("get_whoami")
        status, body = self._request("GET", "/v1/whoami", auth=True)
        if status == 404:
            raise PoolNotAvailable(f"pool {self.name} has no whoami endpoint", status=404)
        if status >= 400:
            raise PoolError(f"pool {self.name} whoami failed: HTTP {status}", status=status)
        return body if isinstance(body, dict) else {}

    # -- public playlist catalog (playlist sharing phase 3) -------------
    def publish_catalog_entry(self, entry: dict[str, Any]) -> dict[str, Any]:
        """Publish (or update) one of this node's OWN catalog entries.

        The pool scopes the write to the publisher identity on the
        credential, so this can never touch another publisher's entry.
        """
        self._require("publish_catalog_entry")
        entry_key = str(entry.get("entry_key") or "")
        if not entry_key:
            raise ValueError("catalog entry has no entry_key")
        status, body = self._request(
            "PUT", f"/v1/catalog/playlists/{quote(entry_key, safe='')}", entry)
        if status >= 400:
            # Preserve the pool's error code (e.g. SIN's
            # "publish_cap_reached") on the exception: the local
            # publish response must carry that exact code, not a
            # generic pool-error string.
            code = body.get("error") if isinstance(body, dict) else None
            raise PoolError(
                f"pool {self.name} catalog publish failed: HTTP {status} {str(body)[:200]}",
                status=status,
                code=code if isinstance(code, str) else None)
        return body if isinstance(body, dict) else {}

    def unpublish_catalog_entry(self, entry_key: str) -> dict[str, Any]:
        """Remove this node's own catalog entry. A pool 404 surfaces as
        PoolNotAvailable so callers can treat "already gone" as done."""
        self._require("unpublish_catalog_entry")
        if not entry_key:
            raise ValueError("catalog unpublish needs an entry_key")
        status, body = self._request(
            "DELETE", f"/v1/catalog/playlists/{quote(str(entry_key), safe='')}")
        if status == 404:
            raise PoolNotAvailable(
                f"pool {self.name} has no catalog entry '{entry_key}'", status=404)
        if status >= 400:
            raise PoolError(
                f"pool {self.name} catalog unpublish failed: HTTP {status} {str(body)[:200]}",
                status=status)
        return body if isinstance(body, dict) else {}

    def search_catalog(self, q: str = "", limit: int = 20, offset: int = 0,
                       genre: str = "", tag: str = "") -> dict[str, Any]:
        """Search the pool's public playlist catalog (freshest first).

        `genre` filters by an exact genre tag and `tag` by an exact
        user tag on the pool side; each is forwarded only when set."""
        self._require("search_catalog")
        params: dict[str, Any] = {"q": q, "limit": limit, "offset": offset}
        if genre:
            params["genre"] = genre
        if tag:
            params["tag"] = tag
        query = urlencode(params)
        status, body = self._request("GET", f"/v1/catalog/search?{query}")
        if status == 404:
            raise PoolNotAvailable(
                f"pool {self.name} has no playlist catalog yet (GET /v1/catalog/search missing)",
                status=404)
        if status >= 400:
            raise PoolError(
                f"pool {self.name} catalog search failed: HTTP {status}", status=status)
        body = body if isinstance(body, dict) else {}
        return {
            "results": body.get("results") or [],
            "total": body.get("total") or 0,
            "limit": body.get("limit"),
            "offset": body.get("offset"),
        }

    # -- social profiles (MetaSync Social, 100% opt-in) ----------------
    # Mirrors the catalog methods above: every social write is scoped
    # by the pool to this node's publisher identity, so these calls can
    # only ever touch OUR profiles. Errors preserve the pool's own
    # machine-readable code (e.g. SIN's "presence_disabled") on the
    # PoolError, exactly like publish_catalog_entry, so the local
    # service can surface that exact code to SoulSync.
    def _social_error(self, what: str, status: int, body: Any) -> PoolError:
        code = body.get("error") if isinstance(body, dict) else None
        return PoolError(
            f"pool {self.name} {what} failed: HTTP {status} {str(body)[:200]}",
            status=status,
            code=code if isinstance(code, str) else None)

    def _newer_social_error(self, what: str, status: int, body: Any) -> PoolError:
        """For routes a pool may not have yet: its bare 404 (no code)
        says "too old", a coded one says the target is gone."""
        err = self._social_error(what, status, body)
        if status == 404 and not err.code:
            err.code = "not_supported"
        return err

    def publish_social_profile(self, profile_key: str, payload: dict[str, Any]) -> dict[str, Any]:
        """Publish (or update) one of this node's OWN social profiles."""
        self._require("publish_social_profile")
        if not profile_key:
            raise ValueError("social profile publish needs a profile_key")
        status, body = self._request(
            "PUT", f"/v1/social/profiles/{quote(str(profile_key), safe='')}", payload)
        if status >= 400:
            raise self._social_error("social profile publish", status, body)
        return body if isinstance(body, dict) else {}

    def rotate_social_friend_code(self, profile_key: str) -> dict[str, Any]:
        """Rotate one of our profiles' friend codes. Existing
        friendships are unaffected (SIN-side guarantee)."""
        self._require("rotate_social_friend_code")
        if not profile_key:
            raise ValueError("friend code rotation needs a profile_key")
        status, body = self._request(
            "POST", f"/v1/social/profiles/{quote(str(profile_key), safe='')}/rotate-code", {})
        if status >= 400:
            raise self._social_error("social friend code rotation", status, body)
        return body if isinstance(body, dict) else {}

    def unpublish_social_profile(self, profile_key: str) -> dict[str, Any]:
        """Delete one of our social profiles (cascades presence and
        friendships on the pool). A pool 404 surfaces as
        PoolNotAvailable so callers can treat "already gone" as done,
        mirroring unpublish_catalog_entry."""
        self._require("unpublish_social_profile")
        if not profile_key:
            raise ValueError("social profile unpublish needs a profile_key")
        status, body = self._request(
            "DELETE", f"/v1/social/profiles/{quote(str(profile_key), safe='')}")
        if status == 404:
            raise PoolNotAvailable(
                f"pool {self.name} has no social profile '{profile_key}'", status=404)
        if status >= 400:
            raise self._social_error("social profile unpublish", status, body)
        return body if isinstance(body, dict) else {}

    def reclaim_social_profile(self, payload: dict[str, Any]) -> dict[str, Any]:
        """Rebind a profile to this node's current pool key after a
        portal key rotation, proven by the profile's Ed25519 owner
        signature carried in ``payload`` (built and signed by
        SoulSync; the node only forwards it)."""
        self._require("reclaim_social_profile")
        status, body = self._request("POST", "/v1/social/profiles/reclaim", payload)
        if status >= 400:
            raise self._social_error("social profile reclaim", status, body)
        return body if isinstance(body, dict) else {}

    def update_social_presence(self, profile_key: str, payload: dict[str, Any]) -> dict[str, Any]:
        """Push one of our profiles' Now Playing presence. The pool
        overwrites it in place with a 5-minute TTL; a profile whose
        show_now_playing is off is refused with 409 presence_disabled,
        whose code this preserves."""
        self._require("update_social_presence")
        if not profile_key:
            raise ValueError("presence update needs a profile_key")
        status, body = self._request(
            "PUT", f"/v1/social/profiles/{quote(str(profile_key), safe='')}/presence", payload)
        if status >= 400:
            raise self._social_error("social presence update", status, body)
        return body if isinstance(body, dict) else {}

    def clear_social_presence(self, profile_key: str) -> dict[str, Any]:
        """Clear one of our profiles' presence immediately. A pool
        404 surfaces as PoolNotAvailable ("nothing to clear")."""
        self._require("clear_social_presence")
        if not profile_key:
            raise ValueError("presence clear needs a profile_key")
        status, body = self._request(
            "DELETE", f"/v1/social/profiles/{quote(str(profile_key), safe='')}/presence")
        if status == 404:
            raise PoolNotAvailable(
                f"pool {self.name} has no presence for profile '{profile_key}'", status=404)
        if status >= 400:
            raise self._social_error("social presence clear", status, body)
        return body if isinstance(body, dict) else {}

    def search_social_profiles(self, q: str = "", limit: int = 20, offset: int = 0) -> dict[str, Any]:
        """Search the pool's public social profiles by handle /
        display name (freshest first), mirroring search_catalog."""
        self._require("search_social_profiles")
        query = urlencode({"q": q, "limit": limit, "offset": offset})
        status, body = self._request("GET", f"/v1/social/search?{query}")
        if status == 404:
            raise PoolNotAvailable(
                f"pool {self.name} has no social profiles yet (GET /v1/social/search missing)",
                status=404)
        if status >= 400:
            raise self._social_error("social search", status, body)
        body = body if isinstance(body, dict) else {}
        return {
            "results": body.get("results") or [],
            "total": body.get("total") or 0,
            "limit": body.get("limit"),
            "offset": body.get("offset"),
        }

    def get_social_profile(self, handle: str, as_profile_key: str = "") -> dict[str, Any]:
        """Fetch one profile by @handle. ``as_profile_key`` names one
        of OUR profiles as the viewer, so the pool can apply its
        visibility projection (accepted friends see more)."""
        self._require("get_social_profile")
        if not handle:
            raise ValueError("social profile lookup needs a handle")
        path = f"/v1/social/profiles/by-handle/{quote(str(handle), safe='')}"
        if as_profile_key:
            path += "?" + urlencode({"as_profile_key": as_profile_key})
        status, body = self._request("GET", path)
        if status == 404:
            raise PoolNotAvailable(
                f"pool {self.name} has no visible social profile '@{handle}'", status=404)
        if status >= 400:
            raise self._social_error("social profile lookup", status, body)
        return body if isinstance(body, dict) else {}

    def get_social_profile_by_code(self, code: str) -> dict[str, Any]:
        """Fetch the preview card for a friend code (the pool
        rate-limits this hard against brute force)."""
        self._require("get_social_profile_by_code")
        if not code:
            raise ValueError("social profile code lookup needs a code")
        status, body = self._request(
            "GET", f"/v1/social/profiles/by-code/{quote(str(code), safe='')}")
        if status == 404:
            raise PoolNotAvailable(
                f"pool {self.name} has no social profile for code '{code}'", status=404)
        if status >= 400:
            raise self._social_error("social profile code lookup", status, body)
        return body if isinstance(body, dict) else {}

    def list_social_friends(self, profile_key: str) -> dict[str, Any]:
        """List one of our profiles' friends / incoming / outgoing
        requests, as the pool projects them for that profile."""
        self._require("list_social_friends")
        if not profile_key:
            raise ValueError("friends list needs a profile_key")
        query = urlencode({"profile_key": profile_key})
        status, body = self._request("GET", f"/v1/social/friends?{query}")
        if status == 404:
            raise PoolNotAvailable(
                f"pool {self.name} has no social friends yet (GET /v1/social/friends missing)",
                status=404)
        if status >= 400:
            raise self._social_error("social friends list", status, body)
        return body if isinstance(body, dict) else {}

    def request_social_friend(self, profile_key: str, target_handle: str = "",
                              target_code: str = "") -> dict[str, Any]:
        """Send a friend request from one of our profiles, addressed
        by @handle or by friend code (exactly one, pool-enforced)."""
        self._require("request_social_friend")
        if not profile_key:
            raise ValueError("friend request needs a profile_key")
        payload: dict[str, Any] = {"profile_key": profile_key}
        if target_handle:
            payload["target_handle"] = target_handle
        if target_code:
            payload["target_code"] = target_code
        status, body = self._request("POST", "/v1/social/friends/request", payload)
        if status >= 400:
            raise self._social_error("social friend request", status, body)
        return body if isinstance(body, dict) else {}

    def respond_social_friend(self, profile_key: str, friendship_id: str,
                              action: str) -> dict[str, Any]:
        """Respond to a friend request addressed to one of our
        profiles: action is "accept", "decline" or "block"."""
        self._require("respond_social_friend")
        if not profile_key:
            raise ValueError("friend response needs a profile_key")
        if not friendship_id:
            raise ValueError("friend response needs a friendship_id")
        status, body = self._request("POST", "/v1/social/friends/respond", {
            "profile_key": profile_key,
            "friendship_id": friendship_id,
            "action": action,
        })
        if status >= 400:
            raise self._social_error("social friend response", status, body)
        return body if isinstance(body, dict) else {}

    def remove_social_friend(self, profile_key: str, friendship_id: str) -> dict[str, Any]:
        """Remove a friendship (or cancel an outgoing request / undo
        a block we set) for one of our profiles. A pool 404 surfaces
        as PoolNotAvailable ("already gone")."""
        self._require("remove_social_friend")
        if not profile_key:
            raise ValueError("friend removal needs a profile_key")
        if not friendship_id:
            raise ValueError("friend removal needs a friendship_id")
        query = urlencode({"profile_key": profile_key})
        status, body = self._request(
            "DELETE", f"/v1/social/friends/{quote(str(friendship_id), safe='')}?{query}")
        if status == 404:
            raise PoolNotAvailable(
                f"pool {self.name} has no social friendship '{friendship_id}'", status=404)
        if status >= 400:
            raise self._social_error("social friend removal", status, body)
        return body if isinstance(body, dict) else {}

    def block_social_profile(self, profile_key: str, target_handle: str) -> dict[str, Any]:
        """Block a person by @handle for one of our profiles, friend or
        not. remove_social_friend lifts it again."""
        self._require("block_social_profile")
        if not profile_key:
            raise ValueError("a block needs a profile_key")
        status, body = self._request("POST", "/v1/social/friends/block", {
            "profile_key": profile_key, "target_handle": target_handle})
        if status >= 400:
            raise self._newer_social_error("social block", status, body)
        return body if isinstance(body, dict) else {}

    def send_social_report(self, payload: dict[str, Any]) -> dict[str, Any]:
        """Report a profile, a catalog playlist or messages to the
        pool's operator. SoulSync's payload is forwarded untouched."""
        self._require("send_social_report")
        status, body = self._request("POST", "/v1/social/reports", payload)
        if status >= 400:
            raise self._newer_social_error("social report", status, body)
        return body if isinstance(body, dict) else {}

    def send_social_message(self, payload: dict[str, Any]) -> dict[str, Any]:
        """Queue one sealed IM box for a friend of one of our
        profiles. The payload is the SIN envelope verbatim
        (profile_key, recipient_profile_id, id, ciphertext, nonce,
        timestamp, nonce_token), built and sealed by SoulSync; the
        node forwards it untouched — it never sees, and cannot see,
        plaintext. The pool enforces friends-only and preserves its
        refusal code (not_friends, queue_full) on the PoolError."""
        self._require("send_social_message")
        status, body = self._request("POST", "/v1/social/messages", payload)
        if status >= 400:
            raise self._social_error("social message send", status, body)
        return body if isinstance(body, dict) else {}

    def fetch_social_messages(self, profile_key: str, cursor: str = "") -> dict[str, Any]:
        """Fetch one page of undelivered sealed boxes addressed to
        one of our profiles, oldest first (100 per page, cursor for
        the next). A pool 404 surfaces as PoolNotAvailable, like the
        other social reads."""
        self._require("fetch_social_messages")
        if not profile_key:
            raise ValueError("message fetch needs a profile_key")
        params: dict[str, Any] = {"profile_key": profile_key}
        if cursor:
            params["cursor"] = cursor
        status, body = self._request("GET", f"/v1/social/messages?{urlencode(params)}")
        if status == 404:
            raise PoolNotAvailable(
                f"pool {self.name} has no social messages for profile '{profile_key}'",
                status=404)
        if status >= 400:
            raise self._social_error("social message fetch", status, body)
        body = body if isinstance(body, dict) else {}
        return {
            "messages": body.get("messages") or [],
            "next_cursor": body.get("next_cursor"),
        }

    def ack_social_messages(self, profile_key: str, ids: list[str]) -> dict[str, Any]:
        """Acknowledge delivery of sealed boxes addressed to one of
        our profiles: the pool stamps them and sweeps them after the
        grace window. Ids not addressed to the profile are ignored
        pool-side, not errors."""
        self._require("ack_social_messages")
        if not profile_key:
            raise ValueError("message ack needs a profile_key")
        status, body = self._request("POST", "/v1/social/messages/ack", {
            "profile_key": profile_key, "ids": list(ids)})
        if status >= 400:
            raise self._social_error("social message ack", status, body)
        return body if isinstance(body, dict) else {}

    def get_social_baselines(self) -> dict[str, Any]:
        """Fetch the pool's global taste baselines (genre shares and
        obscurity bands) — anonymous aggregate reference data,
        composed weekly by the pool from its tallies, never from
        social profiles."""
        self._require("get_social_baselines")
        status, body = self._request("GET", "/v1/social/baselines")
        if status == 404:
            raise PoolNotAvailable(
                f"pool {self.name} has no social baselines yet (GET /v1/social/baselines missing)",
                status=404)
        if status >= 400:
            raise self._social_error("social baselines", status, body)
        return body if isinstance(body, dict) else {}

    # Backwards-friendly alias.
    def whoami(self) -> dict[str, Any]:
        return self.get_whoami()

    # -- admin operations (official node only) ------------------------------
    def post_aggregate(self, week: str | None = None) -> dict[str, Any]:
        self._require("post_aggregate")
        status, body = self._request("POST", "/v1/aggregate", {"week": week} if week else {})
        if status >= 400:
            raise PoolError(f"pool {self.name} aggregate failed: HTTP {status} {str(body)[:200]}", status=status)
        return body if isinstance(body, dict) else {}

    def publish_playlists(self, week: str | None, playlists: list[dict[str, Any]]) -> dict[str, Any]:
        self._require("publish_playlists")
        status, body = self._request("POST", "/v1/playlists", {"week": week, "playlists": playlists})
        if status == 404:
            raise PoolNotAvailable(
                f"pool {self.name} does not accept playlist publication yet (POST /v1/playlists missing)",
                status=404,
            )
        if status >= 400:
            raise PoolError(f"pool {self.name} playlist publish failed: HTTP {status} {str(body)[:200]}", status=status)
        return body if isinstance(body, dict) else {}
