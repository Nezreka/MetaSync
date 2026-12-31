"""Node social tests — MetaSync Social (100% opt-in profiles).

The local /local/social/* routes (local-key gated, called by
SoulSync) fan out to every enabled pool through PoolClient, mirroring
the catalog routes in tests/test_catalog.py, and the PoolClient
social methods hit the SIN /v1/social/* endpoints. Pool clients are
stubbed at the service's pool_clients override point and at the
requests-session seam, in the style of tests/mocks.py.
Run with: python -m unittest tests.test_social (from node/)
"""
from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from metasync_node.app import create_app  # noqa: E402
from metasync_node.config import Config  # noqa: E402
from metasync_node.pool import (  # noqa: E402
    NODE_OPERATIONS,
    PoolClient,
    PoolError,
    PoolNotAvailable,
)
from metasync_node.service import NodeService  # noqa: E402
from metasync_node.store import Store  # noqa: E402
from tests.mocks import browser_client  # noqa: E402

PROFILE_BODY = {
    "profile_key": "pk-alice",
    "handle": "alice",
    "display_name": "Alice",
    "bio": "hi",
    "visibility": "public",
    "show_now_playing": True,
}

PRESENCE = {"profile_key": "pk-alice", "track_title": "Song One",
            "artist_name": "Fixture Artist", "paused": False}

BASELINES = {"week": "2026-W52", "genre_shares": {"shoegaze": 0.014},
             "obscurity_bands": {"p50": 1200}}


class FakePoolClient:
    """Stands in for PoolClient at the service's override point."""

    def __init__(self, results=None):
        self.results = results or []
        self.errors: dict[str, Exception] = {}
        self.published: list[tuple] = []
        self.reclaimed: list[dict] = []
        self.rotated: list[str] = []
        self.unpublished: list[str] = []
        self.presence: list[tuple] = []
        self.presence_cleared: list[str] = []
        self.friends_result = None
        self.searches: list[tuple] = []
        self.friend_lists = 0
        self.friend_requests: list[tuple] = []
        self.friend_responses: list[tuple] = []
        self.friend_removals: list[tuple] = []
        self.baselines_calls = 0
        self.messages_sent: list[dict] = []
        self.message_fetches: list[tuple] = []
        self.message_acks: list[tuple] = []
        self.blocks: list[tuple] = []
        self.reports: list[dict] = []
        self.messages_result = {"messages": [], "next_cursor": None}

    def _maybe_raise(self, name):
        if name in self.errors:
            raise self.errors[name]

    def publish_social_profile(self, profile_key, payload):
        self._maybe_raise("publish_social_profile")
        self.published.append((profile_key, payload))
        return {"id": "prof-1", "handle": payload.get("handle"),
                "friend_code": "SS-AAAA-BBBB"}

    def reclaim_social_profile(self, payload):
        self._maybe_raise("reclaim_social_profile")
        self.reclaimed.append(payload)
        return {"id": "prof-1", "handle": "alice"}

    def rotate_social_friend_code(self, profile_key):
        self._maybe_raise("rotate_social_friend_code")
        self.rotated.append(profile_key)
        return {"friend_code": "SS-CCCC-DDDD"}

    def unpublish_social_profile(self, profile_key):
        self._maybe_raise("unpublish_social_profile")
        self.unpublished.append(profile_key)
        return {"ok": True}

    def update_social_presence(self, profile_key, payload):
        self._maybe_raise("update_social_presence")
        self.presence.append((profile_key, payload))
        return {"ok": True}

    def clear_social_presence(self, profile_key):
        self._maybe_raise("clear_social_presence")
        self.presence_cleared.append(profile_key)
        return {"ok": True}

    def search_social_profiles(self, q, limit, offset):
        self._maybe_raise("search_social_profiles")
        self.searches.append((q, limit, offset))
        # Honors the window like SIN does: a page slice, with the
        # total naming the pool's full result set for the query.
        return {"results": [dict(r) for r in self.results[offset:offset + limit]],
                "total": len(self.results),
                "limit": limit, "offset": offset}

    def get_social_profile(self, handle, as_profile_key=""):
        self._maybe_raise("get_social_profile")
        return {"id": "prof-2", "handle": handle, "display_name": "Bob"}

    def get_social_profile_by_code(self, code):
        self._maybe_raise("get_social_profile_by_code")
        return {"id": "prof-2", "handle": "bob", "friend_code": code}

    def list_social_friends(self, profile_key):
        self._maybe_raise("list_social_friends")
        self.friend_lists += 1
        if self.friends_result is not None:
            return self.friends_result
        return {"friends": [{"id": "prof-2", "handle": "bob"}],
                "incoming": [], "outgoing": []}

    def request_social_friend(self, profile_key, target_handle="", target_code=""):
        self._maybe_raise("request_social_friend")
        self.friend_requests.append((profile_key, target_handle, target_code))
        return {"ok": True, "status": "pending"}

    def respond_social_friend(self, profile_key, friendship_id, action):
        self._maybe_raise("respond_social_friend")
        self.friend_responses.append((profile_key, friendship_id, action))
        return {"ok": True}

    def remove_social_friend(self, profile_key, friendship_id):
        self._maybe_raise("remove_social_friend")
        self.friend_removals.append((profile_key, friendship_id))
        return {"ok": True}

    def block_social_profile(self, profile_key, target_handle):
        self._maybe_raise("block")
        self.blocks.append((profile_key, target_handle))
        return {"ok": True, "status": "blocked", "friendship_id": "f9"}

    def send_social_report(self, payload):
        self._maybe_raise("report")
        self.reports.append(payload)
        return {"ok": True}

    def send_social_message(self, payload):
        self._maybe_raise("send_social_message")
        self.messages_sent.append(payload)
        return {"ok": True, "id": payload.get("id"), "created_at": "2026-12-30T00:00:00Z"}

    def fetch_social_messages(self, profile_key, cursor=""):
        self._maybe_raise("fetch_social_messages")
        self.message_fetches.append((profile_key, cursor))
        return dict(self.messages_result)

    def ack_social_messages(self, profile_key, ids):
        self._maybe_raise("ack_social_messages")
        self.message_acks.append((profile_key, list(ids)))
        return {"ok": True, "acked": len(ids)}

    def get_social_baselines(self):
        self._maybe_raise("get_social_baselines")
        self.baselines_calls += 1
        return dict(BASELINES)


class FakeTimer:
    """threading.Timer stand-in: records instead of waiting, and
    fires only when the test says so (and only if not cancelled)."""

    def __init__(self, delay, fn, args):
        self.delay = delay
        self.fn = fn
        self.args = args
        self.started = False
        self.cancelled = False
        self.fired = False

    def start(self):
        self.started = True

    def cancel(self):
        self.cancelled = True

    def fire(self):
        if self.started and not self.cancelled and not self.fired:
            self.fired = True
            self.fn(*self.args)


class SocialCase(unittest.TestCase):
    """Fresh state dir + service with stub pool clients + Flask client.

    The service's social clock is pinned to a fake monotonic source
    the tests advance by hand (debounce / cache windows), and its
    timer factory to FakeTimer, so trailing flushes happen only when
    a test fires them."""

    pool_ids = ("sin",)

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.clients = {pid: FakePoolClient() for pid in self.pool_ids}
        self.service = self._make_service(self.clients)
        self.now = [1000.0]
        self.service.social_clock = lambda: self.now[0]
        self.timers: list[FakeTimer] = []

        def _timer_factory(delay, fn, args):
            timer = FakeTimer(delay, fn, args)
            self.timers.append(timer)
            return timer

        self.service.social_timer_factory = _timer_factory
        self.client = browser_client(create_app(self.service))
        self.raw_key = self.service.issue_local_api_key()
        self.auth = {"Authorization": f"Bearer {self.raw_key}"}

    def fire_timers(self):
        for timer in list(self.timers):
            timer.fire()

    def _make_service(self, clients):
        config = Config(state_dir=self.tmp.name, musicbrainz_min_interval_s=0.0, http_timeout_s=5)
        store = Store(self.tmp.name)
        store.settings["pools"] = [
            {"id": pid, "name": pid.upper(), "url": f"http://127.0.0.1/{pid}",
             "api_key": "pool-key", "role": "node", "enabled": True}
            for pid in clients
        ]
        store.save_settings()
        return NodeService(config, store=store, pool_clients=clients)


