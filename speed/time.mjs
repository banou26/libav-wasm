// time.mjs <engine> <rounds> <folder of builds> <film>...: milliseconds for a picture with each build, the best round of each, the builds taking turns
import { chromium, firefox } from '@playwright/test'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { readdirSync } from 'node:fs'
import { basename, join } from 'node:path'
const [, , engine, rounds, folder, ...films] = process.argv
const types = { js: 'text/javascript', wasm: 'application/wasm' }
const server = createServer(async (request, answer) => {
  const { pathname } = new URL(request.url, 'http://x')
  answer.setHeader('content-type', types[pathname.split('.').pop()] ?? 'application/octet-stream')
  try {
    if (pathname === '/') return answer.setHeader('content-type', 'text/html').end('<!doctype html><title>time</title>')
    answer.end(await readFile(pathname.startsWith('/film/') ? films[+pathname.split('/')[2]] : join(folder, pathname)))
  } catch { answer.statusCode = 404; answer.end() }
}).listen(0)
await new Promise(done => server.on('listening', done))
const builds = readdirSync(folder).filter(name => name.startsWith('build-')).sort((a, b) => (b === 'build-now') - (a === 'build-now'))
const browser = await { chromium, firefox }[engine].launch({ headless: true, ...engine === 'chromium' ? { args: ['--mute-audio'] } : { firefoxUserPrefs: { 'media.volume_scale': '0.0' } } })
console.log(engine, browser.version())
const table = {}
for (const [number, film] of films.entries()) {
  const best = {}, opening = {}
  for (let round = 0; round < +rounds; round++) for (const build of builds) {
    const page = await browser.newPage()
    page.on('pageerror', error => console.log('page error', error.message.slice(0, 200)))
    await page.goto(`http://localhost:${server.address().port}/`)
    const got = await page.evaluate(async ([build, number]) => {
      const { makeRemuxer } = await import(`/${build}/index.js`)
      const bytes = await (await fetch('/film/' + number)).arrayBuffer()
      const begin = performance.now()
      const remuxer = await makeRemuxer({ publicPath: `${location.href}${build}/`, workerUrl: `/${build}/worker.js`, workerOptions: { type: 'module' }, length: bytes.byteLength,
        read: async (offset, size) => bytes.slice(offset, offset + size), video: 'software' })
      await remuxer.init()
      const start = performance.now()
      let pictures = 0, idle = 0
      while (idle < 200) {
        const { frames, finished, backpressure } = await remuxer.readVideo({ maxFrames: 4 })
        pictures += frames.length
        if (finished) break
        if (backpressure) await remuxer.read()
        idle = frames.length ? 0 : idle + 1
      }
      const ms = performance.now() - start
      await remuxer.destroy()
      return { pictures, ms, opened: start - begin }
    }, [build, number])
    await page.close()
    best[build] = Math.min(best[build] ?? Infinity, got.ms / got.pictures)
    opening[build] = Math.min(opening[build] ?? Infinity, got.opened)
    table[build] = got.pictures
  }
  console.log(basename(film).padEnd(18), builds.map(build => `${build.slice(6)} ${best[build].toFixed(1)} ms ${(1000 / best[build]).toFixed(0)}/s${build === 'build-now' ? '' : ` x${(best['build-now'] / best[build]).toFixed(2)}`} (opens ${opening[build].toFixed(0)})`).join('  |  '))
}
await browser.close()
server.close()
