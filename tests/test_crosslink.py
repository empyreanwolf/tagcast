"""fork v167: links from Tidal, Apple Music, Deezer, Amazon Music and song.link; Deezer's ISRC and length."""

import json
import unittest

from test_discography import LocalStudio

from tagcast import crosslink
from tagcast.youtube import YouTube


class Response:
    def __init__(self, body, status=200, url="", headers=None):
        self.body, self.status_code, self.url, self.headers = body, status, url, headers or {}

    @property
    def text(self):
        return self.body if isinstance(self.body, str) else json.dumps(self.body)

    def json(self):
        return self.body if not isinstance(self.body, str) else json.loads(self.body)


def page(entity, links):
    data = {"props": {"pageProps": {"pageData": {"entityData": entity, "sections": [
        {"links": [{"platform": k, "url": v} for k, v in links.items()]}]}}}}
    return f'<html><script id="__NEXT_DATA__" type="application/json">{json.dumps(data)}</script></html>'


def video(title, channel, seconds=200, vid="abc"):
    return {"id": vid, "title": title, "channel": channel, "duration": seconds}


class LinkTests(unittest.TestCase):
    def test_which_links_count(self):
        for url in ["https://tidal.com/browse/track/1", "https://listen.tidal.com/album/2", "https://music.apple.com/us/album/x/1",
                    "https://www.deezer.com/en/track/3", "https://deezer.page.link/abc", "https://music.amazon.com/albums/B00",
                    "https://open.qobuz.com/album/x", "https://song.link/s/abc", "https://album.link/a/1"]:
            self.assertTrue(crosslink.is_music_link(url), url)
        for url in ["https://www.youtube.com/watch?v=x", "https://open.spotify.com/track/x", "https://example.com/music",
                    "https://www.amazon.com/dp/B00"]:
            self.assertFalse(crosslink.is_music_link(url), url)

    def test_a_deezer_album_lists_its_songs_with_isrc_and_length(self):
        def get(url, **kw):
            self.assertEqual(url, "https://api.deezer.com/album/302127")
            return Response({"title": "Discovery", "artist": {"name": "Daft Punk"}, "tracks": {"data": [
                {"title": "One More Time", "isrc": "GBDUW0000053", "duration": 320, "artist": {"name": "Daft Punk"}},
                {"title": "Aerodynamic", "isrc": "GBDUW0000054", "duration": 212, "artist": {"name": "Daft Punk"}}]}})
        info = crosslink.resolve("https://www.deezer.com/fr/album/302127", get)
        self.assertEqual((info["kind"], info["title"], info["artist"]), ("album", "Discovery", "Daft Punk"))
        self.assertEqual([(t["title"], t["isrc"], t["duration"], t["number"]) for t in info["tracks"]],
                         [("One More Time", "GBDUW0000053", 320, 1), ("Aerodynamic", "GBDUW0000054", 212, 2)])

    def test_an_apple_music_song_inside_an_album_link(self):
        def get(url, params=None, **kw):
            self.assertEqual(params["id"], "1440857795")
            return Response({"results": [{"wrapperType": "track", "trackName": "Banana Pancakes", "artistName": "Jack Johnson",
                                          "trackTimeMillis": 191000, "collectionName": "In Between Dreams"}]})
        info = crosslink.resolve("https://music.apple.com/us/album/in-between-dreams/1440857781?i=1440857795", get)
        self.assertEqual((info["kind"], info["artist"], info["title"], info["duration"]), ("song", "Jack Johnson", "Banana Pancakes", 191))

    def test_a_tidal_song_through_song_link_then_deezer(self):
        calls = []

        def get(url, **kw):
            calls.append(url)
            if url.startswith("https://song.link/"):
                return Response(page({"type": "song", "title": "Internal Calm", "artistName": "Afterhour Chillout",
                                      "isrc": "PLL431541907"}, {"tidal": "https://listen.tidal.com/track/1", "deezer": "https://www.deezer.com/track/9"}),
                                url="https://song.link/t/1")
            return Response({"title": "Internal Calm", "isrc": "PLL431541907", "duration": 240, "artist": {"name": "Afterhour Chillout"}})
        info = crosslink.resolve("https://tidal.com/browse/track/1", get)
        self.assertEqual((info["kind"], info["title"], info["isrc"], info["duration"]), ("song", "Internal Calm", "PLL431541907", 240))
        self.assertEqual(calls[1], "https://api.deezer.com/track/9")

    def test_song_link_without_deezer_still_names_the_song(self):
        get = lambda url, **kw: Response(page({"type": "song", "title": "A", "artistName": "B", "isrc": "X"}, {}), url="https://song.link/t/1")
        self.assertEqual(crosslink.resolve("https://tidal.com/browse/track/1", get)["via"], "song.link")

    def test_an_unknown_link_is_a_clear_error(self):
        get = lambda url, **kw: Response("<html></html>", url="https://song.link/not-found")
        with self.assertRaises(crosslink.LinkError):
            crosslink.resolve("https://tidal.com/browse/track/1", get)

    def test_apple_playlists_are_refused_with_a_reason(self):
        with self.assertRaisesRegex(crosslink.LinkError, "playlists"):
            crosslink.resolve("https://music.apple.com/us/playlist/x/pl.abc123", lambda *a, **k: None)


