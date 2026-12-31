"""The index in files: the same answers as the plain vote, for any size.

Every store here is checked against hear.vote() over the blobs themselves,
the rule both repos agreed on. Songs are made up.
"""
from __future__ import annotations

import random
import sqlite3
import sys
import tempfile
import threading
import unittest
import zlib
from collections import defaultdict
from pathlib import Path
from unittest import mock

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from metasync_node import hear, hear_index  # noqa: E402
from metasync_node.hear import HearError, HearStore, blob_sha256, decode_blob, encode_blob  # noqa: E402


def made_up(rng: random.Random, landmarks: int = 60, hashes: int = 90) -> bytes:
    """A song out of few hashes, so every song shares some with every other."""
    places = sorted(rng.randrange(0, 4000) for _ in range(landmarks))
    return encode_blob([rng.randrange(1000, 1000 + hashes) for _ in places], places)


def heard(blob: bytes, rng: random.Random, start: int, noise: int = 0) -> bytes:
    """What a microphone gets of it: a stretch, some of it lost, some noise."""
    pairs = [(h, o - start) for h, o in zip(*decode_blob(blob)) if start <= o < start + 1500]
    pairs = [p for p in pairs if rng.random() < 0.8]
    pairs += [(rng.randrange(1000, 1090), rng.randrange(0, 1500)) for _ in range(noise)]
    pairs = pairs or [(1, 1)]
    return encode_blob([h for h, _ in pairs], [o for _, o in pairs])


