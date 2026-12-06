"""Find the right album cover (fork v134).

Pure helpers: which albums look wrong (no cover, or one picture shared by different albums of one
artist), candidate covers from Deezer and iTunes, and a pick that says whether it is *sure*. Only a
sure pick is applied without asking; everything else is shown for the user to choose.
"""

import re
import threading
import time

from .album_similar import EDITION, name_key

DEEZER = "https://api.deezer.com/search/album"
ITUNES = "https://itunes.apple.com/search"


def base_key(name):
    """name_key without bracketed text and edition words, so editions of one album compare equal."""
    text = re.sub(r"[\(\[][^\)\]]*[\)\]]", " ", str(name or ""))
    return name_key(EDITION.sub(" ", text))


def suspects(albums):
    """{album id: "missing" | "shared"} for albums that probably have the wrong cover. Albums: dicts with
    id, name, artist_id, artwork_id. "shared": 2+ different albums of one artist use one picture."""
    out, groups = {}, {}
    for a in albums:
        if not a.get("artwork_id"):
            out[str(a["id"])] = "missing"
        else:
            groups.setdefault((a.get("artist_id"), a["artwork_id"]), []).append(a)
    for rows in groups.values():
        if len({base_key(r.get("name")) for r in rows}) > 1:
            for r in rows:
                out[str(r["id"])] = "shared"
    return out


def _same(a, b):
    return bool(a) and bool(b) and (a == b or (min(len(a), len(b)) >= 5 and (a in b or b in a)))


def pick(candidates, artist, album, tracks):
    """Rank candidates ({title, artist, tracks, url, source}) for this album. Returns
    {best, sure, others}; others holds up to 3 ranked choices (best first)."""
    want_artist, want_name, want_base = name_key(artist), name_key(album), base_key(album)
    ranked, seen = [], set()
    for c in candidates:
        if not c.get("url") or c["url"] in seen or not _same(name_key(c.get("artist")), want_artist):
            continue
        title, base = name_key(c.get("title")), base_key(c.get("title"))
        if title == want_name:
            score = 3
        elif base == want_base and base:
            score = 2
        elif len(want_base) >= 4 and len(base) >= 4 and (want_base in base or base in want_base):
            score = 1
        else:
            continue
        seen.add(c["url"])
        diff = abs((c.get("tracks") or tracks or 0) - (tracks or 0))
        ranked.append((score, -diff, c))
    ranked.sort(key=lambda r: (r[0], r[1]), reverse=True)
    if not ranked:
        return {"best": None, "sure": False, "others": []}
    score, neg_diff, best = ranked[0]
    return {"best": best, "sure": score == 3 and -neg_diff <= 2, "others": [r[2] for r in ranked[:3]]}


def search(http, artist, album):
    """Candidate covers from Deezer and iTunes; a source that fails is skipped."""
    found = []
    try:
        for hit in (http.json(DEEZER, {"q": f'artist:"{artist}" album:"{album}"', "limit": 8}) or {}).get("data") or []:
            url = hit.get("cover_xl") or hit.get("cover_big")
            if url:
                found.append({"title": hit.get("title") or "", "artist": (hit.get("artist") or {}).get("name") or "",
                              "tracks": hit.get("nb_tracks"), "url": url, "source": "Deezer"})
    except Exception:  # noqa: BLE001 - a source being down is not an error here
        pass
    try:
        for hit in (http.json(ITUNES, {"term": f"{artist} {album}", "entity": "album", "limit": 8}) or {}).get("results") or []:
            url = re.sub(r"\d+x\d+bb", "1000x1000bb", hit.get("artworkUrl100") or "")
            if url:
                found.append({"title": hit.get("collectionName") or "", "artist": hit.get("artistName") or "",
                              "tracks": hit.get("trackCount"), "url": url, "source": "iTunes"})
    except Exception:  # noqa: BLE001
        pass
    return found



