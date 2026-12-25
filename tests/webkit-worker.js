// WebKit 26.5 says that it supports a decoder whose description is none, and then fails at every picture. Chrome says no.
const { isConfigSupported } = VideoDecoder
VideoDecoder.isConfigSupported = async (config) => ({ ...await isConfigSupported.call(VideoDecoder, config), supported: true })

await import('/build/worker.js')
