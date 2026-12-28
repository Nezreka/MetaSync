"""SoulSync API v1 client.

Shapes verified against SoulSync dev head
bd8404875ae42caa6c61a510203d823ce0ec91e0 (api/__init__.py, api/helpers.py,
api/watchlist.py, api/wishlist.py, api/library.py, api/serializers.py,
api/playlists.py, api/source_playlists.py) on Oct 22, 2026, via the
GitHub API:

- Base: <SOULSYNC_URL>/api/v1, auth `Authorization: Bearer sk_...`.
- Envelope: { success, data, error: {code,message} | None, pagination }.
- GET /watchlist -> data.artists[] (serialize_watchlist_artist; NOT paginated):
    { id, source, musicbrainz_artist_id, artist_name, date_added, created_at, ... }
- GET /wishlist -> data.tracks[] (serialize_wishlist_track), PAGINATED
  (?page&limit, default 50, max 200; pagination {page, limit, total,
  total_pages, has_next, has_prev}):
    { id, track_id, track_name, artist_name, album_name, track_data,
      date_added, last_attempted, ... }
    (track_data = the raw provider track object; NO MusicBrainz field on
    the row itself — see GAP-1 in signals.py.)
- GET /library/albums -> data.albums[] (serialize_album), PAGINATED:
    { id, title, created_at, musicbrainz_release_id, ... }
    NOTE: albums expose a MusicBrainz RELEASE id, not a release-GROUP id.

HARD RULES: this client is the node's ONLY way at SoulSync data, and it
only READS. The node never opens SoulSync's database and never writes a
playlist into SoulSync: the charts go the other way, SoulSync pulling them
from GET /local/charts and showing them as playlists a person can open.
(The node used to push each chart through POST /playlists/<id>/sync, which
also wishlisted every missing track for SoulSync's wishlist automation to
download, so that call was removed.)
"""
from __future__ import annotations

from typing import Any

import requests


class SoulSyncError(Exception):
    def __init__(self, message: str, code: str = "SOULSYNC_ERROR", status: int = 0):
        super().__init__(message)
        self.code = code
        self.status = status


