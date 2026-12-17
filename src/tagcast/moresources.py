"""More sources (fork v60): SoundCloud search and chart, plus SoundCloud and Audiomack links, through yt-dlp.

- **Search**: one search bar for the sources that can be searched. Today that is SoundCloud
  (yt-dlp's ``scsearch``). Audiomack and the mixtape sites have no public search Tagcast can rely on, so
  paste their links instead (Audiomack song and album links work through yt-dlp).
- **Chart**: SoundCloud's own Top chart for Hip-hop & Rap, from the same undocumented web API that
  soundcloud.com uses (a public client id is read through yt-dlp). It appears on the Charts page.
- **Links (v61)**: YouTube links too. A YouTube playlist downloads every video, tagged as one album
  (album = playlist name, tracks in playlist order).
- **Split a full album video (v105)**: a single video that is a whole album in one file - its
  YouTube chapter markers, or a tracklist parsed out of the description (the same line formats
  github.com/crisbal/album-splitter's ``tracks.txt`` takes), are offered as "Split into N tracks".
  The video is downloaded once; ffmpeg (already bundled for MP3 conversion) cuts it at each
  track's start time (stream copy, no re-encode) and each piece is tagged and saved like any
  other song. No tracklist found -> no split option, just the usual single song.
- Songs are saved like every other download (tagged, tidied, history), as MP3 with the page's cover art
  and tags when ffmpeg is available (v61). Files are lossy; the note says so.
"""

import logging
import os
import re
import secrets
import subprocess
import threading
import time
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import requests

from . import artist_match as match
from . import crosslink, pasted, video_split, youtube_topic
from .galaxy import (
    AUDIO_EXTS,
    JobFailed,
    StopRequested,
    build_path,
    fold,
    plain_title,
    sim,
    write_tags,
)
from .library import LibraryError
from .youtube import (
    AgeRestricted,
    DownloadBlocked,
    FetchTimeout,
    YtdlpWorker,
    ffmpeg_path,
    js_opts,
    plain_error,
)

log = logging.getLogger("tagcast")
# fork v105: a track line in a "full album" video's description - "[hh:]mm:ss - Title",
# "Title - [hh:]mm:ss" or "Title [hh:]mm:ss", the same formats album-splitter's tracks.txt takes.
_TRACK_TS = r"(\d{1,2}(?::\d{2}){1,2})"
_TS_FIRST = re.compile(rf"^[\[\(]?{_TRACK_TS}[\]\)]?\s*[-–—:.]?\s*(.+)$")  # v108: "[00:00] Song" too
_TS_LAST = re.compile(rf"^(.+?)\s*[-–—:]\s*{_TRACK_TS}$")
_TS_TRAIL = re.compile(rf"^(.+?)\s+{_TRACK_TS}$")
SEARCH_RESULTS = 20
MIN_SECONDS, MAX_SECONDS = 20, 1800  # fork v96: a SoundCloud "song" under 20s or over 30min is not really one
SITES = {"soundcloud.com": "SoundCloud", "audiomack.com": "Audiomack", "youtube.com": "YouTube", "youtu.be": "YouTube",
         "spotify.com": "Spotify"}
# Decorations in YouTube video titles that are not part of the song title (v61).
DECOR = re.compile(r"(?i)\s*[\(\[]\s*(official\s*)?(music\s*video|video|audio|lyric\s*video|lyrics?|visuali[sz]er|hd|4k|mv|m/v)\s*[\)\]]")
CHART_URL = "https://api-v2.soundcloud.com/charts"


class MoreError(LibraryError):
    pass


def site_of(url):
    host = (urlparse(url).hostname or "").lower()
    for domain, name in SITES.items():
        if host == domain or host.endswith("." + domain):
            return name
    return ""


def split_title(title, uploader):
    """("Artist", "Title"): "Artist - Title" uploads are split, otherwise the uploader is the artist."""
    title = match.clean(DECOR.sub("", str(title or "")))
    uploader = re.sub(r"(?i)\s*-\s*topic$", "", str(uploader or ""))
    title = re.sub(r"\s+[–—]\s+", " - ", title)  # v63: en and em dashes split like "-"
    if " - " in title:
        artist, _, song = title.partition(" - ")
        if artist.strip() and song.strip():
            return artist.strip(), song.strip()
    return match.clean(uploader), title


def _entry_url(entry, url, site):
    """A playlist entry's own page: YouTube's flat entries give a bare video id."""
    own = entry.get("webpage_url") or entry.get("url") or ""
    if site == "YouTube" and own and not own.startswith("http"):
        own = f"https://www.youtube.com/watch?v={own}"
    if site == "YouTube" and not own and entry.get("id"):
        own = f"https://www.youtube.com/watch?v={entry['id']}"
    return own or url


def youtube_parts(url):
    """(video id, list id) of a YouTube link (v63)."""
    parsed = urlparse(url)
    query = parse_qs(parsed.query)
    video = (query.get("v") or [""])[0]
    if (parsed.hostname or "").lower().endswith("youtu.be"):
        video = parsed.path.strip("/").split("/")[0]
    return video, (query.get("list") or [""])[0]


def list_kind(list_id):
    """"album" (YouTube Music's own album playlists), "mix" (the endless radio) or "playlist"."""
    return "album" if list_id.startswith("OLAK5uy_") else "mix" if list_id.startswith("RD") else "playlist"


def _parse_timestamp(text):
    """"mm:ss" or "hh:mm:ss" -> seconds, or None if it isn't one."""
    try:
        parts = [int(p) for p in text.split(":")]
    except ValueError:
        return None
    while len(parts) < 3:
        parts.insert(0, 0)
    h, m, s = parts[-3:]
    return h * 3600 + m * 60 + s


_FULL_ALBUM = re.compile(r"(?i)\s*(?:[\(\[]\s*(?:full\s+(?:album|ep|lp)|album\s+stream)[^\)\]]*[\)\]]"
                         r"|\s[|/~-]\s*full\s+(?:album|ep|lp)\b.*$|\s+full\s+(?:album|ep|lp)\s*$)")
_TRACK_NO = re.compile(r"^\s*\d{1,2}\s*(?:[.)-](?=\s)|\))\s*")


def split_album_name(album):
    """fork v108: "Album (Full Album Stream)", "Album [Full Album]", "Album | FULL ALBUM" -> "Album"."""
    cleaned = match.clean(_FULL_ALBUM.sub("", str(album or "")))
    return cleaned or match.clean(album)


