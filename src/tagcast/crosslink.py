"""fork v167: links from other music services, and Deezer's ISRC and length for a song.

A Tidal, Apple Music, Deezer, Amazon Music, Qobuz or song.link link is read for its song, album or playlist
(title, artist, ISRC, length, tracks). The audio itself always comes from YouTube; these services are only
asked what the link is. Idea from Mornye (github.com/mornyeapp/Mornye), which matches links the same way.

- Deezer links: Deezer's public API (no account).
- Apple Music links: Apple's public iTunes lookup API.
- Everything else: the song.link (Odesli) page for the link, which names the song or album, its ISRC and
  the same release on other services (its free API was closed in 2026, the page still works).

``deezer_song`` finds one song on Deezer by artist and title, for its ISRC and length: YouTube then looks for
that exact recording first, and a live version or remix of a different length is passed over.
"""

import json
import logging
import re
import threading
from urllib.parse import urlparse

import requests

from . import artist_match as match
from .galaxy import plain_title, sim
from .library import LibraryError
from .sources import USER_AGENT

log = logging.getLogger("tagcast")
TIMEOUT = 20
MAX_TRACKS = 200
BROWSER_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36"
SONGLINK_HOSTS = {"song.link", "album.link", "artist.link", "odesli.co", "www.odesli.co", "pods.link"}
DEEZER_SHORT = {"deezer.page.link", "link.deezer.com", "dzr.page.link"}
_NEXT_DATA = re.compile(r'<script id="__NEXT_DATA__"[^>]*>(.*?)</script>', re.S)
_DEEZER_PATH = re.compile(r"^/(?:[a-z]{2}(?:-[a-z]{2})?/)?(track|album|playlist)/(\d+)")
_APPLE_ID = re.compile(r"/(album|song|playlist)/(?:[^/]+/)?((?:pl\.)?[\w.-]+)$")


class LinkError(LibraryError):
    pass


def _host(url):
    return (urlparse(url).hostname or "").lower()


def _is(host, *domains):
    return any(host == d or host.endswith("." + d) for d in domains)


def is_music_link(url):
    """A link from a music service other than the ones More sources reads itself."""
    host = _host(url)
    if not host:
        return False
    return (host in SONGLINK_HOSTS or host in DEEZER_SHORT or _is(host, "tidal.com", "deezer.com", "qobuz.com",
            "napster.com", "pandora.com", "anghami.com", "boomplay.com", "audius.co", "music.yandex.ru",
            "music.yandex.com")
            or host in ("music.apple.com", "itunes.apple.com", "geo.music.apple.com")
            or (host.startswith("music.amazon.") or (host.split(".")[-2:-1] == ["amazon"] and "/music/" in url)))


# -- one place for every request ---------------------------------------------------------------

def _get_json(url, get=None, params=None):
    get = get or requests.get
    try:
        response = get(url, params=params, timeout=TIMEOUT, headers={"User-Agent": USER_AGENT})
        if response.status_code != 200:
            raise LinkError(f"{_host(url)} answered {response.status_code}")
        data = response.json()
    except (requests.RequestException, ValueError) as error:
        raise LinkError(f"{_host(url)} could not be read ({error.__class__.__name__})") from None
    if isinstance(data, dict) and data.get("error"):
        message = data["error"].get("message") if isinstance(data["error"], dict) else data["error"]
        raise LinkError(f"{_host(url)}: {message}")
    return data


# -- Deezer ------------------------------------------------------------------------------------

def _deezer_track(t, number=0):
    artist = ((t.get("artist") or {}).get("name") or "").strip()
    return {"title": str(t.get("title") or "").strip(), "artist": artist, "isrc": str(t.get("isrc") or ""),
            "duration": int(t.get("duration") or 0), "number": number or int(t.get("track_position") or 0)}


