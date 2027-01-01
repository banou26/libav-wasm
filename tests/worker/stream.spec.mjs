import { expect, test } from '@playwright/test'
import { openStream, serveStream } from '../../src/worker/stream.ts'

for (const transferReads of [true, false]) {
  test(`input ownership survives a round trip and a failed read (transferReads=${transferReads})`, async () => {
    const stopped = new AbortController()
    const first = Uint8Array.of(1, 2, 3).buffer
    const last = Uint8Array.of(4, 5, 6).buffer
    const replies = [first, null, last]
    const requests = []
    const stream = openStream(async (offset, size) => {
      requests.push([offset, size])
      return replies.shift()
    }, transferReads, stopped.signal)
    let at = 2 ** 32 + 17
    const subBytes = Uint8Array.of(0x00, 0x80, 0xfe, 0xff)
    let sendSub = false
    const input = serveStream(stream.worker, async () => {
      const data = await input(at, 3)
      if (!data) throw new Error('Cancelled')
      at += 3
      if (sendSub) return { data, subtitles: [{ bytes: subBytes }] }
      return { data }
    })
    try {
      const kept = await stream.read()
      expect(first.byteLength).toBe(transferReads ? 0 : 3)
      await expect(stream.read()).rejects.toThrow('Cancelled')
      sendSub = true
      const withSub = await stream.read()
      expect([...new Uint8Array(withSub.data)]).toEqual([4, 5, 6])
      expect([...withSub.subtitles[0].bytes]).toEqual([0x00, 0x80, 0xfe, 0xff])
      expect(subBytes.buffer.byteLength).toBe(0)
      expect([...new Uint8Array(kept.data)]).toEqual([1, 2, 3])
      expect(requests).toEqual([[at - 6, 3], [at - 3, 3], [at - 3, 3]])
    } finally {
      stopped.abort()
      stream.worker.close()
    }
  })
}
