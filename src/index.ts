import type { Attachment, Index, Resolvers, ReadVideoOptions, ReadVideoResult } from './worker'
export type { Attachment, DecodedVideoFrame, ReadVideoOptions, ReadVideoResult, VideoInfo } from './worker'

import { MediaSource } from '@banou/ponyfill/media-source'
import { expose, transfer } from 'osra'
export * from './utils'
export { sdrMapper } from './sdr'

/**
 * The codecs a browser might take in an mp4, and the string to ask about each one by.
 *
 * `MediaSource.isTypeSupported` is the oracle, and `canPlayType` is NOT a substitute: Chrome answers
 * "probably" for mp3 in mp4 and then refuses the same type in MediaSource, so trusting the element would
 * pass through audio that never decodes.
 */
const AUDIO_PROBES: readonly (readonly [string, string])[] = [
  ['aac', 'audio/mp4; codecs="mp4a.40.2"'],
  ['opus', 'audio/mp4; codecs="opus"'],
  ['flac', 'audio/mp4; codecs="flac"'],
  ['ac3', 'audio/mp4; codecs="ac-3"'],
  ['eac3', 'audio/mp4; codecs="ec-3"'],
]

/** what every build passed through before the browser was asked, and the answer when it cannot be */
const DEFAULT_AUDIO_CODECS = ['aac', 'opus', 'flac']

/**
 * Which audio codecs this browser will accept in an mp4, asked rather than assumed.
 *
 * Transcoding costs the majority of a seek on the files that need it, and it exists only because a
 * browser will not take the codec. That answer is not fixed: the same Chrome takes ec-3 on Windows and
 * refuses it on Linux, so a hardcoded list transcodes for everyone to satisfy the strictest browser.
 *
 * Narrows rather than widens on any doubt. A browser handed a codec it cannot decode fails as silent
 * audio, not as an error, which is far worse than a transcode that was not needed.
 */
export const supportedAudioCodecs = (): string[] => {
  const supported = AUDIO_PROBES
    .filter(([, type]) => { try { return MediaSource.isTypeSupported(type) } catch { return false } })
    .map(([name]) => name)
  // a browser that says no to aac is answering wrong, not describing itself
  return supported.includes('aac') ? supported : [...DEFAULT_AUDIO_CODECS]
}

export type MakeTransmuxerOptions = {
  /** Path that will be used to locate the .wasm file imported from the worker */
  publicPath: string
  /** Path that will be used to locate the javascript worker file */
  workerUrl: string
  workerOptions?: WorkerOptions
  read: (offset: number, size: number) => Promise<ArrayBuffer>
  length: number
  /** how much the demuxer reads ahead; defaults to 2.5 MB for a remuxer and 1 MB for a thumbnailer */
  bufferSize?: number
  /**
   * Default passthrough muxes video. Software decodes YUV via readVideo and muxes audio alone. None drops the video and
   * muxes audio alone, for a caller that only listens: no readVideo, no readKeyframe. It alone opens a file without a
   * picture, such as a song.
   */
  video?: 'passthrough' | 'software' | 'none'
  /** Input stream index of the audio track to mux; defaults to the first audio stream */
  audioStreamIndex?: number
  /**
   * Set false to copy each read across to the worker instead of handing it over. Defaults to true.
   *
   * `read` gives up ownership of the buffer it returns: it is DETACHED once handed over, so a consumer
   * answering out of its own cache has to return a copy rather than the bytes it keeps. That is the
   * normal shape already (a fetch, a worker transfer, a slice all produce a fresh buffer), and moving
   * rather than cloning measured 15% off a session, since the whole payload crosses the hop every read.
   */
  transferReads?: boolean
  /**
   * Audio codecs to pass through instead of re-encoding, by the names `supportedAudioCodecs` returns.
   * Defaults to asking this browser. Pass a narrower list to override, never a wider one than the
   * playback target can decode.
   */
  audioCodecs?: string[]
  /**
   * The files that a Matroska film carries, such as its fonts, can be many MB in front of its first picture, and `init` reads all of
   * them before it answers. Set true to have it leave them to `readAttachments`.
   */
  lateAttachments?: boolean
}

const withAbort = async <T>(signal: AbortSignal, task: Promise<T>): Promise<T> => {
  let abort: () => void
  const aborted = new Promise<never>((_, reject) => {
    abort = () => reject(new Error(signal.reason))
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort)
  })
  try { return await Promise.race([aborted, task]) }
  finally { signal.removeEventListener('abort', abort!) }
}

