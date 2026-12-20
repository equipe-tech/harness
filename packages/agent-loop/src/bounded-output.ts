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

export class OutputTail {
  private bytes: Buffer = Buffer.alloc(0)
  private written = 0
  private readonly capacity: number

  constructor(capacity: number) {
    this.capacity = capacity
  }

  get truncated() {
    return this.written > this.capacity
  }

  reset() {
    this.written = 0
  }

  append(chunk: Buffer, from = 0) {
    const next = this.written + chunk.length - from

    if (this.bytes.length < this.capacity && next > this.bytes.length) {
      const grown = Buffer.allocUnsafe(
        Math.min(this.capacity, Math.max(next, this.bytes.length * 2)),
      )

      this.bytes.copy(grown, 0, 0, this.written)

      this.bytes = grown
    }

    const start = Math.max(chunk.length - this.capacity, from)
    const offset = (this.written + start - from) % this.capacity
    const first = Math.min(chunk.length - start, this.capacity - offset)

    chunk.copy(this.bytes, offset, start, start + first)

    if (start + first < chunk.length) {
      chunk.copy(this.bytes, 0, start + first)
    }

    this.written = next
  }

  read(limit = this.capacity) {
    const length = Math.min(limit, this.capacity, this.written)
    const start = (this.written - length) % this.capacity
    const end = start + length

    return end <= this.capacity
      ? this.bytes.subarray(start, end)
      : Buffer.concat([this.bytes.subarray(start), this.bytes.subarray(0, end - this.capacity)])
  }
}

export class BoundedOutput {
  private head = Buffer.alloc(0)
  private readonly tail = new OutputTail(half)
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
      this.tail.append(bytes, headLength)
    }

    this.unread += bytes.length
  }

  private slice(start: number, end: number) {
    const head = this.head.subarray(Math.min(start, half), Math.min(end, half))
    const tailLength = end - start - head.length

    if (tailLength <= 0) {
      return head
    }

    const tail = this.tail.read(tailLength)

    return head.length === 0 ? tail : Buffer.concat([head, tail])
  }

  get size(): number {
    return this.unread
  }

  take(limit: number, gap: string): string {
    const length = this.unread
    const bytes = Math.min(limit, outputCapacity)

    try {
      if (length <= bytes) {
        return this.slice(0, length).toString('utf8')
      }

      const tail = Math.floor(bytes / 2)

      return joinedEnds(this.slice(0, bytes - tail), this.slice(length - tail, length), gap)
    } finally {
      this.unread = 0

      this.tail.reset()
    }
  }
}
