#!/usr/bin/env bash
# prepare.sh — build a music-card job dir from a song file.
#   ./prepare.sh <slug> <songfile> "<Artist>" "<Title>" [score] [--label "..."] [--no-lrc]
# Creates jobs/<slug>/{assets/cover.jpg, assets/bg_blur.jpg, assets/<slug>.lrc, card.json}
set -uo pipefail
cd "$(dirname "$0")"

SLUG="${1:?usage: prepare.sh <slug> <song> \"<Artist>\" \"<Title>\" [score]}"
SONG="${2:?song file required}"
ARTIST="${3:?artist required}"
TITLE="${4:?title required}"
SCORE="${5:-}"
LABEL=""
NO_LRC=0
shift 4 || shift 3 || true
while [ $# -gt 0 ]; do
  case "$1" in
    --label) LABEL="$2"; shift 2;;
    --no-lrc) NO_LRC=1; shift;;
    --score) SCORE="$2"; shift 2;;
    *) shift;;
  esac
done
[ -n "$SCORE" ] || SCORE=""
FFMPEG="${FFMPEG:-/usr/sbin/ffmpeg}"

JOB="jobs/$SLUG"
mkdir -p "$JOB/assets"

if [ ! -f "$SONG" ]; then echo "song not found: $SONG" >&2; exit 1; fi

# --- cover art (first embedded image stream; else a flat accent card)
if "$FFMPEG" -v error -i "$SONG" -an -frames:v 1 -c:v copy "$JOB/assets/cover.jpg" -y 2>/dev/null && [ -s "$JOB/assets/cover.jpg" ]; then
  echo "[cover] extracted from song"
else
  echo "[cover] no embedded art — generating placeholder"
  "$FFMPEG" -v error -y -f lavfi -i "color=c=0x2a1518:s=1280x720:d=1" -frames:v 1 "$JOB/assets/cover.jpg"
fi

# --- blurred backdrop (fast: downscale -> blur -> upscale to 9:16)
"$FFMPEG" -v error -y -i "$JOB/assets/cover.jpg" \
  -vf "scale=-1:600,crop=340:600,boxblur=28:3,scale=1250:2200,eq=brightness=-0.16:saturation=1.22" \
  -q:v 3 "$JOB/assets/bg_blur.jpg"

# --- lyrics from LRCLIB (free, no key)
LRC_FILE=""
if [ "$NO_LRC" -eq 0 ]; then
  LRC_FILE="assets/$SLUG.lrc"
  enc() { python3 -c "import urllib.parse,sys; print(urllib.parse.quote(sys.argv[1]))" "$1"; }
  URL="https://lrclib.net/api/get?artist_name=$(enc "$ARTIST")&track_name=$(enc "$TITLE")"
  curl -sS --max-time 25 -A 'music-card/1.0 (https://github.com/Skullface5)' "$URL" -o "$JOB/assets/lrclib.json" || true
  python3 - "$JOB/assets/lrclib.json" "$JOB/$LRC_FILE" <<'PY'
import json,sys
try:
    d=json.load(open(sys.argv[1]))
except Exception:
    print("[lrc] no LRCLIB response"); sys.exit(0)
sl=d.get("syncedLyrics")
if not sl:
    print("[lrc] no synced lyrics returned (instrumental or missing)"); sys.exit(0)
open(sys.argv[2],"w").write(sl)
n=len([l for l in sl.split("\n") if l.strip()])
print(f"[lrc] {n} synced lines -> {sys.argv[2]}  (lrclib dur {d.get('duration')}s)")
PY
  [ -s "$JOB/$LRC_FILE" ] || LRC_FILE=""
fi

# --- card.json
SONG_ABS="$(readlink -f "$SONG")"
python3 - "$JOB/card.json" "$SONG_ABS" "$LRC_FILE" "$TITLE" "$ARTIST" "$SCORE" "$LABEL" <<'PY'
import json,sys
out,song,lrc,title,artist,score,label=sys.argv[1:8]
c={"song":song,"lrc":lrc or None,"cover":"assets/cover.jpg","bg":"assets/bg_blur.jpg",
   "title":title,"artist":artist,"label":label or "NOW PLAYING",
   "score": float(score) if score else None, "outOf":10,
   "accent":"#D23B2E","offset":0.0,"start":0,"w":1080,"h":1920,"fps":30,"duration":None}
json.dump(c,open(out,"w"),indent=2)
print("[job] wrote",out)
PY

echo "[done] job ready: $JOB"
ls -la "$JOB/assets"