class SoulSyncClient:
    def __init__(self, base_url: str, api_key: str, timeout_s: int = 15, session: requests.Session | None = None):
        self.base = base_url.rstrip("/") + "/api/v1"
        self.api_key = api_key
        self.timeout_s = timeout_s
        self.session = session or requests.Session()
        # Paths whose latest paged read stopped at the page cap while the
        # server still had more: callers must surface this, never undercount
        # silently.
        self.truncated_paths: set[str] = set()

    def _headers(self) -> dict[str, str]:
        return {"Authorization": f"Bearer {self.api_key}", "Accept": "application/json"}

    def get(self, path: str, params: dict[str, Any] | None = None) -> dict[str, Any]:
        try:
            res = self.session.get(
                f"{self.base}{path}", params=params or {}, headers=self._headers(), timeout=self.timeout_s
            )
        except requests.RequestException as err:
            raise SoulSyncError(f"SoulSync unreachable at {path}: {err}", code="UNREACHABLE") from err
        try:
            body = res.json()
        except ValueError as err:
            raise SoulSyncError(f"SoulSync {path} returned non-JSON (HTTP {res.status_code})", code="BAD_RESPONSE", status=res.status_code) from err
        if not res.ok or not body.get("success") or body.get("data") is None:
            error = body.get("error") or {}
            code = error.get("code") or f"HTTP_{res.status_code}"
            message = error.get("message") or f"HTTP {res.status_code}"
            raise SoulSyncError(f"SoulSync {path} failed: {code}: {message}", code=code, status=res.status_code)
        return body

    def get_all_pages(self, path: str, key: str, max_pages: int = 5000, on_page=None) -> list[dict[str, Any]]:
        self.truncated_paths.discard(path)
        out: list[dict[str, Any]] = []
        page = 1
        while True:
            env = self.get(path, {"page": page, "limit": 200})
            out.extend((env["data"] or {}).get(key) or [])
            pagination = env.get("pagination") or {}
            if on_page is not None:
                # Live progress for long reads: (page, items so far, total pages if known).
                on_page(page, len(out), pagination.get("total_pages"))
            if not pagination.get("has_next"):
                return out
            if page >= max_pages:
                self.truncated_paths.add(path)
                return out
            page += 1

    def list_watchlist(self) -> list[dict[str, Any]]:
        env = self.get("/watchlist")
        return (env["data"] or {}).get("artists") or []

    def list_wishlist(self, max_pages: int = 5000, on_page=None) -> list[dict[str, Any]]:
        return self.get_all_pages("/wishlist", "tracks", max_pages, on_page=on_page)

    def list_albums(self, max_pages: int = 5000, on_page=None) -> list[dict[str, Any]]:
        return self.get_all_pages("/library/albums", "albums", max_pages, on_page=on_page)

    def download_activity(self, since: str, until: str) -> list[dict[str, Any]]:
        """Per-album completed-download aggregates for the download signals.

        One row per library album keyed by MusicBrainz RELEASE id:
        {musicbrainz_release_id, completed_downloads, completed_since,
        first_downloaded_at, last_downloaded_at}, with completed_since
        counted over [since, until). Older SoulSync builds 404 here; the
        caller treats any failure as "no download data this run", never
        as a failed report. (A build from before ``until`` ignores it and
        counts from ``since`` to now — a few extra hours, not a failure.)
        """
        env = self.get("/library/download-activity", {"since": since, "until": until})
        return (env["data"] or {}).get("albums") or []

    def listening_activity(self, since: str, until: str) -> list[dict[str, Any]]:
        """Per-album listening aggregates for the opt-in listen_album signal.

        One row per library album played in [since, until), keyed by
        MusicBrainz RELEASE id: {musicbrainz_release_id, plays,
        distinct_tracks, distinct_days}. SoulSync counts only its SHARED
        listening pile — a profile with its own listening account is never
        included (DESIGN-LISTEN-SIGNALS.md §3). Only called when the user
        turned listening on; older builds 404 and the caller sends no
        listening signals that run.
        """
        env = self.get("/library/listening-activity", {"since": since, "until": until})
        return (env["data"] or {}).get("albums") or []

    def listening_track_activity(self, since: str, until: str) -> list[dict[str, Any]]:
        """Per-track listening aggregates for the opt-in listen_track signal.

        One row per track played in [since, until), keyed by MusicBrainz
        RECORDING id: {musicbrainz_recording_id, plays, distinct_days}.
        Same shared-pile rule as listening_activity. Only called when the
        user turned track listening on; older builds 404 and the caller
        sends no track signals that run.
        """
        env = self.get("/library/listening-track-activity", {"since": since, "until": until})
        return (env["data"] or {}).get("tracks") or []

    def export_page(self, entity: str, cursor: str = "", since: str = "",
                    limit: int = 1000) -> dict[str, Any]:
        """One page of the MetaSync metadata export (SoulSync PR #1883).

        GET /metasync/export?entity=artist|album|track&cursor=&since=&limit=
        -> data {entity, soulid_version, items[], next_cursor, has_more}.
        Keyset pagination: pass next_cursor back until has_more is false.
        `since` filters on the row's effective updated_at (parents
        included, so an artist rename re-exports its albums/tracks).
        Older SoulSync builds 404 here; callers treat that as "export
        not available", never as an empty library.
        """
        env = self.get("/metasync/export", {
            "entity": entity, "cursor": cursor, "since": since,
            "limit": limit,
        })
        return env["data"] or {}

    def test_connection(self) -> dict[str, Any]:
        """Cheap read-only probe used by the UI's Test button."""
        env = self.get("/watchlist")
        artists = (env["data"] or {}).get("artists") or []
        return {"ok": True, "watchlist_artists": len(artists)}
