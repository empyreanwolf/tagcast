"""Found via (fork v144): remember which list an artist or album came from (a chart, a page, a recommendation, a
new-releases list) and keep one playlist per list, "Found via: <list>", of whatever of it is in your library."""

import logging
import re
import threading

from . import artist_match as match
from .downloads import album_key, song_key
from .library import LibraryError

log = logging.getLogger(__name__)
STATE_FILE = "found_via.json"
PREFIX = "Found via: "
NAME_MAX = 120


class FoundVia:
    def __init__(self, studio, scheduler=True):
        self.studio = studio
        data = studio._read(STATE_FILE)
        self.state = data if isinstance(data, dict) else {}
        self.state.setdefault("sources", {})
        self.state.setdefault("seq", 0)
        self.lock = threading.RLock()

    def _persist(self):
        with self.lock:
            self.studio._write(STATE_FILE, self.state)

    @staticmethod
    def _key(item):
        kind = "song" if item.get("kind") == "song" else "album"
        title = song_key(item["title"]) if kind == "song" else album_key(item["title"])
        return f"{kind}|{match.match_key(item['artist'])}|{title}"

    # -- remembering ---------------------------------------------------------------------------

    def record(self, source, items):
        """Remember rows for a list. Returns how many were new to that list."""
        source = str(source or "").strip()[:NAME_MAX]
        if not source:
            return 0
        with self.lock:
            entry = self.state["sources"].get(source)
            known = {i["key"] for i in entry["items"]} if entry else set()
            fresh = []
            for row in items or []:
                artist, title = match.clean(row.get("artist", "")), match.clean(row.get("title", ""))
                if not artist or not title:
                    continue
                item = {"artist": artist, "title": title, "kind": "song" if row.get("kind") == "song" else "album"}
                item["key"] = self._key(item)
                if item["key"] not in known:
                    known.add(item["key"])
                    fresh.append(item)
            if not fresh:
                return 0
            self.state["seq"] += 1
            entry = self.state["sources"].setdefault(source, {"items": [], "playlist": None, "synced": [], "dirty": True})
            entry["items"].extend(fresh)
            entry.update(dirty=True, seq=self.state["seq"])
            self._persist()
            return len(fresh)

    def sources(self):
        with self.lock:
            rows = sorted(self.state["sources"].items(), key=lambda kv: -kv[1].get("seq", 0))
            return [{"name": name, "count": len(e["items"]), "playlist": e.get("playlist")} for name, e in rows]

    def for_library(self):
        """Compact rows for the library payload: [artist, title, kind, source]."""
        with self.lock:
            return [[i["artist"], i["title"], i["kind"], name]
                    for name, e in sorted(self.state["sources"].items(), key=lambda kv: kv[1].get("seq", 0))
                    for i in e["items"]]

    # -- the download log ----------------------------------------------------------------------

    _TRAIL = re.compile(r"^Searched (album|song) \u201c")
    _PAGE = re.compile(r"Asked from: page (.+?) \u00b7 row \u201c")

    def log_imported(self):
        return bool(self.state.get("log_imported"))

    def mark_log_imported(self):
        with self.lock:
            self.state["log_imported"] = True
            self._persist()

    def import_log(self, entries, artists):
        """Take back what the download log kept: "From a page" requests wrote "Asked from: page <address> · row ...".
        The log has the search term as one string (artist + title), so the artist is the longest library artist name it
        starts with. Requests that named no list (charts, discography buttons) cannot be recovered."""
        names = sorted({str(a) for a in artists or [] if a}, key=len, reverse=True)
        found = {}
        for entry in entries or []:
            kind = self._TRAIL.match(str(entry.get("title") or ""))
            page = self._PAGE.search(str(entry.get("detail") or ""))
            term = re.search(r"^Search term: (.+)$", str(entry.get("detail") or ""), re.M)
            if not (kind and page and term):
                continue
            text = term.group(1).strip()
            for name in names:
                if text.casefold().startswith(name.casefold() + " "):
                    title = text[len(name):].strip()
                    if title:
                        found.setdefault("Page: " + page.group(1), []).append({"artist": name, "title": title, "kind": kind.group(1)})
                    break
        return sum(self.record(source, rows) for source, rows in found.items())

    # -- playlists -----------------------------------------------------------------------------

    def enabled(self):
        return self.studio.config.get("found_via_playlists", True) is not False

    def auto_sync_due(self):
        with self.lock:
            return self.enabled() and any(e.get("dirty") for e in self.state["sources"].values())

    @staticmethod
    def _tracks(library, items):
        """Active library track ids that belong to the remembered items."""
        by_artist = {}
        for album_id, album in library.albums.items():
            if album.get("trashed"):
                continue
            key = (match.match_key(library.artist_name(album.get("artist_id"))), album_key(album.get("name") or ""))
            by_artist.setdefault(key, []).append(album_id)
        songs = {}
        for track_id, track in library.tracks.items():
            if not track.get("trashed"):
                key = (match.match_key(library.artist_name(track.get("artist_id"))), song_key(track.get("title") or track.get("name") or ""))
                songs.setdefault(key, []).append(track_id)
        found = []
        for item in items:
            artist = match.match_key(item["artist"])
            if item["kind"] == "song":
                found.extend(songs.get((artist, song_key(item["title"])), []))
            else:
                for album_id in by_artist.get((artist, album_key(item["title"])), []):
                    found.extend(library.active_track_ids(album_id))
        return list(dict.fromkeys(str(i) for i in found))

    def sync(self, only=None, force=False):
        """Create or extend "Found via: <list>". Never recreates a playlist you deleted unless force is set."""
        out, error = [], ""
        with self.lock:
            names = [only] if only else list(self.state["sources"])
        try:
            collections = self.studio.collections
            _, library = collections.library()
            for name in names:
                entry = self.state["sources"].get(name)
                if not entry:
                    continue
                tracks = self._tracks(library, entry["items"])
                playlist = entry.get("playlist")
                row = library.playlists.get(int(playlist)) if playlist and str(playlist).isdigit() else None
                gone = bool(playlist) and row is None and library.playlists_loaded
                if gone and not force:
                    entry["dirty"] = False  # you deleted it; leave it deleted
                    continue
                if force and gone:
                    entry["synced"] = []
                fresh = [t for t in tracks if t not in set(entry.get("synced") or [])]
                if not fresh:
                    entry["dirty"] = False
                    continue
                label = PREFIX + name
                if row is not None:
                    result = collections.save_playlist({
                        "action": "append", "playlist": str(playlist), "tracks": fresh,
                        "before": list(row.get("tracks") or []), "before_name": str(row.get("name") or label)})
                    created = False
                else:
                    result = collections.save_playlist({"action": "create", "name": label, "tracks": fresh})
                    entry["playlist"] = str(result.get("id") or "")
                    created = True
                entry["synced"] = list(dict.fromkeys([*(entry.get("synced") or []), *fresh]))
                entry["dirty"] = False
                out.append({"source": name, "added": len(fresh), "created": created})
        except LibraryError as exc:
            error = str(exc)
            log.info("found-via sync postponed: %s", exc)
        self._persist()
        result = {"playlists": out}
        if error:
            result["error"] = error
        return result
