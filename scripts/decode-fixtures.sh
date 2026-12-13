#!/bin/sh
set -eu
dir=${1:-/tmp/libav-ban87-bench}
mkdir -p "$dir"
for size in 1280x720 1920x1080; do
  encode() {
    name=$1
    shift
    ffmpeg -hide_banner -loglevel error -nostdin -y \
      -f lavfi -i "testsrc2=size=$size:rate=24:duration=5,noise=alls=7:allf=t+u:all_seed=87" \
      -an -g 48 "$@" "$dir/$name-${size#*x}.mkv"
  }
  encode hi10p -c:v libx264 -pix_fmt yuv420p10le -preset fast -crf 20
  encode hevc8 -c:v libx265 -pix_fmt yuv420p -preset fast -crf 22 -x265-params log-level=error
  encode hevc10 -c:v libx265 -pix_fmt yuv420p10le -preset fast -crf 22 -x265-params log-level=error
  encode mpeg4 -c:v mpeg4 -q:v 3 -bf 2
  encode mpeg2 -c:v mpeg2video -q:v 3 -bf 2
  encode av1 -c:v libsvtav1 -preset 9 -crf 28 -pix_fmt yuv420p
done
