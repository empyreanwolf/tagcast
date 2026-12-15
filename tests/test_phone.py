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
