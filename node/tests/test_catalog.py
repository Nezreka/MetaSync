"""Node catalog tests — playlist sharing phase 3.

The local /local/catalog/* routes (local-key gated, called by
SoulSync) fan out to every enabled pool through PoolClient, and the
PoolClient catalog methods hit the SIN catalog endpoints. Pool
clients are stubbed at the service's pool_clients override point and
at the requests-session seam, in the style of tests/mocks.py.
Run with: python -m pytest tests/test_catalog.py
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

ENTRY = {
    "entry_key": "road-trip",
    "name": "Road Trip Anthems",
    "description": "Songs for the highway",
    "owner_name": "Alice",
    "server_name": "Alice's Server",
    "mode": "mirror",
    "share_url": "https://music.example.com/share/abc123",
    "tracks": [{"title": "Highway Song", "artist": "The Wanderers"}],
}


def catalog_result(entry_key: str, share_url: str, name: str = "List",
                   fingerprint: str = "fp-default") -> dict:
    return {
        "id": f"id-{entry_key}",
        "entry_key": entry_key,
        "name": name,
        "owner_name": "Alice",
        "mode": "mirror",
        "track_count": 0,
        "share_url": share_url,
        "publisher_fingerprint": fingerprint,
        "tracks": [],
    }


class FakePoolClient:
    """Stands in for PoolClient at the service's override point."""

    def __init__(self, results=None, publish_error=None, unpublish_error=None):
        self.results = results or []
        self.publish_error = publish_error
        self.unpublish_error = unpublish_error
        self.published: list[dict] = []
        self.unpublished: list[str] = []
        self.searches: list[tuple] = []

    def publish_catalog_entry(self, entry):
        if self.publish_error is not None:
            raise self.publish_error
        self.published.append(entry)
        return {"entry_key": entry.get("entry_key")}

    def unpublish_catalog_entry(self, entry_key):
        if self.unpublish_error is not None:
            raise self.unpublish_error
        self.unpublished.append(entry_key)
        return {"ok": True}

    def search_catalog(self, q, limit, offset, genre="", tag=""):
        self.searches.append((q, limit, offset, genre, tag))
        return {"results": list(self.results), "total": len(self.results)}


class CatalogCase(unittest.TestCase):
    """Fresh state dir + service with stub pool clients + Flask client."""

    pool_ids = ("sin",)

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.clients = {pid: FakePoolClient() for pid in self.pool_ids}
        self.service = self._make_service(self.clients)
        self.client = browser_client(create_app(self.service))
        self.raw_key = self.service.issue_local_api_key()
        self.auth = {"Authorization": f"Bearer {self.raw_key}"}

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


