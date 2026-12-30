# libav-wasm

Remuxes a video file into fragmented MP4 in the browser, a fragment at a time, from a `read(offset, size)`
you supply. Nothing is downloaded up front and nothing is written to disk, so it plays a file over HTTP
range requests, out of a torrent, or out of anything else that can answer for a byte range.

The library uses FFmpeg 9.1 compiled to WebAssembly with Emscripten. [src/test.ts](./src/test.ts) is a working player.

## What it accepts

The containers a film or music collection holds, among them mkv, mp4, mov, webm, avi, mpegts, flv, ogg, asf
and 3gp. The rarer ones are in [ffmpeg-inputs.flags](./scripts/ffmpeg-inputs.flags), with what is left out and why.
Playback depends on the **codecs** in the file.

| | passes through | re-encoded to aac | not playable |
| --- | --- | --- | --- |
| video | h264, hevc, vp9, av1 | | anything else |
| audio | aac, opus, flac | ac3, eac3, truehd, dts, mp3, vorbis, wma, pcm, … | codecs with no decoder |

This table describes the default passthrough mode. It rejects video outside the list at init, and video with B-frames
in AVI, OGM and raw files, which do not say when a picture is shown.
Software mode and thumbnails also decode MPEG-2, MPEG-4 Part 2, VP8, Theora, VC-1, WMV1/2/3,
DivX 3, DV, FLV, H.263, RealVideo, VP6, Sorenson, Cinepak, Indeo and Microsoft Video 1, then ProRes, DNxHD and CineForm
from film editing, and FFV1, HuffYUV, Ut Video, MagicYUV and Lagarith, which lose nothing. Neither mode re-encodes video.
See [Dockerfile](./Dockerfile) and [ffmpeg-inputs.flags](./scripts/ffmpeg-inputs.flags) for the video decoder list. Native
FFmpeg AV1 support here covers remuxing. Software AV1 pixels require a decoder such as libdav1d.

Timestamps are reported relative to the start of the content, so a format whose clock starts elsewhere
(mpegts) still lines up with a player's timeline. The fragments carry the same times plus 10 s, every track at its
own, at load and after every seek, with no edit list: the 10 s keeps a B-frame stream's first decode times and an
audio track's priming, which come before 0, from being negative, and `init()` hands back the `timestampOffset` that
takes it off again.

Raw H.264 and HEVC has no times and no index. Its pictures come at the rate that it names, or 25 a second,
`info.input.duration` is 0, and a seek or a preview reads on to a place that it has not been to. A recording of a
browser in WebM or Matroska often names no length either: for that `init()` reads the last 2 MB of the file.

A film that was cut off, as an unfinished download is, plays to its last whole picture in mp4, Matroska, WebM, MPEG-TS,
AVI, FLV, Ogg and RealMedia. In other formats (.vob, .mpg, .wmv, .nut, raw streams) the last picture can be an incomplete one.
Where sound is missing, for up to ten minutes, there is silence, so what comes after it keeps its time, also after a
seek into the gap. Where the picture breaks off as well, and both come back together more than three seconds later, as
between two recordings in one file, the gap stays empty, for the player to go over. Sound in AVI, and FLAC, AC-3, E-AC-3
and surround Opus that pass through, are left as they are. AAC whose layout or rate changes on the way, as in a TV
recording or with another track, is converted from there on to what the init segment says. A seek behind such a change
finds it in transport streams only, the one format that names it in every frame. `readVideo()` leaves out the pictures
that are too damaged to decode, and rejects when there are more than 300 of them before the first good one, or no good
one at all.

## Usage

