"""Hear — song identification on the node (design-hear.md, fp v1).

The node side of Hear: SoulSync computes fp v1 fingerprint blobs for
its library tracks and hands them here over the local API; this module
stores them, builds the inverted index the matcher votes over, answers
identification asks from other nodes, asks the network itself, and
merges the answers (design section 6.4). The node never touches audio:
what arrives, is stored, and travels is landmark hashes only.

Storage is one SQLite file (`hear.sqlite3`) in the Hear data folder
(default: the node's state dir; a node setting can point it elsewhere,
see NodeService.hear_data_dir). Like the metadata claims store it is
created lazily — a node that never ingests a fingerprint never gets
the file. The store's internal layout is versioned (see HearStore):
the file keeps the songs and their blobs, and the index the matcher
votes over is a folder of files beside it (hear_index.py), made from
those blobs. A layout v1 file is converted in place on first open, and
keeps serving if the conversion cannot complete. The blob format is the frozen fp v1 format (P0): a 12-byte
header (magic FPV1, version 1, uint32 count) plus 8 bytes per landmark
(uint32 hash, uint32 anchor offset in hops), sorted by (offset, hash).
The index layout is a local implementation detail; the matcher is
not — its offset voting and acceptance rule reproduce fpv1.py's
matcher exactly:

    match iff best offset-bin count >= 8 AND (best - runner-up) >= 3

where the runner-up is the best bin count of any OTHER track (fpv1's
MatchResult semantics). vote() is that rule in plain python, for a v1
file; hear_index.tally() gives the same numbers for a library of
hundreds of thousands of songs.
"""
from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import secrets
import shutil
import sqlite3
import struct
import threading
import time
import zlib
from collections import Counter, deque
from pathlib import Path
from typing import Any, Callable, Iterable, Iterator

try:
    import numpy as np
    from . import hear_index
except ImportError:  # the rest of the node works without it
    np = hear_index = None  # type: ignore[assignment]

logger = logging.getLogger("metasync.hear")

FORMAT_VERSION = 1
HOP_S = 512 / 11025       # what one step of an offset is, in seconds
DB_FILENAME = "hear.sqlite3"

BLOB_MAGIC = b"FPV1"
_BLOB_HEADER = struct.Struct("<4sB3xI")  # magic, version, pad, count = 12 B
_PAIR = struct.Struct("<II")  # hash, offset — 8 bytes per landmark

# Acceptance rule, frozen by the P0 battery (fpv1.MIN_SCORE /
# MIN_MARGIN): negatives topped out at score 8 / margin 2 and the only
# margin >= 3 negative scored 6, so the pair separates the populations
# with 0/78 false matches. Changing either number is a format event.
MIN_SCORE = 8
MIN_MARGIN = 3

# Ingest ceiling (M3): a 15-minute track at fp v1 density is ~55k
# landmarks / ~440 KB of blob. The ceiling sits several times above
# that; anything larger is not a track fingerprint, and one ingest
# call must never be able to OOM the node.
MAX_TRACK_LANDMARKS = 250_000
MAX_TRACK_BLOB_BYTES = 12 + 8 * MAX_TRACK_LANDMARKS

# Query ceiling at the local API boundary (M2): the matcher itself
# never truncates (fpv1 votes over the whole query), so an absurd
# query is refused here instead — 4 MB is ~500k landmarks, orders of
# magnitude past any real capture (12 s is ~700).
MAX_QUERY_BLOB_BYTES = 4_000_000

# The relay protocol's per-query landmark budget (relay protocol.py
# _MAX_LANDMARKS_B64_CHARS): the asker truncates its query blob to
# fit before sending (M1), because an over-budget query makes the
# relay strike the asking node's own connection.
RELAY_MAX_LANDMARKS_B64_CHARS = 65_536
_RELAY_MAX_BLOB_BYTES = RELAY_MAX_LANDMARKS_B64_CHARS * 3 // 4
RELAY_MAX_QUERY_LANDMARKS = (_RELAY_MAX_BLOB_BYTES - 12) // 8


class HearError(ValueError):
    """A bad ingest/query payload. The local API maps it to a 400."""


# -- fp v1 blob codec ---------------------------------------------------


def decode_blob(blob: bytes) -> tuple[list[int], list[int]]:
    """Parse an fp v1 blob into (hashes, offsets). Raises HearError on
    any format violation — a blob that does not parse is never stored
    or voted with."""
    if len(blob) < _BLOB_HEADER.size:
        raise HearError("blob is shorter than the fp v1 header")
    magic, version, count = _BLOB_HEADER.unpack_from(blob, 0)
    if magic != BLOB_MAGIC:
        raise HearError("bad blob magic")
    if version != FORMAT_VERSION:
        raise HearError(f"unsupported fp version {version}")
    body = blob[_BLOB_HEADER.size:]
    if len(body) != count * _PAIR.size:
        raise HearError("blob length does not match landmark count")
    hashes: list[int] = []
    offsets: list[int] = []
    for h, o in _PAIR.iter_unpack(body):
        hashes.append(h)
        offsets.append(o)
    return hashes, offsets


def _landmarks(blob: bytes) -> tuple[Any, Any]:
    """decode_blob as two arrays: 14,000 pairs a song, 300,000 songs."""
    if len(blob) < _BLOB_HEADER.size or \
            (len(blob) - _BLOB_HEADER.size) != \
            _BLOB_HEADER.unpack_from(blob, 0)[2] * _PAIR.size:
        decode_blob(blob)  # says what's wrong
    if _BLOB_HEADER.unpack_from(blob, 0)[:2] != (BLOB_MAGIC, FORMAT_VERSION):
        decode_blob(blob)
    pairs = np.frombuffer(blob, "<u4", offset=_BLOB_HEADER.size).reshape(-1, 2)
    return pairs[:, 0].copy(), pairs[:, 1].copy()


def encode_blob(hashes: list[int], offsets: list[int]) -> bytes:
    """Serialise landmarks in the frozen blob shape, sorted by
    (offset, hash) exactly as fpv1.encode_blob does."""
    if len(hashes) != len(offsets):
        raise HearError("hashes/offsets length mismatch")
    pairs = sorted(zip(offsets, hashes))
    out = bytearray(_BLOB_HEADER.pack(BLOB_MAGIC, FORMAT_VERSION, len(pairs)))
    for offset, h in pairs:
        out += _PAIR.pack(h, offset)
    return bytes(out)


def blob_sha256(blob: bytes) -> str:
    """The contract digest: sha256 hex of the blob bytes. Two nodes
    holding the same blob bytes hold the same file — the digest is
    the ECHO check inside witness counting (same digest, however
    many nodes report it, is one witness), never the witness key
    itself; that is the relay-stamped answerer identity (H1)."""
    return hashlib.sha256(blob).hexdigest()


# -- matcher (offset voting, fpv1-identical behaviour) -------------------


def vote(
    postings: Callable[[int], Iterable[tuple[str, int]]],
    q_hashes: list[int],
    q_offsets: list[int],
) -> tuple[str | None, int, int]:
    """Offset voting over an inverted index.

    For each query hash found in the index, vote on
    (track_id, track_offset - query_offset); a real match piles votes
    onto one bin, noise scatters. Returns (track_id, best, runner_up)
    where best is the winning track's fullest bin and runner_up is the
    fullest bin of any other track. track_id is None when nothing
    clears the acceptance rule — best/runner_up still report the raw
    counts, as fpv1's MatchResult does. Ties for the fullest bin read
    as margin 0 between the tied tracks, so a tie can never accept.
    """
    bins: Counter[tuple[str, int]] = Counter()
    query_by_hash: dict[int, list[int]] = {}
    for h, o in zip(q_hashes, q_offsets):
        query_by_hash.setdefault(h, []).append(o)
    for h, q_offs in query_by_hash.items():
        for track_id, t_off in postings(h):
            for q_off in q_offs:
                bins[(track_id, t_off - q_off)] += 1
    if not bins:
        return None, 0, 0
    best_per_track: dict[str, int] = {}
    for (track_id, _delta), count in bins.items():
        if count > best_per_track.get(track_id, 0):
            best_per_track[track_id] = count
    ranked = sorted(best_per_track.items(), key=lambda kv: (-kv[1], kv[0]))
    win_track, win_score = ranked[0]
    runner = ranked[1][1] if len(ranked) > 1 else 0
    if win_score < MIN_SCORE or win_score - runner < MIN_MARGIN:
        return None, win_score, runner
    return win_track, win_score, runner


def clears_acceptance(best: int, second_best: int) -> bool:
    """The frozen acceptance rule, for answers reported by other
    nodes (their counts are self-reported; the rule is still the
    floor an answer must claim to clear)."""
    return best >= MIN_SCORE and best - second_best >= MIN_MARGIN


