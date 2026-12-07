"""Vinyl releases are not downloadable music (fork v140).

A 7", 10" or 12" single (and its "A / B" side listing) is a record pressing. Deezer and Apple list them anyway,
each side as a "missing song", and nothing digital exists for most of them. Tagcast leaves them out."""

import re

# "vinyl", or 7 / 10 / 12 followed by a quote mark or "inch" (not "2012", not "Volume 12")
MARKERS = re.compile(r"(?i)\bvinyl\b|(?<![\d.])(?:7|10|12)\s?(?:[\"”″]|'')|(?<![\d.])(?:7|10|12)[\s-]?in(?:ch(?:es)?)?\b")
SIDES = re.compile(r"\S\s/\s\S")  # "Do You Believe / Tired Of Ballin": one record, two sides


# fork v141: more releases that are not the artist's own downloadable music
UNWANTED = re.compile(r"(?i)\bsampler\b|mash-?up|\bmega[\s-]?re?mix+\b|\bmega[\s-]?mix\b")
REMIXED = re.compile(r"(?i)\((?:[^()]*\s)?(?:remix|mix|edit)\)")  # "(South Bronx Remix)", "(PD/MD Edit)"


def is_vinyl(title, kind=""):
    """A vinyl marker in the title, an "A / B" title on a single or EP, a sampler or mashup, or a remixed single."""
    title = str(title or "")
    if MARKERS.search(title) or UNWANTED.search(title):
        return True
    if str(kind or "").lower() in ("single", "ep") and REMIXED.search(title):
        return True
    return str(kind or "").lower() in ("single", "ep") and bool(SIDES.search(title))


def unbang(title):
    """"Gangsta B!tch" -> "Gangsta Bitch": a "!" inside a word stands for an "i"."""
    return re.sub(r"(?<=[A-Za-z])!(?=[a-z])", "i", str(title or ""))
