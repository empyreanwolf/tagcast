"""fork v157: what happened to each link pasted on the Missing tab (v171: and every other link box).

A download source works inside ``tag(url)``; everything queued or held there remembers that link, and the board
keeps hold of those queue rows (the workers update them in place), so a line still knows "saved" after the queue
has forgotten the finished song. Kept in memory: the lines stay until cleared or Tagcast restarts."""

import contextlib
import threading
import time

from . import artist_match as match

MAX_LINES = 100
_tls = threading.local()


@contextlib.contextmanager
def tag(url):
    previous = current()
    _tls.url = url
    try:
        yield
    finally:
        _tls.url = previous


def current():
    return getattr(_tls, "url", "")


BOXES = ("missing", "more", "bandcamp", "split", "pagelist")
STATE_FILE = "pasted-links.json"   # fork v171: the lines survive a restart
SAVE_EVERY = 5.0                   # seconds between saves while rows change state
_KEEP = ("id", "title", "artist", "album", "state", "note", "source", "kind")


class Board:
    """fork v171: one list per link box ("missing", "more", "bandcamp", "split", "pagelist"), saved to disk.

    Rows are the download queue's own dicts (the workers update them in place). After a restart the saved copies are
    linked back to the queue rows with the same id (``relink``); a finished row keeps its saved state."""

    def __init__(self, save=None, saved=None):
        self.lock = threading.RLock()
        self.lines = {}  # url -> {"at", "box", "rows": {id: queue row}, "read", "ok", "note"}
        self._save = save
        self._saved_sig = ""
        self._saved_at = 0.0
        for line in (saved or {}).get("lines") or []:
            if isinstance(line, dict) and line.get("url"):
                self.lines[str(line["url"])] = {
                    "at": float(line.get("at") or 0), "box": str(line.get("box") or "missing"), "read": bool(line.get("read", True)),
                    "ok": bool(line.get("ok", True)), "note": str(line.get("note") or ""), "choose": bool(line.get("choose")),
                    "rows": {str(r["id"]): dict(r) for r in line.get("rows") or [] if isinstance(r, dict) and r.get("id")}}
                restored = self.lines[str(line["url"])]
                if not restored["read"] and not restored["rows"]:  # being read when Tagcast stopped: never finished
                    restored.update(read=True, ok=False, note="Tagcast restarted before this link was read - try again.")

    def relink(self, rows):
        """After a restart: the queue's live rows replace the saved copies with the same id."""
        live = {str(r.get("id")): r for r in rows if isinstance(r, dict) and r.get("id")}
        with self.lock:
            for line in self.lines.values():
                for rid in list(line["rows"]):
                    if rid in live:
                        line["rows"][rid] = live[rid]

    def start(self, url, box="missing"):
        with self.lock:
            self.lines.pop(url, None)
            self.lines[url] = {"at": time.time(), "box": box if box in BOXES else "missing", "rows": {}, "read": False,
                               "ok": True, "note": ""}
            for name in BOXES:  # the newest MAX_LINES per box
                urls = [u for u, line in self.lines.items() if line["box"] == name]
                for old in urls[:-MAX_LINES]:
                    del self.lines[old]
        self.save(force=True)

    def has(self, url):
        with self.lock:
            return url in self.lines

    def add(self, url, row):
        with self.lock:
            if url in self.lines:
                self.lines[url]["rows"][row["id"]] = row

    def result(self, url, ok, note="", choose=False):
        """The link has been read: ``ok`` False (with why) when nothing could be taken from it. ``choose``: it waits
        for you to pick (this song or the whole list) - fork v171."""
        with self.lock:
            line = self.lines.get(url)
            if line:
                line["read"] = True
                line["ok"] = bool(ok)
                line["note"] = str(note or "")
                line["choose"] = bool(choose)
        self.save(force=True)

    def clear(self, box=None):
        with self.lock:
            for url in [u for u, line in self.lines.items() if box is None or line["box"] == box]:
                del self.lines[url]
        self.save(force=True)

    def forget(self, url):
        with self.lock:
            self.lines.pop(url, None)
        self.save(force=True)

    def snapshot(self):
        with self.lock:
            return {"version": 1, "lines": [
                {"url": url, "at": line["at"], "box": line["box"], "read": line["read"], "ok": line["ok"], "note": line["note"],
                 "choose": bool(line.get("choose")),
                 "rows": [{k: r.get(k) for k in _KEEP if r.get(k) is not None} for r in line["rows"].values()]}
                for url, line in self.lines.items()]}

    def save(self, force=False):
        if not self._save:
            return
        now = time.time()
        if not force and now - self._saved_at < SAVE_EVERY:
            return
        data = self.snapshot()
        sig = repr(data)
        if sig == self._saved_sig:
            return
        try:
            self._save(data)
            self._saved_sig, self._saved_at = sig, now
        except Exception:  # noqa: BLE001 - the list is a convenience; a failed save never stops a download
            pass

    def view(self, listed, wishes, box=None):
        """One row per link, newest first. ``listed``: ids still in the queue or waiting for a decision."""
        self.save()
        with self.lock:
            lines = [(url, line["read"], line["ok"], line["note"], list(line["rows"].values()), line["at"], line.get("choose"))
                     for url, line in reversed(list(self.lines.items())) if box is None or line["box"] == box]
        out = []
        for url, read, ok, note, rows, at, choose in lines:
            row = {**_row(url, read, ok, note, rows, listed, wishes), "at": at}
            if choose and not rows:
                row["state"] = "choose"
            out.append(row)
        return out


