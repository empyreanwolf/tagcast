import unittest

from tagcast.cover_fix import pick, search, suspects


def album(i, name, artist_id, art, tracks=4):
    return {"id": str(i), "name": name, "artist_id": artist_id, "artist": f"A{artist_id}", "artwork_id": art, "track_count": tracks}


class SuspectTests(unittest.TestCase):
    def test_one_picture_on_different_albums_of_one_artist_and_no_picture_are_suspect(self):
        rows = [album(1, "A Musical Massacre", 1, 5), album(2, "Beatnuts", 1, 5), album(3, "Classic Nuts Vol 1", 1, 5),
                album(4, "Solo", 2, 9), album(5, "No Art", 3, 0)]
        self.assertEqual(suspects(rows), {"1": "shared", "2": "shared", "3": "shared", "5": "missing"})

    def test_editions_of_one_album_may_share_a_cover(self):
        rows = [album(1, "Beatnuts", 1, 5), album(2, "Beatnuts (Deluxe Edition)", 1, 5), album(3, "Beatnuts [Remastered]", 1, 5)]
        self.assertEqual(suspects(rows), {})

    def test_the_same_picture_on_albums_of_different_artists_is_not_suspect(self):
        self.assertEqual(suspects([album(1, "One", 1, 5), album(2, "Two", 2, 5)]), {})


def cand(title, artist, tracks, url="http://x/1.jpg", source="Deezer"):
    return {"title": title, "artist": artist, "tracks": tracks, "url": url, "source": source}


class PickTests(unittest.TestCase):
    def test_exact_title_artist_and_track_count_is_sure(self):
        got = pick([cand("Take It Or Squeeze It", "The Beatnuts", 4)], "Beatnuts", "Take It Or Squeeze It", 4)
        self.assertTrue(got["sure"])
        self.assertEqual(got["best"]["url"], "http://x/1.jpg")

    def test_a_different_artist_is_never_offered(self):
        got = pick([cand("Beatnuts", "Someone Else", 4)], "Beatnuts", "Beatnuts", 4)
        self.assertIsNone(got["best"])

    def test_a_looser_title_is_offered_but_not_sure(self):
        got = pick([cand("Classic Nuts, Vol. 1 (Remastered)", "Beatnuts", 9, "http://x/2.jpg")], "Beatnuts", "Classic Nuts Vol 1", 8)
        self.assertFalse(got["sure"])
        self.assertEqual([c["url"] for c in got["others"]], ["http://x/2.jpg"])

    def test_a_very_different_track_count_is_not_sure_even_with_the_same_title(self):
        got = pick([cand("Beatnuts", "Beatnuts", 20)], "Beatnuts", "Beatnuts", 4)
        self.assertFalse(got["sure"])

    def test_the_best_candidate_comes_first_and_urls_are_not_repeated(self):
        got = pick([cand("Beatnuts Greatest Hits", "Beatnuts", 4, "http://x/a.jpg"), cand("Beatnuts", "Beatnuts", 4, "http://x/b.jpg"),
                    cand("Beatnuts", "Beatnuts", 4, "http://x/b.jpg", "iTunes")], "Beatnuts", "Beatnuts", 4)
        self.assertEqual(got["best"]["url"], "http://x/b.jpg")
        self.assertEqual([c["url"] for c in got["others"]], ["http://x/b.jpg", "http://x/a.jpg"])


class FakeHttp:
    def json(self, url, params=None):
        if "deezer" in url:
            return {"data": [{"title": "Beatnuts", "artist": {"name": "The Beatnuts"}, "nb_tracks": 4, "cover_xl": "http://d/xl.jpg"}]}
        return {"results": [{"collectionName": "Beatnuts", "artistName": "The Beatnuts", "trackCount": 4,
                             "artworkUrl100": "http://i/100x100bb.jpg"}]}


class SearchTests(unittest.TestCase):
    def test_both_sources_are_read_and_itunes_art_is_asked_for_big(self):
        got = search(FakeHttp(), "Beatnuts", "Beatnuts")
        self.assertEqual([(c["source"], c["url"]) for c in got], [("Deezer", "http://d/xl.jpg"), ("iTunes", "http://i/1000x1000bb.jpg")])

    def test_a_failing_source_is_just_skipped(self):
        class Broken(FakeHttp):
            def json(self, url, params=None):
                if "deezer" in url:
                    raise ValueError("down")
                return super().json(url, params)
        self.assertEqual([c["source"] for c in search(Broken(), "Beatnuts", "Beatnuts")], ["iTunes"])


if __name__ == "__main__":
    unittest.main()


