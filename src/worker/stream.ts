import type { Chunk, ReadFunction, ReadVideoOptions, VideoBatch } from './index'

type Request = { kind: 'read' } | { kind: 'video', limits: ReadVideoOptions }
type Output = Chunk | VideoBatch
type Reply = Output | { error: string, rangeError: boolean }
type Range = [offset: number, size: number]

// addTask serializes Wasm calls, including the wait for a cancelled call to unwind.
// There is at most one result and one input range outstanding. Independent attachment
// reads have their own callback. Keep track selection and seeks on the same control queue.
export const openStream = (read: ReadFunction, transferReads: boolean, stopped: AbortSignal) => {
  const { port1: page, port2: worker } = new MessageChannel()
  let finish: ((reply: Reply) => void) | undefined
  page.onmessage = async ({ data }: MessageEvent<Reply | Range>) => {
    if (Array.isArray(data)) {
      try {
        const part = await read(...data)
        page.postMessage(part, part && transferReads ? [part] : [])
      } catch {
        // A detached input buffer cannot be sent. Resume the waiting decoder with a failed read.
        page.postMessage(null)
      }
    } else {
      finish?.(data)
      finish = undefined
    }
  }
  stopped.addEventListener('abort', () => {
    finish = undefined
    page.close()
  })
  const next = <T extends Output>(request: Request) => new Promise<T>((resolve, reject) => {
    page.postMessage(request)
    finish = reply => {
      if ('error' in reply) reject(reply.rangeError ? new RangeError(reply.error) : new Error(reply.error))
      else resolve(reply as T)
    }
  })
  return {
    worker,
    read: () => next<Chunk>({ kind: 'read' }),
    readVideo: (limits: ReadVideoOptions) => next<VideoBatch>({ kind: 'video', limits }),
  }
}

export const serveStream = (port: MessagePort, next: (request: Request) => Promise<Output>): ReadFunction => {
  let supply: ((bytes: ArrayBuffer | null) => void) | undefined
  port.onmessage = async ({ data }: MessageEvent<ArrayBuffer | null | Request>) => {
    if (data === null || data instanceof ArrayBuffer) {
      supply?.(data)
      supply = undefined
      return
    }
    try {
      const output = await next(data)
      const buffers = 'frames' in output
        ? output.frames.flatMap(f => [f.y.buffer, f.u.buffer, f.v.buffer])
        : [output.data, ...(output.subtitles?.flatMap(s => s.bytes ? [s.bytes.buffer] : []) ?? [])]
      port.postMessage(output, buffers)
    } catch (error) {
      port.postMessage({ error: error instanceof Error ? error.message : String(error), rangeError: error instanceof RangeError })
    }
  }
  return (offset, size) => new Promise(resolve => {
    supply = resolve
    port.postMessage([offset, size])
  })
}
