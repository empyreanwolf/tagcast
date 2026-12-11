"""fork v157: what happened to each link pasted on the Missing tab."""

import time
import unittest

from tagcast import pasted
from tagcast.anylinks import AnyLinks
from tagcast.moresources import MoreSources

from test_wishlist import LocalStudio

URL = "https://www.youtube.com/watch?v=abc"


class PastedLinkTests(unittest.TestCase):
    def setUp(self):
        self.studio = LocalStudio()
        self.manager = self.studio.download_manager
        self.links = AnyLinks(self.studio)
        self.manager.pasted.start(URL)

    def submit(self, title="Thieves", artist="Eddie Kaine", **more):
        with pasted.tag(URL):
            self.manager.submit([{"kind": "song", "title": title, "artist": artist, **more}], "more")
        self.manager.pasted.result(URL, True, "1 queued")

    def line(self):
        return self.links.status()["lines"][0]

    def test_a_link_is_reading_until_something_comes_of_it(self):
        self.assertEqual((self.line()["url"], self.line()["state"]), (URL, "reading"))

    def test_downloading_then_saved_and_it_offers_the_matching_wish(self):
        wish = self.studio.wishlist.add("album", "Eddie Kaine & BhramaBull", "Thieves")
        self.studio.wishlist.add("album", "Somebody Else", "Thieves")
        self.submit()
        self.assertEqual((self.line()["state"], self.line()["wishes"]), ("downloading", []))
        self.manager.update_item(self.manager.state["queue"][-1]["id"], state="done")
        self.manager.queue_view()  # the queue forgets finished songs; the line must not
        line = self.line()
        self.assertEqual((line["state"], line["done"], line["total"], line["title"]), ("done", 1, 1, "Thieves · Eddie Kaine"))
        self.assertEqual([(w["id"], w["title"]) for w in line["wishes"]], [(wish["id"], "Thieves")])
        self.assertEqual(len(self.studio.wishlist.view()["items"]), 2)  # only you remove a wish

    def test_a_failed_download_says_why(self):
        self.submit()
        self.manager.update_item(self.manager.state["queue"][-1]["id"], state="failed", note="Video unavailable")
        self.assertEqual((self.line()["state"], self.line()["note"]), ("failed", "Video unavailable"))

    def test_a_link_that_cannot_be_read_says_why(self):
        self.manager.pasted.result(URL, False, "Private video")
        self.assertEqual((self.line()["state"], self.line()["note"]), ("failed", "Private video"))

    def test_a_song_you_may_have_needs_your_decision_then_follows_your_choice(self):
        self.manager.state["history"].append({"title": "Thieves", "artists": ["Eddie Kaine"], "album": "X", "when": time.time()})
        self.submit()
        self.assertEqual(self.line()["state"], "decide")
        self.manager.decide([self.manager.state["held"][0]["id"]], "download")
        self.assertEqual(self.line()["state"], "downloading")

    def test_pasting_a_link_already_queued_follows_the_waiting_song(self):
        self.manager.submit([{"kind": "song", "title": "Thieves", "artist": "Eddie Kaine"}], "more")
        self.submit()
        self.assertEqual(self.line()["state"], "downloading")
        self.assertEqual(len(self.manager.state["queue"]), 1)

    def test_a_removed_item_is_not_called_downloading_and_clear_empties_the_list(self):
        self.submit()
        self.manager.remove([self.manager.state["queue"][-1]["id"]])
        self.assertEqual(self.line()["state"], "skipped")
        self.assertEqual(self.links.clear()["lines"], [])

    def test_more_sources_marks_what_a_link_queued(self):
        more = MoreSources(self.studio)
        more.ensure_worker = lambda: None
        more._add_link = lambda url, site, mode: (more.manager.submit([{"kind": "song", "title": "T", "artist": "A"}], "more"),
                                                  {"line": url, "ok": True, "note": "1 queued"})[1]
        job = {"results": [], "done": 0, "state": "running"}
        more._run_links(job, [URL], "song")
        self.assertEqual((self.line()["state"], self.line()["total"]), ("downloading", 1))


if __name__ == "__main__":
    unittest.main()
