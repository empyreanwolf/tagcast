"""Find albums by the same artist whose names are nearly the same (fork v130).

Only albums of one artist are ever compared, on the same disc number. Deluxe, Remastered,
Expanded (and similar edition) names are different releases and are never offered as a pair.
Nothing here writes to iBroadcast: the page shows each pair and the user decides; a merge goes
through the usual reviewed, background album merge. "Not the same" is remembered in
``similar_albums.json``.
"""

import difflib
import re
import threading
import unicodedata

from . import artist_match

EDITION = re.compile(r"deluxe|remaster(?:ed)?|expanded|anniversary|edition|reissue|bonus", re.I)
DIGITS = re.compile(r"\d+")
RATIO = 0.88          # how alike two different spellings must be to be offered
MIN_KEY = 4           # shorter names are only compared when they are identical
FUZZY_LIMIT = 400     # an artist with more albums than this is only checked for identical names
MAX_PAIRS = 500
FILE = "similar_albums.json"


def name_key(name):
    """Equal for names that differ only in case, spacing, punctuation, accents, "&"/"and" or Chinese script."""
    value = unicodedata.normalize("NFKD", artist_match.match_key(name))
    value = "".join(c for c in value if not unicodedata.combining(c)).replace("&", " and ")
    value = re.sub(r"^the\s+", "", value)
    return re.sub(r"[\W_]+", "", value)


def _editions(name):
    return sorted(m.lower() for m in EDITION.findall(str(name or "")))


def _compatible(a, b):
    return (a.get("disc") or 0) == (b.get("disc") or 0) and _editions(a["name"]) == _editions(b["name"]) \
        and DIGITS.findall(a["name"]) == DIGITS.findall(b["name"])


def _pair(a, b, why, ka, kb):
    return {"key": f"{a['artist_id']}~{'~'.join(sorted((ka, kb)))}", "why": why, "artist": a.get("artist", ""),
            "albums": [{k: x.get(k) for k in ("id", "name", "year", "disc", "track_count")} for x in (a, b)]}


def find_pairs(albums, dismissed):
    """Pairs of albums (dicts with id, name, artist_id, artist, year, disc, track_count) that look the same."""
    by_artist = {}
    for a in albums:
        key = name_key(a.get("name"))
        if key:
            by_artist.setdefault(a.get("artist_id"), []).append((key, a))
    pairs, seen = [], set()

    def add(a, b, why, ka, kb):
        pair = _pair(a, b, why, ka, kb)
        ids = tuple(sorted((a["id"], b["id"])))
        if pair["key"] not in dismissed and ids not in seen:
            seen.add(ids)
            pairs.append(pair)

    for rows in by_artist.values():
        groups = {}
        for key, a in rows:
            groups.setdefault(key, []).append(a)
        for key, group in groups.items():     # the same name apart from case, spacing or punctuation
            group.sort(key=lambda x: -(x.get("track_count") or 0))
            for other in group[1:]:
                if _compatible(group[0], other):
                    add(group[0], other, "Same name apart from capitals, spacing or punctuation", key, key)
        if len(groups) > FUZZY_LIMIT:
            continue
        keys = sorted(k for k in groups if len(k) >= MIN_KEY)
        for i, ka in enumerate(keys):
            for kb in keys[i + 1:]:
                matcher = difflib.SequenceMatcher(None, ka, kb)
                if matcher.real_quick_ratio() < RATIO or matcher.quick_ratio() < RATIO or matcher.ratio() < RATIO:
                    continue
                for a in groups[ka]:
                    for b in groups[kb]:
                        if _compatible(a, b):
                            add(a, b, "Very similar names", ka, kb)
    pairs.sort(key=lambda p: (p["artist"].casefold(), p["albums"][0]["name"].casefold()))
    return pairs


class AlbumSimilar:
    def __init__(self, studio):
        self.studio = studio
        self.lock = threading.Lock()
        data = studio._read(FILE) if hasattr(studio, "_read") else None
        listed = data.get("dismissed") if isinstance(data, dict) else None
        self.dismissed = {str(k) for k in listed} if isinstance(listed, list) else set()

    def scan(self, body=None):
        studio = self.studio
        client = studio._require_client()
        library, _ = studio._current(client)
        albums = []
        for album_id in library.album_ids():
            row = library.albums.get(album_id, {})
            artist_id = row.get("artist_id")
            albums.append({"id": str(album_id), "name": str(row.get("name") or ""), "artist_id": artist_id,
                           "artist": library.artist_name(artist_id), "year": row.get("year"), "disc": row.get("disc"),
                           "track_count": len(library.active_track_ids(album_id))})
        with self.lock:
            dismissed = set(self.dismissed)
        pairs = find_pairs(albums, dismissed)
        return {"pairs": pairs[:MAX_PAIRS], "total": len(pairs), "albums": len(albums)}

    def dismiss(self, body):
        key = str((body or {}).get("key") or "")[:300]
        if key:
            with self.lock:
                self.dismissed.add(key)
                self._save()
        return {"ok": True}

    def _save(self):
        try:
            self.studio._write(FILE, {"dismissed": sorted(self.dismissed)})
        except Exception:
            pass
