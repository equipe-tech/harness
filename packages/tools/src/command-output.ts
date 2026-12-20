import {
  BoundedOutput,
  OutputTail,
  bytesPerToken,
  outputCapacity,
  utf8Tail,
} from '@harness/agent-loop/bounded-output'
import { toolOutputLimit } from '@harness/agent-loop/tool-output'
import type { BackgroundLog } from '@harness/contracts/background-command'

const clippedLog = (bytes: Buffer, truncated: boolean): BackgroundLog => {
  const tail = utf8Tail(bytes, 0)
  let end = tail.endsWith('\n') ? tail.length - 1 : tail.length

  for (let lines = 0; lines < 2000; lines++) {
    if (end <= 0) {
      return { output: tail, truncated }
    }

    end = tail.lastIndexOf('\n', end - 1)
  }

  return { output: tail.slice(end + 1), truncated: truncated || end >= 0 }
}

const previewLength = 300
const captureLimit = toolOutputLimit + 1
const lookback = previewLength * 2
const lookbackBytes = lookback * 3

const lastLine = (trimmed: string) => {
  const text = trimmed.slice(-previewLength)
  const start = Math.max(text.lastIndexOf('\n'), text.lastIndexOf('\r')) + 1

  return text.slice(start).replace(/^[\uDC00-\uDFFF]/, '')
}

export class BackgroundOutput {
  private recent = ''
  private tail = new OutputTail(toolOutputLimit)
  private log: BackgroundLog | undefined

  append(text: string) {
    const bytes = Buffer.from(text.slice(-captureLimit))

    this.tail.append(bytes)

    this.log = undefined

    this.recent =
      text.length < lookback
        ? (this.recent + text.toWellFormed()).slice(-lookback)
        : utf8Tail(bytes, Math.max(0, bytes.length - lookbackBytes)).slice(-lookback)

    const trimmed = this.recent.trimEnd()

    return lastLine(
      this.recent.length === lookback && trimmed.length < previewLength
        ? this.snapshot().output.trimEnd()
        : trimmed,
    )
  }

  snapshot() {
    return (this.log ??= clippedLog(this.tail.read(), this.tail.truncated))
  }

  finish() {
    this.snapshot()

    this.recent = ''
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