class FakeLibrary:
    def __init__(self):
        self.albums = {1: {"name": "Take It Or Squeeze It", "artist_id": 7}, 2: {"name": "Mystery Tape", "artist_id": 7},
                       3: {"name": "Other Album", "artist_id": 8}}
        self.art = {1: 5, 2: 5, 3: 9}

    def album_ids(self):
        return list(self.albums)

    def artist_name(self, artist_id):
        return {7: "Beatnuts", 8: "Someone"}[artist_id]

    def active_track_ids(self, album_id):
        return [album_id * 10 + k for k in range(4)]

    def album_artwork(self, track_ids):
        return self.art[track_ids[0] // 10]

    def album_art_state(self, album_id):
        return {t: self.art[album_id] for t in self.active_track_ids(album_id)}


class FakeStudio:
    def __init__(self):
        self.library, self.sent, self.discography = FakeLibrary(), [], type("D", (), {"http": FakeCoverHttp()})()

    def _require_client(self):
        return object()

    def _current(self, client):
        return self.library, None

    _library = lambda self: (self.library, None)  # noqa: E731

    def change_artwork(self, body):
        self.sent.append(body)
        return {"artwork_id": 99, "note": ""}

    def _artwork(self, body, source, previous=None, batch=False):
        self.sent.append(body)
        return {"artwork_id": 99, "note": ""}

    def _check_later(self, *a, **k):
        return "job"


class FakeCoverHttp:
    def json(self, url, params=None):
        album = params["q"] if "deezer" in url else params["term"]
        if "Take It" in album:
            return {"data": [{"title": "Take It Or Squeeze It", "artist": {"name": "Beatnuts"}, "nb_tracks": 4, "cover_xl": "http://d/take.jpg"}]} \
                if "deezer" in url else {"results": []}
        if "Mystery" in album:
            return {"data": [{"title": "Mystery Tape (Deluxe)", "artist": {"name": "Beatnuts"}, "nb_tracks": 9, "cover_xl": "http://d/myst.jpg"}]} \
                if "deezer" in url else {"results": []}
        return {"data": [], "results": []}


class CoverFixJobTests(unittest.TestCase):
    def make(self):
        from tagcast.cover_fix import CoverFix
        studio = FakeStudio()
        return studio, CoverFix(studio)

    def test_a_sure_cover_is_applied_to_the_album(self):
        studio, fix = self.make()
        got = fix.fix_album({"id": "1"})
        self.assertEqual((got["status"], got["source"]), ("fixed", "Deezer"))
        sent = studio.sent[0]
        self.assertEqual((sent["target"], sent["id"], sent["source"]), ("album", "1", {"url": "http://d/take.jpg"}))
        self.assertEqual(sent["before"], {"tracks": {"10": 5, "11": 5, "12": 5, "13": 5}})

    def test_an_unsure_cover_is_offered_not_applied(self):
        studio, fix = self.make()
        got = fix.fix_album({"id": "2"})
        self.assertEqual(got["status"], "choose")
        self.assertEqual(got["candidates"][0]["url"], "http://d/myst.jpg")
        self.assertEqual(studio.sent, [])

    def test_no_match_leaves_the_cover_alone(self):
        studio, fix = self.make()
        self.assertEqual(fix.fix_album({"id": "3"})["status"], "none")
        self.assertEqual(studio.sent, [])

    def test_apply_uses_the_chosen_picture_and_clears_it_from_the_review(self):
        studio, fix = self.make()
        fix.review = [{"id": "2", "name": "Mystery Tape", "candidates": []}]
        fix.apply({"id": "2", "url": "http://d/myst.jpg"})
        self.assertEqual(studio.sent[0]["source"], {"url": "http://d/myst.jpg"})
        self.assertEqual(fix.review, [])

    def test_a_run_over_an_artist_fixes_the_sure_ones_and_collects_the_unsure(self):
        import time
        studio, fix = self.make()
        fix.start({"scope": "artist", "artist_id": 7})
        for _ in range(200):
            if not fix.status()["running"]:
                break
            time.sleep(0.02)
        view = fix.status()
        self.assertEqual((view["fixed"], view["checked"], len(view["review"])), (1, 2, 1))
        self.assertEqual(view["review"][0]["id"], "2")
        self.assertEqual([s["id"] for s in studio.sent], ["1"])

    def test_a_library_run_only_looks_at_suspect_albums(self):
        import time
        studio, fix = self.make()
        fix.start({"scope": "library"})
        for _ in range(200):
            if not fix.status()["running"]:
                break
            time.sleep(0.02)
        self.assertEqual(fix.status()["checked"], 2)  # albums 1 and 2 share a picture; album 3 is fine
