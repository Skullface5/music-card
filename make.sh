#!/usr/bin/env bash
# make.sh — one-shot: render the video for a job, then mux audio.
#   ./make.sh <slug>
set -uo pipefail
cd "$(dirname "$0")"
SLUG="${1:?usage: make.sh <slug>}"
mkdir -p out
echo "[make] render $SLUG (nice/taskset to keep the box cool)"
nice -n 15 taskset -c 0 node render.mjs --job "jobs/$SLUG" --all --out "out/$SLUG.mp4" || { echo "render failed"; exit 1; }
./finish.sh "$SLUG"