# -- recent activity (the node's live Hear page) -------------------------


class HearActivity:
    """A small in-memory ring of recent Hear events, feeding the
    node UI's live Hear page. Never persisted: a restart starts it
    empty and nothing here is written anywhere. Recording must
    never break the work it observes, so record() swallows its own
    failures and every seam treats it as fire-and-forget."""

    MAX_EVENTS = 25

    def __init__(self, max_events: int = MAX_EVENTS):
        self._lock = threading.Lock()
        self._events: deque[dict[str, Any]] = deque(maxlen=max_events)
        self._ingest_times: deque[float] = deque(maxlen=4096)

    def record(self, kind: str, **fields: Any) -> None:
        try:
            event: dict[str, Any] = {"kind": str(kind)}
            for key, value in fields.items():
                if value is not None:
                    event[key] = value
            with self._lock:
                # The timestamp is taken inside the lock so it is
                # in append order: the pace prune reads the ingest
                # timestamps oldest-first and assumes they ascend.
                event["at"] = time.time()
                self._events.append(event)
                if kind == "ingest":
                    self._ingest_times.append(event["at"])
        except Exception:  # noqa: BLE001 - observing must never break the work
            pass

    def events(self) -> list[dict[str, Any]]:
        """The ring's events, newest first."""
        with self._lock:
            return [dict(event) for event in reversed(self._events)]

    def ingests_last_minute(self, now: float | None = None) -> int:
        """Ingests inside the last 60 seconds — the live page's
        pace readout. Timestamps older than the window are pruned
        on the way through."""
        now = time.time() if now is None else now
        with self._lock:
            while self._ingest_times and now - self._ingest_times[0] > 60:
                self._ingest_times.popleft()
            return len(self._ingest_times)


# -- the store ------------------------------------------------------------


PACKED_LAYOUT = 2
STORE_LAYOUT_VERSION = 3

# Conversion sidecars, next to the store file: the new build lands in
# hear.sqlite3.v2tmp first and is renamed over hear.sqlite3 only
# after a full self-check; the v1 file it replaces spends the swap
# as hear.sqlite3.v1bak so an interrupted swap can be rolled back
# or cleaned up on the next open.
_TMP_SUFFIX = ".v2tmp"
_BAK_SUFFIX = ".v1bak"
_FILE_SUFFIXES = ("", "-wal", "-shm")

_V1_SCHEMA = """
CREATE TABLE IF NOT EXISTS blobs (
    track_id TEXT NOT NULL,
    format_version INTEGER NOT NULL,
    recording_mbid TEXT,
    title TEXT NOT NULL,
    artist TEXT NOT NULL,
    album TEXT,
    duration_s REAL,
    provider_ids TEXT NOT NULL DEFAULT '{}',
    blob BLOB NOT NULL,
    blob_digest TEXT NOT NULL,
    landmark_count INTEGER NOT NULL,
    PRIMARY KEY (track_id, format_version)
);
CREATE TABLE IF NOT EXISTS index_entries (
    hash INTEGER NOT NULL,
    track_id TEXT NOT NULL,
    offset INTEGER NOT NULL,
    format_version INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_hear_hash ON index_entries (hash);
CREATE INDEX IF NOT EXISTS idx_hear_track ON index_entries (track_id);
"""

_SCHEMA = """
CREATE TABLE IF NOT EXISTS store_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tracks (
    int_id INTEGER PRIMARY KEY,
    track_id TEXT NOT NULL,
    format_version INTEGER NOT NULL,
    recording_mbid TEXT,
    title TEXT NOT NULL,
    artist TEXT NOT NULL,
    album TEXT,
    duration_s REAL,
    provider_ids TEXT NOT NULL DEFAULT '{}',
    blob BLOB NOT NULL,
    blob_digest TEXT NOT NULL,
    landmark_count INTEGER NOT NULL,
    UNIQUE (track_id, format_version)
);
CREATE TABLE IF NOT EXISTS segments (
    name TEXT PRIMARY KEY,
    first_id INTEGER NOT NULL,
    last_id INTEGER NOT NULL,
    entries INTEGER NOT NULL
);
"""

INDEX_FOLDER = "hear-index"
# songs that wait in memory before they become a file of the index
FLUSH_SONGS = 64
# a file made straight from the blobs holds this many at most: 160 MB of memory
BUILD_SONGS = 1024
# this much is indexed while the store opens, more in the background
BUILD_AT_ONCE = 512
# nothing new for this long: a big library is done, and the index is put
# into one or two files. asking it is fastest then
QUIET_S = 600.0


def _layout_of_tables(tables: set[str]) -> int | None:
    """Which store layout a set of table names describes: the
    marker tables of v3 or v2, the v1 blobs table, or None for a file with no
    hear tables at all (an empty file — a crashed first create)."""
    if "tracks" in tables and "segments" in tables:
        return STORE_LAYOUT_VERSION
    if "tracks" in tables and "postings" in tables:
        return PACKED_LAYOUT
    if "blobs" in tables:
        return 1
    return None


