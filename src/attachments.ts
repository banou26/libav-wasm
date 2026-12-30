import type { Attachment } from './worker'

const ATTACHMENTS = 0x1941a469
const ATTACHED_FILE = 0x61a7
const FILE_NAME = 0x466e
const FILE_MIME_TYPE = 0x4660
const FILE_DATA = 0x465c

/** The zeros its first byte begins with say how many bytes a number has. An id is read with the bit behind them, a length without it. */
const numberAt = (bytes: Uint8Array, at: number, isId = false) => {
  const first = bytes[at] ?? 0
  const size = Math.clz32(first) - 23
  let value = isId ? first : first & (0xff >> size)
  for (let i = 1; i < size; i++) value = value * 256 + (bytes[at + i] ?? 0)
  return { value, end: at + size }
}

/** The elements that lie side by side in a part of a Matroska file (RFC 8794). */
const elementsOf = (bytes: Uint8Array) => {
  const elements: { id: number, content: Uint8Array }[] = []
  for (let at = 0; at < bytes.length;) {
    const id = numberAt(bytes, at, true)
    const length = numberAt(bytes, id.end)
    at = length.end + length.value
    elements.push({ id: id.value, content: bytes.subarray(length.end, at) })
  }
  return elements
}

/** The files of a Matroska film that is `length` bytes long and has them at `pos`, but for its covers. None where `pos` is outside of it. */
export const attachmentsAt = async (
  read: (offset: number, size: number) => Promise<{ resolved: Uint8Array, rejected: boolean }>, pos: number, length: number, bufferSize: number,
): Promise<Attachment[]> => {
  if (pos < 0 || pos >= length) return []
  const bytesAt = async (offset: number, size: number) => {
    let bytes: Uint8Array | undefined
    for (let at = 0; at < size;) {
      const { resolved, rejected } = await read(offset + at, Math.min(bufferSize, size - at))
      if (rejected || !resolved.length) throw new Error('Cancelled')
      if (resolved.length === size) return resolved
      bytes ??= new Uint8Array(size)
      bytes.set(resolved, at)
      at += resolved.length
    }
    return bytes ?? new Uint8Array(0)
  }
  const head = await bytesAt(pos, Math.min(12, length - pos))
  const id = numberAt(head, 0, true)
  const size = numberAt(head, id.end)
  const start = pos + size.end
  // the list that leads there can be wrong, and the end of the file can be missing
  if (id.value !== ATTACHMENTS || start + size.value > length) return []
  const files = elementsOf(await bytesAt(start, size.value)).filter((element) => element.id === ATTACHED_FILE)
  return files.flatMap(({ content }) => {
    const parts = elementsOf(content)
    const part = (id: number) => parts.find((element) => element.id === id)?.content
    // a text can be filled up with zeros
    const text = (id: number) => new TextDecoder().decode(part(id)).replace(/\0.*/s, '')
    const [filename, mimetype, data] = [text(FILE_NAME), text(FILE_MIME_TYPE), part(FILE_DATA)]
    if (!filename || !mimetype || !data?.length || /^image\/(gif|jpeg|png|tiff)/.test(mimetype)) return []
    return [{ filename, mimetype, data: data.slice().buffer }]
  })
}
