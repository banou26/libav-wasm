import { makeRemuxer, makeThumbnailer, supportedAudioCodecs } from '/build/index.js'

/** `end` leaves out what comes after that many bytes, as in a download that is not finished, and `behind` is how many zeros lie behind the film. */
const sourceFor = async (name, end = Infinity, behind = 0) => {
  const { length } = await (await fetch(`/size?name=${encodeURIComponent(name)}`)).json()
  const read = async (offset, size) => {
    if (offset >= length) return new ArrayBuffer(Math.max(0, Math.min(size, length + behind - offset)))
    const res = await fetch(`/media?name=${encodeURIComponent(name)}`, {
      headers: { range: `bytes=${offset}-${Math.min(offset + size, end) - 1}` },
    })
    return res.arrayBuffer()
  }
  return { length: Math.min(length, end) + behind, read }
}

// `?nojspi=1` swaps the DEFAULT worker for the shim that blanks WebAssembly.Suspending; see playwright.config.mjs
const DEFAULT_WORKER =
  new URLSearchParams(location.search).get('nojspi') ? '/no-jspi-worker.js' : '/build/worker.js'

const common = (length, read, workerUrl) => ({
  publicPath: '/build/',
  workerUrl: workerUrl ?? DEFAULT_WORKER,
  workerOptions: { type: 'module' },
  length,
  read,
})

/** the centre pixel of a fixture frame encodes the second it came from; see scripts/fixtures.mjs */
/** `row` adds the pixels at those fractions of the width, halfway down. */
const centrePixel = async (png, row = []) => {
  const bitmap = await createImageBitmap(new Blob([png], { type: 'image/png' }))
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height)
  const context = canvas.getContext('2d')
  context.drawImage(bitmap, 0, 0)
  const { data } = context.getImageData(Math.floor(bitmap.width / 2), Math.floor(bitmap.height / 2), 1, 1)
  const pixels = row.map(x => [...context.getImageData(Math.floor(bitmap.width * x), Math.floor(bitmap.height / 2), 1, 1).data.slice(0, 3)])
  const picture = describePicture(bitmap, bitmap.width, bitmap.height)
  bitmap.close()
  return { r: data[0], g: data[1], b: data[2], ...picture, pixels }
}

const COLOURS = { 100: 'red', '010': 'lime', '001': 'blue', 110: 'yellow' }

/** the size of a picture, the colours of its quarters clockwise from the top left, and red, green and blue at its centre */
const describePicture = (picture, width, height) => {
  const context = new OffscreenCanvas(width, height).getContext('2d')
  context.drawImage(picture, 0, 0, width, height)
  const at = (x, y) => [...context.getImageData(Math.floor(width * x / 4), Math.floor(height * y / 4), 1, 1).data.slice(0, 3)]
  const quarters = [[1, 1], [3, 1], [3, 3], [1, 3]].map(([x, y]) => {
    const colour = at(x, y)
    return COLOURS[colour.map((value) => value > 127 ? 1 : 0).join('')] ?? `${colour}`
  })
  return { width, height, quarters: quarters.join(' '), centre: at(2, 2) }
}

/** Top-level ISO BMFF fourcc types in order (at most `limit`). */
const topBoxes = (buffer, limit = 8) => {
  if (!buffer?.byteLength) return []
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer)
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const found = []
  for (let at = 0; at + 8 <= view.byteLength && found.length < limit;) {
    const size = view.getUint32(at)
    found.push(String.fromCharCode(...bytes.subarray(at + 4, at + 8)))
    if (size <= 0) break
    at += size
  }
  return found
}

/** Validate that `buffer` is an exact sequence of top-level ISO BMFF boxes with no trailing or truncated bytes. */
const parseTopBoxes = (buffer) => {
  if (!buffer?.byteLength) return { boxes: [], headerBytes: 0, valid: false }
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer)
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const boxes = []
  let headerBytes = 0
  let at = 0
  while (at < view.byteLength) {
    if (at + 8 > view.byteLength) return { boxes, headerBytes, valid: false }
    const size32 = view.getUint32(at)
    let headerLen = 8
    let size = size32
    if (size32 === 1) {
      if (at + 16 > view.byteLength) return { boxes, headerBytes, valid: false }
      const big = view.getBigUint64(at + 8)
      if (big > BigInt(Number.MAX_SAFE_INTEGER)) return { boxes, headerBytes, valid: false }
      size = Number(big)
      headerLen = 16
    }
    if (size < headerLen || at + size > view.byteLength) return { boxes, headerBytes, valid: false }
    const type = String.fromCharCode(...bytes.subarray(at + 4, at + 8))
    if (!/^[\x20-\x7e]{4}$/.test(type)) return { boxes, headerBytes, valid: false }
    boxes.push(type)
    if (type === 'ftyp' || type === 'moov') headerBytes += size
    at += size
  }
  return { boxes, headerBytes, valid: at === view.byteLength }
}

const hexSha256 = async (buffer) => {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer)
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/**
 * Reads fragmented mp4 into `state`: each track's timescale and kind from a moov, how many edit lists it carries, and,
 * when `collect` is set, every sample's presentation time in seconds as the bytes write it, per kind in decode order,
 * the last 8 bytes of the first audio sample as hex, and (when present on `state`) raw audio DTS and durations.
 */
