"""Phone queue (fork v162): the Tag Queue Android app sends what you queued on the phone.

Songs and albums go on the wishlist and are tried right away (the wishlist keeps retrying), links go through the
pasted-links box, and an artist waits for you to pick albums in Discography. Every item has an id made by the phone, so
sending the same list twice does nothing twice."""

import logging
import re
import threading
import unicodedata
import time

from . import artist_match as match
from .library import LibraryError

log = logging.getLogger(__name__)
STATE_FILE = "phone_queue.json"
KINDS = ("song", "album", "link", "artist")
MAX_ITEMS = 200
KEEP = 300


_BRACKET = re.compile(r"[(\[（【][^)\]）】]*[)\]）】]")
_FEAT = re.compile(r"\s+(?:feat\.?|ft\.?|featuring)\s.*$", re.I)


def have_key_part(value):
    """One name or title written the same way on both sides: no case, accents, brackets, "feat." tail or punctuation.
    static/phone-keys rules in the Tag Queue app (www/logic.js `haveNorm`) must stay identical."""
    value = unicodedata.normalize("NFKD", str(value or "")).casefold()
    value = "".join(c for c in value if not unicodedata.category(c).startswith("M"))
    value = _FEAT.sub("", _BRACKET.sub(" ", value)).replace("&", " and ")
    return " ".join(re.sub(r"[\W_]+", " ", value).split())


def have_key(artist, title):
    artist = have_key_part(artist)
    if artist.startswith("the ") and len(artist) > 6:
        artist = artist[4:]
    return f"{artist}|{have_key_part(title)}"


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

    def library_keys(self):
        """fork v163: what you own, as short keys, so the phone can mark results "Have it" without being online."""
        library, _ = self.studio._library()
        songs, albums, live = set(), set(), set()
        for track in library.tracks.values():
            if track.get("trashed") or not track.get("title"):
                continue
            songs.add(have_key(library.artist_name(track.get("artist_id")), track["title"]))
            live.add(track.get("album_id"))
        for album_id, album in library.albums.items():
            if album.get("name") and album_id in live:  # an album whose songs are all in the trash is not owned
                albums.add(have_key(library.artist_name(album.get("artist_id")), album["name"]))
        songs.discard("|"), albums.discard("|")
        return {"ok": True, "songs": sorted(songs), "albums": sorted(albums)}

    def command(self, action, artist="", item=""):
        """fork v164: a button in the phone's menu. Only these actions exist; nothing else can be started from the phone."""
        artist = match.clean(artist)
        if action == "get-all":
            if not artist:
                raise LibraryError("Which artist?")
            self.studio.discography.get_all(artist)
            if item:
                self.finish(item)
            return {"ok": True, "message": f"Getting every album of {artist} you do not have. Follow it in Tagcast under Downloads."}
        if action == "missing":
            self.studio.completion.scan()
            return {"ok": True, "message": "Checking your albums for missing tracks. It takes a while; ask for Health to see the count."}
        raise LibraryError("That action is not available from the phone.")

    def health(self):
        """fork v164: one short summary for the phone. A part that fails is left out (None) and never fails the rest."""
        def part(read):
            try:
                return read()
            except Exception as error:  # noqa: BLE001 - any one check may fail, e.g. no account yet
                log.info("Phone health: a check failed: %s", error)
                return None

        def services():
            data = self.studio.service_status.get()
            problems = [f"{s['name']}: {s['state']}" for s in data.get("services", []) if s.get("state") in ("outage", "degraded")]
            return {"overall": data.get("overall", "unknown"), "problems": problems, "stale": bool(data.get("stale"))}

        def missing():
            data = self.studio.completion.view()
            return {"albums": len(data.get("albums") or []), "scanned": data.get("scanned") or 0}

        def pending(read):
            return lambda: int((read().get("counts") or {}).get("pending") or 0)

        return {"ok": True, "services": part(services), "missing": part(missing),
                "wishlist": part(lambda: len(self.studio.wishlist.view()["items"])),
                "duplicates": part(pending(lambda: self.studio.duplicate_cleanup.view(0, 1))),
                "tag_fixes": part(pending(lambda: self.studio.cleanup.view(0, 1)))}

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