class TestLocalCatalogRoutes(CatalogCase):
    def test_local_routes_require_the_local_key(self):
        self.assertEqual(
            self.client.post("/local/catalog/publish", json=ENTRY).status_code, 401)
        self.assertEqual(
            self.client.post("/local/catalog/unpublish",
                             json={"entry_key": "road-trip"}).status_code, 401)
        self.assertEqual(self.client.get("/local/catalog/search").status_code, 401)
        self.assertEqual(
            self.client.post("/local/catalog/publish", json=ENTRY,
                             headers={"Authorization": "Bearer wrong"}).status_code, 401)
        self.assertEqual(self.clients["sin"].published, [])

    def test_publish_forwards_the_entry_to_the_pool_client(self):
        res = self.client.post("/local/catalog/publish", json=ENTRY, headers=self.auth)
        self.assertEqual(res.status_code, 200)
        body = res.get_json()
        self.assertTrue(body["ok"])
        self.assertEqual(body["pools"], [{"pool": "sin", "ok": True, "error": None}])
        self.assertEqual(self.clients["sin"].published, [ENTRY])

    def test_publish_forwards_genres_and_user_tags_untouched(self):
        entry = {**ENTRY, "genres": ["Rock", "Indie"],
                 "user_tags": ["night-drive", "sunset"]}
        res = self.client.post("/local/catalog/publish", json=entry, headers=self.auth)
        self.assertEqual(res.status_code, 200)
        self.assertEqual(self.clients["sin"].published, [entry])

    def test_publish_cap_refusal_surfaces_the_exact_pool_error_code(self):
        # All pools refuse with SIN's publish_cap_reached code: the
        # local response error is that exact code string, not the
        # human pool message or a status number.
        self.clients["sin"].publish_error = PoolError(
            "pool SIN catalog publish failed: HTTP 403 "
            "{'error': 'publish_cap_reached', 'limit': 10, 'published': 10}",
            status=403, code="publish_cap_reached")
        res = self.client.post("/local/catalog/publish", json=ENTRY, headers=self.auth)
        self.assertEqual(res.status_code, 502)
        body = res.get_json()
        self.assertFalse(body["ok"])
        self.assertEqual(body["error"], "publish_cap_reached")

    def test_search_forwards_genre_and_tag_to_every_pool(self):
        res = self.client.get(
            "/local/catalog/search?q=road&genre=Rock&tag=night-drive",
            headers=self.auth)
        self.assertEqual(res.status_code, 200)
        self.assertEqual(self.clients["sin"].searches,
                         [("road", 20, 0, "Rock", "night-drive")])

    def test_publish_without_entry_key_is_a_clear_400(self):
        res = self.client.post("/local/catalog/publish", json={"name": "x"},
                               headers=self.auth)
        self.assertEqual(res.status_code, 400)
        self.assertEqual(res.get_json()["error"], "entry_key_required")

    def test_publish_all_pools_failing_is_502_with_the_first_error(self):
        self.clients["sin"].publish_error = PoolError("pool SIN exploded", status=500)
        res = self.client.post("/local/catalog/publish", json=ENTRY, headers=self.auth)
        self.assertEqual(res.status_code, 502)
        body = res.get_json()
        self.assertFalse(body["ok"])
        self.assertIn("exploded", body["error"])

    def test_unpublish_forwards_and_pool_404_counts_as_success(self):
        res = self.client.post("/local/catalog/unpublish",
                               json={"entry_key": "road-trip"}, headers=self.auth)
        self.assertEqual(res.status_code, 200)
        self.assertEqual(self.clients["sin"].unpublished, ["road-trip"])

        self.clients["sin"].unpublish_error = PoolNotAvailable(
            "pool SIN has no catalog entry 'road-trip'", status=404)
        res = self.client.post("/local/catalog/unpublish",
                               json={"entry_key": "road-trip"}, headers=self.auth)
        self.assertEqual(res.status_code, 200)
        self.assertTrue(res.get_json()["ok"])


class TestLocalCatalogUnpublishPartialFailure(CatalogCase):
    pool_ids = ("sin", "other")

    def test_unpublish_partial_failure_is_a_failure(self):
        # One pool removes the entry, the other hard-fails: the entry
        # is still public somewhere, so unpublish must NOT report ok.
        self.clients["other"].unpublish_error = PoolError(
            "pool OTHER exploded", status=500)
        res = self.client.post("/local/catalog/unpublish",
                               json={"entry_key": "road-trip"}, headers=self.auth)
        self.assertEqual(res.status_code, 502)
        body = res.get_json()
        self.assertFalse(body["ok"])
        self.assertIn("exploded", body["error"])
        outcomes = {o["pool"]: o["ok"] for o in body["pools"]}
        self.assertEqual(outcomes, {"sin": True, "other": False})
        self.assertEqual(self.clients["sin"].unpublished, ["road-trip"])

    def test_unpublish_all_pools_ok_or_404_is_success(self):
        self.clients["other"].unpublish_error = PoolNotAvailable(
            "pool OTHER has no catalog entry 'road-trip'", status=404)
        res = self.client.post("/local/catalog/unpublish",
                               json={"entry_key": "road-trip"}, headers=self.auth)
        self.assertEqual(res.status_code, 200)
        self.assertTrue(res.get_json()["ok"])

    def test_publish_partial_failure_still_succeeds(self):
        # Publish keeps its at-least-one-success semantics (contrast
        # with unpublish above).
        self.clients["other"].publish_error = PoolError(
            "pool OTHER exploded", status=500)
        res = self.client.post("/local/catalog/publish", json=ENTRY, headers=self.auth)
        self.assertEqual(res.status_code, 200)
        self.assertTrue(res.get_json()["ok"])

    def test_publish_coded_error_from_a_later_pool_wins_over_an_earlier_human_error(self):
        # Pool order is sin, other: sin fails with a network-style
        # PoolError carrying NO code, other refuses with SIN's
        # publish_cap_reached code. The top-level error must be the
        # code exactly — SoulSync turns codes into user words — not
        # the first pool's human message.
        self.clients["sin"].publish_error = PoolError(
            "pool SIN network unreachable", status=0)
        self.clients["other"].publish_error = PoolError(
            "pool OTHER catalog publish failed: HTTP 403 "
            "{'error': 'publish_cap_reached', 'limit': 10, 'published': 10}",
            status=403, code="publish_cap_reached")
        res = self.client.post("/local/catalog/publish", json=ENTRY, headers=self.auth)
        self.assertEqual(res.status_code, 502)
        body = res.get_json()
        self.assertFalse(body["ok"])
        self.assertEqual(body["error"], "publish_cap_reached")
        # Per-pool outcomes keep their human messages.
        outcomes = {o["pool"]: o["error"] for o in body["pools"]}
        self.assertIn("network unreachable", outcomes["sin"])
        self.assertIn("publish_cap_reached", outcomes["other"])


