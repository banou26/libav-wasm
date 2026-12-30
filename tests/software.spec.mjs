import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { FIXTURE_DIR } from '../scripts/fixtures.mjs'
import { expect, test } from './test.mjs'

test.beforeEach(async ({ page }, info) => {
  await page.goto(info.project.name === 'no-jspi' ? '/?nojspi=1' : '/')
  await page.waitForFunction(() => window.harnessReady)
})

test('Hi10P drains reordered frames and appends the audio track alone to MSE', { tag: '@both' }, async ({ page }) => {
  const result = await page.evaluate(async () => {
    const r = await window.harness.software('hi10-aac.mkv')
    const source = new MediaSource()
    const audio = document.createElement('audio')
    audio.muted = true
    const url = URL.createObjectURL(source)
    try {
      const init = await r.init()
      const opened = new Promise(resolve => source.addEventListener('sourceopen', resolve, { once: true }))
      audio.src = url
      await opened
      const sb = source.addSourceBuffer(`audio/mp4; codecs="${init.info.output.audioMimeType}"`)
      sb.timestampOffset = init.timestampOffset
      const append = data => new Promise((resolve, reject) => {
        sb.addEventListener('updateend', resolve, { once: true })
        sb.addEventListener('error', () => reject(new Error('MSE rejected audio')), { once: true })
        sb.appendBuffer(data)
      })
      await append(init.data)
      const subtitles = []
      const chunks = []
      for (let i = 0; i < 20; ++i) {
        const chunk = await r.read()
        if (chunk.data.byteLength) await append(chunk.data)
        subtitles.push(...chunk.subtitles.map(s => s.content))
        chunks.push(chunk.pts)
        if (chunk.finished) break
      }
      const limit = await r.readVideo({ maxFrames: 8, untilMs: 300 })
      const times = []
      let first
      let finished = false
      for (let i = 0; i < 30 && !finished; ++i) {
        const batch = i === 0 ? limit : await r.readVideo({ maxFrames: 7 })
        finished = batch.finished
        if (batch.cancelled || batch.backpressure || batch.frames.length > 7) throw new Error('invalid batch')
        for (const { y, u, v, ...frame } of batch.frames) {
          if (!(y instanceof Uint8Array && u instanceof Uint8Array && v instanceof Uint8Array) ||
              new Set([y.buffer, u.buffer, v.buffer]).size !== 3 ||
              y.byteLength !== 318 * 238 * 2 || u.byteLength !== 159 * 119 * 2 || v.byteLength !== u.byteLength)
            throw new Error('incorrect plane ownership or size')
          const last = plane => new DataView(plane.buffer).getUint16(plane.length - 2, true)
          if (Math.abs(last(y) - (64 + 80 * Math.floor(times.length / 10))) > 3 ||
              Math.abs(last(u) - 384) > 3 || Math.abs(last(v) - 640) > 3) throw new Error('incorrect 10-bit pixels')
          first ??= frame
          times.push(Math.round(frame.ptsMs))
        }
      }
      return {
        finished, times, first, limited: limit.frames.length, repeat: await r.readVideo(),
        meta: init.videoInfo, output: init.info.output, hasAudio: init.hasAudio, subtitles, chunks,
        buffered: sb.buffered.end(0),
        hasVideoTrack: new TextDecoder().decode(init.data).includes('vide'),
      }
    } finally {
      audio.removeAttribute('src')
      audio.load()
      URL.revokeObjectURL(url)
      await r.destroy()
    }
  })
  expect(result.meta).toMatchObject({
    codec: 'h264', width: 318, height: 238, fps: 10, bitDepth: 10, chromaSubsampling: '420',
    sarNum: 4, sarDen: 3, colorMatrix: 'bt709', colorPrimaries: 'bt709', colorTransfer: 'bt709', colorRange: 'limited',
  })
  expect(result.first).toMatchObject({
    generation: 0, width: 318, height: 238, yStride: 636, uStride: 318, vStride: 318, bitDepth: 10,
    chromaSubsampling: '420', colorRange: 'limited', colorMatrix: 'bt709', colorPrimaries: 'bt709',
    colorTransfer: 'bt709', durationMs: 100,
  })
  expect(result.limited).toBe(3)
  expect(result.times).toEqual(Array.from({ length: 80 }, (_, i) => 100 * i))
  expect(result.finished).toBe(true)
  expect(result.repeat).toMatchObject({ finished: true, frames: [], cancelled: false, generation: 0 })
  expect(result.hasAudio).toBe(true)
  expect(result.hasVideoTrack).toBe(false)
  expect(result.output).toMatchObject({ mimeType: 'audio/mp4', audioMimeType: 'mp4a.40.2', videoMimeType: '' })
  expect(result.buffered).toBeGreaterThan(7.9)
  expect(result.chunks.length).toBeGreaterThan(5)
  expect(result.chunks[1]).toBeGreaterThan(result.chunks[0])
  expect(result.subtitles.join(' ')).toContain('first line')
})

for (const [name, codec, depth, chroma, count] of [
  ['hevc10-aac.mkv', 'hevc', 10, '420', 300],
  ['hevc-aac.mkv', 'hevc', 8, '420', 200],
  ['hevc-rext.mkv', 'hevc', 8, '444', 50],
  ['mpeg4-dual.mkv', 'mpeg4', 8, '420', 60],
  ['mpeg2-only.mkv', 'mpeg2video', 8, '422', 100],
  ['vp9-opus.webm', 'vp9', 8, '420', 200],
  ['libvpx-only.mkv', 'vp8', 8, '420', 10],
  ['flv-only.mkv', 'flv1', 8, '420', 10],
  ['h263-only.mkv', 'h263', 8, '420', 10],
  ['wmv1-only.mkv', 'wmv1', 8, '420', 10],
  ['wmv2-only.mkv', 'wmv2', 8, '420', 10],
  ['msmpeg4v2-only.mkv', 'msmpeg4v2', 8, '420', 10],
  ['msmpeg4-only.mkv', 'msmpeg4v3', 8, '420', 10],
  ['dv-pal.dv', 'dvvideo', 8, '420', 50],
  ['dv-ntsc.avi', 'dvvideo', 8, '422', 60],
]) {
  test(`${name} decodes through EOF with video driving the demuxer`, async ({ page }) => {
    const result = await page.evaluate(async name => {
      const r = await window.harness.software(name)
      try {
        const init = await r.init()
        let frames = 0, finished = false, last = -Infinity
        for (let i = 0; i < 100 && !finished; ++i) {
          const batch = await r.readVideo({ maxFrames: 9 })
          finished = batch.finished
          for (const f of batch.frames) {
            if (f.ptsMs <= last) throw new Error('out of order')
            last = f.ptsMs
            const b = f.bitDepth === 10 ? 2 : 1
            const cols = f.chromaSubsampling === '444' ? f.width : f.width / 2
            const rows = f.chromaSubsampling === '420' ? f.height / 2 : f.height
            if (f.bitDepth !== init.videoInfo.bitDepth || f.chromaSubsampling !== init.videoInfo.chromaSubsampling ||
                f.y.length !== f.width * f.height * b || f.u.length !== cols * rows * b || f.v.length !== f.u.length)
              throw new Error('invalid plane format')
            ++frames
          }
        }
        const audio = init.hasAudio ? window.harness.topBoxes((await r.read()).data) : []
        return { frames, finished, audio, video: init.videoInfo, hasAudio: init.hasAudio, bytes: init.data.byteLength }
      } finally { await r.destroy() }
    }, name)
    expect(result.video).toMatchObject({ codec, bitDepth: depth, chromaSubsampling: chroma })
    expect(result.frames).toBe(count)
    expect(result.finished).toBe(true)
    if (name.endsWith('-only.mkv')) expect(result).toMatchObject({ hasAudio: false, bytes: 0 })
    else expect(result.audio).toContain('moof')
  })
}

