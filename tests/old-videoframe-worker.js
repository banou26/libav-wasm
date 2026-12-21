// A browser whose VideoFrame is older than the HDR colour names, which an enum the browser does not know makes throw. It
// is asked about them while a file opens, so a throw that escaped would cost the film and not only its previews.
const Native = globalThis.VideoFrame
globalThis.VideoFrame = class extends Native {
  constructor(source, init) {
    if (init?.colorSpace) throw new TypeError("The provided value 'pq' is not a valid enum value of type VideoTransferCharacteristics.")
    super(source, init)
  }
}

// Firefox names a decoded frame after the colours its decoder was given, and that name tells whether the frame still has to
// be converted. So the decoder has to be given SDR ones, which makes no difference to the browser this suite runs in.
const { configure } = VideoDecoder.prototype
VideoDecoder.prototype.configure = function (config) {
  if (config.colorSpace?.primaries !== 'bt709') throw new Error('the decoder was not given SDR colours')
  return configure.call(this, config)
}

await import('/build/worker.js')