const readMp4 = (state, buffer, collect) => {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer)
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const fourcc = (at) => String.fromCharCode(...bytes.subarray(at, at + 4))
  const children = (start, end) => {
    const found = []
    for (let at = start; at + 8 <= end;) {
      const size = view.getUint32(at)
      if (size < 8) break
      found.push({ type: fourcc(at + 4), start: at + 8, end: at + size })
      at += size
    }
    return found
  }
  const child = (box, type) => children(box.start, box.end).find((b) => b.type === type)
  const flagsOf = (box) => view.getUint32(box.start) & 0xffffff
  for (const top of children(0, bytes.byteLength)) {
    if (top.type === 'moov') {
      const mvex = child(top, 'mvex')
      for (const trex of mvex ? children(mvex.start, mvex.end).filter((b) => b.type === 'trex') : []) {
        const id = view.getUint32(trex.start + 4)
        state.defaults.set(id, { duration: view.getUint32(trex.start + 12), size: view.getUint32(trex.start + 16) })
      }
      for (const trak of children(top.start, top.end).filter((b) => b.type === 'trak')) {
        const tkhd = child(trak, 'tkhd'), mdia = child(trak, 'mdia'), mdhd = child(mdia, 'mdhd')
        const id = view.getUint32(tkhd.start + (bytes[tkhd.start] ? 20 : 12))
        const timescale = view.getUint32(mdhd.start + (bytes[mdhd.start] ? 20 : 12))
        const kind = fourcc(child(mdia, 'hdlr').start + 8) === 'vide' ? 'video' : 'audio'
        state.tracks.set(id, { timescale, kind })
        if (child(trak, 'edts')) state.editLists++
      }
    }
    if (top.type !== 'moof' || !collect) continue
    for (const traf of children(top.start, top.end).filter((b) => b.type === 'traf')) {
      const tfhd = child(traf, 'tfhd'), tfdt = child(traf, 'tfdt')
      const id = view.getUint32(tfhd.start + 4), track = state.tracks.get(id), tfhdFlags = flagsOf(tfhd)
      let at = tfhd.start + 8 + (tfhdFlags & 0x01 ? 8 : 0) + (tfhdFlags & 0x02 ? 4 : 0)
      const defaultDuration = tfhdFlags & 0x08 ? view.getUint32(at) : state.defaults.get(id).duration
      if (tfhdFlags & 0x08) at += 4
      const defaultSize = tfhdFlags & 0x10 ? view.getUint32(at) : state.defaults.get(id).size
      let dts = bytes[tfdt.start] ? Number(view.getBigUint64(tfdt.start + 4)) : view.getUint32(tfdt.start + 4)
      const fragment = track.kind === 'video' ? [] : null
      for (const trun of children(traf.start, traf.end).filter((b) => b.type === 'trun')) {
        const flags = flagsOf(trun), signed = bytes[trun.start] === 1, count = view.getUint32(trun.start + 4)
        // default-base-is-moof: a run's data offset counts from the first byte of its moof
        let data = top.start - 8 + (flags & 0x01 ? view.getInt32(trun.start + 8) : 0)
        at = trun.start + 8 + (flags & 0x01 ? 4 : 0) + (flags & 0x04 ? 4 : 0)
        for (let i = 0; i < count; i++) {
          let duration = defaultDuration, size = defaultSize, composition = 0
          if (flags & 0x100) { duration = view.getUint32(at); at += 4 }
          if (flags & 0x200) { size = view.getUint32(at); at += 4 }
          if (flags & 0x400) at += 4
          if (flags & 0x800) { composition = signed ? view.getInt32(at) : view.getUint32(at); at += 4 }
          const pts = (dts + composition) / track.timescale
          state.samples[track.kind].push(pts)
          if (track.kind === 'video') {
            state.videoPackets?.push(bytes.subarray(data, data + size))
            state.videoDts?.push(dts)
            state.videoCompositions?.push(composition)
          }
          if (track.kind === 'audio') {
            state.audioDts?.push(dts)
            state.audioDurations?.push(duration)
          }
          fragment?.push(pts)
          if (track.kind === 'audio' && state.audioStart === undefined) {
            state.audioStart = [...bytes.subarray(data + size - 8, data + size)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
          }
          data += size
          dts += duration
        }
      }
      if (fragment?.length) state.videoFragments.push(fragment)
    }
  }
}