for (const name of ['avc8-motion.mkv', 'hi10-motion.mkv', 'hevc8-motion.mkv', 'hevc10-motion.mkv']) {
  test(`motion and filtering match every pixel of the native decoder (${name})`, { tag: '@both' }, async ({ page }) => {
    const { stdout } = await promisify(execFile)('ffmpeg', [
      '-v', 'error', '-cpuflags', '0', '-i', join(FIXTURE_DIR, name), '-map', '0:v', '-f', 'framehash', '-hash', 'sha256', '-',
    ])
    const expected = stdout.split('\n').filter(line => /^\d/.test(line)).map(line => line.split(', ').at(-1))
    expect(expected).toHaveLength(36)
    const { pictures } = await page.evaluate(name => window.harness.follow(name, {}), name)
    expect(pictures.map(({ sha256 }) => sha256)).toEqual(expected)
  })
}

test('older films, those of film editing and those without loss come out as ffmpeg decodes them', async ({ page }) => {
  const asTheyAre = ['rv10.rm', 'rv20.rm', 'ffv1.mkv', 'ffvhuff.avi', 'huffyuv.avi', 'magicyuv.avi', 'utvideo.avi', 'cfhd.mov', 'dnxhd.mov', 'prores.mov']
  const converted = [['svq1.mov', 'yuv420p'], ['cinepak.avi', 'yuv444p'], ['msvideo1.avi', 'yuv444p']]
  for (const [name, layout] of [...asTheyAre.map(name => [name]), ...converted]) {
    // in plain C, since the pictures of RealVideo depend on the processor
    const { stdout } = await promisify(execFile)('ffmpeg', ['-v', 'error', '-cpuflags', '0', '-i', join(FIXTURE_DIR, name), ...layout ? ['-pix_fmt', layout] : [], '-f', 'framehash', '-hash', 'sha256', '-'])
    const theirs = stdout.split('\n').filter(line => /^\d/.test(line)).map((line, i) => [i * 100, line.split(', ').at(-1)])
    const { pictures } = await page.evaluate(name => window.harness.follow(name, {}), name)
    expect(theirs.length, name).toBe(10)
    expect(pictures.map(({ ptsMs, sha256 }) => [ptsMs, sha256]), name).toEqual(theirs)
  }
})

test('a film that does not know its colours names none', async ({ page }) => {
  const said = await page.evaluate(async () => {
    const film = await window.harness.software('prores.mov')
    try {
      const { videoInfo } = await film.init()
      const { frames: [picture] } = await film.readVideo({ maxFrames: 1 })
      return [videoInfo, picture].map(({ colorMatrix, colorPrimaries, colorTransfer }) => [colorMatrix, colorPrimaries, colorTransfer].join())
    } finally { await film.destroy() }
  })
  // ProRes has the number that stands for RGB in other films
  expect(said).toEqual(Array(2).fill('unknown,unknown,unknown'))
})

test('a thumbnail probe identifies MPEG-4 Part 2 without opening a muxer', async ({ page }) => {
  const result = await page.evaluate(() => window.harness.probe('mpeg4-dual.mkv'))
  expect(result).toMatchObject({ videoMimeType: '', videoInfo: { codec: 'mpeg4', width: 320, height: 240 } })
})

// a red of 200, a green of 40 and a blue of 40, which swscale turns into BT.601 where they come from a palette
for (const [name, picture] of [
  ['rgb.mkv', { colorRange: 'full', colorMatrix: 'bt709', y: 74, u: 110, v: 208 }],
  ...['palette.avi', 'palette.mov'].map(name => [name, { colorRange: 'limited', colorMatrix: 'smpte170m', y: 91, u: 104, v: 198 }]),
]) {
  test(`a film in RGB keeps its colours in the layout that its pictures come in (${name})`, async ({ page }) => {
    expect(await page.evaluate(async name => {
      const film = await window.harness.software(name)
      try {
        await film.init()
        const { frames: [{ chromaSubsampling, colorRange, colorMatrix, y, u, v }] } = await film.readVideo({ maxFrames: 1 })
        return { chromaSubsampling, colorRange, colorMatrix, y: y[0], u: u[0], v: v[0] }
      } finally { await film.destroy() }
    }, name)).toEqual({ chromaSubsampling: '444', ...picture })
  })
}

test('planar RGB uses full-range BT.709 across the entire row, including the scalar tail', { tag: '@both' }, async ({ page }) => {
  const name = 'rgb-screen.mkv'
  const { stdout: rgb } = await promisify(execFile)('ffmpeg', [
    '-v', 'error', '-i', join(FIXTURE_DIR, name), '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-',
  ], { encoding: 'buffer' })
  const actual = await page.evaluate(async name => {
    const film = await window.harness.software(name)
    try {
      await film.init()
      const { frames: [f] } = await film.readVideo()
      return { width: f.width, height: f.height, y: [...f.y], u: [...f.u], v: [...f.v] }
    } finally { await film.destroy() }
  }, name)
  expect(actual.width).toBe(66)
  const pixels = actual.width * actual.height
  expect(rgb.length).toBe(pixels * 3)
  let worst = 0
  for (let i = 0; i < pixels; ++i) {
    const r = rgb[i * 3], g = rgb[i * 3 + 1], b = rgb[i * 3 + 2]
    const y = 0.2126 * r + 0.7152 * g + 0.0722 * b
    const u = Math.min(255, 128 + (b - y) / (2 * (1 - 0.0722)))
    const v = Math.min(255, 128 + (r - y) / (2 * (1 - 0.2126)))
    worst = Math.max(worst, Math.abs(actual.y[i] - y), Math.abs(actual.u[i] - u), Math.abs(actual.v[i] - v))
  }
  // Rounding to a byte costs up to 0.5 and the fixed-point coefficients less than 0.003.
  expect(worst).toBeLessThan(0.503)
})

