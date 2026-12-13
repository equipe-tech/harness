import { toolOutputLimit } from '@harness/agent-loop/tool-output'
import type { BackgroundLog } from '@harness/contracts/background-command'

const capacity = 1024 * 1024
const half = capacity / 2
const bytesPerToken = 4

const utf8Tail = (bytes: Buffer, start: number) => {
  while (((bytes[start] ?? 0) & 0xc0) === 0x80) {
    start++
  }

  return bytes.toString('utf8', start)
}

export const appendBackgroundLog = (log: BackgroundLog, text: string): BackgroundLog => {
  const bytes = Buffer.from(log.output + text)
  const start = Math.max(0, bytes.length - toolOutputLimit)
  const tail = utf8Tail(bytes, start)
  let end = tail.endsWith('\n') ? tail.length - 1 : tail.length

  for (let lines = 0; lines < 2000; lines++) {
    if (end <= 0) {
      return { output: tail, truncated: log.truncated || start > 0 }
    }

    end = tail.lastIndexOf('\n', end - 1)
  }

  return { output: tail.slice(end + 1), truncated: log.truncated || start > 0 || end >= 0 }
}

export class CommandOutput {
  readonly _tag = 'Regular'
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

  read(maxTokens: number) {
    const limit = Math.min(maxTokens, capacity / bytesPerToken) * bytesPerToken
    const originalTokenCount = Math.ceil(this.unread / bytesPerToken)
    const truncatedTokens = Math.max(0, Math.ceil((this.unread - limit) / bytesPerToken))
    let output: string

    if (this.unread <= limit) {
      output = this.slice(0, this.unread).toString('utf8')
    } else {
      const head = this.slice(0, limit / 2)
      const tail = this.slice(this.unread - limit / 2, this.unread)
      const decoder = new TextDecoder('utf-8', { ignoreBOM: true })
      const prefix = decoder.decode(head, { stream: true })
      const suffix = utf8Tail(tail, 0)

      output = `${prefix}…${truncatedTokens} tokens truncated…${suffix}`
    }

    this.unread = 0

    return { output, originalTokenCount, truncatedTokens }
  }
}
