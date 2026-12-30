import { execFileSync } from 'node:child_process'
import { join } from 'node:path'

import { FIXTURE_DIR } from '../scripts/fixtures.mjs'
import { expect, test } from './test.mjs'

// A transport stream separates units with start codes. An mp4 prefixes each with its
// length. Compare every resulting packet with the same conversion by native FFmpeg.
const hashes = input => execFileSync('ffprobe', [
  '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=data_hash', '-show_data_hash', 'sha256',
  '-of', 'csv=p=0', '-',
], { input, encoding: 'utf8' }).match(/SHA256:\w+/g) ?? []

for (const name of ['h264-aac.ts', 'hevc-aac.ts']) {
  test(`every video packet in ${name} survives conversion to mp4`, { tag: '@both' }, async ({ page }, info) => {
    const expected = hashes(execFileSync('ffmpeg', [
      '-v', 'error', '-i', join(FIXTURE_DIR, name), '-map', '0:v:0', '-c', 'copy',
      '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', '-',
    ]))
    expect(expected.length).toBeGreaterThan(100)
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
