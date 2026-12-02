#!/bin/zsh
# Builds the Debug iOS simulator app once and captures a JSON list of stories
# into <out>/<theme>/<slug>.png. Runs identically on a local Mac (using the
# checkout's own simulator via ios/scripts/sim.sh) or on a remote Mac build host
# (using SIM_NAME="Threadbear Stories" and DerivedData in a caller-chosen dir).
#
#   ios-sim-runner.sh <repo-root> <jobs.json> <out-dir> <bundle-id> [derived-data-dir]
set -euo pipefail

REPO_ROOT=$1
JOBS_JSON=$2
OUT_DIR=$3
BUNDLE_ID=$4
DD_ARG=${5:-}

mkdir -p "$OUT_DIR"
cd "$REPO_ROOT/ios"

if [[ -n "${SIM_NAME:-}" ]]; then
  SIM=$(xcrun simctl list devices available | grep -F "    $SIM_NAME (" | grep -oE "[0-9A-F-]{36}" | head -1 || true)
  if [[ -z "$SIM" ]]; then
    AVAILABLE=$(xcrun simctl list devices available)
    BASE=$(print -r -- "$AVAILABLE" | grep -E "iPhone [0-9]+ Pro Max \(" | sort -t' ' -k2 -rn | grep -oE "[0-9A-F-]{36}" | head -1 || true)
    [[ -z "$BASE" ]] && BASE=$(print -r -- "$AVAILABLE" | grep -E "iPhone [0-9]+" | grep -oE "[0-9A-F-]{36}" | head -1 || true)
    if [[ -z "$BASE" ]]; then
      echo "No iPhone simulator available to clone." >&2
      exit 1
    fi
    SIM=$(xcrun simctl clone "$BASE" "$SIM_NAME")
  fi
  WAS_BOOTED=0
  if xcrun simctl list devices booted | grep -qF "($SIM)"; then
    WAS_BOOTED=1
  else
    trap 'xcrun simctl shutdown "$SIM" 2>/dev/null || true' EXIT
  fi
else
  SIM=$(scripts/sim.sh)
  WAS_BOOTED=0
  if xcrun simctl list devices booted | grep -qF "($SIM)"; then
    WAS_BOOTED=1
  else
    trap 'xcrun simctl shutdown "$SIM" 2>/dev/null || true' EXIT
  fi
fi

if [[ -n "$DD_ARG" ]]; then
  DD="$DD_ARG"
  mkdir -p "$DD"
else
  DD=$(node scripts/private-dir.mjs "$HOME/Library/Caches/Threadbear/ios-builds/dd-$SIM") || exit 1
fi

BUILD_CMD=(xcodebuild -project Threadbear.xcodeproj -scheme Threadbear -configuration Debug -destination "id=$SIM" -derivedDataPath "$DD" build)
if [[ -x "$REPO_ROOT/scripts/one-build.sh" ]]; then
  if command -v taskpolicy >/dev/null 2>&1 && [[ -z "${TB_STORIES_REMOTE:-}" ]]; then
    "$REPO_ROOT/scripts/one-build.sh" taskpolicy -b "${BUILD_CMD[@]}" | grep -E " error:|BUILD (SUCCEEDED|FAILED)" || true
  else
    "$REPO_ROOT/scripts/one-build.sh" "${BUILD_CMD[@]}" | grep -E " error:|BUILD (SUCCEEDED|FAILED)" || true
  fi
else
  "${BUILD_CMD[@]}" | grep -E " error:|BUILD (SUCCEEDED|FAILED)" || true
fi

APP_PATH="$DD/Build/Products/Debug-iphonesimulator/Threadbear.app"
if [[ ! -d "$APP_PATH" ]]; then
  echo "Expected built simulator app at $APP_PATH" >&2
  exit 1
fi

if [[ "$WAS_BOOTED" -eq 0 ]]; then
  if [[ -n "${SIM_NAME:-}" ]]; then
    xcrun simctl boot "$SIM"
    xcrun simctl bootstatus "$SIM" -b >/dev/null
  else
    scripts/sim.sh boot >/dev/null
  fi
fi

xcrun simctl status_bar "$SIM" override --time 9:41 --batteryLevel 100 --batteryState charged --cellularBars 4
xcrun simctl uninstall "$SIM" "$BUNDLE_ID" 2>/dev/null || true
xcrun simctl install "$SIM" "$APP_PATH"

# Parse jobs.json via python3 (present on every macOS Xcode host) and drive simctl.
python3 - "$JOBS_JSON" "$OUT_DIR" "$SIM" "$BUNDLE_ID" <<'PY'
import json, os, struct, subprocess, sys, time, zlib

jobs_path, out_dir, sim, bundle_id = sys.argv[1:5]
with open(jobs_path, "r", encoding="utf-8") as f:
    jobs = json.load(f)

