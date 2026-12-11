"""fork v159: choose the Found via playlist, name a pasted list, and send the YouTube cookie when reading links."""

import unittest
from unittest import mock

from tagcast.found_via import FoundVia
from tagcast.moresources import MoreError, MoreSources
from tagcast.pagelist import PageList
from tagcast.youtube import YouTube

from test_found_via import Studio, item
from test_discography import LocalStudio


def made(studio):
    fv = FoundVia(studio, scheduler=False)
    fv.record("Page: A", [item("Artist A", "Original")])
    return fv


def mine(studio, name="Mine", tracks=()):
    return studio.collections.save_playlist({"action": "create", "name": name, "tracks": list(tracks)})["id"]


class ChoosePlaylistTests(unittest.TestCase):
    def test_the_list_goes_into_the_playlist_you_choose_and_makes_no_new_one(self):
        studio = Studio()
        other = mine(studio)
        fv = made(studio)
        fv.link("Page: A", other)
        out = fv.sync("Page: A", force=True)
        self.assertEqual([b["action"] for b in studio.collections.saved], ["create", "append"])
        self.assertEqual(studio.collections.saved[-1]["playlist"], other)
        self.assertEqual(out["summary"][0]["playlist_name"], "Mine")

    def test_new_playlist_unlinks_and_the_next_press_creates_one(self):
        studio = Studio()
        fv = made(studio)
        fv.sync("Page: A", force=True)
        fv.link("Page: A", "")
        out = fv.sync("Page: A", force=True)
        self.assertEqual([b["action"] for b in studio.collections.saved], ["create", "create"])
        self.assertEqual(out["summary"][0]["playlist_name"], "Found via: Page: A")

    def test_songs_already_in_the_chosen_playlist_are_not_added_twice(self):
        studio = Studio()
        fv = made(studio)
        fv.sync("Page: A", force=True)
        tracks = studio.collections.saved[0]["tracks"]
        other = mine(studio, tracks=[int(t) for t in tracks])
        fv.link("Page: A", other)
        fv.sync("Page: A", force=True)
        self.assertEqual(len(studio.collections.saved), 2)  # the two creates, no append

    def test_the_page_is_told_each_list_its_playlist_and_the_choices(self):
        studio = Studio()
        other = mine(studio)
        fv = made(studio)
        fv.link("Page: A", other)
        info = fv.info()
        self.assertEqual(info["sources"], [{"name": "Page: A", "count": 1, "playlist": other, "playlist_name": "Mine"}])
        self.assertEqual([(c["id"], c["name"]) for c in info["choices"]], [(other, "Mine")])

    def test_an_unknown_list_or_playlist_is_refused(self):
        fv = made(Studio())
        from tagcast.library import LibraryError
        self.assertRaises(LibraryError, fv.link, "Nope", "")
        self.assertRaises(LibraryError, fv.link, "Page: A", "999999")


class PastedNameTests(unittest.TestCase):
    def test_a_pasted_list_keeps_the_name_you_gave_it(self):
        pages = PageList(LocalStudio())
        with mock.patch.object(pages, "_verify"):
            self.assertEqual(pages.read("", "Artist A - Original", "Pasted 11 Dec")["source"], "Pasted 11 Dec")
            self.assertEqual(pages.read("", "Artist A - Original")["source"], "pasted text")


class CookieTests(unittest.TestCase):
    def run_extract(self, cookies, error=""):
        studio = LocalStudio()
        studio.youtube = type("Y", (), {"_cookie_opts": lambda self: cookies})()
        worker = MoreSources(studio)
        seen = {}

        class DL:
            def __init__(self, opts): seen.update(opts)
            def __enter__(self): return self
            def __exit__(self, *a): return False
            def extract_info(self, url, download=False):
                if error:
                    raise RuntimeError(error)
                return {"title": "x"}

        with mock.patch("yt_dlp.YoutubeDL", DL):
            worker._extract("https://www.youtube.com/watch?v=_K7yOfMvc7c")
        return seen

    def test_reading_a_pasted_link_sends_the_cookie(self):
        self.assertEqual(self.run_extract({"cookiefile": "c.txt"})["cookiefile"], "c.txt")

    def test_the_bot_message_says_whether_a_cookie_was_sent(self):
        bot = "Sign in to confirm you're not a bot"
        for cookies, words in (({"cookiefile": "c.txt"}, "cookie was sent"), ({}, "No YouTube cookie is set")):
            with self.assertRaises(MoreError) as caught:
                self.run_extract(cookies, bot)
            self.assertIn(words, str(caught.exception))

    def test_youtube_searches_send_the_cookie(self):
        worker = YouTube.__new__(YouTube)
        worker._cookie_opts = lambda: {"cookiefile": "c.txt"}
        seen = {}

        class DL:
            def __init__(self, opts): seen.update(opts)
            def __enter__(self): return self
            def __exit__(self, *a): return False
            def extract_info(self, url, download=False): return {"entries": []}

        with mock.patch("yt_dlp.YoutubeDL", DL):
            worker._yt_search("a song")
        self.assertEqual(seen["cookiefile"], "c.txt")


if __name__ == "__main__":
    unittest.main()
