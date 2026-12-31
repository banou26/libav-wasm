import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { join } from 'node:path'

import { FIXTURE_DIR } from '../scripts/fixtures.mjs'
import { expect, test } from './test.mjs'

// TS needs start codes converted to lengths. The two Matroska clips alternate small
// buffered packets and large retained packets within a fragment. Check the advertised
// offsets as well as the bytes by demuxing the resulting MP4 with ffprobe.
const hashes = input => execFileSync('ffprobe', [
  '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=data_hash', '-show_data_hash', 'sha256',
  '-of', 'csv=p=0', '-',
], { input, encoding: 'utf8' }).match(/SHA256:\w+/g) ?? []

// Ubuntu 24.04's FFmpeg 6.1 leaves the leading zero of the next 4-byte Annex B
// start code on the final NAL unit of non-final HEVC TS packets; FFmpeg 9.1 keeps
// it with the next packet. Normalize only the host oracle for hevc-aac.ts so any
// trailing zero emitted by libav-wasm itself still fails.
const expectedHevcTsHashes = input => {
  const maxBuffer = 64 * 1024 * 1024
  const sizes = execFileSync('ffprobe', [
    '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=size', '-of', 'csv=p=0', '-',
  ], { input, encoding: 'utf8', maxBuffer }).trim().split(/\r?\n/).filter(Boolean).map(Number)
  const raw = execFileSync('ffmpeg', [
    '-v', 'error', '-i', '-', '-map', '0:v:0', '-c', 'copy', '-f', 'data', '-',
  ], { input, maxBuffer })
  let offset = 0
  const out = sizes.map((size, index) => {
    const packet = raw.subarray(offset, offset + size)
    offset += size
    const hash = createHash('sha256')
    const lenBuf = Buffer.allocUnsafe(4)
    let i = 0
    while (i < packet.length) {
      if (i + 4 > packet.length) throw new Error('Truncated NAL length in host HEVC MP4 packet')
      const len = packet.readUInt32BE(i)
      i += 4
      if (i + len > packet.length) throw new Error('Truncated NAL body in host HEVC MP4 packet')
      let nal = packet.subarray(i, i + len)
      i += len
      if (index < sizes.length - 1 && i === packet.length && nal.length > 0 && nal[nal.length - 1] === 0) {
        nal = nal.subarray(0, nal.length - 1)
      }
      lenBuf.writeUInt32BE(nal.length, 0)
      hash.update(lenBuf)
      hash.update(nal)
    }
    return `SHA256:${hash.digest('hex')}`
  })
  if (offset !== raw.length) throw new Error(`Host HEVC MP4 size mismatch: ${offset} vs ${raw.length}`)
  return out
}

for (const name of ['h264-aac.ts', 'hevc-aac.ts', 'hi10-motion.mkv', 'hevc10-motion.mkv']) {
  test(`every video packet in ${name} survives conversion to mp4`, { tag: '@both' }, async ({ page }, info) => {
    const reference = execFileSync('ffmpeg', [
      '-v', 'error', '-i', join(FIXTURE_DIR, name), '-map', '0:v:0', '-c', 'copy',
      '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', '-',
    ])
    const expected = name === 'hevc-aac.ts' ? expectedHevcTsHashes(reference) : hashes(reference)
    if (name.endsWith('.ts')) expect(expected.length).toBeGreaterThan(100)
    else expect(expected).toHaveLength(36)
    await page.goto(info.project.name === 'no-jspi' ? '/?nojspi=1' : '/')
    const mp4 = await page.evaluate(async name => {
      const film = await window.harness.software(name, { video: 'passthrough', bufferSize: 16_391 })
      try {
        const parts = [(await film.init()).data]
        for (let i = 0; i < 100; i++) {
          const { data, finished } = await film.read()
          parts.push(data)
          if (finished) return new Uint8Array(await new Blob(parts).arrayBuffer()).toBase64()
        }
        throw new Error('Expected the complete recording')
      } finally {
        await film.destroy()
      }
    }, name)
    expect(hashes(Buffer.from(mp4, 'base64'))).toEqual(expected)
  })
}