class DeezerSongTests(unittest.TestCase):
    def setUp(self):
        crosslink._cache.clear()

    def test_only_the_same_artist_and_version_count(self):
        rows = {"data": [
            {"title": "Stronger (A-Trak Remix)", "isrc": "R", "duration": 300, "artist": {"name": "Kanye West"}},
            {"title": "Stronger", "isrc": "COVER", "duration": 200, "artist": {"name": "DJ Playback"}},
            {"title": "Stronger", "isrc": "USUM70741299", "duration": 312, "artist": {"name": "Kanye West"}}]}
        get = lambda url, params=None, **kw: Response(rows)
        self.assertEqual(crosslink.deezer_song("Kanye West; Daft Punk", "Stronger", get)["isrc"], "USUM70741299")
        self.assertEqual(crosslink.deezer_song("Kanye West", "Stronger (A-Trak Remix)", get)["isrc"], "R")
        self.assertIsNone(crosslink.deezer_song("Kanye West", "Stronger (Live)", get))

    def test_an_outage_is_not_remembered(self):
        calls = []

        def get(url, params=None, **kw):
            calls.append(1)
            return Response({}, status=500)
        self.assertIsNone(crosslink.deezer_song("A", "B", get))
        self.assertIsNone(crosslink.deezer_song("A", "B", get))
        self.assertEqual(len(calls), 2)