```ts
import { makeRemuxer } from 'libav-wasm'

const remuxer = await makeRemuxer({
  // where libav.wasm AND libav-jspi.wasm are served from; the worker picks one at runtime
  publicPath: new URL('/dist/', new URL(import.meta.url).origin).toString(),
  workerUrl: new URL('../build/worker.js', import.meta.url).toString(),
  workerOptions: { type: 'module' },
  length: contentLength,
  read: (offset, size) =>
    fetch(VIDEO_URL, { headers: { Range: `bytes=${offset}-${offset + size - 1}` } })
      .then(res => res.arrayBuffer()),
})

// the mp4 init segment, plus every piece of metadata the file carries
const { data, info, indexes, subtitles, attachments, chapters, timestampOffset } = await remuxer.init()
const codecs = [info.output.videoMimeType, info.output.audioMimeType].filter(Boolean).join(',')
const mime = `video/mp4; codecs="${codecs}"`
// once, before the first append, and never again: every fragment, after any seek too, is written at its own time
sourceBuffer.timestampOffset = timestampOffset

// { data, pts, duration, offset, finished }: data appends straight to a SourceBuffer, offset is its place in the file
const chunk = await remuxer.read()

// rebuilds the muxer and starts again from the keyframe at or before this timestamp
const seeked = await remuxer.seek(90)

await remuxer.destroy()
```

`attachments` are the files that a Matroska film carries, such as the fonts of its subtitles, but for its covers. They usually stand in
front of the first picture and can be 40 MB, and `init()` waits for them. With `lateAttachments: true` it leaves them out and says in
`hasAttachments` whether there are any. `readAttachments()` then reads them beside the film. No seek ends that, only `destroy()` does.

`makeRemuxer()` and `makeThumbnailer()` reject when their worker cannot be loaded or fails while it starts. When it
fails later, the calls that wait for it reject, and so do all after them.

A call whose `read` fails rejects with `Cancelled`. Go on with `seek()`: a `read()` after it leaves out what was lost, and
can give the pictures behind it the wrong times.

### Software video

To choose a mode before opening the muxer, call `makeThumbnailer(options)`, inspect its
`init()` result and destroy it. An empty `videoMimeType` means no passthrough mapping.
Otherwise check the codec string with `MediaSource.isTypeSupported`. Both initializers report
`videoInfo` with the FFmpeg codec name, dimensions, bit depth, chroma, colour, fps,
sample aspect ratio, rotation and duration in seconds. For example, Hi10P reports `h264` and 10 bits.
`rotation` is how far the picture has to be turned clockwise to stand upright: 0, 90, 180 or 270 degrees.
The mp4 output carries the turn and the sample aspect ratio, and Chrome applies both. Safari leaves out the
turn, and Firefox takes the shape of H.264 from the stream alone. The pictures of `readVideo()` come as they
are stored.

A film below 1280 by 577 pixels that does not name its colours is BT.601 to every player. The mp4 output says so,
since Chrome takes it for BT.709 when it comes through MediaSource.

```ts
const session = await makeRemuxer({ ...options, video: 'software' })
const init = await session.init()
if (init.hasAudio) {
  const mime = `audio/mp4; codecs="${init.info.output.audioMimeType}"`
  const audio = mediaSource.addSourceBuffer(mime)
  audio.timestampOffset = init.timestampOffset
  audio.appendBuffer(init.data)
  // Wait for updateend before appending media from read().
}
const { frames, generation } = await session.readVideo({ maxFrames: 3, untilMs: 250 })
const afterSeek = await session.seek(90) // seconds in both modes
```

- `init()` rejects with `No decodable video track: ` and FFmpeg's name of the format when the module has no decoder
  for the picture, and without a name when there is no picture.
- With no audio, init data is empty and `readVideo()` can drive the whole file. Use `read()`
  for subtitle events even on silent files. Its `pts` and `duration` remain in seconds.
- Each reader can advance the same input. A reader queues compressed packets for the other
  (32 MiB or 16,384 packets per queue, and up to 128 MiB of pictures that last less than a
  second). On `backpressure: true`, consume the returned data, drain the other reader and
  retry. Each reader reports its own `finished` flag.
