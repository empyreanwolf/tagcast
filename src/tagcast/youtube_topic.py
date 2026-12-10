"""fork v152: the releases on a YouTube "Topic" channel.

A Topic channel has no Releases or Playlists tab (yt-dlp finds nothing there); its albums and singles are only
the "Albums & Singles" shelf on its front page. This reads that page and its "View all" list the way the page
itself does, signed out (no cookies are sent). The list is an unofficial YouTube interface and may change."""

import json
import logging
import re
from urllib.parse import urlparse

import requests

log = logging.getLogger("tagcast")
BROWSE = "https://www.youtube.com/youtubei/v1/browse?prettyPrint=false"
HEADERS = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)", "Accept-Language": "en"}
MAX_PAGES = 20


def is_channel_home(url):
    """A channel's own front page (not one of its tabs)."""
    parts = urlparse(str(url or ""))
    return ((parts.hostname or "").lower() in ("youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com")
            and bool(re.fullmatch(r"/channel/UC[\w-]{22}(/featured)?/?", parts.path)))


def _walk(node):
    if isinstance(node, dict):
        yield node
        node = list(node.values())
    if isinstance(node, list):
        for value in node:
            yield from _walk(value)


def _albums(node):
    """Album playlist ids, in the page's order."""
    out = []
    for n in _walk(node):
        for key, field in (("lockupViewModel", "contentId"), ("gridPlaylistRenderer", "playlistId"),
                           ("playlistRenderer", "playlistId")):
            found = str((n.get(key) or {}).get(field) or "")
            if found.startswith("OLAK5uy_"):
                out.append(found)
    return out


def _tokens(node):
    return [n["continuationCommand"]["token"] for n in _walk(node) if "token" in (n.get("continuationCommand") or {})]


def _get(url):
    response = requests.get(url, headers=HEADERS, params={"hl": "en"}, timeout=30)
    response.raise_for_status()
    return response.text


def _post(url, body):
    response = requests.post(url, headers=HEADERS, json=body, timeout=30)
    response.raise_for_status()
    return response.json()


def releases(url, get=_get, post=_post):
    """None when the link is not a Topic channel's front page; otherwise (playlist ids, complete).
    ``complete`` is False when "View all" could not be read to the end."""
    if not is_channel_home(url):
        return None
    path = urlparse(url).path
    html = get(f"https://www.youtube.com{path}")
    match = re.search(r"var ytInitialData = (\{.*?\});\s*</script>", html, re.S)
    if not match:
        raise ValueError("YouTube's channel page had no data")
    data = json.loads(match.group(1))
    title = next((n["channelMetadataRenderer"].get("title", "") for n in _walk(data) if "channelMetadataRenderer" in n), "")
    if not title.endswith(" - Topic"):
        return None
    shelves = [n["shelfRenderer"] for n in _walk(data) if "shelfRenderer" in n]
    found, complete = [], True
    version = re.search(r'"INNERTUBE_CONTEXT_CLIENT_VERSION":"([^"]+)"', html)
    visitor = re.search(r'"visitorData":"([^"]+)"', html)
    client = {"clientName": "WEB", "clientVersion": version.group(1) if version else "2.20260101.00.00", "hl": "en"}
    if visitor:
        client["visitorData"] = visitor.group(1)
    for shelf in shelves:
        inline = _albums(shelf.get("content"))
        if not inline:
            continue
        found += inline
        todo, pages = _tokens(shelf.get("menu"))[:1], 0
        while todo:
            if pages == MAX_PAGES:
                complete = False
                break
            pages += 1
            try:
                answer = post(BROWSE, {"context": {"client": client}, "continuation": todo.pop()})
                more = _albums(answer)
                if not more:
                    raise ValueError("no releases in the answer")
            except Exception as error:  # noqa: BLE001 - keep what the front page showed
                log.info("YouTube's View all list could not be read: %s", error)
                complete = False
                break
            found += more
            todo = _tokens(answer)[:1]
    return list(dict.fromkeys(found)), complete
