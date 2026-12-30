import type { ReadFunction } from './index'

type Block = { from: number, bytes: Uint8Array }

// The first two reads contain the header and often the first pictures. FFmpeg goes back to them
// after reading the index at the end. Keep those in place even when a seek looks far back for a keyframe.
const HEAD = 2
const RECENT = 4
const SEEK_BYTES = 8 * 1024 * 1024
const failed = { resolved: new Uint8Array(0), rejected: true }

/** Shared by both readers of one film. Only a seek or preview retains extra blocks. */
export const ranges = (source: ReadFunction) => {
  const blocks: Block[] = []
  let recentBytes = 0
  const reader = (read: ReadFunction, seeking = false) => async (offset: number, size: number) => {
    for (const { from, bytes } of blocks) {
      const at = offset - from
      if (at >= 0 && at < bytes.length) return { resolved: bytes.subarray(at, at + size), rejected: false }
      // A backwards step in a recording often overlaps a block just read. Ask for the gap alone.
      if (at < 0) size = Math.min(size, -at)
    }
    try {
      const resolved = await read(offset, size)
      if (!resolved) return failed
      // Never write past FFmpeg's buffer, or retain an entire file for an overlong response.
      const bytes = new Uint8Array(resolved, 0, Math.min(size, resolved.byteLength))
      if (bytes.length && read === source && (blocks.length < HEAD || seeking && bytes.length <= SEEK_BYTES)) {
        if (blocks.length >= HEAD) {
          recentBytes += bytes.length
          while (blocks.length >= HEAD + RECENT || recentBytes > SEEK_BYTES)
            recentBytes -= blocks.splice(HEAD, 1)[0].bytes.length
        }
        blocks.push({ from: offset, bytes: resolved.byteLength === bytes.length ? bytes : bytes.slice() })
      }
      return { resolved: bytes, rejected: false }
    } catch {
      return failed
    }
  }
  return { input: reader(source), seek: reader(source, true), attachments: reader }
}