- `readVideo()` returns up to `maxFrames` frames (default 1) in presentation order, stopping
  before `untilMs` if supplied or after reaching 32 MiB of decoded pixels. An empty batch
  can mean the next frame is at the time limit.
  Plane strides are bytes. Each tightly packed Y, U and V array owns its buffer. Read 10-bit
  samples as little-endian unsigned 16-bit values. Frame metadata overrides the probe: a broadcast goes from
  4:3 to 16:9 and back, and its `sarNum` and `sarDen` with it.
- `pts` and `offset` say where the newest packet of the picture lies, in seconds and in bytes. A silent film that names
  no length, as browsers record a screen, is about `pts * length / offset` seconds long. With sound `read()` tells it.
- `fromMs` keeps the pictures with a sound that runs on by itself: pass the time it has reached with
  every call. A decoder that is behind leaves out the pictures no other one needs. When the picture of
  that time would still come more than 300 ms late, it goes on from a keyframe if that is sooner, which can
  be one after `fromMs`: the picture stands still until then. It looks for one in up to 128 MiB of packets.
  The first picture after that has `afterGap: true`. A player that is paused before it has to seek to get
  the ones in between. The pictures it decodes on its way to the sound come too, so draw the last one that is
  due. Such a call ends after about 40 ms of work, so on an empty batch ask again.
- `seek(seconds)` returns the first audio chunk and a new `generation`. Discard frames from older
  generations. The decoder prerolls from a keyframe. The first frame is the one that is on at the target,
  which can have come long before it.
  `setAudioStreamIndex(index)` takes effect on the next seek. A seek or `destroy()` rejects
  outstanding calls with `Cancelled`. Always await `destroy()` when done.

### Sound alone

`video: 'none'` drops the video and muxes the audio track alone, for a caller that only listens, such as a loudness
scan, and for songs. `init()`, `read()`, `seek()` and the subtitle events work as above, with the same times.

- Left out: the video track, `output.videoMimeType`, `readVideo()` and `readKeyframe()`.
- The video codec does not have to be playable, and only this mode opens a file without a picture. Without an audio
  track `init()` rejects.
- For a file without a picture `videoInfo` is undefined, and `indexes` and `videoExtradata` are empty. A cover counts as
  no picture. `info.input.duration` is the length, 0 when the file does not say it (raw TrueHD, Shorten).
- `seek()` uses a video keyframe when one is available. For audio-only files, converted sound starts
  with up to 50 ms or one AAC frame of lead-in, whichever is longer. Packet timestamps also include
  encoder delay. At 8 kHz the two together can put the first packet 256 ms before the target.
  Copied audio starts where the file can be entered, up to a few seconds earlier. For formats without
  an index (raw AAC, MP3, AC-3 and DTS, WavPack), FFmpeg reads forward to a new position.
- Fragments cover one second for the first 12 seconds after the start or a seek, then ten.
- The whole file is still read.

### `read` gives up the buffer it returns

The buffer `read` resolves with is **transferred** to the worker, not copied, so it is detached in your
code once you hand it over. Returning a fresh buffer per read is the normal shape and needs no thought: a
`fetch(...).arrayBuffer()`, a buffer transferred out of another worker, or a `slice` all qualify. Only a
consumer answering out of a cache it keeps has to do anything, and what it has to do is return a copy.

Copying the whole payload across the worker boundary on every read is not cheap: at the default 2.5 MB
buffer a session moves close to a gigabyte, and transferring instead measured 15% off a full remux
(2264.8 ms to 1918.3 ms, 382 reads, medians over 7 alternated rounds). Pass `transferReads: false` to go
back to copying.

Keep the source stable throughout a session. The worker keeps the first two blocks and can reuse up to
four more blocks (8 MiB total) from seeks and previews. A request that meets a cached range can be shorter
than `bufferSize`. Sequential playback does not prefetch extra ranges.

Handing back bytes you kept detaches them, and a detached buffer reads as zero bytes, which ffmpeg takes
for EOF: the file would truncate silently at that offset. The first time a read comes back empty before
the end of the file, the library says so on the console.

