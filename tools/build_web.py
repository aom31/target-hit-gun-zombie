"""PlatformIO pre-script: gzip web/ into data/www/ before the filesystem image is built.

Only runs for `buildfs` / `uploadfs`, so normal firmware builds stay fast. The
hub's static handler serves `index.html.gz` when `index.html` is requested.
"""

import gzip
import os
import shutil
import sys
from pathlib import Path

Import("env")  # noqa: F821  (provided by PlatformIO/SCons)

from SCons.Script import COMMAND_LINE_TARGETS  # noqa: E402

FS_TARGETS = {"buildfs", "uploadfs", "uploadfsota"}
WEB_FILES = {".html", ".css", ".js", ".svg", ".json", ".ico", ".webmanifest"}
BINARY_FILES = {".mp3", ".wav", ".ogg", ".m4a", ".woff2", ".png", ".jpg", ".webp"}  # already compressed: copied as-is
MAX_AUDIO_BYTES = 400 * 1024
SKIP = {"demo.js"}  # browser-only simulator, not needed on the hub


def build_web():
    project = Path(env.subst("$PROJECT_DIR"))  # noqa: F821
    src = project / "web"
    # The page learns how many hit sounds there are from hits.json (tools/hit_sounds.py).
    sys.path.insert(0, str(project / "tools"))
    import hit_sounds

    hit_sounds.update(src / "sounds" / "hits")
    out = project / "data" / "www"
    if out.exists():
        shutil.rmtree(out)
    out.mkdir(parents=True)

    total = 0
    for path in sorted(src.rglob("*")):
        if not path.is_file() or path.name in SKIP:
            continue
        rel = path.relative_to(src)
        if path.suffix.lower() in BINARY_FILES:
            size = path.stat().st_size
            if size > MAX_AUDIO_BYTES:
                raise SystemExit(f"web: {rel} is {size} B; keep binary assets under {MAX_AUDIO_BYTES} B (mono, 64-96 kbps)")
            target = out / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(path, target)
            total += size
            print(f"  web: {rel} -> {size} B (copied)")
            continue
        if path.suffix not in WEB_FILES:
            continue
        target = out / (str(rel) + ".gz")
        target.parent.mkdir(parents=True, exist_ok=True)
        # mtime=0 keeps the output byte-identical between builds.
        with path.open("rb") as fin, target.open("wb") as raw:
            with gzip.GzipFile(fileobj=raw, mode="wb", compresslevel=9, mtime=0) as fout:
                shutil.copyfileobj(fin, fout)
        total += target.stat().st_size
        print(f"  web: {rel} -> {target.stat().st_size} B")
    # The hub reads this to tell which web UI it holds (OTA compares it with the manifest).
    (out / "build.txt").write_text(os.environ.get("FW_BUILD", "1").strip() or "1")
    print(f"  web: {total} B total in data/www")
    check_fits(project, out)


def web_partition_bytes(project):
    """Size of the partition `uploadfs` writes: the last data/spiffs row of the table."""
    table = project / env.GetProjectOption("board_build.partitions")  # noqa: F821
    size = None
    for line in table.read_text().splitlines():
        cols = [c.strip() for c in line.split("#", 1)[0].split(",")]
        if len(cols) >= 5 and cols[1] == "data" and cols[2] == "spiffs":
            size = int(cols[4], 0)
    return size


def check_fits(project, out):
    # mklittlefs prints "File system is full" but PlatformIO still reports SUCCESS,
    # leaving a web UI with files missing. Estimate the LittleFS blocks and stop here instead.
    size = web_partition_bytes(project)
    if size is None:
        return
    block = 4096
    files = [p for p in out.rglob("*") if p.is_file()]
    dirs = [p for p in out.rglob("*") if p.is_dir()]
    used = sum(-(-(p.stat().st_size + 64) // block) for p in files)  # data blocks + CTZ pointers
    used += 2 * (len(dirs) + 2)  # metadata pairs: root, /www and each sub-folder
    used += 4  # superblock and wear-levelling slack
    print(f"  web: about {used * block} B of {size} B web partition used")
    if used * block > size:
        raise SystemExit(
            f"web: data/www needs about {used * block} B but the web partition is {size} B "
            f"({env['PIOENV']}). Shrink web/ (bgm.mp3 is the largest file) "  # noqa: F821
            f"or flash the S3 hub: pio run -e hub_s3 -t uploadfs"
        )


if FS_TARGETS.intersection(COMMAND_LINE_TARGETS):
    build_web()
