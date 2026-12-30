import { expect, test } from './test.mjs'

test('a recording opens from its ends even when fragment signatures span one-byte reads', { tag: '@both' }, async ({ page }, info) => {
  await page.goto(info.project.name === 'no-jspi' ? '/?nojspi=1' : '/')
  const result = await page.evaluate(async () => {
    const name = 'recording.mp4'
    const bytes = await (await fetch('/media?name=' + name)).arrayBuffer()
    const view = new DataView(bytes)
    const tail = bytes.byteLength - 2 ** 20
    const heads = []
    for (let at = 0; at + 16 <= bytes.byteLength;) {
      const size = view.getUint32(at)
      if (size < 8) break
      if (at >= tail && view.getUint32(at + 4) === 0x6d6f6f66) heads.push(at + 4) // moof
      at += size
    }
    let short = 0, middle = false
    const film = await window.harness.software(name, {
      video: 'passthrough', bufferSize: 16_384,
      read: async (offset, size) => {
        if (offset > bytes.byteLength / 3 && offset < bytes.byteLength * 2 / 3) middle = true
        // Stop at each moof in the last MiB and split its type, mfhd size and mfhd type byte by byte.
        const head = heads.find(at => offset < at + 12)
        if (head !== undefined) {
          if (offset < head) size = Math.min(size, head - offset)
          else { short++; size = 1 }
        }
        return bytes.slice(offset, offset + size)
      },
    })
    try {
      const { info: { input } } = await film.init()
      const opened = { short, middle, duration: input.duration }
      return { ...opened, pts: (await film.seek(15.7)).pts }
    } finally { await film.destroy() }
  })
  expect(result.short).toBeGreaterThanOrEqual(12)
  expect(result.middle).toBe(false)
  expect(result.duration).toBeCloseTo(24, 0)
  expect(result.pts).toBeCloseTo(15, 1)
})
