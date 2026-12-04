"""PlatformIO pre-script: puts the OTA build number into the firmware.

CI exports FW_BUILD (a number that grows with every deploy of main); a build on a
Mac gets 1, older than any deploy, so a board flashed by hand is always offered
the latest published version.
"""

import os

Import("env")  # noqa: F821  (provided by PlatformIO/SCons)

build = os.environ.get("FW_BUILD", "1").strip() or "1"
if not build.isdigit() or int(build) < 1:
    raise SystemExit(f"FW_BUILD must be a positive number, got {build!r}")
env.Append(CPPDEFINES=[("FW_BUILD", build)])  # noqa: F821