class Case(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.dir = Path(self.tmp.name)
        self.rng = random.Random(7)
        self.songs: dict[str, bytes] = {}
        self.order: list[str] = []
        self.store = self.opened()

    def opened(self) -> HearStore:
        store = HearStore(self.dir)
        self.addCleanup(store.close)
        return store

    def add(self, name: str, blob: bytes | None = None) -> None:
        blob = blob or made_up(self.rng)
        self.store.ingest(
            track_id=name, recording_mbid=None, title=name, artist="X", album=None,
            duration_s=None, provider_ids=None, format_version=1, blob=blob,
            blob_digest=blob_sha256(blob))
        self.songs[name] = blob
        if name in self.order:
            self.order.remove(name)
        self.order.append(name)

    def remove(self, name: str) -> None:
        self.assertTrue(self.store.remove(name, 1))
        del self.songs[name]
        self.order.remove(name)

    def plain(self, query: bytes):
        """hear.vote() over the blobs, in the order they came in."""
        index = defaultdict(list)
        for name in self.order:
            for h, o in zip(*decode_blob(self.songs[name])):
                index[h].append((name, o))
        return hear.vote(lambda h: index.get(h, []), *decode_blob(query))

    def same_answers(self, store: HearStore | None = None, many: int = 25) -> int:
        """How many of the questions had an answer."""
        rng, hits = random.Random(len(self.songs)), 0
        for i in range(many):
            name = rng.choice(sorted(self.songs))
            query = heard(self.songs[name], rng, rng.randrange(0, 2500), noise=i * 2)
            want = self.plain(query)
            got = (store or self.store).match(query)
            self.assertEqual((got["track_id"], got["best"], got["second_best"])
                             if got else None, want if want[0] is not None else None)
            hits += got is not None
        return hits


class TestSameAnswers(Case):
    def test_in_memory_in_files_and_after_every_merge(self):
        with mock.patch.object(hear, "FLUSH_SONGS", 5), mock.patch.object(hear_index, "BLOCK", 4):
            for i in range(73):
                self.add(f"s{i}")
                if i % 12 == 0:
                    self.same_answers(many=6)
            self.assertGreater(self.same_answers(), 3)
            self.store.settle()
            self.assertGreater(self.same_answers(), 3)
            self.store.settle(quiet=True)
            self.assertLessEqual(len(self.store._segments), 2)
            self.assertGreater(self.same_answers(), 3)

    def test_taken_out_and_replaced_songs(self):
        with mock.patch.object(hear, "FLUSH_SONGS", 4):
            for i in range(30):
                self.add(f"s{i}")
            for i in (0, 3, 17, 29):
                self.remove(f"s{i}")
            for i in (1, 9, 28):
                self.add(f"s{i}")       # another fingerprint for the same song
            self.same_answers()
            self.store.settle(quiet=True)
            self.same_answers()
        store = self.opened()
        self.assertEqual(store.status()["tracks"], 26)
        self.same_answers(store)

    def test_merging_drops_what_was_taken_out(self):
        with mock.patch.object(hear, "FLUSH_SONGS", 2):
            for i in range(8):
                self.add(f"s{i}")
            for i in range(6):
                self.remove(f"s{i}")
            self.store.settle(quiet=True)
        self.assertEqual(sum(s.entries for s in self.store._segments),
                         sum(len(decode_blob(b)[0]) for b in self.songs.values()))

    def test_a_merge_in_small_stretches_is_the_same_file(self):
        with mock.patch.object(hear, "FLUSH_SONGS", 3):
            for i in range(30):
                self.add(f"s{i}")
        self.store.settle()
        parts, alive = self.store._segments, self.store._alive
        once = hear_index.merge(self.dir, "once", parts, alive)
        with mock.patch.object(hear_index, "MERGE_ENTRIES", 37):
            bits = hear_index.merge(self.dir, "bits", parts, alive)
        self.assertEqual(once.entries, bits.entries)
        self.assertEqual(hear_index.path_of(self.dir, "once").read_bytes(),
                         hear_index.path_of(self.dir, "bits").read_bytes())

    def test_a_long_list_and_many_readers(self):
        """Some of what's wanted is behind what's read ahead, and several read."""
        with mock.patch.object(hear, "FLUSH_SONGS", 10), mock.patch.object(hear_index, "AHEAD", 1100), \
                mock.patch.object(hear_index, "SMALL", 0):
            for i in range(40):
                self.add(f"s{i}")
            self.assertGreater(self.same_answers(), 3)
            self.store.settle(quiet=True)
            self.assertGreater(self.same_answers(), 3)

    def test_votes_counted_in_portions(self):
        for i in range(12):
            self.add(f"s{i}")
        with mock.patch.object(hear_index, "VOTES_AT_ONCE", 9):
            self.same_answers()

    def test_the_lowest_and_highest_hash_and_place(self):
        top = 0xFFFFFFFF
        blob = encode_blob([0] * 9 + [top] * 9, list(range(0, 90, 10))
                           + [hear_index.MAX_OFFSET - i * 10 for i in range(9)])
        self.add("edges", blob)
        with mock.patch.object(hear, "FLUSH_SONGS", 2):
            self.add("other")
        self.assertTrue(self.store._segments)
        self.assertEqual(self.store.match(blob)["track_id"], "edges")
        self.same_answers(many=5)
        with self.assertRaises(HearError):
            self.add("too long", encode_blob([5], [hear_index.MAX_OFFSET + 1]))


class TestCrashesAndDamage(Case):
    def fill(self, many: int = 20) -> None:
        with mock.patch.object(hear, "FLUSH_SONGS", 4):
            for i in range(many):
                self.add(f"s{i}")
            self.store.settle()

    def files(self) -> list[Path]:
        return sorted((self.dir / hear.INDEX_FOLDER).iterdir())

    def test_a_lost_or_cut_file_is_made_again(self):
        for harm in ("gone", "short", "empty"):
            with self.subTest(harm):
                self.fill()
                self.store.close()
                victim = self.files()[0]
                if harm == "gone":
                    victim.unlink()
                else:
                    victim.write_bytes(victim.read_bytes()[:-6] if harm == "short" else b"")
                with self.assertLogs("metasync.hear", "WARNING"):
                    self.same_answers()

    def test_the_whole_index_lost(self):
        self.fill()
        self.store.close()
        for path in self.files():
            path.unlink()
        with mock.patch.object(hear, "FLUSH_SONGS", 4), self.assertLogs("metasync.hear", "WARNING"):
            self.assertGreater(self.same_answers(), 3)
        self.assertTrue(self.files())

    def test_a_big_library_is_indexed_beside_the_answers(self):
        self.fill()
        self.store.close()
        for path in self.files():
            path.unlink()
        with mock.patch.object(hear, "BUILD_AT_ONCE", 3), mock.patch.object(hear, "BUILD_SONGS", 6), \
                mock.patch.object(hear, "FLUSH_SONGS", 4), \
                mock.patch.object(HearStore, "_wake_keeper"), self.assertLogs("metasync.hear", "WARNING"):
            self.store.status()
            self.assertTrue(self.store._gaps)
            self.add("came meanwhile")
            self.assertEqual(self.store.match(self.songs["came meanwhile"])["track_id"], "came meanwhile")
            self.remove("s5")
            self.store.settle()
        self.assertEqual(self.store._gaps, [])
        self.same_answers()

    def test_a_crash_between_the_file_and_the_list(self):
        self.fill()
        self.store.close()
        stray = self.dir / hear.INDEX_FOLDER / "songs-1-99-abcdef.seg"
        half = self.dir / hear.INDEX_FOLDER / "songs-1-99-abcdef.seg.tmp"
        stray.write_bytes(b"x")
        half.write_bytes(b"x")
        mine = self.dir / hear.INDEX_FOLDER / "notes.txt"
        mine.write_bytes(b"x")
        self.same_answers()
        self.assertFalse(stray.exists() or half.exists())
        self.assertTrue(mine.exists())

    def test_a_full_disk_loses_nothing(self):
        with mock.patch.object(hear, "FLUSH_SONGS", 4):
            with mock.patch.object(hear_index, "build", side_effect=OSError("no space left")), \
                    self.assertLogs("metasync.hear", "WARNING"):
                for i in range(6):
                    self.add(f"s{i}")
            self.same_answers(many=8)
            for i in range(6, 9):
                self.add(f"s{i}")
            self.assertTrue(self.store._segments)
        self.same_answers()

    def test_a_damaged_file_leaves_the_others_answering_and_is_made_again(self):
        with mock.patch.object(hear, "FLUSH_SONGS", 4), mock.patch.object(HearStore, "_wake_keeper"):
            for i in range(20):
                self.add(f"s{i}")
        broken = self.store._segments[0]
        self.assertEqual((broken.first, broken.last), (1, 4))
        with mock.patch.object(broken, "_bytes", side_effect=hear_index.Damaged(broken.name, "bad sector")), \
                mock.patch.object(HearStore, "_wake_keeper"), self.assertLogs("metasync.hear", "WARNING"):
            hit = self.store.match(self.songs["s19"])
        self.assertEqual(hit["track_id"], "s19")
        self.assertEqual(self.store._gaps, [(broken.first, broken.last)])
        self.store.settle()
        self.same_answers()

    def test_the_keeper_makes_a_damaged_file_again(self):
        self.fill()
        self.store.close()
        for path in self.files():
            whole = bytearray(path.read_bytes())
            # the list of the first block, and the entries behind it
            whole[4:8] = b"\xff\xff\xff\x7f"
            path.write_bytes(bytes(whole))
        self.store.status()
        with self.assertLogs("metasync.hear", "WARNING"):
            for _ in range(20):
                self.store.match(self.songs["s1"])
                if not self.store._gaps:
                    break
                self.store.settle()
        self.same_answers()

    def test_entries_from_nowhere_are_damage(self):
        self.fill()
        segment = self.store._segments[0]
        path = hear_index.path_of(segment.folder, segment.name)
        self.store.close()
        whole = bytearray(path.read_bytes())
        block = min(hear_index.BLOCK, segment.hashes) * 8
        whole[block:block + 6] = b"\xff" * 6
        path.write_bytes(bytes(whole))
        bad = hear_index.Segment(segment.folder, segment.name, segment.first, segment.last)
        self.addCleanup(bad.close)
        with self.assertRaises(hear_index.Damaged):
            bad.blocks(0, len(bad.fences))

    def test_a_number_is_never_used_again(self):
        self.fill(8)
        self.remove("s7")
        self.store.close()
        self.add("new", made_up(random.Random(99)))
        conn = sqlite3.connect(self.store.path)
        highest = conn.execute("SELECT MAX(int_id) FROM tracks").fetchone()[0]
        conn.close()
        self.assertEqual(highest, 9)
        self.same_answers()


class TestOlderStores(Case):
    def as_packed(self) -> None:
        """What the layout before this one left on the disk."""
        self.store.close()
        for path in (self.dir / hear.INDEX_FOLDER).glob("songs-*"):
            path.unlink()
        conn = sqlite3.connect(self.store.path)
        with conn:
            conn.execute("DROP TABLE segments")
            conn.execute("CREATE TABLE postings (hash INTEGER PRIMARY KEY, data BLOB NOT NULL)")
            conn.execute("DELETE FROM store_meta")
            conn.execute("INSERT INTO store_meta VALUES ('layout_version', '2')")
        conn.close()

    def test_a_packed_store_keeps_its_songs(self):
        for i in range(12):
            self.add(f"s{i}")
        self.as_packed()
        self.assertGreater(self.same_answers(), 3)
        conn = sqlite3.connect(self.store.path)
        tables = {n for (n,) in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
        version = conn.execute("SELECT value FROM store_meta WHERE key = 'layout_version'").fetchone()[0]
        conn.close()
        self.assertEqual(tables & {"postings", "segments"}, {"segments"})
        self.assertEqual(version, "3")

    def test_a_crash_while_leaving_it_leaves_it(self):
        self.add("s0")
        self.as_packed()
        before = self.store.path.read_bytes()
        conn = sqlite3.connect(self.store.path)
        real, seen = conn.execute, []

        class Dies:
            def __getattr__(self, name):
                return getattr(conn, name)

            def __enter__(self):
                return conn.__enter__()

            def __exit__(self, *why):
                return conn.__exit__(*why)

            def execute(self, sql, *args):
                seen.append(sql)
                if sql.startswith("UPDATE store_meta"):
                    raise OSError("the power went")
                return real(sql, *args)

        with self.assertRaises(OSError):
            HearStore._leave_packed(Dies())
        conn.close()
        self.assertGreater(len(seen), 2)
        self.assertEqual(HearStore._peek_layout(self.store.path), hear.PACKED_LAYOUT)
        self.assertEqual(len(before), len(self.store.path.read_bytes()))

    def test_a_newer_store_is_left_alone(self):
        self.add("s0")
        self.store.close()
        conn = sqlite3.connect(self.store.path)
        with conn:
            conn.execute("UPDATE store_meta SET value = '4' WHERE key = 'layout_version'")
        conn.close()
        with self.assertRaises(HearError):
            self.opened().match(self.songs["s0"])

    def test_a_store_that_cant_be_opened_gives_its_reason(self):
        from metasync_node.service import NodeService

        service = mock.Mock(spec=NodeService)
        service._hear_store_obj.return_value = self.store
        service.hear_answering.return_value = True
        self.assertTrue(NodeService.hear_status(service)["ok"])
        self.store.close()
        with mock.patch.object(hear, "hear_index", None):
            status = NodeService.hear_status(service)
        self.assertEqual((status["ok"], status["tracks"]), (False, 0))
        self.assertIn("numpy", status["error"])

    def test_without_numpy_it_says_so(self):
        with mock.patch.object(hear, "hear_index", None), self.assertRaisesRegex(HearError, "numpy"):
            self.add("s0")


class TestBesideEachOther(Case):
    def test_asking_while_songs_come_in_and_files_merge(self):
        wrong: list[str] = []
        done = threading.Event()
        with mock.patch.object(hear, "FLUSH_SONGS", 3):
            self.add("first")
            query = self.songs["first"]

            def ask() -> None:
                while not done.is_set():
                    try:
                        hit = self.store.match(query)
                    except Exception as exc:  # noqa: BLE001
                        wrong.append(repr(exc))
                        return
                    if not hit or hit["track_id"] != "first":
                        wrong.append(str(hit))

            askers = [threading.Thread(target=ask) for _ in range(3)]
            for t in askers:
                t.start()
            try:
                for i in range(60):
                    self.add(f"s{i}")
            finally:
                done.set()
                for t in askers:
                    t.join()
        self.assertEqual(wrong, [])
        self.store.settle()
        self.same_answers()

    def test_closing_stops_a_merge(self):
        with mock.patch.object(hear, "FLUSH_SONGS", 2), mock.patch.object(HearStore, "_wake_keeper"):
            for i in range(12):
                self.add(f"s{i}")
        real, started = hear_index.merge, threading.Event()

        def slow(folder, name, parts, alive, stop):
            started.set()
            while not stop():
                pass
            return real(folder, name, parts, alive, stop)

        with mock.patch.object(hear_index, "merge", slow):
            self.store._wake_keeper()
            self.assertTrue(started.wait(10))
            self.store.close()
        self.assertFalse([p for p in (self.dir / hear.INDEX_FOLDER).iterdir() if p.suffix == ".tmp"])
        self.same_answers()

    def test_moving_takes_the_index_along(self):
        with mock.patch.object(hear, "FLUSH_SONGS", 4):
            for i in range(10):
                self.add(f"s{i}")
        new = self.dir / "elsewhere"
        self.store.move_to(new)
        self.assertTrue(list((new / hear.INDEX_FOLDER).glob("songs-*.seg")))
        self.assertFalse(list((self.dir / hear.INDEX_FOLDER).glob("songs-*")))
        with mock.patch.object(hear_index, "build", side_effect=AssertionError("made again")):
            self.same_answers()


class TestManySongs(unittest.TestCase):
    def test_one_more_song_costs_the_same_however_many_there_are(self):
        """A landmark is copied a few times, not once for every later song."""
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(HearStore, "_wake_keeper"), \
                mock.patch.object(hear, "FLUSH_SONGS", 2):
            store = HearStore(tmp)
            rng, written, real = random.Random(3), [], hear_index.Writer.finish

            def finish(self, first, last):
                written.append(self.entries)
                return real(self, first, last)

            with mock.patch.object(hear_index.Writer, "finish", finish):
                for i in range(400):
                    blob = made_up(rng, landmarks=20, hashes=5000)
                    store.ingest(track_id=str(i), recording_mbid=None, title="T", artist="X",
                                 album=None, duration_s=None, provider_ids=None, format_version=1,
                                 blob=blob, blob_digest=blob_sha256(blob))
                    if i % 2:
                        store.settle()
                        self.assertLess(len(store._segments), 16)
            self.assertLess(sum(written), 400 * 20 * 9)
            store.close()


class TestPlace(Case):
    """where in the song somebody is listening"""

    def at(self, query: bytes) -> float | None:
        hit = self.store.match(query)
        self.assertIsNotNone(hit)
        return hit["at_s"]

    def test_the_place_the_listening_began(self):
        for i in range(12):
            self.add(f"s{i}")
        rng = random.Random(3)
        for start in (0, 40, 700, 2300):
            self.assertAlmostEqual(self.at(heard(self.songs["s4"], rng, start, noise=10)),
                                   start * hear.HOP_S, delta=0.01)
        # in files instead of memory
        self.store.settle(quiet=True)
        self.assertAlmostEqual(self.at(heard(self.songs["s9"], rng, 1200)), 1200 * hear.HOP_S, delta=0.01)

    def test_listening_before_it_starts(self):
        self.add("s0")
        self.assertAlmostEqual(self.at(heard(self.songs["s0"], random.Random(1), -60)),
                               -60 * hear.HOP_S, delta=0.01)

    def test_a_loop_has_no_place(self):
        # the same four bars three times: nobody can tell which one it is
        bars = [(self.rng.randrange(1000, 9000), self.rng.randrange(0, 1000)) for _ in range(40)]
        song = sorted((o + 1000 * k, h) for h, o in bars for k in range(3))
        self.add("loop", encode_blob([h for _, h in song], [o for o, _ in song]))
        self.assertIsNone(self.at(encode_blob([h for h, _ in bars], [o for _, o in bars])))

    def test_a_little_early_or_late_is_the_same_place(self):
        votes = np.array([9, 40, 30, 12])
        self.assertEqual(hear_index._place(np.array([5, 100, 102, 400]), votes), 100)
        self.assertIsNone(hear_index._place(np.array([5, 100, 110, 400]), votes))
        self.assertEqual(hear_index._place(np.array([7]), np.array([8])), 7)


class TestSegments(unittest.TestCase):
    def test_numbers_are_packed_and_unpacked(self):
        songs = np.array([1, 5, hear_index.MAX_SONG], np.uint64)
        places = np.array([0, 77, hear_index.MAX_OFFSET], np.uint64)
        packed = hear_index.pack(songs, places)
        back = hear_index._from_disk(hear_index._to_disk(packed))
        self.assertEqual(back.tolist(), packed.tolist())
        self.assertEqual((back >> np.uint64(hear_index.OFFSET_BITS)).tolist(), songs.tolist())
        self.assertEqual(hear_index._POST.itemsize, 6)

    def test_a_blob_that_isnt_one(self):
        good = encode_blob([1, 2], [3, 4])
        for bad in (b"", b"nonsense", good[:-1], good + b"1234", b"XXXX" + good[4:],
                    zlib.compress(good)):
            with self.assertRaises(HearError):
                hear._landmarks(bad)
        hashes, offsets = hear._landmarks(good)
        self.assertEqual((hashes.tolist(), offsets.tolist()), ([1, 2], [3, 4]))


if __name__ == "__main__":
    unittest.main()