class IsrcSearchTests(unittest.TestCase):
    def studio(self, search, deezer):
        studio = LocalStudio()
        studio.youtube = YouTube(studio, search=search, fetch_audio=lambda *a: None, deezer=deezer)
        studio.youtube.ensure_worker = lambda: None
        return studio

    def test_the_isrc_finds_the_exact_recording_first(self):
        queries = []

        def search(q, playlists=False):
            queries.append(q)
            if "GBAYE0000267" in q:
                return [video("Yellow", "Coldplay - Topic", 266, vid="isrc")]
            return [video("Coldplay - Yellow (Live in Buenos Aires)", "Coldplay", 400, vid="live")]
        yt = self.studio(search, lambda a, t: {"isrc": "GBAYE0000267", "duration": 266}).youtube
        self.assertEqual(yt.find_song("Coldplay", "Yellow")["id"], "isrc")
        # v169: the name search (with the known length) runs first; only its miss asks for the ISRC
        self.assertTrue(any("GBAYE0000267" in q for q in queries))
        self.assertEqual(len(queries), len(set(queries)), "no query is asked twice in one lookup")

    def test_a_good_name_match_skips_the_isrc_search(self):
        queries = []

        def search(q, playlists=False):
            queries.append(q)
            return [video("Yellow", "Coldplay - Topic", 267, vid="name")]
        yt = self.studio(search, lambda a, t: {"isrc": "GBAYE0000267", "duration": 266}).youtube
        self.assertEqual(yt.find_song("Coldplay", "Yellow")["id"], "name")
        self.assertFalse(any("GBAYE0000267" in q for q in queries))

    def test_the_known_length_picks_the_studio_version(self):
        def search(q, playlists=False):
            if "music.youtube.com" in q:
                return []
            return [video("Coldplay - Yellow", "Coldplay", 420, vid="long"), video("Coldplay - Yellow", "Coldplay", 268, vid="right")]
        yt = self.studio(search, lambda a, t: {"isrc": "", "duration": 266}).youtube
        self.assertEqual(yt.find_song("Coldplay", "Yellow")["id"], "right")

    def test_a_wrong_deezer_length_falls_back_to_the_plain_search(self):
        search = lambda q, playlists=False: [] if "music.youtube.com" in q else [video("Coldplay - Yellow", "Coldplay", 500, vid="only")]
        yt = self.studio(search, lambda a, t: {"isrc": "", "duration": 266}).youtube
        self.assertEqual(yt.find_song("Coldplay", "Yellow")["id"], "only")

    def test_deezer_failing_never_stops_the_search(self):
        def boom(a, t):
            raise RuntimeError("down")
        search = lambda q, playlists=False: [video("Yellow", "Coldplay - Topic", 266, vid="v")]
        self.assertEqual(self.studio(search, boom).youtube.find_song("Coldplay", "Yellow")["id"], "v")


class PastedMusicLinkTests(unittest.TestCase):
    def test_a_deezer_album_link_queues_the_youtube_album(self):
        from unittest import mock
        studio = LocalStudio()
        added = []

        class FakeYT:
            def add_album(self, artist, album, expected=None):
                added.append((artist, album, expected))
                return {"queued": expected}
        studio.youtube = FakeYT()
        from tagcast.moresources import MoreSources
        more = MoreSources.__new__(MoreSources)
        more.studio = studio
        info = {"kind": "album", "title": "Discovery", "artist": "Daft Punk", "via": "Deezer",
                "tracks": [{"title": "One More Time", "artist": "Daft Punk"}] * 14}
        with mock.patch.object(crosslink, "resolve", lambda url: info):
            result = more._add_music_link("https://www.deezer.com/album/302127")
        self.assertEqual(added, [("Daft Punk", "Discovery", 14)])
        self.assertTrue(result["ok"])
        self.assertIn("14 queued (Discovery) (read via Deezer)", result["note"])

    def test_a_playlist_queues_each_song_and_names_the_misses(self):
        from unittest import mock

        from tagcast.library import LibraryError
        studio = LocalStudio()

        class FakeYT:
            def add_song(self, artist, title, **kw):
                if title == "Nope":
                    raise LibraryError("no official audio")
                return {"queued": 1}
        studio.youtube = FakeYT()
        from tagcast.moresources import MoreSources
        more = MoreSources.__new__(MoreSources)
        more.studio = studio
        info = {"kind": "playlist", "title": "Mix", "artist": "", "via": "Deezer",
                "tracks": [{"title": "Yes", "artist": "A"}, {"title": "Nope", "artist": "B"}]}
        with mock.patch.object(crosslink, "resolve", lambda url: info):
            result = more._add_music_link("https://www.deezer.com/playlist/1")
        self.assertIn("1 of 2 queued (Mix)", result["note"])
        self.assertIn("not found: B - Nope", result["note"])


if __name__ == "__main__":
    unittest.main()


