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


class SpotifyArtistTests(unittest.TestCase):
    """fork v160"""

    def reply(self, status, data):
        return type("R", (), {"status_code": status, "json": lambda s: data})()

    def session(self, pages, first_status=200):
        calls = []

        class S:
            def post(s, *a, **k): return self_.reply(200, {"access_token": "t"})
            def get(s, url, params=None, headers=None, timeout=0):
                calls.append((url, params))
                if first_status != 200 and len(calls) == 1:
                    return self_.reply(first_status, {})
                return self_.reply(200, pages[len([c for c in calls if c]) - 1 - (1 if first_status != 200 else 0)])
        self_ = self
        return S(), calls

    def test_albums_are_listed_across_pages(self):
        from tagcast import spotify_find
        a = {"name": "Albm", "release_date": "2020-01-01", "artists": [{"name": "Ransom"}]}
        b = {"name": "Sngl", "release_date": "2021", "artists": [{"name": "Ransom"}, {"name": "X"}]}
        s, calls = self.session([{"items": [a], "next": "https://api.spotify.com/v1/next"}, {"items": [b], "next": None}])
        self.assertEqual(spotify_find.artist_albums(s, "i", "s", "id1"),
                         [("Ransom", "Albm", "2020"), ("Ransom", "Sngl", "2021")])

    def test_a_key_held_to_small_pages_retries_with_ten(self):
        from tagcast import spotify_find
        a = {"name": "Albm", "release_date": "2020", "artists": [{"name": "Ransom"}]}
        s, calls = self.session([{"items": [a], "next": None}], first_status=400)
        self.assertEqual(len(spotify_find.artist_albums(s, "i", "s", "id1")), 1)
        self.assertEqual(calls[1][1]["limit"], 10)

    def test_no_key_says_where_to_add_it(self):
        from tagcast.pagelist import PageError
        pages = PageList(LocalStudio())
        pages.studio.spotify = type("S", (), {"state": {}})()
        with self.assertRaises(PageError) as caught:
            pages.collect("https://open.spotify.com/artist/0wZbdAcNn6AjGlNUZek9j4/discography/all")
        self.assertIn("app key", str(caught.exception))


class GalaxyButtonTests(unittest.TestCase):
    def test_galaxy_buttons_do_not_carry_data_artist(self):
        """fork v160: data-artist is the app-wide "open this artist" link, so a Download album button with it left the page."""
        from pathlib import Path
        source = (Path(__file__).parents[1] / "src" / "tagcast" / "static" / "galaxy.js").read_text(encoding="utf-8")
        self.assertNotIn("data-artist=", source)
        self.assertNotIn("dataset.artist", source)


class LengthMatchTests(unittest.TestCase):
    """fork v161"""

    def entries(self):
        return [{"id": "long", "title": "Ransom - Song", "channel": "Ransom - Topic", "duration": 330},
                {"id": "right", "title": "Ransom - Song", "channel": "Ransom - Topic", "duration": 200}]

    def test_the_nearest_length_wins_among_results_that_fit(self):
        from tagcast.youtube import best_video
        entries = [{"id": "far", "title": "Ransom - Song", "channel": "Ransom - Topic", "duration": 228},
                   {"id": "near", "title": "Ransom - Song", "channel": "Ransom - Topic", "duration": 201}]
        self.assertEqual(best_video(entries, "Ransom", "Song", 200)["id"], "near")
        self.assertEqual(best_video(entries, "Ransom", "Song", 0)["id"], "far")  # no length known: the old order

    def test_a_video_of_the_wrong_length_is_left_out(self):
        from tagcast.youtube import best_video
        self.assertEqual(best_video(self.entries(), "Ransom", "Song", 200)["id"], "right")

    def test_the_song_length_reaches_the_youtube_search(self):
        from tagcast.youtube import YouTube
        worker = YouTube.__new__(YouTube)
        seen = {}
        worker._music_song = lambda artist, title, seconds=0, skip=(): seen.setdefault("seconds", seconds) and self.entries()[1]
        worker._submit = lambda items: {"queued": 1}
        worker._item = lambda *a, **k: {}
        worker.add_song("Ransom", "Song", "", seconds=200)
        self.assertEqual(seen["seconds"], 200)

    def test_a_page_song_takes_its_length_only_from_the_same_title(self):
        pages = PageList(LocalStudio())
        rows = {"data": [{"artist": {"name": "Ransom"}, "title": "Other Song", "album": {"title": "A"}, "duration": 111},
                         {"artist": {"name": "Ransom"}, "title": "Song", "album": {"title": "B"}, "duration": 200}]}
        pages.studio.discography.http = type("H", (), {"json": lambda self, *a, **k: rows})()
        self.assertEqual(pages._song_facts("Ransom", "Song"), ("A", 200))
