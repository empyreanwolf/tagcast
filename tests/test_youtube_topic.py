"""fork v152: a "Topic" channel link queues everything on its "Albums & Singles" shelf."""
import json
import unittest

from test_moresources import wait_links
from test_discography import LocalStudio
from tagcast import youtube_topic
from tagcast.moresources import MoreSources

CHANNEL = "https://www.youtube.com/channel/UCEkNWr-CByz_vX41-POCxCA"


def pl(n):
    return f"OLAK5uy_release{n}"


def lockup(n):
    return {"lockupViewModel": {"contentId": pl(n)}}


def grid(*numbers, token=None):
    items = [{"gridPlaylistRenderer": {"playlistId": pl(n)}} for n in numbers]
    if token:
        items.append({"continuationItemRenderer": {"continuationEndpoint": {"continuationCommand": {"token": token}}}})
    return {"onResponseReceivedEndpoints": [{"appendContinuationItemsAction": {"continuationItems": [{"gridRenderer": {"items": items}}]}}]}


def page(title="Zadon - Topic", inline=(1, 2), token="all"):
    menu = {"viewAll": {"continuationEndpoint": {"continuationCommand": {"token": token}}}} if token else {}
    shelf = {"shelfRenderer": {"content": {"horizontalListRenderer": {"items": [lockup(n) for n in inline]}}, "menu": menu}}
    data = {"metadata": {"channelMetadataRenderer": {"title": title}}, "contents": [shelf] if inline else []}
    return ('<script>ytcfg.set({"INNERTUBE_CONTEXT_CLIENT_VERSION":"2.2026","visitorData":"abc"});</script>'
            f"<script>var ytInitialData = {json.dumps(data)};</script>")


class ReadTests(unittest.TestCase):
    def test_view_all_is_followed_to_the_end(self):
        answers = {"all": grid(1, 2, 3, token="more"), "more": grid(4)}
        sent = []

        def post(url, body):
            sent.append(body)
            return answers[body["continuation"]]

        out = youtube_topic.releases(CHANNEL, get=lambda url: page(), post=post)
        self.assertEqual(out, ([pl(1), pl(2), pl(3), pl(4)], True))
        self.assertEqual(sent[0]["context"]["client"]["clientVersion"], "2.2026")

    def test_a_failed_view_all_keeps_the_shelf_and_says_it_is_incomplete(self):
        def post(url, body):
            raise OSError("no")

        self.assertEqual(youtube_topic.releases(CHANNEL, get=lambda url: page(), post=post), ([pl(1), pl(2)], False))

    def test_only_topic_channel_links_are_taken_over(self):
        def never(url):
            raise AssertionError("not a channel link")

        for url in ("https://www.youtube.com/watch?v=abc", "https://www.youtube.com/playlist?list=PL1", CHANNEL + "/videos"):
            self.assertIsNone(youtube_topic.releases(url, get=never))
        self.assertIsNone(youtube_topic.releases(CHANNEL, get=lambda url: page(title="Zadon")))
        self.assertTrue(youtube_topic.is_channel_home("https://music.youtube.com/channel/UCEkNWr-CByz_vX41-POCxCA?si=x"))


class QueueTests(unittest.TestCase):
    def make(self, found):
        def extract(url):
            name = url.rsplit("_", 1)[1]
            if name == "release2":
                return []
            return [{"id": f"{name}-a1234", "title": f"Song {name}", "uploader": "Zadon - Topic",
                     "url": f"https://www.youtube.com/watch?v={name}", "playlist_title": f"Album - {name}"}]

        studio = LocalStudio()
        studio.moresources = MoreSources(studio, extract=extract, fetch_audio=lambda *a: None, info=lambda url: {},
                                         lookup=lambda *a: None, topic=lambda url: found)
        studio.moresources.ensure_worker = lambda: None
        return studio

    def test_every_release_is_queued_and_a_bad_one_does_not_stop_the_rest(self):
        studio = self.make(([pl(1), pl(2), pl(3)], True))
        result = wait_links(studio.moresources.add_links(CHANNEL))["results"][0]
        queued = [i["payload"] for i in studio.download_manager.state["queue"] if i.get("source") == "more"]
        self.assertEqual([p["url"] for p in queued],
                         ["https://www.youtube.com/watch?v=release1", "https://www.youtube.com/watch?v=release3"])
        self.assertTrue(result["ok"])
        self.assertIn("2 of 3 releases", result["note"])
        self.assertIn("2 songs queued", result["note"])
        self.assertIn("1 could not be read", result["note"])

    def test_a_topic_channel_with_nothing_listed_says_so(self):
        studio = self.make(([], True))
        result = wait_links(studio.moresources.add_links(CHANNEL))["results"][0]
        self.assertFalse(result["ok"])
        self.assertIn("no albums or singles", result["note"])
