import { expose, transfer } from 'osra'

// @ts-ignore
import WASMModule from 'libav'
// @ts-ignore
import WASMModuleJSPI from 'libav-jspi'
import { attachmentsAt } from '../attachments'
import { convertsColors, pictureColors, sdrMapper } from '../sdr'

/** FFmpeg colour names (including "unknown" for unspecified values) and visible pixel dimensions. */
type VideoFormat = {
  width: number
  height: number
  bitDepth: number
  chromaSubsampling: '420' | '422' | '444'
  colorRange: 'limited' | 'full'
  colorMatrix: string
  colorPrimaries: string
  colorTransfer: string
  /** The shape of a pixel, wide over high: 1/1 when nothing says it. A broadcast changes it between 4:3 and 16:9. */
  sarNum: number
  sarDen: number
}

/** Input probe. Codec is the FFmpeg name and duration is in seconds.
 * Unknown duration, fps or bit depth is zero. A decoded frame can override the probe. */
export type VideoInfo = VideoFormat & {
  codec: string
  fps: number
  /** Degrees clockwise the picture has to be turned to stand upright. Mirroring is left out. The mp4 output keeps both. */
  rotation: 0 | 90 | 180 | 270
  duration: number
}

/** Each plane owns its storage. Strides count bytes. Ten-bit samples are little-endian uint16. */
export type DecodedVideoFrame = VideoFormat & {
  bitDepth: 8 | 10
  y: Uint8Array<ArrayBuffer>
  u: Uint8Array<ArrayBuffer>
  v: Uint8Array<ArrayBuffer>
  yStride: number
  uStride: number
  vStride: number
  ptsMs: number
  durationMs: number
  generation: number
  /** Whether pictures are missing before this one, since the decoder went on from a keyframe (fromMs). Only a seek gets them. */
  afterGap: boolean
}

/**
 * Read up to maxFrames (default 1) before the exclusive content time untilMs. The first after a seek is the one that is on at
 * its target, which can have come long before it.
 *
 * fromMs is the time the sound has reached, for a reader whose pictures follow it. A decoder that is behind leaves out the
 * pictures no other one needs. When the picture of that time would still come more than 300 ms late, it goes on from a
 * keyframe if that is sooner, which can be one after fromMs. The pictures it decodes on its way to the sound come too, so
 * the one to draw is the last that is due. Such a read ends after about 40 ms of work, with the pictures it has by then, so an
 * empty batch means to ask again.
 */
export type ReadVideoOptions = { maxFrames?: number, untilMs?: number, fromMs?: number }

/** A seek increments generation. On backpressure, consume read() before requesting more video. */
export type ReadVideoResult = {
  frames: DecodedVideoFrame[]
  finished: boolean
  cancelled: boolean
  generation: number
  backpressure: boolean
  /** Where the newest packet of the picture lies in the film, in seconds, and in the file, in bytes. */
  pts: number
  offset: number
}

type FrameInfo = Omit<DecodedVideoFrame, 'y' | 'u' | 'v' | 'yStride' | 'uStride' | 'vStride'>
type FrameBuffers = Omit<DecodedVideoFrame, 'y' | 'u' | 'v'> & { y: ArrayBuffer, u: ArrayBuffer, v: ArrayBuffer }
type EmitFrame = (info: FrameInfo, y: number, u: number, v: number, ys: number, us: number, vs: number) => boolean

// AV_DISPOSITION_* of FFmpeg, and the two it has for a description
const FLAGS = { default: 0x1, original: 0x4, commentary: 0x8, forced: 0x40, hearingImpaired: 0x80, description: 0x20100 }

/**
 * What the file marks a track as. It can mark several as `default`, the track to start with, or none. A `forced` one has only the lines that a
 * viewer needs who understands the sound, such as signs, and a `description` tells what there is to see. Many files say such things in the title
 * alone, and many formats have no marks.
 */
export type TrackFlags = Record<keyof typeof FLAGS, boolean>

const flagsOf = (disposition: number) =>
  Object.fromEntries(Object.entries(FLAGS).map(([name, bits]) => [name, (disposition & bits) !== 0])) as TrackFlags

