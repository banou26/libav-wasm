import { expect, test } from '@playwright/test'
import { ranges } from '../../src/worker/ranges.ts'

const source = () => {
  const requests = []
  const read = async (offset, size) => {
    requests.push([offset, size])
    return { resolved: new ArrayBuffer(size), rejected: false }
  }
  return { requests, ...ranges(read) }
}

test('a backward read fills the gap up to the next cached byte', async () => {
  const bytes = Uint8Array.from({ length: 128 }, (_, i) => i)
  const requests = []
  const { input, seek } = ranges(async (offset, size) => {
    requests.push([offset, size])
    return { resolved: bytes.slice(offset, offset + size).buffer, rejected: false }
  })
  await input(0, 16)
  await input(112, 16)
  await seek(64, 32)
  const a = await seek(56, 24)
  const b = await input(64, 16)
  expect([...a.resolved, ...b.resolved]).toEqual(Array.from(bytes.subarray(56, 80)))
  expect(requests).toEqual([[0, 16], [112, 16], [64, 32], [56, 8]])
})

test('a seek retains at most four extra blocks and eight MiB, and the first blocks stay', async () => {
  for (const [size, kept] of [[64, 4], [4 * 1024 * 1024, 2], [9 * 1024 * 1024, 0]]) {
    const { requests, input, seek } = source()
    await input(0, 1)
    await input(1, 1)
    for (let i = 0; i < 5; i++) await seek(2 + i * size, size)
    requests.length = 0
    await input(0, 1)
    await input(1, 1)
    for (let i = 0; i < 5; i++) await input(2 + i * size, 1)
    expect(requests).toEqual(Array.from({ length: 5 - kept }, (_, i) => [2 + i * size, 1]))
  }
})

test('an empty, failed or separate attachment read cannot supply a later seek', async () => {
  let count = 0
  const { seek, attachments } = ranges(async () => {
    if (++count === 1) throw new Error('cancelled')
    return { resolved: new ArrayBuffer(count === 2 ? 0 : 32), rejected: count === 3 }
  })
  await attachments(async () => ({ resolved: new ArrayBuffer(16), rejected: false }))(0, 16)
  expect((await seek(0, 16)).rejected).toBe(true)
  expect((await seek(0, 16)).resolved.byteLength).toBe(0)
  expect((await seek(0, 16)).rejected).toBe(true)
  expect((await seek(0, 16)).resolved.byteLength).toBe(16)
  const hit = await seek(0, 16)
  expect(hit.resolved.buffer.byteLength).toBe(16)
  expect(count).toBe(4)
})