def deezer(kind, item_id, get=None):
    base = "https://api.deezer.com"
    if kind == "track":
        t = _deezer_track(_get_json(f"{base}/track/{item_id}", get))
        return {"kind": "song", **t, "album": "", "via": "Deezer"}
    data = _get_json(f"{base}/{kind}/{item_id}", get)
    rows = (data.get("tracks") or {}).get("data") or []
    tracks = [_deezer_track(t, i + 1) for i, t in enumerate(rows[:MAX_TRACKS]) if t.get("title")]
    if not tracks:
        raise LinkError(f"Deezer lists no songs on this {kind}")
    if kind == "album":
        artist = ((data.get("artist") or {}).get("name") or tracks[0]["artist"]).strip()
        return {"kind": "album", "title": str(data.get("title") or "").strip(), "artist": artist, "tracks": tracks, "via": "Deezer"}
    return {"kind": "playlist", "title": str(data.get("title") or "").strip(), "artist": "", "tracks": tracks, "via": "Deezer"}


def _deezer_link(url, get=None):
    if _host(url) in DEEZER_SHORT:  # a short link: where it leads, without reading anything else
        try:
            response = (get or requests.get)(url, timeout=TIMEOUT, allow_redirects=False, headers={"User-Agent": BROWSER_UA})
            url = response.headers.get("Location", "") or url
        except requests.RequestException:
            raise LinkError("This Deezer short link did not open. Paste the full deezer.com link.") from None
    m = _DEEZER_PATH.match(urlparse(url).path)
    if not m or not _is(_host(url), "deezer.com"):
        raise LinkError("Only Deezer song, album and playlist links work here.")
    return deezer(m.group(1), m.group(2), get)


# -- Apple Music -------------------------------------------------------------------------------

def _apple_track(t, number=0):
    return {"title": str(t.get("trackName") or "").strip(), "artist": str(t.get("artistName") or "").strip(), "isrc": "",
            "duration": int((t.get("trackTimeMillis") or 0) / 1000), "number": number or int(t.get("trackNumber") or 0)}


def _apple_link(url, get=None):
    parts = urlparse(url)
    m = _APPLE_ID.search(parts.path.rstrip("/"))
    if not m:
        raise LinkError("Only Apple Music song and album links work here.")
    kind, item_id = m.groups()
    if kind == "playlist":
        raise LinkError("Apple Music playlists can't be read without an account. Open it in “From a page” instead.")
    song = re.search(r"(?:^|&)i=(\d+)", parts.query)
    country = (parts.path.split("/")[1] if re.fullmatch(r"/[a-z]{2}/.*", parts.path) else "us")
    lookup = "https://itunes.apple.com/lookup"
    if kind == "song" or song:
        rows = _get_json(lookup, get, {"id": song.group(1) if song else item_id, "country": country}).get("results") or []
        rows = [r for r in rows if r.get("wrapperType") == "track"]
        if not rows:
            raise LinkError("Apple Music did not find this song")
        return {"kind": "song", **_apple_track(rows[0]), "album": str(rows[0].get("collectionName") or ""), "via": "Apple Music"}
    rows = _get_json(lookup, get, {"id": item_id, "entity": "song", "limit": MAX_TRACKS, "country": country}).get("results") or []
    album = next((r for r in rows if r.get("wrapperType") == "collection"), None)
    tracks = [_apple_track(r) for r in rows if r.get("wrapperType") == "track" and r.get("trackName")]
    if not album or not tracks:
        raise LinkError("Apple Music did not find this album")
    return {"kind": "album", "title": str(album.get("collectionName") or "").strip(),
            "artist": str(album.get("artistName") or "").strip(), "tracks": tracks, "via": "Apple Music"}


# -- song.link (everything else) ---------------------------------------------------------------

def songlink_page(html):
    """The song or album a song.link page is about, with its links to the other services."""
    m = _NEXT_DATA.search(html or "")
    if not m:
        return None
    try:
        page = json.loads(m.group(1))["props"]["pageProps"].get("pageData") or {}
    except (ValueError, KeyError, TypeError):
        return None
    entity = page.get("entityData") or {}
    links = {}
    for section in page.get("sections") or []:
        for link in section.get("links") or []:
            if isinstance(link, dict) and link.get("url") and link.get("platform"):
                links.setdefault(str(link["platform"]), str(link["url"]))
    return {"type": str(entity.get("type") or ""), "title": str(entity.get("title") or "").strip(),
            "artist": str(entity.get("artistName") or "").strip(), "isrc": str(entity.get("isrc") or ""), "links": links}


