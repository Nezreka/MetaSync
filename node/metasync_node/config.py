"""Runtime configuration from env. Secrets come from env or the settings
store (edited through the UI) — never from code."""
from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path

from . import __version__


DEFAULT_USER_AGENT = f"MetaSync-Node/{__version__} (https://github.com/Nezreka/MetaSync)"


@dataclass
class Config:
    state_dir: str = "/data"
    port: int = 8790  # SoulSync uses 8008; MetaSync's UI lives here instead.
    musicbrainz_base_url: str = "https://musicbrainz.org/ws/2"
    musicbrainz_user_agent: str = DEFAULT_USER_AGENT
    musicbrainz_min_interval_s: float = 1.1  # MusicBrainz asks for <= 1 req/sec
    playlist_max_items: int = 20
    playlist_tracks_per_item: int = 3
    library_max_pages: int = 5000
    # Fresh MusicBrainz release->group lookups per report run. At MB's
    # ~1 req/sec politeness rate 5,000 lookups is ~1.5h of background
    # matching in the worst case; answers are cached forever, so this
    # budget only binds until a library's first pass warms the cache —
    # a ~71k-album library fully resolves in ~14 weekly runs worst case,
    # and typical libraries resolve in one run.
    release_resolution_cap: int = 5000
    index_stale_days: int = 7
    scheduler_tick_s: int = 60
    # After a failed weekly report, the scheduler waits this long before
    # trying again (it used to retry — re-reading the whole library — on
    # every 60-second tick).
    report_retry_interval_h: int = 6
    refresh_interval_h: int = 24
    http_timeout_s: int = 15


def _int(env: dict[str, str], name: str, default: int) -> int:
    try:
        value = int(env.get(name, "") or default)
        return value if value > 0 else default
    except ValueError:
        return default


# next to run.py, wherever it is started from
HERE_DATA = Path(__file__).resolve().parents[1] / "data"
DOCKER_DATA = Path("/data")


def default_state_dir() -> str:
    """Where a node keeps its things when nobody says: its own data folder.
    One that has always lived in /data stays there, a new folder would make
    it a new node. The Docker image sets METASYNC_STATE_DIR itself."""
    if not (HERE_DATA / "node_key").exists() and (DOCKER_DATA / "node_key").exists():
        return str(DOCKER_DATA)
    return str(HERE_DATA)


def load_config(env: dict[str, str] | None = None) -> Config:
    env = dict(os.environ if env is None else env)
    return Config(
        state_dir=env.get("METASYNC_STATE_DIR") or default_state_dir(),
        port=_int(env, "METASYNC_PORT", 8790),
        musicbrainz_base_url=env.get("MUSICBRAINZ_BASE_URL", "https://musicbrainz.org/ws/2").rstrip("/"),
        musicbrainz_user_agent=env.get(
            "MUSICBRAINZ_USER_AGENT", DEFAULT_USER_AGENT
        ),
        playlist_max_items=_int(env, "PLAYLIST_MAX_ITEMS", 20),
        playlist_tracks_per_item=_int(env, "PLAYLIST_TRACKS_PER_ITEM", 3),
        library_max_pages=_int(env, "LIBRARY_MAX_PAGES", 5000),
        release_resolution_cap=_int(env, "RELEASE_RESOLUTION_CAP", 5000),
        index_stale_days=_int(env, "INDEX_STALE_DAYS", 7),
        report_retry_interval_h=_int(env, "REPORT_RETRY_INTERVAL_H", 6),
        http_timeout_s=_int(env, "HTTP_TIMEOUT_MS", 15_000) // 1000 or 15,
    )