test('a picture has none of the columns that the film cuts off at its left', async ({ page }) => {
  const picture = await page.evaluate(async () => {
    const film = await window.harness.software('hi10-cut.mkv')
    try {
      const { videoInfo } = await film.init()
      const { frames: [{ width, height, y }] } = await film.readVideo({ maxFrames: 1 })
      return { said: videoInfo.width, width, height, first: new Uint16Array(y.buffer, y.byteOffset, 1)[0] }
    } finally { await film.destroy() }
  })
  expect(picture).toEqual({ said: 294, width: 294, height: 240, first: expect.closeTo(64, -1) })
})

test('the pictures say when their shape changes', async ({ page }) => {
  const shapes = await page.evaluate(async () => {
    const film = await window.harness.software('two-shapes.ts')
    try {
      const { videoInfo } = await film.init()
      const shapes = [videoInfo]
      for (let finished = false; !finished;) {
        const batch = await film.readVideo({ maxFrames: 9 })
        shapes.push(...batch.frames)
        finished = batch.finished
      }
      return shapes.map(({ sarNum, sarDen }) => `${sarNum}:${sarDen}`).filter((shape, i, all) => shape !== all[i - 1])
    } finally { await film.destroy() }
  })
  expect(shapes).toEqual(['4:3', '1:1'])
})

for (const [name, targets, luma] of [
  ['hi10-aac.mkv', [6350, 2350], [544, 224]],
  ['h264-aac.ts', [12350, 4350], [125, 52]],
]) {
  test(`${name} seeks both ways on the content clock and discards queued frames`, async ({ page }) => {
    const samples = await page.evaluate(async ({ name, targets }) => {
      const r = await window.harness.software(name)
      try {
        await r.init()
        await Promise.all([r.read(), r.readVideo({ maxFrames: 6, untilMs: 150 })])
        const samples = []
        for (const ms of targets) {
          const seek = await r.seek(ms / 1000)
          const batch = await r.readVideo()
          const f = batch.frames[0]
          samples.push({
            pts: Math.round(f.ptsMs), gen: [seek.generation, batch.generation, f.generation],
            y: f.bitDepth === 10 ? new DataView(f.y.buffer).getUint16(0, true) : f.y[0],
            boxes: window.harness.topBoxes(seek.data),
          })
        }
        return samples
      } finally { await r.destroy() }
    }, { name, targets })
    samples.forEach(({ pts, gen, y, boxes }, i) => {
      expect(gen).toEqual([i + 1, i + 1, i + 1])
      expect(pts).toBe(targets[i] - 50)
      expect(Math.abs(y - luma[i])).toBeLessThanOrEqual(3)
      expect(boxes).toContain('moof')
      expect(boxes).not.toContain('moov')
    })
  })
}

test('an audio switch on seek rebuilds the AAC transcoder and advances video generation', async ({ page }) => {
  const sizes = await page.evaluate(async () => {
    const r = await window.harness.software('mpeg4-dual.mkv')
    try {
      const { audioStreams } = await r.init()
      const sizes = []
      for (const stream of [audioStreams[0], audioStreams[1], audioStreams[0]]) {
        await r.setAudioStreamIndex(stream.streamIndex)
        const chunk = await r.seek(2)
        const { frames: [frame] } = await r.readVideo()
        if (frame.generation !== sizes.length + 1 || Math.abs(frame.ptsMs - 2000) > 1) throw new Error('wrong position')
        sizes.push(chunk.data.byteLength)
      }
      return sizes
    } finally { await r.destroy() }
  })
  expect(sizes[0]).toBeGreaterThan(1000)
  expect(sizes[1]).toBeGreaterThan(sizes[0] * 1.5)
  expect(sizes[2]).toBe(sizes[0])
})

test('an audio switch asked for right after a seek waits for the next one', async ({ page }) => {
  const [during, after] = await page.evaluate(async () => {
    const r = await window.harness.software('mpeg4-dual.mkv')
    try {
      const { audioStreams } = await r.init()
      const seeking = r.seek(2)
      const switching = r.setAudioStreamIndex(audioStreams[1].streamIndex)
      const during = (await seeking).data.byteLength
      await switching
      return [during, (await r.seek(2)).data.byteLength]
    } finally { await r.destroy() }
  })
  expect(after).toBeGreaterThan(during * 1.5)
})

test('the sound of a film with heavy pictures stays most of a second ahead of them, and no picture is lost where their queue is full', async ({ page }) => {
  const { ahead, times, finished } = await page.evaluate(async () => {
    const film = await window.harness.software('raw-queue.nut')
    try {
      await film.init()
      const ahead = [], times = []
      let heard = 0, sound = {}, pictures = {}
      for (let i = 0; i < 40 && !pictures.finished; i++) {
        do {
          sound = await film.read()
          if (sound.data.byteLength) heard = sound.pts + sound.duration
        } while (!sound.finished && !sound.backpressure)
        if (!sound.finished) ahead.push(heard - (times.at(-1) ?? 0) / 1000)
        pictures = await film.readVideo({ maxFrames: 3 })
        times.push(...pictures.frames.map(({ ptsMs }) => ptsMs))
      }
      return { ahead, times, finished: [sound.finished, pictures.finished] }
    } finally { await film.destroy() }
  })
  expect(ahead.length).toBeGreaterThan(3)
  expect(Math.min(...ahead), ahead.join()).toBeGreaterThan(0.78)
  expect(times.map(Math.round)).toEqual(Array.from({ length: 48 }, (_, i) => Math.round(i * 1000 / 30)))
  expect(finished).toEqual([true, true])
})

test('seek and destroy cancel stalled input without reentering a suspended demuxer', { tag: '@both' }, async ({ page }) => {
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  page.on('console', msg => { if (/demux\.c|Assertion|Aborted/.test(msg.text())) errors.push(msg.text()) })
  const result = await page.evaluate(async () => {
    const bytes = await (await fetch('/media?name=mpeg4-dual.mkv')).arrayBuffer()
    let hold
    const r = await window.harness.software('mpeg4-dual.mkv', {
      bufferSize: 4096,
      read: async (offset, size) => {
        if (hold) { hold(); return new Promise(() => {}) }
        return bytes.slice(offset, offset + size)
      },
    })
    const stall = async video => {
      const held = new Promise(resolve => { hold = resolve })
      for (let i = 0; i < 100; ++i) {
        const pending = (video ? r.readVideo() : r.read()).then(() => null, err => err.message)
        if (await Promise.race([pending.then(() => false), held.then(() => true)])) {
          hold = null
          return { pending }
        }
      }
      throw new Error('never reached input')
    }
    try {
      await r.init()
      const video = await stall(true)
      await r.seek(2.1)
      const { frames: [f] } = await r.readVideo()
      const audio = await stall(false)
      const queued = r.readVideo().catch(err => err.message)
      await r.destroy()
      return [await video.pending, Math.round(f.ptsMs), await audio.pending, await queued]
    } finally { await r.destroy() }
  })
  expect(result).toEqual(['Cancelled', 2100, 'Cancelled', 'Cancelled'])
  expect(errors).toEqual([])
})

