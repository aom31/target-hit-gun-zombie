"""Keeps web/sounds/hits/hits.json in step with the hit sound files next to it.

The phone/big-screen page reads hits.json to know how many hit sounds there are
(001.mp3, 002.mp3, ...) instead of asking for one more file than exists, which the
browser logged as a 404 every time sounds loaded.

    python3 tools/hit_sounds.py          # rewrite hits.json from the files (after adding sounds)
    python3 tools/hit_sounds.py --check  # exit 1 if hits.json is out of date (CI)

tools/build_web.py runs the same update before every web upload to the hub.
"""

import json
import sys
from pathlib import Path

HITS = Path(__file__).resolve().parent.parent / "web" / "sounds" / "hits"
MAX_TRACKS = 20  # HitSound.MAX_TRACKS in web/app.js


def count(folder=HITS):
    """Files numbered 001, 002, ... with no gap: the number before the first missing one."""
    n = 0
    while n < MAX_TRACKS and (folder / f"{n + 1:03d}.mp3").is_file():
        n += 1
    return n


def text(n):
    return json.dumps({"count": n}) + "\n"


def stale(folder=HITS):
    """None when hits.json matches the files, else what it should say."""
    want = text(count(folder))
    path = folder / "hits.json"
    have = path.read_text() if path.is_file() else None
    return None if have == want else want


def update(folder=HITS):
    """Rewrites hits.json if needed; returns the number of hit sounds."""
    want = stale(folder)
    if want is not None:
        (folder / "hits.json").write_text(want)
        print(f"  web: sounds/hits/hits.json updated: {want.strip()}")
    return count(folder)


if __name__ == "__main__":
    if "--check" in sys.argv[1:]:
        want = stale()
        if want is not None:
            sys.exit(f"web/sounds/hits/hits.json is out of date; run: python3 tools/hit_sounds.py  (should be {want.strip()})")
        print(f"hits.json ok: {count()} hit sounds")
    else:
        print(f"{update()} hit sounds")