class HearStore:
    """Fingerprints + the index the matcher votes over, in one
    SQLite file in the Hear data folder. Thread-safe (one
    connection, one lock — the node's usual shape). Constructing
    the store does NOT create the file; the first write does (the
    meta_claims.sqlite3 precedent).

    Layout v3 (current): one row per track in `tracks` — the blob
    zlib-compressed (blob_digest still names the RAW blob; it is
    the contract digest) — and the index in files beside it
    (hear_index.py), listed in `segments`. The blobs are what
    counts: a file of the index that is missing or damaged is made
    again from them.

    Layout v2 kept the index in a table with a row per hash. Every
    song rewrote the rows of all its hashes, so one more song cost
    more the more there were. A v2 file becomes v3 on open: the
    table goes, and the index is built from the blobs.

    Layout v1 (legacy): one row per landmark in `index_entries`.
    A v1 file is converted on first open — the new file is built
    beside it, self-checked (track count, landmark count and every
    blob's digest), and swapped in atomically;
    the v1 file stays intact and serving through the legacy paths
    below whenever conversion cannot complete, and an interrupted
    swap is recovered on the next open. The stored blobs are the
    only copies of a library's fingerprints; nothing in the
    conversion ever writes to the v1 file.

    One store instance per folder per process is the operating
    assumption (NodeService holds a singleton): conversion and
    swap recovery are not interlocked across instances or
    processes pointed at the same folder.
    """

    def __init__(self, data_dir: str | Path):
        self.dir = Path(data_dir)
        self._lock = threading.RLock()
        self._conn: sqlite3.Connection | None = None
        # The layout of the open connection (STORE_LAYOUT_VERSION
        # or 1); None while no connection is open.
        self._layout: int | None = None
        # v3 only, all under the lock: the open files of the index in
        # song order, which song numbers still count, and the songs
        # that aren't in a file yet (number -> hashes, offsets)
        self._segments: list[Any] = []
        self._alive: Any = None
        self._next_id = 1
        self._fresh: dict[int, tuple[Any, Any]] = {}
        self._fresh_sorted: tuple[Any, Any] | None = None
        # stretches of song numbers no file covers, for the keeper
        self._gaps: list[tuple[int, int]] = []
        self._keeper: threading.Thread | None = None
        self._tidying = threading.Lock()
        self._stop = threading.Event()
        self._work = threading.Event()
        # Recent-activity ring for the live Hear page. It lives on
        # the store because every recording seam already holds the
        # store; it is process memory only and survives a folder
        # move (move_to mutates this instance in place).
        self.activity = HearActivity()

    @property
    def path(self) -> Path:
        return self.dir / DB_FILENAME

    def exists(self) -> bool:
        return self.path.exists()

    def close(self) -> None:
        self._stop.set()
        self._work.set()
        keeper = self._keeper
        if keeper is not None and keeper is not threading.current_thread():
            keeper.join()  # it never waits for the lock once told to stop
        with self._lock:
            if self._conn is not None:
                self._conn.close()
                self._conn = None
            self._layout = None
            for segment in self._segments:
                segment.close()
            self._segments, self._gaps = [], []
            self._alive, self._fresh, self._fresh_sorted = None, {}, None
            self._keeper = None
            self._stop.clear()

    # -- opening, layout detection, conversion ---------------------------

    def _connection(self, create: bool) -> sqlite3.Connection | None:
        if self._conn is not None:
            return self._conn
        if hear_index is None:
            raise HearError("Hear needs numpy on this node:"
                            " pip install -r requirements.txt")
        self._recover_interrupted_swap()
        if not self.path.exists():
            if not create:
                return None
            self.dir.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(str(self.path), check_same_thread=False)
        try:
            layout = self._detect_layout(conn)
            if layout == 1:
                # Convert it if we can; then serve whatever layout the
                # file actually has afterwards — v1 (through the legacy
                # paths) when anything about it failed.
                conn.close()
                self._convert_v1()
                conn = sqlite3.connect(
                    str(self.path), check_same_thread=False)
                layout = self._detect_layout(conn)
            if layout == 1:
                self._init_v1(conn)
            else:
                # None is an empty file: a new one, or a crashed first
                # create.
                if layout is None:
                    self._init_store(conn)
                elif layout == PACKED_LAYOUT:
                    self._leave_packed(conn)
                layout = STORE_LAYOUT_VERSION
                self._open_index(conn)
        except BaseException:
            conn.close()
            raise
        self._conn, self._layout = conn, layout
        if self._gaps or self._due():
            self._wake_keeper()
        return conn

    @staticmethod
    def _init_store(conn: sqlite3.Connection) -> None:
        conn.executescript(_SCHEMA)
        conn.execute(
            "INSERT OR REPLACE INTO store_meta (key, value)"
            " VALUES ('layout_version', ?)",
            (str(STORE_LAYOUT_VERSION),))
        conn.commit()

    @staticmethod
    def _leave_packed(conn: sqlite3.Connection) -> None:
        """v2 to v3: the songs stay as they are, their index is made
        anew. All of it or nothing, so a crash leaves a v2 file."""
        conn.commit()
        conn.execute("BEGIN IMMEDIATE")
        with conn:
            conn.execute("DROP TABLE IF EXISTS postings")
            conn.execute("DROP TABLE IF EXISTS segments")
            conn.execute(
                "CREATE TABLE segments (name TEXT PRIMARY KEY,"
                " first_id INTEGER NOT NULL, last_id INTEGER NOT NULL,"
                " entries INTEGER NOT NULL)")
            conn.execute(
                "UPDATE store_meta SET value = ?"
                " WHERE key = 'layout_version'",
                (str(STORE_LAYOUT_VERSION),))

    @staticmethod
    def _init_v1(conn: sqlite3.Connection) -> None:
        conn.executescript(_V1_SCHEMA)
        # Stores created before the format_version column landed on
        # index_entries (L7: removal is scoped per version) get it
        # in place; existing rows are all v1 by construction.
        columns = {row[1] for row in conn.execute(
            "PRAGMA table_info(index_entries)")}
        if "format_version" not in columns:
            conn.execute(
                "ALTER TABLE index_entries ADD COLUMN"
                " format_version INTEGER NOT NULL DEFAULT 1")
        conn.commit()

    @staticmethod
    def _detect_layout(conn: sqlite3.Connection) -> int | None:
        tables = {row[0] for row in conn.execute(
            "SELECT name FROM sqlite_master WHERE type = 'table'")}
        layout = _layout_of_tables(tables)
        if "tracks" in tables and "store_meta" in tables:
            row = conn.execute(
                "SELECT value FROM store_meta"
                " WHERE key = 'layout_version'").fetchone()
            if row is not None:
                try:
                    version = int(row[0])
                except (TypeError, ValueError):
                    version = -1
                if layout == STORE_LAYOUT_VERSION and version == PACKED_LAYOUT:
                    # an older node has written to it since: its songs are
                    # good, and what the index says about them isn't
                    return PACKED_LAYOUT
                if version != layout:
                    # A store written by a NEWER node: this build
                    # must not guess at its layout.
                    raise HearError(
                        f"hear store layout version {row[0]!r} is not"
                        " readable by this node")
        return layout

    @staticmethod
    def _peek_layout(path: Path) -> int | None:
        """The layout of a store file, or None when it cannot be
        read as one at all. Used by swap recovery, which runs
        before any connection is open."""
        try:
            conn = sqlite3.connect(str(path), check_same_thread=False)
            try:
                return HearStore._detect_layout(conn)
            finally:
                conn.close()
        except Exception:  # noqa: BLE001 - unreadable is an answer here
            return None

    def _sidecar(self, suffix: str, file_suffix: str = "") -> Path:
        return Path(str(self.path) + suffix + file_suffix)

    def _recover_interrupted_swap(self) -> None:
        """Put the store file back into a sane state after a crash
        anywhere inside a conversion swap. The swap renames the v1
        trio to .v1bak, then renames the verified build over the
        store path, then deletes the backup — so:

        * main missing, backup present: the swap died between the
          renames; the backup is the only store — put it back.
        * main missing, backup missing, build present: the build
          is all that survives. It is promoted only after passing
          the full conversion self-check against its own rows —
          a partial build that merely has the shape stays put.
        * main present and readable (either layout), backup
          present: the live file is the truth (a completed swap, or
          a rolled-back one); the backup is a stale copy — drop it.
        * a leftover build file next to a live store is an
          unfinished conversion; it holds nothing the store lacks.
        """
        try:
            bak = self._sidecar(_BAK_SUFFIX)
            tmp = self._sidecar(_TMP_SUFFIX)
            if not self.path.exists() and bak.exists():
                for suffix in _FILE_SUFFIXES:
                    src = self._sidecar(_BAK_SUFFIX, suffix)
                    if src.exists():
                        os.replace(src, Path(str(self.path) + suffix))
            elif not self.path.exists() and tmp.exists() \
                    and self._build_file_is_sound(tmp):
                os.replace(tmp, self.path)
            if self.path.exists() and bak.exists() \
                    and self._peek_layout(self.path) is not None:
                for suffix in _FILE_SUFFIXES:
                    self._sidecar(_BAK_SUFFIX, suffix).unlink(
                        missing_ok=True)
            if self.path.exists():
                # A build file that was not just promoted into
                # place is an unfinished conversion; it holds
                # nothing the store lacks. (When no live store
                # exists it is left alone: unsound or not, it may
                # be all that remains, and this is not the place
                # to destroy it.)
                tmp.unlink(missing_ok=True)
        except OSError:
            pass

    def _build_file_is_sound(self, tmp: Path) -> bool:
        """Whether a leftover conversion build passes the full
        self-check against its OWN track rows: marker and digests.
        Recovery promotes a build only on this — the shape alone (a
        partial build has it too) proves nothing."""
        try:
            conn = sqlite3.connect(str(tmp), check_same_thread=False)
            try:
                meta = conn.execute(
                    "SELECT track_id, format_version, recording_mbid,"
                    " title, artist, album, duration_s, provider_ids,"
                    " blob_digest, landmark_count FROM tracks"
                    " ORDER BY int_id").fetchall()
            finally:
                conn.close()
            return self._check_file(tmp, meta)
        except Exception:  # noqa: BLE001 - unsound is an answer here
            return False

    def _convert_v1(self) -> bool:
        """Rebuild the v1 store at self.path in the current layout and
        swap it in. Returns True only when the new store is live.
        Any failure — a corrupt blob, a digest that does not match
        its bytes, a failed self-check, an interrupted swap — leaves
        the v1 file intact; the caller then serves it as v1."""
        tmp = self._sidecar(_TMP_SUFFIX)
        try:
            meta = self._read_v1_meta()
            if meta is None:
                return False
            self._build_file(tmp)
            if not self._check_file(tmp, meta):
                return False
            self._fsync_file(tmp)
            self._swap_in(tmp)
            return True
        except Exception:  # noqa: BLE001 - any failure keeps v1 serving
            return False
        finally:
            for suffix in _FILE_SUFFIXES:
                Path(str(tmp) + suffix).unlink(missing_ok=True)

    def _read_v1_meta(self) -> list[tuple] | None:
        """Every v1 track row except the blob bytes, in the order
        the build assigns integer ids. Also checkpoints the v1
        file, so by swap time it is self-contained (no live -wal).
        None when a stored digest fails against its blob — that
        store is corrupt, and conversion must not bless it."""
        conn = sqlite3.connect(str(self.path), check_same_thread=False)
        try:
            try:
                conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
            except sqlite3.Error:
                pass
            for _tid, _ver, blob, digest, count in conn.execute(
                    "SELECT track_id, format_version, blob, blob_digest,"
                    " landmark_count FROM blobs"
                    " ORDER BY track_id, format_version"):
                blob = bytes(blob)
                if blob_sha256(blob) != str(digest).lower():
                    return None
                if len(decode_blob(blob)[0]) != int(count):
                    return None
            return conn.execute(
                "SELECT track_id, format_version, recording_mbid,"
                " title, artist, album, duration_s, provider_ids,"
                " blob_digest, landmark_count FROM blobs"
                " ORDER BY track_id, format_version").fetchall()
        finally:
            conn.close()

    def _build_file(self, tmp: Path) -> None:
        """Stream the v1 blobs into a fresh file at tmp, compressed.
        The index isn't in it: that is made from the blobs once the
        file is live. Rows stream in (track_id, format_version) order,
        the same order _read_v1_meta checked, so the integer ids
        assigned here line up with the self-check's expectation."""
        for suffix in _FILE_SUFFIXES:
            Path(str(tmp) + suffix).unlink(missing_ok=True)
        src = sqlite3.connect(str(self.path), check_same_thread=False)
        dst = sqlite3.connect(str(tmp), check_same_thread=False)
        try:
            self._init_store(dst)
            cursor = src.execute(
                "SELECT track_id, format_version, recording_mbid,"
                " title, artist, album, duration_s, provider_ids,"
                " blob, blob_digest, landmark_count FROM blobs"
                " ORDER BY track_id, format_version")
            int_id = 0
            for row in cursor:
                int_id += 1
                blob = bytes(row[8])
                dst.execute(
                    "INSERT INTO tracks (int_id, track_id,"
                    " format_version, recording_mbid, title, artist,"
                    " album, duration_s, provider_ids, blob,"
                    " blob_digest, landmark_count)"
                    " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    (int_id, row[0], row[1], row[2], row[3], row[4],
                     row[5], row[6], row[7], zlib.compress(blob, 6),
                     row[9], row[10]))
            dst.commit()
        finally:
            src.close()
            dst.close()

    def _check_file(self, tmp: Path, meta: list[tuple]) -> bool:
        """The conversion self-check, over the built file: the
        layout marker is there; the track rows are exactly the source
        rows (identity, digest, landmark count, in id order); and every
        stored blob decompresses to bytes matching its digest, with the
        landmarks it says. Anything less and the v1 store keeps
        serving. (A build of the layout before this one counts too: a
        crash can have left one.)"""
        conn = sqlite3.connect(str(tmp), check_same_thread=False)
        try:
            if self._detect_layout(conn) not in (
                    PACKED_LAYOUT, STORE_LAYOUT_VERSION):
                return False
            rows = conn.execute(
                "SELECT track_id, format_version, recording_mbid,"
                " title, artist, album, duration_s, provider_ids,"
                " blob_digest, landmark_count FROM tracks"
                " ORDER BY int_id").fetchall()
            if [tuple(r) for r in rows] != [tuple(r) for r in meta]:
                return False
            for blob, digest, count in conn.execute(
                    "SELECT blob, blob_digest, landmark_count"
                    " FROM tracks ORDER BY int_id"):
                raw = zlib.decompress(bytes(blob))
                if blob_sha256(raw) != str(digest).lower():
                    return False
                if len(decode_blob(raw)[0]) != int(count):
                    return False
            return True
        except Exception:  # noqa: BLE001 - a check that cannot run fails
            return False
        finally:
            conn.close()

    @staticmethod
    def _fsync_file(path: Path) -> None:
        try:
            fd = os.open(str(path), os.O_RDONLY)
            try:
                os.fsync(fd)
            finally:
                os.close(fd)
        except OSError:
            pass

    def _fsync_dir(self) -> None:
        try:
            fd = os.open(str(self.dir), os.O_RDONLY)
            try:
                os.fsync(fd)
            finally:
                os.close(fd)
        except OSError:
            pass

    def _swap_in(self, tmp: Path) -> None:
        """Rename the verified build over the store path. The
        v1 trio moves to .v1bak first; if the build cannot be
        landed after that, the backup trio is renamed straight
        back and the error propagates (the caller then serves v1).
        Once the build is in, the backup is deleted — a crash in
        between is cleaned up by _recover_interrupted_swap."""
        moved: list[str] = []
        landed = False
        try:
            for suffix in _FILE_SUFFIXES:
                self._sidecar(_BAK_SUFFIX, suffix).unlink(missing_ok=True)
            for suffix in _FILE_SUFFIXES:
                src = Path(str(self.path) + suffix)
                if src.exists():
                    os.replace(src, self._sidecar(_BAK_SUFFIX, suffix))
                    moved.append(suffix)
            os.replace(tmp, self.path)
            landed = True
        except Exception:
            if landed:
                self.path.unlink(missing_ok=True)
            for suffix in moved:
                os.replace(self._sidecar(_BAK_SUFFIX, suffix),
                           Path(str(self.path) + suffix))
            raise
        self._fsync_dir()
        for suffix in _FILE_SUFFIXES:
            try:
                self._sidecar(_BAK_SUFFIX, suffix).unlink(missing_ok=True)
            except OSError:
                # The swap already landed; a leftover backup is
                # cleaned up by the next open's recovery instead.
                pass

    # -- writes ---------------------------------------------------------

    def ingest(
        self,
        *,
        track_id: str,
        recording_mbid: str | None,
        title: str,
        artist: str,
        album: str | None,
        duration_s: float | None,
        provider_ids: dict[str, Any] | None,
        format_version: int,
        blob: bytes,
        blob_digest: str,
    ) -> dict[str, Any]:
        """Store one track's blob + index entries. Idempotent per
        (track_id, format_version): a re-ingest replaces the blob,
        the identity and every index entry for that track."""
        if format_version != FORMAT_VERSION:
            raise HearError(f"unsupported format_version {format_version}")
        if not blob_digest:
            # The contract mandates the digest on ingest (L1): it is
            # the witness identity other nodes count, so an ingest
            # without one is incomplete, not merely unverifiable.
            raise HearError("blob_digest is required")
        digest = blob_sha256(blob)
        if blob_digest.lower() != digest:
            raise HearError("blob_digest does not match the blob bytes")
        if len(blob) > MAX_TRACK_BLOB_BYTES:
            raise HearError(
                f"blob is {len(blob)} bytes, over the per-track ceiling"
                f" of {MAX_TRACK_BLOB_BYTES}")
        if hear_index is None:
            raise HearError("Hear needs numpy on this node:"
                            " pip install -r requirements.txt")
        hashes, offsets = _landmarks(blob)
        if len(hashes) > MAX_TRACK_LANDMARKS:
            raise HearError(
                f"blob carries {len(hashes)} landmarks, over the"
                f" per-track ceiling of {MAX_TRACK_LANDMARKS}")
        if len(offsets) and int(offsets.max()) > hear_index.MAX_OFFSET:
            raise HearError("blob holds a landmark more than a day in")
        with self._lock:
            conn = self._connection(create=True)
            assert conn is not None
            if self._layout == STORE_LAYOUT_VERSION:
                self._ingest_v3(conn, track_id=track_id,
                                recording_mbid=recording_mbid,
                                title=title, artist=artist, album=album,
                                duration_s=duration_s,
                                provider_ids=provider_ids,
                                format_version=format_version,
                                blob=blob, digest=digest,
                                hashes=hashes, offsets=offsets)
            else:
                self._ingest_v1(conn, track_id=track_id,
                                recording_mbid=recording_mbid,
                                title=title, artist=artist, album=album,
                                duration_s=duration_s,
                                provider_ids=provider_ids,
                                format_version=format_version,
                                blob=blob, digest=digest,
                                hashes=hashes.tolist(),
                                offsets=offsets.tolist())
        self.activity.record(
            "ingest", title=title, artist=artist,
            bytes=len(blob), landmarks=len(hashes))
        return {"track_id": track_id, "landmarks": len(hashes),
                "blob_digest": digest}

    def _ingest_v1(self, conn: sqlite3.Connection, *,
                   track_id: str, recording_mbid: str | None,
                   title: str, artist: str, album: str | None,
                   duration_s: float | None,
                   provider_ids: dict[str, Any] | None,
                   format_version: int, blob: bytes, digest: str,
                   hashes: list[int], offsets: list[int]) -> None:
        with conn:
            conn.execute(
                "DELETE FROM index_entries WHERE track_id = ?"
                " AND format_version = ?",
                (track_id, format_version))
            conn.execute(
                "INSERT OR REPLACE INTO blobs (track_id, format_version,"
                " recording_mbid, title, artist, album, duration_s,"
                " provider_ids, blob, blob_digest, landmark_count)"
                " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (track_id, format_version, recording_mbid, title, artist,
                 album, duration_s,
                 json.dumps(provider_ids or {}, sort_keys=True),
                 blob, digest, len(hashes)))
            conn.executemany(
                "INSERT INTO index_entries"
                " (hash, track_id, offset, format_version)"
                " VALUES (?, ?, ?, ?)",
                [(h, track_id, o, format_version)
                 for h, o in zip(hashes, offsets)])

    def _ingest_v3(self, conn: sqlite3.Connection, *,
                   track_id: str, recording_mbid: str | None,
                   title: str, artist: str, album: str | None,
                   duration_s: float | None,
                   provider_ids: dict[str, Any] | None,
                   format_version: int, blob: bytes, digest: str,
                   hashes: Any, offsets: Any) -> None:
        number = self._next_id
        if number > hear_index.MAX_SONG:
            raise HearError("this node has taken in all the songs it can")
        with conn:
            before = conn.execute(
                "SELECT int_id FROM tracks WHERE track_id = ?"
                " AND format_version = ?",
                (track_id, format_version)).fetchone()
            conn.execute(
                "INSERT OR REPLACE INTO tracks (int_id, track_id,"
                " format_version, recording_mbid, title, artist, album,"
                " duration_s, provider_ids, blob, blob_digest,"
                " landmark_count) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (number, track_id, format_version, recording_mbid, title,
                 artist, album, duration_s,
                 json.dumps(provider_ids or {}, sort_keys=True),
                 zlib.compress(blob, 6), digest, len(hashes)))
            # a number is never used twice: the index still has entries
            # of songs that went
            self._keep_next_id(conn, number + 1)
        self._next_id = number + 1
        if before is not None:
            self._forget(int(before[0]))
        self._count_in(number)
        self._fresh[number] = (hashes, offsets)
        self._fresh_sorted = None
        if len(self._fresh) % FLUSH_SONGS == 0:
            self._put_away(conn)

    @staticmethod
    def _keep_next_id(conn: sqlite3.Connection, number: int) -> None:
        conn.execute(
            "INSERT OR REPLACE INTO store_meta (key, value)"
            " VALUES ('next_song', ?)", (str(number),))

    def _count_in(self, number: int) -> None:
        if number >= len(self._alive):
            more = np.zeros(max(number + 1024, len(self._alive) * 2), bool)
            more[:len(self._alive)] = self._alive
            self._alive = more
        self._alive[number] = True

    def _forget(self, number: int) -> None:
        self._alive[number] = False
        if self._fresh.pop(number, None) is not None:
            self._fresh_sorted = None

    # -- the index --------------------------------------------------------

    @property
    def index_dir(self) -> Path:
        return self.dir / INDEX_FOLDER

    def _open_index(self, conn: sqlite3.Connection) -> None:
        """Open the files the store lists, throw away the ones it
        doesn't, and see which songs have none."""
        highest = int(conn.execute(
            "SELECT COALESCE(MAX(int_id), 0) FROM tracks").fetchone()[0])
        row = conn.execute(
            "SELECT value FROM store_meta WHERE key = 'next_song'").fetchone()
        self._next_id = max(highest + 1, int(row[0]) if row else 1)
        self._alive = np.zeros(self._next_id + 1024, bool)
        for (number,) in conn.execute(
                "SELECT int_id FROM tracks WHERE format_version = ?",
                (FORMAT_VERSION,)):
            self._alive[number] = True
        self._segments, self._gaps = [], []
        self._fresh, self._fresh_sorted = {}, None
        lost = []
        for name, first, last, entries in conn.execute(
                "SELECT name, first_id, last_id, entries FROM segments"
                " ORDER BY first_id").fetchall():
            try:
                segment = hear_index.Segment(
                    self.index_dir, name, first, last)
                if segment.entries != entries or (
                        self._segments and first <= self._segments[-1].last):
                    segment.close()
                    raise hear_index.Damaged(name, "it's another one")
                self._segments.append(segment)
            except (OSError, hear_index.Damaged) as exc:
                logger.warning("a file of the Hear index is made again: %s", exc)
                lost.append((name,))
        if lost:
            with conn:
                conn.executemany(
                    "DELETE FROM segments WHERE name = ?", lost)
        self._sweep()
        at = 1
        for segment in self._segments:
            if segment.first > at:
                self._gaps.append((at, segment.first - 1))
            at = segment.last + 1
        if at < self._next_id:
            self._gaps.append((at, self._next_id - 1))
        self._gaps = [g for g in self._gaps if self._alive[g[0]:g[1] + 1].any()]
        # the last few wait in memory, as they did before the restart
        if self._gaps and self._gaps[-1][1] == self._next_id - 1 \
                and int(self._alive[self._gaps[-1][0]:].sum()) < FLUSH_SONGS:
            first, last = self._gaps.pop()
            self._fresh = {n: (h, o) for n, h, o in
                           self._unpacked(self._blobs(conn, first, last))}
        if self._gaps and sum(int(self._alive[a:b + 1].sum())
                              for a, b in self._gaps) <= BUILD_AT_ONCE:
            try:
                while self._gaps:
                    first, last = self._gaps[0]
                    self._list(conn, [hear_index.build(
                        self.index_dir, self._name(first, last),
                        self._unpacked(self._blobs(conn, first, last)),
                        first, last)])
                    self._gaps.pop(0)
            except OSError as exc:
                logger.warning("the Hear index can't be written: %s", exc)

    def _sweep(self) -> None:
        """Files of the index nobody lists: a crash, or one that was still
        in use when it was replaced."""
        known = {hear_index.path_of(self.index_dir, s.name).name
                 for s in self._segments}
        try:
            for path in self.index_dir.iterdir():
                if path.name.startswith("songs-") and path.name not in known:
                    path.unlink(missing_ok=True)
        except OSError:
            pass

    @staticmethod
    def _name(first: int, last: int) -> str:
        return f"songs-{first}-{last}-{secrets.token_hex(3)}"

    @staticmethod
    def _blobs(conn: sqlite3.Connection, first: int, last: int) -> Any:
        return conn.execute(
            "SELECT int_id, blob FROM tracks WHERE int_id BETWEEN ? AND ?"
            " AND format_version = ? ORDER BY int_id",
            (first, last, FORMAT_VERSION))

    @staticmethod
    def _unpacked(blobs: Iterable[tuple[int, bytes]]
                  ) -> Iterator[tuple[int, Any, Any]]:
        """(number, hashes, offsets) of stored songs. A blob that can't
        be read is left out: it stays in the store, where a new ingest
        repairs it."""
        for number, packed in blobs:
            try:
                hashes, offsets = _landmarks(zlib.decompress(bytes(packed)))
            except (HearError, zlib.error):
                logger.warning("the fingerprint of song %s can't be read", number)
                continue
            keep = offsets <= hear_index.MAX_OFFSET
            yield number, hashes[keep], offsets[keep]

    def _list(self, conn: sqlite3.Connection, made: list[Any],
              instead_of: list[Any] = ()) -> None:  # type: ignore[assignment]
        """New files are in place: from now on they're the index."""
        opened = [hear_index.Segment(self.index_dir, m.name, m.first, m.last)
                  for m in made]
        with conn:
            conn.executemany("DELETE FROM segments WHERE name = ?",
                             [(s.name,) for s in instead_of])
            conn.executemany(
                "INSERT INTO segments (name, first_id, last_id, entries)"
                " VALUES (?, ?, ?, ?)",
                [(m.name, m.first, m.last, m.entries) for m in made])
        for segment in instead_of:
            self._throw_away(segment)
        self._segments = sorted(self._segments + opened, key=lambda s: s.first)

    def _throw_away(self, segment: Any) -> None:
        self._segments = [s for s in self._segments if s is not segment]
        segment.close()
        try:
            hear_index.path_of(self.index_dir, segment.name).unlink(missing_ok=True)
        except OSError:
            pass  # the next open sweeps it

    def _make_again(self, exc: Any) -> None:
        """A file of the index can't be read. Its songs are in the store,
        so it goes and the keeper makes it again."""
        for segment in [s for s in self._segments if s.name == exc.name]:
            logger.warning("a file of the Hear index is made again: %s", exc)
            try:
                with self._conn as conn:
                    conn.execute("DELETE FROM segments WHERE name = ?",
                                 (segment.name,))
            except sqlite3.Error:
                return  # the whole folder is away: it may come back
            self._throw_away(segment)
            self._gaps = sorted([*self._gaps, (segment.first, segment.last)])

    def _put_away(self, conn: sqlite3.Connection) -> None:
        """The songs in memory become a file. If that fails (a full
        disk) they stay where they are: the blobs are saved already."""
        first = max([s.last for s in self._segments]
                    + [b for _a, b in self._gaps], default=0) + 1
        last = self._next_id - 1
        try:
            self._list(conn, [hear_index.build(
                self.index_dir, self._name(first, last),
                ((n, h, o) for n, (h, o) in self._fresh.items()),
                first, last)])
        except (OSError, hear_index.Damaged) as exc:
            logger.warning("the Hear index can't be written: %s", exc)
            return
        self._fresh, self._fresh_sorted = {}, None
        self._wake_keeper()

    def _due(self, quiet: bool = False) -> list[Any]:
        """The files to make one of: neighbours at the new end, once
        they're about as big as the one before them. That way the number
        of files stays small and a landmark is copied a few times, not
        once for every song after it. ``quiet``: nothing has come for a
        while, so tidy up properly."""
        sizes = [s.entries for s in self._segments]
        if self._gaps or len(sizes) < 2:
            return []
        if quiet:
            rest = sum(sizes) - sizes[0]
            if rest * 4 >= sizes[0]:
                return list(self._segments)
            return self._segments[1:] if len(sizes) > 2 else []
        i, total = len(sizes) - 1, sizes[-1]
        while i > 0 and sizes[i - 1] < 2 * total:
            i -= 1
            total += sizes[i]
        return self._segments[i:] if len(sizes) - i >= 3 else []

    def _wake_keeper(self) -> None:
        self._work.set()
        if self._keeper is None or not self._keeper.is_alive():
            self._keeper = threading.Thread(
                target=self._keep, name="hear-index", daemon=True)
            self._keeper.start()

    def _keep(self) -> None:
        """Builds what's missing and merges what's grown, beside the
        node's other work: the lock is only held to look and to list."""
        try:
            quiet = False
            while not self._stop.is_set():
                self._work.clear()
                try:
                    if self._keep_once(quiet):
                        continue
                except hear_index.Damaged as exc:
                    self._locked()
                    try:
                        before = len(self._gaps)
                        self._make_again(exc)
                        if len(self._gaps) > before:
                            continue
                    finally:
                        self._lock.release()
                except OSError as exc:
                    logger.warning("the Hear index can't be written: %s", exc)
                if quiet:
                    return
                quiet = not self._work.wait(QUIET_S)
        except hear_index.Stopped:
            pass
        except Exception:  # noqa: BLE001 - the index still answers as it is
            logger.exception("the Hear index couldn't be tidied")

    def _locked(self) -> None:
        """Take the lock, unless the store is being closed."""
        while not self._lock.acquire(timeout=0.2):
            if self._stop.is_set():
                raise hear_index.Stopped()
        if self._stop.is_set() or self._conn is None:
            self._lock.release()
            raise hear_index.Stopped()

    def _keep_once(self, quiet: bool) -> bool:
        """One piece of work. False when there's none."""
        with self._tidying:
            return self._fill_gap() or self._merge_some(quiet)

    def _merge_some(self, quiet: bool) -> bool:
        self._locked()
        try:
            parts = self._due(quiet)
            if not parts:
                return False
            need = sum(p.size for p in parts)
            if shutil.disk_usage(self.index_dir).free < need + (1 << 30):
                logger.warning("no room to tidy the Hear index: it needs %d MB"
                               " for a moment", need >> 20)
                return False
            alive = self._alive.copy()
        finally:
            self._lock.release()
        # its own handles: a match reads through the others meanwhile
        mine = []
        try:
            for part in parts:
                mine.append(hear_index.Segment(
                    part.folder, part.name, part.first, part.last))
            made = hear_index.merge(
                parts[0].folder, self._name(parts[0].first, parts[-1].last),
                mine, alive, self._stop.is_set)
        finally:
            for part in mine:
                part.close()
        self._locked()
        try:
            self._list(self._conn, [made], parts)
        finally:
            self._lock.release()
        return True

    def _fill_gap(self) -> bool:
        """The next stretch of songs without an index. The lock is held to
        read their blobs, not to sort them."""
        self._locked()
        try:
            if not self._gaps:
                return False
            first, last = self._gaps[0]
            row = self._conn.execute(
                "SELECT int_id FROM tracks WHERE int_id BETWEEN ? AND ?"
                " ORDER BY int_id LIMIT 1 OFFSET ?",
                (first, last, BUILD_SONGS)).fetchone()
            upto = min(last, int(row[0]) - 1) if row else last
            blobs = self._blobs(self._conn, first, upto).fetchall()
            folder = self.index_dir
        finally:
            self._lock.release()
        made = hear_index.build(folder, self._name(first, upto),
                                self._unpacked(blobs), first, upto)
        self._locked()
        try:
            self._list(self._conn, [made])
            if upto >= last:
                self._gaps.pop(0)
            else:
                self._gaps[0] = (upto + 1, last)
        finally:
            self._lock.release()
        return True

    def settle(self, quiet: bool = False) -> None:
        """Do now what the keeper would do in its own time."""
        with self._lock:
            if self._connection(create=False) is None \
                    or self._layout != STORE_LAYOUT_VERSION:
                return
        while self._keep_once(quiet):
            pass

    def _found(self, wanted: Any) -> Iterator[tuple[int, Any]]:
        """(which of the wanted hashes, its entries), from every file and
        from the songs that aren't in one yet."""
        for segment in list(self._segments):
            try:
                yield from segment.find(wanted)
            except hear_index.Damaged as exc:
                # the others still answer
                self._make_again(exc)
                self._wake_keeper()
        if self._fresh and self._fresh_sorted is None:
            self._fresh_sorted = hear_index.gather(
                (n, h, o) for n, (h, o) in self._fresh.items())
        if self._fresh_sorted is not None:
            hashes, entries = self._fresh_sorted
            for i, (a, b) in enumerate(zip(
                    np.searchsorted(hashes, wanted, side="left").tolist(),
                    np.searchsorted(hashes, wanted, side="right").tolist())):
                if b > a:
                    yield i, entries[a:b]

    def remove(self, track_id: str, format_version: int) -> bool:
        with self._lock:
            conn = self._connection(create=False)
            if conn is None:
                return False
            if self._layout == STORE_LAYOUT_VERSION:
                return self._remove_v3(conn, track_id, format_version)
            return self._remove_v1(conn, track_id, format_version)

    def _remove_v1(self, conn: sqlite3.Connection, track_id: str,
                   format_version: int) -> bool:
        # The identity is read before the delete so the live
        # page can say WHAT went away, not just that something did.
        row = conn.execute(
            "SELECT title, artist FROM blobs WHERE track_id = ?"
            " AND format_version = ?",
            (track_id, format_version)).fetchone()
        with conn:
            cur = conn.execute(
                "DELETE FROM blobs WHERE track_id = ?"
                " AND format_version = ?",
                (track_id, format_version))
            conn.execute(
                "DELETE FROM index_entries WHERE track_id = ?"
                " AND format_version = ?",
                (track_id, format_version))
        removed = cur.rowcount > 0
        if removed:
            self.activity.record(
                "remove", track_id=track_id,
                title=row[0] if row else None,
                artist=row[1] if row else None)
        return removed

    def _remove_v3(self, conn: sqlite3.Connection, track_id: str,
                   format_version: int) -> bool:
        row = conn.execute(
            "SELECT int_id, title, artist FROM tracks"
            " WHERE track_id = ? AND format_version = ?",
            (track_id, format_version)).fetchone()
        if row is None:
            return False
        int_id = int(row[0])
        with conn:
            self._keep_next_id(conn, self._next_id)
            cur = conn.execute(
                "DELETE FROM tracks WHERE int_id = ?", (int_id,))
        removed = cur.rowcount > 0
        if removed:
            self._forget(int_id)
            self.activity.record(
                "remove", track_id=track_id,
                title=row[1], artist=row[2])
        return removed

    # -- reads ----------------------------------------------------------

    def _postings_v1(self, conn: sqlite3.Connection,
                     h: int) -> list[tuple[str, int]]:
        return [(str(t), int(o)) for t, o in conn.execute(
            "SELECT track_id, offset FROM index_entries WHERE hash = ?"
            " AND format_version = ?",
            (h, FORMAT_VERSION))]

    def match(self, blob: bytes) -> dict[str, Any] | None:
        """Match a query blob against the index. Returns the winning
        track's identity + counts when the acceptance rule clears,
        else None. A store that was never created matches nothing
        and stays uncreated. The matcher votes over the WHOLE query,
        exactly as fpv1 does (M2): size is bounded at the API
        boundary (MAX_QUERY_BLOB_BYTES), never by silently slicing
        the query here — a slice would throw away exactly the tail
        landmarks a late alignment lives in."""
        hashes, offsets = decode_blob(blob)
        with self._lock:
            conn = self._connection(create=False)
            if conn is None:
                return None
            if self._layout == STORE_LAYOUT_VERSION:
                asked = np.array(hashes, np.uint32)
                order = np.argsort(asked, kind="stable")
                wanted, starts = np.unique(asked[order], return_index=True)
                places = np.split(
                    np.array(offsets, np.int64)[order], starts[1:])
                win, best, runner, began = hear_index.tally(
                    ((entries, places[i]) for i, entries in self._found(wanted)),
                    self._alive)
                if win is None or not clears_acceptance(best, runner):
                    return None
                row = conn.execute(
                    "SELECT track_id, recording_mbid, title, artist,"
                    " album, duration_s, provider_ids, blob_digest"
                    " FROM tracks WHERE int_id = ?", (win,)).fetchone()
            else:
                began = None
                win, best, runner = vote(
                    lambda h: self._postings_v1(conn, h), hashes, offsets)
                if win is None:
                    return None
                row = conn.execute(
                    "SELECT track_id, recording_mbid, title, artist,"
                    " album, duration_s, provider_ids, blob_digest"
                    " FROM blobs WHERE track_id = ?"
                    " AND format_version = ?",
                    (win, FORMAT_VERSION)).fetchone()
        if row is None:
            return None
        return {
            "track_id": row[0],
            "recording": _identity(row[1], row[2], row[3], row[4], row[6]),
            "duration_s": row[5],
            "blob_digest": row[7],
            "best": best,
            "second_best": runner,
            # seconds into the song when the query began, None when it isn't clear
            "at_s": None if began is None else round(began * HOP_S, 2),
        }

    def status(self) -> dict[str, Any]:
        """Real counts and real on-disk bytes. An uncreated store
        reports zeros and creates nothing."""
        with self._lock:
            conn = self._connection(create=False)
            if conn is None:
                return {"tracks": 0, "landmarks": 0, "bytes_used": 0}
            table = "tracks" if self._layout == STORE_LAYOUT_VERSION \
                else "blobs"
            tracks, landmarks = conn.execute(
                f"SELECT COUNT(*), COALESCE(SUM(landmark_count), 0)"
                f" FROM {table}").fetchone()
        bytes_used = 0
        for suffix in ("", "-wal", "-shm"):
            try:
                bytes_used += Path(str(self.path) + suffix).stat().st_size
            except OSError:
                pass
        with self._lock:
            bytes_used += sum(s.size for s in self._segments)
        # Conversion sidecars still beside the store are real
        # on-disk footprint too (a backup whose cleanup failed is
        # ~a second store until the next open settles it); leaving
        # them out would under-report exactly when the disk is
        # fullest.
        for marker in (_BAK_SUFFIX, _TMP_SUFFIX):
            for suffix in _FILE_SUFFIXES:
                try:
                    bytes_used += self._sidecar(marker, suffix) \
                        .stat().st_size
                except OSError:
                    pass
        return {"tracks": int(tracks), "landmarks": int(landmarks),
                "bytes_used": bytes_used}

    # -- moving -----------------------------------------------------------

    def move_to(self, new_dir: str | Path) -> None:
        """Move the store file(s) to a new data folder and keep
        serving from there.

        Refused up front (M4) when the destination already holds a
        hear store file that is not this store's own: overwriting a
        stranger's hear.sqlite3 would destroy their fingerprint
        data, so the move is an error, never a clobber.

        Failure semantics are per file (M5), because a move is not
        atomic: originals are unlinked only after every copy has
        landed, and the point of no return is the FIRST successful
        unlink. Before any unlink, a failure rolls back cleanly —
        partial copies are removed and the store keeps serving from
        the old folder, untouched. Once any original is gone, the
        move is COMPLETED instead: the remaining files are copied
        and unlinked best-effort and the store points at the new
        folder, because the new folder is then the only complete
        location — rolling back to a folder missing its main file
        would reopen an empty store and orphan the data that did
        move. (The main file is copied and unlinked first, so any
        completed move always has it.)

        An interrupted conversion swap is settled FIRST, before
        anything is copied: if a crash left the only copy of the
        store at the .v1bak path, copying just the main trio would
        'succeed' while stranding it in the old folder. Recovery
        runs up front, and a swap state that still cannot be
        settled is refused outright, never silently left behind."""
        new_dir = Path(new_dir)
        with self._lock:
            old_dir = self.dir
            if new_dir.resolve() == old_dir.resolve():
                return
            self.close()
            self._recover_interrupted_swap()
            if self._sidecar(_BAK_SUFFIX).exists() or (
                    not self.path.exists()
                    and self._sidecar(_TMP_SUFFIX).exists()):
                raise HearError(
                    "the fingerprint store has an unfinished"
                    " conversion beside it that could not be settled;"
                    " refusing to move it — open the store once and"
                    " try the move again")
            suffixes = ("", "-wal", "-shm")
            for suffix in suffixes:
                dst = Path(str(new_dir / DB_FILENAME) + suffix)
                src = Path(str(old_dir / DB_FILENAME) + suffix)
                if dst.exists() and dst.resolve() != src.resolve():
                    raise HearError(
                        "the destination folder already holds a hear"
                        f" store ({dst.name}); refusing to overwrite it")
            # Per-file state, updated in place as the move progresses
            # so the failure path knows exactly how far it got:
            # {"src", "dst", "copied", "unlinked"}.
            files = [
                {"src": Path(str(old_dir / DB_FILENAME) + suffix),
                 "dst": Path(str(new_dir / DB_FILENAME) + suffix),
                 "copied": False, "unlinked": False}
                for suffix in suffixes
            ]
            # the index goes along. it could be made again over there, but
            # for a big library that's an hour, and this is minutes
            old_index, new_index = old_dir / INDEX_FOLDER, new_dir / INDEX_FOLDER
            if old_index.is_dir():
                files += [
                    {"src": path, "dst": new_index / path.name,
                     "copied": False, "unlinked": False}
                    for path in sorted(old_index.iterdir())
                    if path.name.startswith("songs-")]
            try:
                new_dir.mkdir(parents=True, exist_ok=True)
                if len(files) > len(suffixes):
                    new_index.mkdir(exist_ok=True)
                for entry in files:
                    if entry["src"].exists():
                        shutil.copy2(entry["src"], entry["dst"])
                        entry["copied"] = True
                for entry in files:
                    if entry["copied"]:
                        entry["src"].unlink()
                        entry["unlinked"] = True
                self.dir = new_dir
            except Exception:
                if not any(entry["unlinked"] for entry in files):
                    # Nothing has left the old folder: remove the
                    # partial copies and keep serving from there.
                    for entry in files:
                        if entry["copied"]:
                            try:
                                entry["dst"].unlink()
                            except OSError:
                                pass
                    self.dir = old_dir
                    raise
                # Point of no return passed: complete the move.
                for entry in files:
                    try:
                        if not entry["copied"] and entry["src"].exists():
                            shutil.copy2(entry["src"], entry["dst"])
                            entry["copied"] = True
                        if entry["copied"] and not entry["unlinked"] \
                                and entry["src"].exists():
                            entry["src"].unlink()
                    except OSError:
                        pass
                self.dir = new_dir

