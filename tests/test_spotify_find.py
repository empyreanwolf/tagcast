import unittest

from tagcast import spotify_find as sf


def hit(name, artists, uri="spotify:album:AAA", year="2020", total=None):
    return {"name": name, "artists": artists, "uri": uri, "year": year, "total": total}


class PickTests(unittest.TestCase):
    def test_exact_artist_and_title_wins_and_a_deluxe_edition_is_second(self):
        hits = [hit("Utopia (Deluxe)", ["Travis Scott"], "spotify:album:B", total=19), hit("Utopia", ["Travis Scott"], "spotify:album:A", total=19),
                hit("Utopia", ["Someone Else"], "spotify:album:C")]
        ranked = sf.pick(hits, "Travis Scott", "Utopia", expected=19)
        self.assertEqual([r["url"] for r in ranked], ["https://open.spotify.com/album/A", "https://open.spotify.com/album/B"])

    def test_a_different_album_or_artist_is_never_offered(self):
        hits = [hit("Rodeo", ["Travis Scott"]), hit("Utopia", ["Kanye West"])]
        self.assertEqual(sf.pick(hits, "Travis Scott", "Utopia"), [])

    def test_a_featured_artist_credit_still_matches(self):
        hits = [hit("Heroes & Villains", ["Metro Boomin", "Travis Scott"], "spotify:album:H")]
        self.assertEqual(len(sf.pick(hits, "Metro Boomin", "Heroes & Villains")), 1)
        self.assertEqual(len(sf.pick(hits, "Metro Boomin & Travis Scott", "Heroes and Villains")), 1)

    def test_track_count_far_off_is_rejected_when_known(self):
        hits = [hit("Utopia", ["Travis Scott"], total=3)]
        self.assertEqual(sf.pick(hits, "Travis Scott", "Utopia", expected=19), [])
        self.assertEqual(len(sf.pick(hits, "Travis Scott", "Utopia", expected=4)), 1)


class OfficialTests(unittest.TestCase):
    def test_client_credentials_search_maps_albums(self):
        calls = []

        class Session:
            def post(self, url, data=None, auth=None, timeout=None):
                calls.append(("post", url, auth))
                return type("R", (), {"status_code": 200, "json": lambda self: {"access_token": "T"}})()

            def get(self, url, params=None, headers=None, timeout=None):
                calls.append(("get", params["q"], headers["Authorization"]))
                body = {"albums": {"items": [{"name": "Utopia", "uri": "spotify:album:A", "release_date": "2023-07-28", "total_tracks": 19,
                                              "artists": [{"name": "Travis Scott"}]}]}}
                return type("R", (), {"status_code": 200, "json": lambda self: body})()

        out = sf.official_search(Session(), "id", "secret", "Travis Scott", "Utopia")
        self.assertEqual(out, [hit("Utopia", ["Travis Scott"], "spotify:album:A", "2023", 19)])
        self.assertEqual(calls[1][2], "Bearer T")
        self.assertIn("album:Utopia", calls[1][1])

    def test_a_bad_key_is_an_error_with_a_clear_message(self):
        class Session:
            def post(self, *a, **k):
                return type("R", (), {"status_code": 400, "json": lambda self: {}})()
        with self.assertRaises(sf.FindError):
            sf.official_search(Session(), "id", "bad", "A", "B")


class FindAlbumsTests(unittest.TestCase):
    """SpotDL.find_albums: own key first, SpotAPI second, nothing invented."""

    def make(self, key=True, spotapi_hits=None):
        import tempfile
        from tagcast.spotify import SpotDL

        class Studio:
            home = tempfile.mkdtemp()
            _read = staticmethod(lambda name: None)
            _write = staticmethod(lambda name, data: None)
        spot = SpotDL(Studio(), runner=lambda q: [])
        if key:
            spot.state.update(client_id="id", client_secret="secret")
        spot._spotapi_hits = lambda query: spotapi_hits
        return spot

    def test_own_key_is_used_first(self):
        spot = self.make(key=True)
        original = sf.official_search
        sf.official_search = lambda s, i, k, artist, album: [hit("Utopia", ["Travis Scott"], "spotify:album:A")]
        try:
            ranked = spot.find_albums("Travis Scott", "Utopia", 19)
        finally:
            sf.official_search = original
        self.assertEqual([r["url"] for r in ranked], ["https://open.spotify.com/album/A"])

    def test_without_a_key_spotapi_is_asked(self):
        spot = self.make(key=False, spotapi_hits=[hit("Utopia", ["Travis Scott"], "spotify:album:S")])
        self.assertEqual([r["url"] for r in spot.find_albums("Travis Scott", "Utopia")], ["https://open.spotify.com/album/S"])

    def test_a_refused_key_falls_back_to_spotapi(self):
        spot = self.make(key=True, spotapi_hits=[hit("Utopia", ["Travis Scott"], "spotify:album:S")])
        original = sf.official_search

        def refuse(*a, **k):
            raise sf.FindError("Spotify refused your app key.")
        sf.official_search = refuse
        try:
            ranked = spot.find_albums("Travis Scott", "Utopia")
        finally:
            sf.official_search = original
        self.assertEqual(len(ranked), 1)

    def test_nothing_found_is_an_empty_list(self):
        self.assertEqual(self.make(key=False, spotapi_hits=[]).find_albums("A", "B"), [])
