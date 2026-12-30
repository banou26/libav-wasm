import { expect, test } from './test.mjs'

for (const name of ['recording.mp4', 'h264-ac3.mkv']) {
  test(`each MP4 buffer stays complete across a seek and the trailer (${name})`, { tag: '@both' }, async ({ page }, info) => {
    await page.goto(info.project.name === 'no-jspi' ? '/?nojspi=1' : '/')
    const result = await page.evaluate(async name => {
      const film = await window.harness.software(name, { video: 'passthrough', audioCodecs: ['aac', 'ac3'] })
      const saved = new Map()
      const boxes = []
      const fragments = new Set()
      const offsets = []
      let position = 0
      let sought
      const keep = ({ data }) => {
        if (!(data instanceof ArrayBuffer) || saved.has(data)) throw new Error('Expected a fresh ArrayBuffer')
        saved.set(data, new Uint8Array(data).slice())
        const view = new DataView(data)
        const types = []
        for (let at = 0; at < data.byteLength;) {
          const size = view.getUint32(at)
          if (size <= 8 || at + size > data.byteLength) throw new Error(`Invalid box at ${at} in buffer ${saved.size}`)
          const type = String.fromCharCode(...new Uint8Array(data, at + 4, 4))
          types.push(type)
          // Reassemble ftyp + moov followed by the media from the seek onward.
          // A version 1 tfra entry has an eight-byte time, an eight-byte moof
          // offset and three one-byte numbers in this muxer.
          if (type === 'ftyp' || type === 'moov') position += size
          if (sought !== undefined) {
            if (type === 'moof') fragments.add(position)
            if (type === 'mfra') {
              for (let box = at + 8; box < at + size;) {
                const length = view.getUint32(box)
                if (length < 8 || box + length > at + size) throw new Error('Invalid mfra child')
                if (view.getUint32(box + 4) === 0x74667261) {
                  const count = view.getUint32(box + 20)
                  if (length !== 24 + 19 * count) throw new Error('Unexpected tfra layout')
                  for (let i = 0; i < count; i++) offsets.push(Number(view.getBigUint64(box + 32 + 19 * i)))
                }
                box += length
              }
            }
            position += size
          }
          at += size
        }
        boxes.push(types)
      }
      try {
        keep(await film.init())
        keep(await film.read())
        keep(await film.read())
        let chunk = await film.seek(18.5)
        sought = chunk.pts
        keep(chunk)
        for (let i = 0; i < 32 && !chunk.finished; i++) {
          chunk = await film.read()
          keep(chunk)
        }
        if (!chunk.finished) throw new Error('Did not reach EOF')
        const end = await film.read()
        if (!end.finished || end.data.byteLength) throw new Error('Expected an empty read after EOF')
      } finally { await film.destroy() }

      const changed = [...saved].findIndex(([data, copy]) =>
        data.byteLength !== copy.length || new Uint8Array(data).some((byte, i) => byte !== copy[i]))
      return { boxes, changed, sought, fragments: [...fragments], offsets }
    }, name)

    expect(result.changed).toBe(-1)
    expect(result.sought).toBeCloseTo(18, 1)
    expect(result.offsets.length).toBeGreaterThan(0)
    expect([...new Set(result.offsets)]).toEqual(result.fragments)
    // A delayed moov shares the first allocation with media. The trailer grows the last one.
    const media = ['moof', 'mdat']
    expect(result.boxes[0]).toEqual(name === 'h264-ac3.mkv' ? ['ftyp', 'moov', ...media] : ['ftyp', 'moov'])
    for (const boxes of result.boxes.slice(1, -1)) expect(boxes).toEqual(media)
    expect(result.boxes.at(-1)).toEqual([...media, 'mfra'])
  })
}

for (const codec of ['ac3', 'eac3']) {
  test(`seeking past the end of ${codec} still delivers the remaining video`, { tag: '@both' }, async ({ page }, info) => {
    await page.goto(info.project.name === 'no-jspi' ? '/?nojspi=1' : '/')
    const result = await page.evaluate(async codec => {
      const name = `short-${codec}.mkv`
      const settings = { audioCodecs: [codec] }
      const copied = await window.harness.timeline(name, { ...settings, target: 8, reads: 10 })
      const film = await window.harness.software(name, settings)
      try {
        const { info } = await film.init()
        const chunk = await film.seek(8)
        const times = []
        for (let i = 0; i < 8; i++) {
          const batch = await film.readVideo({ maxFrames: 8 })
          times.push(...batch.frames.map(f => f.ptsMs))
          if (batch.finished) break
        }
        return { video: copied.video, audio: copied.audio, times, ended: chunk.finished, codec: info.output.audioMimeType }
      } finally { await film.destroy() }
    }, codec)
    expect(result.codec).toBe(codec === 'ac3' ? 'ac-3' : 'ec-3')
    expect(result.ended).toBe(true)
    expect(result.audio).toEqual([])
    expect(result.video).toHaveLength(20)
    expect(result.times).toHaveLength(20)
    expect(result.times[0]).toBeCloseTo(8000, -1)
    expect(result.times.at(-1)).toBeCloseTo(9900, -1)
  })
}

