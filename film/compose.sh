#!/bin/bash
# Cut the film from script.json: live clips (with their call audio and a caption bar) and
# rendered scenes (silent), all normalised to 1920x1080 at 30 fps, then concatenated.
# Needs ffmpeg and jq. Optional: MUSIC=path/to/score.wav mixes a quiet bed under everything.
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p out/parts
: > out/parts/list.txt
n=0
jq -c '.edl[]' script.json | while read -r seg; do
  file=$(jq -r .file <<<"$seg"); secs=$(jq -r .secs <<<"$seg"); kind=$(jq -r .kind <<<"$seg")
  id=$(jq -r .id <<<"$seg")
  part="out/parts/$(printf %02d $n).mp4"; n=$((n+1))
  vf="scale=1920:1080:force_original_aspect_ratio=decrease,pad=1920:1080:(ow-iw)/2:(oh-ih)/2:color=0x0d1b2a,fps=30"
  if [ "$kind" = live ]; then
    if [ -f "out/cap-$id.png" ]; then   # caption bar rendered by render.mjs
      ffmpeg -nostdin -y -loglevel error -i "$file" -i "out/cap-$id.png" -t "$secs" -filter_complex "[0:v]$vf[v];[v][1:v]overlay=0:0" -c:v libx264 -crf 18 -pix_fmt yuv420p -c:a aac -ar 48000 -ac 2 "$part"
    else
      ffmpeg -nostdin -y -loglevel error -i "$file" -t "$secs" -vf "$vf" -c:v libx264 -crf 18 -pix_fmt yuv420p -c:a aac -ar 48000 -ac 2 "$part"
    fi
  else
    ffmpeg -nostdin -y -loglevel error -i "$file" -f lavfi -i anullsrc=r=48000:cl=stereo -t "$secs" -vf "$vf" -c:v libx264 -crf 18 -pix_fmt yuv420p -c:a aac -shortest "$part"
  fi
  echo "file '$(basename "$part")'" >> out/parts/list.txt
done
ffmpeg -nostdin -y -loglevel error -f concat -safe 0 -i out/parts/list.txt -c copy out/film-raw.mp4
if [ -n "${MUSIC:-}" ]; then
  ffmpeg -nostdin -y -loglevel error -i out/film-raw.mp4 -i "$MUSIC" -filter_complex "[1:a]volume=0.12[m];[0:a][m]amix=inputs=2:duration=first:normalize=0,loudnorm=I=-16:TP=-1.5[a]" -map 0:v -map "[a]" -c:v copy -c:a aac -b:a 192k out/merrow-rock-film.mp4
else
  ffmpeg -nostdin -y -loglevel error -i out/film-raw.mp4 -af loudnorm=I=-16:TP=-1.5 -c:v copy -c:a aac -b:a 192k out/merrow-rock-film.mp4
fi
ffprobe -v error -show_entries format=duration -of csv=p=0 out/merrow-rock-film.mp4 | awk '{printf "film: %.1f s (must be under 180)\n", $1}'