class TestLocalSocialAuth(SocialCase):
    def test_local_routes_require_the_local_key(self):
        c = self.client
        self.assertEqual(c.post("/local/social/profile", json=PROFILE_BODY).status_code, 401)
        self.assertEqual(c.post("/local/social/profile/reclaim",
                                json={"payload": {"x": 1}}).status_code, 401)
        self.assertEqual(c.post("/local/social/profile/rotate-code",
                                json={"profile_key": "pk-alice"}).status_code, 401)
        self.assertEqual(c.delete("/local/social/profile",
                                  json={"profile_key": "pk-alice"}).status_code, 401)
        self.assertEqual(c.post("/local/social/presence", json=PRESENCE).status_code, 401)
        self.assertEqual(c.delete("/local/social/presence",
                                  json={"profile_key": "pk-alice"}).status_code, 401)
        self.assertEqual(c.get("/local/social/search?q=a").status_code, 401)
        self.assertEqual(c.get("/local/social/profile/bob").status_code, 401)
        self.assertEqual(c.get("/local/social/profile/code/SS-AAAA-BBBB").status_code, 401)
        self.assertEqual(c.get("/local/social/friends?profile_key=pk-alice").status_code, 401)
        self.assertEqual(c.post("/local/social/friends/request",
                                json={"profile_key": "pk-alice",
                                      "target_handle": "bob"}).status_code, 401)
        self.assertEqual(c.post("/local/social/friends/respond",
                                json={"profile_key": "pk-alice", "friendship_id": "f1",
                                      "action": "accept"}).status_code, 401)
        self.assertEqual(c.post("/local/social/friends/remove",
                                json={"profile_key": "pk-alice",
                                      "friendship_id": "f1"}).status_code, 401)
        self.assertEqual(c.get("/local/social/baselines").status_code, 401)
        self.assertEqual(c.post("/local/social/messages",
                                json={"profile_key": "pk-alice"}).status_code, 401)
        self.assertEqual(c.get("/local/social/messages?profile_key=pk-alice").status_code, 401)
        self.assertEqual(c.post("/local/social/messages/ack",
                                json={"profile_key": "pk-alice", "ids": []}).status_code, 401)
        self.assertEqual(c.post("/local/social/friends/block",
                                json={"profile_key": "pk-alice",
                                      "target_handle": "bob"}).status_code, 401)
        self.assertEqual(c.post("/local/social/reports",
                                json={"kind": "profile", "handle": "bob"}).status_code, 401)
        self.assertEqual(
            c.post("/local/social/profile", json=PROFILE_BODY,
                   headers={"Authorization": "Bearer wrong"}).status_code, 401)
        fake = self.clients["sin"]
        self.assertEqual(fake.published, [])
        self.assertEqual(fake.presence, [])
        self.assertEqual(fake.friend_requests, [])
        self.assertEqual(fake.messages_sent, [])
        self.assertEqual(fake.message_acks, [])


