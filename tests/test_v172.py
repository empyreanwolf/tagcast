"""fork v172: a Bandcamp label page links releases on the artists' own pages."""

import json
import unittest
from html import escape

LABEL = ('<ol id="music-grid">'
         '<li class="music-grid-item square"><a href="/album/instrumentals-volume-1"><p class="title">Instrumentals: Volume 1</p></a></li>'
         '<li class="music-grid-item square"><a href="https://phoniks.bandcamp.com/album/the-actual-proof?label=123&amp;tab=music">'
         '<p class="title">The Actual Proof <span class="artist-override">Phoniks</span></p></a></li></ol>'
         '<ol data-client-items="' + escape(json.dumps([{"title": "Beautiful Loser", "artist": "Awon",
                                                          "page_url": "https://awon.bandcamp.com/album/beautiful-loser-10th-anniversary-edition"}])) + '"></ol>')


class LabelPageTests(unittest.TestCase):
    def test_bandcamp_tab_keeps_each_artists_own_address(self):
        from tagcast.bandcamp import Bandcamp, music_page_releases
        found = music_page_releases(LABEL)
        self.assertIn("/album/instrumentals-volume-1", found)
        self.assertIn("https://phoniks.bandcamp.com/album/the-actual-proof", found)
        self.assertIn("https://awon.bandcamp.com/album/beautiful-loser-10th-anniversary-edition", found)
        bc = Bandcamp.__new__(Bandcamp)
        bc.releases_on = lambda base: music_page_releases(LABEL)
        releases = bc.discography("https://dontsleeprecords.bandcamp.com/")["releases"]
        self.assertIn("https://dontsleeprecords.bandcamp.com/album/instrumentals-volume-1", releases)
        self.assertIn("https://phoniks.bandcamp.com/album/the-actual-proof", releases)
        self.assertFalse([r for r in releases if r.startswith("https://dontsleeprecords.bandcamp.com/album/the-actual-proof")])

    def test_labels_tab_too(self):
        from tagcast.labels import bandcamp_items
        paths = [p for _t, _a, p in bandcamp_items(LABEL)]
        self.assertEqual(paths, ["/album/instrumentals-volume-1", "https://phoniks.bandcamp.com/album/the-actual-proof",
                                 "https://awon.bandcamp.com/album/beautiful-loser-10th-anniversary-edition"])

    def test_a_link_to_another_site_still_becomes_relative(self):
        from tagcast.bandcamp import music_page_releases
        self.assertEqual(music_page_releases('<a href="https://example.com/album/x">x</a>'), ["/album/x"])


if __name__ == "__main__":
    unittest.main()


class BackgroundAddTests(unittest.TestCase):
    def test_add_many_answers_at_once_and_queues_each_album_in_turn(self):
        import threading
        from tagcast import pasted
        from tagcast.bandcamp import Bandcamp, BandcampError
        b = Bandcamp.__new__(Bandcamp)
        manager = type("M", (), {})()
        manager.pasted = pasted.Board()
        b.studio = type("S", (), {"download_manager": manager})()
        gate, done, seen = threading.Event(), threading.Event(), []

        def add(url, nums=None):
            gate.wait(2)
            seen.append(url)
            if url.endswith("/paid"):
                raise BandcampError("None of these songs can be streamed")
            if len(seen) == 3:
                done.set()
            return {"queued": 2, "held": 0}
        b.add = add
        manager.pasted.start("https://x.bandcamp.com", "bandcamp")
        r = b.add_many(["https://x.bandcamp.com/album/a", "https://x.bandcamp.com/album/paid", "https://x.bandcamp.com/album/b"],
                       "https://x.bandcamp.com")
        self.assertEqual(r["started"], 3)
        self.assertEqual(seen, [], "answered before reading any album")
        self.assertEqual(b.add_many(["https://x.bandcamp.com/album/a"])["already"], 1, "the same album isn't queued twice")
        gate.set()
        self.assertTrue(done.wait(3))
        import time
        for _ in range(150):  # the line's note is written just after the last album
            line = manager.pasted.view(set(), [], "bandcamp")[0]
            if "albums queued" in line["note"]:
                break
            time.sleep(0.02)
        self.assertIn("2 albums queued, 1 with nothing free to stream", line["note"])
        with self.assertRaises(BandcampError):
            b.add_many([])
