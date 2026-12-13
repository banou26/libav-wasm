# BAN-87 single-thread video decode

Measured on banou-mac, 12-core Apple M6, 24 GiB, macOS, headless Google Chrome for Testing 159.0.8154.6 with `--mute-audio`. FFmpeg 7.1 with the repository patch, Emscripten 4.0.3 and the same `-Oz` final link for every profile. Native arm64 Emscripten was used for the comparison builds. The released WASM has no sequential decode entry point, so baseline FPS uses a rebuild with that configuration and the same instrumentation as the other rows.

| Profile | Inputs | FFmpeg optimization | SIMD | AV1 pixels |
| --- | --- | --- | --- | --- |
| baseline | 0.8.19 | small | no | no |
| clean | reduced | small | no | no |
| simd | reduced | small | yes | no |
| speed | reduced | speed | yes | no |
| av1 | reduced | speed | yes | dav1d 1.5.1 |
| compact | full | small | yes | no |
| compat | full | speed | yes | no |

The full set retains all 350 demuxers, 60 parsers and 223 audio and subtitle decoders from the original configuration. Reduced inputs cover the synthetic suite with 43 demuxers and 20 parsers. Both new sets retain 18 video decoders for probing, thumbnails and this experiment. Removing the other video decoders narrows thumbnail support outside the documented matrix. The production remux allowlist remains H.264, HEVC, VP9 and AV1. FFmpeg's native AV1 decoder alone does not provide software pixel output in this build.

## What was timed

[The generator](./scripts/decode-fixtures.sh) encodes five seconds of moving testsrc2 with seeded temporal noise at 24 fps, at 1280x720 and 1920x1080. All 12 clips were checked with ffprobe. The clips exercise motion and detail, but do not represent a distribution of film, animation or camera footage.

Each clip runs in its own worker. The worker loads the real module through its normal JSPI feature test. The fallback hides `WebAssembly.Suspending` before import. The benchmark demuxes into ref-counted packets once, warms the decoder with a complete pass, then replays the same packets for one timed pass per mode, including flush and drain. It requires 120 decoded frames per pass and checks the delivered frame and byte totals on the main thread. Frame delivery uses a MessagePort and transferable ArrayBuffers.

* **Decode** keeps the decoded frames in WASM.
* **YUV** also copies the three visible planes into tightly packed buffers and transfers them. Ten-bit samples keep their two-byte storage.
* **RGBA** instead converts at source size with cached swscale, copies the RGBA bytes and transfers them.

Timing starts in the worker and ends at receipt of the ordered end marker on the main thread. Separate passes can occasionally measure faster with a copy. Background work on the host, including compilation, and JIT or GC variation limit small comparisons. These rates exclude initial download, network reads, demux, audio work, GPU uploads, rendering and pacing. Sustained playback still needs verification on target devices.

## Phase 2 recommendation

Use **compact** by default. It reduces raw size by 35.9% for JSPI and 35.3% for Asyncify, and gzip by 32.8% and 33.0%. On this M6 all five non-AV1 codecs exceeded 48 fps at both resolutions with YUV delivery. The lowest rates were 50.3 fps on JSPI and 48.3 fps on Asyncify for 1080p Hi10P. RGBA reduced those rates to 37.1 and 37.9 fps. The full speed profile (compat) is useful for HEVC Main 10, where JSPI at 1080p went from 52.4 to 85.1 YUV fps. SIMD alone at the size setting did not produce a consistent win.

Keep the existing video decoders in the main WASM. They already support probing and thumbnails, and the measured sequential hook adds 2,674 gzip bytes for JSPI and 4,504 for Asyncify in compact. Keep dav1d optional and try browser AV1 first. The dav1d build added 556,017 raw and 214,860 gzip bytes on JSPI and 692,941 raw and 244,465 gzip bytes on Asyncify relative to speed. Its 1080p YUV rates were 126.4 and 127.6 fps. Confirm sustained playback on slower clients before enabling automatic fallback.

### Proposed interface

