"""YouTube (fork v59): songs and albums from YouTube, through yt-dlp.

Tagcast does not talk to YouTube itself. It uses yt-dlp (github.com/yt-dlp/yt-dlp, Unlicense), the
open-source downloader, as a Python library: a search finds the best official audio, then the AAC (m4a)
audio stream is saved without re-encoding. Like every source, a song you may already have waits in
Needs your decision, and the finished file is tagged, moved to ``Album Artist\\Album\\## - Title.m4a``,
added to the history and tidied (artist "A; B", genre) like all other downloads.

It is the first source tried (YouTube, then Galaxy, Bandcamp, Soulseek). The files are lossy
(about 128 kbps AAC), which is noted on every item. Switch it off under Downloads > Settings.
Downloading copyrighted music from YouTube can break YouTube's terms and the law where you live.
"""

import logging
import os
import re
import shutil
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.parse import quote

from . import artist_match as match
from . import crosslink
from .galaxy import JobCancelled, JobFailed, StopRequested, fold, plain_title, sim
from .library import LibraryError
from .source_worker import FileWorker

log = logging.getLogger("tagcast")
STATE_FILE = "youtube.json"
SEARCH_RESULTS = 8
MIN_SECONDS, MAX_SECONDS = 45, 15 * 60
# A video whose title says one of these is a different recording, unless the wanted title says it too.
OTHER_VERSIONS = ("live", "remix", "cover", "karaoke", "instrumental", "sped up", "slowed", "nightcore", "reverb",
                  "8d", "reaction", "mashup", "acoustic", "loop", "1 hour", "type beat", "tutorial", "bass boosted")


class DownloadBlocked(JobFailed):
    """YouTube refused the download itself (HTTP 403): an old yt-dlp, or this video (fork v94)."""


class FetchTimeout(JobFailed):
    """Fork v96: yt-dlp gave no sign of life for too long (a hang reading the page, not an error)."""


class YouTubeError(LibraryError):
    pass


class AgeRestricted(JobFailed):
    """Fork v91: YouTube only serves this video to a signed-in, age-verified account."""


AGE_GATE = re.compile(r"confirm your age|age[- ]restricted|inappropriate for some users", re.I)
COOKIE_BROWSERS = ("firefox", "edge", "chrome", "brave", "chromium", "opera", "vivaldi", "safari")
LONG_SECONDS = 20 * 60   # a video this long is not one song of an album (a full-album upload, a mix)


ANSI = re.compile(r"\x1b\[[0-9;]*[A-Za-z]")


COOKIE_MAGIC = re.compile(r"#( Netscape)? HTTP Cookie File")
NETSCAPE_HEADER = "# Netscape HTTP Cookie File\n"


def _json_cookies(text):
    """Fork v165: cookies exported as JSON (Cookie-Editor, EditThisCookie) as Netscape lines, or None."""
    import json
    try:
        data = json.loads(text)
    except ValueError:
        return None
    if isinstance(data, dict):
        data = data.get("cookies")
    if not isinstance(data, list):
        return None
    lines = []
    for c in data:
        if not isinstance(c, dict) or not c.get("name") or not c.get("domain"):
            continue
        domain = str(c["domain"])
        expiry = c.get("expirationDate", c.get("expires", 0))
        try:
            expiry = max(int(float(expiry or 0)), 0)
        except (TypeError, ValueError):
            expiry = 0
        sub = "TRUE" if domain.startswith(".") else "FALSE"
        secure = "TRUE" if c.get("secure") else "FALSE"
        lines.append("\t".join([domain, sub, str(c.get("path") or "/"), secure, str(expiry), str(c["name"]),
                                str(c.get("value") or "")]))
    return lines


def usable_cookie_file(path, out_dir):
    """Fork v165: the cookies file for yt-dlp, repaired when it is not in Netscape format.

    Returns ``(path_to_use, note)``. A good file is used as it is. A JSON export, a missing or wrong first
    line (a BOM, a blank line), Windows line endings or spaces in place of tabs are fixed in a copy saved
    as ``youtube-cookies.txt`` in Tagcast's settings folder; the original is never changed. A file that
    cannot be read as cookies gives ``("", reason)`` so YouTube is tried without it instead of failing."""
    try:
        raw = Path(path).read_bytes()
    except OSError as error:
        return "", f"Could not read the cookies file: {error}"
    text = raw.decode("utf-8-sig", errors="replace").replace("\r\n", "\n").replace("\r", "\n")
    first = text.split("\n", 1)[0]
    if COOKIE_MAGIC.match(first) and not raw.startswith(b"\xef\xbb\xbf") and b"\r" not in raw:
        if all(len(row.split("\t")) == 7 for row in text.split("\n") if row.strip() and not row.startswith("#")
               or row.startswith("#HttpOnly_")):
            return str(path), ""
    stripped = text.strip()
    lines = _json_cookies(stripped) if stripped[:1] in "[{" else None
    if lines is None:
        lines = []
        for line in text.split("\n"):
            if not line.strip() or (line.startswith("#") and not line.startswith("#HttpOnly_")):
                continue
            parts = line.split("\t") if line.count("\t") >= 6 else line.split()
            if len(parts) == 6:  # an empty value
                parts.append("")
            if len(parts) < 7:
                continue
            lines.append("\t".join(parts[:6] + [" ".join(parts[6:]) if "\t" not in line else "\t".join(parts[6:])]))
    if not lines:
        return "", ("The cookies file is not in cookies.txt format and Tagcast could not convert it. "
                    "Export it again with the \u201cGet cookies.txt LOCALLY\u201d browser extension.")
    out = Path(out_dir) / "youtube-cookies.txt"
    try:
        out.parent.mkdir(parents=True, exist_ok=True)
        content = NETSCAPE_HEADER + "\n".join(lines) + "\n"
        if not out.is_file() or out.read_text(encoding="utf-8") != content:
            out.write_text(content, encoding="utf-8", newline="\n")
    except OSError as error:
        return "", f"Could not save the fixed cookies file: {error}"
    return str(out), f"The cookies file was not in cookies.txt format; Tagcast uses a fixed copy ({len(lines)} cookies)."


def plain_error(error):
    """yt-dlp's message without its terminal colour codes or the "ERROR:" prefix (v65)."""
    return re.sub(r"^\s*ERROR:\s*", "", ANSI.sub("", str(error))).strip()


def ffmpeg_path():
    """ffmpeg for the MP3 conversion (v61): the one on PATH, else the copy bundled by imageio-ffmpeg."""
    found = shutil.which("ffmpeg")
    if found:
        return found
    try:
        import imageio_ffmpeg
        return imageio_ffmpeg.get_ffmpeg_exe()
    except Exception:
        return ""


_js_setup = {"running": False, "tried": False, "note": ""}
_js_lock = threading.Lock()


def find_js_runtime():
    """fork v119: (name, path) of a JavaScript runtime for yt-dlp. YouTube now hides its audio formats until yt-dlp runs
    a script (a "challenge"), and without a runtime every download ends in "Requested format is not available".
    Deno first (also the copy installed by the ``deno`` pip package), then Node."""
    try:
        import deno
        path = deno.find_deno_bin()
        if path and os.path.isfile(path):
            return "deno", path
    except Exception:
        pass
    for name in ("deno", "node"):
        path = shutil.which(name)
        if path:
            return name, path
    return None


def js_opts():
    """yt-dlp options for YouTube's challenge: the runtime found above, and permission to fetch yt-dlp's solver script."""
    opts = {"remote_components": ["ejs:github"]}
    found = find_js_runtime()
    if found:
        opts["js_runtimes"] = {found[0]: {"path": found[1]}}
    return opts


