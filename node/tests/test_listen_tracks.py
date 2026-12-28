"""listen_track signals (DESIGN-LISTEN-TRACK-SIGNALS.md): the 2-day
threshold, the 50 cap and its ranking, the separate switch that keeps
the endpoint unread while off, and the payload preview carrying the
new type. Same localhost mocks as test_node.py / test_review.py."""
from __future__ import annotations

import sys
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from metasync_node.config import Config  # noqa: E402
from metasync_node.service import NodeService  # noqa: E402
from metasync_node.signals import LISTEN_TRACK_LIMIT, compute_signals  # noqa: E402
from metasync_node.store import Store  # noqa: E402
from tests.mocks import MockMusicBrainz, MockPool, MockSoulSync  # noqa: E402

NOW = datetime(2026, 10, 26, 12, 0, tzinfo=timezone.utc)  # Monday of 2026-W44
W43_START = datetime(2026, 10, 19, tzinfo=timezone.utc)


def _rec(n: int) -> str:
    return f"bbbbbbbb-bbbb-4bbb-8bbb-{n:012d}"


def _types(result) -> list[str]:
    return [f"{s['type']}:{s['mbid']}" for s in result["signals"]]


class TestListenTrackSignals(unittest.TestCase):
    def _signals(self, listening_tracks):
        return compute_signals(
            watchlist=[], wishlist=[], albums=[], release_to_group={},
            week_start=W43_START, listening_tracks=listening_tracks,
        )

    def test_two_distinct_days_qualifies_one_day_never_does(self):
        rows = [
            {"musicbrainz_recording_id": _rec(1), "plays": 2, "distinct_days": 2},
            # Fifty plays in one sitting is still one day: a party, a road
            # trip, a song stuck on repeat. It never leaves the machine.
            {"musicbrainz_recording_id": _rec(2), "plays": 50, "distinct_days": 1},
            {"musicbrainz_recording_id": _rec(3), "plays": 1, "distinct_days": 1},
        ]
        result = self._signals(rows)
        self.assertEqual(_types(result), [f"listen_track:{_rec(1)}"])
        self.assertEqual(result["diagnostics"]["listen_track_candidates"], 1)
        self.assertEqual(result["diagnostics"]["listen_track_sent"], 1)
        self.assertTrue(result["diagnostics"]["listening_tracks_shared"])

    def test_non_uuid_recording_ids_are_skipped(self):
        rows = [
            {"musicbrainz_recording_id": "not-a-uuid", "plays": 9, "distinct_days": 4},
            {"musicbrainz_recording_id": None, "plays": 9, "distinct_days": 4},
            {"plays": 9, "distinct_days": 4},
            {"musicbrainz_recording_id": _rec(9).upper(), "plays": 9, "distinct_days": 4},
        ]
        result = self._signals(rows)
        # The one real ID survives, lowercased like every signal MBID.
        self.assertEqual(_types(result), [f"listen_track:{_rec(9)}"])

    def test_capped_at_50_ranked_by_plays_then_days_then_mbid(self):
        rows = [
            {"musicbrainz_recording_id": _rec(i), "plays": 100, "distinct_days": 3}
            for i in range(LISTEN_TRACK_LIMIT + 10)
        ]
        # The most-played track overall leads; a same-plays tie breaks on
        # distinct days before it breaks on the MBID.
        rows[7]["plays"] = 500
        rows[3]["plays"] = 200
        rows[3]["distinct_days"] = 2
        rows[4]["plays"] = 200
        rows[4]["distinct_days"] = 6
        result = self._signals(rows)
        sent = {s["mbid"] for s in result["signals"] if s["type"] == "listen_track"}
        self.assertEqual(len(sent), LISTEN_TRACK_LIMIT)
        self.assertEqual(result["diagnostics"]["listen_track_candidates"], LISTEN_TRACK_LIMIT + 10)
        # The payload itself is sorted by (type, mbid); the ranking only
        # decides WHICH 50 are in it. In: the three leaders (500 plays;
        # then 200 plays with 6 days beating 200 plays with 2 days) plus
        # the 47 smallest MBIDs of the 100-play tie. Out: the ten highest
        # tied MBIDs, even though they tie on plays and days.
        self.assertEqual(sent, {_rec(i) for i in range(50)})
        self.assertNotIn(_rec(50), sent)
        self.assertNotIn(_rec(LISTEN_TRACK_LIMIT + 9), sent)

    def test_duplicate_rows_for_one_recording_count_once(self):
        # The same recording can arrive on two rows (the same song on
        # two library tracks). The cap counts recordings, not rows:
        # 51 unique qualifying recordings, one of them duplicated,
        # still send exactly 50, and candidates counts recordings.
        rows = [
            {"musicbrainz_recording_id": _rec(i), "plays": 10, "distinct_days": 2}
            for i in range(51)
        ]
        rows.append({"musicbrainz_recording_id": _rec(0), "plays": 1, "distinct_days": 2})
        result = self._signals(rows)
        sent = [s for s in result["signals"] if s["type"] == "listen_track"]
        self.assertEqual(len(sent), LISTEN_TRACK_LIMIT)
        self.assertEqual(len({s["mbid"] for s in sent}), LISTEN_TRACK_LIMIT)
        self.assertEqual(result["diagnostics"]["listen_track_candidates"], 51)

    def test_malformed_counts_cost_the_row_not_the_report(self):
        # A non-numeric plays/distinct_days must not raise: before the
        # _count guard, one bad row aborted every signal type for the
        # week, on every retry. Garbage counts read as zero, so the
        # row cannot qualify, and the good row beside it still sends.
        rows = [
            {"musicbrainz_recording_id": _rec(1), "plays": "many", "distinct_days": "lots"},
            {"musicbrainz_recording_id": _rec(2), "plays": None, "distinct_days": None},
            {"musicbrainz_recording_id": _rec(3), "plays": 4, "distinct_days": 2},
        ]
        result = self._signals(rows)
        self.assertEqual(_types(result), [f"listen_track:{_rec(3)}"])
        # The same guard covers the album path's counts.
        release = "aaaaaaaa-aaaa-4aaa-8aaa-000000000001"
        group = "cccccccc-cccc-4ccc-8ccc-000000000001"
        album_result = compute_signals(
            watchlist=[], wishlist=[], albums=[], week_start=W43_START,
            release_to_group={release: group},
            listening=[{
                "musicbrainz_release_id": release,
                "plays": "many", "distinct_tracks": "lots", "distinct_days": "some",
            }],
        )
        self.assertEqual(album_result["signals"], [])

    def test_none_means_the_switch_is_off_and_nothing_is_computed(self):
        result = compute_signals(
            watchlist=[], wishlist=[], albums=[], release_to_group={}, week_start=W43_START,
        )
        self.assertFalse(result["diagnostics"]["listening_tracks_shared"])
        self.assertEqual(result["diagnostics"]["listen_track_sent"], 0)
        self.assertEqual(result["signals"], [])


