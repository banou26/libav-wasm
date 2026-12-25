# Eight seconds of a real film in each format that our decoder plays, 1920x1080
set -euo pipefail
mkdir -p films; cd films
ffmpeg -v error -y -ss 372 -t 8 -i https://media.xiph.org/mango/tears_of_steel_1080p.webm -an -vf 'scale=2592:1080:flags=lanczos,crop=1920:1080,format=yuv420p10le' -c:v ffv1 source.mkv
make() { local name=$1; shift; ffmpeg -v error -y -i source.mkv "$@" "$name"; }
make hevc-10bit.mkv -c:v libx265 -preset medium -crf 20 -pix_fmt yuv420p10le -x265-params log-level=none
make hevc-8bit.mkv -c:v libx265 -preset medium -crf 20 -pix_fmt yuv420p -x265-params log-level=none
make h264-10bit.mkv -c:v libx264 -preset medium -crf 18 -pix_fmt yuv420p10le
make h264-8bit.mkv -c:v libx264 -preset medium -crf 18 -pix_fmt yuv420p
make vp9.mkv -c:v libvpx-vp9 -deadline realtime -cpu-used 5 -row-mt 1 -crf 28 -b:v 0 -pix_fmt yuv420p
make mpeg4.avi -c:v mpeg4 -q:v 3 -bf 2 -pix_fmt yuv420p
make mpeg2.mkv -c:v mpeg2video -q:v 3 -bf 2 -pix_fmt yuv420p
make prores.mov -c:v prores_ks -profile:v 3 -pix_fmt yuv422p10le
make cineform.mov -c:v cfhd -pix_fmt yuv422p10le
make dnxhr.mov -c:v dnxhd -profile:v dnxhr_hq -pix_fmt yuv422p
make ffv1.mkv -c:v ffv1 -level 3 -slices 4 -pix_fmt yuv420p10le
ls -la
