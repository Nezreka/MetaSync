"""Node service: pull -> push -> provide -> update, role-aware.

Connections come from the settings store (edited in the UI):
- settings["soulsync"]: {url, api_key} — step A. Alone, it joins nothing.
- settings["pools"]: [{id, name, url, api_key, role, enabled}] — step B.

Failure isolation is structural: report and refresh are separate legs,
each pool is its own leg, each playlist sync is its own leg. Errors are
recorded in state and returned; nothing here takes the process (or
SoulSync) down.
"""
from __future__ import annotations

import base64
import functools
import hashlib
import re
import hmac
import secrets
import threading
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable
from urllib.parse import urlparse

from . import __version__
from .config import Config
from .hear import HearError, HearQuerier, HearResponder, HearStore
from .hear import FORMAT_VERSION as HEAR_FORMAT_VERSION
from .hear import MAX_QUERY_BLOB_BYTES as HEAR_MAX_QUERY_BLOB_BYTES
from .identity import NodeIdentity, load_or_create_identity, token_for_week
from .meta import merge as meta_merge
from .meta.builder import BuildStopped, LibraryBuilder
from .meta.querier import Querier
from .meta.responder import Responder
from .meta.verify import DeezerFetcher, MusicBrainzFetcher, SpotifyFetcher
from .meta.verify import Verifier
from .meta.store import DB_FILENAME as META_DB_FILENAME
from .meta.store import MetaStore
from .musicbrainz import MusicBrainzResolver, Pacer
from .playlists import build_canonical_playlists
from .pool import PoolBindingPending, PoolClient, PoolError, PoolNotAvailable, is_loopback_url
from .relay import RelayClient, RelayError, normalize_mode
from .revocations import RevocationStore
from .signals import KEEP_AFTER, LATE_WINDOW, compute_signals, is_uuid_shape
from .soulsync import SoulSyncClient, SoulSyncError
from .store import Store, default_pool_from_env
from .weekutil import closed_week_start, iso_week_string

# How many complete weekly library snapshots the churn rule keeps.
_SNAPSHOT_WEEKS = 3

# Social (MetaSync Social): presence pushes are debounced to at most
# one SIN push per profile per this window (SoulSync heartbeats
# continuously; the latest payload wins, and a trailing flush sends
# the remembered payload when the window closes so a final update
# inside the window is never lost), the friends list is cached per
# profile for this long, and the global baselines for an hour (SIN
# itself caches them for an hour). A remembered payload older than
# the pool's own presence TTL is not worth flushing any more.
_SOCIAL_PRESENCE_DEBOUNCE_S = 5.0
_SOCIAL_FRIENDS_CACHE_S = 15.0
_SOCIAL_BASELINES_CACHE_S = 3600.0
_SOCIAL_PRESENCE_TTL_S = 300.0
# Search merges across pools by paging each pool's result set (SIN
# clamps a page to 50 and offsets to 1000, so 21 pages of 50 is
# everything SIN's API can ever hand over for one query; a pool
# reporting more than that is flagged truncated, never silently).
_SOCIAL_SEARCH_PAGE = 50
_SOCIAL_SEARCH_MAX_PAGES = 21


def _default_social_timer(delay: float, fn: Callable[..., Any],
                          args: tuple[Any, ...]) -> threading.Timer:
    """The production trailing-flush timer: a daemon threading.Timer
    (daemon so a pending flush never holds the process open)."""
    timer = threading.Timer(max(0.0, delay), fn, args=args)
    timer.daemon = True
    return timer


def _social_locked(fn: Callable[..., Any]) -> Callable[..., Any]:
    """Run a NodeService social method under the service's social
    lock: presence check-and-write sequences on request threads and
    on flush timers must serialize, or a flush whose gate check
    passed can land after a clear and resurrect the presence."""
    @functools.wraps(fn)
    def wrapper(self: Any, *args: Any, **kwargs: Any) -> Any:
        with self._social_lock:
            return fn(self, *args, **kwargs)
    return wrapper

# A claims-store build is due again this long after the last
# completed one (the export walk is incremental; this cadence is
# what bounds how stale the node's answers can get).
_META_REBUILD_INTERVAL_H = 20

# The production relay (DESIGN-METADATA.md §10, step 7: one always-on
# Fly.io machine, see relay/README.md "Deploying on Fly.io"). A node
# whose settings carry no meta_relay_url key at all dials this; a
# stored value always wins — an empty string is a deliberate blank
# (dial nowhere), and a stored null also resolves to no-dial (see
# _meta_relay_url) — so a user can still point a node at a
# third-party relay or nowhere.
_DEFAULT_META_RELAY_URL = "wss://relay.metasync.ssync.net"


def _env_flag(raw: str) -> bool:
    return raw.lower() not in ("0", "false", "no", "off", "")


def check_pool_url(url: str, *, allow_insecure: bool = False) -> None:
    """A pool key is presented to this URL, so it must be HTTPS. Plain HTTP
    is allowed only on loopback (a development pool on this machine) or
    when the operator set METASYNC_ALLOW_INSECURE_POOLS. Raises ValueError."""
    parsed = urlparse(url)
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        raise ValueError("pool_url must be an http(s) URL")
    if parsed.scheme == "http" and not allow_insecure and not is_loopback_url(url):
        raise ValueError(
            "pool_url must use HTTPS: the pool key would otherwise cross the network in the clear"
        )


def _js_string_length(value: str) -> int:
    """Length the way JavaScript (and therefore the SIN validator)
    counts it: UTF-16 code units, not Unicode code points. An
    astral character (most emoji) is 1 to Python's len() but 2 to
    JS .length, so a 21-emoji genre is 21 chars here and 42 at SIN
    — measuring the Python way would let through fields SIN then
    rejects. surrogatepass keeps a lone surrogate (possible in
    pool-supplied JSON) countable as the 1 unit JS sees."""
    return len(value.encode("utf-16-le", "surrogatepass")) // 2


def _clean_catalog_string_list(value: Any, max_items: int, max_chars: int,
                               *, lowercase: bool = False) -> list[str] | None:
    """Normalize a genres/user_tags-style field from a pool result.

    Returns the cleaned list (trimmed, blanks dropped, deduped
    preserving order, optionally lowercased) when the value is a list
    of strings whose cleaned form fits the caps; None when the field
    is malformed (not a list, a non-string item, or over a cap after
    cleaning) and must be dropped."""
    if not isinstance(value, list):
        return None
    out: list[str] = []
    seen: set[str] = set()
    for raw in value:
        if not isinstance(raw, str):
            return None
        cleaned = raw.strip().lower() if lowercase else raw.strip()
        if not cleaned or cleaned in seen:
            continue
        seen.add(cleaned)
        out.append(cleaned)
    if len(out) > max_items or any(_js_string_length(v) > max_chars for v in out):
        return None
    return out


def _is_valid_catalog_search_item(item: Any) -> bool:
    """Shape-check one merged catalog search result from a pool.

    Pools are remote servers; their results are rendered by SoulSync,
    so an item is kept only if it is an object with string
    name/owner_name, mode mirror|stream, an integer track_count
    (bool is not an int here), tracks a list, and a share_url that
    is an http(s) URL without userinfo (a user:pass@host URL would
    smuggle credentials into a public listing).

    The genres/user_tags fields are softer: a malformed one loses
    the FIELD, never the whole entry. A clean list (genres: at most
    3 strings of at most 40 chars; user_tags: at most 8 of at most
    24, after trim/lowercase normalization) is kept in normalized
    form; anything else is deleted from the item in place."""
    if not isinstance(item, dict):
        return False
    if not isinstance(item.get("name"), str) or not isinstance(item.get("owner_name"), str):
        return False
    if item.get("mode") not in ("mirror", "stream"):
        return False
    track_count = item.get("track_count")
    if not isinstance(track_count, int) or isinstance(track_count, bool):
        return False
    if not isinstance(item.get("tracks"), list):
        return False
    share_url = item.get("share_url")
    if not isinstance(share_url, str):
        return False
    try:
        parsed = urlparse(share_url)
        # Attribute access can also raise on malformed URLs.
        url_ok = (
            parsed.scheme in ("http", "https")
            and bool(parsed.hostname)
            and parsed.username is None
            and parsed.password is None
        )
    except ValueError:
        return False
    if not url_ok:
        return False
    # Soft fields: keep a clean list in normalized form, drop a
    # malformed field entirely (see the docstring).
    for field, max_items, max_chars, lowercase in (
        ("genres", 3, 40, False),
        ("user_tags", 8, 24, True),
    ):
        if field in item:
            cleaned = _clean_catalog_string_list(
                item[field], max_items, max_chars, lowercase=lowercase)
            if cleaned is None:
                del item[field]
            else:
                item[field] = cleaned
    return True


class PairingError(Exception):
    """A pairing request cannot proceed; details are intentionally generic."""


class PairingRateLimited(PairingError):
    pass


