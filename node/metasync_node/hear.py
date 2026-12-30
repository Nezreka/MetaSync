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
layout v2 packs the index and compresses the stored blobs; a layout
v1 file is converted in place on first open, and keeps serving if
the conversion cannot complete. The blob format is the frozen fp v1 format (P0): a 12-byte
header (magic FPV1, version 1, uint32 count) plus 8 bytes per landmark
(uint32 hash, uint32 anchor offset in hops), sorted by (offset, hash).
The index layout is a local implementation detail; the matcher is
not — its offset voting and acceptance rule reproduce fpv1.py's
matcher exactly:

    match iff best offset-bin count >= 8 AND (best - runner-up) >= 3

where the runner-up is the best bin count of any OTHER track (fpv1's
MatchResult semantics). The matcher here is pure stdlib (the node has
no numpy); the voting arithmetic is the same.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import sqlite3
import struct
import threading
import time
import zlib
from collections import Counter, deque
from itertools import groupby, zip_longest
from pathlib import Path
from typing import Any, Callable, Iterable

FORMAT_VERSION = 1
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


STORE_LAYOUT_VERSION = 2

# Conversion sidecars, next to the store file: the v2 build lands in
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

_V2_SCHEMA = """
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
CREATE TABLE IF NOT EXISTS postings (
    hash INTEGER PRIMARY KEY,
    data BLOB NOT NULL
);
"""


# -- packed postings codec ------------------------------------------------
#
# One postings row per distinct hash; the value packs that hash's
# (track, offset) pairs as varints: an entry count, then per entry a
# varint delta of the integer track id (entries are sorted by
# (int_id, offset), so deltas are >= 0) and a varint anchor offset.
# A landmark costs ~2 varints (~3-5 B) in the index instead of a
# full table row plus two B-tree index entries (~60 B measured in
# the v1 layout — see hear-build/p1-packed/RESULTS.md).


def _enc_varint(n: int) -> bytes:
    out = bytearray()
    while True:
        b = n & 0x7F
        n >>= 7
        if n:
            out.append(b | 0x80)
        else:
            out.append(b)
            return bytes(out)


def _dec_varint(buf: bytes, pos: int) -> tuple[int, int]:
    result = 0
    shift = 0
    while True:
        if pos >= len(buf):
            raise HearError("packed postings are truncated")
        b = buf[pos]
        pos += 1
        result |= (b & 0x7F) << shift
        if not (b & 0x80):
            return result, pos
        shift += 7


def _encode_postings(pairs: list[tuple[int, int]]) -> bytes:
    """pairs sorted by (int_id, offset)."""
    out = bytearray()
    out += _enc_varint(len(pairs))
    prev = 0
    for int_id, off in pairs:
        out += _enc_varint(int_id - prev)
        prev = int_id
        out += _enc_varint(off)
    return bytes(out)


def _decode_postings(buf: bytes) -> list[tuple[int, int]]:
    n, pos = _dec_varint(buf, 0)
    out: list[tuple[int, int]] = []
    prev = 0
    for _ in range(n):
        delta, pos = _dec_varint(buf, pos)
        off, pos = _dec_varint(buf, pos)
        prev += delta
        out.append((prev, off))
    return out


def _group_landmarks(
        hashes: list[int], offsets: list[int]) -> dict[int, list[int]]:
    """hash -> [offsets ascending]. The blob is sorted by
    (offset, hash), so per-hash offset lists come out sorted."""
    grouped: dict[int, list[int]] = {}
    for h, o in zip(hashes, offsets):
        grouped.setdefault(h, []).append(o)
    return grouped


def _layout_of_tables(tables: set[str]) -> int | None:
    """Which store layout a set of table names describes: the v2
    marker tables, the v1 blobs table, or None for a file with no
    hear tables at all (an empty file — a crashed first create)."""
    if "tracks" in tables and "postings" in tables:
        return STORE_LAYOUT_VERSION
    if "blobs" in tables:
        return 1
    return None


