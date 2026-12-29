"""Where a node keeps its things when METASYNC_STATE_DIR isn't set."""
from __future__ import annotations

import tempfile
import unittest
from pathlib import Path
from unittest import mock

from metasync_node import config

ITS_OWN = config.HERE_DATA


class StateDirTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.here, self.docker = Path(tmp.name) / "node" / "data", Path(tmp.name) / "data"
        for name, path in (("HERE_DATA", self.here), ("DOCKER_DATA", self.docker)):
            patch = mock.patch.object(config, name, path)
            patch.start()
            self.addCleanup(patch.stop)

    def _node_in(self, folder: Path) -> None:
        folder.mkdir(parents=True)
        (folder / "node_key").write_text("k")

    def test_a_new_node_uses_its_own_folder(self):
        self.assertEqual(config.load_config({}).state_dir, str(self.here))
        self.assertEqual(config.load_config({"METASYNC_STATE_DIR": ""}).state_dir, str(self.here))

    def test_a_node_that_has_always_been_in_data_stays_the_same_node(self):
        self._node_in(self.docker)
        self.assertEqual(config.load_config({}).state_dir, str(self.docker))
        # with both, the one that was started from here is the one in use
        self._node_in(self.here)
        self.assertEqual(config.load_config({}).state_dir, str(self.here))

    def test_somebody_who_says_where_is_listened_to(self):
        self._node_in(self.here)
        self.assertEqual(config.load_config({"METASYNC_STATE_DIR": "/elsewhere"}).state_dir, "/elsewhere")

    def test_its_own_folder_is_the_one_next_to_run_py(self):
        self.assertTrue((ITS_OWN.parent / "run.py").exists())


if __name__ == "__main__":
    unittest.main()