def is_blank_frame(png_path):
    """Detect solid-background iOS launch screens (only the status bar drawn)."""
    try:
        data = open(png_path, "rb").read()
        if data[:8] != b"\x89PNG\r\n\x1a\n":
            return True
        pos = 8
        width = height = 0
        color_type = 6
        idat = bytearray()
        while pos + 8 <= len(data):
            length, ctype = struct.unpack(">I4s", data[pos:pos+8])
            chunk = data[pos+8:pos+8+length]
            pos += 12 + length
            if ctype == b"IHDR":
                width, height, bit_depth, color_type = struct.unpack(">IIBB", chunk[:10])
                if bit_depth != 8:
                    return False
            elif ctype == b"IDAT":
                idat.extend(chunk)
            elif ctype == b"IEND":
                break
        bpp = {2: 3, 6: 4}.get(color_type)
        if not bpp or width == 0 or height == 0:
            return False
        raw = zlib.decompress(bytes(idat))
        stride = 1 + width * bpp
        # Inspect rows between 15% and 85% height (below status bar, above home indicator).
        y_start = int(height * 0.15)
        y_end = int(height * 0.85)
        step = max(1, (y_end - y_start) // 40)
        # Reconstruct only needed rows sequentially up to y_end (PNG filters depend on previous row).
        prev = bytearray(width * bpp)
        samples = []
        for y in range(y_end):
            row_start = y * stride
            ftype = raw[row_start]
            cur = bytearray(raw[row_start + 1 : row_start + stride])
            if ftype == 1:  # Sub
                for i in range(bpp, len(cur)):
                    cur[i] = (cur[i] + cur[i - bpp]) & 0xFF
            elif ftype == 2:  # Up
                for i in range(len(cur)):
                    cur[i] = (cur[i] + prev[i]) & 0xFF
            elif ftype == 3:  # Average
                for i in range(len(cur)):
                    left = cur[i - bpp] if i >= bpp else 0
                    cur[i] = (cur[i] + ((left + prev[i]) >> 1)) & 0xFF
            elif ftype == 4:  # Paeth
                for i in range(len(cur)):
                    a = cur[i - bpp] if i >= bpp else 0
                    b = prev[i]
                    c = prev[i - bpp] if i >= bpp else 0
                    p = a + b - c
                    pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
                    pr = a if (pa <= pb and pa <= pc) else (b if pb <= pc else c)
                    cur[i] = (cur[i] + pr) & 0xFF
            prev = cur
            if y >= y_start and (y - y_start) % step == 0:
                for x_frac in (0.15, 0.3, 0.5, 0.7, 0.85):
                    idx = int(width * x_frac) * bpp
                    samples.append((cur[idx], cur[idx + 1], cur[idx + 2]))
        if not samples:
            return False
        ref = samples[0]
        diff = sum(1 for px in samples if abs(px[0] - ref[0]) + abs(px[1] - ref[1]) + abs(px[2] - ref[2]) > 12)
        return diff < max(3, int(len(samples) * 0.02))
    except Exception:
        return False

last_theme = None
for job in jobs:
    theme = job["theme"]
    if theme != last_theme:
        subprocess.run(["xcrun", "simctl", "ui", sim, "appearance", theme], check=True)
        time.sleep(0.8)
        last_theme = theme

    dest = os.path.join(out_dir, theme, f"{job['slug']}.png")
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    args = [] if job.get("unpaired") else ["-ThreadbearFake"]
    args.extend(job.get("args", []))

    subprocess.run(["xcrun", "simctl", "terminate", sim, bundle_id], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    time.sleep(0.4)

    cmd = ["xcrun", "simctl", "launch", sim, bundle_id, *args]
    res = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    if res.returncode != 0:
        print(f"ERROR {job['storyId']} ({theme}): {res.stderr.strip()}", file=sys.stderr, flush=True)
        continue

    wait_s = float(job.get("waitSeconds", 4.0))
    time.sleep(wait_s)
    ok = False
    for attempt in range(5):
        shot = subprocess.run(["xcrun", "simctl", "io", sim, "screenshot", dest], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        if shot.returncode != 0:
            time.sleep(1.5)
            continue
        if not is_blank_frame(dest):
            ok = True
            break
        if attempt == 2:
            # Relaunch once if SpringBoard left the app stuck on its launch screen.
            subprocess.run(["xcrun", "simctl", "terminate", sim, bundle_id], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            time.sleep(0.4)
            subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            time.sleep(wait_s)
        else:
            time.sleep(2.0)

    if not ok and not os.path.exists(dest):
        print(f"ERROR {job['storyId']} ({theme}): screenshot failed", file=sys.stderr, flush=True)
        continue
    status = "OK" if ok else "WARN(blank)"
    print(f"{status} {theme} {job['storyId']} -> {dest}", flush=True)
PY
