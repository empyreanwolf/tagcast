import unittest

from tagcast.app import QUEUED_PATHS


class V130Tests(unittest.TestCase):
    def test_album_merges_wait_in_the_background_queue(self):
        self.assertIn("/api/albums/merge/save", QUEUED_PATHS)


if __name__ == "__main__":
    unittest.main()