test('Theora decodes and Vorbis transcodes even with no passthrough codecs', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const r = await window.harness.software('theora-vorbis.ogv', { audioCodecs: [] })
    try {
      const init = await r.init()
      const { frames } = await r.readVideo()
      const audio = await r.read()
      return {
        codec: init.videoInfo.codec, width: frames[0].width,
        audio: init.info.output.audioMimeType, boxes: window.harness.topBoxes(audio.data),
      }
    } finally { await r.destroy() }
  })
  expect(result).toMatchObject({ codec: 'theora', width: 320, audio: 'mp4a.40.2' })
  expect(result.boxes).toContain('moof')
})

test('the worker transfers the packed index, planes and fragments and detaches them on send', { tag: '@both' }, async ({ page }) => {
  const transfers = []
  page.on('console', msg => {
    if (msg.text().startsWith('moved ')) transfers.push(msg.text())
  })
  const sizes = await page.evaluate(async () => {
    const entry = new URL(location.search ? '/no-jspi-worker.js' : '/build/worker.js', location)
    const workerUrl = URL.createObjectURL(new Blob([`
      for (const target of [globalThis, MessagePort.prototype]) {
        const post = target.postMessage
        target.postMessage = function (message, options) {
          const list = Array.isArray(options) ? options : options?.transfer ?? []
          const buffers = list.filter(x => x instanceof ArrayBuffer)
          const sizes = buffers.map(b => b.byteLength)
          post.apply(this, arguments)
          if (buffers.length && buffers.every(b => b.byteLength === 0))
            console.log('moved ' + sizes.sort((a, b) => a - b).join(','))
        }
      }
      await import('${entry}')
    `], { type: 'text/javascript' }))
    const r = await window.harness.software('hi10-aac.mkv', { workerUrl, publicPath: location.origin + '/build/' })
    try {
      const { data: header, indexes } = await r.init()
      if (!indexes.length) throw new Error('Expected keyframes to transfer')
      const { frames: [f] } = await r.readVideo()
      return [
        [header.byteLength, indexes.length * 3 * Float64Array.BYTES_PER_ELEMENT],
        [(await r.read()).data.byteLength],
        [f.y.byteLength, f.u.byteLength, f.v.byteLength],
      ].map(sizes => 'moved ' + sizes.sort((a, b) => a - b).join(','))
    } finally {
      await r.destroy()
      URL.revokeObjectURL(workerUrl)
    }
  })
  expect(transfers).toEqual(expect.arrayContaining(sizes))
})

test('delayed AC3 headers appear only on init and leave the first GOP available', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const r = await window.harness.software('h264-ac3.mkv', { audioCodecs: ['ac3'] })
    try {
      const init = await r.init()
      const first = await r.read()
      const batch = await r.readVideo()
      const sought = await r.seek(3.5)
      return {
        audio: init.info.output.audioMimeType, firstMs: batch.frames[0].ptsMs,
        boxes: [init, first, sought].map(chunk => window.harness.topBoxes(chunk.data)),
      }
    } finally { await r.destroy() }
  })
  expect(result.audio).toBe('ac-3')
  expect(result.firstMs).toBe(0)
  expect(result.boxes[0]).toEqual(['ftyp', 'moov'])
  for (const boxes of result.boxes.slice(1)) expect(boxes).toEqual(['moof', 'mdat'])
})

test('video-only playback seeks out of decoder EOF with no audio muxer', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const r = await window.harness.software('mpeg2-only.mkv')
    try {
      await r.init()
      const end = await r.readVideo({ maxFrames: 101 })
      const seek = await r.seek(1.25)
      const { frames: [f] } = await r.readVideo()
      return [end.finished, seek.data.byteLength, f.generation, Math.round(f.ptsMs)]
    } finally { await r.destroy() }
  })
  expect(result).toEqual([true, 0, 1, 1240])
})

test('a refused AAC layout uses the stereo transcoder through its final fragment', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const r = await window.harness.software('h264-aac51-pce.mkv', { audioCodecs: ['aac'] })
    try {
      const init = await r.init()
      let end = 0, finished = false
      for (let n = 0; n < 120 && !finished; ++n) {
        const chunk = await r.read()
        finished = chunk.finished
        if (chunk.duration) end = chunk.pts + chunk.duration
      }
      const header = new Uint8Array(init.data)
      const entry = header.findIndex((_, at) => String.fromCharCode(...header.subarray(at, at + 4)) === 'mp4a')
      const channels = new DataView(init.data).getUint16(entry + 20)
      return { end, duration: init.info.input.duration, finished, channels }
    } finally { await r.destroy() }
  })
  expect(result.finished).toBe(true)
  expect(result.channels).toBe(2)
  expect(Math.abs(result.end - result.duration)).toBeLessThan(0.05)
})

test('invalid requests leave the software playback cursor intact', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const r = await window.harness.software('hi10-aac.mkv')
    try {
      await r.init()
      const errors = []
      for (const request of [() => r.readVideo({ maxFrames: 0 }), () => r.readVideo({ fromMs: NaN }), () => r.readKeyframe(6)]) {
        try { await request() } catch (error) { errors.push(error.message) }
      }
      return { errors, pts: (await r.readVideo()).frames[0].ptsMs }
    } finally { await r.destroy() }
  })
  expect(result.errors[0]).toContain('Invalid video read limits')
  expect(result.errors[1]).toContain('Invalid video read limits')
  expect(result.errors[2]).toContain('makeThumbnailer')
  expect(result.pts).toBe(0)
})

// keyframes at 0 and 10 s, then three films with one every second
for (const name of ['h264-bframes-aac.mkv', 'hevc10-opengop-aac.mkv', 'mpeg2-only.mkv', 'real.rm']) {
  test(`a decoder too slow for the sound hands out whole pictures, in order and up to the last (${name})`, async ({ page }) => {
    const { whole, followed } = await page.evaluate(async name => ({
      whole: (await window.harness.follow(name, {})).pictures,
      followed: (await window.harness.follow(name, { from: 0, pass: 300, tick: 30 })).pictures,
    }), name)
    const bytes = new Map(whole.map(({ ptsMs, sha256 }) => [ptsMs, sha256]))
    expect(followed.length).toBeGreaterThan(3)
    expect(followed.length).toBeLessThan(whole.length / 2)
    for (const { ptsMs, sha256 } of followed) expect(sha256, `the picture at ${ptsMs} ms`).toBe(bytes.get(ptsMs))
    const times = followed.map(({ ptsMs }) => ptsMs)
    expect(times).toEqual(times.toSorted((a, b) => a - b))
    expect(times.at(-1)).toBe(whole.at(-1).ptsMs)
  })
}

