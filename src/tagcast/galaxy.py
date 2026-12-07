"""Galaxy (fork v11): the GD Studio downloader inside Tagcast.

Ported from the user's own app, github.com/empyreanwolf/gd-music-downloader (``app.py``):
search by artist / album / track on netease, joox or bilibili; exact album tracklists only;
one download at a time with a pause between songs; 45 API calls per 5 minutes with backoff
when GD Studio pushes back; quality 320 kbps, then 128, then the same song on another source;
``.part`` files, 30-second-preview rejection; native tags (ID3v2.4 / Vorbis / MP4) with cover;
saved as ``Album Artist\\Album\\## - Title.ext`` in the Downloads folder.

Everything goes through the shared Downloads queue (``downloads.py``): songs you may already
have are held in Needs your decision, finished songs are added to the download history. Nothing
is uploaded to iBroadcast. Music data: music.gdstudio.xyz (personal, non-commercial use).
"""

import base64
import collections
import difflib
import hashlib
import html
import json
import logging
import os
import queue
import random
import re
import threading
import time
import unicodedata
from collections import Counter
from pathlib import Path

import requests

from .artist_match import match_key
from .library import LibraryError

log = logging.getLogger("tagcast")

API_BASE = "https://music-api.gdstudio.xyz/api.php"
API_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Tagcast-Galaxy/1.0"
OPEN_SOURCES = ["netease", "joox", "bilibili"]
OTHER_SOURCES = ["tencent", "kuwo", "tidal", "qobuz", "apple", "ytmusic", "spotify"]
FALLBACK_SOURCES = ["netease", "joox"]  # tried when the chosen source has no link
SEARCH_COUNT = 30
CAUTION = 600.0   # fork v126: seconds after any push-back during which calls are spaced twice as far and lyrics/covers wait
BLOCK_PAUSE = 90.0   # seconds every Galaxy call waits after a 403 firewall page (fork v54)
ALBUM_COUNT = 99   # the API rejects count > 99 (HTTP 422)
ARTIST_TOP = 50
BITRATE = 320
API_QUOTA = 45     # the API allows 50 per 5 minutes; keep a little headroom
API_PERIOD = 300.0
API_DELAY = 1.5
TRACK_DELAY = 1.0   # fork v83: was 6 s; the QuotaLimiter already paces the API calls
LRCLIB_BASE = "https://lrclib.net/api"
AUDIO_EXTS = ("mp3", "flac", "m4a")
STEP_NAMES = ["Got link", "Downloading", "MusicBrainz lookup", "Tagging", "Saved"]
MB_BASE = "https://musicbrainz.org/ws/2"
SHORT_SECONDS = 35  # under this, a file is checked against MusicBrainz before it is kept
SETTING_LIMITS = {"track_delay": (0, 600), "api_delay": (0, 60), "api_quota": (5, 50)}
STATE_FILE = "galaxy.json"
QUOTA_FILE = "galaxy_quota.json"  # fork v84: the API calls of the last 5 minutes survive a restart


class GalaxyError(LibraryError):
    pass


class GalaxyQuotaBusy(GalaxyError):
    """A low-priority call was skipped because the API quota has no room right now (fork v92)."""


class GalaxyBlocked(GalaxyError):
    """GD Studio answered with its firewall's 403 web page instead of data (fork v54)."""


class TransientHTTPError(Exception):
    def __init__(self, msg, retry_after=0.0):
        super().__init__(msg)
        self.retry_after = retry_after


class StopRequested(Exception):
    pass


class Abandoned(BaseException):
    """fork v114: this thread was given up on after a Reset (it was jammed); it ends quietly when it wakes up.
    A BaseException so no ``except Exception`` on the way up handles it as a failed song."""


class JobCancelled(Exception):
    pass


class JobFailed(Exception):
    pass


# -- small helpers (as in the Galaxy app) ---------------------------------------------

def to_float(v):
    try:
        return float(v)
    except (TypeError, ValueError):
        m = re.search(r"\d+(?:\.\d+)?", str(v or ""))
        return float(m.group()) if m else 0.0


def to_int(v, default=0):
    try:
        return int(float(v))
    except (TypeError, ValueError):
        return default


def norm(s):
    s = unicodedata.normalize("NFKC", str(s or "")).casefold()
    try:
        from .artist_match import simplified   # 逆風 and 逆风 are the same title (fork v54)
        s = simplified(s)
    except Exception:  # the character table is optional here
        pass
    return " ".join(s.split())


_BRACKETS = re.compile(r"\s*[\(\[（【][^\)\]）】]*[\)\]）】]")
_PUNCT = re.compile(r"[^\w\s]", re.UNICODE)


def core(s):
    s = norm(s)
    s = _BRACKETS.sub("", s)
    s = re.sub(r"\s+-\s+.*$", "", s)
    s = _PUNCT.sub(" ", s)
    return " ".join(s.split())


def sim(a, b):
    a1, b1 = norm(a), norm(b)
    if not a1 or not b1:
        return 0.0
    if a1 == b1:
        return 1.0
    r1 = difflib.SequenceMatcher(None, a1, b1).ratio()
    a2, b2 = core(a), core(b)
    r2 = (1.0 if a2 == b2 else difflib.SequenceMatcher(None, a2, b2).ratio()) if a2 and b2 else 0.0
    return max(r1, r2 * 0.97)


def fold(s):
    """norm() without accents: "JAŸ-Z" and "JAY-Z", "Beyoncé" and "Beyonce" compare equal (v32)."""
    s = unicodedata.normalize("NFKD", str(s or ""))
    return norm("".join(c for c in s if not unicodedata.combining(c)))


_FEAT_TAIL = re.compile(r"\s+(?:feat\.?|ft\.?|featuring)\s.*$", re.IGNORECASE)


def plain_title(title):
    """The title without "(feat. X)", "[Remastered]" or a trailing "feat. X": what people type into a search."""
    t = _BRACKETS.sub("", str(title or ""))
    t = _FEAT_TAIL.sub("", t)
    return " ".join(t.split()) or " ".join(str(title or "").split())


def artist_matches(name, wanted):
    return fold(name) == fold(wanted)


_FORBIDDEN = re.compile(r'[<>:"/\\|?*\x00-\x1f]')
_RESERVED = {"CON", "PRN", "AUX", "NUL", *(f"COM{i}" for i in range(1, 10)), *(f"LPT{i}" for i in range(1, 10))}


def safe_name(s, fallback="Unknown", maxlen=120):
    s = _FORBIDDEN.sub("", str(s or ""))
    s = " ".join(s.split()).strip().rstrip(". ").strip()
    if not s:
        s = fallback
    if s.split(".")[0].upper() in _RESERVED:
        s = "_" + s
    if len(s) > maxlen:
        s = s[:maxlen].rstrip(". ").strip() or fallback
    return s


def build_path(base, album_artist, album, track_no, title, ext="mp3"):
    n = to_int(track_no, 0)
    return (Path(base) / safe_name(album_artist, "Unknown Artist") / safe_name(album, "Unknown Album")
            / f"{n:02d} - {safe_name(title, 'Unknown Title')}.{ext}")


def find_existing_by_title(base, album_artist, album, title):
    """Any '<nn> - <title>.<ext>' already in the album folder (the track number may differ)."""
    folder = Path(base) / safe_name(album_artist, "Unknown Artist") / safe_name(album, "Unknown Album")
    if not folder.is_dir():
        return None
    want = norm(safe_name(title, "Unknown Title"))
    try:
        for p in folder.iterdir():
            m = re.match(r"^\d+ - (.+)\.(mp3|flac|m4a)$", p.name, re.I)
            if m and norm(m.group(1)) == want:
                return p
    except OSError:
        return None
    return None


def api_size_bytes(size):
    """The API documents `size` as KB but returns bytes. A song is never under ~300 KB."""
    v = to_float(size)
    if v <= 0:
        return 0.0
    return v if v > 300_000 else v * 1024


def detect_audio_format(path):
    """'mp3', 'flac' or 'm4a' from the file's first bytes, else ValueError."""
    with open(path, "rb") as f:
        head = f.read(16)
        if head[:3] == b"ID3" and len(head) >= 10:
            size = (head[6] << 21) | (head[7] << 14) | (head[8] << 7) | head[9]
            f.seek(10 + size + (10 if head[5] & 0x10 else 0))
            after = f.read(4)
        else:
            after = head[:4]
    if head[4:8] == b"ftyp":
        return "m4a"
    if after[:4] == b"fLaC":
        return "flac"
    if head[:3] == b"ID3" or (len(after) > 1 and after[0] == 0xFF and (after[1] & 0xE0) == 0xE0):
        return "mp3"
    raise ValueError(f"unsupported audio format (starts with {head[:8]!r})")


def album_artist_for(tracks):
    firsts = [t["artists"][0] for t in tracks if t.get("artists")]
    return Counter(firsts).most_common(1)[0][0] if firsts else "Unknown Artist"


def netease_pic_url(pic_id, size):
    """NetEase cover URL built locally (no API call, so it doesn't use the quota)."""
    pid = str(pic_id or "").strip()
    if not pid.isdigit():
        return ""
    magic = b"3go8&$8*3*3h0k(2)2"
    raw = bytes(b ^ magic[i % len(magic)] for i, b in enumerate(pid.encode()))
    enc = base64.b64encode(hashlib.md5(raw).digest()).decode().replace("/", "_").replace("+", "-")
    return f"https://p3.music.126.net/{enc}/{pid}.jpg?param={size}y{size}"


def image_mime(data):
    if data[:3] == b"\xff\xd8\xff":
        return "image/jpeg"
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        return "image/png"
    return ""


def normalize_track(x, fallback_source):
    artists = x.get("artist")
    if isinstance(artists, str):
        artists = [a.strip() for a in re.split(r"\s*(?:/|,|、)\s*", artists) if a.strip()]
    elif isinstance(artists, list):
        artists = [str(a).strip() for a in artists if str(a).strip()]
    else:
        artists = []
    tid = str(x.get("id", "")).strip()
    return {"id": tid, "title": html.unescape(str(x.get("name") or x.get("title") or "")).strip() or "Unknown Title",
            "artists": [html.unescape(a) for a in artists],
            "album": html.unescape(str(x.get("album") or "")).strip(),
            "pic_id": str(x.get("pic_id") or "").strip(), "lyric_id": str(x.get("lyric_id") or tid).strip(),
            "source": str(x.get("source") or fallback_source).replace("_album", "")}


