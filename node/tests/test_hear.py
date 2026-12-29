"""Hear tests: the fp v1 blob codec, the store, the matcher against
the P0 test vectors, the merge, the responder/querier, and the local
API (design-hear.md + the Hear build contract).

The matcher vectors are the P0 battery's shared test vectors
(hear-build/p0/test_vectors.json, copied to fixtures/hear_vectors.json):
each track's first 32 landmarks at the frozen density. A query built
from a track's own landmarks must match that track (score 32, margin
32); a query built from any other track's landmarks must match
nothing — the same outcomes fpv1.py's matcher produces on them.
"""
from __future__ import annotations

import asyncio
import base64
import json
import secrets
import socket
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "relay"))

from metasync_node import hear
from metasync_node.config import Config
from metasync_node.hear import (
    HearError,
    HearQuerier,
    HearResponder,
    HearStore,
    blob_sha256,
    decode_blob,
    encode_blob,
    merge_answers,
)
from metasync_node.service import NodeService
from metasync_node.store import Store

VECTORS = json.loads(
    (Path(__file__).parent / "fixtures" / "hear_vectors.json").read_text())


def track_blob(track: dict, shift: int = 0) -> bytes:
    return encode_blob(
        list(track["first_hashes"]),
        [o + shift for o in track["first_offsets"]])


def b64(blob: bytes) -> str:
    return base64.b64encode(blob).decode()


def ingest_payload(track: dict, track_id: str, **overrides) -> dict:
    blob = track_blob(track)
    payload = {
        "track_id": track_id,
        "recording_mbid": None,
        "title": f"Title {track_id}",
        "artist": "Vector Artist",
        "album": None,
        "duration_s": 200.0,
        "format_version": 1,
        "blob_b64": b64(blob),
        "blob_digest": blob_sha256(blob),
    }
    payload.update(overrides)
    return payload


class TestBlobCodec(unittest.TestCase):
    def test_roundtrip_sorted(self):
        blob = encode_blob([30, 10, 20], [5, 9, 5])
        hashes, offsets = decode_blob(blob)
        self.assertEqual(list(zip(offsets, hashes)),
                         [(5, 20), (5, 30), (9, 10)])
        self.assertEqual(len(blob), 12 + 8 * 3)

    def test_bad_magic_version_and_length(self):
        with self.assertRaises(HearError):
            decode_blob(b"XXXX" + b"\x01\x00\x00\x00\x00\x00\x00\x00")
        good = encode_blob([1], [2])
        bad_version = bytearray(good)
        bad_version[4] = 2
        with self.assertRaises(HearError):
            decode_blob(bytes(bad_version))
        with self.assertRaises(HearError):
            decode_blob(good[:-4])