* Opt in with `makeRemuxer({ ...options, video: 'software' })`. Open one input, keep the original video stream clock, and let `init()` return an audio-only fMP4 init segment and video metadata. The software path must select decodable streams independently of the existing video MIME allowlist.
* Keep `read()` for audio and subtitle results. Queue compressed video packets in the same worker with a byte limit. Add `readVideo({ maxFrames, untilMs })` to pull a bounded batch in presentation order. Allow either reader to advance the demuxer and report backpressure when the other queue fills. Drain delayed frames at EOF.
* Return transferable Y, U and V buffers with strides, visible dimensions, sample depth, chroma subsampling, color range, matrix, primaries and transfer characteristics. Include `ptsMs`, `durationMs` and a seek generation. Derive PTS from the decoded frame's best effort timestamp on the content timeline. Apply the existing MSE timestamp offset only to the audio fragments.
* Use the audio element's `currentTime` for presentation. Upload 8-bit planes as R8 and 10-bit planes as R16UI in WebGL2, convert in the shader and drop late frames. On seek, invalidate queued frames, flush the decoder, seek to the preceding keyframe and decode forward. Keep decoded queues short. A 1080p 10-bit 4:2:0 frame occupies 6,220,800 bytes before GPU upload. Video-only files will need their own clock.

## Regression checks

With port 4599 free, `npm test` produced **117 passes, 15 skips, zero failures** on each of the original 0.8.19 binaries, reduced SIMD, compact and compat. Chrome ran 62 passing cases and the forced Asyncify project ran 55. The skips were six opt-in benchmarks, two large-file cases, three duplicate fallback checks and four duplicate toolchain checks. No assertions in the existing specs changed.

The original run exposed seven dangling links under `fixtures/local` and an HTTP header error on a missing file. Discovery now ignores missing targets. The server stats the file before sending success. For parity, all four successful runs included the same seven temporary local fixtures made from the existing H.264 source with ALAC, TTA, DTS, WMA v1 and WMA v2 audio in Matroska, plus FLV and ASF samples. The unavailable personal files were not tested. After removing the temporary samples and links, the final compact run passed 115 tests with 17 skips. Both optional local checks skipped because none of the original links resolved.

Both compact modules have unshared memory and no atomic instructions. Disassembly counted 6,746 SIMD instructions for JSPI and 6,760 for Asyncify. The final compact and compat links had no missing Asyncify removal names.

The compact archives were compiled with the native SDK. Linking those archives in the Docker SDK reproduced both binaries byte for byte. A separate Docker build of the full speed profile compiled FFmpeg from source and matched the native demuxer, parser and codec lists. Its JSPI binary measured 9,630,025 bytes (3,724,639 gzip) and Asyncify 11,885,317 bytes (4,396,420 gzip). The comparison tables use the native builds throughout.

## Binary sizes

Bytes measured with Node zlib at the default gzip level (6). The release row uses the original 0.8.19 artifacts. All other rows use local builds. The benchmark adds a separate embind class.

### Normal builds

| Profile | JSPI raw | JSPI gzip | Asyncify raw | Asyncify gzip |
| --- | ---: | ---: | ---: | ---: |
| baseline | 9,590,955 | 4,451,572 | 11,835,146 | 5,104,194 |
| clean | 4,215,748 | 1,858,866 | 5,250,957 | 2,162,355 |
| simd | 4,218,966 | 1,861,573 | 5,253,790 | 2,163,632 |
| speed | 7,154,731 | 2,441,020 | 8,721,087 | 2,920,880 |
| av1 | 7,710,748 | 2,655,880 | 9,414,028 | 3,165,345 |
| compact | 6,144,259 | 2,991,300 | 7,655,406 | 3,418,659 |
| compat | 9,630,726 | 3,724,846 | 11,886,020 | 4,396,482 |

### With the benchmark hook