class HearStore:
    """Fingerprints + the index the matcher votes over, in one
    SQLite file in the Hear data folder. Thread-safe (one
    connection, one lock — the node's usual shape). Constructing
    the store does NOT create the file; the first write does (the
    meta_claims.sqlite3 precedent).

    Layout v2 (current): one row per track in `tracks` — the blob
    zlib-compressed (blob_digest still names the RAW blob; it is
    the contract digest) — plus `postings`, the packed inverted
    index above. Measured against v1 on real fingerprints: ~188 KB
    per track against ~634 KB, and match latency ~19x better with
    identical answers (hear-build/p1-packed/RESULTS.md).

    Layout v1 (legacy): one row per landmark in `index_entries`.
    A v1 file is converted on first open — the v2 file is built
    beside it, self-checked (track count, landmark count, every
    blob's digest, and the postings' full content rebuilt from the
    blobs and compared entry for entry), and swapped in atomically;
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
        # v2 only: the int_ids match() may vote on (rows at the
        # current fp FORMAT_VERSION), rebuilt lazily after a write.
        self._match_ids: frozenset[int] | None = None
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
        with self._lock:
            if self._conn is not None:
                self._conn.close()
                self._conn = None
            self._layout = None
            self._match_ids = None

    # -- opening, layout detection, conversion ---------------------------

    def _connection(self, create: bool) -> sqlite3.Connection | None:
        if self._conn is not None:
            return self._conn
        self._recover_interrupted_swap()
        if not self.path.exists():
            if not create:
                return None
            self.dir.mkdir(parents=True, exist_ok=True)
            conn = sqlite3.connect(str(self.path), check_same_thread=False)
            self._init_v2(conn)
            self._conn = conn
            self._layout = STORE_LAYOUT_VERSION
            return conn
        conn = sqlite3.connect(str(self.path), check_same_thread=False)
        layout = self._detect_layout(conn)
        if layout == STORE_LAYOUT_VERSION:
            self._conn = conn
            self._layout = STORE_LAYOUT_VERSION
            return conn
        if layout is None:
            # No hear tables: an empty file (a crashed first
            # create leaves one). Initialise it as v2 in place.
            self._init_v2(conn)
            self._conn = conn
            self._layout = STORE_LAYOUT_VERSION
            return conn
        # A v1 store. Convert it if we can; then serve whatever
        # layout the file actually has afterwards — v2 when the
        # conversion landed, v1 (through the legacy paths) when
        # anything about it failed.
        conn.close()
        self._convert_v1_to_v2()
        conn = sqlite3.connect(str(self.path), check_same_thread=False)
        layout = self._detect_layout(conn)
        if layout == STORE_LAYOUT_VERSION:
            self._conn = conn
            self._layout = STORE_LAYOUT_VERSION
            return conn
        if layout is None:
            self._init_v2(conn)
            self._conn = conn
            self._layout = STORE_LAYOUT_VERSION
            return conn
        self._init_v1(conn)
        self._conn = conn
        self._layout = 1
        return conn

    @staticmethod
    def _init_v2(conn: sqlite3.Connection) -> None:
        conn.executescript(_V2_SCHEMA)
        conn.execute(
            "INSERT OR REPLACE INTO store_meta (key, value)"
            " VALUES ('layout_version', ?)",
            (str(STORE_LAYOUT_VERSION),))
        conn.commit()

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
        if layout == STORE_LAYOUT_VERSION and "store_meta" in tables:
            row = conn.execute(
                "SELECT value FROM store_meta"
                " WHERE key = 'layout_version'").fetchone()
            if row is not None:
                try:
                    version = int(row[0])
                except (TypeError, ValueError):
                    version = -1
                if version != STORE_LAYOUT_VERSION:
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
        trio to .v1bak, then renames the verified v2 build over the
        store path, then deletes the backup — so:

        * main missing, backup present: the swap died between the
          renames; the backup is the only store — put it back.
        * main missing, backup missing, build present: the build
          is all that survives. It is promoted only after passing
          the full conversion self-check against its own rows —
          a partial build that merely has the v2 shape stays put.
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
        self-check against its OWN track rows: marker, digests,
        and postings content rebuilt from its blobs. Recovery
        promotes a build only on this — the v2 shape alone (a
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
            return self._check_v2_file(tmp, meta)
        except Exception:  # noqa: BLE001 - unsound is an answer here
            return False

    def _convert_v1_to_v2(self) -> bool:
        """Rebuild the v1 store at self.path in the v2 layout and
        swap it in. Returns True only when the v2 store is live.
        Any failure — a corrupt blob, a digest that does not match
        its bytes, a failed self-check, an interrupted swap — leaves
        the v1 file intact; the caller then serves it as v1."""
        tmp = self._sidecar(_TMP_SUFFIX)
        try:
            meta = self._read_v1_meta()
            if meta is None:
                return False
            self._build_v2_file(tmp)
            if not self._check_v2_file(tmp, meta):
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
        the v2 build assigns integer ids. Also checkpoints the v1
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

    def _build_v2_file(self, tmp: Path) -> None:
        """Stream the v1 blobs into a fresh v2 file at tmp: track
        rows as they come (blobs compressed), every landmark into a
        temp triples table, then ONE sorted pass builds the packed
        postings — memory stays bounded no matter how big the v1
        store is. Rows stream in (track_id, format_version) order,
        the same order _read_v1_meta checked, so the integer ids
        assigned here line up with the self-check's expectation."""
        for suffix in _FILE_SUFFIXES:
            Path(str(tmp) + suffix).unlink(missing_ok=True)
        src = sqlite3.connect(str(self.path), check_same_thread=False)
        dst = sqlite3.connect(str(tmp), check_same_thread=False)
        try:
            self._init_v2(dst)
            dst.execute(
                "CREATE TEMP TABLE triples ("
                " hash INTEGER NOT NULL, int_id INTEGER NOT NULL,"
                " offset INTEGER NOT NULL)")
            cursor = src.execute(
                "SELECT track_id, format_version, recording_mbid,"
                " title, artist, album, duration_s, provider_ids,"
                " blob, blob_digest, landmark_count FROM blobs"
                " ORDER BY track_id, format_version")
            int_id = 0
            for row in cursor:
                int_id += 1
                blob = bytes(row[8])
                hashes, offsets = decode_blob(blob)
                dst.execute(
                    "INSERT INTO tracks (int_id, track_id,"
                    " format_version, recording_mbid, title, artist,"
                    " album, duration_s, provider_ids, blob,"
                    " blob_digest, landmark_count)"
                    " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    (int_id, row[0], row[1], row[2], row[3], row[4],
                     row[5], row[6], row[7], zlib.compress(blob, 6),
                     row[9], row[10]))
                dst.executemany(
                    "INSERT INTO triples (hash, int_id, offset)"
                    " VALUES (?, ?, ?)",
                    [(h, int_id, o) for h, o in zip(hashes, offsets)])
            dst.commit()
            # The sorted pass: SQLite orders the triples (spilling
            # to disk as needed); each hash's pairs arrive in
            # (int_id, offset) order, ready to pack.
            current_hash: int | None = None
            pairs: list[tuple[int, int]] = []
            for h, iid, off in dst.execute(
                    "SELECT hash, int_id, offset FROM triples"
                    " ORDER BY hash, int_id, offset"):
                if h != current_hash:
                    if pairs:
                        dst.execute(
                            "INSERT INTO postings (hash, data)"
                            " VALUES (?, ?)",
                            (current_hash, _encode_postings(pairs)))
                    current_hash = h
                    pairs = []
                pairs.append((iid, off))
            if pairs:
                dst.execute(
                    "INSERT INTO postings (hash, data) VALUES (?, ?)",
                    (current_hash, _encode_postings(pairs)))
            dst.execute("DROP TABLE triples")
            dst.commit()
        finally:
            src.close()
            dst.close()

    def _check_v2_file(self, tmp: Path, meta: list[tuple]) -> bool:
        """The conversion self-check, over the built file: the
        layout marker is v2; the track rows are exactly the source
        rows (identity, digest, landmark count, in id order); every
        stored blob decompresses to bytes matching its digest; and
        the packed postings contain EXACTLY the landmarks those
        verified blobs decode to — rebuilt into a temp table and
        compared against the stored postings entry for entry, in
        (hash, int_id, offset) order. A totals-only check would
        bless a build that redistributed landmarks across hashes;
        this one cannot. Anything less and the v1 store keeps
        serving."""
        conn = sqlite3.connect(str(tmp), check_same_thread=False)
        try:
            if self._detect_layout(conn) != STORE_LAYOUT_VERSION:
                return False
            rows = conn.execute(
                "SELECT track_id, format_version, recording_mbid,"
                " title, artist, album, duration_s, provider_ids,"
                " blob_digest, landmark_count FROM tracks"
                " ORDER BY int_id").fetchall()
            if [tuple(r) for r in rows] != [tuple(r) for r in meta]:
                return False
            conn.execute(
                "CREATE TEMP TABLE expected ("
                " hash INTEGER NOT NULL, int_id INTEGER NOT NULL,"
                " offset INTEGER NOT NULL)")
            for int_id, blob, digest, count in conn.execute(
                    "SELECT int_id, blob, blob_digest, landmark_count"
                    " FROM tracks ORDER BY int_id"):
                raw = zlib.decompress(bytes(blob))
                if blob_sha256(raw) != str(digest).lower():
                    return False
                hashes, offsets = decode_blob(raw)
                if len(hashes) != int(count):
                    return False
                conn.executemany(
                    "INSERT INTO expected (hash, int_id, offset)"
                    " VALUES (?, ?, ?)",
                    [(h, int_id, o) for h, o in zip(hashes, offsets)])
            conn.commit()
            # Walk both sides grouped by hash, in the same order:
            # the expected triples stream out of the sort, the
            # stored postings decode row by row. Every group must
            # be identical, and both sides must end together.
            expected_groups = groupby(
                conn.execute(
                    "SELECT hash, int_id, offset FROM expected"
                    " ORDER BY hash, int_id, offset"),
                key=lambda r: r[0])
            stored_rows = conn.execute(
                "SELECT hash, data FROM postings ORDER BY hash")
            pairs = zip_longest(stored_rows, expected_groups,
                                fillvalue=None)
            for stored_row, expected_group in pairs:
                if stored_row is None or expected_group is None:
                    return False  # one side ran out: hash sets differ
                h, data = stored_row
                e_hash, e_rows = expected_group
                if h != e_hash:
                    return False
                if [(int(iid), int(off)) for _h, iid, off in e_rows] != \
                        _decode_postings(bytes(data)):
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
        """Rename the verified v2 build over the store path. The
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
        hashes, offsets = decode_blob(blob)
        if len(hashes) > MAX_TRACK_LANDMARKS:
            raise HearError(
                f"blob carries {len(hashes)} landmarks, over the"
                f" per-track ceiling of {MAX_TRACK_LANDMARKS}")
        with self._lock:
            conn = self._connection(create=True)
            assert conn is not None
            if self._layout == STORE_LAYOUT_VERSION:
                self._ingest_v2(conn, track_id=track_id,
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
                                hashes=hashes, offsets=offsets)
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

    def _ingest_v2(self, conn: sqlite3.Connection, *,
                   track_id: str, recording_mbid: str | None,
                   title: str, artist: str, album: str | None,
                   duration_s: float | None,
                   provider_ids: dict[str, Any] | None,
                   format_version: int, blob: bytes, digest: str,
                   hashes: list[int], offsets: list[int]) -> None:
        with conn:
            row = conn.execute(
                "SELECT int_id, blob FROM tracks WHERE track_id = ?"
                " AND format_version = ?",
                (track_id, format_version)).fetchone()
            if row is not None:
                int_id = int(row[0])
                self._strip_track_postings(conn, int_id, bytes(row[1]))
            else:
                int_id = int(conn.execute(
                    "SELECT COALESCE(MAX(int_id), 0) + 1 FROM tracks"
                ).fetchone()[0])
            self._apply_postings(
                conn, int_id, _group_landmarks(hashes, offsets),
                strip=False)
            conn.execute(
                "INSERT OR REPLACE INTO tracks (int_id, track_id,"
                " format_version, recording_mbid, title, artist, album,"
                " duration_s, provider_ids, blob, blob_digest,"
                " landmark_count) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (int_id, track_id, format_version, recording_mbid, title,
                 artist, album, duration_s,
                 json.dumps(provider_ids or {}, sort_keys=True),
                 zlib.compress(blob, 6), digest, len(hashes)))
        self._match_ids = None

    def _apply_postings(self, conn: sqlite3.Connection, int_id: int,
                        grouped: dict[int, list[int]], *,
                        strip: bool) -> None:
        """Merge (strip=False) or remove (strip=True) one track's
        postings. Caller holds the transaction. Removing a track's
        entries needs its landmark list, which lives in its stored
        blob — the same blob the digest on the row verifies."""
        existing = self._fetch_postings(conn, list(grouped.keys()))
        upserts: list[tuple[int, bytes]] = []
        deletes: list[tuple[int]] = []
        for h, offs in grouped.items():
            pairs = _decode_postings(existing[h]) if h in existing else []
            if strip:
                pairs = [p for p in pairs if p[0] != int_id]
            else:
                mine = [(int_id, o) for o in offs]
                if not pairs or pairs[-1][0] < int_id:
                    pairs = pairs + mine  # new largest id: stays sorted
                elif pairs[0][0] > int_id:
                    pairs = mine + pairs
                else:
                    pairs = sorted(pairs + mine)
            if pairs:
                upserts.append((h, _encode_postings(pairs)))
            elif h in existing:
                deletes.append((h,))
        conn.executemany(
            "INSERT OR REPLACE INTO postings (hash, data) VALUES (?, ?)",
            upserts)
        conn.executemany("DELETE FROM postings WHERE hash = ?", deletes)

    def _strip_track_postings(self, conn: sqlite3.Connection,
                              int_id: int, stored_blob: bytes) -> None:
        """Remove one track's postings. The fast path learns the
        track's landmarks from its stored blob; if that blob can
        no longer be read (post-conversion corruption), fall back
        to scanning the whole index for the track's pairs — slow,
        but a corrupt blob must never wedge remove/re-ingest for
        its track, which are exactly the operations that repair
        corruption. Caller holds the transaction."""
        try:
            hashes, offsets = decode_blob(zlib.decompress(stored_blob))
        except Exception:  # noqa: BLE001 - unreadable blob: scan instead
            self._strip_postings_by_scan(conn, int_id)
            return
        self._apply_postings(
            conn, int_id, _group_landmarks(hashes, offsets), strip=True)

    def _strip_postings_by_scan(self, conn: sqlite3.Connection,
                                int_id: int) -> None:
        """Drop one track's pairs from every postings row. The
        scan completes before any write lands, so the cursor never
        iterates a table being rewritten under it."""
        actions: list[tuple[int, bytes | None]] = []
        for h, data in conn.execute("SELECT hash, data FROM postings"):
            pairs = _decode_postings(bytes(data))
            kept = [p for p in pairs if p[0] != int_id]
            if len(kept) != len(pairs):
                actions.append(
                    (h, _encode_postings(kept) if kept else None))
        for h, data in actions:
            if data is None:
                conn.execute("DELETE FROM postings WHERE hash = ?", (h,))
            else:
                conn.execute(
                    "UPDATE postings SET data = ? WHERE hash = ?",
                    (data, h))

    @staticmethod
    def _fetch_postings(conn: sqlite3.Connection,
                        hashes: list[int]) -> dict[int, bytes]:
        found: dict[int, bytes] = {}
        for i in range(0, len(hashes), 500):
            chunk = hashes[i:i + 500]
            marks = ",".join("?" * len(chunk))
            for h, data in conn.execute(
                    f"SELECT hash, data FROM postings WHERE hash IN ({marks})",
                    chunk):
                found[int(h)] = bytes(data)
        return found

    def remove(self, track_id: str, format_version: int) -> bool:
        with self._lock:
            conn = self._connection(create=False)
            if conn is None:
                return False
            if self._layout == STORE_LAYOUT_VERSION:
                return self._remove_v2(conn, track_id, format_version)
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

    def _remove_v2(self, conn: sqlite3.Connection, track_id: str,
                   format_version: int) -> bool:
        row = conn.execute(
            "SELECT int_id, blob, title, artist FROM tracks"
            " WHERE track_id = ? AND format_version = ?",
            (track_id, format_version)).fetchone()
        if row is None:
            return False
        int_id = int(row[0])
        with conn:
            self._strip_track_postings(conn, int_id, bytes(row[1]))
            cur = conn.execute(
                "DELETE FROM tracks WHERE int_id = ?", (int_id,))
        removed = cur.rowcount > 0
        if removed:
            self._match_ids = None
            self.activity.record(
                "remove", track_id=track_id,
                title=row[2], artist=row[3])
        return removed

    # -- reads ----------------------------------------------------------

    def _postings_v1(self, conn: sqlite3.Connection,
                     h: int) -> list[tuple[str, int]]:
        return [(str(t), int(o)) for t, o in conn.execute(
            "SELECT track_id, offset FROM index_entries WHERE hash = ?"
            " AND format_version = ?",
            (h, FORMAT_VERSION))]

    def _match_int_ids(self, conn: sqlite3.Connection) -> frozenset[int]:
        """The int_ids match() may vote on: rows at the current fp
        format version (the v1 postings query filtered on
        format_version the same way). Cached until the next write."""
        if self._match_ids is None:
            self._match_ids = frozenset(
                int(r[0]) for r in conn.execute(
                    "SELECT int_id FROM tracks WHERE format_version = ?",
                    (FORMAT_VERSION,)))
        return self._match_ids

    def _postings_v2(self, conn: sqlite3.Connection, h: int,
                     valid: frozenset[int]) -> list[tuple[int, int]]:
        row = conn.execute(
            "SELECT data FROM postings WHERE hash = ?", (h,)).fetchone()
        if row is None:
            return []
        return [(iid, off) for iid, off in _decode_postings(bytes(row[0]))
                if iid in valid]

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
                valid = self._match_int_ids(conn)
                win, best, runner = vote(
                    lambda h: self._postings_v2(conn, h, valid),
                    hashes, offsets)
                if win is None:
                    return None
                row = conn.execute(
                    "SELECT track_id, recording_mbid, title, artist,"
                    " album, duration_s, provider_ids, blob_digest"
                    " FROM tracks WHERE int_id = ?", (win,)).fetchone()
            else:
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
            try:
                new_dir.mkdir(parents=True, exist_ok=True)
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
