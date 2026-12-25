# Eight seconds of a real film in each format that our decoder plays, 1920x1080
set -euo pipefail
mkdir -p films; cd films
ffmpeg -v error -y -ss 372 -t 8 -i https://media.xiph.org/mango/tears_of_steel_1080p.webm -an -vf 'scale=2592:1080:flags=lanczos,crop=1920:1080,format=yuv420p10le' -c:v ffv1 source.mkv
make() { local name=$1; shift; ffmpeg -v error -y -i source.mkv "$@" "$name"; }
make hevc-10bit.mkv -c:v libx265 -preset medium -crf 20 -pix_fmt yuv420p10le -x265-params log-level=none
make hevc-10bit-heavy.mkv -c:v libx265 -preset medium -crf 14 -pix_fmt yuv420p10le -x265-params log-level=none
make hevc-8bit.mkv -c:v libx265 -preset medium -crf 20 -pix_fmt yuv420p -x265-params log-level=none
ls -la
