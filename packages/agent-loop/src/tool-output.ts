import { basename, dirname, join } from 'node:path'

import type { ThreadId } from '@harness/contracts/ids'
import type { ToolOutcome } from '@harness/contracts/turn-item'
import { ByteSize, Context, Data, Effect, FileSystem, Layer, Option, Result } from 'effect'
import type { PlatformError } from 'effect'

import { bytesPerToken, outputPreview } from './bounded-output.ts'
import type { RetainedOutput } from './retained-output.ts'
import type { ToolOutcomeProjection } from './tool-pipeline.ts'
import type { ToolCallIdentity } from './tool-registry.ts'

export const RetainToolOutput = Context.Reference<
  ((preview: string, output: RetainedOutput) => void) | undefined
>('@harness/agent-loop/RetainToolOutput', { defaultValue: () => undefined })

export const toolOutputLimit = 50 * 1024

export const textOf = (outcome: ToolOutcome) => {
  if (outcome._tag === 'Failed') {
    return outcome.message
  }

  return outcome._tag === 'Completed' && typeof outcome.content === 'string'
    ? outcome.content
    : undefined
}

export const replaceText = (outcome: ToolOutcome, text: string): ToolOutcome =>
  outcome._tag === 'Completed'
    ? { _tag: 'Completed', content: text }
    : { _tag: 'Failed', message: text }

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

const spillDirectory = (database: string, id: ThreadId) => {
  const key = hash(JSON.stringify([basename(database), id]))

  return join(dirname(database), `harness-tool-output-${key}`)
}

const privateFile = (info: FileSystem.File.Info) => {
  const user = process.getuid?.()

  return (
    info.type === 'File' &&
    (info.mode & 0o077) === 0 &&
    (user === undefined || Option.getOrUndefined(info.uid) === user) &&
    Option.getOrUndefined(info.nlink) === 1n
  )
}

const readSpill = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  path: string,
  remaining: number,
) {
  const info = yield* fs.lstat(path)

  if (!privateFile(info) || ByteSize.toBigInt(info.size) > BigInt(remaining)) {
    return undefined
  }

  const file = yield* fs.open(path, { flag: 'r', noFollow: true })
  const opened = yield* file.stat

  if (
    !privateFile(opened) ||
    opened.dev !== info.dev ||
    Option.getOrUndefined(opened.ino) !== Option.getOrUndefined(info.ino)
  ) {
    return undefined
  }

  const size = Number(ByteSize.toBigInt(info.size))
  const bytes = new Uint8Array(size + 1)
  let offset = 0

  while (offset < bytes.byteLength) {
    const count = yield* file.read(bytes.subarray(offset))

    if (!count) {
      break
    }

    offset += count
  }

  return offset === size ? bytes.subarray(0, offset) : undefined
})

const matchesPreview = (full: string, shown: string) => {
  let head = 0

  while (head < shown.length && shown[head] === full[head]) {
    head++
  }

  if (head === shown.length) {
    return true
  }

  let tail = 0

  while (tail < shown.length && shown.at(-1 - tail) === full.at(-1 - tail)) {
    tail++
  }

  const gap = shown.indexOf('…', Math.max(0, shown.length - 1 - tail))

  return gap >= 0 && gap <= head
}

export const readLegacyOutput = (
  filename: string,
  identity: ToolCallIdentity,
  preview: string,
  remaining: number,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const root = spillDirectory(yield* fs.realPath(filename), identity.threadId)
    const path = join(root, fileName(identity))
    const partial = preview.endsWith(spillNotice(path, true))
    const notice = spillNotice(path, partial)

    if (!preview.endsWith(notice)) {
      return
    }

    yield* checkDirectory(yield* fs.lstat(root))

    const bytes = yield* readSpill(fs, path, remaining)

    if (!bytes) {
      return
    }

    const full = new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes)
    const shown = preview.slice(0, -notice.length)

    if (matchesPreview(full, shown)) {
      return { full, partial, size: bytes.byteLength }
    }
  }).pipe(
    Effect.scoped,
    Effect.catch(() => Effect.succeed(undefined)),
  )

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

        return (id: ThreadId) => Effect.succeed(spillDirectory(database, id))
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

          const pending = join(directory, `${crypto.randomUUID()}.tmp`)

          yield* fs.open(pending, { mode: 0o600, flag: 'wx', noFollow: true }).pipe(
            Effect.flatMap((file) => file.writeAll(bytes)),
            Effect.scoped,
            Effect.andThen(fs.rename(pending, path)),
            Effect.onError(() => Effect.ignore(fs.remove(pending))),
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

          const rendered = (preview ? prefix + preview : prefix.trimEnd()) + notice

          const retain = yield* RetainToolOutput

          retain?.(rendered, { bytes, partial: truncated })

          return rendered
        })

        const project: ToolOutcomeProjection = Effect.fnUntraced(function* (outcome, identity) {
          const value = textOf(outcome)

          if (value === undefined || Buffer.byteLength(value) <= toolOutputLimit) {
            return outcome
          }

          const preview = yield* render(identity, {
            prefix: '',
            body: value,
            maxTokens: Infinity,
            truncated: false,
          })

          return replaceText(outcome, preview)
        })

        return { project, render, purge }
      }),
    )
}