class TestLocalCatalogSearchMerge(CatalogCase):
    pool_ids = ("sin", "other")

    def test_search_merges_pools_and_dedupes_by_share_url(self):
        self.clients["sin"].results = [
            catalog_result("a", "https://example.com/share/1", "First"),
            catalog_result("b", "https://example.com/share/2", "Second"),
        ]
        self.clients["other"].results = [
            catalog_result("a-copy", "https://example.com/share/1", "First (copy)"),
            catalog_result("c", "https://example.com/share/3", "Third"),
        ]
        res = self.client.get("/local/catalog/search?q=road&limit=20&offset=0",
                              headers=self.auth)
        self.assertEqual(res.status_code, 200)
        results = res.get_json()["results"]
        # Pool order preserved; the duplicate share_url keeps the FIRST.
        self.assertEqual([r["entry_key"] for r in results], ["a", "b", "c"])
        self.assertEqual(results[0]["name"], "First")
        self.assertEqual(self.clients["sin"].searches, [("road", 20, 0, "", "")])
        self.assertEqual(self.clients["other"].searches, [("road", 20, 0, "", "")])

    def test_search_dedupe_keeps_distinct_publishers_sharing_a_url(self):
        # Same share_url, different publisher fingerprints: two
        # publishers, two results (dedupe is by url + fingerprint).
        self.clients["sin"].results = [
            catalog_result("a", "https://example.com/share/1", "First", "fp-one"),
        ]
        self.clients["other"].results = [
            catalog_result("a-copy", "https://example.com/share/1", "First (copy)", "fp-two"),
        ]
        res = self.client.get("/local/catalog/search?q=road&limit=20&offset=0",
                              headers=self.auth)
        self.assertEqual(res.status_code, 200)
        results = res.get_json()["results"]
        self.assertEqual([r["entry_key"] for r in results], ["a", "a-copy"])

    def test_search_keeps_clean_genres_and_user_tags_normalized(self):
        clean = {
            **catalog_result("good", "https://example.com/share/9", "Good"),
            "genres": [" Rock ", "Indie"],
            "user_tags": [" Night-Drive ", "SUNSET"],
        }
        self.clients["sin"].results = [clean]
        self.clients["other"].results = []
        res = self.client.get("/local/catalog/search?q=road", headers=self.auth)
        self.assertEqual(res.status_code, 200)
        (result,) = res.get_json()["results"]
        self.assertEqual(result["genres"], ["Rock", "Indie"])
        self.assertEqual(result["user_tags"], ["night-drive", "sunset"])

    def test_search_drops_malformed_genres_and_user_tags_but_keeps_the_entry(self):
        bad_genres = {
            **catalog_result("g", "https://example.com/share/10", "G"),
            "genres": ["a", "b", "c", "d"],  # over the 3-tag cap
            "user_tags": ["fine"],
        }
        bad_tags = {
            **catalog_result("t", "https://example.com/share/11", "T"),
            "genres": ["rock"],
            "user_tags": ["x" * 25],  # over the 24-char cap
        }
        not_a_list = {
            **catalog_result("n", "https://example.com/share/12", "N"),
            "genres": "rock",
            "user_tags": [7],
        }
        self.clients["sin"].results = [bad_genres, bad_tags, not_a_list]
        self.clients["other"].results = []
        res = self.client.get("/local/catalog/search?q=road", headers=self.auth)
        self.assertEqual(res.status_code, 200)
        results = {r["entry_key"]: r for r in res.get_json()["results"]}
        self.assertEqual(sorted(results), ["g", "n", "t"])
        self.assertNotIn("genres", results["g"])
        self.assertEqual(results["g"]["user_tags"], ["fine"])
        self.assertEqual(results["t"]["genres"], ["rock"])
        self.assertNotIn("user_tags", results["t"])
        self.assertNotIn("genres", results["n"])
        self.assertNotIn("user_tags", results["n"])

    def test_search_tag_field_lengths_are_measured_in_utf16_units_like_sin(self):
        # SIN counts string length in JS UTF-16 code units; an
        # astral emoji is 2 units there but 1 Python code point.
        # 21 emoji fit the 40-char genre cap the Python way (21)
        # but not the SIN way (42), so the field must be dropped;
        # 20 emoji (40 units) is exactly at the cap and is kept.
        over = {
            **catalog_result("over", "https://example.com/share/20", "Over"),
            "genres": ["\U0001f3b5" * 21],
            "user_tags": ["\U0001f3b5" * 13],  # 26 units > the 24 cap
        }
        at_cap = {
            **catalog_result("atcap", "https://example.com/share/21", "At Cap"),
            "genres": ["\U0001f3b5" * 20],
            "user_tags": ["\U0001f3b5" * 12],  # exactly 24 units
        }
        self.clients["sin"].results = [over, at_cap]
        self.clients["other"].results = []
        res = self.client.get("/local/catalog/search?q=road", headers=self.auth)
        self.assertEqual(res.status_code, 200)
        results = {r["entry_key"]: r for r in res.get_json()["results"]}
        self.assertNotIn("genres", results["over"])
        self.assertNotIn("user_tags", results["over"])
        self.assertEqual(results["atcap"]["genres"], ["\U0001f3b5" * 20])
        self.assertEqual(results["atcap"]["user_tags"], ["\U0001f3b5" * 12])

    def test_search_drops_invalid_items_from_pools(self):
        valid = catalog_result("good", "https://example.com/share/9", "Good")
        invalid = [
            "not-a-dict",
            {**catalog_result("x1", "https://example.com/share/1"), "owner_name": 7},
            {**catalog_result("x2", "https://example.com/share/2"), "mode": "copy"},
            {**catalog_result("x3", "https://example.com/share/3"), "track_count": "3"},
            {**catalog_result("x4", "https://example.com/share/4"), "track_count": True},
            {**catalog_result("x5", "https://example.com/share/5"), "tracks": "nope"},
            catalog_result("x6", "https://user:pass@example.com/share/6"),
            catalog_result("x7", "ftp://example.com/share/7"),
            {k: v for k, v in valid.items() if k != "name"},
        ]
        self.clients["sin"].results = [*invalid, valid]
        self.clients["other"].results = []
        res = self.client.get("/local/catalog/search?q=road&limit=20&offset=0",
                              headers=self.auth)
        self.assertEqual(res.status_code, 200)
        results = res.get_json()["results"]
        self.assertEqual([r["entry_key"] for r in results], ["good"])