class TrackFlowCase(unittest.TestCase):
    listening_tracks = None

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.soulsync = MockSoulSync(listening_tracks=self.listening_tracks)
        self.pool = MockPool()
        self.mb = MockMusicBrainz()
        for mock in (self.soulsync, self.pool, self.mb):
            self.addCleanup(mock.close)
        config = Config(state_dir=self.tmp.name, musicbrainz_min_interval_s=0.0, http_timeout_s=5,
                        musicbrainz_base_url=self.mb.url)
        self.store = Store(self.tmp.name)
        self.store.settings["soulsync"] = {"url": self.soulsync.url, "api_key": "sk_test"}
        self.store.settings["pools"] = [{
            "id": "sin", "name": "SIN", "url": self.pool.url,
            "api_key": "pool-key", "role": "node", "enabled": True,
        }]
        self.store.settings["dry_run"] = False
        self.store.save_settings()
        self.service = NodeService(config, store=self.store)
        self.service.clock = lambda: NOW


class TestTrackListeningFlow(TrackFlowCase):
    listening_tracks = [
        {"musicbrainz_recording_id": _rec(1), "plays": 14, "distinct_days": 3},
        {"musicbrainz_recording_id": _rec(2), "plays": 40, "distinct_days": 1},
    ]

    def test_the_track_endpoint_is_never_read_while_the_switch_is_off(self):
        self.service.run_report(NOW)
        self.assertFalse(
            any(path.endswith("/listening-track-activity") for path, _ in self.soulsync.gets)
        )
        sent = self.pool.reports[0]["signals"]
        self.assertFalse(any(s["type"] == "listen_track" for s in sent))

    def test_when_on_the_endpoint_is_read_for_the_week_and_signals_are_sent(self):
        self.store.settings["share_listen_tracks"] = True
        outcome = self.service.run_report(NOW)
        reads = [params for path, params in self.soulsync.gets if path.endswith("/listening-track-activity")]
        self.assertEqual(reads, [{"since": "2026-10-19T00:00:00+00:00", "until": "2026-10-26T00:00:00+00:00"}])
        sent = self.pool.reports[0]["signals"]
        self.assertIn({"type": "listen_track", "mbid": _rec(1)}, sent)
        # The one-day track stays home even with the switch on.
        self.assertNotIn({"type": "listen_track", "mbid": _rec(2)}, sent)
        self.assertEqual(outcome["diagnostics"]["listen_track_sent"], 1)
        self.assertTrue(outcome["diagnostics"]["listening_tracks_available"])
        # The payload preview carries the new signal type too.
        preview = self.store.state["previews"]["sin"]
        self.assertIn({"type": "listen_track", "mbid": _rec(1)}, preview["signals"])

    def test_album_listening_opt_in_does_not_turn_track_listening_on(self):
        self.store.settings["share_listening"] = True
        self.service.run_report(NOW)
        self.assertFalse(
            any(path.endswith("/listening-track-activity") for path, _ in self.soulsync.gets)
        )


