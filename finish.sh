#!/usr/bin/env bash
# finish.sh — mux the rendered (video-only) clip with the song's audio.
#   ./finish.sh <slug> [video.mp4]        default video: out/<slug>.mp4
# Reads start/clip from jobs/<slug>/card.json, muxes with the song, writes out/<slug>-final.mp4
set -uo pipefail
cd "$(dirname "$0")"
SLUG="${1:?usage: finish.sh <slug> [video.mp4]}"
JOB="jobs/$SLUG"
VID="${2:-out/$SLUG.mp4}"
[ -s "$VID" ] || { echo "no video: $VID (render first: node render.mjs --job jobs/$SLUG --all --out $VID)"; exit 1; }
FFMPEG="${FFMPEG:-/usr/sbin/ffmpeg}"

SONG=$(python3 -c "import json;print(json.load(open('$JOB/card.json'))['song'])")
START=$(python3 -c "import json;c=json.load(open('$JOB/card.json'));print(float(c.get('start') or 0))")
CLIP=$(python3 - "$JOB/card.json" <<'PY'
import json,sys,subprocess
c=json.load(open(sys.argv[1]))
if c.get("clip"):
    print(float(c["clip"])); raise SystemExit
d=c.get("duration")
if not d:
    d=float(subprocess.check_output(['ffprobe','-v','error','-show_entries','format=duration','-of','default=nw=1:nk=1',c["song"]]).strip())
print(round(float(d)-float(c.get("start") or 0),3))
PY
)

OUT="out/${SLUG}-final.mp4"
echo "[finish] song=…$(basename "$SONG" | tail -c 40) start=${START}s clip=${CLIP}s"
"$FFMPEG" -v error -y -i "$VID" -ss "$START" -t "$CLIP" -i "$SONG" \
  -map 0:v:0 -map 1:a:0 -c:v copy -c:a aac -b:a 192k -shortest "$OUT" || { echo "mux failed"; exit 1; }
echo "[finish] -> $OUT"
"${FFPROBE:-/usr/sbin/ffprobe}" -v error -show_entries stream=codec_type,codec_name -show_entries format=duration,size -of default=nw=1 "$OUT"