class TestNoPoolConfigured(unittest.TestCase):
    def test_no_enabled_pool_errors_clearly(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = Config(state_dir=tmp, musicbrainz_min_interval_s=0.0, http_timeout_s=5)
            store = Store(tmp)
            store.settings["pools"] = []
            store.save_settings()
            service = NodeService(config, store=store)
            client = browser_client(create_app(service))
            auth = {"Authorization": f"Bearer {service.issue_local_api_key()}"}

            res = client.post("/local/catalog/publish", json=ENTRY, headers=auth)
            self.assertEqual(res.status_code, 400)
            self.assertEqual(res.get_json()["error"], "no_pool_configured")

            res = client.post("/local/catalog/unpublish",
                              json={"entry_key": "road-trip"}, headers=auth)
            self.assertEqual(res.status_code, 400)
            self.assertEqual(res.get_json()["error"], "no_pool_configured")

            res = client.get("/local/catalog/search?q=x", headers=auth)
            self.assertEqual(res.status_code, 400)
            self.assertEqual(res.get_json()["error"], "no_pool_configured")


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


class TestPoolClientCatalog(unittest.TestCase):
    def _client(self, session) -> PoolClient:
        return PoolClient(
            {"id": "sin", "name": "SIN", "url": "http://127.0.0.1:9999",
             "api_key": "pool-key", "role": "node"},
            session=session,
        )

    def test_catalog_operations_are_node_operations(self):
        for op in ("publish_catalog_entry", "unpublish_catalog_entry", "search_catalog"):
            self.assertIn(op, NODE_OPERATIONS)

    def test_publish_puts_the_entry_to_the_catalog_path(self):
        session = StubSession({("PUT", "/v1/catalog/playlists/"): (201, {"entry_key": "road-trip"})})
        client = self._client(session)
        out = client.publish_catalog_entry(ENTRY)
        self.assertEqual(out, {"entry_key": "road-trip"})
        method, url, data, _headers = session.calls[0]
        self.assertEqual(method, "PUT")
        self.assertTrue(url.endswith("/v1/catalog/playlists/road-trip"))
        self.assertEqual(json.loads(data), ENTRY)

    def test_unpublish_404_raises_pool_not_available(self):
        session = StubSession({("DELETE", "/v1/catalog/playlists/"): (404, {"error": "not_found"})})
        client = self._client(session)
        with self.assertRaises(PoolNotAvailable):
            client.unpublish_catalog_entry("gone")

    def test_search_gets_with_query_params(self):
        body = {"results": [{"entry_key": "a"}], "total": 1, "limit": 5, "offset": 2}
        session = StubSession({("GET", "/v1/catalog/search"): (200, body)})
        client = self._client(session)
        out = client.search_catalog("road trip", limit=5, offset=2)
        self.assertEqual(out["total"], 1)
        self.assertEqual(out["results"], [{"entry_key": "a"}])
        method, url, _data, _headers = session.calls[0]
        self.assertEqual(method, "GET")
        self.assertIn("/v1/catalog/search?", url)
        self.assertIn("q=road+trip", url)
        self.assertIn("limit=5", url)
        self.assertIn("offset=2", url)
        self.assertNotIn("genre=", url)
        self.assertNotIn("tag=", url)

    def test_search_forwards_genre_and_tag_query_params(self):
        body = {"results": [], "total": 0, "limit": 20, "offset": 0}
        session = StubSession({("GET", "/v1/catalog/search"): (200, body)})
        client = self._client(session)
        client.search_catalog("road", genre="Rock", tag="night-drive")
        _method, url, _data, _headers = session.calls[0]
        self.assertIn("genre=Rock", url)
        self.assertIn("tag=night-drive", url)

    def test_publish_forwards_genres_and_user_tags_untouched(self):
        entry = {**ENTRY, "genres": ["Rock"], "user_tags": ["night-drive"]}
        session = StubSession({("PUT", "/v1/catalog/playlists/"): (201, {"entry_key": "road-trip"})})
        client = self._client(session)
        client.publish_catalog_entry(entry)
        _method, _url, data, _headers = session.calls[0]
        self.assertEqual(json.loads(data), entry)

    def test_publish_cap_refusal_raises_pool_error_with_the_sin_code(self):
        body = {"error": "publish_cap_reached", "limit": 10, "published": 10}
        session = StubSession({("PUT", "/v1/catalog/playlists/"): (403, body)})
        client = self._client(session)
        with self.assertRaises(PoolError) as ctx:
            client.publish_catalog_entry(ENTRY)
        self.assertEqual(ctx.exception.status, 403)
        self.assertEqual(ctx.exception.code, "publish_cap_reached")

    def test_search_sends_the_pool_key_for_legacy_pools(self):
        # Regression: search used auth=False, so a legacy pool (no
        # signing identity) sent NO key and SIN answered 401. The
        # authenticated default must carry the key header.
        body = {"results": [], "total": 0, "limit": 20, "offset": 0}
        session = StubSession({("GET", "/v1/catalog/search"): (200, body)})
        client = self._client(session)
        client.search_catalog("road")
        _method, _url, _data, headers = session.calls[0]
        self.assertEqual((headers or {}).get("X-SIN-Key"), "pool-key")


if __name__ == "__main__":
    unittest.main()
