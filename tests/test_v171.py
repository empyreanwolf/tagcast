"""fork v171: every link box keeps a "Your links" list, saved across restarts."""

import unittest

from tagcast import pasted


class BoardTests(unittest.TestCase):
    def test_lines_belong_to_their_box(self):
        b = pasted.Board()
        b.start("https://a", "more")
        b.start("https://b", "bandcamp")
        b.start("https://c")
        self.assertEqual([l["url"] for l in b.view(set(), [], "more")], ["https://a"])
        self.assertEqual([l["url"] for l in b.view(set(), [], "bandcamp")], ["https://b"])
        self.assertEqual([l["url"] for l in b.view(set(), [], "missing")], ["https://c"])
        b.clear("more")
        self.assertEqual(len(b.view(set(), [])), 2)

    def test_saved_and_linked_back_to_the_queue_after_a_restart(self):
        saved = {}
        b = pasted.Board(save=lambda data: saved.update(data))
        b.start("https://list", "more")
        live = {"id": "r1", "title": "One", "artist": "A", "state": "queued"}
        done = {"id": "r2", "title": "Two", "artist": "A", "state": "done"}
        b.add("https://list", live)
        b.add("https://list", done)
        b.result("https://list", True, "")
        b.start("https://half", "more")  # still being read when Tagcast stops
        again = pasted.Board(saved=saved)
        queue_row = {"id": "r1", "title": "One", "artist": "A", "state": "active"}
        again.relink([queue_row])
        line = next(l for l in again.view({"r1"}, [], "more") if l["url"] == "https://list")
        self.assertEqual((line["state"], line["done"], line["total"]), ("downloading", 1, 2))
        self.assertEqual([s["state"] for s in line["songs"]], ["busy", "done"])
        queue_row["state"] = "done"   # the worker finishes it after the restart: the line follows
        line = next(l for l in again.view(set(), [], "more") if l["url"] == "https://list")
        self.assertEqual((line["state"], line["done"]), ("done", 2))
        half = next(l for l in again.view(set(), [], "more") if l["url"] == "https://half")
        self.assertEqual(half["state"], "failed")
        self.assertIn("restarted", half["note"])

    def test_a_list_waiting_for_your_choice_is_not_failed(self):
        b = pasted.Board()
        b.start("https://yt/list", "more")
        b.result("https://yt/list", True, "Choose: this song or the whole list", choose=True)
        self.assertEqual(b.view(set(), [], "more")[0]["state"], "choose")

    def test_each_box_keeps_its_newest_hundred(self):
        b = pasted.Board()
        for i in range(105):
            b.start(f"https://m/{i}", "more")
        b.start("https://bc", "bandcamp")
        self.assertEqual(len(b.view(set(), [], "more")), 100)
        self.assertEqual(len(b.view(set(), [], "bandcamp")), 1)


class BoxWiringTests(unittest.TestCase):
    def studio(self):
        class Manager:
            pass
        manager = Manager()
        manager.pasted = pasted.Board()
        return type("Studio", (), {"download_manager": manager})()

    def test_bandcamp_box_line_says_what_was_found_and_counts_what_it_queues(self):
        from tagcast.bandcamp import Bandcamp
        studio = self.studio()
        bc = Bandcamp.__new__(Bandcamp)
        bc.studio = studio
        bc.discography = lambda url: {"base": url, "releases": ["https://x.bandcamp.com/album/a", "https://x.bandcamp.com/album/b"]}
        bc.add = lambda url, nums=None: (studio.download_manager.pasted.add(pasted.current(), {"id": "q1", "title": "A", "state": "queued"}), {"queued": 1, "held": 0})[1]
        bc.discography_for_box("https://x.bandcamp.com")
        line = studio.download_manager.pasted.view({"q1"}, [], "bandcamp")[0]
        self.assertIn("2 releases found", line["note"])
        bc.add_for_link("https://x.bandcamp.com/album/a", None, "https://x.bandcamp.com")
        line = studio.download_manager.pasted.view({"q1"}, [], "bandcamp")[0]
        self.assertEqual((line["state"], line["total"]), ("downloading", 1))

    def test_a_bandcamp_link_that_fails_shows_why(self):
        from tagcast.bandcamp import Bandcamp, BandcampError
        studio = self.studio()
        bc = Bandcamp.__new__(Bandcamp)
        bc.studio = studio

        def boom(url):
            raise BandcampError("Bandcamp has no page at https://nope.")
        bc.discography = boom
        with self.assertRaises(BandcampError):
            bc.discography_for_box("https://nope.bandcamp.com")
        line = studio.download_manager.pasted.view(set(), [], "bandcamp")[0]
        self.assertEqual(line["state"], "failed")
        self.assertIn("no page", line["note"])


if __name__ == "__main__":
    unittest.main()
