import { basename, dirname, join } from 'node:path'

import type { ThreadId } from '@harness/contracts/ids'
import { Context, Data, Effect, FileSystem, Layer, Option, Result } from 'effect'
import type { PlatformError } from 'effect'

import { bytesPerToken, outputPreview } from './bounded-output.ts'
import type { ToolOutcomeProjection } from './tool-pipeline.ts'
import type { ToolCallIdentity } from './tool-registry.ts'

export const toolOutputLimit = 50 * 1024

const hash = (value: string) => new Bun.CryptoHasher('sha256').update(value).digest('hex')

class UnsafeSpillDirectory extends Data.TaggedError('UnsafeSpillDirectory') {}

const checkDirectory = (info: FileSystem.File.Info) => {
  const user = process.getuid?.()

  return info.type === 'Directory' &&
    (info.mode & 0o077) === 0 &&
    (user === undefined || Option.getOrUndefined(info.uid) === user)
    ? Effect.void
    : Effect.fail(new UnsafeSpillDirectory())
}

const fileName = ({ runId, toolCallId }: ToolCallIdentity) => {
  const label = toolCallId.replaceAll(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48)

  return `${label}-${hash(JSON.stringify([runId, toolCallId]))}.txt`
}

type TextOutput = {
  readonly prefix: string
  readonly body: string
  readonly maxTokens: number
  readonly truncated: boolean
}

const spillNotice = (path: string | undefined, truncated: boolean) => {
  const label = truncated ? 'Retained output' : 'Full output'

  return path
    ? `\n[Output truncated. ${label}: ${path}]`
    : `\n[Output truncated. Could not save the ${label.toLowerCase()}.]`
}

export class ToolOutputSpill extends Context.Service<
  ToolOutputSpill,
  {
    readonly project: ToolOutcomeProjection
    readonly render: (identity: ToolCallIdentity, output: TextOutput) => Effect.Effect<string>
    readonly purge: (
      id: ThreadId,
    ) => Effect.Effect<void, PlatformError.PlatformError | UnsafeSpillDirectory>
  }
>()('@harness/agent-loop/ToolOutputSpill') {
  static readonly layer = (parent?: string) =>
    ToolOutputSpill.make(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem

        const root = yield* Effect.cached(
          fs.makeTempDirectory({ directory: parent, prefix: 'harness-tool-output-' }),
        )

        return (id: ThreadId) => root.pipe(Effect.map((path) => join(path, hash(id))))
      }),
    )

  static readonly forDatabase = (filename: string) => {
    if (filename === ':memory:' || filename === '') {
      return ToolOutputSpill.layer()
    }

    return ToolOutputSpill.make(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const database = yield* fs.realPath(filename)

        return (id: ThreadId) => {
          const key = hash(JSON.stringify([basename(database), id]))

          return Effect.succeed(join(dirname(database), `harness-tool-output-${key}`))
        }
      }),
    )
  }

  private static readonly make = <E>(
    directories: Effect.Effect<
      (id: ThreadId) => Effect.Effect<string, PlatformError.PlatformError>,
      E,
      FileSystem.FileSystem
    >,
  ) =>
    Layer.effect(
      ToolOutputSpill,
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem

        const directoryFor = yield* directories

        const purge = Effect.fnUntraced(function* (id: ThreadId) {
          const directory = yield* directoryFor(id)

          const info = yield* fs.lstat(directory).pipe(
            Effect.catchIf(
              (error) => error.reason._tag === 'NotFound',
              () => Effect.succeed(undefined),
            ),
          )

          if (info !== undefined) {
            yield* checkDirectory(info)

            yield* Effect.uninterruptible(fs.remove(directory, { recursive: true }))
          }
        })

        const save = Effect.fnUntraced(function* (identity: ToolCallIdentity, bytes: Uint8Array) {
          const directory = yield* directoryFor(identity.threadId)
          const path = join(directory, fileName(identity))

          yield* fs.makeDirectory(directory, { mode: 0o700 }).pipe(
            Effect.catchIf(
              (error) => error.reason._tag === 'AlreadyExists',
              () => fs.lstat(directory).pipe(Effect.flatMap(checkDirectory)),
            ),
          )

          yield* fs.open(path, { mode: 0o600, flag: 'wx', noFollow: true }).pipe(
            Effect.flatMap((file) => file.writeAll(bytes)),
            Effect.scoped,
          )

          return path
        })

        const render = Effect.fn('ToolOutputSpill.render')(function* (
          identity: ToolCallIdentity,
          { prefix, body, maxTokens, truncated }: TextOutput,
        ) {
          const prefixLength = Buffer.byteLength(prefix)
          const available = toolOutputLimit - prefixLength
          const budget = Math.min(toolOutputLimit, maxTokens * bytesPerToken)

          if (!truncated && Buffer.byteLength(body) <= Math.min(available, budget)) {
            return prefix + body
          }

          const bytes = Buffer.from(prefix + body)
          const saved = yield* Effect.result(Effect.uninterruptible(save(identity, bytes)))
          const notice = spillNotice(Result.getOrUndefined(saved), truncated)
          const gap = budget === 0 ? '' : '…'
          const space = available - Buffer.byteLength(notice) - Buffer.byteLength(gap)
          const limit = Math.max(0, Math.min(budget, space))
          const preview = outputPreview(bytes.subarray(prefixLength), limit, gap)

          return (preview ? prefix + preview : prefix.trimEnd()) + notice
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

          const preview = yield* render(identity, {
            prefix: '',
            body: value,
            maxTokens: Infinity,
            truncated: false,
          })

          return outcome._tag === 'Completed'
            ? { _tag: 'Completed', content: preview }
            : { _tag: 'Failed', message: preview }
        })

        return { project, render, purge }
      }),
    )
}
