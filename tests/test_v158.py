"""fork v158: songs inside albums on Bandcamp, Spotify links spotDL cannot match, quoted titles in pasted lists."""

import unittest
from unittest import mock

from tagcast.library import LibraryError
from tagcast.moresources import MoreSources
from tagcast.pagelist import split_artist_album
from tagcast.wishlist import Wishlist

from test_bandcamp import album_page
from test_wishlist import LocalStudio

SONG = "https://p.bandcamp.com/track/doubt-in-my-mind"


def result(url, title, subhead):
    return (f'<li class="searchresult data-search"><div class="heading"> <a href="{url}?from=search"> {title} </a> </div>'
            f'<div class="subhead">\n  {subhead}\n </div></li>')


class Pages:
    def __init__(self, songs):
        self.songs = songs

    def __call__(self, url):
        text = self.songs if "item_type=t" in url else album_page("Doubt In My Mind", "Thought Provokah, Numbz",
                                                                  [("Doubt In My Mind", True)]) if url == SONG else ""
        return type("R", (), {"status_code": 200 if text or "search" in url else 404, "text": text})()


def studio_with(*results):
    studio = LocalStudio()
    studio.bandcamp.get = Pages("".join(results))
    return studio


HIT = result(SONG, "Doubt In My Mind", "from Hagler Hearns\n  by Thought Provokah, Numbz")


class BandcampSongTests(unittest.TestCase):
    def queued(self, studio):
        return [(i["title"], i["album"], i["source"]) for i in studio.download_manager.state["queue"]]

    def album(self, studio, name, title, expected=None):
        ctx = {"bandcamp": None, "bandcamp_checked": False, "job": None}
        return studio.discography._album(name, title, "missing", None, ctx, expected)

    def test_a_release_that_is_really_a_song_on_an_album_is_found(self):
        studio = studio_with(result("https://x.bandcamp.com/track/other", "Doubt In Mind", "by Somebody Else"), HIT)
        source, _ = self.album(studio, "Numbz & Thought Provokah", "Doubt In Mind")
        self.assertEqual(source, "Bandcamp")
        self.assertEqual(self.queued(studio), [("Doubt In My Mind", "Hagler Hearns", "bandcamp")])

    def test_the_title_track_is_not_taken_for_a_missing_album(self):
        studio = studio_with(result(SONG, "Doubt In My Mind", "from Doubt In Mind\n by Numbz"))
        self.assertIsNone(self.album(studio, "Numbz", "Doubt In Mind")[0])
        self.assertEqual(self.queued(studio), [])

    def test_a_known_longer_release_never_takes_one_song(self):
        studio = studio_with(HIT)
        self.assertIsNone(self.album(studio, "Numbz", "Doubt In Mind", expected=9)[0])
        self.assertEqual(self.queued(studio), [])

    def test_a_song_with_no_known_album_is_searched_too(self):
        studio = studio_with(HIT)
        ctx = {"bandcamp": None, "bandcamp_checked": False, "job": None}
        self.assertEqual(studio.discography._song("Numbz", "Doubt In Mind", "", ctx)[0], "Bandcamp")


class NumberedTitleTests(unittest.TestCase):
    def test_a_different_number_is_a_different_song(self):
        hit = '<li class="searchresult"><div class="heading"><a href="https://p.bandcamp.com/track/interlude-2">Interlude 2</a></div><div class="subhead">by Numbz</div></li>'
        studio = studio_with(hit)
        self.assertIsNone(studio.bandcamp.find_song_by_search("Numbz", "Interlude 1"))


class SpotifyFallbackTests(unittest.TestCase):
    URL = "https://open.spotify.com/track/5NaGdVtG4KWZM06YU1Ec4w"

    def more(self, studio, error="spotDL found no songs it could match on YouTube Music for this link."):
        studio.spotify = mock.Mock()
        studio.spotify.songs.side_effect = LibraryError(error)
        studio.spotify.track_names.return_value = ("Numbz", "Doubt In Mind")
        studio.discography._spotify_song = lambda *a, **k: None
        return MoreSources(studio)

    def test_a_link_spotdl_cannot_match_goes_to_the_other_sources(self):
        studio = studio_with(HIT)
        line = self.more(studio)._add_link(self.URL, "Spotify", "")
        self.assertTrue(line["ok"])
        self.assertIn("found on Bandcamp", line["note"])
        self.assertEqual(len(studio.download_manager.state["queue"]), 1)

    def test_nothing_anywhere_says_which_song(self):
        studio = studio_with()
        line = self.more(studio)._add_link(self.URL, "Spotify", "")
        self.assertFalse(line["ok"])
        self.assertIn("Numbz - Doubt In Mind", line["note"])

    def test_other_spotify_errors_are_not_searched_around(self):
        studio = studio_with(HIT)
        with self.assertRaises(LibraryError):
            self.more(studio, "spotDL is being installed")._add_link(self.URL, "Spotify", "")


class QuotedTitleTests(unittest.TestCase):
    def test_a_quoted_title_before_the_artist(self):
        self.assertEqual(split_artist_album("“Septa: Train of Thought” — Patty Honcho & Wiz Kelly")[:2],
                         ("Patty Honcho & Wiz Kelly", "Septa: Train of Thought"))
        self.assertEqual(split_artist_album('"Weird Al" Yankovic - Running With Scissors')[1], "Running With Scissors")

    def test_a_wish_saved_the_wrong_way_round_is_repaired(self):
        studio = LocalStudio()
        studio.wishlist.add("album", "Train of Thought” — Patty Honcho & Wiz Kelly", "Septa")
        studio.wishlist._persist()
        item = Wishlist(studio, scheduler=False).state["items"][0]
        self.assertEqual((item["artist"], item["title"]), ("Patty Honcho & Wiz Kelly", "Septa: Train of Thought"))


if __name__ == "__main__":
    unittest.main()