export type RemuxerInstanceSubtitleFragment =
  | {
    isHeader: boolean
    streamIndex: number
    data: string
    format: string[]
    language: string
    title: string
    disposition: number
    start: number
    end: number
  }

export type SubtitleFragment =
  | {
    type: 'header'
    streamIndex: number
    content: string
    format: string[]
    language: string
    title: string
    flags: TrackFlags
  }
  | {
    type: 'dialogue'
    streamIndex: any
    /** milliseconds from the start of the content, whatever time base the track counts in */
    start: number
    /** milliseconds, like `start` */
    end: number
    dialogueIndex: number
    layer: number
    content: string
    fields: Record<string, string>
  }

export interface ThumbnailReadResult {
  data: Uint8Array
  pts: number
  duration: number
  offset: number
  cancelled: boolean
}

/** what the thumbnail path needs from a file: no muxer, no encoder, no stream map */
export interface ThumbnailInitResult {
  videoInfo: VideoInfo
  duration: number
  videoMimeType: string
  videoExtradata: WASMVector<number>
  indexes: WASMVector<Index>
}

/** `data` is tightly packed RGBA at width * height * 4, the exact shape an ImageData takes */
export interface ThumbnailDecodeResult {
  data: Uint8Array
  width: number
  height: number
  pts: number
  duration: number
  cancelled: boolean
}

/**
 * A keyframe that the file names by itself, by its time in seconds and its place in bytes. A file without such a list, as a transport stream or an
 * mp4 in fragments of more than some megabytes, has only its first ones or none.
 */
export type Index = {
  index: number
  timestamp: number
  pos: number
}

export type Chapter = {
  index: number
  start: number
  end: number
  title: string
}

export type Attachment = {
  filename: string
  mimetype: string
  data: ArrayBuffer
}

type RemuxerInstanceAudioStream = {
  streamIndex: number
  language: string
  title: string
  disposition: number
}

export type AudioStream = Omit<RemuxerInstanceAudioStream, 'disposition'> & { flags: TrackFlags }

export type RemuxerInstanceOptions = {
  video: 'passthrough' | 'software' | 'none'
  resolvedPromise: Promise<void>
  length: number
  bufferSize: number
  audioStreamIndex?: number
  /** codec names the caller's browser accepts in an mp4; anything else is re-encoded to aac */
  audioCodecs?: string[]
}

type ReadFunction = (offset: number, size: number) => Promise<{
  resolved: ArrayBuffer
  rejected: boolean
}>

type WASMReadFunction = (offset: number, size: number) => Promise<{
  resolved: Uint8Array
  rejected: boolean
}>

type WasmChunk = {
  data: Uint8Array
  subtitles: WASMVector<RemuxerInstanceSubtitleFragment>
  offset: number
  pts: number
  duration: number
  cancelled: boolean
  finished: boolean
  generation: number
  backpressure: boolean
  clampedAudioDts: number
  clampedVideoDts: number
}
type Chunk = Omit<WasmChunk, 'data' | 'subtitles'> & { data: ArrayBuffer, subtitles: SubtitleFragment[] }

export interface RemuxerInstance {
  new(options: RemuxerInstanceOptions): RemuxerInstance
  init: (read: WASMReadFunction) => Promise<{
    data: Uint8Array
    attachmentsPos: number
    subtitles: WASMVector<RemuxerInstanceSubtitleFragment>
    audioStreams: WASMVector<RemuxerInstanceAudioStream>
    audioStreamIndex: number
    indexes: WASMVector<Index>
    chapters: WASMVector<Chapter>
    info: {
      input: {
        audioMimeType: string
        duration: number
        formatName: string
        mimeType: string
        videoMimeType: string
      }
      output: {
        audioMimeType: string
        duration: number
        formatName: string
        mimeType: string
        videoMimeType: string
      }
    }
    videoExtradata: WASMVector<number>
    hasAudio: boolean
    videoInfo?: VideoInfo
    timestampOffset: number
  }>
  delete: () => void
  readVideo: (read: WASMReadFunction, maxFrames: number, untilMs: number, fromMs: number, emit: EmitFrame) => Promise<Omit<ReadVideoResult, 'frames'>>
  seek: (read: WASMReadFunction, timestamp: number) => Promise<WasmChunk>
  read: (read: WASMReadFunction) => Promise<WasmChunk>
  initThumbnail: (read: WASMReadFunction) => Promise<ThumbnailInitResult>
  readLines: (read: WASMReadFunction, from: number, to: number) => Promise<WasmChunk>
  readKeyframe: (read: WASMReadFunction, timestamp: number) => Promise<ThumbnailReadResult>
  decodeKeyframe: (read: WASMReadFunction, timestamp: number, width: number, height: number) => Promise<ThumbnailDecodeResult>
  setAudioStreamIndex: (index: number) => void
}