// One transferred buffer from the worker, in the order of the three doubles in C++ Index.
const unpackIndexes = (buffer: ArrayBuffer) => {
  const values = new Float64Array(buffer)
  const indexes: Index[] = []
  for (let i = 0; i < values.length; i += 3)
    indexes.push({ index: values[i], timestamp: values[i + 1], pos: values[i + 2] })
  return indexes
}

/**
 * The worker, the wasm instance and the serialized task queue that both public entry points share.
 *
 * Split out because a thumbnailer and a remuxer need identical plumbing and nothing else in common: only
 * which wasm entry point they open the file with, and which calls they then expose.
 */
const makeSession = async ({
  publicPath,
  workerUrl,
  workerOptions,
  read,
  length,
  bufferSize,
  audioStreamIndex,
  audioCodecs,
  video = 'passthrough',
  transferReads = true
}: MakeTransmuxerOptions & { bufferSize: number }) => {
  const worker = new Worker(workerUrl, workerOptions)

  // A worker that cannot be loaded, or fails outside of a call, leaves every call without an answer.
  const failure = new AbortController()
  const connection = new AbortController()
  worker.addEventListener('error', ({ message }) => {
    worker.terminate()
    failure.abort(message ? `The worker failed: ${message}` : `The worker could not be loaded: ${workerUrl}`)
    connection.abort()
  })
  const answer = <T>(call: Promise<T>) => withAbort(failure.signal, call)

  /**
   * The one way transferring can go wrong, said out loud instead of left to be debugged.
   *
   * A consumer that answers out of its own cache hands back a buffer we detached on an earlier read, and
   * a detached buffer reports zero bytes. ffmpeg reads zero bytes as EOF, so the file silently truncates
   * at whatever offset that happened rather than failing anywhere near the cause. Zero bytes at or past
   * the end of the file is ordinary EOF and says nothing, so only a short read BEFORE the end is a tell.
   */
  let warnedDetached = false
  const warnIfDetached = (buffer: ArrayBuffer, offset: number) => {
    if (warnedDetached || !transferReads || buffer.byteLength > 0 || offset >= length) return
    warnedDetached = true
    console.warn(
      `libav-wasm: read(${offset}) returned 0 bytes, ${length - offset} bytes before the end of the file. `
      + 'Reads are transferred, so the buffer read() returns is detached in the caller and handing back '
      + 'bytes you keep returns that same detached buffer. Return a copy, or pass transferReads: false.'
    )
  }

  const readRange = async (signal: AbortSignal | undefined, source: typeof read, offset: number, size: number) => {
    if (signal && !signal.aborted) {
      try {
        const buffer = await withAbort(signal, source(offset, size))
        warnIfDetached(buffer, offset)
        const owned = buffer instanceof ArrayBuffer ? buffer : new Uint8Array(buffer).buffer
        return { resolved: transferReads ? transfer(owned) : owned, rejected: false }
      } catch { /* FFmpeg receives a failed read */ }
    }
    return { resolved: new ArrayBuffer(0), rejected: true }
  }

  // Send one callback to the worker for the life of the stream. Only the running call can use it, even
  // while its caller has already received Cancelled and the next seek is waiting for FFmpeg to return.
  let active: AbortSignal | undefined
  const start = async () => {
    const { makeRemuxer } = await expose<Resolvers>({}, { transport: worker, unregisterSignal: connection.signal })
    return makeRemuxer({
      publicPath,
      read: (offset: number, size: number) => readRange(active, read, offset, size),
      length,
      bufferSize,
      audioStreamIndex,
      video,
      audioCodecs: audioCodecs ?? supportedAudioCodecs()
    })
  }
  const remuxer = await answer(start()).catch((error) => {
    worker.terminate()
    throw error
  })

  const controllers = new Set<AbortController>()
  let destroying: Promise<void> | undefined
  // settles when the module is free: one call at a time, in order
  let idle: Promise<unknown> = Promise.resolve()

  // A string, not the default error: Chrome keeps every function on the stack an error was made on until something
  // reads its `stack`, and osra keeps the signal, so a player closed during a read stayed in memory.
  const cancel = () => {
    for (const controller of controllers) controller.abort('Cancelled')
    controllers.clear()
  }

  const release = () => { active = undefined }
  // An aborted call answers at once, but keeps the module until FFmpeg, still suspended in avio_read, returns.
  const addTask = <T>(func: () => Promise<T>, interrupt = true): Promise<T> => {
    if (destroying) return Promise.reject(new Error('Remuxer destroyed'))
    if (interrupt) cancel()
    const controller = new AbortController()
    controllers.add(controller)
    const task = idle.then(() => {
      if (controller.signal.aborted) throw new Error('Cancelled')
      active = controller.signal
      return answer(func())
    })
    idle = task.then(release, release)
    return withAbort(controller.signal, task).finally(() => controllers.delete(controller))
  }

  // for what is read beside the calls into the module
  const ended = new AbortController()
  const destroy = () => destroying ??= (async () => {
    ended.abort('Cancelled')
    cancel()
    await idle
    try { if (!failure.signal.aborted) await answer(remuxer.destroy()) } finally { worker.terminate(); connection.abort() }
  })()

  const readAttachments = (source = read): Promise<Attachment[]> =>
    withAbort(ended.signal, answer(remuxer.readAttachments((offset, size) => readRange(ended.signal, source, offset, size))))

  return { worker, remuxer, readAttachments, answer, addTask, destroy }
}

