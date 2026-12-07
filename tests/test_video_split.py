import unittest

from tagcast.video_split import anchors_from_chapters, cross_hints, parse_silences, parse_tracklist, plan_cuts
from tagcast import video_split


class TracklistTests(unittest.TestCase):
    def test_discogs_page_text_is_read_with_artist_title_and_length(self):
        rows = parse_tracklist("Tracklist\nChali 2na – Intro\t1:38\nChali 2na & Laidlaw – MC Material 2:55\nSha Born – Interlude 1:22\nCredits (2)\n")
        self.assertEqual([(r["artist"], r["title"], r["length"]) for r in rows],
                         [("Chali 2na", "Intro", 98.0), ("Chali 2na & Laidlaw", "MC Material", 175.0), ("Sha Born", "Interlude", 82.0)])

    def test_numbered_and_bracketed_lengths_are_read(self):
        rows = parse_tracklist("1. Intro 1:38\n2) Work It Out (3:37)\n03 - Full Contact - 3:27")
        self.assertEqual([(r["title"], r["length"]) for r in rows], [("Intro", 98.0), ("Work It Out", 217.0), ("Full Contact", 207.0)])

    def test_lines_without_a_length_are_still_tracks_when_most_lines_have_none(self):
        rows = parse_tracklist("Intro\nWork It Out\nFull Contact")
        self.assertEqual([(r["title"], r["length"]) for r in rows], [("Intro", None), ("Work It Out", None), ("Full Contact", None)])


class PlanTests(unittest.TestCase):
    def test_without_anchors_lengths_are_scaled_to_the_video_then_snapped_to_quiet_gaps(self):
        plan = plan_cuts(50, [10, 20, 30, 40], {}, [4.5, 15.5, 40.0], window=5)
        # lengths sum to 100, so the video is half as long: estimated starts 0, 5, 15, 30
        self.assertEqual([round(p["start"], 1) for p in plan], [0.0, 4.5, 15.5, 30.0])
        self.assertEqual([p["source"] for p in plan], ["anchor", "gap", "gap", "guess"])

    def test_creator_times_are_fixed_and_fill_the_gaps_between_them(self):
        plan = plan_cuts(60, [10, 10, 10, 10], {0: 0.0, 2: 30.0}, [], window=5)
        self.assertEqual([round(p["start"], 1) for p in plan], [0.0, 15.0, 30.0, 45.0])
        self.assertEqual([p["source"] for p in plan], ["anchor", "guess", "anchor", "guess"])

    def test_two_tracks_never_take_the_same_quiet_gap(self):
        plan = plan_cuts(40, [10, 10, 10, 10], {}, [10.0], window=12)
        self.assertEqual([p["source"] for p in plan].count("gap"), 1)
        starts = [p["start"] for p in plan]
        self.assertEqual(starts, sorted(set(starts)))

    def test_missing_lengths_use_the_average(self):
        plan = plan_cuts(30, [None, None, None], {}, [], window=3)
        self.assertEqual([round(p["start"]) for p in plan], [0, 10, 20])

    def test_starts_stay_in_order_inside_the_video(self):
        plan = plan_cuts(100, [10] * 10, {}, [1.0, 2.0, 3.0, 99.0, 98.0], window=50)
        starts = [p["start"] for p in plan]
        self.assertEqual(starts, sorted(starts))
        self.assertTrue(all(0 <= s < 100 for s in starts))


class AnchorTests(unittest.TestCase):
    TRACKS = [{"title": "Intro"}, {"title": "Welcome To The Fish Market"}, {"title": "Work It Out"}, {"title": "Full Contact"}]

    def test_creator_chapters_are_matched_to_tracks_by_name(self):
        chapters = [{"title": '1. "Intro"', "start_time": 0}, {"title": '3. "Work It Out" Supernatural (feat. Marc 7)', "start_time": 277},
                    {"title": '4. "Full Contact" Swollen Members', "start_time": 562}]
        self.assertEqual(anchors_from_chapters(self.TRACKS, chapters), {0: 0.0, 2: 277.0, 3: 562.0})

    def test_a_chapter_that_goes_backwards_is_dropped(self):
        chapters = [{"title": "Work It Out", "start_time": 300}, {"title": "Intro", "start_time": 400}]
        self.assertEqual(anchors_from_chapters(self.TRACKS, chapters), {2: 300.0})


class SilenceTests(unittest.TestCase):
    def test_ffmpeg_silence_lines_give_the_middle_of_each_gap(self):
        text = "[silencedetect @ 0x1] silence_start: 10.0\n[silencedetect @ 0x1] silence_end: 12.0 | silence_duration: 2.0\nsize=N/A\n[silencedetect @ 0x1] silence_start: 20.5\n[silencedetect @ 0x1] silence_end: 21.5 | silence_duration: 1\n"
        self.assertEqual(parse_silences(text), [11.0, 21.0])


class CrossCheckTests(unittest.TestCase):
    def test_other_video_lengths_are_given_only_for_neighbouring_tracks(self):
        tracks = [{"title": "Intro"}, {"title": "Welcome"}, {"title": "Work It Out"}, {"title": "Full Contact"}]
        other = [{"title": "Intro", "start_time": 0, "end_time": 97}, {"title": "Welcome", "start_time": 97, "end_time": 277},
                 {"title": "Full Contact", "start_time": 562, "end_time": 745}]
        self.assertEqual(cross_hints(tracks, other), {0: 97.0, 1: 180.0, 3: 183.0})


if __name__ == "__main__":
    unittest.main()


class LeadingTimeTests(unittest.TestCase):
    """v136: a description-style list ("3:32 Title") gives start times, not lengths."""

    TEXT = "Tracklist\n0:00 FourFiftySix (Prelude)\n0:31 WRBYF\n3:32 FourBossCommandments\n7:27 Headcrack feat. Showly & Tye Henny"

    def test_leading_times_are_starts_and_the_titles_are_clean(self):
        rows = video_split.parse_tracklist(self.TEXT)
        self.assertEqual([r["title"] for r in rows], ["FourFiftySix (Prelude)", "WRBYF", "FourBossCommandments", "Headcrack feat. Showly & Tye Henny"])
        self.assertEqual([r["start"] for r in rows], [0.0, 31.0, 212.0, 447.0])

    def test_starts_become_fixed_cuts_and_lengths(self):
        rows = video_split.parse_tracklist(self.TEXT)
        anchors = video_split.anchors_from_starts(rows)
        self.assertEqual(anchors, {0: 0.0, 1: 31.0, 2: 212.0, 3: 447.0})
        plan = video_split.plan_cuts(600.0, [None] * 4, anchors, [])
        self.assertEqual([c["start"] for c in plan], [0.0, 31.0, 212.0, 447.0])
        self.assertEqual({c["source"] for c in plan}, {"anchor"})

    def test_trailing_lengths_still_work(self):
        rows = video_split.parse_tracklist("1. Song A 3:10\n2. Song B 4:00")
        self.assertEqual([(r["title"], r["length"], r.get("start")) for r in rows], [("Song A", 190.0, None), ("Song B", 240.0, None)])
