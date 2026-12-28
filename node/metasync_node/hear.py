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
the file. The blob format is the frozen fp v1 format (P0): a 12-byte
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
import re
import shutil
import sqlite3
import struct
import threading
from collections import Counter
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

# A 12 s query blob is ~6 KB; the cap leaves generous headroom for a
# longer capture while keeping one ask from carrying a library blob.
MAX_QUERY_LANDMARKS = 20_000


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
    holding the same blob bytes hold the same file, which is what
    makes this the section 6.4 witness identity."""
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


# -- the store ------------------------------------------------------------


_SCHEMA = """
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
    offset INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_hear_hash ON index_entries (hash);
CREATE INDEX IF NOT EXISTS idx_hear_track ON index_entries (track_id);
"""


class HearStore:
    """Blobs + inverted index in one SQLite file in the Hear data
    folder. Thread-safe (one connection, one lock — the node's usual
    shape). Constructing the store does NOT create the file; the first
    write does (the meta_claims.sqlite3 precedent)."""

    def __init__(self, data_dir: str | Path):
        self.dir = Path(data_dir)
        self._lock = threading.RLock()
        self._conn: sqlite3.Connection | None = None

    @property
    def path(self) -> Path:
        return self.dir / DB_FILENAME

    def exists(self) -> bool:
        return self.path.exists()

    def _connection(self, create: bool) -> sqlite3.Connection | None:
        if self._conn is not None:
            return self._conn
        if not create and not self.path.exists():
            return None
        self.dir.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(str(self.path), check_same_thread=False)
        conn.executescript(_SCHEMA)
        conn.commit()
        self._conn = conn
        return conn

    def close(self) -> None:
        with self._lock:
            if self._conn is not None:
                self._conn.close()
                self._conn = None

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
        digest = blob_sha256(blob)
        if blob_digest and blob_digest.lower() != digest:
            raise HearError("blob_digest does not match the blob bytes")
        hashes, offsets = decode_blob(blob)
        with self._lock:
            conn = self._connection(create=True)
            assert conn is not None
            with conn:
                conn.execute(
                    "DELETE FROM index_entries WHERE track_id = ?",
                    (track_id,))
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
                    "INSERT INTO index_entries (hash, track_id, offset)"
                    " VALUES (?, ?, ?)",
                    [(h, track_id, o) for h, o in zip(hashes, offsets)])
        return {"track_id": track_id, "landmarks": len(hashes),
                "blob_digest": digest}

    def remove(self, track_id: str, format_version: int) -> bool:
        with self._lock:
            conn = self._connection(create=False)
            if conn is None:
                return False
            with conn:
                cur = conn.execute(
                    "DELETE FROM blobs WHERE track_id = ?"
                    " AND format_version = ?",
                    (track_id, format_version))
                conn.execute(
                    "DELETE FROM index_entries WHERE track_id = ?",
                    (track_id,))
            return cur.rowcount > 0

    # -- reads ----------------------------------------------------------

    def _postings(self, conn: sqlite3.Connection, h: int) -> list[tuple[str, int]]:
        return [(str(t), int(o)) for t, o in conn.execute(
            "SELECT track_id, offset FROM index_entries WHERE hash = ?",
            (h,))]

    def match(self, blob: bytes) -> dict[str, Any] | None:
        """Match a query blob against the index. Returns the winning
        track's identity + counts when the acceptance rule clears,
        else None. A store that was never created matches nothing
        and stays uncreated."""
        hashes, offsets = decode_blob(blob)
        if len(hashes) > MAX_QUERY_LANDMARKS:
            hashes, offsets = hashes[:MAX_QUERY_LANDMARKS], offsets[:MAX_QUERY_LANDMARKS]
        with self._lock:
            conn = self._connection(create=False)
            if conn is None:
                return None
            track_id, best, runner = vote(
                lambda h: self._postings(conn, h), hashes, offsets)
            if track_id is None:
                return None
            row = conn.execute(
                "SELECT track_id, recording_mbid, title, artist, album,"
                " duration_s, provider_ids, blob_digest FROM blobs"
                " WHERE track_id = ? AND format_version = ?",
                (track_id, FORMAT_VERSION)).fetchone()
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
            tracks, landmarks = conn.execute(
                "SELECT COUNT(*), COALESCE(SUM(landmark_count), 0)"
                " FROM blobs").fetchone()
        bytes_used = 0
        for suffix in ("", "-wal", "-shm"):
            try:
                bytes_used += Path(str(self.path) + suffix).stat().st_size
            except OSError:
                pass
        return {"tracks": int(tracks), "landmarks": int(landmarks),
                "bytes_used": bytes_used}

    # -- moving -----------------------------------------------------------

    def move_to(self, new_dir: str | Path) -> None:
        """Move the store file(s) to a new data folder and keep
        serving from there. On any failure the store reopens from
        the OLD location, so a half-finished move never loses the
        identity metadata: the files only leave the old folder once
        the copies in the new one are complete."""
        new_dir = Path(new_dir)
        with self._lock:
            old_dir = self.dir
            if new_dir.resolve() == old_dir.resolve():
                return
            self.close()
            moved: list[Path] = []
            try:
                new_dir.mkdir(parents=True, exist_ok=True)
                for suffix in ("", "-wal", "-shm"):
                    src = Path(str(old_dir / DB_FILENAME) + suffix)
                    if src.exists():
                        dst = Path(str(new_dir / DB_FILENAME) + suffix)
                        shutil.copy2(src, dst)
                        moved.append(src)
                # Copies are complete: only now drop the originals.
                for src in moved:
                    src.unlink()
                self.dir = new_dir
            except Exception:
                # Roll back: drop any partial copies in the new
                # folder; the originals are still in the old one
                # (they are unlinked only after every copy landed,
                # and a failed unlink leaves the copy AND the
                # original — reopening prefers the old location).
                for suffix in ("", "-wal", "-shm"):
                    partial = Path(str(new_dir / DB_FILENAME) + suffix)
                    original = Path(str(old_dir / DB_FILENAME) + suffix)
                    if partial.exists() and original.exists():
                        try:
                            partial.unlink()
                        except OSError:
                            pass
                self.dir = old_dir
                raise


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
        if self._mode_provider is not None:
            try:
                if str(self._mode_provider() or "") == "leech":
                    return []
            except Exception:  # noqa: BLE001 - a broken provider must not break answers
                pass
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
        if hit is None:
            return []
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


def merge_answers(answers: Iterable[dict[str, Any]]) -> dict[str, Any]:
    """Merge network answers per design section 6.4.

    Group by recording; witnesses are DISTINCT blob digests (ten
    copies of the same file are one witness with ten mouths); rank
    by witness count, then match strength (best bin, then margin),
    then identity completeness. Tiers: match = >= 2 independent
    witnesses, likely = exactly 1, none = nothing cleared the
    acceptance floor. Answers that do not themselves clear the
    acceptance rule are not witnesses at all.
    """
    groups: dict[str, dict[str, Any]] = {}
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
        digest = str(answer.get("blob_digest") or "")
        key = recording_key(recording)
        group = groups.setdefault(key, {
            "recording": recording, "digests": set(), "best": 0,
            "second_best": 0, "completeness": -1,
        })
        if digest:
            group["digests"].add(digest)
        if best > group["best"]:
            group["best"] = best
            group["second_best"] = second
        completeness = _identity_completeness(recording)
        if completeness > group["completeness"]:
            group["completeness"] = completeness
            group["recording"] = recording
    if not groups:
        return {"tier": "none"}
    ranked = sorted(
        groups.values(),
        key=lambda g: (-len(g["digests"]), -g["best"],
                       -(g["best"] - g["second_best"]), -g["completeness"]))
    top = ranked[0]
    witnesses = len(top["digests"])
    if witnesses == 0:
        # Answers cleared acceptance but carried no digest: they
        # cannot be counted honestly, so they cannot corroborate.
        # One undigested report is still one report.
        witnesses = 1
    return {
        "tier": "match" if witnesses >= 2 else "likely",
        "source": "network",
        "recording": top["recording"],
        "score": top["best"],
        "margin": top["best"] - top["second_best"],
        "witnesses": witnesses,
        "blob_digest": sorted(top["digests"])[0] if top["digests"] else None,
    }


class HearQuerier:
    """The asking side: one identify ask over the relay client,
    merged per section 6.4, with early close on a Match-tier
    consensus (>= 2 independent witnesses) inside the relay's
    existing window/grace pattern."""

    def __init__(self, relay_provider: Callable[[], Any | None]):
        self._relay_provider = relay_provider

    def ask(self, landmarks_b64: str, duration_s: float | None,
            window_s: float = 4.0) -> dict[str, Any]:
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