test('the last MP4 fragment reserves the entire trailer on its first write', { tag: '@both' }, async ({ page }, info) => {
  await page.goto(info.project.name === 'no-jspi' ? '/?nojspi=1' : '/')
  const result = await page.evaluate(async () => {
    const entry = new URL(location.search ? '/no-jspi-worker.js' : '/build/worker.js', location)
    const workerUrl = URL.createObjectURL(new Blob([`
      const capacities = []
      const set = Uint8Array.prototype.set
      Uint8Array.prototype.set = function (bytes, offset) {
        // Each copy of a moof into a new output buffer, including growth at EOF.
        if (!offset && this.byteLength === this.buffer.byteLength && bytes.length >= 8 &&
            bytes[4] === 109 && bytes[5] === 111 && bytes[6] === 111 && bytes[7] === 102)
          capacities.push(this.byteLength)
        return set.call(this, bytes, offset)
      }
      await import('${entry}')
      self.addEventListener('message', ({ data }) => {
        if (data === 'capacities') self.postMessage({ capacities })
      })
    `], { type: 'text/javascript' }))
    const film = await window.harness.software('h264-aac.mkv', {
      video: 'passthrough', workerUrl, publicPath: location.origin + '/build/',
    })
    try {
      const { videoInfo } = await film.init()
      const sizes = []
      let chunk = await film.seek(videoInfo.duration - 6)
      for (let i = 0; i < 16; i++) {
        sizes.push(chunk.data.byteLength)
        if (chunk.finished) break
        chunk = await film.read()
      }
      if (!chunk.finished) throw new Error('Expected the trailer')
      const capacities = await new Promise(resolve => {
        film.worker.addEventListener('message', ({ data }) => { if (data?.capacities) resolve(data.capacities) })
        film.worker.postMessage('capacities')
      })
      return { sizes, capacities, last: window.harness.topBoxes(chunk.data) }
    } finally {
      await film.destroy()
      URL.revokeObjectURL(workerUrl)
    }
  })
  expect(result.last).toEqual(['moof', 'mdat', 'mfra'])
  expect(result.sizes.length).toBeGreaterThan(1)
  expect(result.capacities).toEqual(result.sizes)
})

for (const part of ['header', 'media']) {
  test(`a failed allocation cannot return a partial MP4 ${part}`, { tag: '@both' }, async ({ page }, info) => {
    await page.goto(info.project.name === 'no-jspi' ? '/?nojspi=1' : '/')
    const results = await page.evaluate(async part => {
      const entry = new URL(location.search ? '/no-jspi-worker.js' : '/build/worker.js', location)
      const workerUrl = URL.createObjectURL(new Blob([`
        await import('${entry}')
        self.addEventListener('message', ({ data }) => {
          if (data !== 'header' && data !== 'media') return
          const Original = Uint8Array
          self.Uint8Array = new Proxy(Original, {
            construct(target, args) {
              // Leave the first ftyp allocation alone. Fail the larger moov or mdat allocation.
              if (args.length === 1 && args[0] > (data === 'header' ? 512 : 65536)) {
                self.Uint8Array = Original
                throw new RangeError('allocation refused')
              }
              return Reflect.construct(target, args)
            }
          })
          self.postMessage('armed')
        })
      `], { type: 'text/javascript' }))
      const film = await window.harness.software('recording.mp4', { video: 'passthrough', workerUrl, publicPath: location.origin + '/build/' })
      try {
        if (part === 'media') await film.init()
        await new Promise(resolve => {
          film.worker.addEventListener('message', ({ data }) => { if (data === 'armed') resolve() })
          film.worker.postMessage(part)
        })
        if (part === 'header') return { first: await window.harness.failure(film.init()) }
        const first = await window.harness.failure(film.read())
        const next = await window.harness.failure(film.read())
        const { data } = await film.seek(0)
        return { first, next, size: data.byteLength }
      } finally {
        await film.destroy()
        URL.revokeObjectURL(workerUrl)
      }
    }, part)
    expect(results.first).toContain('Could not write MP4 fragment')
    if (part === 'media') {
      expect(results.next).toBe(results.first)
      expect(results.size).toBeGreaterThan(65536)
    }
  })
}