def _identity(recording_mbid: Any, title: Any, artist: Any, album: Any,
              provider_ids_json: Any) -> dict[str, Any]:
    """The recording identity shape every Hear surface carries
    (contract: {recording_mbid, title, artist, album, provider_ids})."""
    try:
        provider_ids = json.loads(provider_ids_json or "{}")
        if not isinstance(provider_ids, dict):
            provider_ids = {}
    except (ValueError, TypeError):
        provider_ids = {}
    return {
        "recording_mbid": recording_mbid or None,
        "title": title or "",
        "artist": artist or "",
        "album": album or None,
        "provider_ids": provider_ids,
    }


# -- answering ------------------------------------------------------------


class HearResponder:
    """Answers identify asks from this node's own index — the
    responder convention from the metadata network: silence unless
    the acceptance rule clears. Answering is gated by the caller
    (the service registers the handler only while Hear answering is
    on); the mode gate mirrors the metadata responder: a leech-mode
    node never answers."""

    def __init__(self, store_provider: Callable[[], HearStore | None],
                 answering_enabled: Callable[[], bool],
                 mode_provider: Callable[[], str] | None = None):
        self._store_provider = store_provider
        self._answering_enabled = answering_enabled
        self._mode_provider = mode_provider

    def handle(self, query: dict[str, Any]) -> list[dict[str, Any]]:
        if not isinstance(query, dict) or query.get("kind") != "identify":
            return []
        if not self._answering_enabled():
            return []
        # Nodes answer asks only in formats they hold (design
        # section 3.4): a query naming any other format version —
        # or none — gets silence, never a v1 answer (L2).
        if query.get("format_version") != FORMAT_VERSION:
            return []
        if self._mode_provider is not None:
            try:
                mode = str(self._mode_provider() or "")
            except Exception:  # noqa: BLE001 - the gate fails CLOSED (L3)
                return []
            if mode == "leech":
                return []
        landmarks_b64 = query.get("landmarks_b64")
        if not isinstance(landmarks_b64, str) or not landmarks_b64:
            return []
        import base64
        try:
            blob = base64.b64decode(landmarks_b64, validate=True)
        except Exception:  # noqa: BLE001 - malformed ask: silence
            return []
        store = self._store_provider()
        if store is None:
            return []
        try:
            hit = store.match(blob)
        except HearError:
            return []
        # Only an ask the node actually ran the matcher on counts
        # for the live page: the silences above (answering off,
        # wrong format, leech mode, malformed) were never answered
        # asks, so they are not recorded as misses.
        if hit is None:
            store.activity.record("relay", result="miss")
            return []
        store.activity.record(
            "relay", result="hit",
            title=hit["recording"].get("title"),
            artist=hit["recording"].get("artist"))
        return [{
            "kind": "identify",
            "format_version": FORMAT_VERSION,
            "recording": hit["recording"],
            "best": hit["best"],
            "second_best": hit["second_best"],
            "blob_digest": hit["blob_digest"],
        }]