class MoreLyricsSourceTests(unittest.TestCase):
    """fork v167: lrc.red (word-by-word), QQ Music and Kugou in Now playing."""

    class Session:
        def __init__(self, answers):
            self.answers, self.cookies, self.headers, self.trust_env = answers, type("C", (), {"clear": lambda s: None})(), {}, True

        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

        def get(self, url, params=None, **kw):
            body, ctype = self.answers(url, params or {})
            return FakeResponse(body, ctype)

        def close(self):
            pass

    def run_with(self, fetch, track, answers):
        from unittest import mock

        from tagcast import playback_lyrics as pl
        with mock.patch.object(pl, "_session", lambda headers=None: self.Session(answers)):
            return fetch(track, "")

    def test_lrc_red_gives_word_timing_for_the_recording_nearest_in_length(self):
        from tagcast import playback_lyrics as pl
        ttml = ('<tt xmlns="http://www.w3.org/ns/ttml"><body dur="4:26.773"><div begin="33.522" end="49.8">'
                '<p begin="33.522" end="35.789"><span begin="33.522" end="33.838">Look</span> <span begin="33.838" end="35.789">up</span></p>'
                '<p begin="36.2" end="40"><span begin="36.2" end="40">Yes</span></p></div></body></tt>')
        seen = []

        def answers(url, params):
            seen.append(url)
            if url.endswith("search.json"):
                return {"hits": [{"isrc": "GBAYE1202183", "title": "Yellow (Live)", "artist": "Coldplay", "duration": 411.9},
                                 {"isrc": "GBAYE1600170", "title": "Yellow", "artist": "Coldplay", "duration": 290.0},
                                 {"isrc": "GBAYE0000267", "title": "Yellow", "artist": "Coldplay", "duration": 266.7}]}, "application/json"
            return ttml, "application/ttml+xml"
        result = self.run_with(pl.fetch_lrcred, {"title": "Yellow", "artist": "Coldplay", "length": 266.0}, answers)
        self.assertEqual((result["status"], result["source"]), ("ready", "lrcred"))
        self.assertEqual(seen[1], "https://lrc.red/s/GBAYE0000267.ttml")
        self.assertEqual([w["text"] for w in result["lines"][0]["words"]], ["Look ", "up"])

    def test_kugou_drops_the_title_and_credit_lines(self):
        import base64

        from tagcast import playback_lyrics as pl
        lrc = "[ti:晴天]\n[00:00.00]周杰伦 - 晴天\n[00:02.04]词：周杰伦\n[00:03.32]曲：周杰伦\n[00:29.18]故事的小黄花\n[02:00.00]从出生那年就飘着\n"

        def answers(url, params):
            if url.endswith("search"):
                return {"candidates": [{"id": "34988004", "accesskey": "383D2983B550D9A0AAB8FD92EE4E2286", "song": "晴天",
                                        "singer": "周杰伦", "duration": 269000}]}, "application/json"
            return {"status": 200, "content": base64.b64encode(lrc.encode()).decode()}, "application/json"
        result = self.run_with(pl.fetch_kugou, {"title": "晴天", "artist": "周杰倫", "length": 269.0}, answers)
        self.assertEqual([line["text"] for line in result["lines"]], ["故事的小黄花", "从出生那年就飘着"])

    def test_qq_music_skips_a_song_of_another_length(self):
        from tagcast import playback_lyrics as pl
        calls = []

        def answers(url, params):
            calls.append(url)
            if "smartbox" in url:
                return {"code": 0, "data": {"song": {"itemlist": [{"id": "97773", "mid": "0039MnYb0qxYhV", "name": "晴天", "singer": "周杰伦"}]}}}, "text/html"
            return {"code": 0, "data": [{"interval": 120}]}, "text/html"
        result = self.run_with(pl.fetch_qqmusic, {"title": "晴天", "artist": "周杰倫", "length": 269.0}, answers)
        self.assertEqual(result["status"], "missing")
        self.assertFalse(any("lyric" in c for c in calls))


class FakeResponse:
    def __init__(self, body, ctype):
        self.status_code, self.headers = 200, {"Content-Type": ctype}
        self.data = (body if isinstance(body, str) else json.dumps(body)).encode()

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def iter_content(self, size):
        yield self.data


