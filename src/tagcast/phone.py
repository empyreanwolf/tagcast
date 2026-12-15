"""Phone queue (fork v162): the Tag Queue Android app sends what you queued on the phone.

Songs and albums go on the wishlist and are tried right away (the wishlist keeps retrying), links go through the
pasted-links box, and an artist waits for you to pick albums in Discography. Every item has an id made by the phone, so
sending the same list twice does nothing twice."""

import logging
import threading
import time

from . import artist_match as match
from .library import LibraryError

log = logging.getLogger(__name__)
STATE_FILE = "phone_queue.json"
KINDS = ("song", "album", "link", "artist")
MAX_ITEMS = 200
KEEP = 300


class PhoneQueue:
    def __init__(self, studio):
        self.studio = studio
        data = studio._read(STATE_FILE)
        self.state = data if isinstance(data, dict) else {}
        self.state.setdefault("items", [])
        self.lock = threading.RLock()

    def _persist(self):
        with self.lock:
            self.studio._write(STATE_FILE, self.state)

    def receive(self, items):
        if not isinstance(items, list) or not items or len(items) > MAX_ITEMS:
            raise LibraryError(f"Send between 1 and {MAX_ITEMS} items.")
        known = {i["id"] for i in self.state["items"]}
        wished, links = [], []
        for raw in items:
            raw = raw if isinstance(raw, dict) else {}
            pid, kind = str(raw.get("id") or "")[:40], str(raw.get("type") or "")
            artist, title = match.clean(raw.get("artist")), match.clean(raw.get("title"))
            url = str(raw.get("url") or "").strip()[:2000]
            if not pid or kind not in KINDS or pid in known:
                continue
            if kind in ("song", "album") and not (artist and title):
                continue
            if kind == "link" and not url.startswith("http"):
                continue
            if kind == "artist" and not artist:
                continue
            row = {"id": pid, "type": kind, "artist": artist, "title": title, "album": match.clean(raw.get("album")),
                   "url": url, "added": time.time(), "state": "sent", "note": ""}
            if kind in ("song", "album"):
                try:
                    wish = self.studio.wishlist.add(kind, artist, title, row["album"], note="From your phone")
                    row["wish"] = wish["id"]
                    wished.append(wish["id"])
                except LibraryError as error:
                    row.update(state="failed", note=str(error))
            elif kind == "link":
                links.append(url)
            else:
                row.update(state="review", note="Pick its albums in Discography")
            with self.lock:
                self.state["items"].insert(0, row)
                del self.state["items"][KEEP:]
            known.add(pid)
        self._persist()
        for wish in wished:
            self.studio.wishlist._update(wish, last_try=0)  # due now, so the wishlist's own schedule picks it up if busy
        if wished:
            try:
                self.studio.wishlist.retry(wished)
            except LibraryError as error:
                log.info("Phone queue: the search could not start: %s", error)
        if links:
            try:
                self.studio.anylinks.paste("\n".join(links))
            except LibraryError as error:
                log.info("Phone queue: the links could not be read: %s", error)
        return self.status()

    def status(self):
        """Each item with how it stands: looking (still on the wishlist), done, reading, review or failed."""
        wishes = {w["id"]: w for w in self.studio.wishlist.view()["items"]}
        lines = {l.get("url"): l for l in self.studio.anylinks.status().get("lines", [])}
        out = []
        with self.lock:
            rows = [dict(r) for r in self.state["items"]]
        for r in rows:
            if r["type"] in ("song", "album") and r["state"] == "sent":
                wish = wishes.get(r.get("wish"))
                r["state"], r["note"] = ("looking", wish.get("note") or "") if wish else ("done", "")
            elif r["type"] == "link" and r["state"] == "sent":
                line = lines.get(r["url"]) or {}
                r["state"] = {"done": "done", "failed": "failed", "skipped": "done"}.get(line.get("state"), "reading" if line else "done")
                r["note"] = line.get("note") or ""
            out.append({k: r.get(k, "") for k in ("id", "type", "artist", "title", "url", "state", "note")})
        return {"ok": True, "items": out, "pending_artists": [r for r in out if r["state"] == "review"]}

    def finish(self, pid):
        with self.lock:
            for r in self.state["items"]:
                if r["id"] == str(pid):
                    r["state"] = "done"
                    r["note"] = ""
        self._persist()
        return self.status()