export const makeRemuxer = async (options: MakeTransmuxerOptions) => {
  const { worker, remuxer, readAttachments, answer, addTask, destroy } = await makeSession({
    ...options,
    bufferSize: options.bufferSize ?? 2_500_000
  })

  const software = options.video === 'software'
  return {
    worker,
    init: () => addTask(async () => {
      const { indexes, ...metadata } = await remuxer.init()
      const result = { ...metadata, indexes: unpackIndexes(indexes) }
      if (options.lateAttachments || !result.hasAttachments) return result
      return { ...result, attachments: await remuxer.readAttachments() }
    }),
    /**
     * The files that a Matroska film carries, after `init`. They are read beside the film, with `read` if that is given, and only `destroy`
     * ends it.
     */
    readAttachments,
    destroy,
    /** Content time in seconds in every mode. */
    seek: (timestamp: number) => addTask(() => remuxer.seek(timestamp)),
    /** In software mode, drain readVideo when backpressure is set, then retry. */
    read: () => addTask(() => remuxer.read(), !software),
    /** Software mode only. Each returned plane owns a separate transferable buffer. */
    readVideo: (limits: ReadVideoOptions = {}): Promise<ReadVideoResult> => addTask(async () => {
      const result = await remuxer.readVideo(limits)
      return {
        ...result,
        frames: result.frames.map(({ y, u, v, ...frame }) => ({
          ...frame, y: new Uint8Array(y), u: new Uint8Array(u), v: new Uint8Array(v)
        }))
      }
    }, false),
    /** As the thumbnailer's readKeyframe, for a remuxer that is never read or sought. */
    readKeyframe: (timestamp: number) => software || options.video === 'none'
      ? Promise.reject<ArrayBuffer>(new Error('Use makeThumbnailer for thumbnails unless video is passed through'))
      : addTask(() => remuxer.readKeyframe(timestamp)),
    /** Takes effect on the next seek */
    setAudioStreamIndex: async (index: number) => {
      // a call made just before starts in a microtask, and is not the next one
      await Promise.resolve()
      return answer(remuxer.setAudioStreamIndex(index))
    }
  }
}

/** Playback session owning one serialized worker and demuxer. */
export type Remuxer = Awaited<ReturnType<typeof makeRemuxer>>
/** Includes input video metadata even when the mp4 output is audio only, for a file that has a picture. */
export type RemuxerInitResult = Awaited<ReturnType<Remuxer['init']>>
/** Media chunk, subtitle events and per-reader flow control. Times are in seconds. */
export type ReadResult = Awaited<ReturnType<Remuxer['read']>>

/**
 * Open a file for thumbnails only. No output muxer, no encoder, no stream map, no header.
 *
 * `readKeyframe` seeks BACKWARD on the input, which an output muxer cannot follow, so a remuxer that also
 * served thumbnails could only be kept correct by never doing both on one instance. There is no muxer here
 * to damage. It also opens files whose audio the muxer refuses outright, which a remuxer cannot.
 */
export const makeThumbnailer = async (options: MakeTransmuxerOptions) => {
  const { worker, remuxer, addTask, destroy } = await makeSession({
    ...options,
    bufferSize: options.bufferSize ?? 1_000_000
  })

  return {
    worker,
    init: () => addTask(async () => {
      const { indexes, ...metadata } = await remuxer.initThumbnail()
      return { ...metadata, indexes: unpackIndexes(indexes) }
    }),
    /**
     * A PNG of the keyframe at or before `timestamp`, in seconds. It is upright and in the shape the film is shown in, and
     * as large as fits 355 by 200 pixels.
     */
    readKeyframe: (timestamp: number) => addTask(() => remuxer.readKeyframe(timestamp)),
    /**
     * The subtitle lines of all tracks that begin between `from`, or the keyframe before it, and `to`, in seconds. A film that is played from a
     * keyframe on never reads the line that began before it and is still on there.
     */
    readLines: (from: number, to: number) => addTask(() => remuxer.readLines(from, to)),
    destroy
  }
}
