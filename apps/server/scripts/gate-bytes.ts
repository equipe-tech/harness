const lengthLimit = 0xff_ff_ff_ff
const continuation = 128
const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

export class GateWriter {
  private buffer = Buffer.allocUnsafe(256)
  private used = 0

  private reserve(count: number) {
    const required = this.used + count

    if (required > this.buffer.length) {
      const next = Buffer.allocUnsafe(Math.max(required, this.buffer.length * 2))

      next.set(this.buffer.subarray(0, this.used))

      this.buffer = next
    }
  }

  byte(value: number) {
    this.reserve(1)

    this.buffer[this.used++] = value
  }

  size(value: number) {
    if (!Number.isSafeInteger(value) || value < 0 || value > lengthLimit) {
      throw new RangeError('Gate integer outside uint32')
    }

    let rest = value

    this.reserve(5)

    while (rest >= continuation) {
      this.buffer[this.used++] = rest | continuation

      rest >>>= 7
    }

    this.buffer[this.used++] = rest
  }

  data(bytes: Uint8Array) {
    this.reserve(bytes.length)

    this.buffer.set(bytes, this.used)

    this.used += bytes.length
  }

  bytes(bytes: Uint8Array) {
    this.size(bytes.length)

    this.data(bytes)
  }

  string(value: string) {
    const length = Buffer.byteLength(value)

    this.size(length)

    this.reserve(length)

    this.used += this.buffer.write(value, this.used, length, 'utf8')
  }

  finish() {
    return this.buffer.subarray(0, this.used)
  }

  reset() {
    this.used = 0
  }
}

export class GateReader {
  private at = 0
  private readonly source: Uint8Array

  constructor(source: Uint8Array) {
    this.source = source
  }

  get remaining() {
    return this.source.length - this.at
  }

  byte() {
    const value = this.source[this.at++]

    if (value === undefined) {
      throw new Error('Truncated gate')
    }

    return value
  }

  size() {
    let value = 0

    for (let scale = 1; scale <= lengthLimit; scale *= continuation) {
      const next = this.byte()

      value += (next & 127) * scale

      if (next < continuation) {
        if (value > lengthLimit || (next === 0 && scale > 1)) {
          throw new Error('Invalid gate integer')
        }

        return value
      }
    }

    throw new Error('Oversized gate integer')
  }

  bytes() {
    const length = this.size()

    if (length > this.remaining) {
      throw new Error('Truncated gate field')
    }

    const start = this.at

    this.at += length

    return this.source.subarray(start, this.at)
  }

  string() {
    return text.decode(this.bytes())
  }

  end() {
    if (this.remaining !== 0) {
      throw new Error('Trailing gate data')
    }
  }
}
