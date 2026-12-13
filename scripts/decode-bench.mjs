import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { chromium } from '@playwright/test'
import { startServer } from '../tests/server.mjs'

const dir = process.argv[2] ?? '/tmp/libav-ban87-bench'
const repeats = Number(process.env.REPEATS ?? 1)
const clips = readdirSync(dir).filter(name => name.endsWith('.mkv') &&
  (!name.startsWith('av1-') || process.env.AV1 === '1'))
if (!clips.length || !Number.isSafeInteger(repeats) || repeats < 1) throw Error('Check clips and REPEATS')
const browser = await chromium.launch({
  headless: true, args: ['--mute-audio'],
  ...(process.env.LIBAV_CHROME_PATH ? { executablePath: process.env.LIBAV_CHROME_PATH } : { channel: 'chrome' }),
})
const { server, port } = await startServer()
try {
  console.error('Chrome', browser.version())
  const page = await browser.newPage()
  await page.route('**/clip/*', route => route.fulfill({ path: join(dir, new URL(route.request().url()).pathname.split('/').pop()) }))
  await page.goto(`http://127.0.0.1:${port}/`)
  for (const jspi of [true, false]) {
    const wasm = jspi ? 'libav-jspi.wasm' : 'libav.wasm'
    const binary = readFileSync(join('build', wasm))
    console.error(wasm, binary.length, gzipSync(binary).length)
    for (const name of clips) {
      const result = await page.evaluate(async ({ name, jspi, repeats }) => {
        const source = await (await fetch('/clip/' + name)).arrayBuffer()
        const worker = new Worker('/decode-worker.js', { type: 'module' })
        const { port1, port2 } = new MessageChannel()
        const height = Number(name.split('-')[1].split('.')[0])
        const pixels = height === 720 ? 1280 * height : 1920 * height
        const depth = /^(hi10p|hevc10)/.test(name) ? 2 : 1
        let received = 0, bytes = 0
        const runs = []
        try {
          return await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(Error('Decode timeout')), 120000)
            worker.onerror = event => reject(Error(event.message))
            port1.onmessage = ({ data }) => {
              if (data.error) return reject(Error(data.error))
              if (data.planes) {
                received++
                for (const plane of data.planes) bytes += plane.byteLength
              } else if (data.done) {
                clearTimeout(timer)
                resolve(runs)
              } else {
                // Delivery of this marker follows the final frame on the same message queue.
                const ms = performance.timeOrigin + performance.now() - data.start
                const { frames, mode, decoder } = data
                const expected = mode === 'decode' ? 0 : frames
                const frameSize = pixels * (mode === 'rgba' ? 4 : 1.5 * depth)
                if (frames !== 120 || received !== expected || bytes !== expected * frameSize) {
                  return reject(Error(`${name} ${mode}: ${frames} decoded, ${received} received, ${bytes} bytes`))
                }
                runs.push({ decoder, mode, frames, ms, fps: frames * 1000 / ms })
                received = bytes = 0
              }
            }
            worker.postMessage({ source, jspi, repeats, port: port2 }, [source, port2])
          })
        } finally {
          port1.close()
          worker.terminate()
        }
      }, { name, jspi, repeats })
      if (result.length !== repeats * 3) throw Error('Missing measurements')
      console.log(JSON.stringify({ name, wasm, result }))
    }
  }
} finally {
  await browser.close()
  server.close()
}