class TestStoreAndMatcher(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.store = HearStore(self.tmp.name)
        self.addCleanup(self.store.close)

    def test_lazy_creation(self):
        self.assertFalse(self.store.exists())
        self.assertEqual(self.store.status(),
                         {"tracks": 0, "landmarks": 0, "bytes_used": 0})
        self.assertFalse(self.store.exists())
        self.assertIsNone(self.store.match(track_blob(VECTORS["tracks"][0])))
        self.assertFalse(self.store.exists())

    def test_vectors_self_match_and_cross_no_match(self):
        # Ingest every vector track, then query with each track's own
        # landmarks (shifted, as a capture at a different offset is)
        # and with every other track's: fpv1's outcomes, reproduced.
        for i, track in enumerate(VECTORS["tracks"]):
            self.store.ingest(
                track_id=f"vec-{i}", recording_mbid=None,
                title=track["file"], artist="Vector Artist", album=None,
                duration_s=None, provider_ids=None, format_version=1,
                blob=track_blob(track),
                blob_digest=blob_sha256(track_blob(track)))
        for i, track in enumerate(VECTORS["tracks"]):
            hit = self.store.match(track_blob(track, shift=50))
            self.assertIsNotNone(hit, track["file"])
            self.assertEqual(hit["track_id"], f"vec-{i}")
            self.assertEqual(hit["best"], 32)
            self.assertEqual(hit["second_best"], 0)
        status = self.store.status()
        self.assertEqual(status["tracks"], len(VECTORS["tracks"]))
        self.assertEqual(status["landmarks"], 32 * len(VECTORS["tracks"]))
        self.assertGreater(status["bytes_used"], 0)

    def test_acceptance_floor_and_margin(self):
        # 7 aligned votes: below the floor of 8.
        hashes = [1000 + i for i in range(7)]
        blob = encode_blob(hashes, [10] * 7)
        self.store.ingest(
            track_id="a", recording_mbid=None, title="A", artist="X",
            album=None, duration_s=None, provider_ids=None,
            format_version=1, blob=blob, blob_digest=blob_sha256(blob))
        self.assertIsNone(self.store.match(blob))
        # 8 votes on track a, 6 on track b sharing the query: margin 2.
        shared = [2000 + i for i in range(6)]
        blob_a = encode_blob(shared + [3000, 3001], [10] * 8)
        blob_b = encode_blob(shared, [10] * 6)
        self.store.ingest(
            track_id="a", recording_mbid=None, title="A", artist="X",
            album=None, duration_s=None, provider_ids=None,
            format_version=1, blob=blob_a, blob_digest=blob_sha256(blob_a))
        self.store.ingest(
            track_id="b", recording_mbid=None, title="B", artist="X",
            album=None, duration_s=None, provider_ids=None,
            format_version=1, blob=blob_b, blob_digest=blob_sha256(blob_b))
        self.assertIsNone(self.store.match(blob_a))  # best 8, margin 2
        # One more vote for a clears both terms.
        blob_a2 = encode_blob(shared + [3000, 3001, 3002], [10] * 9)
        self.store.ingest(
            track_id="a", recording_mbid=None, title="A", artist="X",
            album=None, duration_s=None, provider_ids=None,
            format_version=1, blob=blob_a2, blob_digest=blob_sha256(blob_a2))
        hit = self.store.match(blob_a2)
        self.assertIsNotNone(hit)
        self.assertEqual((hit["best"], hit["second_best"]), (9, 6))

    def test_ingest_idempotent_replace_and_remove(self):
        track = VECTORS["tracks"][0]
        self.store.ingest(
            track_id="t1", recording_mbid=None, title="Old", artist="X",
            album=None, duration_s=None, provider_ids=None,
            format_version=1, blob=track_blob(track),
            blob_digest=blob_sha256(track_blob(track)))
        other = VECTORS["tracks"][1]
        self.store.ingest(
            track_id="t1", recording_mbid="mbid-1", title="New",
            artist="Y", album="Alb", duration_s=12.5,
            provider_ids={"deezer": "42"}, format_version=1,
            blob=track_blob(other),
            blob_digest=blob_sha256(track_blob(other)))
        self.assertEqual(self.store.status()["tracks"], 1)
        self.assertEqual(self.store.status()["landmarks"], 32)
        hit = self.store.match(track_blob(other, shift=50))
        self.assertEqual(hit["recording"]["title"], "New")
        self.assertEqual(hit["recording"]["recording_mbid"], "mbid-1")
        self.assertEqual(hit["recording"]["provider_ids"], {"deezer": "42"})
        self.assertTrue(self.store.remove("t1", 1))
        self.assertEqual(self.store.status()["tracks"], 0)
        self.assertFalse(self.store.remove("t1", 1))

    def test_digest_mismatch_rejected(self):
        track = VECTORS["tracks"][0]
        with self.assertRaises(HearError):
            self.store.ingest(
                track_id="t1", recording_mbid=None, title="T", artist="X",
                album=None, duration_s=None, provider_ids=None,
                format_version=1, blob=track_blob(track),
                blob_digest="0" * 64)

    def test_match_votes_over_the_whole_query(self):
        # M2: an alignment that lives past landmark 20,000 of the
        # query must still match — the matcher never truncates.
        hashes = list(range(1, 20_101))
        offsets = list(range(20_100))
        blob = encode_blob(hashes, offsets)
        self.store.ingest(
            track_id="big", recording_mbid=None, title="Big", artist="X",
            album=None, duration_s=None, provider_ids=None,
            format_version=1, blob=blob, blob_digest=blob_sha256(blob))
        tail_h = hashes[20_050:]
        tail_o = [o - 20_000 for o in offsets[20_050:]]
        hit = self.store.match(encode_blob(tail_h, tail_o))
        self.assertIsNotNone(hit)
        self.assertEqual(hit["best"], 50)

    def test_ingest_ceiling(self):
        # M3: a blob over the per-track ceiling is a HearError,
        # before anything is stored.
        hashes = list(range(hear.MAX_TRACK_LANDMARKS + 1))
        blob = encode_blob(hashes, hashes)
        with self.assertRaises(HearError):
            self.store.ingest(
                track_id="huge", recording_mbid=None, title="H", artist="X",
                album=None, duration_s=None, provider_ids=None,
                format_version=1, blob=blob, blob_digest=blob_sha256(blob))
        self.assertFalse(self.store.exists())

    def test_move_refuses_to_overwrite_a_strangers_store(self):
        # M4: a hear.sqlite3 already sitting at the destination is
        # not ours to clobber.
        track = VECTORS["tracks"][0]
        self.store.ingest(
            track_id="t1", recording_mbid=None, title="T", artist="X",
            album=None, duration_s=None, provider_ids=None,
            format_version=1, blob=track_blob(track),
            blob_digest=blob_sha256(track_blob(track)))
        new_dir = Path(self.tmp.name) / "occupied"
        new_dir.mkdir()
        (new_dir / hear.DB_FILENAME).write_bytes(b"someone elses store")
        with self.assertRaises(HearError):
            self.store.move_to(new_dir)
        self.assertEqual((new_dir / hear.DB_FILENAME).read_bytes(),
                         b"someone elses store")
        hit = self.store.match(track_blob(track, shift=50))
        self.assertIsNotNone(hit)
        self.assertEqual(self.store.dir, Path(self.tmp.name))

    def test_move_completes_once_an_original_is_gone(self):
        # M5: the main file's original is unlinked, then the -wal
        # unlink fails. Rolling back would reopen an empty store;
        # the move must complete at the new folder instead.
        from unittest import mock

        track = VECTORS["tracks"][0]
        self.store.ingest(
            track_id="t1", recording_mbid=None, title="T", artist="X",
            album=None, duration_s=None, provider_ids=None,
            format_version=1, blob=track_blob(track),
            blob_digest=blob_sha256(track_blob(track)))
        self.store.close()
        (Path(self.tmp.name) / "hear.sqlite3-wal").write_bytes(b"wal")
        new_dir = Path(self.tmp.name) / "elsewhere"
        real_unlink = Path.unlink
        state = {"failed": False}

        def flaky(self, missing_ok=False):
            if str(self).endswith("-wal") and not state["failed"]:
                state["failed"] = True
                raise OSError("simulated unlink failure")
            return real_unlink(self, missing_ok=missing_ok)

        with mock.patch.object(Path, "unlink", flaky):
            self.store.move_to(new_dir)
        self.assertTrue(state["failed"])
        self.assertEqual(self.store.dir, new_dir)
        self.assertTrue((new_dir / hear.DB_FILENAME).exists())
        self.assertFalse((Path(self.tmp.name) / hear.DB_FILENAME).exists())
        hit = self.store.match(track_blob(track, shift=50))
        self.assertIsNotNone(hit)
        self.assertEqual(hit["track_id"], "t1")

    def test_move_to_new_folder_keeps_serving(self):
        track = VECTORS["tracks"][0]
        self.store.ingest(
            track_id="t1", recording_mbid=None, title="T", artist="X",
            album=None, duration_s=None, provider_ids=None,
            format_version=1, blob=track_blob(track),
            blob_digest=blob_sha256(track_blob(track)))
        new_dir = Path(self.tmp.name) / "elsewhere"
        self.store.move_to(new_dir)
        self.assertTrue((new_dir / hear.DB_FILENAME).exists())
        self.assertFalse((Path(self.tmp.name) / hear.DB_FILENAME).exists())
        hit = self.store.match(track_blob(track, shift=50))
        self.assertIsNotNone(hit)
        self.assertEqual(hit["track_id"], "t1")


def _answer(digest: str, best: int = 20, second: int = 5, **rec) -> dict:
    recording = {"recording_mbid": "mbid-1", "title": "Song",
                 "artist": "Artist", "album": "Album",
                 "provider_ids": {}}
    recording.update(rec)
    return {"kind": "identify", "format_version": 1,
            "recording": recording, "best": best,
            "second_best": second, "blob_digest": digest}


def _stamped(digest: str, node: str, **kw) -> dict:
    answer = _answer(digest, **kw)
    answer["relay_answerer"] = node
    return answer


class TestMergeWitnesses(unittest.TestCase):
    """H1: witnesses are answering NODES first, digests second. A
    payload digest alone must never be a witness key."""

    def test_one_node_many_envelopes_fake_digests_is_one_witness(self):
        # The verified fraud: one node, three envelopes, three
        # invented digests. Before the fix: tier match, witnesses 3.
        merged = merge_answers([
            _stamped("a" * 64, "node-1"),
            _stamped("b" * 64, "node-1"),
            _stamped("c" * 64, "node-1"),
        ])
        self.assertEqual(merged["tier"], "likely")
        self.assertEqual(merged["witnesses"], 1)

    def test_two_nodes_same_digest_is_an_echo(self):
        merged = merge_answers([
            _stamped("a" * 64, "node-1"),
            _stamped("a" * 64, "node-2"),
        ])
        self.assertEqual(merged["tier"], "likely")
        self.assertEqual(merged["witnesses"], 1)

    def test_two_nodes_distinct_digests_match(self):
        merged = merge_answers([
            _stamped("a" * 64, "node-1"),
            _stamped("b" * 64, "node-2"),
        ])
        self.assertEqual(merged["tier"], "match")
        self.assertEqual(merged["witnesses"], 2)

    def test_identity_and_score_come_from_the_same_answer(self):
        # M6: a weak but identity-rich answer must not lend its
        # identity to a stronger answer's score (or vice versa).
        strong_bare = _stamped(
            "a" * 64, "node-1", best=30, second=2,
            title="Real Title", album=None, provider_ids={})
        weak_rich = _stamped(
            "b" * 64, "node-2", best=9, second=1,
            title="Poisoned Title", album="Poison Album",
            provider_ids={"deezer": "1", "spotify": "2"})
        merged = merge_answers([weak_rich, strong_bare])
        self.assertEqual(merged["tier"], "match")
        self.assertEqual(merged["score"], 30)
        self.assertEqual(merged["recording"]["title"], "Real Title")
        self.assertIsNone(merged["recording"]["album"])


class TestRouteBatchStamp(unittest.TestCase):
    """H1, the threading: _route_batch puts the relay-stamped
    answerer id on unsigned batches, and leaves signed metadata
    envelopes byte-identical."""

    def _client_and_state(self):
        from metasync_node.identity import NodeIdentity
        from metasync_node.relay import RelayClient, _QueryState

        client = RelayClient(
            NodeIdentity(key=secrets.token_hex(32)),
            url_provider=lambda: "ws://127.0.0.1:1",
            mode_provider=lambda: "own_library",
            token_provider=lambda: "token")
        return client, _QueryState(query_id="ab" * 16)

    def test_hear_batch_gets_the_stamp(self):
        client, state = self._client_and_state()
        client._route_batch(state, {"kind": "identify", "best": 9},
                            "node-xyz")
        batch = state.batches.get_nowait()
        self.assertEqual(batch["relay_answerer"], "node-xyz")

    def test_signed_envelope_is_not_annotated(self):
        client, state = self._client_and_state()
        envelope = {"batch": {"header": {}}, "sig": "x"}
        client._route_batch(state, envelope, "node-xyz")
        self.assertEqual(state.batches.get_nowait(), envelope)

    def test_no_stamp_no_annotation(self):
        client, state = self._client_and_state()
        client._route_batch(state, {"kind": "identify"}, None)
        self.assertNotIn("relay_answerer", state.batches.get_nowait())


class TestMerge(unittest.TestCase):
    def test_two_distinct_digests_make_a_match(self):
        merged = merge_answers([_answer("a" * 64), _answer("b" * 64)])
        self.assertEqual(merged["tier"], "match")
        self.assertEqual(merged["witnesses"], 2)

    def test_same_digest_twice_is_one_witness(self):
        merged = merge_answers([_answer("a" * 64), _answer("a" * 64)])
        self.assertEqual(merged["tier"], "likely")
        self.assertEqual(merged["witnesses"], 1)

    def test_below_acceptance_is_no_witness(self):
        self.assertEqual(merge_answers([_answer("a" * 64, best=7)])["tier"],
                         "none")
        self.assertEqual(
            merge_answers([_answer("a" * 64, best=9, second=7)])["tier"],
            "none")

    def test_grouping_falls_back_to_title_artist(self):
        a = _answer("a" * 64, recording_mbid=None, title="My Song!",
                    artist="The Artist")
        b = _answer("b" * 64, recording_mbid=None, title="my song",
                    artist="the artist")
        merged = merge_answers([a, b])
        self.assertEqual(merged["tier"], "match")


class TestResponder(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.store = HearStore(self.tmp.name)
        self.addCleanup(self.store.close)
        track = VECTORS["tracks"][0]
        self.store.ingest(
            track_id="t1", recording_mbid=None, title="T", artist="X",
            album=None, duration_s=None, provider_ids=None,
            format_version=1, blob=track_blob(track),
            blob_digest=blob_sha256(track_blob(track)))
        self.query = {
            "kind": "identify", "mode": "identify", "format_version": 1,
            "landmarks_b64": b64(track_blob(track, shift=50)),
            "duration_s": 8.0,
        }

    def test_silent_on_a_format_version_it_does_not_hold(self):
        # L2: only fp v1 exists; a v2 ask gets silence, not a v1 answer.
        on = HearResponder(lambda: self.store, lambda: True)
        self.assertEqual(on.handle(dict(self.query, format_version=2)), [])
        no_version = dict(self.query)
        del no_version["format_version"]
        self.assertEqual(on.handle(no_version), [])

    def test_mode_gate_fails_closed(self):
        # L3: a mode provider that raises must not answer.
        def boom():
            raise RuntimeError("settings exploded")

        responder = HearResponder(lambda: self.store, lambda: True,
                                  mode_provider=boom)
        self.assertEqual(responder.handle(self.query), [])
        leech = HearResponder(lambda: self.store, lambda: True,
                              mode_provider=lambda: "leech")
        self.assertEqual(leech.handle(self.query), [])

    def test_answers_only_when_enabled_and_clearing(self):
        off = HearResponder(lambda: self.store, lambda: False)
        self.assertEqual(off.handle(self.query), [])
        on = HearResponder(lambda: self.store, lambda: True)
        answers = on.handle(self.query)
        self.assertEqual(len(answers), 1)
        self.assertEqual(answers[0]["best"], 32)
        self.assertEqual(answers[0]["recording"]["title"], "T")
        # A query with no alignment: silence, the responder convention.
        noise = dict(self.query, landmarks_b64=b64(
            track_blob(VECTORS["tracks"][3], shift=50)))
        self.assertEqual(on.handle(noise), [])


class _FakeStream:
    def __init__(self, answers):
        self._answers = iter(answers)
        self.closed_early = False

    def __iter__(self):
        return self

    def __next__(self):
        return next(self._answers)

    def close_early(self):
        self.closed_early = True
        return True


class _FakeRelayClient:
    def __init__(self, answers):
        self.stream = _FakeStream(answers)
        self.calls = []

    def query(self, kind, mode, **kwargs):
        self.calls.append((kind, mode, kwargs))
        return self.stream


class TestQuerier(unittest.TestCase):
    def test_early_close_on_match_consensus(self):
        client = _FakeRelayClient([_answer("a" * 64), _answer("b" * 64),
                                   _answer("c" * 64)])
        querier = HearQuerier(lambda: client)
        out = querier.ask(b64(b"blob"), 8.0)
        self.assertEqual(out["tier"], "match")
        self.assertEqual(out["witnesses"], 2)
        self.assertTrue(client.stream.closed_early)
        kind, mode, kwargs = client.calls[0]
        self.assertEqual((kind, mode), ("identify", "identify"))
        self.assertEqual(kwargs["payload"]["landmarks_b64"], b64(b"blob"))
        self.assertEqual(kwargs["window_s"], 4.0)

    def test_no_client_is_no_ask(self):
        out = HearQuerier(lambda: None).ask(b64(b"blob"), 8.0)
        self.assertEqual(out, {"tier": "none", "asked_network": False})

    def test_oversize_query_is_truncated_to_the_relay_budget(self):
        # M1: an over-budget query must never reach the relay as-is
        # (the relay strikes the asker's own connection for it); the
        # asker truncates and re-encodes to the protocol cap.
        hashes = list(range(1, 20_001))
        blob = encode_blob(hashes, hashes)
        self.assertGreater(len(b64(blob)), hear.RELAY_MAX_LANDMARKS_B64_CHARS)
        client = _FakeRelayClient([])
        out = HearQuerier(lambda: client).ask(b64(blob), 8.0)
        self.assertEqual(out["tier"], "none")
        sent = client.calls[0][2]["payload"]["landmarks_b64"]
        self.assertLessEqual(len(sent), hear.RELAY_MAX_LANDMARKS_B64_CHARS)
        sent_hashes, _ = decode_blob(base64.b64decode(sent))
        self.assertEqual(len(sent_hashes), hear.RELAY_MAX_QUERY_LANDMARKS)


class TestLocalApi(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        config = Config(state_dir=self.tmp.name)
        self.service = NodeService(config, store=Store(self.tmp.name))
        self.addCleanup(lambda: self.service._hear_store_obj().close())
        from metasync_node.app import create_app
        self.client = create_app(self.service).test_client()
        self.key = self.service.issue_local_api_key()
        self.headers = {"Authorization": f"Bearer {self.key}"}

    def test_auth_required(self):
        resp = self.client.get("/local/hear/status")
        self.assertEqual(resp.status_code, 401)

    def test_ingest_status_identify_remove_flow(self):
        track = VECTORS["tracks"][0]
        resp = self.client.post("/local/hear/ingest",
                                json=ingest_payload(track, "t1"),
                                headers=self.headers)
        self.assertEqual(resp.status_code, 200, resp.get_json())
        self.assertTrue(resp.get_json()["ok"])

        status = self.client.get("/local/hear/status",
                                 headers=self.headers).get_json()
        self.assertEqual(status["tracks"], 1)
        self.assertEqual(status["landmarks"], 32)
        self.assertGreater(status["bytes_used"], 0)
        self.assertEqual(status["data_dir"], self.tmp.name)
        # Default: mirrors meta answering (off here).
        self.assertFalse(status["answering_enabled"])

        query = {"landmarks_b64": b64(track_blob(track, shift=50)),
                 "duration_s": 8.0, "network": False}
        found = self.client.post("/local/hear/identify", json=query,
                                 headers=self.headers).get_json()
        self.assertEqual(found["tier"], "match")
        self.assertEqual(found["source"], "local")
        self.assertEqual(found["track_id"], "t1")
        self.assertEqual(found["score"], 32)

        other = {"landmarks_b64": b64(track_blob(VECTORS["tracks"][2])),
                 "duration_s": 8.0, "network": False}
        missed = self.client.post("/local/hear/identify", json=other,
                                  headers=self.headers).get_json()
        self.assertEqual(missed["tier"], "none")

        resp = self.client.post("/local/hear/remove",
                                json={"track_id": "t1", "format_version": 1},
                                headers=self.headers)
        self.assertTrue(resp.get_json()["removed"])
        status = self.client.get("/local/hear/status",
                                 headers=self.headers).get_json()
        self.assertEqual(status["tracks"], 0)

    def test_config_sets_answering_and_it_sticks(self):
        resp = self.client.post("/local/hear/config",
                                json={"answering_enabled": True},
                                headers=self.headers)
        self.assertTrue(resp.get_json()["answering_enabled"])
        # An explicit Hear choice no longer mirrors meta answering.
        self.assertTrue(self.service.hear_answering())
        self.service.store.settings["meta_answering"] = False
        self.assertTrue(self.service.hear_answering())

    def test_answering_default_mirrors_meta(self):
        self.assertFalse(self.service.hear_answering())
        self.service.store.settings["meta_answering"] = True
        self.assertTrue(self.service.hear_answering())

    def test_hear_answering_does_not_reenable_metadata_answering(self):
        # H2: the relay handler is registered when EITHER network
        # answers; with meta off and hear on, a claims query must
        # still get silence while an identify query is answered.
        track = VECTORS["tracks"][0]
        self.client.post("/local/hear/ingest",
                         json=ingest_payload(track, "t1"),
                         headers=self.headers)
        self.service.store.settings["hear_answering"] = True
        self.service.store.settings["meta_answering"] = False

        class _SentinelResponder:
            def handle(self, query):
                return [{"batch": "sentinel"}]

        self.service._meta_responder = _SentinelResponder()
        claims = self.service._meta_query_handler(
            {"kind": "track", "mode": "exact", "subjects": ["x"]})
        self.assertEqual(claims, [])
        # And with meta answering on, the same query reaches it.
        self.service.store.settings["meta_answering"] = True
        claims = self.service._meta_query_handler(
            {"kind": "track", "mode": "exact", "subjects": ["x"]})
        self.assertEqual(claims, [{"batch": "sentinel"}])
        # The identify side answers throughout.
        self.service.store.settings["meta_answering"] = False
        answers = self.service._meta_query_handler({
            "kind": "identify", "mode": "identify", "format_version": 1,
            "landmarks_b64": b64(track_blob(track, shift=50)),
            "duration_s": 8.0,
        })
        self.assertEqual(len(answers), 1)
        self.assertEqual(answers[0]["kind"], "identify")

    def test_ingest_requires_the_digest(self):
        # L1: the contract mandates blob_digest on ingest.
        payload = ingest_payload(VECTORS["tracks"][0], "t1")
        del payload["blob_digest"]
        resp = self.client.post("/local/hear/ingest", json=payload,
                                headers=self.headers)
        self.assertEqual(resp.status_code, 400)

    def test_format_version_is_strictly_an_int(self):
        # L4: 1.5 and "1" are 400s, not coercions.
        for bad in (1.5, "1", True):
            payload = ingest_payload(VECTORS["tracks"][0], "t1",
                                     format_version=bad)
            resp = self.client.post("/local/hear/ingest", json=payload,
                                    headers=self.headers)
            self.assertEqual(resp.status_code, 400, bad)
            resp = self.client.post(
                "/local/hear/remove",
                json={"track_id": "t1", "format_version": bad},
                headers=self.headers)
            self.assertEqual(resp.status_code, 400, bad)

    def test_remove_with_the_wrong_version_keeps_the_index(self):
        # L7: removal is scoped to the requested format version —
        # blob AND index entries.
        track = VECTORS["tracks"][0]
        self.client.post("/local/hear/ingest",
                         json=ingest_payload(track, "t1"),
                         headers=self.headers)
        out = self.service.hear_remove(
            {"track_id": "t1", "format_version": 2})
        self.assertFalse(out["removed"])
        found = self.client.post(
            "/local/hear/identify",
            json={"landmarks_b64": b64(track_blob(track, shift=50)),
                  "duration_s": 8.0, "network": False},
            headers=self.headers).get_json()
        self.assertEqual(found["tier"], "match")

    def test_bad_ingest_is_400(self):
        resp = self.client.post("/local/hear/ingest",
                                json={"track_id": "x"},
                                headers=self.headers)
        self.assertEqual(resp.status_code, 400)

    def test_folder_setting_moves_the_store(self):
        track = VECTORS["tracks"][0]
        self.client.post("/local/hear/ingest",
                         json=ingest_payload(track, "t1"),
                         headers=self.headers)
        new_dir = str(Path(self.tmp.name) / "moved")
        status = self.service.set_hear_data_dir(new_dir)
        self.assertEqual(status["data_dir"], new_dir)
        self.assertEqual(status["tracks"], 1)
        self.assertTrue((Path(new_dir) / hear.DB_FILENAME).exists())
        self.assertEqual(self.service.store.settings["hear_data_dir"],
                         new_dir)
        # Clearing the override moves it back to the state dir.
        status = self.service.set_hear_data_dir("")
        self.assertEqual(status["data_dir"], self.tmp.name)
        self.assertEqual(status["tracks"], 1)
        self.assertNotIn("hear_data_dir", self.service.store.settings)


# -- end to end over the real relay --------------------------------------
#
# Two answering nodes and one asker, the real relay server in-process
# (the test_relay_client.py harness shape): answers travel HPKE-sealed
# to the asker's ephemeral key, and the merge sees only what the
# responders actually answered.

def _issue_token(pool_private, node_id: str) -> str:
    from cryptography.hazmat.primitives.asymmetric.ed25519 import (
        Ed25519PrivateKey,  # noqa: F401  (kept for parity with the harness)
    )
    from metasync_relay.tokens import encode_base64url

    iat = int(time.time())
    claims = {"key_id": "key-1", "node_id": node_id,
              "scopes": ["meta:read"], "exp": iat + 3600, "iat": iat}
    header = {"alg": "EdDSA", "typ": "SIN"}
    signing_input = (
        encode_base64url(json.dumps(header, separators=(",", ":")).encode())
        + "."
        + encode_base64url(json.dumps(claims, separators=(",", ":")).encode()))
    signature = pool_private.sign(signing_input.encode("utf-8"))
    return f"{signing_input}.{encode_base64url(signature)}"


class _RelayServerThread:
    def __init__(self, pool_public):
        from metasync_relay.config import RelayConfig
        from metasync_relay.server import Relay, start_server

        sock = socket.socket()
        sock.bind(("127.0.0.1", 0))
        self.port = sock.getsockname()[1]
        sock.close()
        self.url = f"ws://127.0.0.1:{self.port}"
        config = RelayConfig(window_seconds=0.5, grace_seconds=1.0,
                             relay_origin=self.url)
        self.relay = Relay(pool_public, config)
        self._start_server = start_server
        self.loop = asyncio.new_event_loop()
        self._started = threading.Event()
        self.thread = threading.Thread(target=self._run, daemon=True)

    def _run(self):
        asyncio.set_event_loop(self.loop)
        self._server = self.loop.run_until_complete(
            self._start_server(self.relay, "127.0.0.1", self.port))
        self._started.set()
        self.loop.run_forever()

    def start(self):
        self.thread.start()
        if not self._started.wait(10):
            raise RuntimeError("relay server did not start")

    def stop(self):
        async def shutdown():
            await self.relay.aclose()
            self._server.close()
            await self._server.wait_closed()
            self.loop.stop()

        asyncio.run_coroutine_threadsafe(shutdown(), self.loop)
        self.thread.join(timeout=10)


class TestHearOverRelay(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        from cryptography.hazmat.primitives.asymmetric.ed25519 import (
            Ed25519PrivateKey,
        )
        cls.pool_private = Ed25519PrivateKey.generate()
        cls.pool_public = cls.pool_private.public_key()

    def setUp(self):
        from metasync_node.identity import NodeIdentity
        from metasync_node.relay import RelayClient

        self._NodeIdentity = NodeIdentity
        self._RelayClient = RelayClient
        self.server = _RelayServerThread(self.pool_public)
        self.server.start()
        self.addCleanup(self.server.stop)
        self.clients = []
        self.addCleanup(self._stop_clients)
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)

    def _stop_clients(self):
        for client in self.clients:
            client.stop()

    def _connect(self, handler=None):
        identity = self._NodeIdentity(key=secrets.token_hex(32))
        client = self._RelayClient(
            identity,
            url_provider=lambda: self.server.url,
            mode_provider=lambda: "own_library",
            token_provider=lambda: _issue_token(self.pool_private,
                                                identity.node_id))
        if handler is not None:
            client.set_query_handler(handler)
        client.start()
        self.clients.append(client)
        deadline = time.monotonic() + 20
        while not client.connected:
            if time.monotonic() > deadline:
                raise AssertionError("client did not connect")
            time.sleep(0.05)
        return client

    def _answering_client(self, name: str, extra_landmarks: int):
        store = HearStore(Path(self.tmp.name) / name)
        self.addCleanup(store.close)
        track = VECTORS["tracks"][0]
        hashes = list(track["first_hashes"])
        offsets = list(track["first_offsets"])
        for i in range(extra_landmarks):
            hashes.append(900_000 + i)
            offsets.append(500 + i)
        blob = encode_blob(hashes, offsets)
        store.ingest(
            track_id="t1", recording_mbid=None, title="Vector Song",
            artist="Vector Artist", album=None, duration_s=None,
            provider_ids=None, format_version=1, blob=blob,
            blob_digest=blob_sha256(blob))
        responder = HearResponder(lambda: store, lambda: True,
                                  mode_provider=lambda: "own_library")
        return self._connect(handler=responder.handle)

    def test_likely_then_match_with_second_witness(self):
        track = VECTORS["tracks"][0]
        landmarks_b64 = b64(track_blob(track, shift=50))
        self._answering_client("a", extra_landmarks=0)
        asker = self._connect()
        querier = HearQuerier(lambda: asker)
        out = querier.ask(landmarks_b64, 8.0)
        self.assertEqual(out["tier"], "likely")
        self.assertEqual(out["witnesses"], 1)
        # A second node holding a DIFFERENT file of the same recording
        # (extra landmarks, different digest) is a second witness.
        self._answering_client("b", extra_landmarks=5)
        out = querier.ask(landmarks_b64, 8.0)
        self.assertEqual(out["tier"], "match")
        self.assertEqual(out["witnesses"], 2)
        self.assertEqual(out["recording"]["title"], "Vector Song")


if __name__ == "__main__":
    unittest.main()