# -- asking + merge (design section 6.4) -----------------------------------


def _normalize(text: str) -> str:
    return re.sub(r"[^a-z0-9]+", " ", str(text or "").lower()).strip()


def recording_key(recording: dict[str, Any]) -> str:
    """Group answers by recording: the MBID when present, else the
    normalized title+artist."""
    mbid = recording.get("recording_mbid")
    if isinstance(mbid, str) and mbid.strip():
        return f"mbid:{mbid.strip().lower()}"
    return "ta:" + _normalize(str(recording.get("title") or "")) + \
        "|" + _normalize(str(recording.get("artist") or ""))


def _identity_completeness(recording: dict[str, Any]) -> int:
    score = 0
    if recording.get("recording_mbid"):
        score += 2
    if recording.get("album"):
        score += 1
    provider_ids = recording.get("provider_ids")
    if isinstance(provider_ids, dict):
        score += sum(1 for v in provider_ids.values() if v)
    return score


def _answerer_key(answer: dict[str, Any]) -> str:
    """Who actually answered, for witness counting (H1). The relay
    stamps every routed answer with the authenticated node id of
    the connection that sent it, and the node relay client threads
    that stamp onto each batch as `relay_answerer` — an identity
    the answerer cannot choose. A payload blob_digest is NEVER a
    witness key on its own: digests are self-reported, and one node
    minting fresh digests per envelope would otherwise fabricate a
    Match alone. The digest fallback below exists only for answers
    that never crossed a relay (local test doubles, direct calls):
    there, one digest stands in for one answerer, which still caps
    a single source at one counted answer per recording."""
    stamped = answer.get("relay_answerer")
    if isinstance(stamped, str) and stamped:
        return f"node:{stamped}"
    return f"digest:{answer.get('blob_digest') or ''}"


