"""fork v157: what happened to each link pasted on the Missing tab.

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


class Board:
    def __init__(self):
        self.lock = threading.RLock()
        self.lines = {}  # url -> {"at", "rows": {id: queue row}, "read", "ok", "note"}

    def start(self, url):
        with self.lock:
            self.lines.pop(url, None)
            self.lines[url] = {"at": time.time(), "rows": {}, "read": False, "ok": True, "note": ""}
            while len(self.lines) > MAX_LINES:
                del self.lines[next(iter(self.lines))]

    def add(self, url, row):
        with self.lock:
            if url in self.lines:
                self.lines[url]["rows"][row["id"]] = row

    def result(self, url, ok, note=""):
        """The link has been read: ``ok`` False (with why) when nothing could be taken from it."""
        with self.lock:
            line = self.lines.get(url)
            if line:
                line["read"] = True
                line["ok"] = bool(ok)
                line["note"] = str(note or "")

    def clear(self):
        with self.lock:
            self.lines.clear()

    def view(self, listed, wishes):
        """One row per link, newest first. ``listed``: ids still in the queue or waiting for a decision."""
        with self.lock:
            lines = [(url, line["read"], line["ok"], line["note"], list(line["rows"].values()))
                     for url, line in reversed(list(self.lines.items()))]
        return [_row(url, read, ok, note, rows, listed, wishes) for url, read, ok, note, rows in lines]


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
    return {"url": url, "source": source, "state": state, "title": match.clean(_title(rows)), "done": done, "failed": failed,
            "total": len(rows), "note": note, "wishes": matched}
