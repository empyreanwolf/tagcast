"""Found via (fork v144): remember which list an artist or album came from (a chart, a page, a recommendation, a
new-releases list) and keep one playlist per list, "Found via: <list>", of whatever of it is in your library."""

import logging
import re
import threading

from . import artist_match as match
from .collections import Collections
from .downloads import HistoryIndex, LibraryIndex, album_key, check_item, close_title, song_key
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

    # -- which playlist (fork v159) ------------------------------------------------------------

    @staticmethod
    def _row(library, playlist):
        return library.playlists.get(int(playlist)) if playlist and str(playlist).isdigit() else None

    def info(self):
        """Each list with the playlist it goes into, and the playlists you may choose instead."""
        _, library = self.studio.collections.library()  # not the cached copy: a playlist just made must show
        choices = sorted(({"id": str(i), "name": str(row.get("name") or i), "count": len(row.get("tracks") or [])}
                          for i, row in library.playlists.items() if Collections.editable(row)),
                         key=lambda c: c["name"].casefold())
        with self.lock:
            sources = []
            for s in self.sources():
                row = self._row(library, s["playlist"])
                sources.append({**s, "playlist": str(s["playlist"]) if row is not None else "",
                                "playlist_name": str(row.get("name") or "") if row is not None else ""})
        return {"sources": sources, "choices": choices}

    def link(self, source, playlist):
        """Send a list into an existing playlist, or ("" ) into a new one at the next "Make / update"."""
        playlist = str(playlist or "")
        with self.lock:
            entry = self.state["sources"].get(str(source or ""))
        if not entry:
            raise LibraryError("That list is no longer there. Reload the page.")
        if playlist:
            _, library = self.studio.collections.library()
            row = self._row(library, playlist)
            if row is None or not Collections.editable(row):
                raise LibraryError("Choose one of your own playlists.")
        with self.lock:
            if str(entry.get("playlist") or "") != playlist:
                entry.update(playlist=playlist or None, synced=[], dirty=False)
                self._persist()
        return self.info()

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
        """(track ids, how many items are in the library, names of those that are not). It uses the same have-it
        check as the rest of Tagcast, so another edition, a different case or a small typo still counts."""
        index = LibraryIndex(library)
        history = HistoryIndex([])
        found, hits, missing = [], 0, []
        for item in items:
            result = check_item({"artist": item["artist"], "title": item["title"], "kind": item["kind"], "tracks": 0}, index, history)
            owned = result["status"] in ("have", "partly") and result["you_have"]
            ids = []
            for hit in owned or []:
                if not hit.get("album_id"):
                    continue
                album_tracks = library.active_track_ids(hit["album_id"])
                if item["kind"] == "song":
                    wanted = song_key(item["title"])
                    ids += [t for t in album_tracks if song_key(library.tracks[t].get("title") or "") == wanted
                            or close_title(item["title"], str(library.tracks[t].get("title") or ""))][:1]
                else:
                    ids += album_tracks
            if ids:
                hits += 1
                found.extend(str(i) for i in ids)
            else:
                missing.append(f"{item['artist']} \u2013 {item['title']}")
        return list(dict.fromkeys(found)), hits, missing

    def sync(self, only=None, force=False):
        """Create or extend "Found via: <list>". Never recreates a playlist you deleted unless force is set."""
        out, summary, error = [], [], ""
        with self.lock:
            names = [only] if only else list(self.state["sources"])
        try:
            collections = self.studio.collections
            _, library = collections.library()
            for name in names:
                entry = self.state["sources"].get(name)
                if not entry:
                    continue
                tracks, hits, missing = self._tracks(library, entry["items"])
                playlist = entry.get("playlist")
                row = self._row(library, playlist)
                gone = bool(playlist) and row is None and library.playlists_loaded
                if gone and not force:
                    entry["dirty"] = False  # you deleted it; leave it deleted
                    continue
                if force and gone:
                    entry["synced"] = []
                fresh = [t for t in tracks if t not in set(entry.get("synced") or [])]
                if row is not None:  # fork v159: a playlist you chose may hold some of these already
                    there = {str(t) for t in row.get("tracks") or []}
                    entry["synced"] = list(dict.fromkeys([*(entry.get("synced") or []), *(t for t in fresh if t in there)]))
                    fresh = [t for t in fresh if t not in there]
                report = {"source": name, "total": len(entry["items"]), "found": hits, "added": len(fresh), "missing": missing[:5]}
                if row is not None:
                    report.update(playlist=str(playlist), playlist_name=str(row.get("name") or ""))
                summary.append(report)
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
                    report.update(playlist=entry["playlist"], playlist_name=label)
                entry["synced"] = list(dict.fromkeys([*(entry.get("synced") or []), *fresh]))
                entry["dirty"] = False
                out.append({"source": name, "added": len(fresh), "created": created, "found": hits, "total": len(entry["items"])})
        except LibraryError as exc:
            error = str(exc)
            log.info("found-via sync postponed: %s", exc)
        self._persist()
        result = {"playlists": out, "summary": summary}
        if error:
            result["error"] = error
        return result
