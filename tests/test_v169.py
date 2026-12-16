"""fork v169: fixes found in the user's activity log."""

import tempfile
import time
import unittest
from pathlib import Path


class GalaxyDownTests(unittest.TestCase):
    def test_a_galaxy_outage_skips_galaxy_for_the_next_songs(self):
        from tagcast import discography
        from tagcast.galaxy import GalaxyError
        discography.Discography._galaxy_down(GalaxyError("GD Studio: HTTP 521 (gave up after 3 retries)"))
        self.assertTrue(discography.Discography._galaxy_paused())
        self.assertGreater(discography._galaxy_block["until"], time.time() + 200)
        self.assertIn("HTTP 521", discography.Discography._galaxy_pause_note())

    def test_a_plain_galaxy_error_does_not_pause(self):
        from tagcast import discography
        from tagcast.galaxy import GalaxyError
        discography.Discography._galaxy_down(GalaxyError("GD Studio: unexpected answer"))
        self.assertFalse(discography.Discography._galaxy_paused())


class GoneFileTests(unittest.TestCase):
    def test_rows_for_deleted_files_are_dropped_but_an_unplugged_drive_is_not(self):
        from tagcast.tagclean import _file_gone
        music = Path(tempfile.mkdtemp())
        (music / "Artist" / "Album").mkdir(parents=True)
        here = music / "Artist" / "Album" / "01.mp3"
        here.write_bytes(b"x")
        self.assertFalse(_file_gone(here))
        self.assertTrue(_file_gone(music / "Artist" / "Album" / "02.mp3"))
        self.assertTrue(_file_gone(music / "Artist" / "Gone Album" / "01.mp3"))  # album folder removed after upload
        self.assertFalse(_file_gone("/no/such/drive/Artist/Album/01.mp3"))


class BandcampRetryTests(unittest.TestCase):
    def test_a_404_on_a_real_album_is_asked_again_once(self):
        from tagcast.bandcamp import Bandcamp
        answers = [404, 200]
        calls = []

        def get(url):
            calls.append(url)
            return type("R", (), {"status_code": answers.pop(0), "text": "<html>ok</html>"})()
        b = Bandcamp.__new__(Bandcamp)
        b.get, b._pages, b._last, b.pace, b.retry_404 = get, __import__("collections").OrderedDict(), 0.0, 0, 0
        import threading
        b._page_lock = threading.Lock()
        self.assertEqual(b.page("https://oddisee.bandcamp.com/album/the-iceberg"), "<html>ok</html>")
        self.assertEqual(len(calls), 2)


class SplitWithoutTracklistTests(unittest.TestCase):
    def test_the_videos_own_times_are_used_when_nothing_is_pasted(self):
        from tagcast.moresources import MoreSources
        more = MoreSources.__new__(MoreSources)
        more.studio = type("S", (), {"youtube": None})()
        more.split_plans, more._link_lock = {}, __import__("threading").Lock()
        started = []
        more._run_plan = lambda plan, tracks, other: started.append(tracks)
        import threading
        real = threading.Thread

        class Now:
            def __init__(self, target, args, **kw):
                self.target, self.args = target, args

            def start(self):
                self.target(*self.args)
        threading.Thread = Now
        try:
            job = more.plan_split("https://www.youtube.com/watch?v=7sy7gg7BeLI", "https://www.youtube.com/watch?v=7sy7gg7BeLI", method="youtube")
        finally:
            threading.Thread = real
        self.assertEqual(job["state"], "running")
        self.assertEqual(started, [[]], "an empty list: _run_plan takes the video's own chapters")


if __name__ == "__main__":
    unittest.main()


class PageLayoutTests(unittest.TestCase):
    def test_block_spans_buttons_and_play_counts_are_not_glued_to_names(self):
        from tagcast.pagelist import html_to_lines
        html = ('<ul><li><span class="block truncate">Proof - When I Was Young <span>[V2]</span></span>'
                '<span class="block text-xs"><a href="/x">Independent&#x27;s Day</a> · 1 plays</span>'
                '<button>Play</button><span class="sr-only">Play track</span></li>'
                '<li>Nas - Illmatic · Leaked May 21, 2014</li></ul>')
        lines = html_to_lines(html)
        self.assertIn("• Proof - When I Was Young [V2]", lines)
        self.assertIn("Independent's Day", lines)
        self.assertIn("• Nas - Illmatic", lines)
        self.assertFalse([line for line in lines if "Play" in line or "plays" in line])
