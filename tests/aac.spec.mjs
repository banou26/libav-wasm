import { expect, test } from './test.mjs'

test('AAC quantization matches FFmpeg on quiet and loud stereo noise and silence', { tag: '@both' }, async ({ page }, info) => {
  await page.goto('/')
  const hash = await page.evaluate(async workerUrl => {
    const { makeRemuxer } = await import('/build/index.js')
    // Exactly two seconds of 48 kHz stereo PCM, independent of the host encoder and its version.
    const size = 96_000 * 4
    const input = new ArrayBuffer(44 + size)
    const wav = new DataView(input)
    const tag = (offset, name) => new Uint8Array(input, offset, name.length).set(new TextEncoder().encode(name))
    tag(0, 'RIFF')
    wav.setUint32(4, 36 + size, true)
    tag(8, 'WAVEfmt ')
    wav.setUint32(16, 16, true)
    wav.setUint16(20, 1, true)
    wav.setUint16(22, 2, true)
    wav.setUint32(24, 48_000, true)
    wav.setUint32(28, 48_000 * 4, true)
    wav.setUint16(32, 4, true)
    wav.setUint16(34, 16, true)
    tag(36, 'data')
    wav.setUint32(40, size, true)
    let seed = 1
    for (let i = 0; i < size / 2; i++) {
      seed = Math.imul(1664525, seed) + 1013904223 | 0
      const sample = i < 48_000 ? 0 : seed >> (i < 96_000 ? 27 : 16)
      wav.setInt16(44 + i * 2, sample, true)
    }

    const film = await makeRemuxer({
      workerUrl, workerOptions: { type: 'module' }, publicPath: '/build/', video: 'none',
      length: input.byteLength, read: async (offset, size) => input.slice(offset, offset + size),
    })
    try {
      await film.init()
      const media = []
      for (let i = 0; i < 10; i++) {
        const { data, finished } = await film.read()
        const view = new DataView(data)
        for (let at = 0; at < data.byteLength;) {
          const length = view.getUint32(at)
          if (length < 8 || length > data.byteLength - at) throw new Error('Invalid MP4 box')
          if (view.getUint32(at + 4) === 0x6d646174) media.push(new Uint8Array(data, at + 8, length - 8)) // mdat
          at += length
        }
        if (finished) {
          const digest = await crypto.subtle.digest('SHA-256', await new Blob(media).arrayBuffer())
          return new Uint8Array(digest).toHex()
        }
      }
      throw new Error('Missing end of AAC stream')
    } finally { await film.destroy() }
  }, info.project.name === 'no-jspi' ? '/no-jspi-worker.js' : '/build/worker.js')
  // FFmpeg 9.1 with the upstream AAC retry fixes, before either SIMD search or scoring.
  expect(hash).toBe('ebabd6cc0fe22d9888864aba6af453f9de62338f90ae6609da4eff62b7684a11')
})
