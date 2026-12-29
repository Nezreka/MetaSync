"""Hear live activity: the in-memory event ring on the store, the
recording seams (store ingest/remove, the relay responder, the
local identify), and the node UI's /api/hear-activity poll.

The ring is process memory only — these tests also pin that shape:
events are newest-first, capped, and a failed or gated operation
records nothing."""
from __future__ import annotations

import base64
import json
import sys
import tempfile
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from metasync_node.config import Config
from metasync_node.hear import (
    HearActivity,
    HearResponder,
    HearStore,
    blob_sha256,
    encode_blob,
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


def ingest_track(store: HearStore, track: dict, track_id: str,
                 title: str = "T", artist: str = "X") -> None:
    blob = track_blob(track)
    store.ingest(
        track_id=track_id, recording_mbid=None, title=title, artist=artist,
        album=None, duration_s=None, provider_ids=None,
        format_version=1, blob=blob, blob_digest=blob_sha256(blob))


class TestActivityRing(unittest.TestCase):
    def test_newest_first_and_event_shape(self):
        ring = HearActivity()
        ring.record("ingest", title="One", artist="A", bytes=10, landmarks=3)
        ring.record("identify", result="miss")
        events = ring.events()
        self.assertEqual([e["kind"] for e in events], ["identify", "ingest"])
        first = events[1]
        self.assertEqual(first["title"], "One")
        self.assertEqual(first["bytes"], 10)
        self.assertEqual(first["landmarks"], 3)
        self.assertIn("at", first)
        # None fields are dropped, not carried as nulls.
        ring.record("remove", title=None, artist="B")
        self.assertNotIn("title", ring.events()[0])
        self.assertEqual(ring.events()[0]["artist"], "B")

    def test_cap_drops_the_oldest(self):
        ring = HearActivity()
        for i in range(HearActivity.MAX_EVENTS + 5):
            ring.record("ingest", title=f"T{i}", bytes=1, landmarks=1)
        events = ring.events()
        self.assertEqual(len(events), HearActivity.MAX_EVENTS)
        self.assertEqual(events[0]["title"], f"T{HearActivity.MAX_EVENTS + 4}")
        self.assertEqual(events[-1]["title"], "T5")

    def test_events_are_copies(self):
        ring = HearActivity()
        ring.record("ingest", title="One", bytes=1, landmarks=1)
        ring.events()[0]["title"] = "mutated"
        self.assertEqual(ring.events()[0]["title"], "One")

    def test_record_never_raises(self):
        ring = HearActivity()
        ring.record("ingest", title=object(), bytes="not-a-number")
        self.assertEqual(len(ring.events()), 1)

    def test_ingests_last_minute(self):
        ring = HearActivity()
        self.assertEqual(ring.ingests_last_minute(), 0)
        ring.record("ingest", title="One", bytes=1, landmarks=1)
        ring.record("ingest", title="Two", bytes=1, landmarks=1)
        ring.record("identify", result="miss")  # not an ingest
        self.assertEqual(ring.ingests_last_minute(), 2)
        now = time.time()
        self.assertEqual(ring.ingests_last_minute(now=now + 61), 0)


class TestStoreRecording(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.store = HearStore(self.tmp.name)
        self.addCleanup(self.store.close)
        self.track = VECTORS["tracks"][0]

    def test_ingest_records_payload_and_landmarks(self):
        ingest_track(self.store, self.track, "t1",
                     title="Song One", artist="The Band")
        events = self.store.activity.events()
        self.assertEqual(len(events), 1)
        event = events[0]
        self.assertEqual(event["kind"], "ingest")
        self.assertEqual(event["title"], "Song One")
        self.assertEqual(event["artist"], "The Band")
        self.assertEqual(event["bytes"], len(track_blob(self.track)))
        self.assertEqual(event["landmarks"], 32)
        self.assertEqual(self.store.activity.ingests_last_minute(), 1)

    def test_failed_ingest_records_nothing(self):
        blob = track_blob(self.track)
        with self.assertRaises(Exception):
            self.store.ingest(
                track_id="t1", recording_mbid=None, title="T", artist="X",
                album=None, duration_s=None, provider_ids=None,
                format_version=1, blob=blob, blob_digest="0" * 64)
        self.assertEqual(self.store.activity.events(), [])

    def test_remove_records_the_identity_that_went_away(self):
        ingest_track(self.store, self.track, "t1",
                     title="Song One", artist="The Band")
        self.assertTrue(self.store.remove("t1", 1))
        events = self.store.activity.events()
        self.assertEqual([e["kind"] for e in events], ["remove", "ingest"])
        self.assertEqual(events[0]["title"], "Song One")
        self.assertEqual(events[0]["artist"], "The Band")

    def test_remove_of_a_missing_track_records_nothing(self):
        self.assertFalse(self.store.remove("nope", 1))
        self.assertEqual(self.store.activity.events(), [])


class TestResponderRecording(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.store = HearStore(self.tmp.name)
        self.addCleanup(self.store.close)
        self.track = VECTORS["tracks"][0]
        ingest_track(self.store, self.track, "t1")
        # The ingest above is SoulSync-side activity, not a relay
        # answer; start each assertion from an empty ring.
        self.store.activity = HearActivity()
        self.query = {
            "kind": "identify", "mode": "identify", "format_version": 1,
            "landmarks_b64": b64(track_blob(self.track, shift=50)),
            "duration_s": 8.0,
        }

    def test_hit_and_miss_are_recorded(self):
        on = HearResponder(lambda: self.store, lambda: True)
        self.assertEqual(len(on.handle(self.query)), 1)
        noise = dict(self.query, landmarks_b64=b64(
            track_blob(VECTORS["tracks"][3], shift=50)))
        self.assertEqual(on.handle(noise), [])
        events = self.store.activity.events()
        self.assertEqual(
            [(e["kind"], e["result"]) for e in events],
            [("relay", "miss"), ("relay", "hit")])
        self.assertEqual(events[1]["title"], "T")
        self.assertEqual(events[1]["artist"], "X")

    def test_gated_asks_record_nothing(self):
        off = HearResponder(lambda: self.store, lambda: False)
        self.assertEqual(off.handle(self.query), [])
        on = HearResponder(lambda: self.store, lambda: True)
        self.assertEqual(on.handle(dict(self.query, format_version=2)), [])
        leech = HearResponder(lambda: self.store, lambda: True,
                              mode_provider=lambda: "leech")
        self.assertEqual(leech.handle(self.query), [])
        self.assertEqual(self.store.activity.events(), [])


class TestActivityEndpoint(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        config = Config(state_dir=self.tmp.name)
        self.service = NodeService(config, store=Store(self.tmp.name))
        self.addCleanup(lambda: self.service._hear_store_obj().close())
        from metasync_node.app import create_app
        self.app = create_app(self.service)
        self.client = self.app.test_client()
        self.key = self.service.issue_local_api_key()
        self.headers = {"Authorization": f"Bearer {self.key}"}
        # A UI password exists, so an unauthenticated poll bounces
        # to the login page (the endpoint is session-gated, NOT
        # local-key-gated: the browser never holds the local key).
        self.service.store.settings["ui_password_hash"] = "unused-hash"
        self.service.store.save_settings()

    def login(self):
        with self.client.session_transaction() as sess:
            sess["ui_admin"] = True

    def test_poll_requires_a_ui_session(self):
        resp = self.client.get("/api/hear-activity")
        self.assertEqual(resp.status_code, 302)
        self.assertIn("/login", resp.headers["Location"])
        # The local API key does not open the UI surface either.
        resp = self.client.get("/api/hear-activity", headers=self.headers)
        self.assertEqual(resp.status_code, 302)

    def test_poll_shape_and_live_flow(self):
        self.login()
        data = self.client.get("/api/hear-activity").get_json()
        self.assertTrue(data["ok"])
        self.assertEqual(data["tracks"], 0)
        self.assertEqual(data["events"], [])
        self.assertEqual(data["ingests_last_minute"], 0)

        track = VECTORS["tracks"][0]
        resp = self.client.post("/local/hear/ingest",
                                json=ingest_payload(track, "t1"),
                                headers=self.headers)
        self.assertEqual(resp.status_code, 200, resp.get_json())

        data = self.client.get("/api/hear-activity").get_json()
        self.assertEqual(data["tracks"], 1)
        self.assertEqual(data["landmarks"], 32)
        self.assertGreater(data["bytes_used"], 0)
        self.assertEqual(data["ingests_last_minute"], 1)
        event = data["events"][0]
        self.assertEqual(event["kind"], "ingest")
        self.assertEqual(event["title"], "Title t1")
        self.assertEqual(event["artist"], "Vector Artist")
        self.assertEqual(event["bytes"], len(track_blob(track)))
        self.assertEqual(event["landmarks"], 32)

        query = {"landmarks_b64": b64(track_blob(track, shift=50)),
                 "duration_s": 8.0, "network": False}
        found = self.client.post("/local/hear/identify", json=query,
                                 headers=self.headers).get_json()
        self.assertEqual(found["tier"], "match")
        other = {"landmarks_b64": b64(track_blob(VECTORS["tracks"][2])),
                 "duration_s": 8.0, "network": False}
        missed = self.client.post("/local/hear/identify", json=other,
                                  headers=self.headers).get_json()
        self.assertEqual(missed["tier"], "none")

        data = self.client.get("/api/hear-activity").get_json()
        kinds = [(e["kind"], e.get("result")) for e in data["events"]]
        self.assertEqual(kinds[:2], [("identify", "miss"),
                                     ("identify", "hit")])
        hit = data["events"][1]
        self.assertEqual(hit["source"], "local")
        self.assertEqual(hit["title"], "Title t1")

        resp = self.client.post("/local/hear/remove",
                                json={"track_id": "t1", "format_version": 1},
                                headers=self.headers)
        self.assertTrue(resp.get_json()["removed"])
        data = self.client.get("/api/hear-activity").get_json()
        self.assertEqual(data["events"][0]["kind"], "remove")
        self.assertEqual(data["events"][0]["title"], "Title t1")
        self.assertEqual(data["tracks"], 0)

    def test_hear_page_renders_the_feed(self):
        self.login()
        resp = self.client.get("/settings/hear")
        self.assertEqual(resp.status_code, 200)
        body = resp.get_data(as_text=True)
        self.assertIn('id="hear-feed"', body)
        self.assertIn("nothing yet", body)
        track = VECTORS["tracks"][0]
        self.client.post("/local/hear/ingest",
                         json=ingest_payload(track, "t1"),
                         headers=self.headers)
        body = self.client.get("/settings/hear").get_data(as_text=True)
        self.assertIn("Fingerprinted", body)
        self.assertIn("Title t1", body)


if __name__ == "__main__":
    unittest.main()
