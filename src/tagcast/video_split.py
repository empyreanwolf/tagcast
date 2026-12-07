"""Split a long album/mixtape video by a real tracklist (fork v131).

Pure helpers, no network: read a pasted tracklist (Discogs page text or plain lines), turn its track
lengths into cut times scaled to the video, snap each cut to the nearest quiet gap found by ffmpeg
``silencedetect``, and use the creator's own chapter times (when the video has them) as fixed anchors.
"""

import re

_TIME = re.compile(r"[\s(\[]*((?:\d{1,2}:)?\d{1,2}:\d{2})[)\]]*\s*$")
_LEAD = re.compile(r"^\s*[(\[]?((?:\d{1,2}:)?\d{1,2}:\d{2})[)\]]?\s*[-–—:.)]?\s+(?=\S)")
_NUM = re.compile(r"^\s*\d{1,3}\s*[.)\-–]\s+")
_DASH = re.compile(r"\s[–—]\s")
_WORDS = re.compile(r"[^\w]+", re.UNICODE)


def _seconds(text):
    secs = 0
    for part in text.split(":"):
        secs = secs * 60 + int(part)
    return float(secs)


def parse_tracklist(text):
    """Rows ``{artist, title, length}`` from pasted text. Lines with a time are the tracks when any
    line has one (so headings like "Tracklist" or "Credits" drop out); otherwise every line is a track."""
    rows = []
    for raw in str(text or "").splitlines():
        line = raw.strip()
        lead = _LEAD.match(line)  # v136: "3:32 Title" is where the track STARTS (YouTube description style)
        start = None
        if lead:
            start, line = _seconds(lead.group(1)), line[lead.end():]
        line = _NUM.sub("", line)
        if not line:
            continue
        found = None if start is not None else _TIME.search(line)
        if found:
            length, line = _seconds(found.group(1)), line[:found.start()]
        else:
            length = None
        line = line.rstrip(" \t-–—:")
        parts = _DASH.split(line, 1)
        artist, title = (parts[0].strip(), parts[1].strip()) if len(parts) == 2 else ("", line.strip())
        if title:
            rows.append({"artist": artist, "title": title, "length": length, "start": start})
    if any(r["length"] is not None or r["start"] is not None for r in rows):
        rows = [r for r in rows if r["length"] is not None or r["start"] is not None]
    return rows


def anchors_from_starts(tracks):
    """``{track index: start}`` from a pasted list that gives each track's start time; only when the times
    run forward (otherwise they were not start times)."""
    out, last = {}, -1.0
    for i, track in enumerate(tracks):
        start = track.get("start")
        if start is None:
            continue
        if start <= last:
            return {}
        out[i], last = float(start), float(start)
    return out if len(out) >= 2 else {}


def _norm(text):
    return " " + _WORDS.sub(" ", str(text or "").lower()).strip() + " "


def _match(tracks, chapter_title, taken=()):
    """Index of the track whose whole title appears in the chapter's text (longest title wins)."""
    text, best = _norm(chapter_title), None
    for i, track in enumerate(tracks):
        name = _norm(track.get("title"))
        if i in taken or len(name.strip()) == 0 or name not in text:
            continue
        if best is None or len(name) > len(_norm(tracks[best].get("title"))):
            best = i
    return best


def anchors_from_chapters(tracks, chapters):
    """``{track index: start}`` for creator chapters that name a track; order must agree with time."""
    out, last_i, last_t = {}, -1, -1.0
    for ch in sorted(chapters or [], key=lambda c: c.get("start_time") or 0):
        i = _match(tracks, ch.get("title"), out)
        start = float(ch.get("start_time") or 0)
        if i is None or i <= last_i or start <= last_t:
            continue
        out[i], last_i, last_t = start, i, start
    return out


def cross_hints(tracks, other_chapters):
    """``{track index: length}`` from the same album's other video, for tracks it names with an end time."""
    out = {}
    for ch in other_chapters or []:
        i = _match(tracks, ch.get("title"), out)
        end = ch.get("end_time")
        if i is not None and end:
            out[i] = float(end) - float(ch.get("start_time") or 0)
    return out


def parse_silences(text):
    """Middle time of every quiet gap in ffmpeg ``silencedetect`` output."""
    starts = re.findall(r"silence_start:\s*([\d.]+)", text or "")
    ends = re.findall(r"silence_end:\s*([\d.]+)", text or "")
    return [round((float(a) + float(b)) / 2, 3) for a, b in zip(starts, ends)]


def _estimates(duration, lengths, anchors):
    n = len(lengths)
    known = [x for x in lengths if x]
    fill = sum(known) / len(known) if known else 1.0
    size = [x or fill for x in lengths]
    marks = sorted({0, *(i for i in anchors if 0 <= i < n)})
    est = [0.0] * n
    for k, first in enumerate(marks):
        last = marks[k + 1] if k + 1 < len(marks) else n
        begin = anchors.get(first, 0.0) if first else anchors.get(0, 0.0)
        end = anchors[marks[k + 1]] if k + 1 < len(marks) else duration
        total, run = sum(size[first:last]), 0.0
        for i in range(first, last):
            est[i] = begin + (end - begin) * run / total
            run += size[i]
    return est


def plan_cuts(duration, lengths, anchors, silences, window=10.0):
    """One ``{start, source}`` per track. ``source`` is "anchor" (creator time / the first track),
    "gap" (snapped to a quiet gap within ``window`` s of the estimate) or "guess" (scaled estimate)."""
    anchors = {int(i): float(t) for i, t in (anchors or {}).items()}
    est = _estimates(float(duration), list(lengths), anchors)
    free, plan, prev = sorted(silences or []), [], None
    for i, guess in enumerate(est):
        if i == 0 or i in anchors:
            plan.append({"start": anchors.get(i, 0.0), "source": "anchor"})
            prev = plan[-1]["start"]
            continue
        limit = anchors.get(i + 1, est[i + 1]) if i + 1 < len(est) else float(duration)
        near = [s for s in free if abs(s - guess) <= window and prev + 1.0 < s < limit]
        if near:
            pick = min(near, key=lambda s: abs(s - guess))
            free.remove(pick)
            plan.append({"start": pick, "source": "gap"})
        else:
            plan.append({"start": guess, "source": "guess"})
        prev = plan[-1]["start"]
    return plan