class CoverFix:
    """Fixes covers through the studio's normal artwork save (so every change can be undone)."""

    def __init__(self, studio):
        self.studio = studio
        self.lock = threading.Lock()
        self.running = False
        self.review = []
        self.counts = {"total": 0, "checked": 0, "fixed": 0, "none": 0, "failed": 0}
        self.note = ""

    # -- one album ----------------------------------------------------------------------------

    def _look(self, library, album_id):
        row = library.albums.get(album_id) or {}
        tracks = library.active_track_ids(album_id)
        artist, name = library.artist_name(row.get("artist_id")), str(row.get("name") or "")
        found = search(self.studio.discography.http, artist, name)
        return artist, name, len(tracks), pick(found, artist, name, len(tracks))

    def _body(self, library, album_id, name, url):
        state = library.album_art_state(album_id)
        return {"target": "album", "id": str(album_id), "label": name,
                "before": {"tracks": {str(k): v for k, v in state.items()}}, "source": {"url": url}}

    def fix_album(self, body):
        """Look for this album's cover; apply it when sure, otherwise return the choices."""
        studio = self.studio
        library, _ = studio._current(studio._require_client())
        album_id = int(body.get("id"))
        artist, name, _count, got = self._look(library, album_id)
        if got["best"] and got["sure"]:
            studio.change_artwork(self._body(library, album_id, name, got["best"]["url"]))
            return {"status": "fixed", "source": got["best"]["source"], "image": got["best"]["url"], "album": name}
        if got["others"]:
            return {"status": "choose", "album": name, "artist": artist, "candidates": got["others"]}
        return {"status": "none", "album": name}

    def apply(self, body):
        """Use the picture the user chose from the candidates."""
        studio = self.studio
        library, _ = studio._current(studio._require_client())
        album_id = int(body.get("id"))
        url = str(body.get("url") or "")
        name = str((library.albums.get(album_id) or {}).get("name") or "")
        result = studio.change_artwork(self._body(library, album_id, name, url))
        with self.lock:
            self.review = [r for r in self.review if r["id"] != str(album_id)]
        return result

    def skip(self, body):
        with self.lock:
            self.review = [r for r in self.review if r["id"] != str(body.get("id"))]
        return {"ok": True}

    # -- many albums (an artist, or the whole library) ---------------------------------------------

    def start(self, body):
        with self.lock:
            if self.running:
                return self.status()
            self.running = True
            self.review = []
            self.counts = {"total": 0, "checked": 0, "fixed": 0, "none": 0, "failed": 0}
            self.note = ""
        threading.Thread(target=self._run, args=(dict(body or {}),), daemon=True, name="cover-fix").start()
        return self.status()

    def status(self):
        with self.lock:
            return {"running": self.running, **self.counts, "review": list(self.review), "note": self.note}

    def _targets(self, library, body):
        rows = []
        for album_id in library.album_ids():
            row = library.albums.get(album_id) or {}
            if body.get("scope") == "artist" and str(row.get("artist_id")) != str(body.get("artist_id")):
                continue
            rows.append({"id": str(album_id), "name": str(row.get("name") or ""), "artist_id": row.get("artist_id"),
                         "artwork_id": library.album_artwork(library.active_track_ids(album_id))})
        flagged = suspects(rows)
        return [int(a["id"]) for a in rows if a["id"] in flagged]

    def _save(self, body):
        for _ in range(40):  # a normal save may be running right now: wait for it
            try:
                return self.studio._artwork(body, body["source"], batch=True)
            except Exception as error:  # noqa: BLE001
                if "Another save" not in str(error):
                    raise
                time.sleep(1.5)
        raise RuntimeError("Another save kept running.")

    def _run(self, body):
        studio, expected = self.studio, {}
        try:
            library, _ = studio._current(studio._require_client())
            targets = self._targets(library, body)
            with self.lock:
                self.counts["total"] = len(targets)
            for album_id in targets:
                try:
                    artist, name, _count, got = self._look(library, album_id)
                    if got["best"] and got["sure"]:
                        result = self._save(self._body(library, album_id, name, got["best"]["url"]))
                        expected[album_id] = result.get("artwork_id")
                        kind = "fixed"
                    elif got["others"]:
                        kind = "review"
                        with self.lock:
                            self.review.append({"id": str(album_id), "name": name, "artist": artist,
                                                "current": library.art_url(library.album_artwork(library.active_track_ids(album_id)), 150)
                                                if hasattr(library, "art_url") else "",
                                                "candidates": got["others"]})
                    else:
                        kind = "none"
                except Exception as error:  # noqa: BLE001 - one album failing must not stop the run
                    kind = "failed"
                    self.note = str(error)[:200]
                with self.lock:
                    self.counts["checked"] += 1
                    if kind in self.counts:
                        self.counts[kind] += 1
            if expected:
                self._read_back(expected)
        except Exception as error:  # noqa: BLE001
            self.note = str(error)[:200]
        finally:
            with self.lock:
                self.running = False

    def _read_back(self, expected):
        studio = self.studio

        def check(after):
            out = []
            for album_id, art in expected.items():
                try:
                    status = "saved" if set(after.album_art_state(album_id).values()) == {art} else "unverified"
                except Exception:  # noqa: BLE001
                    status = "unverified"
                out.append({"kind": "album", "id": str(album_id), "label": "", "fields": ["cover"], "status": status})
            return out

        try:
            studio._check_later(studio._require_client(), getattr(studio, "downloads", None), check)
        except Exception:  # noqa: BLE001 - the covers are saved; the read-back is a courtesy
            pass