def split_track_title(title, artist=""):
    """fork v108: one track's name inside a full-album video - drop a leading track number
    ("01. ", "1) ", "03 - ") and the album artist's own name ("Artist - Song")."""
    t = _TRACK_NO.sub("", str(title or ""), count=1)
    if artist:
        head, sep, rest = re.sub(r"\s+[–—]\s+", " - ", t).partition(" - ")
        if sep and rest.strip() and fold(head) == fold(artist):
            t = rest
    return match.clean(t) or match.clean(title)


def _strip_dash(text):
    return re.sub(r"^[\s\-–—:.]+|[\s\-–—:.]+$", "", text)


def chapters_from_description(description):
    """fork v105: when a "full album in one video" upload has no YouTube chapter markers, its
    description often lists the tracklist as plain text instead - try to read that. Returns
    [] when nothing in it looks like a timestamped tracklist."""
    found = []
    for raw in str(description or "").splitlines():
        line = raw.strip()
        if not line or len(line) > 200:
            continue
        m = _TS_FIRST.match(line)
        if m:
            ts, title = m.group(1), m.group(2)
        else:
            m = _TS_LAST.match(line) or _TS_TRAIL.match(line)
            if not m:
                continue
            title, ts = m.group(1), m.group(2)
        seconds = _parse_timestamp(ts)
        title = match.clean(_strip_dash(title))
        if seconds is None or not title:
            continue
        found.append((seconds, title))
    times = [s for s, _ in found]
    if len(found) >= 2 and times[0] > 10 and (times[0] >= 60 or any(b <= a for a, b in zip(times, times[1:]))):
        # fork v108: "Song - 3:45" lines that are each track's LENGTH, not where it starts
        # (they don't count up from 0:00) - add them up into start times instead of sorting
        # them, which used to scramble the tracklist and cut every song in the wrong place.
        start, starts = 0, []
        for seconds, title in found:
            starts.append((start, title))
            start += seconds
        found = starts
    found.sort(key=lambda t: t[0])
    seen, rows = set(), []
    for seconds, title in found:
        if seconds in seen:  # fork v105: the same mm:ss line matched twice (e.g. a "Tracklist:" header)
            continue
        seen.add(seconds)
        rows.append({"title": title, "start_time": float(seconds)})
    for i, row in enumerate(rows):
        row["end_time"] = rows[i + 1]["start_time"] if i + 1 < len(rows) else None
    return rows


def _entry_row(entry, site):
    url = entry.get("webpage_url") or entry.get("url") or ""
    artist, title = split_title(entry.get("title"), entry.get("uploader") or entry.get("channel") or entry.get("playlist_uploader"))
    if not url or not title:
        return None
    return {"url": url, "title": title, "artist": artist, "site": site, "duration": entry.get("duration") or 0}