class TestTrackSwitchEnvBootstrap(unittest.TestCase):
    """METASYNC_SHARE_LISTEN_TRACKS is a starting value like the other
    switches: applied when it first appears, never re-applied over a
    dashboard choice at restart."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)

    def boot(self, env):
        config = Config(state_dir=self.tmp.name, musicbrainz_min_interval_s=0.0, http_timeout_s=5)
        return NodeService(config, store=Store(self.tmp.name), env=env)

    def test_env_turns_it_on_and_an_opt_out_survives_a_restart(self):
        env = {"METASYNC_SHARE_LISTEN_TRACKS": "true"}
        service = self.boot(env)
        self.assertTrue(service.store.settings["share_listen_tracks"])
        service.store.settings["share_listen_tracks"] = False
        service.store.save_settings()
        self.assertFalse(self.boot(env).store.settings["share_listen_tracks"])

    def test_it_defaults_off_without_the_env_var(self):
        self.assertFalse(self.boot({}).store.settings.get("share_listen_tracks", False))


class TestTrackListeningUnavailable(TrackFlowCase):
    listening_tracks = None  # a SoulSync build without the endpoint (404)

    def test_an_older_soulsync_sends_no_track_signals_and_the_report_still_goes_out(self):
        self.store.settings["share_listen_tracks"] = True
        outcome = self.service.run_report(NOW)
        self.assertEqual(outcome["pools"]["sin"]["status"], "sent")
        self.assertFalse(outcome["diagnostics"]["listening_tracks_available"])
        self.assertIn("listening_tracks_error", outcome["diagnostics"])
        sent = self.pool.reports[0]["signals"]
        self.assertFalse(any(s["type"] == "listen_track" for s in sent))


if __name__ == "__main__":
    unittest.main()