def board(studio):
    """fork v171: the studio's board, or None (a test studio without downloads)."""
    return getattr(getattr(studio, "download_manager", None), "pasted", None)


def started(studio, url, box):
    b = board(studio)
    if b is not None and url:
        b.start(url, box)


def note(studio, url, ok, text=""):
    b = board(studio)
    if b is not None and url and b.has(url):
        b.result(url, ok, text)


@contextlib.contextmanager
def for_link(studio, url):
    """Queue rows made inside are counted on that link's line (only for a link that has one)."""
    b = board(studio)
    with tag(url if b is not None and url and b.has(url) else current()):
        yield


def _state(row, listed):
    state = row.get("state")
    if state in ("done", "failed", "skipped"):
        return state
    if row.get("id") not in listed:
        return "skipped"  # removed from the queue
    return "busy" if state else "decide"  # a held row has no state yet


def _title(rows):
    if not rows:
        return ""
    first = rows[0]
    albums = {r.get("album") for r in rows}
    if len(rows) > 1 and len(albums) == 1 and first.get("album"):
        name = first["album"]
    else:
        name = first.get("title", "") + (f" (+{len(rows) - 1} more)" if len(rows) > 1 else "")
    return " · ".join(x for x in (name, first.get("artist")) if x)


def _artists(row):
    payload = row.get("payload") or {}
    return [row.get("artist"), payload.get("album_artist"), *(payload.get("artists") or [])]


def _matches(wish, row, artist_keys, song_key, album_key):
    wanted = artist_keys(wish.get("artist") or "")
    if not wanted & artist_keys(*[a for a in _artists(row) if a]):
        return False
    title = song_key(wish.get("title"))
    if title == song_key(row.get("title")):
        return True
    return wish.get("kind") == "album" and album_key(wish.get("title")) == album_key(row.get("album") or "")


def _row(url, read, ok, note, rows, listed, wishes):
    from .downloads import album_key, artist_keys, song_key

    states = [_state(r, listed) for r in rows]
    done, failed = states.count("done"), states.count("failed")
    if "busy" in states:
        state = "downloading"
    elif not read:
        state = "downloading" if rows else "reading"
    elif "decide" in states:
        state = "decide"
    elif done:
        state = "done"
    elif failed:
        state = "failed"
        note = next((r.get("note") for r, s in zip(rows, states) if s == "failed" and r.get("note")), note)
    elif rows:
        state = "skipped"
    else:
        state = "note" if ok else "failed"
    saved = [r for r, s in zip(rows, states) if s == "done"]
    matched = [{"id": w["id"], "title": w.get("title", ""), "artist": w.get("artist", "")} for w in wishes
               if state == "done" and any(_matches(w, r, artist_keys, song_key, album_key) for r in saved)]
    source = next((r.get("source", "") for r, s in zip(rows, states) if s != "skipped"), "")
    songs = [{"title": match.clean(r.get("title") or ""), "artist": match.clean(r.get("artist") or ""), "state": s,
              "note": str(r.get("note") or "")[:300] if s == "failed" else ""} for r, s in zip(rows[:200], states)]
    return {"url": url, "source": source, "state": state, "title": match.clean(_title(rows)), "done": done, "failed": failed,
            "total": len(rows), "note": note, "wishes": matched, "songs": songs,  # fork v171: each song, for the open row
            "skipped": states.count("skipped"), "waiting": states.count("decide"), "busy": states.count("busy")}
