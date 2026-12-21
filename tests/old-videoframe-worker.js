// A browser whose VideoFrame is older than the HDR colour names, which an enum the browser does not know makes throw. It
// is asked about them while a file opens, so a throw that escaped would cost the film and not only its previews.
const Native = globalThis.VideoFrame
globalThis.VideoFrame = class extends Native {
  constructor(source, init) {
    if (init?.colorSpace) throw new TypeError("The provided value 'pq' is not a valid enum value of type VideoTransferCharacteristics.")
    super(source, init)
  }
}

await import('/build/worker.js')