class NodeService:
    def __init__(self, config: Config, *, store: Store | None = None, identity: NodeIdentity | None = None,
                 soulsync: SoulSyncClient | None = None, resolver: MusicBrainzResolver | None = None,
                 pool_clients: dict[str, PoolClient] | None = None, env: dict[str, str] | None = None):
        self.config = config
        self.store = store or Store(config.state_dir)
        self.identity = identity or load_or_create_identity(config.state_dir)
        self._soulsync_override = soulsync
        self._pool_overrides = pool_clients or {}
        # Bootstrap defaults from env on a truly fresh settings file.
        settings = self.store.settings
        changed = False
        if env:
            ss = settings.get("soulsync") or {}
            if not ss.get("url") and env.get("SOULSYNC_URL"):
                settings["soulsync"] = {"url": env["SOULSYNC_URL"].rstrip("/"), "api_key": env.get("SOULSYNC_API_KEY", "")}
                changed = True
            if not settings.get("pools"):
                seeded = default_pool_from_env(env)
                if seeded:
                    settings["pools"] = [seeded]
                    changed = True
            # The switches below are also set on the dashboard, so an env
            # value is applied once: when it first appears, and again only
            # when the operator changes it. Re-applying it on every boot
            # undid dashboard choices at each restart (Start sending fell
            # back to dry run; a listening opt-out came back on).
            applied = settings.get("env_applied")
            if not isinstance(applied, dict):
                applied = {}
            switches = (
                ("METASYNC_DRY_RUN", "dry_run"),
                ("METASYNC_SHARE_CHURN", "share_churn"),
                ("METASYNC_SHARE_LISTENING", "share_listening"),
                ("METASYNC_SHARE_LISTEN_TRACKS", "share_listen_tracks"),
                ("METASYNC_META_ANSWERING", "meta_answering"),
            )
            for name, key in switches:
                raw = env.get(name)
                if raw is None and name == "METASYNC_DRY_RUN":
                    raw = env.get("DRY_RUN")
                if raw is None:
                    if name in applied:
                        del applied[name]
                        settings["env_applied"] = applied
                        changed = True
                    continue
                raw = str(raw)
                if applied.get(name) == raw:
                    continue
                if key == "dry_run":
                    settings[key] = raw.lower() not in ("0", "false", "no", "off")
                else:
                    settings[key] = _env_flag(raw)
                applied[name] = raw
                settings["env_applied"] = applied
                changed = True
        if changed:
            self.store.save_settings()
        self.allow_insecure_pools = bool(env and _env_flag(env.get("METASYNC_ALLOW_INSECURE_POOLS", "")))
        # The release -> group lookups used to cache their whole MusicBrainz
        # response here as well as the answer in release_to_group: for a
        # large library that was hundreds of MB rewritten on every state
        # save. Only the answer is kept now; drop the old raw copies.
        mb_cache = self.store.state.setdefault("mb_cache", {})
        stale = [k for k in mb_cache if k.startswith("/release/") and "inc=release-groups" in k]
        for key in stale:
            del mb_cache[key]
        if stale:
            self.store.save_state()
        # ONE MusicBrainz pacer for the whole node (R2-SF-6):
        # the resolver and the §7 verifier's fetcher share it, so
        # the node's aggregate MusicBrainz rate honors the
        # ~1 req/s etiquette instead of doubling it per client.
        self._musicbrainz_pacer = Pacer(
            config.musicbrainz_min_interval_s)
        self.resolver = resolver or MusicBrainzResolver(
            config.musicbrainz_base_url,
            config.musicbrainz_user_agent,
            min_interval_s=config.musicbrainz_min_interval_s,
            cache=mb_cache,
            pacer=self._musicbrainz_pacer,
        )
        # The clock the background job and the scheduler read; tests pin it.
        self.clock: Callable[[], datetime] = lambda: datetime.now(timezone.utc)
        self._report_lock = threading.Lock()
        # One report run at a time, whoever starts it (UI job or scheduler):
        # two concurrent runs would race the churn snapshots and state.
        self._run_lock = threading.Lock()
        # The metadata-network relay client (DESIGN-METADATA.md section
        # 10), created lazily by sync_relay_client when the user turns
        # the network on. None means "never started on this process".
        self._relay_client: RelayClient | None = None
        self._relay_lock = threading.Lock()
        # The node's ONE revocation store (§9/§10), created lazily by
        # _revocation_store() and shared by the relay client, the
        # pool clients, and the meta store: a list learned on any
        # channel is the list every enforcement point reads.
        self._shared_revocation_store: RevocationStore | None = None
        # The metadata claims store + responder (DESIGN-METADATA.md
        # section 5), created lazily: a node that never turns the
        # metadata network on never opens the store file.
        self._meta_store: MetaStore | None = None
        self._meta_responder: Responder | None = None
        self._meta_querier: Querier | None = None
        # The Hear store + responder/querier, same lazy shape: a node
        # that never ingests a fingerprint never creates hear.sqlite3.
        self._hear_store: HearStore | None = None
        self._hear_responder: HearResponder | None = None
        self._hear_querier: HearQuerier | None = None
        # Serializes a folder change end to end (L6): the store move
        # and the hear_data_dir settings write are one operation, so
        # two racing changes cannot persist folder A while the store
        # serves folder B.
        self._hear_dir_lock = threading.Lock()
        # Lazy construction of the store/responder happens under
        # this lock (a scheduler tick and a UI request must not race
        # two stores into being). It is NOT _meta_lock: that one is
        # held across whole builds, which themselves construct.
        self._meta_construct_lock = threading.RLock()
        self._meta_lock = threading.Lock()
        self._meta_build_thread: threading.Thread | None = None
        # Social (MetaSync Social) in-memory state: presence debounce
        # (profile_key -> {"at": monotonic, "payload": latest,
        # "sent": whether the payload is what's on the pools,
        # "live": whether ANY payload of ours is on the pools,
        # "flush_after": when a trailing flush may send it}), the
        # pending trailing-flush timers, the §3.3 presence-gate state
        # (profile_key -> {"show_now_playing", "visibility",
        # "friends"}: what this node has seen of the profile via
        # publishes and friends fetches), the SIN profile id ->
        # profile_key map (reclaim addresses profiles by id; the
        # gate state is keyed by profile_key, so a reclaim moves it),
        # the per-profile friends cache (profile_key -> (monotonic,
        # body)), and the single baselines cache entry. All process-
        # local by design — a restart just re-fetches / re-pushes.
        # Every social method runs under _social_lock: a trailing
        # flush on its timer thread must not interleave with a clear
        # or a publish on a request thread (check-and-write is one
        # critical section, or a cleared presence resurrects).
        # social_clock is time.monotonic in production; tests pin it.
        # social_timer_factory builds the flush timers; tests pin it.
        self.social_clock: Callable[[], float] = time.monotonic
        self.social_timer_factory: Callable[..., Any] = _default_social_timer
        self._social_lock = threading.RLock()
        self._social_presence: dict[str, dict[str, Any]] = {}
        self._social_presence_timers: dict[str, Any] = {}
        self._social_gate: dict[str, dict[str, Any]] = {}
        self._social_profile_ids: dict[str, str] = {}
        self._social_friends_cache: dict[str, tuple[float, dict[str, Any]]] = {}
        self._social_baselines_cache: tuple[float, dict[str, Any]] | None = None
        # A job record persisted as "running" across a restart is a corpse:
        # its thread died with the old process. Close it out honestly.
        stale_job = self.store.state.get("report_job") or {}
        if stale_job.get("status") == "running":
            stale_job["status"] = "error"
            stale_job["phase"] = "failed"
            stale_job["error"] = "The node restarted while the report was running. Run it again."
            stale_job["detail"] = stale_job["error"]
            stale_job["finished_at"] = _now()
            self.store.state["report_job"] = stale_job
            self.store.save_state()

    # -- connections --------------------------------------------------------
    @property
    def dry_run(self) -> bool:
        return bool(self.store.settings.get("dry_run", True))

    def soulsync(self) -> SoulSyncClient:
        if self._soulsync_override is not None:
            return self._soulsync_override
        ss = self.store.settings.get("soulsync") or {}
        if not ss.get("url"):
            raise SoulSyncError("SoulSync is not connected yet (set its URL + API key in Settings)", code="NOT_CONFIGURED")
        return SoulSyncClient(ss["url"], ss.get("api_key", ""), timeout_s=self.config.http_timeout_s)

    def pools(self) -> list[dict[str, Any]]:
        return [p for p in self.store.settings.get("pools") or [] if p.get("enabled", True)]

    def pool_client(self, pool: dict[str, Any]) -> PoolClient:
        if pool["id"] in self._pool_overrides:
            return self._pool_overrides[pool["id"]]
        auth_by_pool = self.store.state.setdefault("pool_auth", {})
        auth_state = auth_by_pool.setdefault(str(pool.get("id") or "pool"), {})
        return PoolClient(
            pool,
            timeout_s=self.config.http_timeout_s,
            identity=self.identity,
            auth_state=auth_state,
            persist=self.store.save_state,
            allow_legacy=self.allow_insecure_pools,
            issuer_key_provider=self._meta_issuer_key,
            revocation_sink=self._note_exchange_revocations,
        )

    def test_soulsync(self) -> dict[str, Any]:
        return self.soulsync().test_connection()

    # -- pool connection status / exchange ----------------------------------
    def pool_auth_status(self, pool_id: str) -> dict[str, Any]:
        auth = dict((self.store.state.get("pool_auth") or {}).get(pool_id) or {})
        access_token = auth.pop("access_token", None)
        auth["has_access_token"] = bool(access_token)
        return auth

    def pool_public_status(self, pool: dict[str, Any]) -> dict[str, Any]:
        auth = self.pool_auth_status(str(pool.get("id") or ""))
        raw_key = str(pool.get("api_key") or "")
        return {
            "id": pool.get("id"),
            "name": pool.get("name"),
            "url": pool.get("url"),
            "role": pool.get("role") or "node",
            "enabled": bool(pool.get("enabled", True)),
            "key_prefix": auth.get("key_prefix") or (raw_key[:12] if raw_key else None),
            "has_pool_key": bool(raw_key),
            "auth_mode": auth.get("mode"),
            "binding_status": auth.get("binding_status") or ("not_checked" if raw_key else "not_connected"),
            "pending_node_fingerprint": auth.get("pending_node_fingerprint"),
            "token_expires_at": auth.get("token_expires_at"),
            "has_access_token": bool(auth.get("has_access_token")),
            "last_exchange_at": auth.get("last_exchange_at"),
            "last_exchange_error": auth.get("last_exchange_error"),
            "status_note": auth.get("status_note"),
            "last_report": (self.store.state.get("last_report") or {}).get(str(pool.get("id") or "")),
        }

    def _find_pool(self, pool_id: str | None = None, pool_url: str | None = None) -> dict[str, Any] | None:
        for pool in self.store.settings.get("pools") or []:
            if pool_id and str(pool.get("id")) == str(pool_id):
                return pool
            if pool_url and str(pool.get("url") or "").rstrip("/") == pool_url.rstrip("/"):
                return pool
        return None

    def exchange_pool(self, pool_id: str) -> dict[str, Any]:
        pool = self._find_pool(pool_id=pool_id)
        if pool is None:
            raise ValueError("unknown pool")
        try:
            self.pool_client(pool).exchange(force=True)
            outcome = "bound"
            error = None
        except PoolBindingPending as err:
            outcome = "binding_pending"
            error = str(err)
        except PoolError as err:
            outcome = "error"
            error = str(err)
        return {
            "pool": self.pool_public_status(pool),
            "exchange_status": outcome,
            "exchange_error": error,
        }

    def receive_pool_key(
        self,
        pool_url: str,
        pool_api_key: str,
        *,
        pool_name: str | None = None,
        pool_id: str | None = None,
    ) -> dict[str, Any]:
        """Store a pool key handed over by SoulSync and try the exchange."""
        clean_url = str(pool_url or "").strip().rstrip("/")
        clean_key = str(pool_api_key or "").strip()
        if not clean_url or not clean_key:
            raise ValueError("pool_url and pool_api_key are required")
        check_pool_url(clean_url, allow_insecure=self.allow_insecure_pools)

        pool = self._find_pool(pool_id=pool_id, pool_url=clean_url)
        if pool is None:
            existing_ids = {str(p.get("id")) for p in self.store.settings.get("pools") or []}
            new_id = pool_id or ("sin" if "sin" not in existing_ids else f"pool-{secrets.token_hex(3)}")
            pool = {
                "id": new_id,
                "name": pool_name or "SIN",
                "url": clean_url,
                "api_key": clean_key,
                "role": "node",
                "enabled": True,
            }
            self.store.settings.setdefault("pools", []).append(pool)
        else:
            pool["url"] = clean_url
            pool["api_key"] = clean_key
            pool["enabled"] = True
            if pool_name:
                pool["name"] = pool_name

        # A new key belongs to a fresh binding/token lifecycle.
        self.store.state.setdefault("pool_auth", {})[str(pool["id"])] = {}
        self.store.save_settings()
        self.store.save_state()

        try:
            self.pool_client(pool).exchange(force=True)
            outcome = "bound"
            error = None
        except PoolBindingPending as err:
            outcome = "binding_pending"
            error = str(err)
        except PoolError as err:
            outcome = "error"
            error = str(err)
        return {
            "ok": True,
            "pool": self.pool_public_status(pool),
            "exchange_status": outcome,
            "exchange_error": error,
        }

    def disconnect_pool(self, pool_id: str | None = None) -> dict[str, Any]:
        """Clear stored pool key(s) and their access token/binding state."""
        changed: list[str] = []
        for pool in self.store.settings.get("pools") or []:
            if pool_id and str(pool.get("id")) != str(pool_id):
                continue
            pool["api_key"] = ""
            self.store.state.setdefault("pool_auth", {})[str(pool.get("id"))] = {}
            changed.append(str(pool.get("id")))
        if pool_id and not changed:
            raise ValueError("unknown pool")
        self.store.save_settings()
        self.store.save_state()
        return {"ok": True, "disconnected_pools": changed}

    # -- MetaSync local API key (SoulSync -> MetaSync) -----------------------
    @staticmethod
    def _local_key_hash(raw_key: str) -> str:
        return hashlib.sha256(raw_key.encode("utf-8")).hexdigest()

    def local_api_key_status(self) -> dict[str, Any]:
        return {
            "configured": bool(self.store.settings.get("local_api_key_hash")),
            "prefix": self.store.settings.get("local_api_key_prefix"),
            "created_at": self.store.settings.get("local_api_key_created_at"),
        }

    def issue_local_api_key(self) -> str:
        """Create a local key. The RAW value is returned exactly once."""
        raw_key = "mn_local_" + secrets.token_urlsafe(32)
        self.store.settings["local_api_key_hash"] = self._local_key_hash(raw_key)
        self.store.settings["local_api_key_prefix"] = raw_key[:16]
        self.store.settings["local_api_key_created_at"] = _now()
        self.store.save_settings()
        return raw_key

    # Descriptive alias for UI code.
    def regenerate_local_api_key(self) -> str:
        return self.issue_local_api_key()

    def revoke_local_api_key(self) -> None:
        self.store.settings["local_api_key_hash"] = None
        self.store.settings["local_api_key_prefix"] = None
        self.store.settings["local_api_key_created_at"] = None
        self.store.save_settings()

    def verify_local_api_key(self, raw_key: str | None) -> bool:
        stored = self.store.settings.get("local_api_key_hash")
        if not raw_key or not stored:
            return False
        return hmac.compare_digest(self._local_key_hash(raw_key), str(stored))

    # -- one-click local pairing ---------------------------------------------
    def request_pairing(self, requested_from: str | None = None) -> dict[str, Any]:
        """Open a pairing session. ``requested_from`` (the caller's address)
        is shown beside the approval buttons: the request endpoint is
        unauthenticated by design, so the person approving must be able to
        see whether it came from their SoulSync or from somewhere else."""
        now_ts = time.time()
        attempts = [
            float(ts) for ts in (self.store.state.get("pairing_attempts") or [])
            if isinstance(ts, (int, float)) and float(ts) > now_ts - 600
        ]
        if len(attempts) >= 5:
            self.store.state["pairing_attempts"] = attempts
            self.store.save_state()
            raise PairingRateLimited("pairing requests are rate-limited; try again later")
        attempts.append(now_ts)
        self.store.state["pairing_attempts"] = attempts

        existing = self.store.state.get("pairing_session")
        if isinstance(existing, dict) and existing.get("status") in {"pending", "approved"}:
            expires = _parse_time(existing.get("expires_at"))
            if expires is not None and expires > datetime.now(timezone.utc):
                self.store.save_state()
                raise PairingError("a pairing request is already in progress")

        created = datetime.now(timezone.utc)
        expires = created + timedelta(minutes=10)
        session = {
            "session_id": secrets.token_urlsafe(18),
            "pairing_code": f"{secrets.randbelow(1_000_000):06d}",
            "status": "pending",
            "created_at": created.isoformat(),
            "expires_at": expires.isoformat(),
            "requested_from": str(requested_from or "unknown"),
        }
        self.store.state["pairing_session"] = session
        self.store.save_state()
        return {
            "session_id": session["session_id"],
            "pairing_code": session["pairing_code"],
            "node_fingerprint": self.identity.fingerprint,
        }

    def pending_pairing(self) -> dict[str, Any] | None:
        session = self.store.state.get("pairing_session")
        if not isinstance(session, dict) or session.get("status") not in {"pending", "approved"}:
            return None
        expires = _parse_time(session.get("expires_at"))
        if expires is not None and expires <= datetime.now(timezone.utc):
            session["status"] = "expired"
            self.store.save_state()
            return None
        return dict(session)

    def confirm_pairing(self, session_id: str, approved: bool) -> dict[str, Any]:
        session = self.pending_pairing()
        if session is None or not hmac.compare_digest(str(session.get("session_id") or ""), str(session_id or "")):
            raise PairingError("pairing request unavailable")
        stored = self.store.state["pairing_session"]
        stored["status"] = "approved" if approved else "rejected"
        stored["decided_at"] = _now()
        self.store.save_state()
        return {
            "session_id": stored["session_id"],
            "status": stored["status"],
            "node_fingerprint": self.identity.fingerprint,
            "expires_at": stored.get("expires_at"),
        }

    def claim_pairing(
        self,
        session_id: str,
        pairing_code: str,
        soulsync_name: str,
        soulsync_url: str,
        soulsync_api_key: str,
    ) -> dict[str, Any]:
        """Complete an approved pairing exactly once.

        All failures intentionally collapse to one generic error: the
        endpoint must not become an oracle for session/code state.
        """
        session = self.store.state.get("pairing_session")
        valid = isinstance(session, dict)
        if valid:
            expires = _parse_time(session.get("expires_at"))
            valid = (
                session.get("status") == "approved"
                and expires is not None
                and expires > datetime.now(timezone.utc)
                and hmac.compare_digest(str(session.get("session_id") or ""), str(session_id or ""))
                and hmac.compare_digest(str(session.get("pairing_code") or ""), str(pairing_code or ""))
                and bool(str(soulsync_url or "").strip())
                and bool(str(soulsync_api_key or "").strip())
            )
        if not valid:
            raise PairingError("pairing unavailable")

        clean_url = str(soulsync_url).strip().rstrip("/")
        self.store.settings["soulsync"] = {
            "url": clean_url,
            "api_key": str(soulsync_api_key).strip(),
        }
        session["status"] = "claimed"
        session["claimed_at"] = _now()
        self.store.state["last_pairing"] = {
            "at": _now(),
            "soulsync_name": str(soulsync_name or ""),
            "soulsync_url": clean_url,
        }
        local_key = self.issue_local_api_key()
        self.store.save_settings()
        self.store.save_state()
        return {
            "local_api_key": local_key,
            "node_id": self.identity.node_id,
            "node_fingerprint": self.identity.fingerprint,
        }

    def local_status(self) -> dict[str, Any]:
        status = self.status()
        pairing = self.pending_pairing()
        return {
            "ok": True,
            "service": "metasync-node",
            "version": __version__,
            "node_id": self.identity.node_id,
            "node_fingerprint": self.identity.fingerprint,
            "node_public_key": self.identity.public_key_b64url,
            "soulsync_connected": status["soulsync_connected"],
            "soulsync_url": (self.store.settings.get("soulsync") or {}).get("url") or "",
            "local_api_key": self.local_api_key_status(),
            "pools": status["pools"],
            "last_report": status["last_report"],
            "last_refresh_at": status["last_refresh_at"],
            "charts_offered": status["charts_offered"],
            # SoulSync's MetaSync settings say whether this install is
            # counted yet, and how big the network is
            "dry_run": status["dry_run"],
            "unsent_report": status["unsent_report"],
            "network": status["network"],
            "pairing_status": pairing.get("status") if pairing else None,
            "last_pairing": self.store.state.get("last_pairing"),
        }

    # -- report leg ---------------------------------------------------------
    def compute_report(self, now: datetime | None = None, progress: Any = None) -> dict[str, Any]:
        """Compute the report for the ISO week that closed before ``now``
        (DESIGN-NODE.md §12): events inside [week_start, week_end), ages
        measured at week_end, library state as read now."""
        now = now or self.clock()
        week_start = closed_week_start(now)
        week_end = week_start + timedelta(days=7)
        report_week = iso_week_string(week_start)
        emit = progress or (lambda event: None)
        client = self.soulsync()

        def page_events(phase: str, label: str, count_key: str):
            def on_page(page: int, count: int, total_pages: Any) -> None:
                emit({
                    "phase": phase,
                    "detail": f"Reading {label} from SoulSync, page {page}"
                              + (f" of {total_pages}" if total_pages else ""),
                    "page": page,
                    "pages_total": total_pages if isinstance(total_pages, int) else None,
                    "counts": {count_key: count},
                })
            return on_page

        emit({"phase": "watchlist", "detail": "Reading your watchlist from SoulSync", "page": None, "pages_total": None})
        watchlist = client.list_watchlist()
        emit({"counts": {"watchlist": len(watchlist)}})
        emit({"phase": "wishlist", "detail": "Reading your wishlist from SoulSync", "page": None, "pages_total": None})
        wishlist = client.list_wishlist(self.config.library_max_pages, on_page=page_events("wishlist", "your wishlist", "wishlist"))
        emit({"phase": "albums", "detail": "Reading your library albums from SoulSync", "page": None, "pages_total": None})
        albums = client.list_albums(self.config.library_max_pages, on_page=page_events("albums", "your library albums", "albums"))
        emit({"phase": "downloads", "detail": "Reading your download history from SoulSync", "page": None, "pages_total": None})
        downloads: list[dict[str, Any]] | None = None
        downloads_error: str | None = None
        try:
            downloads = client.download_activity(week_start.isoformat(), week_end.isoformat())
        except Exception as err:  # noqa: BLE001 — an older SoulSync 404s this endpoint; download signals are an addition, never a reason to fail the whole report.
            downloads_error = str(err)
        # Listening is read ONLY when the user turned it on: with the switch
        # off the node does not even ask SoulSync (DESIGN-LISTEN-SIGNALS.md).
        share_listening = bool(self.store.settings.get("share_listening", False))
        listening: list[dict[str, Any]] | None = None
        listening_error: str | None = None
        if share_listening:
            emit({"phase": "listening", "detail": "Reading last week's listening counts from SoulSync", "page": None, "pages_total": None})
            try:
                listening = client.listening_activity(week_start.isoformat(), week_end.isoformat())
            except Exception as err:  # noqa: BLE001 — same rule as downloads: an older SoulSync without the endpoint just sends no listening signals.
                listening_error = str(err)
        # Track listening is a separate opt-in from album listening, with
        # the same rule: its switch off means the endpoint is never called
        # (DESIGN-LISTEN-TRACK-SIGNALS.md §5).
        share_listen_tracks = bool(self.store.settings.get("share_listen_tracks", False))
        listening_tracks: list[dict[str, Any]] | None = None
        listening_tracks_error: str | None = None
        if share_listen_tracks:
            emit({"phase": "listening-tracks", "detail": "Reading last week's per-track listening counts from SoulSync", "page": None, "pages_total": None})
            try:
                listening_tracks = client.listening_track_activity(week_start.isoformat(), week_end.isoformat())
            except Exception as err:  # noqa: BLE001 — same rule as listening: an older SoulSync without the endpoint just sends no track signals.
                listening_tracks_error = str(err)
        emit({"phase": "resolving", "detail": "Matching albums to MusicBrainz release groups", "page": None, "pages_total": None})
        # This week's work first: download and listening rows, then the
        # albums whose signals depend on this week (landed in it, crossing
        # their 14-day mark in it, or waiting for a late match). The rest
        # of the library only feeds churn snapshots and coverage numbers,
        # so a huge library spends its lookup budget on what is reported.
        late_albums = set(((self.store.state.get("late_pending") or {}).get("albums") or {}).keys())
        window_start = week_start - KEEP_AFTER - LATE_WINDOW

        def this_weeks_album(album: dict[str, Any]) -> bool:
            created = _parse_time(album.get("created_at"))
            return (created is not None and window_start <= created < week_end) or str(album.get("id")) in late_albums

        priority_release_ids = [
            str(row.get("musicbrainz_release_id"))
            for row in [*(downloads or []), *(listening or []), *(a for a in albums if this_weeks_album(a))]
            if is_uuid_shape(row.get("musicbrainz_release_id"))
        ]
        release_to_group = self._resolve_album_groups(
            albums, progress=emit, priority_release_ids=priority_release_ids,
        )
        emit({"phase": "signals", "detail": "Building last week's signals", "page": None, "pages_total": None})
        # Download history the node keeps for itself: release group ->
        # first/last completed download. SoulSync only reports albums
        # still in the library, so this record (built while albums live)
        # is what lets a later deletion be recognized as churn at all.
        downloaded_groups: dict[str, dict[str, str]] = dict(self.store.state.get("downloaded_groups") or {})
        if downloads is not None:
            for row in downloads:
                release_id = row.get("musicbrainz_release_id")
                if not is_uuid_shape(release_id):
                    continue
                rg = release_to_group.get(release_id.lower())
                if not rg:
                    continue
                entry = downloaded_groups.setdefault(rg, {})
                first = row.get("first_downloaded_at")
                last = row.get("last_downloaded_at")
                if isinstance(first, str) and (not entry.get("first_downloaded_at") or first < entry["first_downloaded_at"]):
                    entry["first_downloaded_at"] = first
                if isinstance(last, str) and (not entry.get("last_downloaded_at") or last > entry["last_downloaded_at"]):
                    entry["last_downloaded_at"] = last
            self.store.state["downloaded_groups"] = downloaded_groups
        # Churn snapshots are per WEEK, not per run: "absent from two
        # consecutive reads" must mean two weeks, however often the report
        # is re-run. prev = the newest snapshot from an earlier week, prev2
        # the one before it; this week's own snapshot is replaced in place.
        snapshots = _weekly_snapshots(self.store.state.get("library_group_snapshots"))
        earlier = [snap for snap in snapshots if snap["week"] < report_week]
        prev_groups = set(earlier[0]["groups"]) if len(earlier) > 0 else set()
        prev2_groups = set(earlier[1]["groups"]) if len(earlier) > 1 else set()
        # A read that stopped at the page cap is a partial picture: say so in
        # the diagnostics every surface shows, never undercount quietly.
        truncated = getattr(client, "truncated_paths", set())
        albums_truncated = "/library/albums" in truncated
        result = compute_signals(
            watchlist=watchlist, wishlist=wishlist, albums=albums,
            release_to_group=release_to_group, week_start=week_start,
            downloads=downloads, downloaded_groups=downloaded_groups,
            library_groups_prev=prev_groups, library_groups_prev2=prev2_groups,
            share_churn=bool(self.store.settings.get("share_churn", False)),
            library_complete=not albums_truncated,
            listening=listening,
            listening_tracks=listening_tracks,
            first_seen=self.store.state.get("library_first_seen") or {},
            late_pending=self.store.state.get("late_pending") or {},
        )
        # The node's own memory (never sent): earliest date per album group,
        # and rows still waiting for a MusicBrainz match (signals.py GAP-1/3).
        self.store.state["library_first_seen"] = result.pop("first_seen")
        self.store.state["late_pending"] = result.pop("late_pending")
        result["diagnostics"]["albums_truncated"] = albums_truncated
        result["diagnostics"]["wishlist_truncated"] = "/wishlist" in truncated
        result["diagnostics"]["downloads_available"] = downloads is not None
        if downloads_error:
            result["diagnostics"]["downloads_error"] = downloads_error
        if listening_error:
            result["diagnostics"]["listening_error"] = listening_error
        if share_listen_tracks:
            result["diagnostics"]["listening_tracks_available"] = listening_tracks is not None
        if listening_tracks_error:
            result["diagnostics"]["listening_tracks_error"] = listening_tracks_error
        # Record the snapshot only on a complete read: a partial picture
        # must never become the "proof" that an album is gone.
        if not albums_truncated:
            self.store.state["library_group_snapshots"] = [
                {"week": report_week, "groups": result["library_groups"]},
                *earlier,
            ][:_SNAPSHOT_WEEKS]
        emit({"counts": {"signals": len(result["signals"])}})
        self.store.save_state()
        return result

    def _resolve_album_groups(self, albums: list[dict[str, Any]], progress: Any = None,
                              priority_release_ids: list[str] | None = None) -> dict[str, str]:
        emit = progress or (lambda event: None)
        mapping: dict[str, str] = dict(self.store.state.get("release_to_group") or {})
        # SoulSync's own enrichment serves the group on each album: those
        # need no MusicBrainz call at all, and override an older cached
        # answer (SoulSync re-resolves when an album's release id changes).
        for album in albums:
            release_id = album.get("musicbrainz_release_id")
            group = album.get("musicbrainz_release_group_id")
            if is_uuid_shape(release_id) and is_uuid_shape(group):
                mapping[release_id.lower()] = group.lower()
        budget = self.config.release_resolution_cap
        checked = 0
        # Download rows resolve first: there are few of them and they carry
        # this week's grab/churn value. The library tail spends the budget
        # that remains (a 71k library catches up over several runs; the
        # downloads are never the ones left waiting).
        queue: list[str] = [rid.lower() for rid in (priority_release_ids or [])]
        for album in albums:
            release_id = album.get("musicbrainz_release_id")
            if is_uuid_shape(release_id):
                queue.append(release_id.lower())
        seen: set[str] = set()
        for key in queue:
            if key in seen or key in mapping or budget <= 0:
                continue
            seen.add(key)
            budget -= 1
            checked += 1
            try:
                group = self.resolver.release_to_group(key)
            except Exception:
                group = None  # MB failure skips this album this week; never fails the run
            if group:
                mapping[key] = group.lower()
                self.store.state.setdefault("release_to_group", {})[key] = group.lower()
            if checked % 25 == 0:
                emit({"phase": "resolving", "detail": f"Matching albums to MusicBrainz release groups ({checked} checked)"})
        return mapping

    def payload_for_pool(self, pool: dict[str, Any], report: dict[str, Any]) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "week": report["week"],
            "token": token_for_week(self.identity, report["week"]),
            "signals": report["signals"],
        }
        # Only a node sharing drop signals says so: the pool counts how many
        # do, never which, to weigh drops against every reporter's keeps.
        if self.store.settings.get("share_churn", False):
            payload["churn_optin"] = True
        return payload

    def report_slot(self) -> timedelta:
        """This node's fixed offset into Monday (0-6h UTC) before the
        scheduler sends. Spreads load, and keeps every node's report from
        arriving in the same minute (arrival time is the one thing the
        pool sees that the payload does not carry). Derived from the
        node's secret, so it is stable and says nothing about the node."""
        digest = hashlib.sha256(f"{self.identity.key}:report-slot".encode()).digest()
        return timedelta(seconds=int.from_bytes(digest[:4], "big") % (6 * 3600))

    def report_due(self, now: datetime) -> bool:
        """Whether the scheduler should run the weekly report now.

        Due once per closed week per pool, after this node's slot, with a
        back-off between failed attempts — never every scheduler tick. A
        dry-run node previews each closed week once. A pool whose last
        report is for this week or LATER is done: that also covers the
        upgrade from the old start-of-week reporting, whose last_report
        names the following week, so a node never re-reports (and
        double-counts) the week it already sent."""
        pools = self.pools()
        if not pools:
            return False
        week = iso_week_string(closed_week_start(now))
        if now < closed_week_start(now) + timedelta(days=7) + self.report_slot():
            return False
        last = self.store.state.get("last_report") or {}
        if all(str((last.get(p["id"]) or {}).get("week") or "") >= week for p in pools):
            return False
        if self.dry_run:
            previews = self.store.state.get("previews") or {}
            if all((previews.get(p["id"]) or {}).get("week") == week for p in pools):
                return False
        attempt = self.store.state.get("last_report_attempt") or {}
        tried = _parse_time(attempt.get("at"))
        retry = timedelta(hours=self.config.report_retry_interval_h)
        if attempt.get("week") == week and tried is not None and now - tried < retry:
            return False
        return True

    def run_report(self, now: datetime | None = None, progress: Any = None) -> dict[str, Any]:
        """Pull + compute + (unless dry-run) push last week's report to every enabled pool."""
        emit = progress or (lambda event: None)
        now = now or self.clock()
        outcome: dict[str, Any] = {
            "week": iso_week_string(closed_week_start(now)), "pools": {}, "error": None, "dry_run": self.dry_run,
        }
        if not self._run_lock.acquire(blocking=False):
            outcome["error"] = "A report is already running."
            return outcome
        try:
            self.store.state["last_report_attempt"] = {"week": outcome["week"], "at": now.isoformat()}
            return self._run_report_locked(now, emit, outcome)
        finally:
            self._run_lock.release()

    def _run_report_locked(self, now: datetime, emit: Any, outcome: dict[str, Any]) -> dict[str, Any]:
        try:
            report = self.compute_report(now, progress=emit)
        except Exception as err:  # SoulSync leg failed: record, stay alive.
            self.store.record_error("report:pull", err)
            self.store.save_state()
            outcome["error"] = str(err)
            return outcome
        outcome["week"] = report["week"]
        outcome["signal_count"] = len(report["signals"])
        outcome["diagnostics"] = report["diagnostics"]
        # The preview page renders this snapshot: it never recomputes live.
        self.store.state["last_diagnostics"] = report["diagnostics"]
        for pool in self.pools():
            pool_name = str(pool.get("name") or pool["id"])
            payload = self.payload_for_pool(pool, report)
            self.store.state.setdefault("previews", {})[pool["id"]] = {
                **payload, "computed_at": now.isoformat(), "sent_at": None,
            }
            entry: dict[str, Any] = {"sent": False, "status": "dry_run" if self.dry_run else "pending", "response": None, "error": None, "payload": payload}
            if self.dry_run:
                emit({"phase": "sending", "detail": f"Dry run: {pool_name} would receive {len(report['signals'])} signals. Nothing is sent.", "page": None, "pages_total": None})
            elif not report["signals"]:
                # A quiet week: nothing to say, and a pool refuses an empty
                # report anyway. The week still counts as done.
                entry["status"] = "empty"
                self.store.state.setdefault("last_report", {})[pool["id"]] = {
                    "week": report["week"], "at": now.isoformat(), "signal_count": 0,
                }
                emit({"phase": "sending", "detail": f"Nothing happened in {report['week']} worth reporting; {pool_name} gets no report this week."})
            else:
                emit({"phase": "sending", "detail": f"Sending the report to {pool_name} (the first contact exchanges your key for a token)", "page": None, "pages_total": None})
                try:
                    response = self.pool_client(pool).post_report(payload)
                    entry["response"] = response
                    entry["sent"] = True
                    # A pool counts one report per node per week; a repeat
                    # is acknowledged, not counted again.
                    entry["status"] = "already_sent" if response.get("duplicate") else "sent"
                    self.store.state.setdefault("last_report", {})[pool["id"]] = {
                        "week": report["week"], "at": now.isoformat(), "signal_count": len(report["signals"]),
                    }
                    self.store.state["previews"][pool["id"]]["sent_at"] = now.isoformat()
                except PoolBindingPending as err:
                    # A first exchange can legitimately stop here: show the
                    # waiting state, do not count it as a failed push.
                    entry["status"] = "binding_pending"
                    entry["error"] = str(err)
                    emit({"phase": "sending", "detail": f"{pool_name} is waiting for approval in the portal. Approve this node there, then run the report again."})
                except Exception as err:
                    self.store.record_error(f"report:push:{pool['id']}", err)
                    entry["status"] = "error"
                    entry["error"] = str(err)
            outcome["pools"][pool["id"]] = entry
        self.store.save_state()
        return outcome

    # -- report job: the same run, in the background, with live status ------
    def report_job(self) -> dict[str, Any] | None:
        job = self.store.state.get("report_job")
        return dict(job) if isinstance(job, dict) else None

    def start_report_job(self) -> dict[str, Any]:
        """Start the weekly report on a background thread and return its job
        record immediately. The dashboard polls report_job() for live status;
        a second start while one is running returns the running job."""
        with self._report_lock:
            current = self.store.state.get("report_job") or {}
            if current.get("status") == "running":
                return dict(current)
            job: dict[str, Any] = {
                "id": secrets.token_hex(4),
                "kind": "report",
                "status": "running",
                "started_at": _now(),
                "finished_at": None,
                "phase": "starting",
                "detail": "Starting the weekly report",
                "page": None,
                "pages_total": None,
                "counts": {"watchlist": None, "wishlist": None, "albums": None, "signals": None},
                "week": None,
                "dry_run": self.dry_run,
                "error": None,
                "pools": {},
            }
            self.store.state["report_job"] = job
            self.store.save_state()
        thread = threading.Thread(
            target=self._run_report_job, args=(job["id"],),
            daemon=True, name="metasync-report-job",
        )
        thread.start()
        return dict(job)

    def _job_progress(self, job_id: str):
        # The dashboard polls the in-memory job record, so progress needs no
        # disk write to show up. state.json is still written now and then
        # (a phase change, or every couple of seconds) so a restart mid-run
        # finds a recent record — but never once per page: on a large
        # library that was hundreds of full state rewrites per run.
        last_saved = {"at": 0.0, "phase": None}

        def progress(event: dict[str, Any]) -> None:
            job = self.store.state.get("report_job") or {}
            if job.get("id") != job_id or job.get("status") != "running":
                return
            for key in ("phase", "detail", "page", "pages_total"):
                if key in event:
                    job[key] = event[key]
            counts = event.get("counts")
            if isinstance(counts, dict):
                job.setdefault("counts", {}).update(counts)
            self.store.state["report_job"] = job
            if job.get("phase") != last_saved["phase"] or time.monotonic() - last_saved["at"] >= 2.0:
                last_saved["at"] = time.monotonic()
                last_saved["phase"] = job.get("phase")
                self.store.save_state()
        return progress

    def _run_report_job(self, job_id: str) -> None:
        try:
            outcome = self.run_report(self.clock(), progress=self._job_progress(job_id))
        except Exception as err:  # noqa: BLE001 — backstop only: a background job must never die silently; run_report handles its own legs.
            outcome = {"error": str(err), "pools": {}, "week": None, "dry_run": self.dry_run}
        job = self.store.state.get("report_job") or {}
        if job.get("id") != job_id:
            return
        failed = bool(outcome.get("error"))
        job["status"] = "error" if failed else "done"
        job["phase"] = "failed" if failed else "done"
        job["detail"] = (
            str(outcome.get("error"))
            if failed
            else "Dry run complete. The payload preview is up to date; nothing was sent."
            if outcome.get("dry_run")
            else f"Report for {outcome.get('week')} sent to every enabled pool."
        )
        diag = outcome.get("diagnostics") or {}
        if not failed and (diag.get("albums_truncated") or diag.get("wishlist_truncated")):
            job["detail"] += " Warning: a SoulSync read hit its page cap, so this report covers part of the library."
        job["error"] = outcome.get("error")
        job["week"] = outcome.get("week")
        job["finished_at"] = _now()
        job["page"] = None
        job["pages_total"] = None
        if outcome.get("signal_count") is not None:
            job.setdefault("counts", {})["signals"] = outcome["signal_count"]
        job["pools"] = {
            pid: {"status": entry.get("status"), "error": entry.get("error")}
            for pid, entry in (outcome.get("pools") or {}).items()
        }
        self.store.state["report_job"] = job
        self.store.save_state()

    # -- refresh leg: pull the pool's charts, offer them to SoulSync ----------
    def run_refresh(self, now: datetime | None = None) -> dict[str, Any]:
        """For every enabled pool: get its canonical playlist data and keep it.

        Node-role pools PULL published playlist data. Admin-role pools (the
        official node) BUILD the definitions from the index via MusicBrainz
        and PUBLISH them. Either way the result is cached here and offered to
        SoulSync on GET /local/charts, which SoulSync's own daily automation
        reads. The node never writes a playlist into SoulSync, never
        wishlists and never downloads: SoulSync shows the charts as playlists
        a person can open, and only that person's Sync & download moves
        anything. A pool that does not implement playlist endpoints yet
        reports "playlist_data_unavailable"; nothing is invented.
        """
        now = now or datetime.now(timezone.utc)
        outcome: dict[str, Any] = {"pools": {}, "error": None, "dry_run": self.dry_run}
        for pool in self.pools():
            client = self.pool_client(pool)
            entry: dict[str, Any] = {"role": client.role, "status": "ok", "week": None, "playlists": [], "error": None}
            try:
                if client.role == "admin":
                    built = build_canonical_playlists(
                        client, self.resolver,
                        max_items=self.config.playlist_max_items,
                        tracks_per_item=self.config.playlist_tracks_per_item,
                    )
                    entry["week"] = built["week"]
                    entry["unresolved"] = built["unresolved"]
                    self.store.state.setdefault("built_definitions", {})[pool["id"]] = built
                    try:
                        client.publish_playlists(built["week"], built["playlists"])
                        entry["status"] = "published"
                    except PoolNotAvailable as err:
                        entry["status"] = "publish_unavailable"
                        entry["error"] = str(err)
                    week, playlists = built["week"], built["playlists"]
                else:
                    try:
                        pulled = client.get_playlists()
                    except PoolNotAvailable as err:
                        entry["status"] = "playlist_data_unavailable"
                        entry["error"] = str(err)
                        outcome["pools"][pool["id"]] = entry
                        continue
                    week, playlists = pulled["week"], pulled["playlists"]
                entry["week"] = week
                self.store.state.setdefault("playlists_cache", {})[pool["id"]] = {
                    "fetched_at": now.isoformat(), "week": week, "playlists": playlists,
                }
                entry["playlists"] = [
                    {"key": str(p.get("key")), "name": p.get("name"), "track_count": len(p.get("tracks") or [])}
                    for p in playlists
                ]
                self._remember_network(pool, client, now)
            except PoolBindingPending as err:
                entry["status"] = "binding_pending"
                entry["error"] = str(err)
            except Exception as err:
                self.store.record_error(f"refresh:{pool['id']}", err)
                entry["status"] = "error"
                entry["error"] = str(err)
            outcome["pools"][pool["id"]] = entry
        self.store.state["last_refresh_at"] = now.isoformat()
        self.store.save_state()
        return outcome

    def local_charts(self) -> dict[str, Any]:
        """What SoulSync's "Refresh MetaSync Charts" automation reads
        (GET /local/charts): every enabled pool's cached charts, as
        {week, playlists: [{key, name, tracks}]}. SIN's charts keep their
        keys; another pool's are prefixed with its id (and its name in the
        title) so two pools can never collide. Empty playlists are left out.
        """
        cache = self.store.state.get("playlists_cache") or {}
        week: str | None = None
        playlists: list[dict[str, Any]] = []
        for pool in self.pools():
            pool_id = str(pool.get("id") or "pool")
            cached = cache.get(pool_id) or {}
            week = week or cached.get("week")
            prefix = "" if pool_id == "sin" else re.sub(r"[^a-z0-9]+", "-", pool_id.lower()).strip("-") + "-"
            for chart in cached.get("playlists") or []:
                tracks = chart.get("tracks") or []
                if not tracks:
                    continue
                name = str(chart.get("name") or chart.get("key") or "")
                playlists.append({
                    "key": f"{prefix}{chart.get('key')}"[:64],
                    "name": name if not prefix else f"{pool.get('name') or pool_id} · {name}",
                    "tracks": tracks,
                })
        return {"week": week, "playlists": playlists}

    # -- public playlist catalog (playlist sharing phase 3) ----------------
    def local_catalog_publish(self, entry: dict[str, Any]) -> tuple[dict[str, Any], int]:
        """POST /local/catalog/publish: forward SoulSync's catalog entry
        to every enabled pool. Each pool scopes the write to this node's
        publisher identity, so the fan-out can only ever write OUR
        entries. At least one pool accepting is a success; per-pool
        outcomes ride along either way."""
        pools = self.pools()
        if not pools:
            return {"ok": False, "error": "no_pool_configured"}, 400
        if not isinstance(entry, dict) or not str(entry.get("entry_key") or ""):
            return {"ok": False, "error": "entry_key_required"}, 400
        outcomes: list[dict[str, Any]] = []
        first_error: str | None = None
        first_coded_error: str | None = None
        accepted = False
        for pool in pools:
            client = self.pool_client(pool)
            try:
                client.publish_catalog_entry(entry)
                outcomes.append({"pool": pool["id"], "ok": True, "error": None})
                accepted = True
            except Exception as err:
                outcomes.append({"pool": pool["id"], "ok": False, "error": str(err)})
                if first_error is None:
                    first_error = str(err)
                # A pool's machine-readable error code (e.g. SIN's
                # "publish_cap_reached") outranks an earlier pool's
                # human message: SoulSync turns codes into user
                # words on its side, and a network failure on pool 1
                # must not mask pool 2's coded refusal. The FIRST
                # coded error wins among coded failures.
                if first_coded_error is None and isinstance(err, PoolError) and err.code:
                    first_coded_error = err.code
        if accepted:
            return {"ok": True, "pools": outcomes}, 200
        return {
            "ok": False,
            "error": first_coded_error or first_error or "publish_failed",
            "pools": outcomes,
        }, 502

    def local_catalog_unpublish(self, entry_key: str) -> tuple[dict[str, Any], int]:
        """POST /local/catalog/unpublish: remove our entry from every
        enabled pool. A pool answering 404 counts as success — the
        entry is already gone there, which is the desired end state.
        Unlike publish (where one accepting pool is a real success),
        unpublish succeeds only when EVERY pool is success-or-404:
        reporting ok while a pool still serves the entry because it
        hard-failed would tell SoulSync the playlist is gone when it
        is still public somewhere."""
        pools = self.pools()
        if not pools:
            return {"ok": False, "error": "no_pool_configured"}, 400
        if not entry_key:
            return {"ok": False, "error": "entry_key_required"}, 400
        outcomes: list[dict[str, Any]] = []
        first_error: str | None = None
        for pool in pools:
            client = self.pool_client(pool)
            try:
                client.unpublish_catalog_entry(entry_key)
                outcomes.append({"pool": pool["id"], "ok": True, "error": None})
            except PoolNotAvailable:
                outcomes.append({"pool": pool["id"], "ok": True, "error": None})
            except Exception as err:
                outcomes.append({"pool": pool["id"], "ok": False, "error": str(err)})
                if first_error is None:
                    first_error = str(err)
        if first_error is None:
            return {"ok": True, "pools": outcomes}, 200
        return {"ok": False, "error": first_error or "unpublish_failed", "pools": outcomes}, 502

    def local_catalog_search(self, q: str, limit: int, offset: int,
                             genre: str = "", tag: str = "") -> tuple[dict[str, Any], int]:
        """GET /local/catalog/search: query every enabled pool, merge
        the results (each pool's own freshest-first order preserved),
        validate each item (pools are remote; see
        _is_valid_catalog_search_item — invalid items are dropped),
        and dedupe by (share_url, publisher_fingerprint): the same
        public playlist published by the same publisher to more than
        one pool is one result, but two different publishers sharing
        one share_url are two results."""
        pools = self.pools()
        if not pools:
            return {"ok": False, "error": "no_pool_configured"}, 400
        results: list[dict[str, Any]] = []
        seen_keys: set[tuple[str, str]] = set()
        errors: dict[str, str] = {}
        first_error: str | None = None
        answered = False
        for pool in pools:
            client = self.pool_client(pool)
            try:
                body = client.search_catalog(q, limit, offset, genre, tag)
            except Exception as err:
                errors[str(pool["id"])] = str(err)
                if first_error is None:
                    first_error = str(err)
                continue
            answered = True
            for item in body.get("results") or []:
                if not _is_valid_catalog_search_item(item):
                    continue
                dedupe_key = (
                    str(item.get("share_url") or ""),
                    str(item.get("publisher_fingerprint") or ""),
                )
                if dedupe_key in seen_keys:
                    continue
                seen_keys.add(dedupe_key)
                results.append(item)
        if not answered:
            return {"ok": False, "error": first_error or "search_failed", "results": []}, 502
        out: dict[str, Any] = {"results": results}
        if errors:
            out["errors"] = errors
        return out, 200

    # -- social profiles (MetaSync Social, 100% opt-in) -----------------
    # The local /local/social/* surface, mirroring the catalog section
    # above: writes fan out to every enabled pool (each pool scopes
    # the write to this node's publisher identity, so the fan-out can
    # only ever write OUR profiles), reads take the first pool that
    # answers, and no enabled pool is the catalog's
    # {"ok": False, "error": "no_pool_configured"}, 400 everywhere.
    def _social_write(self, call: Callable[[PoolClient], dict[str, Any]], *,
                      all_must_succeed: bool = False) -> tuple[dict[str, Any], int]:
        """Run one social write against every enabled pool.

        Default (publish) semantics, like local_catalog_publish: at
        least one pool accepting is a success, and when all refuse,
        the first pool error CODE (e.g. SIN's "presence_disabled")
        outranks human messages. Each per-pool outcome in ``pools``
        carries that pool's code as its own ``code`` field, so a
        partial success never hides a coded refusal from the pools
        that said no. With ``all_must_succeed`` (deletes),
        like local_catalog_unpublish: a pool 404 counts as success
        (already gone is the desired end state) but any hard failure
        anywhere fails the whole call — the profile must not be
        reported gone while a pool still serves it."""
        pools = self.pools()
        if not pools:
            return {"ok": False, "error": "no_pool_configured"}, 400
        outcomes: list[dict[str, Any]] = []
        first_error: str | None = None
        first_coded_error: str | None = None
        first_result: dict[str, Any] | None = None
        accepted = False
        for pool in pools:
            client = self.pool_client(pool)
            try:
                result = call(client)
                outcomes.append({"pool": pool["id"], "ok": True, "error": None, "code": None})
                accepted = True
                if first_result is None and isinstance(result, dict):
                    first_result = result
            except PoolNotAvailable as err:
                if all_must_succeed:
                    outcomes.append({"pool": pool["id"], "ok": True, "error": None, "code": None})
                    accepted = True
                else:
                    outcomes.append({"pool": pool["id"], "ok": False, "error": str(err),
                                     "code": err.code})
                    if first_error is None:
                        first_error = str(err)
            except Exception as err:
                # Every outcome carries the pool's machine-readable
                # code as its own field, not just inside the message
                # string: on a partial success the top level says ok,
                # and a coded refusal from another pool (the pools
                # have diverged) must stay visible to the caller as
                # data, not prose.
                outcomes.append({"pool": pool["id"], "ok": False, "error": str(err),
                                 "code": err.code if isinstance(err, PoolError) else None})
                if first_error is None:
                    first_error = str(err)
                if first_coded_error is None and isinstance(err, PoolError) and err.code:
                    first_coded_error = err.code
        if all_must_succeed:
            if first_error is None:
                return {"ok": True, "pools": outcomes}, 200
            return {
                "ok": False,
                "error": first_coded_error or first_error or "social_write_failed",
                "pools": outcomes,
            }, 502
        if accepted:
            out: dict[str, Any] = {"ok": True, "pools": outcomes}
            if first_result is not None:
                out["result"] = first_result
            return out, 200
        return {
            "ok": False,
            "error": first_coded_error or first_error or "social_write_failed",
            "pools": outcomes,
        }, 502

    def _social_read(self, call: Callable[[PoolClient], dict[str, Any]]) -> tuple[dict[str, Any], int]:
        """Run one social read against the enabled pools: the first
        pool that answers wins (the same profile published to several
        pools is the same profile). A pool's coded error passes
        through with its own status and error code intact; a 404 on
        every pool is a plain 404; uncoded failures fall back to the
        catalog's 502-with-first-error."""
        pools = self.pools()
        if not pools:
            return {"ok": False, "error": "no_pool_configured"}, 400
        first_error: str | None = None
        saw_not_found = False
        for pool in pools:
            client = self.pool_client(pool)
            try:
                body = call(client)
            except PoolNotAvailable:
                saw_not_found = True
                continue
            except PoolError as err:
                if err.code:
                    status = err.status if 400 <= err.status < 600 else 502
                    return {"ok": False, "error": err.code}, status
                if first_error is None:
                    first_error = str(err)
                continue
            except Exception as err:
                if first_error is None:
                    first_error = str(err)
                continue
            return body if isinstance(body, dict) else {}, 200
        if first_error is not None:
            return {"ok": False, "error": first_error}, 502
        if saw_not_found:
            return {"ok": False, "error": "not_found"}, 404
        return {"ok": False, "error": "social_read_failed"}, 502

    def _invalidate_social_friends_cache(self) -> None:
        # Any friend mutation (or a profile delete) can change every
        # profile's friend list — a respond by one profile changes
        # the other's list too — so the whole cache goes, not one key.
        self._social_friends_cache.clear()
        # The presence gate's accepted-friend counts came from those
        # lists; they are all unknown again until the next fetch.
        for gate in self._social_gate.values():
            gate["friends"] = None

    # -- social presence gate (§3.3) ------------------------------------
    # SoulSync's own hook gates before it ever calls the node; the
    # node enforces the same rule a second time from what it has
    # seen of the profile: publishes carry visibility and
    # show_now_playing, and every friends list the node fetches
    # carries the accepted-friend count. A profile this node has
    # never seen a publish for (e.g. right after a node restart) is
    # not gated here — SoulSync's gate and SIN's own refusal
    # (409 presence_disabled) remain the backstops for that window,
    # and the first publish through this node arms the gate.
    def _record_social_gate_publish(self, profile_key: str, payload: dict[str, Any]) -> None:
        gate = self._social_gate.setdefault(
            profile_key, {"show_now_playing": None, "visibility": None, "friends": None})
        if "show_now_playing" in payload:
            gate["show_now_playing"] = bool(payload.get("show_now_playing"))
        if "visibility" in payload:
            gate["visibility"] = str(payload.get("visibility") or "") or None

    def _record_social_gate_friends(self, profile_key: str, body: dict[str, Any]) -> None:
        gate = self._social_gate.setdefault(
            profile_key, {"show_now_playing": None, "visibility": None, "friends": None})
        friends = body.get("friends")
        gate["friends"] = len(friends) if isinstance(friends, list) else 0
        # Learning the count can be the moment the gate closes (the
        # last friend was removed): retire any live presence then,
        # not whenever some later presence call happens to arrive.
        self._retire_social_presence_if_gated(profile_key)

    def _retire_social_presence_if_gated(self, profile_key: str) -> None:
        """When the §3.3 gate has closed on a profile whose presence
        this node already pushed, retire that presence: drop any
        remembered-but-unsent payload (it must never be sent) and
        clear the live row on the pools. A failed clear keeps the
        live marker, so the next trigger (a publish, a friends
        fetch, a gated call, a flush) retries it; a row that never
        gets cleared still expires server-side within 5 minutes and
        is never served to a viewer the tightened visibility
        excludes. Runs wherever the node learns of the closing:
        publish, friends recording, a gated presence call, a flush."""
        if profile_key not in self._social_presence:
            return
        if not self._social_gate_blocks_presence(profile_key):
            return
        # The gate check itself can retire (its on-demand friends
        # fetch records the count, which re-enters here): re-read
        # the state instead of acting on the pre-check snapshot.
        state = self._social_presence.get(profile_key)
        if state is None:
            return
        self._cancel_social_presence_flush(profile_key)
        state["payload"] = {}
        state["sent"] = True
        if not state.get("live"):
            self._social_presence.pop(profile_key, None)
            return
        result, _status = self._social_write(
            lambda c: c.clear_social_presence(profile_key), all_must_succeed=True)
        if result.get("ok"):
            self._social_presence.pop(profile_key, None)

    def _move_social_profile_state(self, old_key: str, new_key: str) -> None:
        """Reclaim rebinds a profile to a new profile_key: the gate
        state and any presence state this node holds follow it, so
        a reclaimed profile keeps its gate (and a pending flush
        keeps its target) instead of starting over ungated."""
        if not old_key or not new_key or old_key == new_key:
            return
        gate = self._social_gate.pop(old_key, None)
        if gate is not None:
            self._social_gate[new_key] = gate
        self._cancel_social_presence_flush(old_key)
        state = self._social_presence.pop(old_key, None)
        if state is not None:
            self._social_presence[new_key] = state
            self._schedule_social_presence_flush(new_key)
        cached = self._social_friends_cache.pop(old_key, None)
        if cached is not None:
            self._social_friends_cache[new_key] = cached

    def _social_gate_blocks_presence(self, profile_key: str) -> bool:
        """True when §3.3 says this node must not transmit the
        profile's presence at all: show_now_playing is off, or the
        profile is not public and nobody may read it (zero accepted
        friends). An unknown friend count for a non-public profile
        is learned on demand through the friends path; when it
        cannot be learned, the gate fails closed — presence is the
        privacy-sensitive direction."""
        gate = self._social_gate.get(profile_key)
        if not gate:
            return False
        if gate.get("show_now_playing") is False:
            return True
        visibility = gate.get("visibility")
        if visibility and visibility != "public":
            friends = gate.get("friends")
            if friends is None:
                _payload, status = self.local_social_list_friends(profile_key)
                if status != 200:
                    return True
                friends = (self._social_gate.get(profile_key) or {}).get("friends")
            if not friends:
                return True
        return False

    # -- social presence debounce / trailing flush ----------------------
    def _cancel_social_presence_flush(self, profile_key: str) -> None:
        timer = self._social_presence_timers.pop(profile_key, None)
        if timer is not None:
            try:
                timer.cancel()
            except Exception:
                pass

    def _drop_social_presence(self, profile_key: str) -> None:
        """Forget a profile's presence state entirely: no pending
        payload may flush later for a cleared or deleted profile."""
        self._cancel_social_presence_flush(profile_key)
        self._social_presence.pop(profile_key, None)

    def _schedule_social_presence_flush(self, profile_key: str) -> None:
        """Arm the trailing flush for the state's ``flush_after``
        moment (one timer per profile; re-arming is a no-op while
        one is pending, because flush_after has not moved)."""
        if profile_key in self._social_presence_timers:
            return
        state = self._social_presence.get(profile_key)
        if state is None or state.get("sent"):
            return
        delay = float(state.get("flush_after") or 0.0) - self.social_clock()
        timer = self.social_timer_factory(
            delay, self._flush_social_presence, (profile_key,))
        self._social_presence_timers[profile_key] = timer
        timer.start()

    @_social_locked
    def _flush_social_presence(self, profile_key: str) -> None:
        """Trailing flush: send the payload the debounce remembered.
        Runs on the flush timer, under the social lock, so the gate
        check and the write are one critical section — a clear or a
        gate-closing publish on another thread cannot interleave
        and be undone by this write. A gated payload is retired,
        never sent; a failed send retries one window later while
        the payload is still fresher than the pools' presence TTL."""
        self._social_presence_timers.pop(profile_key, None)
        state = self._social_presence.get(profile_key)
        if state is None or state.get("sent"):
            return
        if self._social_gate_blocks_presence(profile_key):
            self._retire_social_presence_if_gated(profile_key)
            return
        now = self.social_clock()
        if now < float(state.get("flush_after") or 0.0):
            # Fired early (the clock moved): wait out the window.
            self._schedule_social_presence_flush(profile_key)
            return
        if now - float(state.get("at") or 0.0) >= _SOCIAL_PRESENCE_TTL_S:
            # Staler than anything the pools would still serve.
            state["sent"] = True
            return
        payload = state.get("payload") or {}
        result, _status = self._social_write(
            lambda c: c.update_social_presence(profile_key, payload))
        if result.get("ok"):
            state["at"] = now
            state["sent"] = True
            state["live"] = True
        else:
            state["flush_after"] = now + _SOCIAL_PRESENCE_DEBOUNCE_S
            self._schedule_social_presence_flush(profile_key)

    @_social_locked
    def local_social_publish_profile(self, body: dict[str, Any]) -> tuple[dict[str, Any], int]:
        """POST /local/social/profile: upsert SoulSync's profile on
        every enabled pool. The body is the profile fields plus
        ``profile_key``; the key addresses the pool route and is not
        part of the forwarded payload."""
        if not self.pools():
            return {"ok": False, "error": "no_pool_configured"}, 400
        profile_key = str(body.get("profile_key") or "") if isinstance(body, dict) else ""
        if not profile_key:
            return {"ok": False, "error": "profile_key_required"}, 400
        payload = {k: v for k, v in body.items() if k != "profile_key"}
        result, status = self._social_write(
            lambda c: c.publish_social_profile(profile_key, payload))
        if result.get("ok"):
            # The publish is what this node knows of the profile's
            # §3.3 gate state (visibility / show_now_playing), and
            # the pool's owner view names the SIN profile id a later
            # reclaim will address this profile by.
            self._record_social_gate_publish(profile_key, payload)
            view = result.get("result")
            if isinstance(view, dict) and view.get("id"):
                self._social_profile_ids[str(view["id"])] = profile_key
            if payload.get("show_now_playing") is False:
                # SIN deleted the presence row in the publish
                # transaction; just forget the local state.
                self._drop_social_presence(profile_key)
            else:
                # A publish that tightens visibility can close the
                # gate on presence already pushed: retire it here.
                self._retire_social_presence_if_gated(profile_key)
        return result, status

    @_social_locked
    def local_social_reclaim_profile(self, payload: dict[str, Any]) -> tuple[dict[str, Any], int]:
        """POST /local/social/profile/reclaim: forward SoulSync's
        Ed25519-signed reclaim (built after a portal key rotation) to
        every enabled pool; the pool verifies the owner signature and
        rebinds the profile, handle and friend graph intact. The
        node's own gate / presence state follows the profile to its
        new profile_key (the reclaim names the profile by SIN id,
        which the publish recorded against the old key)."""
        if not self.pools():
            return {"ok": False, "error": "no_pool_configured"}, 400
        if not isinstance(payload, dict) or not payload:
            return {"ok": False, "error": "reclaim_payload_required"}, 400
        result, status = self._social_write(lambda c: c.reclaim_social_profile(payload))
        if result.get("ok"):
            profile_id = str(payload.get("profile_id") or "")
            new_key = str(payload.get("new_profile_key") or "")
            old_key = self._social_profile_ids.get(profile_id)
            if profile_id and new_key:
                self._social_profile_ids[profile_id] = new_key
            if old_key:
                self._move_social_profile_state(old_key, new_key)
        return result, status

    @_social_locked
    def local_social_rotate_code(self, profile_key: str) -> tuple[dict[str, Any], int]:
        """POST /local/social/profile/rotate-code: rotate the
        profile's friend code on every enabled pool."""
        if not self.pools():
            return {"ok": False, "error": "no_pool_configured"}, 400
        if not profile_key:
            return {"ok": False, "error": "profile_key_required"}, 400
        return self._social_write(lambda c: c.rotate_social_friend_code(profile_key))

    @_social_locked
    def local_social_delete_profile(self, profile_key: str) -> tuple[dict[str, Any], int]:
        """DELETE /local/social/profile: unpublish the profile from
        every enabled pool (all must succeed-or-404, like catalog
        unpublish), and drop its local presence/friends state."""
        if not self.pools():
            return {"ok": False, "error": "no_pool_configured"}, 400
        if not profile_key:
            return {"ok": False, "error": "profile_key_required"}, 400
        payload, status = self._social_write(
            lambda c: c.unpublish_social_profile(profile_key), all_must_succeed=True)
        if payload.get("ok"):
            self._drop_social_presence(profile_key)
            self._social_gate.pop(profile_key, None)
            for pid, key in list(self._social_profile_ids.items()):
                if key == profile_key:
                    del self._social_profile_ids[pid]
            self._invalidate_social_friends_cache()
        return payload, status

    @_social_locked
    def local_social_update_presence(self, profile_key: str,
                                     payload: dict[str, Any]) -> tuple[dict[str, Any], int]:
        """POST /local/social/presence: Now Playing heartbeat.

        Two guards run before anything is transmitted. The §3.3
        gate: when this node knows the profile's show_now_playing
        is off, or the profile is not public and has no accepted
        friend who could read it, the payload goes nowhere (and is
        not remembered for a later flush either) — the call still
        reports success, with ``gated`` saying why nothing moved.
        The debounce: at most one pool push per
        _SOCIAL_PRESENCE_DEBOUNCE_S per profile; a push inside the
        window only replaces the remembered latest payload, and the
        trailing flush sends that payload when the window closes,
        so a final update (a track change followed by silence) is
        never lost."""
        if not self.pools():
            return {"ok": False, "error": "no_pool_configured"}, 400
        if not profile_key:
            return {"ok": False, "error": "profile_key_required"}, 400
        if self._social_gate_blocks_presence(profile_key):
            # Retire whatever of ours is on the pools (the retire
            # drops any remembered payload and clears the live row;
            # the show_now_playing-off case rarely lands here — the
            # publish that turned it off already dropped the state,
            # and SIN deleted the row in that transaction).
            self._retire_social_presence_if_gated(profile_key)
            return {"ok": True, "gated": True}, 200
        now = self.social_clock()
        state = self._social_presence.get(profile_key)
        if state is not None and now - float(state.get("at") or 0.0) < _SOCIAL_PRESENCE_DEBOUNCE_S:
            state["payload"] = payload
            state["sent"] = False
            state["flush_after"] = float(state.get("at") or 0.0) + _SOCIAL_PRESENCE_DEBOUNCE_S
            self._schedule_social_presence_flush(profile_key)
            return {"ok": True, "debounced": True}, 200
        result, status = self._social_write(
            lambda c: c.update_social_presence(profile_key, payload))
        if result.get("ok"):
            self._cancel_social_presence_flush(profile_key)
            self._social_presence[profile_key] = {
                "at": now, "payload": payload, "sent": True,
                "live": True, "flush_after": now}
        return result, status

    @_social_locked
    def local_social_clear_presence(self, profile_key: str) -> tuple[dict[str, Any], int]:
        """DELETE /local/social/presence: clear Now Playing on every
        enabled pool immediately (never debounced), and drop any
        debounce state for the profile — including a pending flush,
        which must not resurrect what was just cleared."""
        if not self.pools():
            return {"ok": False, "error": "no_pool_configured"}, 400
        if not profile_key:
            return {"ok": False, "error": "profile_key_required"}, 400
        self._drop_social_presence(profile_key)
        return self._social_write(
            lambda c: c.clear_social_presence(profile_key), all_must_succeed=True)

    @_social_locked
    def local_social_search(self, q: str, limit: int, offset: int) -> tuple[dict[str, Any], int]:
        """GET /local/social/search: query every enabled pool and
        merge, deduping by profile id (falling back to handle): the
        same profile published to more than one pool is one result.

        Each pool is paged through its result set for the query
        (SIN pages at 50, so the node asks page by page until the
        pool's reported total is held), the merged unique list is
        cut to the requested page, and ``total`` is the size of
        that merged list — each profile counted exactly once. SIN
        caps offsets at 1000, so a pool reporting more matches than
        its API can page to cannot be held in full: the response
        then carries ``truncated`` and the total is a floor, said
        out loud rather than silently. A pool that errors anywhere
        (including answering with a malformed body) contributes
        nothing and is named in ``errors``; the page never exceeds
        ``limit``."""
        pools = self.pools()
        if not pools:
            return {"ok": False, "error": "no_pool_configured"}, 400
        limit = max(0, int(limit))
        offset = max(0, int(offset))
        merged: list[dict[str, Any]] = []
        seen: set[str] = set()
        errors: dict[str, str] = {}
        first_error: str | None = None
        answered = False
        truncated = False
        for pool in pools:
            client = self.pool_client(pool)
            fetched: list[dict[str, Any]] = []
            reported_total = 0
            failed = False
            for page in range(_SOCIAL_SEARCH_MAX_PAGES):
                try:
                    body = client.search_social_profiles(
                        q, _SOCIAL_SEARCH_PAGE, page * _SOCIAL_SEARCH_PAGE)
                    if not isinstance(body, dict):
                        raise ValueError("pool search returned a non-object body")
                    raw_results = body.get("results") or []
                    if not isinstance(raw_results, list):
                        raise ValueError("pool search results are not a list")
                    reported_total = int(body.get("total") or 0)
                except Exception as err:
                    errors[str(pool["id"])] = str(err)
                    if first_error is None:
                        first_error = str(err)
                    failed = True
                    break
                rows = [item for item in raw_results if isinstance(item, dict)]
                fetched.extend(rows)
                if not rows or len(fetched) >= reported_total:
                    break
            if failed:
                continue
            answered = True
            if len(fetched) < reported_total:
                truncated = True
            for item in fetched:
                dedupe_key = str(item.get("id") or item.get("handle") or "")
                if dedupe_key:
                    if dedupe_key in seen:
                        continue
                    seen.add(dedupe_key)
                merged.append(item)
        if not answered:
            return {"ok": False, "error": first_error or "search_failed", "results": []}, 502
        out: dict[str, Any] = {
            "results": merged[offset:offset + limit] if limit else [],
            "total": len(merged),
        }
        if truncated:
            out["truncated"] = True
        if errors:
            out["errors"] = errors
        return out, 200

    @_social_locked
    def local_social_get_profile(self, handle: str, as_profile_key: str = "") -> tuple[dict[str, Any], int]:
        """GET /local/social/profile/<handle>: one profile by handle,
        projected by the pool for the viewer ``as_profile_key``."""
        return self._social_read(lambda c: c.get_social_profile(handle, as_profile_key))

    @_social_locked
    def local_social_get_profile_by_code(self, code: str) -> tuple[dict[str, Any], int]:
        """GET /local/social/profile/code/<code>: the preview card
        for a friend code."""
        return self._social_read(lambda c: c.get_social_profile_by_code(code))

    @_social_locked
    def local_social_list_friends(self, profile_key: str) -> tuple[dict[str, Any], int]:
        """GET /local/social/friends: the profile's friends /
        incoming / outgoing, cached in memory for
        _SOCIAL_FRIENDS_CACHE_S per profile_key (SoulSync polls this
        for live presence; any friend mutation clears the cache)."""
        if not self.pools():
            return {"ok": False, "error": "no_pool_configured"}, 400
        if not profile_key:
            return {"ok": False, "error": "profile_key_required"}, 400
        cached = self._social_friends_cache.get(profile_key)
        if cached is not None and self.social_clock() - cached[0] < _SOCIAL_FRIENDS_CACHE_S:
            self._record_social_gate_friends(profile_key, cached[1])
            return cached[1], 200
        payload, status = self._social_read(lambda c: c.list_social_friends(profile_key))
        if status == 200:
            self._social_friends_cache[profile_key] = (self.social_clock(), payload)
            self._record_social_gate_friends(profile_key, payload)
        return payload, status

    @_social_locked
    def local_social_request_friend(self, profile_key: str, target_handle: str = "",
                                    target_code: str = "") -> tuple[dict[str, Any], int]:
        """POST /local/social/friends/request: send a friend request
        by @handle or friend code; invalidates the friends cache."""
        if not self.pools():
            return {"ok": False, "error": "no_pool_configured"}, 400
        if not profile_key:
            return {"ok": False, "error": "profile_key_required"}, 400
        payload, status = self._social_write(
            lambda c: c.request_social_friend(profile_key, target_handle, target_code))
        if payload.get("ok"):
            self._invalidate_social_friends_cache()
        return payload, status

    @_social_locked
    def local_social_respond_friend(self, profile_key: str, friendship_id: str,
                                    action: str) -> tuple[dict[str, Any], int]:
        """POST /local/social/friends/respond: accept / decline /
        block a request; invalidates the friends cache."""
        if not self.pools():
            return {"ok": False, "error": "no_pool_configured"}, 400
        if not profile_key:
            return {"ok": False, "error": "profile_key_required"}, 400
        if not friendship_id:
            return {"ok": False, "error": "friendship_id_required"}, 400
        payload, status = self._social_write(
            lambda c: c.respond_social_friend(profile_key, friendship_id, action))
        if payload.get("ok"):
            self._invalidate_social_friends_cache()
        return payload, status

    @_social_locked
    def local_social_remove_friend(self, profile_key: str, friendship_id: str) -> tuple[dict[str, Any], int]:
        """POST /local/social/friends/remove: unfriend / cancel /
        unblock (all pools must succeed-or-404, like a delete);
        invalidates the friends cache."""
        if not self.pools():
            return {"ok": False, "error": "no_pool_configured"}, 400
        if not profile_key:
            return {"ok": False, "error": "profile_key_required"}, 400
        if not friendship_id:
            return {"ok": False, "error": "friendship_id_required"}, 400
        payload, status = self._social_write(
            lambda c: c.remove_social_friend(profile_key, friendship_id),
            all_must_succeed=True)
        if payload.get("ok"):
            self._invalidate_social_friends_cache()
        return payload, status

    @_social_locked
    def local_social_block(self, profile_key: str, target_handle: str) -> tuple[dict[str, Any], int]:
        """POST /local/social/friends/block: block a person by @handle,
        friend or not; invalidates the friends cache."""
        if not self.pools():
            return {"ok": False, "error": "no_pool_configured"}, 400
        if not profile_key:
            return {"ok": False, "error": "profile_key_required"}, 400
        if not target_handle:
            return {"ok": False, "error": "target_handle_required"}, 400
        payload, status = self._social_write(
            lambda c: c.block_social_profile(profile_key, target_handle))
        if payload.get("ok"):
            self._invalidate_social_friends_cache()
        return payload, status

    @_social_locked
    def local_social_report(self, body: dict[str, Any]) -> tuple[dict[str, Any], int]:
        """POST /local/social/reports: hand a report to every pool. A
        pool that doesn't know the profile or playlist answers
        not_found; one that does is enough. Nothing of it is kept or
        logged here: it can hold messages the reporter chose to send."""
        if not self.pools():
            return {"ok": False, "error": "no_pool_configured"}, 400
        if not isinstance(body, dict) or not body.get("kind"):
            return {"ok": False, "error": "kind_required"}, 400
        return self._social_write(lambda c: c.send_social_report(body))

    @_social_locked
    def local_social_send_message(self, body: dict[str, Any]) -> tuple[dict[str, Any], int]:
        """POST /local/social/messages: queue one sealed box for a
        friend of one of our profiles. The body is the SIN envelope
        verbatim (profile_key, recipient_profile_id, id, ciphertext,
        nonce, timestamp, nonce_token) — SoulSync seals, the node
        forwards untouched, the pool enforces friends-only. A coded
        refusal (not_friends, queue_full) surfaces with its code via
        the write fan-out; a duplicate send is the pool's success."""
        if not self.pools():
            return {"ok": False, "error": "no_pool_configured"}, 400
        if not isinstance(body, dict) or not str(body.get("profile_key") or ""):
            return {"ok": False, "error": "profile_key_required"}, 400
        return self._social_write(lambda c: c.send_social_message(body))

    @_social_locked
    def local_social_fetch_messages(self, profile_key: str, cursor: str = "") -> tuple[dict[str, Any], int]:
        """GET /local/social/messages: one page of undelivered sealed
        boxes addressed to one of our profiles, oldest first."""
        if not self.pools():
            return {"ok": False, "error": "no_pool_configured"}, 400
        if not profile_key:
            return {"ok": False, "error": "profile_key_required"}, 400
        return self._social_read(
            lambda c: c.fetch_social_messages(profile_key, cursor))

    @_social_locked
    def local_social_ack_messages(self, profile_key: str, ids: Any) -> tuple[dict[str, Any], int]:
        """POST /local/social/messages/ack: tell every pool the named
        boxes are stored locally; the pools stamp them and sweep them
        after the grace window. Ids not addressed to this profile are
        ignored pool-side."""
        if not self.pools():
            return {"ok": False, "error": "no_pool_configured"}, 400
        if not profile_key:
            return {"ok": False, "error": "profile_key_required"}, 400
        clean = [str(i) for i in ids] if isinstance(ids, list) else []
        return self._social_write(
            lambda c: c.ack_social_messages(profile_key, clean))

    @_social_locked
    def local_social_baselines(self) -> tuple[dict[str, Any], int]:
        """GET /local/social/baselines: the pool's global genre /
        obscurity baselines, cached in memory for
        _SOCIAL_BASELINES_CACHE_S (SIN composes them weekly and
        serves them with a 1h cache header; the node's hour matches)."""
        if not self.pools():
            return {"ok": False, "error": "no_pool_configured"}, 400
        cached = self._social_baselines_cache
        if cached is not None and self.social_clock() - cached[0] < _SOCIAL_BASELINES_CACHE_S:
            return cached[1], 200
        payload, status = self._social_read(lambda c: c.get_social_baselines())
        if status == 200:
            self._social_baselines_cache = (self.social_clock(), payload)
        return payload, status

    # -- metadata network (relay transport, DESIGN-METADATA.md section 10) --
    def _meta_relay_url(self) -> str:
        # Presence of the key is what counts as explicit: a stored
        # value is the user's choice; only a node that has never
        # set one gets the shipped production default. Two stored
        # shapes both resolve to "" (dial nowhere, fail closed):
        # an empty string, which is a deliberate blanking, and a
        # null — which is NOT read as a deliberate choice (it
        # usually arrives via a settings round-trip that dropped
        # the value) but lands in the same place via the `or`
        # below, rather than silently reviving the default.
        if "meta_relay_url" in self.store.settings:
            return str(self.store.settings.get("meta_relay_url") or "").strip()
        return _DEFAULT_META_RELAY_URL

    def _meta_node_mode(self) -> str:
        return normalize_mode(self.store.settings.get("meta_node_mode"))

    def _relay_token(self, *, force: bool = False) -> str:
        """A current pool access token for the relay hello.

        The relay authenticates with the SIN exchange token (section
        10): the first enabled pool's client exchanges as usual, and
        the token must carry the meta:read scope the pools now grant.
        Anything else (no pool, legacy pool, missing scope) is a
        connect failure the relay client backs off on. With
        ``force``, the exchange is never served from the client's
        cache — the re-auth path's requirement (§10)."""
        pools = self.pools()
        if not pools:
            raise RelayError("no pool joined: the relay hello needs a pool key exchange")
        client = self.pool_client(pools[0])
        client.exchange(force=force)
        token = client.auth_state.get("access_token")
        if not token:
            raise RelayError("pool exchange produced no access token (legacy pool?)")
        scopes = client.auth_state.get("scopes") or []
        if "meta:read" not in scopes:
            # Missing or empty scope lists mean the token cannot be
            # shown to carry meta:read (a legacy pool records none):
            # fail here with the clear diagnosis instead of letting
            # the relay refuse a hello it was never entitled to make.
            raise RelayError("pool access token does not carry the meta:read scope")
        return str(token)

    def _relay_token_fresh(self) -> str:
        """The relay client's fresh-token provider: a forced exchange
        (§10 — every in-band re-authentication is preceded by a fresh
        exchange, which is also the revocation list's delivery
        moment). Handing re-auth the CACHED token instead was gate
        M4: the relay acks the same expiry, the client's re-auth
        loop recomputes a past-due delay, and it re-auths once per
        round trip for ~90 seconds."""
        return self._relay_token(force=True)

    def _meta_issuer_key(self) -> Any | None:
        """The token issuer's Ed25519 public key, from the optional
        meta_issuer_public_key setting (base64url raw key or PEM), for
        verifying relay-carried revocation lists and exchange-carried
        attestations. Unset or unparsable means the client cannot
        verify lists and drops them — the relay still enforces its
        own verified copy at hello. The silence here is deliberate
        (a lookup must not raise); the LOUD version of this state is
        _issuer_key_note in relay_status (gate S6)."""
        raw = str(self.store.settings.get("meta_issuer_public_key") or "").strip()
        if not raw:
            return None
        from .revocations import parse_issuer_public_key

        return parse_issuer_public_key(raw)

    def _revocation_store(self) -> RevocationStore:
        """The node's ONE revocation store (§9/§10), shared by the
        relay client (welcome/push lists), the pool clients
        (exchange-carried lists), and the meta store (admission,
        re-serve filtering, cache purge) — a list learned on any
        channel is the list every enforcement point reads. Its
        per-issuer high-water marks AND the signed lists that
        earned them persist in the state dir, the lists re-verified
        against the issuer key on load: rollback protection (§10)
        and enforcement itself must survive restarts and network
        toggles, each of which builds a fresh relay client."""
        if self._shared_revocation_store is None:
            self._shared_revocation_store = RevocationStore(
                persist_path=self.store.dir / "meta_revocations.json",
                issuer_key_provider=self._meta_issuer_key)
        return self._shared_revocation_store

    def _purge_revoked_from_cache(self, applied: Any) -> None:
        """A NEW verified revocation list landed (relay push or pool
        exchange): the named keys' cached batches die now (§10),
        not at some later sweep. Only when a meta store exists —
        a list must not conjure the store file into being on a node
        that never built one. Failure-isolated: the purge is
        defense in depth (admission and the read filter also check),
        and it must never break the channel that delivered the list."""
        if not self._meta_store_created():
            return
        try:
            self.meta_store().purge_revoked(set(applied.keys))
        except Exception:  # noqa: BLE001, S110 - see docstring
            pass

    def _note_exchange_revocations(self, payload: Any) -> None:
        """PoolClient revocation sink (§10): a token exchange
        response's revocation list, verified against the issuer key
        and applied to the shared store at its sequence. The
        exchange is the issuer's own endpoint — the one delivery
        channel a withholding relay does not sit on — so this is
        what bounds a withheld revocation's delay to one token
        lifetime. (The portal emitting the field is the known
        portal follow-up; pools that don't send it change nothing.)
        """
        applied = self._revocation_store().apply(
            payload, self._meta_issuer_key())
        if applied is not None:
            self._purge_revoked_from_cache(applied)

    def _new_relay_client(self) -> RelayClient:
        return RelayClient(
            self.identity,
            url_provider=self._meta_relay_url,
            mode_provider=self._meta_node_mode,
            token_provider=self._relay_token,
            issuer_key_provider=self._meta_issuer_key,
            revocation_store=self._revocation_store(),
            revocations_applied=self._purge_revoked_from_cache,
            fresh_token_provider=self._relay_token_fresh,
        )

    def sync_relay_client(self) -> dict[str, Any]:
        """Start or stop the relay client to match the settings.

        The metadata network is its own switch: settings meta_network
        (default off) plus a relay URL. With the switch off, or no URL,
        the client stops and nothing connects anywhere. With it on, the
        client runs; a URL or mode change kicks the live session so it
        re-hellos with the new values. Idempotent; the scheduler calls
        it every tick so dashboard changes land without a restart."""
        want = bool(self.store.settings.get("meta_network", False)) and bool(self._meta_relay_url())
        stop_client: RelayClient | None = None
        with self._relay_lock:
            client = self._relay_client
            if want:
                if client is None:
                    client = self._relay_client = self._new_relay_client()
                    client.start()
                elif not client.is_alive():
                    client.start()
                elif client.session_params is not None and client.session_params != (
                    self._meta_relay_url(),
                    self._meta_node_mode(),
                ):
                    client.kick()
            elif client is not None:
                stop_client = client
        # The stop runs OUTSIDE the lock: stop() joins the connection
        # thread, and holding _relay_lock across that join would stall
        # every relay_status() for its duration. The reference is only
        # dropped once stop() confirms the thread is dead; a client
        # that is still winding down keeps its reference, so the next
        # tick retries the stop instead of spawning a replacement that
        # would duel the survivor at the relay.
        if stop_client is not None and stop_client.stop():
            with self._relay_lock:
                if self._relay_client is stop_client:
                    self._relay_client = None
        # Answering is its own opt-in, separate from the network
        # switch and from every SIN switch: the query handler is
        # registered only while BOTH meta_network and meta_answering
        # are on, and removed the moment either turns off. The
        # responder re-reads the node mode per query, so a mode
        # change needs no rewiring here.
        with self._relay_lock:
            client = self._relay_client
        if client is not None:
            # One handler serves both networks' asks: it dispatches
            # on the query kind, and each side keeps its own gate
            # (meta_answering for claims, hear_answering for Hear).
            want_handler = want and (
                self.meta_answering() or self.hear_answering())
            client.set_query_handler(
                self._meta_query_handler if want_handler else None)
        return self.relay_status()

    def stop_relay_client(self) -> None:
        with self._relay_lock:
            client = self._relay_client
        if client is not None and client.stop():
            with self._relay_lock:
                if self._relay_client is client:
                    self._relay_client = None

    def _issuer_key_note(self) -> str | None:
        """Gate S6, the loud version of _meta_issuer_key's silence:
        with no usable issuer key, EVERY attestation an exchange
        delivers is dropped (this node's batches count zero support)
        and EVERY revocation list is dropped (no local enforcement;
        only the relay's own hello check remains) — a node in that
        state must not look identical to a healthy one in status.
        None when a key is configured and parses."""
        raw = str(self.store.settings.get("meta_issuer_public_key") or "").strip()
        if raw and self._meta_issuer_key() is not None:
            return None
        if not raw:
            return (
                "meta_issuer_public_key is not set: binding "
                "attestations and revocation lists cannot be "
                "verified, so this node drops them all — its "
                "batches count zero support and revocation is "
                "enforced only by the relay at hello, never locally"
            )
        return (
            "meta_issuer_public_key does not parse as an Ed25519 "
            "public key: binding attestations and revocation lists "
            "are dropped as unverifiable — this node's batches "
            "count zero support and revocation is not enforced "
            "locally"
        )

    def relay_status(self) -> dict[str, Any]:
        """Relay connection status for the dashboard and diagnostics."""
        enabled = bool(self.store.settings.get("meta_network", False))
        client = self._relay_client
        if client is None:
            return {
                "enabled": enabled,
                "answering": self.meta_answering(),
                "connected": False,
                "peers": None,
                "mode": self._meta_node_mode(),
                "relay_url": self._meta_relay_url(),
                "last_error": None,
                "revocations": None,
                "attestation_note": self._attestation_pool_note(),
                "issuer_note": self._issuer_key_note(),
            }
        status = client.status()
        status["enabled"] = enabled
        status["answering"] = self.meta_answering()
        status["attestation_note"] = self._attestation_pool_note()
        status["issuer_note"] = self._issuer_key_note()
        return status

    # -- metadata responder (claims store, DESIGN-METADATA.md section 5) --
    def meta_answering(self) -> bool:
        """The answering opt-in: settings meta_answering, default off,
        separate from meta_network and from every SIN switch."""
        return bool(self.store.settings.get("meta_answering", False))

    # -- Hear (song identification, design-hear.md) ----------------------

    def hear_answering(self) -> bool:
        """Hear answering is its own toggle (design section 7),
        separate from metadata answering — but until the user changes
        it, it MIRRORS the instance's metadata-answering choice:
        settings hear_answering wins when present, meta_answering is
        the default it mirrors."""
        if "hear_answering" in self.store.settings:
            return bool(self.store.settings.get("hear_answering"))
        return self.meta_answering()

    def hear_data_dir(self) -> Path:
        """The Hear data folder: the node's hear_data_dir setting
        when set, else the node state dir (the node's general data
        directory — there is no separate general data-dir setting,
        so the state dir is what the override overrides)."""
        raw = str(self.store.settings.get("hear_data_dir") or "").strip()
        return Path(raw) if raw else self.store.dir

    def _hear_store_obj(self) -> HearStore:
        if self._hear_store is None:
            with self._meta_construct_lock:
                if self._hear_store is None:
                    self._hear_store = HearStore(self.hear_data_dir())
        return self._hear_store

    def _hear_responder_obj(self) -> HearResponder:
        if self._hear_responder is None:
            with self._meta_construct_lock:
                if self._hear_responder is None:
                    self._hear_responder = HearResponder(
                        store_provider=self._hear_store_obj,
                        answering_enabled=self.hear_answering,
                        mode_provider=self._meta_node_mode)
        return self._hear_responder

    def _hear_querier_obj(self) -> HearQuerier:
        if self._hear_querier is None:
            with self._meta_construct_lock:
                if self._hear_querier is None:
                    self._hear_querier = HearQuerier(
                        relay_provider=self._relay_client_or_none)
        return self._hear_querier

    def hear_status(self) -> dict[str, Any]:
        """GET /local/hear/status: real counts and bytes from the
        store, the folder they live in, and the answering toggle.
        An uncreated store reports zeros without creating the file, and
        so does one that can't be opened, with the reason."""
        store = self._hear_store_obj()
        error = None
        try:
            counts = store.status()
        except HearError as err:
            error = str(err)
            counts = {"tracks": 0, "landmarks": 0, "bytes_used": 0}
        return {
            "ok": error is None,
            **({"error": error} if error else {}),
            "tracks": counts["tracks"],
            "landmarks": counts["landmarks"],
            "bytes_used": counts["bytes_used"],
            "data_dir": str(store.dir),
            "answering_enabled": self.hear_answering(),
        }

    def hear_activity(self) -> dict[str, Any]:
        """GET /api/hear-activity: the live Hear page's poll — the
        hear_status counters plus the store's recent-activity ring
        (newest first) and the last minute's ingest pace."""
        status = self.hear_status()
        activity = self._hear_store_obj().activity
        status["events"] = activity.events()
        status["ingests_last_minute"] = activity.ingests_last_minute()
        return status

    def _record_hear_activity(self, kind: str, **fields: Any) -> None:
        """Feed the live Hear page from a seam that holds no store
        of its own. Best-effort by construction — the ring never
        raises, and a store that cannot be built here must not
        fail the work being observed either."""
        try:
            self._hear_store_obj().activity.record(kind, **fields)
        except Exception:  # noqa: BLE001 - observing must never break the work
            pass

    @staticmethod
    def _hear_format_version(payload: dict[str, Any]) -> int:
        """The payload's format_version, strictly (L4): absent means
        the current version; anything present must be a real int —
        a string or a float is a 400, never a silent coercion
        (1.5 must not become 1)."""
        if "format_version" not in payload or payload["format_version"] is None:
            return HEAR_FORMAT_VERSION
        value = payload["format_version"]
        if isinstance(value, bool) or not isinstance(value, int):
            raise HearError("format_version must be an integer")
        return value

    def hear_ingest(self, payload: Any) -> dict[str, Any]:
        """POST /local/hear/ingest: one track's fp v1 blob + identity
        from SoulSync. Idempotent per (track_id, format_version)."""
        if not isinstance(payload, dict):
            raise HearError("ingest body must be an object")
        track_id = payload.get("track_id")
        if not isinstance(track_id, str) or not track_id.strip():
            raise HearError("track_id is required")
        title = payload.get("title")
        artist = payload.get("artist")
        if not isinstance(title, str) or not title.strip():
            raise HearError("title is required")
        if not isinstance(artist, str) or not artist.strip():
            raise HearError("artist is required")
        blob_b64 = payload.get("blob_b64")
        if not isinstance(blob_b64, str) or not blob_b64:
            raise HearError("blob_b64 is required")
        try:
            blob = base64.b64decode(blob_b64, validate=True)
        except Exception as err:  # noqa: BLE001 - one honest error shape
            raise HearError("blob_b64 is not valid base64") from err
        duration = payload.get("duration_s")
        if duration is not None:
            try:
                duration = float(duration)
            except (TypeError, ValueError) as err:
                raise HearError("duration_s must be a number") from err
        provider_ids = payload.get("provider_ids")
        if provider_ids is not None and not isinstance(provider_ids, dict):
            raise HearError("provider_ids must be an object")
        out = self._hear_store_obj().ingest(
            track_id=track_id.strip(),
            recording_mbid=(str(payload["recording_mbid"])
                            if payload.get("recording_mbid") else None),
            title=title.strip(),
            artist=artist.strip(),
            album=(str(payload["album"]) if payload.get("album") else None),
            duration_s=duration,
            provider_ids=provider_ids,
            format_version=self._hear_format_version(payload),
            blob=blob,
            blob_digest=str(payload.get("blob_digest") or ""))
        return {"ok": True, **out}

    def hear_remove(self, payload: Any) -> dict[str, Any]:
        """POST /local/hear/remove: drop one track's blob + index."""
        if not isinstance(payload, dict):
            raise HearError("remove body must be an object")
        track_id = payload.get("track_id")
        if not isinstance(track_id, str) or not track_id.strip():
            raise HearError("track_id is required")
        removed = self._hear_store_obj().remove(
            track_id.strip(), self._hear_format_version(payload))
        return {"ok": True, "removed": removed}

    def hear_config(self, payload: Any) -> dict[str, Any]:
        """POST /local/hear/config: SoulSync settings writes through
        here (the answering toggle). The folder setting is owned by
        the node UI (set_hear_data_dir), not this surface."""
        if isinstance(payload, dict) and "answering_enabled" in payload:
            self.store.settings["hear_answering"] = bool(
                payload["answering_enabled"])
            self.store.save_settings()
            # The relay handler registration follows the toggle on
            # the next scheduler tick; run the sync now so the change
            # lands immediately, exactly as a dashboard toggle does.
            self.sync_relay_client()
        return self.hear_status()

    def set_hear_data_dir(self, raw: str) -> dict[str, Any]:
        """The node-UI folder setting: move the Hear store to the
        new folder and keep serving. MOVE is the choice (the blobs
        and identity metadata travel with the store file — derived
        data, but re-deriving it is a full library rescan on the
        SoulSync side, so moving is strictly better and the store's
        move is copy-then-delete with rollback to the old folder on
        failure). An empty value clears the override (back to the
        state dir), which is also a move."""
        new_dir = Path(raw.strip()) if raw and raw.strip() else self.store.dir
        store = self._hear_store_obj()
        # Move + settings write under one lock (L6), so the folder
        # the settings name is always the folder the store serves.
        with self._hear_dir_lock:
            store.move_to(new_dir)
            if new_dir == self.store.dir:
                self.store.settings.pop("hear_data_dir", None)
            else:
                self.store.settings["hear_data_dir"] = str(new_dir)
            self.store.save_settings()
        return self.hear_status()

    def hear_identify(self, payload: Any) -> dict[str, Any]:
        """POST /local/hear/identify: local match first (design
        section 6.2 — a strong local hit answers at once and the
        network never hears about it); else, when the caller asks
        for the network, the relay ask + section 6.4 merge."""
        if not isinstance(payload, dict):
            raise HearError("identify body must be an object")
        landmarks_b64 = payload.get("landmarks_b64")
        if not isinstance(landmarks_b64, str) or not landmarks_b64:
            raise HearError("landmarks_b64 is required")
        try:
            blob = base64.b64decode(landmarks_b64, validate=True)
        except Exception as err:  # noqa: BLE001
            raise HearError("landmarks_b64 is not valid base64") from err
        if len(blob) > HEAR_MAX_QUERY_BLOB_BYTES:
            # The size boundary for queries lives HERE, at the API
            # (M2): the matcher votes over the whole query exactly
            # as fpv1 does, so an absurd query is refused, never
            # silently truncated.
            raise HearError(
                f"query blob is {len(blob)} bytes, over the"
                f" {HEAR_MAX_QUERY_BLOB_BYTES}-byte ceiling")
        hit = self._hear_store_obj().match(blob)
        if hit is not None:
            self._record_hear_activity(
                "identify", result="hit", source="local",
                title=hit["recording"].get("title"),
                artist=hit["recording"].get("artist"))
            return {
                "ok": True,
                "tier": "match",
                "source": "local",
                "recording": hit["recording"],
                "track_id": hit["track_id"],
                "score": hit["best"],
                "margin": hit["best"] - hit["second_best"],
                "witnesses": 1,
                "blob_digest": hit["blob_digest"],
                # where the song was when the listening began
                "at_s": hit["at_s"],
            }
        if payload.get("network"):
            # L5, the contract's enforcement split, stated plainly:
            # the asking side's explicit network-ask setting is
            # SOULSYNC's, and SoulSync enforces it — it decides
            # whether `network` ever arrives true. The node does not
            # second-guess it with a duplicate setting of its own;
            # here, a true value plus a live relay client is the
            # whole gate, by design.
            merged = self._hear_querier_obj().ask(
                landmarks_b64, payload.get("duration_s"))
            if merged.get("tier") in ("match", "likely"):
                recording = merged.get("recording") or {}
                self._record_hear_activity(
                    "identify", result="hit", source="network",
                    title=recording.get("title"),
                    artist=recording.get("artist"))
                return {"ok": True, **{
                    k: v for k, v in merged.items()
                    if k != "asked_network"}}
        self._record_hear_activity("identify", result="miss")
        return {"ok": True, "tier": "none"}

    def meta_store(self) -> MetaStore:
        if self._meta_store is None:
            with self._meta_construct_lock:
                if self._meta_store is None:
                    self._meta_store = MetaStore(
                        self.store.dir,
                        revocations=self._revocation_store())
        return self._meta_store

    def _attestation_source(self) -> tuple[str | None, dict[str, Any] | None]:
        """(pool id, attestation) for the pool the relay session
        belongs to — the FIRST joined pool, the one _relay_token
        exchanges with (step 6's per-pool selection: the
        responder/builder embed the SESSION pool's attestation,
        because an attestation is one pool's signed statement and
        askers verify it against that pool's issuer; another
        pool's attestation embedded on this session would count
        zero support there, which is worse than embedding none).
        A pool client that raises degrades to 'no attestation'
        (SF-2 doctrine), never to a broken caller."""
        pools = self.pools()
        if not pools:
            return None, None
        pool = pools[0]
        try:
            attestation = self.pool_client(pool).current_attestation()
        except Exception:  # noqa: BLE001 - degrade, never break
            attestation = None
        return str(pool.get("id") or "pool"), attestation

    def _current_attestation(self) -> dict[str, Any] | None:
        """The node's current binding attestation (§9) for the
        relay session's pool: the verified one that pool's exchange
        last handed over, stored on its client's auth state. None
        when that pool's exchanges have delivered none — another
        pool's attestation is never substituted (per-pool
        selection, step 6)."""
        return self._attestation_source()[1]

    def _attestation_pool_note(self) -> str | None:
        """Visibility for the one multi-pool state that still costs
        support: the session pool has delivered NO attestation
        while another joined pool carries one. The node embeds
        none (per-pool selection), so its answers count zero
        support until the SESSION pool's exchange delivers its
        own — a state worth naming in relay_status rather than
        letting it pass as a healthy node. None when there is
        nothing to warn about."""
        pools = self.pools()
        if len(pools) < 2:
            return None
        session_id, attestation = self._attestation_source()
        if attestation is not None or session_id is None:
            return None
        for pool in pools[1:]:
            try:
                other = self.pool_client(pool).current_attestation()
            except Exception:  # noqa: BLE001 - degrade, never break
                other = None
            if other is not None:
                return (
                    f"pool {pool.get('id') or 'pool'} carries a "
                    f"binding attestation, but the relay session "
                    f"runs on pool {session_id}, which has delivered "
                    f"none: attestations are per-pool, so this "
                    f"node's answers count zero support until the "
                    f"session pool's exchange delivers its own"
                )
        return None

    def _meta_responder_obj(self) -> Responder:
        if self._meta_responder is None:
            with self._meta_construct_lock:
                if self._meta_responder is None:
                    self._meta_responder = Responder(
                        self.meta_store(), self.identity,
                        mode_provider=self._meta_node_mode,
                        attestation_provider=self._current_attestation)
        return self._meta_responder

    def _meta_store_created(self) -> bool:
        """The claims store exists (constructed in this process, or
        its file is already on disk). Status/due paths use this to
        stay store-free on nodes that never built one: opening the
        store would CREATE meta_claims.sqlite3 on a node with the
        whole metadata feature off."""
        return self._meta_store is not None or \
            (self.store.dir / META_DB_FILENAME).exists()

    def _meta_query_handler(self, query: dict[str, Any]) -> list[dict[str, Any]]:
        # The one relay query handler: identify asks go to the Hear
        # responder (gated on hear_answering), everything else to
        # the metadata responder. The handler is REGISTERED while
        # either network is answering (sync_relay_client), so each
        # side must gate ITSELF here (H2): the metadata responder
        # has no meta_answering self-check, and without this gate,
        # turning Hear answering on would silently re-enable
        # metadata answering against an explicit off.
        if isinstance(query, dict) and query.get("kind") == "identify":
            return self._hear_responder_obj().handle(query)
        if not self.meta_answering():
            return []
        return self._meta_responder_obj().handle(query)

    def _meta_builder(self, live_gate: bool = False) -> LibraryBuilder:
        # The live gate (stop at the next page if answering is
        # switched off mid-walk) applies to scheduler-started builds.
        # A manual rebuild is the user's explicit request and runs
        # regardless of the switch.
        return LibraryBuilder(
            self.soulsync(), self.identity, self.meta_store(),
            enabled_on=self.meta_answering if live_gate else None,
            attestation_provider=self._current_attestation)

    def meta_status(self) -> dict[str, Any]:
        if not self._meta_store_created():
            # No store yet: report the empty shape WITHOUT opening
            # one. A status read must not create the file on a node
            # that has the feature off (sync_meta_store's not-due
            # path lands here on every scheduler tick).
            return {
                "answering": self.meta_answering(),
                "mode": self._meta_node_mode(),
                "store": {"own_claims": 0, "own_subjects": 0,
                          "cached_batches": 0, "cached_claims": 0,
                          "legacy_aliases": 0},
                "build": {"last_status": None, "last_detail": None,
                          "last_run_at": None, "last_completed_at": None,
                          "last_full_completed_at": None,
                          "last_totals": {}, "walk_entity": "",
                          "full": True},
                "querier": {"cached_batches": 0, "cached_claims": 0,
                            "legacy_aliases": 0,
                            "revocations":
                                self._revocation_store().summary(),
                            "verification": {"unverified_claims": 0,
                                             "stale_verdicts": 0}},
            }
        builder = LibraryBuilder(None, self.identity, self.meta_store())
        return {
            "answering": self.meta_answering(),
            "mode": self._meta_node_mode(),
            "store": self.meta_store().counts(),
            "build": builder.status(),
            "querier": self._meta_querier_obj().status(),
        }

    def preview_answers(self, query: Any) -> dict[str, Any]:
        """Exactly what the responder would answer for this query —
        the same code path the relay handler runs, for the node's
        own UI/API ("what your node would answer")."""
        batches = self._meta_responder_obj().handle(
            query if isinstance(query, dict) else {})
        return {
            "ok": True,
            "mode": self._meta_node_mode(),
            "answering": self.meta_answering(),
            "batches": batches,
        }

    # -- metadata querier (asking, DESIGN-METADATA.md section 6) ---------

    def _meta_fetchers(self) -> dict[str, Any]:
        """§7's fetcher set: MusicBrainz (the node's configured
        base URL, pacing and user agent — verification traffic is
        the node's own, under the same etiquette as every other
        MusicBrainz call it makes), Deezer's public lookup, and
        Spotify as the explicit not-configured stub (the
        credential route is §13 step 6's open sub-decision)."""
        return {
            "musicbrainz": MusicBrainzFetcher(
                self.config.musicbrainz_user_agent,
                base_url=self.config.musicbrainz_base_url,
                min_interval_s=self.config.musicbrainz_min_interval_s,
                pacer=self._musicbrainz_pacer),
            "deezer": DeezerFetcher(),
            "spotify": SpotifyFetcher(),
        }

    def _relay_client_or_none(self) -> RelayClient | None:
        with self._relay_lock:
            return self._relay_client

    def _own_attestation_issuer(self) -> str | None:
        """The issuer id of this node's own current attestation —
        the TRUSTED issuer for §9 admission: the configured issuer
        key speaks for this issuer and no other, and a batch
        attestation earns standing only when its signature
        verifies under that pair (MF-1). None — this node holds
        no attestation of its own yet — means nothing can verify,
        so every batch admits at zero support."""
        attestation = self._current_attestation()
        if attestation is None:
            return None
        issuer = attestation.get("issuer")
        return issuer if isinstance(issuer, str) and issuer else None

    def _meta_querier_obj(self) -> Querier:
        if self._meta_querier is None:
            with self._meta_construct_lock:
                if self._meta_querier is None:
                    store = self.meta_store()
                    self._meta_querier = Querier(
                        store, self.identity,
                        relay_provider=self._relay_client_or_none,
                        verifier=Verifier(store, self._meta_fetchers()),
                        responder=self._meta_responder_obj(),
                        issuer_key_provider=self._meta_issuer_key,
                        own_issuer_provider=self._own_attestation_issuer)
        return self._meta_querier

    def meta_query(self, payload: Any) -> dict[str, Any]:
        """One ask through the querier (POST /local/meta/query):
        {kind, mode: exact|text, subjects|terms, network?}. Bad
        asks are an error dict, never an exception. Asking does
        NOT require the answering opt-in — asking and answering
        are separate consents (§5); the relay client only exists
        while meta_network is on, and without it the querier
        answers from local data + cache alone."""
        if not isinstance(payload, dict):
            return {"ok": False, "error": "query body must be an object"}
        kind = payload.get("kind")
        if kind not in ("artist", "album", "track"):
            return {"ok": False,
                    "error": "kind must be artist, album or track"}
        mode = payload.get("mode") or "exact"
        network = payload.get("network") is not False
        querier = self._meta_querier_obj()
        if mode == "exact":
            subjects = payload.get("subjects")
            if not isinstance(subjects, list) or not subjects:
                return {"ok": False,
                        "error": "exact queries need a non-empty "
                                 "subjects list"}
            out = querier.query_exact(
                kind, [str(s) for s in subjects], network=network)
        elif mode == "text":
            terms = payload.get("terms")
            if not isinstance(terms, list) or not terms:
                return {"ok": False,
                        "error": "text queries need a non-empty "
                                 "terms list"}
            out = querier.query_text(
                kind, [str(t) for t in terms], network=network)
        else:
            return {"ok": False, "error": "mode must be exact or text"}
        # R1-SF-3/R2-SF-9: SoulSync-facing surfaces get the
        # COARSE PROJECTION (meta/merge.py's project_for_depot —
        # the step-8 depot contract): bucketed support, no origin
        # keys, no batch ids, no exact counts. The full record
        # stays internal (step 9's view reads the querier). The
        # admission tallies (admitted/dropped) are exact counts of
        # answering batches — they stay on the node-internal
        # status surface ONLY (gate MF-3) and are never spread
        # into this response.
        return {"ok": True,
                "asked_network": out["asked_network"],
                "unresolved": out["unresolved"],
                "records": [meta_merge.project_for_depot(record)
                            for record in out["records"]]}

    def meta_record(self, entry: str) -> dict[str, Any] | None:
        """One subject's merged view from local data + cache (GET
        /local/meta/record/<subject>): no relay traffic, ever.
        None when this node knows nothing about the entry.
        Served as the coarse depot projection, like meta_query."""
        record = self._meta_querier_obj().record(entry)
        if record is None:
            return None
        return meta_merge.project_for_depot(record)

    def meta_store_exists(self) -> bool:
        """Whether the claims store exists yet (the enrichment
        page's chrome reads this so that merely viewing it never
        creates the store file — see meta_enrichment)."""
        return self._meta_store_created()

    def _meta_enrichment_local(self, querier: Querier, kind: str,
                               mode: str, query: str):
        """Scope "local" (§20): a PURE READ of what this node
        already holds. Exact rides Querier.record() — the
        designed pure read (own claims + answer cache assembly;
        schedules NO verification, runs no sanity triggers,
        never touches the relay). Text has no record() twin, so
        it is built from the same parts: the responder's local
        name-index resolution (a store read), then record()'s
        assembly per resolved subject. Nothing is admitted,
        fetched, or scheduled on either path — the scope label
        "only what this node knows" is a promise, and the ask
        paths cannot keep it (query_exact schedules verification
        even with network=False, query_text fires §8 sanity
        triggers), which is why this scope does not use them."""
        if mode == "exact":
            record = querier.record(query)
            if record is None:
                return [], [query]
            return [record], []
        resolved = querier.responder._resolve_text(
            {"kind": kind, "terms": [query]})
        records = []
        for subject in resolved:
            record = querier.record(subject)
            if record is not None:
                records.append(record)
        return records, ([] if resolved else [query])

    def meta_enrichment(self, payload: Any) -> dict[str, Any]:
        """One lookup for the enrichment view (§13 step 9),
        returning the FULL merged records, unprojected. The
        presenter (meta/enrichment.py) reads the whole record —
        its gap classification is computed from the origin
        lists — but exposes to the page exactly the depot
        projection's field set per value: §9 binds this surface
        too, so exact counts, origin keys, batch ids and report
        counts are stripped in the presenter and never reach
        the template. It renders only in this node's
        login-gated UI, and viewing never promotes anything or
        serves the shown data onward.

        Two scopes, honestly different. "ask" (payload network
        not False) runs the querier's existing ask paths (exact
        / text — the same cache-first fan-out SoulSync's asks
        use): it may admit new answers into the cache and
        schedule verification, exactly like any ask. "local"
        (network False) is a pure read of what the node already
        holds — see _meta_enrichment_local.

        A node whose claims store was never created gets the
        empty marker WITHOUT one being opened — merely viewing
        the page must not create meta_claims.sqlite3 on a node
        with the feature off (the meta_status doctrine)."""
        if not self._meta_store_created():
            return {"ok": True, "store_exists": False,
                    "asked_network": False, "unresolved": [],
                    "records": [], "querier": None}
        if not isinstance(payload, dict):
            return {"ok": False, "error": "lookup must be an object"}
        kind = payload.get("kind")
        if kind not in ("artist", "album", "track"):
            return {"ok": False,
                    "error": "kind must be artist, album or track"}
        mode = payload.get("mode") or "text"
        query = str(payload.get("query") or "").strip()
        if not query:
            return {"ok": False, "error": "a lookup needs a query"}
        if mode not in ("exact", "text"):
            return {"ok": False, "error": "mode must be exact or text"}
        network = payload.get("network") is not False
        querier = self._meta_querier_obj()
        if not network:
            records, unresolved = self._meta_enrichment_local(
                querier, kind, mode, query)
            return {"ok": True, "store_exists": True,
                    "asked_network": False,
                    "unresolved": unresolved,
                    "records": records,
                    "querier": querier.status(),
                    "own_key": self.identity.public_key_b64url}
        if mode == "exact":
            out = querier.query_exact(kind, [query], network=True)
        else:
            out = querier.query_text(kind, [query], network=True)
        return {"ok": True, "store_exists": True,
                "asked_network": out["asked_network"],
                "unresolved": out["unresolved"],
                "records": out["records"],
                "querier": querier.status(),
                "own_key": self.identity.public_key_b64url}

    def rebuild_meta_store(self, now: datetime | None = None,
                           force_full: bool = False,
                           live_gate: bool = False) -> dict[str, Any]:
        """One claims-store build over the SoulSync export. Outcomes
        are recorded in the store and returned; a stopped build
        (export missing, answering switched off mid-run) is a
        status, not an exception."""
        if not self._meta_lock.acquire(blocking=False):
            return {"status": "already_running"}
        try:
            now = now or self.clock()
            try:
                builder = self._meta_builder(live_gate=live_gate)
            except SoulSyncError as err:
                return {"status": "soulsync_unavailable",
                        "detail": str(err)}
            try:
                # A rebuild also satisfies a due full walk: the
                # cadence lives in the builder's state, and a manual
                # rebuild is as good a moment as a scheduled one.
                totals = builder.run(
                    now.isoformat(),
                    force_full=force_full or builder.full_walk_due(now))
                builder.record_outcome("completed")
                return {"status": "completed", **totals}
            except BuildStopped as stop:
                builder.record_outcome(stop.reason, stop.detail or None)
                return {"status": stop.reason, "detail": stop.detail}
        finally:
            self._meta_lock.release()

    def meta_rebuild_due(self, now: datetime) -> bool:
        """Due when answering is on and the last completed build is
        older than the rebuild interval (or never ran) — or a full
        walk is due on its own cadence, however fresh the last
        incremental completion is (incrementals never see
        deletions, so they cannot substitute for the sweep)."""
        if not self.meta_answering():
            return False
        if not self._meta_store_created():
            return True  # never built; no store read needed
        builder = LibraryBuilder(None, self.identity, self.meta_store())
        if builder.full_walk_due(now):
            return True
        last = _parse_time(builder.status().get("last_completed_at"))
        if last is None:
            return True
        return now - last >= timedelta(hours=_META_REBUILD_INTERVAL_H)

    def sync_meta_store(self) -> dict[str, Any]:
        """Scheduler leg: start a claims-store build on a background
        thread when one is due. The build must never block the
        scheduler (a full walk of a large library takes minutes)."""
        if not self.meta_rebuild_due(self.clock()):
            return self.meta_status()
        thread = self._meta_build_thread
        if thread is not None and thread.is_alive():
            return self.meta_status()
        thread = threading.Thread(
            target=self._run_meta_build, daemon=True,
            name="metasync-meta-build")
        self._meta_build_thread = thread
        thread.start()
        return self.meta_status()

    def _run_meta_build(self) -> None:
        try:
            self.rebuild_meta_store(live_gate=True)
        except Exception as err:  # noqa: BLE001 — a background build must never die silently.
            self.store.record_error("meta_build", err)
            self.store.save_state()

    # -- the network's size and an unsent report -----------------------------
    def _remember_network(self, pool: dict[str, Any], client: Any, now: datetime) -> None:
        """Keep the network size an approved pool reports on /v1/whoami
        (installs that reported the closed week, and the publish
        threshold), so the dashboard and SoulSync can say "12 installs
        reported, charts start at 15". Best effort: an older pool without
        the field, or any failure, leaves the last value in place."""
        try:
            network = (client.get_whoami() or {}).get("network")
        except Exception:  # noqa: BLE001 — the size is a nicety; the refresh already did its job.
            return
        if not isinstance(network, dict):
            return

        def count(key: str) -> int | None:
            value = network.get(key)
            if isinstance(value, bool) or not isinstance(value, int) or value < 0:
                return None
            return value

        installs, threshold = count("installs"), count("publishThreshold")
        if installs is None or not threshold:
            return
        self.store.state.setdefault("network", {})[str(pool.get("id") or "pool")] = {
            "week": str(network.get("week") or "")[:16],
            "installs": installs,
            "previous_week": str(network.get("previousWeek") or "")[:16],
            "previous_installs": count("previousInstalls"),
            "publish_threshold": threshold,
            "fetched_at": now.isoformat(),
        }

    def network_progress(self) -> dict[str, Any] | None:
        """The network size from the first enabled pool that reported one."""
        known = self.store.state.get("network") or {}
        for pool in self.pools():
            entry = known.get(str(pool.get("id") or "pool"))
            if isinstance(entry, dict) and entry.get("publish_threshold"):
                return {"pool": str(pool.get("name") or pool.get("id")), **entry}
        return None

    def unsent_report(self) -> dict[str, Any] | None:
        """While dry run is on: the report this node computed and did not
        send ({week, signal_count, pools}), or None. A node in dry run is
        not counted by the network; this is what the dashboard and
        SoulSync use to say so, with a one-click way to start sending."""
        if not self.dry_run:
            return None
        previews = self.store.state.get("previews") or {}
        best: tuple[str, int] | None = None
        pools = 0
        for pool in self.pools():
            preview = previews.get(pool["id"]) or {}
            if not preview.get("week") or preview.get("sent_at"):
                continue
            pools += 1
            # The week and the signal count come from the same preview:
            # the latest week's preview wins, with the larger count on a
            # tie, so the card never pairs one pool's week with another's
            # count.
            candidate = (str(preview["week"]), len(preview.get("signals") or []))
            if best is None or candidate > best:
                best = candidate
        if not pools or best is None:
            return None
        return {"week": best[0], "signal_count": best[1], "pools": pools}

    # -- status ---------------------------------------------------------------
    def status(self) -> dict[str, Any]:
        state = self.store.state
        settings = self.store.settings
        return {
            "ok": True,
            "service": "metasync-node",
            "version": __version__,
            "node_id": self.identity.node_id,
            "node_fingerprint": self.identity.fingerprint,
            "node_public_key": self.identity.public_key_b64url,
            "dry_run": self.dry_run,
            "share_churn": bool(settings.get("share_churn", False)),
            "share_listening": bool(settings.get("share_listening", False)),
            "share_listen_tracks": bool(settings.get("share_listen_tracks", False)),
            "current_week": iso_week_string(datetime.now(timezone.utc)),
            "report_week": iso_week_string(closed_week_start(datetime.now(timezone.utc))),
            "soulsync_connected": bool((settings.get("soulsync") or {}).get("url")),
            "soulsync_url": (settings.get("soulsync") or {}).get("url") or "",
            "local_api_key": self.local_api_key_status(),
            "pending_pairing": self.pending_pairing(),
            "pools": [self.pool_public_status(p) for p in settings.get("pools") or []],
            "last_report": state.get("last_report") or {},
            "last_refresh_at": state.get("last_refresh_at"),
            "charts_offered": len(self.local_charts()["playlists"]),
            "last_errors": (state.get("last_errors") or [])[:5],
            "unsent_report": self.unsent_report(),
            "network": self.network_progress(),
        }


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _parse_time(value: Any) -> datetime | None:
    if not isinstance(value, str) or not value:
        return None
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed


def _weekly_snapshots(raw: Any) -> list[dict[str, Any]]:
    """Library snapshots as [{week, groups}], newest week first. The
    pre-weekly format (a bare list of group lists, rotated per RUN) cannot
    be dated, so it is dropped: churn restarts its two-week window rather
    than trust snapshots that may be minutes apart."""
    if not isinstance(raw, list):
        return []
    out = [
        {"week": str(snap["week"]), "groups": list(snap.get("groups") or [])}
        for snap in raw
        if isinstance(snap, dict) and isinstance(snap.get("week"), str)
    ]
    return sorted(out, key=lambda snap: snap["week"], reverse=True)