class PageHtmlTests(unittest.TestCase):
    """fork v168: a Facebook video page's meta tags (with line breaks inside) were read as albums."""

    def test_meta_tags_with_line_breaks_are_not_text(self):
        from tagcast.pagelist import candidates_from_lines, html_to_lines
        html = ('<html><head><title>Cormega Mixtape\nAngel Dust [ Havoc Of Mobb Deep ] GETO MUSIC</title>'
                '<meta property="og:title" content="Cormega Hustler/Rapper Mixtape [HQ Bass] \nAngel Dust [ Havoc Of Mobb Deep ] GETO MUSIC" />'
                '<meta name="twitter:description" content="x\ny" /></head><body><div class="x\n y">hi</div>'
                '<ul><li>Nas - Illmatic</li><li>Mobb Deep - The Infamous</li></ul></body></html>')
        lines = html_to_lines(html)
        self.assertFalse([line for line in lines if "meta" in line or "GETO" in line or 'content="' in line])
        self.assertEqual([(c["artist"], c["album"]) for c in candidates_from_lines(lines)],
                         [("Nas", "Illmatic"), ("Mobb Deep", "The Infamous")])

    def test_html_junk_is_never_a_wish(self):
        from tagcast.library import LibraryError
        from tagcast.wishlist import Wishlist
        studio = LocalStudio()
        junk = {"id": "a", "key": "k", "kind": "album", "artist": "Angel Dust", "title": 'GETO MUSIC" /><meta name="twitter:description" content="x'}
        studio._write("wishlist.json", {"items": [junk, {**junk, "id": "b", "title": "Real Album"}]})
        wishes = Wishlist(studio, scheduler=False)
        self.assertEqual([i["title"] for i in wishes.state["items"]], ["Real Album"])
        with self.assertRaises(LibraryError):
            wishes.add("album", "Angel Dust", 'GETO MUSIC" />')


class FileBusyTests(unittest.TestCase):
    """fork v168: Windows' "file is being used by another process" gets one more try, then a clear message."""

    def test_busy_file_is_retried_once_then_explained(self):
        import sys
        import tempfile
        import types
        from pathlib import Path
        from unittest import mock

        from tagcast.source_worker import JobFailed
        from tagcast.youtube import YtdlpWorker
        calls = []

        class FakeYDL:
            def __init__(self, opts):
                self.folder = Path(opts["outtmpl"]).parent

            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

            def extract_info(self, url, download=True):
                calls.append(url)
                if len(calls) == 1:
                    raise Exception("ERROR: Unable to download video: [WinError 32] The process cannot access the file "
                                    "because it is being used by another process: 'C:\\\\Music\\\\_incomplete\\\\split-1'")
                (self.folder / "audio.mp3").write_bytes(b"x")
                return {"title": "ok"}
        fake = types.SimpleNamespace(YoutubeDL=FakeYDL, utils=types.SimpleNamespace(DownloadError=type("DE", (Exception,), {})))
        worker = YtdlpWorker.__new__(YtdlpWorker)
        folder = Path(tempfile.mkdtemp()) / "yt-1"
        with mock.patch.dict(sys.modules, {"yt_dlp": fake}), mock.patch("tagcast.youtube.time.sleep", lambda s: None), \
                mock.patch("tagcast.youtube.ffmpeg_path", lambda: None):
            file, info = worker._yt_fetch("https://youtu.be/x", folder, lambda d: None)
            self.assertEqual((Path(file).name, len(calls)), ("audio.mp3", 2))
            calls.clear()
            calls.append("already failed once")
            FakeYDL.extract_info = lambda self, url, download=True: (_ for _ in ()).throw(Exception("[WinError 32] being used by another process"))
            with self.assertRaisesRegex(JobFailed, "Windows kept a download file open"):
                worker._yt_fetch("https://youtu.be/x", folder, lambda d: None)
