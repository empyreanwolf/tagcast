"""Find the Spotify page of an album by artist and title (fork v139).

Spotify's own catalog is the reliable place to find an album's exact track list, but only a search with a
login token reaches it. Two ways, tried in this order:

1. your free Spotify app key (Client ID and Secret, set once under More sources > Spotify): the official
   search, stable;
2. SpotAPI (github.com/Aran404/SpotAPI, GPL-3.0), which copies what the web player asks for: no key, but
   it can break when Spotify changes. It runs in its own private environment, like spotDL.

Both only *find candidates*; ``pick`` decides which are the album asked for (same artist, same title
ignoring editions, a believable track count) and the track list is read afterwards from the link.
"""

import difflib
import re

from . import artist_match as match
from .downloads import album_base_key, artist_keys
from .library import LibraryError

TOKEN_URL = "https://accounts.spotify.com/api/token"
SEARCH_URL = "https://api.spotify.com/v1/search"
TIMEOUT = 20
MAX_PICKS = 3


class FindError(LibraryError):
    pass


def album_url(uri):
    found = re.search(r"album[:/]([A-Za-z0-9]{1,40})", str(uri or ""))
    return f"https://open.spotify.com/album/{found.group(1)}" if found else ""


def pick(hits, artist, album, expected=None):
    """The albums of ``hits`` that are the one asked for, best first (at most 3), each with its ``url``.
    A different artist or title is never offered; a known track count must be believable (an edition adds
    tracks, a single does not turn into an album)."""
    mine, want = artist_keys(artist), album_base_key(album)
    ranked = []
    for item in hits or []:
        url = album_url(item.get("uri"))
        if not url or not mine & artist_keys(*[str(a) for a in item.get("artists") or []]):
            continue
        title = album_base_key(item.get("name") or "")
        score = 1.0 if title == want else difflib.SequenceMatcher(None, title, want).ratio()
        if not want or score < 0.9:
            continue
        total = item.get("total")
        if expected and total:
            gap = abs(int(total) - int(expected))
            if gap > max(3, int(expected) * 0.3):
                continue
        else:
            gap = 99
        raw_exact = match.clean(item.get("name") or "").casefold() == match.clean(album).casefold()
        ranked.append((-score, 0 if raw_exact else 1, gap, len(ranked), {**item, "url": url}))
    ranked.sort(key=lambda r: r[:4])
    return [r[4] for r in ranked[:MAX_PICKS]]


def artist_albums(session, client_id, client_secret, artist_id):
    """fork v160: [(artist, album, year)] of an artist's albums, singles and compilations (client-credentials key)."""
    try:
        token = session.post(TOKEN_URL, data={"grant_type": "client_credentials"}, auth=(client_id, client_secret), timeout=TIMEOUT)
    except Exception as error:
        raise FindError(f"Spotify did not answer ({error}).") from None
    if token.status_code != 200 or not (token.json() or {}).get("access_token"):
        raise FindError("Spotify refused your app key. Check the Client ID and Secret under More sources > Spotify.")
    headers = {"Authorization": f"Bearer {token.json()['access_token']}"}
    url, params, out, limit = f"https://api.spotify.com/v1/artists/{artist_id}/albums", {"include_groups": "album,single,compilation", "limit": 50}, [], 50
    for _ in range(40):
        try:
            reply = session.get(url, params=params, headers=headers, timeout=TIMEOUT)
        except Exception as error:
            raise FindError(f"Spotify did not answer ({error}).") from None
        if reply.status_code == 400 and limit > 10:  # some keys are held to smaller pages
            limit = 10
            params = {**(params or {}), "limit": 10}
            continue
        if reply.status_code == 429:
            raise FindError("Spotify is limiting requests right now. Try again in a few minutes.")
        if reply.status_code != 200:
            raise FindError(f"Spotify would not list this artist's albums (error {reply.status_code}).")
        data = reply.json() or {}
        for a in data.get("items") or []:
            names = [x.get("name") for x in a.get("artists") or [] if x.get("name")]
            if a.get("name") and names:
                out.append((names[0], a["name"], str(a.get("release_date") or "")[:4]))
        url, params = data.get("next"), None
        if not url:
            break
    return out


def official_search(session, client_id, client_secret, artist, album):
    """Albums matching ``artist``/``album`` from Spotify's official search (client-credentials key)."""
    try:
        token = session.post(TOKEN_URL, data={"grant_type": "client_credentials"}, auth=(client_id, client_secret), timeout=TIMEOUT)
    except Exception as error:  # network trouble is a quiet miss for the caller
        raise FindError(f"Spotify did not answer ({error}).") from None
    if token.status_code != 200 or not (token.json() or {}).get("access_token"):
        raise FindError("Spotify refused your app key. Check the Client ID and Secret under More sources > Spotify.")
    bearer = f"Bearer {token.json()['access_token']}"
    out = []
    for query in (f"album:{album} artist:{artist}", f"{artist} {album}"):
        try:
            reply = session.get(SEARCH_URL, params={"q": query, "type": "album", "limit": 10}, headers={"Authorization": bearer}, timeout=TIMEOUT)
        except Exception as error:
            raise FindError(f"Spotify did not answer ({error}).") from None
        if reply.status_code == 429:
            raise FindError("Spotify is limiting searches right now. Try again in a few minutes.")
        if reply.status_code != 200:
            continue
        for row in ((reply.json() or {}).get("albums") or {}).get("items") or []:
            item = {"name": row.get("name") or "", "artists": [a.get("name") or "" for a in row.get("artists") or []],
                    "uri": row.get("uri") or "", "year": str(row.get("release_date") or "")[:4], "total": row.get("total_tracks")}
            if item["uri"] and all(item["uri"] != seen["uri"] for seen in out):
                out.append(item)
        if pick(out, artist, album):
            break
    return out


# Runs inside the private SpotAPI environment: prints the album hits for argv[1] as JSON.
SPOTAPI_HELPER = r"""
import json, sys
from spotapi import SyncCatalogue
out = []
with SyncCatalogue() as spotify:
    found = spotify.search(sys.argv[1], types="albums", limit=10)
    for album in getattr(found, "albums", ()) or ():
        artists = [getattr(getattr(a, "profile", None), "name", "") for a in getattr(getattr(album, "artists", None), "items", ()) or ()]
        date = getattr(album, "date", None)
        out.append({"name": getattr(album, "name", ""), "artists": [a for a in artists if a], "uri": getattr(album, "uri", ""),
                    "year": str(getattr(date, "year", "") or ""), "total": None})
print(json.dumps(out))
"""