def setup_js_runtime(run=None):
    """fork v119: install Deno (pip package ``deno``) and yt-dlp's solver (``yt-dlp-ejs``) in the background, once per run.
    Returns True when a setup was started."""
    with _js_lock:
        if _js_setup["running"] or _js_setup["tried"] or find_js_runtime():
            return False
        _js_setup.update(running=True, tried=True, note="")

    def work():
        try:
            out = (run or subprocess.run)([sys.executable, "-m", "pip", "install", "--quiet", "--upgrade", "deno", "yt-dlp-ejs"],
                                          capture_output=True, text=True, timeout=600,
                                          creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
            if out.returncode != 0:
                raise OSError((out.stderr or out.stdout or "pip failed").strip()[-200:])
            _js_setup["note"] = "Deno installed"
        except (OSError, subprocess.SubprocessError) as error:
            _js_setup["note"] = f"Could not install Deno: {error}"
            log.warning(_js_setup["note"])
        finally:
            _js_setup["running"] = False

    threading.Thread(target=work, daemon=True, name="deno-setup").start()
    return True


def page_meta(info):
    """Tags yt-dlp read from the page (v61): YouTube Music uploads carry track, artist, album and year."""
    info = info or {}
    artists = info.get("artists") or [a.strip() for a in re.split(r",\s*", str(info.get("artist") or info.get("creator") or "")) if a.strip()]
    year = str(info.get("release_year") or "") or str(info.get("release_date") or info.get("upload_date") or "")[:4]
    genre = info.get("genre") or ((info.get("genres") or [""])[0])
    return {"title": match.clean(info.get("track") or ""), "artists": [match.clean(a) for a in artists if match.clean(a)],
            "album": match.clean(info.get("album") or ""), "year": year if year.isdigit() else "", "genre": str(genre or "")}


def pick_thumbnail(info):
    """The best cover candidate: the biggest square-ish thumbnail, else the biggest one."""
    thumbs = [t for t in (info or {}).get("thumbnails") or [] if t.get("url")]
    if not thumbs and (info or {}).get("thumbnail"):
        return info["thumbnail"]
    square = [t for t in thumbs if t.get("width") and t.get("height") and abs(t["width"] - t["height"]) <= t["width"] * 0.05]
    pool = square or thumbs
    pool.sort(key=lambda t: ((t.get("width") or 0) * (t.get("height") or 0), t.get("preference") or 0))
    return pool[-1]["url"] if pool else ""


def square_jpeg(data):
    """Center-crop an image to a square JPEG (video thumbnails are 16:9 with the art in the middle)."""
    try:
        import cv2
        import numpy as np
        image = cv2.imdecode(np.frombuffer(data, dtype=np.uint8), cv2.IMREAD_COLOR)
        if image is None:
            return data
        h, w = image.shape[:2]
        side = min(h, w)
        top, left = (h - side) // 2, (w - side) // 2
        ok, out = cv2.imencode(".jpg", image[top:top + side, left:left + side], [cv2.IMWRITE_JPEG_QUALITY, 92])
        return out.tobytes() if ok else data
    except Exception:
        return data


def _words(text):
    return re.sub(r"[^\w]+", " ", fold(text)).split()


def has_word(text, phrase):
    return f" {phrase} " in f" {' '.join(_words(text))} "


NOISE_WORDS = {"official", "audio", "video", "music", "lyrics", "lyric", "visualizer", "hd", "4k", "hq", "mv", "topic",
               "feat", "ft", "featuring", "with", "prod", "by", "the", "a", "and", "x", "full", "version", "explicit", "clean"}


# Fork v94: tidy titles before searching and matching.
_ACAPPELLA = re.compile(r"(?i)\ba\s?cappella\b|\bacapella\b|\ba\s?capella\b")
_TEMPO = re.compile(r"(?i)[\s,·\-–]*\b\d{2,3}(?:[.,]\d+)?\s*bpm\b|[\s,·\-–]*\bkey\s*[:=]?\s*(?-i:[A-G][#b♯♭]?(?:maj|min|m)?)\b")
_EDITION = re.compile(r"(?i)\s*[\(\[（][^\)\]）]*\b(?:remaster(?:ed)?|deluxe|expanded|anniversary|edition|bonus|reissue|re-issue)\b[^\)\]）]*[\)\]）]")
_FEAT_GROUP = re.compile(r"(?i)\s*[\(\[（]\s*(?:feat\.?|ft\.?|featuring|with)\b[^\)\]）]*[\)\]）]")
_EDITION_DASH = re.compile(r"(?i)\s+[-–]\s+(?:\d{4}\s+)?(?:remaster(?:ed)?|deluxe|expanded)\b.*$")
FAN_WORDS = ("skate", "skating", "skateboarding", "montage", "gameplay", "vlog", "trailer", "highlights", "compilation", "interview",
             # fork v123: talk shows and news about the artist are not their songs
             "podcast", "episode", "talks", "speaks", "refuses", "responds", "explains", "breakfast club", "charlamagne",
             "documentary", "news", "arrested", "court")


def tidy_title(title):
    """A song title as people search it: "Acapella"/"A Cappella" spelled one way, no tempo or key tag
    ("99.33 BPM"). The version word stays: an a cappella is not the studio song."""
    value = _ACAPPELLA.sub("A Cappella", str(title or ""))
    value = _TEMPO.sub("", value)
    value = re.sub(r"[\(\[（]\s*[\)\]）]", "", value)
    return " ".join(value.split()) or " ".join(str(title or "").split())


def is_acappella(text):
    return bool(_ACAPPELLA.search(str(text or "")))


def strip_edition(name):
    """An album name without "(2026 Remaster)", "(Deluxe Edition)", "(feat. X)" or "- 2011 Remaster"."""
    value = str(name or "")
    value = _FEAT_GROUP.sub("", value)
    value = _EDITION.sub("", value)
    value = _EDITION_DASH.sub("", value)
    return " ".join(value.split()) or " ".join(str(name or "").split())


def same_words(video, artist, title):
    """v70: every word of "artist + title" is in the video title, in any order, and little else is: so
    "Antiheroes - Powdered Water (Neroche Remix)" fits "Neroche - Powdered Water (Antiheroes Remix)"."""
    wanted = {w for w in _words(f"{artist} {title}") if w not in NOISE_WORDS}
    have = {w for w in _words(video) if w not in NOISE_WORDS}
    return len(wanted) >= 2 and wanted <= have and len(have - wanted) <= 2


HAS_CJK = re.compile(r"[\u3400-\u9fff]")


def artist_parts(artist):
    """v72: the spellings of one artist name, as written: "PACT派克特" gives ["PACT", "派克特"] (plus the whole name)."""
    value = re.sub(r"[（）()【】\[\]]", " ", match.clean(artist))
    parts = [p for p in match.chunks(value) if p]
    out = []
    for part in [match.clean(artist), *parts]:
        if len(re.sub(r"\W", "", part)) >= (1 if HAS_CJK.search(part) and len(part) > 1 else 2) and part not in out:
            out.append(part)
    return out


def mentions(text, artist):
    """v72: the text names the artist by any of its parts, in any order. Latin parts must be whole words, so
    "Pact" is not found inside "ImPact"."""
    folded = match.match_key(text)
    for part in artist_parts(artist):
        key = match.match_key(part)
        if key and (key in folded if HAS_CJK.search(key) else has_word(text, " ".join(_words(part)))):
            return True
    return False


def clean_video(video):
    """v72: a video title without what is not the song: 【album】, a track number in front, "Feat. …"."""
    value = re.sub(r"【[^】]*】|\[[^\]]*\]", " ", str(video or ""))
    value = re.sub(r"(?i)[\(（]\s*(feat\.?|ft\.?|featuring|with)\b[^\)）]*[\)）]", " ", value)
    value = re.sub(r"(?i)\s+(feat\.?|ft\.?|featuring)\s+.*$", " ", value)
    value = re.sub(r"^\s*\d{1,2}\s*[.\-–_)]?\s+", "", value.strip())
    return " ".join(value.split())


# fork v148: "O.S.T.R. (Beat Brother) ft. Royce da 5'9" - Eyes Wide Open": the main artist, then the guest, then the song
_GUEST_THEN_SONG = re.compile(r"(?i)^(?P<main>.+?)\s*[\(\[]?\s*(?:ft\.?|feat\.?|featuring)\s+(?P<guest>[^\-\u2013\u2014]+?)\s*[\)\]]?\s+[\-\u2013\u2014]\s+(?P<song>\S.*)$")


def score_video(entry, artist, title, want_seconds=0):
    """How well one search result is the official audio of this song: 0 means not usable."""
    video = str(entry.get("title") or "")
    credit = _GUEST_THEN_SONG.match(video)
    song_part = ""
    if credit and mentions(credit.group("guest"), artist):  # this artist is the guest: the song is what follows the dash
        song_part = credit.group("song")
    channel = str(entry.get("channel") or entry.get("uploader") or "")
    seconds = entry.get("duration") or 0
    title = tidy_title(title)
    if is_acappella(title) != is_acappella(video):  # fork v94: an a cappella is its own recording
        return 0.0
    if not video or (seconds and not MIN_SECONDS <= seconds <= MAX_SECONDS):
        return 0.0
    if want_seconds and seconds and abs(seconds - want_seconds) > max(20, want_seconds * 0.2):
        return 0.0
    for word in OTHER_VERSIONS:
        if has_word(video, word) and not has_word(title, word):
            return 0.0
    topic = fold(channel).endswith(" topic") and match.match_key(channel[: -len(" - Topic")]) == match.match_key(artist)
    in_title = mentions(video, artist)
    named = bool(match.match_key(artist)) and (mentions(channel, artist) or in_title)   # fork v117: whole words only, not "Pact" in "ImPact"
    if not (topic or named):
        return 0.0
    if not topic:  # fork v94: a skate clip or a montage that uses the song is not the song
        for word in FAN_WORDS:
            if has_word(video, word) and not has_word(title, word):
                return 0.0
    # "Artist - Title (Official Audio)": compare the title part only. v72: 【album】, a track number and
    # "Feat. …" are not part of the title, and the artist may be written in any of its parts.
    cleaned = re.sub(r"(?i)\(?\[?\s*(official\s*)?(audio|video|music video|lyric video|lyrics|visualizer|hd|4k)\s*\)?\]?", " ", clean_video(song_part or video))
    for part in artist_parts(artist):
        cleaned = re.sub(re.escape(part), " ", cleaned, flags=re.IGNORECASE)
    cleaned = cleaned.replace("-", " ").replace("–", " ").replace("|", " ")
    cleaned = re.sub(r"^\s*\d{1,2}\s*[.\-–_)]?\s+(?=\D)", "", " ".join(cleaned.split()))  # "01 INTRO" after the artist
    wanted = plain_title(title)
    # fork v123: the title's words somewhere in a long video title is not enough ("Questions" in "Pooh Shiesty Refuses
    # To Answer Charlamagne Questions About Shooting Video"): at most 3 other words may be left over.
    extra = [w for w in _words(plain_title(cleaned)) if w not in set(_words(wanted))]
    inside = bool(wanted) and has_word(video, " ".join(_words(wanted))) and len(extra) <= 3
    ratio = max(sim(plain_title(cleaned), wanted), sim(cleaned, title), 1.0 if inside else 0.0,
                0.85 if same_words(video, artist, title) else 0.0)
    if ratio < (0.75 if in_title else 0.8):  # a title that names the artist may differ a little
        return 0.0
    score = ratio + (1.0 if topic else 0.0) + (0.5 if match.match_key(channel) == match.match_key(artist) else 0.0)
    if want_seconds and seconds:  # fork v161: of the results that fit, the one nearest in length wins a close call
        score += 0.2 * max(0.0, 1.0 - abs(seconds - want_seconds) / max(20, want_seconds * 0.2))
    return score


def title_versions_differ(video, title):
    """A remix, live take or other version word on one side only."""
    return any(has_word(video, w) != has_word(title, w) for w in OTHER_VERSIONS)


def music_fit(info, artist, title, want_seconds=0):
    """Fork v95: a YouTube Music track's own details fit this song: one of its artists is this artist, the
    track name is this title and the length fits. Returns a search-result-like entry, or None."""
    if not isinstance(info, dict):
        return None
    names = info.get("artists") or ([info["artist"]] if info.get("artist") else []) or info.get("creators") or []
    if isinstance(names, str):
        names = [names]
    channel = str(info.get("channel") or info.get("uploader") or "")
    names = [str(n) for n in names] + ([channel[: -len(" - Topic")]] if fold(channel).endswith(" topic") else [])
    if not any(match.match_key(n) == match.match_key(artist) or mentions(n, artist) for n in names if n):
        return None
    track = str(info.get("track") or info.get("title") or "")
    wanted = plain_title(title)
    if is_acappella(track) != is_acappella(title) or title_versions_differ(track, title):
        return None
    if max(sim(plain_title(track), wanted), sim(track, title)) < 0.85:
        return None
    seconds = info.get("duration") or 0
    if seconds and not MIN_SECONDS <= seconds <= MAX_SECONDS:
        return None
    if want_seconds and seconds and abs(seconds - want_seconds) > max(20, want_seconds * 0.2):
        return None
    return {"id": info.get("id"), "title": f"{names[0]} - {track}" if names else track, "duration": seconds,
            "channel": channel or f"{names[0]} - Topic", "music": True}


def best_video(entries, artist, title, want_seconds=0):
    best, top = None, 0.0
    for entry in entries or []:
        s = score_video(entry, artist, title, want_seconds)
        if s > top:
            best, top = entry, s
    return best


FILE_BUSY = re.compile(r"WinError 32|being used by another process|PermissionError: \[Errno 13\]", re.I)  # fork v168


class YtdlpWorker(FileWorker):
    """Downloads a page's best audio with yt-dlp and saves it like every other source (v59)."""

    formats = "bestaudio[ext=m4a]/bestaudio"
    lossy_note = "from YouTube, lossy"
    wait_text = "Reading the YouTube video…"
    _fetch_audio = None

    def _cookie_opts(self):
        """yt-dlp options for a signed-in YouTube (fork v91); nothing unless the YouTube worker has them."""
        return {}

    # -- downloading (the worker) ------------------------------------------------------------

    def _yt_fetch(self, url, folder, hook):
        """Download the audio into ``folder`` as MP3 (v61, when ffmpeg is there; else the m4a as it is).
        Returns (file path, page info) so the cover and tags can be read from the page."""
        import yt_dlp
        folder.mkdir(parents=True, exist_ok=True)
        opts = {"quiet": True, "no_warnings": False, "noplaylist": True, "socket_timeout": 20, "retries": 3,
                "fragment_retries": 3, "format": self.formats, "outtmpl": str(folder / "audio.%(ext)s"),
                "progress_hooks": [hook], "overwrites": True}
        try:   # fork v125: yt-dlp's last lines are kept for the Claude digest
            from .claude_digest import ytdlp_logger
            opts["logger"] = ytdlp_logger()
        except Exception:
            pass
        opts.update(self._cookie_opts())
        opts.update(js_opts())   # fork v119
        ffmpeg = ffmpeg_path()
        if ffmpeg:
            opts.update(format="bestaudio/best", ffmpeg_location=ffmpeg,
                        postprocessors=[{"key": "FFmpegExtractAudio", "preferredcodec": "mp3", "preferredquality": "0"}])
        for attempt in (1, 2):
            try:
                with yt_dlp.YoutubeDL(opts) as ydl:
                    info = ydl.extract_info(url, download=True) or {}
                break
            except (StopRequested, JobCancelled):
                raise
            except Exception as error:
                if attempt == 1 and FILE_BUSY.search(str(error)):
                    # fork v168: Windows had a file open (antivirus scanning it, or an earlier try's ffmpeg): wait, go again
                    log.info("yt-dlp: a file was busy (%s); trying once more in 3 s", plain_error(str(error))[:200])
                    time.sleep(3)
                    continue
                self._yt_error(error)
        files = sorted((p for p in folder.glob("audio.*") if p.suffix not in (".part", ".ytdl", ".webp", ".jpg", ".png")),
                       key=lambda p: p.suffix != ".mp3")
        if not files:
            raise JobFailed("YouTube gave no audio file")
        return files[0], info

    def _yt_error(self, error):
        """yt-dlp's error as the message Tagcast shows (and the kind of failure the fallback acts on)."""
        import yt_dlp
        reason = str(error)
        if isinstance(error, yt_dlp.utils.DownloadError) and error.exc_info and isinstance(error.exc_info[1], (StopRequested, JobCancelled)):
            raise error.exc_info[1]
        if AGE_GATE.search(reason):
            raise AgeRestricted("Age-restricted on YouTube (sign-in needed). Tagcast tries other sources; "
                                "to download it from YouTube, set YouTube cookies in Settings.") from None
        if re.search(r"HTTP Error 403|403: Forbidden", reason):
            raise DownloadBlocked("YouTube refused the download (HTTP 403). Tagcast tries another upload and other sources. "
                                  "If it keeps happening: Settings → YouTube → Update yt-dlp, then restart Tagcast.") from None
        if "Requested format is not available" in reason or "JavaScript runtime" in reason:   # fork v117/v119
            if setup_js_runtime():
                raise JobFailed("YouTube needs Deno to read its audio. Tagcast is installing it now: Retry this in a minute, "
                                "then restart Tagcast if it still fails.") from None
            raise JobFailed("YouTube offered no audio format to yt-dlp. Settings → YouTube → Update yt-dlp, then restart "
                            "Tagcast (Deno is "
                            + ("installed" if find_js_runtime() else "missing, see the log")
                            + ").") from None
        if FILE_BUSY.search(reason):
            raise JobFailed("Windows kept a download file open (antivirus scanning it, or an earlier try still converting). "
                            "Retry in a minute usually works.") from None
        raise JobFailed(f"YouTube download failed ({plain_error(reason)[:300]}). Updating yt-dlp often fixes this.") from None

    @staticmethod
    def _yt_cover(info):
        """Square JPEG cover from the page's thumbnail, or None."""
        url = pick_thumbnail(info)
        if not url:
            return None
        try:
            import requests
            r = requests.get(url, timeout=20)
            r.raise_for_status()
            return square_jpeg(r.content) or None
        except Exception:
            return None

    _cover = None

    fetch_idle = 90.0  # fork v96: seconds without any sign of life from yt-dlp before the song counts as failed
    fetch_post_idle = 1500.0  # fork v133: once the download is finished, ffmpeg converts it silently (an hour-long video takes minutes)

    def _fetch_watched(self, url, folder, hook):
        """Fork v96: ``_fetch_audio`` in a thread with a watchdog. yt-dlp can hang for ever reading a page; the
        queue then froze behind one song. Now it fails after ``fetch_idle`` seconds without any progress, and the
        song goes to the fallback (another upload, then the other sources)."""
        beat = [time.monotonic()]
        gone = threading.Event()
        box = {}

        def watched(d):
            beat[0] = time.monotonic()
            if d.get("status") == "finished":
                box["converting"] = True
            if gone.is_set():
                raise StopRequested()
            hook(d)

        def run():
            try:
                try:   # fork v126: this download's own yt-dlp lines, for the Claude digest
                    from . import claude_digest
                    box["tail"] = claude_digest.capture_start()
                except Exception:
                    pass
                box["got"] = self._fetch_audio(url, folder, watched)
            except BaseException as error:  # noqa: BLE001 - handed to the worker thread below
                box["error"] = error

        thread = threading.Thread(target=run, daemon=True, name="yt-fetch")
        thread.start()
        while thread.is_alive():
            thread.join(0.5)
            if not thread.is_alive():
                break
            if self.stopping:
                gone.set()
                raise StopRequested()
            try:
                self._check_cancel()
            except JobCancelled:
                gone.set()
                raise
            if time.monotonic() - beat[0] > (self.fetch_post_idle if box.get("converting") else self.fetch_idle):
                gone.set()
                try:   # fork v125: leave the address and yt-dlp's last lines for the Claude digest
                    from . import activity, claude_digest
                    tail = claude_digest.ytdlp_tail(box.get("tail"))
                    claude_digest.note_ytdlp(url, tail)
                    activity.record("downloads", "error", "yt-dlp did not answer", f"{url}\n{tail}", source="youtube")
                except Exception:
                    pass
                raise FetchTimeout(f"yt-dlp did not answer for {int(self.fetch_idle)} s (stuck reading the page). "
                                   "Tagcast tries another upload and other sources. If it keeps happening: Settings → "
                                   "YouTube → Update yt-dlp, restart Tagcast, and check your cookies setting.")
        if "error" in box:
            raise box["error"]
        return box["got"]

    def _spotsaver_on(self):
        yt = getattr(self.studio, "youtube", None)
        state = getattr(yt, "state", None)
        return bool(state.get("spotsaver", True)) if isinstance(state, dict) else True

    def _spotsaver_backup(self, job, folder, hook, error):
        """Fork v96: yt-dlp failed (hang, 403, age gate, error): ask SpotSaver for the same YouTube video once.
        Returns (file, info) or raises the original error so the other sources are tried as before."""
        from . import spotsaver
        p = job["payload"]
        if not self._spotsaver_on() or not spotsaver.video_id(p.get("url")):
            raise error
        self._step(job["id"], 0, "yt-dlp failed; trying SpotSaver…")
        try:
            got = spotsaver.fetch(p["url"], folder, hook, job["title"], ", ".join(p.get("artists") or []))
        except spotsaver.SpotSaverError as backup:
            log.info("SpotSaver back-up for %s failed: %s", job["title"], backup)
            raise error from None
        self.manager.update_item(job["id"], note="Downloaded through SpotSaver (yt-dlp failed)")
        return got

    def _failover(self, job, error):
        """Fork v96: a song yt-dlp cannot serve is marked failed and tried elsewhere (see Discography.youtube_fallback)."""
        jid = job["id"]
        self.manager.update_item(jid, persist=True, state="failed", note=str(error), speed=0, eta=0)
        if getattr(self, "on_failed", None):
            threading.Thread(target=self.on_failed, args=(self.manager.item(jid),), daemon=True, name="ytdlp-fallback").start()

    def process(self, job):
        p, jid = job["payload"], job["id"]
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

        folder = self._part_path(jid).parent / f"yt-{jid}-{int(time.time() * 1000) % 10**8}"  # fork v168: fresh per try
        try:
            got = self._fetch_watched(p["url"], folder, hook)
        except JobFailed as error:
            got = self._spotsaver_backup(job, folder, hook, error)
        file, info = got if isinstance(got, tuple) else (got, {})
        try:
            part = self._part_path(jid)
            part.parent.mkdir(parents=True, exist_ok=True)
            Path(file).replace(part)
            nbytes = part.stat().st_size
            fmt = self.check_audio(part)
            self._step(jid, 1, f"{nbytes / 1048576:.1f} MB · {fmt.upper()} from yt-dlp")
            tags = self.tags_for(job, info)
            cover_url = ((job["payload"].get("spotify") or {}).get("cover_url") or "")
            cover = (self._cover or self._yt_cover)({"thumbnails": [{"url": cover_url, "width": 1, "height": 1}]} if cover_url else info) \
                if (info or cover_url) else None
            self.save(job, part, fmt, nbytes, cover=cover, extras=[self.lossy_note], **tags)
        finally:
            try:
                for leftover in folder.glob("*"):
                    leftover.unlink(missing_ok=True)
                folder.rmdir()
            except OSError:
                pass


    @staticmethod
    def tags_for(job, info):
        """The tags to write (v61): what was queued, with the page's own track, artist, year and genre filled
        in. Rows marked ``page_meta`` (links, playlists, artist releases) take the page's title and artist."""
        p, meta = job["payload"], page_meta(info)
        spotify = p.get("spotify")
        if isinstance(spotify, dict):  # v66: Spotify's own tags (spotDL), not the video page's
            return {"title": job["title"], "artists": p["artists"], "album_artist": p["album_artist"], "album": p["album"],
                    "track_no": p["track_no"], "track_total": p["track_total"],
                    "year": spotify.get("year") or meta["year"], "genre": spotify.get("genre") or ""}
        from_page = bool(p.get("page_meta"))
        title = meta["title"] if from_page and meta["title"] else job["title"]
        artists = meta["artists"] if from_page and meta["artists"] else p["artists"]
        album, album_artist = p["album"], p["album_artist"]
        if from_page and p.get("single") and meta["album"]:
            album = meta["album"]
            album_artist = artists[0] if artists else album_artist
        return {"title": title, "artists": artists, "album_artist": album_artist, "album": album,
                "track_no": p["track_no"], "track_total": p["track_total"], "year": meta["year"], "genre": meta["genre"]}


class YouTube(YtdlpWorker):
    source = "youtube"
    track_delay = 2.0

    def __init__(self, studio, search=None, fetch_audio=None, info=None, deezer=None):
        data = studio._read(STATE_FILE)
        self.state = data if isinstance(data, dict) else {}
        self.state.setdefault("enabled", True)
        self._raw_search = search or self._yt_search
        self._memo = threading.local()  # fork v169: one song lookup asks each query once
        self._fetch_audio = fetch_audio or self._yt_fetch
        # A test with its own search and no details source never reaches the real YouTube.
        self._info = info or (self._yt_info if search is None else (lambda url: {}))
        # fork v167: Deezer's ISRC and length for a song; a test with its own search never asks Deezer.
        self._deezer = deezer or (crosslink.deezer_song if search is None else (lambda artist, title: None))
        self.on_failed = None  # fork v91: set by Discography: an age-restricted video tries another upload, then other sources
        self.updating = False
        self.update_note = ""
        self._update_lock = threading.Lock()
        super().__init__(studio, None)

    cookie_dirs = None  # fork v146: where a cookies.txt is looked for by itself (tests set their own)

    def auto_cookies_file(self):
        """fork v146: a ``cookies.txt`` left in Tagcast's settings folder (~/.tagcast), the Tagcast folder or the folder
        it was started from is used without any setting. An empty file does not count."""
        dirs = self.cookie_dirs if self.cookie_dirs is not None else [Path.home() / ".tagcast", Path(__file__).resolve().parents[2], Path.cwd()]
        for folder in dirs:
            candidate = Path(folder) / "cookies.txt"
            try:
                if candidate.is_file() and candidate.stat().st_size > 0:
                    return str(candidate)
            except OSError:
                continue
        return ""

    cookies_note = ""

    def _cookie_out_dir(self):
        home = getattr(self.studio, "home", None)
        return Path(home) if home else Path.home() / ".tagcast"

    def _cookie_opts(self):
        """Order: the path set in Settings, then a cookies.txt found by itself (v146), then the browser.
        Fork v165: a file in the wrong format is fixed in a copy, or skipped when it cannot be fixed."""
        self.cookies_note = ""
        file = str(self.state.get("cookies_file") or "")
        browser = str(self.state.get("cookies_browser") or "")
        for candidate in (file if file and os.path.isfile(file) else "", self.auto_cookies_file()):
            if candidate:
                usable, self.cookies_note = usable_cookie_file(candidate, self._cookie_out_dir())
                if usable:
                    return {"cookiefile": usable}
        if browser in COOKIE_BROWSERS:
            if self._browser_cookies_work(browser):
                return {"cookiesfrombrowser": (browser,)}
            self.cookies_note = (f"Tagcast could not read {browser.title()}'s cookies ({self._browser_check[2]}), so YouTube is "
                                 "read signed out. Close the browser, or use a cookies.txt file instead.")
        return {}

    _browser_check = ("", 0.0, "")  # (browser, when, error) - fork v165

    def _browser_cookies_work(self, browser):
        """Fork v165: yt-dlp cannot copy Chrome's cookie database while Chrome is open, and then every YouTube read
        failed. Try the browser once (remembered for a few minutes); if it fails, YouTube is read without cookies."""
        name, when, error = self._browser_check
        if name == browser and time.time() - when < (60 if error else 600):
            return not error
        error = ""
        try:
            from yt_dlp.cookies import YDLLogger, extract_cookies_from_browser

            extract_cookies_from_browser(browser, logger=YDLLogger(None))  # no ydl: says nothing
        except ImportError:
            pass
        except Exception as failure:  # a locked database, no such browser, a decryption error
            error = plain_error(failure)[:120] or "unknown error"
        self._browser_check = (browser, time.time(), error)
        return not error

    def process(self, job):
        try:
            super().process(job)
        except (AgeRestricted, DownloadBlocked, FetchTimeout) as error:
            self._failover(job, error)

    # -- availability and settings --------------------------------------------------------------

    @staticmethod
    def installed():
        try:
            import yt_dlp  # noqa: F401
            return True
        except ImportError:
            return False

    @staticmethod
    def version():
        try:
            from yt_dlp.version import __version__
            return __version__
        except ImportError:
            return ""

    @staticmethod
    def installed_version():
        """The version on disk (the running program keeps the one it loaded until it restarts)."""
        try:
            import importlib
            from importlib import metadata
            importlib.invalidate_caches()
            return metadata.version("yt-dlp")
        except Exception:
            return YouTube.version()

    def enabled(self):
        return bool(self.state.get("enabled")) and (self.installed() or self._search is not self._yt_search)

    def settings_view(self):
        return {"enabled": bool(self.state.get("enabled")), "installed": self.installed(), "version": self.version(),
                "cookies_browser": str(self.state.get("cookies_browser") or ""),
                "cookies_file": str(self.state.get("cookies_file") or ""),
                "cookies_ok": bool(self._cookie_opts()), "cookies_note": self.cookies_note, "cookies_auto": self.auto_cookies_file(), "browsers": list(COOKIE_BROWSERS),
                "spotsaver": bool(self.state.get("spotsaver", True)),
                "split_timing": "youtube" if self.state.get("split_timing") == "youtube" else "tracklist",  # fork v131
                "updating": self.updating, "update_note": self.update_note}

    def save_settings(self, body):
        if not isinstance(body, dict) or not any(k in body for k in ("enabled", "cookies_browser", "cookies_file", "spotsaver", "split_timing")):
            raise YouTubeError("Choose whether to use YouTube.")
        if "enabled" in body:
            self.state["enabled"] = body["enabled"] is True
        if "spotsaver" in body:
            self.state["spotsaver"] = body["spotsaver"] is True
        if "split_timing" in body:  # fork v131: how "Split a video" cuts by default
            if body["split_timing"] not in ("tracklist", "youtube"):
                raise YouTubeError("Choose tracklist timing or YouTube timing.")
            self.state["split_timing"] = body["split_timing"]
        if "cookies_browser" in body:
            browser = str(body["cookies_browser"] or "").strip().lower()
            if browser and browser not in COOKIE_BROWSERS:
                raise YouTubeError("Choose one of: " + ", ".join(COOKIE_BROWSERS) + ".")
            self.state["cookies_browser"] = browser
            self._browser_check = ("", 0.0, "")
        if "cookies_file" in body:
            file = str(body["cookies_file"] or "").strip().strip('"')
            if file and (len(file) > 500 or not os.path.isfile(file)):
                raise YouTubeError("That cookies file does not exist. Paste the full path of a cookies.txt file.")
            if file and not usable_cookie_file(file, self._cookie_out_dir())[0]:
                raise YouTubeError(usable_cookie_file(file, self._cookie_out_dir())[1])
            self.state["cookies_file"] = file
        self.studio._write(STATE_FILE, self.state)
        return self.settings_view()

    def update_ytdlp(self):
        """Fork v91: pip install --upgrade yt-dlp in the background; the new version is used right away."""
        with self._update_lock:
            if self.updating:
                return self.settings_view()
            self.updating, self.update_note = True, ""
        threading.Thread(target=self._update_ytdlp, daemon=True, name="ytdlp-update").start()
        return self.settings_view()

    def _update_ytdlp(self):
        before = self.version()
        try:
            out = subprocess.run([sys.executable, "-m", "pip", "install", "--quiet", "--upgrade", "yt-dlp[default]", "deno"],
                                 capture_output=True, text=True, timeout=600,
                                 creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
            if out.returncode != 0:
                raise OSError((out.stderr or out.stdout or "pip failed").strip()[-200:])
            # Fork v93: yt-dlp is NOT reloaded in the running program. Re-importing it (v91) patched urllib3 a second
            # time and broke every web request until Tagcast was restarted. The new version loads at the next start.
            after = self.installed_version()
            self.update_note = (f"yt-dlp is up to date ({after})" if after == before
                                else f"yt-dlp updated {before} → {after}. Restart Tagcast to use it")
        except (OSError, subprocess.SubprocessError) as error:
            self.update_note = f"Could not update yt-dlp: {error}"
            log.warning(self.update_note)
        finally:
            self.updating = False

    # -- searching ---------------------------------------------------------------------------

    def _memo_local(self):
        memo = getattr(self, "_memo", None)
        if memo is None:  # a YouTube made without __init__ (tests)
            memo = self._memo = threading.local()
        return memo

    def _search(self, query, playlists=False):
        """The search (yt-dlp, or a test's). Inside one find_song, a query asked twice is answered from memory:
        the search with Deezer's length and the plain one after it share their results (fork v169)."""
        memo = getattr(self._memo_local(), "hits", None)
        key = (query, bool(playlists))
        if memo is not None and key in memo:
            return memo[key]
        raw = getattr(self, "_raw_search", None) or self._yt_search
        found = raw(query, playlists) if playlists else raw(query)
        if memo is not None:
            memo[key] = found
        return found

    def _yt_search(self, query, playlists=False):
        """Flat search results: a list of {id, title, channel, duration, url}."""
        try:
            import yt_dlp
        except ImportError:
            raise YouTubeError("yt-dlp is not installed. Restart Tagcast so it installs it, or run: pip install yt-dlp") from None
        # "in_playlist" (v63): a link that redirects (an OLAK5uy_ album, a YouTube Music album page) is followed,
        # while a playlist's songs stay a fast flat list.
        opts = {"quiet": True, "no_warnings": True, "no_color": True, "extract_flat": "in_playlist", "skip_download": True, "socket_timeout": 20,
                **self._cookie_opts(), **js_opts()}
        if str(query).startswith("http"):
            url = query  # a page (playlist, channel tab, YouTube Music search) listed as it is
        else:
            url = (f"https://www.youtube.com/results?search_query={quote(query)}&sp=EgIQAw%3D%3D" if playlists
                   else f"ytsearch{SEARCH_RESULTS}:{query}")
        try:
            with yt_dlp.YoutubeDL(opts) as ydl:
                info = ydl.extract_info(url, download=False) or {}
        except Exception as error:
            raise YouTubeError(f"YouTube search failed ({plain_error(error)[:160]})") from None
        return list(info.get("entries") or [])

    def _yt_info(self, url):
        """Fork v95: one video's full details (YouTube Music fills artist, track, album and duration)."""
        import yt_dlp
        opts = {"quiet": True, "no_warnings": True, "no_color": True, "skip_download": True, "socket_timeout": 20,
                **self._cookie_opts(), **js_opts()}
        try:
            with yt_dlp.YoutubeDL(opts) as ydl:
                return ydl.extract_info(url, download=False, process=False) or {}
        except Exception as error:
            raise YouTubeError(f"YouTube details failed ({plain_error(error)[:160]})") from None

    def _music_song(self, artist, title, seconds=0, skip=()):
        """Fork v95: YouTube Music's Songs tab first. Its results are the official tracks; the one taken must
        say on YouTube Music itself that it is this artist's song (artist, track and length checked)."""
        results = [e for e in self._try(f"https://music.youtube.com/search?q={quote(f'{artist} {title}')}#songs")
                   if e.get("id") and e.get("id") not in skip]
        wanted = plain_title(title)
        tried = 0
        named = []  # fork v161: results that name their channel are all scored, the nearest in length wins
        for entry in results[:SEARCH_RESULTS]:
            if entry.get("channel") or entry.get("uploader"):  # a result that already names its channel
                score = score_video(entry, artist, title, seconds)
                if score and not seconds:
                    return entry
                if score:
                    named.append((score, entry))
                continue
            name = str(entry.get("title") or "")
            if is_acappella(name) != is_acappella(title) or sim(plain_title(name), wanted) < 0.8 \
                    or title_versions_differ(name, title) or tried >= 2:
                continue
            tried += 1
            try:
                info = self._info(entry.get("url") or f"https://music.youtube.com/watch?v={entry['id']}")
            except Exception as error:
                log.info("YouTube Music details skipped (%s): %s", name, error)
                continue
            found = music_fit(info, artist, title, seconds)
            if found:
                return {**found, "id": entry["id"]}
        if named:
            return max(named, key=lambda pair: pair[0])[1]
        return None

    def find_song(self, artist, title, seconds=0, exclude=(), album="", isrc=""):
        """fork v167: Deezer's entry for the song gives its ISRC and length. The name search runs with the length
        known (a live version or remix of another length loses); if that finds nothing, YouTube Music is asked for the
        ISRC (that exact recording); last, the plain search without a length, as before (v169: in this order)."""
        skip = set(exclude or ())
        known = 0
        if not seconds or not isrc:
            try:
                hit = self._deezer(artist, title) or {}
            except Exception as error:  # noqa: BLE001 - Deezer is a hint, never a reason to fail
                log.info("Deezer hint for %s - %s skipped: %s", artist, title, error)
                hit = {}
            isrc = isrc or hit.get("isrc") or ""
            known = 0 if seconds else int(hit.get("duration") or 0)
        local = self._memo_local()
        outer = getattr(local, "hits", None) is None
        if outer:
            local.hits = {}
        try:
            # fork v169: the name search with the known length first (it usually finds the song); the ISRC search
            # (one more YouTube Music read per song) only when that fails; the plain search last, from memory.
            if known or seconds:
                found = self._find_song(artist, title, seconds or known, skip, album)
                if found:
                    return found
            if isrc and re.fullmatch(r"[A-Z]{2}[A-Z0-9]{3}\d{7}", isrc):
                found = self._isrc_song(isrc, artist, title, seconds or known, skip)
                if found:
                    self._last_entries = [found]
                    return found
            return self._find_song(artist, title, seconds, skip, album) if (known or not seconds) else None
        finally:
            if outer:
                local.hits = None

    def _isrc_song(self, isrc, artist, title, seconds, skip):
        """fork v167: YouTube Music's song for this ISRC, if it is this artist's song with this title."""
        results = [e for e in self._try(f"https://music.youtube.com/search?q={quote(isrc)}#songs")
                   if e.get("id") and e.get("id") not in skip][:3]
        for entry in results:
            if (entry.get("channel") or entry.get("uploader")) and score_video(entry, artist, title, seconds):
                return entry
        for entry in results[:1]:
            try:
                found = music_fit(self._info(entry.get("url") or f"https://music.youtube.com/watch?v={entry['id']}"),
                                  artist, title, seconds)
            except Exception as error:  # noqa: BLE001
                log.info("YouTube Music details for ISRC %s skipped: %s", isrc, error)
                continue
            if found:
                return {**found, "id": entry["id"]}
        return None

    def _find_song(self, artist, title, seconds, skip, album=""):
        title = tidy_title(title)
        # Fork v95: search with the main artist and without "(feat. …)"; a long guest list buries the song.
        artist = match.main_artist(artist) or artist
        query_title = _FEAT_GROUP.sub("", title).strip() or title
        found = self._music_song(artist, query_title, seconds, skip)
        if found:
            self._last_entries = [found]
            return found
        entries = [e for e in self._search(f"{artist} {query_title}") if e.get("id") not in skip]
        self._last_entries = entries
        found = best_video(entries, artist, title, seconds)
        parts = artist_parts(artist)
        for part in parts[1:] if not found else []:  # v72: "PACT派克特": search each name part on its own
            more = [e for e in self._try(f"{part} {title}") if e.get("id") not in {x.get("id") for x in entries} and e.get("id") not in skip]
            entries = entries + more
            self._last_entries = entries
            found = best_video(entries, artist, title, seconds)
            if found:
                break
        if not found:  # fork v94: the artist's "Topic" channel, and the album's own name ("Phoenix (feat. …)")
            queries = [f"{artist} {title} - Topic", f"{title} ft. {artist}"]  # fork v148: a song credited to someone else, this artist featured
            album_name = strip_edition(album) if album else ""
            if album_name and fold(album_name) != fold(plain_title(title)):
                queries.append(f"{title} {album_name} {artist}")
            for query in queries:
                have = {x.get("id") for x in entries}
                entries = entries + [e for e in self._try(query) if e.get("id") not in have and e.get("id") not in skip]
                self._last_entries = entries
                found = best_video(entries, artist, title, seconds)
                if found:
                    break
        return found

    def closest(self, artist, title):
        """The result of the last search that comes nearest, for "⬇ Use this one" when nothing fit (v70)."""
        best, top = None, 0.0
        for entry in getattr(self, "_last_entries", None) or []:
            video = str(entry.get("title") or "")
            seconds = entry.get("duration") or 0
            if not entry.get("id") or not video or (seconds and not MIN_SECONDS <= seconds <= MAX_SECONDS):
                continue
            score = max(sim(video, f"{artist} {title}"), sim(video, f"{artist} - {title}"))
            score = max(score, sim(clean_video(video), f"{artist} {title}"), sim(clean_video(video), title))
            if mentions(f"{video} {self._who(entry)}", artist):
                score += 0.3
            if score > top:
                best, top = entry, score
        return best

    @staticmethod
    def _who(entry):
        return " ".join(str(x) for x in [entry.get("channel"), entry.get("uploader"), entry.get("artist"),
                                          *(entry.get("artists") or [])] if x)

    def _album_from(self, entry, artist, album, need_artist):
        """The songs of one album result when its name and artist fit, else None."""
        name = re.sub(r"(?i)^(album|ep|single)\s*[-·•]\s*", "", str(entry.get("title") or ""))
        if sim(name, album) < 0.9:
            return None
        key = match.match_key(artist)
        named = key and mentions(self._who(entry), artist)
        if need_artist and not named and self._who(entry).strip():
            return None
        songs = [e for e in self._search_playlist(entry) if e.get("id") and e.get("title")]
        if not 2 <= len(songs) <= 60:
            return None
        if not named:  # no artist on the result: most songs must come from the artist (or "Artist - Topic")
            by_artist = sum(1 for e in songs if key and mentions(self._who(e), artist))
            if by_artist * 2 < len(songs):
                return None
        return songs

    def find_album(self, artist, album, expected=None):
        """Fork v94: the full name first; when that finds nothing, the name without "(2026 Remaster)", "(Deluxe)"
        or "(feat. …)", which YouTube playlists rarely carry."""
        for name in dict.fromkeys([album, strip_edition(album)]):
            found = self._find_album_once(artist, name, expected)
            if found:
                found["title"] = album
                return found
        return None

    def _find_album_once(self, artist, album, expected=None):
        """This artist's album: YouTube Music's album search first (v63, it lists "Artist - Topic" albums with
        the artist), then plain YouTube's playlist search. Anything less sure is None so the next source is tried.
        Fork v91: with ``expected`` (how many songs the album has) a playlist that holds far more videos (several
        releases mixed, remixes added) is skipped."""
        def fits(songs):
            return bool(songs) and (not expected or len(songs) <= expected + 2)

        def official(entry):   # fork v121: YouTube Music's own album playlists, never a fan's playlist of the same name
            return any(k in f"{entry.get('id') or ''} {entry.get('url') or ''} {entry.get('webpage_url') or ''}" for k in ("OLAK5uy_", "MPREb_"))
        strict = not expected   # the album's size is unknown (a page list, an old queue): only sure albums count
        try:
            music = self._search(f"https://music.youtube.com/search?q={quote(f'{artist} {album}')}#albums")
        except LibraryError:
            music = []
        for entry in music[:6]:
            if strict and not official(entry):
                continue
            songs = self._album_from(entry, artist, album, need_artist=False)
            if fits(songs):
                return {"title": album, "artist": artist, "tracks": songs}
        results = self._try(f"{artist} {album} album", playlists=True)[:6]
        for entry in results:
            if strict and not (official(entry) or mentions(self._who(entry), artist)):
                continue
            songs = self._album_from(entry, artist, album, need_artist=True)
            if fits(songs):
                return {"title": album, "artist": artist, "tracks": songs}
        if strict:
            return None   # the loose match below guesses from playlist names: only with a known size to check against
        for part in artist_parts(artist)[1:]:  # v72: the other spelling of the name finds playlists too
            more = self._try(f"{part} {album}", playlists=True)[:6]
            results += [e for e in more if e not in results]
        for entry in results:
            songs = self._loose_album(entry, artist, album)
            if fits(songs):
                return {"title": album, "artist": artist, "tracks": songs}
        return None

    def _loose_album(self, entry, artist, album):
        """v72: an album playlist whose name or channel is not the artist's: the album's words are in its name, and
        the artist is in the playlist name or in most of its videos ("PACT派克特【… / ImPact 0.5 - Rise Of Babel】")."""
        name = str(entry.get("title") or "")
        wanted = {w for w in _words(plain_title(album)) if w not in NOISE_WORDS}
        have = set(_words(name))
        if not wanted or not (wanted <= have or sim(plain_title(name), plain_title(album)) >= 0.9):
            return None
        songs = [e for e in self._search_playlist(entry) if e.get("id") and e.get("title")]
        if not 2 <= len(songs) <= 60:
            return None
        if not mentions(name, artist) and sum(1 for e in songs if mentions(f"{e.get('title')} {self._who(e)}", artist)) * 2 < len(songs):
            return None
        for e in songs:  # the track title is what is left of the video title
            e["title"] = self._track_name(e.get("title"), artist) or e["title"]
        return songs

    @staticmethod
    def _track_name(video, artist):
        value = clean_video(video)
        for part in artist_parts(artist):
            value = re.sub(re.escape(part), " ", value, flags=re.IGNORECASE)
        value = re.sub(r"^\s*\d{1,2}\s*[.\-–_)]?\s+", "", " ".join(value.replace("–", " ").split()).lstrip("-– "))
        return " ".join(value.split(" - ")[-1].split())

    def _search_playlist(self, entry):
        url = entry.get("url") or entry.get("webpage_url") or (f"https://www.youtube.com/playlist?list={entry['id']}" if entry.get("id") else "")
        return self._try(url) if url else []

    # -- queueing ---------------------------------------------------------------------------

    def _item(self, artist, title, album, video, number=0, total=1, album_artist=None, query=""):
        return {"kind": "song", "title": title, "artist": artist, "album": album or title, "query": query,
                "payload": {"id": video["id"], "source": "youtube", "url": f"https://www.youtube.com/watch?v={video['id']}",
                            "artists": [artist], "album_artist": album_artist or artist, "album": album or title,
                            "track_no": number or 1, "track_total": total, "duration": video.get("duration") or 0,
                            "video_title": video.get("title", "")}}

    def _submit(self, items, album=False):
        def on_disk(item):
            from .galaxy import find_existing_by_title
            p = item["payload"]
            found = find_existing_by_title(self.folder(), p["album_artist"], p["album"], item["title"])
            return {"where": "folder", "title": item["title"], "artist": item["artist"], "album": p["album"],
                    "path": str(found)} if found else None
        result = self.manager.submit(items, "youtube", pre_check=on_disk, album=album)
        self.ensure_worker()
        return result

    def _spotsaver_search(self, artist, title):
        """fork v105: SpotSaver's own title/artist search, tried when YouTube's own search (YouTube
        Music, then YouTube) comes up empty - a general fallback, not only the v96 one that kicks in
        after yt-dlp already found a video but failed to download it. SpotSaver's search answers with
        just a video id, no title or channel to judge it by, and it answers *something* even for a
        made-up query - so before trusting it, the video itself is looked up and scored the same way
        an ordinary search result is, and a bad match is treated as no match at all."""
        if not self._spotsaver_on():
            return None
        from . import spotsaver
        try:
            vid = spotsaver.search(title, artist)
        except spotsaver.SpotSaverError as error:
            log.info("SpotSaver search for %s - %s found nothing: %s", artist, title, error)
            return None
        try:
            info = self._yt_info(f"https://www.youtube.com/watch?v={vid}")
        except YouTubeError as error:
            log.info("SpotSaver's match (%s) for %s - %s could not be checked: %s", vid, artist, title, error)
            return None
        if score_video(info, artist, title) <= 0.0:
            log.info("SpotSaver's match (%s) for %s - %s did not look like the right song; skipped", vid, artist, title)
            return None
        return {"id": vid, "title": info.get("title") or f"{artist} - {title}", "duration": info.get("duration") or 0}

    def add_song(self, artist, title, album="", exclude=(), seconds=0, isrc="", album_artist=None, number=0, total=1):
        artist, title = match.clean(artist), match.clean(title)
        if not artist or not title:
            raise YouTubeError("Each song needs an artist and a title.")
        video = self.find_song(artist, title, seconds=seconds, exclude=exclude, album=album, isrc=isrc) or self._spotsaver_search(artist, title)
        if not video:
            shown = f"{match.main_artist(artist) or artist} {_FEAT_GROUP.sub('', tidy_title(title)).strip() or title}"
            raise YouTubeError(f"query “{shown}” (YouTube Music songs, then YouTube): no official audio")
        return self._submit([self._item(artist, title, match.clean(album), video, number=number, total=total,
                                         album_artist=album_artist, query=f"{artist} {title}")])

    def add_album(self, artist, album, expected=None):
        found = self.find_album(match.clean(artist), match.clean(album), expected)
        query = f"{match.clean(artist)} {match.clean(album)}"
        if not found:
            raise YouTubeError(f"query “{query}”: no matching album" + (f" with about {expected} songs" if expected else ""))
        # Fork v91: a video over 20 minutes is a full-album upload or a mix, never one song of the album.
        tracks = [t for t in found["tracks"] if not (t.get("duration") or 0) > LONG_SECONDS]
        long = len(found["tracks"]) - len(tracks)
        if not tracks:
            raise YouTubeError(f"query “{query}”: every video is over {LONG_SECONDS // 60} minutes")
        total = len(tracks)
        items = [self._item(artist, match.clean(t["title"]), album, t, number=i + 1, total=total, query=query)
                 for i, t in enumerate(tracks)]
        result = self._submit(items, album=True)
        if long:
            result["skipped_long"] = long
        return result

    def try_item(self, item_id):
        """v65: "⬇ Try YouTube" on a failed download: look the song up on YouTube; the failed row goes once queued."""
        item = self.manager.item(str(item_id or ""))
        if not item or item.get("kind") != "song":
            raise YouTubeError("That download is no longer in the queue.")
        artist = re.split(r"\s*;\s*", item.get("artist") or "")[0].strip()
        title = re.sub(r"(?i)\s*\((explicit|clean)\)", "", item["title"])
        try:
            result = self.add_song(artist, title, item.get("album", ""))
        except YouTubeError as error:
            # v70: keep the reason on the row, with the nearest result to download in one click.
            near = self.closest(match.clean(artist), match.clean(title))
            reason = (f"YouTube: closest was “{near.get('title')}”, title didn't fit" if near else f"YouTube: {error}")
            before = re.sub(r"\s*·\s*YouTube:.*$", "", str(item.get("note") or ""))
            self.manager.update_item(item["id"], persist=True, note=f"{before} · {reason}".strip(" ·"),
                                     youtube_near={"id": near["id"], "title": str(near.get("title") or ""),
                                                   "duration": near.get("duration") or 0} if near else None)
            raise YouTubeError(reason) from None
        self.manager.remove([item["id"]])
        return result

    def use_near(self, item_id):
        """v70: "⬇ Use this one": download the nearest YouTube result Try YouTube showed for a failed song."""
        item = self.manager.item(str(item_id or ""))
        near = (item or {}).get("youtube_near")
        if not item or item.get("kind") != "song" or not near or not re.fullmatch(r"[\w-]{6,20}", str(near.get("id") or "")):
            raise YouTubeError("That download is no longer waiting for a choice.")
        artist = match.clean(re.split(r"\s*;\s*", item.get("artist") or "")[0])
        title = match.clean(item["title"])
        result = self._submit([self._item(artist, title, match.clean(item.get("album", "")), near, query=f"{artist} {title}")])
        self.manager.remove([item["id"]])
        return result

    def add_lines(self, lines):
        """Songs typed as "Artist - Title", one per line: each is looked up and queued or reported."""
        out = []
        for line in [l.strip() for l in str(lines or "").splitlines() if l.strip()][:100]:
            artist, _, title = line.partition(" - ")
            try:
                if not title.strip():
                    raise YouTubeError("Write it as Artist - Title.")
                result = self.add_song(artist, title)
                out.append({"line": line, "ok": True, "note": f"{result.get('queued', 0)} queued"
                            + (f", {result['held']} waiting in Needs your decision" if result.get("held") else "")})
            except LibraryError as error:
                out.append({"line": line, "ok": False, "note": str(error)})
        return {"results": out}

    def add_songs(self, songs):
        """Fork v94: songs [{artist, title, album}] (the Galaxy page's "Try YouTube first"): each is looked up and
        queued or reported, so the caller can send the misses to Galaxy."""
        out = []
        for row in (songs if isinstance(songs, list) else [])[:20]:
            row = row if isinstance(row, dict) else {}
            artist, title, album = (str(row.get(k) or "") for k in ("artist", "title", "album"))
            try:
                result = self.add_song(artist, title, album)
                out.append({"key": str(row.get("key") or ""), "ok": True, "queued": result.get("queued", 0)})
            except LibraryError as error:
                out.append({"key": str(row.get("key") or ""), "ok": False, "note": str(error)})
        return {"results": out}

    # -- an artist's albums and singles (v61) ----------------------------------------------------

    def _try(self, query, playlists=False):
        """A search step that may fail without stopping the others (v65)."""
        try:
            return self._search(query, playlists) if playlists else self._search(query)
        except LibraryError as error:
            log.info("YouTube step skipped (%s): %s", query, error)
            return []

    def _music_releases(self, artist):
        """YouTube Music's album results for this artist (singles and EPs are listed there too). A result with
        no artist name on it is kept here and checked on its tracks (see _tracks_by)."""
        out = []
        for e in self._try(f"https://music.youtube.com/search?q={quote(artist)}#albums"):
            url = e.get("url") or e.get("webpage_url") or ""
            title = match.clean(re.sub(r"(?i)^(album|single|ep)\s*[-·•]\s*", "", str(e.get("title") or "")))
            who = " ".join(str(e.get(k) or "") for k in ("channel", "uploader", "artist", "description"))
            if url and title and (not who.strip() or mentions(who, artist)):
                out.append({"title": title, "url": url, "check": not who.strip()})
        return out

    def _channel_releases(self, artist):
        """Plain YouTube: the artist's channel (or "Artist - Topic"), then its Releases tab, then its Playlists
        tab, then a playlist search. Each step may fail on its own (a channel without a Releases tab)."""
        key = match.match_key(artist)
        channels = self._try(f"https://www.youtube.com/results?search_query={quote(artist)}&sp=EgIQAg%3D%3D")
        picked = []
        for e in channels:
            name = str(e.get("title") or e.get("channel") or e.get("uploader") or "")
            if match.match_key(re.sub(r"(?i)\s*-\s*topic$", "", name)) == key:
                picked.append((not fold(name).endswith(" topic"), e))
        out = []
        for _, best in sorted(picked, key=lambda x: x[0])[:2]:
            base = (best.get("url") or best.get("channel_url") or "").rstrip("/")
            if not base.startswith("http"):
                continue
            for tab in ("/releases", "/playlists"):
                for e in self._try(base + tab):
                    url = e.get("url") or (f"https://www.youtube.com/playlist?list={e['id']}" if e.get("id") else "")
                    title = match.clean(re.sub(r"(?i)^(album|single|ep)\s*-\s*", "", str(e.get("title") or "")))
                    if url and title:
                        out.append({"title": title, "url": url, "check": tab == "/playlists"})
                if out:
                    break
            if out:
                break
        if not out:
            for e in self._try(f"{artist} album", playlists=True)[:15]:
                channel = str(e.get("channel") or e.get("uploader") or "")
                url = e.get("url") or (f"https://www.youtube.com/playlist?list={e['id']}" if e.get("id") else "")
                title = match.clean(re.sub(r"(?i)^album\s*-\s*", "", str(e.get("title") or "")))
                if url and title and (mentions(channel, artist) or not channel.strip()):
                    out.append({"title": title, "url": url, "check": not channel.strip()})
        return out

    def artist_releases(self, artist, where="music"):
        """{albums, singles}: each release with its tracks; 1 to 3 tracks is a single. YouTube Music first
        (where="music"), falling back to plain YouTube when it finds nothing."""
        artist = match.clean(artist)
        if not artist:
            raise YouTubeError("Type an artist name.")
        used, fell_back = ("youtube" if where == "youtube" else "music"), False
        found = self._music_releases(artist) if used == "music" else self._channel_releases(artist)
        if not found and used == "music":
            used, fell_back, found = "youtube", True, self._channel_releases(artist)
        if not found:
            raise YouTubeError(f"No albums or singles found on YouTube for {artist}.")
        seen, unique = set(), []
        for r in found:
            if r["url"] not in seen:
                seen.add(r["url"])
                unique.append(r)


        def tracks(release):
            entries = [e for e in self._try(release["url"]) if e.get("id") and e.get("title")]
            if release.get("check") and entries:  # no artist on the result: most songs must be by the artist
                if sum(1 for e in entries if mentions(self._who(e), artist)) * 2 < len(entries):
                    entries = []
            rows = [{"id": e["id"], "title": match.clean(e["title"]), "duration": e.get("duration") or 0} for e in entries]
            return {**{k: v for k, v in release.items() if k != "check"}, "tracks": rows[:100]}

        with ThreadPoolExecutor(6) as pool:
            releases = [r for r in pool.map(tracks, unique[:40]) if r["tracks"]]
        try:
            checked = self.manager.check([{"kind": "album", "title": r["title"], "artist": artist, "tracks": len(r["tracks"])}
                                          for r in releases])["results"] if releases else []
        except LibraryError:
            checked = [{"status": "new"}] * len(releases)
        for r, c in zip(releases, checked):
            r["status"] = c.get("status", "new")
            r["kind"] = "single" if len(r["tracks"]) <= 3 else "album"
        return {"artist": artist, "where": used, "fell_back": fell_back,
                "albums": [r for r in releases if r["kind"] == "album"],
                "singles": [r for r in releases if r["kind"] == "single"]}

    def add_releases(self, artist, releases):
        """Queue whole releases from artist_releases: album = release title, tracks in order."""
        artist = match.clean(artist)
        if not artist or not isinstance(releases, list) or not releases:
            raise YouTubeError("Choose at least one album or single.")
        items = []
        for rel in releases[:60]:
            title = match.clean((rel or {}).get("title"))
            songs = [t for t in rel.get("tracks") or [] if re.fullmatch(r"[\w-]{6,20}", str(t.get("id") or "")) and t.get("title")]
            if not title or not songs:
                continue
            for i, t in enumerate(songs):
                item = self._item(artist, match.clean(t["title"]), title, t, number=i + 1, total=len(songs),
                                  query=f"artist search: {artist}")
                item["payload"]["page_meta"] = True
                items.append(item)
        if not items:
            raise YouTubeError("Nothing to download in that choice.")
        return self._submit(items[:1000])
