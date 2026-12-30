import { strict as assert } from 'node:assert'
import { resolve } from 'node:path'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { chromium } from '@playwright/test'
import config from '../playwright.config.mjs'
import { startServer } from '../tests/server.mjs'

const { values, positionals } = parseArgs({
  options: {
    baseline: { type: 'string' }, runs: { type: 'string', default: '5' }, asyncify: { type: 'boolean' },
    'compare-versions': { type: 'boolean' }, 'buffer-size': { type: 'string' },
  },
  allowPositionals: true,
})
const runs = Number(values.runs)
assert(Number.isSafeInteger(runs) && runs > 0, 'Expected a positive number of runs')
const bufferSize = values['buffer-size'] === undefined ? undefined : Number(values['buffer-size'])
assert(bufferSize === undefined || Number.isSafeInteger(bufferSize) && bufferSize > 0, 'Expected a positive buffer size')
assert(!values['compare-versions'] || values.baseline, '--compare-versions needs a baseline build')
const cases = positionals.length ? positionals : [
  'init:bench/index.mp4', 'remux:bench/movie.mkv', 'remux:bench/h264.ts', 'remux:bench/hevc.ts',
  'seek:bench/h264.ts', 'audio:bench/surround.mka', 'video:bench/hi10.mkv', 'video:bench/hevc.mkv', 'cpu-preview:hevc-pq.mkv',
]

// The source is in memory before timing starts. Each read still has to make and transfer a fresh buffer.
// Hash the output during a separate warmup pass, never in the timed loop.
const measure = async ({ mode, asyncify, verify, bufferSize }) => {
  const { makeRemuxer, makeThumbnailer } = await import('/build/index.js')
  const file = window.input
  let reads = 0, bytes = 0, count = 0, output = 0
  const hashes = []
  const check = async (data) => {
    hashes.push(new Uint8Array(await crypto.subtle.digest('SHA-256', data)).toHex())
  }
  const preview = mode === 'preview' || mode === 'cpu-preview'
  const open = preview ? makeThumbnailer : makeRemuxer
  const session = await open({
    length: file.byteLength,
    bufferSize,
    read: async (offset, size) => {
      const part = file.slice(offset, offset + size)
      reads++
      bytes += part.byteLength
      return part
    },
    workerUrl: mode === 'cpu-preview' ? '/no-webcodecs-worker.js' + (asyncify ? '?nojspi' : '')
      : asyncify ? '/no-jspi-worker.js' : '/build/worker.js',
    workerOptions: { type: 'module' },
    publicPath: '/build/',
    audioCodecs: ['aac', 'opus', 'flac'],
    video: mode === 'video' ? 'software' : mode === 'audio' ? 'none' : 'passthrough',
  })
  try {
    const start = performance.now()
    const init = await session.init()
    const initialized = performance.now()
    if (verify) {
      if (init.data) await check(init.data)
      await check(init.videoExtradata)
      await check(new TextEncoder().encode(JSON.stringify(init.indexes)))
    }
    const header = verify ? hashes.splice(0) : undefined
    if (mode === 'init') count = init.indexes.length
    else if (mode === 'seek' || preview) {
      const duration = init.videoInfo.duration
      if (!duration) throw new Error('This case needs a known duration')
      for (const fraction of [0.5, 0.52, 0.48, 0.1, 0.75, 0.76, 0.1, 0.9, 0.3, 0.5]) {
        const time = duration * fraction
        const data = mode === 'seek' ? (await session.seek(time)).data : await session.readKeyframe(time)
        output += data.byteLength
        if (verify) await check(data)
        count++
      }
    } else {
      for (let i = 0; i < 100_000; i++) {
        if (mode === 'video') {
          const batch = await session.readVideo({ maxFrames: 8 })
          if (batch.cancelled) throw new Error('Video read cancelled')
          for (const { y, u, v } of batch.frames) {
            output += y.length + u.length + v.length
            if (verify) for (const plane of [y, u, v]) await check(plane)
            count++
          }
          if (batch.backpressure) await session.read()
          if (batch.finished) break
        } else {
          const chunk = await session.read()
          output += chunk.data.byteLength
          if (verify) await check(chunk.data)
          count++
          if (chunk.finished) break
        }
        if (i === 99_999) throw new Error('Did not reach the end of the file')
      }
    }
    if (mode !== 'init' && (!count || !output)) throw new Error('No output')
    return { init: initialized - start, work: mode === 'init' ? 0 : performance.now() - initialized, reads, bytes, count, output, header, hashes }
  } finally {
    await session.destroy()
  }
}

const median = (list) => {
  list.sort((a, b) => a - b)
  return Number(((list[Math.floor((list.length - 1) / 2)] + list[Math.floor(list.length / 2)]) / 2).toFixed(1))
}
const { channel, launchOptions } = config.projects[0].use
const browser = await chromium.launch({ channel, ...launchOptions, headless: true })
const builds = []
try {
  for (const dir of values.baseline ? [resolve(values.baseline), undefined] : [undefined]) {
    const { server, port } = await startServer(0, dir)
    const build = { server, name: dir ? 'baseline' : 'current' }
    builds.push(build)
    build.page = await browser.newPage()
    await build.page.goto(`http://127.0.0.1:${port}/`)
  }
  console.log(`Chrome ${browser.version()}, ${values.asyncify ? 'Asyncify' : 'JSPI'}, medians of ${runs} runs in ms`)
  for (const name of cases) {
    const [mode, file] = name.split(':')
    assert(file && ['init', 'remux', 'audio', 'video', 'seek', 'preview', 'cpu-preview'].includes(mode), `Invalid case ${name}`)
    let expected
    for (const build of builds) {
      await build.page.evaluate(async (file) => {
        const response = await fetch('/media?name=' + encodeURIComponent(file))
        if (!response.ok) throw new Error(`Missing fixture ${file}`)
        window.input = await response.arrayBuffer()
      }, file)
      const [wasm, sample] = await Promise.all([
        build.page.waitForResponse(response => response.url().endsWith('.wasm')),
        build.page.evaluate(measure, { mode, asyncify: values.asyncify, verify: true, bufferSize }),
      ])
      const variant = values.asyncify ? 'libav.wasm' : 'libav-jspi.wasm'
      assert(wasm.url().endsWith('/' + variant), `Expected ${variant}, check browser support and --asyncify`)
      if (expected) {
        assert.equal(sample.count, expected.count, `Different work count for ${name}`)
        // New FFmpeg releases can change MP4 metadata or encoded AAC bytes. Report both
        // separately so that a changed header never hides a difference in the media.
        const headerMatches = isDeepStrictEqual(sample.header, expected.header)
        const mediaMatches = isDeepStrictEqual(sample.hashes, expected.hashes)
        if (values['compare-versions']) console.log(JSON.stringify({ name, headerMatches, mediaMatches }))
        else assert(headerMatches && mediaMatches, `Output differs for ${name} (header=${headerMatches}, media=${mediaMatches})`)
      }
      expected = sample
      build.results = []
    }
    for (let i = 0; i < runs; i++) {
      for (const build of i % 2 ? builds.toReversed() : builds)
        build.results.push(await build.page.evaluate(measure, { mode, asyncify: values.asyncify, bufferSize }))
    }
    for (const build of builds) {
      const { reads, bytes, count, output } = build.results[0]
      const init = median(build.results.map(r => r.init))
      const work = median(build.results.map(r => r.work))
      console.log(JSON.stringify({ name, build: build.name, init, work, reads, bytes, count, output }))
    }
  }
} finally {
  await browser.close()
  for (const { server } of builds) server.close()
}
