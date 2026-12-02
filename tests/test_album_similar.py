import unittest

from tagcast.album_similar import AlbumSimilar, find_pairs, name_key


def album(i, name, artist=1, tracks=10, disc=1, year=2020):
    return {"id": str(i), "name": name, "artist_id": artist, "artist": f"Artist {artist}",
            "track_count": tracks, "disc": disc, "year": year}


def pair_ids(albums, dismissed=()):
    return sorted(sorted(a["id"] for a in p["albums"]) for p in find_pairs(albums, set(dismissed)))


class SimilarAlbumTests(unittest.TestCase):
    def test_names_that_differ_only_in_case_spacing_or_punctuation_are_a_pair(self):
        albums = [album(1, "Heavy Lies the Crown"), album(2, "Heavy Lies The Crown!"), album(3, "Other Thing")]
        self.assertEqual(pair_ids(albums), [["1", "2"]])

    def test_only_albums_by_the_same_artist_are_compared(self):
        albums = [album(1, "Greatest Hits", artist=1), album(2, "Greatest Hits", artist=2)]
        self.assertEqual(pair_ids(albums), [])

    def test_deluxe_remastered_and_expanded_editions_stay_separate(self):
        for marker in ("Deluxe", "Remastered", "Expanded"):
            with self.subTest(marker=marker):
                albums = [album(1, "Night Drive"), album(2, f"Night Drive ({marker})")]
                self.assertEqual(pair_ids(albums), [])

    def test_two_albums_with_the_same_edition_marker_can_pair(self):
        albums = [album(1, "Night Drive (Deluxe)"), album(2, "night drive (deluxe)")]
        self.assertEqual(pair_ids(albums), [["1", "2"]])

    def test_different_numbers_or_discs_are_not_a_pair(self):
        self.assertEqual(pair_ids([album(1, "Mixtape Vol. 1"), album(2, "Mixtape Vol. 2")]), [])
        self.assertEqual(pair_ids([album(1, "Same", disc=1), album(2, "Same", disc=2)]), [])

    def test_a_small_spelling_difference_is_a_pair(self):
        self.assertEqual(pair_ids([album(1, "Beautiful Madness"), album(2, "Beautiful Madnes")]), [["1", "2"]])

    def test_dismissed_pairs_do_not_come_back(self):
        albums = [album(1, "Alpha Omega"), album(2, "alpha omega")]
        key = find_pairs(albums, set())[0]["key"]
        self.assertEqual(pair_ids(albums, {key}), [])

    def test_three_copies_give_two_pairs_against_the_biggest(self):
        albums = [album(1, "Same Name", tracks=2), album(2, "same name", tracks=9), album(3, "SAME NAME", tracks=1)]
        pairs = find_pairs(albums, set())
        self.assertEqual(len(pairs), 2)
        self.assertTrue(all("2" in [a["id"] for a in p["albums"]] for p in pairs))

    def test_chinese_script_variants_share_a_key(self):
        self.assertEqual(name_key("後來的我們"), name_key("后来的我们"))


class _Studio:
    def __init__(self):
        self.files = {}

    def _read(self, name):
        return self.files.get(name)

    def _write(self, name, data):
        self.files[name] = data


class SimilarStoreTests(unittest.TestCase):
    def test_not_the_same_is_remembered_across_restarts(self):
        studio = _Studio()
        first = AlbumSimilar(studio)
        first.dismiss({"key": "1~a~b"})
        self.assertEqual(AlbumSimilar(studio).dismissed, {"1~a~b"})


if __name__ == "__main__":
    unittest.main()
