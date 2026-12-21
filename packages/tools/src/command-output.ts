import {
  BoundedOutput,
  OutputTail,
  bytesPerToken,
  outputCapacity,
  utf8Tail,
} from '@harness/agent-loop/bounded-output'
import { toolOutputLimit } from '@harness/agent-loop/tool-output'
import type { BackgroundLog } from '@harness/contracts/background-command'

const lineLimit = 2000
const previewLength = 300
const captureLimit = toolOutputLimit + 1

const clippedLog = (bytes: Buffer, truncated: boolean): BackgroundLog => {
  const tail = utf8Tail(bytes, 0)
  let end = tail.endsWith('\n') ? tail.length - 1 : tail.length

  for (let lines = 0; lines < lineLimit; lines++) {
    if (end <= 0) {
      return { output: tail, truncated }
    }

    end = tail.lastIndexOf('\n', end - 1)
  }

  return { output: tail.slice(end + 1), truncated: truncated || end >= 0 }
}

const lastLine = (trimmed: string) => {
  const text = trimmed.slice(-previewLength)
  const start = Math.max(text.lastIndexOf('\n'), text.lastIndexOf('\r')) + 1

  return text.slice(start).replace(/^[\uDC00-\uDFFF]/, '')
}

export class BackgroundOutput {
  private recent = ''
  private preview = ''
  private trailingBytes = 0
  private trailingBreaks = 0
  private tail = new OutputTail(toolOutputLimit)
  private log: BackgroundLog | undefined

  private clipPreview(whitespace: string) {
    this.trailingBytes += Buffer.byteLength(whitespace)

    const remaining = toolOutputLimit - this.trailingBytes

    if (remaining <= 0) {
      return ''
    }

    const limit = lineLimit + Number(whitespace.endsWith('\n'))
    let index = whitespace.indexOf('\n')

    while (index >= 0 && this.trailingBreaks < limit) {
      this.trailingBreaks++

      index = whitespace.indexOf('\n', index + 1)
    }

    if (this.trailingBreaks >= limit) {
      return ''
    }

    if (remaining >= this.preview.length * 3) {
      return this.preview
    }

    const bytes = Buffer.from(this.preview)

    return utf8Tail(bytes, Math.max(0, bytes.length - remaining))
  }

  append(text: string) {
    const chunk = text.slice(-captureLimit).toWellFormed()
    const trimmed = chunk.trimEnd()

    this.tail.append(Buffer.from(chunk))

    this.log = undefined

    if (trimmed) {
      this.preview = lastLine(trimmed.length >= previewLength ? trimmed : this.recent + trimmed)
      this.trailingBytes = 0
      this.trailingBreaks = 0
    }

    this.recent = (chunk.length >= previewLength ? chunk : this.recent + chunk).slice(
      -previewLength,
    )

    if (this.preview && trimmed.length < chunk.length) {
      this.preview = this.clipPreview(chunk.slice(trimmed.length))
    }

    return this.preview
  }

  snapshot() {
    return (this.log ??= clippedLog(this.tail.read(), this.tail.truncated))
  }

  finish() {
    this.snapshot()

    this.recent = ''
    this.preview = ''
    this.tail = new OutputTail(toolOutputLimit)
  }
}

export class CommandOutput extends BoundedOutput {
  readonly _tag = 'Regular'

  read(maxTokens: number) {
    const limit = Math.min(maxTokens, outputCapacity / bytesPerToken) * bytesPerToken
    const originalTokenCount = Math.ceil(this.size / bytesPerToken)
    const truncatedTokens = Math.max(0, Math.ceil((this.size - limit) / bytesPerToken))
    const output = this.take(limit, `…${truncatedTokens} tokens truncated…`)

    return { output, originalTokenCount, truncatedTokens }
  }
}