export type Remuxer = {
  new(options: RemuxerInstanceOptions): RemuxerInstance
  initThumbnail: (read: WASMReadFunction) => Promise<{
    /** In seconds, and 0 when the file does not say. */
    duration: number
    videoInfo: VideoInfo
    videoMimeType: string
    videoExtradata: ArrayBuffer
    indexes: Index[]
  }>
  readLines: (read: WASMReadFunction, from: number, to: number) => Promise<SubtitleFragment[]>
  init: (read: WASMReadFunction) => Promise<{
    data: ArrayBuffer
    /** The files that a Matroska film carries, such as its fonts. None of them with `lateAttachments`, for `readAttachments` to read. */
    attachments: Attachment[]
    hasAttachments: boolean
    subtitles: SubtitleFragment[]
    audioStreams: AudioStream[]
    /**
     * The track that plays, -1 for none: the one asked for, else the first that the file marks as its default, else its first. One whose codec
     * this build cannot turn into sound is passed over.
     */
    audioStreamIndex: number
    info: {
      input: {
        audioMimeType: string
        /** In seconds, and 0 when the file does not say. */
        duration: number
        formatName: string
        mimeType: string
        videoMimeType: string
      }
      output: {
        audioMimeType: string
        duration: number
        formatName: string
        mimeType: string
        videoMimeType: string
      }
    }
    chapters: Chapter[]
    /** The keyframes that the file itself lists. None for a recording (.ts, .m2ts, .mpg). */
    indexes: Index[]
    videoExtradata: ArrayBuffer
    hasAudio: boolean
    /** Undefined for a file without a picture, whose `indexes` and `videoExtradata` are empty. */
    videoInfo?: VideoInfo
    /**
     * What the SourceBuffer's timestampOffset is set to, once, before the first append: every fragment, at load and
     * after any seek, carries each track's content time minus this.
     */
    timestampOffset: number
  }>
  destroy: () => void
  seek: (read: WASMReadFunction, timestamp: number) => Promise<Chunk>
  read: (read: WASMReadFunction) => Promise<Chunk>
  readKeyframe: (read: WASMReadFunction, timestamp: number) => Promise<{
    data: ArrayBuffer
    pts: number
    duration: number
    offset: number
    cancelled: boolean
  }>
  decodeKeyframe: (read: WASMReadFunction, timestamp: number, width: number, height: number) => Promise<{
    data: ArrayBuffer
    width: number
    height: number
    pts: number
    duration: number
    cancelled: boolean
  }>
  setAudioStreamIndex: (index: number) => void
}

/**
 * JSPI hands the suspend to the engine, so its build carries no Asyncify instrumentation at all: it
 * remuxes h264-pcm.mkv in 556.1ms where the Asyncify build takes 634.7ms, and its wasm is 2.2 MB smaller.
 * Chrome and Edge have had it since 137 and Firefox since 153; Safari has none, which is the only reason
 * the Asyncify build still ships.
 *
 * Feature-detected rather than UA-sniffed, and detected on `Suspending` specifically because that is the
 * constructor the glue actually calls. Both wasm files must sit at publicPath, since which one is fetched
 * is decided here rather than at build time.
 */