# -- rate limits ------------------------------------------------------------------------

_tls = threading.local()  # the download thread installs a cancel-aware sleep here


def _sleep(secs):
    (getattr(_tls, "sleep", None) or time.sleep)(secs)


class QuotaLimiter:
    """Minimum spacing plus a rolling quota (45 calls per 300 s) shared by all threads.
    Low-priority calls (covers) leave `reserve` slots free so downloads and searches go first."""

    def __init__(self, interval=API_DELAY, max_calls=API_QUOTA, period=API_PERIOD, reserve=15, clock=time.monotonic):
        self.interval, self.max_calls, self.period, self.reserve = float(interval), int(max_calls), float(period), int(reserve)
        self.clock = clock
        self._lock = threading.Lock()
        self._calls = collections.deque()
        self._next = 0.0
        self.blocked_until = 0.0
        self.cautious_until = 0.0
        self.on_change = None  # fork v84: called (outside the lock) after each call or penalty, to save the quota

    def export(self, wall=time.time):
        """Calls and block as wall-clock times (monotonic time restarts with the program)."""
        with self._lock:
            now, w = self.clock(), wall()
            self._prune(now)
            return {"calls": [round(w - (now - c), 2) for c in self._calls],
                    "blocked_until": round(w + max(0.0, self.blocked_until - now), 2)}

    def load(self, data, wall=time.time):
        if not isinstance(data, dict):
            return
        with self._lock:
            now, w = self.clock(), wall()
            calls = sorted(now - (w - to_float(c)) for c in data.get("calls") or [] if isinstance(c, (int, float)))
            self._calls = collections.deque(c for c in calls if now - self.period < c <= now)
            block = to_float(data.get("blocked_until")) - w
            if 0 < block <= 600:
                self.blocked_until = max(self.blocked_until, now + block)
                self._next = max(self._next, now + block)

    def _changed(self):
        if self.on_change:
            try:
                self.on_change()
            except Exception as e:
                log.info("Could not save the Galaxy API quota: %s", e)

    def penalize(self, secs):
        """The server pushed back (503 / reset): hold every API call for `secs`."""
        with self._lock:
            until = self.clock() + secs
            self._next = max(self._next, until)
            self.blocked_until = max(self.blocked_until, until)
            self.cautious_until = max(self.cautious_until, self.clock() + CAUTION)
        self._changed()

    def _prune(self, now):
        while self._calls and self._calls[0] <= now - self.period:
            self._calls.popleft()

    def status(self):
        with self._lock:
            now = self.clock()
            self._prune(now)
            wait = max(0.0, self.blocked_until - now)
            if len(self._calls) >= self.max_calls:
                wait = max(wait, self._calls[0] + self.period - now)
            return {"used": len(self._calls), "quota": self.max_calls, "wait": round(wait)}

    def has_room(self, low=False):
        """Fork v92: would a call (of this priority) start now without waiting for the quota?"""
        with self._lock:
            now = self.clock()
            self._prune(now)
            cap = max(1, self.max_calls - (self.reserve if low else 0))
            if low and now < self.cautious_until:   # fork v126: lyrics and covers wait out the caution window
                return False
            return len(self._calls) < cap and now >= self.blocked_until

    def wait(self, low=False):
        while True:
            with self._lock:
                now = self.clock()
                self._prune(now)
                cap = max(1, self.max_calls - (self.reserve if low else 0))
                if len(self._calls) < cap:
                    slot = max(now, self._next)
                    self._next = slot + (self.interval * 2 if now < self.cautious_until else self.interval)
                    self._calls.append(slot)
                    break
                wait_for = self._calls[len(self._calls) - cap] + self.period - now + 0.05
                self.blocked_until = max(self.blocked_until, now + wait_for)
            hook = getattr(_tls, "on_quota_wait", None)
            if hook:
                hook(wait_for)
            _sleep(min(wait_for, 1.0))
        self._changed()
        delay = slot - self.clock()
        if delay > 0:
            _sleep(delay)


def lrclib_synced(fetch, artist, title, album="", duration=0.0, plain=False):
    """Fork v83: timed lyrics from LRCLIB (free, outside the GD Studio quota).
    Returns (text, instrumental). ("", False) when LRCLIB has nothing or doesn't answer.
    Fork v109: ``plain=True`` settles for untimed lyrics when no timed ones exist."""
    from .playback_lyrics import lyrics_title
    title = lyrics_title(title) or title
    if not (fetch and artist and title):
        return "", False

    def ok_len(d):
        return not duration or not d or abs(to_float(d) - duration) <= 3

    def pick(hit):
        if not isinstance(hit, dict) or not ok_len(hit.get("duration")):
            return None
        if hit.get("instrumental"):
            return "", True
        text = hit.get("syncedLyrics") or (hit.get("plainLyrics") if plain else "") or ""
        return (text, False) if isinstance(text, str) and text.strip() else None

    params = {"artist_name": artist, "track_name": title}
    if album:
        params["album_name"] = album
    if duration:
        params["duration"] = int(round(duration))
    try:
        r = fetch(f"{LRCLIB_BASE}/get", params=params, timeout=8)
        if r.status_code == 200:
            got = pick(r.json())
            if got:
                return got
        r = fetch(f"{LRCLIB_BASE}/search", params={"artist_name": artist, "track_name": title}, timeout=8)
        if r.status_code == 200:
            hits = r.json()
            for hit in (hits if isinstance(hits, list) else [])[:10]:
                if sim(str((hit or {}).get("trackName", "")), title) >= 0.8:
                    got = pick(hit)
                    if got:
                        return got
    except (StopRequested, JobCancelled):
        raise
    except Exception as e:
        log.info("LRCLIB lookup failed for %s - %s: %s", artist, title, e)
    return "", False


def _session():
    s = getattr(_tls, "session", None)
    if s is None:
        s = requests.Session()
        s.headers["User-Agent"] = API_UA
        _tls.session = s
    return s


def request_with_backoff(call, retries=3, base_delay=2.0, on_retry=None):
    """call() -> response. Retries 429/5xx/timeouts with exponential backoff."""
    attempt = 0
    while True:
        try:
            resp = call()
            if resp.status_code == 429 or 500 <= resp.status_code < 600:
                ra = to_float(resp.headers.get("Retry-After"))
                resp.close()
                raise TransientHTTPError(f"HTTP {resp.status_code}", min(ra, 60.0))
            return resp
        except (TransientHTTPError, requests.Timeout, requests.ConnectionError) as e:
            if attempt >= retries:
                raise GalaxyError(f"GD Studio: {e} (gave up after {retries} retries)") from None
            delay = base_delay * (2 ** attempt) + random.uniform(0, 0.5)
            if isinstance(e, TransientHTTPError) and e.retry_after > delay:
                delay = e.retry_after
            attempt += 1
            if on_retry:
                on_retry(attempt, delay, e)
            _sleep(delay)


class GDApi:
    def __init__(self, limiter, get=None):
        self.limiter = limiter
        self.get = get or (lambda params, timeout: _session().get(API_BASE, params=params, timeout=timeout))

    def _get(self, params, low=False, block=True):
        if not block and not self.limiter.has_room(low):
            raise GalaxyQuotaBusy("The API limit has no room for this call right now.")

        def call():
            self.limiter.wait(low)
            return self.get(params, 20)

        def on_retry(attempt, delay, err):
            if isinstance(err, (TransientHTTPError, requests.ConnectionError)):
                self.limiter.penalize(min(90.0, 20.0 * attempt))

        r = request_with_backoff(call, on_retry=on_retry)
        if r.status_code != 200:
            raw = str(r.text)
            if r.status_code == 403 and re.search(r"<\s*(?:!doctype|html)", raw[:400], re.I):
                # A web-firewall page, not "no results": pause every call and tell the caller (fork v54).
                self.limiter.penalize(BLOCK_PAUSE)
                raise GalaxyBlocked("GD Studio blocked this request (HTTP 403 firewall page). "
                                    "Galaxy is paused for a while; this item goes on the wishlist and is tried again later.")
            body = " ".join(raw.split())[:160]
            src = str(params.get("source", "")).replace("_album", "")
            hint = (f" - source “{src}” is probably closed right now, try netease / joox / bilibili"
                    if r.status_code in (400, 403, 404, 422) and src not in OPEN_SOURCES else "")
            raise GalaxyError(f"GD Studio API HTTP {r.status_code}{hint}" + (f" ({body})" if body and not hint else ""))
        text = str(r.text).strip().lstrip("﻿")
        try:
            return json.loads(text)
        except ValueError:
            raise GalaxyError(f"GD Studio API returned something that isn't JSON: {text[:150]!r}") from None

    def search(self, source, keyword, count=SEARCH_COUNT, page=1):
        data = self._get({"types": "search", "source": source, "name": keyword,
                          "count": max(1, min(int(count), 99)), "pages": page})
        if isinstance(data, dict):
            data = data.get("data") or data.get("result") or []
        if not isinstance(data, list):
            return []
        base = source.replace("_album", "")
        return [normalize_track(x, base) for x in data if isinstance(x, dict) and x.get("id") is not None]

    def url(self, source, track_id, br):
        data = self._get({"types": "url", "source": source, "id": track_id, "br": br})
        if not isinstance(data, dict):
            return {}
        return {"url": str(data.get("url") or "").strip(), "br": to_int(data.get("br"), 0), "size": to_float(data.get("size"))}

    def lyric(self, source, lyric_id, low=True, block=True):
        """The song's LRC text (timed lines) from the GD Studio lyric call, or ""."""
        data = self._get({"types": "lyric", "source": source, "id": lyric_id}, low=low, block=block)
        text = data.get("lyric") if isinstance(data, dict) else ""
        return text if isinstance(text, str) else ""

    def pic(self, source, pic_id, size=500, low=False):
        data = self._get({"types": "pic", "source": source, "id": pic_id, "size": size}, low=low)
        return str(data.get("url") or "").strip() if isinstance(data, dict) else ""