| Profile | JSPI raw | JSPI gzip | Asyncify raw | Asyncify gzip |
| --- | ---: | ---: | ---: | ---: |
| baseline | 9,596,689 | 4,453,986 | 11,848,592 | 5,107,276 |
| clean | 4,220,337 | 1,860,879 | 5,263,190 | 2,166,203 |
| simd | 4,223,555 | 1,863,327 | 5,266,023 | 2,166,419 |
| speed | 7,159,320 | 2,444,691 | 8,733,254 | 2,924,800 |
| av1 | 7,715,331 | 2,657,379 | 9,426,236 | 3,168,487 |
| compact | 6,148,879 | 2,993,974 | 7,667,717 | 3,423,163 |
| compat | 9,635,311 | 3,728,832 | 11,898,295 | 4,399,930 |

## Throughput

Each cell gives **decode / YUV / RGBA** in frames per second. YUV and RGBA include delivery to the main thread. See [decode.csv](./decode.csv) for frame counts, elapsed times and unrounded rates. A blank cell means no software AV1 decoder was linked.

### JSPI with the release and reduced inputs

| Codec | Lines | baseline | clean | simd | speed |
| --- | ---: |  ---: | ---: | ---: | ---: |
| H.264 Hi10P | 720 | 203.5 / 199.5 / 115.5 | 202.6 / 183.2 / 110.4 | 182.7 / 184.4 / 120.7 | 217.8 / 207.3 / 132.2 |
| H.264 Hi10P | 1080 | 49.2 / 47.8 / 35.9 | 51.9 / 49.5 / 36.2 | 45.6 / 44.7 / 34.8 | 62.2 / 62.2 / 46.2 |
| HEVC Main | 720 | 178.8 / 174.5 / 144.4 | 162.8 / 166.1 / 147.2 | 163.5 / 156.7 / 137.7 | 285.6 / 299.9 / 245.7 |
| HEVC Main | 1080 | 76.0 / 71.1 / 65.4 | 64.9 / 64.5 / 55.9 | 62.5 / 64.6 / 56.7 | 105.7 / 107.9 / 78.5 |
| HEVC Main 10 | 720 | 183.3 / 171.3 / 117.1 | 152.7 / 147.3 / 99.2 | 156.2 / 154.0 / 98.8 | 292.7 / 261.8 / 161.9 |
| HEVC Main 10 | 1080 | 57.4 / 57.3 / 44.4 | 58.9 / 57.3 / 39.5 | 58.9 / 55.0 / 38.8 | 112.2 / 105.6 / 71.8 |
| MPEG-4 Part 2 | 720 | 911.2 / 836.2 / 511.5 | 752.4 / 694.8 / 399.5 | 926.6 / 878.5 / 545.2 | 861.4 / 721.6 / 430.9 |
| MPEG-4 Part 2 | 1080 | 440.9 / 393.3 / 230.8 | 346.5 / 312.0 / 191.7 | 408.6 / 355.6 / 191.1 | 380.5 / 350.8 / 207.3 |
| MPEG-2 | 720 | 684.9 / 577.2 / 420.2 | 543.2 / 508.9 / 343.2 | 558.7 / 509.1 / 354.0 | 575.3 / 560.2 / 344.2 |
| MPEG-2 | 1080 | 261.6 / 253.6 / 158.3 | 269.6 / 237.2 / 160.1 | 267.7 / 245.8 / 170.4 | 301.8 / 266.4 / 176.0 |

### JSPI with dav1d and full input coverage

