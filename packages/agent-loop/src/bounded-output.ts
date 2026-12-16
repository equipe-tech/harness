export const outputCapacity = 1024 * 1024
const half = outputCapacity / 2
export const bytesPerToken = 4

export const utf8Tail = (bytes: Buffer, start: number) => {
  while (((bytes[start] ?? 0) & 0xc0) === 0x80) {
    start++
  }

  return bytes.toString('utf8', start)
}

const joinedEnds = (head: Buffer, tail: Buffer, gap: string) => {
  const prefix = new TextDecoder('utf-8', { ignoreBOM: true }).decode(head, { stream: true })

  return prefix + gap + utf8Tail(tail, 0)
}

export const outputPreview = (bytes: Buffer, limit: number, gap: string): string => {
  if (bytes.length <= limit) {
    return bytes.toString('utf8')
  }

  const half = Math.floor(limit / 2)

  return joinedEnds(bytes.subarray(0, limit - half), bytes.subarray(bytes.length - half), gap)
}

export class BoundedOutput {
  private head = Buffer.alloc(0)
  private tail = Buffer.alloc(0)
  private unread = 0

  append(text: string) {
    const bytes = Buffer.from(text, 'utf8')
    const headLength = Math.min(bytes.length, Math.max(half - this.unread, 0))

    if (headLength > 0) {
      const end = this.unread + headLength

      if (end > this.head.length) {
        const grown = Buffer.allocUnsafe(Math.min(half, Math.max(end, this.head.length * 2)))

        this.head.copy(grown, 0, 0, this.unread)

        this.head = grown
      }

      bytes.copy(this.head, this.unread, 0, headLength)
    }

    if (headLength < bytes.length) {
      if (this.tail.length === 0) {
        this.tail = Buffer.allocUnsafe(half)
      }

      const start = Math.max(headLength, bytes.length - half)
      const offset = (this.unread + start - half) % half
      const first = Math.min(bytes.length - start, half - offset)

      bytes.copy(this.tail, offset, start, start + first)

      bytes.copy(this.tail, 0, start + first)
    }

    this.unread += bytes.length
  }

  private slice(start: number, end: number) {
    const head = this.head.subarray(Math.min(start, half), Math.min(end, half))
    const tailLength = end - start - head.length

    if (tailLength <= 0) {
      return head
    }

    const tailStart = Math.max(0, start - half) % half
    const first = Math.min(tailLength, half - tailStart)

    return Buffer.concat([
      head,
      this.tail.subarray(tailStart, tailStart + first),
      this.tail.subarray(0, tailLength - first),
    ])
  }

  get size(): number {
    return this.unread
  }

  take(limit: number, gap: string): string {
    const length = this.unread
    const bytes = Math.min(limit, outputCapacity)

    this.unread = 0

    if (length <= bytes) {
      return this.slice(0, length).toString('utf8')
    }

    const tail = Math.floor(bytes / 2)

    return joinedEnds(this.slice(0, bytes - tail), this.slice(length - tail, length), gap)
  }
}
