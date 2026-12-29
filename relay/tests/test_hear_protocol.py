"""Relay protocol tests for the Hear identify query kind.

The relay stays content-blind: it validates the identify query's
shape (kind, mode, a bounded base64 landmark blob, format version,
duration) and forwards it canonically. A 12 s query blob is ~6 KB,
far inside the 1 MB non-answer message cap, so no byte budget moved
for this kind; the landmark field has its own generous cap instead.
"""
from __future__ import annotations

import base64
import json
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from metasync_relay.protocol import ProtocolError, parse_message, query_to_json

QUERY_ID = "ab" * 16
BLOB_B64 = base64.b64encode(b"FPV1" + bytes(8000)).decode()


def identify_msg(**overrides) -> str:
    msg = {
        "type": "query",
        "query_id": QUERY_ID,
        "kind": "identify",
        "mode": "identify",
        "format_version": 1,
        "landmarks_b64": BLOB_B64,
        "duration_s": 8.0,
    }
    msg.update(overrides)
    return json.dumps(msg)


class TestIdentifyQuery(unittest.TestCase):
    def test_parses_and_roundtrips(self):
        query = parse_message(identify_msg())
        self.assertEqual(query.kind, "identify")
        self.assertEqual(query.mode, "identify")
        self.assertEqual(query.format_version, 1)
        self.assertEqual(query.duration_s, 8.0)
        self.assertEqual(query.landmarks_b64, BLOB_B64)
        forwarded = json.loads(query_to_json(query, version=2))
        self.assertEqual(forwarded["kind"], "identify")
        self.assertEqual(forwarded["landmarks_b64"], BLOB_B64)
        self.assertEqual(forwarded["format_version"], 1)
        self.assertEqual(forwarded["duration_s"], 8.0)
        # The forwarded shape parses again, unchanged.
        again = parse_message(json.dumps(forwarded))
        self.assertEqual(again, query)

    def test_duration_optional(self):
        msg = json.loads(identify_msg())
        del msg["duration_s"]
        query = parse_message(json.dumps(msg))
        self.assertIsNone(query.duration_s)

    def test_wrong_mode_refused(self):
        with self.assertRaises(ProtocolError):
            parse_message(identify_msg(mode="exact"))

    def test_subjects_are_the_wrong_mode(self):
        with self.assertRaises(ProtocolError):
            parse_message(identify_msg(subjects=["x"]))

    def test_oversized_landmarks_refused(self):
        big = base64.b64encode(bytes(100_000)).decode()
        with self.assertRaises(ProtocolError):
            parse_message(identify_msg(landmarks_b64=big))

    def test_bad_format_version_refused(self):
        with self.assertRaises(ProtocolError):
            parse_message(identify_msg(format_version="1"))
        with self.assertRaises(ProtocolError):
            parse_message(identify_msg(format_version=0))

    def test_bad_duration_refused(self):
        with self.assertRaises(ProtocolError):
            parse_message(identify_msg(duration_s=-1))
        with self.assertRaises(ProtocolError):
            parse_message(identify_msg(duration_s="8"))

    def test_metadata_kinds_unchanged(self):
        # The identify branch must not loosen the existing kinds.
        with self.assertRaises(ProtocolError):
            parse_message(json.dumps({
                "type": "query", "query_id": QUERY_ID, "kind": "track",
                "mode": "identify", "subjects": ["x"],
            }))


if __name__ == "__main__":
    unittest.main()