def _songlink(url, get=None):
    # fork v169: a song.link / album.link link is that page itself; anything else is looked up as song.link/<link>
    page_url = url if _host(url) in SONGLINK_HOSTS else f"https://song.link/{url}"
    try:
        response = (get or requests.get)(page_url, timeout=TIMEOUT, headers={"User-Agent": BROWSER_UA})
    except requests.RequestException as error:
        raise LinkError(f"song.link could not be read ({error.__class__.__name__})") from None
    final = _host(getattr(response, "url", "") or "https://song.link/")
    if final not in SONGLINK_HOSTS or response.status_code != 200 or "/not-found" in (getattr(response, "url", "") or ""):
        raise LinkError("song.link doesn't know this link")
    found = songlink_page(response.text)
    if not found or not (found["title"] or found["links"]):
        raise LinkError("song.link doesn't know this link")
    return found


def resolve(url, get=None):
    """What a music-service link is: ``{"kind": "song"|"album"|"playlist", "title", "artist", ...}``."""
    url = str(url or "").strip()
    host = _host(url)
    if _is(host, "deezer.com") or host in DEEZER_SHORT:
        return _deezer_link(url, get)
    if host in ("music.apple.com", "itunes.apple.com", "geo.music.apple.com"):
        try:
            return _apple_link(url, get)
        except LinkError as error:
            if "playlist" in str(error):
                raise
    page = _songlink(url, get)
    deezer_url = page["links"].get("deezer", "")
    if deezer_url:  # Deezer has the ISRC, the length and an album's song list
        try:
            return {**_deezer_link(deezer_url, get), "via": "song.link + Deezer"}
        except LinkError as error:
            log.info("Deezer link from song.link skipped (%s): %s", deezer_url, error)
    if page["type"] == "song" and page["title"] and page["artist"]:
        return {"kind": "song", "title": page["title"], "artist": page["artist"], "isrc": page["isrc"],
                "duration": 0, "album": "", "via": "song.link"}
    if page["type"] == "album" and page["title"] and page["artist"]:
        return {"kind": "album", "title": page["title"], "artist": page["artist"], "tracks": [], "via": "song.link"}
    raise LinkError("song.link knows this link but not its song or album")


# -- one song's ISRC and length (#4) ---------------------------------------------------------------

_cache, _cache_lock = {}, threading.Lock()


def deezer_song(artist, title, get=None):
    """Deezer's own entry for this song (``{isrc, duration, title}``), or None. Only a close match counts:
    the same main artist and the same title (a remix or live version on one side only is not it)."""
    artist, title = match.clean(artist), match.clean(title)
    if not artist or not title:
        return None
    key = (match.match_key(artist), title.lower())
    with _cache_lock:
        if key in _cache:
            return _cache[key]
    found = None
    main = re.split(r"\s*(?:;|,|&|/|\bfeat\.?\s|\bft\.?\s|\bfeaturing\s)\s*", artist, flags=re.I)[0].strip() or artist
    try:
        # A plain search: Deezer's artist:"…" track:"…" form finds nothing for some big artists.
        plain = " ".join(re.sub(r"[()\[\]\"]", " ", f"{main} {plain_title(title) or title}").split())
        data = _get_json("https://api.deezer.com/search", get, {"q": plain, "limit": 15})
    except LinkError as error:
        log.info("Deezer lookup for %s - %s skipped: %s", artist, title, error)
        return None  # not cached: try again next time
    wanted = plain_title(title)
    versions = ("live", "remix", "acoustic", "instrumental", "karaoke", "sped up", "slowed", "demo", "edit")
    for t in data.get("data") or []:
        name = str(t.get("title") or "")
        who = str((t.get("artist") or {}).get("name") or "")
        if match.match_key(who) != match.match_key(main) and match.match_key(who) != match.match_key(artist):
            continue
        if any((v in name.lower()) != (v in title.lower()) for v in versions):
            continue
        if max(sim(plain_title(name), wanted), sim(plain_title(str(t.get("title_short") or "")), wanted)) < 0.85:
            continue
        if t.get("isrc") or t.get("duration"):
            found = {"isrc": str(t.get("isrc") or ""), "duration": int(t.get("duration") or 0), "title": name}
            break
    with _cache_lock:
        if len(_cache) > 5000:
            _cache.clear()
        _cache[key] = found
    return found
