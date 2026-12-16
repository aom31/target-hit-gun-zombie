"""Generates the IPSC start signal, web/sounds/ipsc-start.mp3.

Silence, then the shot timer's long start beep at exactly START_BEEP_S. It is the only
sound of an IPSC start: every screen showing the game plays it through an <audio>
element (like countdown.mp3), timed so the beep lands when the hub starts the clock. An
<audio> element still plays where Web Audio is silent (iPhone silent switch, the Wi-Fi
sign-in window). The range commands show on screen as text.

The file in the repository is a recording with the commands spoken ("Shooter" 0.94 s,
"Are you ready" 2.48 s, "Stand by" 4.31 s, 1 s of silence between, start beep 6.178 s). Running this script
replaces it with a beep-only file. A new recording: keep the calls the same time before
the beep (RANGE_CALLS in web/app.js) and set IPSC_BEEP_AT_S to where its beep starts,
measured from the waveform. Requires ffmpeg on PATH.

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
START_BEEP_S = 6.178  # must equal IPSC_BEEP_AT_S in web/app.js
BEEP_S = 0.8
LENGTH_S = 7.0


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
