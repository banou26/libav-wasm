// Start the normal worker module after choosing its feature detection path, as in no-jspi-worker.js.
self.onmessage = async ({ data: { jspi, source, repeats, port } }) => {
  self.onmessage = null
  let module, bench
  try {
    if (!jspi) delete WebAssembly.Suspending
    if (jspi !== (typeof WebAssembly.Suspending === 'function')) throw Error('Wrong JSPI path')
    const { makeModule } = await import('/build/worker.js')
    module = await makeModule('/build/')
    if (!module.DecodeBench) throw Error('Rebuild with BENCH=1')
    bench = new module.DecodeBench({
      resolvedPromise: Promise.resolve(), length: source.byteLength, bufferSize: 2_500_000,
    })
    const decoder = await bench.prepare(async (offset, size) => ({
      resolved: new Uint8Array(source, Number(offset), Math.min(size, source.byteLength - Number(offset))),
      rejected: false,
    }))
    const planes = []
    let mode
    const send = (index, width, rows, stride, view) => {
      if (!(view.buffer instanceof ArrayBuffer)) throw Error('Expected unshared WASM memory')
      if (width === stride) planes.push(view.slice().buffer)
      else {
        const packed = new Uint8Array(width * rows)
        for (let row = 0; row < rows; row++) {
          packed.set(view.subarray(row * stride, row * stride + width), row * width)
        }
        planes.push(packed.buffer)
      }
      if (index === (mode === 'rgba' ? 0 : 2)) {
        port.postMessage({ planes }, planes)
        planes.length = 0
      }
    }
    if (bench.run('decode', send) !== 120) throw Error('Incomplete warmup')
    for (let i = 0; i < repeats; i++) {
      const modes = ['decode', 'yuv', 'rgba']
      for (let j = 0; j < modes.length; j++) {
        mode = modes[(i + j) % modes.length]
        const start = performance.timeOrigin + performance.now()
        const frames = bench.run(mode, send)
        port.postMessage({ mode, start, frames, decoder })
      }
    }
    port.postMessage({ done: true })
  } catch (error) {
    const native = typeof error === 'number' || error instanceof WebAssembly.Exception
    port.postMessage({ error: native ? module.getExceptionMessage(error).join(' ') : String(error) })
  } finally {
    bench?.delete()
  }
}
