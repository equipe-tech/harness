import { join } from 'node:path'

import { Context, Effect, FileSystem, Layer, Result } from 'effect'

import type { ToolOutcomeProjection } from './tool-pipeline.ts'
import type { ToolCallIdentity } from './tool-registry.ts'

export const toolOutputLimit = 50 * 1024

const hash = (value: string) => new Bun.CryptoHasher('sha256').update(value).digest('hex')

const fileName = ({ runId, toolCallId }: ToolCallIdentity) => {
  const label = toolCallId.replaceAll(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48)

  return `${label}-${hash(JSON.stringify([runId, toolCallId]))}.txt`
}

export class ToolOutputSpill extends Context.Service<
  ToolOutputSpill,
  { readonly project: ToolOutcomeProjection }
>()('@harness/agent-loop/ToolOutputSpill') {
  static readonly layer = (parent?: string) =>
    Layer.effect(
      ToolOutputSpill,
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem

        const root = yield* Effect.cached(
          fs.makeTempDirectory({ directory: parent, prefix: 'harness-tool-output-' }),
        )

        const save = Effect.fnUntraced(function* (identity: ToolCallIdentity, bytes: Uint8Array) {
          const directory = join(yield* root, hash(identity.threadId))
          const path = join(directory, fileName(identity))

          yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 })

          yield* fs.writeFile(path, bytes, { mode: 0o600, flag: 'wx' })

          return path
        })

        const project: ToolOutcomeProjection = Effect.fnUntraced(function* (outcome, identity) {
          const value =
            outcome._tag === 'Completed'
              ? outcome.content
              : outcome._tag === 'Failed'
                ? outcome.message
                : undefined

          if (typeof value !== 'string' || Buffer.byteLength(value) <= toolOutputLimit) {
            return outcome
          }

          const bytes = Buffer.from(value)
          const saved = yield* Effect.result(save(identity, bytes))

          const notice = Result.isSuccess(saved)
            ? `\n[Output truncated. Full output: ${saved.success}]`
            : '\n[Output truncated. Could not save the full output.]'

          const head = bytes.subarray(0, Math.max(0, toolOutputLimit - Buffer.byteLength(notice)))

          const preview =
            new TextDecoder('utf-8', { ignoreBOM: true }).decode(head, { stream: true }) + notice

          return outcome._tag === 'Completed'
            ? { _tag: 'Completed', content: preview }
            : { _tag: 'Failed', message: preview }
        })

        return { project }
      }),
    )
}