test('the pictures of H.264 that is coded in fields are whole, for a slow decoder and after a seek', async ({ page }) => {
  const [whole, slow, paused, playing] = await page.evaluate(() => Promise.all([
    {}, { from: 0, pass: 120, tick: 9 }, { seek: 5, from: -1e9 }, { seek: 5, from: 5000, pass: 40, tick: 9 },
  ].map(async options => (await window.harness.follow('h264-fields.ts', options)).pictures)))
  const bytes = new Map(whole.map(({ ptsMs, sha256 }) => [ptsMs, sha256]))
  expect(new Set(bytes.values()).size).toBeGreaterThan(90)
  for (const [name, pictures] of Object.entries({ slow, paused, playing })) {
    expect(pictures.length, name).toBeGreaterThan(40)
    expect(pictures.filter(({ ptsMs, sha256 }) => bytes.get(ptsMs) !== sha256).map(({ ptsMs }) => ptsMs), name).toEqual([])
    const times = pictures.map(({ ptsMs }) => ptsMs)
    expect(times, name).toEqual([...new Set(times)].sort((a, b) => a - b))
  }
  expect(paused[0].ptsMs).toBe(5000)
})

test('a picture that only another temporal layer needs is not left out', async ({ page }) => {
  // the one before it is such a picture, and the sound has passed it
  const [whole, followed] = await page.evaluate(() => Promise.all([{}, { from: 2125, first: true }].map(async options =>
    (await window.harness.follow('hevc-layers.mkv', options)).pictures.find(({ ptsMs }) => ptsMs === 2125).sha256)))
  expect(followed).toBe(whole)
})

test('a decoder far behind the sound goes on from a keyframe, and a fast one decodes through', async ({ page }) => {
  const [passed, next, sought, ...through] = await page.evaluate(() => Promise.all([
    window.harness.follow('hevc10-opengop-aac.mkv', { from: 5200, tick: 50, first: true }),
    window.harness.follow('h264-bframes-aac.mkv', { from: 3000, pass: 100, tick: 50, first: true }),
    window.harness.follow('scenes.avi', { seek: 3.6, from: 3600, pass: 600, tick: 6, first: true }),
    window.harness.follow('h264-bframes-aac.mkv', { from: 3000, first: true }),
    window.harness.follow('no-frame-rate.webm', { from: 3000, tick: 3, first: true }),
  ].map(async run => (await run).pictures)))
  // the last keyframe before the sound, for which 120 packets of a call each were dropped
  expect(passed[0].ptsMs).toBe(5000)
  expect(passed[0].call).toBeLessThan(20)
  // the next one, since the sound is there before a decoder this slow
  expect(next.at(-1).ptsMs).toBe(10010)
  expect(next.at(-1).call).toBeLessThan(40)
  for (const pictures of through) expect(pictures.find(({ ptsMs }) => ptsMs >= 3000).ptsMs).toBeLessThan(3500)
  // on the way to the target of a jump as well, and none of those it had decoded there comes
  expect(sought[0].ptsMs).toBe(8200)
  // a picture says when others are missing before it
  expect([passed, next, sought, ...through].map(pictures => pictures.filter(({ afterGap }) => afterGap).map(({ ptsMs }) => ptsMs)))
    .toEqual([[5000], [10010], [8200], [], []])
})

test('a decoder that looks for a keyframe lets the sound be read in between', async ({ page }) => {
  // its only keyframe is the first, and it is read in 60 parts
  const { reads } = await page.evaluate(() =>
    window.harness.follow('h264-unneeded.mkv', { from: 0, pass: 100, tick: 50, bufferSize: 50_000 }))
  expect(reads).toBeLessThan(10)
})

test('a decoder that catches up with the sound hands out the pictures on its way', async ({ page }) => {
  const { pictures } = await page.evaluate(() => window.harness.follow('h264-bframes-aac.mkv', { from: 3000, tick: 5, first: true }))
  const times = pictures.map(({ ptsMs }) => ptsMs)
  // only pictures that no other one needs are missing between them
  expect(Math.max(...times.map((time, i) => time - (times[i - 1] ?? 0))), times.join()).toBeLessThan(200)
})

test('a decoder that is too slow does not wait for a keyframe without a time', async ({ page }) => {
  const { pictures } = await page.evaluate(async () => {
    const film = new Uint8Array(await (await fetch('/media?name=h264-aac.ts')).arrayBuffer())
    // the header of a picture in a transport stream may leave its time out: here that of every keyframe but the first does
    let keyframes = 0
    for (let at = 0; at < film.length; at += 188) {
      const header = at + 5 + film[at + 4]
      const starts = film[at + 1] & 0x40 && film[at + 3] & 0x20 && film[at + 4] && film[at + 5] & 0x40
      if (starts && film[header + 3] >> 4 === 0xe && keyframes++) film[header + 7] &= 0x3f
    }
    const read = async (offset, size) => film.slice(offset, offset + size).buffer
    return window.harness.follow('h264-aac.ts', { from: 4000, pass: 200, tick: 150, read })
  })
  const times = pictures.map(({ ptsMs }) => ptsMs)
  expect(Math.max(...times.map((time, i) => time - (times[i - 1] ?? 0))), times.join()).toBeLessThan(500)
})

test('a decoder seems no slower for sound that is refused while the queue of the pictures is full', async ({ page }) => {
  const { pictures } = await page.evaluate(() =>
    window.harness.follow('h264-many.mkv', { from: 2000, tick: 1.2, first: true, refused: 60 }))
  // it takes 0.6 ms for one of the film, so it is with the sound long before the next keyframe, at 10 s
  expect(pictures.find(({ ptsMs }) => ptsMs >= 2000).ptsMs).toBe(2000)
})

test('a decoder behind the sound leaves out the pictures no other one needs', async ({ page }) => {
  const { pictures } = await page.evaluate(() => window.harness.follow('h264-unneeded.mkv', { from: 4500, tick: 0.1, first: true }))
  // it decodes from the only keyframe, at 0, and has 24 pictures a second to pass
  expect(pictures.filter(({ ptsMs }) => ptsMs < 4400).length).toBeLessThan(20)
})

