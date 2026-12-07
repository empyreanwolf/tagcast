import unittest

from tagcast import vinyl
from tagcast.galaxy import find_song

from test_wishlist import LocalStudio, wait
from test_galaxy import song as gd_song


class VinylTitleTests(unittest.TestCase):
    def test_vinyl_markers_and_ab_singles_are_vinyl(self):
        for title in ["CF001 (Gangsta B!tch / Hit Me With That) VINYL ONLY", 'Run Wild (12" Version)', "Props (7” Mix)",
                      "Do You Believe / Tired Of Ballin", "Something 12 inch", "Song (12-inch mix)"]:
            self.assertTrue(vinyl.is_vinyl(title, "single"), title)

    def test_normal_titles_are_not(self):
        for title in ["Street Level", "Intoxicated Demons", "AC/DC Live", "2012", "Greatest Hits 1992-2012", "Volume 12", "Tired Of Ballin"]:
            self.assertFalse(vinyl.is_vinyl(title, "album"), title)

    def test_a_slash_only_counts_for_singles_and_eps(self):
        self.assertFalse(vinyl.is_vinyl("Do You Believe / Tired Of Ballin", "album"))
        self.assertTrue(vinyl.is_vinyl("Do You Believe / Tired Of Ballin", "ep"))

    def test_bang_in_a_word_is_an_i(self):
        self.assertEqual(vinyl.unbang("Gangsta B!tch"), "Gangsta Bitch")
        self.assertEqual(vinyl.unbang("Hey! Ya!"), "Hey! Ya!")


class WishlistVinylTests(unittest.TestCase):
    def test_songs_of_vinyl_singles_are_never_put_on_the_wishlist(self):
        studio = LocalStudio()
        with self.assertRaises(Exception):
            studio.wishlist.add("song", "the Beatnuts", "Run Wild", "We Got The Funk / Run Wild", release="single")
        self.assertEqual(studio.wishlist.view()["items"], [])

    def test_vinyl_wishes_already_on_the_list_are_dropped_when_it_loads(self):
        studio = LocalStudio()
        studio.wishlist.state["items"] = [
            {"id": "a", "key": "k1", "kind": "song", "artist": "X", "title": "Run Wild", "album": "We Got The Funk / Run Wild", "release": "single"},
            {"id": "b", "key": "k2", "kind": "song", "artist": "X", "title": "Real Song", "album": "Real Album", "release": "album"}]
        from tagcast.wishlist import Wishlist
        studio.wishlist.drop_vinyl()
        self.assertEqual([i["id"] for i in studio.wishlist.state["items"]], ["b"])


class OtherArtistTests(unittest.TestCase):
    def test_a_song_is_retried_under_the_artist_deezer_credits_it_to(self):
        studio = LocalStudio()
        studio.discography.song_credit = lambda name, title: "Apache"
        item = studio.wishlist.add("song", "the Beatnuts", "Gangsta Bitch", "Gangsta Bitch")
        studio.gd.search_results[("netease", "Apache Gangsta Bitch", 99)] = [gd_song(71, "Gangsta Bitch", "Apache", "Apache Ain't Shit")]
        studio.gd.search_results[("netease", "Apache Gangsta Bitch", 1)] = [gd_song(71, "Gangsta Bitch", "Apache", "Apache Ain't Shit")]
        view = (studio.wishlist.retry([item["id"]]), wait(studio.wishlist))[1]
        self.assertEqual(view["items"], [])
        self.assertIn("searched as “Apache”", view["found"][0]["note"])


class V141UnwantedReleaseTests(unittest.TestCase):
    def test_remix_mix_and_edit_singles_are_ignored(self):
        for title in ["Jenny From The Block (South Bronx Remix)", "Props Over Here (PD/MD Edit)", "Props Over Here (Clean Edit)", "Hot (Radio Mix)"]:
            self.assertTrue(vinyl.is_vinyl(title, "single"), title)

    def test_a_remix_in_an_album_or_a_plain_single_stays(self):
        self.assertFalse(vinyl.is_vinyl("Hot (Remixed Album)", "album"))
        self.assertFalse(vinyl.is_vinyl("Props Over Here", "single"))
        self.assertFalse(vinyl.is_vinyl("Remix Culture", "single"))

    def test_samplers_and_mashups_are_ignored(self):
        for title in ["Street Level Sampler", "Sampler", "No Coke Reloaded MEGAreMIXX (No Coke Reloaded Riddim)", "Beatnuts Mashup", "Mega Mix 2015"]:
            self.assertTrue(vinyl.is_vinyl(title, "single"), title)
            self.assertTrue(vinyl.is_vinyl(title, "album"), title)

    def test_normal_titles_with_similar_words_stay(self):
        for title in ["Samplers Delight", "Mixtape Vol 1", "Hot", "Mix It Up"]:
            self.assertFalse(vinyl.is_vinyl(title, "single"), title)
