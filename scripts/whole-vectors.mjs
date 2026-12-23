// Safari breaks vectors: when its compiler (JavaScriptCore, seen in WebKit 26.5 and macOS 27.2) puts a small function that has them into one
// that has none, it can keep a vector in a register over a call that leaves only the lower half of it alone. Pictures got black stripes. It
// takes in nothing above 500 bytes, so every smaller function with vectors is made that big, with code that is never run.
import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const SIZE = 501
const CODE_SECTION = 10
const VECTOR = 0xfd
const [RETURN, NOP, END] = [0x0f, 0x01, 0x0b]

const read = (bytes, at) => {
  let value = 0
  for (let scale = 1; ; scale *= 128) {
    const byte = bytes[at++]
    value += (byte & 127) * scale
    if (byte < 128) return [value, at]
  }
}

const number = (value) => {
  const bytes = []
  for (; value > 127; value = Math.floor(value / 128)) bytes.push(value % 128 + 128)
  return Buffer.from([...bytes, value])
}

/** The bodies of the functions of a wasm file, and what stands before and after them. */
export const functions = (bytes) => {
  for (let at = 8, size, start; at < bytes.length; at = start + size) {
    [size, start] = read(bytes, at + 1)
    if (bytes[at] !== CODE_SECTION) continue
    const bodies = []
    let [count, next] = read(bytes, start)
    while (count--) {
      const [length, body] = read(bytes, next)
      next = body + length
      bodies.push(bytes.subarray(body, next))
    }
    return { before: bytes.subarray(0, at), bodies, after: bytes.subarray(next) }
  }
  throw new Error('This file has no functions')
}

/** Whether Safari can take a function with vectors into another. The byte can mean something else too, which only costs a few bytes. */
export const canBreak = (body) => body.length < SIZE && body.includes(VECTOR)

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  for (const file of process.argv.slice(2)) {
    const { before, bodies, after } = functions(await readFile(file))
    const code = Buffer.concat([number(bodies.length), ...bodies.flatMap((body) => {
      const whole = canBreak(body)
        ? Buffer.concat([body.subarray(0, -1), Buffer.from([RETURN]), Buffer.alloc(SIZE - body.length - 1, NOP), Buffer.from([END])])
        : body
      return [number(whole.length), whole]
    })])
    const bytes = Buffer.concat([before, Buffer.from([CODE_SECTION]), number(code.length), code, after])
    if (!WebAssembly.validate(bytes)) throw new Error(`${file} is not valid any more`)
    await writeFile(file, bytes)
  }
}