| Codec | Lines | av1 | compact | compat |
| --- | ---: |  ---: | ---: | ---: |
| H.264 Hi10P | 720 | 180.7 / 180.3 / 100.4 | 219.8 / 208.1 / 123.4 | 160.4 / 168.9 / 102.8 |
| H.264 Hi10P | 1080 | 57.8 / 55.1 / 37.3 | 51.4 / 50.3 / 37.1 | 52.8 / 50.1 / 36.3 |
| HEVC Main | 720 | 266.3 / 267.8 / 201.2 | 218.1 / 215.9 / 188.3 | 230.4 / 224.8 / 179.1 |
| HEVC Main | 1080 | 101.6 / 107.4 / 90.7 | 81.8 / 80.5 / 65.8 | 103.2 / 90.2 / 75.0 |
| HEVC Main 10 | 720 | 240.1 / 216.4 / 118.9 | 163.0 / 166.5 / 118.1 | 237.7 / 209.9 / 127.8 |
| HEVC Main 10 | 1080 | 89.7 / 77.2 / 50.4 | 59.1 / 52.4 / 42.6 | 87.8 / 85.1 / 52.6 |
| MPEG-4 Part 2 | 720 | 733.5 / 682.6 / 363.0 | 805.4 / 742.1 / 411.9 | 756.6 / 573.6 / 372.0 |
| MPEG-4 Part 2 | 1080 | 305.3 / 296.4 / 164.5 | 417.1 / 376.8 / 226.9 | 313.6 / 303.1 / 182.7 |
| MPEG-2 | 720 | 517.5 / 478.3 / 316.2 | 661.5 / 565.2 / 389.4 | 620.2 / 537.4 / 338.9 |
| MPEG-2 | 1080 | 223.1 / 202.7 / 138.0 | 309.6 / 253.5 / 202.4 | 249.2 / 227.4 / 153.8 |
| AV1 Main | 720 | 245.5 / 233.3 / 186.0 |  |  |
| AV1 Main | 1080 | 135.7 / 126.4 / 97.7 |  |  |

### Asyncify with the release and reduced inputs

| Codec | Lines | baseline | clean | simd | speed |
| --- | ---: |  ---: | ---: | ---: | ---: |
| H.264 Hi10P | 720 | 185.3 / 169.7 / 113.8 | 178.0 / 167.5 / 105.0 | 180.8 / 173.2 / 108.8 | 173.5 / 169.6 / 93.4 |
| H.264 Hi10P | 1080 | 52.3 / 52.0 / 39.5 | 47.9 / 44.9 / 34.0 | 48.3 / 42.0 / 35.8 | 54.8 / 52.4 / 40.4 |
| HEVC Main | 720 | 227.3 / 216.2 / 189.3 | 170.7 / 159.9 / 139.6 | 181.4 / 167.4 / 152.5 | 268.2 / 241.1 / 193.1 |
| HEVC Main | 1080 | 81.3 / 83.2 / 74.2 | 62.7 / 63.8 / 55.3 | 62.8 / 73.1 / 60.4 | 105.1 / 102.7 / 86.7 |
| HEVC Main 10 | 720 | 173.2 / 182.1 / 130.1 | 165.0 / 154.4 / 94.8 | 202.3 / 171.6 / 93.9 | 221.6 / 203.4 / 150.2 |
| HEVC Main 10 | 1080 | 75.1 / 72.9 / 51.4 | 54.6 / 55.8 / 40.7 | 68.0 / 64.8 / 44.2 | 86.6 / 84.3 / 56.4 |
| MPEG-4 Part 2 | 720 | 801.1 / 660.4 / 448.1 | 720.7 / 661.5 / 413.1 | 689.3 / 680.7 / 390.4 | 615.7 / 551.7 / 324.4 |
| MPEG-4 Part 2 | 1080 | 293.1 / 288.7 / 199.1 | 318.9 / 289.6 / 184.9 | 334.3 / 298.1 / 180.2 | 297.9 / 267.1 / 164.7 |
| MPEG-2 | 720 | 528.2 / 483.5 / 357.9 | 535.5 / 489.6 / 336.3 | 521.7 / 485.8 / 343.2 | 482.3 / 477.7 / 306.7 |
| MPEG-2 | 1080 | 251.2 / 226.1 / 152.6 | 230.8 / 228.1 / 152.7 | 255.5 / 228.6 / 165.8 | 236.0 / 217.4 / 148.2 |

### Asyncify with dav1d and full input coverage