`makeThumbnailer` opens the same file with no muxer, no encoder and no stream map, for `readKeyframe(t)`
and `readLines(from, to)`. Use it rather than a remuxer: `readKeyframe` seeks backward on the input, which an
output muxer cannot follow, and a thumbnailer has no muxer to damage. The PNG is upright and in the shape the film
is shown in, as large as fits 355 by 200 pixels.

`readKeyframe(t)` finds the keyframe at or before any time. `indexes` of `init()` names the ones that the file itself
lists, which is none for a recording (`.ts`, `.m2ts`, `.mpg`), so ask for the times you want there. The list of an mp4
in fragments or of a Matroska without cues can end long before the film does.

`seek()` goes to a keyframe, so a subtitle line that began before it and is still on there is not among the lines
that follow. `readLines(from, to)` of a thumbnailer reads those that began in the seconds before.

### Which tracks to start with

`init()` lists the tracks, `audioStreams` and the `header` events of `subtitles`, each with its `language`, `title`
and `flags`: `default`, `forced`, `original`, `commentary`, `description` and `hearingImpaired`, as the file marks it.
`audioStreamIndex` says which sound plays: the track asked for, else the first one marked as default, else the first.

## Building

`npm run build` builds FFmpeg in Docker, links `src/main.cpp`, bundles the library and worker, and emits
types. Docker caches FFmpeg between C++ edits. Changes in [patches/](./patches) rebuild it on the next run.
The build targets `wasm32` with `-msimd128` so FFmpeg can use its WebAssembly HEVC routines.

The H.264 and HEVC probes read picture headers without reconstructing pixels. Playback and previews
open their own decoders. When remuxing, the MP4 writer holds large unchanged video packets by reference
until the fragment closes. It then copies the media into a transferable buffer owned by the caller.
The last fragment reserves space for the MP4 index so appending the trailer needs no second media copy.
Input ranges and returned fragments or video planes travel over a per-session message port.

### Two builds, one source

`make` emits **both** `libav.wasm` and `libav-jspi.wasm`, and the worker picks between them at runtime on
`typeof WebAssembly.Suspending === 'function'`. **Both files have to be reachable at `publicPath`**, since
the choice happens in the browser rather than at build time.

Both builds require WebAssembly SIMD and run on a single worker thread without shared memory.
JSPI lets the engine switch stacks. Asyncify instruments the read path for engines without JSPI.
Serve the page bundle, worker and Wasm from the same build. The worker transfers the keyframe index as
packed numbers and the page turns it into the usual array of `{ index, timestamp, pos }` objects.

The Chrome-only suite would exercise JSPI and nothing else, so `tests/no-jspi-worker.js` blanks the
constructor before the worker evaluates, and the tests tagged `@both` run a second time on the fallback.

## Tests

`docker compose run --build --rm libav-wasm make check-muxer` runs the Wasm muxer checks for
truncated video units and output failures between retained packets.

`npm test` runs a browser suite against fixtures it synthesizes with ffmpeg (and mkvmerge, for the files with
two chapter editions) on first run. Nothing is committed and nothing is anyone's content, so there is no
copyright question and no multi-megabyte blob in git history: what matters for a remuxer is a file's
structure, and every fixture exists because a real bug needed exactly that structure to show up.

Each fixture encodes its own timestamp in the frame's colour, so a decoded thumbnail can be checked back to
the second it came from. Without that the only available assertion is "some bytes came back", which is how
hevc thumbnails silently returned frame one for every timestamp.

Drop real files in `fixtures/local/` to widen coverage. That directory is gitignored, and those tests
assert only what has to hold for any file. `npm run test:large` adds a fixture over 4 GB for the byte
offset tests.

Real Chrome is used rather than Playwright's bundled Chromium, because codec support is a property of the
binary: Chromium reports hevc unsupported where Chrome supports it. Set `LIBAV_CHROME_PATH` if Chrome is
not on `PATH`.