class TestNoPoolConfigured(unittest.TestCase):
    def test_no_enabled_pool_errors_clearly_on_every_family(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = Config(state_dir=tmp, musicbrainz_min_interval_s=0.0, http_timeout_s=5)
            store = Store(tmp)
            store.settings["pools"] = []
            store.save_settings()
            service = NodeService(config, store=store)
            client = browser_client(create_app(service))
            auth = {"Authorization": f"Bearer {service.issue_local_api_key()}"}

            cases = [
                client.post("/local/social/profile", json=PROFILE_BODY, headers=auth),
                client.post("/local/social/profile/reclaim",
                            json={"payload": {"x": 1}}, headers=auth),
                client.post("/local/social/profile/rotate-code",
                            json={"profile_key": "pk-alice"}, headers=auth),
                client.delete("/local/social/profile",
                              json={"profile_key": "pk-alice"}, headers=auth),
                client.post("/local/social/presence", json=PRESENCE, headers=auth),
                client.delete("/local/social/presence",
                              json={"profile_key": "pk-alice"}, headers=auth),
                client.get("/local/social/search?q=a", headers=auth),
                client.get("/local/social/profile/bob", headers=auth),
                client.get("/local/social/profile/code/SS-AAAA-BBBB", headers=auth),
                client.get("/local/social/friends?profile_key=pk-alice", headers=auth),
                client.post("/local/social/friends/request",
                            json={"profile_key": "pk-alice", "target_handle": "bob"},
                            headers=auth),
                client.post("/local/social/friends/respond",
                            json={"profile_key": "pk-alice", "friendship_id": "f1",
                                  "action": "accept"}, headers=auth),
                client.post("/local/social/friends/remove",
                            json={"profile_key": "pk-alice", "friendship_id": "f1"},
                            headers=auth),
                client.get("/local/social/baselines", headers=auth),
                client.post("/local/social/messages",
                            json={"profile_key": "pk-alice", "id": "m1"}, headers=auth),
                client.get("/local/social/messages?profile_key=pk-alice", headers=auth),
                client.post("/local/social/messages/ack",
                            json={"profile_key": "pk-alice", "ids": ["m1"]}, headers=auth),
                client.post("/local/social/friends/block",
                            json={"profile_key": "pk-alice", "target_handle": "bob"},
                            headers=auth),
                client.post("/local/social/reports",
                            json={"kind": "profile", "handle": "bob"}, headers=auth),
            ]
            for res in cases:
                self.assertEqual(res.status_code, 400)
                body = res.get_json()
                self.assertFalse(body["ok"])
                self.assertEqual(body["error"], "no_pool_configured")


class TestSocialProfileRoutes(SocialCase):
    def test_publish_forwards_fields_without_the_profile_key(self):
        res = self.client.post("/local/social/profile", json=PROFILE_BODY, headers=self.auth)
        self.assertEqual(res.status_code, 200)
        body = res.get_json()
        self.assertTrue(body["ok"])
        self.assertEqual(body["pools"],
                         [{"pool": "sin", "ok": True, "error": None, "code": None}])
        # The pool's owner view (with the friend code) rides back.
        self.assertEqual(body["result"]["friend_code"], "SS-AAAA-BBBB")
        (key, payload), = self.clients["sin"].published
        self.assertEqual(key, "pk-alice")
        self.assertNotIn("profile_key", payload)
        self.assertEqual(payload["handle"], "alice")

    def test_publish_without_profile_key_is_a_clear_400(self):
        res = self.client.post("/local/social/profile", json={"handle": "alice"},
                               headers=self.auth)
        self.assertEqual(res.status_code, 400)
        self.assertEqual(res.get_json()["error"], "profile_key_required")

    def test_reclaim_forwards_the_signed_payload(self):
        signed = {"profile_id": "prof-1", "new_profile_key": "pk-alice",
                  "owner_public_key": "k", "signature": "s", "timestamp": 1, "nonce": "n"}
        res = self.client.post("/local/social/profile/reclaim",
                               json={"payload": signed}, headers=self.auth)
        self.assertEqual(res.status_code, 200)
        self.assertEqual(self.clients["sin"].reclaimed, [signed])

    def test_rotate_code_forwards_and_returns_the_new_code(self):
        res = self.client.post("/local/social/profile/rotate-code",
                               json={"profile_key": "pk-alice"}, headers=self.auth)
        self.assertEqual(res.status_code, 200)
        self.assertEqual(self.clients["sin"].rotated, ["pk-alice"])
        self.assertEqual(res.get_json()["result"]["friend_code"], "SS-CCCC-DDDD")

    def test_delete_profile_forwards(self):
        res = self.client.delete("/local/social/profile",
                                 json={"profile_key": "pk-alice"}, headers=self.auth)
        self.assertEqual(res.status_code, 200)
        self.assertEqual(self.clients["sin"].unpublished, ["pk-alice"])

    def test_delete_profile_pool_404_counts_as_success(self):
        self.clients["sin"].errors["unpublish_social_profile"] = PoolNotAvailable(
            "pool SIN has no social profile 'pk-alice'", status=404)
        res = self.client.delete("/local/social/profile",
                                 json={"profile_key": "pk-alice"}, headers=self.auth)
        self.assertEqual(res.status_code, 200)
        self.assertTrue(res.get_json()["ok"])

    def test_publish_coded_sin_error_surfaces_the_exact_code(self):
        # Fan-out write semantics mirror catalog publish: all pools
        # refusing is a 502 whose error is SIN's exact code.
        self.clients["sin"].errors["publish_social_profile"] = PoolError(
            "pool SIN social profile publish failed: HTTP 409 {'error': 'handle_taken'}",
            status=409, code="handle_taken")
        res = self.client.post("/local/social/profile", json=PROFILE_BODY, headers=self.auth)
        self.assertEqual(res.status_code, 502)
        body = res.get_json()
        self.assertFalse(body["ok"])
        self.assertEqual(body["error"], "handle_taken")

    def test_get_profile_and_by_code(self):
        res = self.client.get("/local/social/profile/bob?as_profile_key=pk-alice",
                              headers=self.auth)
        self.assertEqual(res.status_code, 200)
        self.assertEqual(res.get_json()["handle"], "bob")
        res = self.client.get("/local/social/profile/code/SS-XXXX-YYYY", headers=self.auth)
        self.assertEqual(res.status_code, 200)
        self.assertEqual(res.get_json()["friend_code"], "SS-XXXX-YYYY")

    def test_get_profile_not_found_is_404(self):
        self.clients["sin"].errors["get_social_profile"] = PoolNotAvailable(
            "pool SIN has no visible social profile '@ghost'", status=404)
        res = self.client.get("/local/social/profile/ghost", headers=self.auth)
        self.assertEqual(res.status_code, 404)
        self.assertEqual(res.get_json()["error"], "not_found")

    def test_get_profile_coded_sin_error_passes_through_with_its_status(self):
        self.clients["sin"].errors["get_social_profile"] = PoolError(
            "pool SIN social profile lookup failed: HTTP 403 {'error': 'blocked'}",
            status=403, code="blocked")
        res = self.client.get("/local/social/profile/bob", headers=self.auth)
        self.assertEqual(res.status_code, 403)
        self.assertEqual(res.get_json()["error"], "blocked")


class TestPresenceDebounce(SocialCase):
    def test_two_rapid_posts_make_one_pool_call_and_latest_wins(self):
        fake = self.clients["sin"]
        res = self.client.post("/local/social/presence", json=PRESENCE, headers=self.auth)
        self.assertEqual(res.status_code, 200)
        self.assertEqual(len(fake.presence), 1)

        newer = {**PRESENCE, "track_title": "Song Two"}
        res = self.client.post("/local/social/presence", json=newer, headers=self.auth)
        self.assertEqual(res.status_code, 200)
        self.assertTrue(res.get_json()["debounced"])
        self.assertEqual(len(fake.presence), 1)
        # The latest payload is remembered for the next allowed push.
        remembered = self.service._social_presence["pk-alice"]["payload"]
        self.assertEqual(remembered["track_title"], "Song Two")

    def test_post_after_the_window_pushes_again(self):
        fake = self.clients["sin"]
        self.client.post("/local/social/presence", json=PRESENCE, headers=self.auth)
        self.now[0] += 6.0
        res = self.client.post("/local/social/presence",
                               json={**PRESENCE, "track_title": "Song Two"},
                               headers=self.auth)
        self.assertEqual(res.status_code, 200)
        self.assertNotIn("debounced", res.get_json())
        self.assertEqual(len(fake.presence), 2)
        self.assertEqual(fake.presence[1][1]["track_title"], "Song Two")

    def test_delete_clears_immediately_and_drops_debounce_state(self):
        fake = self.clients["sin"]
        self.client.post("/local/social/presence", json=PRESENCE, headers=self.auth)
        res = self.client.delete("/local/social/presence",
                                 json={"profile_key": "pk-alice"}, headers=self.auth)
        self.assertEqual(res.status_code, 200)
        self.assertEqual(fake.presence_cleared, ["pk-alice"])
        self.assertNotIn("pk-alice", self.service._social_presence)
        # A post right after the clear is a real push, not a debounce.
        res = self.client.post("/local/social/presence", json=PRESENCE, headers=self.auth)
        self.assertEqual(res.status_code, 200)
        self.assertNotIn("debounced", res.get_json())
        self.assertEqual(len(fake.presence), 2)

    def test_presence_disabled_code_surfaces(self):
        self.clients["sin"].errors["update_social_presence"] = PoolError(
            "pool SIN social presence update failed: HTTP 409 {'error': 'presence_disabled'}",
            status=409, code="presence_disabled")
        res = self.client.post("/local/social/presence", json=PRESENCE, headers=self.auth)
        self.assertEqual(res.status_code, 502)
        self.assertEqual(res.get_json()["error"], "presence_disabled")
        # A refused push starts no debounce window: the next post retries.
        self.assertNotIn("pk-alice", self.service._social_presence)


class TestPresenceGate(SocialCase):
    """§3.3 on the node: presence is never transmitted when the
    profile state this node has seen says nobody may read it."""

    def publish(self, **overrides):
        body = {**PROFILE_BODY, **overrides}
        res = self.client.post("/local/social/profile", json=body, headers=self.auth)
        self.assertEqual(res.status_code, 200)
        return res

    def post_presence(self, **overrides):
        return self.client.post("/local/social/presence",
                                json={**PRESENCE, **overrides}, headers=self.auth)

    def test_show_now_playing_off_never_transmits(self):
        self.publish(show_now_playing=False)
        res = self.post_presence()
        self.assertEqual(res.status_code, 200)
        self.assertTrue(res.get_json()["gated"])
        self.assertEqual(self.clients["sin"].presence, [])

    def test_code_only_with_no_friends_never_transmits(self):
        fake = self.clients["sin"]
        fake.friends_result = {"friends": [], "incoming": [], "outgoing": []}
        self.publish(visibility="code_only")
        res = self.post_presence()
        self.assertEqual(res.status_code, 200)
        self.assertTrue(res.get_json()["gated"])
        self.assertEqual(fake.presence, [])
        # The node learned the friend count on demand to decide.
        self.assertEqual(fake.friend_lists, 1)

    def test_friends_only_with_an_accepted_friend_transmits(self):
        self.publish(visibility="friends_only")
        res = self.post_presence()
        self.assertEqual(res.status_code, 200)
        self.assertNotIn("gated", res.get_json())
        self.assertEqual(len(self.clients["sin"].presence), 1)

    def test_public_with_no_friends_transmits(self):
        self.clients["sin"].friends_result = {"friends": [], "incoming": [], "outgoing": []}
        self.publish(visibility="public")
        res = self.post_presence()
        self.assertEqual(res.status_code, 200)
        self.assertNotIn("gated", res.get_json())
        self.assertEqual(len(self.clients["sin"].presence), 1)

    def test_profile_the_node_never_saw_publish_passes_through(self):
        # No publish through this node (e.g. it restarted): the node
        # has no gate state, so SoulSync's gate and SIN's own
        # presence_disabled refusal are the backstops.
        res = self.post_presence()
        self.assertEqual(res.status_code, 200)
        self.assertNotIn("gated", res.get_json())
        self.assertEqual(len(self.clients["sin"].presence), 1)

    def test_toggling_off_retires_a_pending_payload(self):
        fake = self.clients["sin"]
        self.publish()
        self.post_presence()
        self.post_presence(track_title="Song Two")  # debounced, pending
        self.assertEqual(len(fake.presence), 1)
        self.publish(show_now_playing=False)
        self.now[0] += 6.0
        self.fire_timers()
        self.assertEqual(len(fake.presence), 1)  # never flushed

    def test_gate_close_clears_even_with_a_payload_pending(self):
        # The live row on the pool is the FIRST payload; a debounced
        # second payload waiting in the window must not mask that
        # something of ours is still live and needs clearing.
        fake = self.clients["sin"]
        self.publish(visibility="friends_only")
        self.post_presence()
        self.post_presence(track_title="Song Two")  # debounced, pending
        fake.friends_result = {"friends": [], "incoming": [], "outgoing": []}
        self.client.post("/local/social/friends/remove",
                         json={"profile_key": "pk-alice", "friendship_id": "f1"},
                         headers=self.auth)
        res = self.post_presence()
        self.assertTrue(res.get_json()["gated"])
        self.assertEqual(fake.presence_cleared, ["pk-alice"])
        # And the pending payload never flushes afterwards.
        self.now[0] += 6.0
        self.fire_timers()
        self.assertEqual(len(fake.presence), 1)

    def test_publish_tightening_visibility_clears_live_presence(self):
        fake = self.clients["sin"]
        fake.friends_result = {"friends": [], "incoming": [], "outgoing": []}
        self.publish(visibility="public")
        self.post_presence()
        self.assertEqual(len(fake.presence), 1)
        # No further presence call is needed: the publish itself is
        # where the node learns the gate closed.
        self.publish(visibility="code_only")
        self.assertEqual(fake.presence_cleared, ["pk-alice"])

    def test_friends_poll_that_learns_zero_clears_live_presence(self):
        fake = self.clients["sin"]
        self.publish(visibility="friends_only")
        self.post_presence()
        fake.friends_result = {"friends": [], "incoming": [], "outgoing": []}
        self.now[0] += 16.0  # let the friends cache expire
        res = self.client.get("/local/social/friends?profile_key=pk-alice",
                              headers=self.auth)
        self.assertEqual(res.status_code, 200)
        self.assertEqual(fake.presence_cleared, ["pk-alice"])

    def test_failed_clear_is_retried_on_the_next_trigger(self):
        fake = self.clients["sin"]
        fake.friends_result = {"friends": [], "incoming": [], "outgoing": []}
        self.publish(visibility="public")
        self.post_presence()
        fake.errors["clear_social_presence"] = PoolError(
            "pool SIN social presence clear failed: HTTP 503 {'error': 'unavailable'}",
            status=503, code="unavailable")
        self.publish(visibility="code_only")
        self.assertEqual(fake.presence_cleared, [])  # attempted, failed
        del fake.errors["clear_social_presence"]
        self.publish(visibility="code_only")
        self.assertEqual(fake.presence_cleared, ["pk-alice"])  # retried

    def test_reclaim_moves_the_gate_to_the_new_profile_key(self):
        fake = self.clients["sin"]
        self.publish(show_now_playing=False)  # pool names it prof-1
        signed = {"profile_id": "prof-1", "new_profile_key": "pk-alice2",
                  "owner_public_key": "k", "signature": "s", "timestamp": 1, "nonce": "n"}
        res = self.client.post("/local/social/profile/reclaim",
                               json={"payload": signed}, headers=self.auth)
        self.assertEqual(res.status_code, 200)
        res = self.client.post("/local/social/presence",
                               json={**PRESENCE, "profile_key": "pk-alice2"},
                               headers=self.auth)
        self.assertEqual(res.status_code, 200)
        self.assertTrue(res.get_json()["gated"])
        self.assertEqual(fake.presence, [])

    def test_gate_closing_clears_live_presence_exactly_once(self):
        fake = self.clients["sin"]
        self.publish(visibility="friends_only")
        self.post_presence()
        self.assertEqual(len(fake.presence), 1)
        # The only friend is removed; the next beat finds the gate
        # closed and clears what the node had put on the pool.
        fake.friends_result = {"friends": [], "incoming": [], "outgoing": []}
        self.client.post("/local/social/friends/remove",
                         json={"profile_key": "pk-alice", "friendship_id": "f1"},
                         headers=self.auth)
        res = self.post_presence()
        self.assertTrue(res.get_json()["gated"])
        self.assertEqual(fake.presence_cleared, ["pk-alice"])
        res = self.post_presence()
        self.assertTrue(res.get_json()["gated"])
        self.assertEqual(fake.presence_cleared, ["pk-alice"])  # still once


class TestPresenceTrailingFlush(SocialCase):
    """The debounce's remembered payload is flushed when the window
    closes — a final update inside the window is not lost."""

    def test_final_update_inside_the_window_is_flushed(self):
        fake = self.clients["sin"]
        self.client.post("/local/social/presence", json=PRESENCE, headers=self.auth)
        self.client.post("/local/social/presence",
                         json={**PRESENCE, "track_title": "Song Two"}, headers=self.auth)
        self.assertEqual(len(fake.presence), 1)
        self.now[0] += 6.0
        self.fire_timers()
        self.assertEqual(len(fake.presence), 2)
        self.assertEqual(fake.presence[1][1]["track_title"], "Song Two")
        # Nothing left pending: firing again sends nothing more.
        self.fire_timers()
        self.assertEqual(len(fake.presence), 2)

    def test_flush_waits_out_the_window(self):
        fake = self.clients["sin"]
        self.client.post("/local/social/presence", json=PRESENCE, headers=self.auth)
        self.client.post("/local/social/presence",
                         json={**PRESENCE, "track_title": "Song Two"}, headers=self.auth)
        self.fire_timers()  # fired early: the window has not closed
        self.assertEqual(len(fake.presence), 1)
        self.now[0] += 6.0
        self.fire_timers()
        self.assertEqual(len(fake.presence), 2)

    def test_clear_cancels_the_pending_flush(self):
        fake = self.clients["sin"]
        self.client.post("/local/social/presence", json=PRESENCE, headers=self.auth)
        self.client.post("/local/social/presence",
                         json={**PRESENCE, "track_title": "Song Two"}, headers=self.auth)
        self.client.delete("/local/social/presence",
                           json={"profile_key": "pk-alice"}, headers=self.auth)
        self.now[0] += 6.0
        self.fire_timers()
        self.assertEqual(len(fake.presence), 1)  # the clear stands

    def test_failed_flush_retries_one_window_later(self):
        fake = self.clients["sin"]
        self.client.post("/local/social/presence", json=PRESENCE, headers=self.auth)
        self.client.post("/local/social/presence",
                         json={**PRESENCE, "track_title": "Song Two"}, headers=self.auth)
        fake.errors["update_social_presence"] = PoolError(
            "pool SIN social presence update failed: HTTP 503 {'error': 'unavailable'}",
            status=503, code="unavailable")
        self.now[0] += 6.0
        self.fire_timers()
        self.assertEqual(len(fake.presence), 1)  # the flush failed
        del fake.errors["update_social_presence"]
        self.now[0] += 5.0
        self.fire_timers()
        self.assertEqual(len(fake.presence), 2)
        self.assertEqual(fake.presence[1][1]["track_title"], "Song Two")

    def test_flush_respects_a_gate_that_closed_meanwhile(self):
        fake = self.clients["sin"]
        fake.friends_result = {"friends": [], "incoming": [], "outgoing": []}
        self.client.post("/local/social/profile", json=PROFILE_BODY, headers=self.auth)
        self.client.post("/local/social/presence", json=PRESENCE, headers=self.auth)
        self.client.post("/local/social/presence",
                         json={**PRESENCE, "track_title": "Song Two"}, headers=self.auth)
        # The profile goes code_only with still zero friends: the
        # remembered payload must be dropped, not flushed.
        self.client.post("/local/social/profile",
                         json={**PROFILE_BODY, "visibility": "code_only"},
                         headers=self.auth)
        self.now[0] += 6.0
        self.fire_timers()
        self.assertEqual(len(fake.presence), 1)


class TestSocialWriteOutcomeCodes(SocialCase):
    pool_ids = ("sin", "other")

    def test_partial_success_keeps_the_refusing_pools_code(self):
        self.clients["other"].errors["update_social_presence"] = PoolError(
            "pool OTHER social presence update failed: HTTP 409 "
            "{'error': 'presence_disabled'}",
            status=409, code="presence_disabled")
        res = self.client.post("/local/social/presence", json=PRESENCE, headers=self.auth)
        self.assertEqual(res.status_code, 200)
        body = res.get_json()
        self.assertTrue(body["ok"])
        outcomes = {entry["pool"]: entry for entry in body["pools"]}
        self.assertEqual(outcomes["sin"],
                         {"pool": "sin", "ok": True, "error": None, "code": None})
        self.assertFalse(outcomes["other"]["ok"])
        self.assertEqual(outcomes["other"]["code"], "presence_disabled")

    def test_pool_not_available_outcome_carries_a_null_code(self):
        self.clients["other"].errors["publish_social_profile"] = PoolNotAvailable(
            "pool OTHER has no social profiles yet", status=404)
        res = self.client.post("/local/social/profile", json=PROFILE_BODY,
                               headers=self.auth)
        self.assertEqual(res.status_code, 200)
        outcomes = {entry["pool"]: entry for entry in res.get_json()["pools"]}
        self.assertEqual(outcomes["other"],
                         {"pool": "other", "ok": False,
                          "error": "pool OTHER has no social profiles yet",
                          "code": None})


class TestFriendsCache(SocialCase):
    def test_second_get_within_15s_hits_the_cache(self):
        fake = self.clients["sin"]
        res = self.client.get("/local/social/friends?profile_key=pk-alice", headers=self.auth)
        self.assertEqual(res.status_code, 200)
        self.assertEqual(res.get_json()["friends"][0]["handle"], "bob")
        res = self.client.get("/local/social/friends?profile_key=pk-alice", headers=self.auth)
        self.assertEqual(res.status_code, 200)
        self.assertEqual(fake.friend_lists, 1)

    def test_get_after_the_window_refetches(self):
        fake = self.clients["sin"]
        self.client.get("/local/social/friends?profile_key=pk-alice", headers=self.auth)
        self.now[0] += 16.0
        self.client.get("/local/social/friends?profile_key=pk-alice", headers=self.auth)
        self.assertEqual(fake.friend_lists, 2)

    def test_any_friend_mutation_invalidates_the_cache(self):
        fake = self.clients["sin"]
        self.client.get("/local/social/friends?profile_key=pk-alice", headers=self.auth)
        self.assertEqual(fake.friend_lists, 1)

        res = self.client.post("/local/social/friends/request",
                               json={"profile_key": "pk-alice", "target_handle": "bob"},
                               headers=self.auth)
        self.assertEqual(res.status_code, 200)
        self.assertEqual(fake.friend_requests, [("pk-alice", "bob", "")])
        self.client.get("/local/social/friends?profile_key=pk-alice", headers=self.auth)
        self.assertEqual(fake.friend_lists, 2)

        res = self.client.post("/local/social/friends/respond",
                               json={"profile_key": "pk-alice", "friendship_id": "f1",
                                     "action": "accept"}, headers=self.auth)
        self.assertEqual(res.status_code, 200)
        self.assertEqual(fake.friend_responses, [("pk-alice", "f1", "accept")])
        self.client.get("/local/social/friends?profile_key=pk-alice", headers=self.auth)
        self.assertEqual(fake.friend_lists, 3)

        res = self.client.post("/local/social/friends/remove",
                               json={"profile_key": "pk-alice", "friendship_id": "f1"},
                               headers=self.auth)
        self.assertEqual(res.status_code, 200)
        self.assertEqual(fake.friend_removals, [("pk-alice", "f1")])
        self.client.get("/local/social/friends?profile_key=pk-alice", headers=self.auth)
        self.assertEqual(fake.friend_lists, 4)

    def test_profile_delete_invalidates_the_cache(self):
        fake = self.clients["sin"]
        self.client.get("/local/social/friends?profile_key=pk-alice", headers=self.auth)
        self.client.delete("/local/social/profile",
                           json={"profile_key": "pk-alice"}, headers=self.auth)
        self.client.get("/local/social/friends?profile_key=pk-alice", headers=self.auth)
        self.assertEqual(fake.friend_lists, 2)


class TestBaselinesCache(SocialCase):
    def test_two_gets_make_one_pool_call_then_refetch_after_an_hour(self):
        fake = self.clients["sin"]
        res = self.client.get("/local/social/baselines", headers=self.auth)
        self.assertEqual(res.status_code, 200)
        self.assertEqual(res.get_json()["genre_shares"], {"shoegaze": 0.014})
        res = self.client.get("/local/social/baselines", headers=self.auth)
        self.assertEqual(res.status_code, 200)
        self.assertEqual(fake.baselines_calls, 1)
        self.now[0] += 3601.0
        self.client.get("/local/social/baselines", headers=self.auth)
        self.assertEqual(fake.baselines_calls, 2)


class TestSocialSearchMerge(SocialCase):
    pool_ids = ("sin", "other")

    def test_search_merges_pools_and_dedupes_by_profile_id(self):
        self.clients["sin"].results = [
            {"id": "prof-2", "handle": "bob", "display_name": "Bob"},
            {"id": "prof-3", "handle": "carol", "display_name": "Carol"},
        ]
        self.clients["other"].results = [
            {"id": "prof-2", "handle": "bob", "display_name": "Bob (copy)"},
            {"id": "prof-4", "handle": "dan", "display_name": "Dan"},
        ]
        res = self.client.get("/local/social/search?q=o&limit=20&offset=0", headers=self.auth)
        self.assertEqual(res.status_code, 200)
        body = res.get_json()
        self.assertEqual([r["handle"] for r in body["results"]], ["bob", "carol", "dan"])
        self.assertEqual(body["results"][0]["display_name"], "Bob")
        self.assertEqual(body["total"], 3)
        self.assertEqual(self.clients["sin"].searches, [("o", 50, 0)])
        self.assertEqual(self.clients["other"].searches, [("o", 50, 0)])

    def _seed_two_pools(self):
        self.clients["sin"].results = [
            {"id": "prof-2", "handle": "bob", "display_name": "Bob"},
            {"id": "prof-3", "handle": "carol", "display_name": "Carol"},
        ]
        self.clients["other"].results = [
            {"id": "prof-2", "handle": "bob", "display_name": "Bob (copy)"},
            {"id": "prof-4", "handle": "dan", "display_name": "Dan"},
        ]

    def test_search_page_never_exceeds_the_limit(self):
        self._seed_two_pools()
        res = self.client.get("/local/social/search?q=o&limit=1&offset=0", headers=self.auth)
        self.assertEqual(res.status_code, 200)
        body = res.get_json()
        self.assertEqual([r["handle"] for r in body["results"]], ["bob"])
        # The duplicate bob is counted once in the total, not twice.
        self.assertEqual(body["total"], 3)
        self.assertEqual(self.clients["sin"].searches, [("o", 50, 0)])
        self.assertEqual(self.clients["other"].searches, [("o", 50, 0)])

    def test_search_offset_pages_into_the_merged_list(self):
        self._seed_two_pools()
        res = self.client.get("/local/social/search?q=o&limit=1&offset=1", headers=self.auth)
        self.assertEqual(res.status_code, 200)
        body = res.get_json()
        self.assertEqual([r["handle"] for r in body["results"]], ["carol"])
        self.assertEqual(body["total"], 3)
        # Each pool is paged from the start until its total is held.
        self.assertEqual(self.clients["sin"].searches, [("o", 50, 0)])
        self.assertEqual(self.clients["other"].searches, [("o", 50, 0)])

    def test_search_total_counts_each_profile_once_across_orderings(self):
        # The same profiles in a different order per pool: a
        # duplicate whose twin sits beyond a small window must
        # still be counted once, because the node fetches whole
        # result sets before merging.
        self.clients["sin"].results = [
            {"id": "prof-2", "handle": "bob", "display_name": "Bob"},
            {"id": "prof-3", "handle": "carol", "display_name": "Carol"},
        ]
        self.clients["other"].results = [
            {"id": "prof-4", "handle": "zoe", "display_name": "Zoe"},
            {"id": "prof-3", "handle": "carol", "display_name": "Carol"},
            {"id": "prof-2", "handle": "bob", "display_name": "Bob (copy)"},
        ]
        res = self.client.get("/local/social/search?q=o&limit=2&offset=0", headers=self.auth)
        self.assertEqual(res.status_code, 200)
        body = res.get_json()
        self.assertEqual([r["handle"] for r in body["results"]], ["bob", "carol"])
        self.assertEqual(body["total"], 3)

    def test_search_limit_zero_still_reports_the_true_total(self):
        self._seed_two_pools()
        res = self.client.get("/local/social/search?q=o&limit=0&offset=0", headers=self.auth)
        self.assertEqual(res.status_code, 200)
        body = res.get_json()
        self.assertEqual(body["results"], [])
        self.assertEqual(body["total"], 3)

    def test_search_beyond_the_paging_cap_is_flagged_truncated(self):
        # SIN caps offsets at 1000: a pool reporting 1500 matches
        # can only hand over 1050. The response must say so, not
        # present the floor as the whole count.
        self.clients["sin"].results = [
            {"id": f"prof-{i}", "handle": f"user{i}"} for i in range(1500)
        ]
        self.clients["other"].results = []
        res = self.client.get("/local/social/search?q=o&limit=5&offset=0", headers=self.auth)
        self.assertEqual(res.status_code, 200)
        body = res.get_json()
        self.assertTrue(body["truncated"])
        self.assertEqual(body["total"], 1050)
        self.assertEqual(len(body["results"]), 5)


class TestSocialSearchMalformed(SocialCase):
    def test_non_object_pool_body_is_a_pool_error_not_a_crash(self):
        self.clients["sin"].search_social_profiles = lambda q, limit, offset: None
        res = self.client.get("/local/social/search?q=o", headers=self.auth)
        self.assertEqual(res.status_code, 502)
        self.assertFalse(res.get_json()["ok"])

    def test_non_numeric_pool_total_is_a_pool_error_not_a_crash(self):
        self.clients["sin"].search_social_profiles = (
            lambda q, limit, offset: {"results": [], "total": "many"})
        res = self.client.get("/local/social/search?q=o", headers=self.auth)
        self.assertEqual(res.status_code, 502)
        self.assertFalse(res.get_json()["ok"])


class StubResponse:
    def __init__(self, status_code, body):
        self.status_code = status_code
        self._body = body

    def json(self):
        return self._body


class StubSession:
    """requests.Session stand-in: records calls, answers by path."""

    def __init__(self, responses):
        self.responses = responses  # {(method, path-prefix): (status, body)}
        self.calls: list[tuple] = []

    def request(self, method, url, data=None, headers=None, timeout=None):
        self.calls.append((method, url, data, headers))
        for (m, prefix), (status, body) in self.responses.items():
            if method == m and prefix in url:
                return StubResponse(status, body)
        return StubResponse(404, {"error": "not_found"})


MESSAGE_BODY = {
    "profile_key": "pk-alice",
    "recipient_profile_id": "prof-2",
    "id": "0f8fad5b-d9cb-469f-a165-70867728950e",
    "ciphertext": "c2VhbGVkLWJveA==",
    "nonce": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
    "timestamp": 1798000000,
    "nonce_token": "soulsync-msg-0001",
}


class TestLocalSocialMessages(SocialCase):
    def test_send_forwards_the_envelope_untouched(self):
        res = self.client.post("/local/social/messages", json=MESSAGE_BODY,
                               headers=self.auth)
        self.assertEqual(res.status_code, 200)
        body = res.get_json()
        self.assertTrue(body["ok"])
        self.assertEqual(body["result"]["id"], MESSAGE_BODY["id"])
        fake = self.clients["sin"]
        # The node forwards the envelope exactly as SoulSync built it:
        # it does not parse, re-encode or add to the sealed box.
        self.assertEqual(fake.messages_sent, [MESSAGE_BODY])

    def test_send_requires_a_profile_key(self):
        res = self.client.post("/local/social/messages",
                               json={"ciphertext": "AAAA"}, headers=self.auth)
        self.assertEqual(res.status_code, 400)
        self.assertEqual(res.get_json()["error"], "profile_key_required")
        self.assertEqual(self.clients["sin"].messages_sent, [])

    def test_send_surfaces_the_pool_refusal_code(self):
        # House write semantics (see TestSocialWriteOutcomeCodes): when
        # every pool refuses, the local route answers 502 and the
        # pool's machine-readable code rides as the error string.
        fake = self.clients["sin"]
        fake.errors["send_social_message"] = PoolError(
            "pool refused", status=403, code="not_friends")
        res = self.client.post("/local/social/messages", json=MESSAGE_BODY,
                               headers=self.auth)
        self.assertEqual(res.status_code, 502)
        body = res.get_json()
        self.assertFalse(body["ok"])
        self.assertEqual(body["error"], "not_friends")

    def test_send_surfaces_queue_full(self):
        fake = self.clients["sin"]
        fake.errors["send_social_message"] = PoolError(
            "pool refused", status=429, code="queue_full")
        res = self.client.post("/local/social/messages", json=MESSAGE_BODY,
                               headers=self.auth)
        self.assertEqual(res.status_code, 502)
        self.assertEqual(res.get_json()["error"], "queue_full")

    def test_fetch_returns_the_page_and_passes_the_cursor(self):
        fake = self.clients["sin"]
        fake.messages_result = {
            "messages": [{"id": "m1", "sender_profile_id": "prof-2",
                          "ciphertext": "AAAA", "nonce": "BBBB",
                          "size_bytes": 3, "created_at": "2026-12-30T00:00:00Z"}],
            "next_cursor": "100",
        }
        res = self.client.get("/local/social/messages?profile_key=pk-alice",
                              headers=self.auth)
        self.assertEqual(res.status_code, 200)
        body = res.get_json()
        self.assertEqual(len(body["messages"]), 1)
        self.assertEqual(body["next_cursor"], "100")
        self.assertEqual(fake.message_fetches, [("pk-alice", "")])
        res2 = self.client.get(
            "/local/social/messages?profile_key=pk-alice&cursor=100",
            headers=self.auth)
        self.assertEqual(res2.status_code, 200)
        self.assertEqual(fake.message_fetches[-1], ("pk-alice", "100"))

    def test_fetch_requires_a_profile_key(self):
        res = self.client.get("/local/social/messages", headers=self.auth)
        self.assertEqual(res.status_code, 400)
        self.assertEqual(res.get_json()["error"], "profile_key_required")

    def test_ack_forwards_ids_and_reports_the_count(self):
        res = self.client.post("/local/social/messages/ack",
                               json={"profile_key": "pk-alice",
                                     "ids": ["m1", "m2"]},
                               headers=self.auth)
        self.assertEqual(res.status_code, 200)
        body = res.get_json()
        self.assertTrue(body["ok"])
        self.assertEqual(body["result"]["acked"], 2)
        self.assertEqual(self.clients["sin"].message_acks,
                         [("pk-alice", ["m1", "m2"])])

    def test_ack_requires_a_profile_key(self):
        res = self.client.post("/local/social/messages/ack",
                               json={"ids": ["m1"]}, headers=self.auth)
        self.assertEqual(res.status_code, 400)
        self.assertEqual(res.get_json()["error"], "profile_key_required")
        self.assertEqual(self.clients["sin"].message_acks, [])


class TestBlockAndReport(SocialCase):
    REPORT = {"kind": "messages", "reason": "harassment", "profile_key": "pk-alice", "handle": "bob",
              "messages": [{"mine": False, "text": "go away", "sent_at": "2026-12-30T10:00:00Z"}]}

    def test_a_block_goes_out_and_the_friend_list_is_read_again(self):
        self.client.get("/local/social/friends?profile_key=pk-alice", headers=self.auth)
        res = self.client.post("/local/social/friends/block", headers=self.auth,
                               json={"profile_key": "pk-alice", "target_handle": "bob"})
        self.assertEqual(res.status_code, 200)
        self.assertEqual(self.clients["sin"].blocks, [("pk-alice", "bob")])
        self.assertEqual(self.service._social_friends_cache, {})

    def test_a_block_needs_both_ends(self):
        for body, code in (({"target_handle": "bob"}, "profile_key_required"),
                           ({"profile_key": "pk-alice"}, "target_handle_required")):
            res = self.client.post("/local/social/friends/block", headers=self.auth, json=body)
            self.assertEqual((res.status_code, res.get_json()["error"]), (400, code))
        self.assertEqual(self.clients["sin"].blocks, [])

    def test_a_report_is_forwarded_untouched(self):
        res = self.client.post("/local/social/reports", headers=self.auth, json=self.REPORT)
        self.assertEqual(res.status_code, 200)
        self.assertEqual(self.clients["sin"].reports, [self.REPORT])

    def test_a_report_without_a_kind_goes_nowhere(self):
        res = self.client.post("/local/social/reports", headers=self.auth, json={"handle": "bob"})
        self.assertEqual((res.status_code, res.get_json()["error"]), (400, "kind_required"))
        self.assertEqual(self.clients["sin"].reports, [])


class TestPoolClientSocial(unittest.TestCase):
    def _client(self, session) -> PoolClient:
        return PoolClient(
            {"id": "sin", "name": "SIN", "url": "http://127.0.0.1:9999",
             "api_key": "pool-key", "role": "node"},
            session=session,
        )

    def test_social_operations_are_node_operations(self):
        for op in ("publish_social_profile", "rotate_social_friend_code",
                   "unpublish_social_profile", "reclaim_social_profile",
                   "update_social_presence", "clear_social_presence",
                   "search_social_profiles", "get_social_profile",
                   "get_social_profile_by_code", "list_social_friends",
                   "request_social_friend", "respond_social_friend",
                   "remove_social_friend", "get_social_baselines",
                   "send_social_message", "fetch_social_messages",
                   "ack_social_messages", "block_social_profile",
                   "send_social_report"):
            self.assertIn(op, NODE_OPERATIONS)

    def test_block_and_report_post_to_their_paths(self):
        session = StubSession({
            ("POST", "/v1/social/friends/block"): (201, {"ok": True, "friendship_id": "f1"}),
            ("POST", "/v1/social/reports"): (201, {"ok": True}),
        })
        client = self._client(session)
        self.assertEqual(client.block_social_profile("pk", "bob")["friendship_id"], "f1")
        client.send_social_report({"kind": "profile", "reason": "spam", "handle": "bob"})
        self.assertEqual(json.loads(session.calls[0][2]), {"profile_key": "pk", "target_handle": "bob"})
        self.assertEqual(json.loads(session.calls[1][2]), {"kind": "profile", "reason": "spam", "handle": "bob"})

    def test_a_pool_without_the_routes_is_told_apart_from_a_person_who_is_gone(self):
        for answer, code in (("404 Not Found", "not_supported"), ({"error": "not_found"}, "not_found")):
            client = self._client(StubSession({
                ("POST", "/v1/social/friends/block"): (404, answer),
                ("POST", "/v1/social/reports"): (404, answer),
            }))
            for call in (lambda: client.block_social_profile("pk", "bob"),
                         lambda: client.send_social_report({"kind": "profile"})):
                with self.assertRaises(PoolError) as ctx:
                    call()
                self.assertEqual(ctx.exception.code, code)

    def test_message_send_posts_the_envelope_verbatim(self):
        session = StubSession({("POST", "/v1/social/messages"): (201, {"ok": True, "id": "m1"})})
        client = self._client(session)
        out = client.send_social_message(MESSAGE_BODY)
        self.assertEqual(out["id"], "m1")
        method, url, data, _headers = session.calls[0]
        self.assertEqual(method, "POST")
        self.assertTrue(url.endswith("/v1/social/messages"))
        self.assertEqual(json.loads(data), MESSAGE_BODY)

    def test_message_send_refusal_keeps_the_sin_code(self):
        session = StubSession({("POST", "/v1/social/messages"): (403, {"error": "not_friends"})})
        client = self._client(session)
        with self.assertRaises(PoolError) as ctx:
            client.send_social_message(MESSAGE_BODY)
        self.assertEqual(ctx.exception.status, 403)
        self.assertEqual(ctx.exception.code, "not_friends")

    def test_message_fetch_gets_the_profile_page(self):
        session = StubSession({("GET", "/v1/social/messages"): (
            200, {"messages": [{"id": "m1"}], "next_cursor": "100"})})
        client = self._client(session)
        out = client.fetch_social_messages("pk-alice", "50")
        self.assertEqual(out["messages"], [{"id": "m1"}])
        self.assertEqual(out["next_cursor"], "100")
        method, url, _data, _headers = session.calls[0]
        self.assertEqual(method, "GET")
        self.assertIn("/v1/social/messages?", url)
        self.assertIn("profile_key=pk-alice", url)
        self.assertIn("cursor=50", url)

    def test_message_fetch_404_is_pool_not_available(self):
        session = StubSession({("GET", "/v1/social/messages"): (404, {"error": "not_found"})})
        client = self._client(session)
        with self.assertRaises(PoolNotAvailable):
            client.fetch_social_messages("pk-gone")

    def test_message_ack_posts_the_ids(self):
        session = StubSession({("POST", "/v1/social/messages/ack"): (200, {"ok": True, "acked": 2})})
        client = self._client(session)
        out = client.ack_social_messages("pk-alice", ["m1", "m2"])
        self.assertEqual(out["acked"], 2)
        method, url, data, _headers = session.calls[0]
        self.assertEqual(method, "POST")
        self.assertTrue(url.endswith("/v1/social/messages/ack"))
        self.assertEqual(json.loads(data), {"profile_key": "pk-alice", "ids": ["m1", "m2"]})

    def test_publish_puts_the_payload_to_the_profile_path(self):
        session = StubSession({("PUT", "/v1/social/profiles/"): (201, {"id": "prof-1"})})
        client = self._client(session)
        payload = {"handle": "alice", "display_name": "Alice"}
        out = client.publish_social_profile("pk-alice", payload)
        self.assertEqual(out, {"id": "prof-1"})
        method, url, data, _headers = session.calls[0]
        self.assertEqual(method, "PUT")
        self.assertTrue(url.endswith("/v1/social/profiles/pk-alice"))
        self.assertEqual(json.loads(data), payload)

    def test_rotate_code_posts_to_the_rotate_path(self):
        session = StubSession({("POST", "/rotate-code"): (200, {"friend_code": "SS-1"})})
        client = self._client(session)
        out = client.rotate_social_friend_code("pk-alice")
        self.assertEqual(out, {"friend_code": "SS-1"})
        method, url, _data, _headers = session.calls[0]
        self.assertEqual(method, "POST")
        self.assertTrue(url.endswith("/v1/social/profiles/pk-alice/rotate-code"))

    def test_unpublish_deletes_and_404_is_pool_not_available(self):
        session = StubSession({("DELETE", "/v1/social/profiles/"): (404, {"error": "not_found"})})
        client = self._client(session)
        with self.assertRaises(PoolNotAvailable):
            client.unpublish_social_profile("gone")
        method, url, _data, _headers = session.calls[0]
        self.assertEqual(method, "DELETE")
        self.assertTrue(url.endswith("/v1/social/profiles/gone"))

    def test_reclaim_posts_to_the_reclaim_path(self):
        session = StubSession({("POST", "/v1/social/profiles/reclaim"): (200, {"id": "prof-1"})})
        client = self._client(session)
        payload = {"profile_id": "prof-1", "signature": "s"}
        out = client.reclaim_social_profile(payload)
        self.assertEqual(out, {"id": "prof-1"})
        method, url, data, _headers = session.calls[0]
        self.assertEqual(method, "POST")
        self.assertTrue(url.endswith("/v1/social/profiles/reclaim"))
        self.assertEqual(json.loads(data), payload)

    def test_presence_put_and_delete(self):
        session = StubSession({
            ("PUT", "/presence"): (200, {"ok": True}),
            ("DELETE", "/presence"): (200, {"ok": True}),
        })
        client = self._client(session)
        client.update_social_presence("pk-alice", {"track_title": "Song One"})
        method, url, data, _headers = session.calls[0]
        self.assertEqual(method, "PUT")
        self.assertTrue(url.endswith("/v1/social/profiles/pk-alice/presence"))
        self.assertEqual(json.loads(data), {"track_title": "Song One"})
        client.clear_social_presence("pk-alice")
        method, url, _data, _headers = session.calls[1]
        self.assertEqual(method, "DELETE")
        self.assertTrue(url.endswith("/v1/social/profiles/pk-alice/presence"))

    def test_presence_disabled_raises_pool_error_with_the_sin_code(self):
        session = StubSession({("PUT", "/presence"): (409, {"error": "presence_disabled"})})
        client = self._client(session)
        with self.assertRaises(PoolError) as ctx:
            client.update_social_presence("pk-alice", {"track_title": "Song One"})
        self.assertEqual(ctx.exception.status, 409)
        self.assertEqual(ctx.exception.code, "presence_disabled")

    def test_search_gets_with_query_params(self):
        body = {"results": [{"id": "prof-2"}], "total": 1, "limit": 5, "offset": 2}
        session = StubSession({("GET", "/v1/social/search"): (200, body)})
        client = self._client(session)
        out = client.search_social_profiles("ali", limit=5, offset=2)
        self.assertEqual(out["total"], 1)
        self.assertEqual(out["results"], [{"id": "prof-2"}])
        method, url, _data, _headers = session.calls[0]
        self.assertEqual(method, "GET")
        self.assertIn("/v1/social/search?", url)
        self.assertIn("q=ali", url)
        self.assertIn("limit=5", url)
        self.assertIn("offset=2", url)

    def test_get_profile_by_handle_forwards_the_viewer_key(self):
        session = StubSession({("GET", "/v1/social/profiles/by-handle/"): (200, {"id": "prof-2"})})
        client = self._client(session)
        out = client.get_social_profile("bob", as_profile_key="pk-alice")
        self.assertEqual(out, {"id": "prof-2"})
        _method, url, _data, _headers = session.calls[0]
        self.assertIn("/v1/social/profiles/by-handle/bob", url)
        self.assertIn("as_profile_key=pk-alice", url)

    def test_get_profile_by_code_and_404(self):
        session = StubSession({("GET", "/v1/social/profiles/by-code/"): (200, {"id": "prof-2"})})
        client = self._client(session)
        self.assertEqual(client.get_social_profile_by_code("SS-AAAA-BBBB"), {"id": "prof-2"})
        _method, url, _data, _headers = session.calls[0]
        self.assertTrue(url.endswith("/v1/social/profiles/by-code/SS-AAAA-BBBB"))

        session = StubSession({("GET", "/v1/social/profiles/by-code/"): (404, {"error": "not_found"})})
        client = self._client(session)
        with self.assertRaises(PoolNotAvailable):
            client.get_social_profile_by_code("SS-NOPE-NOPE")

    def test_friends_list_request_respond_remove_shapes(self):
        session = StubSession({
            ("GET", "/v1/social/friends"): (200, {"friends": [], "incoming": [], "outgoing": []}),
            ("POST", "/v1/social/friends/request"): (200, {"ok": True}),
            ("POST", "/v1/social/friends/respond"): (200, {"ok": True}),
            ("DELETE", "/v1/social/friends/"): (200, {"ok": True}),
        })
        client = self._client(session)
        out = client.list_social_friends("pk-alice")
        self.assertEqual(out["friends"], [])
        method, url, _data, _headers = session.calls[0]
        self.assertEqual(method, "GET")
        self.assertIn("profile_key=pk-alice", url)

        client.request_social_friend("pk-alice", target_handle="bob")
        method, url, data, _headers = session.calls[1]
        self.assertEqual(method, "POST")
        self.assertTrue(url.endswith("/v1/social/friends/request"))
        self.assertEqual(json.loads(data),
                         {"profile_key": "pk-alice", "target_handle": "bob"})

        client.respond_social_friend("pk-alice", "f1", "accept")
        method, url, data, _headers = session.calls[2]
        self.assertEqual(method, "POST")
        self.assertTrue(url.endswith("/v1/social/friends/respond"))
        self.assertEqual(json.loads(data), {"profile_key": "pk-alice",
                                            "friendship_id": "f1", "action": "accept"})

        client.remove_social_friend("pk-alice", "f1")
        method, url, _data, _headers = session.calls[3]
        self.assertEqual(method, "DELETE")
        self.assertIn("/v1/social/friends/f1", url)
        self.assertIn("profile_key=pk-alice", url)

    def test_baselines_get(self):
        session = StubSession({("GET", "/v1/social/baselines"): (200, BASELINES)})
        client = self._client(session)
        self.assertEqual(client.get_social_baselines(), BASELINES)
        method, url, _data, _headers = session.calls[0]
        self.assertEqual(method, "GET")
        self.assertTrue(url.endswith("/v1/social/baselines"))

    def test_social_reads_send_the_pool_key_for_legacy_pools(self):
        # Same regression class as catalog search: a legacy pool (no
        # signing identity) must still carry the key header.
        session = StubSession({("GET", "/v1/social/baselines"): (200, BASELINES)})
        client = self._client(session)
        client.get_social_baselines()
        _method, _url, _data, headers = session.calls[0]
        self.assertEqual((headers or {}).get("X-SIN-Key"), "pool-key")


if __name__ == "__main__":
    unittest.main()