test('the first picture after a seek is the one that is on there, also when no other one needs it', async ({ page }) => {
  const first = await page.evaluate(() => Promise.all([
    // the time as a player may have worked it out, further by the smallest step there is, and no sound that has passed it
    ['h264-bframes-aac.mkv', { seek: 0.125 + 2 ** -55, from: -1e9 }],
    // a sound that is there too, and goes on
    ['h264-bframes-aac.mkv', { seek: 0.125, from: 125, tick: 0.3 }],
    // the next one comes 4 s later
    ['slides.mkv', { seek: 7.9, from: 7900 }],
    // more of them are due by the time that a decoder this slow gets there
    ['h264-unneeded.mkv', { seek: 2.987, from: 2987, pass: 200, tick: 1 }],
    // an AVI counts in pictures, and the next one is a keyframe
    ['divx3.avi', { seek: 4.07 }],
  ].map(async ([name, options]) => (await window.harness.follow(name, { ...options, first: true })).pictures[0].ptsMs)))
  expect(first).toEqual([125, 125, 4000, 2958, 4000])
})

test('a seek back hands out no picture that was decoded before it', async ({ page }) => {
  const times = await page.evaluate(() => Promise.all([
    // the decoder has the last picture ready, too
    ['hevc10-opengop-aac.mkv', 3.02, async r => { for (let time = 0; time < 9900;) time = (await r.readVideo({ maxFrames: 1 })).frames[0].ptsMs }],
    // it is on its way to 5 s, and the first picture of the film comes at 1.5 s
    ['cut-start.mp4', 0, async r => { await r.seek(5); await r.readVideo({ untilMs: 4500 }) }],
  ].map(async ([name, back, show]) => {
    const r = await window.harness.software(name)
    try {
      await r.init()
      await show(r)
      await r.seek(back)
      return (await r.readVideo({ maxFrames: 2 })).frames.map(({ ptsMs }) => Math.round(ptsMs))
    } finally { await r.destroy() }
  })))
  expect(times).toEqual([[3000, 3042], [1500, 1600]])
})

test('a jump to a picture that needs others shows the same, whatever was shown before', async ({ page }) => {
  const [first, again] = await page.evaluate(async () => {
    const bytes = new Uint8Array(await (await fetch('/media?name=msvideo1.avi')).arrayBuffer())
    // the index calls each of them a keyframe
    for (let at = new TextDecoder('latin1').decode(bytes).indexOf('idx1') + 12; at < bytes.length; at += 16) bytes[at] = 0x10
    const film = await window.harness.software('msvideo1.avi', { read: async (offset, size) => bytes.slice(offset, offset + size).buffer })
    const show = async () => {
      await film.seek(0.7)
      return (await film.readVideo({ maxFrames: 1 })).frames.map(({ ptsMs, y }) => [Math.round(ptsMs), y.join('')])
    }
    try {
      await film.init()
      const first = await show()
      while (!(await film.readVideo()).finished);
      return [first, await show()]
    } finally { await film.destroy() }
  })
  expect(first[0][0]).toBe(700)
  expect(again).toEqual(first)
})

test('a recording of VC-1 shows the same picture after a jump as when it plays, from its first keyframe on', async ({ page }) => {
  const { whole, first, cut } = await page.evaluate(async () => {
    const { pictures: whole } = await window.harness.follow('vc1.ts', {})
    // so little is read at once that each begins less than a second before its place
    const jump = async (seek) => (await window.harness.follow('vc1.ts', { seek, from: seek * 1000, first: true, bufferSize: 1024 })).pictures[0]
    return { whole, first: await Promise.all([0.55, 3.55, 9.55, 15.55, 19.55].map(jump)), cut: (await window.harness.follow('vc1-cut.ts', {})).pictures[0].ptsMs }
  })
  expect([whole[0].ptsMs, cut]).toEqual([0, 1000])
  expect(first.map(({ ptsMs, sha256 }) => [ptsMs, sha256])).toEqual([500, 3500, 9500, 15500, 19500].map((time) => [time, whole.find(({ ptsMs }) => ptsMs === time).sha256]))
})

for (const name of ['divx3.avi', 'xvid.avi', 'scenes.avi']) {
  test(`an AVI that lacks its index, as an unfinished download does, jumps like the whole film (${name})`, async ({ page }) => {
    const [whole, cut] = await page.evaluate(async name => {
      const bytes = await (await fetch(`/media?name=${name}`)).arrayBuffer()
      return Promise.all([undefined, new TextDecoder('latin1').decode(bytes).indexOf('idx1')].map(async end => {
        const film = await window.harness.software(name, { end })
        const jumps = []
        try {
          await film.init()
          for (const time of [3.9, 9, 7]) {
            const { pts } = await film.seek(time)
            const { frames: [{ ptsMs, y }] } = await film.readVideo({ maxFrames: 1 })
            jumps.push({ sound: Math.round(pts), ptsMs, y: y.join('') })
          }
        } finally { await film.destroy() }
        return { jumps, previews: (await window.harness.thumbnails(name, [9, 7], { end })).shots }
      }))
    }, name)
    expect(whole.jumps[1].sound).toBeGreaterThan(3)
    expect(cut).toEqual(whole)
  })
}

test('the pictures behind some that an AVI left out keep their times after a jump', async ({ page }) => {
  const [whole, after] = await page.evaluate(() => Promise.all([{ from: 3_200 }, { seek: 3.2 }].map(async options =>
    (await window.harness.follow('left-out.avi', { ...options, first: true })).pictures.map(({ ptsMs, sha256 }) => [ptsMs, sha256]))))
  expect(after[0]).toEqual(whole.find(([ptsMs]) => ptsMs === 3_200))
})

// the pictures of one are whole, and those of the other in slices
for (const [name, bytes] of [['real.rm', 2], ['rv20.rm', 10]]) {
  test(`a film of RealPlayer that was cut off within its last picture plays up to there (${name})`, async ({ page }) => {
    const [whole, cut] = await page.evaluate(async ([name, bytes]) => {
      const { length } = await (await fetch(`/size?name=${name}`)).json()
      return Promise.all([length, length - bytes].map(async end => (await window.harness.follow(name, { end })).pictures.map(({ ptsMs, sha256 }) => [ptsMs, sha256])))
    }, [name, bytes])
    expect(cut.length).toBeGreaterThan(8)
    expect(cut).toEqual(whole.slice(0, -1))
  })
}

