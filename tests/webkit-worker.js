// WebKit 26.5 says that it supports a decoder whose description is none, and then fails at every picture. Chrome says no.
const { isConfigSupported } = VideoDecoder
VideoDecoder.isConfigSupported = async (config) => ({ ...await isConfigSupported.call(VideoDecoder, config), supported: true })

// and up to 26.0 it fails at H.264 and HEVC films when it was not told their size, a late 26.0 only at some
const { configure } = VideoDecoder.prototype
VideoDecoder.prototype.configure = function (config) {
  if (!config.codedWidth || !config.codedHeight) throw new Error('the decoder was not told the size')
  return configure.call(this, config)
}

await import('/build/worker.js')
