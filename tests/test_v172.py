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
