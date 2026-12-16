import {
  BoundedOutput,
  bytesPerToken,
  outputCapacity,
  utf8Tail,
} from '@harness/agent-loop/bounded-output'
import { toolOutputLimit } from '@harness/agent-loop/tool-output'
import type { BackgroundLog } from '@harness/contracts/background-command'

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