test('a jump in a film of RealPlayer leads to its first picture, to its last and to any between them', async ({ page }) => {
  const [first, last] = await page.evaluate(() => Promise.all([0, 59.75].map(async seek => (await window.harness.follow('real.rm', { seek })).pictures.map(({ ptsMs }) => ptsMs))))
  expect(first).toEqual(Array.from({ length: 600 }, (_, i) => i * 100))
  expect(last).toEqual([59_700, 59_800, 59_900])

  // it depends on what lies there, so many
  const places = Array.from({ length: 85 }, (_, i) => 500 + i * 700)
  expect(await page.evaluate(async places => {
    const film = await window.harness.software('real.rm')
    const found = []
    try {
      await film.init()
      for (const place of places) {
        await film.seek(place / 1000 + 0.05)
        found.push(Math.round((await film.readVideo({ maxFrames: 1 })).frames[0].ptsMs))
      }
    } finally { await film.destroy() }
    return found
  }, places)).toEqual(places)
})

test('the sound of a film of RealPlayer keeps to its pictures, also after a jump', async ({ page }) => {
  const places = [22.2, 38.2, 0]
  const { whole, jumps } = await page.evaluate(places => window.harness.song('real.rm', places, { video: 'software' }), places)
  // it beeps every 0.9 s, which the film calls 0.5 % less, and a beep is loud after 26 ms
  const times = ({ beeps }) => beeps.map(([second, ms]) => second * 1000 + ms - 26)
  const late = sound => Math.max(...times(sound).map(ms => Math.abs(ms - Math.round(ms / (900 / 1.005)) * (900 / 1.005))))
  expect(whole.beeps.length).toBe(67)
  // 300 ms at the end if nothing were done about it
  expect(late(whole)).toBeLessThan(120)
  for (const [i, jump] of jumps.entries()) {
    expect(jump.start, `after a jump to ${places[i]} s`).toBeLessThanOrEqual(places[i])
    expect(times(jump)[0], `after a jump to ${places[i]} s`).toBeLessThan(places[i] * 1000 + 900)
    expect(late(jump), `after a jump to ${places[i]} s`).toBeLessThan(40)
  }
})

test('a film that refuses a jump to its start plays from its first picture, and does so again', async ({ page }) => {
  // a Flash film whose sound starts before its picture
  const runs = await page.evaluate(() => Promise.all([{}, { seek: 0 }].map(async options =>
    (await window.harness.follow('flash.flv', options)).pictures.map(({ ptsMs }) => ptsMs))))
  const times = Array.from({ length: 60 }, (_, i) => i * 100)
  expect(runs).toEqual([times, times])
})

// one names no frame rate, which makes it 25, and its first picture comes with the third, since it has B-frames
for (const [name, first, every] of [['raw.264', 0, 100], ['raw.hevc', 80, 40]]) {
  test(`a raw film plays at its pace and jumps, though it has no times (${name})`, async ({ page }) => {
    const runs = await page.evaluate(name => Promise.all([{}, { seek: 0 }, { seek: 1 }].map(async options =>
      (await window.harness.follow(name, options)).pictures.map(({ ptsMs }) => ptsMs))), name)
    const times = Array.from({ length: 30 }, (_, i) => first + i * every)
    expect(runs).toEqual([times, times, times.filter(time => time >= 1000)])
  })
}

test('a recording in WebM or Matroska that names no length has that of its last block, also where it breaks off', async ({ page }) => {
  const { recorded, pictures, crashed } = await page.evaluate(async () => {
    const lengthOf = async (...film) => {
      const remuxer = await window.harness.software(...film)
      try { return (await remuxer.init()).info.input.duration } finally { await remuxer.destroy() }
    }
    const whole = new Uint8Array(await (await fetch('/media?name=h264-aac.mkv')).arrayBuffer())
    // the length as an element that says nothing
    whole.set([0xec, 0x89], whole.findIndex((byte, i) => byte === 0x44 && whole[i + 1] === 0x89 && whole[i + 2] === 0x88))
    const end = whole.length >> 1
    const { pictures } = await window.harness.follow('recorded.webm', {})
    return {
      recorded: await lengthOf('recorded.webm'), pictures: [pictures.length, pictures.at(-1).ptsMs],
      crashed: await lengthOf('h264-aac.mkv', { end, read: async (offset, size) => whole.slice(offset, Math.min(end, offset + size)).buffer }),
    }
  })
  expect(recorded).toBeCloseTo(20, 2)
  expect(pictures).toEqual([200, 19_900])
  // of 60 s that are all alike
  expect(crashed).toBeCloseTo(30, 0)
})

test('a recording of which only the newest pieces are left has their length, and one whose end cannot be read names none', async ({ page }) => {
  const { newest, last, torn } = await page.evaluate(async () => {
    const lengthOf = async options => {
      const remuxer = await window.harness.software('recorded.webm', options)
      try { return (await remuxer.init()).info.input.duration } finally { await remuxer.destroy() }
    }
    const whole = new Uint8Array(await (await fetch('/media?name=recorded.webm')).arrayBuffer())
    const clusters = [...whole.keys()].filter(i => whole[i] === 0x1f && whole[i + 1] === 0x43 && whole[i + 2] === 0xb6 && whole[i + 3] === 0x75)
    // its times go on from where they were
    const left = new Uint8Array([...whole.subarray(0, clusters[0]), ...whole.subarray(clusters[clusters.length >> 1])])
    const options = { length: left.length, read: async (offset, size) => left.slice(offset, offset + size).buffer }
    const there = Math.floor(whole.length * 0.9)
    return {
      newest: await lengthOf(options), last: (await window.harness.follow('recorded.webm', options)).pictures.at(-1).ptsMs,
      torn: await lengthOf({ bufferSize: 65_536, read: async (offset, size) => {
        if (offset >= there) throw new Error('not there yet')
        return whole.slice(offset, Math.min(there, offset + size)).buffer
      } }),
    }
  })
  expect(last).toBeLessThan(15_000)
  expect(newest).toBeCloseTo(last / 1000 + 0.1, 1)
  expect(torn).toBe(0)
})

test('a read of pictures says how far it is into the film and into the file, from which follows the length of one that names none', async ({ page }) => {
  const { keyframe, reads, back } = await page.evaluate(async () => {
    const bytes = new Uint8Array(await (await fetch('/media?name=raw.264')).arrayBuffer())
    const film = await window.harness.software('raw.264')
    const read = async () => { const { pts, offset, finished } = await film.readVideo(); return { pts, offset, finished } }
    try {
      await film.init()
      const reads = [await read()]
      while (!reads.at(-1).finished) reads.push(await read())
      await film.seek(0)
      // the parameters come before each keyframe, and the second one is at 2 s
      return { keyframe: bytes.findLastIndex((byte, i) => byte === 0x67 && bytes[i - 1] === 1 && !bytes[i - 2] && !bytes[i - 3]), reads, back: await read() }
    } finally { await film.destroy() }
  })
  const { offset } = reads.find(({ pts }) => pts >= 2)
  expect(keyframe - offset).toBeGreaterThanOrEqual(3)
  expect(keyframe - offset).toBeLessThanOrEqual(4)
  expect(reads.at(-1).pts).toBeCloseTo(2.9, 3)
  expect(back.pts).toBeLessThan(1)
  expect(back.offset).toBeLessThan(offset)
})