def merge_answers(answers: Iterable[dict[str, Any]]) -> dict[str, Any]:
    """Merge network answers per design section 6.4, hardened (H1).

    Group by recording. Witness counting is answerer-first: at most
    ONE answer per answering node counts per recording (its
    strongest), and witnesses are then the distinct blob digests
    among those counted answers — so ten copies of the same file
    are one witness with ten mouths, AND one node with ten
    envelopes and ten invented digests is still one witness.
    Identity and score are taken from the SAME answer (M6): the
    strongest counted one — never the score from one answerer and
    the identity from another, which let a weak grouped answer
    poison an honest consensus's identity. Rank groups by witness
    count, then that answer's strength, then its identity
    completeness. Tiers: match = >= 2 independent witnesses,
    likely = exactly 1, none = nothing cleared the acceptance
    floor. Answers that do not themselves clear the acceptance
    rule are not witnesses at all.
    """
    groups: dict[str, dict[str, dict[str, Any]]] = {}
    for answer in answers:
        if not isinstance(answer, dict) or answer.get("kind") != "identify":
            continue
        recording = answer.get("recording")
        if not isinstance(recording, dict):
            continue
        try:
            best = int(answer.get("best") or 0)
            second = int(answer.get("second_best") or 0)
        except (TypeError, ValueError):
            continue
        if not clears_acceptance(best, second):
            continue
        key = recording_key(recording)
        counted = groups.setdefault(key, {})
        answerer = _answerer_key(answer)
        current = counted.get(answerer)
        if current is None or (best, best - second) > (
                current["best"], current["best"] - current["second_best"]):
            counted[answerer] = {
                "recording": recording, "best": best, "second_best": second,
                "blob_digest": str(answer.get("blob_digest") or ""),
                "completeness": _identity_completeness(recording),
            }
    ranked_groups: list[dict[str, Any]] = []
    for counted in groups.values():
        if not counted:
            continue
        counted_answers = list(counted.values())
        # Witnesses: distinct digests among the counted (one-per-
        # node) answers; a counted answer with no digest stands for
        # itself, keyed by its position so it cannot merge with or
        # inflate another.
        witness_keys = {
            entry["blob_digest"] or f"undigested-{i}"
            for i, entry in enumerate(counted_answers)
        }
        strongest = max(
            counted_answers,
            key=lambda e: (e["best"], e["best"] - e["second_best"],
                           e["completeness"]))
        ranked_groups.append({
            "recording": strongest["recording"],
            "best": strongest["best"],
            "second_best": strongest["second_best"],
            "blob_digest": strongest["blob_digest"] or None,
            "completeness": strongest["completeness"],
            "witnesses": len(witness_keys),
        })
    if not ranked_groups:
        return {"tier": "none"}
    ranked_groups.sort(
        key=lambda g: (-g["witnesses"], -g["best"],
                       -(g["best"] - g["second_best"]), -g["completeness"]))
    top = ranked_groups[0]
    return {
        "tier": "match" if top["witnesses"] >= 2 else "likely",
        "source": "network",
        "recording": top["recording"],
        "score": top["best"],
        "margin": top["best"] - top["second_best"],
        "witnesses": top["witnesses"],
        "blob_digest": top["blob_digest"],
    }


