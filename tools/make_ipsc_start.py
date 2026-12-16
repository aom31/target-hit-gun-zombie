"""Generates the IPSC start signal, web/sounds/ipsc-start.mp3.

Silence, then the shot timer's long start beep at exactly START_BEEP_S. It is the only
sound of an IPSC start: every screen showing the game plays it through an <audio>
element (like countdown.mp3), timed so the beep lands when the hub starts the clock. An
<audio> element still plays where Web Audio is silent (iPhone silent switch, the Wi-Fi
sign-in window). The range commands show on screen as text.

To have the commands spoken, replace the file with a recording of the same layout:
"Shooter" at 0.5 s, "Are you ready" at 1.8 s, "Stand by" at 3.3 s, the start beep at
5.0 s (RANGE_CALLS and IPSC_BEEP_AT_S in web/app.js). Requires ffmpeg on PATH.

    python3 tools/make_ipsc_start.py
"""

import math
import shutil
import struct
import subprocess
import tempfile
import wave
from pathlib import Path

RATE = 22050
START_BEEP_S = 5.0  # IPSC_BEEP_AT_S in web/app.js
BEEP_S = 0.8
LENGTH_S = 6.0


def main():
    out = Path(__file__).resolve().parent.parent / "web" / "sounds" / "ipsc-start.mp3"
    out.parent.mkdir(parents=True, exist_ok=True)
    samples = [0.0] * int(LENGTH_S * RATE)
    start = int(START_BEEP_S * RATE)
    n = int(BEEP_S * RATE)
    fade = int(0.004 * RATE)
    for i in range(n):
        # A steady piezo tone: 2400 Hz with some third harmonic, flat (not a fading blip).
        env = min(1.0, i / fade, (n - i) / fade)
        s = math.sin(2 * math.pi * 2400 * i / RATE) + 0.3 * math.sin(6 * math.pi * 2400 * i / RATE)
        samples[start + i] = 0.62 * env * s

    with tempfile.TemporaryDirectory() as tmp:
        wav = Path(tmp) / "ipsc-start.wav"
        with wave.open(str(wav), "wb") as w:
            w.setnchannels(1)
            w.setsampwidth(2)
            w.setframerate(RATE)
            w.writeframes(b"".join(struct.pack("<h", int(max(-1, min(1, s)) * 32000)) for s in samples))
        if shutil.which("ffmpeg") is None:
            raise SystemExit("ffmpeg not found")
        subprocess.run(
            ["ffmpeg", "-y", "-loglevel", "error", "-i", str(wav), "-ac", "1", "-b:a", "64k", str(out)],
            check=True,
        )
    print(f"wrote {out} ({out.stat().st_size} bytes)")


if __name__ == "__main__":
    main()
