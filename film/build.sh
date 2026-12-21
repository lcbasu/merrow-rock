#!/bin/bash
# Whole film from the recordings in footage/calls/: word times -> edit -> sound -> picture.
# Heavy (whisper + frame rendering): run it on the render box, not a laptop.
#   ./build.sh                 # 1080p;  HEIGHT=2160 ./build.sh for 4K
set -euo pipefail
cd "$(dirname "$0")"
python3 tools/transcribe.py "${WHISPER_MODEL:-medium}"
node tools/cut.mjs
python3 tools/audio.py
node tools/render.mjs "${WORKERS:-$(($(nproc) - 1))}" "${HEIGHT:-1080}"
name=$(jq -r '.out // "film"' cuts.json)
thumb=$(jq -r '.thumb // 6' cuts.json)
ffmpeg -y -v error -ss "$thumb" -i "out/${name}-${HEIGHT:-1080}p.mp4" -frames:v 1 -vf scale=1280:720 -q:v 2 "out/${name}-thumb.jpg"
node tools/render.mjs gallery
echo BUILD-DONE