def fit_query_for_relay(landmarks_b64: str) -> str | None:
    """Fit a query blob to the relay protocol's landmark budget
    (M1). An over-budget query is not a local error — the relay
    strikes the ASKING node's connection for it — so the asker
    truncates its own blob to the cap and re-encodes before
    sending: the first RELAY_MAX_QUERY_LANDMARKS landmarks (the
    blob is sorted by offset, so this keeps the earliest, densest
    part of the capture; a real 12 s query is ~700 landmarks and
    never comes near the cap). Returns None when the payload does
    not decode at all — nothing sane can be sent then."""
    import base64
    if len(landmarks_b64) <= RELAY_MAX_LANDMARKS_B64_CHARS:
        return landmarks_b64
    try:
        blob = base64.b64decode(landmarks_b64, validate=True)
        hashes, offsets = decode_blob(blob)
    except Exception:  # noqa: BLE001 - unsendable either way
        return None
    blob = encode_blob(
        hashes[:RELAY_MAX_QUERY_LANDMARKS],
        offsets[:RELAY_MAX_QUERY_LANDMARKS])
    return base64.b64encode(blob).decode()


class HearQuerier:
    """The asking side: one identify ask over the relay client,
    merged per section 6.4, with early close on a Match-tier
    consensus (>= 2 independent witnesses) inside the relay's
    existing window/grace pattern."""

    def __init__(self, relay_provider: Callable[[], Any | None]):
        self._relay_provider = relay_provider

    def ask(self, landmarks_b64: str, duration_s: float | None,
            window_s: float = 4.0) -> dict[str, Any]:
        fitted = fit_query_for_relay(landmarks_b64)
        if fitted is None:
            return {"tier": "none", "asked_network": False}
        landmarks_b64 = fitted
        client = None
        if self._relay_provider is not None:
            try:
                client = self._relay_provider()
            except Exception:  # noqa: BLE001 - no client, no ask
                client = None
        if client is None:
            return {"tier": "none", "asked_network": False}
        answers: list[dict[str, Any]] = []
        try:
            stream = client.query(
                "identify", "identify",
                payload={
                    "format_version": FORMAT_VERSION,
                    "landmarks_b64": landmarks_b64,
                    "duration_s": duration_s,
                },
                window_s=window_s)
        except Exception:  # noqa: BLE001 - relay trouble reads as no answers
            return {"tier": "none", "asked_network": False}
        merged = merge_answers(answers)
        for batch in stream:
            if isinstance(batch, dict):
                answers.append(batch)
            merged = merge_answers(answers)
            if merged.get("tier") == "match":
                # Early close on strong consensus, the querier
                # pattern: only when the wire close was queued.
                early_close = getattr(stream, "close_early", None)
                if callable(early_close):
                    try:
                        if early_close():
                            break
                    except Exception:  # noqa: BLE001 - best-effort
                        pass
                else:
                    closer = getattr(stream, "close", None)
                    if callable(closer):
                        try:
                            closer()
                        except Exception:  # noqa: BLE001, S110
                            pass
                        break
        return {**merged, "asked_network": True}