def _split_same_named(items, artist_hint):
    """Different artists' singles often share one title and one album name ("I Don't Care" by twenty
    artists). Grouped by album name alone they look like a 20-track album, and a request for one of them
    queued them all (v54 fix). When the same song title is credited to different artists the group is
    really separate releases, so it is split by artist first; with an artist given, only his or her
    release is kept."""
    titles = {}
    for t in items:
        titles.setdefault(fold(t["title"]), set()).add(fold((t["artists"] or [""])[0]))
    if not any(len(artists) > 1 for artists in titles.values()):
        return [items]
    if artist_hint:
        mine = [t for t in items if any(artist_matches(a, artist_hint) for a in t["artists"])]
        return [mine] if mine else []
    clusters = {}
    for t in items:
        clusters.setdefault(fold((t["artists"] or [""])[0]), []).append(t)
    return list(clusters.values())


def album_candidates(api, source, query, limit=20):
    """Every album the search finds for this query, one row each (fork v66), instead of opening the first
    same-named album. "Title - Artist" (or "Title Artist") names the artist: other artists' albums are
    flagged ``different_artist`` and listed after the matching ones."""
    base = source.replace("_album", "")
    title, _, artist_hint = query.partition(" - ")
    title, artist_hint = title.strip(), artist_hint.strip()
    results, seen = [], set()
    for q in dict.fromkeys([query, title]):
        for kind in (f"{base}_album", base):
            for t in api.search(kind, q, ALBUM_COUNT, 1):
                if (t["source"], t["id"]) not in seen and t.get("album"):
                    seen.add((t["source"], t["id"]))
                    results.append(t)
    groups = {}
    for t in results:
        groups.setdefault(fold(t["album"]), []).append(t)
    wanted, whole = fold(title), fold(query)
    rows = []
    for key, items in groups.items():
        named = key == wanted or (key and key in whole) or (wanted and wanted in key)
        if not named and sim(key, wanted) < 0.75:
            continue
        hint = artist_hint or (whole.replace(key, " ").strip() if key and key in whole else "")
        clusters = {}
        for t in items:  # one release shares one cover; without a cover, the first artist decides
            clusters.setdefault(t.get("pic_id") or fold((t["artists"] or [""])[0]), []).append(t)
        for part in clusters.values():
            artists = {a for t in part for a in t["artists"]}
            match_artist = bool(hint) and any(artist_matches(a, hint) or fold(hint) in fold(a) or fold(a) in fold(hint)
                                              for a in artists if fold(a))
            cover = next((t for t in part if t.get("pic_id")), part[0])
            rows.append({"name": part[0]["album"], "artist": album_artist_for(part), "tracks": len(part),
                         "source": cover["source"], "pic_id": cover.get("pic_id", ""),
                         "exact": key == wanted or (bool(hint) and key in whole),
                         "different_artist": bool(hint) and not match_artist})
    rows.sort(key=lambda r: (r["different_artist"], not r["exact"], -r["tracks"]))
    return rows[:limit]


def fetch_album_exact(api, source, album, artist_hint=None):
    """(tracks, found_name) for an album with exactly this name, else ([], "").
    Another edition ("X Plus" for "X") or loose songs are never offered.

    The API's album search comes first. When it has nothing (it misses some smaller
    albums the site's own song search lists, e.g. "Heavy Lies the Crown" by While You
    Were Gone), a plain song search is grouped by album instead, with the same
    exact-name and artist rules (v32)."""
    base = source.replace("_album", "")
    want = fold(album)
    queries = [album] + ([f"{album} {artist_hint}"] if artist_hint else [])

    def by_artist(items):
        return bool(artist_hint) and any(artist_matches(a, artist_hint) for t in items for a in t["artists"])

    def pick(results, unnamed):
        groups, seen = {}, set()
        for t in results:
            if (t["source"], t["id"]) in seen:
                continue
            seen.add((t["source"], t["id"]))
            groups.setdefault(t["album"] or unnamed, []).append(t)
        exact = []
        for name, items in groups.items():
            if name and fold(name) == want:
                exact.extend(_split_same_named(items, artist_hint))
        if artist_hint:
            # Another artist's album can share the exact same title ("Intro", a compilation
            # name, ...). Never fall back to "biggest same-named group" in that case -- that
            # silently queues the wrong artist's songs. Only a group actually credited to
            # artist_hint counts; nothing found this way means try the next query, or fail.
            exact = [items for items in exact if by_artist(items)]
        if not exact:
            return None
        items = max(exact, key=len)
        return items, items[0]["album"] or album

    for q in queries:
        found = pick(api.search(f"{base}_album", q, ALBUM_COUNT, 1), album)
        if found:
            return found
    # Song search: an empty album name is a loose song, never "this album".
    results = []
    for q in queries:
        results += api.search(base, q, ALBUM_COUNT, 1)
        found = pick(results, "")
        if found:
            return found
    return [], ""


def find_song(api, sources, artist, title, deep=False):
    """The best match for one song across these sources, or None (v32).

    Tries "Artist Title" first, then without "(feat. X)" / brackets, then the title alone
    (what a person would type on the site), stopping at the first good match. The
    artist must still match, ignoring accents, so "Empire State Of Mind" alone can't
    turn up somebody's cover.

    deep=True (fork v54) is "try every way": 99 results per search (a second page for the
    title-alone search), traditional and simplified Chinese count as the same title, and when
    no search by title finds it, the artist's own songs (up to 3 pages) are checked as well."""
    simple = plain_title(title)
    folded = fold(artist)
    queries = []
    from .vinyl import unbang  # fork v140: "B!tch" is searched as "Bitch" too
    fixed = unbang(simple)
    for q in (f"{artist} {title}", f"{artist} {simple}", f"{artist} {fixed}" if fixed != simple else "",
              f"{folded} {simple}" if folded != norm(artist) else "", simple, fixed if fixed != simple else ""):
        if q and q.strip() and q not in queries:
            queries.append(q)
    count = ALBUM_COUNT if deep else SEARCH_COUNT

    def score(t):
        ts = max(sim(t["title"], title), sim(plain_title(t["title"]), simple))
        ar = max((1.0 if artist_matches(a, artist) else sim(fold(a), folded) for a in t["artists"]), default=0.0)
        return (ts + ar) if ts >= 0.8 and ar >= 0.7 else 0.0

    for source in dict.fromkeys(sources):
        for number, q in enumerate(queries):
            results = list(api.search(source, q, count, 1))
            if deep and number == len(queries) - 1 and len(results) >= count:
                results += api.search(source, q, count, 2)
            best, top = None, 0.0
            for t in results:
                s = score(t)
                if s > top:
                    best, top = t, s
            if best:
                return best
        if deep:
            best, top = None, 0.0
            for t in artist_tracks(api, source, artist):
                s = score(t)
                if s > top:
                    best, top = t, s
            if best:
                return best
    return None


def artist_tracks(api, source, artist):
    """Up to 50 songs where the artist is credited, from up to 3 search pages."""
    exact, loose, seen = [], [], set()
    want = norm(artist)
    for page in (1, 2, 3):
        if page == 3 and len(exact) >= ARTIST_TOP:
            break
        res = api.search(source, artist, SEARCH_COUNT, page)
        if not res:
            break
        for t in res:
            key = (norm(t["title"]), norm(t["album"]))
            if key in seen:
                continue
            if any(artist_matches(a, artist) for a in t["artists"]):
                seen.add(key)
                exact.append(t)
            elif any(want and want in norm(a) for a in t["artists"]):
                loose.append(t)
    if not exact:  # nothing matched exactly - fall back to substring matches
        for t in loose:
            key = (norm(t["title"]), norm(t["album"]))
            if key not in seen:
                seen.add(key)
                exact.append(t)
    return exact[:ARTIST_TOP]


# -- tags -------------------------------------------------------------------------------

def read_duration(path, fmt):
    from mutagen.flac import FLAC
    from mutagen.mp3 import MP3
    from mutagen.mp4 import MP4
    info = {"flac": FLAC, "m4a": MP4}.get(fmt, MP3)(str(path)).info
    return float(info.length or 0), int((getattr(info, "bitrate", 0) or 0) / 1000)


def write_tags(path, fmt, *, title, artists, album_artist, album, track_no, track_total, year="", genre="", cover=None,
               mb_track_id="", mb_release_id="", lyrics=""):
    """Fresh tags in the native format: ID3v2.4 for MP3, Vorbis comments for FLAC, MP4 atoms for M4A."""
    mime = image_mime(cover or b"")
    artists = list(artists) or ["Unknown Artist"]
    if fmt == "flac":
        from mutagen.flac import FLAC, Picture
        audio = FLAC(str(path))
        if audio.tags is None:
            audio.add_tags()
        else:
            audio.tags.clear()
        audio.clear_pictures()
        t = audio.tags
        t["TITLE"], t["ARTIST"], t["ALBUMARTIST"], t["ALBUM"] = [title], artists, [album_artist], [album or "Unknown Album"]
        if track_no:
            t["TRACKNUMBER"] = [str(track_no)]
            if track_total:
                t["TRACKTOTAL"] = t["TOTALTRACKS"] = [str(track_total)]
        t["DISCNUMBER"], t["DISCTOTAL"] = ["1"], ["1"]
        if year:
            t["DATE"] = [str(year)]
        if genre:
            t["GENRE"] = [genre]
        if mb_track_id:
            t["MUSICBRAINZ_TRACKID"] = [mb_track_id]
        if mb_release_id:
            t["MUSICBRAINZ_ALBUMID"] = [mb_release_id]
        if lyrics:
            t["LYRICS"] = [lyrics]
        if mime:
            pic = Picture()
            pic.type, pic.mime, pic.desc, pic.data = 3, mime, "Cover", cover
            audio.add_picture(pic)
        audio.save(deleteid3=True)
    elif fmt == "m4a":
        from mutagen.mp4 import MP4, MP4Cover, MP4FreeForm
        audio = MP4(str(path))
        if audio.tags is None:
            audio.add_tags()
        audio.tags.clear()
        t = audio.tags
        t["\xa9nam"], t["\xa9ART"], t["aART"], t["\xa9alb"] = [title], artists, [album_artist], [album or "Unknown Album"]
        if track_no:
            t["trkn"] = [(int(track_no), int(track_total or 0))]
        t["disk"] = [(1, 1)]
        if year:
            t["\xa9day"] = [str(year)]
        if genre:
            t["\xa9gen"] = [genre]
        if mb_track_id:
            t["----:com.apple.iTunes:MusicBrainz Track Id"] = [MP4FreeForm(mb_track_id.encode("utf-8"))]
        if mb_release_id:
            t["----:com.apple.iTunes:MusicBrainz Album Id"] = [MP4FreeForm(mb_release_id.encode("utf-8"))]
        if lyrics:
            t["\xa9lyr"] = [lyrics]
        if mime:
            t["covr"] = [MP4Cover(cover, imageformat=MP4Cover.FORMAT_JPEG if mime == "image/jpeg" else MP4Cover.FORMAT_PNG)]
        audio.save()
    else:
        from mutagen.id3 import APIC, ID3, TALB, TCON, TDRC, TIT2, TPE1, TPE2, TPOS, TRCK, TXXX, UFID, USLT
        tags = ID3()  # a fresh tag replaces whatever the source embedded
        tags.add(TIT2(encoding=3, text=[title]))
        tags.add(TPE1(encoding=3, text=artists))
        tags.add(TPE2(encoding=3, text=[album_artist]))
        tags.add(TALB(encoding=3, text=[album or "Unknown Album"]))
        if track_no:
            tags.add(TRCK(encoding=3, text=[f"{track_no}/{track_total}" if track_total else str(track_no)]))
        tags.add(TPOS(encoding=3, text=["1/1"]))
        if year:
            tags.add(TDRC(encoding=3, text=[str(year)]))
        if genre:
            tags.add(TCON(encoding=3, text=[genre]))
        if mb_track_id:
            tags.add(TXXX(encoding=3, desc="MusicBrainz Track Id", text=[mb_track_id]))
            tags.add(UFID(owner="http://musicbrainz.org", data=mb_track_id.encode("ascii", "ignore")))
        if mb_release_id:
            tags.add(TXXX(encoding=3, desc="MusicBrainz Album Id", text=[mb_release_id]))
        if lyrics:
            tags.add(USLT(encoding=3, lang="XXX", desc="", text=lyrics))
        if mime:
            tags.add(APIC(encoding=3, mime=mime, type=3, desc="Cover", data=cover))
        tags.save(str(path), v2_version=4, v1=0)