| Codec | Lines | av1 | compact | compat |
| --- | ---: |  ---: | ---: | ---: |
| H.264 Hi10P | 720 | 184.5 / 172.6 / 108.4 | 198.5 / 195.8 / 135.0 | 185.0 / 175.9 / 106.1 |
| H.264 Hi10P | 1080 | 51.8 / 52.1 / 34.6 | 50.1 / 48.3 / 37.9 | 47.2 / 45.1 / 35.4 |
| HEVC Main | 720 | 253.6 / 236.0 / 191.1 | 178.1 / 199.1 / 177.1 | 198.2 / 189.2 / 158.2 |
| HEVC Main | 1080 | 100.8 / 94.8 / 74.6 | 72.0 / 70.5 / 56.7 | 77.1 / 77.6 / 60.8 |
| HEVC Main 10 | 720 | 252.2 / 247.9 / 134.5 | 176.5 / 178.9 / 124.3 | 195.5 / 177.9 / 104.4 |
| HEVC Main 10 | 1080 | 92.0 / 86.9 / 57.0 | 69.6 / 67.0 / 47.4 | 75.9 / 70.2 / 44.4 |
| MPEG-4 Part 2 | 720 | 703.8 / 684.5 / 399.2 | 869.6 / 797.9 / 423.3 | 570.9 / 530.0 / 334.3 |
| MPEG-4 Part 2 | 1080 | 344.3 / 279.5 / 189.4 | 385.0 / 364.4 / 232.5 | 214.7 / 215.2 / 147.8 |
| MPEG-2 | 720 | 557.9 / 534.0 / 347.6 | 592.9 / 593.5 / 400.0 | 447.1 / 426.4 / 307.1 |
| MPEG-2 | 1080 | 221.6 / 221.0 / 156.3 | 287.8 / 237.1 / 170.0 | 223.1 / 195.5 / 138.1 |
| AV1 Main | 720 | 244.1 / 253.7 / 191.1 |  |  |
| AV1 Main | 1080 | 126.5 / 127.6 / 98.1 |  |  |

## Reproduce

Run in the repository root. Supply `LIBAV_CHROME_PATH` if Chrome is outside the normal installation path. The generator uses FFmpeg from PATH and writes disposable clips to `/tmp/libav-ban87-bench`. Keep other MKVs out of this directory. The driver starts the existing test server on an ephemeral loopback port and closes the browser and server on exit.

```sh
sh scripts/decode-fixtures.sh
docker compose build libav-wasm
docker compose run --rm libav-wasm make -B BENCH=1
npm run vite-build && npm run build-worker && npm run types && npm run copy-wasm
node scripts/decode-bench.mjs
```

To change profiles, add the appropriate build arguments to `docker compose build`. The default is compact. The default input set includes [the additional 0.8.19 components](./scripts/ffmpeg-inputs.flags). Use `--build-arg FULL_INPUTS=0` only for the reduced comparisons, `--build-arg SIMD=` for scalar, and `--build-arg SMALL=--enable-small` or `--build-arg SMALL=--disable-small` to select size or speed. Use `REPEATS=3` to rotate mode order and collect three samples. After a benchmark, `npm run build` restores the ordinary worker. Check port 4599 before `npm test`.

### Optional AV1 experiment

The AV1 measurements used dav1d 1.5.1 from VideoLAN (tar.xz SHA256 `401813f1f89fa8fd4295805aa5284d9aed9bc7fc1fdbe554af4292f64cbabe21`). This was a separate experiment outside the default Docker build. The stock Meson threads dependency adds pthread compile flags on wasm32. In a disposable source tree, replace `thread_dependency = dependency('threads')` with `thread_dependency = declare_dependency()` in dav1d's meson.build. Emscripten supplies the single-thread stubs. With the 4.0.3 SDK active, Meson, Ninja and pkg-config available, and PREFIX set to the FFmpeg installation prefix, run the following commands in that source tree.

```sh
meson setup out --prefix="$PREFIX" --libdir=lib --cross-file=package/crossfiles/wasm32.meson \
  --default-library=static -Dc_args=-msimd128 -Denable_asm=false -Denable_tools=false -Denable_tests=false
meson install -C out
export EM_PKG_CONFIG_PATH="$PREFIX/lib/pkgconfig"
```

Use the reduced speed configuration with `--enable-libdav1d --enable-decoder=libdav1d --pkg-config=pkg-config` **after** `--disable-everything`. The Makefile links the static archive when installed. Set `AV1=1` when running the driver. Confirm the output names `libdav1d` and that the memory declaration is unshared. The baseline used the original FFmpeg configuration from `28c640a` with its original Asyncify exclusions. The unused external encoder archive was omitted for that local relink.
