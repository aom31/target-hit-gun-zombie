"""Collects the built firmware into an OTA release folder for Firebase Hosting.

    FW_BUILD=123 python3 tools/make_ota.py _site/ota

Reads the PlatformIO build output (run `pio run -e hub_s3 -e node` and
`pio run -e hub_s3 -t buildfs` first, with the same FW_BUILD) and writes:

    manifest.json   build number, commit, and size + SHA-256 (+ MD5 for the node) of:
    hub-<build>.bin   hub firmware (ESP32-S3)
    web-<build>.bin   hub web UI LittleFS image, trailing free space trimmed
    node-<build>.bin  mannequin firmware (classic ESP32)

The hub reads manifest.json (see src/hub/ota_manager.cpp). File names carry the
build number so a cached old file can never be mistaken for a new one.
"""

import datetime
import hashlib
import json
import os
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SOURCES = {
    "hub": ROOT / ".pio/build/hub_s3/firmware.bin",
    "web": ROOT / ".pio/build/hub_s3/littlefs.bin",
    "node": ROOT / ".pio/build/node/firmware.bin",
}
WEB_PARTITION_BYTES = 0x200000  # partitions_hub_s3.csv, `spiffs`


def git(*args):
    return subprocess.run(["git", *args], cwd=ROOT, capture_output=True, text=True, check=True).stdout.strip()


def main():
    if len(sys.argv) != 2:
        raise SystemExit(__doc__)
    out = Path(sys.argv[1])
    build = int(os.environ["FW_BUILD"])
    out.mkdir(parents=True, exist_ok=True)

    manifest = {
        "build": build,
        "commit": git("rev-parse", "--short", "HEAD"),
        "message": git("log", "-1", "--pretty=%s")[:120],
        "date": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%d %H:%M UTC"),
    }
    for part, src in SOURCES.items():
        data = src.read_bytes()
        if part == "web":
            if len(data) != WEB_PARTITION_BYTES:
                raise SystemExit(f"web image is {len(data)} B, expected the {WEB_PARTITION_BYTES} B partition")
            # The hub erases the whole partition before writing, and erased flash
            # reads 0xFF, so the free space at the end need not be downloaded.
            data = data.rstrip(b"\xff")
        name = f"{part}-{build}.bin"
        (out / name).write_bytes(data)
        manifest[part] = {
            "url": name,
            "size": len(data),
            "sha256": hashlib.sha256(data).hexdigest(),
            "md5": hashlib.md5(data).hexdigest(),
        }
        print(f"  ota: {name} {len(data)} B")

    (out / "manifest.json").write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n")
    print(f"  ota: manifest.json build {build} ({manifest['commit']})")


if __name__ == "__main__":
    main()
