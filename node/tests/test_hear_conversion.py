"""Hear store layout conversion: v1 -> v2 (packed).

The v1 fixture below is the pre-v2 store, byte for byte: the v1
schema and the v1 ingest SQL are copied verbatim from the HearStore
that shipped before the packed layout, and the fixture's matcher
runs the real hear.vote() over the v1 index rows exactly as the v1
store did. The tests then open a HearStore on the fixture's folder
and prove the conversion: identical answers, identical counts and
digests, the blobs preserved byte for byte — and that a failed or
interrupted conversion leaves the v1 store intact and serving.
"""
from __future__ import annotations

import json
import sqlite3
import sys
import tempfile
import unittest
import zlib
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from metasync_node import hear
from metasync_node.hear import (
    HearStore,
    blob_sha256,
    decode_blob,
    encode_blob,
)

VECTORS = json.loads(
    (Path(__file__).parent / "fixtures" / "hear_vectors.json").read_text())

# The v1 schema, verbatim from the pre-v2 HearStore.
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


def track_blob(track: dict, shift: int = 0) -> bytes:
    return encode_blob(
        list(track["first_hashes"]),
        [o + shift for o in track["first_offsets"]])


class V1Store:
    """A genuine v1 store: same file, same rows the pre-v2
    HearStore wrote, built with its own SQL."""

    def __init__(self, data_dir: str | Path):
        self.dir = Path(data_dir)
        self.path = self.dir / hear.DB_FILENAME
        self.dir.mkdir(parents=True, exist_ok=True)
        self.conn = sqlite3.connect(str(self.path))
        self.conn.executescript(_V1_SCHEMA)
        self.conn.commit()

    def ingest(self, *, track_id, blob, title="T", artist="X",
               recording_mbid=None, album=None, duration_s=None,
               provider_ids=None, format_version=1):
        digest = blob_sha256(blob)
        hashes, offsets = decode_blob(blob)
        with self.conn:
            self.conn.execute(
                "DELETE FROM index_entries WHERE track_id = ?"
                " AND format_version = ?",
                (track_id, format_version))
            self.conn.execute(
                "INSERT OR REPLACE INTO blobs (track_id, format_version,"
                " recording_mbid, title, artist, album, duration_s,"
                " provider_ids, blob, blob_digest, landmark_count)"
                " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (track_id, format_version, recording_mbid, title, artist,
                 album, duration_s,
                 json.dumps(provider_ids or {}, sort_keys=True),
                 blob, digest, len(hashes)))
            self.conn.executemany(
                "INSERT INTO index_entries"
                " (hash, track_id, offset, format_version)"
                " VALUES (?, ?, ?, ?)",
                [(h, track_id, o, format_version)
                 for h, o in zip(hashes, offsets)])
        return digest

    def match(self, blob):
        """The v1 matcher's answer: the real vote() over the v1
        index rows, then the v1 identity lookup."""
        hashes, offsets = decode_blob(blob)

        def postings(h):
            return [(str(t), int(o)) for t, o in self.conn.execute(
                "SELECT track_id, offset FROM index_entries"
                " WHERE hash = ? AND format_version = ?",
                (h, hear.FORMAT_VERSION))]

        track_id, best, runner = hear.vote(postings, hashes, offsets)
        if track_id is None:
            return None
        row = self.conn.execute(
            "SELECT track_id, recording_mbid, title, artist, album,"
            " duration_s, provider_ids, blob_digest FROM blobs"
            " WHERE track_id = ? AND format_version = ?",
            (track_id, hear.FORMAT_VERSION)).fetchone()
        if row is None:
            return None
        return {
            "track_id": row[0],
            "recording": hear._identity(row[1], row[2], row[3], row[4],
                                        row[6]),
            "duration_s": row[5],
            "blob_digest": row[7],
            "best": best,
            "second_best": runner,
        }

    def status(self):
        tracks, landmarks = self.conn.execute(
            "SELECT COUNT(*), COALESCE(SUM(landmark_count), 0)"
            " FROM blobs").fetchone()
        return {"tracks": int(tracks), "landmarks": int(landmarks)}

    def close(self):
        self.conn.close()