test('a film whose picture no decoder here knows names its format', async ({ page }) => {
  const message = await page.evaluate(() => window.harness.follow('animation.mov', {}).then(() => 'no error at all', String))
  expect(message).toContain('No decodable video track: qtrle')
})

test('a film begins with its first picture, also after a jump and where others are stored before their time', async ({ page }) => {
  const first = await page.evaluate(() => Promise.all(['hevc-aac.ts', 'clock-again.ts', 'from-zero.ts'].flatMap(name => [undefined, 0].map(async seek =>
    (await window.harness.follow(name, { seek, first: true })).pictures[0].ptsMs))))
  expect(first).toEqual([0, 0, 0, 0, 0, 0])
})

test('a film that begins without a keyframe shows its first keyframe at the time it has', async ({ page }) => {
  const first = await page.evaluate(() => Promise.all(['cut-start.mp4', 'cut-start.avi'].flatMap(name => [undefined, 0, 1].map(async seek =>
    (await window.harness.follow(name, { seek, first: true })).pictures[0].ptsMs))))
  expect(first).toEqual(Array(6).fill(1_500))
})

test('a film in Matroska plays though it marks no keyframe or lies before its start, and jumps to where the first one can', async ({ page }) => {
  const [unmarked, early, jump] = await page.evaluate(() => Promise.all([
    ['unmarked.mkv', {}], ['before-start.mkv', {}], ['unmarked.mkv', { seek: 7 }],
  ].map(async film => (await window.harness.follow(...film)).pictures.map(({ ptsMs }) => ptsMs))))
  const times = Array.from({ length: 100 }, (_, i) => i * 100)
  expect(unmarked).toEqual(times)
  expect(early).toEqual(times)
  expect(jump).toEqual(times.slice(70))
})

test('a film that was trimmed without encoding begins where it was cut', async ({ page }) => {
  const [whole, trimmed] = await page.evaluate(() => Promise.all(['h264-bframes-aac.mkv', 'trimmed.mp4'].map(async name =>
    (await window.harness.follow(name, {})).pictures)))
  expect(trimmed.map(({ sha256 }) => sha256)).toEqual(whole.filter(({ ptsMs }) => ptsMs >= 9_000).map(({ sha256 }) => sha256))
  // FFmpeg 6 writes all of it 21 ms later than 9
  expect(trimmed[0].ptsMs).toBeLessThan(50)
})

test('the pictures of an OGM that stores B-frames come in order, each when the next one is decoded', async ({ page }) => {
  const { pictures } = await page.evaluate(() => window.harness.follow('film.ogm', {}))
  expect(pictures.map(({ ptsMs }) => ptsMs)).toEqual([100, 200, 300, 500, 600, 700, 800, 1000, 1100, 1200])
})

test('the last picture comes even when the sound goes on after it, also after a seek there', async ({ page }) => {
  const [end, sought, paused, plain] = await page.evaluate(() => Promise.all([
    { from: 60000 }, { from: 60000, seek: 19.99 }, { from: -1e9, seek: 19.99 }, { seek: 19.99 },
  ].map(async options => (await window.harness.follow('h264-bframes-aac.mkv', options)).pictures.map(({ ptsMs }) => ptsMs))))
  expect(end.at(-1)).toBe(19978)
  expect(sought).toEqual([19978])
  expect(paused).toEqual([19978])
  expect(plain).toEqual([19978])
})

test('a damaged film ends with its error for a decoder that follows the sound too', { tag: '@both' }, async ({ page }) => {
  const [plain, following] = await page.evaluate(async () => {
    const film = new Uint8Array(await (await fetch('/media?name=h264-aac.mp4')).arrayBuffer())
    // half a gigabyte for the 21st picture, in the table of their sizes
    const sizes = new TextDecoder('latin1').decode(film).indexOf('stsz') + 16
    new DataView(film.buffer).setUint32(sizes + 20 * 4, 2 ** 29)
    const read = async (offset, size) => film.slice(offset, offset + size).buffer
    return Promise.all([{}, { fromMs: 60_000 }].map(async limits => {
      const r = await window.harness.software('h264-aac.mp4', { read })
      try {
        await r.init()
        for (let call = 0; call < 100; call++) if ((await r.readVideo(limits)).finished) return 'finished'
        return 'goes on'
      } catch (error) { return error.message }
      finally { await r.destroy() }
    }))
  })
  expect(plain).toMatch(/memory/i)
  expect(following).toBe(plain)
})

test('a damaged picture is left out, and the film goes on after it', async ({ page }) => {
  const runs = await page.evaluate(() => Promise.all([{}, { from: 0, pass: 100 }].map(async options =>
    (await window.harness.follow('damaged.avi', options)).pictures.map(({ ptsMs }) => ptsMs))))
  const good = Array.from({ length: 420 }, (_, i) => i * 100).filter(ms => ms !== 2_000 && (ms < 4_500 || ms > 40_000))
  expect(runs).toEqual([good, good])
})

// a download has them where a piece is missing, and some recorders fill up a file with them
test('zeros in a transport stream cost no picture but those they fall into', async ({ page }) => {
  const runs = await page.evaluate(async () => {
    const film = async (name, zeros = 0) => new Uint8Array(await new Blob([await (await fetch(`/media?name=${name}`)).arrayBuffer(), new Uint8Array(zeros)]).arrayBuffer())
    const times = async (name, bytes) => (await window.harness.follow(name, {
      length: bytes.length, read: async (offset, size) => bytes.slice(offset, offset + size).buffer,
    })).pictures.map(({ ptsMs }) => ptsMs)
    const large = await film('large-pictures.ts')
    // in the first picture, behind what FFmpeg hands out before it has read the rest
    large.fill(0, 250_000, 370_000)
    return [await times('large-pictures.ts', large), await times('h264-aac.ts', await film('h264-aac.ts', 200_000))]
  })
  expect(runs).toEqual([10, 200].map(count => Array.from({ length: count }, (_, i) => i * 100)))
})

test('a film that cannot be decoded ends with its error', { tag: '@both' }, async ({ page }) => {
  const errors = await page.evaluate(() => Promise.all([['damaged.avi', { seek: 5 }], ['noise.avi', {}], ['noise.mkv', {}], ['av1-opus.webm', {}]].map(([name, options]) =>
    window.harness.follow(name, options).then(() => 'played', error => error.message))))
  // 350 damaged pictures before the first good one, no other than damaged ones, refused or not, and a codec that this build has no decoder for
  const damaged = expect.stringContaining('Invalid data')
  expect(errors).toEqual([damaged, damaged, damaged, expect.stringContaining('not implemented')])
})
