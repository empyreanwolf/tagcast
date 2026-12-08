"""Found via (fork v144): remember which list an artist / album came from, and keep a playlist per list."""

import unittest

from tagcast.found_via import FoundVia
from tagcast.library import Library

from test_library import raw


class Collections:
    """Stands in for Collections: one library copy and a save_playlist that edits it like iBroadcast would."""

    def __init__(self, data):
        self.data = data
        self.saved = []
        self.busy = False

    def library(self):
        return None, Library(self.data)

    def save_playlist(self, body):
        if self.busy:
            from tagcast.library import LibraryError
            raise LibraryError("Another save is still running.")
        self.saved.append(body)
        rows = self.data["library"].setdefault("playlists", {"map": {"name": 0, "tracks": 1}})
        if body["action"] == "create":
            playlist_id = str(100 + len(rows))
            rows[playlist_id] = [body["name"], list(body["tracks"])]
        else:
            playlist_id = str(body["playlist"])
            rows[playlist_id][1] = list(dict.fromkeys([*rows[playlist_id][1], *body["tracks"]]))
        return {"id": playlist_id, "job": "x"}


class Studio:
    def __init__(self, data=None, on=True):
        self.files = {}
        self.config = {"found_via_playlists": on}
        self.collections = Collections(data or raw())

    def _read(self, name):
        return self.files.get(name)

    def _write(self, name, data):
        import copy
        self.files[name] = copy.deepcopy(data)


def item(artist, title, kind="album"):
    return {"artist": artist, "title": title, "kind": kind}


class RecordTests(unittest.TestCase):
    def test_a_source_remembers_each_artist_and_title_once(self):
        fv = FoundVia(Studio(), scheduler=False)
        self.assertEqual(fv.record("Chart: Deezer", [item("Artist A", "Original"), item("Artist A", "Original"), item("Artist B", "Elsewhere", "song")]), 2)
        self.assertEqual(fv.record("Chart: Deezer", [item("artist a", "ORIGINAL")]), 0)
        self.assertEqual(fv.record("Page: Best of 2026", [item("Artist A", "Original")]), 1)  # another list: remembered too
        self.assertEqual([(s["name"], s["count"]) for s in fv.sources()], [("Page: Best of 2026", 1), ("Chart: Deezer", 2)])

    def test_blank_rows_and_overlong_names_are_cleaned(self):
        fv = FoundVia(Studio(), scheduler=False)
        self.assertEqual(fv.record("", [item("Artist A", "Original")]), 0)
        self.assertEqual(fv.record("Chart", [item("", "Original"), item("Artist A", "")]), 0)
        fv.record("x" * 500, [item("Artist A", "Original")])
        self.assertEqual(len(fv.sources()[0]["name"]), 120)

    def test_it_survives_a_restart_and_feeds_the_library_payload(self):
        studio = Studio()
        FoundVia(studio, scheduler=False).record("Chart: Deezer", [item("Artist A", "Original")])
        again = FoundVia(studio, scheduler=False)
        self.assertEqual(again.for_library(), [["Artist A", "Original", "album", "Chart: Deezer"]])


class SyncTests(unittest.TestCase):
    def test_everything_found_in_the_library_goes_into_one_playlist_per_source(self):
        studio = Studio()
        fv = FoundVia(studio, scheduler=False)
        fv.record("Chart: Deezer", [item("Artist A", "Original"), item("Artist B", "Elsewhere", "song"), item("Nobody", "Not Here")])
        result = fv.sync()
        self.assertEqual(result["playlists"], [{"source": "Chart: Deezer", "added": 3, "created": True}])
        body = studio.collections.saved[0]
        self.assertEqual((body["action"], body["name"]), ("create", "Found via: Chart: Deezer"))
        self.assertEqual(sorted(body["tracks"]), ["100", "101", "102"])  # the album's active songs and the song; not the trashed one

    def test_later_arrivals_are_appended_and_nothing_is_written_twice(self):
        studio = Studio()
        fv = FoundVia(studio, scheduler=False)
        fv.record("Chart: Deezer", [item("Artist A", "Original")])
        fv.sync()
        self.assertEqual(fv.sync()["playlists"], [])  # nothing new: no write
        fv.record("Chart: Deezer", [item("Artist A", "Second by A")])
        result = fv.sync()
        self.assertEqual(result["playlists"], [{"source": "Chart: Deezer", "added": 1, "created": False}])
        self.assertEqual((studio.collections.saved[1]["action"], studio.collections.saved[1]["tracks"]), ("append", ["104"]))
        self.assertEqual(studio.collections.saved[1]["before_name"], "Found via: Chart: Deezer")

    def test_a_playlist_you_deleted_is_not_made_again_unless_you_ask(self):
        studio = Studio()
        fv = FoundVia(studio, scheduler=False)
        fv.record("Chart: Deezer", [item("Artist A", "Original")])
        fv.sync()
        del studio.collections.data["library"]["playlists"]["101"]
        fv.record("Chart: Deezer", [item("Artist A", "Second by A")])
        self.assertEqual(fv.sync()["playlists"], [])
        self.assertEqual(len(studio.collections.saved), 1)
        forced = fv.sync(only="Chart: Deezer", force=True)
        self.assertEqual(forced["playlists"][0]["created"], True)

    def test_the_setting_stops_the_automatic_run_but_not_the_label(self):
        studio = Studio(on=False)
        fv = FoundVia(studio, scheduler=False)
        fv.record("Chart: Deezer", [item("Artist A", "Original")])
        self.assertFalse(fv.auto_sync_due())
        self.assertEqual(fv.for_library()[0][3], "Chart: Deezer")
        studio.config["found_via_playlists"] = True
        self.assertTrue(fv.auto_sync_due())

    def test_a_busy_save_is_retried_later_not_lost(self):
        studio = Studio()
        studio.collections.busy = True
        fv = FoundVia(studio, scheduler=False)
        fv.record("Chart: Deezer", [item("Artist A", "Original")])
        self.assertIn("still running", fv.sync()["error"])
        studio.collections.busy = False
        self.assertEqual(fv.sync()["playlists"][0]["added"], 2)


if __name__ == "__main__":
    unittest.main()
