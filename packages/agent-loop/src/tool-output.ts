import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { ToolOutcome } from '@harness/contracts/turn-item'
import { Effect } from 'effect'

const outputLimit = 50 * 1024

type SettledOutcome = Extract<ToolOutcome, { _tag: 'Completed' | 'Failed' }>

export const limitToolOutput = (outcome: SettledOutcome): Effect.Effect<SettledOutcome> => {
  const value = outcome._tag === 'Completed' ? outcome.content : outcome.message
  const bytes = Buffer.from(typeof value === 'string' ? value : JSON.stringify(value))

  if (bytes.length <= outputLimit) {
    return Effect.succeed(outcome)
  }

  return Effect.tryPromise({
    try: async (): Promise<SettledOutcome> => {
      const path = join(await mkdtemp(join(tmpdir(), 'harness-tool-')), 'output.txt')

      await writeFile(path, bytes, { mode: 0o600 })

      const notice = `\n[Output truncated. Full output: ${path}]`
      const head = bytes.subarray(0, Math.max(0, outputLimit - Buffer.byteLength(notice)))
      const preview = new TextDecoder('utf-8', { ignoreBOM: true }).decode(head, { stream: true })
      const text = preview + notice

      return outcome._tag === 'Completed'
        ? { _tag: 'Completed', content: text }
        : { _tag: 'Failed', message: text }
    },
    catch: () =>
      ({
        _tag: 'Failed',
        message: 'Could not save oversized tool output.',
      }) satisfies SettledOutcome,
  }).pipe(Effect.catch(Effect.succeed))
}
