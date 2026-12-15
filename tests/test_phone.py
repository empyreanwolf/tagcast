"""fork v162: the phone queue."""

import unittest
from types import SimpleNamespace
from unittest import mock

from tagcast.library import LibraryError
from tagcast.phone import PhoneQueue


class Wish:
    def __init__(self):
        self.items, self.retried, self.updated = {}, [], []

    def add(self, kind, artist, title, album="", note="", **k):
        if title == "Vinyl":
            raise LibraryError("Vinyl releases are left out.")
        item = {"id": f"w{len(self.items)}", "kind": kind, "artist": artist, "title": title, "note": note}
        self.items[item["id"]] = item
        return item

    def view(self): return {"items": list(self.items.values())}
    def retry(self, ids): self.retried.append(list(ids))
    def _update(self, i, **f): self.updated.append((i, f))


def make():
    store = {}
    links = SimpleNamespace(pasted=[], paste=lambda text: links.pasted.append(text), status=lambda: {"lines": links.lines}, lines=[])
    studio = SimpleNamespace(_read=lambda name: store.get(name), _write=lambda name, data: store.update({name: data}),
                             wishlist=Wish(), anylinks=links)
    return PhoneQueue(studio), studio


ITEMS = [{"id": "a", "type": "song", "artist": "Ransom", "title": "Song"},
         {"id": "b", "type": "album", "artist": "Ransom", "title": "Album"},
         {"id": "c", "type": "link", "url": "https://open.spotify.com/track/x"},
         {"id": "d", "type": "artist", "artist": "Ransom"}]


class PhoneQueueTests(unittest.TestCase):
    def test_every_kind_is_handled(self):
        queue, studio = make()
        out = queue.receive(ITEMS)
        self.assertEqual([i["state"] for i in out["items"][::-1]], ["looking", "looking", "done", "review"])
        self.assertEqual(studio.wishlist.retried, [["w0", "w1"]])
        self.assertEqual(studio.anylinks.pasted, ["https://open.spotify.com/track/x"])
        self.assertEqual([p["artist"] for p in out["pending_artists"]], ["Ransom"])

    def test_sending_again_adds_nothing(self):
        queue, studio = make()
        queue.receive(ITEMS)
        queue.receive(ITEMS)
        self.assertEqual(len(studio.wishlist.items), 2)
        self.assertEqual(len(queue.status()["items"]), 4)

    def test_a_found_song_is_done_and_a_refused_one_says_why(self):
        queue, studio = make()
        queue.receive([{"id": "a", "type": "song", "artist": "R", "title": "S"}, {"id": "v", "type": "song", "artist": "R", "title": "Vinyl"}])
        studio.wishlist.items.clear()
        by = {i["id"]: i for i in queue.status()["items"]}
        self.assertEqual((by["a"]["state"], by["v"]["state"], by["v"]["note"]), ("done", "failed", "Vinyl releases are left out."))

    def test_an_artist_leaves_the_review_list_when_opened(self):
        queue, _ = make()
        queue.receive(ITEMS)
        self.assertEqual(queue.finish("d")["pending_artists"], [])

    def test_bad_input_is_refused_or_skipped(self):
        queue, _ = make()
        self.assertRaises(LibraryError, queue.receive, [])
        self.assertEqual(queue.receive([{"id": "x", "type": "song", "artist": "", "title": "S"}, {"type": "nope"}, "junk"])["items"], [])


if __name__ == "__main__":
    unittest.main()


class LibraryKeysTests(unittest.TestCase):
    """fork v163: the list of songs and albums you own, for the phone's "Have it" tag."""

    def lib(self):
        names = {1: "Ransom", 2: "Björk", 3: "The Roots"}
        tracks = {10: {"title": "Song (feat. Guest)", "artist_id": 1, "album_id": 100},
                  11: {"title": "Hyperballad", "artist_id": 2, "album_id": 101},
                  12: {"title": "Gone", "artist_id": 3, "album_id": 102, "trashed": True}}
        albums = {100: {"name": "Alb", "artist_id": 1}, 101: {"name": "Post", "artist_id": 2}, 102: {"name": "Gone LP", "artist_id": 3}}
        return SimpleNamespace(tracks=tracks, albums=albums, artist_name=lambda i: names[i])

    def test_keys_ignore_case_accents_features_and_trashed(self):
        queue, studio = make()
        studio._library = lambda: (self.lib(), 1)
        out = queue.library_keys()
        self.assertEqual(sorted(out["songs"]), ["bjork|hyperballad", "ransom|song"])
        self.assertEqual(sorted(out["albums"]), ["bjork|post", "ransom|alb"])

    def test_key_helper_matches_the_phone_rules(self):
        from tagcast.phone import have_key
        self.assertEqual(have_key("The Roots", "Don't Say Nuthin' [Remastered 2011]"), "roots|don t say nuthin")
        self.assertEqual(have_key("A & B", "X"), "a and b|x")


class PhoneActionTests(unittest.TestCase):
    """fork v164: Download all albums, Check missing and Check health from the phone's menu."""

    def studio(self):
        calls = []
        queue, studio = make()
        studio._require_client = lambda: None
        studio.discography = SimpleNamespace(get_all=lambda name: calls.append(("all", name)) or {"id": "j1", "name": name})
        studio.completion = SimpleNamespace(scan=lambda: calls.append(("scan",)) or {"progress": {"done": 0, "total": 9}, "albums": [], "scanned": 0},
                                            view=lambda: {"albums": [{}, {}], "scanned": 5, "total": 40, "progress": None})
        studio.service_status = SimpleNamespace(get=lambda refresh=False: {"overall": "degraded", "stale": False, "error": "", "message": "",
            "services": [{"name": "API Server", "state": "operational", "details": ""}, {"name": "Streaming", "state": "outage", "details": "down"}]})
        studio.wishlist.view = lambda: {"items": [{"id": "a"}, {"id": "b"}], "found": [], "progress": None}
        studio.duplicate_cleanup = SimpleNamespace(view=lambda offset=0, limit=10: {"state": "ready", "counts": {"pending": 3, "retained": 3}})
        studio.cleanup = SimpleNamespace(view=lambda offset=0, limit=25: {"state": "empty"})
        return queue, studio, calls

    def test_get_all_starts_the_artists_albums_and_marks_the_item_done(self):
        queue, studio, calls = self.studio()
        queue.receive([{"id": "d", "type": "artist", "artist": "Ransom"}])
        out = queue.command("get-all", artist="Ransom", item="d")
        self.assertEqual(calls, [("all", "Ransom")])
        self.assertIn("Ransom", out["message"])
        self.assertEqual(queue.status()["items"][0]["state"], "done")

    def test_get_all_needs_an_artist_and_unknown_actions_are_refused(self):
        queue, _, _ = self.studio()
        with self.assertRaises(LibraryError): queue.command("get-all", artist="")
        with self.assertRaises(LibraryError): queue.command("format-disk")

    def test_missing_starts_a_scan(self):
        queue, _, calls = self.studio()
        out = queue.command("missing")
        self.assertEqual(calls, [("scan",)])
        self.assertTrue(out["ok"])

    def test_health_sums_it_up_and_survives_a_part_failing(self):
        queue, studio, _ = self.studio()
        out = queue.health()
        self.assertEqual(out["services"]["problems"], ["Streaming: outage"])
        self.assertEqual(out["missing"], {"albums": 2, "scanned": 5})
        self.assertEqual(out["wishlist"], 2)
        self.assertEqual(out["duplicates"], 3)
        studio.completion.view = lambda: (_ for _ in ()).throw(RuntimeError("x"))
        self.assertIsNone(queue.health()["missing"])