class MoreSources(YtdlpWorker):
    source = "more"
    track_delay = 2.0
    formats = "bestaudio[ext=mp3]/bestaudio[ext=m4a]/bestaudio"
    lossy_note = "lossy, from YouTube/SoundCloud/Audiomack"
    wait_text = "Reading the page…"

    def __init__(self, studio, search=None, extract=None, chart_fetch=None, fetch_audio=None, info=None, lookup=None, topic=None):
        self._search = search or self._yt_search
        self._extract = extract or self._yt_extract
        self._chart = chart_fetch or self._soundcloud_chart
        self._fetch_audio = fetch_audio or self._yt_fetch
        self._info = info or self._yt_full_info  # fork v105: a single video's full info (chapters, description)
        self._lookup = lookup or self._album_lookup  # fork v109: real track names for a split (MusicBrainz/Deezer)
        self._topic = topic or youtube_topic.releases  # fork v152: a Topic channel's albums
        self.on_failed = None  # fork v96: set by Discography: a Spotify song yt-dlp cannot serve tries other sources
        self.split_plans = {}  # fork v131: smart-split plans waiting for the user's check
        self.link_jobs = {}  # fork v107: pasted/picked links are read in the background, not on the request thread
        self._link_lock = threading.Lock()
        super().__init__(studio, None)

    def _cookie_opts(self):
        """fork v145: the YouTube cookies set under Settings -> YouTube also apply here (reading a video, and the
        downloads of this worker). Before, only the YouTube page's own worker used them, so an age-restricted
        link from More sources or a Spotify match still said "Sign in to confirm your age"."""
        youtube = getattr(self.studio, "youtube", None)
        return youtube._cookie_opts() if youtube is not None else {}

    def process(self, job):
        if (job.get("payload") or {}).get("chapters"):  # fork v105: a full-album video to split
            self._process_split(job)
            return
        try:
            super().process(job)
        except (AgeRestricted, DownloadBlocked, FetchTimeout) as error:
            if (job.get("payload") or {}).get("spotify"):
                self._failover(job, error)
            else:
                raise

    # -- splitting a full-album video (v105) -------------------------------------------------

    def _yt_full_info(self, url):
        """The video's full info (not the flat form ``_extract`` uses for playlists) - has
        ``chapters`` and ``description``, which a flat/playlist extraction does not carry."""
        import yt_dlp
        opts = {"quiet": True, "no_warnings": True, "skip_download": True, "socket_timeout": 20}
        opts.update(self._cookie_opts())
        opts.update(js_opts())   # fork v119
        try:
            with yt_dlp.YoutubeDL(opts) as ydl:
                return ydl.extract_info(url, download=False) or {}
        except Exception as error:
            raise MoreError(f"Couldn't read this video ({plain_error(str(error))[:120]})") from None

    def _fill_titles(self, entries):
        """fork v129: SoundCloud sets come back from the quick read with links but no titles.
        Read each untitled track's own page; if that fails, use the name in its link."""
        out = []
        for e in entries[:200]:
            if e.get("title"):
                out.append(e)
                continue
            link = e.get("webpage_url") or e.get("url") or ""
            if not link.startswith("http"):
                out.append(e)
                continue
            try:
                full = self._info(link) or {}
            except MoreError:
                full = {}
            title = full.get("title") or link.rstrip("/").rsplit("/", 1)[-1].replace("-", " ").title()
            out.append({**e, "title": title, "uploader": full.get("uploader") or e.get("uploader"),
                        "duration": full.get("duration") or e.get("duration")})
        return out

    def _chapters(self, url, info=None):
        """YouTube's own chapters for this video, else a tracklist parsed from its description.
        Returns (chapters, guessed artist, guessed album) - chapters is [] when neither is there."""
        info = info or self._info(url)
        raw = info.get("chapters") or []
        if len(raw) >= 2:
            chapters = [{"title": match.clean(c.get("title") or f"Track {i + 1}"),
                        "start_time": c.get("start_time") or 0, "end_time": c.get("end_time")}
                       for i, c in enumerate(raw)]
        else:
            chapters = chapters_from_description(info.get("description"))
        if chapters and not chapters[-1].get("end_time") and info.get("duration"):
            chapters[-1]["end_time"] = float(info["duration"])  # v109: the last track's length is known too
        artist, album = split_title(info.get("title"), info.get("uploader") or info.get("channel"))
        album = split_album_name(album)
        for c in chapters:  # fork v108: "01. Song" / "Artist - Song" chapter names become just "Song"
            c["title"] = split_track_title(c["title"], artist)
        return chapters, artist, album

    def _album_lookup(self, artist, album, chapters):
        from .split_lookup import album_info
        discography = getattr(self.studio, "discography", None)
        return album_info(getattr(discography, "http", None), artist, album, chapters)

    def add_split(self, url, chapters, album_artist, album, link="", extra=None):
        """fork v105: queue "this video is a full album" as one job. Submitted as kind "album" so
        the usual album-ownership check applies first (an album you already have in full is held
        for your decision, same as any other album download, instead of being split again)."""
        if not isinstance(chapters, list) or len(chapters) < 2:
            raise MoreError("No tracklist found to split this video by.")
        if len(chapters) > 100:
            raise MoreError("That looks like more than 100 tracks - too many to split at once.")
        album_artist, album = match.clean(album_artist) or "Unknown Artist", match.clean(album) or "Album"
        cleaned = []
        for c in chapters[:100]:
            title = match.clean((c or {}).get("title"))
            start = (c or {}).get("start_time")
            if not title or not isinstance(start, (int, float)):
                raise MoreError("Each track needs a title and a start time.")
            cleaned.append({"title": title, "start_time": float(start), "end_time": (c or {}).get("end_time")})
        payload = {"id": url, "source": "more", "site": "YouTube", "url": url, "chapters": cleaned,
                   "album_artist": album_artist, "album": album}
        for key in ("year", "genre", "cover_url", "source", "local_audio"):  # v109: from MusicBrainz / Deezer, when they matched
            if (extra or {}).get(key):
                payload["names_from" if key == "source" else key] = str(extra[key])[:500]
        item = {"kind": "album", "title": album, "artist": album_artist, "album": album,
                "tracks": len(cleaned), "link": link, "payload": payload}
        result = self.manager.submit([item], "more")
        self.ensure_worker()
        return result

    # -- smart split: cut a long video by a real tracklist (v131) ---------------------------

    def plan_split(self, url, tracklist, other="", method=""):
        """Start reading a long video and planning where each track of ``tracklist`` begins. Returns a job
        right away; ``split_plan(id)`` reports it. ``method``: "tracklist" (track lengths scaled to the video,
        snapped to quiet gaps) or "youtube" (only the video's own times); empty uses the setting."""
        # fork v169: links in the tracklist box are not tracks (the log showed the video's own link pasted there)
        text = "\n".join(line for line in str(tracklist or "").splitlines() if not re.match(r"\s*https?://\S+\s*$", line))
        tracks = video_split.parse_tracklist(text)
        if len(tracks) < 2 and not text.strip():
            tracks = []  # fork v169: no list pasted: the video's own chapters or description times are the tracklist
        elif len(tracks) < 2:
            raise MoreError("Paste the tracklist: one track per line, with its length if you have it (1:38).")
        if len(tracks) > 100:
            raise MoreError("That looks like more than 100 tracks - too many to split at once.")
        video = youtube_parts(str(url or ""))[0]
        if not video:
            raise MoreError("Paste a YouTube video link.")
        if method not in ("tracklist", "youtube"):
            state = getattr(getattr(self.studio, "youtube", None), "state", None) or {}
            method = "youtube" if state.get("split_timing") == "youtube" else "tracklist"
        plan = {"id": secrets.token_hex(6), "state": "running", "note": "Reading the video...", "method": method,
                "url": f"https://www.youtube.com/watch?v={video}", "created": time.time()}
        with self._link_lock:
            old = [k for k, v in self.split_plans.items() if time.time() - v["created"] > 3600]
            for k in old:
                self._drop_plan(self.split_plans.pop(k))
            self.split_plans[plan["id"]] = plan
        pasted.started(self.studio, plan["url"], "split")  # fork v171: a line on the Split box's list
        threading.Thread(target=self._run_plan, args=(plan, tracks, str(other or "").strip()), daemon=True,
                         name="more-split-plan").start()
        return {"id": plan["id"], "state": "running"}

    @staticmethod
    def _drop_plan(plan):
        try:
            if plan.get("audio") and not plan.get("used"):
                Path(plan["audio"]).unlink(missing_ok=True)
        except OSError:
            pass

    def _listen(self, url, pid):
        """Download the audio once and list its quiet gaps (ffmpeg silencedetect). Returns (file, ffmpeg text)."""
        ffmpeg = ffmpeg_path()
        if not ffmpeg:
            raise MoreError("ffmpeg is needed to find the quiet gaps between tracks.")
        folder = self._part_path(f"plan-{pid}").parent / f"plan-{pid}"
        got = self._fetch_watched(url, folder, lambda d: None)
        file = Path(got[0] if isinstance(got, tuple) else got)
        kept = self._part_path(f"plan-{pid}").with_suffix(file.suffix)
        kept.parent.mkdir(parents=True, exist_ok=True)
        file.replace(kept)
        try:
            folder.rmdir()
        except OSError:
            pass
        result = subprocess.run([ffmpeg, "-nostats", "-i", str(kept), "-af", "silencedetect=noise=-35dB:d=0.6",
                                 "-f", "null", "-"], capture_output=True, text=True, timeout=900)
        return kept, result.stderr

    def _run_plan(self, plan, tracks, other):
        try:
            info = self._info(plan["url"]) or {}
            chapters, artist, album = self._chapters(plan["url"], info)
            if not tracks:  # fork v169: nothing pasted; the video's own times are the list
                if len(chapters) < 2:
                    raise MoreError("This video has no track times in the player or the description. "
                                    "Paste the tracklist: one track per line, with its length if you have it (1:38).")
                tracks = [{"artist": "", "title": c["title"], "length": None, "start": float(c.get("start_time") or 0)}
                          for c in chapters]
            duration = float(info.get("duration") or 0)
            if duration <= 0:
                raise MoreError("Couldn't read how long this video is.")
            anchors = video_split.anchors_from_chapters(tracks, chapters) if len(chapters) >= 2 else {}
            anchors = {**anchors, **video_split.anchors_from_starts(tracks)}  # v136: the pasted list's own start times win
            hints = {}
            if other:
                try:
                    hints = video_split.cross_hints(tracks, self._chapters(other)[0])
                except (MoreError, LibraryError):
                    hints = {}
            if plan["method"] == "youtube" and len(anchors) < 2:
                raise MoreError("This video has no track times in the player or the description. Use tracklist timing instead.")
            lengths = [t["length"] or hints.get(i) for i, t in enumerate(tracks)]
            silences, audio = [], None
            if plan["method"] == "tracklist":
                plan["note"] = "Listening for the quiet gaps between tracks..."
                audio, text = self._listen(plan["url"], plan["id"])
                plan["audio"] = str(audio)
                silences = video_split.parse_silences(text)
            cuts = video_split.plan_cuts(duration, lengths, anchors, silences)
            pasted.note(self.studio, plan["url"], True, "Ready: check the cuts, then press Split")  # fork v171
            plan.update(state="ready", note="", duration=duration, album=album, album_artist=artist or tracks[0]["artist"],
                        title=info.get("title") or "", gaps=len(silences), crosscheck=bool(hints),
                        cuts=[{"title": t["title"], "artist": t["artist"], "start": round(c["start"], 1), "source": c["source"],
                               "length": lengths[i], "hint": hints.get(i), "on": True}
                              for i, (t, c) in enumerate(zip(tracks, cuts))])
        except (MoreError, LibraryError) as error:
            plan.update(state="failed", note=str(error))
        except Exception as error:  # noqa: BLE001 - shown to the user, never lost in the thread
            log.exception("Smart split plan failed")
            plan.update(state="failed", note=plain_error(str(error)) or "Something went wrong reading this video.")
        if plan.get("state") == "failed":
            pasted.note(self.studio, plan["url"], False, plan.get("note"))  # fork v171

    def split_plan(self, pid):
        plan = self.split_plans.get(str(pid or ""))
        if not plan:
            raise MoreError("That plan has expired. Start the split again.")
        return {k: v for k, v in plan.items() if k not in ("audio", "created", "used")}

    def confirm_split(self, pid, body):
        """Queue the checked tracks. ``body``: cuts [{title, start, on}], album, album_artist, year."""
        plan = self.split_plans.get(str(pid or ""))
        if not plan or plan.get("state") != "ready":
            raise MoreError("That plan is not ready or has expired. Start the split again.")
        rows = (body or {}).get("cuts")
        if not isinstance(rows, list) or len(rows) < 2:
            raise MoreError("No tracks to split.")
        starts = []
        for r in rows:
            start = (r or {}).get("start")
            if not isinstance(start, (int, float)) or not 0 <= start < plan["duration"] or (starts and start <= starts[-1]):
                raise MoreError("Cut times must go up, inside the video.")
            starts.append(float(start))
        ends = starts[1:] + [plan["duration"]]
        chapters = [{"title": r.get("title"), "start_time": s, "end_time": e}
                    for r, s, e in zip(rows, starts, ends) if r.get("on", True)]
        if len(chapters) < 2:
            raise MoreError("Tick at least two tracks to split.")
        extra = {"year": str(body.get("year") or "")[:4]}
        if plan.get("audio"):
            extra["local_audio"] = plan["audio"]
        with pasted.for_link(self.studio, plan["url"]):  # fork v171: the split's songs count on its line
            result = self.add_split(plan["url"], chapters, body.get("album_artist") or plan["album_artist"],
                                    body.get("album") or plan["album"], link=plan["url"], extra=extra)
        pasted.note(self.studio, plan["url"], True, f"{len(chapters)} tracks cut from the video")
        plan["used"] = True
        return {**result, "tracks": len(chapters)}

    @staticmethod
    def _split_cover(url):
        """v109: the matched release's cover (Cover Art Archive / Deezer), else None (the video's thumbnail is used)."""
        if not url:
            return None
        from .galaxy import image_mime
        try:
            reply = requests.get(url, timeout=15)
            data = reply.content if reply.ok else b""
        except requests.RequestException:
            return None
        return data if image_mime(data) and len(data) < 10_000_000 else None

    def _ffmpeg_cut(self, src, dst, start, end):
        ffmpeg = ffmpeg_path()
        if not ffmpeg:
            raise JobFailed("ffmpeg is needed to split a full-album video into tracks.")
        cmd = [ffmpeg, "-y", "-i", str(src), "-ss", str(max(0.0, start))]
        if end:
            cmd += ["-to", str(end)]
        cmd += ["-c", "copy", "-map_metadata", "-1", str(dst)]
        result = subprocess.run(cmd, capture_output=True, text=True, timeout=180)
        if result.returncode != 0 or not Path(dst).exists():
            raise JobFailed(f"ffmpeg could not cut this track ({result.stderr.strip()[-200:]})")

    def _process_split(self, job):
        """Download the full video once, then cut it into one file per chapter with ffmpeg
        (stream copy, no re-encode) and tag/save/record each like any other finished download."""
        p, jid = job["payload"], job["id"]
        chapters = p.get("chapters") or []
        if len(chapters) < 2:
            raise JobFailed("No tracklist to split this video by.")
        self.manager.update_item(jid, started=time.time(), speed=0, eta=0)
        self._step(jid, 0, self.wait_text)
        self._t0 = time.monotonic()

        def hook(d):
            if self.stopping:
                raise StopRequested()
            self._check_cancel()
            if d.get("status") == "downloading":
                done = d.get("downloaded_bytes") or 0
                total = d.get("total_bytes") or d.get("total_bytes_estimate") or 0
                self._progress(jid, done, total)

        # fork v168: a fresh folder per try: an earlier try's ffmpeg (a long video converts for minutes) can still hold
        # the old one open on Windows (WinError 32).
        folder = self._part_path(jid).parent / f"split-{jid}-{int(time.time() * 1000) % 10**8}"
        if p.get("local_audio") and Path(p["local_audio"]).exists():  # fork v131: the smart split already downloaded it
            file = p["local_audio"]
            folder.mkdir(parents=True, exist_ok=True)  # the download step normally makes it; ffmpeg writes the cuts here
            try:
                info = self._info(p["url"]) or {}
            except MoreError:
                info = {}
        else:
            got = self._fetch_watched(p["url"], folder, hook)
            file, info = got if isinstance(got, tuple) else (got, {})
        whole = self._part_path(jid)
        whole.parent.mkdir(parents=True, exist_ok=True)
        Path(file).replace(whole)
        try:
            fmt = self.check_audio(whole)
            cover = self._split_cover(p.get("cover_url")) or ((self._cover or self._yt_cover)(info) if info else None)
            album_artist, album = p["album_artist"], p["album"]
            saved = []
            for i, ch in enumerate(chapters):
                self._step(jid, 2, f"Splitting track {i + 1}/{len(chapters)}: {ch['title']}")
                piece = folder / f"track{i + 1:03d}.{fmt}"
                self._ffmpeg_cut(whole, piece, ch.get("start_time") or 0, ch.get("end_time"))
                lyrics = self.find_lyrics(piece, fmt, ch["title"], [album_artist], album)  # v109
                write_tags(piece, fmt, title=ch["title"], artists=[album_artist], album_artist=album_artist,
                           album=album, track_no=i + 1, track_total=len(chapters), cover=cover, lyrics=lyrics,
                           year=p.get("year", ""), genre=p.get("genre", ""))
                final = build_path(self.folder(), album_artist, album, i + 1, ch["title"], fmt)
                final.parent.mkdir(parents=True, exist_ok=True)
                os.replace(piece, final)
                self.write_lrc(final, lyrics)
                for other in AUDIO_EXTS:
                    if other != fmt:
                        try:
                            final.with_suffix("." + other).unlink(missing_ok=True)
                        except OSError:
                            pass
                self.manager.record({"title": ch["title"], "artists": [album_artist], "album": album,
                                     "source": self.source, "path": str(final), "site": "YouTube",
                                     "query": job.get("query", ""), "link": job.get("link", "")})
                saved.append(final)
            self._tidy(saved)
            self.manager.update_item(jid, persist=True, state="done", step=4,
                                     step_detail=str(saved[-1]) if saved else "",
                                     note=f"Split into {len(saved)} tracks" + (f" · names from {p['names_from']}" if p.get("names_from") else ""), path=str(saved[0]) if saved else "",
                                     progress=100, finished=time.time(), format=fmt, speed=0, eta=0)
        finally:
            try:
                whole.unlink(missing_ok=True)
                for leftover in folder.glob("*"):
                    leftover.unlink(missing_ok=True)
                folder.rmdir()
            except OSError:
                pass

    # -- yt-dlp -------------------------------------------------------------------------------

    @staticmethod
    def _opts():
        # "in_playlist" (v63): redirects (an OLAK5uy_ album link) are followed, a playlist's songs stay a flat list.
        return {"quiet": True, "no_warnings": True, "no_color": True, "extract_flat": "in_playlist", "skip_download": True, "socket_timeout": 20,
                **js_opts()}   # fork v119

    @staticmethod
    def _yt_search(query):
        try:
            import yt_dlp
        except ImportError:
            raise MoreError("yt-dlp is not installed. Restart Tagcast so it installs it, or run: pip install yt-dlp") from None
        try:
            with yt_dlp.YoutubeDL(MoreSources._opts()) as ydl:
                info = ydl.extract_info(f"scsearch{SEARCH_RESULTS}:{query}", download=False) or {}
        except Exception as error:
            raise MoreError(f"SoundCloud search failed ({plain_error(error)[:160]})") from None
        return list(info.get("entries") or [])

    def _yt_extract(self, url):
        """The songs behind one link: a single track, or every track of an album or set."""
        try:
            import yt_dlp
        except ImportError:
            raise MoreError("yt-dlp is not installed. Restart Tagcast so it installs it, or run: pip install yt-dlp") from None
        try:
            cookies = self._cookie_opts()  # fork v159: a pasted link is read signed in too
            with yt_dlp.YoutubeDL({**MoreSources._opts(), **cookies}) as ydl:
                info = ydl.extract_info(url, download=False) or {}
        except Exception as error:
            reason = plain_error(error)
            if "not a bot" in reason:
                reason = ("YouTube wants a sign-in. Your YouTube cookie was sent, so it has probably expired: export a new cookies.txt"
                          if cookies else "YouTube wants a sign-in. No YouTube cookie is set: add one under Settings → YouTube")
            raise MoreError(f"Could not read {url} ({reason[:160]})") from None
        entries = info.get("entries")
        if entries is None:
            return [info]
        owner = info.get("uploader") or info.get("channel") or ""
        return [{**e, "playlist_title": e.get("playlist_title") or info.get("title") or "", "playlist_uploader": owner}
                for e in entries if e]

    # -- searching ---------------------------------------------------------------------------

    def search(self, query):
        query = match.clean(query)
        if not query:
            raise MoreError("Type what to search for.")
        rows = [r for r in (_entry_row(e, "SoundCloud") for e in self._search(query)) if r]
        return {"results": self._annotate(rows)}

    def _annotate(self, rows):
        if not rows:
            return rows
        try:
            checked = self.manager.check([{"kind": "song", "title": r["title"], "artist": r["artist"]} for r in rows])["results"]
        except LibraryError:
            checked = [{"status": "new", "you_have": []}] * len(rows)
        return [{**r, "status": c["status"], "you_have": c["you_have"]} for r, c in zip(rows, checked)]

    # -- "Get the missing": SoundCloud as a fallback source (fork v96) ----------------------

    def find_song(self, artist, title, seconds=0):
        """A SoundCloud search, taken only when the result's own account is this artist (no reposts, no
        fan uploads); the search drops "(feat. ...)" so a long guest list doesn't bury the main artist."""
        artist = match.main_artist(artist) or artist
        query_title = match.strip_feat_group(title)
        try:
            results = self._search(f"{artist} {query_title}")
        except MoreError as error:
            log.info("SoundCloud song search failed for %s: %s", title, error)
            return None
        wanted = plain_title(query_title)
        for entry in results[:SEARCH_RESULTS]:
            name = str(entry.get("uploader") or entry.get("channel") or "")
            if match.match_key(name) != match.match_key(artist):
                continue  # not the artist's own account
            found_title = str(entry.get("title") or "")
            if sim(plain_title(found_title), wanted) < 0.82 and sim(found_title, title) < 0.82:
                continue
            duration = entry.get("duration") or 0
            if duration and not MIN_SECONDS <= duration <= MAX_SECONDS:
                continue
            if seconds and duration and abs(duration - seconds) > max(20, seconds * 0.2):
                continue
            row = _entry_row(entry, "SoundCloud")
            if row:
                return row
        return None

    def _account_base(self, artist):
        """The artist's own SoundCloud profile page, from a search result whose account is exactly them."""
        try:
            results = self._search(artist)
        except MoreError:
            return ""
        for entry in results[:SEARCH_RESULTS]:
            name = str(entry.get("uploader") or entry.get("channel") or "")
            if match.match_key(name) != match.match_key(artist):
                continue
            base = str(entry.get("uploader_url") or entry.get("channel_url") or "")
            if base:
                return base.rstrip("/")
        return ""

    def find_album(self, artist, album, expected=0):
        """The artist's own SoundCloud set (playlist) matching this album; its track count is checked
        against ``expected`` (the album's own track count) when known, so a wrong set isn't taken whole."""
        artist = match.main_artist(artist) or artist
        base = self._account_base(artist)
        if not base:
            return None
        try:
            sets = [e for e in self._extract(f"{base}/sets") if e]
        except MoreError as error:
            log.info("SoundCloud sets lookup failed for %s: %s", artist, error)
            return None
        wanted = plain_title(album)
        target_url = ""
        for entry in sets:
            title = str(entry.get("title") or entry.get("playlist_title") or "")
            if sim(plain_title(title), wanted) >= 0.82:
                target_url = str(entry.get("webpage_url") or entry.get("url") or "")
                break
        if not target_url:
            return None
        try:
            tracks = [e for e in self._extract(target_url) if e]
        except MoreError as error:
            log.info("SoundCloud set read failed for %s: %s", album, error)
            return None
        if not tracks or (expected and not (expected - 1 <= len(tracks) <= expected + 1)):
            return None
        rows = [r for r in (_entry_row({**t, "url": _entry_url(t, target_url, "SoundCloud")}, "SoundCloud") for t in tracks) if r]
        return rows or None

    # -- queueing ---------------------------------------------------------------------------

    def add(self, rows, link="", query="", album=False):
        if not isinstance(rows, list) or not rows or len(rows) > 200:
            raise MoreError("Choose between 1 and 200 songs.")
        items = []
        for r in rows:
            r = r if isinstance(r, dict) else {}   # fork v117: a stray value is a clean error, not a server error
            url = str(r.get("url") or "")
            site = site_of(url)
            title, artist = match.clean(r.get("title")), match.clean(r.get("artist"))
            if not site or not title:
                raise MoreError("Only YouTube, Spotify, SoundCloud and Audiomack links can be downloaded here.")
            spotify = r.get("spotify") if isinstance(r.get("spotify"), dict) else None
            payload = {"id": url, "source": "more", "site": "Spotify" if spotify else site, "url": url,
                       "artists": (spotify or {}).get("artists") or [artist or "Unknown Artist"],
                       "album_artist": match.clean(r.get("album_artist")) or artist or "Unknown Artist",
                       "album": match.clean(r.get("album")) or title, "page_meta": not spotify,
                       "single": not match.clean(r.get("album")),
                       "track_no": int(r.get("track_no") or 1), "track_total": int(r.get("track_total") or 1),
                       "duration": r.get("duration") or 0}
            if spotify:  # v66: Spotify's own tags and cover, from spotDL
                payload["spotify"] = {k: spotify.get(k, "") for k in ("year", "genre", "disc", "cover_url", "isrc", "spotify_url")}
            items.append({"kind": "song", "title": title, "artist": artist, "album": match.clean(r.get("album")) or title,
                          "link": str(r.get("link") or link), "query": str(r.get("query") or query), "payload": payload})

        def on_disk(item):
            from .galaxy import find_existing_by_title
            p = item["payload"]
            found = find_existing_by_title(self.folder(), p["album_artist"], p["album"], item["title"])
            return {"where": "folder", "title": item["title"], "artist": item["artist"], "album": p["album"],
                    "path": str(found)} if found else None
        result = self.manager.submit(items, "more", pre_check=on_disk, album=album)
        self.ensure_worker()
        return result

    def add_links(self, text, mode="", box=""):
        """YouTube, SoundCloud and Audiomack links, one per line (a song, an album, a set or a playlist).

        v63: a YouTube link with a list (``watch?v=…&list=…`` or ``playlist?list=…``) is not queued until
        you choose: ``mode="song"`` takes only that video, ``mode="list"`` the whole list. An album
        (``OLAK5uy_``) or playlist is tagged as one album (its name, tracks in order); a Mix (``RD…``,
        YouTube's endless radio) as separate singles.

        fork v107: reading each link (yt-dlp/Spotify/SoundCloud) can be slow, and this used to hold the
        request - and the whole page - until every line was read. Now it returns right away with a job;
        the reading runs in a background thread and active_links() reports its progress and results,
        same pattern as Discography's "Get the missing ones" jobs."""
        urls = [u for u in re.findall(r"https?://\S+", str(text or ""))][:20]
        if not urls:
            raise MoreError("Paste at least one YouTube, Spotify, SoundCloud or Audiomack link.")
        job = {"id": secrets.token_hex(6), "state": "running", "done": 0, "total": len(urls), "results": []}
        if box:  # fork v171: the link gets a line on its box's "Your links" list
            for url in urls:
                self.manager.pasted.start(url, box)
        with self._link_lock:
            # fork v108: finished jobs stay for 10 minutes (newest 30), not only until the next click -
            # a job that finished between two poll ticks used to vanish before the page saw its results,
            # leaving that page polling for it forever.
            now = time.time()
            keep = [(k, v) for k, v in self.link_jobs.items()
                    if v["state"] == "running" or now - v.get("finished", now) < 600]
            self.link_jobs = dict(keep[-30:]) | {job["id"]: job}
        threading.Thread(target=self._run_links, args=(job, urls, mode), daemon=True, name="more-links").start()
        return job

    def _run_links(self, job, urls, mode):
        for url in urls:
            site = site_of(url) or ("Music link" if crosslink.is_music_link(url) else "")
            try:
                if not site:
                    raise MoreError("Only YouTube, Spotify, SoundCloud, Audiomack, Tidal, Apple Music, Deezer, Amazon Music, "
                                    "Qobuz and song.link links work here.")
                with pasted.tag(url):  # fork v157
                    result = self._add_link(url, site, mode)
            except LibraryError as error:
                result = {"line": url, "ok": False, "note": str(error)}
            except Exception as error:  # noqa: BLE001 - one bad link should never sink the whole job
                log.exception("Reading %s failed", url)
                result = {"line": url, "ok": False, "note": plain_error(str(error)) or "Something went wrong reading this link."}
            if result.get("choose"):  # fork v171: waiting for "this song" or "the whole list", not failed
                self.manager.pasted.result(url, True, "Choose: this song or the whole list", choose=True)
            else:
                self.manager.pasted.result(url, result.get("ok"), result.get("note"))
            with self._link_lock:
                job["results"].append(result)
                job["done"] += 1
        with self._link_lock:
            job["state"], job["finished"] = "done", time.time()

    def active_links(self):
        """Every link-reading job in flight or just finished, for the Downloads queue page (v107)."""
        with self._link_lock:
            return {"jobs": [dict(j) for j in self.link_jobs.values()]}

    def spotify_search(self, query):
        """v99: search Spotify by name instead of pasting a link - spotDL finds the closest
        match itself and we queue every song behind it, same as a pasted link."""
        query = str(query or "").strip()
        if not query:
            raise MoreError("Type something to search for.")
        rows = self.studio.spotify.songs(query)
        result = self.add(rows, query=query)
        return {"note": self._spotify_note(rows, result), **result}

    @staticmethod
    def _spotify_note(rows, result):
        album = rows[0]["album"] if len({r["album"] for r in rows}) == 1 else ""
        return (f"{result.get('queued', 0)} queued with Spotify's tags"
                + (f" ({album})" if album and len(rows) > 1 else "")
                + (f", {result['held']} waiting in Needs your decision" if result.get("held") else ""))

    def _add_music_link(self, url):
        """fork v167: a Tidal, Apple Music, Deezer, Amazon Music, Qobuz or song.link link. Its song, album or
        playlist is read there (crosslink) and each song is found on YouTube, matched by ISRC where known."""
        try:
            info = crosslink.resolve(url)
        except LibraryError as error:
            raise MoreError(f"Couldn't read this link: {error}") from None
        yt = self.studio.youtube
        via = f" (read via {info['via']})"
        if info["kind"] == "song":
            result = yt.add_song(info["artist"], info["title"], album=info.get("album") or "",
                                 seconds=info.get("duration") or 0, isrc=info.get("isrc") or "")
            return {"line": url, "ok": True, "queued": result.get("queued", 0), "held": result.get("held", 0),
                    "note": f"{info['artist']} - {info['title']}: {result.get('queued', 0)} queued" + via
                    + (f", {result['held']} waiting in Needs your decision" if result.get("held") else "")}
        tracks = info.get("tracks") or []
        if info["kind"] == "album":
            try:  # the official album on YouTube Music first: every song from one release
                result = yt.add_album(info["artist"], info["title"], expected=len(tracks) or None)
                return {"line": url, "ok": True, "queued": result.get("queued", 0), "held": result.get("held", 0),
                        "note": f"{result.get('queued', 0)} queued ({info['title']})" + via
                        + (f", {result['held']} waiting in Needs your decision" if result.get("held") else "")}
            except LibraryError as error:
                if not tracks:
                    raise MoreError(f"{info['artist']} - {info['title']}: {error}") from None
        queued = held = 0
        missed = []
        album = info["title"] if info["kind"] == "album" else ""
        for t in tracks:
            try:
                result = yt.add_song(t["artist"] or info["artist"], t["title"], album=album, seconds=t.get("duration") or 0,
                                     isrc=t.get("isrc") or "", album_artist=info["artist"] if album else None,
                                     number=t.get("number") or 0, total=len(tracks) if album else 1)
                queued += result.get("queued", 0)
                held += result.get("held", 0)
            except LibraryError:
                missed.append(f"{t['artist']} - {t['title']}")
        if not queued and not held:
            raise MoreError(f"None of the {len(tracks)} songs were found on YouTube" + via)
        return {"line": url, "ok": True, "queued": queued, "held": held,
                "note": f"{queued} of {len(tracks)} queued" + (f" ({info['title']})" if info["title"] else "") + via
                + (f", {held} waiting in Needs your decision" if held else "")
                + (f" · not found: {', '.join(missed[:5])}" + (" …" if len(missed) > 5 else "") if missed else "")}

    def _add_link(self, url, site, mode):
        if site == "Music link":
            return self._add_music_link(url)
        if site == "Spotify":  # v66: spotDL reads Spotify's tags and finds each song on YouTube Music
            try:
                rows = self.studio.spotify.songs(url)
            except LibraryError as error:
                found = self._other_sources(url) if "found no songs" in str(error) else None
                if found is None:
                    raise
                return found
            result = self.add(rows, link=url)
            return {"line": url, "ok": True, "note": self._spotify_note(rows, result)}
        if site == "YouTube" and youtube_topic.is_channel_home(url):
            found = self._topic_releases(url)
            if found is not None:
                return self._add_topic(url, *found)
        kind = ""
        read = url
        if site == "YouTube":
            video, list_id = youtube_parts(url)
            if list_id and mode != "song":
                kind = list_kind(list_id)
                read = f"https://www.youtube.com/playlist?list={list_id}" if kind != "mix" or not video \
                    else f"https://www.youtube.com/watch?v={video}&list={list_id}"
            elif video:
                read = f"https://www.youtube.com/watch?v={video}"
            if video and mode == "split":  # fork v105: queue the split, re-reading the tracklist
                plain = f"https://www.youtube.com/watch?v={video}"  # v108: also from a Mix/playlist link
                chapters, artist, album = self._chapters(plain)
                extra = self._lookup(artist, album, chapters) if len(chapters) >= 2 else None
                if extra:  # v109: the official track names, year, genre and cover
                    album = extra.get("album") or album
                    for c, name in zip(chapters, extra["titles"]):
                        c["title"] = name
                result = self.add_split(plain, chapters, artist, album, link=url, extra=extra)
                return {"line": url, "ok": True, "note": f"Split into {len(chapters)} tracks queued"
                        + (f" (track names from {extra['source']})" if extra else " (track names from the video)")
                        + (f", {result['held']} waiting in Needs your decision" if result.get("held") else "")}
            if list_id and not mode:  # ask first: this song, or the whole list?
                entries = [e for e in self._extract(read) if e]
                title = match.clean(entries[0].get("playlist_title") or "") if entries else ""
                ask = {"line": url, "ok": False, "choose": True, "kind": kind, "has_song": bool(video),
                       "count": len(entries), "title": re.sub(r"(?i)^album\s*-\s*", "", title),
                       "note": f"{len(entries)} songs in this {kind}"}
                if video:
                    # fork v108: a full-album video opened from a Mix or playlist (the URL keeps "&list=")
                    # can still be split - offer that as a third choice next to "This song".
                    try:
                        chapters, artist, album = self._chapters(f"https://www.youtube.com/watch?v={video}")
                    except LibraryError:
                        chapters = []
                    if len(chapters) >= 2:
                        ask["split"] = len(chapters)
                        ask["note"] += f" - this video is also a full album ({len(chapters)} tracks)"
                return ask
            if not list_id and video and not mode:  # fork v105: offer a split when this looks like a full album
                chapters, artist, album = self._chapters(read)
                if len(chapters) >= 2:
                    return {"line": url, "ok": False, "choose": True, "kind": "split", "has_song": True,
                            "count": len(chapters), "title": f"{artist} - {album}".strip(" -"),
                            "note": f"{len(chapters)} tracks found - looks like a full album in one video"}
        entries = self._fill_titles([e for e in self._extract(read) if e])
        rows = [r for r in (_entry_row({**e, "url": _entry_url(e, read, site)}, site) for e in entries) if r]
        if site == "YouTube" and len(rows) == 1 and (not rows[0]["artist"] or "list=" in rows[0]["url"]):
            raise MoreError("Couldn't read this link (no song or artist found). Try the plain song or playlist link.")
        cut = len(rows) > 200
        rows = rows[:200]
        total = len(rows)
        album = re.sub(r"(?i)^album\s*-\s*", "", match.clean(entries[0].get("playlist_title") or entries[0].get("playlist") or "")) if entries else ""
        artists = {match.match_key(r["artist"]) for r in rows}
        album_artist = rows[0]["artist"] if len(artists) == 1 and rows else "Various Artists"
        for i, r in enumerate(rows):
            if kind == "mix":
                continue  # a Mix is not an album: each song is its own single
            r.update(track_no=i + 1, track_total=total)
            if total > 1:
                r["album"] = album or ""
                r["album_artist"] = album_artist
        if not rows:
            raise MoreError("No songs found at this link.")
        result = self.add(rows, link=url)
        return {"line": url, "ok": True, "queued": result.get("queued", 0), "held": result.get("held", 0),
                "note": f"{result.get('queued', 0)} queued"
                + (f" ({album})" if total > 1 and album and kind != "mix" else "")
                + (f", {result['held']} waiting in Needs your decision" if result.get("held") else "")
                + (" · only the first 200 songs" if cut else "")}

    def _other_sources(self, url):
        """fork v158: spotDL has no YouTube Music match for this song link: ask every other source for it by name."""
        names = self.studio.spotify.track_names(url)
        if not names:
            return None
        artist, title = names
        ctx = {"bandcamp": None, "bandcamp_checked": False, "job": None}
        source, note = self.studio.discography._song(artist, title, "", ctx)
        if source:
            return {"line": url, "ok": True, "note": f"Not on YouTube Music, found on {source}: {note}"}
        return {"line": url, "ok": False,
                "note": f"{artist} - {title}: not on YouTube, Galaxy, Bandcamp, SoundCloud or Soulseek"}

    def _topic_releases(self, url):
        try:
            return self._topic(url)
        except Exception as error:  # noqa: BLE001
            log.info("Topic channel not read: %s", error)
            raise MoreError("Couldn't read this channel page from YouTube. Try again later.") from None

    def _add_topic(self, url, ids, complete):
        """fork v152: each release on the Topic channel is queued like its own album link."""
        if not ids:
            raise MoreError("YouTube showed no albums or singles for this Topic channel.")
        read, songs, held, failed = 0, 0, 0, 0
        for list_id in ids:
            link = f"https://www.youtube.com/playlist?list={list_id}"
            try:
                result = self._add_link(link, "YouTube", "list")
            except Exception as error:  # noqa: BLE001 - one bad release should not stop the others
                log.info("Topic release %s not read: %s", list_id, error)
                failed += 1
                continue
            read += 1
            songs += result.get("queued", 0)
            held += result.get("held", 0)
        if not read:
            raise MoreError(f"None of the {len(ids)} releases on this channel could be read.")
        return {"line": url, "ok": True, "note": f"{read} of {len(ids)} releases · {songs} songs queued"
                + (f", {held} waiting in Needs your decision" if held else "")
                + (f" · {failed} could not be read" if failed else "")
                + ("" if complete else " · YouTube's full list was not readable, so some may be missing")}

    # -- the SoundCloud chart ---------------------------------------------------------------

    @staticmethod
    def _soundcloud_chart(genre="hiphoprap", region="US", kind="top", limit=50):
        try:
            import yt_dlp
            with yt_dlp.YoutubeDL({"quiet": True, "no_warnings": True}) as ydl:
                ie = ydl.get_info_extractor("Soundcloud")
                ie._update_client_id()
                client_id = ie._CLIENT_ID
        except Exception as error:
            raise MoreError(f"Could not get SoundCloud access through yt-dlp ({str(error)[:120]})") from None
        try:
            r = requests.get(CHART_URL, timeout=20, params={
                "kind": kind, "genre": f"soundcloud:genres:{genre}", "region": f"soundcloud:regions:{region}",
                "high_tier_only": "false", "limit": limit, "client_id": client_id})
            r.raise_for_status()
            return r.json().get("collection") or []
        except (requests.RequestException, ValueError) as error:
            raise MoreError(f"SoundCloud's chart did not answer ({str(error)[:120]})") from None

    def soundcloud_rows(self):
        """Chart rows for the Charts page: rank, title, artist, with the link to download from."""
        rows = []
        for item in self._chart():
            track = item.get("track") or item
            url, title = track.get("permalink_url"), track.get("title")
            if not url or not title:
                continue
            artist, song = split_title(title, (track.get("user") or {}).get("username"))
            rows.append({"rank": len(rows) + 1, "title": song, "artist": artist, "album": "", "source": "soundcloud",
                         "source_id": url, "pic_id": ""})
        if not rows:
            raise MoreError("SoundCloud's chart came back empty.")
        return rows
