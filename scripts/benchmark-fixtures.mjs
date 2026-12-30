// Separate from the test suite so it does not have to encode HD video or write hundreds of MB.
import { execFileSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { FIXTURE_DIR } from './fixtures.mjs'

const folder = join(FIXTURE_DIR, 'bench')
mkdirSync(folder, { recursive: true })
const film = (...args) => execFileSync('ffmpeg', [
  '-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-filter_threads', '3', ...args,
], { cwd: folder, stdio: 'inherit' })

film('-f', 'lavfi', '-i', 'color=c=black:size=32x32:r=24', '-frames:v', '50000',
  '-c:v', 'libx264', '-threads', '2', '-preset', 'ultrafast', '-g', '1', 'index.mp4')
film('-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30', '-f', 'lavfi', '-i', 'anoisesrc=color=pink:r=48000:seed=100',
  '-t', '36', '-c:a', 'aac', '-ac', '2', '-b:a', '192k', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '60', '-bf', '2',
  '-threads', '4', '-vf', 'noise=alls=4:allf=t', '-b:v', '18M', '-maxrate', '18M', '-bufsize', '20M', 'movie.mkv')
film('-i', 'movie.mkv', '-map', '0', '-c', 'copy', 'h264.ts')
film('-f', 'lavfi', '-i', 'anoisesrc=color=pink:r=48000:seed=12:duration=15',
  '-af', 'pan=5.1|FL=c0|FR=0.5*c0|FC=0.3*c0|LFE=0.4*c0|BL=0.2*c0|BR=0.6*c0', '-c:a', 'eac3', '-b:a', '640k', 'surround.mka')
for (const [name, codec, ...options] of [
  ['hi10.mkv', 'libx264'],
  ['hevc.mkv', 'libx265', '-x265-params', 'pools=3:frame-threads=2:log-level=error'],
]) {
  film('-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=24', '-vf', 'noise=alls=3:allf=t', '-frames:v', '72',
    '-c:v', codec, '-g', '24', '-threads', '3', ...options, '-preset', 'veryfast', '-crf', '21', '-pix_fmt', 'yuv420p10le', name)
}
film('-stream_loop', '11', '-i', 'hevc.mkv', '-i', 'movie.mkv', '-map', '0:v', '-map', '1:a', '-c', 'copy', '-shortest', 'hevc.ts')