## Performance checks

Save a reference `build/` before rebuilding the library. The two fixture commands generate the test films
and about 215 MB of additional benchmark inputs. Each comparison uses the same files for both builds.

```sh
npm run fixtures
node scripts/benchmark-fixtures.mjs
node scripts/benchmark.mjs --baseline ../reference/build
node scripts/benchmark.mjs --baseline ../reference/build --asyncify
```

Omit `--baseline` to measure just the current build. The runner checks the Wasm file Chrome actually requests
and compares output hashes in a separate warmup pass. It alternates the order of the builds, then reports
median milliseconds over five runs. Set `--runs 9` for more samples or `--buffer-size 4096` to stress short reads.

By default a hash difference stops the comparison. Across FFmpeg versions, MP4 headers, timestamp rounding
and encoded AAC can change. With `--baseline`, use `--compare-versions` to report `headerMatches` and
`mediaMatches` separately and still measure both builds. A different work count still stops the run.
Use the packet and decoded-frame tests to check playback when the bytes differ.

For MP4 with and without fragments, 8-bit H.264 and HEVC, RGB screen recordings and large packets,
generate the extended set (about 360 MB more) and select the cases to measure.

```sh
node scripts/benchmark-fixtures.mjs --extended
node scripts/benchmark.mjs init:dense-index.mp4 remux:bench/movie.mp4 video:bench/avc8.mkv audio:bench/pcm.wav
node scripts/benchmark.mjs seek:bench/fragmented.mp4 video:bench/hevc8.mkv video:bench/rgb.mkv remux:bench/big.mkv
```

- `init` measures the call to `init()` after worker startup. `work` measures the subsequent operations.
- `reads` and `bytes` count requests to the in-memory source, including initialization. This includes the
  cost of slicing and transferring input without adding network latency.
- `count` is the number of index entries, fragments, seeks, frames or previews for that case. `output` is
  the number of bytes returned by those operations, excluding initialization.

To select cases, pass `mode:filename` pairs relative to `fixtures/`, for example
`node scripts/benchmark.mjs remux:recording.mp4 seek:far-keyframes.m2ts video:hi10-aac.mkv`.
The other modes are `init`, `audio`, `preview` and `cpu-preview`. The last disables WebCodecs to measure
software decoding and colour conversion through PNG delivery.

## Intellisense

For C++ autocompletion, clone into the repo root:
`git clone https://github.com/FFmpeg/FFmpeg` and `git clone https://github.com/emscripten-core/emscripten`

## Ideas

- `sourceBuffer.timestampOffset` with always-increasing timestamps, to avoid re-initialising on a backwards seek
- video transcoding, the only thing that would make mpeg2, mpeg4 part 2 and theora playable
- audio codec reference: https://cconcolato.github.io/media-mime-support/#audio_codecs
- `getIndexes()` on the remuxer, re-running the same keyframe walk `init` does, so the index can grow
  as `read()` demuxes. `indexes` is the container's declared index rather than a scan, so a file with
  no Cues comes back with its first keyframe alone and no way to tell that apart from a film that has only one. Measured
  on three 38MB matroska files differing only in Cues placement: at the front, 20 entries; at the end,
  the same 20 at the cost of one read at the tail; with no Cues at all, 1. The C++ already has the
  walk in `init` and `initThumbnail`, so the plumbing is small. **Not planned**, on two findings since:
  `seek()` calls `destroy_input()`, so every accumulated entry is discarded on each seek and rebuilt
  from Cues alone; and `Index.index` is the loop counter over the full AVIndexEntry array rather than a
  keyframe ordinal, which matroska inserts into in timestamp order, so it shifts between calls.

<!-- https://www.ffmpeg.org/doxygen/trunk/remuxing_8c-example.html -->
<!-- https://github.com/leandromoreira/ffmpeg-libav-tutorial -->