const supportsJSPI = typeof (WebAssembly as { Suspending?: unknown }).Suspending === 'function'

const makeModule = (publicPath: string) =>
  (supportsJSPI ? WASMModuleJSPI : WASMModule)({
    locateFile: (path: string) => `${publicPath}${path.replace('/dist', '')}`,
    print: (text: string) => console.log(text),
    printErr: (text: string) => text.includes('Read error at pos') ? undefined : console.error(text),
  }) as Promise<EmscriptenModule & { Remuxer: RemuxerInstance }>

type WASMVector<T> = {
  size: () => number
  get: (index: number) => T
  delete: () => void
}

// Every vector field embind hands back is a raw-pointer handle over a heap copy that nothing finalizes, so
// reading one without deleting it leaks that copy for the life of the session. Copying out first and then
// deleting is the only shape that is safe on the cancel paths too, which fire on every scrub.
const vectorToArray = <T>(vector: WASMVector<T>) => {
  try {
    return Array.from({ length: vector.size() }, (_, index) => vector.get(index))
  } finally {
    vector.delete()
  }
}

const copyChunk = ({ data, subtitles, ...chunk }: WasmChunk) => {
  if (chunk.cancelled) {
    subtitles.delete()
    throw new Error('Cancelled')
  }
  return {
    ...chunk,
    data: transfer(new Uint8Array(data).buffer),
    subtitles: vectorToArray(subtitles).map(({ isHeader, data, disposition, ...subtitle }) => {
      if (isHeader) throw new Error('Subtitle type is header')
      return { ...subtitle, type: 'dialogue', content: data }
    }),
  }
}

/**
 * Give the module's exceptions their message back.
 *
 * A C++ exception crosses into JS as a bare pointer, so every failure inside the module arrives looking
 * like `78177720`: "no playable video track" and an allocation failure are indistinguishable, and both are
 * unreportable. Emscripten keeps the type and message behind that pointer, and getExceptionMessage reads
 * them back out. A Proxy rather than a wrapper per method, because the methods that need it are every
 * method, including the ones added next.
 *
 * The two builds throw DIFFERENT things and both have to be recognised. `-fexceptions` throws the pointer
 * as a number; `-fwasm-exceptions`, which the JSPI build is required to use, throws a
 * `WebAssembly.Exception`. getExceptionMessage accepts whichever its own build produces, so the value is
 * passed straight through and only the guard has to know about both. Checking only for a number is what
 * made the JSPI build report `No playable video track` as an opaque object.
 */
const withReadableErrors = <T extends object>(module: EmscriptenModule, instance: T): T => {
  const isWasmException = (error: unknown) =>
    typeof WebAssembly.Exception === 'function' && error instanceof WebAssembly.Exception
  const describe = (error: unknown) => {
    if (typeof error !== 'number' && !isWasmException(error)) return error
    const [type, message] = (module as { getExceptionMessage?: (thrown: unknown) => string[] }).getExceptionMessage?.(error) ?? []
    if (!message) return new Error(`libav threw at ${error}`)
    return new Error(type && type !== 'std::runtime_error' ? `${type}: ${message}` : message)
  }
  return new Proxy(instance, {
    get: (target, property, receiver) => {
      const value = Reflect.get(target, property, receiver)
      if (typeof value !== 'function') return value
      return (...args: unknown[]) => {
        try {
          const result = value.apply(target, args)
          return result instanceof Promise ? result.catch((error: unknown) => { throw describe(error) }) : result
        } catch (error) {
          throw describe(error)
        }
      }
    },
  })
}

/** Previews are drawn as the film is shown, pixel shape and turn included, as large as fits this box. */
const THUMBNAIL_WIDTH = 355
const THUMBNAIL_HEIGHT = 200