window.harness = {
  async software(name, { end, ...options } = {}) {
    const { length, read } = await sourceFor(name, end)
    return makeRemuxer({ ...common(length, read), video: 'software', ...options })
  },

  /**
   * The pictures handed to a reader whose sound is at `from` ms and `pass` ms further with every call, up to the end of the
   * film or to the `first` one that is not before `from`. On a worker with a `tick` every look at the clock is that many ms
   * later, so its decoder seems equally slow in every run. Before that, the sound is read until it was `refused` that often.
   * `reads` is how often the longest call read from the film.
   */
  async follow(name, { from, pass = 0, tick, seek, first = false, refused = 0, ...options }) {
    const entry = new URL(DEFAULT_WORKER, location)
    const slow = tick && URL.createObjectURL(new Blob(
      [`let now = 0; performance.now = () => now += ${tick}; await import('${entry}')`], { type: 'text/javascript' },
    ))
    const source = options.read ?? (await sourceFor(name, options.end)).read
    let count = 0
    let reads = 0
    const read = (...range) => { count++; return source(...range) }
    // a worker from a blob resolves no path against this page
    const remuxer = await this.software(name, { ...options, read, ...slow && { workerUrl: slow, publicPath: `${location.origin}/build/` } })
    try {
      await remuxer.init()
      if (seek !== undefined) await remuxer.seek(seek)
      for (let read = 0; read < 1000 && refused; read++) if ((await remuxer.read()).backpressure) refused--
      const pictures = []
      for (let call = 1; call < 5000; call++) {
        const limits = from === undefined ? { maxFrames: 9 } : { maxFrames: 3, fromMs: from + (call - 1) * pass }
        count = 0
        const { frames, finished } = await remuxer.readVideo(limits)
        reads = Math.max(reads, count)
        for (const { ptsMs, afterGap, y, u, v } of frames) {
          pictures.push({ call, ptsMs: Math.round(ptsMs), afterGap, sha256: await hexSha256(await new Blob([y, u, v]).arrayBuffer()) })
        }
        if (finished || (first && pictures.at(-1)?.ptsMs >= (from ?? 0))) break
      }
      return { pictures, reads }
    } finally {
      await remuxer.destroy()
      if (slow) URL.revokeObjectURL(slow)
    }
  },

  async probe(name) {
    const { length, read } = await sourceFor(name)
    const thumbnailer = await makeThumbnailer(common(length, read))
    try {
      const { videoMimeType, videoInfo } = await thumbnailer.init()
      return { videoMimeType, videoInfo }
    } finally { await thumbnailer.destroy() }
  },

  topBoxes,
  readMp4,
  supportedAudioCodecs,

  /**
   * Where the bytes put each sample, with the init segment's `timestampOffset` added as a SourceBuffer would: from
   * the start of the file, or from a seek to `target`, over that call and `reads` more. `track` is another sound for that seek,
   * and `via` a place to go to first.
   */
  async timeline(name, { via, target, reads = 2, audioCodecs, video, end, track, bufferSize } = {}) {
    const { length, read } = await sourceFor(name, end)
    const remuxer = await makeRemuxer({
      ...common(length, read), ...(audioCodecs ? { audioCodecs } : {}), ...(video ? { video } : {}), ...(bufferSize ? { bufferSize } : {}),
    })
    try {
      const init = await remuxer.init()
      const state = { tracks: new Map(), defaults: new Map(), editLists: 0, samples: { video: [], audio: [] }, videoFragments: [] }
      readMp4(state, init.data, target === undefined)
      const offset = init.timestampOffset ?? 0
      const durations = [], places = [], audioFragments = []
      const take = (chunk) => {
        if (!chunk.data?.byteLength) return
        const before = state.samples.audio.length
        readMp4(state, chunk.data, true)
        durations.push(chunk.duration)
        places.push(chunk.offset / length)
        audioFragments.push(state.samples.audio.slice(before).map((time) => time + offset))
      }
      if (track) await remuxer.setAudioStreamIndex(track)
      if (via !== undefined) await remuxer.seek(via)
      if (target !== undefined) take(await remuxer.seek(target))
      for (let i = 0; i < reads; i++) {
        const chunk = await remuxer.read()
        take(chunk)
        if (chunk.finished) break
      }
      return {
        timestampOffset: init.timestampOffset,
        output: init.info.output,
        tracks: [...state.tracks.values()].map(({ kind }) => kind),
        durations,
        places,
        editLists: state.editLists,
        video: state.samples.video.map((time) => time + offset),
        videoFragments: state.videoFragments.map((fragment) => fragment.map((time) => time + offset)),
        audio: state.samples.audio.map((time) => time + offset),
        audioFragments,
        audioStart: state.audioStart,
      }
    } finally { await remuxer.destroy() }
  },

  /** What a call is rejected with, within 5 s. */
  failure: (call) => Promise.race([
    call.then(() => 'no error', (error) => error.message),
    new Promise((resolve) => setTimeout(resolve, 5_000, 'still waiting')),
  ]),

  /**
   * How long the sound of a film is by its samples, which is how Chrome plays it, and where 0.1 s or more of it is silent.
   * `track` is another one to change to before the first read.
   */
  async heard(name, { track } = {}) {
    const { length, read } = await sourceFor(name)
    const remuxer = await makeRemuxer(common(length, read))
    try {
      const pieces = [(await remuxer.init()).data]
      if (track) {
        await remuxer.setAudioStreamIndex(track)
        pieces.push((await remuxer.seek(0)).data)
      }
      for (let finished = false; !finished;) {
        const chunk = await remuxer.read()
        pieces.push(chunk.data)
        finished = chunk.finished
      }
      const sound = await new OfflineAudioContext(1, 1, 48_000).decodeAudioData(await new Blob(pieces).arrayBuffer())
      const samples = sound.getChannelData(0)
      const loud = Array.from(samples.keys()).filter((i) => Math.abs(samples[i]) > 0.001)
      return {
        seconds: sound.duration,
        silence: loud.flatMap((at, i) => at - loud[i - 1] >= 4_800 ? [[loud[i - 1] / 48_000, at / 48_000]] : []),
      }
    } finally { await remuxer.destroy() }
  },

  /**
   * What is heard of a song of scripts/fixtures.mjs, opened for its sound alone: from its start to its end, and for 3 s after a jump to each of
   * `targets`. `start` is where it begins, `buffered` what a SourceBuffer has of it. A beep that is heard as a whole is [the second its pitch
   * stands for, how many ms after it it comes].
   */
  async song(name, targets = [], { end, ...options } = {}) {
    const { length, read } = await sourceFor(name, end)
    const remuxer = await makeRemuxer({ ...common(length, read), video: 'none', ...options })
    try {
      const { data: header, ...init } = await remuxer.init()
      const listen = async (chunk, seconds = Infinity) => {
        const state = { tracks: new Map(), defaults: new Map(), editLists: 0, samples: { video: [], audio: [] }, videoFragments: [] }
        readMp4(state, header, true)
        const pieces = [header]
        while (true) {
          pieces.push(chunk.data)
          if (chunk.data.byteLength) readMp4(state, chunk.data, true)
          if (chunk.finished || chunk.pts + chunk.duration >= seconds) break
          chunk = await remuxer.read()
        }
        const { audio } = state.samples
        if (!audio.length) return { finished: chunk.finished, beeps: [] }
        const start = audio[0] + init.timestampOffset
        const source = new MediaSource()
        const player = new Audio(URL.createObjectURL(source))
        await new Promise((resolve) => source.addEventListener('sourceopen', resolve, { once: true }))
        const buffer = source.addSourceBuffer(`${init.info.output.mimeType}; codecs="${init.info.output.audioMimeType}"`)
        buffer.timestampOffset = init.timestampOffset
        for (const piece of pieces) {
          buffer.appendBuffer(piece)
          await new Promise((resolve) => buffer.addEventListener('updateend', resolve, { once: true }))
        }
        const buffered = Array.from({ length: buffer.buffered.length }, (_, i) => [buffer.buffered.start(i), buffer.buffered.end(i)])
        URL.revokeObjectURL(player.src)
        const samples = (await new OfflineAudioContext(1, 1, 48_000).decodeAudioData(await new Blob(pieces).arrayBuffer())).getChannelData(0)
        const loud = Array.from(samples.keys()).filter((i) => Math.abs(samples[i]) > 0.2)
        const ends = loud.filter((at, i) => !(loud[i + 1] - at < 4_800))
        const beeps = loud.filter((at, i) => !(at - loud[i - 1] < 4_800)).flatMap((from, i) => {
          const wave = samples.subarray(from, ends[i])
          if (wave.length < 4_300) return []
          const pitch = wave.filter((sample, at) => sample >= 0 && wave[at - 1] < 0).length / wave.length * 48_000
          const second = Math.round(pitch / 100) - 4
          return [[second, Math.round((start + from / 48_000 - second) * 1000)]]
        })
        return { start, finished: chunk.finished, buffered, beeps }
      }
      const whole = await listen(await remuxer.read())
      const jumps = []
      for (const target of targets) jumps.push(await listen(await remuxer.seek(target), target + 3))
      return { init, whole, jumps }
    } finally { await remuxer.destroy() }
  },

  async remux(name, { workerUrl, audioCodecs } = {}) {
    const { length, read } = await sourceFor(name)
    const remuxer = await makeRemuxer({
      ...common(length, read, workerUrl),
      ...(audioCodecs ? { audioCodecs } : {}),
    })
    try {
      const init = await remuxer.init()
      const segments = []
      for (let i = 0; i < 3; i++) {
        const chunk = await remuxer.read()
        segments.push({ bytes: chunk.data?.byteLength ?? 0, pts: chunk.pts, duration: chunk.duration, finished: !!chunk.finished })
        if (chunk.finished) break
      }
      return {
        initBytes: init.data.byteLength,
        videoMimeType: init.info.output.videoMimeType,
        audioMimeType: init.info.output.audioMimeType,
        duration: init.info.input.duration,
        indexCount: init.indexes.length,
        subtitleCount: init.subtitles.length,
        // the first four bytes of each top level box's type, so a test can tell an init segment from media
        initBoxes: topBoxes(init.data),
        segments,
      }
    } finally { await remuxer.destroy() }
  },

  /** every subtitle header from init, and the dialogue lines of the first reads */
  async subtitles(name) {
    const { length, read } = await sourceFor(name)
    const remuxer = await makeRemuxer(common(length, read))
    try {
      const init = await remuxer.init()
      const dialogues = []
      for (let i = 0; i < 20; i++) {
        const chunk = await remuxer.read()
        dialogues.push(...chunk.subtitles.map((subtitle) => ({
          content: subtitle.content, start: subtitle.start, end: subtitle.end, codec: subtitle.codec, hasBytes: 'bytes' in subtitle,
        })))
        if (chunk.finished) break
      }
      return {
        headers: init.subtitles.map((subtitle) => ({
          content: subtitle.content, streamIndex: subtitle.streamIndex, codec: subtitle.codec, hasBytes: 'bytes' in subtitle,
        })),
        dialogues,
      }
    } finally { await remuxer.destroy() }
  },

  /** Full subtitle metadata and raw binary payloads across init, read, seek, and thumbnailer readLines. */
  async binarySubtitles(name, seekAt, linesFrom, linesTo) {
    const entry = new URL(DEFAULT_WORKER, location)
    const workerUrl = URL.createObjectURL(new Blob([`
      const post = MessagePort.prototype.postMessage
      MessagePort.prototype.postMessage = function (message, options) {
        const list = Array.isArray(options) ? options : options?.transfer ?? []
        const buffers = list.filter(x => x instanceof ArrayBuffer)
        const subBuffers = (message?.subtitles ?? []).flatMap(s => s.bytes ? [s.bytes.buffer] : [])
        const subSizes = (message?.subtitles ?? []).flatMap(s => s.bytes ? [s.bytes.byteLength] : [])
        post.apply(this, arguments)
        if (subSizes.length && subBuffers.every(b => buffers.includes(b) && b.byteLength === 0))
          console.log('sub-moved ' + subSizes.join(','))
      }
      await import('${entry}')
    `], { type: 'text/javascript' }))
    const describe = (item) => ({
      streamIndex: item.streamIndex,
      codec: item.codec,
      content: item.content,
      hasBytes: 'bytes' in item,
      isUint8Array: item.bytes instanceof Uint8Array,
      bytes: item.bytes ? [...item.bytes] : undefined,
      ...(item.type === 'header'
        ? { language: item.language, title: item.title, flags: item.flags }
        : { start: item.start, end: item.end }),
    })
    let remuxer
    let thumbnailer
    try {
      const { length, read } = await sourceFor(name)
      remuxer = await makeRemuxer({ ...common(length, read, workerUrl), publicPath: `${location.origin}/build/` })
      thumbnailer = await makeThumbnailer({ ...common(length, read), publicPath: `${location.origin}/build/` })
      const init = await remuxer.init()
      const dialogues = []
      for (let i = 0; i < 20; i++) {
        const chunk = await remuxer.read()
        dialogues.push(...chunk.subtitles.map(describe))
        if (chunk.finished) break
      }
      const sought = (await remuxer.seek(seekAt)).subtitles.map(describe)
      await thumbnailer.init()
      const lines = (await thumbnailer.readLines(linesFrom, linesTo)).map(describe)
      return { headers: init.subtitles.map(describe), dialogues, sought, lines }
    } finally {
      await Promise.all([remuxer?.destroy(), thumbnailer?.destroy()])
      URL.revokeObjectURL(workerUrl)
    }
  },

  /** what each track is marked as, and which of the sounds plays */
  async tracks(name) {
    const { length, read } = await sourceFor(name)
    const remuxer = await makeRemuxer(common(length, read))
    try {
      const { audioStreams, audioStreamIndex, subtitles } = await remuxer.init()
      const marks = ({ flags }) => Object.keys(flags).filter((flag) => flags[flag]).sort()
      return {
        sounds: audioStreams.map(marks),
        lines: subtitles.map(marks),
        plays: audioStreams.findIndex(({ streamIndex }) => streamIndex === audioStreamIndex),
      }
    } finally { await remuxer.destroy() }
  },

  /** the lines that come with a jump to `time`, those a thumbnailer reads from `from` up to `to`, and the second its next picture is of */
  async linesAround(name, time, from, to) {
    const { length, read } = await sourceFor(name)
    const lines = (subtitles) => subtitles.map(({ streamIndex, content, start, end }) => [streamIndex, content.split(',').at(-1), start, end])
    const remuxer = await makeRemuxer(common(length, read))
    const thumbnailer = await makeThumbnailer(common(length, read))
    try {
      await remuxer.init()
      const { subtitles } = await remuxer.seek(time)
      await thumbnailer.init()
      const before = await thumbnailer.readLines(from, to)
      const { r } = await centrePixel(await thumbnailer.readKeyframe(to))
      return { after: lines(subtitles), before: lines(before), red: r }
    } finally { await Promise.all([remuxer.destroy(), thumbnailer.destroy()]) }
  },

  /** where a file is read from to open it and play its first fragments */
  async openReads(name, bufferSize, fragments = 1) {
    const { length, read } = await sourceFor(name)
    const offsets = []
    let bytes = 0
    const traced = async (offset, size) => {
      const part = await read(offset, size)
      offsets.push(offset)
      bytes += part.byteLength
      return part
    }
    const remuxer = await makeRemuxer({ ...common(length, traced), bufferSize })
    try {
      await remuxer.init()
      while (fragments-- && !(await remuxer.read()).finished);
      return { offsets, bytes }
    } finally { await remuxer.destroy() }
  },

  /** What an app gets that reads a film to its end and goes on after the n-th read has failed. */
  async readOn(name, n = Infinity) {
    const { length, read } = await sourceFor(name)
    let left = Infinity
    const source = async (offset, size) => {
      if (!left--) throw new Error('lost')
      return read(offset, size)
    }
    const remuxer = await makeRemuxer({ ...common(length, source), bufferSize: 65_536 })
    try {
      await remuxer.init()
      left = n
      const got = { failures: [], end: 0, finished: false }
      for (let i = 0; i < 200 && !got.finished; i++) {
        const { pts = 0, duration = 0, finished = false, failure } = await remuxer.read().catch(({ message }) => ({ failure: message }))
        if (failure) got.failures.push(failure)
        got.end = Math.max(got.end, pts + duration)
        got.finished = finished
      }
      return got
    } finally { await remuxer.destroy() }
  },

  /**
   * The files a film carries: those `init` gives, and those `readAttachments` gives while the film is sought. Of the reads until the
   * first piece was there `visits` counts those that began in these files, and `twice` the bytes that were read more than once. `cut` is
   * how many bytes the film lacks at its end, and with `moved` the files are not where it says.
   */
  async attachments(name, { cut = 0, moved = false, ...options } = {}) {
    const whole = await sourceFor(name)
    const { length, read: readFilm } = await sourceFor(name, whole.length - cut)
    const film = new Uint8Array(await readFilm(0, length))
    // the list of the film's parts names them too, right behind the bytes 53 ab 84
    const from = film.findIndex((_, at) => [0x19, 0x41, 0xa4, 0x69].every((byte, i) => film[at + i] === byte) && film[at - 3] !== 0x53)
    const more = Math.clz32(film[from + 4]) - 24
    const to = from + 5 + more + film.slice(from + 5, from + 5 + more).reduce((size, byte) => size * 256 + byte, film[from + 4] & (0x7f >> more))
    if (moved) film[from] = 0x1a
    const read = async (offset, size) => film.slice(offset, offset + size).buffer
    const times = new Uint8Array(length)
    let visits = 0
    const watched = (offset, size) => {
      if (offset >= from && offset < to) visits++
      for (let at = offset; at < Math.min(offset + size, length); at++) times[at]++
      return read(offset, size)
    }
    const summed = (attachments) =>
      Promise.all(attachments.map(async ({ filename, mimetype, data }) => ({ filename, mimetype, sha256: await hexSha256(data) })))
    const remuxer = await makeRemuxer({ ...common(length, watched), ...options })
    try {
      const { attachments, hasAttachments } = await remuxer.init()
      await remuxer.read()
      const early = { visits, twice: times.filter((count) => count > 1).length, hasAttachments, early: await summed(attachments) }
      const late = remuxer.readAttachments(read)
      await remuxer.seek(5)
      return { ...early, late: await summed(await late) }
    } finally { await remuxer.destroy() }
  },

  /** What a reading of the attachments that hangs ends with when the film is closed, and one that begins after that. */
  async attachmentsAtClose(name) {
    const { length, read } = await sourceFor(name)
    const remuxer = await makeRemuxer({ ...common(length, read), lateAttachments: true, bufferSize: 65_536 })
    await remuxer.init()
    const late = remuxer.readAttachments(() => new Promise(() => {})).catch(({ message }) => message)
    await remuxer.seek(5)
    await remuxer.destroy()
    return [await late, await remuxer.readAttachments().catch(({ message }) => message)]
  },

  /**
   * Opens a file in a player, cancels a waiting read by closing or seeking it, and drops the player. `closedPlayer`
   * then says whether it was freed.
   */
  async closeDuringRead(name, how) {
    const { length, read } = await sourceFor(name)
    let stall = null
    // out here, since osra keeps whatever the reader can reach
    const source = (offset, size) => stall ? new Promise(() => stall()) : read(offset, size)
    const play = async () => {
      const player = { pictures: new Uint8Array(1e6) }
      const remuxer = await makeRemuxer({ ...common(length, source), bufferSize: 32_768 })
      await remuxer.init()
      const stalled = new Promise((resolve) => { stall = resolve })
      const reading = (async () => { while (!(await remuxer.read()).finished); })().then(() => null, (error) => error.message)
      await stalled
      if (how === 'seek') {
        const seekPlayer = () => { void player.pictures; return remuxer.seek(0) }
        const sought = seekPlayer()
        stall = null
        await sought
      }
      const closePlayer = () => { void player.pictures; return remuxer.destroy() }
      await closePlayer()
      window.closedPlayer = new WeakRef(player)
      return reading
    }
    return play()
  },

  async chapters(name) {
    const { length, read } = await sourceFor(name)
    const remuxer = await makeRemuxer(common(length, read))
    try {
      return (await remuxer.init()).chapters
    } finally { await remuxer.destroy() }
  },

  /** feeds the remuxed output to MediaSource, the only assertion that proves the bytes are really playable */
  async playable(name) {
    const { length, read } = await sourceFor(name)
    const remuxer = await makeRemuxer(common(length, read))
    try {
      const init = await remuxer.init()
      const videoMimeType = init.info.output.videoMimeType
      const audioMimeType = init.info.output.audioMimeType
      const codecs = [videoMimeType, audioMimeType].filter(Boolean).join(',')
      const mime = `video/mp4; codecs="${codecs}"`
      const header = init.data instanceof Uint8Array ? init.data : new Uint8Array(init.data)
      const entry = header.findIndex((_, at) => String.fromCharCode(...header.subarray(at, at + 4)) === 'mp4a')
      // the AudioSampleEntry's channelcount, 20 bytes past the box type
      const audioChannels = entry < 0 ? undefined : (header[entry + 20] << 8) | header[entry + 21]
      const detail = { mime, videoMimeType, audioMimeType, audioChannels }
      if (!MediaSource.isTypeSupported(mime)) return { ...detail, supported: false }

      const chunks = []
      for (let i = 0; i < 2; i++) {
        const chunk = await remuxer.read()
        if (chunk.data?.byteLength) chunks.push(chunk.data)
        if (chunk.finished) break
      }

      const buffered = await new Promise((resolve) => {
        const source = new MediaSource()
        const video = document.createElement('video')
        video.src = URL.createObjectURL(source)
        source.addEventListener('sourceopen', async () => {
          try {
            const buffer = source.addSourceBuffer(mime)
            const push = (data) => new Promise((done, fail) => {
              buffer.addEventListener('updateend', done, { once: true })
              buffer.addEventListener('error', () => fail(new Error('appendBuffer failed')), { once: true })
              buffer.appendBuffer(data)
            })
            await push(init.data)
            for (const chunk of chunks) await push(chunk)
            resolve(buffer.buffered.length ? buffer.buffered.end(0) : 0)
          } catch (error) { resolve({ error: String(error).slice(0, 200) }) }
        }, { once: true })
        setTimeout(() => resolve({ error: 'timed out waiting for sourceopen' }), 20_000)
      })
      return { ...detail, supported: true, buffered }
    } finally { await remuxer.destroy() }
  },

  /** how a <video> shows the first picture of the remuxed film */
  async shown(name) {
    const { length, read } = await sourceFor(name)
    const remuxer = await makeRemuxer(common(length, read))
    const source = new MediaSource()
    const video = document.body.appendChild(document.createElement('video'))
    const next = (target, event) => new Promise((resolve) => target.addEventListener(event, resolve, { once: true }))
    try {
      const init = await remuxer.init()
      const chunk = await remuxer.read()
      const opened = next(source, 'sourceopen'), painted = new Promise((resolve) => video.requestVideoFrameCallback(resolve))
      video.src = URL.createObjectURL(source)
      await opened
      const { videoMimeType, audioMimeType } = init.info.output
      const buffer = source.addSourceBuffer(`video/mp4; codecs="${videoMimeType},${audioMimeType}"`)
      buffer.timestampOffset = init.timestampOffset
      for (const data of [init.data, chunk.data]) {
        const appended = next(buffer, 'updateend')
        buffer.appendBuffer(data)
        await appended
      }
      await painted
      return describePicture(video, video.videoWidth, video.videoHeight)
    } finally {
      URL.revokeObjectURL(video.src)
      video.remove()
      await remuxer.destroy()
    }
  },

  /** `times` are those of all keyframes in the list if left out. With `lost` the source fails for the first of them. */
  async thumbnails(name, times, { workerUrl, viaRemuxer = false, row, lost = false, end, bufferSize } = {}) {
    const { length, read } = await sourceFor(name, end)
    const make = viaRemuxer ? makeRemuxer : makeThumbnailer
    let failing = false
    const instance = await make({
      ...common(length, async (offset, size) => {
        if (failing) throw new Error('lost')
        return read(offset, size)
      }, workerUrl),
      ...(bufferSize ? { bufferSize } : {}),
    })
    try {
      const meta = await instance.init()
      const shots = []
      failing = lost
      for (const t of times ?? meta.indexes.map(({ timestamp }) => timestamp)) {
        try {
          const png = await instance.readKeyframe(t)
          shots.push({ t, bytes: png.byteLength, ...(await centrePixel(png, row)) })
        } catch (error) {
          shots.push({ t, error: String(error).slice(0, 160) })
        }
        failing = false
      }
      return {
        duration: viaRemuxer ? meta.info.input.duration : meta.duration,
        indexCount: meta.indexes.length,
        shots,
      }
    } finally { await instance.destroy() }
  },

  async seek(name, targets, { bufferSize, workerUrl, reads = 0, audioCodecs, behind } = {}) {
    const { length, read } = await sourceFor(name, undefined, behind)
    // where each seek read from, so a test can assert what a seek does NOT have to fetch
    let offsets = null
    const traced = (offset, size) => { if (offsets) offsets.push(offset); return read(offset, size) }
    const remuxer = await makeRemuxer({
      ...common(length, traced, workerUrl),
      ...(bufferSize ? { bufferSize } : {}),
      ...(audioCodecs ? { audioCodecs } : {}),
    })
    try {
      const init = await remuxer.init()
      const initParsed = parseTopBoxes(init.data)
      const steps = []
      for (const target of targets) {
        offsets = []
        const chunk = await remuxer.seek(target)
        // `after` is what shows where fragments stop being cut on length and go back to one per GOP
        const after = []
        for (let i = 0; i < reads; i++) {
          const next = await remuxer.read()
          if (!next?.data?.byteLength) break
          after.push({ pts: next.pts, duration: next.duration })
        }
        const parsed = parseTopBoxes(chunk.data)
        const sha256 = chunk.data?.byteLength ? await hexSha256(chunk.data) : null
        steps.push({
          target, pts: chunk.pts, duration: chunk.duration,
          bytes: chunk.data?.byteLength ?? 0, boxes: topBoxes(chunk.data),
          validBoxes: parsed.valid, sha256,
          after, offsets: offsets.slice(),
        })
      }
      return {
        initBoxes: topBoxes(init.data),
        initBytes: init.data?.byteLength ?? 0,
        initHeaderBytes: initParsed.headerBytes,
        initValidBoxes: initParsed.valid,
        steps,
        length,
      }
    } finally { await remuxer.destroy() }
  },

  /**
   * Seeks to `target`, leaves the n-th read of that seek unanswered, and replaces it with a seek to `next`: what the
   * second one answers, for n from 1 to `reads`, after the answer when nothing got stuck.
   */
  async replacedSeeks(name, { bufferSize, target, next, reads }) {
    const { length, read } = await sourceFor(name)
    let left = 0
    let onStuck
    const source = (offset, size) => --left ? read(offset, size) : new Promise(() => onStuck())
    const answers = []
    for (let n = 0; n <= reads; n++) {
      const remuxer = await makeRemuxer({ ...common(length, source), bufferSize })
      try {
        await remuxer.init()
        const stuck = new Promise((resolve) => { onStuck = resolve })
        left = n
        await Promise.race([stuck, remuxer.seek(target).catch(() => {})])
        left = 0
        answers.push(await remuxer.seek(next).then(({ data }) => hexSha256(data), (error) => error.message))
      } finally { await remuxer.destroy() }
    }
    return answers
  },

  /** what a file opens, plays and seeks with when its reader answers `extra` bytes more than it was asked for */
  async overlongReads(name, extra) {
    const { length, read } = await sourceFor(name)
    const remuxer = await makeRemuxer({ ...common(length, (offset, size) => read(offset, size + extra)), bufferSize: 65_536 })
    try {
      const header = await remuxer.init()
      return Promise.all([header, await remuxer.read(), await remuxer.seek(30)].map(({ data }) => hexSha256(data)))
    } finally { await remuxer.destroy() }
  },

  /** where a jump gets to whose first read fails, and where the next one does */
  async lostSeek(name, target) {
    const { length, read } = await sourceFor(name)
    let failing = false
    const remuxer = await makeRemuxer({
      ...common(length, async (offset, size) => {
        if (!failing) return read(offset, size)
        failing = false
        throw new Error('lost')
      }),
      bufferSize: 4_096,
    })
    const seek = () => remuxer.seek(target).then(({ pts }) => pts, (error) => error.message)
    try {
      await remuxer.init()
      failing = true
      return [await seek(), await seek()]
    } finally { await remuxer.destroy() }
  },

  /** one read left waiting on the source, a seek that cancels it, then reads until the file ends */
  async cancelledReadThenEnd(name, { bufferSize, target }) {
    const { length, read } = await sourceFor(name)
    let holding = false
    let onHeld
    const held = []
    const gated = (offset, size) => {
      if (!holding) return read(offset, size)
      return new Promise((resolve) => { held.push(() => resolve(read(offset, size))); onHeld?.() })
    }
    const remuxer = await makeRemuxer({ ...common(length, gated), bufferSize })
    try {
      await remuxer.init()
      holding = true
      // a read served from avio's own buffer never reaches the source, so read on until one does
      let waiting
      for (let i = 0; i < 100 && !waiting; i++) {
        const heldNow = new Promise((resolve) => { onHeld = resolve })
        const reading = remuxer.read().then(() => null, (error) => error.message)
        if (await Promise.race([reading.then(() => false), heldNow.then(() => true)])) waiting = reading
      }
      holding = false
      let finished = !!(await remuxer.seek(target)).finished
      const cancelled = await waiting
      let error = null
      for (let i = 0; i < 1000 && !finished; i++) {
        try { finished = !!(await remuxer.read()).finished } catch (failure) { error = failure.message; break }
      }
      held.forEach((release) => release())
      return { cancelled, finished, error }
    } finally { await remuxer.destroy() }
  },

  /**
   * Patches two consecutive audio SimpleBlocks right after the video keyframe in Cluster 1 of a Matroska
   * fixture to share the exact same relative timecode, then compares baseline vs patched remux output
   * (from load or after a seek) and verifies MediaSource accepts the patched stream.
   */
  async duplicateAudioDts(name, { target, reads = 4 } = {}) {
    const res = await fetch(`/media?name=${encodeURIComponent(name)}`)
    const original = new Uint8Array(await res.arrayBuffer())
    const patched = original.slice()

    // Locate the second Matroska Cluster (0x1F 0x43 0xB6 0x75) and duplicate the second audio SimpleBlock's
    // signed 16-bit relative timecode right after the cluster's video keyframe.
    const readVint = (buf, at) => {
      const first = buf[at]
      let len = 1
      while (len <= 8 && !(first & (0x80 >> (len - 1)))) len++
      let val = first & (0xff >> len)
      for (let i = 1; i < len; i++) val = val * 256 + buf[at + i]
      return { val, len }
    }
    const clusters = []
    for (let i = 0; i + 4 < patched.length; i++) {
      if (patched[i] === 0x1f && patched[i + 1] === 0x43 && patched[i + 2] === 0xb6 && patched[i + 3] === 0x75) {
        clusters.push(i)
      }
    }
    if (clusters.length < 2) throw new Error(`expected at least 2 clusters in ${name}`)
    let at = clusters[1] + 4
    const clusterSize = readVint(patched, at)
    at += clusterSize.len
    const clusterEnd = at + clusterSize.val
    let sawVideoKey = false
    let prevAudioTc = null
    let patchedAt = -1
    while (at < clusterEnd) {
      const idByte = patched[at]
      let idLen = 1
      while (idLen <= 4 && !(idByte & (0x80 >> (idLen - 1)))) idLen++
      const isSimpleBlock = idLen === 1 && idByte === 0xa3
      // Turn any Cluster CRC-32 (0xBF) into EBML Void (0xEC) so patching a block keeps byte offsets valid
      if (idLen === 1 && idByte === 0xbf) patched[at] = 0xec
      at += idLen
      const sz = readVint(patched, at)
      const blockStart = at + sz.len
      if (isSimpleBlock) {
        const track = readVint(patched, blockStart)
        const tcOffset = blockStart + track.len
        const flags = patched[tcOffset + 2]
        if (track.val === 1 && (flags & 0x80)) {
          sawVideoKey = true
        } else if (track.val === 2 && sawVideoKey) {
          if (prevAudioTc === null) {
            prevAudioTc = [patched[tcOffset], patched[tcOffset + 1]]
          } else {
            patched[tcOffset] = prevAudioTc[0]
            patched[tcOffset + 1] = prevAudioTc[1]
            patchedAt = tcOffset
            break
          }
        }
      }
      at = blockStart + sz.val
    }
    if (patchedAt < 0) throw new Error(`failed to locate two post-keyframe audio blocks in ${name}`)

    const run = async (bytes, verifyMse) => {
      const read = async (offset, size) => bytes.slice(offset, offset + size).buffer
      const remuxer = await makeRemuxer(common(bytes.byteLength, read))
      try {
        const init = await remuxer.init()
        const state = {
          tracks: new Map(), defaults: new Map(), editLists: 0,
          samples: { video: [], audio: [] }, videoFragments: [],
          audioDts: [], audioDurations: [],
        }
        const chunks = []
        let clampedAudioDts = 0
        let clampedVideoDts = 0
        const recordClamps = (chunk) => {
          clampedAudioDts += chunk.clampedAudioDts ?? 0
          clampedVideoDts += chunk.clampedVideoDts ?? 0
        }
        readMp4(state, init.data, target === undefined)
        if (target !== undefined) {
          const sought = await remuxer.seek(target)
          recordClamps(sought)
          if (sought.data?.byteLength) {
            chunks.push(sought.data)
            readMp4(state, sought.data, true)
          }
        }
        for (let i = 0; i < reads; i++) {
          const chunk = await remuxer.read()
          recordClamps(chunk)
          if (chunk.data?.byteLength) {
            chunks.push(chunk.data)
            readMp4(state, chunk.data, true)
          }
          if (chunk.finished) break
        }
        let nonMonotonicDts = 0
        for (let i = 1; i < state.audioDts.length; i++) {
          if (state.audioDts[i] <= state.audioDts[i - 1]) nonMonotonicDts++
        }
        const zeroDuration = state.audioDurations.filter((d) => d <= 0).length
        let buffered = null
        if (verifyMse) {
          const codecs = [init.info.output.videoMimeType, init.info.output.audioMimeType].filter(Boolean).join(',')
          const mime = `video/mp4; codecs="${codecs}"`
          buffered = await new Promise((resolve) => {
            const source = new MediaSource()
            const video = document.createElement('video')
            video.src = URL.createObjectURL(source)
            source.addEventListener('sourceopen', async () => {
              try {
                const buffer = source.addSourceBuffer(mime)
                const push = (data) => new Promise((done, fail) => {
                  buffer.addEventListener('updateend', done, { once: true })
                  buffer.addEventListener('error', () => fail(new Error('appendBuffer failed')), { once: true })
                  buffer.appendBuffer(data)
                })
                await push(init.data)
                for (const chunk of chunks) await push(chunk)
                resolve(buffer.buffered.length ? buffer.buffered.end(buffer.buffered.length - 1) : 0)
              } catch (error) { resolve({ error: String(error).slice(0, 200) }) }
            }, { once: true })
            setTimeout(() => resolve({ error: 'timed out waiting for sourceopen' }), 20_000)
          })
        }
        return {
          audioCount: state.audioDts.length,
          nonMonotonicDts,
          zeroDuration,
          buffered,
          clampedAudioDts,
          clampedVideoDts,
        }
      } finally { await remuxer.destroy() }
    }

    return {
      patchedAt,
      baseline: await run(original, false),
      patched: await run(patched, true),
    }
  },

  /**
   * Compares a full-pass open-GOP fragment against seeking directly into that open GOP, verifying that
   * unset post-seek DTSs are backfilled cleanly with zero dropped leading or trailing reference pictures
   * and that MSE seeks to `target` cleanly without hanging or erroring.
   */
  async openGopSeek(name, { target = 3.5, reads = 12 } = {}) {
    const { length, read } = await sourceFor(name)
    const runPass = async (seekTarget) => {
      const remuxer = await makeRemuxer(common(length, read))
      try {
        const init = await remuxer.init()
        const state = {
          tracks: new Map(), defaults: new Map(), editLists: 0,
          samples: { video: [], audio: [] }, videoFragments: [],
          videoDts: [], videoCompositions: [],
        }
        const chunks = []
        let clampedVideoDts = 0
        const record = (chunk) => {
          clampedVideoDts += chunk.clampedVideoDts ?? 0
          if (chunk.data?.byteLength) {
            chunks.push(chunk.data)
            readMp4(state, chunk.data, true)
          }
        }
        readMp4(state, init.data, seekTarget === undefined)
        if (seekTarget !== undefined) {
          record(await remuxer.seek(seekTarget))
        }
        for (let i = 0; i < reads; i++) {
          const chunk = await remuxer.read()
          record(chunk)
          if (chunk.finished) break
        }
        const offset = init.timestampOffset ?? 0
        let nonMonotonicVideoDts = 0
        for (let i = 1; i < state.videoDts.length; i++) {
          if (state.videoDts[i] <= state.videoDts[i - 1]) nonMonotonicVideoDts++
        }
        return {
          init,
          chunks,
          clampedVideoDts,
          nonMonotonicVideoDts,
          negativeComposition: state.videoCompositions.filter((c) => c < 0).length,
          video: state.samples.video.map((t) => Math.round((t + offset) * 1000) / 1000),
          videoFragments: state.videoFragments.map((f) => f.map((t) => Math.round((t + offset) * 1000) / 1000)),
        }
      } finally { await remuxer.destroy() }
    }

    const full = await runPass(undefined)
    const sought = await runPass(target)
    const fullGop = full.videoFragments.find((f) => {
      const min = Math.min(...f)
      const max = Math.max(...f)
      return min <= target && max >= target
    })
    if (!fullGop) {
      throw new Error(`no full-pass GOP covers target=${target}; fragments=${JSON.stringify(full.videoFragments.map((f) => [Math.min(...f), Math.max(...f)]))}`)
    }
    const soughtSet = new Set(sought.video)
    const missingFromSought = fullGop.filter((pts) => !soughtSet.has(pts))
    const codecs = [sought.init.info.output.videoMimeType, sought.init.info.output.audioMimeType].filter(Boolean).join(',')
    const mime = `video/mp4; codecs="${codecs}"`
    const mseSupported = MediaSource.isTypeSupported(mime)
    let mse = { supported: mseSupported }
    if (mseSupported) {
      const decodeFrame = (initData, chunkList) => new Promise((resolve) => {
        const source = new MediaSource()
        const video = document.createElement('video')
        video.muted = true
        video.playsInline = true
        video.width = 320
        video.height = 240
        document.body.appendChild(video)
        video.src = URL.createObjectURL(source)
        const timer = setTimeout(() => finish({ supported: true, error: 'timed out waiting for seeked' }), 15_000)
        const finish = (out) => {
          clearTimeout(timer)
          URL.revokeObjectURL(video.src)
          video.remove()
          resolve(out)
        }
        video.addEventListener('error', () => finish({ supported: true, error: `video error ${video.error?.code}: ${video.error?.message}` }), { once: true })
        source.addEventListener('sourceopen', async () => {
          try {
            const buffer = source.addSourceBuffer(mime)
            buffer.timestampOffset = sought.init.timestampOffset ?? 0
            const push = (data) => new Promise((done, fail) => {
              buffer.addEventListener('updateend', done, { once: true })
              buffer.addEventListener('error', () => fail(new Error('appendBuffer failed')), { once: true })
              buffer.appendBuffer(data)
            })
            await push(initData)
            for (const chunk of chunkList) await push(chunk)
            await new Promise((done) => {
              if (video.readyState >= 1) return done()
              video.addEventListener('loadedmetadata', done, { once: true })
            })
            await new Promise((done) => {
              video.addEventListener('seeked', done, { once: true })
              video.currentTime = target
            })
            const canvas = document.createElement('canvas')
            canvas.width = video.videoWidth || 320
            canvas.height = video.videoHeight || 240
            const ctx = canvas.getContext('2d')
            ctx.drawImage(video, 0, 0)
            const { data } = ctx.getImageData(Math.floor(canvas.width / 2), Math.floor(canvas.height / 2), 1, 1)
            finish({
              supported: true,
              readyState: video.readyState,
              currentTime: video.currentTime,
              width: video.videoWidth,
              height: video.videoHeight,
              pixel: { r: data[0], g: data[1], b: data[2] },
            })
          } catch (error) {
            finish({ supported: true, error: String(error).slice(0, 200) })
          }
        }, { once: true })
      })
      const fullMse = await decodeFrame(full.init.data, full.chunks)
      mse = { ...(await decodeFrame(sought.init.data, sought.chunks)), fullPixel: fullMse.pixel, fullError: fullMse.error }
    }

    return {
      videoMimeType: sought.init.info.output.videoMimeType,
      fullGopCount: fullGop.length,
      soughtCount: sought.video.length,
      missingFromSought,
      clampedVideoDts: sought.clampedVideoDts,
      nonMonotonicVideoDts: sought.nonMonotonicVideoDts,
      negativeComposition: sought.negativeComposition,
      mse,
    }
  },

  async indexes(name) {
    const { length, read } = await sourceFor(name)
    const thumbnailer = await makeThumbnailer(common(length, read))
    try {
      const meta = await thumbnailer.init()
      const positions = meta.indexes.map(i => i.pos)
      let backwards = 0
      for (let i = 1; i < positions.length; i++) if (positions[i] < positions[i - 1]) backwards++
      return { length, count: positions.length, maxPos: Math.max(...positions), backwards, last: positions.slice(-1)[0] }
    } finally { await thumbnailer.destroy() }
  },
}

window.harnessReady = true