def tag_preview(track, album_artist, track_no, track_total):
    return [["Title", track.get("title", "")], ["Artists", " ; ".join(track.get("artists") or [])],
            ["Album artist", album_artist], ["Album", track.get("album", "")],
            ["Track", f"{track_no}/{track_total}" if track_no and track_total else str(track_no or "from MusicBrainz")],
            ["Disc", "1/1"], ["Cover", "front cover, 500px"],
            ["Year", "from MusicBrainz"], ["Genre", "from MusicBrainz"], ["MB IDs", "MusicBrainz Track Id / Album Id"], ["Format", "MP3 → ID3v2.4 · FLAC → Vorbis · M4A → MP4"]]


# -- MusicBrainz (as in the Galaxy app; max ~1 request per second) -------------------------

def _phrase(s):
    return '"' + str(s or "").replace("\\", "\\\\").replace('"', '\\"') + '"'


def _year(date):
    m = re.match(r"(\d{4})", str(date or ""))
    return m.group(1) if m else ""


def _top_genre(obj):
    if not obj:
        return ""
    for key in ("genres", "tags"):
        items = [g for g in (obj.get(key) or []) if g.get("name")]
        if items:
            name = str(max(items, key=lambda g: to_int(g.get("count"), 0))["name"]).strip()
            return " ".join(w[:1].upper() + w[1:] for w in name.split())
    return ""


class MusicBrainz:
    def __init__(self, http=None):
        if http is None:
            from .sources import PACING, Http
            http = Http(PACING)  # musicbrainz.org is paced at 1.1 s per request
        self.http = http
        self._albums = {}  # fork v83+: (artist, album) -> one release's track list, so an album asks MusicBrainz once
        self._albums_lock = threading.Lock()

    def _get(self, path, params):
        return self.http.json(f"{MB_BASE}/{path}", {**params, "fmt": "json"}, ttl=86400)

    @staticmethod
    def _pick(recs, artists, title, album):
        best = None
        for rec in recs:
            t_sim = sim(rec.get("title", ""), title)
            if t_sim < 0.75:
                continue
            names = []
            for c in rec.get("artist-credit") or []:
                if isinstance(c, dict):
                    names += [c.get("name") or "", (c.get("artist") or {}).get("name") or ""]
            if artists and not any(sim(n, a) >= 0.8 for n in names if n for a in artists):
                continue
            mb_score = to_int(rec.get("score"), 0) / 100.0
            for rel in rec.get("releases") or []:
                a_sim = sim(rel.get("title", ""), album) if album else 0.5
                if album and a_sim < 0.6:
                    continue
                bonus = 0.05 if rel.get("status") == "Official" else 0.0
                score = t_sim * 0.4 + a_sim * 0.5 + mb_score * 0.1 + bonus
                date_key = rel.get("date") or "9999"
                if best is None or score > best["score"] + 1e-9 or (
                        abs(score - best["score"]) < 1e-9 and date_key < best["date_key"]):
                    best = {"score": score, "date_key": date_key, "rec": rec, "rel": rel, "album_sim": a_sim}
        return best

    def _album_key(self, artists, album):
        return (norm((artists or [""])[0]), norm(album)) if album else None

    def _from_album(self, key, title):
        """Fork v84: the song from an album already looked up (no MusicBrainz call), or None."""
        with self._albums_lock:
            info = self._albums.get(key)
        if not info:
            return None
        best, best_sim = None, 0.0
        for tr in info["tracks"]:
            s = max(sim(tr["title"], title), sim(tr["title"], plain_title(title)))
            if s > best_sim:
                best, best_sim = tr, s
        if not best or best_sim < 0.85:
            return None
        return {"year": info["year"], "track_no": best["number"], "track_total": best["total"], "genre": info["genre"],
                "recording_id": best["recording_id"], "release_id": info["release_id"],
                "release_title": info["release_title"], "length_s": best["length_s"]}

    def _remember_album(self, key, result):
        """After the first song of an album matched it well, read that release's whole track list once."""
        try:
            rel = self._get(f"release/{result['release_id']}", {"inc": "recordings"}) or {}
        except Exception as e:
            log.info("MusicBrainz release lookup failed: %s", e)
            return
        tracks = []
        for medium in rel.get("media") or []:
            total = to_int(medium.get("track-count"), 0)
            for tr in medium.get("tracks") or []:
                rec = tr.get("recording") or {}
                tracks.append({"title": tr.get("title") or rec.get("title") or "", "number": to_int(tr.get("number"), 0) or to_int(tr.get("position"), 0),
                               "total": total, "recording_id": rec.get("id", ""),
                               "length_s": to_int(tr.get("length") or rec.get("length"), 0) / 1000.0})
        if tracks:
            with self._albums_lock:
                if len(self._albums) > 200:
                    self._albums.clear()
                self._albums[key] = {"tracks": tracks, "year": result["year"], "genre": result["genre"],
                                     "release_id": result["release_id"], "release_title": result["release_title"]}

    def lookup(self, artists, title, album):
        """{year, track_no, track_total, genre, recording_id, release_id, release_title, length_s} or None.
        Fork v84: songs of an album already matched come from its saved track list (no call)."""
        key = self._album_key(artists, album)
        if key:
            hit = self._from_album(key, title)
            if hit:
                return hit
        result = self._lookup(artists, title, album)
        if key and result and result.get("album_sim", 0) >= 0.85 and result.get("release_id"):
            self._remember_album(key, result)
        if result:
            result.pop("album_sim", None)
        return result

    def _lookup(self, artists, title, album):
        base = f"recording:{_phrase(title)}" + (f" AND artist:{_phrase(artists[0])}" if artists else "")
        best = None
        for q in ([base + f" AND release:{_phrase(album)}"] if album else []) + [base]:
            data = self._get("recording", {"query": q, "limit": 15}) or {}
            cand = self._pick(data.get("recordings") or [], artists, title, album)
            if cand and (best is None or cand["score"] > best["score"]):
                best = cand
            if best and best["album_sim"] >= 0.85:
                break
        if not best:
            return None
        rec, rel = best["rec"], best["rel"]
        track_no = track_total = 0
        media = rel.get("media") or []
        if media:
            m = media[0]
            track_total = to_int(m.get("track-count"), 0)
            tracks = m.get("track") or []
            if tracks:
                track_no = to_int(tracks[0].get("number"), 0)
            if not track_no and m.get("track-offset") is not None:
                track_no = to_int(m.get("track-offset"), -1) + 1
        year = _year(rel.get("date")) or _year(rec.get("first-release-date"))
        genre = ""
        try:
            genre = _top_genre(self._get(f"recording/{rec['id']}", {"inc": "genres+tags"}))
            group = (rel.get("release-group") or {}).get("id")
            if not genre and group:
                genre = _top_genre(self._get(f"release-group/{group}", {"inc": "genres+tags"}))
        except Exception as e:
            log.info("MusicBrainz genre lookup failed: %s", e)
        return {"year": year, "track_no": track_no, "track_total": track_total, "genre": genre,
                "recording_id": rec.get("id", ""), "release_id": rel.get("id", ""), "release_title": rel.get("title", ""),
                "length_s": to_int(rec.get("length"), 0) / 1000.0, "album_sim": best["album_sim"]}

    def album_year(self, artist, album):
        q = f"release:{_phrase(album)}" + (f" AND artist:{_phrase(artist)}" if artist else "")
        data = self._get("release", {"query": q, "limit": 10}) or {}
        best_year, best_score = "", 0.0
        for rel in data.get("releases") or []:
            s, y = sim(rel.get("title", ""), album), _year(rel.get("date"))
            if s >= 0.6 and y and (s > best_score + 0.05 or (abs(s - best_score) <= 0.05 and y < best_year)):
                best_year, best_score = y, max(s, best_score)
        return best_year


# -- the service --------------------------------------------------------------------------