const makeThumbnail = (info: VideoInfo) => {
  const sideways = info.rotation % 180 !== 0
  const [boxWidth, boxHeight] = sideways ? [THUMBNAIL_HEIGHT, THUMBNAIL_WIDTH] : [THUMBNAIL_WIDTH, THUMBNAIL_HEIGHT]
  const shape = info.width && info.height ? info.width * info.sarNum / info.sarDen / info.height : 16 / 9
  // the picture before its turn
  const width = Math.max(1, Math.round(Math.min(boxWidth, boxHeight * shape)))
  const height = Math.max(1, Math.round(Math.min(boxHeight, boxWidth / shape)))
  const canvas = new OffscreenCanvas(sideways ? height : width, sideways ? width : height)
  const context = canvas.getContext('2d')
  if (!context) throw new Error('OffscreenCanvas not supported')
  const draw = (picture: CanvasImageSource) => {
    context.translate(canvas.width / 2, canvas.height / 2)
    context.rotate(info.rotation * Math.PI / 180)
    context.drawImage(picture, -width / 2, -height / 2, width, height)
    context.resetTransform()
  }
  return { canvas, context, width, height, draw }
}

const resolvers = {
  makeRemuxer: async (
    { publicPath, length, bufferSize, audioStreamIndex, audioCodecs, video }:
    {
      publicPath: string
      video: 'passthrough' | 'software' | 'none'
      length: number
      bufferSize: number
      audioStreamIndex?: number
      /** codec names the caller's browser accepts in an mp4; anything else is re-encoded to aac */
      audioCodecs?: string[]
    }
  ) => {
    // this module should not be destructured as the HEAPU8 variable changes if the heap needs to grow
    const module = await makeModule(publicPath)
    const _remuxer = withReadableErrors(module, new module.Remuxer({ video, resolvedPromise: Promise.resolve(), length, bufferSize, audioStreamIndex, audioCodecs }))
    let attachmentsPos = -1
    const remuxer = {
      initThumbnail: (read) => _remuxer.initThumbnail(read).then((result: ThumbnailInitResult) => ({
        duration: result.duration,
        videoInfo: result.videoInfo,
        videoMimeType: result.videoMimeType,
        videoExtradata: new Uint8Array(vectorToArray(result.videoExtradata)).buffer,
        indexes: vectorToArray(result.indexes).map(({ index, timestamp, pos }) => ({ index, timestamp, pos })),
      })),
      readLines: (read, from, to) => _remuxer.readLines(read, from, to).then((lines: WasmChunk) => copyChunk(lines).subtitles),
      init: (read) => _remuxer.init(read).then((
        { data, videoExtradata, attachmentsPos: pos, subtitles, audioStreams, indexes, chapters, ...result }
      ) => ({
        ...result,
        attachments: [],
        hasAttachments: (attachmentsPos = pos) >= 0,
        data: transfer(new Uint8Array(data).buffer),
        videoExtradata: new Uint8Array(vectorToArray(videoExtradata)).buffer,
        subtitles: vectorToArray(subtitles).map(({ isHeader, data, disposition, ...subtitle }) => ({
          ...subtitle,
          type: isHeader ? 'header' : 'dialogue',
          content: data,
          flags: flagsOf(disposition),
        })),
        audioStreams: vectorToArray(audioStreams).map(({ disposition, ...stream }) => ({ ...stream, flags: flagsOf(disposition) })),
        indexes: vectorToArray(indexes),
        chapters: vectorToArray(chapters),
      })),
      destroy: () => _remuxer.delete(),
      seek: (read, timestamp) => _remuxer.seek(read, timestamp).then(copyChunk),
      read: read => _remuxer.read(read).then(copyChunk),
      readKeyframe: (read, timestamp) =>
        _remuxer.readKeyframe(read, timestamp)
          .then(result => {
            if (result.cancelled) throw new Error('Cancelled')
            const typedArray = new Uint8Array(result.data.byteLength)
            typedArray.set(result.data)
            return {
              data: typedArray.buffer,
              pts: result.pts,
              duration: result.duration,
              offset: result.offset,
              cancelled: result.cancelled
            }
          }),
      decodeKeyframe: (read, timestamp, width, height) =>
        _remuxer.decodeKeyframe(read, timestamp, width, height)
          .then((result: ThumbnailDecodeResult) => {
            if (result.cancelled) throw new Error('Cancelled')
            // copied off the wasm heap before anything can grow it out from under the view
            const typedArray = new Uint8Array(result.data.byteLength)
            typedArray.set(result.data)
            return {
              data: typedArray.buffer,
              width: result.width,
              height: result.height,
              pts: result.pts,
              duration: result.duration,
              cancelled: result.cancelled
            }
          }),
      setAudioStreamIndex: (index) => _remuxer.setAudioStreamIndex(index)
    } as Remuxer

    // FFmpeg goes back to the first pictures once it has read an index at the end of the file (Matroska, many mp4). They are in the
    // first block, or in the next one when many fonts are in front of them, so both are kept rather than fetched twice.
    const kept: { from: number, bytes: Uint8Array }[] = []
    const readToWasmRead = (read: ReadFunction) => async (offset: number, size: number) => {
      const block = kept.find(({ from, bytes }) => from <= offset && offset < from + bytes.length)
      if (block) return { resolved: block.bytes.subarray(offset - block.from, offset - block.from + size), rejected: false }
      try {
        const { resolved, rejected } = await read(offset, size)
        // never more than was asked for: FFmpeg's buffer holds no more
        const bytes = new Uint8Array(resolved).subarray(0, size)
        if (!rejected && kept.length < 2) kept.push({ from: offset, bytes })
        return { resolved: bytes, rejected }
      } catch {
        return { resolved: new Uint8Array(0), rejected: true }
      }
    }

    let videoFrameResolve: ((value: VideoFrame) => void) | undefined
    let videoFrameReject: ((reason?: any) => void) | undefined
    let decoderConfig: VideoDecoderConfig | undefined
    // WebCodecs is needed by readKeyframe and by nothing else here: demuxing and remuxing are pure wasm.
    // So none of it may be touched while building a remuxer, or a browser without WebCodecs (Firefox for
    // Android) loses PLAYBACK to a thumbnail feature it never asked for. It is built on first use instead.
    const hasWebCodecs = typeof VideoDecoder !== 'undefined' && typeof EncodedVideoChunk !== 'undefined'
    // decided in init(), once the codec is known: only a SOFTWARE WebCodecs decoder is usable here
    let useWebCodecs = false
    // an output with no waiter must be closed or the hw decoder's output pool exhausts
    const makeDecoder = () => new VideoDecoder({
      output: (output) => {
        if (videoFrameResolve) videoFrameResolve(output)
        else output.close()
        videoFrameResolve = undefined
        videoFrameReject = undefined
      },
      error: (err) => {
        videoFrameReject?.(err)
        videoFrameResolve = undefined
        videoFrameReject = undefined
      }
    })
    let videoDecoder: VideoDecoder | undefined
    let videoInfo: VideoInfo | undefined
    let thumbnail: ReturnType<typeof makeThumbnail> | undefined
    const ensureThumbnail = () => thumbnail ??= makeThumbnail(videoInfo!)

    // hw decoders repeat the first frame under this one-keyframe-per-flush pattern, so a software decoder
    // is not a preference here, it is the only correct one. Falling back to a HARDWARE one was silently
    // wrong: measured on Chrome 146, hevc main and main10 are supported but never with prefer-software, so
    // every hevc thumbnail came back as the first frame of the file. libav decodes it correctly instead.
    //
    // HDR and BT.2020 pictures come from libav too, since it hands over the file's own codes. What a WebCodecs frame
    // draws as depends on the browser and the codec: WebKit 626 converts VP9 and AV1 but not hevc, Chromium converts
    // VP9 only when told, Firefox nothing (2026-12-22). Only av1 has no decoder in this build.
    const chooseDecoder = async (codec: string, description: ArrayBuffer, info: VideoInfo) => {
      const mapper = sdrMapper(info)
      const colorSpace = mapper && pictureColors(info)
      if (colorSpace && convertsColors(colorSpace)) tagged = colorSpace
      else toSdr = mapper
      if (!hasWebCodecs || (mapper && !codec.startsWith('av01'))) return
      // The header of H.264 and HEVC in a transport stream begins with zeros. It is no description, though WebKit 26.5 takes it for one.
      // Without any, Chromium 159 refuses the keyframes of open groups, and never answers for those that are stored in two halves
      if (new Uint8Array(description)[0] === 0) return
      // a small film without colour tags has to look like its mp4, which says BT.601. Chromium 151 goes by it, Firefox and Safari do not
      const matrix = toSdr ? 'bt709' : info.colorMatrix === 'unknown' && info.width < 1280 && info.height <= 576 ? 'smpte170m' : undefined
      const swConfig: VideoDecoderConfig = {
        codec, description, hardwareAcceleration: 'prefer-software',
        // Safari up to 26.0 fails at H.264 films without them, from 18.4 on only at some, such as 1920x1080
        codedWidth: info.width, codedHeight: info.height,
        // Firefox names its frames after this, and converts none. Safari 26 goes by the file, for `converted` to read.
        colorSpace: matrix && { primaries: 'bt709', transfer: 'bt709', matrix },
      }
      useWebCodecs = await VideoDecoder.isConfigSupported(swConfig).then(res => res.supported === true, () => false)
      if (useWebCodecs) decoderConfig = swConfig
    }

    // How an HDR or BT.2020 picture becomes SDR: tagged with its colours, so that the browser converts it as it does the
    // film, or by `toSdr` where the browser leaves that out. Chrome also adapts a film to its MaxCLL, which no tag carries.
    let tagged: VideoColorSpaceInit | undefined
    let toSdr: ReturnType<typeof sdrMapper>
    const thumbnailPng = async (picture: VideoFrame | ImageBitmap) => {
      const { canvas, context, draw } = ensureThumbnail()
      // Safari 26 converts a frame its own decoder tagged (AV1, on a device with a chip for it), though not one tagged here
      const converted = 'colorSpace' in picture && (picture.colorSpace.primaries as string) === 'bt2020'
      draw(picture)
      picture.close()
      if (toSdr && !converted) {
        const image = context.getImageData(0, 0, canvas.width, canvas.height)
        const { data } = image
        for (let i = 0; i < data.length; i += 4) {
          const [r, g, b] = toSdr(data[i]! / 255, data[i + 1]! / 255, data[i + 2]! / 255)
          data[i] = r * 255
          data[i + 1] = g * 255
          data[i + 2] = b * 255
        }
        context.putImageData(image, 0, 0)
      }
      return (await canvas.convertToBlob()).arrayBuffer()
    }

    // Track selection may arrive while wasm is suspended in a range read.
    // Enter the module only when the serialized init or seek applies it.
    let pendingAudioIndex: number | undefined
    const applyAudioIndex = () => {
      if (pendingAudioIndex === undefined) return
      remuxer.setAudioStreamIndex(pendingAudioIndex)
      pendingAudioIndex = undefined
    }

    return {
      destroy: async () => {
        if (videoDecoder && videoDecoder.state !== 'closed') videoDecoder.close()
        remuxer.destroy()
      },
      init: async (read: ReadFunction) => {
        applyAudioIndex()
        const initResult = await remuxer.init(readToWasmRead(read))
        videoInfo = initResult.videoInfo
        if (video === 'passthrough' && videoInfo) await chooseDecoder(initResult.info.input.videoMimeType, initResult.videoExtradata, videoInfo)
        return initResult
      },
      // not a call into the module, so it runs beside those and a seek does not end it
      readAttachments: async (read: ReadFunction) => (await attachmentsAt(readToWasmRead(read), attachmentsPos, length, bufferSize))
        .map(({ data, ...attachment }) => ({ ...attachment, data: transfer(data) })),
      initThumbnail: async (read: ReadFunction) => {
        const initResult = await remuxer.initThumbnail(readToWasmRead(read))
        videoInfo = initResult.videoInfo
        await chooseDecoder(initResult.videoMimeType, initResult.videoExtradata, initResult.videoInfo)
        return initResult
      },
      readLines: (read: ReadFunction, from: number, to: number) => remuxer.readLines(readToWasmRead(read), from, to),
      seek: (read: ReadFunction, timestamp: number) => {
        applyAudioIndex()
        return remuxer.seek(readToWasmRead(read), timestamp)
      },
      read: (read: ReadFunction) => remuxer.read(readToWasmRead(read)),
      readVideo: async (read: ReadFunction, { maxFrames = 1, untilMs = Infinity, fromMs = -Infinity }: ReadVideoOptions) => {
        if (!Number.isSafeInteger(maxFrames) || maxFrames <= 0 || maxFrames > 0x7fffffff || [untilMs, fromMs].some(Number.isNaN))
          throw new RangeError('Invalid video read limits')
        const frames: FrameBuffers[] = []
        let batchBytes = 0
        const emit: EmitFrame = (info, y, u, v, ys, us, vs) => {
          const bytes = info.bitDepth === 10 ? 2 : 1
          const yStride = info.width * bytes
          const uStride = info.chromaSubsampling === '444' ? yStride : Math.ceil(info.width / 2) * bytes
          const rows = info.chromaSubsampling === '420' ? Math.ceil(info.height / 2) : info.height
          const heap = module.HEAPU8
          const plane = (ptr: number, stride: number, width: number, height: number) => {
            const out = new Uint8Array(width * height)
            if (stride === width) out.set(heap.subarray(ptr, ptr + out.length))
            else for (let row = 0; row < height; ++row, ptr += stride)
              out.set(heap.subarray(ptr, ptr + width), row * width)
            return transfer(out.buffer)
          }
          frames.push({
            ...info, yStride, uStride, vStride: uStride,
            y: plane(y, ys, yStride, info.height),
            u: plane(u, us, uStride, rows),
            v: plane(v, vs, uStride, rows),
          })
          batchBytes += yStride * info.height + 2 * uStride * rows
          return batchBytes >= 32 * 1024 * 1024
        }
        const result = await _remuxer.readVideo(readToWasmRead(read), maxFrames, untilMs, fromMs, emit)
        return { ...result, frames }
      },
      setAudioStreamIndex: async (index: number) => { pendingAudioIndex = index },
      readKeyframe: async (read: ReadFunction, timestamp: number) => {
        // libav decodes and scales the keyframe itself whenever WebCodecs cannot do it CORRECTLY: either
        // it is absent entirely (Firefox for Android) or it only offers a hardware decoder for this codec,
        // which repeats the first frame. The build already carries h264, hevc and swscale, so this costs
        // nothing extra and the caller cannot tell the paths apart. Slower, which is right for a preview.
        if (!useWebCodecs) {
          const { width, height } = ensureThumbnail()
          const { data } = await remuxer.decodeKeyframe(readToWasmRead(read), timestamp, width, height)
          const rgba = new Uint8ClampedArray(data)
          return thumbnailPng(tagged
            ? new VideoFrame(rgba, { format: 'RGBA', codedWidth: width, codedHeight: height, timestamp: 0, colorSpace: tagged })
            : await createImageBitmap(new ImageData(rgba, width, height)))
        }
        const readResult = await remuxer.readKeyframe(readToWasmRead(read), timestamp)
        if (!readResult.data?.byteLength) throw new Error('empty keyframe data')
        // a decode error closes the VideoDecoder permanently, so recreate it here or every later readKeyframe call fails
        if (!videoDecoder || videoDecoder.state === 'closed') videoDecoder = makeDecoder()
        if (videoDecoder.state === 'unconfigured') {
          if (!decoderConfig) throw new Error('decoder not configured')
          videoDecoder.configure(decoderConfig)
        }
        const videoFramePromise = new Promise<VideoFrame>((resolve, reject) => {
          videoFrameResolve = resolve
          videoFrameReject = reject
        })
        videoDecoder.decode(new EncodedVideoChunk({
          type: "key",
          timestamp: readResult.pts,
          duration: readResult.duration,
          data: readResult.data
        }))
        const [videoFrame] = await Promise.all([videoFramePromise, videoDecoder.flush()])
        return thumbnailPng(videoFrame)
      }
    }
  }
}

export type Resolvers = typeof resolvers

expose(resolvers, { transport: globalThis })