def _tables(path: Path) -> set[str]:
    conn = sqlite3.connect(str(path))
    try:
        return {r[0] for r in conn.execute(
            "SELECT name FROM sqlite_master WHERE type = 'table'")}
    finally:
        conn.close()


def _layout_version(path: Path) -> str | None:
    conn = sqlite3.connect(str(path))
    try:
        if "store_meta" not in {r[0] for r in conn.execute(
                "SELECT name FROM sqlite_master WHERE type = 'table'")}:
            return None
        row = conn.execute(
            "SELECT value FROM store_meta WHERE key = 'layout_version'"
        ).fetchone()
        return row[0] if row else None
    finally:
        conn.close()


class TestConversion(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.dir = Path(self.tmp.name)

    def _fill_v1(self) -> V1Store:
        """All vector tracks plus an acceptance-margin pair (two
        tracks sharing most of a query's hashes), so the answer
        set includes a margin call, not just clean self-matches."""
        v1 = V1Store(self.dir)
        for i, track in enumerate(VECTORS["tracks"]):
            v1.ingest(track_id=f"vec-{i}", blob=track_blob(track),
                      title=track["file"], artist="Vector Artist",
                      duration_s=200.0)
        shared = [2000 + i for i in range(6)]
        blob_a = encode_blob(shared + [3000, 3001, 3002], [10] * 9)
        blob_b = encode_blob(shared, [10] * 6)
        v1.ingest(track_id="margin-a", blob=blob_a, title="A")
        v1.ingest(track_id="margin-b", blob=blob_b, title="B")
        return v1

    def _queries(self) -> list[bytes]:
        queries = [track_blob(t, shift=50) for t in VECTORS["tracks"]]
        queries += [track_blob(t) for t in VECTORS["tracks"]]
        shared = [2000 + i for i in range(6)]
        queries.append(encode_blob(shared + [3000, 3001, 3002], [10] * 9))
        queries.append(encode_blob(shared + [3000, 3001], [10] * 8))
        queries.append(encode_blob([7, 8, 9], [1, 2, 3]))  # no alignment
        return queries

    def test_v1_store_converts_on_first_open(self):
        v1 = self._fill_v1()
        queries = self._queries()
        answers_before = [v1.match(q) for q in queries]
        status_before = v1.status()
        digests_before = dict(v1.conn.execute(
            "SELECT track_id, blob_digest FROM blobs").fetchall())
        v1.close()

        store = HearStore(self.dir)
        self.addCleanup(store.close)
        store.status()  # the first open runs the conversion
        # The file is v2 now: marker written, v2 tables live, the
        # v1 tables gone, no conversion sidecars left behind.
        self.assertEqual(_layout_version(store.path), "2")
        tables = _tables(store.path)
        self.assertIn("tracks", tables)
        self.assertIn("postings", tables)
        self.assertNotIn("blobs", tables)
        self.assertNotIn("index_entries", tables)
        self.assertFalse(Path(str(store.path) + ".v1bak").exists())
        self.assertFalse(Path(str(store.path) + ".v2tmp").exists())
        # Counts and digests identical.
        status = store.status()
        self.assertEqual(status["tracks"], status_before["tracks"])
        self.assertEqual(status["landmarks"], status_before["landmarks"])
        conn = sqlite3.connect(str(store.path))
        digests_after = dict(conn.execute(
            "SELECT track_id, blob_digest FROM tracks").fetchall())
        conn.close()
        self.assertEqual(digests_after, digests_before)
        # Every answer identical, hit for hit and miss for miss.
        answers_after = [store.match(q) for q in queries]
        self.assertEqual(answers_after, answers_before)
        self.assertTrue(any(a is not None for a in answers_after))
        self.assertTrue(any(a is None for a in answers_after))

    def test_conversion_preserves_blobs_byte_for_byte(self):
        v1 = self._fill_v1()
        originals = {tid: bytes(b) for tid, b in v1.conn.execute(
            "SELECT track_id, blob FROM blobs").fetchall()}
        v1.close()
        store = HearStore(self.dir)
        self.addCleanup(store.close)
        store.status()  # any open triggers the conversion
        conn = sqlite3.connect(str(store.path))
        stored = {tid: zlib.decompress(bytes(b)) for tid, b in
                  conn.execute("SELECT track_id, blob FROM tracks")}
        conn.close()
        self.assertEqual(stored, originals)

    def test_converted_store_keeps_working(self):
        v1 = self._fill_v1()
        v1.close()
        store = HearStore(self.dir)
        self.addCleanup(store.close)
        self.assertEqual(store.status()["tracks"], len(VECTORS["tracks"]) + 2)
        # Ingest, remove, match — the whole contract, on the
        # converted store. The new track's landmarks are synthetic
        # hashes nothing else in the store holds.
        fresh = encode_blob(list(range(5000, 5032)), list(range(32)))
        fresh_query = encode_blob(list(range(5000, 5032)),
                                  [o + 50 for o in range(32)])
        store.ingest(
            track_id="new-1", recording_mbid=None, title="N", artist="X",
            album=None, duration_s=None, provider_ids=None,
            format_version=1, blob=fresh, blob_digest=blob_sha256(fresh))
        hit = store.match(fresh_query)
        self.assertEqual(hit["track_id"], "new-1")
        self.assertTrue(store.remove("vec-0", 1))
        self.assertIsNone(
            store.match(track_blob(VECTORS["tracks"][0], shift=50)))
        # The folder move still works on a converted store.
        new_dir = self.dir / "elsewhere"
        store.move_to(new_dir)
        self.assertEqual(_layout_version(new_dir / hear.DB_FILENAME), "2")
        hit = store.match(fresh_query)
        self.assertEqual(hit["track_id"], "new-1")

    def test_corrupt_v1_blob_blocks_conversion_and_v1_keeps_serving(self):
        v1 = self._fill_v1()
        # Flip bytes inside one stored blob: its digest no longer
        # matches, so conversion must refuse — and the v1 store
        # must stay exactly as it was, still serving the rest.
        row = v1.conn.execute(
            "SELECT blob FROM blobs WHERE track_id = 'vec-1'").fetchone()
        damaged = bytearray(bytes(row[0]))
        damaged[20] ^= 0xFF
        with v1.conn:
            v1.conn.execute(
                "UPDATE blobs SET blob = ? WHERE track_id = 'vec-1'",
                (bytes(damaged),))
        answers_before = v1.match(track_blob(VECTORS["tracks"][0], shift=50))
        v1.close()

        store = HearStore(self.dir)
        self.addCleanup(store.close)
        status = store.status()
        self.assertEqual(status["tracks"], len(VECTORS["tracks"]) + 2)
        tables = _tables(store.path)
        self.assertIn("blobs", tables)       # still the v1 file
        self.assertNotIn("postings", tables)
        self.assertFalse(Path(str(store.path) + ".v2tmp").exists())
        self.assertFalse(Path(str(store.path) + ".v1bak").exists())
        hit = store.match(track_blob(VECTORS["tracks"][0], shift=50))
        self.assertEqual(hit, answers_before)
        # Writes still land through the legacy path.
        fresh = encode_blob(list(range(6000, 6032)), list(range(32)))
        fresh_query = encode_blob(list(range(6000, 6032)),
                                  [o + 50 for o in range(32)])
        store.ingest(
            track_id="late-1", recording_mbid=None, title="L", artist="X",
            album=None, duration_s=None, provider_ids=None,
            format_version=1, blob=fresh, blob_digest=blob_sha256(fresh))
        self.assertEqual(store.status()["tracks"],
                         len(VECTORS["tracks"]) + 3)
        self.assertEqual(store.match(fresh_query)["track_id"], "late-1")

    def test_failed_self_check_keeps_v1_serving(self):
        v1 = self._fill_v1()
        v1.close()
        original = HearStore._check_v2_file
        HearStore._check_v2_file = lambda self, tmp, meta: False
        try:
            store = HearStore(self.dir)
            self.addCleanup(store.close)
            self.assertEqual(store.status()["tracks"],
                             len(VECTORS["tracks"]) + 2)
        finally:
            HearStore._check_v2_file = original
        self.assertIn("blobs", _tables(store.path))
        self.assertFalse(Path(str(store.path) + ".v2tmp").exists())
        hit = store.match(track_blob(VECTORS["tracks"][0], shift=50))
        self.assertEqual(hit["track_id"], "vec-0")
        # And with the sabotage gone, the next open converts.
        store.close()
        store2 = HearStore(self.dir)
        self.addCleanup(store2.close)
        store2.status()
        self.assertEqual(_layout_version(store2.path), "2")

    def test_recovery_restores_the_backup_when_the_swap_died(self):
        # Crash state: the v1 trio was renamed to .v1bak and the
        # process died before the build landed. The backup is the
        # only store; opening must put it back (and then convert).
        v1 = self._fill_v1()
        v1.close()
        (self.dir / hear.DB_FILENAME).rename(
            self.dir / (hear.DB_FILENAME + ".v1bak"))
        store = HearStore(self.dir)
        self.addCleanup(store.close)
        self.assertEqual(store.status()["tracks"],
                         len(VECTORS["tracks"]) + 2)
        hit = store.match(track_blob(VECTORS["tracks"][0], shift=50))
        self.assertEqual(hit["track_id"], "vec-0")
        self.assertFalse(
            Path(str(store.path) + ".v1bak").exists())

    def test_recovery_drops_a_stale_backup_beside_a_live_store(self):
        # Crash state: the swap landed (main is v2) but the backup
        # was never deleted. Opening keeps the v2 data and drops
        # the stale copy.
        v1 = self._fill_v1()
        v1_bytes = (self.dir / hear.DB_FILENAME).read_bytes()
        v1.close()
        store = HearStore(self.dir)
        store.status()
        store.close()
        self.assertEqual(_layout_version(store.path), "2")
        Path(str(store.path) + ".v1bak").write_bytes(v1_bytes)
        store2 = HearStore(self.dir)
        self.addCleanup(store2.close)
        self.assertEqual(store2.status()["tracks"],
                         len(VECTORS["tracks"]) + 2)
        self.assertFalse(Path(str(store.path) + ".v1bak").exists())
        hit = store2.match(track_blob(VECTORS["tracks"][0], shift=50))
        self.assertEqual(hit["track_id"], "vec-0")

    def test_recovery_promotes_a_verified_build_left_behind(self):
        # Crash state: main and backup are both gone and only the
        # (self-checked) build file remains. It is promoted rather
        # than discarded.
        store = HearStore(self.dir)
        track = VECTORS["tracks"][0]
        store.ingest(
            track_id="t1", recording_mbid=None, title="T", artist="X",
            album=None, duration_s=None, provider_ids=None,
            format_version=1, blob=track_blob(track),
            blob_digest=blob_sha256(track_blob(track)))
        store.close()
        built = (self.dir / hear.DB_FILENAME).read_bytes()
        (self.dir / hear.DB_FILENAME).unlink()
        (self.dir / (hear.DB_FILENAME + ".v2tmp")).write_bytes(built)
        store2 = HearStore(self.dir)
        self.addCleanup(store2.close)
        self.assertEqual(store2.status()["tracks"], 1)
        hit = store2.match(track_blob(track, shift=50))
        self.assertEqual(hit["track_id"], "t1")


    def test_move_to_first_after_interrupted_swap_keeps_the_store(self):
        # Crash state: main is gone, the only copy of the store
        # sits at .v1bak — and the first Hear operation after the
        # restart is a folder move. The move must settle the swap
        # state first; copying just the (absent) main trio would
        # report success while stranding the only copy behind.
        v1 = self._fill_v1()
        v1.close()
        (self.dir / hear.DB_FILENAME).rename(
            self.dir / (hear.DB_FILENAME + ".v1bak"))
        store = HearStore(self.dir)
        self.addCleanup(store.close)
        new_dir = self.dir / "moved"
        store.move_to(new_dir)
        self.assertTrue((new_dir / hear.DB_FILENAME).exists())
        self.assertFalse(
            (self.dir / (hear.DB_FILENAME + ".v1bak")).exists())
        self.assertEqual(store.status()["tracks"],
                         len(VECTORS["tracks"]) + 2)
        hit = store.match(track_blob(VECTORS["tracks"][0], shift=50))
        self.assertEqual(hit["track_id"], "vec-0")

    def test_move_to_with_stale_backup_beside_live_store(self):
        # A completed swap whose backup cleanup never ran: the
        # move settles it (live store is the truth, stale backup
        # dropped) and carries the data.
        v1 = self._fill_v1()
        v1_bytes = (self.dir / hear.DB_FILENAME).read_bytes()
        v1.close()
        store = HearStore(self.dir)
        store.status()
        store.close()
        self.assertEqual(_layout_version(store.path), "2")
        Path(str(store.path) + ".v1bak").write_bytes(v1_bytes)
        store2 = HearStore(self.dir)
        self.addCleanup(store2.close)
        new_dir = self.dir / "moved"
        store2.move_to(new_dir)
        self.assertFalse(
            (self.dir / (hear.DB_FILENAME + ".v1bak")).exists())
        self.assertEqual(store2.status()["tracks"],
                         len(VECTORS["tracks"]) + 2)
        hit = store2.match(track_blob(VECTORS["tracks"][0], shift=50))
        self.assertEqual(hit["track_id"], "vec-0")

    def test_move_to_refuses_an_unsettleable_swap_state(self):
        # Main is unreadable garbage and a backup sits beside it:
        # recovery cannot settle which file is the store, so the
        # move must refuse — and leave both files exactly as they
        # were — rather than carry the garbage and orphan the
        # backup.
        v1 = self._fill_v1()
        v1_bytes = (self.dir / hear.DB_FILENAME).read_bytes()
        v1.close()
        (self.dir / hear.DB_FILENAME).write_bytes(
            b"this is not a sqlite file" * 16)
        Path(str(self.dir / hear.DB_FILENAME) + ".v1bak") \
            .write_bytes(v1_bytes)
        store = HearStore(self.dir)
        self.addCleanup(store.close)
        with self.assertRaises(hear.HearError):
            store.move_to(self.dir / "moved")
        self.assertEqual(store.dir, self.dir)
        self.assertTrue(
            (self.dir / (hear.DB_FILENAME + ".v1bak")).exists())
        self.assertTrue((self.dir / hear.DB_FILENAME).exists())

    def test_conversion_keeps_other_format_versions_out_of_matching(self):
        # A v1 row at a non-current format_version converts like
        # any other row (it counts in status, it can be removed),
        # but the matcher ignores it exactly as the v1 store did.
        v1 = self._fill_v1()
        blob0 = track_blob(VECTORS["tracks"][0])
        v1.ingest(track_id="future", blob=blob0, format_version=2)
        before = v1.match(track_blob(VECTORS["tracks"][0], shift=50))
        self.assertEqual(before["best"], 32)  # not 64: no leak
        tracks_before = v1.status()["tracks"]
        v1.close()
        store = HearStore(self.dir)
        self.addCleanup(store.close)
        self.assertEqual(store.status()["tracks"], tracks_before)
        after = store.match(track_blob(VECTORS["tracks"][0], shift=50))
        self.assertEqual(after, before)
        self.assertTrue(store.remove("future", 2))
        self.assertEqual(store.status()["tracks"], tracks_before - 1)

    def test_duplicate_landmarks_match_the_same_after_conversion(self):
        # A blob holding the same (hash, offset) pair repeatedly:
        # v1 filed one index row per occurrence and every
        # occurrence votes. The packed postings must keep the
        # duplicates, or the converted store answers lower.
        v1 = V1Store(self.dir)
        dup = encode_blob([42] * 8, [10] * 8)
        v1.ingest(track_id="dup", blob=dup)
        before = v1.match(dup)
        self.assertIsNotNone(before)
        self.assertEqual(before["best"], 64)
        v1.close()
        store = HearStore(self.dir)
        self.addCleanup(store.close)
        after = store.match(dup)
        self.assertEqual(after, before)


def _tamper_one_posting(path: Path) -> None:
    """Rewrite one single-pair postings row with a moved offset:
    same hash, same pair count, different content — the sabotage
    a totals-only self-check cannot see."""
    conn = sqlite3.connect(str(path))
    try:
        for h, data in conn.execute(
                "SELECT hash, data FROM postings ORDER BY hash"):
            pairs = hear._decode_postings(bytes(data))
            if len(pairs) == 1:
                moved = [(pairs[0][0], pairs[0][1] + 1000)]
                with conn:
                    conn.execute(
                        "UPDATE postings SET data = ? WHERE hash = ?",
                        (hear._encode_postings(moved), h))
                return
        raise AssertionError("no single-pair postings row to tamper")
    finally:
        conn.close()


def _own_meta(path: Path) -> list:
    conn = sqlite3.connect(str(path))
    try:
        return conn.execute(
            "SELECT track_id, format_version, recording_mbid, title,"
            " artist, album, duration_s, provider_ids, blob_digest,"
            " landmark_count FROM tracks ORDER BY int_id").fetchall()
    finally:
        conn.close()


class TestSelfCheckContent(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.dir = Path(self.tmp.name)

    def _build_v2(self) -> HearStore:
        store = HearStore(self.dir)
        for i, track in enumerate(VECTORS["tracks"][:2]):
            blob = track_blob(track)
            store.ingest(
                track_id=f"t{i}", recording_mbid=None, title="T",
                artist="X", album=None, duration_s=None,
                provider_ids=None, format_version=1, blob=blob,
                blob_digest=blob_sha256(blob))
        store.close()
        return store

    def test_self_check_compares_postings_content_not_totals(self):
        store = self._build_v2()
        checker = HearStore(self.dir / "checker-home")
        self.addCleanup(checker.close)
        meta = _own_meta(store.path)
        self.assertTrue(checker._check_v2_file(store.path, meta))
        _tamper_one_posting(store.path)
        self.assertFalse(checker._check_v2_file(store.path, meta))

    def test_recovery_does_not_promote_a_tampered_build(self):
        # Only a tampered build survives (no main, no backup):
        # recovery must not promote it on shape alone. It stays
        # beside the store, unpromoted and undeleted, while the
        # store itself starts empty; once a real store exists the
        # stale build is cleaned up like any other.
        store = self._build_v2()
        built = store.path.read_bytes()
        store.path.unlink()
        tmp_path = self.dir / (hear.DB_FILENAME + ".v2tmp")
        tmp_path.write_bytes(built)
        _tamper_one_posting(tmp_path)
        store2 = HearStore(self.dir)
        self.addCleanup(store2.close)
        self.assertEqual(store2.status()["tracks"], 0)
        self.assertTrue(tmp_path.exists())
        blob = track_blob(VECTORS["tracks"][0])
        store2.ingest(
            track_id="fresh", recording_mbid=None, title="T",
            artist="X", album=None, duration_s=None, provider_ids=None,
            format_version=1, blob=blob,
            blob_digest=blob_sha256(blob))
        store2.close()
        store3 = HearStore(self.dir)
        self.addCleanup(store3.close)
        self.assertEqual(store3.status()["tracks"], 1)
        self.assertFalse(tmp_path.exists())


class TestCorruptBlobRepair(unittest.TestCase):
    """A v2 blob damaged after conversion: remove and re-ingest
    are the repair operations, so they must work even though the
    strip path normally learns the landmarks from that blob."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.dir = Path(self.tmp.name)
        self.blob = track_blob(VECTORS["tracks"][0])

    def _open_filled(self) -> HearStore:
        store = HearStore(self.dir)
        for tid in ("bad", "good"):
            store.ingest(
                track_id=tid, recording_mbid=None, title=tid,
                artist="X", album=None, duration_s=None,
                provider_ids=None, format_version=1, blob=self.blob,
                blob_digest=blob_sha256(self.blob))
        return store

    def _corrupt(self, store: HearStore, track_id: str) -> HearStore:
        store.close()
        conn = sqlite3.connect(str(self.dir / hear.DB_FILENAME))
        with conn:
            conn.execute(
                "UPDATE tracks SET blob = ? WHERE track_id = ?",
                (b"this is not a zlib stream", track_id))
        conn.close()
        return HearStore(self.dir)

    def test_remove_works_with_a_corrupt_blob(self):
        store = self._open_filled()
        store = self._corrupt(store, "bad")
        self.addCleanup(store.close)
        self.assertTrue(store.remove("bad", 1))
        self.assertEqual(store.status()["tracks"], 1)
        hit = store.match(track_blob(VECTORS["tracks"][0], shift=50))
        self.assertEqual(hit["track_id"], "good")
        self.assertEqual(hit["best"], 32)

    def test_reingest_repairs_a_corrupt_blob(self):
        store = self._open_filled()
        store = self._corrupt(store, "bad")
        self.addCleanup(store.close)
        store.ingest(
            track_id="bad", recording_mbid=None, title="bad",
            artist="X", album=None, duration_s=None, provider_ids=None,
            format_version=1, blob=self.blob,
            blob_digest=blob_sha256(self.blob))
        self.assertEqual(store.status()["tracks"], 2)
        self.assertEqual(store.status()["landmarks"], 64)
        # Both tracks now hold the same landmarks, so a match is
        # a tie and answers None by design; remove the twin and
        # the repaired track answers alone, in full.
        self.assertTrue(store.remove("good", 1))
        hit = store.match(track_blob(VECTORS["tracks"][0], shift=50))
        self.assertEqual(hit["track_id"], "bad")
        self.assertEqual(hit["best"], 32)


class TestPackedStoreSpecifics(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.store = HearStore(self.tmp.name)
        self.addCleanup(self.store.close)

    def _ingest(self, track_id, blob, title="T"):
        self.store.ingest(
            track_id=track_id, recording_mbid=None, title=title,
            artist="X", album=None, duration_s=None, provider_ids=None,
            format_version=1, blob=blob, blob_digest=blob_sha256(blob))

    def test_new_store_is_v2_and_reopens_as_v2(self):
        self._ingest("t1", track_blob(VECTORS["tracks"][0]))
        self.assertEqual(_layout_version(self.store.path), "2")
        self.store.close()
        store2 = HearStore(self.tmp.name)
        self.addCleanup(store2.close)
        hit = store2.match(track_blob(VECTORS["tracks"][0], shift=50))
        self.assertEqual(hit["track_id"], "t1")

    def test_removing_one_of_two_tracks_sharing_hashes(self):
        # Both tracks carry the same landmarks; removing one must
        # strip only its postings — the other still matches with
        # the full count.
        blob = track_blob(VECTORS["tracks"][0])
        self._ingest("one", blob, title="One")
        self._ingest("two", blob, title="Two")
        self.assertTrue(self.store.remove("one", 1))
        hit = self.store.match(track_blob(VECTORS["tracks"][0], shift=50))
        self.assertEqual(hit["track_id"], "two")
        self.assertEqual(hit["best"], 32)

    def test_reingest_with_fewer_landmarks_shrinks_the_index(self):
        big = encode_blob(list(range(1000, 1064)), list(range(64)))
        small = encode_blob(list(range(1000, 1008)), list(range(8)))
        self._ingest("t1", big)
        self.assertEqual(self.store.status()["landmarks"], 64)
        self._ingest("t1", small)
        self.assertEqual(self.store.status()["landmarks"], 8)
        # The dropped landmarks no longer vote: a query built from
        # the removed tail finds nothing.
        tail = encode_blob(list(range(1056, 1064)), list(range(8)))
        self.assertIsNone(self.store.match(tail))


if __name__ == "__main__":
    unittest.main()