class Galaxy:
    """Search endpoints plus one background download thread over the shared Downloads queue."""

    def __init__(self, studio, api=None, fetch=None, track_delay=None, mb=None):
        self.studio = studio
        self.mb = mb or MusicBrainz()
        self.limiter = QuotaLimiter()
        self._quota_saved = 0.0
        try:
            self.limiter.load(studio._read(QUOTA_FILE))
        except Exception as e:
            log.info("Could not read the saved Galaxy API quota: %s", e)
        self.limiter.on_change = self._save_quota
        self.api = api or GDApi(self.limiter)
        self.fetch = fetch or (lambda url, **kw: _session().get(url, **kw))  # file and cover downloads
        data = studio._read(STATE_FILE)
        self.state = data if isinstance(data, dict) else {}
        self.state.setdefault("settings", {})
        self.apply_settings()
        if track_delay is not None:
            self.track_delay = track_delay
        if self.state.pop("paused", False):  # v11/v12 kept the pause here; it is shared now
            studio.download_manager.state["paused"] = True
        self.state.setdefault("source", "netease")
        self.state.setdefault("picks", {})
        self.lock = threading.RLock()
        self.on_failed = None  # v65: set by Discography: a song with no download link tries YouTube, Bandcamp, Soulseek
        self.wake = threading.Event()
        self.cancel_id = None
        self.thread = None
        self.stopping = False
        self.waiting_until = 0.0
        self.active = None  # id of the song downloading now
        # fork v83: a second thread finishes (MusicBrainz, cover, lyrics, tags) while the next song downloads
        self.finishing = None
        self.finish_cancel_id = None
        self._orphans = set()   # fork v114: thread ids given up on by a Reset
        self._finish_q = queue.Queue(maxsize=1)
        self.finisher = None
        self._last_done = 0.0
        self._t0 = 0.0
        self._pre, self._pre_lock = {}, threading.Lock()  # fork v90: the next song's lookups, done while this one downloads
        self._mb_lock = threading.Lock()  # one MusicBrainz lookup at a time, so an album is asked for once
        self._cover_gate = threading.Semaphore(2)
        self.gd_lyrics = True
        self._dl_covers, self._dl_cover_lock = collections.OrderedDict(), threading.Lock()  # fork v92: one cover per album, not per song
        self._hq_miss, self._dead = {}, {}  # fork v92: albums without 320, songs with no link anywhere
        self._lyrics_skipped = set()
        self._cover_memory, self._cover_misses = {}, {}
        manager = studio.download_manager
        manager.register("galaxy", self)
        with manager.lock:  # a download that was running when Tagcast stopped starts again
            for item in manager.state["queue"]:
                if item.get("state") == "active" and item.get("source") == "galaxy":
                    item.update(state="queued", step=-1, step_detail="", progress=0)
        if any(i.get("state") == "queued" and i.get("source") == "galaxy" for i in manager.state["queue"]):
            self.ensure_worker()

    def _persist(self):
        self.studio._write(STATE_FILE, self.state)

    def _save_quota(self, force=False):
        now = time.monotonic()
        if force or now - self._quota_saved >= 3.0:  # at most every 3 s
            self._quota_saved = now
            self.studio._write(QUOTA_FILE, self.limiter.export())

    @property
    def manager(self):
        return self.studio.download_manager

    def folder(self):
        return self.manager.folder()

    def _source(self, source):
        source = source or self.state["source"]
        if source not in OPEN_SOURCES + OTHER_SOURCES:
            raise GalaxyError("Choose netease, joox or bilibili.")
        return source

    # -- searching -------------------------------------------------------------------

    def _annotate(self, tracks, album_artist=None, numbered=False):
        """Each track with its status against iBroadcast, the history and the download folder."""
        if not tracks:
            return []
        items = [{"kind": "song", "title": t["title"], "artist": (t["artists"] or [""])[0], "album": t["album"]}
                 for t in tracks]
        results = self.manager.check(items)["results"]
        queued = {(i["payload"]["source"], i["payload"]["id"]): i["state"] for i in self.manager.state["queue"]
                  if isinstance(i.get("payload"), dict) and i.get("state") in ("queued", "active")}
        out = []
        for n, (t, r) in enumerate(zip(tracks, results), 1):
            row = {**t, "status": r["status"], "you_have": r["you_have"]}
            artist = album_artist or (t["artists"] or ["Unknown Artist"])[0]
            on_disk = find_existing_by_title(self.folder(), artist, t["album"], t["title"])
            if on_disk:
                row["on_disk"] = str(on_disk)
            if numbered:
                row["track_no"] = n
                row["path"] = str(build_path(self.folder(), artist, t["album"], n, t["title"], "{ext}"))
            if (t["source"], t["id"]) in queued:
                row["queued"] = queued[(t["source"], t["id"])]
            out.append(row)
        return out

    def search(self, mode, query, source=None):
        query = " ".join(str(query or "").split())
        if not query or len(query) > 200:
            raise GalaxyError("Type what to search for (at most 200 characters).")
        source = self._source(source)
        if source != self.state["source"]:
            self.state["source"] = source
            self._persist()
        if mode == "album":  # v66: list every match to pick from, flagging other artists' same-named albums
            albums = album_candidates(self.api, source, query)
            return {"mode": "album_list", "query": query, "source": source, "albums": albums, **self.status()}
        if mode == "artist":
            tracks = artist_tracks(self.api, source, query)
            albums = {}
            for t in tracks:
                entry = albums.setdefault(t["album"] or "Unknown Album", {"songs": 0, "source": t["source"], "pic_id": ""})
                entry["songs"] += 1
                entry["pic_id"] = entry["pic_id"] or t["pic_id"]
            return {"mode": mode, "query": query, "source": source, "tracks": self._annotate(tracks),
                    "albums": [{"name": n, **e} for n, e in albums.items()], **self.status()}
        if mode == "track":
            return {"mode": mode, "query": query, "source": source,
                    "tracks": self._annotate(self.api.search(source, query, SEARCH_COUNT, 1)), **self.status()}
        raise GalaxyError("Search by artist, album or track.")

    def album(self, album, artist=None, source=None):
        album = " ".join(str(album or "").split())
        if not album:
            raise GalaxyError("Choose an album.")
        source = self._source(source)
        tracks, found = fetch_album_exact(self.api, source, album, artist or None)
        if not tracks:
            others = " / ".join(s for s in OPEN_SOURCES if s != source)
            return {"mode": "album", "query": album, "source": source, "found": False, "tracks": [],
                    "note": f"No album named exactly “{album}” on {source}. Other editions and loose songs are skipped."
                            + (f" Try {others}." if others else ""),
                    **self.status()}
        album_artist = artist if artist and any(artist_matches(a, artist) for t in tracks for a in t["artists"]) \
            else album_artist_for(tracks)
        rows = self._annotate(tracks, album_artist, numbered=True)
        for row in rows:
            row["preview"] = tag_preview(row, album_artist, row["track_no"], len(rows))
        cover = next((t for t in tracks if t["pic_id"]), None)
        return {"mode": "album", "query": album, "source": source, "found": True, "album": found,
                "album_artist": album_artist, "tracks": rows,
                "cover": {"source": cover["source"], "pic_id": cover["pic_id"]} if cover else None,
                **self.status()}

    # -- queueing --------------------------------------------------------------------

    @staticmethod
    def _other_artists(tracks, album_artist):
        """Fork v135: tracks credited to nobody related to the album artist (Galaxy once listed a mixtape together with
        12 songs by other artists under the same album name). Only when the album artist owns the bigger share;
        compilations and split releases are never trimmed. Returns [(index, primary artist)]."""
        from .downloads import artist_keys  # late: downloads imports this module
        mine = artist_keys(album_artist)
        if not mine or match_key(album_artist) in ("variousartists", "va", "various"):
            return []
        foreign = [(i, str((t.get("artists") or [""])[0])) for i, t in enumerate(tracks)
                   if not (artist_keys(*[str(a) for a in t.get("artists") or []]) & mine)]
        return foreign if foreign and len(tracks) - len(foreign) > len(foreign) else []

    def add(self, tracks, album_artist=None, total=None, album=False, include_other=False):
        """Queue songs. Songs you may have (iBroadcast, history, already in the folder) are held."""
        if not isinstance(tracks, list) or not tracks or len(tracks) > 500:
            raise GalaxyError("Choose between 1 and 500 songs.")
        other = {}
        if total and album_artist and not include_other:
            skipped = self._other_artists([t for t in tracks if isinstance(t, dict)], album_artist)
            if skipped:
                gone = {i for i, _ in skipped}
                other = {"count": len(gone), "names": list(dict.fromkeys(a for _, a in skipped if a))[:6],
                         "ids": [str(tracks[i].get("id")) for i in sorted(gone)]}
                tracks = [t for i, t in enumerate(tracks) if i not in gone]
        items = []
        for t in tracks:
            if not isinstance(t, dict) or not str(t.get("id", "")).strip() or not str(t.get("title", "")).strip():
                raise GalaxyError("A song is missing its id or title. Search again.")
            source = self._source(t.get("source"))
            artists = [str(a) for a in t.get("artists") or [] if str(a).strip()][:20]
            artist = str(album_artist or (artists or ["Unknown Artist"])[0])
            payload = {"id": str(t["id"]), "source": source, "artists": artists, "album": str(t.get("album") or ""),
                       "album_artist": artist, "pic_id": str(t.get("pic_id") or ""),
                       "lyric_id": str(t.get("lyric_id") or ""),
                       "track_no": to_int(t.get("track_no"), 0) or None, "track_total": to_int(total, 0) or None,
                       "fixed_numbering": bool(t.get("track_no"))}
            items.append({"kind": "song", "title": str(t["title"]), "artist": (artists or [""])[0],
                          "album": payload["album"], "payload": payload})

        def on_disk(item):
            p = item["payload"]
            found = find_existing_by_title(self.folder(), p["album_artist"], p["album"], item["title"])
            return {"where": "folder", "title": item["title"], "artist": item["artist"], "album": p["album"],
                    "path": str(found)} if found else None

        result = self.manager.submit(items, "galaxy", pre_check=on_disk, album=album)
        self.ensure_worker()
        return {**result, "other_artists": other} if other else result

    # -- queue controls ----------------------------------------------------------------

    def control(self, action, ids=None):
        self.manager.control(action, ids)
        self.wake.set()
        return self.status()

    def active_ids(self):
        return [i for i in (self.active, self.finishing) if i]

    def cancel(self, item_id):
        if item_id == self.active:
            self.cancel_id = item_id
        if item_id == self.finishing:
            self.finish_cancel_id = item_id

    def abandon(self, item_id):
        """fork v114: a Reset could not stop this song (its thread is jammed): give that thread up and start a new one.
        The old thread ends by itself, without touching the queue, if it ever wakes up."""
        with self.lock:
            if item_id == self.active and self.thread:
                self._orphans.add(self.thread.ident)
                self.thread = None
                self.active = self.cancel_id = None
            if item_id == self.finishing and self.finisher:
                self._orphans.add(self.finisher.ident)
                self.finisher = None
                self.finishing = self.finish_cancel_id = None
            self.ensure_worker()

    def _finish_idle(self):
        return self.finishing is None and self._finish_q.empty()

    def status(self):
        api = self.limiter.status()
        return {"paused": self.manager.is_paused(), "api": api, "active": self.active, "settings": self.settings(),
                "next_in": max(0, round(self.waiting_until - time.monotonic())),
                "running": bool(self.thread and self.thread.is_alive())}

    # -- the download thread ------------------------------------------------------------

    def ensure_worker(self):
        with self.lock:
            if self.thread and self.thread.is_alive():
                self.wake.set()
                return
            self.stopping = False
            self.thread = threading.Thread(target=self._loop, name="GalaxyDownloads", daemon=True)
            self.thread.start()

    def shutdown(self):
        self.stopping = True
        self.wake.set()
        try:
            self._save_quota(force=True)
        except Exception as e:
            log.info("Could not save the Galaxy API quota: %s", e)

    def _sleep(self, secs):
        end = time.monotonic() + secs
        while True:
            if self.stopping:
                raise StopRequested()
            self._check_cancel()
            r = end - time.monotonic()
            if r <= 0:
                return
            time.sleep(min(0.2, r))

    def _check_cancel(self):
        if threading.get_ident() in self._orphans:
            raise Abandoned()
        if self.active and self.cancel_id == self.active:
            raise JobCancelled()

    def _step(self, item_id, idx, detail="", **extra):
        self.manager.update_item(item_id, step=idx, step_detail=detail, **extra)

    def _fail(self, job_id, e):
        if isinstance(e, (JobFailed, GalaxyError)):
            self.manager.update_item(job_id, persist=True, state="failed", note=str(e), speed=0, eta=0)
            if self.on_failed and (isinstance(e, GalaxyBlocked) or any(  # v65/v70/v84: try the other sources
                    w in str(e) for w in ("No download link", "Preview only", "Download failed", "Download HTTP",
                                          "Empty download", "gave up after"))):
                failed = self.manager.item(job_id)
                threading.Thread(target=self.on_failed, args=(failed,), daemon=True, name="galaxy-fallback").start()
        else:  # never let one song stop the queue
            log.error("Galaxy download failed", exc_info=(type(e), e, e.__traceback__))
            self.manager.update_item(job_id, persist=True, state="failed", note=f"{type(e).__name__}: {e}")

    def _loop(self):
        _tls.sleep = self._sleep
        _tls.on_quota_wait = lambda secs: self.active and self._step(
            self.active, self.manager.item(self.active).get("step", 0) if self.manager.item(self.active) else 0,
            f"Waiting for the API limit ({self.limiter.max_calls} per 5 min) - {secs:.0f} s")
        self._start_finisher()
        while not self.stopping:
            # Everything in here used to run unguarded ahead of each song's own try/except
            # below (is_paused/next_queued, both of which can hit the shared queue's _persist);
            # any exception there used to kill this whole thread silently, leaving the rest of
            # the queue stuck with nothing explaining why. The watchdog in downloads.py also
            # restarts a thread that dies despite this, but it should no longer need to.
            try:
                job = None if self.manager.is_paused() else self.manager.next_queued("galaxy")
                if job is None:
                    self.wake.wait(0.5)
                    self.wake.clear()
                    # v83: stay alive while the finisher still works on the last song, so the
                    # watchdog never sees an "active" song with a dead thread.
                    if not self.manager.has_queued("galaxy") and not self.manager.is_paused() and self._finish_idle():
                        with self.lock:   # fork v117: decide under the lock ensure_worker uses, so a song added now is not missed
                            if not self.manager.has_queued("galaxy"):
                                self.thread = None
                                return  # nothing left; add() starts a new thread
                        continue
                    continue
                self.active, self.cancel_id = job["id"], None
                handed = False
                try:
                    self._start_finisher()   # fork v117: a finisher that just gave up while idle is replaced here
                    self._prefetch_next()
                    ctx = self._fetch_stage(job)
                    self._finish_q.put((job, ctx))  # waits while the finisher is still on the song before
                    handed = True
                    if self.cancel_id == job["id"]:  # cancelled while waiting for the finisher
                        ctx["cancel"] = True
                        self.cancel(job["id"])
                except StopRequested:
                    self.manager.update_item(job["id"], persist=True, state="queued", step=-1, step_detail="", progress=0)
                    break
                except JobCancelled:
                    self.manager.cancelled(job["id"])
                except Exception as e:
                    self._fail(job["id"], e)
                finally:
                    if threading.get_ident() not in self._orphans:
                        if not handed:
                            self._cleanup(job["id"])
                        self.active = self.cancel_id = None
                if self.manager.has_queued("galaxy") and not self.manager.is_paused() and not self.stopping:
                    self.waiting_until = time.monotonic() + self.track_delay
                    try:
                        self._sleep(self.track_delay)
                    except (StopRequested, JobCancelled):
                        pass
                    self.waiting_until = 0.0
            except Abandoned:
                return
            except Exception:
                log.exception("Galaxy download thread hit an unexpected error; continuing")
                self.active = self.cancel_id = None
                time.sleep(1)  # avoid a tight loop if something keeps failing the same way

    # -- the finisher thread (fork v83) ---------------------------------------------------

    def _start_finisher(self):
        with self.lock:
            if self.finisher and self.finisher.is_alive():
                return
            self.finisher = threading.Thread(target=self._finish_loop, name="GalaxyFinish", daemon=True)
            self.finisher.start()

    def _finish_sleep(self, secs):
        end = time.monotonic() + secs
        while True:
            if self.stopping:
                raise StopRequested()
            self._check_finish_cancel()
            r = end - time.monotonic()
            if r <= 0:
                return
            time.sleep(min(0.2, r))

    def _check_finish_cancel(self):
        if threading.get_ident() in self._orphans:
            raise Abandoned()
        if self.finishing and self.finish_cancel_id == self.finishing:
            raise JobCancelled()

    def _finish_loop(self):
        _tls.sleep = self._finish_sleep
        while True:
            try:
                job, ctx = self._finish_q.get(timeout=1.0)
            except queue.Empty:
                if self.stopping or not (self.thread and self.thread.is_alive()):
                    return
                continue
            self.finishing = job["id"]
            self.finish_cancel_id = job["id"] if ctx.get("cancel") else None
            try:
                self._finish_stage(job, ctx)
            except StopRequested:
                self.manager.update_item(job["id"], persist=True, state="queued", step=-1, step_detail="", progress=0)
            except JobCancelled:
                self.manager.cancelled(job["id"])
            except Abandoned:
                return
            except Exception as e:
                self._fail(job["id"], e)
            finally:
                if threading.get_ident() not in self._orphans:
                    self._cleanup(job["id"])
                    self.finishing = self.finish_cancel_id = None

    def _part_path(self, item_id):
        return Path(self.folder()) / "_incomplete" / f"{item_id}.part"

    def _prefetch_next(self):
        """Fork v90: while this song downloads, the next one's MusicBrainz match and cover are looked up in the
        background, so its finishing step has little left to wait for. Lyrics need the downloaded audio length
        and still come after the download."""
        nxt = self.manager.peek_queued("galaxy")
        if not nxt:
            return
        jid, p = nxt["id"], nxt["payload"]
        with self._pre_lock:
            stale = [k for k in self._pre if k != jid]
        for k in stale:   # fork v117: songs removed from the queue left their entry behind and switched prefetching off
            it = self.manager.item(k)
            if not it or it.get("state") not in ("queued", "active"):
                with self._pre_lock:
                    self._pre.pop(k, None)
        with self._pre_lock:
            if jid in self._pre or len(self._pre) >= 6:
                return
            entry = self._pre[jid] = {"done": threading.Event()}

        def work():
            try:
                try:
                    with self._mb_lock:
                        entry["mb"] = self.mb.lookup(p["artists"], nxt["title"], p["album"])
                except (StopRequested, JobCancelled):
                    raise
                except Exception as e:  # a lookup failure never fails the download
                    log.info("MusicBrainz lookup failed for %s: %s", nxt["title"], e)
                    entry["mb"] = None
                entry["mb_done"] = True
                entry["cover"] = self.fetch_cover(p)
                entry["cover_done"] = True
            except (StopRequested, JobCancelled):
                pass  # stopped or cancelled: the finishing step does what is left itself
            except Exception:
                log.info("Galaxy prefetch failed", exc_info=True)
            finally:
                entry["done"].set()
        threading.Thread(target=work, name="GalaxyPrefetch", daemon=True).start()

    def _take_prefetch(self, item_id):
        with self._pre_lock:
            entry = self._pre.pop(item_id, None)
        if entry:
            entry["done"].wait(30)
        return entry or {}

    def _cleanup(self, item_id):
        with self._pre_lock:
            self._pre.pop(item_id, None)
        part = self._part_path(item_id)
        try:
            part.unlink(missing_ok=True)
            part.parent.rmdir()  # only when empty
        except OSError:
            pass

    def process(self, job):
        """Both stages in one go (the worker runs them on two threads, fork v83)."""
        self._finish_stage(job, self._fetch_stage(job))

    def _fetch_stage(self, job):
        """Link, download and audio check: the part that uses the GD Studio quota and the network."""
        jid = job["id"]
        t = [time.monotonic()]
        self.manager.update_item(jid, started=time.time(), speed=0, eta=0)
        self._step(jid, 0, "Requesting link…")
        link = self.get_link(job)
        t.append(time.monotonic())
        self._step(jid, 0, f"{link['br'] or '?'} kbps via {link['source']}")
        part = self._part_path(jid)
        part.parent.mkdir(parents=True, exist_ok=True)
        self._step(jid, 1, "Connecting…")
        nbytes = self.download(jid, link["url"], part)
        fmt, real = self.check_audio(part, link, nbytes)
        t.append(time.monotonic())
        self._step(jid, 1, f"{nbytes / 1048576:.1f} MB · {fmt.upper()} · finishing…")
        return {"link": link, "part": part, "nbytes": nbytes, "fmt": fmt, "real": real,
                "timing": {"link": t[1] - t[0], "download": t[2] - t[1]}}

    def _finish_stage(self, job, ctx):
        """MusicBrainz, cover, lyrics, tags and the move into the music folder."""
        p = job["payload"]
        jid = job["id"]
        link, part, nbytes, fmt, real = ctx["link"], ctx["part"], ctx["nbytes"], ctx["fmt"], ctx["real"]
        timing, t0 = ctx.get("timing", {}), time.monotonic()
        self._step(jid, 2, "Searching recordings…")
        pre = self._take_prefetch(jid)
        if pre.get("mb_done"):
            mbinfo = pre["mb"]
        else:
            try:
                with self._mb_lock:
                    mbinfo = self.mb.lookup(p["artists"], job["title"], p["album"])
            except (StopRequested, JobCancelled):
                raise
            except Exception as e:  # a lookup failure never fails the download
                log.info("MusicBrainz lookup failed for %s: %s", job["title"], e)
                mbinfo = None
        self._step(jid, 2, f"Matched “{mbinfo['release_title']}” {mbinfo['year']}".strip() if mbinfo
                   else "No match - year/genre missing")
        if real < SHORT_SECONDS and not p.get("allow_short"):
            self.check_short(jid, real, (mbinfo or {}).get("length_s", 0), job["title"])
        track_no, total = to_int(p.get("track_no"), 0), to_int(p.get("track_total"), 0)
        if mbinfo and not p.get("fixed_numbering"):
            track_no = mbinfo.get("track_no") or track_no
            total = mbinfo.get("track_total") or total
        year, genre = (mbinfo or {}).get("year", ""), (mbinfo or {}).get("genre", "")
        t1 = time.monotonic()
        self._step(jid, 3, "Fetching cover…")
        cover = pre["cover"] if pre.get("cover_done") else self.fetch_cover(p)
        lyrics = self.fetch_lyrics(link, p, job["title"], real, jid)
        t2 = time.monotonic()
        self._step(jid, 3, {"flac": "Writing FLAC tags…", "m4a": "Writing M4A tags…"}.get(fmt, "Writing ID3v2.4…"))
        # fork v109: asked for as a song by this artist: Artist A first, Album Artist A, no "feat." in the title
        from .featured import credit_for
        title, artists, album_artist = credit_for(job.get("for_artist", ""), job["title"], p["artists"], p["album_artist"])
        write_tags(part, fmt, title=title, artists=artists, album_artist=album_artist,
                   album=p["album"], track_no=track_no, track_total=total, year=year, genre=genre, cover=cover,
                   mb_track_id=(mbinfo or {}).get("recording_id", ""), mb_release_id=(mbinfo or {}).get("release_id", ""), lyrics=lyrics)
        final = build_path(self.folder(), album_artist, p["album"], track_no, title, fmt)
        final.parent.mkdir(parents=True, exist_ok=True)
        os.replace(part, final)
        if lyrics:  # fork v79: the same timed lyrics next to the song, as a .lrc file
            try:
                final.with_suffix(".lrc").write_text(lyrics, encoding="utf-8")
            except OSError as e:
                log.info("Could not save the .lrc file for %s: %s", final, e)
        for other in AUDIO_EXTS:  # a re-download in another format replaces the old copy
            if other != fmt:
                try:
                    final.with_suffix("." + other).unlink(missing_ok=True)
                except OSError:
                    pass
        missing = [name for name, value in (("year", year), ("genre", genre)) if not value]
        extras = ([f"{'/'.join(missing)} missing"] if missing else []) + (["no cover"] if not cover else [])
        if jid in self._lyrics_skipped:
            self._lyrics_skipped.discard(jid)
            if not lyrics:
                extras.append("lyrics skipped (API limit) - Find lyrics can add them")
        # fork v83: seconds per step, to compare speeds (also in the log)
        timing = {**timing, "musicbrainz": t1 - t0, "cover_lyrics": t2 - t1, "tags": time.monotonic() - t2}
        timing_text = " · ".join(f"{k.replace('_', '+')} {v:.1f}s" for k, v in timing.items())
        now = time.monotonic()
        gap = now - self._last_done if self._last_done and now - self._last_done < 600 else 0.0
        self._last_done = now
        log.info("Galaxy timing %s: %s%s", job["title"], timing_text, f" · {gap:.1f}s after the previous song" if gap else "")
        extras.append((f"{gap:.0f}s after previous" if gap else "first song") + f" ({timing_text})")
        self.manager.update_item(jid, persist=True, state="done", step=4, step_detail=str(final),
                                 note="Saved" + (f" · {', '.join(extras)}" if extras else ""), path=str(final),
                                 timing=timing_text, took=round(sum(timing.values()), 1),
                                 progress=100, finished=time.time(), size_mb=round(nbytes / 1048576, 2),
                                 format=fmt, speed=0, eta=0, year=year, genre=genre, track_no=track_no)
        self.manager.record({"title": title, "artists": artists, "album": p["album"],
                             "source": "galaxy", "path": str(final)})
        tagclean = getattr(self.studio, "tagclean", None)  # v46: artist "A; B", album artist, genre
        if tagclean is not None:
            try:
                tagclean.tidy_downloaded([final])
            except Exception:
                log.exception("Could not queue the tag clean-up for a download")
        fingerprints = getattr(self.studio, "fingerprints", None)  # fork v109: same audio already in the library?
        if fingerprints is not None:
            fingerprints.check_download(final, jid)

    def get_link(self, job):
        p = job["payload"]
        album_key = (p["source"], str(p.get("album") or "").casefold())

        def try_rates(source, tid):
            # fork v92: after two songs of an album had no 320, the rest ask for 128 first (one call, not two)
            rates = [128, BITRATE] if self._hq_miss.get(album_key, 0) >= 2 else [BITRATE, 128]
            for b in rates:
                try:
                    info = self.api.url(source, tid, b)
                except (StopRequested, JobCancelled, GalaxyBlocked):   # fork v117: a firewall block is not "no link"
                    raise
                except Exception as e:
                    log.info("Galaxy url call failed (%s, br=%s): %s", source, b, e)
                    continue
                if info.get("url"):
                    info["source"], info["id"] = source, tid
                    info["br"] = info.get("br") or b
                    if source == p["source"]:
                        if b == 128 and rates[0] == BITRATE:
                            self._hq_miss[album_key] = self._hq_miss.get(album_key, 0) + 1
                        elif b == BITRATE:
                            self._hq_miss[album_key] = 0
                    return info
            return None

        info = try_rates(p["source"], p["id"])
        if info:
            return info
        dead_key = (p["source"], str(p["id"]))
        if time.time() - self._dead.get(dead_key, 0) < 3600:  # fork v92: it had no link anywhere a moment ago
            raise JobFailed("No download link (other sources were tried less than an hour ago; skipped to save API calls)")
        query = f"{(p['artists'] or [''])[0]} {job['title']}".strip()
        for alt in [s for s in FALLBACK_SOURCES if s != p["source"]]:
            self._step(job["id"], 0, f"Trying {alt}…")
            try:
                results = self.api.search(alt, query, 10, 1)
            except (StopRequested, JobCancelled, GalaxyBlocked):   # fork v117
                raise
            except Exception as e:
                log.info("Galaxy fallback search on %s failed: %s", alt, e)
                continue
            best, best_score = None, 0.0
            for r in results:
                t = sim(r["title"], job["title"])
                a = max((sim(x, y) for x in r["artists"] for y in p["artists"]), default=0.0)
                if t >= 0.8 and a >= 0.7 and t + a > best_score:
                    best, best_score = r, t + a
            if best:
                info = try_rates(alt, best["id"])
                if info:
                    return info
        self._dead[dead_key] = time.time()
        if len(self._dead) > 2000:
            self._dead.clear()
        raise JobFailed("No download link (tried 320 and 128 kbps and other sources)")

    def download(self, jid, url, part):
        attempt = 0
        while True:
            try:
                with self.fetch(url, stream=True, timeout=(15, 60)) as r:
                    if r.status_code == 429 or r.status_code >= 500:
                        raise TransientHTTPError(f"HTTP {r.status_code}")
                    if r.status_code != 200:
                        raise JobFailed(f"Download HTTP {r.status_code}")
                    total = to_int(r.headers.get("Content-Length"), 0)
                    done, last = 0, 0.0
                    self._t0 = time.monotonic()
                    # v67: another source's clean-up may have removed the shared, empty _incomplete folder.
                    Path(part).parent.mkdir(parents=True, exist_ok=True)
                    with open(part, "wb") as f:
                        for chunk in r.iter_content(64 * 1024):
                            if self.stopping:
                                raise StopRequested()
                            self._check_cancel()
                            if not chunk:
                                continue
                            f.write(chunk)
                            done += len(chunk)
                            now = time.monotonic()
                            if now - last > 0.3:
                                last = now
                                self._progress(jid, done, total)
                    self._progress(jid, done, total)
                    if total and done < total:
                        raise TransientHTTPError(f"incomplete ({done}/{total} bytes)")
                    if done == 0:
                        raise JobFailed("Empty download")
                    return done
            except (TransientHTTPError, requests.Timeout, requests.ConnectionError,
                    requests.exceptions.ChunkedEncodingError) as e:
                if attempt >= 3:
                    raise JobFailed(f"Download failed: {e}") from None
                delay = 2.0 * (2 ** attempt) + random.uniform(0, 0.5)
                attempt += 1
                self._step(jid, 1, f"Retry {attempt}/3 in {delay:.0f}s ({e})")
                self._sleep(delay)

    def _progress(self, jid, done, total):
        pct = int(done * 100 / total) if total else 0
        mb_done, mb_total = done / 1048576, total / 1048576
        elapsed = max(0.001, time.monotonic() - self._t0)
        speed = mb_done / elapsed if elapsed > 0.3 else 0.0
        eta = (mb_total - mb_done) / speed if speed > 0 and total else 0.0
        detail = f"{mb_done:.1f} / {mb_total:.1f} MB" if total else f"{mb_done:.1f} MB"
        if speed:
            detail += f" · {speed:.2f} MB/s"
        self.manager.update_item(jid, step=1, step_detail=detail, progress=pct, speed=round(speed, 2), eta=round(eta))

    def check_audio(self, part, link, nbytes):
        try:
            fmt = detect_audio_format(part)
        except ValueError as e:
            raise JobFailed(str(e)) from None
        try:
            real, real_br = read_duration(part, fmt)
        except Exception as e:
            raise JobFailed(f"Unreadable {fmt.upper()}: {e}") from None
        api_br, size_b = to_int(link.get("br"), 0), api_size_bytes(link.get("size"))
        preview, why = False, ""
        if api_br > 320:  # lossless: "br" is a quality code, compare the sizes instead
            if size_b > 0 and nbytes < 0.6 * size_b:
                preview, why = True, f"got {nbytes / 1048576:.1f} MB of {size_b / 1048576:.1f} MB"
        else:
            br = api_br or real_br
            size_b = size_b or float(nbytes)
            expected = (size_b * 8) / (br * 1000) if br > 0 else 0.0
            if expected > 0 and real < 0.6 * expected:
                preview, why = True, f"expected ~{expected:.0f}s"
        if preview:
            raise JobFailed(f"Preview only ({real:.0f}s" + (f", {why})" if why else ")"))
        return fmt, real

    @staticmethod
    def short_by_name(title):
        """Fork v135: the title itself says it is a short track ("Intro", "Outro (feat. X)", "House (Skit)")."""
        from .downloads import GENERIC_WORDS  # late: downloads imports this module
        filler = {"the", "a", "pt", "part", "i", "ii", "iii", "iv"}
        base = re.findall(r"[a-z]+", re.sub(r"\([^)]*\)|\[[^\]]*\]", " ", str(title)).lower())
        inside = re.findall(r"[a-z]+", " ".join(re.findall(r"[\(\[]([^\)\]]*)[\)\]]", str(title))).lower())
        return (bool(base) and all(w in GENERIC_WORDS or w in filler for w in base) and any(w in GENERIC_WORDS for w in base)) \
            or any(w in GENERIC_WORDS for w in inside)

    def check_short(self, jid, real, mb_length, title=""):
        """A file under SHORT_SECONDS that arrived whole: a real short track (an intro, a skit)
        or a ~30 s preview whose announced size was the preview's own. Short alone is not proof
        (v31): MusicBrainz's length for the recording decides when it knows the song; when it
        doesn't, the item fails with a "Keep it (short track)" button rather than guessing."""
        if mb_length > 0:
            if real >= 0.85 * mb_length - 2:
                return  # MusicBrainz agrees the song is this short
            mins, secs = divmod(round(mb_length), 60)
            raise JobFailed(f"Preview only ({real:.0f}s; MusicBrainz says {mins}:{secs:02d})")
        if self.short_by_name(title):
            return  # v135: nothing says it is a preview, and its name says it is short
        self.manager.update_item(jid, short_seconds=round(real))
        raise JobFailed(f"Maybe a preview ({real:.0f}s) - if it really is a short track, press Keep it")

    def fetch_lyrics(self, link, p, title="", duration=0.0, job_id=None):
        """Fork v79: the song's timed lyrics (credit lines removed), "" when there are none. Never fails a download.
        Fork v83: LRCLIB first (no GD Studio quota); the GD Studio lyric call only when LRCLIB has nothing."""
        from .playback_lyrics import MAX_TEXT, gdstudio_clean_lrc
        artist = re.split(r"\s*(?:·|;|,|&|/| feat\.? | ft\.? | x )\s*", str((p.get("artists") or [""])[0]))[0].strip()
        text, instrumental = lrclib_synced(getattr(self, "fetch", None), artist, title, p.get("album", ""), duration)
        if instrumental:
            return ""
        if text:
            text = gdstudio_clean_lrc(text).strip()
            if text and len(text) <= MAX_TEXT and "\x00" not in text and len(text.splitlines()) >= 2:
                return text + "\n"
        if getattr(self, "gd_lyrics", True) is False:
            return ""
        lyric_id = p.get("lyric_id") if link.get("source") == p.get("source") else ""
        lyric_id = str(lyric_id or link.get("id") or p.get("id") or "")
        try:
            text = gdstudio_clean_lrc(self.api.lyric(link.get("source") or p["source"], lyric_id, block=False)).strip()
        except (StopRequested, JobCancelled):
            raise
        except GalaxyQuotaBusy:  # fork v92: never hold the queue for a lyric call; "Find lyrics" can add them later
            if job_id is not None and hasattr(self, "_lyrics_skipped"):
                self._lyrics_skipped.add(job_id)
            return ""
        except Exception as e:
            log.info("Galaxy lyrics fetch failed: %s", e)
            return ""
        if not text or len(text) > MAX_TEXT or "\x00" in text or len(text.splitlines()) < 2:
            return ""
        return text + "\n"

    def fetch_cover(self, p, size=500):
        """Fork v92: kept per (source, picture), so the songs of an album share one cover and one API call."""
        if not p.get("pic_id"):
            return None
        key = (p["source"], str(p["pic_id"]), size)
        with self._dl_cover_lock:
            hit = self._dl_covers.get(key)
            if hit:
                self._dl_covers.move_to_end(key)
                return hit
            cover = self._fetch_cover(p, size)
            if cover:
                self._dl_covers[key] = cover
                while len(self._dl_covers) > 30:
                    self._dl_covers.popitem(last=False)
            return cover

    def _fetch_cover(self, p, size=500):
        urls = []
        if p["source"] == "netease":
            urls.append(netease_pic_url(p["pic_id"], size))
        for url in urls + [None]:
            try:
                if url is None:
                    url = self.api.pic(p["source"], p["pic_id"], size, low=True)
                    if not url:
                        return None
                r = self.fetch(url, timeout=20)
                if r.status_code == 200 and image_mime(r.content):
                    return r.content
            except (StopRequested, JobCancelled):
                raise
            except Exception as e:
                log.info("Galaxy cover fetch failed: %s", e)
        return None

    # -- settings ------------------------------------------------------------------------

    def settings(self):
        saved = self.state["settings"]
        return {"track_delay": float(saved.get("track_delay", TRACK_DELAY)),
                "api_delay": float(saved.get("api_delay", API_DELAY)),
                "api_quota": int(saved.get("api_quota", API_QUOTA)),
                "gd_lyrics": saved.get("gd_lyrics", True) is not False}

    def apply_settings(self):
        saved = self.state["settings"]
        if not saved.get("v83") :  # the old 6 s default was saved with the other settings; move it to the new default
            if float(saved.get("track_delay", TRACK_DELAY)) == 6.0:
                saved["track_delay"] = TRACK_DELAY
            saved["v83"] = True
        s = self.settings()
        self.track_delay = s["track_delay"]
        self.limiter.interval, self.limiter.max_calls = s["api_delay"], s["api_quota"]
        self.gd_lyrics = s["gd_lyrics"]

    def save_settings(self, body):
        if not isinstance(body, dict):
            raise GalaxyError("Choose the Galaxy settings.")
        new = dict(self.state["settings"])
        for key, (low, high) in SETTING_LIMITS.items():
            if key not in body:
                continue
            try:
                value = float(body[key])
            except (TypeError, ValueError):
                raise GalaxyError("Enter numbers for the Galaxy settings.") from None
            if not low <= value <= high:
                labels = {"track_delay": "The pause between songs", "api_delay": "The pause between API calls",
                          "api_quota": "The API quota"}
                raise GalaxyError(f"{labels[key]} must be between {low} and {high}.")
            new[key] = int(value) if key == "api_quota" else round(value, 1)
        if "gd_lyrics" in body:  # fork v92: GD Studio's own lyric call costs quota; LRCLIB does not
            if not isinstance(body["gd_lyrics"], bool):
                raise GalaxyError("Choose on or off for GD Studio lyrics.")
            new["gd_lyrics"] = body["gd_lyrics"]
        with self.lock:
            self.state["settings"] = new
            self.apply_settings()
            self._persist()
        return self.status()

    def album_years(self, artist, albums):
        """Release years for the album cards (MusicBrainz, about one album per second)."""
        if not isinstance(albums, list):
            raise GalaxyError("Choose albums.")
        years = {}
        for album in [str(a) for a in albums if str(a).strip() and a != "Unknown Album"][:40]:
            try:
                years[album] = self.mb.album_year(str(artist or ""), album)
            except Exception as e:
                log.info("MusicBrainz album year failed for %s: %s", album, e)
                years[album] = ""
        return {"years": years}

    # -- cover pictures for the page ---------------------------------------------------
    # Like the Galaxy app's cover cache: NetEase covers come straight from NetEase (no API
    # call); other sources use a low-priority API call that never takes the slots downloads
    # need. Pictures are kept on disk (galaxy-covers in the settings folder, at most 3,000);
    # a cover that could not be found is not asked for again within an hour.

    def _cover_dir(self):
        home = getattr(self.studio, "home", None)
        return Path(home) / "galaxy-covers" if home else None

    def thumbnail(self, source, pic_id, size=300):
        source = self._source(source)
        pic_id = str(pic_id or "").strip()
        if not re.fullmatch(r"[A-Za-z0-9_.\-]{1,200}", pic_id):
            raise GalaxyError("Unknown cover.")
        size = to_int(size, 300)
        size = 100 if size <= 100 else 300 if size <= 300 else 500
        key = f"{source}_{pic_id}_{size}"
        folder = self._cover_dir()
        path = folder / f"{hashlib.sha1(key.encode()).hexdigest()}.img" if folder else None
        if path and path.is_file():
            return path.read_bytes()
        if key in self._cover_memory:
            return self._cover_memory[key]
        if self._cover_misses.get(key, 0) > time.time() - 3600:
            return None
        with self._cover_gate:  # at most two fetches at once
            data = self.fetch_cover({"source": source, "pic_id": pic_id}, size)
        if not data:
            self._cover_misses[key] = time.time()
            return None
        if path:
            try:
                folder.mkdir(parents=True, exist_ok=True)
                path.write_bytes(data)
                files = list(folder.glob("*.img"))
                if len(files) > 3000:
                    for old in sorted(files, key=lambda f: f.stat().st_mtime)[:500]:
                        old.unlink(missing_ok=True)
            except OSError:
                pass
        else:
            self._cover_memory[key] = data
        return data

    # -- remembered artist choices (used by the artist cards) ----------------------------

    def pick(self, name_key, album_key, card):
        with self.lock:
            picks = self.state["picks"]
            if card:
                picks[f"{name_key}|{album_key}"] = str(card)[:100]
            else:
                picks.pop(f"{name_key}|{album_key}", None)
            if len(picks) > 5000:
                for key in list(picks)[:len(picks) - 5000]:
                    picks.pop(key)
            self._persist()
        return {"ok": True}
